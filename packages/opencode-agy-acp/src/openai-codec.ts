import type http from "node:http";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { AgyTurnUsage } from "./acp/protocol.ts";

export interface OpenAIMessagePart {
  type?: string;
  text?: string;
  image_url?: { url?: string };
}

export interface OpenAIMessage {
  role?: string;
  content?: string | OpenAIMessagePart[] | null;
}

export interface ChatCompletionRequest {
  model?: string;
  stream?: boolean;
  messages?: OpenAIMessage[];
}

export interface OpenAIUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export function toOpenAIUsage(usage: AgyTurnUsage | undefined): OpenAIUsage | undefined {
  if (!usage) return undefined;
  const cachedRead = Math.max(0, usage.cachedReadTokens ?? 0);
  const cachedWrite = Math.max(0, usage.cachedWriteTokens ?? 0);
  const outputTokens = Math.max(0, usage.outputTokens ?? 0);
  const thoughtTokens = Math.max(0, usage.thoughtTokens ?? 0);

  // 若 inputTokens 小于缓存总量，说明 ACP 的 inputTokens 仅计非缓存输入，需加回以匹配 OpenAI prompt_tokens 总口径
  const rawInput = Math.max(0, usage.inputTokens ?? 0);
  const rawPromptTokens =
    rawInput < cachedRead + cachedWrite ? rawInput + cachedRead + cachedWrite : rawInput;

  let promptTokens = rawPromptTokens;
  let scaledCachedRead = cachedRead;
  let scaledCachedWrite = cachedWrite;

  // 若存在单次窗口实时占用 usage_update.used，且各内部 step 累加已超过当前窗口，收敛回真实窗口大小
  if (
    typeof usage.contextUsedTokens === "number" &&
    Number.isFinite(usage.contextUsedTokens) &&
    usage.contextUsedTokens > 0 &&
    rawPromptTokens > usage.contextUsedTokens
  ) {
    promptTokens = Math.round(usage.contextUsedTokens);
    const scale = rawPromptTokens > 0 ? promptTokens / rawPromptTokens : 1;
    scaledCachedRead = Math.min(promptTokens, Math.round(cachedRead * scale));
    scaledCachedWrite = Math.min(
      Math.max(0, promptTokens - scaledCachedRead),
      Math.round(cachedWrite * scale),
    );
  }

  return {
    prompt_tokens: promptTokens,
    completion_tokens: outputTokens,
    total_tokens: promptTokens + outputTokens,
    ...(scaledCachedRead > 0 || scaledCachedWrite > 0
      ? {
          prompt_tokens_details: {
            ...(scaledCachedRead > 0 ? { cached_tokens: scaledCachedRead } : {}),
            ...(scaledCachedWrite > 0 ? { cache_write_tokens: scaledCachedWrite } : {}),
          },
        }
      : {}),
    ...(thoughtTokens > 0
      ? { completion_tokens_details: { reasoning_tokens: thoughtTokens } }
      : {}),
  };
}

export function resolveResponseModel(modelId?: string): string {
  return modelId || "antigravity";
}

export function toAcpContentBlocks(content: OpenAIMessage["content"]): ContentBlock[] {
  if (typeof content === "string") {
    return content ? [{ type: "text", text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const blocks: ContentBlock[] = [];
  for (const part of content) {
    if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "image_url" && typeof part.image_url?.url === "string") {
      const match = /^data:([^;]+);base64,(.+)$/.exec(part.image_url.url);
      if (match) {
        blocks.push({
          type: "image",
          mimeType: match[1]!,
          data: match[2]!,
        });
      }
    }
  }
  return blocks;
}

const MAX_PRIOR_HISTORY_CHARS = 48_000;

function extractPlainText(content: OpenAIMessage["content"]): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

function formatPriorHistory(messages: OpenAIMessage[], endExclusive: number): string | undefined {
  if (endExclusive <= 0) return undefined;
  const turns: string[] = [];
  for (let i = 0; i < endExclusive; i++) {
    const msg = messages[i]!;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractPlainText(msg.content);
    if (!text) continue;
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    turns.push(`[${roleLabel}]\n${text}`);
  }
  if (turns.length === 0) return undefined;

  let joined = turns.join("\n\n");
  if (joined.length > MAX_PRIOR_HISTORY_CHARS) {
    joined = `...(earlier history truncated)...\n\n${joined.slice(-MAX_PRIOR_HISTORY_CHARS)}`;
  }

  return [
    "<prior_conversation_history>",
    "(This OpenCode session switched to Antigravity mid-conversation. Here is the preceding conversation history for context:)",
    joined,
    "</prior_conversation_history>",
  ].join("\n");
}

export function extractPromptPayload(messages: OpenAIMessage[] | undefined): {
  systemPrompt?: string;
  userBlocks: ContentBlock[];
  priorHistoryText?: string;
} {
  if (!messages || messages.length === 0) {
    return { userBlocks: [] };
  }

  const systemParts: string[] = [];
  let lastAssistantIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractPlainText(msg.content);
      if (text) systemParts.push(text);
    } else if (msg.role === "assistant") {
      lastAssistantIndex = i;
    }
  }

  // 合并最后一条 assistant 之后的所有 user 消息，防止 Hindsight 等插件追加的 user 上下文覆盖用户输入
  const userBlocks: ContentBlock[] = [];
  for (let i = lastAssistantIndex + 1; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      userBlocks.push(...toAcpContentBlocks(msg.content));
    }
  }

  const priorHistoryText =
    lastAssistantIndex >= 0 ? formatPriorHistory(messages, lastAssistantIndex + 1) : undefined;

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    userBlocks,
    ...(priorHistoryText ? { priorHistoryText } : {}),
  };
}

export function writeSseChunk(
  res: http.ServerResponse,
  id: string,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: OpenAIUsage,
): void {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
    ...(usage ? { usage } : {}),
  };
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export function buildChatCompletionResponse(
  id: string,
  model: string,
  content: string,
  usage?: OpenAIUsage,
) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

export function readJsonBody(req: http.IncomingMessage): Promise<ChatCompletionRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? (JSON.parse(raw) as ChatCompletionRequest) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

export function decodeHeader(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
