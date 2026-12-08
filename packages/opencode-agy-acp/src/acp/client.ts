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
  extractExecutorError,
  findConfigOption,
  flattenSelectOptions,
  normalizeThoughtLevel,
  readSelectCurrentValue,
  supportsAppendSystemPrompt,
  type AgyPromptCallbacks,
  type AgyTurnUsage,
  type DiscoveredAgyModel,
} from "./protocol.ts";

export type { AgyPromptCallbacks, AgyTurnUsage, DiscoveredAgyModel };

export interface AgyAcpClientOptions {
  command?: string;
  account?: ResolvedAgyAccount;
}

export class AgyAcpClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private connection: ClientSideConnection | null = null;
  private initResponse: InitializeResponse | null = null;
  private activeSessionId: string | null = null;
  private currentConfigOptions: readonly SessionConfigOption[] | null = null;
  private currentModel: string | null = null;
  private currentThoughtLevel: string | null = null;
  private defaultThoughtLevel: string | null = null;
  private activeCallbacks: AgyPromptCallbacks | null = null;
  private stderrTail = "";
  private closed = false;
  private readonly cwd: string;
  private readonly command: string;
  private readonly account?: ResolvedAgyAccount;

  constructor(cwd: string, optionsOrCommand: string | AgyAcpClientOptions = {}) {
    this.cwd = cwd;
    if (typeof optionsOrCommand === "string") {
      this.command = optionsOrCommand;
    } else {
      this.command = optionsOrCommand.command ?? "agy";
      this.account = optionsOrCommand.account;
    }
  }

  get isAlive(): boolean {
    return !this.closed && this.child !== null && this.child.exitCode === null;
  }

  async start(): Promise<InitializeResponse> {
    if (this.initResponse && this.isAlive) {
      return this.initResponse;
    }

    const args = ["acp", "--stdio"];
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
      env: this.account?.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.closed = false;

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.stderrTail = (this.stderrTail + text).slice(-4096);
      log.debug("[opencode-agy-acp:stderr]", text.trimEnd());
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
      sessionUpdate: async (params: SessionNotification): Promise<void> => {
        this.handleSessionUpdate(params.update);
      },
    };

    this.connection = new ClientSideConnection((_agent: Agent) => clientImpl, stream);
    this.initResponse = await this.connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: "opencode-agy-acp", version: "0.1.0" },
    });
    return this.initResponse;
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
        if (!RELAYED_SUBAGENT_TOOL_CALL_RE.test(update.toolCallId)) {
          cb.onToolCall?.(update.toolCallId, update.title, update.status);
        }
        break;
      case "tool_call_update":
        if (!RELAYED_SUBAGENT_TOOL_CALL_RE.test(update.toolCallId)) {
          cb.onToolCall?.(
            update.toolCallId,
            update.title ?? update.toolCallId,
            update.status ?? undefined,
          );
        }
        break;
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

  async ensureSession(systemPrompt?: string): Promise<string> {
    const init = await this.start();
    if (this.activeSessionId) return this.activeSessionId;

    const conn = this.requireConnection();
    const meta =
      systemPrompt && supportsAppendSystemPrompt(init)
        ? { antigravity: { systemPrompt: { append: systemPrompt } } }
        : undefined;

    let created;
    try {
      created = await conn.newSession({
        cwd: this.cwd,
        mcpServers: [],
        ...(meta ? { _meta: meta } : {}),
      });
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
    return created.sessionId;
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
      callbacks: AgyPromptCallbacks;
    },
  ): Promise<{ stopReason: string; usage?: AgyTurnUsage }> {
    const sessionId = await this.ensureSession(options.systemPrompt);
    await this.configureModel(options.modelId, options.thoughtLevel);

    let fullAssistantText = "";
    this.activeCallbacks = {
      ...options.callbacks,
      onTextChunk: (text) => {
        fullAssistantText += text;
        options.callbacks.onTextChunk?.(text);
      },
    };

    try {
      const res = await this.requireConnection().prompt({ sessionId, prompt: blocks });
      if (res.stopReason === "end_turn") {
        const execError = extractExecutorError(fullAssistantText);
        if (execError) throw new Error(execError);
      }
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
          }
        : undefined;
      return { stopReason: res.stopReason, usage };
    } finally {
      this.activeCallbacks = null;
    }
  }

  async cancel(): Promise<void> {
    if (!this.connection || !this.activeSessionId || !this.isAlive) return;
    await this.connection
      .cancel({ sessionId: this.activeSessionId })
      .catch((err) => log.debug("[opencode-agy-acp] cancel failed", err));
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeCallbacks = null;
    this.activeSessionId = null;
    this.currentConfigOptions = null;
    const child = this.child;
    this.child = null;
    this.connection = null;
    if (!child || child.exitCode !== null) return;

    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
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
