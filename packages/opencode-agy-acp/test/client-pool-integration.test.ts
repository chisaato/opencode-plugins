import { methods } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it, vi } from "vitest";
import type { ResolvedAgyAccount } from "../src/accounts/index.ts";
import { AcpTimeoutError, AgyAcpClient } from "../src/acp/client.ts";
import { agyQuotaMemo } from "../src/acp/notices.ts";
import { AgySessionPool } from "../src/acp/pool.ts";
import { QuestionToolBridge } from "../src/acp/question-bridge.ts";
import { AgySessionBindingStore } from "../src/acp/session-map.ts";
import { SessionTracker } from "../src/acp/session-tracker.ts";
import { AgyLanguageModel } from "../src/aisdk/language-model.ts";
import { SESSION_HEADER } from "../src/constants.ts";

function makeAccount(id = "acc-int"): ResolvedAgyAccount {
  return {
    id,
    label: id,
    isDefault: false,
    home: `/tmp/${id}`,
    env: {},
    loginCommand: "agy acp --login",
  };
}

function mockConnection(handlers: {
  loadSession?: (params: never) => Promise<unknown>;
  newSession?: (params: never) => Promise<unknown>;
  forkSession?: (params: never) => Promise<unknown>;
  closeSession?: (params: never) => Promise<unknown>;
  prompt?: (params: never) => Promise<unknown>;
  setSessionConfigOption?: (params: never) => Promise<unknown>;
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
        if (method === methods.agent.session.fork && handlers.forkSession) {
          return handlers.forkSession(arg);
        }
        if (method === methods.agent.session.close && handlers.closeSession) {
          return handlers.closeSession(arg);
        }
        if (method === methods.agent.session.prompt && handlers.prompt) {
          return handlers.prompt(arg);
        }
        if (method === methods.agent.session.setConfigOption && handlers.setSessionConfigOption) {
          return handlers.setSessionConfigOption(arg);
        }
        return undefined;
      }),
      notify: vi.fn(async () => {}),
    },
    close: vi.fn(),
  };
}

describe("ACP client, pool & stateful language-model integration (P0 + P1)", () => {
  it("enables accept-edits mode automatically and counts multi-batch tool loops", async () => {
    const setSessionConfigOption = vi.fn(
      async (params: { sessionId: string; configId: string; value: string }) => ({
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select" as const,
            currentValue: params.configId === "mode" ? params.value : "accept-edits",
            options: [
              { value: "ask", name: "Ask" },
              { value: "accept-edits", name: "Accept Edits" },
            ],
          },
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: params.configId === "model" ? params.value : "gemini-2.5-pro",
            options: [{ value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" }],
          },
        ],
      }),
    );

    const client = new AgyAcpClient("/repo");
    const emit = (u: unknown) =>
      (client as unknown as { handleSessionUpdate: (x: unknown) => void }).handleSessionUpdate(u);

    const promptRpc = vi.fn(async () => {
      // Batch 1: 2 parallel tool calls
      emit({ sessionUpdate: "tool_call", toolCallId: "t1", name: "read_file", status: "in_progress" });
      emit({ sessionUpdate: "tool_call", toolCallId: "t2", name: "read_file", status: "in_progress" });
      emit({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
      emit({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "completed" });
      // Model thinks before Batch 2
      emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } });
      // Batch 2: 1 edit tool call
      emit({ sessionUpdate: "tool_call", toolCallId: "t3", name: "edit_file", status: "in_progress" });
      emit({ sessionUpdate: "tool_call_update", toolCallId: "t3", status: "completed" });
      emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 3000,
          outputTokens: 400,
          totalTokens: 93400,
          cachedReadTokens: 90000,
        },
      };
    });

    Object.assign(client, {
      closed: false,
      child: { exitCode: null },
      initResponse: { agentCapabilities: {} },
      activeSessionId: "sess-accept",
      currentConfigOptions: [
        {
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "ask",
          options: [
            { value: "ask", name: "Ask" },
            { value: "accept-edits", name: "Accept Edits" },
          ],
        },
      ],
      connection: mockConnection({ setSessionConfigOption, prompt: promptRpc }),
    });

    const res = await client.prompt([{ type: "text", text: "fix bug" }], {
      modelId: "gemini-2.5-pro",
      callbacks: {},
    });

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "sess-accept",
      configId: "mode",
      value: "accept-edits",
    });
    expect(res.usage?.toolBatches).toBe(2);
  });

  it("suppresses replayed updates during loadSession and supports native session/fork", async () => {
    const forkedClient = new AgyAcpClient("/repo", {
      persistedSessionId: "persisted-1",
    });
    const emitOnLoaded = (u: unknown) =>
      (forkedClient as unknown as { handleSessionUpdate: (x: unknown) => void }).handleSessionUpdate(u);

    const loadSession = vi.fn(async () => {
      // Simulate historical replay during loadSession — must not pollute latestContextUsed
      emitOnLoaded({ sessionUpdate: "usage_update", used: 777_777 });
      return { configOptions: [] };
    });
    const promptRpc = vi.fn(async () => {
      emitOnLoaded({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      };
    });

    Object.assign(forkedClient, {
      closed: false,
      child: { exitCode: null },
      initResponse: { agentCapabilities: { loadSession: true } },
      connection: mockConnection({ loadSession, prompt: promptRpc, setSessionConfigOption: vi.fn() }),
    });

    const loadedRes = await forkedClient.prompt([{ type: "text", text: "hi" }], { callbacks: {} });
    expect(loadedRes.usage?.contextUsedTokens).toBeUndefined();

    // Native session/fork test (aligned with @agentclientprotocol/sdk/unstable)
    const onCreated = vi.fn();
    const branchClient = new AgyAcpClient("/repo", { onSessionCreated: onCreated });
    const forkSession = vi.fn(async () => ({
      sessionId: "forked-agy-99",
      configOptions: [],
    }));
    const newSession = vi.fn();
    Object.assign(branchClient, {
      closed: false,
      child: { exitCode: null },
      initResponse: {
        agentCapabilities: { sessionCapabilities: { fork: {} } },
      },
      connection: mockConnection({
        forkSession,
        newSession,
        prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
        setSessionConfigOption: vi.fn(),
      }),
    });

    const forkRes = await branchClient.prompt([{ type: "text", text: "branch task" }], {
      forkFromSessionId: "parent-agy-1",
      priorHistoryText: "SHOULD_NOT_BE_INJECTED_WHEN_FORK_SUCCEEDS",
      callbacks: {},
    });
    expect(forkRes.isFreshSession).toBe(false);
    expect(forkRes.isForkedSession).toBe(true);
    expect(forkRes.sessionId).toBe("forked-agy-99");
    expect(forkSession).toHaveBeenCalledWith({
      sessionId: "parent-agy-1",
      cwd: "/repo",
      mcpServers: [],
    });
    expect(newSession).not.toHaveBeenCalled();
    expect(onCreated).toHaveBeenCalledWith("forked-agy-99");
  });

  it("triggers dynamic inactivity watchdog on deadlocked stream and records quota cooldown on soft quota error", async () => {
    const hungClient = new AgyAcpClient("/repo", {
      idleTimeoutMs: 30,
      extendedIdleTimeoutMs: 120,
    });
    const closeSpy = vi.spyOn(hungClient, "close").mockImplementation(async () => {
      Object.assign(hungClient, { closed: true });
    });
    Object.assign(hungClient, {
      closed: false,
      child: { exitCode: null, kill: vi.fn() },
      initResponse: { agentCapabilities: {} },
      activeSessionId: "s-hung",
      connection: mockConnection({
        prompt: vi.fn(() => new Promise<never>(() => {})),
        setSessionConfigOption: vi.fn(),
      }),
    });

    await expect(
      hungClient.prompt([{ type: "text", text: "hang" }], { callbacks: {} }),
    ).rejects.toBeInstanceOf(AcpTimeoutError);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Soft quota exhaustion -> records cooldown in agyQuotaMemo and short-circuits next call
    const account = makeAccount("acc-quota-test");
    agyQuotaMemo.clearAccount(account.id);
    const quotaClient = new AgyAcpClient("/repo", { account });
    const emit = (u: unknown) =>
      (quotaClient as unknown as { handleSessionUpdate: (x: unknown) => void }).handleSessionUpdate(u);
    const quotaPromptRpc = vi.fn(async () => {
      emit({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "⚠ Model quota reached for gemini-4-pro. Quota resets in 1h30m.",
        },
      });
      return { stopReason: "end_turn" };
    });

    Object.assign(quotaClient, {
      closed: false,
      child: { exitCode: null },
      initResponse: { agentCapabilities: {} },
      activeSessionId: "s-quota",
      connection: mockConnection({ prompt: quotaPromptRpc, setSessionConfigOption: vi.fn() }),
    });

    await expect(
      quotaClient.prompt([{ type: "text", text: "run" }], {
        modelId: "gemini-4-pro",
        callbacks: {},
      }),
    ).rejects.toThrow(/quota/i);

    // Second call short-circuits before hitting RPC
    await expect(
      quotaClient.prompt([{ type: "text", text: "run again" }], {
        modelId: "gemini-4-pro",
        callbacks: {},
      }),
    ).rejects.toThrow(/cooldown active/i);
    expect(quotaPromptRpc).toHaveBeenCalledTimes(1);
    agyQuotaMemo.clearAccount(account.id);
  });

  it("reuses warm oneshot client per account and overflows concurrently when busy", async () => {
    let launches = 0;
    const pool = new AgySessionPool({
      prepareLaunch: (_acc, ctx) => {
        if (ctx?.isolated) launches += 1;
        return {};
      },
    });

    const closeSessionRpc = vi.fn(async () => ({}));
    let sessionSeq = 0;

    const attachAliveMock = (client: AgyAcpClient) => {
      if (client.isAlive) return;
      Object.assign(client, {
        closed: false,
        child: { exitCode: null, kill: vi.fn() },
        initResponse: {
          agentCapabilities: { sessionCapabilities: { close: {} } },
        },
        connection: mockConnection({
          newSession: vi.fn(async () => ({
            sessionId: `oneshot-${++sessionSeq}`,
            configOptions: [],
          })),
          closeSession: closeSessionRpc,
          setSessionConfigOption: vi.fn(),
          prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
        }),
      });
    };

    try {
      let firstClient!: AgyAcpClient;
      await pool.runInSession("s1", "/repo-a", true, async (client) => {
        attachAliveMock(client);
        firstClient = client;
        await client.prompt([{ type: "text", text: "generate title 1" }], {
          cwd: "/repo-a",
          callbacks: {},
        });
      });

      await pool.runInSession("s2", "/repo-b", true, async (client) => {
        expect(client).toBe(firstClient);
        await client.prompt([{ type: "text", text: "generate title 2" }], {
          cwd: "/repo-b",
          callbacks: {},
        });
      });

      expect(launches).toBe(1);
      expect(closeSessionRpc).toHaveBeenCalledTimes(2);
    } finally {
      await pool.closeAll();
    }
  });

  it("synchronizes incremental foreign turns and rotates session on compaction without touching disk .db", async () => {
    const kv = new Map<string, string>();
    const bindingStore = new AgySessionBindingStore({
      get: async (k) => kv.get(k),
      set: async (k, v) => {
        kv.set(k, v);
      },
      remove: async (k) => {
        kv.delete(k);
      },
    });
    const sessionTracker = new SessionTracker();
    const sentPrompts: Array<{ sessionId: string; blocks: unknown[] }> = [];
    let sessionCounter = 1;
    let activeSessionId = `agy-sess-${sessionCounter}`;
    let freshNext = true;

    const fakeClient = {
      get currentSessionId() {
        return activeSessionId;
      },
      setElicitationHandler: vi.fn(),
      resetSession: vi.fn(async () => {
        sessionCounter += 1;
        activeSessionId = `agy-sess-${sessionCounter}`;
        freshNext = true;
      }),
      prompt: vi.fn(async (_blocks, opts) => {
        const isFresh = freshNext;
        freshNext = false;
        const built = opts.buildTurnBlocks({ sessionId: activeSessionId, isFreshSession: isFresh });
        sentPrompts.push({ sessionId: activeSessionId, blocks: built });
        opts.callbacks.onTextChunk?.("agy reply");
        return {
          stopReason: "end_turn",
          sessionId: activeSessionId,
          isFreshSession: isFresh,
        };
      }),
      cancel: vi.fn(),
    };

    const model = new AgyLanguageModel("gemini-2.5-pro", {
      pool: {
        runInSession: vi.fn(async (_s, _d, _i, fn) => fn(fakeClient as unknown as AgyAcpClient)),
      } as unknown as AgySessionPool,
      accountStore: {
        resolveAccount: () => makeAccount("default"),
      } as never,
      defaultDirectory: "/repo",
      bindingStore,
      sessionTracker,
      questionBridge: new QuestionToolBridge(),
    });

    // Turn 1: fresh session
    await model.doGenerate({
      headers: { [SESSION_HEADER]: "oc-1" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Hello turn 1" }] }],
    });
    expect(sentPrompts[0]!.sessionId).toBe("agy-sess-1");
    expect(sentPrompts[0]!.blocks).toEqual([{ type: "text", text: "Hello turn 1" }]);

    // Turn 2: foreign model (Claude) handled turn 2, now Turn 3 switches back to AGY
    await model.doGenerate({
      headers: { [SESSION_HEADER]: "oc-1" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "Hello turn 1" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "agy:call-1", toolName: "read_file", input: "{}" },
            { type: "text", text: "agy reply" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Claude, check auth.ts" }] },
        {
          role: "assistant",
          content: [
            { type: "tool-call", toolCallId: "toolu_claude_1", toolName: "Read", input: "{}" },
            { type: "text", text: "Claude found token bug in auth.ts" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Now fix it in AGY" }] },
      ],
    });

    expect(sentPrompts[1]!.sessionId).toBe("agy-sess-1");
    expect(fakeClient.resetSession).not.toHaveBeenCalled();
    // User prompt comes FIRST, followed by incremental resource block containing Claude's turn
    expect(sentPrompts[1]!.blocks[0]).toEqual({ type: "text", text: "Now fix it in AGY" });
    expect(sentPrompts[1]!.blocks[1]).toMatchObject({
      type: "resource",
      resource: {
        uri: "urn:opencode-agy:incremental-history",
      },
    });
    expect(
      (sentPrompts[1]!.blocks[1] as { resource: { text: string } }).resource.text,
    ).toContain("Claude found token bug");
    expect(
      (sentPrompts[1]!.blocks[1] as { resource: { text: string } }).resource.text,
    ).not.toContain("agy reply");

    // Turn 4: OpenCode compacted the history (message count shrunk) -> rotates to agy-sess-2
    await model.doGenerate({
      headers: { [SESSION_HEADER]: "oc-1" },
      prompt: [
        { role: "user", content: [{ type: "text", text: "[Compacted summary of turns 1-3]" }] },
        { role: "assistant", content: [{ type: "text", text: "Understood summary." }] },
        { role: "user", content: [{ type: "text", text: "Continue after compaction" }] },
      ],
    });

    expect(fakeClient.resetSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[2]!.sessionId).toBe("agy-sess-2");
    expect(await bindingStore.get("default", "oc-1", "/repo")).toBe("agy-sess-2");
  });
});
