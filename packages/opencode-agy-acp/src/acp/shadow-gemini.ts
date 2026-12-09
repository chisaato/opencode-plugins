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

export interface ShadowMcpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  disabled?: boolean;
}

export interface ShadowGeminiOptions {
  /** Strip Hindsight hooks from hooks.json (default true). Preserves backwards compatibility. */
  enabled?: boolean;
  shadowRoot?: string;
  /** Extra MCP servers merged into shadow config/mcp_config.json (never mutates real ~/.gemini). */
  mcpServers?: Record<string, ShadowMcpServerConfig>;
  /** Optional scope key (e.g. sessionID + cwd + depth) to isolate per-session shadow dirs and avoid clobbering concurrent sessions. */
  scopeKey?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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

// 将额外 MCP server 合并进影子 mcp_config.json，保留用户已有 mcpServers 配置
export function mergeMcpConfig(
  rawConfig: unknown,
  extraServers: Record<string, ShadowMcpServerConfig>,
): Record<string, unknown> {
  const baseConfig = isPlainObject(rawConfig) ? { ...rawConfig } : {};
  const existingServers = isPlainObject(baseConfig.mcpServers)
    ? { ...baseConfig.mcpServers }
    : {};

  for (const [name, server] of Object.entries(extraServers)) {
    existingServers[name] = { ...server };
  }

  return {
    ...baseConfig,
    mcpServers: existingServers,
  };
}

function rebuildSymlinkTree(
  sourceDir: string,
  targetDir: string,
  skipEntryNames: ReadonlySet<string>,
): void {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const existingNames = new Set(readdirSync(targetDir));
  const desiredNames = new Set<string>();

  if (existsSync(sourceDir)) {
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      if (skipEntryNames.has(entry.name)) continue;
      desiredNames.add(entry.name);
      const linkPath = path.join(targetDir, entry.name);
      const sourcePath = path.join(sourceDir, entry.name);
      if (existingNames.has(entry.name)) {
        rmSync(linkPath, { recursive: true, force: true });
      }
      const type = entry.isDirectory() ? "dir" : "file";
      symlinkSync(sourcePath, linkPath, process.platform === "win32" ? type : undefined);
    }
  }

  for (const oldName of existingNames) {
    if (skipEntryNames.has(oldName) || desiredNames.has(oldName)) continue;
    rmSync(path.join(targetDir, oldName), { recursive: true, force: true });
  }
}

export function removeShadowGeminiDir(shadowDir: string | undefined): void {
  if (!shadowDir) return;
  try {
    rmSync(shadowDir, { recursive: true, force: true });
  } catch (err) {
    log.debug("[opencode-agy-acp] failed to remove shadow gemini dir:", err);
  }
}

// 按需生成影子 .gemini 目录：可同时剥离 Hindsight hook 并注入影子 MCP server，绝不改动原目录
export function prepareShadowGeminiDir(
  accountHome: string,
  options: ShadowGeminiOptions = {},
): string | undefined {
  const sourceGeminiDir = path.join(accountHome, ".gemini");
  const sourceConfigDir = path.join(sourceGeminiDir, "config");
  const hooksPath = path.join(sourceConfigDir, "hooks.json");

  let strippedHooks: { changed: boolean; next: Record<string, unknown> } | undefined;
  if (options.enabled !== false && existsSync(hooksPath)) {
    try {
      const parsedHooks = JSON.parse(readFileSync(hooksPath, "utf8")) as unknown;
      const candidate = stripHindsightHooks(parsedHooks);
      if (candidate.changed) {
        strippedHooks = candidate;
      }
    } catch {
      strippedHooks = undefined;
    }
  }

  const extraMcpServers = options.mcpServers;
  const hasExtraMcp =
    extraMcpServers !== undefined && Object.keys(extraMcpServers).length > 0;

  if (!strippedHooks && !hasExtraMcp) {
    return undefined;
  }

  try {
    const root = options.shadowRoot ?? path.join(os.tmpdir(), "opencode-agy-acp-shadow");
    const hashInput = options.scopeKey ? `${accountHome}\0${options.scopeKey}` : accountHome;
    const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 16);
    const shadowGeminiDir = path.join(root, hash);
    const shadowConfigDir = path.join(shadowGeminiDir, "config");

    rebuildSymlinkTree(sourceGeminiDir, shadowGeminiDir, new Set(["config"]));

    const skippedConfigEntries = new Set<string>();
    if (strippedHooks) skippedConfigEntries.add("hooks.json");
    if (hasExtraMcp) skippedConfigEntries.add("mcp_config.json");
    rebuildSymlinkTree(sourceConfigDir, shadowConfigDir, skippedConfigEntries);

    if (strippedHooks) {
      writeFileSync(
        path.join(shadowConfigDir, "hooks.json"),
        `${JSON.stringify(strippedHooks.next, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }

    if (hasExtraMcp && extraMcpServers) {
      const mcpConfigPath = path.join(sourceConfigDir, "mcp_config.json");
      let rawMcpConfig: unknown = {};
      if (existsSync(mcpConfigPath)) {
        try {
          rawMcpConfig = JSON.parse(readFileSync(mcpConfigPath, "utf8")) as unknown;
        } catch {
          rawMcpConfig = {};
        }
      }
      const mergedMcp = mergeMcpConfig(rawMcpConfig, extraMcpServers);
      writeFileSync(
        path.join(shadowConfigDir, "mcp_config.json"),
        `${JSON.stringify(mergedMcp, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
    }

    return shadowGeminiDir;
  } catch (err) {
    log.debug("[opencode-agy-acp] failed to prepare shadow gemini dir:", err);
    return undefined;
  }
}
