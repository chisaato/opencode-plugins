export const DEFAULT_ACCOUNT_ID = "default";
export const DEFAULT_ACCOUNT_LABEL = "System Default";
export const ACCOUNTS_STATE_VERSION = 1;
export const DEFAULT_STORAGE_SUBDIR = "opencode-agy-acp";
export const CONFIG_FILE_NAME = "opencode-agy-acp.json";

export type AgyAccountStatusKind =
  | "signed_in"
  | "expired"
  | "unauthenticated"
  | "system_keyring";

export interface AgyAccountRecord {
  id: string;
  label: string;
  home: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgyAccountStateFile {
  version: 1;
  activeAccountId: string;
  accounts: AgyAccountRecord[];
}

export interface AgyAccountConfigFile {
  storageDir?: string;
  autoDetectExistingToolHomes?: boolean;
  syncUsageOnActiveSession?: boolean;
  env?: Record<string, string>;
}

export interface AgyAccountConfigView {
  configFilePath: string;
  opencodeConfigDir: string;
  storageDir: string;
  resolvedStorageDir: string;
  autoDetectExistingToolHomes: boolean;
  syncUsageOnActiveSession: boolean;
  env: Record<string, string>;
}

export type AgyQuotaSource = "manual" | "active_session";

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number | null;
  resetTime?: string;
  description?: string;
  disabled?: boolean;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyAccountQuotaSnapshot {
  accountId: string;
  fetchedAt: number;
  source: AgyQuotaSource;
  tier?: string;
  groups: AgyQuotaGroup[];
  lastError?: string;
  lastErrorAt?: number;
}

export interface ImportAgyTokenInput {
  tokenJson?: string;
  sourcePath?: string;
}

export interface AgyAccountInspection {
  status: AgyAccountStatusKind;
  email?: string;
  expiresAt?: number;
  tokenPath: string;
}

export interface AgyAccountView {
  id: string;
  label: string;
  isDefault: boolean;
  active: boolean;
  home: string;
  status: AgyAccountStatusKind;
  email?: string;
  expiresAt?: number;
  tokenPath: string;
  loginCommand: string;
  quota?: AgyAccountQuotaSnapshot;
  createdAt: number;
  updatedAt: number;
}

export interface ResolvedAgyAccount {
  id: string;
  label: string;
  isDefault: boolean;
  home: string;
  env: NodeJS.ProcessEnv;
  loginCommand: string;
}

export interface CreateAgyAccountInput {
  label: string;
  home?: string;
  tokenImport?: ImportAgyTokenInput;
}

export interface UpdateAgyAccountInput {
  label?: string;
  home?: string;
}
