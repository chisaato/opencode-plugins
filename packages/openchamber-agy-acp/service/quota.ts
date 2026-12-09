import {
  fetchAccountQuota,
  formatAgyCredentialLabel,
  type AgyAccountQuotaSnapshot,
  type AgyAccountStore,
  type AgyAccountView,
  type AgyQuotaBucket,
} from "@misakacloud/opencode-agy-acp/accounts";
import {
  QUOTA_PROVIDER_ERROR_MESSAGE_MAX,
  QUOTA_PROVIDER_LABEL_MAX,
  QUOTA_PROVIDER_WINDOWS_MAX,
  type QuotaProviderUsageData,
  type QuotaProviderWindow,
} from "@openchamber/sdk";

const DEFAULT_QUOTA_REFRESH_TTL_MS = 3 * 60_000;
const DEFAULT_LIVE_FETCH_TIMEOUT_MS = 15_000;

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  return max > 3 ? `${text.slice(0, max - 3)}...` : text.slice(0, max);
}

function formatPlanLabel(account: AgyAccountView): string {
  const tier = account.quota?.tier?.trim();
  const base = formatAgyCredentialLabel(account);
  const raw = tier ? `${base} · ${tier}` : base;
  return truncateText(raw, QUOTA_PROVIDER_LABEL_MAX);
}

function shortenGroupName(name: string): string {
  if (/gemini/i.test(name)) return "Gemini";
  if (/claude|gpt|3p/i.test(name)) return "Claude & GPT";
  return name.trim() || "AGY";
}

function formatWindowName(bucket: AgyQuotaBucket): string {
  if (bucket.window === "5h") return "5h";
  if (bucket.window === "weekly") return "Weekly";
  return bucket.name.trim() || bucket.id;
}

function toWindowSeconds(bucket: AgyQuotaBucket): number | null {
  if (bucket.window === "5h") return 5 * 3600;
  if (bucket.window === "weekly") return 7 * 86400;
  return null;
}

function toUsedPercent(bucket: AgyQuotaBucket): number | null {
  if (bucket.remainingFraction === null || !Number.isFinite(bucket.remainingFraction)) {
    return null;
  }
  const used = (1 - bucket.remainingFraction) * 100;
  return Math.max(0, Math.min(100, Math.round(used * 10) / 10));
}

function toResetAt(bucket: AgyQuotaBucket): number | null {
  if (!bucket.resetTime) return null;
  const parsed = Date.parse(bucket.resetTime);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function buildQuotaFromAccount(
  account: AgyAccountView,
  snapshotOverride?: AgyAccountQuotaSnapshot,
): QuotaProviderUsageData {
  const planLabel = formatPlanLabel(account);
  const snapshot = snapshotOverride ?? account.quota;
  if (!snapshot || snapshot.groups.length === 0) {
    if (account.status === "unauthenticated" || account.status === "expired") {
      return {
        ok: false,
        configured: false,
        planLabel,
        error: "当前激活账号尚未登录，请先在 AGY 账号页完成登录",
        usage: null,
      };
    }
    if (snapshot?.lastError) {
      return {
        ok: false,
        configured: true,
        planLabel,
        error: truncateText(snapshot.lastError, QUOTA_PROVIDER_ERROR_MESSAGE_MAX),
        usage: null,
      };
    }
    return {
      ok: false,
      configured: true,
      planLabel,
      error: "尚未查询用量缓存，请先在 AGY 账号页点击「查询用量」或完成一次 AGY 对话",
      usage: null,
    };
  }

  const windows: Record<string, QuotaProviderWindow> = {};
  for (const group of snapshot.groups) {
    const prefix = shortenGroupName(group.name);
    for (const bucket of group.buckets) {
      if (Object.keys(windows).length >= QUOTA_PROVIDER_WINDOWS_MAX) break;
      const baseKey = `${prefix} · ${formatWindowName(bucket)}`;
      const key = baseKey in windows ? `${baseKey} (${bucket.id})` : baseKey;
      windows[key] = {
        usedPercent: toUsedPercent(bucket),
        windowSeconds: toWindowSeconds(bucket),
        resetAt: toResetAt(bucket),
      };
    }
  }

  if (Object.keys(windows).length === 0) {
    return {
      ok: false,
      configured: true,
      planLabel,
      error: "当前激活账号暂无可用配额窗口",
      usage: null,
    };
  }

  return {
    ok: true,
    configured: true,
    planLabel,
    usage: { windows },
  };
}

export function buildActiveAccountQuotaResponse(store: AgyAccountStore): QuotaProviderUsageData {
  const accounts = store.listAccounts();
  const active = accounts.find((item) => item.active) ?? accounts[0];
  if (!active) {
    return {
      ok: false,
      configured: false,
      error: "未找到激活的 Antigravity 账号",
      usage: null,
    };
  }
  return buildQuotaFromAccount(active);
}

export interface ResolveActiveQuotaOptions {
  fetchQuota?: (store: AgyAccountStore, accountId: string) => Promise<AgyAccountQuotaSnapshot>;
  nowMs?: number;
  refreshTtlMs?: number;
  liveTimeoutMs?: number;
  inFlight?: Map<string, Promise<AgyAccountQuotaSnapshot>>;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`查询 Antigravity 用量超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function resolveActiveAccountQuotaResponse(
  store: AgyAccountStore,
  options: ResolveActiveQuotaOptions = {},
): Promise<QuotaProviderUsageData> {
  const nowMs = options.nowMs ?? Date.now();
  const refreshTtlMs = options.refreshTtlMs ?? DEFAULT_QUOTA_REFRESH_TTL_MS;
  const liveTimeoutMs = options.liveTimeoutMs ?? DEFAULT_LIVE_FETCH_TIMEOUT_MS;
  const accounts = store.listAccounts(nowMs);
  const active = accounts.find((item) => item.active) ?? accounts[0];
  if (!active) {
    return {
      ok: false,
      configured: false,
      error: "未找到激活的 Antigravity 账号",
      usage: null,
    };
  }

  const cached = active.quota;
  const hasCachedWindows = Boolean(cached && cached.groups.length > 0);
  if (active.status === "unauthenticated" || active.status === "expired") {
    return hasCachedWindows ? buildQuotaFromAccount(active) : buildQuotaFromAccount(active);
  }

  const isFresh =
    hasCachedWindows && cached && cached.fetchedAt > 0 && nowMs - cached.fetchedAt < refreshTtlMs;
  if (isFresh) {
    return buildQuotaFromAccount(active);
  }

  const fetcher =
    options.fetchQuota ??
    ((s: AgyAccountStore, accountId: string) =>
      fetchAccountQuota(s, accountId, { source: "manual", timeoutMs: liveTimeoutMs }));

  const inFlight = options.inFlight;
  let pending = inFlight?.get(active.id);
  if (!pending) {
    pending = withTimeout(fetcher(store, active.id), liveTimeoutMs).finally(() => {
      inFlight?.delete(active.id);
    });
    inFlight?.set(active.id, pending);
  }

  try {
    const freshSnapshot = await pending;
    const refreshedAccount =
      store.listAccounts().find((item) => item.id === active.id) ?? active;
    return buildQuotaFromAccount(refreshedAccount, freshSnapshot);
  } catch (err) {
    if (hasCachedWindows) {
      return buildQuotaFromAccount(active);
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      configured: true,
      planLabel: formatPlanLabel(active),
      error: truncateText(message, QUOTA_PROVIDER_ERROR_MESSAGE_MAX),
      usage: null,
    };
  }
}
