import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { resolveStorageDir } from "../accounts/env.ts";
import {
  ensurePrivateDir,
  isPlainObject,
  stripUtf8Bom,
  writePrivateFileAtomic,
} from "../fs-private.ts";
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

const SHADOW_DIR_NAME_RE = /^shadow-(\d+)-[A-Za-z0-9_-]+$/;
const MAX_VALID_PID = 0x7fffffff;

// 读取 JSON 配置文件时剥离 UTF-8 BOM，并将 0 字节或纯空白文件视为空对象以防解析失败丢配置
function readOptionalJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const raw = stripUtf8Bom(readFileSync(filePath, "utf8")).trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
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

function hasDisabledMcpServer(rawConfig: unknown): boolean {
  if (!isPlainObject(rawConfig) || !isPlainObject(rawConfig.mcpServers)) {
    return false;
  }
  return Object.values(rawConfig.mcpServers).some(
    (entry) => isPlainObject(entry) && entry.disabled === true,
  );
}

// 合并影子 mcp_config.json 时剔除所有 disabled === true 的条目，防止 AGY 第 2 轮注入禁用 server 名击穿服务端 Prompt Cache
export function mergeMcpConfig(
  rawConfig: unknown,
  extraServers: Record<string, ShadowMcpServerConfig>,
): Record<string, unknown> {
  const baseConfig = isPlainObject(rawConfig) ? { ...rawConfig } : {};
  const mergedServers: Record<string, unknown> = {};

  if (isPlainObject(baseConfig.mcpServers)) {
    for (const [name, server] of Object.entries(baseConfig.mcpServers)) {
      if (isPlainObject(server) && server.disabled === true) continue;
      mergedServers[name] = isPlainObject(server) ? { ...server } : server;
    }
  }

  for (const [name, server] of Object.entries(extraServers)) {
    if (server.disabled === true) {
      delete mergedServers[name];
      continue;
    }
    mergedServers[name] = { ...server };
  }

  return {
    ...baseConfig,
    mcpServers: mergedServers,
  };
}

// 默认影子根目录放在用户私有 storageDir 下，避免使用公共 /tmp 目录暴露配置或软链
export function resolveDefaultShadowRoot(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  return p.join(resolveStorageDir(undefined, baseEnv, platform), "shadow-homes");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_VALID_PID) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "EPERM") return true;
    if (code === "ESRCH") return false;
    return true;
  }
}

// 扫描并清理已退出进程遗留的 shadow-<pid>-<hash> 目录，防止异常崩溃后影子目录堆积
export function sweepStaleShadowGeminiDirs(shadowRoot?: string): number {
  const root = shadowRoot ?? resolveDefaultShadowRoot();
  if (!existsSync(root)) return 0;

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return 0;
  }

  let swept = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = SHADOW_DIR_NAME_RE.exec(entry.name);
    if (!match) continue;
    const pid = Number.parseInt(match[1]!, 10);
    if (isProcessAlive(pid)) continue;
    try {
      rmSync(path.join(root, entry.name), { recursive: true, force: true });
      swept += 1;
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to sweep stale shadow gemini dir:", err);
    }
  }

  return swept;
}

function rebuildSymlinkTree(
  sourceDir: string,
  targetDir: string,
  skipEntryNames: ReadonlySet<string>,
): void {
  ensurePrivateDir(targetDir);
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

// 按需生成影子 .gemini 目录：剥离 Hindsight hook、剔除 disabled MCP 并注入影子 MCP server，绝不改动原目录
export function prepareShadowGeminiDir(
  accountHome: string,
  options: ShadowGeminiOptions = {},
): string | undefined {
  const sourceGeminiDir = path.join(accountHome, ".gemini");
  const sourceConfigDir = path.join(sourceGeminiDir, "config");
  const hooksPath = path.join(sourceConfigDir, "hooks.json");
  const mcpConfigPath = path.join(sourceConfigDir, "mcp_config.json");

  let strippedHooks: { changed: boolean; next: Record<string, unknown> } | undefined;
  if (options.enabled !== false) {
    const parsedHooks = readOptionalJsonObject(hooksPath);
    if (parsedHooks) {
      const candidate = stripHindsightHooks(parsedHooks);
      if (candidate.changed) {
        strippedHooks = candidate;
      }
    }
  }

  const extraMcpServers = options.mcpServers;
  const hasExtraMcp =
    extraMcpServers !== undefined && Object.keys(extraMcpServers).length > 0;
  const rawMcpConfig =
    hasExtraMcp || options.enabled !== false
      ? readOptionalJsonObject(mcpConfigPath)
      : undefined;
  const hasDisabledSourceMcp =
    options.enabled !== false && hasDisabledMcpServer(rawMcpConfig);
  const needsMcpRewrite = hasExtraMcp || hasDisabledSourceMcp;

  if (!strippedHooks && !needsMcpRewrite) {
    return undefined;
  }

  try {
    const root = options.shadowRoot ?? resolveDefaultShadowRoot();
    ensurePrivateDir(root);
    const hashInput = options.scopeKey ? `${accountHome}\0${options.scopeKey}` : accountHome;
    const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 16);
    const shadowGeminiDir = path.join(root, `shadow-${process.pid}-${hash}`);
    const shadowConfigDir = path.join(shadowGeminiDir, "config");

    rebuildSymlinkTree(sourceGeminiDir, shadowGeminiDir, new Set(["config"]));

    const skippedConfigEntries = new Set<string>();
    if (strippedHooks) skippedConfigEntries.add("hooks.json");
    if (needsMcpRewrite) skippedConfigEntries.add("mcp_config.json");
    rebuildSymlinkTree(sourceConfigDir, shadowConfigDir, skippedConfigEntries);

    if (strippedHooks) {
      writePrivateFileAtomic(
        path.join(shadowConfigDir, "hooks.json"),
        `${JSON.stringify(strippedHooks.next, null, 2)}\n`,
        { unlinkExistingSymlink: true },
      );
    }

    if (needsMcpRewrite) {
      const mergedMcp = mergeMcpConfig(rawMcpConfig ?? {}, extraMcpServers ?? {});
      writePrivateFileAtomic(
        path.join(shadowConfigDir, "mcp_config.json"),
        `${JSON.stringify(mergedMcp, null, 2)}\n`,
        { unlinkExistingSymlink: true },
      );
    }

    return shadowGeminiDir;
  } catch (err) {
    log.debug("[opencode-agy-acp] failed to prepare shadow gemini dir:", err);
    return undefined;
  }
}
