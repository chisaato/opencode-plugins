import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk/unstable";
import { QuestionToolBridge } from "../src/acp/question-bridge.ts";
import { AgySessionPool } from "../src/acp/pool.ts";
import { AgyAcpClient } from "../src/acp/client.ts";
import {
  dispatchSteer,
  failPendingSteers,
  maskDeliveredSteers,
  STEER_METADATA,
  type SteerDelivery,
} from "../src/acp/steer.ts";
import { AgyLanguageModel, type AgyLanguageModelDeps } from "../src/aisdk/language-model.ts";
import { extractAgyPromptFromV3 } from "../src/aisdk/prompt.ts";
import { SESSION_HEADER } from "../src/constants.ts";
import type { V3Prompt, V3StreamPart } from "../src/aisdk/types.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function form(multiple = false): CreateElicitationRequest {
  const choices = [{ const: "id-a", title: "Alpha" }, { const: "id-b", title: "Beta" }];
  return {
    sessionId: "acp-session", mode: "form", message: "Choose", requestedSchema: {
      type: "object", properties: {
        q1: multiple ? { type: "array", title: "Choose", items: { anyOf: choices } }
          : { type: "string", title: "Choose", oneOf: choices },
        q1_other: { type: "string", title: "Other" },
      },
    },
  } as CreateElicitationRequest;
}
function call(parts: V3StreamPart[]) {
  const part = parts.find((p) => p.type === "tool-call");
  if (!part || part.type !== "tool-call") throw new Error("missing tool call");
  expect(typeof part.input).toBe("string");
  return part.toolCallId;
}
afterEach(() => vi.restoreAllMocks());

describe("native question elicitation", () => {
  it.each([false, true])("maps labels to original IDs, including array anyOf (%s)", async (multiple) => {
    const bridge = new QuestionToolBridge();
    const parts: V3StreamPart[] = [];
    const response = bridge.handle(form(multiple), (p) => parts.push(p), Symbol(), "s1");
    const id = call(parts);
    const toolCall = parts.find((p) => p.type === "tool-call");
    const parsedInput = JSON.parse((toolCall as Extract<V3StreamPart, { type: "tool-call" }>).input);
    expect(parsedInput.questions[0].options).toEqual([
      { label: "Alpha", description: "" },
      { label: "Beta", description: "" },
    ]);
    bridge.onToolSuccess({ id, sessionID: "s1", metadata: { answers: [multiple ? ["Alpha", "Beta"] : ["Beta"]] } });
    expect(await response).toEqual({
      action: "accept", content: { q1: multiple ? ["id-a", "id-b"] : "id-b" },
    });
    bridge.onToolFailed({ id, sessionID: "s1" });
  });

  it("maps write-in to q1_other and never selects the first option for empty answers", async () => {
    const bridge = new QuestionToolBridge();
    for (const [answers, content] of [
      [["my own choice"], { q1_other: "my own choice" }],
      [[], {}],
      [["Beta", "details"], { q1: "id-b", q1_other: "details" }],
    ] as const) {
      const parts: V3StreamPart[] = [];
      const response = bridge.handle(form(), (p) => parts.push(p), Symbol(), "s1");
      bridge.onToolSuccess({ id: call(parts), sessionID: "s1", metadata: { answers: [answers] } });
      expect(await response).toEqual({ action: "accept", content });
    }
  });

  it("maps multiple questions and enum schemas by original property names", async () => {
    const bridge = new QuestionToolBridge();
    const parts: V3StreamPart[] = [];
    const response = bridge.handle({
      sessionId: "acp-session", mode: "form", message: "Choose",
      requestedSchema: { type: "object", properties: {
        q1: { type: "string", enum: ["first", "second"] },
        q1_other: { type: "string" },
        q2: { type: "array", items: { oneOf: [{ const: "second-a", title: "Alpha" }, { const: "second-b", title: "Beta" }] } },
        q2_other: { type: "string" },
      } },
    } as CreateElicitationRequest, (part) => parts.push(part), Symbol(), "s1");
    bridge.onToolSuccess({ id: call(parts), sessionID: "s1", metadata: { answers: [["second"], ["Beta", "custom"]] } });
    expect(await response).toEqual({ action: "accept", content: {
      q1: "second", q2: ["second-b"], q2_other: "custom",
    } });
  });

  it("isolates sessions and cancellation scopes; failures and malformed answers cancel", async () => {
    const bridge = new QuestionToolBridge();
    const scope = Symbol();
    const one: V3StreamPart[] = [];
    const two: V3StreamPart[] = [];
    const response1 = bridge.handle(form(), (p) => one.push(p), scope, "s1");
    const response2 = bridge.handle(form(), (p) => two.push(p), Symbol(), "s2");
    const id = call(one);
    bridge.onToolSuccess({ id, sessionID: "s2", metadata: { answers: [["Alpha"]] } });
    bridge.cancel(scope);
    expect(await response1).toEqual({ action: "cancel" });
    bridge.onToolFailed({ id: call(two), sessionID: "s2" });
    expect(await response2).toEqual({ action: "cancel" });
    const three: V3StreamPart[] = [];
    const response3 = bridge.handle(form(), (p) => three.push(p), Symbol(), "s1");
    bridge.onToolSuccess({ id: call(three), sessionID: "s1", metadata: { answers: [[] , []] } });
    expect(await response3).toEqual({ action: "cancel" });
  });

  it("declines unsupported fields rather than silently discarding them", async () => {
    const bridge = new QuestionToolBridge();
    expect(await bridge.handle({
      sessionId: "acp-session", mode: "form", message: "unknown", requestedSchema: { type: "object", properties: { unsupported: { type: "number" } } },
    } as CreateElicitationRequest, () => { throw new Error("must not emit"); }, Symbol())).toEqual({ action: "decline" });
  });

  it("unblocks native form cancellation before core can publish tool failure", async () => {
    const bridge = new QuestionToolBridge();
    const scope = Symbol();
    const parts: V3StreamPart[] = [];
    const response = bridge.handle(form(), (part) => parts.push(part), scope, "s1");
    const id = call(parts);
    const toolCall = parts.find((p) => p.type === "tool-call");
    const parsedInput = JSON.parse((toolCall as Extract<V3StreamPart, { type: "tool-call" }>).input);
    expect(parsedInput.questions[0].options).toEqual([
      { label: "Alpha", description: "" },
      { label: "Beta", description: "" },
    ]);
    bridge.onFormCreated({ form: { id: "form-1", sessionID: "s1", metadata: { kind: "question", tool: { id } } } });
    bridge.onFormCancelled({ id: "form-1", sessionID: "s2" });
    bridge.onFormCancelled({ id: "form-1", sessionID: "s1" });
    expect(await response).toEqual({ action: "cancel" });
    bridge.onToolFailed({ id, sessionID: "s1" });
    bridge.cancel(scope);
  });

  it("unblocks permission rejection before form.created and isolates sessions", async () => {
    const bridge = new QuestionToolBridge();
    const parts1: V3StreamPart[] = [];
    const parts2: V3StreamPart[] = [];
    const response1 = bridge.handle(form(), (part) => parts1.push(part), Symbol(), "s1");
    const response2 = bridge.handle(form(), (part) => parts2.push(part), Symbol(), "s2");
    const id1 = call(parts1);
    const id2 = call(parts2);
    bridge.onPermissionAsked({ id: "perm-1", sessionID: "s1", source: { type: "tool", messageID: "m1", id: id1 } });
    bridge.onPermissionAsked({ id: "perm-2", sessionID: "s2", source: { type: "tool", messageID: "m2", id: id2 } });
    bridge.onPermissionReplied({ requestID: "perm-1", sessionID: "s2", reply: "reject" });
    bridge.onPermissionReplied({ requestID: "perm-2", sessionID: "s2", reply: "once" });
    bridge.onPermissionReplied({ requestID: "perm-1", sessionID: "s1", reply: "reject" });
    expect(await response1).toEqual({ action: "cancel" });
    bridge.cancelSession("s2");
    expect(await response2).toEqual({ action: "cancel" });
  });
});

describe("steer admission and replay boundaries", () => {
  it("tags before dispatch, deduplicates per message, and restores failed delivery to the queue", async () => {
    const deliveries = new Map<string, SteerDelivery>();
    const response = deferred<void>();
    const failure = vi.fn();
    let tagged = false;
    const send = vi.fn(() => {
      expect(tagged).toBe(true);
      expect(deliveries.get("s1:m1")?.state).toBe("pending");
      return response.promise;
    });
    dispatchSteer("s1:m1", deliveries, () => { tagged = true; }, send, failure);
    dispatchSteer("s1:m1", deliveries, () => { throw new Error("duplicate"); }, send, failure);
    expect(send).toHaveBeenCalledTimes(1);
    expect(deliveries.get("s1:m1")?.state).toBe("pending");
    const message = { role: "user", content: [{ type: "text", text: "retry normally" }], metadata: { [STEER_METADATA]: "s1:m1" } };
    expect(maskDeliveredSteers([message], deliveries)[0]?.role).toBe("assistant");
    response.reject(new Error("transport failed"));
    await response.promise.catch(() => undefined);
    expect(maskDeliveredSteers([message], deliveries)[0]?.role).toBe("user");
    expect(failure).toHaveBeenCalledTimes(1);
    dispatchSteer("s1:m2", deliveries, () => undefined, () => undefined, failure);
    expect(deliveries.get("s1:m2")?.state).toBe("failed");
    dispatchSteer("s1:m3", deliveries, () => undefined, () => { throw new Error("sync failure"); }, failure);
    expect(deliveries.get("s1:m3")?.state).toBe("failed");
  });

  it("bypasses an unresolved serial turn and admits concurrent steer requests immediately", async () => {
    vi.spyOn(AgyAcpClient.prototype, "isAlive", "get").mockReturnValue(true);
    vi.spyOn(AgyAcpClient.prototype, "close").mockResolvedValue();
    const pool = new AgySessionPool();
    const started = deferred<void>();
    const release = deferred<void>();
    const turn = pool.runInSession("s1", "/repo", false, async () => {
      started.resolve();
      await release.promise;
    });
    await started.promise;
    const first = deferred<void>();
    const second = deferred<void>();
    const sent = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = pool.steerInSession("s1", "/repo", undefined, sent);
    const b = pool.steerInSession("s1", "/repo", undefined, sent);
    expect(a.handled && a.result).toBe(first.promise);
    expect(b.handled && b.result).toBe(second.promise);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(pool.steerInSession("other", "/repo", undefined, sent)).toEqual({ handled: false });
    first.resolve();
    second.resolve();
    release.resolve();
    await turn;
    await pool.closeAll();
  });

  it("keeps a boundary instead of exposing old users; failures and next real users survive", () => {
    const deliveries = new Map<string, SteerDelivery>([["s1:m2", { state: "pending" }]]);
    const messages = [
      { role: "user", content: [{ type: "text", text: "old user" }] },
      { role: "user", content: [{ type: "text", text: "steer" }], metadata: { [STEER_METADATA]: "s1:m2" } },
    ];
    const masked = maskDeliveredSteers(messages, deliveries) as V3Prompt;
    expect(extractAgyPromptFromV3(masked).userBlocks).toEqual([]);
    expect(extractAgyPromptFromV3([...masked, { role: "user", content: [{ type: "text", text: "next" }] }]).userBlocks)
      .toEqual([{ type: "text", text: "next" }]);
    deliveries.get("s1:m2")!.state = "failed";
    expect(maskDeliveredSteers(messages, deliveries)).toEqual(messages);
    expect(maskDeliveredSteers([{ ...messages[1]!, metadata: { [STEER_METADATA]: "s2:m2" } }], deliveries)[0]?.role).toBe("user");
    deliveries.get("s1:m2")!.state = "delivered";
    const history = [...messages, { role: "assistant", content: [{ type: "text", text: "answer" }] }];
    expect(maskDeliveredSteers(history, deliveries)).toEqual(history);
  });

  it("rejects unsupported attachments explicitly", () => {
    expect(() => extractAgyPromptFromV3([{ role: "user", content: [
      { type: "file", mediaType: "application/pdf", data: "pdf", filename: "document.pdf" },
    ] }])).toThrow("AGY ACP does not support this attachment: document.pdf");
  });

  it("does not let a later delivered steer hide an earlier failed steer", () => {
    const deliveries = new Map<string, SteerDelivery>([
      ["s:m1", { state: "failed" }], ["s:m2", { state: "delivered" }],
    ]);
    const messages = [
      { role: "user", content: [{ type: "text", text: "old" }] },
      { role: "user", content: [{ type: "text", text: "retry" }], metadata: { [STEER_METADATA]: "s:m1" } },
      { role: "user", content: [{ type: "text", text: "already delivered" }], metadata: { [STEER_METADATA]: "s:m2" } },
      { role: "user", content: [{ type: "text", text: "new" }] },
    ];
    expect(extractAgyPromptFromV3(maskDeliveredSteers(messages, deliveries) as V3Prompt).userBlocks)
      .toEqual([{ type: "text", text: "retry" }, { type: "text", text: "new" }]);
  });
});

function modelFixture(prompt: (client: AgyAcpClient, blocks: unknown, options: Parameters<AgyAcpClient["prompt"]>[1]) => Promise<{ stopReason: string }>) {
  const bridge = new QuestionToolBridge();
  let handler: Parameters<AgyAcpClient["setElicitationHandler"]>[0];
  const client = {
    setElicitationHandler: vi.fn((value) => { handler = value; }),
    prompt: vi.fn((blocks, options) => prompt(client as unknown as AgyAcpClient, blocks, options)),
    cancel: vi.fn().mockResolvedValue(undefined),
  };
  const deps = {
    pool: { runInSession: vi.fn(async (_s, _d, _i, fn) => fn(client)) },
    accountStore: { resolveAccount: () => ({ id: "account" }) },
    defaultDirectory: "/repo", questionBridge: bridge,
  } as unknown as AgyLanguageModelDeps;
  return { model: new AgyLanguageModel("model", deps), bridge, client,
    elicit: () => {
      if (!handler) throw new Error("no handler");
      return handler(form());
    } };
}
const userPrompt: V3Prompt = [{ role: "user", content: [{ type: "text", text: "ask" }] }];

describe("provider turn lifecycle", () => {
  it("keeps the stream live across a question, flushes answer text and finish, skips only the empty continuation", async () => {
    let elicit!: () => ReturnType<NonNullable<Parameters<AgyAcpClient["setElicitationHandler"]>[0]>>;
    let turns = 0;
    const fixture = modelFixture(async (_client, _blocks, options) => {
      if (++turns > 1) return { stopReason: "end_turn" };
      options.callbacks.onTextChunk?.("before");
      expect(await elicit()).toEqual({ action: "accept", content: { q1: "id-b" } });
      options.callbacks.onTextChunk?.("after");
      return { stopReason: "end_turn" };
    });
    elicit = fixture.elicit;
    const { stream } = await fixture.model.doStream({ prompt: userPrompt, headers: { [SESSION_HEADER]: "s1" } });
    const parts: V3StreamPart[] = [];
    for await (const part of stream) {
      parts.push(part);
      if (part.type === "tool-call" && part.toolName === "question") {
        expect(parts.some((p) => p.type === "finish")).toBe(false);
        fixture.bridge.onToolSuccess({ id: part.toolCallId, sessionID: "s1", metadata: { answers: [["Beta"]] } });
      }
    }
    expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")).toBe("beforeafter");
    expect(parts.filter((p) => p.type === "finish")).toHaveLength(1);
    expect(parts.filter((p) => p.type === "text-end")).toHaveLength(1);
    const continuation: V3Prompt = [...userPrompt, { role: "assistant", content: [{ type: "tool-call", toolCallId: "q", toolName: "question", input: "{}" }] }];
    await fixture.model.doGenerate({ prompt: continuation });
    expect(fixture.client.prompt).toHaveBeenCalledTimes(1);
    // A real user after the tool boundary starts a new ACP prompt.
    await fixture.model.doGenerate({ prompt: [...continuation, { role: "user", content: [{ type: "text", text: "next" }] }] });
    expect(fixture.client.prompt).toHaveBeenCalledTimes(2);
    const secondCall = fixture.client.prompt.mock.calls[1]!;
    expect(secondCall[0]).toEqual([{ type: "text", text: "next" }]);
  });

  it("propagates provider failures without closing before erroring", async () => {
    const fixture = modelFixture(async () => { throw new Error("provider failed"); });
    await expect(fixture.model.doGenerate({ prompt: userPrompt })).rejects.toThrow("provider failed");
    expect(fixture.client.setElicitationHandler).toHaveBeenLastCalledWith(null);
  });

  it("abort cancels ACP and releases an outstanding question exactly once", async () => {
    let response!: Promise<unknown>;
    const started = deferred<void>();
    const fixture = modelFixture(async () => {
      response = fixture.elicit();
      started.resolve();
      await response;
      return { stopReason: "cancelled" };
    });
    const abort = new AbortController();
    const { stream } = await fixture.model.doStream({ prompt: userPrompt, abortSignal: abort.signal });
    const reader = stream.getReader();
    await reader.read();
    await started.promise;
    abort.abort(new Error("stopped"));
    await expect(reader.read()).rejects.toThrow("stopped");
    expect(await response).toEqual({ action: "cancel" });
    expect(fixture.client.cancel).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(fixture.client.setElicitationHandler).toHaveBeenLastCalledWith(null));
  });

  it("reader cancellation releases a question, and pre-abort never starts a provider prompt", async () => {
    let response!: Promise<unknown>;
    const started = deferred<void>();
    const fixture = modelFixture(async () => {
      response = fixture.elicit();
      started.resolve();
      await response;
      return { stopReason: "cancelled" };
    });
    const { stream } = await fixture.model.doStream({ prompt: userPrompt });
    await started.promise;
    await stream.cancel();
    expect(await response).toEqual({ action: "cancel" });
    expect(fixture.client.cancel).toHaveBeenCalledTimes(1);
    const abort = new AbortController();
    abort.abort(new Error("already stopped"));
    await expect(fixture.model.doGenerate({ prompt: userPrompt, abortSignal: abort.signal })).rejects.toThrow("already stopped");
    expect(fixture.client.prompt).toHaveBeenCalledTimes(1);
  });

  it("allows retrying failed steers and steers active turn even if active account switched", async () => {
    const deliveries = new Map<string, SteerDelivery>();
    let tagged = 0;
    let attempt = 0;
    dispatchSteer(
      "s1:m1",
      deliveries,
      () => {
        tagged += 1;
      },
      () => {
        attempt += 1;
        return attempt === 1 ? Promise.reject(new Error("transient")) : Promise.resolve();
      },
      () => {},
    );
    await vi.waitFor(() => expect(deliveries.get("s1:m1")?.state).toBe("failed"));

    dispatchSteer(
      "s1:m1",
      deliveries,
      () => {
        tagged += 1;
      },
      () => {
        attempt += 1;
        return Promise.resolve();
      },
      () => {},
    );
    await vi.waitFor(() => expect(deliveries.get("s1:m1")?.state).toBe("delivered"));
    expect(attempt).toBe(2);
    expect(tagged).toBe(2);

    const pool = new AgySessionPool();
    const started = deferred<void>();
    const release = deferred<void>();
    const steered: string[] = [];
    const acctA = {
      id: "acct-a",
      label: "A",
      isDefault: false,
      home: "/tmp/a",
      env: {},
      loginCommand: "agy acp --login",
    };
    const acctB = {
      id: "acct-b",
      label: "B",
      isDefault: false,
      home: "/tmp/b",
      env: {},
      loginCommand: "agy acp --login",
    };

    const runPromise = pool.runInSession(
      "s-steer",
      "/repo",
      false,
      async (client) => {
        Object.assign(client, {
          closed: false,
          child: { exitCode: null, kill: vi.fn() },
          steerPrompt: async () => {
            steered.push("ok");
          },
        });
        started.resolve();
        await release.promise;
      },
      acctA,
    );

    await started.promise;
    const res = pool.steerInSession("s-steer", "/repo", acctB, (c) =>
      c.steerPrompt([{ type: "text", text: "steer" }]),
    );
    expect(res.handled).toBe(true);
    if (res.handled) await res.result;
    expect(steered).toEqual(["ok"]);
    release.resolve();
    await runPromise;
    await pool.closeAll();
  });

  it("converges pending steers to failed on turn end/cancel and suppresses late delivery", async () => {
    const deliveries = new Map<string, SteerDelivery>();
    const late = deferred<void>();
    dispatchSteer(
      "s1:m1",
      deliveries,
      () => {},
      () => late.promise,
      () => {},
    );
    dispatchSteer(
      "s2:m1",
      deliveries,
      () => {},
      () => Promise.resolve(),
      () => {},
    );
    await vi.waitFor(() => expect(deliveries.get("s2:m1")?.state).toBe("delivered"));

    expect(failPendingSteers(deliveries, "s1")).toBe(1);
    expect(deliveries.get("s1:m1")?.state).toBe("failed");

    // Late resolution of an already-failed steer must not mark it delivered.
    late.resolve();
    await late.promise;
    expect(deliveries.get("s1:m1")?.state).toBe("failed");

    const messages = [
      { role: "user", content: [{ type: "text", text: "steer" }], metadata: { [STEER_METADATA]: "s1:m1" } },
    ];
    expect(maskDeliveredSteers(messages, deliveries)).toEqual(messages);
  });

  it("skips onActiveTurnCompleted when cancelled or stopReason is cancelled, and notifies onTurnSettled", async () => {
    const onActiveTurnCompleted = vi.fn();
    const onTurnSettled = vi.fn();
    const bridge = new QuestionToolBridge();
    const account = {
      id: "default",
      label: "Default",
      isDefault: true,
      home: "/tmp",
      env: {},
      loginCommand: "agy acp --login",
    };

    const makeModel = (stopReason: string) => {
      const client = {
        setElicitationHandler: vi.fn(),
        prompt: vi.fn(async () => ({ stopReason })),
        cancel: vi.fn(async () => {}),
      };
      const pool = {
        runInSession: vi.fn(async (_s, _d, _i, fn: (c: typeof client) => Promise<unknown>) =>
          fn(client),
        ),
      };
      return new AgyLanguageModel("gemini-4-hydrogen", {
        pool: pool as unknown as AgySessionPool,
        accountStore: { resolveAccount: () => account } as unknown as AgyLanguageModelDeps["accountStore"],
        defaultDirectory: "/repo",
        questionBridge: bridge,
        onActiveTurnCompleted,
        onTurnSettled,
      });
    };

    await makeModel("cancelled").doGenerate({ prompt: userPrompt, headers: { [SESSION_HEADER]: "s-cancel" } });
    expect(onActiveTurnCompleted).not.toHaveBeenCalled();
    expect(onTurnSettled).toHaveBeenCalledWith("s-cancel");

    await makeModel("end_turn").doGenerate({ prompt: userPrompt, headers: { [SESSION_HEADER]: "s-ok" } });
    expect(onActiveTurnCompleted).toHaveBeenCalledTimes(1);
    expect(onTurnSettled).toHaveBeenCalledWith("s-ok");
  });
});
