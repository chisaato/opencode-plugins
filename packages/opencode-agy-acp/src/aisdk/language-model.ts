import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import type { AgyAccountStore, ResolvedAgyAccount } from "../accounts/index.ts";
import type { AgyAcpClient } from "../acp/client.ts";
import type { AgySessionPool } from "../acp/pool.ts";
import type { AgyTurnUsage } from "../acp/protocol.ts";
import type { QuestionToolBridge } from "../acp/question-bridge.ts";
import type { AgySessionBindingStore } from "../acp/session-map.ts";
import { planStatefulAgyTurn, ROTATED_HISTORY_URI } from "../acp/session-sync.ts";
import type { SessionTracker } from "../acp/session-tracker.ts";
import type { AgyStepsStore } from "../steps/index.ts";
import {
  ACCOUNT_HEADER,
  CHILD_SESSION_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  PROVIDER_ID,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
} from "../constants.ts";
import { packAgyPromptFrame } from "./frame-budget.ts";
import { extractAgyPromptFromV3 } from "./prompt.ts";
import { createAgyStreamBridge } from "./stream.ts";
import type {
  V3CallOptions,
  V3Content,
  V3GenerateResult,
  V3StreamPart,
} from "./types.ts";

export interface AgyLanguageModelDeps {
  pool: AgySessionPool;
  accountStore: AgyAccountStore;
  defaultDirectory: string;
  bindingStore?: AgySessionBindingStore;
  sessionTracker?: SessionTracker;
  stepsStore?: AgyStepsStore;
  questionBridge: QuestionToolBridge;
  onActiveTurnCompleted?: (info: {
    account: ResolvedAgyAccount;
    tier?: string;
    isolated: boolean;
  }) => void;
  onTurnSettled?: (sessionId: string) => void;
}

function readHeader(
  headers: Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target || !v) continue;
    try {
      return decodeURIComponent(v);
    } catch {
      return v;
    }
  }
  return undefined;
}

export class AgyLanguageModel {
  readonly specificationVersion = "v3" as const;
  readonly provider = PROVIDER_ID;
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]> = {};
  private readonly deps: AgyLanguageModelDeps;

  constructor(modelId: string, deps: AgyLanguageModelDeps) {
    this.modelId = modelId;
    this.deps = deps;
  }

  async doGenerate(options: V3CallOptions): Promise<V3GenerateResult> {
    const content: V3Content[] = [];
    const textChunks: string[] = [];
    const reasoningChunks: string[] = [];
    let finalMeta: Pick<V3GenerateResult, "finishReason" | "usage"> | undefined;

    const { stream } = await this.doStream(options);
    const reader = stream.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.type === "error") {
        throw value.error instanceof Error ? value.error : new Error(String(value.error));
      }
      if (value.type === "reasoning-delta") {
        reasoningChunks.push(value.delta);
      } else if (value.type === "reasoning-end" && reasoningChunks.length > 0) {
        content.push({ type: "reasoning", text: reasoningChunks.splice(0).join("") });
      } else if (value.type === "text-delta") {
        textChunks.push(value.delta);
      } else if (value.type === "text-end" && textChunks.length > 0) {
        content.push({ type: "text", text: textChunks.splice(0).join("") });
      } else if (value.type === "tool-call") {
        content.push({
          type: "tool-call",
          toolCallId: value.toolCallId,
          toolName: value.toolName,
          input: value.input,
          providerExecuted: value.providerExecuted,
        });
      } else if (value.type === "tool-result") {
        content.push({
          type: "tool-result",
          toolCallId: value.toolCallId,
          toolName: value.toolName,
          result: value.result,
          isError: value.isError,
        });
      } else if (value.type === "finish") {
        finalMeta = { finishReason: value.finishReason, usage: value.usage };
      }
    }

    return {
      content,
      finishReason: finalMeta?.finishReason ?? { unified: "stop", raw: "end_turn" },
      usage: finalMeta?.usage ?? {
        inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined },
      },
      warnings: [],
    };
  }

  async doStream(options: V3CallOptions): Promise<{ stream: ReadableStream<V3StreamPart> }> {
    const sessionID = readHeader(options.headers, SESSION_HEADER);
    const directory =
      readHeader(options.headers, DIRECTORY_HEADER) ?? this.deps.defaultDirectory;
    const kind = readHeader(options.headers, KIND_HEADER) ?? "primary";
    const thoughtLevel = readHeader(options.headers, THOUGHT_LEVEL_HEADER);
    const requestedAccountId = readHeader(options.headers, ACCOUNT_HEADER);
    const isChildSession = readHeader(options.headers, CHILD_SESSION_HEADER) === "1";
    const isolated = kind !== "primary";
    const account = this.deps.accountStore.resolveAccount(requestedAccountId);

    const offloadDir = (this.deps.accountStore as { stateDir?: string }).stateDir
      ? path.join((this.deps.accountStore as { stateDir: string }).stateDir, "attachments-offload")
      : undefined;

    const { systemPrompt, userBlocks: extractedBlocks, priorHistoryText } = extractAgyPromptFromV3(
      options.prompt,
      {
        kind,
        cwd: directory,
        accountHome: account.home,
        // 仅在主交互会话中落盘非图片附件引导 read_file，避免在 title/compaction 等辅助请求中诱导工具调用
        offloadUnsupportedAttachments: !isolated,
        ...(offloadDir && !isolated ? { offloadDir } : {}),
      },
    );
    const userBlocks: ContentBlock[] =
      isolated && extractedBlocks.length === 0 && priorHistoryText
        ? [{ type: "text", text: priorHistoryText }]
        : extractedBlocks;

    let cancelled = false;
    const turnAbort = new AbortController();
    let activeClient: AgyAcpClient | null = null;
    const modelId = this.modelId;
    const pool = this.deps.pool;
    const bindingStore = this.deps.bindingStore;
    const sessionTracker = this.deps.sessionTracker;
    const questionBridge = this.deps.questionBridge;
    let cancelStream: (() => void) | undefined;

    const stream = new ReadableStream<V3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });

        let open = true;
        const enqueuePart = (part: V3StreamPart): void => {
          if (open && !cancelled) controller.enqueue(part);
        };
        const stepsStore = this.deps.stepsStore;
        const bridge = createAgyStreamBridge(enqueuePart, {
          cwd: directory,
          ...(stepsStore
            ? {
                onStepsUpdate: (steps, callId) => {
                  stepsStore.recordUpdate({
                    sessionId: sessionID ?? `dir:${directory}`,
                    directory,
                    modelId,
                    accountId: account.id,
                    callId,
                    steps,
                  });
                },
              }
            : {}),
        });
        const bridgeCallbacks = {
          onTextChunk: (text: string) => bridge.onTextChunk(text),
          onThoughtChunk: (text: string) => bridge.onThoughtChunk(text),
          onToolCallEvent: (event: import("../acp/protocol.ts").AgyToolCallEvent) =>
            bridge.onToolCallEvent(event),
        };
        const finishOnce = (stopReason: string, usage?: AgyTurnUsage): void => {
          if (!open) return;
          bridge.finish(stopReason, usage);
          open = false;
          controller.close();
        };
        const onAbort = () => {
          if (!open) return;
          cancelled = true;
          turnAbort.abort(options.abortSignal?.reason);
          open = false;
          questionBridge.cancel(scope);
          void activeClient?.cancel();
          controller.error(options.abortSignal?.reason ?? new Error("Aborted"));
        };
        const scope = Symbol("agy-turn");
        cancelStream = () => {
          cancelled = true;
          turnAbort.abort();
          open = false;
          questionBridge.cancel(scope);
          options.abortSignal?.removeEventListener("abort", onAbort);
          void activeClient?.cancel();
        };
        if (options.abortSignal?.aborted) {
          onAbort();
          return;
        }
        options.abortSignal?.addEventListener("abort", onAbort, { once: true });

        let settledNotified = false;
        const cleanup = (): void => {
          options.abortSignal?.removeEventListener("abort", onAbort);
          questionBridge.cancel(scope);
          if (!settledNotified && !isolated && sessionID) {
            settledNotified = true;
            this.deps.onTurnSettled?.(sessionID);
          }
        };
        const onCompleted = (): void => {
          this.deps.onActiveTurnCompleted?.({
            account,
            tier: (activeClient as { tier?: string | null } | null)?.tier ?? undefined,
            isolated,
          });
        };
        // Core continues after executing a local question tool on primary sessions.
        // AGY has already consumed its answer on this stream; there is no new user prompt to send.
        if (!isolated && userBlocks.length === 0) {
          finishOnce("end_turn");
          cleanup();
          return;
        }

        void pool
          .runInSession(
            sessionID,
            directory,
            isolated,
            async (client) => {
              activeClient = client;
              try {
                if (cancelled) return;
                client.setElicitationHandler((params) =>
                  cancelled
                    ? Promise.resolve({ action: "cancel" })
                    : questionBridge.handle(params, enqueuePart, scope, sessionID),
                );

                const existingRecord =
                  !isolated && sessionID && bindingStore
                    ? await bindingStore.getRecord(account.id, sessionID, directory)
                    : undefined;
                const turnPlan =
                  !isolated && sessionID && bindingStore
                    ? planStatefulAgyTurn({
                        prompt: options.prompt,
                        systemPrompt,
                        existingRecord,
                      })
                    : undefined;

                if (turnPlan?.rotateSession) {
                  await (client as { resetSession?: () => Promise<void> }).resetSession?.();
                }

                const forkInfo =
                  !isolated && !existingRecord && sessionID
                    ? sessionTracker?.getForkInfo(sessionID)
                    : undefined;
                const parentRecord =
                  forkInfo && bindingStore
                    ? await bindingStore.getRecord(account.id, forkInfo.parentSessionID, directory)
                    : undefined;
                // 仅当父会话未超前于当前分支历史边界时才启用原生 session/fork，避免将分叉点之后的父会话未来记忆带入子分支
                const canUseParentFork =
                  Boolean(parentRecord?.agySessionId) &&
                  (forkInfo?.boundary == null ||
                    (parentRecord?.watermarkCount ?? 0) <=
                      (turnPlan?.nextWatermarkCount ?? Number.POSITIVE_INFINITY));
                const forkFromSessionId = canUseParentFork
                  ? parentRecord?.agySessionId
                  : undefined;

                const res = await client.prompt(userBlocks, {
                  modelId,
                  thoughtLevel,
                  systemPrompt,
                  priorHistoryText,
                  cwd: directory,
                  forkFromSessionId,
                  deferSessionPersistence: Boolean(turnPlan),
                  buildTurnBlocks: ({ isFreshSession, isForkedSession }) => {
                    const contextResource = isForkedSession
                      ? undefined
                      : isFreshSession
                        ? turnPlan
                          ? turnPlan.contextResource
                          : priorHistoryText
                            ? { uri: ROTATED_HISTORY_URI, text: priorHistoryText }
                            : undefined
                        : turnPlan?.contextResource;
                    return packAgyPromptFrame({
                      userBlocks,
                      contextResource,
                      systemUpdateText:
                        isFreshSession || isForkedSession
                          ? undefined
                          : turnPlan?.systemUpdateText,
                      fenceSlashCommands: !isolated,
                      ...(offloadDir ? { offloadDir } : {}),
                    });
                  },
                  callbacks: bridgeCallbacks,
                  abortSignal: turnAbort.signal,
                });

                if (
                  !cancelled &&
                  res.stopReason !== "cancelled" &&
                  turnPlan &&
                  sessionID &&
                  bindingStore
                ) {
                  const resolvedAgySessionId =
                    (res as { sessionId?: string }).sessionId ??
                    (client as { currentSessionId?: string | null }).currentSessionId ??
                    existingRecord?.agySessionId;
                  const wasFreshOrForked = Boolean(
                    (res as { isFreshSession?: boolean }).isFreshSession ||
                      (res as { isForkedSession?: boolean }).isForkedSession,
                  );
                  if (resolvedAgySessionId) {
                    await bindingStore.setRecord(account.id, sessionID, directory, {
                      agySessionId: resolvedAgySessionId,
                      watermarkCount: turnPlan.nextWatermarkCount,
                      boundaryFingerprint: turnPlan.nextBoundaryFingerprint,
                      ...(turnPlan.nextSystemPromptHash
                        ? { systemPromptHash: turnPlan.nextSystemPromptHash }
                        : {}),
                      systemPromptUpdates: wasFreshOrForked ? 0 : turnPlan.nextSystemPromptUpdates,
                      compactionCount: turnPlan.nextCompactionCount,
                      pendingOwnTurn: turnPlan.nextPendingOwnTurn,
                    });
                  }
                }

                finishOnce(res.stopReason, res.usage);
                if (!cancelled && res.stopReason !== "cancelled") {
                  onCompleted();
                }
              } finally {
                client.setElicitationHandler(null);
                questionBridge.cancel(scope);
                activeClient = null;
              }
            },
            account,
            { isChildSession },
          )
          .then(
            () => cleanup(),
            (err) => {
              if (open) {
                open = false;
                controller.error(err);
              }
              cleanup();
            },
          );
      },
      cancel: () => {
        cancelStream?.();
      },
    });

    return { stream };
  }
}
