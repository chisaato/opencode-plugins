import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { inspectAccountStatus } from "./inspect.ts";
import type { AgyAccountStore } from "./store.ts";
import type {
  AgyAccountQuotaSnapshot,
  AgyQuotaBucket,
  AgyQuotaGroup,
  AgyQuotaSource,
} from "./types.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_USAGE_TIMEOUT_MS = 25_000;
const DEFAULT_ACTIVE_SYNC_COOLDOWN_MS = 10 * 60_000;

export type UsageCommandRunner = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface FetchAccountQuotaOptions {
  command?: string;
  source?: AgyQuotaSource;
  timeoutMs?: number;
  nowMs?: number;
  execCommand?: UsageCommandRunner;
}

export interface ActiveUsageSyncOptions extends FetchAccountQuotaOptions {
  cooldownMs?: number;
}

function accountQuotaFileName(accountId: string): string {
  if (
    /^[A-Za-z0-9._-]{1,120}$/.test(accountId) &&
    accountId !== "." &&
    accountId !== ".." &&
    !accountId.startsWith(".")
  ) {
    return `${accountId}.json`;
  }
  const digest = createHash("sha256").update(accountId).digest("hex").slice(0, 32);
  return `enc_${digest}.json`;
}

function accountQuotaFilePath(usageDir: string, accountId: string): string {
  return path.join(usageDir, accountQuotaFileName(accountId));
}

function sanitizeResetTime(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed) || parsed <= 0) return undefined;
  return raw;
}

function sanitizeSnapshot(accountId: string, raw: unknown): AgyAccountQuotaSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Partial<AgyAccountQuotaSnapshot>;
  const groups: AgyQuotaGroup[] = [];
  if (Array.isArray(obj.groups)) {
    for (const g of obj.groups) {
      if (!g || typeof g !== "object" || Array.isArray(g)) continue;
      const gObj = g as { name?: unknown; description?: unknown; buckets?: unknown };
      if (typeof gObj.name !== "string" || !gObj.name.trim()) continue;
      const buckets: AgyQuotaBucket[] = [];
      if (Array.isArray(gObj.buckets)) {
        for (const b of gObj.buckets) {
          if (!b || typeof b !== "object" || Array.isArray(b)) continue;
          const bObj = b as {
            id?: unknown;
            name?: unknown;
            window?: unknown;
            remainingFraction?: unknown;
            resetTime?: unknown;
            description?: unknown;
            disabled?: unknown;
          };
          if (typeof bObj.id !== "string" || !bObj.id.trim()) continue;
          const remaining =
            typeof bObj.remainingFraction === "number" && Number.isFinite(bObj.remainingFraction)
              ? Math.max(0, Math.min(1, bObj.remainingFraction))
              : null;
          buckets.push({
            id: bObj.id,
            name: typeof bObj.name === "string" ? bObj.name : bObj.id,
            window: typeof bObj.window === "string" ? bObj.window : "",
            remainingFraction: remaining,
            ...(typeof bObj.resetTime === "string" && bObj.resetTime ? { resetTime: bObj.resetTime } : {}),
            ...(typeof bObj.description === "string" && bObj.description
              ? { description: bObj.description }
              : {}),
            ...(bObj.disabled === true ? { disabled: true } : {}),
          });
        }
      }
      groups.push({
        name: gObj.name,
        ...(typeof gObj.description === "string" && gObj.description
          ? { description: gObj.description }
          : {}),
        buckets,
      });
    }
  }

  return {
    accountId: typeof obj.accountId === "string" && obj.accountId ? obj.accountId : accountId,
    fetchedAt: typeof obj.fetchedAt === "number" && Number.isFinite(obj.fetchedAt) ? obj.fetchedAt : 0,
    source: obj.source === "active_session" ? "active_session" : "manual",
    ...(typeof obj.tier === "string" && obj.tier.trim() ? { tier: obj.tier.trim() } : {}),
    groups,
    ...(typeof obj.lastError === "string" && obj.lastError ? { lastError: obj.lastError } : {}),
    ...(typeof obj.lastErrorAt === "number" && Number.isFinite(obj.lastErrorAt)
      ? { lastErrorAt: obj.lastErrorAt }
      : {}),
  };
}

export function readQuotaSnapshot(usageDir: string, accountId: string): AgyAccountQuotaSnapshot | null {
  try {
    const raw = readFileSync(accountQuotaFilePath(usageDir, accountId), "utf8");
    return sanitizeSnapshot(accountId, JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveQuotaSnapshot(
  usageDir: string,
  snapshot: AgyAccountQuotaSnapshot,
): AgyAccountQuotaSnapshot {
  mkdirSync(usageDir, { recursive: true, mode: 0o700 });
  const target = accountQuotaFilePath(usageDir, snapshot.accountId);
  const tmpPath = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, target);
  return snapshot;
}

export function deleteQuotaSnapshot(usageDir: string, accountId: string): void {
  try {
    rmSync(accountQuotaFilePath(usageDir, accountId), { force: true });
  } catch {
    // ignore cleanup errors
  }
}

export function recordQuotaTierSnapshot(
  usageDir: string,
  accountId: string,
  tier: string,
): AgyAccountQuotaSnapshot | null {
  const trimmed = tier.trim();
  if (!trimmed) return null;
  const existing = readQuotaSnapshot(usageDir, accountId);
  if (existing?.tier === trimmed) return existing;
  const next: AgyAccountQuotaSnapshot = existing
    ? { ...existing, tier: trimmed }
    : {
        accountId,
        fetchedAt: 0,
        source: "active_session",
        tier: trimmed,
        groups: [],
      };
  return saveQuotaSnapshot(usageDir, next);
}

export function recordQuotaErrorSnapshot(
  usageDir: string,
  accountId: string,
  message: string,
  nowMs = Date.now(),
): AgyAccountQuotaSnapshot {
  const existing = readQuotaSnapshot(usageDir, accountId);
  const next: AgyAccountQuotaSnapshot = existing
    ? { ...existing, lastError: message, lastErrorAt: nowMs }
    : {
        accountId,
        fetchedAt: 0,
        source: "manual",
        groups: [],
        lastError: message,
        lastErrorAt: nowMs,
      };
  return saveQuotaSnapshot(usageDir, next);
}

interface RawUsageCommandBucket {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
  disabled?: unknown;
}

interface RawUsageCommandGroup {
  name?: unknown;
  description?: unknown;
  buckets?: unknown;
}

interface RawUsageCliOutput {
  status?: unknown;
  error?: unknown;
  response?: unknown;
  command?: {
    name?: unknown;
    data?: {
      groups?: unknown;
    };
  };
}

function parseJsonPayload(stdout: string): RawUsageCliOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("agy 未返回用量输出");
  }
  try {
    return JSON.parse(trimmed) as RawUsageCliOutput;
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate.startsWith("{")) continue;
      try {
        return JSON.parse(candidate) as RawUsageCliOutput;
      } catch {
        // continue scanning
      }
    }
    throw new Error("无法解析 agy /usage 返回的 JSON 数据");
  }
}

export function parseAgyUsageOutput(
  stdout: string,
  accountId: string,
  source: AgyQuotaSource,
  nowMs = Date.now(),
): AgyAccountQuotaSnapshot {
  const data = parseJsonPayload(stdout);
  if (data.status !== "SUCCESS") {
    const msg =
      (typeof data.error === "string" && data.error.trim()) ||
      (typeof data.response === "string" && data.response.trim()) ||
      `agy /usage 返回状态: ${String(data.status ?? "unknown")}`;
    if (/GEMINI_API_KEY|api[ _-]?key/i.test(msg)) {
      throw new Error("当前使用 API Key 模式，仅 Google 账号登录支持查询订阅配额");
    }
    throw new Error(msg);
  }

  if (data.command?.name !== "usage" || !Array.isArray(data.command.data?.groups)) {
    throw new Error("agy 未返回有效的 usage 配额数据结构");
  }

  const groups: AgyQuotaGroup[] = [];
  for (const rawGroup of data.command.data.groups as RawUsageCommandGroup[]) {
    if (!rawGroup || typeof rawGroup.name !== "string" || !rawGroup.name.trim()) continue;
    const rawBuckets = Array.isArray(rawGroup.buckets) ? (rawGroup.buckets as RawUsageCommandBucket[]) : [];
    const buckets: AgyQuotaBucket[] = [];
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket.id !== "string" || !rawBucket.id.trim()) continue;
      const disabled = rawBucket.disabled === true;
      const hasFraction =
        typeof rawBucket.remaining_fraction === "number" &&
        Number.isFinite(rawBucket.remaining_fraction);
      if (!disabled && !hasFraction) continue;
      const remainingFraction = disabled
        ? null
        : Math.max(0, Math.min(1, rawBucket.remaining_fraction as number));
      const resetTime = disabled ? undefined : sanitizeResetTime(rawBucket.reset_time);
      buckets.push({
        id: rawBucket.id.trim(),
        name: typeof rawBucket.name === "string" && rawBucket.name.trim() ? rawBucket.name.trim() : rawBucket.id.trim(),
        window: typeof rawBucket.window === "string" ? rawBucket.window.trim() : "",
        remainingFraction,
        ...(resetTime ? { resetTime } : {}),
        ...(typeof rawBucket.description === "string" && rawBucket.description.trim()
          ? { description: rawBucket.description.trim() }
          : {}),
        ...(disabled ? { disabled: true } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({
        name: rawGroup.name.trim(),
        ...(typeof rawGroup.description === "string" && rawGroup.description.trim()
          ? { description: rawGroup.description.trim() }
          : {}),
        buckets,
      });
    }
  }

  if (groups.length === 0) {
    throw new Error("agy 未返回任何模型配额窗口");
  }

  return {
    accountId,
    fetchedAt: nowMs,
    source,
    groups,
  };
}

const defaultRunner: UsageCommandRunner = async (command, args, options) => {
  const result = await execFileAsync(command, args, {
    env: options.env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
  });
  return {
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
};

export async function fetchAccountQuota(
  store: AgyAccountStore,
  idOrLabel?: string,
  options: FetchAccountQuotaOptions = {},
): Promise<AgyAccountQuotaSnapshot> {
  const account = store.resolveAccount(idOrLabel);
  const nowMs = options.nowMs ?? Date.now();
  const inspection = inspectAccountStatus({ isDefault: account.isDefault, home: account.home }, nowMs);

  if (inspection.status === "unauthenticated") {
    throw new Error(
      `账号 "${account.label}" 尚未登录，请先导入 Token 或在终端执行登录命令后再查询用量`,
    );
  }
  if (inspection.status === "expired") {
    throw new Error(
      `账号 "${account.label}" 凭证已过期且缺少 refresh_token，请重新登录或导入新 Token`,
    );
  }

  const command = options.command ?? "agy";
  const runner = options.execCommand ?? defaultRunner;
  const source = options.source ?? "manual";
  const existing = store.getQuota(account.id);

  try {
    const res = await runner(command, ["-p", "/usage", "--output-format", "json"], {
      env: account.env,
      timeout: options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const parsed = parseAgyUsageOutput(res.stdout, account.id, source, nowMs);
    const latestExisting = store.getQuota(account.id) ?? existing;
    const merged: AgyAccountQuotaSnapshot = {
      ...parsed,
      ...(latestExisting?.tier ? { tier: latestExisting.tier } : {}),
    };
    return store.saveQuota(merged);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    store.recordQuotaError(account.id, message, nowMs);
    throw err;
  }
}

const inFlightActiveUsage = new Map<string, Promise<AgyAccountQuotaSnapshot | null>>();

export function maybeRefreshActiveAccountQuota(
  store: AgyAccountStore,
  accountId: string,
  options: ActiveUsageSyncOptions = {},
): Promise<AgyAccountQuotaSnapshot | null> {
  const key = `${store.usageDir}\0${accountId}`;
  const existingTask = inFlightActiveUsage.get(key);
  if (existingTask) return existingTask;

  const nowMs = options.nowMs ?? Date.now();
  const cooldownMs = options.cooldownMs ?? DEFAULT_ACTIVE_SYNC_COOLDOWN_MS;
  const current = store.getQuota(accountId);
  if (current && current.fetchedAt > 0 && nowMs - current.fetchedAt < cooldownMs) {
    return Promise.resolve(current);
  }

  const task = fetchAccountQuota(store, accountId, {
    ...options,
    source: "active_session",
    nowMs,
  })
    .catch(() => null)
    .finally(() => {
      if (inFlightActiveUsage.get(key) === task) {
        inFlightActiveUsage.delete(key);
      }
    });

  inFlightActiveUsage.set(key, task);
  return task;
}
