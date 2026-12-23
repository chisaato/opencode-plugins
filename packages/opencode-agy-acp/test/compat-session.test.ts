import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { methods } from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBillionContextLaunchConfig,
  detectBillionContextProxy,
} from "../src/acp/billion-context.ts";
import { AgyAcpClient } from "../src/acp/client.ts";
import { AgySessionBindingStore } from "../src/acp/session-map.ts";
import { prepareShadowGeminiDir, stripHindsightHooks } from "../src/acp/shadow-gemini.ts";
import { buildAgyProviderModels, DEFAULT_AGY_CONTEXT_LIMIT } from "../src/models.ts";
import { extractAgyPromptFromV3 } from "../src/aisdk/prompt.ts";
import { normalizeAgyUsage } from "../src/usage.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("510K context limit & mid-chat history backfill", () => {
  it("uses conservative 510K context window on provider models", () => {
    expect(DEFAULT_AGY_CONTEXT_LIMIT).toBe(510_000);
    const models = buildAgyProviderModels([
      { id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingOptions: ["low", "high"] },
    ]);
    expect(models[0]?.limit.context).toBe(510_000);
  });

  it("extracts priorHistoryText only when prior assistant turns exist and truncates long history", () => {
    const firstTurn = extractAgyPromptFromV3([
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ]);
    expect(firstTurn.priorHistoryText).toBeUndefined();
    expect(firstTurn.userBlocks).toEqual([{ type: "text", text: "hello" }]);

    const midSwitch = extractAgyPromptFromV3([
      { role: "user", content: [{ type: "text", text: "first question" }] },
      { role: "assistant", content: [{ type: "text", text: "deepseek answer" }] },
      { role: "user", content: [{ type: "text", text: "continue with agy" }] },
    ]);
    expect(midSwitch.priorHistoryText).toContain("<prior_conversation_history>");
    expect(midSwitch.priorHistoryText).toContain("[User]\nfirst question");
    expect(midSwitch.priorHistoryText).toContain("[Assistant]\ndeepseek answer");
    expect(midSwitch.userBlocks).toEqual([{ type: "text", text: "continue with agy" }]);

    const huge = "x".repeat(180_000);
    const truncated = extractAgyPromptFromV3([
      { role: "user", content: [{ type: "text", text: huge }] },
      { role: "assistant", content: [{ type: "text", text: "tail-marker" }] },
      { role: "user", content: [{ type: "text", text: "latest" }] },
    ]);
    expect(truncated.priorHistoryText).toContain("earlier history truncated");
    expect(truncated.priorHistoryText).toContain("tail-marker");
  });
});

function mockConnection(handlers: {
  loadSession?: (params: unknown) => Promise<unknown>;
  newSession?: (params: unknown) => Promise<unknown>;
  prompt?: (params: unknown) => Promise<unknown>;
  setSessionConfigOption?: (params: unknown) => Promise<unknown>;
}) {
  return {
    agent: {
      request: vi.fn(async (method: string, params: unknown) => {
        if (method === methods.agent.session.load && handlers.loadSession) {
          return handlers.loadSession(params);
        }
        if (method === methods.agent.session.new && handlers.newSession) {
          return handlers.newSession(params);
        }
        if (method === methods.agent.session.prompt && handlers.prompt) {
          return handlers.prompt(params);
        }
        if (method === methods.agent.session.setConfigOption && handlers.setSessionConfigOption) {
          return handlers.setSessionConfigOption(params);
        }
        return undefined;
      }),
      notify: vi.fn(async () => {}),
    },
    close: vi.fn(),
  };
}

describe("AgySessionBindingStore & AgyAcpClient loadSession", () => {
  it("persists and loads session mappings safely", async () => {
    const map = new Map<string, string>();
    const store = new AgySessionBindingStore({
      get: async (k) => map.get(k),
      set: async (k, v) => {
        map.set(k, v);
      },
      remove: async (k) => {
        map.delete(k);
      },
    });

    await store.set("acct-1", "oc-sess-1", "/repo", "agy-uuid-123");
    expect(await store.get("acct-1", "oc-sess-1", "/repo")).toBe("agy-uuid-123");
    expect(await store.get("acct-2", "oc-sess-1", "/repo")).toBeUndefined();

    await store.remove("acct-1", "oc-sess-1", "/repo");
    expect(await store.get("acct-1", "oc-sess-1", "/repo")).toBeUndefined();
  });

  it("resumes via loadSession without re-injecting priorHistoryText", async () => {
    const loadSession = vi.fn(async () => ({ configOptions: [] }));
    const newSession = vi.fn(async () => ({ sessionId: "new-sess", configOptions: [] }));
    const prompt = vi.fn(async () => ({ stopReason: "end_turn" }));

    const client = new AgyAcpClient("/tmp", { persistedSessionId: "saved-agy-id" });
    Object.assign(client, {
      closed: false,
      child: { exitCode: null },
      initResponse: { agentCapabilities: { loadSession: true } },
      connection: mockConnection({ loadSession, newSession, prompt, setSessionConfigOption: vi.fn() }),
    });

    await client.prompt([{ type: "text", text: "next question" }], {
      priorHistoryText: "<prior_conversation_history>...</prior_conversation_history>",
      callbacks: {},
    });

    expect(loadSession).toHaveBeenCalledWith({
      sessionId: "saved-agy-id",
      cwd: "/tmp",
      mcpServers: [],
    });
    expect(newSession).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledWith({
      sessionId: "saved-agy-id",
      prompt: [{ type: "text", text: "next question" }],
    });
  });

  it("falls back to newSession when loadSession fails, persists new ID, and injects priorHistoryText once", async () => {
    const onSessionCreated = vi.fn();
    const loadSession = vi.fn(async () => {
      throw new Error("session expired");
    });
    const newSession = vi.fn(async () => ({ sessionId: "fresh-agy-id", configOptions: [] }));
    const prompt = vi.fn(async () => ({ stopReason: "end_turn" }));

    const client = new AgyAcpClient("/tmp", {
      persistedSessionId: "stale-agy-id",
      onSessionCreated,
    });
    Object.assign(client, {
      closed: false,
      child: { exitCode: null },
      initResponse: { agentCapabilities: { loadSession: true } },
      connection: mockConnection({ loadSession, newSession, prompt, setSessionConfigOption: vi.fn() }),
    });

    await client.prompt([{ type: "text", text: "turn 1" }], {
      priorHistoryText: "<prior_conversation_history>old</prior_conversation_history>",
      callbacks: {},
    });
    await client.prompt([{ type: "text", text: "turn 2" }], {
      priorHistoryText: "<prior_conversation_history>old</prior_conversation_history>",
      callbacks: {},
    });

    expect(onSessionCreated).toHaveBeenCalledWith("fresh-agy-id");
    expect(prompt).toHaveBeenNthCalledWith(1, {
      sessionId: "fresh-agy-id",
      prompt: [
        { type: "text", text: "<prior_conversation_history>old</prior_conversation_history>" },
        { type: "text", text: "turn 1" },
      ],
    });
    expect(prompt).toHaveBeenNthCalledWith(2, {
      sessionId: "fresh-agy-id",
      prompt: [{ type: "text", text: "turn 2" }],
    });
  });

  it("captures usage_update.used into turn usage.contextUsedTokens", async () => {
    const client = new AgyAcpClient("/tmp");
    const prompt = vi.fn(async () => {
      (client as unknown as { handleSessionUpdate: (u: unknown) => void }).handleSessionUpdate({
        sessionUpdate: "usage_update",
        used: 95234,
        size: 1048576,
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          totalTokens: 1500,
          cachedReadTokens: 450000,
        },
      };
    });

    Object.assign(client, {
      closed: false,
      child: { exitCode: null },
      activeSessionId: "sess-u",
      initResponse: { agentCapabilities: { loadSession: true } },
      connection: mockConnection({ prompt, setSessionConfigOption: vi.fn() }),
    });

    const result = await client.prompt([{ type: "text", text: "hi" }], { callbacks: {} });
    expect(result.usage?.contextUsedTokens).toBe(95234);

    // 验证当 rawInput >= cachedRead 且 totalTokens = input + cachedRead + output 时也能正确按非缓存输入识别并收敛
    const normalized = normalizeAgyUsage({
      inputTokens: 24099,
      cachedReadTokens: 18695,
      outputTokens: 568,
      thoughtTokens: 263,
      totalTokens: 43362,
      contextUsedTokens: 22107,
    });
    expect(normalized?.promptTokens).toBe(22107);
    expect(normalized?.outputTokens).toBe(568);
  });
});

describe("conditional BillionContext integration", () => {
  it("enables CLOUD_CODE_URL / --cloud_code_endpoint only when real HTTP BC proxy is present", () => {
    expect(detectBillionContextProxy({})).toBeUndefined();
    expect(
      detectBillionContextProxy({ BILLION_CONTEXT_PROXY: "http://billion-context.inline" }),
    ).toBeUndefined();
    expect(
      detectBillionContextProxy({ BILLION_CONTEXT_PROXY: "http://127.0.0.1:41234" }, false),
    ).toBeUndefined();

    const cfg = buildBillionContextLaunchConfig(
      {},
      { processEnv: { BILLION_CONTEXT_PROXY: "http://127.0.0.1:41234" } },
    );
    expect(cfg.extraArgs).toEqual([
      "--cloud_code_endpoint",
      "http://127.0.0.1:41234/bili/https://daily-cloudcode-pa.googleapis.com",
    ]);
    expect(cfg.extraEnv).toEqual({
      CLOUD_CODE_URL: "http://127.0.0.1:41234/bili/https://daily-cloudcode-pa.googleapis.com",
    });

    expect(
      buildBillionContextLaunchConfig(
        {},
        { processEnv: { BILLION_CONTEXT_PROXY: "http://billion-context.inline" } },
      ),
    ).toEqual({});
  });
});

describe("shadow .gemini dir for Hindsight deduplication", () => {
  it("strips only hindsight hooks into a shadow dir without touching source ~/.gemini", () => {
    const home = makeTempDir("agy-shadow-home-");
    const shadowRoot = makeTempDir("agy-shadow-out-");
    const geminiConfig = path.join(home, ".gemini", "config");
    const agyCliDir = path.join(home, ".gemini", "antigravity-cli");
    mkdirSync(geminiConfig, { recursive: true });
    mkdirSync(agyCliDir, { recursive: true });
    writeFileSync(path.join(agyCliDir, "antigravity-oauth-token"), '{"token":{"access_token":"t"}}');
    writeFileSync(path.join(geminiConfig, "mcp_config.json"), '{"mcpServers":{}}');

    const originalHooks = {
      "coding-agents": {
        PreInvocation: [
          { command: "node /home/user/.hindsight/coding-agents/dist/antigravity-hook.js" },
          { command: "echo keep-me" },
        ],
        Stop: [{ command: "node /home/user/.hindsight/coding-agents/dist/antigravity-stop-hook.js" }],
      },
    };
    const hooksPath = path.join(geminiConfig, "hooks.json");
    writeFileSync(hooksPath, JSON.stringify(originalHooks, null, 2));

    const shadowDir = prepareShadowGeminiDir(home, { shadowRoot });
    expect(shadowDir).toBeDefined();
    expect(existsSync(path.join(shadowDir!, "antigravity-cli", "antigravity-oauth-token"))).toBe(
      true,
    );
    expect(lstatSync(path.join(shadowDir!, "config", "mcp_config.json")).isSymbolicLink()).toBe(true);

    const shadowHooks = JSON.parse(
      readFileSync(path.join(shadowDir!, "config", "hooks.json"), "utf8"),
    ) as { "coding-agents": { PreInvocation: Array<{ command: string }>; Stop?: unknown } };
    expect(shadowHooks["coding-agents"].PreInvocation).toEqual([{ command: "echo keep-me" }]);
    expect(shadowHooks["coding-agents"].Stop).toBeUndefined();

    // 确认原 hooks.json 未被任何修改
    expect(JSON.parse(readFileSync(hooksPath, "utf8"))).toEqual(originalHooks);

    // 未含 hindsight 或关闭选项时返回 undefined
    expect(prepareShadowGeminiDir(home, { shadowRoot, enabled: false })).toBeUndefined();
    const cleanHome = makeTempDir("agy-clean-home-");
    expect(prepareShadowGeminiDir(cleanHome, { shadowRoot })).toBeUndefined();
    expect(stripHindsightHooks({ empty: [{ command: "echo ok" }] }).changed).toBe(false);
  });
});
