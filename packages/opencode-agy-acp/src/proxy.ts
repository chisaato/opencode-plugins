import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  createDefaultAccountStore,
  type AgyAccountStore,
  type ResolvedAgyAccount,
} from "./accounts/index.ts";
import { AgySessionPool, type AgyLaunchOverrides } from "./acp/pool.ts";
import type { AgySessionBindingStore } from "./acp/session-map.ts";
import {
  ACCOUNT_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
} from "./constants.ts";
import { log } from "./log.ts";
import { getAgyModels } from "./models.ts";
import {
  buildChatCompletionResponse,
  decodeHeader,
  extractPromptPayload,
  readJsonBody,
  resolveResponseModel,
  toOpenAIUsage,
  writeSseChunk,
  type ChatCompletionRequest,
  type OpenAIUsage,
} from "./openai-codec.ts";

export interface AgyProxyServerOptions {
  command?: string;
  accountStore?: AgyAccountStore;
  bindingStore?: AgySessionBindingStore;
  prepareLaunch?: (account?: ResolvedAgyAccount) => AgyLaunchOverrides;
}

export class AgyProxyServer {
  private server: http.Server | null = null;
  private baseUrl: string | null = null;
  readonly pool: AgySessionPool;
  readonly accountStore: AgyAccountStore;

  constructor(optionsOrCommand: string | AgyProxyServerOptions = {}) {
    if (typeof optionsOrCommand === "string") {
      this.pool = new AgySessionPool(optionsOrCommand);
      this.accountStore = createDefaultAccountStore();
    } else {
      this.pool = new AgySessionPool({
        command: optionsOrCommand.command,
        bindingStore: optionsOrCommand.bindingStore,
        prepareLaunch: optionsOrCommand.prepareLaunch,
      });
      this.accountStore = optionsOrCommand.accountStore ?? createDefaultAccountStore();
    }
  }

  async start(): Promise<string> {
    if (this.server && this.baseUrl) return this.baseUrl;

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo;
    this.server = server;
    // 使用 /__acp/ 前缀让 BillionContext 原生放行，避免把有状态 ACP 代理当成无状态 HTTP 上游拦截
    this.baseUrl = `http://127.0.0.1:${address.port}/__acp/v1`;
    log.debug("[opencode-agy-acp] proxy listening at", this.baseUrl);
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    await this.pool.closeAll();
    const server = this.server;
    this.server = null;
    this.baseUrl = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? "/";
    if (req.method === "GET" && url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: getAgyModels().map((m) => ({
            id: m.id,
            object: "model",
            owned_by: "antigravity",
          })),
        }),
      );
      return;
    }

    if (req.method !== "POST" || !url.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }

    let body: ChatCompletionRequest;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: err instanceof Error ? err.message : "Invalid JSON body" },
        }),
      );
      return;
    }

    const responseModel = resolveResponseModel(body.model);
    const stream = body.stream !== false;
    const sessionID = decodeHeader(req.headers[SESSION_HEADER]);
    const directory = decodeHeader(req.headers[DIRECTORY_HEADER]) ?? process.cwd();
    const kind = decodeHeader(req.headers[KIND_HEADER]) ?? "primary";
    const thoughtLevel = decodeHeader(req.headers[THOUGHT_LEVEL_HEADER]);
    const requestedAccountId = decodeHeader(req.headers[ACCOUNT_HEADER]);
    const isolated = kind !== "primary";

    let account: ResolvedAgyAccount;
    try {
      account = this.accountStore.resolveAccount(requestedAccountId);
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: err instanceof Error ? err.message : "Invalid account" },
        }),
      );
      return;
    }

    const { systemPrompt, userBlocks, priorHistoryText } = extractPromptPayload(body.messages);
    if (userBlocks.length === 0) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "No user message found in request" } }));
      return;
    }

    const completionId = `chatcmpl-agy-${Date.now().toString(36)}`;
    let turnUsage: OpenAIUsage | undefined;
    let accumulatedText = "";
    let clientDisconnected = false;

    if (stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      writeSseChunk(res, completionId, responseModel, { role: "assistant" });
    }

    try {
      await this.pool.runInSession(sessionID, directory, isolated, async (client) => {
        const onClose = () => {
          clientDisconnected = true;
          void client.cancel();
        };
        req.once("close", onClose);
        try {
          const result = await client.prompt(userBlocks, {
            modelId: body.model,
            thoughtLevel,
            systemPrompt,
            priorHistoryText,
            callbacks: {
              onTextChunk: (text) => {
                accumulatedText += text;
                if (stream && !clientDisconnected) {
                  writeSseChunk(res, completionId, responseModel, { content: text });
                }
              },
              onThoughtChunk: (text) => {
                if (stream && !clientDisconnected) {
                  writeSseChunk(res, completionId, responseModel, { reasoning_content: text });
                }
              },
              onToolCall: (id, title, status) => {
                log.debug("[opencode-agy-acp] tool_call", { id, title, status });
              },
            },
          });
          turnUsage = toOpenAIUsage(result.usage);
        } finally {
          req.removeListener("close", onClose);
        }
      }, account);

      if (stream) {
        if (!clientDisconnected) {
          writeSseChunk(res, completionId, responseModel, {}, "stop", turnUsage);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            buildChatCompletionResponse(completionId, responseModel, accumulatedText, turnUsage),
          ),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error("[opencode-agy-acp] prompt failed:", message);
      if (stream) {
        if (!clientDisconnected) {
          res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } else if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message } }));
      }
    }
  }
}
