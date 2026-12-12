import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";
import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Agent,
  type Client,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import {
  formatAuthRequiredError,
  isAuthRequiredError,
  type ResolvedAgyAccount,
} from "../accounts/index.ts";
import { RELAYED_SUBAGENT_TOOL_CALL_RE } from "../constants.ts";
import { log } from "../log.ts";
import {
  extractAccountTier,
  extractExecutorError,
  findConfigOption,
  flattenSelectOptions,
  normalizeThoughtLevel,
  readSelectCurrentValue,
  supportsAppendSystemPrompt,
  type AgyPromptCallbacks,
  type AgyToolCallEvent,
  type AgyTurnUsage,
  type DiscoveredAgyModel,
} from "./protocol.ts";

export type { AgyPromptCallbacks, AgyToolCallEvent, AgyTurnUsage, DiscoveredAgyModel };

export type AgyElicitationHandler = (
  params: CreateElicitationRequest,
) => Promise<CreateElicitationResponse>;

export interface AgyAcpClientOptions {
  command?: string;
  account?: ResolvedAgyAccount;
  persistedSessionId?: string;
  onSessionCreated?: (agySessionId: string) => Promise<void> | void;
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
  initTimeoutMs?: number;
  sessionTimeoutMs?: number;
  cancelGraceMs?: number;
}

const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const DEFAULT_SESSION_TIMEOUT_MS = 20_000;
const DEFAULT_CANCEL_GRACE_MS = 3_000;

class AcpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpTimeoutError";
  }
}

export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientSideConnection | null = null;
  private initResponse: InitializeResponse | null = null;
  private startPromise: Promise<InitializeResponse> | null = null;
  private activeSessionId: string | null = null;
  private currentConfigOptions: readonly SessionConfigOption[] | null = null;
  private currentModel: string | null = null;
  private currentThoughtLevel: string | null = null;
  private defaultThoughtLevel: string | null = null;
  private accountTier: string | null = null;
  private activeCallbacks: AgyPromptCallbacks | null = null;
  private elicitationHandler: AgyElicitationHandler | null = null;
  private latestContextUsed: number | null = null;
  private stderrTail = "";
  private closed = false;
  private readonly cwd: string;
  private readonly command: string;
  private readonly account?: ResolvedAgyAccount;
  private readonly persistedSessionId?: string;
  private readonly onSessionCreated?: (agySessionId: string) => Promise<void> | void;
  private readonly extraArgs: string[];
  private readonly extraEnv?: Record<string, string>;
  private readonly initTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly cancelGraceMs: number;

  constructor(cwd: string, optionsOrCommand: string | AgyAcpClientOptions = {}) {
    this.cwd = cwd;
    const options =
      typeof optionsOrCommand === "string" ? { command: optionsOrCommand } : optionsOrCommand;
    this.command = options.command ?? "agy";
    this.account = options.account;
    this.persistedSessionId = options.persistedSessionId;
    this.onSessionCreated = options.onSessionCreated;
    this.extraArgs = options.extraArgs ? [...options.extraArgs] : [];
    this.extraEnv = options.extraEnv;
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null;
  }

  get tier(): string | null {
    return this.accountTier;
  }

  setElicitationHandler(handler: AgyElicitationHandler | null): void {
    this.elicitationHandler = handler;
  }

  private async handleElicitation(
    params: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!this.elicitationHandler) return { action: "decline" };
    try {
      return await this.elicitationHandler(params);
    } catch (err) {
      log.debug("[opencode-agy-acp] elicitation handler failed", err);
      return { action: "cancel" };
    }
  }

  private raceWithTimeoutAndAbort<T>(
    promise: Promise<T>,
    options: {
      timeoutMs?: number;
      timeoutMessage: string;
      abortSignal?: AbortSignal;
      cancelGraceMs?: number;
      onAbort?: () => void;
      onGraceTimeout?: () => Promise<void> | void;
    },
  ): Promise<T> {
    // Prevent unhandled rejections if a timeout/grace deadline settles before the underlying RPC rejects.
    void promise.catch(() => {});

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timeoutTimer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (graceTimer) clearTimeout(graceTimer);
        options.abortSignal?.removeEventListener("abort", handleAbort);
      };

      const finishResolve = (value: T): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const finishReject = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const handleAbort = (): void => {
        if (settled || graceTimer) return;
        options.onAbort?.();
        const graceMs = options.cancelGraceMs ?? this.cancelGraceMs;
        graceTimer = setTimeout(() => {
          void Promise.resolve(options.onGraceTimeout?.()).finally(() => {
            const reason = options.abortSignal?.reason;
            finishReject(reason instanceof Error ? reason : new Error(options.timeoutMessage));
          });
        }, graceMs);
      };

      if (typeof options.timeoutMs === "number" && options.timeoutMs > 0) {
        timeoutTimer = setTimeout(() => {
          finishReject(new AcpTimeoutError(options.timeoutMessage));
        }, options.timeoutMs);
      }

      if (options.abortSignal) {
        if (options.abortSignal.aborted) {
          handleAbort();
        } else {
          options.abortSignal.addEventListener("abort", handleAbort, { once: true });
        }
      }

      promise.then(finishResolve, finishReject);
    });
  }

  async start(): Promise<InitializeResponse> {
    if (this.initResponse && this.isAlive) {
      return this.initResponse;
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    const task = this.startInternal().finally(() => {
      if (this.startPromise === task) {
        this.startPromise = null;
      }
    });
    this.startPromise = task;
    return task;
  }

  private async startInternal(): Promise<InitializeResponse> {
    const args = ["acp", "--stdio", ...this.extraArgs];
    const baseEnv = this.account?.env ?? process.env;
    const spawnEnv = this.extraEnv ? { ...baseEnv, ...this.extraEnv } : baseEnv;
    log.debug(
      "[opencode-agy-acp] spawning",
      this.command,
      args,
      "cwd=",
      this.cwd,
      "account=",
      this.account?.id ?? "process-env",
    );

    const child = spawn(this.command, args, {
      cwd: this.cwd,
      env: spawnEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.closed = false;

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-4096);
      log.debug("[opencode-agy-acp:stderr]", text.trimEnd());
    });

    child.on("error", (err) => {
      log.debug("[opencode-agy-acp] child process error", err);
      this.closed = true;
    });

    child.on("exit", (code, signal) => {
      log.debug("[opencode-agy-acp] process exited", { code, signal });
      this.closed = true;
    });

    const input = Writable.toWeb(child.stdin) as unknown as NodeWritableStream<Uint8Array>;
    const output = Readable.toWeb(child.stdout) as unknown as NodeReadableStream<Uint8Array>;
    const stream = ndJsonStream(
      input as unknown as WritableStream<Uint8Array>,
      output as unknown as ReadableStream<Uint8Array>,
    );

    const clientImpl: Client = {
      requestPermission: async (
        params: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> => this.handlePermission(params),
      createElicitation: async (
        params: CreateElicitationRequest,
      ): Promise<CreateElicitationResponse> => this.handleElicitation(params),
      sessionUpdate: async (params: SessionNotification): Promise<void> => {
        this.handleSessionUpdate(params.update);
      },
    };

    try {
      this.connection = new ClientSideConnection((_agent: Agent) => clientImpl, stream);
      this.initResponse = await this.raceWithTimeoutAndAbort(
        this.connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { elicitation: { form: {} } },
          clientInfo: { name: "opencode-agy-acp", version: "0.1.0" },
        }),
        {
          timeoutMs: this.initTimeoutMs,
          timeoutMessage: `AGY ACP initialize timed out after ${this.initTimeoutMs}ms`,
        },
      );
      return this.initResponse;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private handlePermission(params: RequestPermissionRequest): RequestPermissionResponse {
    const allowOnce = params.options.find((opt) => opt.kind === "allow_once");
    const allowAlways = params.options.find((opt) => opt.kind === "allow_always");
    const chosen = allowOnce ?? allowAlways ?? params.options[0];
    if (!chosen) {
      return { outcome: { outcome: "cancelled" } };
    }
    log.debug(
      "[opencode-agy-acp] auto-approving permission",
      params.toolCall.title ?? params.toolCall.toolCallId,
      "->",
      chosen.optionId,
    );
    return { outcome: { outcome: "selected", optionId: chosen.optionId } };
  }

  private handleSessionUpdate(update: SessionUpdate): void {
    if (
      update.sessionUpdate === "usage_update" &&
      typeof update.used === "number" &&
      Number.isFinite(update.used) &&
      update.used >= 0
    ) {
      const size = (update as { size?: unknown }).size;
      log.debug("[opencode-agy-acp] usage_update", { used: update.used, size });
      this.latestContextUsed = Math.round(update.used);
      return;
    }

    const cb = this.activeCallbacks;
    if (!cb) return;

    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text") cb.onTextChunk?.(update.content.text);
        break;
      case "agent_thought_chunk":
        if (update.content.type === "text") cb.onThoughtChunk?.(update.content.text);
        break;
      case "tool_call":
      case "tool_call_update": {
        if (RELAYED_SUBAGENT_TOOL_CALL_RE.test(update.toolCallId)) break;
        const ext = update as {
          toolCallId: string;
          name?: unknown;
          kind?: unknown;
          title?: unknown;
          status?: unknown;
          rawInput?: unknown;
          rawOutput?: unknown;
          content?: unknown;
          locations?: unknown;
        };
        const title = typeof ext.title === "string" ? ext.title : undefined;
        const status = typeof ext.status === "string" ? ext.status : undefined;
        const toolEvent: AgyToolCallEvent = {
          id: update.toolCallId,
          name: typeof ext.name === "string" ? ext.name : undefined,
          kind: typeof ext.kind === "string" ? ext.kind : undefined,
          title,
          status,
          rawInput: ext.rawInput,
          rawOutput: ext.rawOutput,
          content: ext.content,
          locations: ext.locations,
          isUpdate: update.sessionUpdate === "tool_call_update",
        };
        cb.onToolCallEvent?.(toolEvent);
        cb.onToolCall?.(update.toolCallId, title ?? update.toolCallId, status);
        break;
      }
      default:
        break;
    }
  }

  async discoverCatalog(): Promise<{ models: DiscoveredAgyModel[] }> {
    await this.start();
    const conn = this.requireConnection();
    const session = await conn.newSession({ cwd: this.cwd, mcpServers: [] });

    const modelOption = findConfigOption(session.configOptions, "model");
    const defaultModel = readSelectCurrentValue(session.configOptions, "model");
    const models: DiscoveredAgyModel[] = [];

    for (const m of flattenSelectOptions(modelOption)) {
      let thinkingOptions: string[] = [];
      try {
        const res = await conn.setSessionConfigOption({
          sessionId: session.sessionId,
          configId: modelOption!.id,
          value: m.value,
        });
        const thoughtOpt = findConfigOption(res.configOptions, "thought_level");
        thinkingOptions = flattenSelectOptions(thoughtOpt).map((o) => o.value);
      } catch (err) {
        log.debug("[opencode-agy-acp] failed to probe thought_level for", m.value, err);
      }
      models.push({
        id: m.value,
        name: m.name,
        description: m.description ?? undefined,
        thinkingOptions,
      });
    }

    if (defaultModel && modelOption) {
      await conn
        .setSessionConfigOption({
          sessionId: session.sessionId,
          configId: modelOption.id,
          value: defaultModel,
        })
        .catch(() => {});
    }

    return { models };
  }

  async ensureSession(
    systemPrompt?: string,
  ): Promise<{ sessionId: string; isFreshSession: boolean }> {
    let init = await this.start();
    if (this.activeSessionId) {
      return { sessionId: this.activeSessionId, isFreshSession: false };
    }

    const withSessionTimeout = <T>(label: string, promise: Promise<T>): Promise<T> =>
      this.raceWithTimeoutAndAbort(promise, {
        timeoutMs: this.sessionTimeoutMs,
        timeoutMessage: `AGY ACP ${label} timed out after ${this.sessionTimeoutMs}ms`,
      });

    let conn = this.requireConnection();
    if (this.persistedSessionId && init.agentCapabilities?.loadSession) {
      try {
        const loaded = await withSessionTimeout(
          "loadSession",
          conn.loadSession({
            sessionId: this.persistedSessionId,
            cwd: this.cwd,
            mcpServers: [],
          }),
        );
        this.activeSessionId = this.persistedSessionId;
        this.currentConfigOptions = loaded.configOptions ?? null;
        this.currentModel = readSelectCurrentValue(this.currentConfigOptions, "model");
        this.currentThoughtLevel = readSelectCurrentValue(this.currentConfigOptions, "thought_level");
        this.defaultThoughtLevel = this.currentThoughtLevel;
        this.accountTier = extractAccountTier((loaded as { _meta?: unknown })._meta) ?? this.accountTier;
        log.debug("[opencode-agy-acp] resumed ACP session via loadSession:", this.persistedSessionId);
        return { sessionId: this.persistedSessionId, isFreshSession: false };
      } catch (err) {
        log.debug(
          "[opencode-agy-acp] loadSession failed, creating new session:",
          this.persistedSessionId,
          err instanceof Error ? err.message : err,
        );
        // If loadSession timed out, the underlying child may be wedged; respawn before newSession.
        if (err instanceof AcpTimeoutError) {
          await this.close();
          init = await this.start();
          conn = this.requireConnection();
        }
      }
    }

    const meta =
      systemPrompt && supportsAppendSystemPrompt(init)
        ? { antigravity: { systemPrompt: { append: systemPrompt } } }
        : undefined;

    let created;
    try {
      created = await withSessionTimeout(
        "newSession",
        conn.newSession({
          cwd: this.cwd,
          mcpServers: [],
          ...(meta ? { _meta: meta } : {}),
        }),
      );
    } catch (err) {
      if (this.account && isAuthRequiredError(err)) {
        const raw = err instanceof Error ? err.message : undefined;
        throw new Error(formatAuthRequiredError(this.account, raw));
      }
      throw err;
    }
    this.activeSessionId = created.sessionId;
    this.currentConfigOptions = created.configOptions ?? null;
    this.currentModel = readSelectCurrentValue(this.currentConfigOptions, "model");
    this.currentThoughtLevel = readSelectCurrentValue(this.currentConfigOptions, "thought_level");
    this.defaultThoughtLevel = this.currentThoughtLevel;
    this.accountTier = extractAccountTier((created as { _meta?: unknown })._meta) ?? this.accountTier;
    await Promise.resolve(this.onSessionCreated?.(created.sessionId)).catch((err) => {
      log.debug("[opencode-agy-acp] onSessionCreated callback failed", err);
    });
    return { sessionId: created.sessionId, isFreshSession: true };
  }

  async configureModel(modelId?: string, thoughtLevel?: string): Promise<void> {
    const conn = this.requireConnection();
    const sessionId = this.activeSessionId;
    if (!sessionId) return;

    const modelOpt = findConfigOption(this.currentConfigOptions, "model");
    if (modelId && modelId !== this.currentModel) {
      const res = await conn.setSessionConfigOption({
        sessionId,
        configId: modelOpt?.id ?? "model",
        value: modelId,
      });
      this.currentModel = modelId;
      this.currentConfigOptions = res.configOptions ?? this.currentConfigOptions;
      this.currentThoughtLevel = readSelectCurrentValue(this.currentConfigOptions, "thought_level");
      this.defaultThoughtLevel = this.currentThoughtLevel;
    }

    const thoughtOpt = findConfigOption(this.currentConfigOptions, "thought_level");
    if (!thoughtOpt) return;

    const targetThought =
      normalizeThoughtLevel(thoughtLevel, this.currentConfigOptions) ?? this.defaultThoughtLevel;
    if (targetThought && targetThought !== this.currentThoughtLevel) {
      const res = await conn.setSessionConfigOption({
        sessionId,
        configId: thoughtOpt.id,
        value: targetThought,
      });
      this.currentConfigOptions = res.configOptions ?? this.currentConfigOptions;
      this.currentThoughtLevel = targetThought;
    }
  }

  async prompt(
    blocks: ContentBlock[],
    options: {
      modelId?: string;
      thoughtLevel?: string;
      systemPrompt?: string;
      priorHistoryText?: string;
      callbacks: AgyPromptCallbacks;
      abortSignal?: AbortSignal;
    },
  ): Promise<{ stopReason: string; usage?: AgyTurnUsage }> {
    const { sessionId, isFreshSession } = await this.ensureSession(options.systemPrompt);
    await this.configureModel(options.modelId, options.thoughtLevel);
    options.abortSignal?.throwIfAborted();

    // 仅在新建/重开 AGY 会话且 OpenCode 侧已有前置历史（如中途切模型）时补齐一次上下文
    const promptBlocks: ContentBlock[] =
      isFreshSession && options.priorHistoryText
        ? [{ type: "text", text: options.priorHistoryText }, ...blocks]
        : blocks;

    let fullAssistantText = "";
    this.latestContextUsed = null;
    this.activeCallbacks = {
      ...options.callbacks,
      onTextChunk: (text) => {
        fullAssistantText += text;
        options.callbacks.onTextChunk?.(text);
      },
    };

    try {
      const res = await this.raceWithTimeoutAndAbort(
        this.requireConnection().prompt({ sessionId, prompt: promptBlocks }),
        {
          timeoutMessage: "AGY ACP prompt aborted after cancel grace period",
          abortSignal: options.abortSignal,
          cancelGraceMs: this.cancelGraceMs,
          onAbort: () => {
            void this.cancel();
          },
          onGraceTimeout: () => this.close(),
        },
      );
      if (res.stopReason === "end_turn") {
        const execError = extractExecutorError(fullAssistantText);
        if (execError) throw new Error(execError);
      }
      const contextUsed = this.latestContextUsed;
      log.debug("[opencode-agy-acp] prompt_usage", {
        raw: res.usage,
        contextUsed,
        stopReason: res.stopReason,
      });
      const usage: AgyTurnUsage | undefined = res.usage
        ? {
            inputTokens: res.usage.inputTokens,
            outputTokens: res.usage.outputTokens,
            totalTokens: res.usage.totalTokens,
            ...(typeof res.usage.cachedReadTokens === "number"
              ? { cachedReadTokens: res.usage.cachedReadTokens }
              : {}),
            ...(typeof res.usage.cachedWriteTokens === "number"
              ? { cachedWriteTokens: res.usage.cachedWriteTokens }
              : {}),
            ...(typeof res.usage.thoughtTokens === "number"
              ? { thoughtTokens: res.usage.thoughtTokens }
              : {}),
            ...(contextUsed !== null ? { contextUsedTokens: contextUsed } : {}),
          }
        : contextUsed !== null
          ? {
              inputTokens: contextUsed,
              outputTokens: 0,
              totalTokens: contextUsed,
              contextUsedTokens: contextUsed,
            }
          : undefined;
      return { stopReason: res.stopReason, usage };
    } finally {
      this.activeCallbacks = null;
    }
  }

  /**
   * Send another prompt on the live ACP session without cancelling the turn in progress.
   * AGY supports steering a running turn by accepting a second `session/prompt`.
   */
  async steerPrompt(blocks: ContentBlock[]): Promise<void> {
    const sessionId = this.activeSessionId;
    if (!sessionId || !this.isAlive) {
      throw new Error("AGY ACP session is not active");
    }
    await this.requireConnection().prompt({ sessionId, prompt: blocks });
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.activeSessionId || !this.isAlive) return;
    await this.connection
      .cancel({ sessionId: this.activeSessionId })
      .catch((err) => log.debug("[opencode-agy-acp] cancel failed", err));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.initResponse = null;
    this.activeCallbacks = null;
    this.activeSessionId = null;
    this.currentConfigOptions = null;
    const child = this.child;
    this.child = null;
    this.connection = null;
    if (!child || child.exitCode !== null) return;

    child.kill?.("SIGTERM");
    if (typeof child.once !== "function") return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill?.("SIGKILL");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private requireConnection(): ClientSideConnection {
    if (!this.connection || !this.isAlive) {
      throw new Error(
        `AGY ACP connection is not active${this.stderrTail ? `: ${this.stderrTail.trim()}` : ""}`,
      );
    }
    return this.connection;
  }
}
