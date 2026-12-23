import { readFileSync } from "node:fs";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { PROVIDER_ID } from "../constants.ts";
import { fenceSlashLeadingText, offloadAttachmentToDisk } from "./frame-budget.ts";
import {
  sanitizeOpenCodePlainSystemText,
  stripUnavailableCodeModeSection,
  type FilterOpenCodeSystemOptions,
} from "./oc-system-prompt.ts";
import { AGY_TOOL_CALL_ID_PREFIX } from "./stream.ts";
import type { V3FilePart, V3Prompt, V3PromptMessage } from "./types.ts";

export { stripUnavailableCodeModeSection };

const MAX_PRIOR_HISTORY_CHARS = 160_000;
const MAX_TOOL_SNIPPET_CHARS = 500;
const BASE64_CLEAN_RE = /^[A-Za-z0-9+/=\s]+$/;
const AGY_QUESTION_TOOL_CALL_ID_PREFIX = "agy-question-";

export interface ExtractAgyPromptOptions extends FilterOpenCodeSystemOptions {
  supportsAudio?: boolean;
  offloadDir?: string;
  offloadUnsupportedAttachments?: boolean;
}

export interface FormatConversationSliceOptions {
  skipAgyNativeAssistant?: boolean;
  maxChars?: number;
  isAssistantFromAgy?: (msg: V3PromptMessage) => boolean;
}

function stringifyCompact(value: unknown): string {
  if (typeof value === "string") {
    return value.length > MAX_TOOL_SNIPPET_CHARS
      ? `${value.slice(0, MAX_TOOL_SNIPPET_CHARS)}...`
      : value;
  }
  try {
    const raw = JSON.stringify(value);
    if (!raw) return "";
    return raw.length > MAX_TOOL_SNIPPET_CHARS ? `${raw.slice(0, MAX_TOOL_SNIPPET_CHARS)}...` : raw;
  } catch {
    return String(value);
  }
}

interface DecodedFilePayload {
  bytes: Uint8Array;
  base64: string;
}

// 统一解码 V3FilePart 中的 Uint8Array / data URL / base64 字符串 / file:// URL
function decodeFilePartPayload(part: V3FilePart): DecodedFilePayload | undefined {
  if (part.data instanceof Uint8Array) {
    return {
      bytes: part.data,
      base64: Buffer.from(part.data).toString("base64"),
    };
  }

  if (part.data instanceof URL) {
    if (part.data.protocol === "file:") {
      try {
        const buf = readFileSync(part.data);
        return { bytes: new Uint8Array(buf), base64: buf.toString("base64") };
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  if (typeof part.data === "string") {
    if (part.data.startsWith("http://") || part.data.startsWith("https://")) {
      return undefined;
    }
    const dataUrlMatch = /^data:[^;,]*?(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i.exec(part.data);
    if (dataUrlMatch) {
      const isBase64 = Boolean(dataUrlMatch[1]);
      const rawBody = dataUrlMatch[2] ?? "";
      if (isBase64) {
        const normalizedB64 = rawBody.replace(/\s+/g, "");
        return {
          bytes: new Uint8Array(Buffer.from(normalizedB64, "base64")),
          base64: normalizedB64,
        };
      }
      let decodedText = rawBody;
      try {
        decodedText = decodeURIComponent(rawBody);
      } catch {
        // 非 URL 编码的原始文本保持原样
      }
      const buf = Buffer.from(decodedText, "utf8");
      return { bytes: new Uint8Array(buf), base64: buf.toString("base64") };
    }

    const trimmed = part.data.trim();
    if (trimmed.length > 0 && BASE64_CLEAN_RE.test(trimmed) && trimmed.replace(/\s+/g, "").length % 4 === 0) {
      const cleanB64 = trimmed.replace(/\s+/g, "");
      return {
        bytes: new Uint8Array(Buffer.from(cleanB64, "base64")),
        base64: cleanB64,
      };
    }

    const utf8Buf = Buffer.from(part.data, "utf8");
    return { bytes: new Uint8Array(utf8Buf), base64: utf8Buf.toString("base64") };
  }

  return undefined;
}

function userMessageToBlocks(
  msg: Extract<V3PromptMessage, { role: "user" }>,
  options?: ExtractAgyPromptOptions,
): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of msg.content) {
    if (part.type === "text" && part.text.length > 0) {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "file") {
      const payload = decodeFilePartPayload(part);
      const canOffload =
        options?.offloadUnsupportedAttachments === true || Boolean(options?.offloadDir);
      if (part.mediaType.startsWith("image/") && payload) {
        blocks.push({ type: "image", mimeType: part.mediaType, data: payload.base64 });
      } else if (part.mediaType.startsWith("audio/") && options?.supportsAudio && payload) {
        blocks.push({ type: "audio", data: payload.base64, mimeType: part.mediaType });
      } else if (payload && canOffload) {
        // 运行时开启卸载目录后，将非图片附件安全落盘并引导 AGY 用 read_file 读取
        const savedPath = offloadAttachmentToDisk({
          data: payload.bytes,
          mediaType: part.mediaType,
          filename: part.filename,
          offloadDir: options?.offloadDir,
        });
        blocks.push({
          type: "text",
          text: `[Attached file (${part.mediaType}): ${savedPath} — use read_file to inspect]`,
        });
      } else {
        throw new Error(
          `AGY ACP does not support this attachment: ${part.filename ?? part.mediaType}`,
        );
      }
    }
  }
  return blocks;
}

function formatMessageText(msg: V3PromptMessage): string {
  if (msg.role === "system") return msg.content.trim();
  if (msg.role === "user") {
    const userSegments: string[] = [];
    for (const part of msg.content) {
      if (part.type === "text" && part.text.trim()) {
        userSegments.push(fenceSlashLeadingText(part.text));
      } else if (part.type === "file") {
        userSegments.push(
          `[Prior attachment (${part.mediaType}): ${part.filename ?? part.mediaType}]`,
        );
      }
    }
    return userSegments.join("\n").trim();
  }
  if (msg.role === "assistant") {
    const segments: string[] = [];
    for (const part of msg.content) {
      if (part.type === "text" && part.text.trim()) {
        segments.push(part.text.trim());
      } else if (part.type === "tool-call") {
        segments.push(`[ToolCall ${part.toolName}: ${stringifyCompact(part.input)}]`);
      } else if (part.type === "tool-result") {
        segments.push(
          `[ToolResult ${part.toolName}: ${stringifyCompact(part.output.value ?? part.output)}]`,
        );
      }
    }
    return segments.join("\n").trim();
  }
  const toolSegments: string[] = [];
  for (const part of msg.content) {
    if (part.type === "tool-result") {
      toolSegments.push(
        `[ToolResult ${part.toolName}: ${stringifyCompact(part.output.value ?? part.output)}]`,
      );
    }
  }
  return toolSegments.join("\n").trim();
}

export type AssistantMessageOrigin = "agy" | "foreign" | "unknown";

function isAgyNativeToolCallId(toolCallId: unknown): boolean {
  return (
    typeof toolCallId === "string" &&
    (toolCallId.startsWith(AGY_TOOL_CALL_ID_PREFIX) ||
      toolCallId.startsWith(AGY_QUESTION_TOOL_CALL_ID_PREFIX))
  );
}

// 统一识别 assistant 消息来源（AGY 原生 / 明确外部模型 / 无元数据纯文本 unknown），消除历史切片与会话增量同步口径漂移
export function classifyAssistantMessageOrigin(
  msg: V3PromptMessage,
  customPredicate?: (msg: V3PromptMessage) => boolean,
): AssistantMessageOrigin {
  if (msg.role !== "assistant") return "unknown";
  if (customPredicate) {
    return customPredicate(msg) ? "agy" : "foreign";
  }

  const record = msg as unknown as {
    providerID?: unknown;
    metadata?: Record<string, unknown>;
    providerOptions?: Record<string, unknown>;
  };
  const directProvider =
    typeof record.providerID === "string" && record.providerID.trim()
      ? record.providerID.trim()
      : undefined;
  const metaProvider =
    typeof record.metadata?.providerID === "string" && record.metadata.providerID.trim()
      ? record.metadata.providerID.trim()
      : undefined;
  const explicitProvider = directProvider ?? metaProvider;

  if (explicitProvider === PROVIDER_ID) {
    return "agy";
  }
  if (explicitProvider && explicitProvider !== PROVIDER_ID) {
    return "foreign";
  }
  if (
    record.providerOptions &&
    typeof record.providerOptions === "object" &&
    PROVIDER_ID in record.providerOptions
  ) {
    return "agy";
  }

  const toolParts = msg.content.filter(
    (part) => part.type === "tool-call" || part.type === "tool-result",
  );
  if (toolParts.length === 0) return "unknown";

  return toolParts.every((part) => isAgyNativeToolCallId(part.toolCallId)) ? "agy" : "foreign";
}

// 识别标记为 AGY 产出或所有工具调用均属 AGY 的本会话原生 assistant 消息
export function isAgyNativeAssistantMessage(
  msg: V3PromptMessage,
  customPredicate?: (msg: V3PromptMessage) => boolean,
): boolean {
  return classifyAssistantMessageOrigin(msg, customPredicate) === "agy";
}

export function isAgyOnlyToolMessage(msg: Extract<V3PromptMessage, { role: "tool" }>): boolean {
  const results = msg.content.filter((part) => part.type === "tool-result");
  if (results.length === 0) return false;
  return results.every(
    (part) => part.type === "tool-result" && isAgyNativeToolCallId(part.toolCallId),
  );
}

// 格式化区间 [startIndex, endIndex) 的对话历史；开启 skipAgyNativeAssistant 时跳过纯 AGY 本会话轮次
export function formatConversationSlice(
  messages: V3Prompt,
  startIndex: number,
  endIndex: number,
  options?: FormatConversationSliceOptions,
): string | undefined {
  const start = Math.max(0, Math.trunc(startIndex));
  const end = Math.min(messages.length, Math.trunc(endIndex));
  if (start >= end) return undefined;

  const nonSystem: V3PromptMessage[] = [];
  for (let i = start; i < end; i += 1) {
    const msg = messages[i]!;
    if (msg.role !== "system") nonSystem.push(msg);
  }
  if (nonSystem.length === 0) return undefined;

  const selectedMessages: V3PromptMessage[] = [];
  if (!options?.skipAgyNativeAssistant) {
    selectedMessages.push(...nonSystem);
  } else {
    // 按对话轮次（连续 user 消息 + 后续 assistant/tool 响应）分组，整轮均为 AGY 原生响应时整体跳过
    let idx = 0;
    while (idx < nonSystem.length) {
      const turnUsers: V3PromptMessage[] = [];
      while (idx < nonSystem.length && nonSystem[idx]!.role === "user") {
        turnUsers.push(nonSystem[idx]!);
        idx += 1;
      }
      const turnResponses: V3PromptMessage[] = [];
      while (idx < nonSystem.length && nonSystem[idx]!.role !== "user") {
        turnResponses.push(nonSystem[idx]!);
        idx += 1;
      }

      if (turnResponses.length === 0) {
        selectedMessages.push(...turnUsers);
        continue;
      }

      const assistants = turnResponses.filter((m) => m.role === "assistant");
      const tools = turnResponses.filter(
        (m): m is Extract<V3PromptMessage, { role: "tool" }> => m.role === "tool",
      );
      const isPureAgyTurn =
        assistants.length > 0 &&
        assistants.every((m) => isAgyNativeAssistantMessage(m, options.isAssistantFromAgy)) &&
        tools.every(isAgyOnlyToolMessage);

      if (!isPureAgyTurn) {
        selectedMessages.push(...turnUsers, ...turnResponses);
      }
    }
  }

  const turns: string[] = [];
  for (const msg of selectedMessages) {
    const text = formatMessageText(msg);
    if (!text) continue;
    const roleLabel =
      msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool";
    turns.push(`[${roleLabel}]\n${text}`);
  }
  if (turns.length === 0) return undefined;

  const maxChars = options?.maxChars ?? MAX_PRIOR_HISTORY_CHARS;
  let joined = turns.join("\n\n");
  if (joined.length > maxChars) {
    joined = `...(earlier history truncated)...\n\n${joined.slice(-maxChars)}`;
  }
  return joined;
}

function formatPriorHistory(prompt: V3Prompt, endExclusive: number): string | undefined {
  const joined = formatConversationSlice(prompt, 0, endExclusive, {
    maxChars: MAX_PRIOR_HISTORY_CHARS,
  });
  if (!joined) return undefined;

  return [
    "<prior_conversation_history>",
    "(This OpenCode session switched to Antigravity mid-conversation. Here is the preceding conversation history for context:)",
    joined,
    "</prior_conversation_history>",
  ].join("\n");
}

export function extractAgyPromptFromV3(
  prompt: V3Prompt | undefined,
  options?: ExtractAgyPromptOptions,
): {
  systemPrompt?: string;
  userBlocks: ContentBlock[];
  priorHistoryText?: string;
} {
  if (!prompt || prompt.length === 0) {
    return { userBlocks: [] };
  }

  const systemParts: string[] = [];
  let lastAssistantIndex = -1;

  for (let i = 0; i < prompt.length; i += 1) {
    const msg = prompt[i]!;
    if (msg.role === "system") {
      const text = sanitizeOpenCodePlainSystemText(msg.content, options);
      if (text) systemParts.push(text);
    } else if (msg.role === "assistant") {
      lastAssistantIndex = i;
    }
  }

  // 合并最后一条 assistant 之后的所有 user 消息，保留 Hindsight 等插件追加的上下文注入块
  const userBlocks: ContentBlock[] = [];
  for (let i = lastAssistantIndex + 1; i < prompt.length; i += 1) {
    const msg = prompt[i]!;
    if (msg.role === "user") {
      userBlocks.push(...userMessageToBlocks(msg, options));
    }
  }

  const priorHistoryText =
    lastAssistantIndex >= 0 ? formatPriorHistory(prompt, lastAssistantIndex + 1) : undefined;

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    userBlocks,
    ...(priorHistoryText ? { priorHistoryText } : {}),
  };
}
