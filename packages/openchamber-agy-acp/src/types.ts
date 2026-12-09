import type {
  AgyAccountConfigFile,
  AgyAccountConfigView,
  AgyAccountView,
} from "@misakacloud/opencode-agy-acp/accounts";
import type { AgySessionStepsRecord } from "@misakacloud/opencode-agy-acp/steps";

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

export interface StepsListResponse {
  sessions: AgySessionStepsRecord[];
  stateFilePath: string;
}

export interface SessionStepsResponse {
  session: AgySessionStepsRecord | null;
  stateFilePath: string;
}

export interface DeleteSessionStepsResponse {
  deleted: boolean;
  sessions: AgySessionStepsRecord[];
  stateFilePath: string;
}

export interface ClearStepsResponse {
  cleared: boolean;
  sessions: AgySessionStepsRecord[];
  stateFilePath: string;
}

export interface ErrorResponse {
  error: string;
}
