import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgySessionPool } from "../src/acp/pool.ts";
import { AgySessionBindingStore } from "../src/acp/session-map.ts";
import { SessionTracker } from "../src/acp/session-tracker.ts";
import {
  mergeMcpConfig,
  prepareShadowGeminiDir,
  removeShadowGeminiDir,
} from "../src/acp/shadow-gemini.ts";
import {
  extractLastAssistantText,
  SubagentMcpBridge,
  type BridgeAgentInfo,
  type BridgeHost,
} from "../src/mcp/index.ts";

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

class JsonRpcLineClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private readonly waiters = new Map<
    string | number,
    { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id as string | number | undefined;
        if (id !== undefined) {
          const waiter = this.waiters.get(id);
          if (waiter) {
            this.waiters.delete(id);
            waiter.resolve(msg);
          }
        }
      }
    });
    child.on("exit", (code) => {
      for (const [, waiter] of this.waiters) {
        waiter.reject(new Error(`stdio-server exited (${code})`));
      }
      this.waiters.clear();
    });
  }

  request(
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`,
      );
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`,
    );
  }
}

describe("shadow-gemini MCP injection & isolation", () => {
  it("merges MCP servers into shadow mcp_config.json without mutating source ~/.gemini", () => {
    const fakeHome = makeTempDir("agy-home-");
    const shadowRoot = makeTempDir("agy-shadow-root-");
    const sourceConfigDir = path.join(fakeHome, ".gemini", "config");
    mkdirSync(sourceConfigDir, { recursive: true });

    const originalMcp = {
      mcpServers: {
        "chrome-devtools": { command: "npx", args: ["chrome-devtools-mcp"] },
      },
      extraSetting: true,
    };
    const originalMcpJson = `${JSON.stringify(originalMcp, null, 2)}\n`;
    writeFileSync(path.join(sourceConfigDir, "mcp_config.json"), originalMcpJson, "utf8");
    writeFileSync(
      path.join(sourceConfigDir, "hooks.json"),
      JSON.stringify({
        PreInvocation: [{ command: "node /tmp/hindsight/hook.js" }],
        Stop: [{ command: "echo keep-me" }],
      }),
      "utf8",
    );
    writeFileSync(path.join(fakeHome, ".gemini", "GEMINI.md"), "# User instructions\n", "utf8");

    const shadowDir = prepareShadowGeminiDir(fakeHome, {
      shadowRoot,
      enabled: true,
      mcpServers: {
        "opencode-subagent": {
          command: "node",
          args: ["/tmp/stdio-server.mjs"],
          env: { OPENCODE_AGY_MCP_PORT: "12345" },
        },
      },
      scopeKey: "ses-1:/repo:0",
    });

    expect(shadowDir).toBeDefined();
    if (!shadowDir) return;

    // 真实 ~/.gemini/config/mcp_config.json 保持原封不动
    expect(readFileSync(path.join(sourceConfigDir, "mcp_config.json"), "utf8")).toBe(
      originalMcpJson,
    );

    // 影子 mcp_config.json 同时保留原有 server 与新注入的桥接 server
    const mergedMcp = JSON.parse(
      readFileSync(path.join(shadowDir, "config", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown>; extraSetting?: boolean };
    expect(mergedMcp.extraSetting).toBe(true);
    expect(mergedMcp.mcpServers["chrome-devtools"]).toBeDefined();
    expect(mergedMcp.mcpServers["opencode-subagent"]).toMatchObject({
      command: "node",
      args: ["/tmp/stdio-server.mjs"],
    });

    // Hindsight hook 同步被剥离，GEMINI.md 通过软链接保留
    const shadowHooks = JSON.parse(
      readFileSync(path.join(shadowDir, "config", "hooks.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(shadowHooks.PreInvocation).toBeUndefined();
    expect(shadowHooks.Stop).toEqual([{ command: "echo keep-me" }]);
    expect(lstatSync(path.join(shadowDir, "GEMINI.md")).isSymbolicLink()).toBe(true);

    // 不同 scopeKey 互相隔离且可独立删除清理
    const otherShadow = prepareShadowGeminiDir(fakeHome, {
      shadowRoot,
      mcpServers: { "opencode-subagent": { command: "node" } },
      scopeKey: "ses-2:/repo:0",
    });
    expect(otherShadow).toBeDefined();
    expect(otherShadow).not.toBe(shadowDir);

    removeShadowGeminiDir(shadowDir);
    expect(existsSync(shadowDir)).toBe(false);
    expect(existsSync(otherShadow!)).toBe(true);
  });

  it("creates shadow mcp_config.json even when ~/.gemini does not exist yet", () => {
    const emptyHome = makeTempDir("agy-empty-home-");
    const shadowRoot = makeTempDir("agy-shadow-empty-");
    const shadowDir = prepareShadowGeminiDir(emptyHome, {
      shadowRoot,
      mcpServers: {
        "opencode-subagent": { command: "node", args: ["bridge.mjs"] },
      },
    });
    expect(shadowDir).toBeDefined();
    if (!shadowDir) return;
    const cfg = JSON.parse(
      readFileSync(path.join(shadowDir, "config", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(cfg.mcpServers["opencode-subagent"]).toBeDefined();
    expect(existsSync(path.join(emptyHome, ".gemini"))).toBe(false);

    expect(mergeMcpConfig(null, { a: { command: "x" } })).toEqual({
      mcpServers: { a: { command: "x" } },
    });
  });
});

describe("SubagentMcpBridge + stdio-server.mjs end-to-end", () => {
  const bridges: SubagentMcpBridge[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];

  afterEach(async () => {
    while (children.length > 0) {
      const ch = children.pop();
      ch?.kill("SIGTERM");
    }
    while (bridges.length > 0) {
      const b = bridges.pop();
      if (b) await b.close();
    }
  });

  function createMockHost(overrides: Partial<BridgeHost> = {}): {
    host: BridgeHost;
    interrupted: string[];
    createdInputs: Array<Record<string, unknown>>;
    prompted: Array<{ sessionID: string; text: string }>;
  } {
    const interrupted: string[] = [];
    const createdInputs: Array<Record<string, unknown>> = [];
    const prompted: Array<{ sessionID: string; text: string }> = [];
    const agents: BridgeAgentInfo[] = [
      { id: "explore", name: "Explore", mode: "subagent", hidden: false, description: "Read codebase" },
      {
        id: "coder",
        name: "Coder",
        mode: "all",
        hidden: false,
        model: { providerID: "deepseek", id: "deepseek-chat" },
      },
      { id: "hidden-helper", name: "Hidden", mode: "subagent", hidden: true },
      { id: "primary-only", name: "Primary", mode: "primary", hidden: false },
    ];

    const host: BridgeHost = {
      listAgents: async () => agents,
      createSession: async (input) => {
        createdInputs.push(input as Record<string, unknown>);
        return { id: `child-${createdInputs.length}` };
      },
      getSession: async (sessionID) => ({ id: sessionID, outcome: "succeeded" }),
      promptSession: async (sessionID, text) => {
        prompted.push({ sessionID, text });
      },
      waitSession: async () => {},
      interruptSession: async (sessionID) => {
        interrupted.push(sessionID);
      },
      readSessionMessages: async () => [
        { type: "user", content: [{ type: "text", text: "hi" }] },
        {
          type: "assistant",
          content: [
            { type: "reasoning", text: "thinking" },
            { type: "text", text: "Subagent answer: 42" },
          ],
        },
      ],
      ...overrides,
    };
    return { host, interrupted, createdInputs, prompted };
  }

  it("serves initialize, tools/list, opencode_list_agents, opencode_run_subagent and blocks invalid token", async () => {
    const { host, createdInputs, prompted } = createMockHost();
    const bridge = new SubagentMcpBridge({ host, maxDepth: 2 });
    bridges.push(bridge);
    const { port } = await bridge.start();

    // 校验非法 token 会被拒绝
    const badAuthResp = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port });
      sock.setEncoding("utf8");
      let buf = "";
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ token: "wrong-token", kind: "list" })}\n`);
      });
      sock.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          sock.destroy();
          resolve(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
        }
      });
      sock.on("error", reject);
    });
    expect(badAuthResp.error).toMatchObject({ message: "Unauthorized bridge request" });

    const serverCfg = bridge.buildMcpServerConfig({
      parentSessionId: "parent-ses",
      cwd: "/tmp/project",
      depth: 0,
    });
    expect(serverCfg).toBeDefined();
    if (!serverCfg) return;

    const child = spawn(serverCfg.command, serverCfg.args ?? [], {
      env: { ...process.env, ...serverCfg.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    const rpc = new JsonRpcLineClient(child);

    const discoverResp = await rpc.request(1, "server/discover");
    expect(discoverResp.error).toMatchObject({ code: -32601 });

    const initResp = await rpc.request(2, "initialize", { protocolVersion: "2025-11-25" });
    expect(initResp.result).toMatchObject({
      protocolVersion: "2025-11-25",
      serverInfo: { name: "opencode-agy-subagent-bridge" },
    });
    rpc.notify("notifications/initialized");

    const listResp = await rpc.request(3, "tools/list");
    const tools = (listResp.result as { tools: Array<Record<string, unknown>> }).tools;
    expect(tools.map((t) => t.name)).toEqual(["opencode_list_agents", "opencode_run_subagent"]);
    expect(tools[0]?._meta).toEqual({ "antigravity/alwaysLoad": true });

    const agentsResp = await rpc.request(4, "tools/call", {
      name: "opencode_list_agents",
      arguments: {},
    });
    const agentsText = (
      agentsResp.result as { content: Array<{ text: string }> }
    ).content[0]!.text;
    const parsedAgents = JSON.parse(agentsText) as { agents: Array<{ id: string }> };
    expect(parsedAgents.agents.map((a) => a.id)).toEqual(["explore", "coder"]);

    const runResp = await rpc.request(5, "tools/call", {
      name: "opencode_run_subagent",
      arguments: {
        agent: "coder",
        model: "deepseek/deepseek-reasoner",
        description: "Analyze module",
        prompt: "Check src/index.ts",
      },
    });
    expect(runResp.result).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "session_id: child-1\n\nSubagent answer: 42" }],
    });
    expect(createdInputs[0]).toMatchObject({
      agent: "coder",
      title: "Analyze module",
      directory: "/tmp/project",
      model: { providerID: "deepseek", id: "deepseek-reasoner" },
      metadata: { agyBridgeParentSessionId: "parent-ses", agyBridgeDepth: 1 },
    });
    expect(prompted[0]).toEqual({ sessionID: "child-1", text: "Check src/index.ts" });

    // 验证子代理深度记录及最大嵌套深度防护
    expect(bridge.getSessionDepth("child-1")).toBe(1);
    expect(
      bridge.buildMcpServerConfig({ parentSessionId: "child-1", cwd: "/tmp/project", depth: 1 }),
    ).toBeDefined();
    expect(
      bridge.buildMcpServerConfig({ parentSessionId: "grandchild", cwd: "/tmp/project", depth: 2 }),
    ).toBeUndefined();
  });

  it("enforces maxDepth guard and propagates cancellation to child session", async () => {
    let releaseWait!: () => void;
    const { host, interrupted } = createMockHost({
      waitSession: () =>
        new Promise<void>((resolve) => {
          releaseWait = resolve;
        }),
    });
    const bridge = new SubagentMcpBridge({ host, maxDepth: 2 });
    bridges.push(bridge);
    await bridge.start();

    // depth=1 已达 depth+1 >= maxDepth? 不，depth=1 允许到 depth=2；这里测达到 maxDepth=2 被拒绝
    const maxCfg = bridge.buildMcpServerConfig({
      parentSessionId: "p1",
      cwd: "/tmp/p",
      depth: 2,
    });
    expect(maxCfg).toBeUndefined();

    const cfg = bridge.buildMcpServerConfig({
      parentSessionId: "p1",
      cwd: "/tmp/p",
      depth: 0,
    });
    expect(cfg).toBeDefined();
    if (!cfg) return;

    const child = spawn(cfg.command, cfg.args ?? [], {
      env: { ...process.env, ...cfg.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.push(child);
    const rpc = new JsonRpcLineClient(child);
    await rpc.request(1, "initialize", { protocolVersion: "2025-11-25" });

    // 发起一个长耗时子任务，然后通过 notifications/cancelled 中断
    const callPromise = rpc.request(9, "tools/call", {
      name: "opencode_run_subagent",
      arguments: { prompt: "Long task" },
    });

    await vi.waitFor(() => {
      expect(typeof releaseWait).toBe("function");
    });

    rpc.notify("notifications/cancelled", { requestId: 9 });
    await vi.waitFor(() => {
      expect(interrupted).toContain("child-1");
    });
    releaseWait();
    // cancelled 的请求可能不再回传给 stdio（客户端已放弃），验证无报错崩溃即可
    void callPromise.catch(() => {});
  });
});

describe("SessionTracker & AgySessionPool subagent improvements", () => {
  it("tracks dynamic directories (worktree / session.moved) and child depth", () => {
    const tracker = new SessionTracker();
    tracker.recordSessionInfo({ id: "root", directory: "/repo" });
    expect(tracker.isChildSession("root")).toBe(false);
    expect(tracker.getDirectory("root")).toBe("/repo");

    tracker.recordSessionInfo({
      id: "wt-child",
      parentID: "root",
      directory: "/repo/.worktrees/feat-x",
    });
    expect(tracker.isChildSession("wt-child")).toBe(true);
    expect(tracker.getDirectory("wt-child")).toBe("/repo/.worktrees/feat-x");
    expect(tracker.getDepth("wt-child")).toBe(1);

    tracker.recordMoved("wt-child", "/repo/.worktrees/feat-y");
    expect(tracker.getDirectory("wt-child")).toBe("/repo/.worktrees/feat-y");

    tracker.recordBridgeChild("bridge-child", "wt-child", 2, "/other");
    expect(tracker.isChildSession("bridge-child")).toBe(true);
    expect(tracker.getDepth("bridge-child")).toBe(2);

    tracker.deleteSession("bridge-child");
    expect(tracker.has("bridge-child")).toBe(false);
  });

  it("reaps idle child sessions faster than primary sessions and invokes cleanup", async () => {
    const cleanups: string[] = [];
    const pool = new AgySessionPool({
      sessionIdleTtlMs: 5_000,
      subagentIdleTtlMs: 30,
      reaperIntervalMs: 20,
      prepareLaunch: (_account, ctx) => ({
        cleanup: () => {
          cleanups.push(`${ctx?.sessionKey}:${ctx?.cwd}`);
        },
      }),
    });

    try {
      await pool.runInSession(
        "primary-s",
        "/repo",
        false,
        async (client) => {
          Object.assign(client, {
            closed: false,
            child: { exitCode: null, kill: vi.fn() },
            close: async () => {
              Object.assign(client, { closed: true });
            },
          });
        },
        undefined,
        { isChildSession: false },
      );

      await pool.runInSession(
        "child-s",
        "/repo/.worktrees/sub",
        false,
        async (client) => {
          Object.assign(client, {
            closed: false,
            child: { exitCode: null, kill: vi.fn() },
            close: async () => {
              Object.assign(client, { closed: true });
            },
          });
        },
        undefined,
        { isChildSession: true },
      );

      await vi.waitFor(
        () => {
          expect(cleanups).toContain("child-s:/repo/.worktrees/sub");
        },
        { timeout: 1000 },
      );
      expect(cleanups).not.toContain("primary-s:/repo");

      // session.moved 后关闭旧 cwd 条目并触发 cleanup
      await pool.closeSession("primary-s", { keepCwd: "/repo-new" });
      expect(cleanups).toContain("primary-s:/repo");
    } finally {
      await pool.closeAll();
    }
  });

  it("requires hydration after early session.moved and deduplicates concurrent pool creation", async () => {
    const tracker = new SessionTracker();
    tracker.recordMoved("late-child", "/repo/.worktrees/wt-1");
    expect(tracker.has("late-child")).toBe(true);
    expect(tracker.needsHydration("late-child")).toBe(true);

    tracker.recordSessionInfo({
      id: "late-child",
      parentID: "parent-1",
      directory: "/repo/.worktrees/wt-1",
    });
    expect(tracker.needsHydration("late-child")).toBe(false);
    expect(tracker.isChildSession("late-child")).toBe(true);
    expect(tracker.getDepth("late-child")).toBe(1);

    const backing = new Map<string, string>();
    let getCalls = 0;
    let releaseGet!: () => void;
    const bindingStore = new AgySessionBindingStore({
      get: async (k) => {
        getCalls += 1;
        await new Promise<void>((r) => {
          releaseGet = r;
        });
        return backing.get(k);
      },
      set: async (k, v) => {
        backing.set(k, v);
      },
      remove: async (k) => {
        backing.delete(k);
      },
    });

    let launches = 0;
    const pool = new AgySessionPool({
      bindingStore,
      prepareLaunch: () => {
        launches += 1;
        return {};
      },
    });

    const p1 = pool.runInSession("s-concurrent", "/repo", false, async (client) => {
      Object.assign(client, { closed: false, child: { exitCode: null, kill: vi.fn() } });
      return "first";
    });
    const p2 = pool.runInSession("s-concurrent", "/repo", false, async () => "second");

    await vi.waitFor(() => {
      expect(typeof releaseGet).toBe("function");
    });
    releaseGet();

    expect(await Promise.all([p1, p2])).toEqual(["first", "second"]);
    expect(getCalls).toBe(1);
    expect(launches).toBe(1);

    await bindingStore.set("default", "s-concurrent", "/repo", "agy-1");
    await bindingStore.removeSession("s-concurrent");
    expect(backing.size).toBe(0);
    await pool.closeAll();
  });

  it("extracts assistant text from both type and role assistant messages and deletes session depths", () => {
    expect(
      extractLastAssistantText([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "from role" }] },
      ]),
    ).toEqual({ text: "from role" });

    const stubHost: BridgeHost = {
      listAgents: async () => [],
      createSession: async () => ({ id: "c1" }),
      getSession: async () => undefined,
      promptSession: async () => {},
      waitSession: async () => {},
      interruptSession: async () => {},
      readSessionMessages: async () => [],
    };
    const bridge = new SubagentMcpBridge({ host: stubHost });
    bridge.recordSessionDepth("s-del", 2);
    expect(bridge.getSessionDepth("s-del")).toBe(2);
    bridge.deleteSession("s-del");
    expect(bridge.getSessionDepth("s-del")).toBe(0);
  });
});
