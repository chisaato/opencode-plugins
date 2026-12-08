import type {
  AgyAccountConfigFile,
  AgyAccountConfigView,
  AgyAccountView,
} from "@misakacloud/opencode-agy-acp/accounts";

export interface AccountsSnapshotResponse {
  activeAccountId: string;
  stateFilePath: string;
  accounts: AgyAccountView[];
  config: AgyAccountConfigView;
}

export interface CreateAccountBody {
  label: string;
  home?: string;
}

export interface UpdateAccountBody {
  label?: string;
  home?: string;
}

export interface SetActiveAccountBody {
  id: string;
}

export type UpdateConfigBody = AgyAccountConfigFile;

export interface RemoveAccountResponse {
  removedId: string;
  activeAccountId: string;
}

export interface ErrorResponse {
  error: string;
}
