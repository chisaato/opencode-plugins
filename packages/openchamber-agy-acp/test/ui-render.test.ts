import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import type { AccountsSnapshotResponse, SessionStepsResponse } from "../src/types.ts";

interface MockNode {
  tagName: string;
  nodeType: number;
  className: string;
  id: string;
  dataset: Record<string, string>;
  style: { setProperty: (name: string, value: string) => void; whiteSpace?: string };
  attributes: Record<string, string>;
  hidden: boolean;
  open: boolean;
  disabled: boolean;
  value: string;
  checked: boolean;
  title: string;
  children: MockNode[];
  childNodes: MockNode[];
  parentNode: MockNode | null;
  textContent: string;
  innerHTML: string;
  append: (...nodes: Array<MockNode | string | null | undefined>) => void;
  appendChild: (node: MockNode) => MockNode;
  prepend: (...nodes: Array<MockNode | string | null | undefined>) => void;
  remove: () => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  removeAttribute: (k: string) => void;
  addEventListener: (type: string, fn: (event: unknown) => void) => void;
  removeEventListener: (type: string, fn: (event: unknown) => void) => void;
  querySelector: () => MockNode | null;
  querySelectorAll: () => MockNode[];
  getBoundingClientRect: () => { height: number };
}

function createDomEnv(serviceHandler: (req: { method: string; path: string }) => unknown) {
  const makeEl = (tag: string): MockNode => {
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const children: MockNode[] = [];
    let ownText = "";
    const el: MockNode = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      className: "",
      id: "",
      dataset: {},
      style: { setProperty() {} },
      attributes: {},
      hidden: false,
      open: false,
      disabled: false,
      value: "",
      checked: false,
      title: "",
      children,
      childNodes: children,
      parentNode: null,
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
            n.parentNode = el;
            children.unshift(n);
          }
        }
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

  const parent = {
    postMessage(msg: { type: string; id?: string; payload?: { method: string; path: string } }) {
      if (msg.type === "service-request" && msg.id && msg.payload) {
        const body = JSON.stringify(serviceHandler(msg.payload));
        setTimeout(() => {
          for (const h of winListeners.get("message") ?? []) {
            h(
              new FakeMessageEvent(
                {
                  channel: "openchamber.sdk",
                  v: 1,
                  type: "result",
                  id: msg.id,
                  ok: true,
                  payload: { status: 200, headers: {}, body },
                },
                parent,
                "http://127.0.0.1:4097",
              ),
            );
          }
        }, 0);
      }
    },
  };

  const windowObj: Record<string, unknown> = {
    location: { origin: "http://127.0.0.1:4097" },
    HTMLStyleElement: DummyEl,
    HTMLInputElement: DummyEl,
    HTMLTextAreaElement: DummyEl,
    HTMLElement: DummyEl,
    Element: DummyEl,
    ResizeObserver: FakeResizeObserver,
    MessageEvent: FakeMessageEvent,
    parent,
    addEventListener(type: string, fn: (event: unknown) => void) {
      const list = winListeners.get(type) ?? [];
      list.push(fn);
      winListeners.set(type, list);
    },
    removeEventListener() {},
    document: {
      head,
      documentElement: docEl,
      visibilityState: "visible",
      getElementById(id: string) {
        return id === "root" ? root : null;
      },
      createElement: makeEl,
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener() {},
      removeEventListener() {},
    },
  };
  windowObj.window = windowObj;
  windowObj.self = windowObj;

  function runBundle(relPath: string): void {
    const code = readFileSync(path.resolve(import.meta.dirname, "..", relPath), "utf8");
    vm.runInNewContext(code, {
      ...windowObj,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      URL,
      Map,
      Set,
      Promise,
      Error,
      Object,
      Array,
      JSON,
      Math,
      Date,
      Number,
      String,
      Boolean,
    });

    for (const h of winListeners.get("message") ?? []) {
      h(
        new FakeMessageEvent(
          {
            channel: "openchamber.sdk",
            v: 1,
            type: "ready",
            payload: {
              guestId: "opencode-agy-acp",
              theme: { kind: "dark", tokens: {} },
              directory: "/tmp/project",
              session: { id: "ses_1", busy: false },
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
  }

  return { root, runBundle };
}

const sampleSnapshot: AccountsSnapshotResponse = {
  activeAccountId: "default",
  stateFilePath: "/home/tester/.config/opencode/opencode-agy-acp/accounts.json",
  accounts: [
    {
      id: "default",
      label: "System Default",
      isDefault: true,
      active: true,
      home: "/home/tester",
      status: "system_keyring",
      tokenPath: "/home/tester/.gemini/antigravity-cli/antigravity-oauth-token",
      loginCommand: "agy acp --login",
      createdAt: 0,
      updatedAt: 0,
      quota: {
        accountId: "default",
        fetchedAt: Date.now(),
        source: "manual",
        tier: "Pro",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", name: "Five Hour", window: "5h", remainingFraction: 0.9 },
              { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.74 },
            ],
          },
        ],
      },
    },
    {
      id: "work-1234abcd",
      label: "work",
      isDefault: false,
      active: false,
      home: "/home/tester/.config/opencode/opencode-agy-acp/accounts/work-1234abcd",
      status: "signed_in",
      email: "work@example.com",
      tokenPath: "/home/tester/.config/opencode/opencode-agy-acp/accounts/work-1234abcd/.gemini/antigravity-cli/antigravity-oauth-token",
      loginCommand: "HOME=/home/tester/.config/opencode/opencode-agy-acp/accounts/work-1234abcd agy acp --login",
      createdAt: 1000,
      updatedAt: 1000,
    },
  ],
  config: {
    configFilePath: "/home/tester/.config/opencode/opencode-agy-acp.json",
    opencodeConfigDir: "/home/tester/.config/opencode",
    storageDir: "opencode-agy-acp",
    resolvedStorageDir: "/home/tester/.config/opencode/opencode-agy-acp",
    autoDetectExistingToolHomes: true,
    syncUsageOnActiveSession: true,
    env: {},
  },
};

const sampleSteps: SessionStepsResponse = {
  stateFilePath: "/home/tester/.config/opencode/opencode-agy-acp/steps.json",
  session: {
    sessionId: "ses_1",
    updatedAt: Date.now(),
    summary: "1/2 done",
    counts: {
      total: 2,
      done: 1,
      inProgress: 1,
      pending: 0,
      skipped: 0,
      failed: 0,
    },
    steps: [
      { title: "Step one", status: "done" },
      { title: "Step two", status: "in_progress" },
    ],
    history: [],
  },
};

describe("openchamber-agy-acp built UI bundles", () => {
  it("renders page/main.js with populated accounts and quota without runtime ReferenceError", async () => {
    const { root, runBundle } = createDomEnv((req) => {
      if (req.path === "/api/accounts") return sampleSnapshot;
      return {};
    });

    runBundle("page/main.js");
    await new Promise((r) => setTimeout(r, 30));

    expect(root.textContent).toContain("System Default");
    expect(root.textContent).toContain("work");
    expect(root.textContent).toContain("work@example.com");
    expect(root.textContent).toContain("~/.config/opencode/opencode-agy-acp/accounts/work-1234abcd");
    expect(root.textContent).toContain("Gemini Models");
    expect(root.textContent).toContain("OIDC 登录");
    expect(root.textContent).toContain("创建并 OIDC 登录");
    expect(root.textContent).not.toContain("正在加载账号列表");
  });

  it("renders status/main.js and panel/main.js cleanly", async () => {
    const statusEnv = createDomEnv((req) => {
      if (req.path.startsWith("/api/steps")) return sampleSteps;
      if (req.path === "/api/accounts") return sampleSnapshot;
      return {};
    });
    statusEnv.runBundle("status/main.js");
    await new Promise((r) => setTimeout(r, 30));
    expect(statusEnv.root.textContent).toContain("System Default");
    expect(statusEnv.root.textContent).toContain("Gem 5h 90%");
    expect(statusEnv.root.textContent).toContain("Step one");
    expect(statusEnv.root.textContent).toContain("1/2");

    const panelEnv = createDomEnv((req) => {
      if (req.path.startsWith("/api/steps")) return sampleSteps;
      if (req.path === "/api/accounts") return sampleSnapshot;
      return {};
    });
    panelEnv.runBundle("panel/main.js");
    await new Promise((r) => setTimeout(r, 30));
    expect(panelEnv.root.textContent).toContain("AGY Steps");
    expect(panelEnv.root.textContent).toContain("Step one");
  });
});
