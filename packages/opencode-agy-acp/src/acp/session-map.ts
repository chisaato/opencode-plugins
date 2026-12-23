import { log } from "../log.ts";

export interface SessionBindingStorage {
  readonly get: (key: string) => Promise<unknown>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

export interface AgySessionBindingRecord {
  agySessionId: string;
  watermarkCount?: number;
  boundaryFingerprint?: string;
  systemPromptHash?: string;
  systemPromptUpdates?: number;
  compactionCount?: number;
  pendingOwnTurn?: boolean;
}

const KEY_PREFIX = "agy-session";
const MAX_TRACKED_SESSIONS = 2000;

function readNonNegativeInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// 兼容解析新版 JSON 记录与存量旧版裸 UUID 字符串
function parseSessionBindingRecord(raw: unknown): AgySessionBindingRecord | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const agySessionId = readOptionalString(parsed.agySessionId);
      if (!agySessionId) return undefined;

      const watermarkCount = readNonNegativeInt(parsed.watermarkCount);
      const boundaryFingerprint = readOptionalString(parsed.boundaryFingerprint);
      const systemPromptHash = readOptionalString(parsed.systemPromptHash);
      const systemPromptUpdates = readNonNegativeInt(parsed.systemPromptUpdates);
      const compactionCount = readNonNegativeInt(parsed.compactionCount);
      const pendingOwnTurn =
        typeof parsed.pendingOwnTurn === "boolean" ? parsed.pendingOwnTurn : undefined;

      return {
        agySessionId,
        ...(watermarkCount !== undefined ? { watermarkCount } : {}),
        ...(boundaryFingerprint ? { boundaryFingerprint } : {}),
        ...(systemPromptHash ? { systemPromptHash } : {}),
        ...(systemPromptUpdates !== undefined ? { systemPromptUpdates } : {}),
        ...(compactionCount !== undefined ? { compactionCount } : {}),
        ...(pendingOwnTurn !== undefined ? { pendingOwnTurn } : {}),
      };
    } catch {
      return { agySessionId: trimmed };
    }
  }

  return { agySessionId: trimmed };
}

export class AgySessionBindingStore {
  private readonly storage: SessionBindingStorage;
  private readonly keysBySession = new Map<string, Set<string>>();

  constructor(storage: SessionBindingStorage) {
    this.storage = storage;
  }

  private buildKey(accountId: string, openCodeSessionId: string, cwd: string): string {
    return `${KEY_PREFIX}:${accountId}:${openCodeSessionId}:${cwd}`;
  }

  private trackKey(openCodeSessionId: string, key: string): void {
    let keys = this.keysBySession.get(openCodeSessionId);
    if (keys) {
      this.keysBySession.delete(openCodeSessionId);
    } else {
      if (this.keysBySession.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.keysBySession.keys().next().value;
        if (oldest) this.keysBySession.delete(oldest);
      }
      keys = new Set<string>();
    }
    keys.add(key);
    this.keysBySession.set(openCodeSessionId, keys);
  }

  async getRecord(
    accountId: string,
    openCodeSessionId: string,
    cwd: string,
  ): Promise<AgySessionBindingRecord | undefined> {
    const key = this.buildKey(accountId, openCodeSessionId, cwd);
    this.trackKey(openCodeSessionId, key);
    try {
      const value = await this.storage.get(key);
      return parseSessionBindingRecord(value);
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to read session binding", err);
      return undefined;
    }
  }

  async get(accountId: string, openCodeSessionId: string, cwd: string): Promise<string | undefined> {
    const record = await this.getRecord(accountId, openCodeSessionId, cwd);
    return record?.agySessionId;
  }

  async setRecord(
    accountId: string,
    openCodeSessionId: string,
    cwd: string,
    record: AgySessionBindingRecord,
  ): Promise<void> {
    const key = this.buildKey(accountId, openCodeSessionId, cwd);
    this.trackKey(openCodeSessionId, key);
    try {
      await this.storage.set(key, JSON.stringify(record));
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to write session binding", err);
    }
  }

  async set(
    accountId: string,
    openCodeSessionId: string,
    cwd: string,
    agySessionId: string,
  ): Promise<void> {
    await this.setRecord(accountId, openCodeSessionId, cwd, { agySessionId });
  }

  async remove(accountId: string, openCodeSessionId: string, cwd: string): Promise<void> {
    const key = this.buildKey(accountId, openCodeSessionId, cwd);
    const keys = this.keysBySession.get(openCodeSessionId);
    keys?.delete(key);
    if (keys && keys.size === 0) {
      this.keysBySession.delete(openCodeSessionId);
    }
    try {
      await this.storage.remove(key);
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to remove session binding", err);
    }
  }

  async removeSession(openCodeSessionId: string): Promise<void> {
    const keys = this.keysBySession.get(openCodeSessionId);
    if (!keys || keys.size === 0) return;
    this.keysBySession.delete(openCodeSessionId);
    await Promise.all(
      [...keys].map((key) =>
        this.storage.remove(key).catch((err) => {
          log.debug("[opencode-agy-acp] failed to remove session binding", err);
        }),
      ),
    );
  }
}
