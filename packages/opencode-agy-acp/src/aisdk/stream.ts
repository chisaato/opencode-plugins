import { AgyTurnNoticeCollector } from "../acp/notices.ts";
import type { AgyToolCallEvent, AgyTurnUsage } from "../acp/protocol.ts";
import { isPlainObject, parseRawInputRecord } from "../fs-private.ts";
import { log } from "../log.ts";
import {
  formatStepSummary,
  formatStepsMarkdown,
  parseAgyStepsInput,
  type AgyStepItem,
} from "../steps/index.ts";
import { normalizeAgyUsage } from "../usage.ts";
import {
  formatUnifiedFileDiff,
  isNativeFileEditTool,
  TurnDiffTracker,
} from "./diff-format.ts";
import { StreamSanitizer } from "./stream-sanitizer.ts";
import type { V3FinishReason, V3FinishUnified, V3StreamPart, V3Usage } from "./types.ts";

export const AGY_TOOL_CALL_ID_PREFIX = "agy:";

const MAX_TOOL_RESULT_CHARS = 16_000;
const TITLE_RUN_TOOL_RE = /^(?:Run|Running)\s+([A-Za-z_][\w.-]*)/i;
const APPROVED_NEVER_EXECUTED_RE = /approved\s+but\s+never\s+executed/i;

interface CachedDiffItem {
  path: string;
  oldText?: string;
  newText: string;
}

interface SupersededToolMeta {
  cachedDiffs: CachedDiffItem[];
  rawInput?: unknown;
  lastTitle?: string;
}

interface ToolStreamState {
  prefixedId: string;
  toolName: string;
  startedAsPending: boolean;
  adoptedSuperseded: boolean;
  called: boolean;
  settled: boolean;
  lastEvent: AgyToolCallEvent;
  lastTitle?: string;
  rawInput?: unknown;
  cachedDiffs: CachedDiffItem[];
  stepsSnapshot?: AgyStepItem[];
  stepsNotified?: boolean;
}

export interface AgyStreamBridgeOptions {
  cwd?: string;
  onStepsUpdate?: (steps: AgyStepItem[], callId: string) => void;
}

export interface AgyTurnStats {
  hasVisibleOutput: boolean;
  hasThought: boolean;
  toolCallCount: number;
  fullText: string;
  lastNotice?: string;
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

// 按优先级从 ACP meta、call_mcp_tool 参数、name、title 和 kind 还原最精确的工具标识
export function resolveToolName(event: AgyToolCallEvent): string {
  const rawMeta =
    (event as { meta?: unknown; _meta?: unknown }).meta ??
    (event as { _meta?: unknown })._meta;
  if (isPlainObject(rawMeta) && isPlainObject(rawMeta.mcp)) {
    const mcpTool = rawMeta.mcp.tool;
    if (typeof mcpTool === "string" && mcpTool.trim()) {
      return mcpTool.trim();
    }
  }

  const rawName = typeof event.name === "string" ? event.name.trim() : "";
  if (rawName === "call_mcp_tool") {
    const inputObj = parseRawInputRecord(event.rawInput);
    if (inputObj) {
      const server =
        typeof inputObj.ServerName === "string"
          ? inputObj.ServerName.trim()
          : typeof inputObj.serverName === "string"
            ? inputObj.serverName.trim()
            : "";
      const tool =
        typeof inputObj.ToolName === "string"
          ? inputObj.ToolName.trim()
          : typeof inputObj.toolName === "string"
            ? inputObj.toolName.trim()
            : "";
      if (server && tool) {
        return `mcp:${server}/${tool}`;
      }
    }
  }

  if (rawName) return rawName;

  if (typeof event.title === "string") {
    const match = TITLE_RUN_TOOL_RE.exec(event.title.trim());
    if (match?.[1]) {
      return match[1];
    }
  }

  const rawKind = typeof event.kind === "string" ? event.kind.trim() : "";
  if (rawKind) return rawKind;
  return "agy_tool";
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

function truncateToolResult(text: string): string {
  if (text.length > MAX_TOOL_RESULT_CHARS) {
    return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n...(truncated)`;
  }
  return text;
}

function extractDiffItemsFromContent(content: unknown): CachedDiffItem[] {
  if (!Array.isArray(content)) return [];
  const diffs: CachedDiffItem[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const obj = item as {
      type?: unknown;
      path?: unknown;
      oldText?: unknown;
      newText?: unknown;
    };
    if (obj.type === "diff" && typeof obj.newText === "string") {
      const target =
        typeof obj.path === "string" && obj.path.trim() ? obj.path.trim() : "(file)";
      diffs.push({
        path: target,
        oldText: typeof obj.oldText === "string" ? obj.oldText : undefined,
        newText: obj.newText,
      });
    }
  }
  return diffs;
}

function mergeCachedDiffs(
  target: CachedDiffItem[],
  incoming: readonly CachedDiffItem[],
): void {
  for (const diff of incoming) {
    const existing = target.find((d) => d.path === diff.path);
    if (existing) {
      if (existing.oldText === undefined && diff.oldText !== undefined) {
        existing.oldText = diff.oldText;
      }
      existing.newText = diff.newText;
    } else {
      target.push({ ...diff });
    }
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
    const target =
      typeof obj.path === "string" && obj.path.trim() ? obj.path.trim() : "(file)";
    if (typeof obj.newText === "string") {
      return formatUnifiedFileDiff({
        path: target,
        oldText: typeof obj.oldText === "string" ? obj.oldText : undefined,
        newText: obj.newText,
      });
    }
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

function extractExplicitOutputText(event: AgyToolCallEvent): string {
  if (Array.isArray(event.content)) {
    const parts: string[] = [];
    for (const item of event.content) {
      const text = extractItemText(item);
      if (text) parts.push(text);
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }

  if (event.rawOutput !== undefined) {
    if (typeof event.rawOutput === "string") {
      return event.rawOutput;
    }
    try {
      const serialized = JSON.stringify(event.rawOutput);
      if (serialized && serialized !== "{}" && serialized !== "null") {
        return serialized;
      }
    } catch {
      return String(event.rawOutput);
    }
  }

  return "";
}

export function extractToolResultText(event: AgyToolCallEvent, isError: boolean): string {
  const explicit = extractExplicitOutputText(event);
  const result =
    explicit || event.title || (isError ? "Tool execution failed" : "Completed");
  return truncateToolResult(result);
}

// 识别 AGY 自动审批切换执行 ID 时对旧审批占位 ID 发送的 "approved but never executed" 幽灵失败帧
function isApprovedNeverExecutedFailure(event: AgyToolCallEvent): boolean {
  if (event.status !== "failed") return false;
  const outputText = extractExplicitOutputText(event);
  if (outputText && APPROVED_NEVER_EXECUTED_RE.test(outputText)) {
    return true;
  }
  if (typeof event.title === "string" && APPROVED_NEVER_EXECUTED_RE.test(event.title)) {
    return true;
  }
  return false;
}

export interface AgyStreamBridge {
  onThoughtChunk: (text: string) => void;
  onTextChunk: (text: string) => void;
  onToolCallEvent: (event: AgyToolCallEvent) => void;
  getTurnStats: () => AgyTurnStats;
  finish: (
    stopReason: string,
    usage?: AgyTurnUsage,
  ) => { finishReason: V3FinishReason; usage: V3Usage };
}

export function createAgyStreamBridge(
  enqueue: (part: V3StreamPart) => void,
  options?: AgyStreamBridgeOptions,
): AgyStreamBridge {
  let openFragment: { kind: "text" | "reasoning"; id: string } | null = null;
  let fragmentSeq = 0;
  let hasThought = false;
  let toolCallCount = 0;
  let fullText = "";

  const tools = new Map<string, ToolStreamState>();
  const supersededToolMeta = new Map<string, SupersededToolMeta[]>();
  const noticeCollector = new AgyTurnNoticeCollector();
  const sanitizer = new StreamSanitizer();
  const diffTracker = options?.cwd ? new TurnDiffTracker(options.cwd) : undefined;

  const shiftSupersededMeta = (toolName: string): SupersededToolMeta | undefined => {
    const queue = supersededToolMeta.get(toolName);
    if (!queue || queue.length === 0) return undefined;
    const item = queue.shift()!;
    if (queue.length === 0) {
      supersededToolMeta.delete(toolName);
    }
    return item;
  };

  const pushSupersededMeta = (toolName: string, meta: SupersededToolMeta): void => {
    const queue = supersededToolMeta.get(toolName);
    if (queue) {
      queue.push(meta);
    } else {
      supersededToolMeta.set(toolName, [meta]);
    }
  };

  const closeOpenFragment = (): void => {
    if (!openFragment) return;
    if (openFragment.kind === "text") {
      enqueue({ type: "text-end", id: openFragment.id });
    } else {
      enqueue({ type: "reasoning-end", id: openFragment.id });
    }
    openFragment = null;
  };

  const emitVisibleText = (text: string): void => {
    if (!text) return;
    fullText += text;
    if (openFragment?.kind !== "text") {
      closeOpenFragment();
      const id = `agy-t-${++fragmentSeq}`;
      openFragment = { kind: "text", id };
      enqueue({ type: "text-start", id });
    }
    enqueue({ type: "text-delta", id: openFragment.id, delta: text });
  };

  const emitToolCallForState = (state: ToolStreamState, event: AgyToolCallEvent): void => {
    if (state.called) return;
    // 工具切块仅闭合当前打开的 V3 片段，不在中途 flush sanitizer 以免打断跨块标签缓冲
    closeOpenFragment();
    const eventWithResolvedInput: AgyToolCallEvent = {
      ...event,
      ...(event.title === undefined && state.lastTitle !== undefined
        ? { title: state.lastTitle }
        : {}),
      ...(event.rawInput === undefined && state.rawInput !== undefined
        ? { rawInput: state.rawInput }
        : {}),
    };
    const inputJson =
      state.toolName === "update_steps" && state.stepsSnapshot
        ? JSON.stringify({
            steps: state.stepsSnapshot,
            summary: formatStepSummary(state.stepsSnapshot),
          })
        : formatToolInputJson(eventWithResolvedInput);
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
    toolCallCount++;
  };

  return {
    onThoughtChunk(text: string): void {
      if (!text) return;
      hasThought = true;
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
      const withoutNotices = noticeCollector.push(text);
      if (!withoutNotices) return;
      const sanitized = sanitizer.push(withoutNotices);
      emitVisibleText(sanitized);
    },

    onToolCallEvent(event: AgyToolCallEvent): void {
      log.debug("[opencode-agy-acp] tool_event", {
        id: event.id,
        name: event.name,
        kind: event.kind,
        status: event.status,
        isUpdate: event.isUpdate,
      });

      const resolvedName = resolveToolName(event);
      let state = tools.get(event.id);
      if (!state) {
        const startedAsPending = event.status === "pending";
        const adopted = !startedAsPending ? shiftSupersededMeta(resolvedName) : undefined;
        state = {
          prefixedId: `${AGY_TOOL_CALL_ID_PREFIX}${event.id}`,
          toolName: resolvedName,
          startedAsPending,
          adoptedSuperseded: Boolean(adopted),
          called: false,
          settled: false,
          lastEvent: event,
          lastTitle: event.title ?? adopted?.lastTitle,
          rawInput: event.rawInput !== undefined ? event.rawInput : adopted?.rawInput,
          cachedDiffs: adopted ? adopted.cachedDiffs.map((d) => ({ ...d })) : [],
        };
        tools.set(event.id, state);
      } else {
        state.lastEvent = event;
        if (event.title) state.lastTitle = event.title;
        if (event.rawInput !== undefined) state.rawInput = event.rawInput;
        if (state.toolName === "agy_tool" && resolvedName !== "agy_tool") {
          state.toolName = resolvedName;
          if (!state.startedAsPending && !state.adoptedSuperseded) {
            const adopted = shiftSupersededMeta(resolvedName);
            if (adopted) {
              state.adoptedSuperseded = true;
              if (state.rawInput === undefined && adopted.rawInput !== undefined) {
                state.rawInput = adopted.rawInput;
              }
              if (state.lastTitle === undefined && adopted.lastTitle !== undefined) {
                state.lastTitle = adopted.lastTitle;
              }
              if (adopted.cachedDiffs.length > 0) {
                mergeCachedDiffs(state.cachedDiffs, adopted.cachedDiffs);
              }
            }
          }
        }
      }

      const incomingDiffs = extractDiffItemsFromContent(event.content);
      if (incomingDiffs.length > 0) {
        mergeCachedDiffs(state.cachedDiffs, incomingDiffs);
      }

      if (isApprovedNeverExecutedFailure(event)) {
        if (
          state.cachedDiffs.length > 0 ||
          state.rawInput !== undefined ||
          state.lastTitle !== undefined
        ) {
          // 若继任非 pending 执行实例已提前激活且尚未领养过元数据则直接传递，否则推入 FIFO 队列等待对应新 ID 领养
          let handedOff = false;
          for (const other of tools.values()) {
            if (
              other !== state &&
              other.toolName === state.toolName &&
              other.called &&
              !other.settled &&
              !other.startedAsPending &&
              !other.adoptedSuperseded
            ) {
              other.adoptedSuperseded = true;
              if (state.cachedDiffs.length > 0) {
                mergeCachedDiffs(other.cachedDiffs, state.cachedDiffs);
              }
              if (other.rawInput === undefined && state.rawInput !== undefined) {
                other.rawInput = state.rawInput;
              }
              if (other.lastTitle === undefined && state.lastTitle !== undefined) {
                other.lastTitle = state.lastTitle;
              }
              handedOff = true;
              break;
            }
          }
          if (!handedOff) {
            pushSupersededMeta(state.toolName, {
              cachedDiffs: state.cachedDiffs.map((d) => ({ ...d })),
              rawInput: state.rawInput,
              lastTitle: state.lastTitle,
            });
          }
        }

        if (!state.called) {
          state.settled = true;
          return;
        }

        if (!state.settled) {
          enqueue({
            type: "tool-result",
            toolCallId: state.prefixedId,
            toolName: state.toolName,
            result: state.lastTitle ? `Approved: ${state.lastTitle}` : "Approved",
            isError: false,
          });
          state.settled = true;
        }
        return;
      }

      if (
        diffTracker &&
        isNativeFileEditTool(state.toolName) &&
        event.status !== "completed" &&
        event.status !== "failed"
      ) {
        diffTracker.captureBeforeEdit(state.rawInput);
      }

      if (state.toolName === "update_steps") {
        const parsedSteps = parseAgyStepsInput(state.rawInput);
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

      const shouldDelayPendingCall =
        event.status === "pending" && state.toolName !== "update_steps";
      if (!state.called && !shouldDelayPendingCall) {
        emitToolCallForState(state, event);
      }

      if ((event.status === "completed" || event.status === "failed") && !state.settled) {
        const isError = event.status === "failed";
        let resultText: string;

        if (state.toolName === "update_steps" && !isError && state.stepsSnapshot) {
          resultText = formatStepsMarkdown(state.stepsSnapshot);
        } else if (!isError) {
          const explicitText = extractExplicitOutputText(event);
          const currentFrameHasDiff = incomingDiffs.length > 0;

          if (currentFrameHasDiff) {
            diffTracker?.syncAfterInlineDiff(
              state.rawInput,
              incomingDiffs[incomingDiffs.length - 1]?.newText,
            );
            resultText = truncateToolResult(explicitText);
          } else if (state.cachedDiffs.length > 0) {
            const renderedCachedDiffs = state.cachedDiffs
              .map((d) =>
                formatUnifiedFileDiff({
                  path: d.path,
                  oldText: d.oldText,
                  newText: d.newText,
                }),
              )
              .join("\n\n");
            diffTracker?.syncAfterInlineDiff(
              state.rawInput,
              state.cachedDiffs[state.cachedDiffs.length - 1]?.newText,
            );
            resultText = truncateToolResult(
              explicitText
                ? `${explicitText}\n\n${renderedCachedDiffs}`
                : renderedCachedDiffs,
            );
          } else {
            const fallbackDiff =
              diffTracker && isNativeFileEditTool(state.toolName)
                ? diffTracker.resolveFallbackDiff(state.toolName, state.rawInput)
                : undefined;
            if (fallbackDiff) {
              resultText = truncateToolResult(
                explicitText ? `${explicitText}\n\n${fallbackDiff}` : fallbackDiff,
              );
            } else {
              resultText = truncateToolResult(
                explicitText || state.lastTitle || event.title || "Completed",
              );
            }
          }
        } else {
          resultText = extractToolResultText(event, true);
        }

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

    getTurnStats(): AgyTurnStats {
      const lastNotice = noticeCollector.getLastNotice();
      return {
        hasVisibleOutput: fullText.trim().length > 0 || toolCallCount > 0,
        hasThought,
        toolCallCount,
        fullText,
        ...(lastNotice !== undefined ? { lastNotice } : {}),
      };
    },

    finish(stopReason: string, usage?: AgyTurnUsage) {
      const flushedNoticeTail = noticeCollector.flush();
      const tailText =
        (flushedNoticeTail ? sanitizer.push(flushedNoticeTail) : "") +
        sanitizer.flush();
      emitVisibleText(tailText);
      closeOpenFragment();

      for (const state of tools.values()) {
        if (!state.settled) {
          if (!state.called) {
            emitToolCallForState(state, state.lastEvent);
          }
          const renderedCachedDiffs =
            state.cachedDiffs.length > 0
              ? state.cachedDiffs
                  .map((d) =>
                    formatUnifiedFileDiff({
                      path: d.path,
                      oldText: d.oldText,
                      newText: d.newText,
                    }),
                  )
                  .join("\n\n")
              : undefined;
          const resultText =
            state.toolName === "update_steps" && state.stepsSnapshot
              ? formatStepsMarkdown(state.stepsSnapshot)
              : renderedCachedDiffs
                ? truncateToolResult(renderedCachedDiffs)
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
