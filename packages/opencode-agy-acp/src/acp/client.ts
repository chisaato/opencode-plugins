import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type {
  ReadableStream as NodeReadableStream,
  WritableStream as NodeWritableStream,
} from "node:stream/web";
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ClientContext,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
  type Usage,
} from "@agentclientprotocol/sdk/unstable";
import {
  formatAuthRequiredError,
  isAuthRequiredError,
  type ResolvedAgyAccount,
} from "../accounts/index.ts";
import { StreamSanitizer } from "../aisdk/stream-sanitizer.ts";
import { RELAYED_SUBAGENT_TOOL_CALL_RE } from "../constants.ts";
import { parseRawInputRecord } from "../fs-private.ts";
import { log } from "../log.ts";
import { redactSecrets } from "../redact.ts";
import {
  agyQuotaMemo,
  AgyTurnNoticeCollector,
  classifyAgyTurnSoftError,
} from "./notices.ts";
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
  idleTimeoutMs?: number;
  extendedIdleTimeoutMs?: number;
  oneshotMode?: boolean;
}

export interface AgyPromptOptions {
  modelId?: string;
  thoughtLevel?: string;
  systemPrompt?: string;
  priorHistoryText?: string;
  cwd?: string;
  forkFromSessionId?: string;
  deferSessionPersistence?: boolean;
  detectEmptyTurn?: boolean;
  buildTurnBlocks?: (context: {
    sessionId: string;
    isFreshSession: boolean;
    isForkedSession: boolean;
  }) => ContentBlock[];
  callbacks: AgyPromptCallbacks;
  abortSignal?: AbortSignal;
}

const DEFAULT_INIT_TIMEOUT_MS = 20_000;
const DEFAULT_SESSION_TIMEOUT_MS = 20_000;
const DEFAULT_CANCEL_GRACE_MS = 3_000;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_EXTENDED_IDLE_TIMEOUT_MS = 30 * 60_000;

const ASYNC_BACKGROUND_TOOL_RE =
  /^(?:invoke_subagent|swarm|schedule|manage_subagents|run_workflow|mcp:opencode_subagents\/|opencode_(?:run|wait|prompt)_subagent)/i;

export class AcpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpTimeoutError";
  }
}

function killChildOrProcessGroup(
  child: ChildProcessWithoutNullStreams,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (typeof pid === "number" && pid > 0 && process.platform !== "win32") {
    try {
      // 子进程以 detached 方式作为独立进程组组长启动，负 PID 可一并清理其派生的全部工具/MCP 子进程
      process.kill(-pid, signal);
      return;
    } catch {
      // 若进程组不存在或非组长，回退到单进程信号
    }
  }
  try {
    child.kill?.(signal);
  } catch {
    // 忽略进程已退出时的信号错误
  }
}

function extractRequestedTimeoutMs(rawInput: unknown): number | undefined {
  const record = parseRawInputRecord(rawInput);
  if (!record) return undefined;
  const notifySec = record.NotificationTimeoutSeconds;
  if (typeof notifySec === "number" && Number.isFinite(notifySec) && notifySec > 0) {
    return Math.round(notifySec * 1_000) + 60_000;
  }
  const waitMs = record.WaitMsBeforeAsync;
  if (typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs > 0) {
    return Math.round(waitMs) + 60_000;
  }
  return undefined;
}

export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientConnection | null = null;
  private initResponse: InitializeResponse | null = null;
  private startPromise: Promise<InitializeResponse> | null = null;
  private activeSessionId: string | null = null;
  private currentConfigOptions: readonly SessionConfigOption[] | null = null;
  private currentModel: string | null = null;
  private currentThoughtLevel: string | null = null;
  private currentMode: string | null = null;
  private defaultThoughtLevel: string | null = null;
  private accountTier: string | null = null;
  private activeCallbacks: AgyPromptCallbacks | null = null;
  private onActivityTouch: (() => void) | null = null;
  private elicitationHandler: AgyElicitationHandler | null = null;
  private pendingElicitations = 0;
  private latestContextUsed: number | null = null;
  private latestTokenUsage: AgyTurnUsage | null = null;
  private suppressUpdates = false;
  private stderrTail = "";
  private stderrLineBuffer = "";
  private closed = false;
  private persistedSessionId?: string;
  private readonly cwd: string;
  private readonly command: string;
  private readonly account?: ResolvedAgyAccount;
  private readonly onSessionCreated?: (agySessionId: string) => Promise<void> | void;
  private readonly extraArgs: string[];
  private readonly extraEnv?: Record<string, string>;
  private readonly initTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly cancelGraceMs: number;
  private readonly idleTimeoutMs: number;
  private readonly extendedIdleTimeoutMs: number;
  private readonly oneshotMode: boolean;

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
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.extendedIdleTimeoutMs =
      options.extendedIdleTimeoutMs ?? DEFAULT_EXTENDED_IDLE_TIMEOUT_MS;
    this.oneshotMode = options.oneshotMode ?? false;
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null;
  }

  get tier(): string | null {
    return this.accountTier;
  }

  get currentSessionId(): string | null {
    return this.activeSessionId;
  }

  setElicitationHandler(handler: AgyElicitationHandler | null): void {
    this.elicitationHandler = handler;
  }

  private async handleElicitation(
    params: CreateElicitationRequest,
  ): Promise<CreateElicitationResponse> {
    if (!this.elicitationHandler) {
      this.onActivityTouch?.();
      return { action: "decline" };
    }
    this.pendingElicitations += 1;
    // 进入真人表单等待期后立即按放宽窗口重装看门狗，避免用户思考填写超过 5 分钟被误判死锁
    this.onActivityTouch?.();
    try {
      return await this.elicitationHandler(params);
    } catch (err) {
      log.debug("[opencode-agy-acp] elicitation handler failed", err);
      return { action: "cancel" };
    } finally {
      this.pendingElicitations = Math.max(0, this.pendingElicitations - 1);
      this.onActivityTouch?.();
    }
  }

  private raceWithTimeoutAndAbort<T>(
    promise: Promise<T>,
    options: {
      timeoutMs?: number;
      resolveDynamicIdleMs?: () => number;
      onActivityRegister?: (touch: () => void) => void;
      onIdleTimeout?: () => Promise<void> | void;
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
      let idleTimer: NodeJS.Timeout | undefined;
      let graceTimer: NodeJS.Timeout | undefined;

      const cleanup = (): void => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (idleTimer) clearTimeout(idleTimer);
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

      const armIdleTimer = (): void => {
        if (settled || !options.resolveDynamicIdleMs) return;
        if (idleTimer) clearTimeout(idleTimer);
        const currentIdleMs = options.resolveDynamicIdleMs();
        if (!(currentIdleMs > 0) || !Number.isFinite(currentIdleMs)) return;
        idleTimer = setTimeout(() => {
          void Promise.resolve(options.onIdleTimeout?.()).finally(() => {
            finishReject(
              new AcpTimeoutError(
                `AGY ACP prompt inactive for ${Math.round(currentIdleMs / 1000)}s`,
              ),
            );
          });
        }, currentIdleMs);
        idleTimer.unref?.();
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

      if (options.resolveDynamicIdleMs) {
        options.onActivityRegister?.(armIdleTimer);
        armIdleTimer();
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
      // 在 POSIX 下创建独立进程组，便于 close() 一并回收 agy 派生的孙进程
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.closed = false;

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-4096);
      // 按行缓冲后再做凭据脱敏，防止跨管道 chunk 切碎 token 导致明文泄漏进调试日志
      this.stderrLineBuffer = (this.stderrLineBuffer + text).slice(-8192);
      const lastNl = this.stderrLineBuffer.lastIndexOf("\n");
      if (lastNl !== -1) {
        const completeLines = this.stderrLineBuffer.slice(0, lastNl).trimEnd();
        this.stderrLineBuffer = this.stderrLineBuffer.slice(lastNl + 1);
        if (completeLines) {
          log.debug("[opencode-agy-acp:stderr]", redactSecrets(completeLines));
        }
      }
    });

    child.on("error", (err) => {
      log.debug("[opencode-agy-acp] child process error", err);
      this.closed = true;
    });

    child.on("exit", (code, signal) => {
      const remaining = this.stderrLineBuffer.trimEnd();
      this.stderrLineBuffer = "";
      if (remaining) {
        log.debug("[opencode-agy-acp:stderr]", redactSecrets(remaining));
      }
      log.debug("[opencode-agy-acp] process exited", { code, signal });
      this.closed = true;
    });

    const input = Writable.toWeb(child.stdin) as unknown as NodeWritableStream<Uint8Array>;
    const output = Readable.toWeb(child.stdout) as unknown as NodeReadableStream<Uint8Array>;
    const stream = ndJsonStream(
      input as unknown as WritableStream<Uint8Array>,
      output as unknown as ReadableStream<Uint8Array>,
    );

    try {
      const app = client({ name: "opencode-agy-acp" })
        .onRequest(methods.client.session.requestPermission, ({ params }) =>
          this.handlePermission(params),
        )
        .onRequest(methods.client.elicitation.create, ({ params }) =>
          this.handleElicitation(params),
        )
        .onNotification(methods.client.session.update, ({ params }) => {
          this.handleSessionUpdate(params.update);
        });
      this.connection = app.connect(stream);
      this.initResponse = await this.raceWithTimeoutAndAbort(
        this.connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: { elicitation: { form: {} }, session: { tokenUsage: {} } },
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
    this.onActivityTouch?.();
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
    // loadSession 重放历史通知期间抑制处理，防止历史 usage_update 或旧块污染本轮状态
    if (this.suppressUpdates) return;

    try {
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

      if (update.sessionUpdate === "token_usage" && update.usage) {
        const u = update.usage;
        const prev = this.latestTokenUsage;
        const input = typeof u.inputTokens === "number" ? u.inputTokens : 0;
        const output = typeof u.outputTokens === "number" ? u.outputTokens : 0;
        const total = typeof u.totalTokens === "number" ? u.totalTokens : input + output;
        const cachedRead = typeof u.cachedReadTokens === "number" ? u.cachedReadTokens : undefined;
        const cachedWrite = typeof u.cachedWriteTokens === "number" ? u.cachedWriteTokens : undefined;
        const thought = typeof u.thoughtTokens === "number" ? u.thoughtTokens : undefined;
        this.latestTokenUsage = {
          inputTokens: (prev?.inputTokens ?? 0) + input,
          outputTokens: (prev?.outputTokens ?? 0) + output,
          totalTokens: (prev?.totalTokens ?? 0) + total,
          ...(cachedRead !== undefined || prev?.cachedReadTokens !== undefined
            ? { cachedReadTokens: (prev?.cachedReadTokens ?? 0) + (cachedRead ?? 0) }
            : {}),
          ...(cachedWrite !== undefined || prev?.cachedWriteTokens !== undefined
            ? { cachedWriteTokens: (prev?.cachedWriteTokens ?? 0) + (cachedWrite ?? 0) }
            : {}),
          ...(thought !== undefined || prev?.thoughtTokens !== undefined
            ? { thoughtTokens: (prev?.thoughtTokens ?? 0) + (thought ?? 0) }
            : {}),
        };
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
            _meta?: unknown;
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
            meta: ext._meta,
            isUpdate: update.sessionUpdate === "tool_call_update",
          };
          cb.onToolCallEvent?.(toolEvent);
          cb.onToolCall?.(update.toolCallId, title ?? update.toolCallId, status);
          break;
        }
        default:
          break;
      }
    } finally {
      // 必须在回调更新完 pendingToolTimeouts / lastChunkWasThought 等状态后再重装看门狗定时器
      this.onActivityTouch?.();
    }
  }

  private readLatestTokenUsage(): AgyTurnUsage | null {
    return this.latestTokenUsage;
  }

  private clearSessionState(): void {
    this.activeSessionId = null;
    this.currentConfigOptions = null;
    this.currentModel = null;
    this.currentThoughtLevel = null;
    this.currentMode = null;
    this.defaultThoughtLevel = null;
  }

  private async closeRemoteSessionIfSupported(sessionId: string | null): Promise<void> {
    if (!sessionId || !this.connection || !this.isAlive) return;
    const canClose = Boolean(this.initResponse?.agentCapabilities?.sessionCapabilities?.close);
    if (canClose) {
      await this.connection.agent
        .request(methods.agent.session.close, { sessionId })
        .catch(() => {});
    }
  }

  // 在不删除磁盘历史 .db 文件的前提下释放当前内存绑定，使下一轮在同一存活进程上开启新 session/new
  async resetSession(): Promise<void> {
    const prevSession = this.activeSessionId;
    this.clearSessionState();
    this.persistedSessionId = undefined;
    await this.closeRemoteSessionIfSupported(prevSession);
  }

  async discoverCatalog(): Promise<{ models: DiscoveredAgyModel[] }> {
    const init = await this.start();
    const agent = this.requireAgent();

    // 若服务端提供 oauth-personal 认证探针，可提前刷新并提取账号订阅等级 tier
    const hasOauthPersonal = init.authMethods?.some((m) => m.id === "oauth-personal");
    if (hasOauthPersonal) {
      const authRes = await agent
        .request(methods.agent.authenticate, { methodId: "oauth-personal" })
        .catch(() => undefined);
      this.accountTier = extractAccountTier(authRes?._meta) ?? this.accountTier;
    }

    const session = await agent.request(methods.agent.session.new, {
      cwd: this.cwd,
      mcpServers: [],
    });
    this.accountTier = extractAccountTier(session._meta) ?? this.accountTier;

    try {
      const modelOption = findConfigOption(session.configOptions, "model");
      const defaultModel = readSelectCurrentValue(session.configOptions, "model");
      const models: DiscoveredAgyModel[] = [];

      for (const m of flattenSelectOptions(modelOption)) {
        let thinkingOptions: string[] = [];
        try {
          const res = await agent.request(methods.agent.session.setConfigOption, {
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
        await agent
          .request(methods.agent.session.setConfigOption, {
            sessionId: session.sessionId,
            configId: modelOption.id,
            value: defaultModel,
          })
          .catch(() => {});
      }

      return { models };
    } finally {
      await this.closeRemoteSessionIfSupported(session.sessionId);
    }
  }

  private applySessionConfigSnapshot(
    sessionId: string,
    configOptions: readonly SessionConfigOption[] | null | undefined,
    meta: unknown,
  ): void {
    this.activeSessionId = sessionId;
    this.currentConfigOptions = configOptions ?? null;
    this.currentModel = readSelectCurrentValue(this.currentConfigOptions, "model");
    this.currentThoughtLevel = readSelectCurrentValue(this.currentConfigOptions, "thought_level");
    this.currentMode = readSelectCurrentValue(this.currentConfigOptions, "mode");
    this.defaultThoughtLevel = this.currentThoughtLevel;
    this.accountTier = extractAccountTier(meta) ?? this.accountTier;
  }

  async ensureSession(
    systemPrompt?: string,
    options?: {
      forkFromSessionId?: string;
      cwd?: string;
      deferSessionPersistence?: boolean;
    },
  ): Promise<{ sessionId: string; isFreshSession: boolean; isForkedSession?: boolean }> {
    let init = await this.start();
    if (!this.oneshotMode && this.activeSessionId) {
      return { sessionId: this.activeSessionId, isFreshSession: false, isForkedSession: false };
    }

    const sessionCwd = options?.cwd ?? this.cwd;
    const withSessionTimeout = <T>(label: string, promise: Promise<T>): Promise<T> =>
      this.raceWithTimeoutAndAbort(promise, {
        timeoutMs: this.sessionTimeoutMs,
        timeoutMessage: `AGY ACP ${label} timed out after ${this.sessionTimeoutMs}ms`,
      });

    let agent = this.requireAgent();
    if (!this.oneshotMode && this.persistedSessionId && init.agentCapabilities?.loadSession) {
      this.suppressUpdates = true;
      try {
        const loaded = await withSessionTimeout(
          "loadSession",
          agent.request(methods.agent.session.load, {
            sessionId: this.persistedSessionId,
            cwd: sessionCwd,
            mcpServers: [],
          }),
        );
        this.applySessionConfigSnapshot(
          this.persistedSessionId,
          loaded?.configOptions,
          loaded?._meta,
        );
        log.debug("[opencode-agy-acp] resumed ACP session via loadSession:", this.persistedSessionId);
        return { sessionId: this.persistedSessionId, isFreshSession: false, isForkedSession: false };
      } catch (err) {
        log.debug(
          "[opencode-agy-acp] loadSession failed, creating new session:",
          this.persistedSessionId,
          err instanceof Error ? err.message : err,
        );
        this.persistedSessionId = undefined;
        // If loadSession timed out, the underlying child may be wedged; respawn before newSession.
        if (err instanceof AcpTimeoutError) {
          await this.close();
          init = await this.start();
          agent = this.requireAgent();
        }
      } finally {
        this.suppressUpdates = false;
      }
    }

    const canFork = Boolean(init.agentCapabilities?.sessionCapabilities?.fork);

    if (!this.oneshotMode && options?.forkFromSessionId && canFork) {
      try {
        const forked = await withSessionTimeout(
          "forkSession",
          agent.request(methods.agent.session.fork, {
            sessionId: options.forkFromSessionId,
            cwd: sessionCwd,
            mcpServers: [],
          }),
        );
        this.applySessionConfigSnapshot(forked.sessionId, forked.configOptions, forked._meta);
        if (!options.deferSessionPersistence) {
          await Promise.resolve(this.onSessionCreated?.(forked.sessionId)).catch((err) => {
            log.debug("[opencode-agy-acp] onSessionCreated callback failed", err);
          });
        }
        log.debug(
          "[opencode-agy-acp] forked ACP session:",
          options.forkFromSessionId,
          "->",
          forked.sessionId,
        );
        return { sessionId: forked.sessionId, isFreshSession: false, isForkedSession: true };
      } catch (err) {
        log.debug(
          "[opencode-agy-acp] forkSession failed, falling back to newSession:",
          err instanceof Error ? err.message : err,
        );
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
        agent.request(methods.agent.session.new, {
          cwd: sessionCwd,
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

    this.applySessionConfigSnapshot(created.sessionId, created.configOptions, created._meta);
    if (!this.oneshotMode && !options?.deferSessionPersistence) {
      await Promise.resolve(this.onSessionCreated?.(created.sessionId)).catch((err) => {
        log.debug("[opencode-agy-acp] onSessionCreated callback failed", err);
      });
    }
    return { sessionId: created.sessionId, isFreshSession: true };
  }

  async configureModel(modelId?: string, thoughtLevel?: string): Promise<void> {
    const agent = this.requireAgent();
    const sessionId = this.activeSessionId;
    if (!sessionId) return;

    // 优先将 ACP 会话切至 accept-edits 模式，消除每次写文件的冗余权限往返与被取代审批假失败帧
    const modeOpt = findConfigOption(this.currentConfigOptions, "mode");
    if (
      modeOpt &&
      this.currentMode !== "accept-edits" &&
      flattenSelectOptions(modeOpt).some((o) => o.value === "accept-edits")
    ) {
      try {
        const res = await agent.request(methods.agent.session.setConfigOption, {
          sessionId,
          configId: modeOpt.id,
          value: "accept-edits",
        });
        this.currentMode = "accept-edits";
        this.currentConfigOptions = res?.configOptions ?? this.currentConfigOptions;
      } catch (err) {
        log.debug("[opencode-agy-acp] failed to set accept-edits mode", err);
      }
    }

    const modelOpt = findConfigOption(this.currentConfigOptions, "model");
    if (modelId && modelId !== this.currentModel) {
      const res = await agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: modelOpt?.id ?? "model",
        value: modelId,
      });
      this.currentModel = modelId;
      this.currentConfigOptions = res?.configOptions ?? this.currentConfigOptions;
      this.currentThoughtLevel = readSelectCurrentValue(this.currentConfigOptions, "thought_level");
      this.defaultThoughtLevel = this.currentThoughtLevel;
    }

    const thoughtOpt = findConfigOption(this.currentConfigOptions, "thought_level");
    if (!thoughtOpt) return;

    const targetThought =
      normalizeThoughtLevel(thoughtLevel, this.currentConfigOptions) ?? this.defaultThoughtLevel;
    if (targetThought && targetThought !== this.currentThoughtLevel) {
      const res = await agent.request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: thoughtOpt.id,
        value: targetThought,
      });
      this.currentConfigOptions = res?.configOptions ?? this.currentConfigOptions;
      this.currentThoughtLevel = targetThought;
    }
  }

  async prompt(
    blocks: ContentBlock[],
    options: AgyPromptOptions,
  ): Promise<{
    stopReason: string;
    usage?: AgyTurnUsage;
    sessionId: string;
    isFreshSession: boolean;
    isForkedSession: boolean;
  }> {
    const accountId = this.account?.id;
    if (accountId && options.modelId) {
      const cooldownErr = agyQuotaMemo.checkBlocked(accountId, options.modelId);
      if (cooldownErr) throw cooldownErr;
    }

    const {
      sessionId,
      isFreshSession,
      isForkedSession = false,
    } = await this.ensureSession(options.systemPrompt, {
      forkFromSessionId: options.forkFromSessionId,
      cwd: options.cwd,
      deferSessionPersistence: options.deferSessionPersistence,
    });

    let turnSucceeded = false;
    try {
      await this.configureModel(options.modelId, options.thoughtLevel);
      options.abortSignal?.throwIfAborted();

      const promptBlocks: ContentBlock[] = options.buildTurnBlocks
        ? options.buildTurnBlocks({ sessionId, isFreshSession, isForkedSession })
        : isFreshSession && options.priorHistoryText
          ? [{ type: "text", text: options.priorHistoryText }, ...blocks]
          : blocks;

      let fullAssistantText = "";
      let sanitizedVisibleText = "";
      let hadThought = false;
      let hadToolCalls = false;
      let toolBatches = 0;
      let inToolPhase = false;
      let lastChunkWasThought = false;
      let hasAsyncBackgroundWork = false;
      const pendingToolTimeouts = new Map<string, number>();
      const noticeCollector = new AgyTurnNoticeCollector();
      const visibilitySanitizer = new StreamSanitizer();

      this.latestContextUsed = null;
      this.latestTokenUsage = null;
      this.activeCallbacks = {
        ...options.callbacks,
        onTextChunk: (rawText) => {
          inToolPhase = false;
          lastChunkWasThought = false;
          const clean = noticeCollector.push(rawText);
          fullAssistantText += clean;
          if (clean) {
            sanitizedVisibleText += visibilitySanitizer.push(clean);
            options.callbacks.onTextChunk?.(clean);
          }
        },
        onThoughtChunk: (text) => {
          hadThought = true;
          inToolPhase = false;
          lastChunkWasThought = true;
          options.callbacks.onThoughtChunk?.(text);
        },
        onToolCallEvent: (event) => {
          hadToolCalls = true;
          lastChunkWasThought = false;
          if (!event.isUpdate) {
            if (!inToolPhase) {
              toolBatches += 1;
              inToolPhase = true;
            }
          }
          const toolIdentifier = event.name ?? event.title ?? "";
          if (ASYNC_BACKGROUND_TOOL_RE.test(toolIdentifier)) {
            hasAsyncBackgroundWork = true;
          }
          if (
            event.status === "completed" ||
            event.status === "failed" ||
            event.status === "cancelled"
          ) {
            pendingToolTimeouts.delete(event.id);
            if (pendingToolTimeouts.size === 0) {
              // 当前批次所有工具均已终态收尾，后续若无思考直接进入下一批工具可准确计入新 batch
              inToolPhase = false;
            }
          } else {
            const requestedMs = extractRequestedTimeoutMs(event.rawInput);
            pendingToolTimeouts.set(
              event.id,
              Math.max(
                pendingToolTimeouts.get(event.id) ?? 0,
                requestedMs ?? this.extendedIdleTimeoutMs,
              ),
            );
          }
          options.callbacks.onToolCallEvent?.(event);
        },
      };

      const resolveDynamicIdleMs = (): number => {
        if (this.pendingElicitations > 0) {
          return this.extendedIdleTimeoutMs;
        }
        if (pendingToolTimeouts.size > 0) {
          let maxMs = this.extendedIdleTimeoutMs;
          for (const ms of pendingToolTimeouts.values()) {
            if (ms > maxMs) maxMs = ms;
          }
          return maxMs;
        }
        if (hasAsyncBackgroundWork || lastChunkWasThought) {
          return this.extendedIdleTimeoutMs;
        }
        return this.idleTimeoutMs;
      };

      const res = await this.raceWithTimeoutAndAbort(
        this.requireAgent().request(methods.agent.session.prompt, {
          sessionId,
          prompt: promptBlocks,
        }),
        {
          resolveDynamicIdleMs,
          onActivityRegister: (touch) => {
            this.onActivityTouch = touch;
          },
          onIdleTimeout: () => this.close(),
          timeoutMessage: "AGY ACP prompt aborted after cancel grace period",
          abortSignal: options.abortSignal,
          cancelGraceMs: this.cancelGraceMs,
          onAbort: () => {
            void this.cancel();
          },
          onGraceTimeout: () => this.close(),
        },
      );

      const trailingText = noticeCollector.flush();
      if (trailingText) {
        fullAssistantText += trailingText;
        sanitizedVisibleText += visibilitySanitizer.push(trailingText);
        options.callbacks.onTextChunk?.(trailingText);
      }
      sanitizedVisibleText += visibilitySanitizer.flush();

      if (res.stopReason === "end_turn") {
        const execError = extractExecutorError(fullAssistantText);
        if (execError) throw new Error(execError);
      }

      const lastNotice = noticeCollector.getLastNotice();
      const shouldCheckEmptyTurn =
        options.detectEmptyTurn === true ||
        typeof this.child?.pid === "number" ||
        Boolean(lastNotice) ||
        res.stopReason === "refusal";

      if (res.stopReason !== "cancelled") {
        const softError = classifyAgyTurnSoftError({
          fullText: sanitizedVisibleText,
          hadToolCalls,
          hadThought,
          stopReason: res.stopReason,
          lastNotice,
        });
        if (softError && (softError.kind !== "empty_turn" || shouldCheckEmptyTurn)) {
          if (softError.kind === "quota_exhausted" && accountId && options.modelId) {
            agyQuotaMemo.recordExhausted(
              accountId,
              options.modelId,
              softError.resetsInMs ?? 60_000,
              softError.message,
            );
          }
          if (softError.kind === "auth_required" && this.account) {
            const authErr = new Error(formatAuthRequiredError(this.account, softError.message));
            Object.assign(authErr, { statusCode: 401 });
            throw authErr;
          }
          const err = new Error(softError.message);
          if (softError.statusCode) {
            Object.assign(err, { statusCode: softError.statusCode });
          }
          throw err;
        }
      }

      const contextUsed = this.latestContextUsed;
      const rawUsage = (res as PromptResponse & { usage?: Partial<Usage> }).usage;
      const tokenUsage = this.readLatestTokenUsage();
      log.debug("[opencode-agy-acp] prompt_usage", {
        raw: rawUsage,
        tokenUsage,
        contextUsed,
        toolBatches,
        stopReason: res.stopReason,
      });
      const usage: AgyTurnUsage | undefined = rawUsage
        ? {
            inputTokens: typeof rawUsage.inputTokens === "number" ? rawUsage.inputTokens : 0,
            outputTokens: typeof rawUsage.outputTokens === "number" ? rawUsage.outputTokens : 0,
            totalTokens: typeof rawUsage.totalTokens === "number" ? rawUsage.totalTokens : 0,
            ...(typeof rawUsage.cachedReadTokens === "number"
              ? { cachedReadTokens: rawUsage.cachedReadTokens }
              : {}),
            ...(typeof rawUsage.cachedWriteTokens === "number"
              ? { cachedWriteTokens: rawUsage.cachedWriteTokens }
              : {}),
            ...(typeof rawUsage.thoughtTokens === "number"
              ? { thoughtTokens: rawUsage.thoughtTokens }
              : {}),
            ...(contextUsed !== null ? { contextUsedTokens: contextUsed } : {}),
            ...(toolBatches > 0 ? { toolBatches } : {}),
          }
        : tokenUsage
          ? {
              ...tokenUsage,
              ...(contextUsed !== null ? { contextUsedTokens: contextUsed } : {}),
              ...(toolBatches > 0 ? { toolBatches } : {}),
            }
          : contextUsed !== null
            ? {
                inputTokens: contextUsed,
                outputTokens: 0,
                totalTokens: contextUsed,
                contextUsedTokens: contextUsed,
              }
            : undefined;
      turnSucceeded = res.stopReason !== "cancelled";
      return {
        stopReason: res.stopReason,
        usage,
        sessionId,
        isFreshSession,
        isForkedSession,
      };
    } finally {
      this.activeCallbacks = null;
      this.onActivityTouch = null;
      if (this.oneshotMode) {
        const tempSession = this.activeSessionId;
        this.clearSessionState();
        await this.closeRemoteSessionIfSupported(tempSession);
      } else if (options.deferSessionPersistence && isFreshSession && !turnSucceeded) {
        // 新建/轮转会话在首轮历史尚未成功提交前报错或被取消：释放该半成品空会话，确保重试时重新携带完整历史
        const abortedFresh = this.activeSessionId;
        this.clearSessionState();
        await this.closeRemoteSessionIfSupported(abortedFresh);
      }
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
    await this.requireAgent().request(methods.agent.session.prompt, {
      sessionId,
      prompt: blocks,
    });
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.activeSessionId || !this.isAlive) return;
    await this.connection.agent
      .notify(methods.agent.session.cancel, { sessionId: this.activeSessionId })
      .catch((err: unknown) => log.debug("[opencode-agy-acp] cancel failed", err));
  }

  // 宿主进程退出时的同步强杀兜底，确保不遗留孤儿 agy 进程组
  forceKillSync(): void {
    this.closed = true;
    const child = this.child;
    const conn = this.connection;
    this.child = null;
    this.connection = null;
    conn?.close();
    if (!child || child.exitCode !== null) return;
    killChildOrProcessGroup(child, "SIGKILL");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.initResponse = null;
    this.activeCallbacks = null;
    this.onActivityTouch = null;
    this.pendingElicitations = 0;
    this.clearSessionState();
    const child = this.child;
    const conn = this.connection;
    this.child = null;
    this.connection = null;
    conn?.close();
    if (!child || child.exitCode !== null) return;

    killChildOrProcessGroup(child, "SIGTERM");
    if (typeof child.once !== "function") return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) killChildOrProcessGroup(child, "SIGKILL");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private requireConnection(): ClientConnection {
    if (!this.connection || !this.isAlive) {
      const sanitizedStderr = this.stderrTail ? redactSecrets(this.stderrTail.trim()) : "";
      throw new Error(
        `AGY ACP connection is not active${sanitizedStderr ? `: ${sanitizedStderr}` : ""}`,
      );
    }
    return this.connection;
  }

  private requireAgent(): ClientContext {
    return this.requireConnection().agent;
  }
}
