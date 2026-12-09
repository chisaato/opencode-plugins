import type { ResolvedAgyAccount } from "../accounts/index.ts";
import { DEFAULT_ACCOUNT_ID } from "../accounts/index.ts";
import { log } from "../log.ts";
import { AgyAcpClient } from "./client.ts";
import type { AgySessionBindingStore } from "./session-map.ts";

export interface AgyLaunchOverrides {
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
  cleanup?: () => void;
}

export interface AgyLaunchContext {
  sessionKey?: string;
  cwd: string;
  isolated: boolean;
  isChildSession?: boolean;
}

export interface AgySessionPoolOptions {
  command?: string;
  bindingStore?: AgySessionBindingStore;
  prepareLaunch?: (
    account?: ResolvedAgyAccount,
    context?: AgyLaunchContext,
  ) => AgyLaunchOverrides;
  sessionIdleTtlMs?: number;
  subagentIdleTtlMs?: number;
  reaperIntervalMs?: number;
}

interface PoolEntry {
  client: AgyAcpClient;
  lastUsedAt: number;
  chain: Promise<void>;
  isChildSession: boolean;
  activeCount: number;
  cleanup?: () => void;
}

const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_SUBAGENT_IDLE_TTL_MS = 2 * 60_000;
const DEFAULT_REAPER_INTERVAL_MS = 60_000;

export class AgySessionPool {
  // 按 accountId -> sessionID -> cwd 三层隔离进程，确保切号后不复用旧账号的常驻子进程
  private readonly sessions = new Map<string, Map<string, Map<string, PoolEntry>>>();
  private reaper: NodeJS.Timeout | null = null;
  private readonly command: string;
  private readonly bindingStore?: AgySessionBindingStore;
  private readonly prepareLaunch?: (
    account?: ResolvedAgyAccount,
    context?: AgyLaunchContext,
  ) => AgyLaunchOverrides;
  private readonly sessionIdleTtlMs: number;
  private readonly subagentIdleTtlMs: number;
  private readonly reaperIntervalMs: number;

  constructor(optionsOrCommand: string | AgySessionPoolOptions = {}) {
    if (typeof optionsOrCommand === "string") {
      this.command = optionsOrCommand;
      this.sessionIdleTtlMs = DEFAULT_SESSION_IDLE_TTL_MS;
      this.subagentIdleTtlMs = DEFAULT_SUBAGENT_IDLE_TTL_MS;
      this.reaperIntervalMs = DEFAULT_REAPER_INTERVAL_MS;
    } else {
      this.command = optionsOrCommand.command ?? "agy";
      this.bindingStore = optionsOrCommand.bindingStore;
      this.prepareLaunch = optionsOrCommand.prepareLaunch;
      this.sessionIdleTtlMs =
        optionsOrCommand.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
      this.subagentIdleTtlMs =
        optionsOrCommand.subagentIdleTtlMs ?? DEFAULT_SUBAGENT_IDLE_TTL_MS;
      this.reaperIntervalMs =
        optionsOrCommand.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    }
  }

  private ensureReaper(): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [accountId, bySession] of this.sessions.entries()) {
        for (const [sessionID, byCwd] of bySession.entries()) {
          for (const [cwd, entry] of byCwd.entries()) {
            if (entry.activeCount > 0) continue;
            const ttl = entry.isChildSession
              ? this.subagentIdleTtlMs
              : this.sessionIdleTtlMs;
            if (now - entry.lastUsedAt > ttl || !entry.client.isAlive) {
              byCwd.delete(cwd);
              void this.disposeEntry(entry);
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
    }, this.reaperIntervalMs);
    this.reaper.unref?.();
  }

  private async disposeEntry(entry: PoolEntry): Promise<void> {
    try {
      await entry.client.close();
    } catch (err) {
      log.debug("[opencode-agy-acp] close error", err);
    } finally {
      try {
        entry.cleanup?.();
      } catch (err) {
        log.debug("[opencode-agy-acp] cleanup error", err);
      }
    }
  }

  async runInSession<T>(
    sessionKey: string | undefined,
    cwd: string,
    isolated: boolean,
    fn: (client: AgyAcpClient) => Promise<T>,
    account?: ResolvedAgyAccount,
    options: { isChildSession?: boolean } = {},
  ): Promise<T> {
    const isChildSession = options.isChildSession ?? false;

    if (isolated || !sessionKey) {
      const launch =
        this.prepareLaunch?.(account, {
          sessionKey,
          cwd,
          isolated,
          isChildSession,
        }) ?? {};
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
        try {
          launch.cleanup?.();
        } catch (err) {
          log.debug("[opencode-agy-acp] ephemeral cleanup error", err);
        }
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
      if (entry) {
        void this.disposeEntry(entry);
      }
      const launch =
        this.prepareLaunch?.(account, {
          sessionKey,
          cwd,
          isolated,
          isChildSession,
        }) ?? {};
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
        isChildSession,
        activeCount: 0,
        cleanup: launch.cleanup,
      };
      byCwd.set(cwd, entry);
      this.ensureReaper();
    } else if (isChildSession && !entry.isChildSession) {
      entry.isChildSession = true;
    }

    const currentEntry = entry;
    const run = currentEntry.chain.then(async () => {
      currentEntry.activeCount += 1;
      currentEntry.lastUsedAt = Date.now();
      try {
        return await fn(currentEntry.client);
      } finally {
        currentEntry.activeCount = Math.max(0, currentEntry.activeCount - 1);
        currentEntry.lastUsedAt = Date.now();
      }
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

  async closeSession(
    sessionID: string,
    options: { keepCwd?: string } = {},
  ): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [accountId, bySession] of this.sessions.entries()) {
      const byCwd = bySession.get(sessionID);
      if (!byCwd) continue;
      for (const [cwd, entry] of byCwd.entries()) {
        if (options.keepCwd && cwd === options.keepCwd) continue;
        byCwd.delete(cwd);
        closing.push(this.disposeEntry(entry));
      }
      if (byCwd.size === 0) {
        bySession.delete(sessionID);
      }
      if (bySession.size === 0) {
        this.sessions.delete(accountId);
      }
    }
    await Promise.all(closing);
  }

  async closeAccount(accountId: string): Promise<void> {
    const bySession = this.sessions.get(accountId);
    if (!bySession) return;
    this.sessions.delete(accountId);
    const closing: Promise<void>[] = [];
    for (const byCwd of bySession.values()) {
      for (const entry of byCwd.values()) {
        closing.push(this.disposeEntry(entry));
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
          closing.push(this.disposeEntry(entry));
        }
      }
    }
    this.sessions.clear();
    await Promise.all(closing);
  }
}
