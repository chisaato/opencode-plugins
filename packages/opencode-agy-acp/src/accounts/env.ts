import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_STORAGE_SUBDIR } from "./types.ts";

const SSH_LOOPBACK_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

// 继承父环境时默认剔除外部 API Key / Vertex / ADC 变量，防止劫持 AGY OAuth 登录态与计费通道
export const CONFLICTING_AGY_AUTH_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "AGY_ADC_AUTH",
] as const;

const CONFLICTING_AGY_AUTH_ENV_SET = new Set<string>(CONFLICTING_AGY_AUTH_ENV_KEYS);

function stripConflictingAuthEnv(
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const win = platform === "win32";
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const lookupKey = win ? key.toUpperCase() : key;
    if (CONFLICTING_AGY_AUTH_ENV_SET.has(lookupKey)) continue;
    out[key] = value;
  }
  return out;
}

export interface ToolHomeEnvOptions {
  exists?: (candidatePath: string) => boolean;
  autoDetectExistingToolHomes?: boolean;
}

export interface AgyAccountEnvOptions extends ToolHomeEnvOptions {
  customEnv?: Record<string, string>;
}

function namedEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  win: boolean,
): string {
  if (!win) {
    const val = env[name];
    return typeof val === "string" ? val : "";
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  const val = key === undefined ? undefined : env[key];
  return typeof val === "string" ? val : "";
}

export function resolveRealHome(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const win = platform === "win32";
  const fromEnv = namedEnv(baseEnv, win ? "USERPROFILE" : "HOME", win).trim();
  if (fromEnv) {
    return (win ? path.win32 : path).resolve(fromEnv);
  }
  return os.homedir();
}

export function resolveOpenCodeConfigDir(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const win = platform === "win32";
  const p = win ? path.win32 : path;
  const explicit = namedEnv(baseEnv, "OPENCODE_CONFIG_DIR", win).trim();
  if (explicit) {
    return p.resolve(expandRealHomeTemplate(explicit, resolveRealHome(baseEnv, platform), platform));
  }
  const realHome = resolveRealHome(baseEnv, platform);
  const xdgConfig = namedEnv(baseEnv, "XDG_CONFIG_HOME", win).trim();
  const configBase = xdgConfig
    ? p.resolve(expandRealHomeTemplate(xdgConfig, realHome, platform))
    : p.join(realHome, ".config");
  return p.join(configBase, "opencode");
}

export function expandRealHomeTemplate(
  value: string,
  realHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  let expanded = value.replace(/\$\{REAL_HOME\}/g, realHome);
  if (expanded === "~") return realHome;
  if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = p.join(realHome, expanded.slice(2));
  }
  return expanded;
}

// 默认数据与可同步的配置分离；保留已有自定义相对路径的解析方式。
export function resolveStorageDir(
  configuredDir?: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  const realHome = resolveRealHome(baseEnv, platform);
  const raw = configuredDir?.trim();
  if (!raw || raw === DEFAULT_STORAGE_SUBDIR) {
    const win = platform === "win32";
    const dataHome = namedEnv(baseEnv, win ? "LOCALAPPDATA" : "XDG_DATA_HOME", win).trim();
    const base = dataHome && p.isAbsolute(dataHome)
      ? dataHome
      : win ? p.join(realHome, "AppData", "Local") : p.join(realHome, ".local", "share");
    return p.join(base, DEFAULT_STORAGE_SUBDIR);
  }
  const expanded = expandRealHomeTemplate(raw, realHome, platform);
  return p.resolve(resolveOpenCodeConfigDir(baseEnv, platform), expanded);
}

// 兼容保留旧导出名称
export function resolveStateRoot(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveStorageDir(undefined, baseEnv, platform);
}

export function resolveAccountsDir(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  return p.join(resolveStorageDir(undefined, baseEnv, platform), "accounts");
}

// 仅在真实 HOME 下实际存在对应工具目录且父环境未设置该变量时才回填，避免向宿主注入不存在的硬编码路径
export function buildToolHomeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: ToolHomeEnvOptions = {},
): Record<string, string> {
  if (options.autoDetectExistingToolHomes === false) {
    return {};
  }

  const exists = options.exists ?? existsSync;
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const home = resolveRealHome(baseEnv, platform);
  const xdg = (name: string, ...dflt: string[]) => namedEnv(baseEnv, name, win).trim() || p.join(home, ...dflt);

  const out: Record<string, string> = {};
  const setIfMissingAndExists = (key: string, candidatePath: string): boolean => {
    if (namedEnv(baseEnv, key, win)) return false;
    if (!exists(candidatePath)) return false;
    out[key] = candidatePath;
    return true;
  };

  const hasMiseConfig = setIfMissingAndExists("MISE_CONFIG_DIR", p.join(xdg("XDG_CONFIG_HOME", ".config"), "mise"));
  const hasMiseState = setIfMissingAndExists("MISE_STATE_DIR", p.join(xdg("XDG_STATE_HOME", ".local", "state"), "mise"));
  setIfMissingAndExists("RUSTUP_HOME", p.join(home, ".rustup"));
  setIfMissingAndExists("CARGO_HOME", p.join(home, ".cargo"));

  let hasMiseOther = false;
  if (!win) {
    const cacheRoot =
      platform === "darwin"
        ? xdg("XDG_CACHE_HOME", "Library", "Caches")
        : xdg("XDG_CACHE_HOME", ".cache");
    const hasMiseData = setIfMissingAndExists("MISE_DATA_DIR", p.join(xdg("XDG_DATA_HOME", ".local", "share"), "mise"));
    const hasMiseCache = setIfMissingAndExists("MISE_CACHE_DIR", p.join(cacheRoot, "mise"));
    hasMiseOther = hasMiseData || hasMiseCache;

    setIfMissingAndExists("ASDF_DATA_DIR", p.join(home, ".asdf"));
    setIfMissingAndExists("ASDF_CONFIG_FILE", p.join(home, ".asdfrc"));
    setIfMissingAndExists("VOLTA_HOME", p.join(home, ".volta"));
    setIfMissingAndExists("PYENV_ROOT", p.join(home, ".pyenv"));
    setIfMissingAndExists("RBENV_ROOT", p.join(home, ".rbenv"));
    setIfMissingAndExists("NODENV_ROOT", p.join(home, ".nodenv"));

    if (!namedEnv(baseEnv, "MISE_TILDE_HOME", win) && (hasMiseConfig || hasMiseState || hasMiseOther)) {
      out.MISE_TILDE_HOME = home;
    }
  }

  return out;
}

export function buildCustomBackfillEnv(
  customEnv: Record<string, string> | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (!customEnv) return {};
  const realHome = resolveRealHome(baseEnv, platform);
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(customEnv)) {
    const key = rawKey.trim();
    if (!key || typeof rawValue !== "string") continue;
    const value = rawValue.trim();
    if (!value) continue;
    out[key] = expandRealHomeTemplate(value, realHome, platform);
  }
  return out;
}

export function buildAgyAccountEnv(
  account: { isDefault: boolean; home: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options: AgyAccountEnvOptions = {},
): NodeJS.ProcessEnv {
  const disableAutoUpdate = baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true";
  const cleanBaseEnv = stripConflictingAuthEnv(baseEnv, platform);
  const customVars = buildCustomBackfillEnv(options.customEnv, baseEnv, platform);

  if (account.isDefault) {
    return {
      ...cleanBaseEnv,
      ...customVars,
      AGY_CLI_DISABLE_AUTO_UPDATE: disableAutoUpdate,
    };
  }

  return {
    ...cleanBaseEnv,
    ...buildToolHomeEnv(baseEnv, platform, options),
    ...customVars,
    HOME: account.home,
    ...(platform === "win32" ? { USERPROFILE: account.home } : {}),
    // 伪造 SSH_CONNECTION 强制 agy 跳过共享系统钥匙串，改用账号 HOME 下的 token 文件
    SSH_CONNECTION: SSH_LOOPBACK_CONNECTION,
    AGY_CLI_DISABLE_AUTO_UPDATE: disableAutoUpdate,
  };
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildLoginCommand(account: { isDefault: boolean; home: string }): string {
  if (account.isDefault) {
    return "agy acp --login";
  }
  return `HOME=${shellQuote(account.home)} SSH_CONNECTION="${SSH_LOOPBACK_CONNECTION}" agy acp --login`;
}
