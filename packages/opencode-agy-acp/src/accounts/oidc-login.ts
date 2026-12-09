import { spawn, type ChildProcessByStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { buildAgyAccountEnv } from "./env.ts";
import type { AgyAccountStore } from "./store.ts";
import type { AgyAccountView } from "./types.ts";

const SSH_LOOPBACK_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
const ANSI_CSI_PATTERN = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const OAUTH_URL_LINE_PATTERN =
  /(https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s\r\n]+)[\r\n]/;
const DEFAULT_START_TIMEOUT_MS = 15_000;
const DEFAULT_COMPLETE_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 64 * 1024;

export type OidcLoginProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export type OidcSpawnFn = (
  command: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
  },
) => OidcLoginProcess;

export interface StartAgyOidcLoginOptions {
  account: Pick<AgyAccountView, "id" | "label" | "isDefault" | "home">;
  env?: NodeJS.ProcessEnv;
  agyCommand?: string;
  startTimeoutMs?: number;
  completeTimeoutMs?: number;
  idleTimeoutMs?: number;
  spawnFn?: OidcSpawnFn;
}

export interface AgyOidcLoginSession {
  id: string;
  accountId: string;
  authUrl: string;
  submitCode: (codeOrUrl: string) => Promise<void>;
  cancel: () => void;
}

export interface StartAgyOidcResult {
  sessionId: string;
  accountId: string;
  authUrl: string;
}

export interface CompleteAgyOidcResult {
  account: AgyAccountView;
}

function appendBounded(current: string, chunk: string): string {
  const next = current + chunk;
  return next.length > MAX_OUTPUT_CHARS ? next.slice(next.length - MAX_OUTPUT_CHARS) : next;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_CSI_PATTERN, "");
}

export function extractAgyOAuthUrl(output: string): string | undefined {
  const cleaned = stripAnsi(output);
  const match = OAUTH_URL_LINE_PATTERN.exec(cleaned);
  return match?.[1];
}

export function normalizeSubmittedOidcCode(input: string): string {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("\r") || trimmed.includes("\n")) {
    throw new Error("请粘贴有效的回调 URL 或 authorization code（不能包含换行或空内容）");
  }
  return trimmed;
}

function formatAgyOidcEnv(
  account: Pick<AgyAccountView, "isDefault" | "home">,
  store?: AgyAccountStore,
  overrideEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (overrideEnv) {
    return {
      ...overrideEnv,
      SSH_CONNECTION: SSH_LOOPBACK_CONNECTION,
    };
  }
  const cfg = store?.getConfig();
  const baseEnv = buildAgyAccountEnv(account, process.env, process.platform, {
    autoDetectExistingToolHomes: cfg?.autoDetectExistingToolHomes,
    customEnv: cfg?.env,
  });
  return {
    ...baseEnv,
    // 强制 agy 进入“输出 Google OIDC URL + stdin 粘贴回调 URL/code”模式
    SSH_CONNECTION: SSH_LOOPBACK_CONNECTION,
  };
}

function killChildProcess(child: OidcLoginProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore kill race
      }
    }
  }, 1_000);
  forceTimer.unref();
}

export async function startAgyOidcLogin(
  options: StartAgyOidcLoginOptions,
): Promise<AgyOidcLoginSession> {
  const { account } = options;
  if (!account.isDefault) {
    mkdirSync(account.home, { recursive: true, mode: 0o700 });
  }

  const agyCommand = options.agyCommand ?? process.env.AGY_BIN?.trim() ?? "agy";
  const spawnFn: OidcSpawnFn =
    options.spawnFn ??
    ((cmd, args, opts) => spawn(cmd, [...args], { env: opts.env, stdio: opts.stdio }));
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const completeTimeoutMs = options.completeTimeoutMs ?? DEFAULT_COMPLETE_TIMEOUT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  const env = formatAgyOidcEnv(account, undefined, options.env);
  const child = spawnFn(agyCommand, ["acp", "--login"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const sessionId = randomUUID();
  let outputBuffer = "";
  let postSubmitBuffer = "";
  let submitted = false;
  let cancelled = false;
  let exited = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let completeRejecter: ((err: Error) => void) | undefined;

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    clearIdleTimer();
    killChildProcess(child);
    if (completeRejecter) {
      const reject = completeRejecter;
      completeRejecter = undefined;
      reject(new Error("OIDC 登录已取消"));
    }
  };

  const authUrl = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      killChildProcess(child);
      reject(err);
    };
    const finishSuccess = (url: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimer);
      resolve(url);
    };

    const startTimer = setTimeout(() => {
      const detail = stripAnsi(outputBuffer).trim();
      finishError(
        new Error(
          detail
            ? `等待 agy 输出 Google OIDC 登录链接超时：${detail}`
            : "等待 agy 输出 Google OIDC 登录链接超时",
        ),
      );
    }, startTimeoutMs);
    startTimer.unref();

    const onChunk = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      outputBuffer = appendBounded(outputBuffer, text);
      if (submitted) {
        postSubmitBuffer = appendBounded(postSubmitBuffer, text);
      }
      if (!settled) {
        const found = extractAgyOAuthUrl(outputBuffer);
        if (found) finishSuccess(found);
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    child.once("error", (err) => {
      exited = true;
      finishError(new Error(`启动 ${agyCommand} acp --login 失败：${err.message}`));
    });

    child.once("exit", (code, signal) => {
      exited = true;
      clearIdleTimer();
      const detail = stripAnsi(outputBuffer).trim();
      if (!settled) {
        finishError(
          new Error(
            detail
              ? `agy acp --login 提前退出 (${code ?? signal ?? "unknown"})：${detail}`
              : `agy acp --login 提前退出 (${code ?? signal ?? "unknown"})`,
          ),
        );
      }
    });
  });

  if (idleTimeoutMs > 0) {
    idleTimer = setTimeout(() => {
      cancel();
    }, idleTimeoutMs);
    idleTimer.unref();
  }

  const submitCode = (codeOrUrl: string): Promise<void> => {
    if (cancelled) {
      return Promise.reject(new Error("OIDC 登录会话已取消，请重新发起"));
    }
    if (submitted) {
      return Promise.reject(new Error("该 OIDC 登录会话已提交过授权码"));
    }
    if (exited || child.exitCode !== null) {
      return Promise.reject(new Error("agy 登录进程已结束，请重新发起 OIDC 登录"));
    }

    let normalized: string;
    try {
      normalized = normalizeSubmittedOidcCode(codeOrUrl);
    } catch (err) {
      return Promise.reject(err);
    }

    submitted = true;
    clearIdleTimer();
    postSubmitBuffer = "";

    return new Promise<void>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(completeTimer);
        completeRejecter = undefined;
      };
      const fail = (err: Error) => {
        if (done) return;
        done = true;
        cleanup();
        reject(err);
      };
      const succeed = () => {
        if (done) return;
        done = true;
        cleanup();
        resolve();
      };

      completeRejecter = fail;

      const onStdinError = (err: Error) => {
        if (!done) {
          killChildProcess(child);
          fail(new Error(`向 agy 写入授权码失败：${err.message}`));
        }
      };
      child.stdin.on("error", onStdinError);

      const completeTimer = setTimeout(() => {
        killChildProcess(child);
        const detail = stripAnsi(postSubmitBuffer).trim();
        fail(
          new Error(
            detail
              ? `等待 agy 完成 OIDC Token 交换超时：${detail}`
              : "等待 agy 完成 OIDC Token 交换超时",
          ),
        );
      }, completeTimeoutMs);
      completeTimer.unref();

      child.once("error", (err) => {
        fail(new Error(`agy 登录进程异常：${err.message}`));
      });

      child.once("exit", (code, signal) => {
        if (code === 0) {
          succeed();
          return;
        }
        const detail = stripAnsi(postSubmitBuffer || outputBuffer).trim();
        fail(
          new Error(
            detail
              ? `agy OIDC 登录失败 (${code ?? signal ?? "unknown"})：${detail}`
              : `agy OIDC 登录失败 (${code ?? signal ?? "unknown"})`,
          ),
        );
      });

      try {
        child.stdin.write(`${normalized}\n`);
        child.stdin.end();
      } catch (err) {
        killChildProcess(child);
        fail(
          new Error(
            `向 agy 写入授权码失败：${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    });
  };

  return {
    id: sessionId,
    accountId: account.id,
    authUrl,
    submitCode,
    cancel,
  };
}

export class AgyOidcSessionManager {
  private readonly sessions = new Map<string, AgyOidcLoginSession>();
  private readonly accountSessionIds = new Map<string, string>();
  private readonly accountStartSeq = new Map<string, number>();
  private readonly starter: (options: StartAgyOidcLoginOptions) => Promise<AgyOidcLoginSession>;

  constructor(options?: {
    startLogin?: (options: StartAgyOidcLoginOptions) => Promise<AgyOidcLoginSession>;
  }) {
    this.starter = options?.startLogin ?? startAgyOidcLogin;
  }

  async start(
    store: AgyAccountStore,
    accountId: string,
    overrides?: Omit<StartAgyOidcLoginOptions, "account" | "env">,
  ): Promise<StartAgyOidcResult> {
    const account = store.listAccounts().find((item) => item.id === accountId);
    if (!account) {
      throw new Error(`Account not found: ${accountId}`);
    }

    const seq = (this.accountStartSeq.get(accountId) ?? 0) + 1;
    this.accountStartSeq.set(accountId, seq);

    const previousId = this.accountSessionIds.get(accountId);
    if (previousId) {
      this.cancel(previousId);
    }

    const session = await this.starter({
      ...overrides,
      account,
      env: formatAgyOidcEnv(account, store),
    });

    if (this.accountStartSeq.get(accountId) !== seq) {
      session.cancel();
      throw new Error("OIDC 登录会话已被新请求替换");
    }

    this.sessions.set(session.id, session);
    this.accountSessionIds.set(accountId, session.id);

    return {
      sessionId: session.id,
      accountId,
      authUrl: session.authUrl,
    };
  }

  async complete(
    store: AgyAccountStore,
    accountId: string,
    sessionId: string,
    codeOrUrl: string,
  ): Promise<CompleteAgyOidcResult> {
    const session = this.sessions.get(sessionId);
    if (!session || session.accountId !== accountId) {
      throw new Error("OIDC 登录会话不存在或已过期，请重新发起");
    }

    try {
      await session.submitCode(codeOrUrl);
    } finally {
      this.sessions.delete(sessionId);
      if (this.accountSessionIds.get(accountId) === sessionId) {
        this.accountSessionIds.delete(accountId);
      }
    }

    const updated = store.listAccounts().find((item) => item.id === accountId);
    if (!updated) {
      throw new Error(`Account not found: ${accountId}`);
    }
    return { account: updated };
  }

  cancel(sessionId?: string, accountId?: string): boolean {
    const targetId = sessionId ?? (accountId ? this.accountSessionIds.get(accountId) : undefined);
    if (!targetId) return false;
    const session = this.sessions.get(targetId);
    if (!session) return false;
    if (accountId && session.accountId !== accountId) return false;

    this.sessions.delete(targetId);
    if (this.accountSessionIds.get(session.accountId) === targetId) {
      this.accountSessionIds.delete(session.accountId);
    }
    session.cancel();
    return true;
  }

  disposeAll(): void {
    for (const session of this.sessions.values()) {
      session.cancel();
    }
    this.sessions.clear();
    this.accountSessionIds.clear();
    this.accountStartSeq.clear();
  }
}
