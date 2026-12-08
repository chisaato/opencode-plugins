import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { log } from "../log.ts";

export interface ShadowGeminiOptions {
  enabled?: boolean;
  shadowRoot?: string;
}

function isHindsightHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const cmd = (entry as { command?: unknown }).command;
  return typeof cmd === "string" && /hindsight/i.test(cmd);
}

// 递归过滤 hooks.json 中任意层级的 Hindsight 命令条目，保留其他非 Hindsight hook
export function stripHindsightHooks(rawHooks: unknown): {
  changed: boolean;
  next: Record<string, unknown>;
} {
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) {
    return { changed: false, next: {} };
  }

  let changed = false;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(rawHooks as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      const filtered = value.filter((item) => !isHindsightHookEntry(item));
      if (filtered.length !== value.length) {
        changed = true;
      }
      if (filtered.length > 0) {
        out[key] = filtered;
      }
    } else if (value && typeof value === "object") {
      const nested = stripHindsightHooks(value);
      if (nested.changed) changed = true;
      if (Object.keys(nested.next).length > 0) {
        out[key] = nested.next;
      }
    } else {
      out[key] = value;
    }
  }

  return { changed, next: out };
}

function rebuildSymlinkTree(
  sourceDir: string,
  targetDir: string,
  skipEntryName: string,
): void {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const existingNames = new Set(readdirSync(targetDir));
  const desiredNames = new Set<string>();

  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === skipEntryName) continue;
    desiredNames.add(entry.name);
    const linkPath = path.join(targetDir, entry.name);
    const sourcePath = path.join(sourceDir, entry.name);
    if (existingNames.has(entry.name)) {
      rmSync(linkPath, { recursive: true, force: true });
    }
    const type = entry.isDirectory() ? "dir" : "file";
    symlinkSync(sourcePath, linkPath, process.platform === "win32" ? type : undefined);
  }

  for (const oldName of existingNames) {
    if (oldName === skipEntryName || desiredNames.has(oldName)) continue;
    rmSync(path.join(targetDir, oldName), { recursive: true, force: true });
  }
}

// 为含 Hindsight hook 的账号生成影子 .gemini 目录并仅剥离 hooks.json 中的 hindsight 条目，不改动原目录
export function prepareShadowGeminiDir(
  accountHome: string,
  options: ShadowGeminiOptions = {},
): string | undefined {
  if (options.enabled === false) return undefined;

  const sourceGeminiDir = path.join(accountHome, ".gemini");
  const hooksPath = path.join(sourceGeminiDir, "config", "hooks.json");
  if (!existsSync(hooksPath)) return undefined;

  let parsedHooks: unknown;
  try {
    parsedHooks = JSON.parse(readFileSync(hooksPath, "utf8"));
  } catch {
    return undefined;
  }

  const stripped = stripHindsightHooks(parsedHooks);
  if (!stripped.changed) return undefined;

  try {
    const root = options.shadowRoot ?? path.join(os.tmpdir(), "opencode-agy-acp-shadow");
    const hash = createHash("sha256").update(accountHome).digest("hex").slice(0, 16);
    const shadowGeminiDir = path.join(root, hash);

    rebuildSymlinkTree(sourceGeminiDir, shadowGeminiDir, "config");

    const sourceConfigDir = path.join(sourceGeminiDir, "config");
    const shadowConfigDir = path.join(shadowGeminiDir, "config");
    rebuildSymlinkTree(sourceConfigDir, shadowConfigDir, "hooks.json");

    writeFileSync(
      path.join(shadowConfigDir, "hooks.json"),
      `${JSON.stringify(stripped.next, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );

    return shadowGeminiDir;
  } catch (err) {
    log.debug("[opencode-agy-acp] failed to prepare shadow gemini dir:", err);
    return undefined;
  }
}
