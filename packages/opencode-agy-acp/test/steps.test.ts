import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgyStreamBridge } from "../src/aisdk/stream.ts";
import type { V3StreamPart } from "../src/aisdk/types.ts";
import {
  AgyStepsStore,
  computeStepCounts,
  formatStepSummary,
  formatStepsMarkdown,
  parseAgyStepsInput,
} from "../src/steps/index.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("AGY steps parsing and formatting", () => {
  it("parses valid update_steps payloads and normalizes statuses", () => {
    const parsed = parseAgyStepsInput({
      steps: [
        { title: "Step 1", status: "completed" },
        { title: "Step 2", status: "in_progress" },
        { title: "Step 3", status: "skipped" },
        { title: "Step 4", status: "failed" },
        { title: "Step 5", status: "unknown" },
        { title: "   ", status: "pending" },
      ],
    });
    expect(parsed).toEqual([
      { title: "Step 1", status: "done" },
      { title: "Step 2", status: "in_progress" },
      { title: "Step 3", status: "skipped" },
      { title: "Step 4", status: "failed" },
      { title: "Step 5", status: "pending" },
    ]);
    expect(parseAgyStepsInput({ steps: [] })).toBeNull();
    expect(parseAgyStepsInput(null)).toBeNull();
  });

  it("formats single-line summary and rich Markdown task list", () => {
    const steps = parseAgyStepsInput({
      steps: [
        { title: "Update Dockerfile", status: "done" },
        { title: "Build and verify image", status: "in_progress" },
        { title: "Clean old container", status: "skipped" },
        { title: "Smoke test", status: "failed" },
        { title: "Publish notes", status: "pending" },
      ],
    })!;

    expect(computeStepCounts(steps)).toEqual({
      total: 5,
      done: 1,
      inProgress: 1,
      pending: 1,
      skipped: 1,
      failed: 1,
    });
    expect(formatStepSummary(steps)).toBe("1/5 done · Build and verify image");

    const md = formatStepsMarkdown(steps);
    expect(md).toContain("**1/5 done** · 1 in progress · 1 pending · 1 skipped · 1 failed");
    expect(md).toContain("- [x] Update Dockerfile");
    expect(md).toContain("- [ ] **Build and verify image** `in progress`");
    expect(md).toContain("- [ ] ~~Clean old container~~ `skipped`");
    expect(md).toContain("- [ ] **Smoke test** `failed`");
    expect(md).toContain("- [ ] Publish notes");
  });
});

describe("AgyStepsStore persistence and pruning", () => {
  it("persists atomically, deduplicates identical revisions, and caps history & sessions", () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agy-steps-store-"));
    cleanupDirs.push(stateDir);
    const store = new AgyStepsStore({
      resolveStateDir: () => stateDir,
      maxSessions: 2,
      maxHistory: 2,
    });

    store.recordUpdate({
      sessionId: "ses_1",
      directory: "/repo/a",
      modelId: "gemini-3-pro",
      accountId: "default",
      callId: "c1",
      updatedAt: 100,
      steps: [
        { title: "Task A", status: "in_progress" },
        { title: "Task B", status: "pending" },
      ],
    });
    // Identical steps should not duplicate revision history
    store.recordUpdate({
      sessionId: "ses_1",
      callId: "c1b",
      updatedAt: 150,
      steps: [
        { title: "Task A", status: "in_progress" },
        { title: "Task B", status: "pending" },
      ],
    });
    store.recordUpdate({
      sessionId: "ses_1",
      callId: "c2",
      updatedAt: 200,
      steps: [
        { title: "Task A", status: "done" },
        { title: "Task B", status: "in_progress" },
      ],
    });
    const r3 = store.recordUpdate({
      sessionId: "ses_1",
      callId: "c3",
      updatedAt: 300,
      steps: [
        { title: "Task A", status: "done" },
        { title: "Task B", status: "done" },
      ],
    });
    expect(r3.history).toHaveLength(2);
    expect(r3.history[0]?.callId).toBe("c2");
    expect(r3.history[1]?.callId).toBe("c3");

    store.recordUpdate({
      sessionId: "ses_2",
      updatedAt: 250,
      steps: [{ title: "Other", status: "pending" }],
    });
    store.recordUpdate({
      sessionId: "ses_3",
      updatedAt: 400,
      steps: [{ title: "Newest", status: "done" }],
    });

    // maxSessions=2 evicts ses_2 (oldest updatedAt=250, while ses_1 is 300 and ses_3 is 400)
    const listed = store.listSessions();
    expect(listed.map((s) => s.sessionId)).toEqual(["ses_3", "ses_1"]);
    expect(store.getSession("ses_2")).toBeNull();

    expect(store.deleteSession("ses_1")).toBe(true);
    expect(store.deleteSession("ses_1")).toBe(false);
    expect(store.listSessions().map((s) => s.sessionId)).toEqual(["ses_3"]);

    store.clearAll();
    expect(store.listSessions()).toEqual([]);
  });

  it("writes isolated per-session files under steps/ and keeps special IDs inside stepsDir", () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agy-steps-per-session-"));
    cleanupDirs.push(stateDir);
    const store = new AgyStepsStore({ resolveStateDir: () => stateDir });

    store.recordUpdate({
      sessionId: "ses_a",
      updatedAt: 1000,
      steps: [{ title: "Alpha", status: "in_progress" }],
    });
    store.recordUpdate({
      sessionId: "ses_b",
      updatedAt: 2000,
      steps: [{ title: "Beta", status: "pending" }],
    });
    const weirdId = "../weird/session:id";
    store.recordUpdate({
      sessionId: weirdId,
      updatedAt: 3000,
      steps: [{ title: "Weird", status: "done" }],
    });

    expect(existsSync(path.join(stateDir, "steps.json"))).toBe(false);
    expect(existsSync(path.join(stateDir, "steps", "ses_a.json"))).toBe(true);
    expect(existsSync(path.join(stateDir, "steps", "ses_b.json"))).toBe(true);

    const weirdPath = store.sessionFilePath(weirdId);
    expect(path.dirname(weirdPath)).toBe(store.stepsDir);
    expect(path.basename(weirdPath)).toMatch(/^enc_[0-9a-f]{32}\.json$/);
    expect(existsSync(weirdPath)).toBe(true);
    expect(store.getSession(weirdId)?.steps[0]?.title).toBe("Weird");

    expect(store.deleteSession("ses_a")).toBe(true);
    expect(existsSync(path.join(stateDir, "steps", "ses_a.json"))).toBe(false);
    expect(existsSync(path.join(stateDir, "steps", "ses_b.json"))).toBe(true);
    expect(store.getSession("ses_b")?.steps[0]?.title).toBe("Beta");
  });

  it("prunes expired sessions by maxAgeMs and migrates legacy steps.json", () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agy-steps-migrate-"));
    cleanupDirs.push(stateDir);

    const legacyPath = path.join(stateDir, "steps.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        sessions: {
          ses_old: {
            sessionId: "ses_old",
            updatedAt: 1000,
            steps: [{ title: "Old task", status: "done" }],
          },
          ses_recent: {
            sessionId: "ses_recent",
            updatedAt: 5000,
            steps: [{ title: "Recent task", status: "in_progress" }],
          },
        },
      }),
      "utf8",
    );

    const store = new AgyStepsStore({
      resolveStateDir: () => stateDir,
      maxAgeMs: 2000,
    });

    const migrated = store.listSessions();
    expect(migrated.map((s) => s.sessionId)).toEqual(["ses_recent", "ses_old"]);
    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(path.join(stateDir, "steps", "ses_recent.json"))).toBe(true);

    const removed = store.prune(6000);
    expect(removed).toBe(1);
    expect(store.getSession("ses_old")).toBeNull();
    expect(store.getSession("ses_recent")?.steps[0]?.title).toBe("Recent task");

    const raw = JSON.parse(readFileSync(store.sessionFilePath("ses_recent"), "utf8")) as {
      sessionId: string;
    };
    expect(raw.sessionId).toBe("ses_recent");
  });
});

describe("AgyStreamBridge update_steps integration", () => {
  it("injects input.summary, emits Markdown tool-result, and notifies onStepsUpdate", () => {
    const parts: V3StreamPart[] = [];
    const captured: Array<{ callId: string; count: number }> = [];
    const bridge = createAgyStreamBridge((p) => parts.push(p), {
      onStepsUpdate: (steps, callId) => {
        captured.push({ callId, count: steps.length });
      },
    });

    bridge.onToolCallEvent({
      id: "call_steps",
      name: "update_steps",
      kind: "other",
      title: "Run update_steps",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Inspect codebase", status: "done" },
          { title: "Implement Steps UI", status: "in_progress" },
        ],
      },
      isUpdate: false,
    });
    bridge.onToolCallEvent({
      id: "call_steps",
      name: "update_steps",
      kind: "other",
      title: "Run update_steps",
      status: "completed",
      content: [{ content: { text: "Run update_steps" } }],
      isUpdate: true,
    });
    bridge.finish("end_turn");

    expect(captured).toEqual([{ callId: "call_steps", count: 2 }]);
    const call = parts.find((p) => p.type === "tool-call");
    expect(call).toBeDefined();
    const parsedInput = JSON.parse((call as { input: string }).input) as {
      summary: string;
      steps: unknown[];
    };
    expect(parsedInput.summary).toBe("1/2 done · Implement Steps UI");
    expect(parsedInput.steps).toHaveLength(2);

    const result = parts.find((p) => p.type === "tool-result") as {
      result: unknown;
      isError: boolean;
    };
    expect(result.isError).toBe(false);
    expect(String(result.result)).toContain("- [x] Inspect codebase");
    expect(String(result.result)).toContain("- [ ] **Implement Steps UI** `in progress`");
  });
});
