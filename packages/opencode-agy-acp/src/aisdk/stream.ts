import type { AgyToolCallEvent, AgyTurnUsage } from "../acp/protocol.ts";
import { log } from "../log.ts";
import {
  formatStepSummary,
  formatStepsMarkdown,
  parseAgyStepsInput,
  type AgyStepItem,
} from "../steps/index.ts";
import { normalizeAgyUsage } from "../usage.ts";
import type { V3FinishReason, V3FinishUnified, V3StreamPart, V3Usage } from "./types.ts";

export const AGY_TOOL_CALL_ID_PREFIX = "agy:";

const MAX_TOOL_RESULT_CHARS = 16_000;

interface ToolStreamState {
  prefixedId: string;
  toolName: string;
  called: boolean;
  settled: boolean;
  lastTitle?: string;
  stepsSnapshot?: AgyStepItem[];
  stepsNotified?: boolean;
}

export interface AgyStreamBridgeOptions {
  onStepsUpdate?: (steps: AgyStepItem[], callId: string) => void;
}

export function mapAgyStopReason(stopReason: string): V3FinishUnified {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "cancelled") return "other";
  return "stop";
}

export function toV3Usage(usage: AgyTurnUsage | undefined): V3Usage {
  const normalized = normalizeAgyUsage(usage);
  if (!normalized) {
    return {
      inputTokens: {
        total: undefined,
        noCache: undefined,
        cacheRead: undefined,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: undefined,
        text: undefined,
        reasoning: undefined,
      },
    };
  }
  return {
    inputTokens: {
      total: normalized.promptTokens,
      noCache: normalized.nonCachedInputTokens,
      cacheRead: normalized.cachedReadTokens,
      cacheWrite: normalized.cachedWriteTokens,
    },
    outputTokens: {
      total: normalized.outputTokens,
      text: normalized.visibleOutputTokens,
      reasoning: normalized.reasoningTokens,
    },
  };
}

function resolveToolName(event: AgyToolCallEvent): string {
  const rawName = typeof event.name === "string" ? event.name.trim() : "";
  if (rawName) return rawName;
  const rawKind = typeof event.kind === "string" ? event.kind.trim() : "";
  if (rawKind) return rawKind;
  return "agy_tool";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function formatToolInputJson(event: AgyToolCallEvent): string {
  try {
    if (isPlainObject(event.rawInput)) {
      return JSON.stringify(event.rawInput);
    }
    const payload: Record<string, unknown> = {};
    if (event.title) payload.title = event.title;
    if (event.rawInput !== undefined) payload.input = event.rawInput;
    if (Array.isArray(event.locations) && event.locations.length > 0) {
      payload.locations = event.locations;
    }
    return JSON.stringify(payload);
  } catch {
    return "{}";
  }
}

function extractItemText(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return typeof item === "string" ? item : undefined;
  }
  const obj = item as {
    type?: unknown;
    text?: unknown;
    path?: unknown;
    oldText?: unknown;
    newText?: unknown;
    terminalId?: unknown;
    content?: unknown;
  };
  if (obj.type === "diff") {
    const target = typeof obj.path === "string" ? obj.path : "(file)";
    return `Diff: ${target}`;
  }
  if (obj.type === "terminal") {
    const tid = typeof obj.terminalId === "string" ? obj.terminalId : "";
    return tid ? `Terminal: ${tid}` : "Terminal";
  }
  if (obj.content && typeof obj.content === "object") {
    const inner = obj.content as { text?: unknown };
    if (typeof inner.text === "string" && inner.text.length > 0) {
      return inner.text;
    }
  }
  if (typeof obj.text === "string" && obj.text.length > 0) {
    return obj.text;
  }
  return undefined;
}

export function extractToolResultText(event: AgyToolCallEvent, isError: boolean): string {
  let result = "";

  if (Array.isArray(event.content)) {
    const parts: string[] = [];
    for (const item of event.content) {
      const text = extractItemText(item);
      if (text) parts.push(text);
    }
    if (parts.length > 0) {
      result = parts.join("\n");
    }
  }

  if (!result && event.rawOutput !== undefined) {
    if (typeof event.rawOutput === "string") {
      result = event.rawOutput;
    } else {
      try {
        const serialized = JSON.stringify(event.rawOutput);
        if (serialized && serialized !== "{}" && serialized !== "null") {
          result = serialized;
        }
      } catch {
        result = String(event.rawOutput);
      }
    }
  }

  if (!result) {
    result = event.title || (isError ? "Tool execution failed" : "Completed");
  }

  if (result.length > MAX_TOOL_RESULT_CHARS) {
    return `${result.slice(0, MAX_TOOL_RESULT_CHARS)}\n...(truncated)`;
  }
  return result;
}

export interface AgyStreamBridge {
  onThoughtChunk: (text: string) => void;
  onTextChunk: (text: string) => void;
  onToolCallEvent: (event: AgyToolCallEvent) => void;
  finish: (stopReason: string, usage?: AgyTurnUsage) => { finishReason: V3FinishReason; usage: V3Usage };
}

export function createAgyStreamBridge(
  enqueue: (part: V3StreamPart) => void,
  options?: AgyStreamBridgeOptions,
): AgyStreamBridge {
  let openFragment: { kind: "text" | "reasoning"; id: string } | null = null;
  let fragmentSeq = 0;
  const tools = new Map<string, ToolStreamState>();

  const closeOpenFragment = (): void => {
    if (!openFragment) return;
    if (openFragment.kind === "text") {
      enqueue({ type: "text-end", id: openFragment.id });
    } else {
      enqueue({ type: "reasoning-end", id: openFragment.id });
    }
    openFragment = null;
  };

  return {
    onThoughtChunk(text: string): void {
      if (!text) return;
      if (openFragment?.kind !== "reasoning") {
        closeOpenFragment();
        const id = `agy-r-${++fragmentSeq}`;
        openFragment = { kind: "reasoning", id };
        enqueue({ type: "reasoning-start", id });
      }
      enqueue({ type: "reasoning-delta", id: openFragment.id, delta: text });
    },

    onTextChunk(text: string): void {
      if (!text) return;
      if (openFragment?.kind !== "text") {
        closeOpenFragment();
        const id = `agy-t-${++fragmentSeq}`;
        openFragment = { kind: "text", id };
        enqueue({ type: "text-start", id });
      }
      enqueue({ type: "text-delta", id: openFragment.id, delta: text });
    },

    onToolCallEvent(event: AgyToolCallEvent): void {
      log.debug("[opencode-agy-acp] tool_event", {
        id: event.id,
        name: event.name,
        kind: event.kind,
        status: event.status,
        isUpdate: event.isUpdate,
      });

      let state = tools.get(event.id);
      if (!state) {
        state = {
          prefixedId: `${AGY_TOOL_CALL_ID_PREFIX}${event.id}`,
          toolName: resolveToolName(event),
          called: false,
          settled: false,
          lastTitle: event.title,
        };
        tools.set(event.id, state);
      } else if (event.title) {
        state.lastTitle = event.title;
      }

      if (state.toolName === "update_steps") {
        const parsedSteps = parseAgyStepsInput(event.rawInput);
        if (parsedSteps) {
          state.stepsSnapshot = parsedSteps;
          if (!state.stepsNotified && options?.onStepsUpdate) {
            state.stepsNotified = true;
            try {
              options.onStepsUpdate(parsedSteps, event.id);
            } catch (err) {
              log.debug(
                "[opencode-agy-acp] steps persist error:",
                err instanceof Error ? err.message : err,
              );
            }
          }
        }
      }

      if (!state.called) {
        closeOpenFragment();
        const inputJson =
          state.toolName === "update_steps" && state.stepsSnapshot
            ? JSON.stringify({
                steps: state.stepsSnapshot,
                summary: formatStepSummary(state.stepsSnapshot),
              })
            : formatToolInputJson(event);
        enqueue({
          type: "tool-input-start",
          id: state.prefixedId,
          toolName: state.toolName,
          providerExecuted: true,
        });
        enqueue({ type: "tool-input-end", id: state.prefixedId });
        enqueue({
          type: "tool-call",
          toolCallId: state.prefixedId,
          toolName: state.toolName,
          input: inputJson,
          providerExecuted: true,
        });
        state.called = true;
      }

      if ((event.status === "completed" || event.status === "failed") && !state.settled) {
        const isError = event.status === "failed";
        const resultText =
          state.toolName === "update_steps" && !isError && state.stepsSnapshot
            ? formatStepsMarkdown(state.stepsSnapshot)
            : extractToolResultText(event, isError);
        enqueue({
          type: "tool-result",
          toolCallId: state.prefixedId,
          toolName: state.toolName,
          result: resultText,
          isError,
        });
        state.settled = true;
      }
    },

    finish(stopReason: string, usage?: AgyTurnUsage) {
      closeOpenFragment();

      for (const state of tools.values()) {
        if (state.called && !state.settled) {
          const resultText =
            state.toolName === "update_steps" && state.stepsSnapshot
              ? formatStepsMarkdown(state.stepsSnapshot)
              : state.lastTitle || "Completed";
          enqueue({
            type: "tool-result",
            toolCallId: state.prefixedId,
            toolName: state.toolName,
            result: resultText,
            isError: false,
          });
          state.settled = true;
        }
      }

      const normalized = normalizeAgyUsage(usage);
      const v3Usage = toV3Usage(usage);
      log.debug("[opencode-agy-acp] normalized_usage", { raw: usage, normalized });

      const finishReason: V3FinishReason = {
        unified: mapAgyStopReason(stopReason),
        raw: stopReason,
      };
      enqueue({ type: "finish", finishReason, usage: v3Usage });
      return { finishReason, usage: v3Usage };
    },
  };
}
