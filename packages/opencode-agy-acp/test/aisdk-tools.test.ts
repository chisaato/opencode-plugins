import { describe, expect, it } from "vitest";
import { rewriteForeignHostedTools } from "../src/aisdk/history-compat.ts";
import { extractAgyPromptFromV3 } from "../src/aisdk/prompt.ts";
import {
  AGY_TOOL_CALL_ID_PREFIX,
  createAgyStreamBridge,
  toV3Usage,
} from "../src/aisdk/stream.ts";
import type { V3StreamPart } from "../src/aisdk/types.ts";
import { normalizeAgyUsage } from "../src/usage.ts";

describe("AgyStreamBridge (LanguageModelV3 tool & fragment lifecycle)", () => {
  it("streams interleaved thought, single providerExecuted tool-call/result, and text without duplicates", () => {
    const parts: V3StreamPart[] = [];
    const bridge = createAgyStreamBridge((p) => parts.push(p));

    bridge.onThoughtChunk("Inspecting files...");
    bridge.onToolCallEvent({
      id: "call_1",
      name: "read_file",
      kind: "read",
      title: "File package.json",
      status: "in_progress",
      rawInput: { Path: "/repo/package.json" },
      isUpdate: false,
    });
    // 重复的 pending / in_progress 状态更新不能重复发送 tool-call
    bridge.onToolCallEvent({
      id: "call_1",
      name: "read_file",
      kind: "read",
      title: "File package.json",
      status: "pending",
      isUpdate: true,
    });
    // 模拟 agy acp 实际返回的不带 type: "content" 的嵌套 content 结构
    bridge.onToolCallEvent({
      id: "call_1",
      name: "read_file",
      kind: "read",
      title: "File package.json",
      status: "completed",
      content: [{ content: { text: '{"name":"demo"}' } }],
      isUpdate: true,
    });
    bridge.onThoughtChunk("Got it.");
    bridge.onTextChunk("Done reading.");
    bridge.finish("end_turn", {
      inputTokens: 24099,
      outputTokens: 568,
      cachedReadTokens: 18695,
      cachedWriteTokens: 0,
      thoughtTokens: 263,
      totalTokens: 43362,
      contextUsedTokens: 22107,
    });

    const types = parts.map((p) => p.type);
    expect(types).toEqual([
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "tool-input-start",
      "tool-input-end",
      "tool-call",
      "tool-result",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
      "finish",
    ]);

    const toolCalls = parts.filter((p) => p.type === "tool-call");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toEqual({
      type: "tool-call",
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}call_1`,
      toolName: "read_file",
      input: '{"Path":"/repo/package.json"}',
      providerExecuted: true,
    });

    const toolResults = parts.filter((p) => p.type === "tool-result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]).toEqual({
      type: "tool-result",
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}call_1`,
      toolName: "read_file",
      result: '{"name":"demo"}',
      isError: false,
    });
  });

  it("emits isError=true for failed tools and auto-settles dangling tools before finish", () => {
    const parts: V3StreamPart[] = [];
    const bridge = createAgyStreamBridge((p) => parts.push(p));

    bridge.onToolCallEvent({
      id: "call_err",
      kind: "execute",
      title: "rm -rf /nope",
      status: "in_progress",
      isUpdate: false,
    });
    bridge.onToolCallEvent({
      id: "call_err",
      kind: "execute",
      title: "rm -rf /nope",
      status: "failed",
      rawOutput: { exitCode: 1, stderr: "Permission denied" },
      isUpdate: true,
    });

    bridge.onToolCallEvent({
      id: "call_dangling",
      name: "search_web",
      title: "Search docs",
      status: "in_progress",
      isUpdate: false,
    });

    bridge.finish("end_turn");

    const results = parts.filter((p) => p.type === "tool-result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}call_err`,
      toolName: "execute",
      isError: true,
      result: '{"exitCode":1,"stderr":"Permission denied"}',
    });
    expect(results[1]).toMatchObject({
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}call_dangling`,
      toolName: "search_web",
      isError: false,
      result: "Search docs",
    });
  });
});

describe("normalizeAgyUsage & toV3Usage", () => {
  it("handles real agy acp wire sample where inputTokens >= cachedReadTokens and scales to contextUsedTokens", () => {
    const raw = {
      inputTokens: 24099,
      outputTokens: 568,
      cachedReadTokens: 18695,
      cachedWriteTokens: 0,
      thoughtTokens: 263,
      totalTokens: 43362,
      contextUsedTokens: 22107,
    };
    const norm = normalizeAgyUsage(raw)!;
    expect(norm.promptTokens).toBe(22107);
    expect(norm.nonCachedInputTokens + norm.cachedReadTokens + norm.cachedWriteTokens).toBe(22107);
    expect(norm.cachedReadTokens).toBeGreaterThan(9000);
    expect(norm.nonCachedInputTokens).toBeGreaterThan(12000);
    expect(norm.outputTokens).toBe(568);
    expect(norm.reasoningTokens).toBe(263);
    expect(norm.visibleOutputTokens).toBe(305);

    const v3 = toV3Usage(raw);
    expect(v3.inputTokens.total).toBe(22107);
    expect(v3.outputTokens).toEqual({ total: 568, text: 305, reasoning: 263 });
  });

  it("caps multi-step accumulated usage to contextUsedTokens", () => {
    const norm = normalizeAgyUsage({
      inputTokens: 800_000,
      cachedReadTokens: 500_000,
      outputTokens: 10_000,
      totalTokens: 1_310_000,
      contextUsedTokens: 250_000,
    })!;
    expect(norm.promptTokens).toBe(250_000);
    expect(norm.nonCachedInputTokens + norm.cachedReadTokens).toBe(250_000);
  });
});

describe("rewriteForeignHostedTools", () => {
  it("rewrites agy-prefixed providerExecuted tool parts into text summaries while keeping other parts", () => {
    const messages = [
      {
        role: "user",
        content: [{ type: "text", text: "check status" }],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          {
            type: "tool-call",
            id: `${AGY_TOOL_CALL_ID_PREFIX}call_1`,
            name: "read_file",
            input: { Path: "a.ts" },
            providerExecuted: true,
          },
          {
            type: "tool-result",
            id: `${AGY_TOOL_CALL_ID_PREFIX}call_1`,
            name: "read_file",
            result: { type: "text", value: "ok" },
            providerExecuted: true,
          },
          {
            type: "tool-call",
            id: "native_call_2",
            name: "bash",
            input: { cmd: "ls" },
            providerExecuted: false,
          },
        ],
      },
    ];

    const rewritten = rewriteForeignHostedTools(messages);
    expect(rewritten[0]).toBe(messages[0]);
    const assistantContent = rewritten[1]!.content as Array<{ type: string; text?: string; id?: string }>;
    expect(assistantContent).toHaveLength(3);
    expect(assistantContent[0]).toEqual({ type: "text", text: "Let me check." });
    expect(assistantContent[1]).toEqual({
      type: "text",
      text: '[Tool read_file({"Path":"a.ts"}) -> ok]',
    });
    expect(assistantContent[2]).toMatchObject({ type: "tool-call", id: "native_call_2" });
  });
});

describe("extractAgyPromptFromV3", () => {
  it("merges trailing user messages, converts Uint8Array images, and formats prior history", () => {
    const imgBytes = Uint8Array.from([1, 2, 3, 4]);
    const payload = extractAgyPromptFromV3([
      { role: "system", content: "System rule" },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checked" },
          {
            type: "tool-call",
            toolCallId: "agy:1",
            toolName: "read_file",
            input: { Path: "x" },
            providerExecuted: true,
          },
        ],
      },
      { role: "user", content: [{ type: "text", text: "<hindsight_memory>mem</hindsight_memory>" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this" },
          { type: "file", mediaType: "image/png", data: imgBytes },
        ],
      },
    ]);

    expect(payload.systemPrompt).toBe("System rule");
    expect(payload.priorHistoryText).toContain("<prior_conversation_history>");
    expect(payload.priorHistoryText).toContain("[ToolCall read_file:");
    expect(payload.userBlocks).toEqual([
      { type: "text", text: "<hindsight_memory>mem</hindsight_memory>" },
      { type: "text", text: "Look at this" },
      { type: "image", mimeType: "image/png", data: Buffer.from(imgBytes).toString("base64") },
    ]);
  });
});
