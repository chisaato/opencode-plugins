import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  resolveConfigFilePath,
  resolveEffectiveAccountConfig,
  writeAccountConfigFile,
} from "./config.ts";
import {
  buildAgyAccountEnv,
  buildLoginCommand,
  expandRealHomeTemplate,
  resolveRealHome,
} from "./env.ts";
import { inspectAccountStatus } from "./inspect.ts";
import { resolveImportedAgyTokenPayload, writeAccountTokenFile } from "./token-import.ts";
import {
  ACCOUNTS_STATE_VERSION,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
  type AgyAccountConfigFile,
  type AgyAccountConfigView,
  type AgyAccountQuotaSnapshot,
  type AgyAccountRecord,
  type AgyAccountStateFile,
  type AgyAccountView,
  type CreateAgyAccountInput,
  type ImportAgyTokenInput,
  type ResolvedAgyAccount,
  type UpdateAgyAccountInput,
} from "./types.ts";
import {
  deleteQuotaSnapshot,
  readQuotaSnapshot,
  recordQuotaErrorSnapshot,
  recordQuotaTierSnapshot,
  saveQuotaSnapshot,
} from "./usage.ts";

export interface AgyAccountStoreOptions {
  stateDir?: string;
  configFilePath?: string;
  storageDir?: string;
  autoDetectExistingToolHomes?: boolean;
  syncUsageOnActiveSession?: boolean;
  customEnv?: Record<string, string>;
  exists?: (candidatePath: string) => boolean;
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
  private readonly fixedStateDir?: string;
  private readonly configFilePathOverride?: string;
  private readonly storageDirOverride?: string;
  private readonly autoDetectOverride?: boolean;
  private readonly syncUsageOverride?: boolean;
  private readonly customEnvOverride?: Record<string, string>;
  private readonly existsFn?: (candidatePath: string) => boolean;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(options: AgyAccountStoreOptions = {}) {
    this.baseEnv = options.baseEnv ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.fixedStateDir = options.stateDir ? path.resolve(options.stateDir) : undefined;
    this.configFilePathOverride = options.configFilePath
      ? path.resolve(options.configFilePath)
      : undefined;
    this.storageDirOverride = options.storageDir;
    this.autoDetectOverride = options.autoDetectExistingToolHomes;
    this.syncUsageOverride = options.syncUsageOnActiveSession;
    this.customEnvOverride = options.customEnv;
    this.existsFn = options.exists;
  }

  getConfig(): AgyAccountConfigView {
    const fallbackConfigPath = this.fixedStateDir
      ? path.join(this.fixedStateDir, "opencode-agy-acp.json")
      : resolveConfigFilePath(this.baseEnv, this.platform);
    const config = resolveEffectiveAccountConfig({
      baseEnv: this.baseEnv,
      platform: this.platform,
      configFilePath: this.configFilePathOverride ?? fallbackConfigPath,
      storageDir: this.storageDirOverride,
      autoDetectExistingToolHomes: this.autoDetectOverride,
      syncUsageOnActiveSession: this.syncUsageOverride,
      customEnv: this.customEnvOverride,
    });
    if (this.fixedStateDir) {
      return {
        ...config,
        resolvedStorageDir: this.fixedStateDir,
      };
    }
    return config;
  }

  updateConfig(patch: AgyAccountConfigFile): AgyAccountConfigView {
    const cfg = this.getConfig();
    writeAccountConfigFile(cfg.configFilePath, patch);
    return this.getConfig();
  }

  get stateDir(): string {
    return this.fixedStateDir ?? this.getConfig().resolvedStorageDir;
  }

  get stateFilePath(): string {
    return path.join(this.stateDir, "accounts.json");
  }

  get accountsDir(): string {
    return path.join(this.stateDir, "accounts");
  }

  get usageDir(): string {
    return path.join(this.stateDir, "usage");
  }

  getQuota(accountId: string): AgyAccountQuotaSnapshot | null {
    return readQuotaSnapshot(this.usageDir, accountId);
  }

  saveQuota(snapshot: AgyAccountQuotaSnapshot): AgyAccountQuotaSnapshot {
    return saveQuotaSnapshot(this.usageDir, snapshot);
  }

  recordQuotaTier(accountId: string, tier: string): AgyAccountQuotaSnapshot | null {
    return recordQuotaTierSnapshot(this.usageDir, accountId, tier);
  }

  recordQuotaError(
    accountId: string,
    message: string,
    nowMs = Date.now(),
  ): AgyAccountQuotaSnapshot {
    return recordQuotaErrorSnapshot(this.usageDir, accountId, message, nowMs);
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
    const dir = this.stateDir;
    const targetFile = path.join(dir, "accounts.json");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${targetFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, targetFile);
  }

  listAccounts(nowMs = Date.now()): AgyAccountView[] {
    const state = this.readState();
    const realHome = resolveRealHome(this.baseEnv, this.platform);
    const defaultInspection = inspectAccountStatus({ isDefault: true, home: realHome }, nowMs);
    const defaultQuota = this.getQuota(DEFAULT_ACCOUNT_ID);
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
      ...(defaultQuota ? { quota: defaultQuota } : {}),
      createdAt: 0,
      updatedAt: 0,
    };

    const isolatedViews = state.accounts.map((record): AgyAccountView => {
      const inspection = inspectAccountStatus({ isDefault: false, home: record.home }, nowMs);
      const quota = this.getQuota(record.id);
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
        ...(quota ? { quota } : {}),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    });

    return [defaultView, ...isolatedViews];
  }

  resolveAccount(idOrLabel?: string): ResolvedAgyAccount {
    const state = this.readState();
    const cfg = this.getConfig();
    const targetQuery = idOrLabel?.trim();
    const lookupKey = targetQuery || state.activeAccountId;
    const realHome = resolveRealHome(this.baseEnv, this.platform);
    const envOpts = {
      autoDetectExistingToolHomes: cfg.autoDetectExistingToolHomes,
      customEnv: cfg.env,
      exists: this.existsFn,
    };

    if (!lookupKey || lookupKey === DEFAULT_ACCOUNT_ID) {
      return {
        id: DEFAULT_ACCOUNT_ID,
        label: DEFAULT_ACCOUNT_LABEL,
        isDefault: true,
        home: realHome,
        env: buildAgyAccountEnv({ isDefault: true, home: realHome }, this.baseEnv, this.platform, envOpts),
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
        env: buildAgyAccountEnv({ isDefault: true, home: realHome }, this.baseEnv, this.platform, envOpts),
        loginCommand: buildLoginCommand({ isDefault: true, home: realHome }),
      };
    }

    return {
      id: matched.id,
      label: matched.label,
      isDefault: false,
      home: matched.home,
      env: buildAgyAccountEnv({ isDefault: false, home: matched.home }, this.baseEnv, this.platform, envOpts),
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

    const realHome = resolveRealHome(this.baseEnv, this.platform);
    const tokenPayload = input.tokenImport
      ? resolveImportedAgyTokenPayload(input.tokenImport, realHome, this.platform)
      : undefined;

    const id = `${slugifyLabel(label)}-${randomBytes(4).toString("hex")}`;
    const home = input.home?.trim()
      ? path.resolve(expandRealHomeTemplate(input.home.trim(), realHome, this.platform))
      : path.join(this.accountsDir, id);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (tokenPayload) {
      writeAccountTokenFile(home, tokenPayload);
    }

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

  importAccountToken(id: string, input: ImportAgyTokenInput): AgyAccountView {
    if (id === DEFAULT_ACCOUNT_ID) {
      throw new Error("为避免覆盖本机默认登录态，请先创建或选择隔离账号后再导入 Token");
    }

    const state = this.readState();
    const target = state.accounts.find((item) => item.id === id);
    if (!target) {
      throw new Error(`Antigravity account not found: ${id}`);
    }

    const realHome = resolveRealHome(this.baseEnv, this.platform);
    const payload = resolveImportedAgyTokenPayload(input, realHome, this.platform);
    writeAccountTokenFile(target.home, payload);

    const now = Date.now();
    target.updatedAt = now;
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
    deleteQuotaSnapshot(this.usageDir, id);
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

export function createDefaultAccountStore(options?: AgyAccountStoreOptions): AgyAccountStore {
  return new AgyAccountStore(options);
}
