import type {
  AgyAccountConfigView,
  AgyAccountStatusKind,
  AgyAccountView,
} from "@misakacloud/opencode-agy-acp/accounts";
import { HostRequestError, type HostClient, type HostRequestErrorCode } from "@openchamber/sdk";
import type { Tone } from "@openchamber/sdk/ui";
import type {
  AccountsSnapshotResponse,
  CancelOidcLoginResponse,
  ClearStepsResponse,
  CompleteOidcLoginBody,
  CreateAccountBody,
  DeleteSessionStepsResponse,
  ErrorResponse,
  ImportTokenBody,
  QueryUsageResponse,
  RemoveAccountResponse,
  SessionStepsResponse,
  StartOidcLoginResponse,
  StepsListResponse,
  UpdateAccountBody,
  UpdateConfigBody,
} from "../types";

export class ServiceApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ServiceApiError";
    this.status = status;
  }
}

export interface FormattedError {
  code?: HostRequestErrorCode | number;
  title: string;
  detail: string;
  setupRequired: boolean;
}

const SETUP_CODES = new Set<HostRequestErrorCode>([
  "NO_SERVICE",
  "NOT_GRANTED",
  "DISABLED",
  "SERVICE_FAILED",
  "HOST_UNAVAILABLE",
]);

export function formatClientError(error: unknown): FormattedError {
  if (error instanceof HostRequestError) {
    switch (error.code) {
      case "NO_SERVICE":
      case "NOT_GRANTED":
      case "DISABLED":
      case "SERVICE_FAILED":
        return {
          code: error.code,
          title: "Antigravity 账号服务未就绪",
          detail: error.message || "请在 OpenChamber 扩展设置中启用 Antigravity Accounts 后台服务。",
          setupRequired: true,
        };
      default:
        return {
          code: error.code,
          title: "宿主通信失败",
          detail: error.message || `宿主返回错误 (${error.code})`,
          setupRequired: SETUP_CODES.has(error.code),
        };
    }
  }
  if (error instanceof ServiceApiError) {
    return {
      code: error.status,
      title: `操作失败 (${error.status})`,
      detail: error.message,
      setupRequired: false,
    };
  }
  return {
    title: "发生错误",
    detail: error instanceof Error ? error.message : String(error),
    setupRequired: false,
  };
}

export function statusMeta(status: AgyAccountStatusKind): { label: string; tone: Tone } {
  switch (status) {
    case "signed_in":
      return { label: "已登录", tone: "success" };
    case "expired":
      return { label: "已过期", tone: "warning" };
    case "unauthenticated":
      return { label: "未登录", tone: "error" };
    case "system_keyring":
      return { label: "系统钥匙串", tone: "info" };
  }
}

export function formatStatusControlLabel(account: AgyAccountView): string {
  const emailPart = account.email ? ` (${account.email})` : "";
  const raw = `${account.label}${emailPart}`;
  return raw.length > 60 ? `${raw.slice(0, 57)}...` : raw;
}

export interface AgyAccountClient {
  list: () => Promise<AccountsSnapshotResponse>;
  create: (body: CreateAccountBody) => Promise<AccountsSnapshotResponse & { account: AgyAccountView }>;
  update: (
    id: string,
    body: UpdateAccountBody,
  ) => Promise<AccountsSnapshotResponse & { account: AgyAccountView }>;
  importToken: (
    id: string,
    body: ImportTokenBody,
  ) => Promise<AccountsSnapshotResponse & { account: AgyAccountView }>;
  queryUsage: (id: string) => Promise<QueryUsageResponse>;
  startOidcLogin: (id: string) => Promise<StartOidcLoginResponse>;
  completeOidcLogin: (
    id: string,
    body: CompleteOidcLoginBody,
  ) => Promise<AccountsSnapshotResponse & { account: AgyAccountView }>;
  cancelOidcLogin: (id: string, sessionId?: string) => Promise<CancelOidcLoginResponse>;
  remove: (id: string) => Promise<AccountsSnapshotResponse & RemoveAccountResponse>;
  setActive: (id: string) => Promise<AccountsSnapshotResponse & { account: AgyAccountView }>;
  getConfig: () => Promise<AgyAccountConfigView>;
  updateConfig: (body: UpdateConfigBody) => Promise<AccountsSnapshotResponse>;
  listSteps: () => Promise<StepsListResponse>;
  getSessionSteps: (sessionId: string) => Promise<SessionStepsResponse>;
  deleteSessionSteps: (sessionId: string) => Promise<DeleteSessionStepsResponse>;
  clearSteps: () => Promise<ClearStepsResponse>;
}

export function createAgyAccountClient(host: HostClient): AgyAccountClient {
  async function requestJson<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const res = await host.serviceRequest({
      method,
      path,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status >= 400) {
      let msg = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(res.body) as Partial<ErrorResponse>;
        if (typeof parsed.error === "string" && parsed.error) msg = parsed.error;
      } catch {
        if (res.body) msg = res.body;
      }
      throw new ServiceApiError(res.status, msg);
    }
    return (res.body ? JSON.parse(res.body) : {}) as T;
  }

  return {
    list: () => requestJson("GET", "/api/accounts"),
    create: (body) => requestJson("POST", "/api/accounts", body),
    update: (id, body) => requestJson("PATCH", `/api/accounts/${encodeURIComponent(id)}`, body),
    importToken: (id, body) =>
      requestJson("POST", `/api/accounts/${encodeURIComponent(id)}/token`, body),
    queryUsage: (id) =>
      requestJson("POST", `/api/accounts/${encodeURIComponent(id)}/usage`),
    startOidcLogin: (id) =>
      requestJson("POST", `/api/accounts/${encodeURIComponent(id)}/oidc/start`),
    completeOidcLogin: (id, body) =>
      requestJson("POST", `/api/accounts/${encodeURIComponent(id)}/oidc/complete`, body),
    cancelOidcLogin: (id, sessionId) =>
      requestJson(
        "DELETE",
        sessionId
          ? `/api/accounts/${encodeURIComponent(id)}/oidc?sessionId=${encodeURIComponent(sessionId)}`
          : `/api/accounts/${encodeURIComponent(id)}/oidc`,
      ),
    remove: (id) => requestJson("DELETE", `/api/accounts/${encodeURIComponent(id)}`),
    setActive: (id) => requestJson("POST", "/api/accounts/active", { id }),
    getConfig: () => requestJson("GET", "/api/config"),
    updateConfig: (body) => requestJson("PATCH", "/api/config", body),
    listSteps: () => requestJson("GET", "/api/steps"),
    getSessionSteps: (sessionId) =>
      requestJson("GET", `/api/steps/${encodeURIComponent(sessionId)}`),
    deleteSessionSteps: (sessionId) =>
      requestJson("DELETE", `/api/steps/${encodeURIComponent(sessionId)}`),
    clearSteps: () => requestJson("DELETE", "/api/steps"),
  };
}

export async function tryCopyText(host: HostClient, text: string): Promise<boolean> {
  try {
    await host.writeClipboard(text);
    return true;
  } catch {
    return false;
  }
}

export async function openExternalUrl(host: HostClient, url: string): Promise<boolean> {
  try {
    await host.openUrl(url);
    return true;
  } catch {
    try {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        const opened = window.open(url, "_blank", "noopener,noreferrer");
        return Boolean(opened);
      }
    } catch {
      // ignore fallback failure
    }
    return false;
  }
}

export async function copyLoginCommand(host: HostClient, command: string): Promise<boolean> {
  try {
    await host.writeClipboard(command);
    await host.toast({ kind: "success", message: "已复制终端登录命令" });
    return true;
  } catch (err) {
    const formatted = formatClientError(err);
    await host.toast({ kind: "error", message: `复制失败：${formatted.detail}` }).catch(() => {});
    return false;
  }
}
