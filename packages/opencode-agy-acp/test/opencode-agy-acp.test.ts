import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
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
  buildChatCompletionResponse,
  extractPromptPayload,
  resolveResponseModel,
  toAcpContentBlocks,
  toOpenAIUsage,
} from "../src/openai-codec.ts";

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

  it("ignores default or unsupported thought levels", () => {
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
      connection: { setSessionConfigOption },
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

describe("OpenAI codec", () => {
  it("converts text and base64 image parts", () => {
    const blocks = toAcpContentBlocks([
      { type: "text", text: "hello" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
    expect(blocks).toEqual([
      { type: "text", text: "hello" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ]);
  });

  it("extracts system prompt and merges all trailing user messages after last assistant", () => {
    const payload = extractPromptPayload([
      { role: "system", content: "sys-1" },
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "<hindsight_memory>ctx</hindsight_memory>" },
      { role: "user", content: "second" },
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

  it("builds completion response with resolved model name", () => {
    expect(resolveResponseModel(undefined)).toBe("antigravity");
    const res = buildChatCompletionResponse("id-1", resolveResponseModel("gemini-4-neon"), "hi");
    expect(res.model).toBe("gemini-4-neon");
    expect(res.choices[0]?.message.content).toBe("hi");
  });

  it("maps ACP turn usage including cache and thought tokens to OpenAI usage", () => {
    expect(
      toOpenAIUsage({
        inputTokens: 15501,
        outputTokens: 53,
        totalTokens: 15554,
        cachedReadTokens: 12000,
        cachedWriteTokens: 500,
        thoughtTokens: 51,
      }),
    ).toEqual({
      prompt_tokens: 15501,
      completion_tokens: 53,
      total_tokens: 15554,
      prompt_tokens_details: {
        cached_tokens: 12000,
        cache_write_tokens: 500,
      },
      completion_tokens_details: {
        reasoning_tokens: 51,
      },
    });
  });

  it("normalizes non-cached inputTokens < cachedReadTokens and caps multi-step usage by contextUsedTokens", () => {
    expect(
      toOpenAIUsage({
        inputTokens: 2000,
        outputTokens: 100,
        totalTokens: 2100,
        cachedReadTokens: 8000,
      }),
    ).toEqual({
      prompt_tokens: 10000,
      completion_tokens: 100,
      total_tokens: 10100,
      prompt_tokens_details: {
        cached_tokens: 8000,
      },
    });

    const multiStep = toOpenAIUsage({
      inputTokens: 5000,
      outputTokens: 2616,
      totalTokens: 1_384_391,
      cachedReadTokens: 1_376_775,
      thoughtTokens: 3253,
      contextUsedTokens: 140_000,
    });
    expect(multiStep?.prompt_tokens).toBe(140_000);
    expect(multiStep?.completion_tokens).toBe(2616);
    expect(multiStep?.total_tokens).toBe(142_616);
    expect(multiStep?.prompt_tokens_details?.cached_tokens).toBeLessThanOrEqual(140_000);
    expect(multiStep?.prompt_tokens_details?.cached_tokens).toBeGreaterThan(130_000);
  });
});
