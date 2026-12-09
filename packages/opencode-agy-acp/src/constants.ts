export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity (ACP)";
export const OPENAI_COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible";
export const AGY_AISDK_PACKAGE_NAME = "@misakacloud/opencode-agy-acp";
export const AGY_AISDK_PACKAGE = `aisdk:${AGY_AISDK_PACKAGE_NAME}`;

export const SESSION_HEADER = "x-opencode-agy-session";
export const DIRECTORY_HEADER = "x-opencode-agy-directory";
export const KIND_HEADER = "x-opencode-agy-kind";
export const THOUGHT_LEVEL_HEADER = "x-opencode-agy-thought-level";
export const ACCOUNT_HEADER = "x-agy-account-id";
export const CHILD_SESSION_HEADER = "x-opencode-agy-child-session";

export const MIN_AGY_VERSION = [1, 5, 1] as const;
export const MIN_AGY_VERSION_LABEL = "1.5.1";

// 参照 Paseo: agy 1.5.21 中继子代理审批到父会话，格式为 <uuid>:<call-id>
export const RELAYED_SUBAGENT_TOOL_CALL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

// 参照 Paseo: agy 1.5.17-1.5.19 将部分执行器失败作为助手文本返回并结束 turn
export const TRAILING_EXECUTOR_ERROR_RE =
  /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
export const STANDALONE_EXECUTOR_ERROR_RE =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;
