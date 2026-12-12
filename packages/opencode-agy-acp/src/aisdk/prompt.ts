import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { V3FilePart, V3Prompt, V3PromptMessage } from "./types.ts";

const MAX_PRIOR_HISTORY_CHARS = 48_000;
const MAX_TOOL_SNIPPET_CHARS = 500;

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

function toBase64Data(part: V3FilePart): string | undefined {
  if (!part.mediaType.startsWith("image/")) return undefined;
  if (part.data instanceof Uint8Array) {
    return Buffer.from(part.data).toString("base64");
  }
  if (typeof part.data === "string") {
    const dataUrlMatch = /^data:[^;]+;base64,(.+)$/.exec(part.data);
    if (dataUrlMatch) return dataUrlMatch[1];
    return part.data.startsWith("http://") || part.data.startsWith("https://")
      ? undefined
      : part.data;
  }
  return undefined;
}

function userMessageToBlocks(msg: Extract<V3PromptMessage, { role: "user" }>): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of msg.content) {
    if (part.type === "text" && part.text.length > 0) {
      blocks.push({ type: "text", text: part.text });
    } else if (part.type === "file") {
      const data = toBase64Data(part);
      if (data) {
        blocks.push({ type: "image", mimeType: part.mediaType, data });
      } else {
        throw new Error(`AGY ACP does not support this attachment: ${part.filename ?? part.mediaType}`);
      }
    }
  }
  return blocks;
}

function formatMessageText(msg: V3PromptMessage): string {
  if (msg.role === "system") return msg.content.trim();
  if (msg.role === "user") {
    return msg.content
      .filter((p) => p.type === "text" && p.text.trim())
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("\n")
      .trim();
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

function formatPriorHistory(prompt: V3Prompt, endExclusive: number): string | undefined {
  if (endExclusive <= 0) return undefined;
  const turns: string[] = [];
  for (let i = 0; i < endExclusive; i++) {
    const msg = prompt[i]!;
    if (msg.role === "system") continue;
    const text = formatMessageText(msg);
    if (!text) continue;
    const roleLabel =
      msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool";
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

const CODE_MODE_HEADING_RE = /^(#{1,3})\s+Code Mode(?:\s|$)/;
const MARKDOWN_HEADING_RE = /^(#{1,6})\s+\S/;
const EXECUTE_MENTION_RE = /\bexecute\b/;

/**
 * Remove `# Code Mode` / `## Code Mode` / `### Code Mode` sections that advertise
 * an unavailable `execute` tool, leaving ordinary prose mentions intact.
 */
export function stripUnavailableCodeModeSection(text: string): string {
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const headingMatch = CODE_MODE_HEADING_RE.exec(lines[i]!);
    if (!headingMatch) {
      kept.push(lines[i]!);
      i += 1;
      continue;
    }

    const level = headingMatch[1]!.length;
    let end = i + 1;
    let fence: string | null = null;
    while (end < lines.length) {
      const line = lines[end]!;
      const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[2]![0]!;
        if (!fence) {
          fence = marker;
        } else if (fence === marker) {
          fence = null;
        }
      } else if (!fence) {
        const nextHeading = MARKDOWN_HEADING_RE.exec(line);
        if (nextHeading && nextHeading[1]!.length <= level) break;
      }
      end += 1;
    }

    const body = lines.slice(i + 1, end).join("\n");
    if (EXECUTE_MENTION_RE.test(body)) {
      changed = true;
      // Collapse trailing blank lines before the removed section
      while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
        kept.pop();
      }
      // Skip leading blank lines after the removed section when something precedes it
      while (end < lines.length && lines[end]!.trim() === "" && kept.length > 0) {
        end += 1;
      }
      if (kept.length > 0 && end < lines.length) {
        kept.push("");
      }
      i = end;
      continue;
    }

    for (let j = i; j < end; j += 1) {
      kept.push(lines[j]!);
    }
    i = end;
  }

  return changed ? kept.join("\n").trim() : text;
}

export function extractAgyPromptFromV3(prompt: V3Prompt | undefined): {
  systemPrompt?: string;
  userBlocks: ContentBlock[];
  priorHistoryText?: string;
} {
  if (!prompt || prompt.length === 0) {
    return { userBlocks: [] };
  }

  const systemParts: string[] = [];
  let lastAssistantIndex = -1;

  for (let i = 0; i < prompt.length; i++) {
    const msg = prompt[i]!;
    if (msg.role === "system") {
      const text = stripUnavailableCodeModeSection(msg.content).trim();
      if (text) systemParts.push(text);
    } else if (msg.role === "assistant") {
      lastAssistantIndex = i;
    }
  }

  // 合并最后一条 assistant 之后的所有 user 消息，保留 Hindsight 等插件追加的上下文注入块
  const userBlocks: ContentBlock[] = [];
  for (let i = lastAssistantIndex + 1; i < prompt.length; i++) {
    const msg = prompt[i]!;
    if (msg.role === "user") {
      userBlocks.push(...userMessageToBlocks(msg));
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
