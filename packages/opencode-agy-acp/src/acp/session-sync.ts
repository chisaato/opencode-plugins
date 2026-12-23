import { createHash } from "node:crypto";
import {
  classifyAssistantMessageOrigin,
  formatConversationSlice,
  isAgyOnlyToolMessage,
} from "../aisdk/prompt.ts";
import type { V3Prompt, V3PromptMessage } from "../aisdk/types.ts";
import type { AgySessionBindingRecord } from "./session-map.ts";

export const MAX_SYSTEM_PROMPT_UPDATES = 8;
export const EMPTY_SYSTEM_PROMPT_HASH = "empty";
export const INCREMENTAL_HISTORY_URI = "urn:opencode-agy:incremental-history";
export const ROTATED_HISTORY_URI = "urn:opencode-agy:prior-history";

const EPHEMERAL_HINDSIGHT_MEMORY_RE = /^\s*<hindsight_memory>[\s\S]*<\/hindsight_memory>\s*$/;
const RESET_TO_STANDARD_SYSTEM_UPDATE =
  "[OpenCode session instructions updated]\nCustom agent role instructions cleared; follow standard workspace rules.";

export interface PlanStatefulAgyTurnParams {
  prompt: V3Prompt;
  systemPrompt?: string;
  existingRecord?: AgySessionBindingRecord;
  isAssistantFromAgy?: (msg: V3PromptMessage) => boolean;
}

export interface StatefulAgyTurnPlan {
  rotateSession: boolean;
  rotationReason?: "history_shrunk" | "boundary_mismatch";
  contextResource?: {
    uri: string;
    text: string;
  };
  systemUpdateText?: string;
  nextWatermarkCount: number;
  nextBoundaryFingerprint: string;
  nextSystemPromptHash: string;
  nextSystemPromptUpdates: number;
  nextCompactionCount: number;
  nextPendingOwnTurn: boolean;
}

function sha256Short(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 24);
}

export function hashSystemPrompt(systemPrompt: string | undefined): string {
  const trimmed = systemPrompt?.trim();
  if (!trimmed) return EMPTY_SYSTEM_PROMPT_HASH;
  return createHash("sha256").update(trimmed, "utf8").digest("hex");
}

function summarizeMessageSignature(msg: V3PromptMessage): string {
  // system 内容由 systemPromptHash 独立追踪，不纳入消息边界指纹以免中途切 Agent 时误判为历史回退
  if (msg.role === "system") {
    return "system";
  }

  if (msg.role === "user") {
    const tokens = msg.content.map((part) => {
      if (part.type === "text") {
        return `t:${sha256Short(part.text.trim())}`;
      }
      return `f:${part.mediaType}:${part.filename ?? ""}`;
    });
    return `user[${tokens.join(",")}]`;
  }

  if (msg.role === "assistant") {
    const tokens: string[] = [];
    for (const part of msg.content) {
      if (part.type === "text" && part.text.trim()) {
        tokens.push(`t:${sha256Short(part.text.trim())}`);
      } else if (part.type === "tool-call") {
        tokens.push(`tc:${part.toolCallId}:${part.toolName}`);
      } else if (part.type === "tool-result") {
        tokens.push(`tr:${part.toolCallId}:${part.toolName}`);
      }
    }
    return `assistant[${tokens.join(",")}]`;
  }

  const toolTokens = msg.content.map((part) =>
    part.type === "tool-result"
      ? `tr:${part.toolCallId}:${part.toolName}`
      : `ap:${part.approvalId}:${String(part.approved)}`,
  );
  return `tool[${toolTokens.join(",")}]`;
}

// 识别 maskDeliveredSteers 临时合成的空内容 assistant 转向边界占位消息
function isSyntheticEmptyAssistantMessage(msg: V3PromptMessage): boolean {
  return msg.role === "assistant" && msg.content.length === 0;
}

// 对前 count 条有效消息计算稳定边界指纹（忽略合成空 assistant），识别 Compaction 摘要替换与 Undo 消息改写
export function computeMessageBoundaryFingerprint(prompt: V3Prompt, count: number): string {
  const withoutSynthetic = prompt.some(isSyntheticEmptyAssistantMessage)
    ? prompt.filter((msg) => !isSyntheticEmptyAssistantMessage(msg))
    : prompt;
  const effectiveCount = Math.max(0, Math.min(withoutSynthetic.length, Math.trunc(count)));
  const signatures: string[] = [`n=${effectiveCount}`];
  for (let i = 0; i < effectiveCount; i += 1) {
    signatures.push(summarizeMessageSignature(withoutSynthetic[i]!));
  }
  return sha256Short(signatures.join("|"));
}

function isEphemeralInjectedUserMessage(msg: V3PromptMessage): boolean {
  if (msg.role !== "user" || msg.content.length === 0) return false;
  return msg.content.every(
    (part) => part.type === "text" && EPHEMERAL_HINDSIGHT_MEMORY_RE.test(part.text),
  );
}

// 过滤合成空 assistant 占位与尾部临时注入的 <hindsight_memory> 块，使水位线对齐持久化会话历史前缀
function stripTrailingEphemeralUserMessages(prompt: V3Prompt): {
  cleanedPrompt: V3Prompt;
  lastAssistantIndex: number;
} {
  const withoutSynthetic = prompt.some(isSyntheticEmptyAssistantMessage)
    ? prompt.filter((msg) => !isSyntheticEmptyAssistantMessage(msg))
    : prompt;

  let lastAssistantIndex = -1;
  for (let i = 0; i < withoutSynthetic.length; i += 1) {
    if (withoutSynthetic[i]!.role === "assistant") {
      lastAssistantIndex = i;
    }
  }

  const trailingCount = withoutSynthetic.length - (lastAssistantIndex + 1);
  if (trailingCount <= 1) {
    return { cleanedPrompt: withoutSynthetic, lastAssistantIndex };
  }

  const prefix = withoutSynthetic.slice(0, lastAssistantIndex + 1);
  const trailing = withoutSynthetic.slice(lastAssistantIndex + 1);
  const persistentTrailing = trailing.filter((msg) => !isEphemeralInjectedUserMessage(msg));
  if (persistentTrailing.length === trailing.length || persistentTrailing.length === 0) {
    return { cleanedPrompt: withoutSynthetic, lastAssistantIndex };
  }
  return {
    cleanedPrompt: [...prefix, ...persistentTrailing],
    lastAssistantIndex,
  };
}

// 跳过上一轮在 AGY 上刚完成的那一轮（user + AGY assistant 回复，含纯文本 unknown 回复），仅在其明确为外部模型时保留
function advancePastPendingOwnTurn(
  prompt: V3Prompt,
  watermarkCount: number,
  endExclusive: number,
  isAssistantFromAgy?: (msg: V3PromptMessage) => boolean,
): number {
  if (watermarkCount < 0 || watermarkCount >= endExclusive) return watermarkCount;

  let cursor = watermarkCount;
  while (cursor < endExclusive && prompt[cursor]!.role === "system") {
    cursor += 1;
  }

  const startedAtUser = cursor < endExclusive && prompt[cursor]!.role === "user";
  const legacyAfterUser =
    !startedAtUser && watermarkCount > 0 && prompt[watermarkCount - 1]?.role === "user";
  if (!startedAtUser && !legacyAfterUser) {
    return watermarkCount;
  }

  if (startedAtUser) {
    while (cursor < endExclusive && prompt[cursor]!.role === "user") {
      cursor += 1;
    }
  }

  const responseStart = cursor;
  let sawAssistant = false;
  while (cursor < endExclusive && prompt[cursor]!.role !== "user") {
    const msg = prompt[cursor]!;
    if (msg.role === "assistant") {
      sawAssistant = true;
      if (classifyAssistantMessageOrigin(msg, isAssistantFromAgy) === "foreign") {
        return watermarkCount;
      }
    } else if (msg.role === "tool" && !isAgyOnlyToolMessage(msg)) {
      return watermarkCount;
    }
    cursor += 1;
  }

  if (!sawAssistant || cursor === responseStart) {
    return watermarkCount;
  }
  return cursor;
}

// A2 有状态会话同步规划器：增量补齐外部模型轮次，检测 Compaction/Undo 自动轮转新会话（不删磁盘旧 .db）
export function planStatefulAgyTurn(params: PlanStatefulAgyTurnParams): StatefulAgyTurnPlan {
  const { prompt, systemPrompt, existingRecord, isAssistantFromAgy } = params;
  const { cleanedPrompt, lastAssistantIndex } = stripTrailingEphemeralUserMessages(prompt);
  const historyEndExclusive = lastAssistantIndex + 1;
  const nextWatermarkCount = historyEndExclusive;
  const nextBoundaryFingerprint = computeMessageBoundaryFingerprint(
    cleanedPrompt,
    nextWatermarkCount,
  );
  const currentSystemHash = hashSystemPrompt(systemPrompt);

  if (!existingRecord) {
    const initialHistory =
      historyEndExclusive > 0
        ? formatConversationSlice(cleanedPrompt, 0, historyEndExclusive, {
            skipAgyNativeAssistant: true,
            isAssistantFromAgy,
          })
        : undefined;

    return {
      rotateSession: false,
      ...(initialHistory
        ? {
            contextResource: {
              uri: ROTATED_HISTORY_URI,
              text: [
                "<prior_conversation_history>",
                "(This OpenCode session switched to Antigravity mid-conversation. Here is the preceding conversation history for context:)",
                initialHistory,
                "</prior_conversation_history>",
              ].join("\n"),
            },
          }
        : {}),
      nextWatermarkCount,
      nextBoundaryFingerprint,
      nextSystemPromptHash: currentSystemHash,
      nextSystemPromptUpdates: 0,
      nextCompactionCount: 0,
      nextPendingOwnTurn: true,
    };
  }

  const prevWatermark = existingRecord.watermarkCount;
  let rotateSession = false;
  let rotationReason: "history_shrunk" | "boundary_mismatch" | undefined;

  if (prevWatermark !== undefined) {
    if (historyEndExclusive < prevWatermark) {
      rotateSession = true;
      rotationReason = "history_shrunk";
    } else if (
      existingRecord.boundaryFingerprint &&
      computeMessageBoundaryFingerprint(cleanedPrompt, prevWatermark) !==
        existingRecord.boundaryFingerprint
    ) {
      rotateSession = true;
      rotationReason = "boundary_mismatch";
    }
  }

  if (rotateSession) {
    const fullHistory =
      historyEndExclusive > 0
        ? formatConversationSlice(cleanedPrompt, 0, historyEndExclusive)
        : undefined;

    return {
      rotateSession: true,
      rotationReason,
      ...(fullHistory
        ? {
            contextResource: {
              uri: ROTATED_HISTORY_URI,
              text: [
                "<prior_conversation_history>",
                "(Session rotated after history compaction or rewind. Here is the current conversation context:)",
                fullHistory,
                "</prior_conversation_history>",
              ].join("\n"),
            },
          }
        : {}),
      nextWatermarkCount,
      nextBoundaryFingerprint,
      nextSystemPromptHash: currentSystemHash,
      nextSystemPromptUpdates: 0,
      nextCompactionCount: (existingRecord.compactionCount ?? 0) + 1,
      nextPendingOwnTurn: true,
    };
  }

  const shouldAdvanceOwnTurn =
    existingRecord.pendingOwnTurn ?? (prevWatermark !== undefined);
  const sliceStart =
    prevWatermark !== undefined
      ? shouldAdvanceOwnTurn
        ? advancePastPendingOwnTurn(
            cleanedPrompt,
            prevWatermark,
            historyEndExclusive,
            isAssistantFromAgy,
          )
        : prevWatermark
      : 0;
  const incrementalSlice =
    sliceStart < historyEndExclusive
      ? formatConversationSlice(cleanedPrompt, sliceStart, historyEndExclusive, {
          skipAgyNativeAssistant: true,
          isAssistantFromAgy,
        })
      : undefined;

  const prevUpdates = existingRecord.systemPromptUpdates ?? 0;
  let systemUpdateText: string | undefined;
  let nextSystemPromptUpdates = prevUpdates;
  const isUnmigratedLegacyRecord =
    existingRecord.systemPromptHash === undefined &&
    existingRecord.watermarkCount === undefined;
  const existingHash = isUnmigratedLegacyRecord
    ? undefined
    : (existingRecord.systemPromptHash ?? EMPTY_SYSTEM_PROMPT_HASH);
  let nextSystemPromptHash = existingHash ?? currentSystemHash;

  if (existingHash !== undefined && currentSystemHash !== existingHash) {
    if (prevUpdates < MAX_SYSTEM_PROMPT_UPDATES) {
      systemUpdateText =
        currentSystemHash === EMPTY_SYSTEM_PROMPT_HASH
          ? RESET_TO_STANDARD_SYSTEM_UPDATE
          : `[OpenCode session instructions updated]\n${systemPrompt!.trim()}`;
      nextSystemPromptUpdates = prevUpdates + 1;
      nextSystemPromptHash = currentSystemHash;
    }
  }

  return {
    rotateSession: false,
    ...(incrementalSlice
      ? {
          contextResource: {
            uri: INCREMENTAL_HISTORY_URI,
            text: [
              "<incremental_conversation_history>",
              "(Intermediate turns executed outside this Antigravity session since the last turn:)",
              incrementalSlice,
              "</incremental_conversation_history>",
            ].join("\n"),
          },
        }
      : {}),
    ...(systemUpdateText ? { systemUpdateText } : {}),
    nextWatermarkCount,
    nextBoundaryFingerprint,
    nextSystemPromptHash,
    nextSystemPromptUpdates,
    nextCompactionCount: existingRecord.compactionCount ?? 0,
    nextPendingOwnTurn: true,
  };
}
