import type { ResolvedAgyAccount } from "../accounts/index.ts";
import { DEFAULT_ACCOUNT_ID } from "../accounts/index.ts";
import { log } from "../log.ts";
import { AgyAcpClient } from "./client.ts";
import type { AgySessionBindingStore } from "./session-map.ts";

export interface AgyLaunchOverrides {
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
}

export interface AgySessionPoolOptions {
  command?: string;
  bindingStore?: AgySessionBindingStore;
  prepareLaunch?: (account?: ResolvedAgyAccount) => AgyLaunchOverrides;
}

interface PoolEntry {
  client: AgyAcpClient;
  lastUsedAt: number;
  chain: Promise<void>;
}

const SESSION_IDLE_TTL_MS = 30 * 60_000;

export class AgySessionPool {
  // 按 accountId -> sessionID -> cwd 三层隔离进程，确保切号后不复用旧账号的常驻子进程
  private readonly sessions = new Map<string, Map<string, Map<string, PoolEntry>>>();
  private reaper: NodeJS.Timeout | null = null;
  private readonly command: string;
  private readonly bindingStore?: AgySessionBindingStore;
  private readonly prepareLaunch?: (account?: ResolvedAgyAccount) => AgyLaunchOverrides;

  constructor(optionsOrCommand: string | AgySessionPoolOptions = {}) {
    if (typeof optionsOrCommand === "string") {
      this.command = optionsOrCommand;
    } else {
      this.command = optionsOrCommand.command ?? "agy";
      this.bindingStore = optionsOrCommand.bindingStore;
      this.prepareLaunch = optionsOrCommand.prepareLaunch;
    }
  }

  private ensureReaper(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [accountId, bySession] of this.sessions.entries()) {
        for (const [sessionID, byCwd] of bySession.entries()) {
          for (const [cwd, entry] of byCwd.entries()) {
            if (now - entry.lastUsedAt > SESSION_IDLE_TTL_MS || !entry.client.isAlive) {
              byCwd.delete(cwd);
              void entry.client.close();
            }
          }
          if (byCwd.size === 0) {
            bySession.delete(sessionID);
          }
        }
        if (bySession.size === 0) {
          this.sessions.delete(accountId);
        }
      }
      if (this.sessions.size === 0 && this.reaper) {
        clearInterval(this.reaper);
        this.reaper = null;
      }
    }, 60_000);
    this.reaper.unref?.();
  }

  async runInSession<T>(
    sessionKey: string | undefined,
    cwd: string,
    isolated: boolean,
    fn: (client: AgyAcpClient) => Promise<T>,
    account?: ResolvedAgyAccount,
  ): Promise<T> {
    const launch = this.prepareLaunch?.(account) ?? {};

    if (isolated || !sessionKey) {
      const ephemeral = new AgyAcpClient(cwd, {
        command: this.command,
        account,
        extraArgs: launch.extraArgs,
        extraEnv: launch.extraEnv,
      });
      try {
        return await fn(ephemeral);
      } finally {
        await ephemeral.close();
      }
    }

    const accountId = account?.id ?? DEFAULT_ACCOUNT_ID;
    let bySession = this.sessions.get(accountId);
    if (!bySession) {
      bySession = new Map();
      this.sessions.set(accountId, bySession);
    }

    let byCwd = bySession.get(sessionKey);
    if (!byCwd) {
      byCwd = new Map();
      bySession.set(sessionKey, byCwd);
    }

    let entry = byCwd.get(cwd);
    if (!entry || !entry.client.isAlive) {
      const persistedSessionId = this.bindingStore
        ? await this.bindingStore.get(accountId, sessionKey, cwd)
        : undefined;
      const bindingStore = this.bindingStore;

      entry = {
        client: new AgyAcpClient(cwd, {
          command: this.command,
          account,
          persistedSessionId,
          onSessionCreated: bindingStore
            ? (agySessionId) => bindingStore.set(accountId, sessionKey, cwd, agySessionId)
            : undefined,
          extraArgs: launch.extraArgs,
          extraEnv: launch.extraEnv,
        }),
        lastUsedAt: Date.now(),
        chain: Promise.resolve(),
      };
      byCwd.set(cwd, entry);
      this.ensureReaper();
    }

    const currentEntry = entry;
    const run = currentEntry.chain.then(async () => {
      currentEntry.lastUsedAt = Date.now();
      return fn(currentEntry.client);
    });
    currentEntry.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async cancelSession(sessionID: string): Promise<boolean> {
    const clients: AgyAcpClient[] = [];
    for (const bySession of this.sessions.values()) {
      const byCwd = bySession.get(sessionID);
      if (byCwd) {
        for (const entry of byCwd.values()) {
          clients.push(entry.client);
        }
      }
    }
    if (clients.length === 0) return false;
    await Promise.all(clients.map((client) => client.cancel()));
    return true;
  }

  async closeAccount(accountId: string): Promise<void> {
    const bySession = this.sessions.get(accountId);
    if (!bySession) return;
    this.sessions.delete(accountId);
    const closing: Promise<void>[] = [];
    for (const byCwd of bySession.values()) {
      for (const entry of byCwd.values()) {
        closing.push(
          entry.client.close().catch((err) => log.debug("[opencode-agy-acp] close error", err)),
        );
      }
    }
    await Promise.all(closing);
  }

  async closeAll(): Promise<void> {
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    const closing: Promise<void>[] = [];
    for (const bySession of this.sessions.values()) {
      for (const byCwd of bySession.values()) {
        for (const entry of byCwd.values()) {
          closing.push(
            entry.client.close().catch((err) => log.debug("[opencode-agy-acp] close error", err)),
          );
        }
      }
    }
    this.sessions.clear();
    await Promise.all(closing);
  }
}
