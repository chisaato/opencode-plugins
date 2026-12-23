import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAgyAccountEnv,
  CONFLICTING_AGY_AUTH_ENV_KEYS,
} from "../src/accounts/env.ts";
import { AgyCatalogCache } from "../src/acp/catalog-cache.ts";
import {
  normalizeThoughtLevel,
  type AgyToolCallEvent,
  type AgyTurnUsage,
} from "../src/acp/protocol.ts";
import { ensureQueuedMessagesSendImmediately } from "../src/acp/queued-messages.ts";
import {
  mergeMcpConfig,
  prepareShadowGeminiDir,
  resolveDefaultShadowRoot,
  sweepStaleShadowGeminiDirs,
} from "../src/acp/shadow-gemini.ts";
import {
  buildAgyProviderModels,
  DEFAULT_AGY_CONTEXT_LIMIT,
  getAgyModels,
  resolveAgyModelLimits,
} from "../src/models.ts";
import { AgyStepsStore } from "../src/steps/store.ts";
import { normalizeAgyUsage } from "../src/usage.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildAgyAccountEnv conflicting auth env isolation", () => {
  it("strips conflicting auth env vars from baseEnv for both default and isolated accounts", () => {
    const pollutedBase: NodeJS.ProcessEnv = {
      HOME: "/real/home",
      PATH: "/usr/bin",
      GEMINI_API_KEY: "leak-gemini-key",
      GOOGLE_API_KEY: "leak-google-key",
      GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
      GOOGLE_GENAI_USE_VERTEXAI: "true",
      AGY_ADC_AUTH: "1",
    };

    const defaultEnv = buildAgyAccountEnv(
      { isDefault: true, home: "/real/home" },
      pollutedBase,
      "linux",
    );
    const isolatedEnv = buildAgyAccountEnv(
      { isDefault: false, home: "/isolated/home" },
      pollutedBase,
      "linux",
      { autoDetectExistingToolHomes: false },
    );

    for (const key of CONFLICTING_AGY_AUTH_ENV_KEYS) {
      expect(key in defaultEnv).toBe(false);
      expect(defaultEnv[key]).toBeUndefined();
      expect(key in isolatedEnv).toBe(false);
      expect(isolatedEnv[key]).toBeUndefined();
    }
    expect(defaultEnv.PATH).toBe("/usr/bin");
    expect(isolatedEnv.HOME).toBe("/isolated/home");
  });

  it("allows explicit options.customEnv to override stripped keys and handles win32 case-insensitivity", () => {
    const winBase: NodeJS.ProcessEnv = {
      USERPROFILE: "C:\\Users\\alice",
      gemini_api_key: "inherited-lower",
      Google_Api_Key: "inherited-mixed",
    };

    const env = buildAgyAccountEnv(
      { isDefault: false, home: "C:\\agy\\acct1" },
      winBase,
      "win32",
      {
        autoDetectExistingToolHomes: false,
        customEnv: {
          GEMINI_API_KEY: "explicit-override",
          GOOGLE_APPLICATION_CREDENTIALS: "~/custom-adc.json",
        },
      },
    );

    expect("gemini_api_key" in env).toBe(false);
    expect("Google_Api_Key" in env).toBe(false);
    expect(env.GEMINI_API_KEY).toBe("explicit-override");
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("C:\\Users\\alice\\custom-adc.json");
  });
});

describe("ensureQueuedMessagesSendImmediately", () => {
  it("skips uninitialized account homes without creating directories unless .gemini exists or createIfMissing is true", () => {
    const blankHome = makeTempDir("agy-qm-blank-");
    expect(ensureQueuedMessagesSendImmediately(blankHome)).toBe(false);
    expect(existsSync(path.join(blankHome, ".gemini"))).toBe(false);

    const missingHome = path.join(blankHome, "non-existent-account-home");
    expect(ensureQueuedMessagesSendImmediately(missingHome)).toBe(false);
    expect(existsSync(missingHome)).toBe(false);

    // 新隔离账号已有 .gemini 但尚无 antigravity-cli 时自动以 0o700 建目录并写入 send-immediately
    const geminiOnlyHome = makeTempDir("agy-qm-gemini-only-");
    mkdirSync(path.join(geminiOnlyHome, ".gemini"), { recursive: true });
    expect(ensureQueuedMessagesSendImmediately(geminiOnlyHome)).toBe(true);
    const createdCliDir = path.join(geminiOnlyHome, ".gemini", "antigravity-cli");
    const createdSettings = path.join(createdCliDir, "settings.json");
    expect(JSON.parse(readFileSync(createdSettings, "utf8"))).toEqual({
      queuedMessages: "send-immediately",
    });
    if (process.platform !== "win32") {
      expect(statSync(createdCliDir).mode & 0o777).toBe(0o700);
      expect(statSync(createdSettings).mode & 0o777).toBe(0o600);
    }

    // 显式传 createIfMissing: true 时允许为全新隔离账号目录一次性初始化
    expect(
      ensureQueuedMessagesSendImmediately(missingHome, { createIfMissing: true }),
    ).toBe(true);
    expect(
      JSON.parse(
        readFileSync(
          path.join(missingHome, ".gemini", "antigravity-cli", "settings.json"),
          "utf8",
        ),
      ),
    ).toEqual({ queuedMessages: "send-immediately" });
  });

  it("creates settings.json with 0o600 mode, strips BOM/empty values, respects existing user choices, and never overwrites corrupt JSON", () => {
    const home = makeTempDir("agy-qm-home-");
    const cliDir = path.join(home, ".gemini", "antigravity-cli");
    const settingsPath = path.join(cliDir, "settings.json");
    mkdirSync(cliDir, { recursive: true });

    // 首次创建默认配置
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(true);
    expect(readFileSync(settingsPath, "utf8")).toBe(
      '{\n  "queuedMessages": "send-immediately"\n}\n',
    );
    if (process.platform !== "win32") {
      expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
    }

    // 已有非空值时不重复写盘
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(false);

    // 用户显式设为 queue 时保持不变
    const userQueueJson = '{\n  "queuedMessages": "queue",\n  "theme": "dark"\n}\n';
    writeFileSync(settingsPath, userQueueJson, "utf8");
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(userQueueJson);

    // 含 UTF-8 BOM 且 queuedMessages 为空串时补齐并保留其他字段
    writeFileSync(
      settingsPath,
      '\uFEFF{"theme":"solarized","queuedMessages":""}',
      "utf8",
    );
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      theme: "solarized",
      queuedMessages: "send-immediately",
    });

    // 空白文件重新初始化
    writeFileSync(settingsPath, "\uFEFF   \n", "utf8");
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(true);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({
      queuedMessages: "send-immediately",
    });

    // 损坏 JSON 绝不覆盖
    const corruptRaw = "{ broken json: // do not touch";
    writeFileSync(settingsPath, corruptRaw, "utf8");
    expect(ensureQueuedMessagesSendImmediately(home)).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(corruptRaw);
  });

  it("follows symlinked settings.json via realpathSync without breaking the symlink", () => {
    const home = makeTempDir("agy-qm-link-home-");
    const dotfiles = makeTempDir("agy-qm-dotfiles-");
    const cliDir = path.join(home, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });

    const realSettings = path.join(dotfiles, "agy-settings.json");
    writeFileSync(realSettings, '{"customFlag":true}\n', "utf8");
    const linkSettings = path.join(cliDir, "settings.json");
    symlinkSync(realSettings, linkSettings);

    expect(ensureQueuedMessagesSendImmediately(home)).toBe(true);
    expect(lstatSync(linkSettings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(realSettings, "utf8"))).toEqual({
      customFlag: true,
      queuedMessages: "send-immediately",
    });
  });
});

describe("shadow-gemini hardening, disabled MCP stripping & stale PID sweeping", () => {
  it("strips disabled: true entries from both source mcpServers and extraServers", () => {
    const merged = mergeMcpConfig(
      {
        mcpServers: {
          enabledSource: { command: "node", args: ["a.js"] },
          disabledSource: { command: "node", args: ["b.js"], disabled: true },
          overriddenToDisabled: { command: "node", args: ["c.js"] },
        },
        keepOtherTopLevel: 42,
      },
      {
        injectedActive: { command: "node", args: ["bridge.mjs"] },
        injectedDisabled: { command: "node", args: ["off.mjs"], disabled: true },
        overriddenToDisabled: { command: "node", args: ["c.js"], disabled: true },
      },
    );

    expect(merged).toEqual({
      keepOtherTopLevel: 42,
      mcpServers: {
        enabledSource: { command: "node", args: ["a.js"] },
        injectedActive: { command: "node", args: ["bridge.mjs"] },
      },
    });
  });

  it("tolerates BOM & 0-byte config files, rewrites disabled source MCP, never mutates real accountHome, and uses private shadow-<pid>-<hash> dirs", () => {
    const home = makeTempDir("agy-shadow-hardened-");
    const storageRoot = makeTempDir("agy-storage-root-");
    const configDir = path.join(home, ".gemini", "config");
    const cliDir = path.join(home, ".gemini", "antigravity-cli");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(cliDir, { recursive: true });

    // prepareShadowGeminiDir 保持纯粹只读原目录契约，绝不隐式改写真实 antigravity-cli/settings.json
    writeFileSync(path.join(configDir, "hooks.json"), "", "utf8");
    writeFileSync(path.join(configDir, "mcp_config.json"), "", "utf8");
    expect(prepareShadowGeminiDir(home, { shadowRoot: storageRoot })).toBeUndefined();
    expect(existsSync(path.join(cliDir, "settings.json"))).toBe(false);

    // 写入带 UTF-8 BOM 与 disabled MCP 的原配置
    writeFileSync(
      path.join(configDir, "mcp_config.json"),
      '\uFEFF{"mcpServers":{"active":{"command":"npx"},"sleeping":{"command":"uvx","disabled":true}}}',
      "utf8",
    );

    const defaultRoot = resolveDefaultShadowRoot({ OPENCODE_CONFIG_DIR: storageRoot }, "linux");
    expect(defaultRoot).toBe(path.join(storageRoot, "opencode-agy-acp", "shadow-homes"));

    const shadowDir = prepareShadowGeminiDir(home, { shadowRoot: defaultRoot });
    expect(shadowDir).toBeDefined();
    expect(path.basename(shadowDir!)).toMatch(new RegExp(`^shadow-${process.pid}-[0-9a-f]{16}$`));
    if (process.platform !== "win32") {
      expect(statSync(defaultRoot).mode & 0o777).toBe(0o700);
      expect(statSync(shadowDir!).mode & 0o777).toBe(0o700);
    }

    const shadowMcp = JSON.parse(
      readFileSync(path.join(shadowDir!, "config", "mcp_config.json"), "utf8"),
    ) as { mcpServers: Record<string, unknown> };
    expect(shadowMcp.mcpServers).toEqual({
      active: { command: "npx" },
    });
  });

  it("unlinks stale shadow symlinks on in-place refresh instead of overwriting real mcp_config.json or hooks.json", () => {
    const home = makeTempDir("agy-shadow-symlink-safe-");
    const shadowRoot = makeTempDir("agy-shadow-symlink-root-");
    const configDir = path.join(home, ".gemini", "config");
    mkdirSync(configDir, { recursive: true });

    const realHooksPath = path.join(configDir, "hooks.json");
    const realMcpPath = path.join(configDir, "mcp_config.json");
    const realHooksContent = JSON.stringify(
      {
        BeforeAgent: [
          { command: "hindsight-hook run" },
          { command: "echo keep-user-hook" },
        ],
      },
      null,
      2,
    );
    const realMcpContent = JSON.stringify(
      {
        mcpServers: {
          realUserServer: { command: "npx", args: ["-y", "user-mcp"] },
        },
      },
      null,
      2,
    );
    writeFileSync(realHooksPath, realHooksContent, "utf8");
    writeFileSync(realMcpPath, realMcpContent, "utf8");

    // 第一次调用：仅剥离 Hindsight hook，无 extraMcp -> 影子目录下 mcp_config.json 为指向真实文件的符号链接
    const shadowDir1 = prepareShadowGeminiDir(home, { shadowRoot });
    expect(shadowDir1).toBeDefined();
    const shadowMcpPath = path.join(shadowDir1!, "config", "mcp_config.json");
    expect(lstatSync(shadowMcpPath).isSymbolicLink()).toBe(true);

    // 第二次原地刷新：传入 extraMcp -> 必须先断开旧符号链接再写入影子文件，绝不篡改真实 mcp_config.json
    const shadowDir2 = prepareShadowGeminiDir(home, {
      shadowRoot,
      mcpServers: {
        bridgeServer: { command: "node", args: ["bridge.mjs"] },
      },
    });
    expect(shadowDir2).toBe(shadowDir1);
    expect(lstatSync(shadowMcpPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(realMcpPath, "utf8")).toBe(realMcpContent);
    expect(JSON.parse(readFileSync(shadowMcpPath, "utf8"))).toEqual({
      mcpServers: {
        realUserServer: { command: "npx", args: ["-y", "user-mcp"] },
        bridgeServer: { command: "node", args: ["bridge.mjs"] },
      },
    });

    // 对称验证 hooks.json：从 enabled:false（软链真实 hooks.json）切换到 enabled:true 时同样绝不覆盖真实 hooks.json
    const scopedShadow1 = prepareShadowGeminiDir(home, {
      shadowRoot,
      scopeKey: "hooks-transition",
      enabled: false,
      mcpServers: { bridgeServer: { command: "node" } },
    });
    const scopedHooksPath = path.join(scopedShadow1!, "config", "hooks.json");
    expect(lstatSync(scopedHooksPath).isSymbolicLink()).toBe(true);

    const scopedShadow2 = prepareShadowGeminiDir(home, {
      shadowRoot,
      scopeKey: "hooks-transition",
      enabled: true,
      mcpServers: { bridgeServer: { command: "node" } },
    });
    expect(scopedShadow2).toBe(scopedShadow1);
    expect(lstatSync(scopedHooksPath).isSymbolicLink()).toBe(false);
    expect(readFileSync(realHooksPath, "utf8")).toBe(realHooksContent);
  });

  it("sweeps stale shadow-<pid>-<hash> dirs for dead PIDs (ESRCH) while preserving alive and EPERM PIDs", () => {
    const shadowRoot = makeTempDir("agy-sweep-root-");
    const deadDir = path.join(shadowRoot, "shadow-424242-deadbeef01234567");
    const epermDir = path.join(shadowRoot, "shadow-1-0011223344556677");
    const selfDir = path.join(shadowRoot, `shadow-${process.pid}-8899aabbccddeeff`);
    const unrelatedDir = path.join(shadowRoot, "keep-custom-folder");

    mkdirSync(deadDir, { recursive: true });
    mkdirSync(epermDir, { recursive: true });
    mkdirSync(selfDir, { recursive: true });
    mkdirSync(unrelatedDir, { recursive: true });

    vi.spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
      if (signal === 0 && pid === 424242) {
        const err = Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        throw err;
      }
      if (signal === 0 && pid === 1) {
        const err = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        throw err;
      }
      return true;
    }) as typeof process.kill);

    const swept = sweepStaleShadowGeminiDirs(shadowRoot);
    expect(swept).toBe(1);
    expect(existsSync(deadDir)).toBe(false);
    expect(existsSync(epermDir)).toBe(true);
    expect(existsSync(selfDir)).toBe(true);
    expect(existsSync(unrelatedDir)).toBe(true);
  });
});

describe("AgyStepsStore file and directory permissions", () => {
  it("creates steps directory with 0o700 and session files with 0o600", () => {
    const stateDir = makeTempDir("agy-steps-perm-");
    const store = new AgyStepsStore({ resolveStateDir: () => stateDir });
    store.recordUpdate({
      sessionId: "ses_perm",
      steps: [{ title: "Verify permissions", status: "done" }],
    });

    const sessionFile = store.sessionFilePath("ses_perm");
    expect(existsSync(sessionFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(store.stepsDir).mode & 0o777).toBe(0o700);
      expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    }
  });
});

describe("protocol normalizeThoughtLevel & extended interfaces", () => {
  it("normalizes aliases and clamps out-of-range levels to the nearest supported ladder option", () => {
    expect(normalizeThoughtLevel(undefined)).toBeUndefined();
    expect(normalizeThoughtLevel("default")).toBeUndefined();
    expect(normalizeThoughtLevel("max")).toBe("xhigh");
    expect(normalizeThoughtLevel("minimal")).toBe("low");

    const stdConfig = [
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select" as const,
        currentValue: "medium",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];

    expect(normalizeThoughtLevel("xhigh", stdConfig)).toBe("high");
    expect(normalizeThoughtLevel("max", stdConfig)).toBe("high");
    expect(normalizeThoughtLevel("minimal", stdConfig)).toBe("low");

    const highOnlyConfig = [
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select" as const,
        currentValue: "medium",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ];
    expect(normalizeThoughtLevel("minimal", highOnlyConfig)).toBe("medium");
    expect(normalizeThoughtLevel("low", highOnlyConfig)).toBe("medium");

    const nonLadderConfig = [
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select" as const,
        currentValue: "custom",
        options: [{ value: "custom_tier", name: "Custom" }],
      },
    ];
    expect(normalizeThoughtLevel("xhigh", nonLadderConfig)).toBeUndefined();
    expect(normalizeThoughtLevel("custom_tier", nonLadderConfig)).toBe("custom_tier");
    expect(normalizeThoughtLevel("unknown_value", stdConfig)).toBeUndefined();

    const sampleEvent: AgyToolCallEvent = {
      id: "tc_1",
      isUpdate: false,
      meta: { source: "agy" },
    };
    expect(sampleEvent.meta).toEqual({ source: "agy" });
  });
});

describe("models family limits & AgyCatalogCache persistence", () => {
  it("resolves family-specific context and output limits for Gemini, Claude, and GPT-OSS", () => {
    expect(resolveAgyModelLimits("gemini-3.1-pro")).toEqual({
      context: DEFAULT_AGY_CONTEXT_LIMIT,
      output: 65_536,
    });
    expect(resolveAgyModelLimits("claude-opus-4-6-thinking")).toEqual({
      context: 200_000,
      output: 64_000,
    });
    expect(resolveAgyModelLimits("gpt-oss-120b")).toEqual({
      context: 128_000,
      output: 32_768,
    });

    const defaults = getAgyModels();
    expect(defaults.some((m) => m.thinkingOptions.includes("xhigh"))).toBe(true);
    expect(defaults.find((m) => m.id === "gemini-4-pro")).toEqual({
      id: "gemini-4-pro",
      name: "Gemini 4 Pro",
      thinkingOptions: ["low", "medium", "high", "xhigh"],
    });
    expect(defaults.find((m) => m.id === "gemini-4-flash")).toEqual({
      id: "gemini-4-flash",
      name: "Gemini 4 Flash",
      thinkingOptions: ["low", "medium", "high", "xhigh"],
    });
    expect(defaults.some((m) => m.id === "gemini-3.1-pro")).toBe(true);
    expect(defaults.some((m) => m.id === "gemini-2.5-pro")).toBe(true);
    expect(defaults.some((m) => m.id === "claude-opus-4-6-thinking")).toBe(true);

    const built = buildAgyProviderModels([
      { id: "gemini-3.1-pro", name: "Gemini 3.1 Pro", thinkingOptions: ["high", "xhigh"] },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", thinkingOptions: ["low", "high"] },
      { id: "gpt-oss", name: "GPT OSS", thinkingOptions: ["medium"] },
    ]);
    expect(built[0]?.limit).toEqual({ context: 510_000, output: 65_536 });
    expect(built[1]?.limit).toEqual({ context: 200_000, output: 64_000 });
    expect(built[2]?.limit).toEqual({ context: 128_000, output: 32_768 });
  });

  it("persists and reloads per-account discovered models atomically with 0o700/0o600 permissions", () => {
    const baseDir = makeTempDir("agy-catalog-cache-");
    const storageDir = path.join(baseDir, "nested-storage");
    const cache = new AgyCatalogCache({ storageDir });

    expect(cache.load("default")).toBeUndefined();

    const defaultModels = [
      {
        id: "gemini-3.1-pro",
        name: "Gemini 3.1 Pro",
        description: "Flagship reasoning",
        thinkingOptions: ["low", "medium", "high", "xhigh"],
      },
    ];
    const workModels = [
      {
        id: "claude-opus-4-6-thinking",
        name: "Claude Opus 4.6",
        thinkingOptions: ["low", "high", "xhigh"],
      },
    ];

    cache.save("default", defaultModels);
    cache.save("work-acct", workModels);

    if (process.platform !== "win32") {
      expect(statSync(storageDir).mode & 0o777).toBe(0o700);
      expect(statSync(cache.cacheFilePath).mode & 0o777).toBe(0o600);
    }

    const reloaded = new AgyCatalogCache({ storageDir });
    expect(reloaded.load("default")).toEqual(defaultModels);
    expect(reloaded.load("work-acct")).toEqual(workModels);
    expect(reloaded.load("missing-acct")).toBeUndefined();

    // 损坏缓存文件不会抛异常，而是安全回退为 undefined
    writeFileSync(cache.cacheFilePath, "{broken", "utf8");
    expect(reloaded.load("default")).toBeUndefined();
  });
});

describe("normalizeAgyUsage toolBatches hot-prefix derivation", () => {
  it("derives single-turn promptTokens from toolBatches when contextUsedTokens is absent", () => {
    const usage: AgyTurnUsage = {
      inputTokens: 6_000,
      cachedReadTokens: 300_000,
      cachedWriteTokens: 100_000,
      outputTokens: 1_200,
      thoughtTokens: 400,
      totalTokens: 407_200,
      toolBatches: 3,
    };

    const norm = normalizeAgyUsage(usage)!;
    // derivedPrompt = 6000 + ceil(400000 / (3 + 1)) = 106000
    expect(norm.promptTokens).toBe(106_000);
    expect(norm.nonCachedInputTokens).toBe(6_000);
    expect(norm.cachedReadTokens).toBe(75_000);
    expect(norm.cachedWriteTokens).toBe(25_000);
    expect(
      norm.nonCachedInputTokens + norm.cachedReadTokens + norm.cachedWriteTokens,
    ).toBe(norm.promptTokens);
  });

  it("maintains exact token sum invariant under non-divisible rounding and prefers contextUsedTokens when present", () => {
    const rounded = normalizeAgyUsage({
      inputTokens: 103_111,
      cachedReadTokens: 67_000,
      cachedWriteTokens: 33_000,
      outputTokens: 500,
      totalTokens: 103_611,
      toolBatches: 2,
    })!;
    // rawNonCached = 3111, cacheTotal = 100000, derivedPrompt = 3111 + ceil(100000 / 3) = 3111 + 33334 = 36445
    expect(rounded.promptTokens).toBe(36_445);
    expect(
      rounded.nonCachedInputTokens + rounded.cachedReadTokens + rounded.cachedWriteTokens,
    ).toBe(rounded.promptTokens);

    const withContextUsed = normalizeAgyUsage({
      inputTokens: 6_000,
      cachedReadTokens: 400_000,
      outputTokens: 1_000,
      totalTokens: 407_000,
      contextUsedTokens: 120_000,
      toolBatches: 3,
    })!;
    expect(withContextUsed.promptTokens).toBe(120_000);
    expect(
      withContextUsed.nonCachedInputTokens +
        withContextUsed.cachedReadTokens +
        withContextUsed.cachedWriteTokens,
    ).toBe(120_000);
  });
});
