import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { methods } from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgyAccountStore } from "../src/accounts/index.ts";
import { AgyAcpClient } from "../src/acp/client.ts";
import { AgySessionPool } from "../src/acp/pool.ts";
import { extractExecutorError, normalizeThoughtLevel } from "../src/acp/protocol.ts";
import { executeAccountCommandArgs } from "../src/command.ts";
import { RELAYED_SUBAGENT_TOOL_CALL_RE } from "../src/constants.ts";
import {
  describeSignInContext,
  isVersionAtLeast,
  parseSemverTriplet,
} from "../src/detect.ts";
import { isDebugEnabled, setDebugOverride } from "../src/log.ts";
import {
  extractAgyPromptFromV3,
  stripUnavailableCodeModeSection,
} from "../src/aisdk/prompt.ts";
import { normalizeAgyUsage } from "../src/usage.ts";

function mockConnection(handlers: {
  loadSession?: (params: never) => Promise<unknown>;
  newSession?: (params: never) => Promise<unknown>;
  prompt?: (params: never) => Promise<unknown>;
  setSessionConfigOption?: (params: never) => Promise<unknown>;
  cancel?: (params: never) => Promise<void>;
}) {
  return {
    agent: {
      request: vi.fn(async (method: string, params: unknown) => {
        const arg = params as never;
        if (method === methods.agent.session.load && handlers.loadSession) {
          return handlers.loadSession(arg);
        }
        if (method === methods.agent.session.new && handlers.newSession) {
          return handlers.newSession(arg);
        }
        if (method === methods.agent.session.prompt && handlers.prompt) {
          return handlers.prompt(arg);
        }
        if (method === methods.agent.session.setConfigOption && handlers.setSessionConfigOption) {
          return handlers.setSessionConfigOption(arg);
        }
        return undefined;
      }),
      notify: vi.fn(async (method: string, params: unknown) => {
        if (method === methods.agent.session.cancel && handlers.cancel) {
          return handlers.cancel(params as never);
        }
      }),
    },
    close: vi.fn(),
  };
}

describe("detect helpers", () => {
  it("parses and compares semver triplets", () => {
    expect(parseSemverTriplet("agy 1.5.25 (abc)")).toEqual([1, 5, 25]);
    expect(isVersionAtLeast([1, 5, 25], [1, 5, 1])).toBe(true);
    expect(isVersionAtLeast([1, 5, 0], [1, 5, 1])).toBe(false);
  });

  it("detects SSH vs local keyring context", () => {
    expect(describeSignInContext({ SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22" }).sshSession).toBe(
      true,
    );
    expect(describeSignInContext({}).sshSession).toBe(false);
  });
});

describe("debug override", () => {
  afterEach(() => {
    setDebugOverride(undefined);
    delete process.env.OPENCODE_AGY_DEBUG;
  });

  it("respects explicit boolean override over env", () => {
    process.env.OPENCODE_AGY_DEBUG = "0";
    setDebugOverride(true);
    expect(isDebugEnabled()).toBe(true);

    setDebugOverride(false);
    process.env.OPENCODE_AGY_DEBUG = "1";
    expect(isDebugEnabled()).toBe(false);

    setDebugOverride(undefined);
    expect(isDebugEnabled()).toBe(true);
  });
});

describe("ACP protocol & client", () => {
  it("extracts trailing and standalone executor errors", () => {
    expect(extractExecutorError("partial reply\n⚠ agent executor error: quota exceeded\n")).toBe(
      "agent executor error: quota exceeded",
    );
    expect(extractExecutorError("⚠ failed to construct executor: missing auth")).toBe(
      "failed to construct executor: missing auth",
    );
    expect(extractExecutorError("normal assistant reply")).toBeUndefined();
  });

  it("matches relayed subagent tool call IDs", () => {
    expect(
      RELAYED_SUBAGENT_TOOL_CALL_RE.test("123e4567-e89b-12d3-a456-426614174000:call_1"),
    ).toBe(true);
    expect(RELAYED_SUBAGENT_TOOL_CALL_RE.test("call_123")).toBe(false);
  });

  it("ignores default or unsupported thought levels and clamps ordered levels", () => {
    expect(normalizeThoughtLevel("default")).toBeUndefined();
    expect(normalizeThoughtLevel(undefined)).toBeUndefined();
    expect(normalizeThoughtLevel("high")).toBe("high");
    expect(
      normalizeThoughtLevel("xhigh", [
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]),
    ).toBe("high");
    expect(
      normalizeThoughtLevel("custom_unsupported", [
        {
          id: "thought_level",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ]),
    ).toBeUndefined();
  });

  it("resets thought_level back to default when switching from high to default", async () => {
    const client = new AgyAcpClient("/tmp");
    const setSessionConfigOption = vi.fn(
      async (params: { sessionId: string; configId: string; value: string }) => ({
        configOptions: [
          {
            id: "custom_thought_id",
            name: "Thinking",
            category: "thought_level",
            type: "select" as const,
            currentValue: params.value,
            options: [
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      }),
    );

    Object.assign(client, {
      closed: false,
      child: { exitCode: null },
      connection: mockConnection({ setSessionConfigOption }),
      activeSessionId: "sess-1",
      currentModel: "gemini-4-hydrogen",
      currentThoughtLevel: "medium",
      defaultThoughtLevel: "medium",
      currentConfigOptions: [
        {
          id: "custom_model_id",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-hydrogen",
          options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
        },
        {
          id: "custom_thought_id",
          name: "Thinking",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
    });

    await client.configureModel("gemini-4-hydrogen", "high");
    await client.configureModel("gemini-4-hydrogen", "default");

    expect(setSessionConfigOption).toHaveBeenNthCalledWith(1, {
      sessionId: "sess-1",
      configId: "custom_thought_id",
      value: "high",
    });
    expect(setSessionConfigOption).toHaveBeenNthCalledWith(2, {
      sessionId: "sess-1",
      configId: "custom_thought_id",
      value: "medium",
    });
  });
});

describe("V3 prompt & usage normalization", () => {
  it("converts text and base64 image parts", () => {
    const blocks = extractAgyPromptFromV3([
      {
        role: "user",
        content: [
          { type: "text", text: "hello" },
          { type: "file", mediaType: "image/png", data: "data:image/png;base64,AAAA" },
        ],
      },
    ]);
    expect(blocks.userBlocks).toEqual([
      { type: "text", text: "hello" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
  });

  it("extracts system prompt and merges all trailing user messages after last assistant", () => {
    const payload = extractAgyPromptFromV3([
      { role: "system", content: "sys-1" },
      { role: "user", content: [{ type: "text", text: "first" }] },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      { role: "user", content: [{ type: "text", text: "<hindsight_memory>ctx</hindsight_memory>" }] },
      { role: "user", content: [{ type: "text", text: "second" }] },
    ]);
    expect(payload.systemPrompt).toBe("sys-1");
    expect(payload.userBlocks).toEqual([
      { type: "text", text: "<hindsight_memory>ctx</hindsight_memory>" },
      { type: "text", text: "second" },
    ]);
  });

  it("isolates pooled sessions by account ID", async () => {
    const pool = new AgySessionPool();
    const seenAccounts: Array<string | undefined> = [];

    await pool.runInSession(
      "sess-shared",
      "/tmp/project",
      false,
      async (client) => {
        const acct = (client as unknown as { account?: { id: string } }).account;
        seenAccounts.push(acct?.id);
      },
      {
        id: "acct-a",
        label: "A",
        isDefault: false,
        home: "/tmp/a",
        env: {},
        loginCommand: "agy acp --login",
      },
    );

    await pool.runInSession(
      "sess-shared",
      "/tmp/project",
      false,
      async (client) => {
        const acct = (client as unknown as { account?: { id: string } }).account;
        seenAccounts.push(acct?.id);
      },
      {
        id: "acct-b",
        label: "B",
        isDefault: false,
        home: "/tmp/b",
        env: {},
        loginCommand: "agy acp --login",
      },
    );

    expect(seenAccounts).toEqual(["acct-a", "acct-b"]);
    await pool.closeAll();
  });

  it("handles /agy-account command subcommands", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agy-cmd-"));
    try {
      const store = new AgyAccountStore({ stateDir: dir, baseEnv: { HOME: dir } });
      const added = executeAccountCommandArgs("add Work", store);
      expect(added.text).toContain("Work");
      expect(added.text).toContain("agy acp --login");

      const used = executeAccountCommandArgs("use Work", store);
      expect(used.changedActiveId).toBeTruthy();
      expect(used.text).toContain("Work");

      const listed = executeAccountCommandArgs("list", store);
      expect(listed.text).toContain("* Work");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps ACP turn usage including cache and thought tokens", () => {
    expect(
      normalizeAgyUsage({
        inputTokens: 15501,
        outputTokens: 53,
        totalTokens: 15554,
        cachedReadTokens: 12000,
        cachedWriteTokens: 500,
        thoughtTokens: 51,
      }),
    ).toEqual({
      promptTokens: 15501,
      nonCachedInputTokens: 3001,
      cachedReadTokens: 12000,
      cachedWriteTokens: 500,
      outputTokens: 53,
      visibleOutputTokens: 2,
      reasoningTokens: 51,
    });
  });

  it("normalizes non-cached inputTokens < cachedReadTokens and caps multi-step usage by contextUsedTokens", () => {
    expect(
      normalizeAgyUsage({
        inputTokens: 2000,
        outputTokens: 100,
        totalTokens: 2100,
        cachedReadTokens: 8000,
      }),
    ).toEqual({
      promptTokens: 10000,
      nonCachedInputTokens: 2000,
      cachedReadTokens: 8000,
      cachedWriteTokens: 0,
      outputTokens: 100,
      visibleOutputTokens: 100,
      reasoningTokens: 0,
    });

    const multiStep = normalizeAgyUsage({
      inputTokens: 5000,
      outputTokens: 2616,
      totalTokens: 1_384_391,
      cachedReadTokens: 1_376_775,
      thoughtTokens: 3253,
      contextUsedTokens: 140_000,
    });
    expect(multiStep?.promptTokens).toBe(140_000);
    expect(multiStep?.outputTokens).toBe(2616);
    expect(multiStep?.cachedReadTokens).toBeLessThanOrEqual(140_000);
    expect(multiStep?.cachedReadTokens).toBeGreaterThan(130_000);
  });
});

describe("Code Mode prompt stripping", () => {
  it("strips #/##/### Code Mode sections containing execute instructions and preserves prose", () => {
    const input = [
      "# System",
      "You can mention Code Mode in prose without losing this line.",
      "",
      "## Code Mode",
      "Call `execute` to run tools.",
      "### Available Helpers",
      "- foo.bar()",
      "",
      "## Other Tools",
      "Keep this section.",
    ].join("\n");

    const once = stripUnavailableCodeModeSection(input);
    expect(once).toBe([
      "# System",
      "You can mention Code Mode in prose without losing this line.",
      "",
      "## Other Tools",
      "Keep this section.",
    ].join("\n"));
    expect(stripUnavailableCodeModeSection(once)).toBe(once);
  });

  it("keeps Code Mode headings that do not describe execute", () => {
    const input = "## Code Mode\nGeneral notes without calling the tool.";
    expect(stripUnavailableCodeModeSection(input)).toBe(input);
  });

  it("skips system messages that become blank after stripping in extractAgyPromptFromV3", () => {
    const res = extractAgyPromptFromV3([
      {
        role: "system",
        content: "### Code Mode\nUse `execute(code)` to invoke tools.",
      },
      {
        role: "system",
        content: "Keep me.",
      },
      {
        role: "user",
        content: [{ type: "text", text: "hi" }],
      },
    ]);
    expect(res.systemPrompt).toBe("Keep me.");
  });
});

describe("ACP client & pool resilience", () => {
  it("falls back to newSession when loadSession times out", async () => {
    const client = new AgyAcpClient("/tmp", { sessionTimeoutMs: 25 });
    const newSession = vi.fn(async () => ({ sessionId: "fresh-sess", configOptions: [] }));
    const loadSession = vi.fn(() => new Promise(() => {}));
    const init = { agentCapabilities: { loadSession: true } };
    const connection = mockConnection({ loadSession, newSession });

    Object.assign(client, {
      closed: false,
      child: { exitCode: null, kill: vi.fn() },
      initResponse: init,
      connection,
      persistedSessionId: "stale-sess",
      start: vi.fn(async () => {
        Object.assign(client, {
          closed: false,
          child: { exitCode: null, kill: vi.fn() },
          initResponse: init,
          connection,
        });
        return init;
      }),
    });

    const res = await client.ensureSession();
    expect(res).toEqual({ sessionId: "fresh-sess", isFreshSession: true });
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(newSession).toHaveBeenCalledTimes(1);
  });

  it("cancels and force-closes hung prompt after abort grace period", async () => {
    const client = new AgyAcpClient("/tmp", { cancelGraceMs: 25 });
    const cancel = vi.fn(async () => {});
    const promptRpc = vi.fn(() => new Promise<never>(() => {}));

    Object.assign(client, {
      closed: false,
      child: { exitCode: null, kill: vi.fn() },
      initResponse: { agentCapabilities: {} },
      activeSessionId: "sess-1",
      connection: mockConnection({ cancel, prompt: promptRpc }),
    });

    const closeSpy = vi.spyOn(client, "close").mockImplementation(async () => {
      Object.assign(client, { closed: true });
    });

    const abort = new AbortController();
    const pending = client.prompt([{ type: "text", text: "hello" }], {
      callbacks: {},
      abortSignal: abort.signal,
    });

    await vi.waitFor(() => expect(promptRpc).toHaveBeenCalledTimes(1));
    abort.abort(new Error("user cancelled"));

    await expect(pending).rejects.toThrow("user cancelled");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("closes active ephemeral clients and runs cleanup on pool.closeAll()", async () => {
    const cleanup = vi.fn();
    const pool = new AgySessionPool({
      prepareLaunch: () => ({ cleanup }),
    });

    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });

    let capturedCloseSpy: ReturnType<typeof vi.spyOn> | undefined;
    const runPromise = pool.runInSession(undefined, "/repo", true, async (client) => {
      capturedCloseSpy = vi.spyOn(client, "close").mockResolvedValue();
      startedResolve();
      await release;
      return "done";
    });

    await started;
    await pool.closeAll();

    expect(capturedCloseSpy).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);

    releaseResolve();
    await expect(runPromise).resolves.toBe("done");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
