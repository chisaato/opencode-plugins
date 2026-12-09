import { existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { AgyAccountStore } from "./store.ts";
import {
  DEFAULT_ACCOUNT_ID,
  type AgyAccountView,
  type ResolvedAgyAccount,
} from "./types.ts";

export interface AgyCredentialValueLike {
  type?: string;
  methodID?: string;
  refresh?: string;
  access?: string;
  expires?: number;
  metadata?: Record<string, unknown>;
}

export interface AgyIntegrationConnectionLike {
  type: string;
  id?: string;
  label?: string;
  method?: string;
}

export interface AgyIntegrationOAuthLike {
  connect: (input: {
    integrationID: string;
    methodID: string;
    label?: string;
    location?: { directory?: string };
    answer?: Record<string, string | number | boolean | ReadonlyArray<string>>;
  }) => Promise<{ data: { attemptID: string } }>;
  complete: (input: {
    integrationID: string;
    attemptID: string;
    location?: { directory?: string };
  }) => Promise<void>;
}

export interface AgyIntegrationSyncClientLike {
  get: (input: {
    integrationID: string;
    location?: { directory?: string };
  }) => Promise<{ data: { connections: AgyIntegrationConnectionLike[] } }>;
  oauth: AgyIntegrationOAuthLike;
  connection: {
    active: (integrationID: string) => Promise<AgyIntegrationConnectionLike | undefined>;
    resolve: (connection: AgyIntegrationConnectionLike) => Promise<AgyCredentialValueLike | undefined>;
  };
}

export interface AgyCredentialActivateLike {
  activate: (input: { credentialID: string }) => Promise<void>;
}

export interface CreateAgyCredentialSyncOptions {
  store: Pick<
    AgyAccountStore,
    "listAccounts" | "getActiveAccount" | "setActiveAccount" | "removeAccount" | "stateFilePath"
  >;
  integration?: AgyIntegrationSyncClientLike;
  credential?: AgyCredentialActivateLike;
  integrationId: string;
  authMethodId: string;
  directory?: string;
  onActiveAccountChanged?: (account: ResolvedAgyAccount) => void | Promise<void>;
  onAccountsRemoved?: (accountIds: string[]) => void | Promise<void>;
  logger?: {
    debug: (...args: unknown[]) => void;
  };
}

export function formatAgyCredentialLabel(account: Pick<AgyAccountView, "label" | "email">): string {
  const label = account.label.trim();
  const email = account.email?.trim();
  if (!email) return label;
  if (label.includes(email)) return label;
  return `${label} (${email})`;
}

export function readAgyCredentialAccountId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as {
    metadata?: { accountId?: unknown };
    access?: unknown;
  };
  if (typeof record.metadata?.accountId === "string" && record.metadata.accountId.trim()) {
    return record.metadata.accountId.trim();
  }
  if (typeof record.access === "string" && record.access.trim()) {
    return record.access === "agy-cli" ? DEFAULT_ACCOUNT_ID : record.access.trim();
  }
  return undefined;
}

export class AgyCredentialSync {
  private readonly store: CreateAgyCredentialSyncOptions["store"];
  private readonly integration?: AgyIntegrationSyncClientLike;
  private readonly credential?: AgyCredentialActivateLike;
  private readonly integrationId: string;
  private readonly authMethodId: string;
  private readonly directory?: string;
  private readonly onActiveAccountChanged?: CreateAgyCredentialSyncOptions["onActiveAccountChanged"];
  private readonly onAccountsRemoved?: CreateAgyCredentialSyncOptions["onAccountsRemoved"];
  private readonly logger?: CreateAgyCredentialSyncOptions["logger"];

  private queue: Promise<void> = Promise.resolve();
  private lastSyncedAccountByCredId = new Map<string, string>();
  private allowDefaultRecreate = true;
  private syncCreatingAccountId: string | null = null;

  constructor(options: CreateAgyCredentialSyncOptions) {
    this.store = options.store;
    this.integration = options.integration;
    this.credential = options.credential;
    this.integrationId = options.integrationId;
    this.authMethodId = options.authMethodId;
    this.directory = options.directory;
    this.onActiveAccountChanged = options.onActiveAccountChanged;
    this.onAccountsRemoved = options.onAccountsRemoved;
    this.logger = options.logger;
  }

  isSyncCreating(accountId: string): boolean {
    return this.syncCreatingAccountId === accountId;
  }

  private get supported(): boolean {
    return (
      typeof this.integration?.get === "function" &&
      typeof this.integration?.oauth?.connect === "function" &&
      typeof this.integration?.oauth?.complete === "function" &&
      typeof this.integration?.connection?.active === "function" &&
      typeof this.integration?.connection?.resolve === "function" &&
      typeof this.credential?.activate === "function"
    );
  }

  private get locationArg(): { directory: string } | undefined {
    return this.directory ? { directory: this.directory } : undefined;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => {});
    return next;
  }

  private async listResolvedConnections(): Promise<
    Array<{ id: string; label: string; accountId?: string }>
  > {
    if (!this.integration) return [];
    const info = await this.integration.get({
      integrationID: this.integrationId,
      ...(this.locationArg ? { location: this.locationArg } : {}),
    });
    const out: Array<{ id: string; label: string; accountId?: string }> = [];
    for (const conn of info.data.connections) {
      if (conn.type !== "credential" || !conn.id) continue;
      const value = await this.integration.connection.resolve(conn).catch(() => undefined);
      out.push({
        id: conn.id,
        label: conn.label ?? "",
        accountId: readAgyCredentialAccountId(value),
      });
    }
    return out;
  }

  private async reconcileFromStore(options: { forceRecreateDefault?: boolean } = {}): Promise<void> {
    if (!this.supported || !this.integration || !this.credential) return;
    if (options.forceRecreateDefault) {
      this.allowDefaultRecreate = true;
    }

    const accounts = this.store.listAccounts();
    let existing = await this.listResolvedConnections();
    const existingByAccountId = new Map<string, string>();
    for (const conn of existing) {
      if (conn.accountId && !existingByAccountId.has(conn.accountId)) {
        existingByAccountId.set(conn.accountId, conn.id);
      }
    }

    let createdAny = false;
    for (const account of accounts) {
      if (existingByAccountId.has(account.id)) continue;
      if (account.id === DEFAULT_ACCOUNT_ID && !this.allowDefaultRecreate) continue;

      this.syncCreatingAccountId = account.id;
      try {
        const attempt = await this.integration.oauth.connect({
          integrationID: this.integrationId,
          methodID: this.authMethodId,
          label: formatAgyCredentialLabel(account),
          ...(this.locationArg ? { location: this.locationArg } : {}),
          answer: {
            account: account.id,
            ...(account.isDefault ? {} : { home: account.home }),
          },
        });
        await this.integration.oauth.complete({
          integrationID: this.integrationId,
          attemptID: attempt.data.attemptID,
          ...(this.locationArg ? { location: this.locationArg } : {}),
        });
        createdAny = true;
      } finally {
        this.syncCreatingAccountId = null;
      }
    }

    if (createdAny) {
      existing = await this.listResolvedConnections();
    }

    const activeAccount = accounts.find((item) => item.active);
    const activeConn = await this.integration.connection
      .active(this.integrationId)
      .catch(() => undefined);
    const activeConnId = activeConn?.type === "credential" ? activeConn.id : undefined;

    if (activeAccount) {
      const targetCred =
        existing.find((conn) => conn.id === activeConnId && conn.accountId === activeAccount.id) ??
        existing.find((conn) => conn.accountId === activeAccount.id);
      if (targetCred && targetCred.id !== activeConnId) {
        await this.credential.activate({ credentialID: targetCred.id });
      }
    }

    const nextMap = new Map<string, string>();
    for (const conn of existing) {
      if (conn.accountId) {
        nextMap.set(conn.id, conn.accountId);
      }
    }
    this.lastSyncedAccountByCredId = nextMap;
  }

  syncFromStore(options: { forceRecreateDefault?: boolean } = {}): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.reconcileFromStore(options);
      } catch (err) {
        this.logger?.debug("[opencode-agy-acp] credential sync failed:", err);
      }
    });
  }

  handleCredentialUpdated(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.supported) return;
      try {
        const existing = await this.listResolvedConnections();
        const existingIds = new Set(existing.map((item) => item.id));

        let externalChangeDetected = false;
        const removedAccounts: string[] = [];

        for (const [credId, accountId] of this.lastSyncedAccountByCredId.entries()) {
          if (!existingIds.has(credId)) {
            externalChangeDetected = true;
            removedAccounts.push(accountId);
          }
        }

        for (const entry of existing) {
          if (!this.lastSyncedAccountByCredId.has(entry.id)) {
            externalChangeDetected = true;
          }
        }

        if (!externalChangeDetected) {
          return;
        }

        const currentActiveBefore = this.store.getActiveAccount().id;
        const removedIsolatedIds: string[] = [];
        for (const accountId of removedAccounts) {
          if (accountId === DEFAULT_ACCOUNT_ID) {
            this.allowDefaultRecreate = false;
            continue;
          }
          try {
            this.store.removeAccount(accountId);
            removedIsolatedIds.push(accountId);
          } catch {
            // already removed from accounts.json
          }
        }

        if (removedIsolatedIds.length > 0 && this.onAccountsRemoved) {
          await Promise.resolve(this.onAccountsRemoved(removedIsolatedIds));
        }

        await this.reconcileFromStore();

        const currentActiveAfter = this.store.getActiveAccount();
        if (currentActiveAfter.id !== currentActiveBefore && this.onActiveAccountChanged) {
          await Promise.resolve(this.onActiveAccountChanged(currentActiveAfter));
        }
      } catch (err) {
        this.logger?.debug("[opencode-agy-acp] handleCredentialUpdated failed:", err);
      }
    });
  }

  handleCredentialSwitched(credentialId?: string | null, fallbackAccountId?: string): Promise<void> {
    return this.enqueue(async () => {
      try {
        let accountId =
          (credentialId ? this.lastSyncedAccountByCredId.get(credentialId) : undefined) ??
          fallbackAccountId;

        if (!accountId && credentialId && this.integration) {
          const existing = await this.listResolvedConnections();
          accountId = existing.find((item) => item.id === credentialId)?.accountId;
        }

        if (!accountId) return;

        const currentActive = this.store.getActiveAccount();
        if (currentActive.id === accountId) return;

        this.store.setActiveAccount(accountId);
        this.logger?.debug("[opencode-agy-acp] synced active account from OpenCode credential:", accountId);
        const nextActive = this.store.getActiveAccount();
        if (this.onActiveAccountChanged) {
          await Promise.resolve(this.onActiveAccountChanged(nextActive));
        }
      } catch (err) {
        this.logger?.debug("[opencode-agy-acp] handleCredentialSwitched failed:", err);
      }
    });
  }
}

export function watchAgyAccountStoreFile(
  stateFilePath: string,
  onChange: () => void,
  debounceMs = 150,
): () => void {
  const dir = path.dirname(stateFilePath);
  const fileName = path.basename(stateFilePath);
  let watcher: FSWatcher | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const schedule = () => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (!closed) onChange();
    }, debounceMs);
    timer.unref?.();
  };

  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    watcher = watch(dir, (_eventType, changedName) => {
      if (changedName && changedName !== fileName) return;
      schedule();
    });
    watcher.unref?.();
  } catch {
    return () => {};
  }

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    watcher?.close();
  };
}
