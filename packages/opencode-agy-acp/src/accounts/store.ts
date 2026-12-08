import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildAgyAccountEnv,
  buildLoginCommand,
  resolveAccountsDir,
  resolveRealHome,
  resolveStateRoot,
} from "./env.ts";
import { inspectAccountStatus } from "./inspect.ts";
import {
  ACCOUNTS_STATE_VERSION,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
  type AgyAccountRecord,
  type AgyAccountStateFile,
  type AgyAccountView,
  type CreateAgyAccountInput,
  type ResolvedAgyAccount,
  type UpdateAgyAccountInput,
} from "./types.ts";

export interface AgyAccountStoreOptions {
  stateDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function slugifyLabel(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return slug || "acct";
}

function createEmptyState(): AgyAccountStateFile {
  return {
    version: ACCOUNTS_STATE_VERSION,
    activeAccountId: DEFAULT_ACCOUNT_ID,
    accounts: [],
  };
}

export class AgyAccountStore {
  readonly stateDir: string;
  readonly stateFilePath: string;
  readonly accountsDir: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(options: AgyAccountStoreOptions = {}) {
    this.baseEnv = options.baseEnv ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.stateDir = options.stateDir
      ? path.resolve(options.stateDir)
      : resolveStateRoot(this.baseEnv, this.platform);
    this.stateFilePath = path.join(this.stateDir, "accounts.json");
    this.accountsDir = options.stateDir
      ? path.join(this.stateDir, "accounts")
      : resolveAccountsDir(this.baseEnv, this.platform);
  }

  readState(): AgyAccountStateFile {
    let raw: string;
    try {
      raw = readFileSync(this.stateFilePath, "utf8");
    } catch {
      return createEmptyState();
    }

    try {
      const parsed = JSON.parse(raw) as Partial<AgyAccountStateFile>;
      const accounts = Array.isArray(parsed.accounts)
        ? parsed.accounts.filter(
            (item): item is AgyAccountRecord =>
              Boolean(item) &&
              typeof item.id === "string" &&
              item.id.trim().length > 0 &&
              item.id !== DEFAULT_ACCOUNT_ID &&
              typeof item.label === "string" &&
              item.label.trim().length > 0 &&
              typeof item.home === "string" &&
              item.home.trim().length > 0,
          )
        : [];
      const activeExists =
        parsed.activeAccountId === DEFAULT_ACCOUNT_ID ||
        accounts.some((item) => item.id === parsed.activeAccountId);
      return {
        version: ACCOUNTS_STATE_VERSION,
        activeAccountId: activeExists && parsed.activeAccountId ? parsed.activeAccountId : DEFAULT_ACCOUNT_ID,
        accounts,
      };
    } catch {
      return createEmptyState();
    }
  }

  private writeState(state: AgyAccountStateFile): void {
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.stateFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, this.stateFilePath);
  }

  listAccounts(nowMs = Date.now()): AgyAccountView[] {
    const state = this.readState();
    const realHome = resolveRealHome(this.baseEnv, this.platform);
    const defaultInspection = inspectAccountStatus({ isDefault: true, home: realHome }, nowMs);
    const defaultView: AgyAccountView = {
      id: DEFAULT_ACCOUNT_ID,
      label: DEFAULT_ACCOUNT_LABEL,
      isDefault: true,
      active: state.activeAccountId === DEFAULT_ACCOUNT_ID,
      home: realHome,
      status: defaultInspection.status,
      ...(defaultInspection.email ? { email: defaultInspection.email } : {}),
      ...(defaultInspection.expiresAt !== undefined ? { expiresAt: defaultInspection.expiresAt } : {}),
      tokenPath: defaultInspection.tokenPath,
      loginCommand: buildLoginCommand({ isDefault: true, home: realHome }),
      createdAt: 0,
      updatedAt: 0,
    };

    const isolatedViews = state.accounts.map((record): AgyAccountView => {
      const inspection = inspectAccountStatus({ isDefault: false, home: record.home }, nowMs);
      return {
        id: record.id,
        label: record.label,
        isDefault: false,
        active: state.activeAccountId === record.id,
        home: record.home,
        status: inspection.status,
        ...(inspection.email ? { email: inspection.email } : {}),
        ...(inspection.expiresAt !== undefined ? { expiresAt: inspection.expiresAt } : {}),
        tokenPath: inspection.tokenPath,
        loginCommand: buildLoginCommand({ isDefault: false, home: record.home }),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    });

    return [defaultView, ...isolatedViews];
  }

  resolveAccount(idOrLabel?: string): ResolvedAgyAccount {
    const state = this.readState();
    const targetQuery = idOrLabel?.trim();
    const lookupKey = targetQuery || state.activeAccountId;
    const realHome = resolveRealHome(this.baseEnv, this.platform);

    if (!lookupKey || lookupKey === DEFAULT_ACCOUNT_ID) {
      return {
        id: DEFAULT_ACCOUNT_ID,
        label: DEFAULT_ACCOUNT_LABEL,
        isDefault: true,
        home: realHome,
        env: buildAgyAccountEnv({ isDefault: true, home: realHome }, this.baseEnv, this.platform),
        loginCommand: buildLoginCommand({ isDefault: true, home: realHome }),
      };
    }

    const lowered = lookupKey.toLowerCase();
    const matched =
      state.accounts.find((item) => item.id === lookupKey) ??
      state.accounts.find((item) => item.label.trim().toLowerCase() === lowered);

    if (!matched) {
      if (targetQuery) {
        throw new Error(`Antigravity account not found: ${targetQuery}`);
      }
      return {
        id: DEFAULT_ACCOUNT_ID,
        label: DEFAULT_ACCOUNT_LABEL,
        isDefault: true,
        home: realHome,
        env: buildAgyAccountEnv({ isDefault: true, home: realHome }, this.baseEnv, this.platform),
        loginCommand: buildLoginCommand({ isDefault: true, home: realHome }),
      };
    }

    return {
      id: matched.id,
      label: matched.label,
      isDefault: false,
      home: matched.home,
      env: buildAgyAccountEnv({ isDefault: false, home: matched.home }, this.baseEnv, this.platform),
      loginCommand: buildLoginCommand({ isDefault: false, home: matched.home }),
    };
  }

  getActiveAccount(): ResolvedAgyAccount {
    return this.resolveAccount(undefined);
  }

  createAccount(input: CreateAgyAccountInput): AgyAccountView {
    const label = input.label.trim();
    if (!label) {
      throw new Error("Account label is required");
    }
    if (label.toLowerCase() === DEFAULT_ACCOUNT_ID || label.toLowerCase() === DEFAULT_ACCOUNT_LABEL.toLowerCase()) {
      throw new Error(`Account label "${label}" is reserved`);
    }

    const state = this.readState();
    if (state.accounts.some((item) => item.label.trim().toLowerCase() === label.toLowerCase())) {
      throw new Error(`Account "${label}" already exists`);
    }

    const id = `${slugifyLabel(label)}-${randomBytes(4).toString("hex")}`;
    const home = input.home?.trim()
      ? path.resolve(input.home.trim())
      : path.join(this.accountsDir, id);
    mkdirSync(home, { recursive: true, mode: 0o700 });

    const now = Date.now();
    const record: AgyAccountRecord = {
      id,
      label,
      home,
      createdAt: now,
      updatedAt: now,
    };

    state.accounts.push(record);
    this.writeState(state);
    return this.listAccounts(now).find((item) => item.id === id)!;
  }

  updateAccount(id: string, input: UpdateAgyAccountInput): AgyAccountView {
    if (id === DEFAULT_ACCOUNT_ID) {
      throw new Error("The built-in default account cannot be edited");
    }

    const state = this.readState();
    const target = state.accounts.find((item) => item.id === id);
    if (!target) {
      throw new Error(`Antigravity account not found: ${id}`);
    }

    if (input.label !== undefined) {
      const nextLabel = input.label.trim();
      if (!nextLabel) {
        throw new Error("Account label cannot be empty");
      }
      if (
        nextLabel.toLowerCase() === DEFAULT_ACCOUNT_ID ||
        nextLabel.toLowerCase() === DEFAULT_ACCOUNT_LABEL.toLowerCase()
      ) {
        throw new Error(`Account label "${nextLabel}" is reserved`);
      }
      const duplicate = state.accounts.some(
        (item) => item.id !== id && item.label.trim().toLowerCase() === nextLabel.toLowerCase(),
      );
      if (duplicate) {
        throw new Error(`Account "${nextLabel}" already exists`);
      }
      target.label = nextLabel;
    }

    if (input.home !== undefined) {
      const nextHome = input.home.trim();
      if (!nextHome) {
        throw new Error("Account HOME directory cannot be empty");
      }
      const resolvedHome = path.resolve(nextHome);
      mkdirSync(resolvedHome, { recursive: true, mode: 0o700 });
      target.home = resolvedHome;
    }

    const now = Date.now();
    target.updatedAt = now;
    this.writeState(state);
    return this.listAccounts(now).find((item) => item.id === id)!;
  }

  removeAccount(id: string): { removedId: string; activeAccountId: string } {
    if (id === DEFAULT_ACCOUNT_ID) {
      throw new Error("The built-in default account cannot be removed");
    }

    const state = this.readState();
    const index = state.accounts.findIndex((item) => item.id === id);
    if (index === -1) {
      throw new Error(`Antigravity account not found: ${id}`);
    }

    state.accounts.splice(index, 1);
    if (state.activeAccountId === id) {
      state.activeAccountId = DEFAULT_ACCOUNT_ID;
    }
    this.writeState(state);
    return { removedId: id, activeAccountId: state.activeAccountId };
  }

  setActiveAccount(idOrLabel: string): AgyAccountView {
    const query = idOrLabel.trim();
    if (!query) {
      throw new Error("Account ID or label is required");
    }

    const state = this.readState();
    let nextActiveId: string;
    if (query === DEFAULT_ACCOUNT_ID || query.toLowerCase() === DEFAULT_ACCOUNT_LABEL.toLowerCase()) {
      nextActiveId = DEFAULT_ACCOUNT_ID;
    } else {
      const lowered = query.toLowerCase();
      const matched =
        state.accounts.find((item) => item.id === query) ??
        state.accounts.find((item) => item.label.trim().toLowerCase() === lowered);
      if (!matched) {
        throw new Error(`Antigravity account not found: ${query}`);
      }
      nextActiveId = matched.id;
    }

    state.activeAccountId = nextActiveId;
    this.writeState(state);
    return this.listAccounts().find((item) => item.id === nextActiveId)!;
  }
}

export function createDefaultAccountStore(): AgyAccountStore {
  return new AgyAccountStore();
}
