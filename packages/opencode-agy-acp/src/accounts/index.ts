import { AgyAccountStore } from "./store.ts";
import type { ResolvedAgyAccount } from "./types.ts";

export {
  readAccountConfigFile,
  resolveConfigFilePath,
  resolveEffectiveAccountConfig,
  writeAccountConfigFile,
  type ResolveAccountConfigOptions,
} from "./config.ts";
export {
  buildAgyAccountEnv,
  buildCustomBackfillEnv,
  buildLoginCommand,
  buildToolHomeEnv,
  expandRealHomeTemplate,
  resolveAccountsDir,
  resolveOpenCodeConfigDir,
  resolveRealHome,
  resolveStateRoot,
  resolveStorageDir,
  shellQuote,
  type AgyAccountEnvOptions,
  type ToolHomeEnvOptions,
} from "./env.ts";
export { getTokenFilePath, inspectAccountStatus } from "./inspect.ts";
export {
  AgyOidcSessionManager,
  extractAgyOAuthUrl,
  normalizeSubmittedOidcCode,
  startAgyOidcLogin,
  type AgyOidcLoginSession,
  type CompleteAgyOidcResult,
  type OidcLoginProcess,
  type OidcSpawnFn,
  type StartAgyOidcLoginOptions,
  type StartAgyOidcResult,
} from "./oidc-login.ts";
export {
  AgyCredentialSync,
  formatAgyCredentialLabel,
  readAgyCredentialAccountId,
  watchAgyAccountStoreFile,
  type AgyCredentialActivateLike,
  type AgyCredentialValueLike,
  type AgyIntegrationConnectionLike,
  type AgyIntegrationOAuthLike,
  type AgyIntegrationSyncClientLike,
  type CreateAgyCredentialSyncOptions,
} from "./credential-sync.ts";
export { AgyAccountStore, createDefaultAccountStore, type AgyAccountStoreOptions } from "./store.ts";
export {
  normalizeImportedAgyTokenPayload,
  resolveImportedAgyTokenPayload,
  writeAccountTokenFile,
} from "./token-import.ts";
export {
  deleteQuotaSnapshot,
  fetchAccountQuota,
  maybeRefreshActiveAccountQuota,
  parseAgyUsageOutput,
  readQuotaSnapshot,
  recordQuotaErrorSnapshot,
  recordQuotaTierSnapshot,
  saveQuotaSnapshot,
  type ActiveUsageSyncOptions,
  type FetchAccountQuotaOptions,
  type UsageCommandRunner,
} from "./usage.ts";
export {
  ACCOUNTS_STATE_VERSION,
  CONFIG_FILE_NAME,
  DEFAULT_ACCOUNT_ID,
  DEFAULT_ACCOUNT_LABEL,
  DEFAULT_STORAGE_SUBDIR,
  type AgyAccountConfigFile,
  type AgyAccountConfigView,
  type AgyAccountInspection,
  type AgyAccountQuotaSnapshot,
  type AgyAccountRecord,
  type AgyAccountStateFile,
  type AgyAccountStatusKind,
  type AgyAccountView,
  type AgyQuotaBucket,
  type AgyQuotaGroup,
  type AgyQuotaSource,
  type CreateAgyAccountInput,
  type ImportAgyTokenInput,
  type ResolvedAgyAccount,
  type UpdateAgyAccountInput,
} from "./types.ts";

export function isAuthRequiredError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const maybe = err as { code?: unknown; message?: unknown };
  if (maybe.code === -32000) return true;
  if (typeof maybe.message === "string" && /authentication required/i.test(maybe.message)) {
    return true;
  }
  return false;
}

export function formatAuthRequiredError(
  account: Pick<ResolvedAgyAccount, "id" | "label" | "isDefault" | "home" | "loginCommand">,
  rawMessage?: string,
): string {
  const detail = rawMessage ? ` (${rawMessage})` : "";
  return [
    `Antigravity 账号 "${account.label}" (${account.id}) 尚未登录或凭证已失效${detail}。`,
    `隔离 HOME: ${account.home}`,
    `请在终端手动执行以下命令完成登录后重试：`,
    account.loginCommand,
  ].join("\n");
}
