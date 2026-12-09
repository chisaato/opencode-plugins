import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import type { AgyAccountStore } from "@misakacloud/opencode-agy-acp/accounts";
import { AgyStepsStore } from "@misakacloud/opencode-agy-acp/steps";

const MAX_BODY_BYTES = 64 * 1024;

export interface ServiceOptions {
  store: AgyAccountStore;
  stepsStore?: AgyStepsStore;
  token: string;
}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function respond(response: ServerResponse, status: number, body: object): void {
  response
    .writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    })
    .end(JSON.stringify(body));
}

function isAuthorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(token, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const tooLarge = () => new HttpError(400, "JSON body exceeds 64 KiB");
  if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  if (size === 0) return {};
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
  } catch {
    throw new HttpError(400, "Invalid JSON");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpError(400, "Expected a JSON object");
  }
  return data as Record<string, unknown>;
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  return value.trim();
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.includes("\0")) {
    throw new HttpError(400, `Invalid ${field}`);
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function snapshot(store: AgyAccountStore) {
  const accounts = store.listAccounts();
  const active = accounts.find((item) => item.active);
  return {
    activeAccountId: active?.id ?? "default",
    stateFilePath: store.stateFilePath,
    accounts,
    config: store.getConfig(),
  };
}

function parseEnvPatch(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "Invalid env object");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== "string" || k.includes("\0") || v.includes("\0")) {
      throw new HttpError(400, `Invalid env entry: ${k}`);
    }
    const key = k.trim();
    const val = v.trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function mapStoreError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const message = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(message)) return new HttpError(404, message);
  return new HttpError(400, message);
}

export function createServiceHandler(options: ServiceOptions): RequestListener {
  const { store, token } = options;
  const stepsStore =
    options.stepsStore ??
    new AgyStepsStore({
      resolveStateDir: () => store.stateDir,
    });
  try {
    stepsStore.prune();
  } catch {
    // ignore startup steps GC errors
  }

  return async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/health") {
        respond(response, 200, { ok: true });
        return;
      }

      if (!isAuthorized(request, token)) {
        respond(response, 401, { error: "Unauthorized" });
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/accounts") {
        respond(response, 200, snapshot(store));
        return;
      }

      if (request.method === "GET" && url.pathname === "/api/config") {
        respond(response, 200, store.getConfig());
        return;
      }

      if (request.method === "PATCH" && url.pathname === "/api/config") {
        const body = await readBody(request);
        let storageDir: string | undefined;
        if (body.storageDir !== undefined) {
          if (typeof body.storageDir !== "string" || body.storageDir.includes("\0")) {
            throw new HttpError(400, "Invalid storageDir");
          }
          storageDir = body.storageDir;
        }
        let autoDetectExistingToolHomes: boolean | undefined;
        if (body.autoDetectExistingToolHomes !== undefined) {
          if (typeof body.autoDetectExistingToolHomes !== "boolean") {
            throw new HttpError(400, "Invalid autoDetectExistingToolHomes");
          }
          autoDetectExistingToolHomes = body.autoDetectExistingToolHomes;
        }
        const env = parseEnvPatch(body.env);
        const config = store.updateConfig({
          ...(storageDir !== undefined ? { storageDir } : {}),
          ...(autoDetectExistingToolHomes !== undefined ? { autoDetectExistingToolHomes } : {}),
          ...(env !== undefined ? { env } : {}),
        });
        respond(response, 200, { ...snapshot(store), config });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/accounts") {
        const body = await readBody(request);
        const label = requiredText(body.label, "label");
        const home = optionalText(body.home, "home");
        const created = store.createAccount({ label, ...(home ? { home } : {}) });
        respond(response, 201, { account: created, ...snapshot(store) });
        return;
      }

      if (request.method === "POST" && url.pathname === "/api/accounts/active") {
        const body = await readBody(request);
        const id = requiredText(body.id, "id");
        const active = store.setActiveAccount(id);
        respond(response, 200, { account: active, ...snapshot(store) });
        return;
      }

      const accountMatch = /^\/api\/accounts\/([^/]+)$/.exec(url.pathname);
      if (accountMatch) {
        const id = decodeURIComponent(accountMatch[1]!);
        if (request.method === "PATCH") {
          const body = await readBody(request);
          const label = optionalText(body.label, "label");
          const home = optionalText(body.home, "home");
          const updated = store.updateAccount(id, {
            ...(label !== undefined ? { label } : {}),
            ...(home !== undefined ? { home } : {}),
          });
          respond(response, 200, { account: updated, ...snapshot(store) });
          return;
        }
        if (request.method === "DELETE") {
          const removed = store.removeAccount(id);
          respond(response, 200, { ...removed, ...snapshot(store) });
          return;
        }
      }

      if (request.method === "GET" && url.pathname === "/api/steps") {
        respond(response, 200, {
          sessions: stepsStore.listSessions(),
          stateFilePath: stepsStore.stateFilePath,
        });
        return;
      }

      if (request.method === "DELETE" && url.pathname === "/api/steps") {
        stepsStore.clearAll();
        respond(response, 200, {
          cleared: true,
          sessions: [],
          stateFilePath: stepsStore.stateFilePath,
        });
        return;
      }

      const stepMatch = /^\/api\/steps\/([^/]+)$/.exec(url.pathname);
      if (stepMatch) {
        let sessionId: string;
        try {
          sessionId = decodeURIComponent(stepMatch[1]!);
        } catch {
          throw new HttpError(400, "Invalid sessionId");
        }
        if (request.method === "GET") {
          respond(response, 200, {
            session: stepsStore.getSession(sessionId),
            stateFilePath: stepsStore.stateFilePath,
          });
          return;
        }
        if (request.method === "DELETE") {
          const deleted = stepsStore.deleteSession(sessionId);
          respond(response, 200, {
            deleted,
            sessions: stepsStore.listSessions(),
            stateFilePath: stepsStore.stateFilePath,
          });
          return;
        }
      }

      respond(response, 404, { error: "Not found" });
    } catch (err) {
      const httpErr = mapStoreError(err);
      respond(response, httpErr.status, { error: httpErr.message });
    }
  };
}

export function createServiceServer(options: ServiceOptions) {
  return createServer(createServiceHandler(options));
}
