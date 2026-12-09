import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveOpenCodeConfigDir, resolveStorageDir } from "./env.ts";
import {
  CONFIG_FILE_NAME,
  DEFAULT_STORAGE_SUBDIR,
  type AgyAccountConfigFile,
  type AgyAccountConfigView,
} from "./types.ts";

export function resolveConfigFilePath(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === "win32" ? path.win32 : path;
  return p.join(resolveOpenCodeConfigDir(baseEnv, platform), CONFIG_FILE_NAME);
}

function sanitizeEnvMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
  }
  return out;
}

export function readAccountConfigFile(configFilePath: string): AgyAccountConfigFile {
  let raw: string;
  try {
    raw = readFileSync(configFilePath, "utf8");
  } catch {
    return {};
  }

  try {
    const parsed = JSON.parse(raw) as Partial<AgyAccountConfigFile>;
    const out: AgyAccountConfigFile = {};
    if (typeof parsed.storageDir === "string" && parsed.storageDir.trim()) {
      out.storageDir = parsed.storageDir.trim();
    }
    if (typeof parsed.autoDetectExistingToolHomes === "boolean") {
      out.autoDetectExistingToolHomes = parsed.autoDetectExistingToolHomes;
    }
    if (typeof parsed.syncUsageOnActiveSession === "boolean") {
      out.syncUsageOnActiveSession = parsed.syncUsageOnActiveSession;
    }
    const envMap = sanitizeEnvMap(parsed.env);
    if (Object.keys(envMap).length > 0) {
      out.env = envMap;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeAccountConfigFile(
  configFilePath: string,
  patch: AgyAccountConfigFile,
): AgyAccountConfigFile {
  const existing = readAccountConfigFile(configFilePath);
  const next: AgyAccountConfigFile = { ...existing };

  if (patch.storageDir !== undefined) {
    const trimmed = patch.storageDir.trim();
    if (!trimmed || trimmed === DEFAULT_STORAGE_SUBDIR) {
      delete next.storageDir;
    } else {
      next.storageDir = trimmed;
    }
  }

  if (patch.autoDetectExistingToolHomes !== undefined) {
    next.autoDetectExistingToolHomes = patch.autoDetectExistingToolHomes;
  }

  if (patch.syncUsageOnActiveSession !== undefined) {
    next.syncUsageOnActiveSession = patch.syncUsageOnActiveSession;
  }

  if (patch.env !== undefined) {
    const cleaned = sanitizeEnvMap(patch.env);
    if (Object.keys(cleaned).length === 0) {
      delete next.env;
    } else {
      next.env = cleaned;
    }
  }

  mkdirSync(path.dirname(configFilePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmpPath, configFilePath);
  return next;
}

export interface ResolveAccountConfigOptions {
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  configFilePath?: string;
  storageDir?: string;
  autoDetectExistingToolHomes?: boolean;
  syncUsageOnActiveSession?: boolean;
  customEnv?: Record<string, string>;
}

export function resolveEffectiveAccountConfig(
  options: ResolveAccountConfigOptions = {},
): AgyAccountConfigView {
  const baseEnv = options.baseEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  const opencodeConfigDir = resolveOpenCodeConfigDir(baseEnv, platform);
  const configFilePath = options.configFilePath ?? resolveConfigFilePath(baseEnv, platform);
  const fileCfg = readAccountConfigFile(configFilePath);

  const envStorageOverride = baseEnv.OPENCODE_AGY_STORAGE_DIR?.trim();
  const storageDir =
    envStorageOverride ||
    options.storageDir?.trim() ||
    fileCfg.storageDir ||
    DEFAULT_STORAGE_SUBDIR;

  const autoDetectExistingToolHomes =
    options.autoDetectExistingToolHomes ?? fileCfg.autoDetectExistingToolHomes ?? true;

  const syncUsageOnActiveSession =
    options.syncUsageOnActiveSession ?? fileCfg.syncUsageOnActiveSession ?? true;

  const mergedEnv: Record<string, string> = {
    ...(fileCfg.env ?? {}),
    ...sanitizeEnvMap(options.customEnv),
  };

  return {
    configFilePath,
    opencodeConfigDir,
    storageDir,
    resolvedStorageDir: resolveStorageDir(storageDir, baseEnv, platform),
    autoDetectExistingToolHomes,
    syncUsageOnActiveSession,
    env: mergedEnv,
  };
}
