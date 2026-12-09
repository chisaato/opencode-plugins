import { AGY_TOOL_CALL_ID_PREFIX } from "./stream.ts";

const MAX_PART_PREVIEW_CHARS = 400;

interface HostedPartLike {
  type?: unknown;
  id?: unknown;
  name?: unknown;
  input?: unknown;
  result?: { type?: unknown; value?: unknown };
  providerExecuted?: unknown;
}

function isAgyHostedPart(part: unknown): part is HostedPartLike {
  if (!part || typeof part !== "object") return false;
  const p = part as HostedPartLike;
  return (
    p.providerExecuted === true &&
    typeof p.id === "string" &&
    p.id.startsWith(AGY_TOOL_CALL_ID_PREFIX) &&
    (p.type === "tool-call" || p.type === "tool-result")
  );
}

function compactValue(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > MAX_PART_PREVIEW_CHARS
      ? `${trimmed.slice(0, MAX_PART_PREVIEW_CHARS)}...`
      : trimmed;
  }
  try {
    const encoded = JSON.stringify(value);
    if (!encoded) return "";
    return encoded.length > MAX_PART_PREVIEW_CHARS
      ? `${encoded.slice(0, MAX_PART_PREVIEW_CHARS)}...`
      : encoded;
  } catch {
    return String(value);
  }
}

/**
 * 当非 AGY 模型（或 title/compaction/generate 辅助模型）消费包含 AGY 托管工具的会话历史时，
 * 将 agy: 前缀的 providerExecuted tool-call/tool-result 转写为可读文本摘要，
 * 避免 OpenAI Chat 等协议下发层因不认识 providerExecuted 助手工具块而报错。
 */
export function rewriteForeignHostedTools<T extends Record<string, unknown>>(messages: T[]): T[] {
  let changed = false;
  const next = messages.map((msg) => {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) return msg;
    const parts = msg.content as unknown[];
    if (!parts.some(isAgyHostedPart)) return msg;

    changed = true;
    const callsById = new Map<string, HostedPartLike>();
    const resultsById = new Map<string, HostedPartLike>();
    for (const part of parts) {
      if (!isAgyHostedPart(part) || typeof part.id !== "string") continue;
      if (part.type === "tool-call") callsById.set(part.id, part);
      else if (part.type === "tool-result") resultsById.set(part.id, part);
    }

    const emittedIds = new Set<string>();
    const rewrittenContent: unknown[] = [];
    for (const part of parts) {
      if (!isAgyHostedPart(part) || typeof part.id !== "string") {
        rewrittenContent.push(part);
        continue;
      }
      if (emittedIds.has(part.id)) continue;
      emittedIds.add(part.id);

      const call = callsById.get(part.id);
      const res = resultsById.get(part.id);
      const toolName =
        (typeof call?.name === "string" && call.name) ||
        (typeof res?.name === "string" && res.name) ||
        "agy_tool";
      const inputSummary = call?.input !== undefined ? compactValue(call.input) : "";
      const resultPayload = res?.result ? (res.result.value ?? res.result) : undefined;
      const resultSummary = resultPayload !== undefined ? compactValue(resultPayload) : "";

      const text =
        inputSummary && resultSummary
          ? `[Tool ${toolName}(${inputSummary}) -> ${resultSummary}]`
          : inputSummary
            ? `[Tool ${toolName}(${inputSummary})]`
            : resultSummary
              ? `[Tool ${toolName} -> ${resultSummary}]`
              : `[Tool ${toolName}]`;

      rewrittenContent.push({ type: "text", text });
    }

    return { ...msg, content: rewrittenContent };
  });

  return changed ? next : messages;
}
