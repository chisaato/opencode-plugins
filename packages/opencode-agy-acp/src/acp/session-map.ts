import { log } from "../log.ts";

export interface SessionBindingStorage {
  readonly get: (key: string) => Promise<unknown>;
  readonly set: (key: string, value: string) => Promise<void>;
  readonly remove: (key: string) => Promise<void>;
}

const KEY_PREFIX = "agy-session";

export class AgySessionBindingStore {
  private readonly storage: SessionBindingStorage;

  constructor(storage: SessionBindingStorage) {
    this.storage = storage;
  }

  private buildKey(accountId: string, openCodeSessionId: string, cwd: string): string {
    return `${KEY_PREFIX}:${accountId}:${openCodeSessionId}:${cwd}`;
  }

  async get(accountId: string, openCodeSessionId: string, cwd: string): Promise<string | undefined> {
    try {
      const value = await this.storage.get(this.buildKey(accountId, openCodeSessionId, cwd));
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
    try {
      await this.storage.set(this.buildKey(accountId, openCodeSessionId, cwd), agySessionId);
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to write session binding", err);
    }
  }

  async remove(accountId: string, openCodeSessionId: string, cwd: string): Promise<void> {
    try {
      await this.storage.remove(this.buildKey(accountId, openCodeSessionId, cwd));
    } catch (err) {
      log.debug("[opencode-agy-acp] failed to remove session binding", err);
    }
  }
}
