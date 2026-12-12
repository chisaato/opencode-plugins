import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import type { TasksResponse } from "../src/types.ts";

interface MockNode {
  tagName: string;
  nodeType: number;
  className: string;
  id: string;
  type: string;
  placeholder: string;
  dataset: Record<string, string>;
  style: { setProperty: (name: string, value: string) => void; whiteSpace?: string };
  attributes: Record<string, string>;
  hidden: boolean;
  disabled: boolean;
  value: string;
  title: string;
  children: MockNode[];
  childNodes: MockNode[];
  parentNode: MockNode | null;
  lastElementChild: MockNode | null;
  textContent: string;
  innerHTML: string;
  append: (...nodes: Array<MockNode | string | null | undefined>) => void;
  appendChild: (node: MockNode) => MockNode;
  prepend: (...nodes: Array<MockNode | string | null | undefined>) => void;
  insertBefore: (node: MockNode, ref: MockNode | null) => MockNode;
  remove: () => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  removeAttribute: (k: string) => void;
  addEventListener: (type: string, fn: (event: unknown) => void) => void;
  removeEventListener: (type: string, fn: (event: unknown) => void) => void;
  click: () => void;
  querySelector: () => MockNode | null;
  querySelectorAll: () => MockNode[];
  getBoundingClientRect: () => { height: number };
}

function collectClassNames(node: MockNode, target: string): MockNode[] {
  const hits: MockNode[] = [];
  if (node.className.split(/\s+/).includes(target)) hits.push(node);
  for (const child of node.children) hits.push(...collectClassNames(child, target));
  return hits;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function createDomEnv(listResponse: TasksResponse, manual = false) {
  const makeEl = (tag: string): MockNode => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const children: MockNode[] = [];
    let ownText = "";
    const el: MockNode = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      className: "",
      id: "",
      type: "",
      placeholder: "",
      dataset: {},
      style: { setProperty() {} },
      attributes: {},
      hidden: false,
      disabled: false,
      value: "",
      title: "",
      children,
      childNodes: children,
      parentNode: null,
      get lastElementChild(): MockNode | null {
        for (let i = children.length - 1; i >= 0; i--) {
          if (children[i].nodeType === 1) return children[i];
        }
        return null;
      },
      set textContent(v: string) {
        ownText = String(v ?? "");
        children.length = 0;
      },
      get textContent(): string {
        return ownText + children.map((c) => c.textContent).join("");
      },
      set innerHTML(_v: string) {
        children.length = 0;
        ownText = "";
      },
      get innerHTML(): string {
        return "";
      },
      append(...nodes) {
        for (const n of nodes) {
          if (typeof n === "string") {
            const textNode = makeEl("#text");
            textNode.nodeType = 3;
            textNode.textContent = n;
            children.push(textNode);
          } else if (n) {
            n.remove();
            n.parentNode = el;
            children.push(n);
          }
        }
      },
      appendChild(node) {
        el.append(node);
        return node;
      },
      prepend(...nodes) {
        for (const n of [...nodes].reverse()) {
          if (typeof n === "string") {
            const textNode = makeEl("#text");
            textNode.nodeType = 3;
            textNode.textContent = n;
            children.unshift(textNode);
          } else if (n) {
            n.remove();
            n.parentNode = el;
            children.unshift(n);
          }
        }
      },
      insertBefore(node, ref) {
        const existingIdx = children.indexOf(node);
        if (existingIdx >= 0) children.splice(existingIdx, 1);
        node.parentNode = el;
        if (!ref) {
          children.push(node);
        } else {
          const refIdx = children.indexOf(ref);
          if (refIdx >= 0) children.splice(refIdx, 0, node);
          else children.push(node);
        }
        return node;
      },
      remove() {
        if (el.parentNode) {
          const idx = el.parentNode.children.indexOf(el);
          if (idx >= 0) el.parentNode.children.splice(idx, 1);
        }
      },
      setAttribute(k, v) {
        el.attributes[k] = String(v);
      },
      getAttribute(k) {
        return el.attributes[k] ?? null;
      },
      hasAttribute(k) {
        return k in el.attributes;
      },
      removeAttribute(k) {
        delete el.attributes[k];
      },
      addEventListener(type, fn) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
      removeEventListener(type, fn) {
        const list = listeners.get(type);
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      click() {
        for (const fn of listeners.get("click") ?? []) fn({ preventDefault() {} });
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      getBoundingClientRect() {
        return { height: 120 };
      },
    };
    return el;
  };

  const root = makeEl("div");
  root.id = "root";
  const head = makeEl("head");
  const docEl = makeEl("html");
  const winListeners = new Map<string, Array<(event: unknown) => void>>();
  class DummyEl {}
  class FakeResizeObserver {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  class FakeMessageEvent {
    data: unknown;
    source: unknown;
    origin: string;
    constructor(data: unknown, source: unknown, origin: string) {
      this.data = data;
      this.source = source;
      this.origin = origin;
    }
  }

  const requests: Array<{ id: string; payload: { method: string; path: string; body?: string; query?: Record<string, string> } }> = [];
  const respond = (index: number, response: unknown = listResponse, status = 200) => {
    const request = requests[index];
    for (const h of winListeners.get("message") ?? []) {
      h(new FakeMessageEvent({
        channel: "openchamber.sdk", v: 1, type: "result", id: request.id, ok: true,
        payload: { status, headers: {}, body: JSON.stringify(response) },
      }, parent, "http://127.0.0.1:4097"));
    }
  };
  const parent = {
    postMessage(msg: { type: string; id?: string; payload?: { method: string; path: string; body?: string; query?: Record<string, string> } }) {
      if (msg.type === "service-request" && msg.id && msg.payload) {
        const index = requests.push({ id: msg.id, payload: msg.payload }) - 1;
        if (!manual) setTimeout(() => respond(index), 0);
      } else if (msg.type === "set-height" && msg.id) {
        setTimeout(() => {
          for (const h of winListeners.get("message") ?? []) {
            h(
              new FakeMessageEvent(
                { channel: "openchamber.sdk", v: 1, type: "result", id: msg.id, ok: true, payload: {} },
                parent,
                "http://127.0.0.1:4097",
              ),
            );
          }
        }, 0);
      }
    },
  };

  const win: Record<string, unknown> = {
    parent,
    location: { origin: "http://127.0.0.1:4097" },
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    ResizeObserver: FakeResizeObserver,
    HTMLElement: DummyEl,
    HTMLInputElement: DummyEl,
    HTMLTextAreaElement: DummyEl,
    HTMLSelectElement: DummyEl,
    HTMLStyleElement: DummyEl,
    MessageEvent: FakeMessageEvent,
    requestAnimationFrame(fn: () => void) {
      return setTimeout(fn, 0);
    },
    cancelAnimationFrame(id: ReturnType<typeof setTimeout>) {
      clearTimeout(id);
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  win.window = win;
  win.globalThis = win;

  const doc = {
    head,
    documentElement: docEl,
    activeElement: null,
    visibilityState: "visible",
    getElementById: (id: string) => (id === "root" ? root : null),
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (text: string) => {
      const node = makeEl("#text");
      node.nodeType = 3;
      node.textContent = text;
      return node;
    },
  };

  const emitReady = (sessionId: string | null = "ses_1", directory = "/data/project") => {
    for (const h of winListeners.get("message") ?? []) {
      h(
        new FakeMessageEvent(
          {
            channel: "openchamber.sdk",
            v: 1,
            type: "ready",
            payload: {
              guestId: "opencode-mux",
              theme: { kind: "dark", tokens: {} },
              directory,
              session: sessionId ? { id: sessionId, busy: false } : null,
              connection: { status: "connected" },
              settings: {},
              item: null,
              features: {},
            },
          },
          parent,
          "http://127.0.0.1:4097",
        ),
      );
    }
  };

  const emitSession = (sessionId: string | null) => {
    for (const h of winListeners.get("message") ?? []) {
      h(new FakeMessageEvent({
        channel: "openchamber.sdk", v: 1, type: "session",
        payload: { session: sessionId ? { id: sessionId, busy: false } : null },
      }, parent, "http://127.0.0.1:4097"));
    }
  };
  cleanups.push(() => {
    for (const h of winListeners.get("beforeunload") ?? []) h({});
  });
  return { win, doc, root, head, emitReady, emitSession, requests, respond };
}

describe("openchamber-mux status sidebar bundle", () => {
  const task = (id: string, sessionId?: string, status: TasksResponse["tasks"][number]["status"] = "running"): TasksResponse["tasks"][number] => ({
    id, sessionId, status, name: id, muxKind: "tmux", muxSession: "project",
    role: "build", cwd: "/data/project", command: "echo test", restartCount: 0,
    createdAt: "2026-12-10T05:40:00.000Z", updatedAt: "2026-12-10T05:40:00.000Z",
    paneId: "%1", attachCommand: "tmux attach -t project", forceStopped: false,
  });
  const response = (...tasks: TasksResponse["tasks"]): TasksResponse => ({
    backend: { kind: "tmux", executable: "tmux" }, tasks,
  });
  const flush = () => new Promise((resolve) => setTimeout(resolve, 10));
  const boot = (env: ReturnType<typeof createDomEnv>) => {
    const code = readFileSync(path.resolve(import.meta.dirname, "../status/main.js"), "utf8");
    vm.runInNewContext(code, { ...env.win, document: env.doc, console, TextEncoder, TextDecoder, URL, URLSearchParams });
  };
  const names = (env: ReturnType<typeof createDomEnv>) =>
    collectClassNames(env.root, "mux-status-name").map((node) => node.textContent);
  const buttons = (node: MockNode): MockNode[] =>
    [ ...(node.tagName === "BUTTON" ? [node] : []), ...node.children.flatMap(buttons) ];

  it("only lists current conversation tasks and refreshes on same-directory session switches", async () => {
    const env = createDomEnv(response(task("mine", "ses_1"), task("other", "ses_2"), task("unowned")), true);
    boot(env);
    env.emitReady();
    env.respond(0);
    await flush();
    expect(names(env)).toEqual(["mine"]);
    expect(env.requests[0].payload.query).toEqual({ cwd: "/data/project" });

    env.emitSession("ses_2");
    expect(names(env)).toEqual([]);
    env.respond(1);
    await flush();
    expect(names(env)).toEqual(["other"]);
    env.emitSession(null);
    await flush();
    expect(names(env)).toEqual([]);
    expect(env.root.textContent).toContain("等待打开对话");
    expect(env.requests).toHaveLength(2);
  });

  it("does not request project-wide tasks without an active conversation", async () => {
    const env = createDomEnv(response(task("other", "ses_2")), true);
    boot(env);
    env.emitReady(null);
    await flush();
    expect(env.requests).toHaveLength(0);
    expect(names(env)).toEqual([]);
  });

  it.each([false, true])("ignores stale list responses and errors after switching conversation (error=%s)", async (error) => {
    const env = createDomEnv(response(), true);
    boot(env);
    env.emitReady();
    env.emitSession("ses_2");
    env.respond(0, error ? { error: "old-context-error" } : response(task("old", "ses_1")), error ? 500 : 200);
    await flush();
    expect(names(env)).toEqual([]);
    expect(env.root.textContent).not.toContain("old-context-error");
    expect(env.requests).toHaveLength(2);
    env.respond(1, response(task("new", "ses_2"), task("old", "ses_1")));
    await flush();
    expect(names(env)).toEqual(["new"]);
  });

  it("does not repopulate tasks when an in-flight request resolves after closing the conversation", async () => {
    const env = createDomEnv(response(task("old", "ses_1")), true);
    boot(env);
    env.emitReady();
    env.emitSession(null);
    env.respond(0);
    await flush();
    expect(names(env)).toEqual([]);
    expect(env.requests).toHaveLength(1);
    expect(env.root.textContent).toContain("等待打开对话");
  });

  it("discards an old log response even after switching away and back to the same conversation", async () => {
    const env = createDomEnv(response(task("mine", "ses_1")), true);
    boot(env);
    env.emitReady();
    env.respond(0);
    await flush();
    buttons(env.root).find((button) => button.textContent === "日志")!.click();
    expect(env.requests[1].payload.path).toContain("logs");
    env.emitSession("ses_2");
    env.respond(2, response());
    await flush();
    env.emitSession("ses_1");
    env.respond(3);
    await flush();
    buttons(env.root).find((button) => button.textContent === "日志")!.click();
    env.respond(1, { tail: "OLD-SESSION-LOG" });
    await flush();
    expect(env.root.textContent).not.toContain("OLD-SESSION-LOG");
    env.respond(4, { tail: "CURRENT-SESSION-LOG" });
    await flush();
    expect(env.root.textContent).toContain("CURRENT-SESSION-LOG");
  });

  it("prunes only gone records belonging to the current conversation", async () => {
    const env = createDomEnv(response(task("mine-gone", "ses_1", "gone"), task("other-gone", "ses_2", "gone")), true);
    boot(env);
    env.emitReady();
    env.respond(0);
    await flush();
    const prune = buttons(env.root).find((button) => button.textContent.includes("清理失效"));
    expect(prune?.textContent).toContain("(1)");
    prune!.click();
    expect(env.requests[1].payload.path).toContain("prune");
    expect(JSON.parse(env.requests[1].payload.body!)).toEqual({ cwd: "/data/project", sessionId: "ses_1" });
    env.respond(1, { pruned: ["mine-gone"] });
    await flush();
    env.respond(2, response(task("other-gone", "ses_2", "gone")));
    await flush();
    expect(names(env)).toEqual([]);
    expect(buttons(env.root).some((button) => button.textContent.includes("清理失效"))).toBe(false);
  });

  it("renders cardless task rows without capsule pill clutter or inset card shadows", async () => {
    const bundlePath = path.resolve(import.meta.dirname, "../status/main.js");
    const code = readFileSync(bundlePath, "utf8");
    const env = createDomEnv({
      backend: { kind: "tmux", executable: "tmux" },
      tasks: [
        {
          id: "t-run",
          muxKind: "tmux", muxSession: "project",
          name: "m1b-batch2-verify-run",
          role: "build",
          cwd: "/data/project",
          command: "set -o pipefail; uv run python verify.py",
          status: "running",
           sessionId: "ses_1",
          source: "ai",
          restartCount: 0,
          createdAt: "2026-12-10T05:40:00.000Z",
          updatedAt: "2026-12-10T05:41:00.000Z",
          paneId: "%1",
          attachCommand: "tmux attach -t ses_abc",
          forceStopped: false,
        },
        {
          id: "t-fail",
          muxKind: "tmux", muxSession: "project",
          name: "m1b-batch2-verify",
          role: "build",
          cwd: "/data/project",
          command: "set -o pipefail; uv run python verify.py",
          status: "failed",
          shell: true,
          exitCode: 1,
           sessionId: "ses_1",
          source: "ai",
          restartCount: 0,
          createdAt: "2026-12-10T05:30:00.000Z",
          updatedAt: "2026-12-10T05:31:00.000Z",
          paneId: "%2",
          attachCommand: "tmux attach -t ses_def",
          forceStopped: false,
        },
      ],
    });

    vm.runInNewContext(code, { ...env.win, document: env.doc, console, TextEncoder, TextDecoder, URL, URLSearchParams });
    env.emitReady();
    await new Promise((r) => setTimeout(r, 30));

    const styleText = env.head.children
      .filter((node) => node.tagName === "STYLE")
      .map((node) => node.textContent)
      .join("\n");
    expect(styleText).not.toContain("box-shadow: inset 3px");
    expect(styleText).toContain(".mux-status-row + .mux-status-row");

    const rows = collectClassNames(env.root, "mux-status-row");
    expect(rows).toHaveLength(2);
    expect(collectClassNames(env.root, "mux-pill")).toHaveLength(0);
    expect(collectClassNames(env.root, "mux-status-stat")).toHaveLength(2);

    expect(rows[0].textContent).toContain("m1b-batch2-verify-run");
    expect(rows[0].textContent).toContain("运行");
    expect(rows[1].textContent).toContain("m1b-batch2-verify");
    expect(rows[1].textContent).toContain("驻留 shell");
    expect(rows[1].textContent).toContain("exit 1");
  });
});
