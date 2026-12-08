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
  env?: Record<string, string>;
}

export interface AgyAccountConfigView {
  configFilePath: string;
  opencodeConfigDir: string;
  storageDir: string;
  resolvedStorageDir: string;
  autoDetectExistingToolHomes: boolean;
  env: Record<string, string>;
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
}

export interface UpdateAgyAccountInput {
  label?: string;
  home?: string;
}
