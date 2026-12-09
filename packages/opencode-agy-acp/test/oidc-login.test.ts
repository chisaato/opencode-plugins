import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgyOidcSessionManager,
  extractAgyOAuthUrl,
  normalizeSubmittedOidcCode,
  startAgyOidcLogin,
  type OidcLoginProcess,
  type OidcSpawnFn,
} from "../src/accounts/oidc-login.ts";
import { AgyAccountStore } from "../src/accounts/store.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

class FakeOidcProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  writtenInput = "";

  constructor() {
    super();
    this.stdin.on("data", (chunk: Buffer | string) => {
      this.writtenInput += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    if (this.exitCode === null && this.signalCode === null) {
      this.signalCode = typeof signal === "string" ? signal : "SIGTERM";
      queueMicrotask(() => {
        this.emit("exit", null, this.signalCode);
      });
    }
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit("exit", code, null);
  }
}

describe("agy OIDC login runner", () => {
  it("extracts OAuth URL across ANSI sequences and rejects invalid code inputs", () => {
    const raw =
      "\x1b[32mOpen this link in a browser:\x1b[0m\n\n  https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz\n\nThen paste:\n";
    expect(extractAgyOAuthUrl(raw)).toBe(
      "https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz",
    );
    expect(normalizeSubmittedOidcCode("  https://antigravity.google/oauth-callback?code=123  ")).toBe(
      "https://antigravity.google/oauth-callback?code=123",
    );
    expect(() => normalizeSubmittedOidcCode("   ")).toThrow();
    expect(() => normalizeSubmittedOidcCode("abc\ndef")).toThrow();
  });

  it("spawns agy acp --login with SSH_CONNECTION, emits URL, and feeds submitted URL to stdin", async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), "agy-oidc-home-"));
    cleanupDirs.push(homeDir);

    let capturedCmd = "";
    let capturedArgs: readonly string[] = [];
    let capturedEnv: NodeJS.ProcessEnv = {};
    const fakeChild = new FakeOidcProcess();

    const spawnFn: OidcSpawnFn = (cmd, args, opts) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedEnv = opts.env;
      queueMicrotask(() => {
        fakeChild.stdout.write(
          "Open this link in a browser to log in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=test&state=st1\n\nThen paste:\n",
        );
      });
      return fakeChild as unknown as OidcLoginProcess;
    };

    const session = await startAgyOidcLogin({
      account: { id: "work", label: "Work", isDefault: false, home: homeDir },
      agyCommand: "agy",
      spawnFn,
      startTimeoutMs: 2_000,
      completeTimeoutMs: 2_000,
    });

    expect(capturedCmd).toBe("agy");
    expect(capturedArgs).toEqual(["acp", "--login"]);
    expect(capturedEnv.HOME).toBe(homeDir);
    expect(capturedEnv.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(session.authUrl).toBe(
      "https://accounts.google.com/o/oauth2/auth?client_id=test&state=st1",
    );

    const submitPromise = session.submitCode(
      "https://antigravity.google/oauth-callback?code=4/abc&state=st1",
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(fakeChild.writtenInput).toBe(
      "https://antigravity.google/oauth-callback?code=4/abc&state=st1\n",
    );
    fakeChild.finish(0);
    await expect(submitPromise).resolves.toBeUndefined();
  });

  it("surfaces error output when agy exits non-zero after submitting code", async () => {
    const homeDir = mkdtempSync(path.join(os.tmpdir(), "agy-oidc-err-"));
    cleanupDirs.push(homeDir);

    const fakeChild = new FakeOidcProcess();
    const session = await startAgyOidcLogin({
      account: { id: "work", label: "Work", isDefault: false, home: homeDir },
      spawnFn: () => {
        queueMicrotask(() => {
          fakeChild.stdout.write(
            "https://accounts.google.com/o/oauth2/auth?client_id=test&state=st2\n",
          );
        });
        return fakeChild as unknown as OidcLoginProcess;
      },
      startTimeoutMs: 2_000,
      completeTimeoutMs: 2_000,
    });

    const submitPromise = session.submitCode("bad-code");
    await new Promise((r) => setTimeout(r, 10));
    fakeChild.stderr.write("oauth2: cannot fetch token: invalid_grant\n");
    fakeChild.finish(1);
    await expect(submitPromise).rejects.toThrow("invalid_grant");
  });

  it("cancels previous session when starting a new OIDC login for the same account", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agy-oidc-mgr-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const work = store.createAccount({ label: "Work" });

    let cancelledFirst = false;
    let count = 0;
    const manager = new AgyOidcSessionManager({
      startLogin: async ({ account }) => {
        count += 1;
        const idx = count;
        return {
          id: `sess-${idx}`,
          accountId: account.id,
          authUrl: `https://accounts.google.com/o/oauth2/auth?attempt=${idx}`,
          submitCode: async () => {},
          cancel: () => {
            if (idx === 1) cancelledFirst = true;
          },
        };
      },
    });

    const first = await manager.start(store, work.id);
    expect(first.sessionId).toBe("sess-1");
    expect(cancelledFirst).toBe(false);

    const second = await manager.start(store, work.id);
    expect(second.sessionId).toBe("sess-2");
    expect(cancelledFirst).toBe(true);

    const done = await manager.complete(store, work.id, second.sessionId, "4/code");
    expect(done.account.id).toBe(work.id);
  });
});
