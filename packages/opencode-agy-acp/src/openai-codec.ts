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
  const cachedRead = usage.cachedReadTokens ?? 0;
  const cachedWrite = usage.cachedWriteTokens ?? 0;
  const thoughtTokens = usage.thoughtTokens ?? 0;

  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens,
    ...(cachedRead > 0 || cachedWrite > 0
      ? {
          prompt_tokens_details: {
            ...(cachedRead > 0 ? { cached_tokens: cachedRead } : {}),
            ...(cachedWrite > 0 ? { cache_write_tokens: cachedWrite } : {}),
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

export function extractPromptPayload(messages: OpenAIMessage[] | undefined): {
  systemPrompt?: string;
  userBlocks: ContentBlock[];
} {
  if (!messages || messages.length === 0) {
    return { userBlocks: [] };
  }

  const systemParts: string[] = [];
  let lastAssistantIndex = -1;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    if (msg.role === "system" || msg.role === "developer") {
      if (typeof msg.content === "string" && msg.content.trim()) {
        systemParts.push(msg.content.trim());
      } else if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n")
          .trim();
        if (text) systemParts.push(text);
      }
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

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join("\n\n") : undefined,
    userBlocks,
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
