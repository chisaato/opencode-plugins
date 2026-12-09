import type { AgyAccountStore } from "../accounts/index.ts";
import type { AgySessionPool } from "../acp/pool.ts";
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
  stepsStore?: AgyStepsStore;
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

    const { systemPrompt, userBlocks, priorHistoryText } = extractAgyPromptFromV3(options.prompt);
    if (userBlocks.length === 0) {
      throw new Error("No user message found in request");
    }

    let cancelled = false;
    let activeClient: { cancel: () => Promise<void> } | null = null;
    const modelId = this.modelId;
    const pool = this.deps.pool;

    const stream = new ReadableStream<V3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        const stepsStore = this.deps.stepsStore;
        const bridge = createAgyStreamBridge(
          (part) => {
            if (!cancelled) controller.enqueue(part);
          },
          stepsStore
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
            : undefined,
        );

        const onAbort = () => {
          cancelled = true;
          void activeClient?.cancel();
        };
        if (options.abortSignal?.aborted) {
          onAbort();
          controller.error(options.abortSignal.reason ?? new Error("Aborted"));
          return;
        }
        options.abortSignal?.addEventListener("abort", onAbort, { once: true });

        void pool
          .runInSession(
            sessionID,
            directory,
            isolated,
            async (client) => {
              activeClient = client;
              try {
                const res = await client.prompt(userBlocks, {
                  modelId,
                  thoughtLevel,
                  systemPrompt,
                  priorHistoryText,
                  callbacks: {
                    onThoughtChunk: (text) => bridge.onThoughtChunk(text),
                    onTextChunk: (text) => bridge.onTextChunk(text),
                    onToolCallEvent: (event) => bridge.onToolCallEvent(event),
                  },
                });
                bridge.finish(res.stopReason, res.usage);
              } finally {
                activeClient = null;
              }
            },
            account,
            { isChildSession },
          )
          .then(
            () => {
              options.abortSignal?.removeEventListener("abort", onAbort);
              if (!cancelled) controller.close();
            },
            (err) => {
              options.abortSignal?.removeEventListener("abort", onAbort);
              if (!cancelled) controller.error(err);
            },
          );
      },
      cancel: () => {
        cancelled = true;
        return activeClient?.cancel();
      },
    });

    return { stream };
  }
}
