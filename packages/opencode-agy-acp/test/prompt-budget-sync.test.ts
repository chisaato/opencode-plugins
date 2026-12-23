import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgySessionBindingStore,
  type AgySessionBindingRecord,
} from "../src/acp/session-map.ts";
import {
  computeMessageBoundaryFingerprint,
  EMPTY_SYSTEM_PROMPT_HASH,
  hashSystemPrompt,
  INCREMENTAL_HISTORY_URI,
  MAX_SYSTEM_PROMPT_UPDATES,
  planStatefulAgyTurn,
} from "../src/acp/session-sync.ts";
import { SessionTracker } from "../src/acp/session-tracker.ts";
import {
  ACP_FRAME_BUDGET_BYTES,
  ACP_TEXT_BUDGET_BYTES,
  fenceSlashLeadingText,
  offloadAttachmentToDisk,
  packAgyPromptFrame,
  pruneExpiredOffloadFiles,
} from "../src/aisdk/frame-budget.ts";
import {
  filterNoisyInstructionMessages,
  filterOpenCodeSystemParts,
  sanitizeAgySystemPromptRiskLines,
  sanitizeOpenCodePlainSystemText,
} from "../src/aisdk/oc-system-prompt.ts";
import {
  classifyAssistantMessageOrigin,
  extractAgyPromptFromV3,
  formatConversationSlice,
} from "../src/aisdk/prompt.ts";
import type { V3Prompt } from "../src/aisdk/types.ts";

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

describe("OpenCode system prompt denoiser & risk sanitizer", () => {
  it("rewrites RFC 2119 risk lines and smooths third-party harness fingerprints", () => {
    const raw = [
      "You are running inside OpenCode, a coding agent harness.",
      "- RFC 2119 keywords: MUST, REQUIRED, SHALL, SHOULD, MAY carry strict meaning.",
      "Also works when running inside pi, a coding agent harness with tools.",
    ].join("\n");

    const sanitized = sanitizeAgySystemPromptRiskLines(raw);
    expect(sanitized).not.toContain("RFC 2119");
    expect(sanitized).not.toContain("running inside OpenCode, a coding agent harness");
    expect(sanitized).not.toContain("running inside pi, a coding agent harness");
    expect(sanitized).toContain(
      "- Directive keywords (must, required, should, may) carry their standard normative force.",
    );
    expect(sanitized).toContain("operating within an interactive coding workspace");
  });

  it("filters structured instructions keys, preserves checkout, and deduplicates native AGENTS.md / GEMINI.md while keeping ~/.config/opencode/AGENTS.md", () => {
    const cwd = makeTempDir("agy-oc-cwd-");
    const accountHome = makeTempDir("agy-oc-home-");
    const ocGlobalPath = "/home/user/.config/opencode/AGENTS.md";

    mkdirSync(path.join(accountHome, ".gemini"), { recursive: true });
    writeFileSync(
      path.join(cwd, "AGENTS.md"),
      "---\ndescription: repo rules\n---\n# Repo Rules\nAlways run vitest before commit.\n",
      "utf8",
    );
    writeFileSync(
      path.join(accountHome, ".gemini", "GEMINI.md"),
      "# Gemini Account Rules\nRespond in Simplified Chinese.\n",
      "utf8",
    );

    const coreInstructionsJson = JSON.stringify([
      {
        path: path.join(cwd, "AGENTS.md"),
        content: "---\ndescription: repo rules\n---\n# Repo Rules\n\nAlways run vitest before commit.",
      },
      {
        path: path.join(accountHome, ".gemini", "GEMINI.md"),
        content: "# Gemini Account Rules\nRespond in Simplified Chinese.",
      },
      {
        path: ocGlobalPath,
        content: "---\nscope: global\n---\n# OpenCode Global Rules\nUse bun for scripts.",
      },
    ]);

    const parts = [
      {
        type: "text",
        text: "placeholder combined text",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/codemode", text: "# Code Mode\nUse `execute` to run tools." },
              { key: "core/skill-guidance", text: "Available skills in OpenCode..." },
              { key: "core/mcp-guidance", text: "MCP servers configured in OpenCode..." },
              { key: "core/date", text: "Today is 2026-12-21." },
              { key: "core/environment", text: "<env>cwd=/repo</env>" },
              {
                key: "api/openchamber.guidance",
                text: "Call tools.openchamber to manage chambers.",
              },
              {
                key: "api/openchamber.memory",
                text: "Use openchamber_memory to persist notes.",
              },
              {
                key: "api/openchamber.checkout",
                text: "Active checkout: repo=opencode-plugins branch=feat/agy-acp",
              },
              { key: "core/instructions", text: coreInstructionsJson },
              {
                key: "api/third-party.plugin",
                text: "Custom plugin note.\n\n## Code Mode\nCall `execute` here.\n\n## Keep\nValid rule.",
              },
            ],
          },
        },
      },
    ];

    const filtered = filterOpenCodeSystemParts(parts, {
      kind: "primary",
      cwd,
      accountHome,
      hasExecuteTool: false,
    });

    expect(filtered).toHaveLength(1);
    const resultText = filtered[0]!.text;
    expect(resultText).toContain("Active checkout: repo=opencode-plugins branch=feat/agy-acp");
    expect(resultText).toContain(ocGlobalPath);
    expect(resultText).toContain("# OpenCode Global Rules\nUse bun for scripts.");
    expect(resultText).toContain("Custom plugin note.");
    expect(resultText).toContain("## Keep\nValid rule.");

    expect(resultText).not.toContain("Always run vitest before commit.");
    expect(resultText).not.toContain("Respond in Simplified Chinese.");
    expect(resultText).not.toContain("Available skills in OpenCode");
    expect(resultText).not.toContain("MCP servers configured");
    expect(resultText).not.toContain("tools.openchamber");
    expect(resultText).not.toContain("openchamber_memory");
    expect(resultText).not.toContain("Call `execute`");
  });

  it("deduplicates rendered Markdown core/instructions and keeps rules when disk files are absent", () => {
    const cwd = makeTempDir("agy-oc-md-cwd-");
    writeFileSync(path.join(cwd, "AGENTS.md"), "# Workspace Rule\nKeep shallow nesting.\n", "utf8");

    const renderedMarkdown = [
      `Instructions from: ${path.join(cwd, "AGENTS.md")}`,
      "---",
      "title: workspace",
      "---",
      "# Workspace Rule",
      "Keep   shallow   nesting.",
      "",
      "Instructions from: /home/user/.config/opencode/AGENTS.md",
      "# Personal OC Rule",
      "Never push without review.",
    ].join("\n");

    const filtered = filterOpenCodeSystemParts(
      [
        {
          text: renderedMarkdown,
          metadata: {
            experimental: {
              instructions: [{ key: "core/instructions", text: renderedMarkdown }],
            },
          },
        },
      ],
      { kind: "primary", cwd },
    );

    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.text).not.toContain("Keep   shallow   nesting.");
    expect(filtered[0]!.text).toContain("Instructions from: /home/user/.config/opencode/AGENTS.md");
    expect(filtered[0]!.text).toContain("Never push without review.");

    // 当传入不存在的目录时读不到原生文件，安全容错不做误删
    const noDedupe = filterOpenCodeSystemParts(
      [
        {
          text: renderedMarkdown,
          metadata: {
            experimental: {
              instructions: [{ key: "core/instructions", text: renderedMarkdown }],
            },
          },
        },
      ],
      { kind: "primary", cwd: path.join(cwd, "non-existent") },
    );
    expect(noDedupe[0]!.text).toContain("Keep   shallow   nesting.");
  });

  it("strips default OpenCode primary template while preserving custom Agent roles and model-prompts", () => {
    const defaultOpenCodePrompt = [
      "You are OpenCode, the best coding agent on the planet.",
      "You are an interactive CLI tool that helps users with software engineering tasks.",
      "# Tone and style",
      "Be concise and direct.",
      "# Tool usage policy",
      "Use todowrite to track multi-step tasks.",
    ].join("\n");

    const exploreAgentPrompt = [
      "You are a codebase research and exploration specialist.",
      "Read files carefully and summarize findings with exact line references.",
    ].join("\n");

    const modelPromptsRule = [
      "Always explain architectural trade-offs clearly.",
      "RFC 2119 keywords: MUST, REQUIRED, SHALL, SHOULD, MAY.",
    ].join("\n");

    const openchamberBlock = [
      "Use tools.openchamber and openchamber_memory whenever the user mentions tasks.",
    ].join("\n");

    const filtered = filterOpenCodeSystemParts(
      [
        { type: "text", text: defaultOpenCodePrompt },
        { type: "text", text: exploreAgentPrompt },
        { type: "text", text: openchamberBlock },
        { type: "text", text: modelPromptsRule },
      ],
      { kind: "primary", hasExecuteTool: false },
    );

    expect(filtered).toHaveLength(2);
    expect(filtered[0]!.text).toBe(exploreAgentPrompt);
    expect(filtered[1]!.text).toContain("Always explain architectural trade-offs clearly.");
    expect(filtered[1]!.text).toContain(
      "Directive keywords (must, required, should, may) carry their standard normative force.",
    );
  });

  it("preserves full system prompt parts for auxiliary kinds (title / compaction / generate)", () => {
    const compactionParts = [
      {
        type: "text",
        text: "You are OpenCode compaction agent.\n# Tool usage policy\nSummarize all todowrite steps.\nRFC 2119 keywords: MUST, REQUIRED, SHALL, SHOULD, MAY.",
        metadata: {
          experimental: {
            instructions: [
              { key: "core/environment", text: "<env>keep for summary</env>" },
            ],
          },
        },
      },
    ];

    for (const kind of ["title", "compaction", "generate"]) {
      const kept = filterOpenCodeSystemParts(compactionParts, { kind, hasExecuteTool: false });
      expect(kept).toHaveLength(1);
      expect(kept[0]!.text).toContain("You are OpenCode compaction agent.");
      expect(kept[0]!.text).toContain("Summarize all todowrite steps.");
      expect(kept[0]!.text).not.toContain("RFC 2119");
    }
  });

  it("filters noisy mid-conversation instruction notice messages", () => {
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "user",
        content: "updated codemode tools",
        metadata: {
          notice: "instructions",
          instructionSources: ["core/codemode", "core/mcp-guidance", "core/skill-guidance"],
        },
      },
      {
        role: "user",
        content: "mixed custom instructions update",
        metadata: {
          notice: "instructions",
          instructionSources: ["core/codemode", "core/instructions"],
        },
      },
      { role: "assistant", content: "reply" },
    ];

    const filteredWithoutExecute = filterNoisyInstructionMessages(messages, false);
    expect(filteredWithoutExecute).toHaveLength(3);
    expect(filteredWithoutExecute.map((m) => m.content)).toEqual([
      "hi",
      "mixed custom instructions update",
      "reply",
    ]);

    // 当 execute 工具真实存在时，core/codemode 不属于被丢弃噪音 key
    const codemodeOnly = [
      {
        role: "user",
        metadata: { notice: "instructions", instructionSources: ["core/codemode"] },
      },
    ];
    expect(filterNoisyInstructionMessages(codemodeOnly, false)).toHaveLength(0);
    expect(filterNoisyInstructionMessages(codemodeOnly, true)).toHaveLength(1);
  });

  it("strips only the leading default OpenCode primary template from merged system text while keeping appended user rules and custom agents with generic headings", () => {
    const mergedSystem = [
      "You are OpenCode, the best coding agent on the planet.",
      "You are an interactive CLI tool that helps users with software engineering tasks.",
      "",
      "# Tone and style",
      "Be concise and direct.",
      "",
      "# Tool usage policy",
      "Use todowrite to track multi-step tasks.",
      "",
      "Instructions from: /home/user/.config/opencode/AGENTS.md",
      "# Personal Rules",
      "Always prefer bun and vitest.",
      "",
      "This session works in /repo/packages/app.",
      "",
      "Always answer in Simplified Chinese.",
    ].join("\n");

    const stripped = sanitizeOpenCodePlainSystemText(mergedSystem, {
      kind: "primary",
      hasExecuteTool: false,
    });
    expect(stripped).not.toContain("You are OpenCode");
    expect(stripped).not.toContain("Use todowrite to track multi-step tasks.");
    expect(stripped).toContain("Instructions from: /home/user/.config/opencode/AGENTS.md");
    expect(stripped).toContain("# Personal Rules\nAlways prefer bun and vitest.");
    expect(stripped).toContain("This session works in /repo/packages/app.");
    expect(stripped).toContain("Always answer in Simplified Chinese.");

    // 自定义 Agent 碰巧使用了 # Tool usage policy 等通用标题但非默认身份开头时，100% 完整保留
    const customAgentWithGenericHeading = [
      "You are a senior security auditor reviewing Rust FFI boundaries.",
      "",
      "# Tool usage policy",
      "Only run cargo check and read-only inspection commands; never execute untrusted binaries.",
    ].join("\n");
    expect(
      sanitizeOpenCodePlainSystemText(customAgentWithGenericHeading, {
        kind: "primary",
        hasExecuteTool: false,
      }),
    ).toBe(customAgentWithGenericHeading);
  });

  it("sanitizes mixed-source or source-less instruction notice messages (text & content parts) and drops them if empty after cleaning", () => {
    const messages = [
      {
        role: "user",
        text: "## Code Mode\nCall `execute` to run tools.\n\n## Workspace Rule\nUse openchamber_memory to save notes.\n\nKeep custom workspace rule.\n- RFC 2119: MUST, REQUIRED, SHALL.",
        metadata: {
          notice: "instructions",
          instructionSources: ["core/codemode", "core/instructions"],
        },
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "## Code Mode\nCall `execute` to run tools.\n\nCall tools.openchamber now.",
          },
        ],
        metadata: {
          notice: "instructions",
          instructionSources: ["core/codemode", "api/custom.empty"],
        },
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Notice without instructionSources.\n\nUse openchamber_memory here.",
          },
        ],
        metadata: {
          notice: "instructions",
        },
      },
    ];

    const cleaned = filterNoisyInstructionMessages(messages, false);
    expect(cleaned).toHaveLength(2);
    expect((cleaned[0] as { text?: string }).text).toContain("Keep custom workspace rule.");
    expect((cleaned[0] as { text?: string }).text).not.toContain("Call `execute`");
    expect((cleaned[0] as { text?: string }).text).not.toContain("openchamber_memory");
    expect((cleaned[0] as { text?: string }).text).not.toContain("RFC 2119");
    expect((cleaned[1] as { content?: Array<{ text: string }> }).content).toEqual([
      { type: "text", text: "Notice without instructionSources." },
    ]);
  });
});

describe("slash fencing, frame budget & non-image attachment offload", () => {
  it("fences slash-leading user commands with adaptive tildes and leaves regular text untouched", () => {
    expect(fenceSlashLeadingText("Explain how /plan works")).toBe("Explain how /plan works");
    expect(fenceSlashLeadingText("/home/user/repo/src/index.ts has a type error")).toBe(
      "/home/user/repo/src/index.ts has a type error",
    );
    expect(fenceSlashLeadingText("// comment line")).toBe("// comment line");

    const simple = fenceSlashLeadingText("/plan refactor the session pool");
    expect(simple).toBe("[User message]\n~~~\n/plan refactor the session pool\n~~~");
    // 幂等验证：已加围栏的文本不会重复包裹
    expect(fenceSlashLeadingText(simple)).toBe(simple);

    const withInnerTildes = fenceSlashLeadingText("  /compact\n~~~~\ncode block\n~~~~");
    expect(withInnerTildes).toBe(
      "[User message]\n~~~~~\n  /compact\n~~~~\ncode block\n~~~~\n~~~~~",
    );
  });

  it("places media and user prompt before contextResource and truncates contextResource to 160KB UTF-8 budget", () => {
    const offloadDir = makeTempDir("agy-budget-ctx-");
    const longHistory = Array.from(
      { length: 4000 },
      (_, idx) => `Line ${idx}: 历史上下文记录条目，确保多字节 UTF-8 安全切分`,
    ).join("\n");

    const packed = packAgyPromptFrame({
      userBlocks: [
        { type: "text", text: "请回答最后一个关键问题" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ],
      contextResource: {
        uri: "urn:opencode-agy:incremental-history",
        text: longHistory,
      },
      systemUpdateText: "[OpenCode session instructions updated]\nUse strict TypeScript.",
      offloadDir,
    });

    expect(packed.map((b) => b.type)).toEqual(["image", "text", "text", "resource"]);
    expect(packed[1]).toEqual({
      type: "text",
      text: "[OpenCode session instructions updated]\nUse strict TypeScript.",
    });
    expect(packed[2]).toEqual({
      type: "text",
      text: "请回答最后一个关键问题",
    });

    const resourceBlock = packed[3] as Extract<ContentBlock, { type: "resource" }>;
    const resourceText = "text" in resourceBlock.resource ? resourceBlock.resource.text : "";
    expect(resourceText).toContain(
      "...(earlier context truncated to fit ACP 160KB frame budget)...",
    );
    expect(resourceText).toContain("Line 3999:");
    expect(resourceText).not.toContain("\uFFFD");

    const totalTextBytes = packed.reduce((sum, block) => {
      if (block.type === "text") return sum + Buffer.byteLength(block.text, "utf8");
      if (block.type === "resource" && "text" in block.resource) {
        return sum + Buffer.byteLength(block.resource.text, "utf8");
      }
      return sum;
    }, 0);
    expect(totalTextBytes).toBeLessThanOrEqual(ACP_TEXT_BUDGET_BYTES);
  });

  it("offloads oversized (>160KB) single user text to 0o600 file without losing a single byte", () => {
    const offloadDir = makeTempDir("agy-oversized-user-");
    const hugeLines = Array.from(
      { length: 3500 },
      (_, i) => `Row-${i.toString().padStart(4, "0")}: 这是一段超长用户输入日志数据 payload-check`,
    ).join("\n");
    expect(Buffer.byteLength(hugeLines, "utf8")).toBeGreaterThan(ACP_TEXT_BUDGET_BYTES);

    const packed = packAgyPromptFrame({
      userBlocks: [{ type: "text", text: hugeLines }],
      offloadDir,
    });

    expect(packed).toHaveLength(1);
    const block = packed[0] as Extract<ContentBlock, { type: "text" }>;
    expect(Buffer.byteLength(block.text, "utf8")).toBeLessThanOrEqual(ACP_TEXT_BUDGET_BYTES);
    expect(block.text).not.toContain("\uFFFD");

    const match = /\[Full user input saved to ([^;]+); read it with read_file\]/.exec(block.text);
    expect(match).not.toBeNull();
    const savedPath = match![1]!;
    expect(existsSync(savedPath)).toBe(true);
    expect(readFileSync(savedPath, "utf8")).toBe(hugeLines);

    if (process.platform !== "win32") {
      expect(statSync(offloadDir).mode & 0o777).toBe(0o700);
      expect(statSync(savedPath).mode & 0o777).toBe(0o600);
    }
  });

  it("sequentially offloads base64 images when total frame exceeds 3 MiB while keeping remaining images inline", () => {
    const offloadDir = makeTempDir("agy-3mib-images-");
    const oneMegBytes = new Uint8Array(950 * 1024);
    const img1 = Buffer.from(oneMegBytes.fill(1)).toString("base64");
    const img2 = Buffer.from(oneMegBytes.fill(2)).toString("base64");
    const img3 = Buffer.from(oneMegBytes.fill(3)).toString("base64");

    const packed = packAgyPromptFrame({
      userBlocks: [
        { type: "image", mimeType: "image/png", data: img1 },
        { type: "image", mimeType: "image/jpeg", data: img2 },
        { type: "image", mimeType: "image/webp", data: img3 },
        { type: "text", text: "Compare these three screenshots" },
      ],
      offloadDir,
    });

    const serializedBytes = Buffer.byteLength(JSON.stringify(packed), "utf8");
    expect(serializedBytes).toBeLessThanOrEqual(ACP_FRAME_BUDGET_BYTES);

    // 前序超预算图片被按序落盘为文本提示，尾部仍在 3MiB 预算内的图片保持原生 image 块
    expect(packed[0]?.type).toBe("text");
    expect((packed[0] as { text: string }).text).toMatch(
      /^\[Attached image saved to .+\.png; inspect it with read_file\]$/,
    );
    expect(packed.some((b) => b.type === "image")).toBe(true);
  });

  it("offloads PDF/non-image attachments and handles audio capability in extractAgyPromptFromV3 without throwing", () => {
    const offloadDir = makeTempDir("agy-pdf-offload-");
    const pdfBytes = Buffer.from("%PDF-1.7\nfake-pdf-payload", "utf8");
    const audioBytes = Buffer.from("RIFF-fake-wav", "utf8");

    const extracted = extractAgyPromptFromV3(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Summarize this PDF and audio" },
            {
              type: "file",
              filename: "spec../../report.PDF",
              mediaType: "application/pdf",
              data: new Uint8Array(pdfBytes),
            },
            {
              type: "file",
              filename: "voice.wav",
              mediaType: "audio/wav",
              data: audioBytes.toString("base64"),
            },
          ],
        },
      ],
      { offloadDir, supportsAudio: true },
    );

    expect(extracted.userBlocks).toHaveLength(3);
    expect(extracted.userBlocks[0]).toEqual({
      type: "text",
      text: "Summarize this PDF and audio",
    });

    const pdfNotice = extracted.userBlocks[1] as Extract<ContentBlock, { type: "text" }>;
    const pdfMatch =
      /^\[Attached file \(application\/pdf\): (.+\.pdf) — use read_file to inspect\]$/.exec(
        pdfNotice.text,
      );
    expect(pdfMatch).not.toBeNull();
    expect(Buffer.from(readFileSync(pdfMatch![1]!))).toEqual(pdfBytes);

    expect(extracted.userBlocks[2]).toEqual({
      type: "audio",
      mimeType: "audio/wav",
      data: audioBytes.toString("base64"),
    });

    // 验证 24 小时过期卸载文件自动清理函数（且跳过并发写入中的 .tmp 临时文件）
    const staleFile = offloadAttachmentToDisk({
      data: new Uint8Array([9, 9, 9]),
      mediaType: "application/octet-stream",
      filename: "old.bin",
      offloadDir,
    });
    const activeTmpFile = path.join(offloadDir, ".inflight.bin.1234.1000.abcd.tmp");
    writeFileSync(activeTmpFile, "partial-write", { mode: 0o600 });
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(staleFile, twoDaysAgo, twoDaysAgo);
    utimesSync(activeTmpFile, twoDaysAgo, twoDaysAgo);
    return pruneExpiredOffloadFiles(offloadDir, Date.now()).then(() => {
      expect(existsSync(staleFile)).toBe(false);
      expect(existsSync(activeTmpFile)).toBe(true);
      expect(existsSync(pdfMatch![1]!)).toBe(true);
    });
  });

  it("supports fenceSlashCommands: false, keeps offloaded >160KB slash user-input pure without fence pollution, and offloads >3MiB audio blocks", () => {
    const offloadDir = makeTempDir("agy-slash-audio-");

    // isolated 请求关闭斜杠围栏时不包裹 [User message] ~~~
    const unfencedIsolated = packAgyPromptFrame({
      userBlocks: [{ type: "text", text: "/compact summarize recent tool calls" }],
      fenceSlashCommands: false,
      offloadDir,
    });
    expect(unfencedIsolated).toEqual([
      { type: "text", text: "/compact summarize recent tool calls" },
    ]);

    // 默认开启斜杠围栏且超 160KB 时：内联预览带斜杠围栏保护，但落盘文件 100% 为纯净无围栏原文
    const hugeSlashInput = `/plan ${Array.from(
      { length: 4000 },
      (_, idx) => `step-${idx}: 详细架构拆分与验证约束说明`,
    ).join("\n")}`;
    expect(Buffer.byteLength(hugeSlashInput, "utf8")).toBeGreaterThan(ACP_TEXT_BUDGET_BYTES);

    const packedHugeSlash = packAgyPromptFrame({
      userBlocks: [{ type: "text", text: hugeSlashInput }],
      fenceSlashCommands: true,
      offloadDir,
    });
    const textBlock = packedHugeSlash[0] as Extract<ContentBlock, { type: "text" }>;
    expect(textBlock.text.startsWith("[User message]\n~~~\n/plan ")).toBe(true);
    const savedMatch = /\[Full user input saved to ([^;]+); read it with read_file\]/.exec(
      textBlock.text,
    );
    expect(savedMatch).not.toBeNull();
    expect(readFileSync(savedMatch![1]!, "utf8")).toBe(hugeSlashInput);

    // 整帧超 3MiB 时同时支持卸载 audio base64 大块
    const oneMeg = new Uint8Array(1024 * 1024);
    const wav1 = Buffer.from(oneMeg.fill(7)).toString("base64");
    const wav2 = Buffer.from(oneMeg.fill(8)).toString("base64");
    const wav3 = Buffer.from(oneMeg.fill(9)).toString("base64");

    const packedAudio = packAgyPromptFrame({
      userBlocks: [
        { type: "audio", mimeType: "audio/wav", data: wav1 },
        { type: "audio", mimeType: "audio/mpeg", data: wav2 },
        { type: "audio", mimeType: "audio/wav", data: wav3 },
        { type: "text", text: "Transcribe these recordings" },
      ],
      offloadDir,
    });
    expect(Buffer.byteLength(JSON.stringify(packedAudio), "utf8")).toBeLessThanOrEqual(
      ACP_FRAME_BUDGET_BYTES,
    );
    expect(packedAudio[0]?.type).toBe("text");
    expect((packedAudio[0] as { text: string }).text).toMatch(
      /^\[Attached audio saved to .+\.wav; inspect it with read_file\]$/,
    );
    expect(packedAudio.some((b) => b.type === "audio")).toBe(true);
  });

  it("fences slash commands and emits placeholders for file attachments in prior user history, and unifies classifyAssistantMessageOrigin", () => {
    const history: V3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "/plan design database schema" },
          {
            type: "file",
            filename: "schema.pdf",
            mediaType: "application/pdf",
            data: "AAAA",
          },
          {
            type: "file",
            mediaType: "image/png",
            data: "BBBB",
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Drafted schema." }] },
    ];

    const formatted = formatConversationSlice(history, 0, history.length);
    expect(formatted).toContain("[User message]\n~~~\n/plan design database schema\n~~~");
    expect(formatted).toContain("[Prior attachment (application/pdf): schema.pdf]");
    expect(formatted).toContain("[Prior attachment (image/png): image/png]");

    expect(
      classifyAssistantMessageOrigin({
        role: "assistant",
        content: [{ type: "text", text: "plain reply" }],
      }),
    ).toBe("unknown");
    expect(
      classifyAssistantMessageOrigin({
        role: "assistant",
        providerID: "anthropic",
        content: [{ type: "text", text: "claude reply" }],
      } as unknown as V3Prompt[number]),
    ).toBe("foreign");
    expect(
      classifyAssistantMessageOrigin({
        role: "assistant",
        providerOptions: { antigravity: {} },
        content: [{ type: "text", text: "agy reply" }],
      } as unknown as V3Prompt[number]),
    ).toBe("agy");
  });
});

describe("AgySessionBindingStore compatibility, SessionTracker fork lineage & planStatefulAgyTurn", () => {
  it("supports bidirectional read/write between legacy plain UUID strings and JSON AgySessionBindingRecord", async () => {
    const rawBacking = new Map<string, string>();
    const store = new AgySessionBindingStore({
      get: async (k) => rawBacking.get(k),
      set: async (k, v) => {
        rawBacking.set(k, v);
      },
      remove: async (k) => {
        rawBacking.delete(k);
      },
    });

    // 模拟旧版本遗留的裸字符串存储格式
    rawBacking.set("agy-session:acct-1:oc-legacy:/repo", "legacy-agy-uuid");
    expect(await store.get("acct-1", "oc-legacy", "/repo")).toBe("legacy-agy-uuid");
    expect(await store.getRecord("acct-1", "oc-legacy", "/repo")).toEqual({
      agySessionId: "legacy-agy-uuid",
    });

    // 新版本写入完整结构化水位线记录，旧 get() 仍返回纯 UUID 字符串
    const fullRecord: AgySessionBindingRecord = {
      agySessionId: "modern-agy-uuid",
      watermarkCount: 4,
      boundaryFingerprint: "fp-1234",
      systemPromptHash: "hash-abcd",
      systemPromptUpdates: 2,
      compactionCount: 1,
    };
    await store.setRecord("acct-1", "oc-modern", "/repo", fullRecord);
    expect(await store.get("acct-1", "oc-modern", "/repo")).toBe("modern-agy-uuid");
    expect(await store.getRecord("acct-1", "oc-modern", "/repo")).toEqual(fullRecord);
  });

  it("tracks nested fork: { sessionID, boundary }, recordForked, and legacy forkSessionID in SessionTracker", () => {
    const tracker = new SessionTracker();
    tracker.recordSessionInfo({
      id: "forked-1",
      forkSessionID: "parent-root-1",
      directory: "/repo/a",
    });
    tracker.recordSessionInfo({
      id: "forked-2",
      metadata: { forkSessionID: "parent-root-2" },
    });
    tracker.recordSessionInfo({
      id: "forked-schema",
      fork: { sessionID: "parent-schema", boundary: { messageID: "msg-42" } },
      directory: "/repo/c",
    });
    tracker.recordForked({
      sessionID: "forked-event",
      parentID: "parent-event",
      boundary: { messageID: "msg-99" },
      directory: "/repo/d",
    });
    tracker.recordMoved("forked-1", "/repo/b");
    tracker.recordMoved("forked-schema", "/repo/c2");

    expect(tracker.getForkParentSessionId("forked-1")).toBe("parent-root-1");
    expect(tracker.getForkParentSessionId("forked-2")).toBe("parent-root-2");
    expect(tracker.getForkParentSessionId("forked-schema")).toBe("parent-schema");
    expect(tracker.getForkInfo("forked-schema")).toEqual({
      parentSessionID: "parent-schema",
      boundary: { messageID: "msg-42" },
    });
    expect(tracker.getForkParentSessionId("forked-event")).toBe("parent-event");
    expect(tracker.getForkInfo("forked-event")).toEqual({
      parentSessionID: "parent-event",
      boundary: { messageID: "msg-99" },
    });
    expect(tracker.isChildSession("forked-event")).toBe(false);
    expect(tracker.getForkInfo("unknown")).toBeUndefined();
    expect(tracker.getForkParentSessionId("unknown")).toBeUndefined();
  });

  it("skips pure AGY native turns in formatConversationSlice when skipAgyNativeAssistant is true", () => {
    const messages: V3Prompt = [
      { role: "user", content: [{ type: "text", text: "AGY turn question" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "agy:call-1",
            toolName: "read_file",
            input: { Path: "a.ts" },
            providerExecuted: true,
          },
          { type: "text", text: "AGY native answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Claude turn question" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "toolu_claude_1",
            toolName: "bash",
            input: { cmd: "git status" },
          },
          { type: "text", text: "Claude architectural review" },
        ],
      },
    ];

    const slice = formatConversationSlice(messages, 0, messages.length, {
      skipAgyNativeAssistant: true,
    });
    expect(slice).toBeDefined();
    expect(slice).not.toContain("AGY turn question");
    expect(slice).not.toContain("AGY native answer");
    expect(slice).toContain("[User]\nClaude turn question");
    expect(slice).toContain("[ToolCall bash:");
    expect(slice).toContain("Claude architectural review");
  });

  it("plans zero-redundancy continuation, AGY -> Claude -> AGY incremental sync, Compaction/Undo rotation, and capped 8x system updates", () => {
    // 1. 首轮 AGY 对话
    const turn1Prompt: V3Prompt = [
      { role: "system", content: "Role: Builder" },
      { role: "user", content: [{ type: "text", text: "Implement feature A" }] },
    ];
    const plan1 = planStatefulAgyTurn({
      prompt: turn1Prompt,
      systemPrompt: "Role: Builder",
    });
    expect(plan1.rotateSession).toBe(false);
    expect(plan1.contextResource).toBeUndefined();
    expect(plan1.systemUpdateText).toBeUndefined();

    let record: AgySessionBindingRecord = {
      agySessionId: "agy-sess-1",
      watermarkCount: plan1.nextWatermarkCount,
      boundaryFingerprint: plan1.nextBoundaryFingerprint,
      systemPromptHash: plan1.nextSystemPromptHash,
      systemPromptUpdates: plan1.nextSystemPromptUpdates,
      compactionCount: plan1.nextCompactionCount,
      pendingOwnTurn: plan1.nextPendingOwnTurn,
    };

    // 2. 正常 AGY 续聊（零冗余：即使上一轮 AGY 回复是纯文本无工具调用，也不产生增量 contextResource）
    const turn2Prompt: V3Prompt = [
      { role: "system", content: "Role: Builder" },
      { role: "user", content: [{ type: "text", text: "Implement feature A" }] },
      { role: "assistant", content: [{ type: "text", text: "Feature A implemented." }] },
      { role: "user", content: [{ type: "text", text: "<hindsight_memory>ephemeral</hindsight_memory>" }] },
      { role: "user", content: [{ type: "text", text: "Add unit tests for feature A" }] },
    ];
    const plan2 = planStatefulAgyTurn({
      prompt: turn2Prompt,
      systemPrompt: "Role: Builder",
      existingRecord: record,
    });
    expect(plan2.rotateSession).toBe(false);
    expect(plan2.contextResource).toBeUndefined();
    expect(plan2.systemUpdateText).toBeUndefined();

    record = {
      ...record,
      watermarkCount: plan2.nextWatermarkCount,
      boundaryFingerprint: plan2.nextBoundaryFingerprint,
      systemPromptHash: plan2.nextSystemPromptHash,
      systemPromptUpdates: plan2.nextSystemPromptUpdates,
      pendingOwnTurn: plan2.nextPendingOwnTurn,
    };

    // 3. AGY -> Claude -> AGY 增量补齐：中间切去 Claude 聊了一轮，再切回 AGY
    const afterClaudePrompt: V3Prompt = [
      { role: "system", content: "Role: Builder" },
      { role: "user", content: [{ type: "text", text: "Implement feature A" }] },
      { role: "assistant", content: [{ type: "text", text: "Feature A implemented." }] },
      { role: "user", content: [{ type: "text", text: "Add unit tests for feature A" }] },
      { role: "assistant", content: [{ type: "text", text: "AGY added unit tests." }] },
      { role: "user", content: [{ type: "text", text: "Claude, audit edge cases" }] },
      { role: "assistant", content: [{ type: "text", text: "Claude found 2 edge cases." }] },
      { role: "user", content: [{ type: "text", text: "Fix the 2 edge cases Claude found" }] },
    ];
    const plan3 = planStatefulAgyTurn({
      prompt: afterClaudePrompt,
      systemPrompt: "Role: Builder",
      existingRecord: record,
    });
    expect(plan3.rotateSession).toBe(false);
    expect(plan3.contextResource?.uri).toBe(INCREMENTAL_HISTORY_URI);
    expect(plan3.contextResource?.text).toContain("Claude, audit edge cases");
    expect(plan3.contextResource?.text).toContain("Claude found 2 edge cases.");
    expect(plan3.contextResource?.text).not.toContain("Feature A implemented.");
    expect(plan3.contextResource?.text).not.toContain("AGY added unit tests.");

    record = {
      ...record,
      watermarkCount: plan3.nextWatermarkCount,
      boundaryFingerprint: plan3.nextBoundaryFingerprint,
      systemPromptHash: plan3.nextSystemPromptHash,
      systemPromptUpdates: plan3.nextSystemPromptUpdates,
      pendingOwnTurn: plan3.nextPendingOwnTurn,
    };

    // 4. 中途多次切换 Agent（append-only systemUpdateText，严格封顶 8 次）
    const baseHistoryWithReply: V3Prompt = [
      ...afterClaudePrompt,
      { role: "assistant", content: [{ type: "text", text: "Fixed both edge cases." }] },
    ];
    for (let step = 1; step <= MAX_SYSTEM_PROMPT_UPDATES + 2; step += 1) {
      const nextRole = `Role: Specialist-${step}`;
      const turnPrompt: V3Prompt = [
        { role: "system", content: nextRole },
        ...baseHistoryWithReply.slice(1),
        { role: "user", content: [{ type: "text", text: `Follow-up ${step}` }] },
      ];
      const stepPlan = planStatefulAgyTurn({
        prompt: turnPrompt,
        systemPrompt: nextRole,
        existingRecord: record,
      });
      expect(stepPlan.rotateSession).toBe(false);
      if (step <= MAX_SYSTEM_PROMPT_UPDATES) {
        expect(stepPlan.systemUpdateText).toBe(
          `[OpenCode session instructions updated]\n${nextRole}`,
        );
        expect(stepPlan.nextSystemPromptUpdates).toBe(step);
      } else {
        expect(stepPlan.systemUpdateText).toBeUndefined();
        expect(stepPlan.nextSystemPromptUpdates).toBe(MAX_SYSTEM_PROMPT_UPDATES);
      }
      record = {
        ...record,
        systemPromptHash: stepPlan.nextSystemPromptHash,
        systemPromptUpdates: stepPlan.nextSystemPromptUpdates,
      };
    }

    // 5. Compaction（历史折叠变短）触发 rotateSession: true 并携带压缩后的完整前置上下文
    const compactedPrompt: V3Prompt = [
      { role: "system", content: "Role: Builder" },
      { role: "user", content: [{ type: "text", text: "[Compacted summary of turns 1-4]" }] },
      { role: "assistant", content: [{ type: "text", text: "Understood summary." }] },
      { role: "user", content: [{ type: "text", text: "Continue after compaction" }] },
    ];
    const compactedPlan = planStatefulAgyTurn({
      prompt: compactedPrompt,
      systemPrompt: "Role: Builder",
      existingRecord: record,
    });
    expect(compactedPlan.rotateSession).toBe(true);
    expect(compactedPlan.rotationReason).toBe("history_shrunk");
    expect(compactedPlan.contextResource?.text).toContain("[Compacted summary of turns 1-4]");
    expect(compactedPlan.nextCompactionCount).toBe(1);
    expect(compactedPlan.nextSystemPromptUpdates).toBe(0);

    // 6. Undo / Rewind（消息数相同但水位线内消息内容已改写 -> 边界指纹失配）触发 rotateSession: true
    const postCompactionRecord: AgySessionBindingRecord = {
      agySessionId: "agy-sess-2",
      watermarkCount: 3,
      boundaryFingerprint: computeMessageBoundaryFingerprint(compactedPrompt, 3),
      systemPromptHash: compactedPlan.nextSystemPromptHash,
      systemPromptUpdates: 0,
      compactionCount: 1,
    };
    const rewoundAndReplacedPrompt: V3Prompt = [
      { role: "system", content: "Role: Builder" },
      { role: "user", content: [{ type: "text", text: "Rewound user question (edited)" }] },
      { role: "assistant", content: [{ type: "text", text: "New reply after undo" }] },
      { role: "user", content: [{ type: "text", text: "Next question" }] },
    ];
    const undoPlan = planStatefulAgyTurn({
      prompt: rewoundAndReplacedPrompt,
      systemPrompt: "Role: Builder",
      existingRecord: postCompactionRecord,
    });
    expect(undoPlan.rotateSession).toBe(true);
    expect(undoPlan.rotationReason).toBe("boundary_mismatch");
    expect(undoPlan.contextResource?.text).toContain("Rewound user question (edited)");
  });

  it("emits bidirectional systemUpdateText across build (empty) -> plan -> build -> plan transitions", () => {
    expect(hashSystemPrompt(undefined)).toBe(EMPTY_SYSTEM_PROMPT_HASH);
    expect(hashSystemPrompt("   ")).toBe(EMPTY_SYSTEM_PROMPT_HASH);

    // 1. 默认 build 启动（去噪后 systemPrompt 为 undefined -> hash 为 "empty"）
    const p1: V3Prompt = [{ role: "user", content: [{ type: "text", text: "Start in build" }] }];
    const plan1 = planStatefulAgyTurn({ prompt: p1, systemPrompt: undefined });
    expect(plan1.nextSystemPromptHash).toBe(EMPTY_SYSTEM_PROMPT_HASH);
    expect(plan1.systemUpdateText).toBeUndefined();
    expect(plan1.nextSystemPromptUpdates).toBe(0);

    let record: AgySessionBindingRecord = {
      agySessionId: "agy-mode-switch",
      watermarkCount: plan1.nextWatermarkCount,
      boundaryFingerprint: plan1.nextBoundaryFingerprint,
      systemPromptHash: plan1.nextSystemPromptHash,
      systemPromptUpdates: plan1.nextSystemPromptUpdates,
      pendingOwnTurn: true,
    };

    // 2. build -> plan（自定义角色非空）必须立即产出 systemUpdateText 并递增计数
    const planRole = "You are in Plan mode. Do not modify files until the plan is approved.";
    const p2: V3Prompt = [
      ...p1,
      { role: "assistant", content: [{ type: "text", text: "Ready." }] },
      { role: "user", content: [{ type: "text", text: "Switch to plan mode" }] },
    ];
    const plan2 = planStatefulAgyTurn({
      prompt: p2,
      systemPrompt: planRole,
      existingRecord: record,
    });
    expect(plan2.systemUpdateText).toBe(`[OpenCode session instructions updated]\n${planRole}`);
    expect(plan2.nextSystemPromptUpdates).toBe(1);
    expect(plan2.nextSystemPromptHash).not.toBe(EMPTY_SYSTEM_PROMPT_HASH);

    record = {
      ...record,
      watermarkCount: plan2.nextWatermarkCount,
      boundaryFingerprint: plan2.nextBoundaryFingerprint,
      systemPromptHash: plan2.nextSystemPromptHash,
      systemPromptUpdates: plan2.nextSystemPromptUpdates,
      pendingOwnTurn: true,
    };

    // 3. plan -> build（切回空 systemPrompt）必须产出清空角色重置提示并写回 "empty"
    const p3: V3Prompt = [
      ...p2,
      { role: "assistant", content: [{ type: "text", text: "Here is the plan." }] },
      { role: "user", content: [{ type: "text", text: "Now execute in build mode" }] },
    ];
    const plan3 = planStatefulAgyTurn({
      prompt: p3,
      systemPrompt: undefined,
      existingRecord: record,
    });
    expect(plan3.systemUpdateText).toBe(
      "[OpenCode session instructions updated]\nCustom agent role instructions cleared; follow standard workspace rules.",
    );
    expect(plan3.nextSystemPromptUpdates).toBe(2);
    expect(plan3.nextSystemPromptHash).toBe(EMPTY_SYSTEM_PROMPT_HASH);

    record = {
      ...record,
      watermarkCount: plan3.nextWatermarkCount,
      boundaryFingerprint: plan3.nextBoundaryFingerprint,
      systemPromptHash: plan3.nextSystemPromptHash,
      systemPromptUpdates: plan3.nextSystemPromptUpdates,
      pendingOwnTurn: true,
    };

    // 4. build -> plan 再次切换仍准确产出 systemUpdateText
    const p4: V3Prompt = [
      ...p3,
      { role: "assistant", content: [{ type: "text", text: "Executed." }] },
      { role: "user", content: [{ type: "text", text: "Plan phase 2" }] },
    ];
    const plan4 = planStatefulAgyTurn({
      prompt: p4,
      systemPrompt: planRole,
      existingRecord: record,
    });
    expect(plan4.systemUpdateText).toBe(`[OpenCode session instructions updated]\n${planRole}`);
    expect(plan4.nextSystemPromptUpdates).toBe(3);
  });

  it("handles plain-text AGY turns without metadata via pendingOwnTurn while extracting subsequent plain-text Claude turns, and ignores empty assistant[] steer boundaries", async () => {
    const backing = new Map<string, string>();
    const store = new AgySessionBindingStore({
      get: async (k) => backing.get(k),
      set: async (k, v) => {
        backing.set(k, v);
      },
      remove: async (k) => {
        backing.delete(k);
      },
    });

    // 首轮运行期间含 maskDeliveredSteers 临时插入的空 assistant[] 占位边界
    const turn1SteeredPrompt: V3Prompt = [
      { role: "system", content: "Role: Coder" },
      { role: "assistant", content: [] },
      { role: "user", content: [{ type: "text", text: "Explain module X" }] },
    ];
    const turn1Plan = planStatefulAgyTurn({
      prompt: turn1SteeredPrompt,
      systemPrompt: "Role: Coder",
    });
    expect(turn1Plan.nextWatermarkCount).toBe(0);
    expect(turn1Plan.nextPendingOwnTurn).toBe(true);

    await store.setRecord("acct-1", "oc-steer-1", "/repo", {
      agySessionId: "agy-steer-uuid",
      watermarkCount: turn1Plan.nextWatermarkCount,
      boundaryFingerprint: turn1Plan.nextBoundaryFingerprint,
      systemPromptHash: turn1Plan.nextSystemPromptHash,
      systemPromptUpdates: turn1Plan.nextSystemPromptUpdates,
      compactionCount: turn1Plan.nextCompactionCount,
      pendingOwnTurn: turn1Plan.nextPendingOwnTurn,
    });
    const persistedAfterTurn1 = await store.getRecord("acct-1", "oc-steer-1", "/repo");
    expect(persistedAfterTurn1?.pendingOwnTurn).toBe(true);

    // 第二轮真实消息落定（空 assistant[] 已消失，AGY 回复为无工具/无 providerID 的纯文本）：零重复增量且无 boundary_mismatch
    const turn2Prompt: V3Prompt = [
      { role: "system", content: "Role: Coder" },
      { role: "user", content: [{ type: "text", text: "Explain module X" }] },
      { role: "assistant", content: [{ type: "text", text: "Module X manages ACP pooling." }] },
      { role: "assistant", content: [] },
      { role: "user", content: [{ type: "text", text: "What about module Y?" }] },
    ];
    const turn2Plan = planStatefulAgyTurn({
      prompt: turn2Prompt,
      systemPrompt: "Role: Coder",
      existingRecord: persistedAfterTurn1,
    });
    expect(turn2Plan.rotateSession).toBe(false);
    expect(turn2Plan.rotationReason).toBeUndefined();
    expect(turn2Plan.contextResource).toBeUndefined();
    expect(turn2Plan.nextWatermarkCount).toBe(3);

    await store.setRecord("acct-1", "oc-steer-1", "/repo", {
      agySessionId: "agy-steer-uuid",
      watermarkCount: turn2Plan.nextWatermarkCount,
      boundaryFingerprint: turn2Plan.nextBoundaryFingerprint,
      systemPromptHash: turn2Plan.nextSystemPromptHash,
      systemPromptUpdates: turn2Plan.nextSystemPromptUpdates,
      compactionCount: turn2Plan.nextCompactionCount,
      pendingOwnTurn: turn2Plan.nextPendingOwnTurn,
    });
    const persistedAfterTurn2 = await store.getRecord("acct-1", "oc-steer-1", "/repo");

    // 第三轮前先切去 Claude 进行了一轮纯文本对话（同样无工具、无 providerID），再切回 AGY：
    // 必须跳过 Turn 2 的 AGY 纯文本轮次，仅提取紧随其后的 Claude 纯文本增量轮次！
    const turn4BackToAgyPrompt: V3Prompt = [
      { role: "system", content: "Role: Coder" },
      { role: "user", content: [{ type: "text", text: "Explain module X" }] },
      { role: "assistant", content: [{ type: "text", text: "Module X manages ACP pooling." }] },
      { role: "user", content: [{ type: "text", text: "What about module Y?" }] },
      { role: "assistant", content: [{ type: "text", text: "AGY plain-text answer on Y." }] },
      { role: "user", content: [{ type: "text", text: "Claude, suggest a simpler abstraction" }] },
      { role: "assistant", content: [{ type: "text", text: "Claude plain-text suggestion." }] },
      { role: "user", content: [{ type: "text", text: "Apply Claude's suggestion" }] },
    ];
    const turn4Plan = planStatefulAgyTurn({
      prompt: turn4BackToAgyPrompt,
      systemPrompt: "Role: Coder",
      existingRecord: persistedAfterTurn2,
    });
    expect(turn4Plan.rotateSession).toBe(false);
    expect(turn4Plan.contextResource?.uri).toBe(INCREMENTAL_HISTORY_URI);
    expect(turn4Plan.contextResource?.text).toContain("Claude, suggest a simpler abstraction");
    expect(turn4Plan.contextResource?.text).toContain("Claude plain-text suggestion.");
    expect(turn4Plan.contextResource?.text).not.toContain("AGY plain-text answer on Y.");
    expect(turn4Plan.contextResource?.text).not.toContain("What about module Y?");

    // 验证 computeMessageBoundaryFingerprint 直接调用时亦忽略空 assistant[]
    expect(
      computeMessageBoundaryFingerprint(
        [
          { role: "system", content: "Role: Coder" },
          { role: "assistant", content: [] },
          { role: "user", content: [{ type: "text", text: "Explain module X" }] },
          { role: "assistant", content: [{ type: "text", text: "Module X manages ACP pooling." }] },
        ],
        3,
      ),
    ).toBe(
      computeMessageBoundaryFingerprint(
        [
          { role: "system", content: "Role: Coder" },
          { role: "user", content: [{ type: "text", text: "Explain module X" }] },
          { role: "assistant", content: [{ type: "text", text: "Module X manages ACP pooling." }] },
        ],
        3,
      ),
    );
  });
});
