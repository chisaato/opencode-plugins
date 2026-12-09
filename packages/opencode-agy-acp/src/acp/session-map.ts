import { log } from "../log.ts";

export interface SessionBindingStorage {
  readonly get: (key: string) => Promise<unknown>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

const KEY_PREFIX = "agy-session";
const MAX_TRACKED_SESSIONS = 2000;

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

  async get(accountId: string, openCodeSessionId: string, cwd: string): Promise<string | undefined> {
    const key = this.buildKey(accountId, openCodeSessionId, cwd);
    this.trackKey(openCodeSessionId, key);
    try {
      const value = await this.storage.get(key);
      return typeof value === "string" && value.trim() ? value.trim() : undefined;
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to read session binding", err);
      return undefined;
    }
  }

  async set(
    accountId: string,
    openCodeSessionId: string,
    cwd: string,
    agySessionId: string,
  ): Promise<void> {
    const key = this.buildKey(accountId, openCodeSessionId, cwd);
    this.trackKey(openCodeSessionId, key);
    try {
      await this.storage.set(key, agySessionId);
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to write session binding", err);
    }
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
