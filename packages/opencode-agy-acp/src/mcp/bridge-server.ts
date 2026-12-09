import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import type { ShadowMcpServerConfig } from "../acp/shadow-gemini.ts";
import { log } from "../log.ts";

const STDIO_SERVER_PATH = fileURLToPath(new URL("./stdio-server.mjs", import.meta.url));
const ALWAYS_LOAD_META = { "antigravity/alwaysLoad": true };
const MAX_CONTROL_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 2;
const MAX_TRACKED_DEPTHS = 1000;

export interface BridgeAgentInfo {
  id: string;
  name: string;
  description?: string;
  mode: "subagent" | "primary" | "all";
  hidden: boolean;
  model?: {
    providerID: string;
    id: string;
    variant?: string;
  };
}

export interface BridgeHost {
  listAgents(directory?: string): Promise<readonly BridgeAgentInfo[]>;
  createSession(input: {
    title?: string;
    agent?: string;
    model?: {
      providerID: string;
      id: string;
      variant?: string;
    };
    directory?: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string }>;
  getSession(sessionID: string): Promise<{ id: string; outcome?: string } | undefined>;
  promptSession(sessionID: string, text: string): Promise<void>;
  waitSession(sessionID: string): Promise<void>;
  interruptSession(sessionID: string): Promise<void>;
  readSessionMessages(sessionID: string): Promise<readonly unknown[]>;
}

export interface SubagentMcpBridgeOptions {
  host: BridgeHost;
  maxDepth?: number;
  serverName?: string;
  onChildSessionCreated?: (
    childSessionId: string,
    meta: { parentSessionId?: string; depth: number; directory?: string },
  ) => void;
  onChildSessionFinished?: (childSessionId: string) => void;
}

interface BridgeRequestContext {
  parentSessionId?: string;
  cwd?: string;
  depth?: number;
}

interface ControlPayload {
  token?: unknown;
  kind?: unknown;
  name?: unknown;
  arguments?: unknown;
  context?: unknown;
}

interface McpToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function clampDepth(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_DEPTH;
  const int = Math.trunc(raw);
  if (int < 1) return 1;
  if (int > 5) return 5;
  return int;
}

function normalizeContext(raw: unknown): Required<Pick<BridgeRequestContext, "depth">> &
  Omit<BridgeRequestContext, "depth"> {
  if (!isPlainObject(raw)) {
    return { depth: 0 };
  }
  const parentSessionId =
    typeof raw.parentSessionId === "string" && raw.parentSessionId.trim()
      ? raw.parentSessionId.trim()
      : undefined;
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
  const depth =
    typeof raw.depth === "number" && Number.isInteger(raw.depth) && raw.depth >= 0
      ? raw.depth
      : 0;
  return { parentSessionId, cwd, depth };
}

function parseModelRef(
  rawModel: string,
  variant?: string,
): { providerID: string; id: string; variant?: string } | undefined {
  const trimmed = rawModel.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
  const providerID = trimmed.slice(0, slash).trim();
  const id = trimmed.slice(slash + 1).trim();
  if (!providerID || !id) return undefined;
  return {
    providerID,
    id,
    ...(variant?.trim() ? { variant: variant.trim() } : {}),
  };
}

export function extractLastAssistantText(messages: readonly unknown[]): {
  text: string;
  errorText?: string;
} {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!isPlainObject(msg) || (msg.type !== "assistant" && msg.role !== "assistant")) continue;
    const parts = Array.isArray(msg.content) ? msg.content : [];
    const textChunks: string[] = [];
    for (const part of parts) {
      if (!isPlainObject(part)) continue;
      if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
        textChunks.push(part.text);
      }
    }
    let errorText: string | undefined;
    if (isPlainObject(msg.error)) {
      const errObj = msg.error;
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        errorText = errObj.message.trim();
      } else if (typeof errObj.type === "string" && errObj.type.trim()) {
        errorText = errObj.type.trim();
      }
    }
    return { text: textChunks.join(""), errorText };
  }
  return { text: "" };
}

function buildToolCatalog(): Array<Record<string, unknown>> {
  return [
    {
      name: "opencode_list_agents",
      description:
        "List available OpenCode subagents (and their configured models/descriptions) that can be invoked via opencode_run_subagent.",
      inputSchema: {
        type: "object",
        properties: {
          directory: {
            type: "string",
            description: "Optional project directory to query agent configuration for.",
          },
        },
        additionalProperties: false,
      },
      _meta: ALWAYS_LOAD_META,
    },
    {
      name: "opencode_run_subagent",
      description:
        "Delegate a focused subtask to an OpenCode subagent session (including non-Antigravity models like DeepSeek/Claude/Codex if configured). Returns the child session_id and final assistant response.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "Detailed task instructions for the OpenCode subagent.",
          },
          agent: {
            type: "string",
            description:
              "Optional OpenCode subagent ID (e.g. 'explore', 'general'). Defaults to OpenCode's default agent if omitted.",
          },
          description: {
            type: "string",
            description: "Short 3-6 word summary used as the child session title.",
          },
          session_id: {
            type: "string",
            description:
              "Optional existing OpenCode subagent session_id to continue/follow up in the same child session.",
          },
          model: {
            type: "string",
            description:
              "Optional explicit model override in 'providerID/modelID' format (e.g. 'deepseek/deepseek-chat').",
          },
          variant: {
            type: "string",
            description: "Optional model reasoning/thinking variant when overriding model.",
          },
          directory: {
            type: "string",
            description: "Optional working directory for the subagent session.",
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      _meta: ALWAYS_LOAD_META,
    },
  ];
}

export class SubagentMcpBridge {
  readonly serverName: string;
  readonly maxDepth: number;
  private readonly host: BridgeHost;
  private readonly onChildSessionCreated?: SubagentMcpBridgeOptions["onChildSessionCreated"];
  private readonly onChildSessionFinished?: SubagentMcpBridgeOptions["onChildSessionFinished"];

  private server: net.Server | null = null;
  private port: number | null = null;
  private token: string | null = null;
  private readonly sockets = new Set<net.Socket>();
  private readonly sessionDepths = new Map<string, number>();
  private readonly parentChildren = new Map<string, Set<string>>();
  private readonly childCancelers = new Map<string, () => Promise<void>>();

  constructor(options: SubagentMcpBridgeOptions) {
    this.host = options.host;
    this.maxDepth = clampDepth(options.maxDepth);
    this.serverName = options.serverName ?? "opencode-subagent";
    this.onChildSessionCreated = options.onChildSessionCreated;
    this.onChildSessionFinished = options.onChildSessionFinished;
  }

  get listeningPort(): number | null {
    return this.port;
  }

  async start(): Promise<{ port: number; token: string }> {
    if (this.server && this.port !== null && this.token) {
      return { port: this.port, token: this.token };
    }

    const token = randomBytes(24).toString("hex");
    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to bind SubagentMcpBridge TCP server");
    }

    server.unref();
    this.server = server;
    this.port = address.port;
    this.token = token;
    return { port: address.port, token };
  }

  recordSessionDepth(sessionId: string, depth: number): void {
    if (!sessionId) return;
    const prev = this.sessionDepths.get(sessionId) ?? 0;
    const next = Math.max(prev, depth);
    if (this.sessionDepths.has(sessionId)) {
      this.sessionDepths.delete(sessionId);
    } else if (this.sessionDepths.size >= MAX_TRACKED_DEPTHS) {
      const oldest = this.sessionDepths.keys().next().value;
      if (oldest) this.sessionDepths.delete(oldest);
    }
    this.sessionDepths.set(sessionId, next);
  }

  getSessionDepth(sessionId?: string): number {
    if (!sessionId) return 0;
    return this.sessionDepths.get(sessionId) ?? 0;
  }

  deleteSession(sessionId: string): void {
    if (!sessionId) return;
    this.sessionDepths.delete(sessionId);
    this.parentChildren.delete(sessionId);
  }

  buildMcpServerConfig(context: {
    parentSessionId?: string;
    cwd: string;
    depth: number;
  }): ShadowMcpServerConfig | undefined {
    if (!this.server || this.port === null || !this.token) return undefined;
    const effectiveDepth = Math.max(
      context.depth,
      this.getSessionDepth(context.parentSessionId),
    );
    if (effectiveDepth >= this.maxDepth) return undefined;

    const env: Record<string, string> = {
      OPENCODE_AGY_MCP_PORT: String(this.port),
      OPENCODE_AGY_MCP_TOKEN: this.token,
      OPENCODE_AGY_CWD: context.cwd,
      OPENCODE_AGY_SUBAGENT_DEPTH: String(effectiveDepth),
    };
    if (context.parentSessionId) {
      env.OPENCODE_AGY_PARENT_SESSION_ID = context.parentSessionId;
    }

    return {
      command: process.execPath,
      args: [STDIO_SERVER_PATH],
      env,
    };
  }

  async interruptChildren(parentSessionId: string): Promise<void> {
    const children = this.parentChildren.get(parentSessionId);
    if (!children || children.size === 0) return;
    const snapshot = [...children];
    await Promise.all(
      snapshot.map(async (childId) => {
        const cancel = this.childCancelers.get(childId);
        if (cancel) {
          await cancel().catch(() => {});
        } else {
          await this.host.interruptSession(childId).catch(() => {});
        }
      }),
    );
  }

  async close(): Promise<void> {
    const cancelers = [...this.childCancelers.values()];
    await Promise.all(cancelers.map((fn) => fn().catch(() => {})));
    this.childCancelers.clear();
    this.parentChildren.clear();
    this.sessionDepths.clear();

    for (const socket of [...this.sockets]) {
      socket.destroy();
    }
    this.sockets.clear();

    const server = this.server;
    this.server = null;
    this.port = null;
    this.token = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private verifyToken(candidate: unknown): boolean {
    if (!this.token || typeof candidate !== "string") return false;
    const expected = Buffer.from(this.token, "utf8");
    const actual = Buffer.from(candidate, "utf8");
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(expected, actual);
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let handled = false;

    const sendJson = (payload: Record<string, unknown>) => {
      if (socket.destroyed) return;
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // 忽略客户端已断开的写入错误
      }
    };

    const cleanupSocket = () => {
      this.sockets.delete(socket);
    };

    socket.on("close", cleanupSocket);
    socket.on("error", cleanupSocket);

    socket.on("data", (chunk: string) => {
      if (handled) return;
      buffer += chunk;
      if (buffer.length > MAX_CONTROL_BYTES) {
        sendJson({ error: { code: -32600, message: "Bridge payload too large" } });
        socket.destroy();
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;

      handled = true;
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      let payload: ControlPayload;
      try {
        payload = JSON.parse(line) as ControlPayload;
      } catch {
        sendJson({ error: { code: -32700, message: "Invalid JSON bridge payload" } });
        socket.destroy();
        return;
      }

      if (!isPlainObject(payload) || !this.verifyToken(payload.token)) {
        sendJson({ error: { code: -32603, message: "Unauthorized bridge request" } });
        socket.destroy();
        return;
      }

      void this.dispatchControl(payload, socket)
        .then((result) => {
          sendJson({ result });
        })
        .catch((err) => {
          sendJson({
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          });
        });
    });
  }

  private async dispatchControl(
    payload: ControlPayload,
    socket: net.Socket,
  ): Promise<Record<string, unknown>> {
    if (payload.kind === "list") {
      return { tools: buildToolCatalog() };
    }

    if (payload.kind !== "call") {
      throw new Error(`Unsupported bridge request kind: ${String(payload.kind)}`);
    }

    const name = typeof payload.name === "string" ? payload.name : "";
    const args = isPlainObject(payload.arguments) ? payload.arguments : {};
    const context = normalizeContext(payload.context);

    if (name === "opencode_list_agents") {
      return (await this.handleListAgents(args, context)) as unknown as Record<string, unknown>;
    }
    if (name === "opencode_run_subagent") {
      return (await this.handleRunSubagent(args, context, socket)) as unknown as Record<
        string,
        unknown
      >;
    }
    throw new Error(`Unknown bridge tool: ${name}`);
  }

  private async handleListAgents(
    args: Record<string, unknown>,
    context: Required<Pick<BridgeRequestContext, "depth">> & Omit<BridgeRequestContext, "depth">,
  ): Promise<McpToolResult> {
    const dir =
      typeof args.directory === "string" && args.directory.trim()
        ? args.directory.trim()
        : context.cwd;
    const agents = await this.host.listAgents(dir);
    const available = agents
      .filter((a) => !a.hidden && (a.mode === "subagent" || a.mode === "all"))
      .map((a) => ({
        id: a.id,
        name: a.name,
        mode: a.mode,
        ...(a.description ? { description: a.description } : {}),
        ...(a.model ? { model: `${a.model.providerID}/${a.model.id}` } : {}),
      }));

    if (available.length === 0) {
      return {
        content: [{ type: "text", text: "No visible OpenCode subagents available." }],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ agents: available }, null, 2),
        },
      ],
    };
  }

  private async handleRunSubagent(
    args: Record<string, unknown>,
    context: Required<Pick<BridgeRequestContext, "depth">> & Omit<BridgeRequestContext, "depth">,
    socket: net.Socket,
  ): Promise<McpToolResult> {
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        content: [{ type: "text", text: "Invalid arguments: 'prompt' is required." }],
        isError: true,
      };
    }

    const effectiveDepth = Math.max(
      context.depth,
      this.getSessionDepth(context.parentSessionId),
    );
    if (effectiveDepth >= this.maxDepth) {
      return {
        content: [
          {
            type: "text",
            text: `Refused: OpenCode subagent nesting depth limit (${this.maxDepth}) reached.`,
          },
        ],
        isError: true,
      };
    }

    const targetDir =
      typeof args.directory === "string" && args.directory.trim()
        ? args.directory.trim()
        : context.cwd;
    const requestedAgent =
      typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
    const description =
      typeof args.description === "string" && args.description.trim()
        ? args.description.trim()
        : undefined;
    const resumeSessionId =
      typeof args.session_id === "string" && args.session_id.trim()
        ? args.session_id.trim()
        : undefined;
    const rawModel =
      typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
    const variant =
      typeof args.variant === "string" && args.variant.trim() ? args.variant.trim() : undefined;

    if (requestedAgent) {
      const agents = await this.host.listAgents(targetDir);
      const validIds = agents
        .filter((a) => !a.hidden && (a.mode === "subagent" || a.mode === "all"))
        .map((a) => a.id);
      if (!validIds.includes(requestedAgent)) {
        return {
          content: [
            {
              type: "text",
              text: `Unknown or non-subagent '${requestedAgent}'. Available subagents: ${validIds.join(", ") || "(none)"}`,
            },
          ],
          isError: true,
        };
      }
    }

    let modelRef: { providerID: string; id: string; variant?: string } | undefined;
    if (rawModel) {
      modelRef = parseModelRef(rawModel, variant);
      if (!modelRef) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid model '${rawModel}'. Expected 'providerID/modelID'.`,
            },
          ],
          isError: true,
        };
      }
    }

    const nextDepth = effectiveDepth + 1;
    let childSessionId: string;

    if (resumeSessionId) {
      const existing = await this.host.getSession(resumeSessionId).catch(() => undefined);
      if (!existing) {
        return {
          content: [
            { type: "text", text: `Subagent session '${resumeSessionId}' was not found.` },
          ],
          isError: true,
        };
      }
      childSessionId = existing.id;
    } else {
      const created = await this.host.createSession({
        title: description || `Subagent (${requestedAgent || "default"})`,
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        ...(modelRef ? { model: modelRef } : {}),
        ...(targetDir ? { directory: targetDir } : {}),
        metadata: {
          agyBridgeParentSessionId: context.parentSessionId ?? null,
          agyBridgeDepth: nextDepth,
        },
      });
      childSessionId = created.id;
    }

    this.recordSessionDepth(childSessionId, nextDepth);
    this.onChildSessionCreated?.(childSessionId, {
      parentSessionId: context.parentSessionId,
      depth: nextDepth,
      directory: targetDir,
    });

    if (context.parentSessionId) {
      let children = this.parentChildren.get(context.parentSessionId);
      if (!children) {
        children = new Set();
        this.parentChildren.set(context.parentSessionId, children);
      }
      children.add(childSessionId);
    }

    const abortController = new AbortController();
    let interruptRequested = false;

    const triggerInterrupt = async () => {
      if (interruptRequested) return;
      interruptRequested = true;
      abortController.abort();
      await this.host.interruptSession(childSessionId).catch((err) => {
        log.debug("[opencode-agy-acp] interrupt child session failed:", err);
      });
    };

    const onSocketClose = () => {
      void triggerInterrupt();
    };
    socket.once("close", onSocketClose);
    this.childCancelers.set(childSessionId, triggerInterrupt);

    try {
      if (abortController.signal.aborted) {
        return {
          content: [{ type: "text", text: "Subagent execution cancelled." }],
          isError: true,
        };
      }

      await this.host.promptSession(childSessionId, prompt);

      const abortPromise = new Promise<"aborted">((resolve) => {
        if (abortController.signal.aborted) {
          resolve("aborted");
          return;
        }
        abortController.signal.addEventListener("abort", () => resolve("aborted"), {
          once: true,
        });
      });

      const outcome = await Promise.race([
        this.host.waitSession(childSessionId).then(() => "done" as const),
        abortPromise,
      ]);

      if (outcome === "aborted" || abortController.signal.aborted) {
        await triggerInterrupt();
        return {
          content: [{ type: "text", text: "Subagent execution cancelled." }],
          isError: true,
        };
      }

      const [messages, finalInfo] = await Promise.all([
        this.host.readSessionMessages(childSessionId),
        this.host.getSession(childSessionId).catch(() => undefined),
      ]);
      const extracted = extractLastAssistantText(messages);
      if (!extracted.text) {
        const reason =
          extracted.errorText ||
          (finalInfo?.outcome && finalInfo.outcome !== "succeeded"
            ? `session outcome: ${finalInfo.outcome}`
            : "empty assistant output");
        return {
          content: [
            {
              type: "text",
              text: `session_id: ${childSessionId}\n\n(Subagent finished without text output: ${reason})`,
            },
          ],
          isError: Boolean(extracted.errorText || finalInfo?.outcome === "failed"),
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `session_id: ${childSessionId}\n\n${extracted.text}`,
          },
        ],
        isError: false,
      };
    } finally {
      socket.removeListener("close", onSocketClose);
      this.childCancelers.delete(childSessionId);
      if (context.parentSessionId) {
        const children = this.parentChildren.get(context.parentSessionId);
        children?.delete(childSessionId);
        if (children && children.size === 0) {
          this.parentChildren.delete(context.parentSessionId);
        }
      }
      this.onChildSessionFinished?.(childSessionId);
    }
  }
}
