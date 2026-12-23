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
  oneshotIdleTtlMs?: number;
  reaperIntervalMs?: number;
}

interface DisposableClient {
  client: AgyAcpClient;
  cleanup?: () => void;
}

interface PoolEntry extends DisposableClient {
  lastUsedAt: number;
  chain: Promise<void>;
  isChildSession: boolean;
  activeCount: number;
}

const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60_000;
const DEFAULT_SUBAGENT_IDLE_TTL_MS = 2 * 60_000;
const DEFAULT_ONESHOT_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_REAPER_INTERVAL_MS = 60_000;

export class AgySessionPool {
  // 按 accountId -> sessionID -> cwd 三层隔离进程，确保切号后不复用旧账号的常驻子进程
  private readonly sessions = new Map<string, Map<string, Map<string, PoolEntry>>>();
  // 按 accountId 复用常驻轻量 oneshot 客户端服务 title/compaction/generate，避免每次冷启动 agy 二进制
  private readonly oneshotClients = new Map<string, PoolEntry>();
  private readonly pendingCreations = new Map<string, Promise<PoolEntry>>();
  private readonly activeEphemerals = new Set<DisposableClient>();
  private readonly inFlightDisposals = new Set<Promise<void>>();
  private reaper: NodeJS.Timeout | null = null;
  private exitHookRegistered = false;
  private closed = false;
  private readonly command: string;
  private readonly bindingStore?: AgySessionBindingStore;
  private readonly prepareLaunch?: (
    account?: ResolvedAgyAccount,
    context?: AgyLaunchContext,
  ) => AgyLaunchOverrides;
  private readonly sessionIdleTtlMs: number;
  private readonly subagentIdleTtlMs: number;
  private readonly oneshotIdleTtlMs: number;
  private readonly reaperIntervalMs: number;

  private readonly handleProcessExit = (): void => {
    for (const bySession of this.sessions.values()) {
      for (const byCwd of bySession.values()) {
        for (const entry of byCwd.values()) {
          entry.client.forceKillSync();
        }
      }
    }
    for (const entry of this.oneshotClients.values()) {
      entry.client.forceKillSync();
    }
    for (const ephemeral of this.activeEphemerals) {
      ephemeral.client.forceKillSync();
    }
  };

  constructor(optionsOrCommand: string | AgySessionPoolOptions = {}) {
    if (typeof optionsOrCommand === "string") {
      this.command = optionsOrCommand;
      this.sessionIdleTtlMs = DEFAULT_SESSION_IDLE_TTL_MS;
      this.subagentIdleTtlMs = DEFAULT_SUBAGENT_IDLE_TTL_MS;
      this.oneshotIdleTtlMs = DEFAULT_ONESHOT_IDLE_TTL_MS;
      this.reaperIntervalMs = DEFAULT_REAPER_INTERVAL_MS;
    } else {
      this.command = optionsOrCommand.command ?? "agy";
      this.bindingStore = optionsOrCommand.bindingStore;
      this.prepareLaunch = optionsOrCommand.prepareLaunch;
      this.sessionIdleTtlMs =
        optionsOrCommand.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS;
      this.subagentIdleTtlMs =
        optionsOrCommand.subagentIdleTtlMs ?? DEFAULT_SUBAGENT_IDLE_TTL_MS;
      this.oneshotIdleTtlMs =
        optionsOrCommand.oneshotIdleTtlMs ?? DEFAULT_ONESHOT_IDLE_TTL_MS;
      this.reaperIntervalMs =
        optionsOrCommand.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    }
  }

  private ensureExitHook(): void {
    if (this.exitHookRegistered || this.closed) return;
    this.exitHookRegistered = true;
    process.on("exit", this.handleProcessExit);
  }

  private removeExitHookIfEmpty(): void {
    if (!this.exitHookRegistered) return;
    if (
      this.sessions.size === 0 &&
      this.oneshotClients.size === 0 &&
      this.activeEphemerals.size === 0
    ) {
      this.exitHookRegistered = false;
      process.off("exit", this.handleProcessExit);
    }
  }

  private ensureReaper(): void {
    this.ensureExitHook();
    if (this.reaper || this.closed) return;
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

      for (const [accountId, oneshot] of this.oneshotClients.entries()) {
        if (oneshot.activeCount > 0) continue;
        if (now - oneshot.lastUsedAt > this.oneshotIdleTtlMs || !oneshot.client.isAlive) {
          this.oneshotClients.delete(accountId);
          void this.disposeEntry(oneshot);
        }
      }

      if (this.sessions.size === 0 && this.oneshotClients.size === 0 && this.reaper) {
        clearInterval(this.reaper);
        this.reaper = null;
        this.removeExitHookIfEmpty();
      }
    }, this.reaperIntervalMs);
    this.reaper.unref?.();
  }

  private disposeEntry(entry: DisposableClient): Promise<void> {
    const task = (async () => {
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
    })().finally(() => {
      this.inFlightDisposals.delete(task);
      this.removeExitHookIfEmpty();
    });
    this.inFlightDisposals.add(task);
    return task;
  }

  private getPooledEntry(accountId: string, sessionKey: string, cwd: string): PoolEntry | undefined {
    return this.sessions.get(accountId)?.get(sessionKey)?.get(cwd);
  }

  private setPooledEntry(accountId: string, sessionKey: string, cwd: string, entry: PoolEntry): void {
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
    byCwd.set(cwd, entry);
  }

  private async ensurePooledEntry(
    accountId: string,
    sessionKey: string,
    cwd: string,
    account: ResolvedAgyAccount | undefined,
    isChildSession: boolean,
  ): Promise<PoolEntry> {
    const existing = this.getPooledEntry(accountId, sessionKey, cwd);
    if (existing && existing.client.isAlive) {
      if (isChildSession && !existing.isChildSession) {
        existing.isChildSession = true;
      }
      return existing;
    }

    const creationKey = `${accountId}\0${sessionKey}\0${cwd}`;
    const inflight = this.pendingCreations.get(creationKey);
    if (inflight) {
      const entry = await inflight;
      if (isChildSession && !entry.isChildSession) {
        entry.isChildSession = true;
      }
      return entry;
    }

    const task = (async (): Promise<PoolEntry> => {
      const current = this.getPooledEntry(accountId, sessionKey, cwd);
      if (current) {
        if (current.client.isAlive) {
          return current;
        }
        const bySession = this.sessions.get(accountId);
        const byCwd = bySession?.get(sessionKey);
        byCwd?.delete(cwd);
        if (byCwd && byCwd.size === 0) bySession?.delete(sessionKey);
        if (bySession && bySession.size === 0) this.sessions.delete(accountId);
        await this.disposeEntry(current);
      }

      if (this.closed) {
        throw new Error("AgySessionPool is closed");
      }

      const persistedSessionId = this.bindingStore
        ? await this.bindingStore.get(accountId, sessionKey, cwd)
        : undefined;
      if (this.closed) {
        throw new Error("AgySessionPool is closed");
      }

      const launch =
        this.prepareLaunch?.(account, {
          sessionKey,
          cwd,
          isolated: false,
          isChildSession,
        }) ?? {};
      const bindingStore = this.bindingStore;

      const entry: PoolEntry = {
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

      if (this.closed) {
        await this.disposeEntry(entry);
        throw new Error("AgySessionPool is closed");
      }

      this.setPooledEntry(accountId, sessionKey, cwd, entry);
      this.ensureReaper();
      return entry;
    })().finally(() => {
      if (this.pendingCreations.get(creationKey) === task) {
        this.pendingCreations.delete(creationKey);
      }
    });

    this.pendingCreations.set(creationKey, task);
    return task;
  }

  private async runEphemeral<T>(
    sessionKey: string | undefined,
    cwd: string,
    isolated: boolean,
    isChildSession: boolean,
    fn: (client: AgyAcpClient) => Promise<T>,
    account?: ResolvedAgyAccount,
  ): Promise<T> {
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
      oneshotMode: true,
    });
    const ephemeralEntry: DisposableClient = {
      client: ephemeral,
      cleanup: launch.cleanup,
    };
    this.activeEphemerals.add(ephemeralEntry);
    this.ensureExitHook();
    try {
      return await fn(ephemeral);
    } finally {
      if (this.activeEphemerals.delete(ephemeralEntry)) {
        await this.disposeEntry(ephemeralEntry);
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
    const accountId = account?.id ?? DEFAULT_ACCOUNT_ID;

    if (isolated || !sessionKey) {
      if (this.closed) {
        throw new Error("AgySessionPool is closed");
      }

      // 优先复用当前账号闲置且存活的常驻轻量 oneshot 客户端；若尚不存在则驻留一个，忙时自动并发溢出为临时客户端
      let oneshot = this.oneshotClients.get(accountId);
      if (oneshot && !oneshot.client.isAlive && oneshot.activeCount === 0) {
        this.oneshotClients.delete(accountId);
        await this.disposeEntry(oneshot);
        if (this.closed) {
          throw new Error("AgySessionPool is closed");
        }
        // 挂起等待旧进程退出期间，并发请求可能已填充并启用了新 oneshot 槽位，重读避免覆盖泄漏
        oneshot = this.oneshotClients.get(accountId);
      }

      if (oneshot && oneshot.activeCount > 0) {
        return this.runEphemeral(sessionKey, cwd, isolated, isChildSession, fn, account);
      }

      if (!oneshot) {
        const launch =
          this.prepareLaunch?.(account, {
            sessionKey,
            cwd,
            isolated: true,
            isChildSession,
          }) ?? {};
        oneshot = {
          client: new AgyAcpClient(cwd, {
            command: this.command,
            account,
            extraArgs: launch.extraArgs,
            extraEnv: launch.extraEnv,
            oneshotMode: true,
          }),
          lastUsedAt: Date.now(),
          chain: Promise.resolve(),
          isChildSession: false,
          activeCount: 0,
          cleanup: launch.cleanup,
        };
        this.oneshotClients.set(accountId, oneshot);
        this.ensureReaper();
      }

      const target = oneshot;
      target.activeCount += 1;
      target.lastUsedAt = Date.now();
      try {
        return await fn(target.client);
      } finally {
        target.activeCount = Math.max(0, target.activeCount - 1);
        target.lastUsedAt = Date.now();
        // 若本次调用未实际拉起常驻子进程（如纯内存 mock 测试）或子进程已退出，立即回收以免滞留无效槽位
        if (!target.client.isAlive && this.oneshotClients.get(accountId) === target) {
          this.oneshotClients.delete(accountId);
          await this.disposeEntry(target);
        }
      }
    }

    const currentEntry = await this.ensurePooledEntry(
      accountId,
      sessionKey,
      cwd,
      account,
      isChildSession,
    );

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

  /**
   * Deliver a steer prompt to an already-running session, bypassing the serial chain.
   * Scans across account buckets if the active account changed mid-turn.
   */
  steerInSession<T>(
    sessionKey: string,
    cwd: string,
    account: ResolvedAgyAccount | undefined,
    fn: (client: AgyAcpClient) => Promise<T>,
  ): { handled: true; result: Promise<T> } | { handled: false } {
    const accountId = account?.id ?? DEFAULT_ACCOUNT_ID;
    const direct = this.sessions.get(accountId)?.get(sessionKey)?.get(cwd);
    if (direct && direct.client.isAlive && direct.activeCount > 0) {
      direct.lastUsedAt = Date.now();
      return { handled: true, result: fn(direct.client) };
    }

    for (const bySession of this.sessions.values()) {
      const byCwd = bySession.get(sessionKey);
      if (!byCwd) continue;
      const exactCwd = byCwd.get(cwd);
      if (exactCwd && exactCwd.client.isAlive && exactCwd.activeCount > 0) {
        exactCwd.lastUsedAt = Date.now();
        return { handled: true, result: fn(exactCwd.client) };
      }
      for (const candidate of byCwd.values()) {
        if (candidate.client.isAlive && candidate.activeCount > 0) {
          candidate.lastUsedAt = Date.now();
          return { handled: true, result: fn(candidate.client) };
        }
      }
    }

    return { handled: false };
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
    const closing: Promise<void>[] = [];
    const oneshot = this.oneshotClients.get(accountId);
    if (oneshot) {
      this.oneshotClients.delete(accountId);
      closing.push(this.disposeEntry(oneshot));
    }

    const bySession = this.sessions.get(accountId);
    if (bySession) {
      this.sessions.delete(accountId);
      for (const byCwd of bySession.values()) {
        for (const entry of byCwd.values()) {
          closing.push(this.disposeEntry(entry));
        }
      }
    }
    await Promise.all(closing);
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    if (this.reaper) {
      clearInterval(this.reaper);
      this.reaper = null;
    }
    const pending = [...this.pendingCreations.values()];
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    const closing: Promise<void>[] = [...this.inFlightDisposals];
    for (const ephemeral of this.activeEphemerals) {
      closing.push(this.disposeEntry(ephemeral));
    }
    this.activeEphemerals.clear();
    for (const oneshot of this.oneshotClients.values()) {
      closing.push(this.disposeEntry(oneshot));
    }
    this.oneshotClients.clear();
    for (const bySession of this.sessions.values()) {
      for (const byCwd of bySession.values()) {
        for (const entry of byCwd.values()) {
          closing.push(this.disposeEntry(entry));
        }
      }
    }
    this.sessions.clear();
    await Promise.all(closing);
    this.removeExitHookIfEmpty();
  }
}
