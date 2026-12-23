import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgyQuotaMemo,
  AgyTurnNoticeCollector,
  classifyAgyTurnSoftError,
  extractInlineRetryNotice,
  parseResetDurationMs,
} from "../src/acp/notices.ts";
import {
  formatUnifiedFileDiff,
  TurnDiffTracker,
} from "../src/aisdk/diff-format.ts";
import {
  AGY_TOOL_CALL_ID_PREFIX,
  createAgyStreamBridge,
  resolveToolName,
} from "../src/aisdk/stream.ts";
import { StreamSanitizer } from "../src/aisdk/stream-sanitizer.ts";
import type { V3StreamPart } from "../src/aisdk/types.ts";
import { redactSecrets } from "../src/redact.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("redactSecrets", () => {
  it("redacts Bearer, Google OAuth access/refresh tokens, API keys, and JSON/query/env/header secrets", () => {
    const accessToken = "ya29.a0AfH6SMBx_secret-access-token.123456";
    const refreshToken = "1//0gAbCdEfGhIjKlMnOpQrStUvWxYz-987_654.321";
    const apiKey = "AIzaSyDaGmWKa4JsXZ-0123456789abcdefGHIJ";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

    const rawLog = [
      `Authorization: Bearer ${jwt}`,
      `oauth_access=${accessToken}`,
      `refresh=${refreshToken}`,
      `google_key=${apiKey}`,
      `{"access_token":"tok_json_1","refresh_token":"ref_json_2","client_secret":"cs_json_3","ok":true}`,
      `https://example.googleapis.com/v1/test?api_key=query_key_1&apikey=query_key_2&page=1`,
      `OPENAI_API_KEY=sk-env-secret-999`,
      `Cookie: SID=cookie_a; HSID=cookie_b; SSID=cookie_c`,
      `ratio 1/2 stays intact`,
    ].join("\n");

    const redacted = redactSecrets(rawLog);

    expect(redacted).not.toContain(accessToken);
    expect(redacted).not.toContain(refreshToken);
    expect(redacted).not.toContain(apiKey);
    expect(redacted).not.toContain(jwt);
    expect(redacted).not.toContain("tok_json_1");
    expect(redacted).not.toContain("ref_json_2");
    expect(redacted).not.toContain("cs_json_3");
    expect(redacted).not.toContain("query_key_1");
    expect(redacted).not.toContain("query_key_2");
    expect(redacted).not.toContain("sk-env-secret-999");
    expect(redacted).not.toContain("cookie_a");
    expect(redacted).not.toContain("cookie_b");

    expect(redacted).toContain("Authorization: Bearer [REDACTED]");
    expect(redacted).toContain(
      '{"access_token":"[REDACTED]","refresh_token":"[REDACTED]","client_secret":"[REDACTED]","ok":true}',
    );
    expect(redacted).toContain(
      "https://example.googleapis.com/v1/test?api_key=[REDACTED]&apikey=[REDACTED]&page=1",
    );
    expect(redacted).toContain("Cookie: [REDACTED]");
    expect(redacted).toContain("ratio 1/2 stays intact");
  });

  it("completely redacts Basic, Digest, Token, and Negotiate Authorization credentials without leaking trailing payloads", () => {
    const basicCred = "dXNlcjpwYXNz";
    const proxyBasicCred = "cHJveHk6c2VjcmV0";
    const tokenCred = "tok_live_9876543210abcdef";
    const negotiateCred = "YIIEpAYGKwYBBQUCoIIEmDCCBJQ=";
    const digestResp = "6629fae49393a05397450978507c4ef1";

    const rawAuthLog = [
      `Authorization: Basic ${basicCred}`,
      `Proxy-Authorization: Basic ${proxyBasicCred}`,
      `Authorization: Token ${tokenCred}`,
      `Authorization: Negotiate ${negotiateCred}`,
      `Authorization: Digest username="Mufasa", realm="api@host", nonce="dcd98b", uri="/v1", response="${digestResp}"`,
      `curl -H "Authorization: Basic ${basicCred}" https://api.example.com/v1`,
      `{"Authorization":"Basic ${basicCred}","status":401}`,
    ].join("\n");

    const redacted = redactSecrets(rawAuthLog);

    expect(redacted).not.toContain(basicCred);
    expect(redacted).not.toContain(proxyBasicCred);
    expect(redacted).not.toContain(tokenCred);
    expect(redacted).not.toContain(negotiateCred);
    expect(redacted).not.toContain(digestResp);
    expect(redacted).not.toContain("Mufasa");

    expect(redacted).toContain("Authorization: Basic [REDACTED]");
    expect(redacted).toContain("Proxy-Authorization: Basic [REDACTED]");
    expect(redacted).toContain("Authorization: Token [REDACTED]");
    expect(redacted).toContain("Authorization: Negotiate [REDACTED]");
    expect(redacted).toContain("Authorization: Digest [REDACTED]");
    expect(redacted).toContain('curl -H "Authorization: Basic [REDACTED]" https://api.example.com/v1');
    expect(redacted).toContain('{"Authorization":"Basic [REDACTED]","status":401}');
    expect(redactSecrets(redacted)).toBe(redacted);
  });
});

describe("StreamSanitizer", () => {
  const fullWakeupBlock = [
    "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.",
    "",
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-12-21T15:44:45Z sender=3bfeef62 priority=MESSAGE_PRIORITY_HIGH content=Subagent finished task",
    "</SYSTEM_MESSAGE>",
  ].join("\n");

  const standaloneWakeupBlock = [
    "<SYSTEM_MESSAGE>",
    "[Message] timestamp=2026-12-21T16:00:00Z sender=worker-1 content=Done",
    "</SYSTEM_MESSAGE>",
  ].join("\n");

  it("strips preamble and standalone <SYSTEM_MESSAGE> blocks across arbitrary chunk sizes (including 1-char)", () => {
    const payload = `Before.\n${fullWakeupBlock}\n\nMiddle!\n${standaloneWakeupBlock}\r\n\r\n\r\nAfter.`;
    const expected = "Before.\nMiddle!\n\r\nAfter.";

    for (const chunkSize of [1, 2, 3, 5, 11, 29, 64, payload.length]) {
      const sanitizer = new StreamSanitizer();
      let out = "";
      for (let i = 0; i < payload.length; i += chunkSize) {
        out += sanitizer.push(payload.slice(i, i + chunkSize));
      }
      out += sanitizer.flush();
      expect(out).toBe(expected);
    }
  });

  it("preserves normal prose discussing <SYSTEM_MESSAGE> and unclosed blocks at EOF", () => {
    const inlineDiscussion =
      "In AGY, `<SYSTEM_MESSAGE>` wraps wakeup payloads and `</SYSTEM_MESSAGE>` closes them.";
    const s1 = new StreamSanitizer();
    let out1 = "";
    for (const ch of inlineDiscussion) {
      out1 += s1.push(ch);
    }
    out1 += s1.flush();
    expect(out1).toBe(inlineDiscussion);

    const preambleDiscussion =
      "Why does AGY say `The following is a <SYSTEM_MESSAGE> not actually sent by the user` before `</SYSTEM_MESSAGE>`?";
    const s2 = new StreamSanitizer();
    expect(s2.push(preambleDiscussion) + s2.flush()).toBe(preambleDiscussion);

    const unclosedAtEof =
      "Answer start. <SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-21T00:00:00Z still open...";
    const s3 = new StreamSanitizer();
    let out3 = "";
    for (let i = 0; i < unclosedAtEof.length; i += 4) {
      out3 += s3.push(unclosedAtEof.slice(i, i + 4));
    }
    out3 += s3.flush();
    expect(out3).toBe(unclosedAtEof);
  });

  it("releases buffered content verbatim when exceeding maxBufferChars without closing tag", () => {
    const sanitizer = new StreamSanitizer({ maxBufferChars: 128 });
    const oversizedUnclosed = `<SYSTEM_MESSAGE>\n[Message] ${"x".repeat(200)}`;
    const emitted = sanitizer.push(oversizedUnclosed) + sanitizer.flush();
    expect(emitted).toBe(oversizedUnclosed);
  });
});

describe("notices: inline retry extraction, soft-error classification, and AgyQuotaMemo", () => {
  it("extracts inline retry notices across single and split chunks without polluting cleanText", () => {
    const single = extractInlineRetryNotice(
      "Hello\n⚠ API error (attempt 1/3): 429 RESOURCE_EXHAUSTED\nWorld",
    );
    expect(single.cleanText).toBe("Hello\nWorld");
    expect(single.notices).toEqual([
      "⚠ API error (attempt 1/3): 429 RESOURCE_EXHAUSTED",
    ]);
    expect(single.isRateLimited).toBe(true);

    const collector = new AgyTurnNoticeCollector();
    let out = "";
    out += collector.push("\n⚠ API error (att");
    out += collector.push("empt 2/3): 429 Too Many Requests, retrying in 2s\n");
    out += collector.push("Final clean answer.");
    out += collector.flush();

    expect(out).toBe("Final clean answer.");
    expect(collector.isRateLimited()).toBe(true);
    expect(collector.getLastNotice()).toContain("attempt 2/3");

    // 终态软错误 ⚠ 告警行同样被拦截进 notices，不作为普通正文吐给前端，且可由 classifyAgyTurnSoftError 通过 lastNotice 分级
    const terminalCases: Array<{
      line: string;
      expectedKind: "rate_limit" | "quota_exhausted" | "auth_required" | "executor_error";
      expectedCode?: number;
    }> = [
      {
        line: "⚠ RESOURCE_EXHAUSTED: per-minute rate limit reached",
        expectedKind: "rate_limit",
        expectedCode: 429,
      },
      {
        line: "⚠ Model quota reached for gemini-4-pro. Your quota resets in 2h30m.",
        expectedKind: "quota_exhausted",
        expectedCode: 429,
      },
      {
        line: "⚠ authentication required: invalid_grant",
        expectedKind: "auth_required",
        expectedCode: 401,
      },
      {
        line: "⚠ INTERNAL_ERROR (code 500): upstream crashed",
        expectedKind: "executor_error",
        expectedCode: 500,
      },
    ];

    for (const tc of terminalCases) {
      const c = new AgyTurnNoticeCollector();
      const visible = c.push(`${tc.line}\n`) + c.flush();
      expect(visible).toBe("");
      expect(c.getLastNotice()).toBe(tc.line);

      const classified = classifyAgyTurnSoftError({
        fullText: visible,
        hadThought: true,
        hadToolCalls: false,
        stopReason: "end_turn",
        lastNotice: c.getLastNotice(),
      });
      expect(classified?.kind).toBe(tc.expectedKind);
      if (tc.expectedCode !== undefined) {
        expect(classified?.statusCode).toBe(tc.expectedCode);
      }
    }

    // Markdown 围栏代码块中的 ⚠ 示例文本不应被误剥离或记入 notices
    const fenceCollector = new AgyTurnNoticeCollector();
    const fencedDoc =
      "Example error:\n```txt\n⚠ RESOURCE_EXHAUSTED (code 429): example\n```\nCheck retry policy.";
    const fencedOut = fenceCollector.push(fencedDoc) + fenceCollector.flush();
    expect(fencedOut).toBe(fencedDoc);
    expect(fenceCollector.getNotices()).toEqual([]);
  });

  it("parses quota reset durations including 153h38m14s and avoids false positives on normal technical discussion", () => {
    expect(parseResetDurationMs("153h38m14s")).toBe(
      (153 * 3600 + 38 * 60 + 14) * 1000,
    );
    expect(parseResetDurationMs("45m")).toBe(45 * 60 * 1000);
    expect(parseResetDurationMs("30s")).toBe(30 * 1000);

    // 模型经过思考后正常解释 429 RESOURCE_EXHAUSTED 与执行器错误，不应误判为软错误
    const normalAnswer = classifyAgyTurnSoftError({
      fullText:
        "When Google returns `429 RESOURCE_EXHAUSTED` or `agent executor error:`, check your retry backoff:\n```txt\n⚠ RESOURCE_EXHAUSTED (code 429): example\n```",
      hadThought: true,
      hadToolCalls: false,
      stopReason: "end_turn",
    });
    expect(normalAnswer).toBeUndefined();

    const quotaErr = classifyAgyTurnSoftError({
      fullText:
        "Model quota reached for claude-opus-4-6. Your quota resets in 153h38m14s.",
      hadThought: false,
      hadToolCalls: false,
      stopReason: "end_turn",
    });
    expect(quotaErr).toEqual({
      kind: "quota_exhausted",
      message:
        "Model quota reached for claude-opus-4-6. Your quota resets in 153h38m14s.",
      statusCode: 429,
      resetsInMs: 553_094_000,
    });

    const emptyWith429Notice = classifyAgyTurnSoftError({
      fullText: "   ",
      hadThought: false,
      hadToolCalls: false,
      stopReason: "end_turn",
      lastNotice: "⚠ API error (attempt 3/3): 429 RESOURCE_EXHAUSTED",
    });
    expect(emptyWith429Notice?.kind).toBe("rate_limit");
    expect(emptyWith429Notice?.statusCode).toBe(429);

    const emptyWithGenericNotice = classifyAgyTurnSoftError({
      fullText: "",
      hadThought: false,
      hadToolCalls: false,
      stopReason: "end_turn",
      lastNotice: "⚠ Upstream socket hang up, retrying...",
    });
    expect(emptyWithGenericNotice?.kind).toBe("empty_turn");
    expect(emptyWithGenericNotice?.message).toContain("last runtime notice:");

    const refusal = classifyAgyTurnSoftError({
      fullText: "",
      hadThought: false,
      hadToolCalls: false,
      stopReason: "refusal",
    });
    expect(refusal?.kind).toBe("refusal");

    const authErr = classifyAgyTurnSoftError({
      fullText: "⚠ authentication required: invalid_grant",
      hadThought: true,
      hadToolCalls: false,
      stopReason: "end_turn",
    });
    expect(authErr).toEqual({
      kind: "auth_required",
      message: "⚠ authentication required: invalid_grant",
      statusCode: 401,
    });

    const execErr = classifyAgyTurnSoftError({
      fullText: "⚠ INTERNAL_ERROR (code 500): upstream crashed",
      hadThought: false,
      hadToolCalls: true,
      stopReason: "end_turn",
    });
    expect(execErr).toEqual({
      kind: "executor_error",
      message: "⚠ INTERNAL_ERROR (code 500): upstream crashed",
      statusCode: 500,
    });
  });

  it("blocks exhausted (accountId, modelId) with statusCode=429 during cooldown and recovers after expiry or clearAccount", () => {
    const memo = new AgyQuotaMemo();
    const t0 = 1_700_000_000_000;

    memo.recordExhausted("acc-1", "gemini-2.5-pro", 60_000, "Quota reached", t0);

    const blocked = memo.checkBlocked("acc-1", "gemini-2.5-pro", t0 + 15_000);
    expect(blocked).toBeInstanceOf(Error);
    expect(blocked?.statusCode).toBe(429);
    expect(blocked?.message).toContain("45s");

    // 同账号其他模型与其他账号同模型均不受影响
    expect(memo.checkBlocked("acc-1", "gemini-2.5-flash", t0 + 15_000)).toBeUndefined();
    expect(memo.checkBlocked("acc-2", "gemini-2.5-pro", t0 + 15_000)).toBeUndefined();

    // 到期后自动解除冷却
    expect(memo.checkBlocked("acc-1", "gemini-2.5-pro", t0 + 60_000)).toBeUndefined();

    // clearAccount 立即清除指定账号冷却记录
    memo.recordExhausted("acc-1", "claude-sonnet", 120_000, "Quota reached", t0);
    expect(memo.checkBlocked("acc-1", "claude-sonnet", t0 + 1_000)).toBeDefined();
    memo.clearAccount("acc-1");
    expect(memo.checkBlocked("acc-1", "claude-sonnet", t0 + 1_000)).toBeUndefined();
  });
});

describe("formatUnifiedFileDiff & TurnDiffTracker", () => {
  it("formats unified diff with 3 context lines, truncates past maxLines, and handles >4000-line files fast", () => {
    const prefix = Array.from({ length: 2500 }, (_, i) => `const p${i} = ${i};`);
    const suffix = Array.from({ length: 2500 }, (_, i) => `const s${i} = ${i};`);
    const oldText = [...prefix, "const target = 1;", ...suffix].join("\n") + "\n";
    const newText = [...prefix, "const target = 2;", "const added = true;", ...suffix].join("\n") + "\n";

    const diff = formatUnifiedFileDiff({
      path: "src/big.ts",
      oldText,
      newText,
    });

    expect(diff).toContain("```diff");
    expect(diff).toContain("--- a/src/big.ts");
    expect(diff).toContain("+++ b/src/big.ts");
    expect(diff).toContain("@@ -2498,7 +2498,8 @@");
    expect(diff).toContain("-const target = 1;");
    expect(diff).toContain("+const target = 2;");
    expect(diff).toContain("+const added = true;");

    const manyNewLines = Array.from({ length: 30 }, (_, i) => `line_${i}`).join("\n");
    const truncated = formatUnifiedFileDiff({
      path: "src/many.ts",
      oldText: "",
      newText: manyNewLines,
      maxLines: 10,
    });
    expect(truncated).toContain("... (21 more diff lines)");
  });

  it("tracks incremental baselines across multiple edits without blocking git subprocesses or mixing uncommitted history", () => {
    const dir = createTempDir("agy-diff-tracker-");
    const filePath = join(dir, "app.ts");
    writeFileSync(filePath, "const a = 1;\nconst b = 2;\n", "utf8");

    const tracker = new TurnDiffTracker(dir);

    // 第一次编辑：预捕获旧文件，落盘后生成第一段 Diff
    tracker.captureBeforeEdit({ Path: "app.ts" });
    writeFileSync(filePath, "const a = 10;\nconst b = 2;\n", "utf8");
    const diff1 = tracker.resolveFallbackDiff("edit_file", { Path: "app.ts" });
    expect(diff1).toContain("-const a = 1;");
    expect(diff1).toContain("+const a = 10;");

    // 同回合第二次编辑：基线必须推进到第一次编辑后的内容，仅展示第二次增量改动
    tracker.captureBeforeEdit({ Path: "app.ts" });
    writeFileSync(filePath, "const a = 10;\nconst b = 20;\n", "utf8");
    const diff2 = tracker.resolveFallbackDiff("edit_file", { Path: "app.ts" });
    expect(diff2).not.toContain("-const a = 1;");
    expect(diff2).toContain("-const b = 2;");
    expect(diff2).toContain("+const b = 20;");

    // 二进制文件返回 undefined
    const binPath = join(dir, "blob.bin");
    writeFileSync(binPath, "hello\0world", "utf8");
    expect(tracker.resolveFallbackDiff("write_file", { Path: "blob.bin" })).toBeUndefined();

    // 新建文件：编辑前不存在，落盘后生成新增文件 Diff
    tracker.captureBeforeEdit(JSON.stringify({ Path: "created.ts" }));
    writeFileSync(join(dir, "created.ts"), "export const created = true;\n", "utf8");
    const createdDiff = tracker.resolveFallbackDiff("write_file", { Path: "created.ts" });
    expect(createdDiff).toContain("+export const created = true;");

    // 编辑前后磁盘内容一致时不回退 git HEAD，避免混入历史未提交改动
    const unchangedPath = join(dir, "unchanged.ts");
    writeFileSync(unchangedPath, "export const dirty = 1;\n", "utf8");
    tracker.captureBeforeEdit({ TargetFile: unchangedPath });
    expect(
      tracker.resolveFallbackDiff("replace_file_content", { TargetFile: unchangedPath }),
    ).toBeUndefined();
  });
});

describe("AgyStreamBridge upgrades: ghost fail suppression, cross-frame diff, tool naming, sanitizer & stats", () => {
  it("emits only 1 tool-call + tool-result on pending -> 'approved but never executed' -> completed and adopts concurrent same-tool diffs in FIFO order", () => {
    const parts: V3StreamPart[] = [];
    const bridge = createAgyStreamBridge((p) => parts.push(p));

    // 场景 1：尚未发射过 tool-call 就直接收到 ghost failed -> 彻底静默忽略
    bridge.onToolCallEvent({
      id: "ghost_uncalled",
      name: "run_command",
      status: "failed",
      rawOutput: "Tool call was approved but never executed",
      isUpdate: false,
    });

    // 场景 2：pending 帧延迟发射 tool-call；收到 ghost failed 后不留空工具框，由新 ID 唯一发射 1 对 tool-call/tool-result 并继承完整 Diff
    bridge.onToolCallEvent({
      id: "perm_1",
      name: "edit_file",
      title: "Edit src/index.ts",
      status: "pending",
      rawInput: { Path: "src/index.ts" },
      content: [
        {
          type: "diff",
          path: "src/index.ts",
          oldText: "const oldVal = 1;\n",
          newText: "const newVal = 2;\n",
        },
      ],
      isUpdate: false,
    });
    bridge.onToolCallEvent({
      id: "perm_1",
      name: "edit_file",
      title: "Edit src/index.ts",
      status: "failed",
      rawOutput: "Tool call approved but never executed",
      isUpdate: true,
    });
    bridge.onToolCallEvent({
      id: "exec_2",
      name: "edit_file",
      title: "Edit src/index.ts",
      status: "completed",
      content: [],
      isUpdate: false,
    });

    bridge.finish("end_turn");

    const toolCalls = parts.filter((p) => p.type === "tool-call");
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]).toMatchObject({
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}exec_2`,
      toolName: "edit_file",
      input: '{"Path":"src/index.ts"}',
    });

    const toolResults = parts.filter((p) => p.type === "tool-result");
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]?.isError).toBe(false);
    expect(String(toolResults[0]?.result)).toContain("```diff");
    expect(String(toolResults[0]?.result)).toContain("-const oldVal = 1;");
    expect(String(toolResults[0]?.result)).toContain("+const newVal = 2;");
    expect(bridge.getTurnStats().toolCallCount).toBe(1);

    // 场景 3：并发两个同名 edit_file 同时经历审批换 ID，按 FIFO 顺序精确领养各自 rawInput 与 Diff 绝不串台
    const fifoParts: V3StreamPart[] = [];
    const fifoBridge = createAgyStreamBridge((p) => fifoParts.push(p));

    fifoBridge.onToolCallEvent({
      id: "perm_a",
      name: "edit_file",
      title: "Edit src/a.ts",
      status: "pending",
      rawInput: { Path: "src/a.ts" },
      content: [
        {
          type: "diff",
          path: "src/a.ts",
          oldText: "export const a = 1;\n",
          newText: "export const a = 100;\n",
        },
      ],
      isUpdate: false,
    });
    fifoBridge.onToolCallEvent({
      id: "perm_b",
      name: "edit_file",
      title: "Edit src/b.ts",
      status: "pending",
      rawInput: { Path: "src/b.ts" },
      content: [
        {
          type: "diff",
          path: "src/b.ts",
          oldText: "export const b = 2;\n",
          newText: "export const b = 200;\n",
        },
      ],
      isUpdate: false,
    });
    fifoBridge.onToolCallEvent({
      id: "perm_a",
      name: "edit_file",
      status: "failed",
      rawOutput: "Tool call approved but never executed",
      isUpdate: true,
    });
    fifoBridge.onToolCallEvent({
      id: "perm_b",
      name: "edit_file",
      status: "failed",
      rawOutput: "Tool call approved but never executed",
      isUpdate: true,
    });
    fifoBridge.onToolCallEvent({
      id: "exec_a",
      name: "edit_file",
      status: "in_progress",
      isUpdate: false,
    });
    fifoBridge.onToolCallEvent({
      id: "exec_b",
      name: "edit_file",
      status: "in_progress",
      isUpdate: false,
    });
    fifoBridge.onToolCallEvent({
      id: "exec_a",
      name: "edit_file",
      status: "completed",
      content: [],
      isUpdate: true,
    });
    fifoBridge.onToolCallEvent({
      id: "exec_b",
      name: "edit_file",
      status: "completed",
      content: [],
      isUpdate: true,
    });
    fifoBridge.finish("end_turn");

    const fifoCalls = fifoParts.filter((p) => p.type === "tool-call");
    expect(fifoCalls).toHaveLength(2);
    expect(fifoCalls[0]).toMatchObject({
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}exec_a`,
      input: '{"Path":"src/a.ts"}',
    });
    expect(fifoCalls[1]).toMatchObject({
      toolCallId: `${AGY_TOOL_CALL_ID_PREFIX}exec_b`,
      input: '{"Path":"src/b.ts"}',
    });

    const fifoResults = fifoParts.filter((p) => p.type === "tool-result");
    expect(fifoResults).toHaveLength(2);
    expect(String(fifoResults[0]?.result)).toContain("--- a/src/a.ts");
    expect(String(fifoResults[0]?.result)).toContain("+export const a = 100;");
    expect(String(fifoResults[0]?.result)).not.toContain("src/b.ts");
    expect(String(fifoResults[1]?.result)).toContain("--- a/src/b.ts");
    expect(String(fifoResults[1]?.result)).toContain("+export const b = 200;");
    expect(String(fifoResults[1]?.result)).not.toContain("src/a.ts");
  });

  it("retains cross-frame diff on same toolCallId, falls back to TurnDiffTracker with cwd, and resolves high-fidelity tool names", () => {
    expect(
      resolveToolName({
        id: "1",
        name: "call_mcp_tool",
        meta: { mcp: { tool: "github/get_issue" } },
        isUpdate: false,
      } as Parameters<typeof resolveToolName>[0]),
    ).toBe("github/get_issue");

    expect(
      resolveToolName({
        id: "2",
        name: "call_mcp_tool",
        rawInput: { ServerName: "ida", ToolName: "decompile" },
        isUpdate: false,
      }),
    ).toBe("mcp:ida/decompile");

    expect(
      resolveToolName({
        id: "3",
        kind: "other",
        title: "Running search_web on docs",
        isUpdate: false,
      }),
    ).toBe("search_web");

    const dir = createTempDir("agy-stream-cwd-");
    const targetFile = join(dir, "hello.ts");
    writeFileSync(targetFile, "export const x = 1;\n", "utf8");

    const parts: V3StreamPart[] = [];
    const bridge = createAgyStreamBridge((p) => parts.push(p), { cwd: dir });

    // 无内联 diff 的原生 edit_file，通过 cwd TurnDiffTracker 还原真实 Diff
    bridge.onToolCallEvent({
      id: "edit_disk",
      name: "edit_file",
      status: "in_progress",
      rawInput: { Path: "hello.ts" },
      isUpdate: false,
    });
    writeFileSync(targetFile, "export const x = 42;\n", "utf8");
    bridge.onToolCallEvent({
      id: "edit_disk",
      name: "edit_file",
      status: "completed",
      isUpdate: true,
    });

    // 半截 <SYSTEM_MESSAGE 跨越 tool-call 边界时不被破坏，连同重试警告一并清洗
    bridge.onTextChunk("⚠ API error (attempt 1/3): 429 RESOURCE_EXHAUSTED\n");
    bridge.onTextChunk("Clean prefix. <SYSTEM_MES");
    bridge.onToolCallEvent({
      id: "read_1",
      title: "Run read_file",
      status: "completed",
      content: [{ text: "ok" }],
      isUpdate: false,
    });
    bridge.onTextChunk(
      "SAGE>\n[Message] timestamp=2026-12-21T00:00:00Z hidden wakeup\n</SYSTEM_MESSAGE>\nClean suffix.",
    );

    bridge.finish("end_turn");

    const stats = bridge.getTurnStats();
    expect(stats.fullText).toBe("Clean prefix. Clean suffix.");
    expect(stats.hasVisibleOutput).toBe(true);
    expect(stats.toolCallCount).toBe(2);
    expect(stats.lastNotice).toContain("attempt 1/3");

    const editResult = parts.find(
      (p): p is Extract<V3StreamPart, { type: "tool-result" }> =>
        p.type === "tool-result" && p.toolCallId === `${AGY_TOOL_CALL_ID_PREFIX}edit_disk`,
    );
    expect(editResult && String(editResult.result)).toContain("-export const x = 1;");
    expect(editResult && String(editResult.result)).toContain("+export const x = 42;");
  });
});
