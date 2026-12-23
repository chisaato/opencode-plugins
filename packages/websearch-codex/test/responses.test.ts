import type { Credential } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { CODEX_URL, OPENAI_URL, prepare, search } from "../src/responses"

const oauth = {
  type: "oauth",
  methodID: "chatgpt-browser",
  refresh: "refresh",
  access: "access",
  expires: 0,
  metadata: { accountID: "account-1" },
} as unknown as Credential.Value

const key = { type: "key", key: "sk-test" } as unknown as Credential.Value

const SSE = [
  'data: {"type":"response.output_item.done","item":{"type":"web_search_call","action":{"type":"search","sources":[{"url":"https://bun.sh","title":"Bun"}]}}}',
  "",
  "data: [DONE]",
  "",
].join("\n")

describe("prepare", () => {
  it("uses the Codex backend for a legacy Codex OAuth account", () => {
    const prepared = prepare({ query: "bun", model: "gpt-5.5", credential: oauth })!
    expect(prepared.url).toBe(CODEX_URL)
    expect(prepared.headers).toMatchObject({
      authorization: "Bearer access",
      originator: "opencode",
      "chatgpt-account-id": "account-1",
    })
    expect(prepared.body).toMatchObject({
      model: "gpt-5.5",
      tools: [{ type: "web_search" }],
      store: false,
      stream: true,
      include: ["web_search_call.action.sources"],
    })
  })

  it("uses the public API for a token-sharing OAuth account", () => {
    const prepared = prepare({
      query: "bun",
      model: "gpt-5.5",
      credential: {
        type: "oauth",
        methodID: "chatgpt-token-sharing",
        refresh: "refresh",
        access: "access",
        expires: 0,
        metadata: { clientID: "app_x", scopes: ["chatgpt.tokens.use.direct"] },
      } as unknown as Credential.Value,
    })!
    expect(prepared.url).toBe(OPENAI_URL)
    expect(prepared.headers).toEqual({ authorization: "Bearer access" })
  })

  it("uses the public API for an API key", () => {
    const prepared = prepare({ query: "bun", model: "gpt-5.5", credential: key })!
    expect(prepared.url).toBe(OPENAI_URL)
    expect(prepared.headers).toEqual({ authorization: "Bearer sk-test" })
  })

  it("refuses a credential it cannot send", () => {
    expect(
      prepare({
        query: "bun",
        model: "gpt-5.5",
        credential: { type: "external", methodID: "x" } as unknown as Credential.Value,
      }),
    ).toBeUndefined()
  })
})

describe("search", () => {
  it("returns the sources from the stream", async () => {
    const fetchMock = vi.fn(async () => new Response(SSE, { status: 200 })) as unknown as typeof fetch
    const results = await Effect.runPromise(
      search({ query: "bun", model: "gpt-5.5", credential: oauth, timeoutMs: 1000, fetch: fetchMock }),
    )
    expect(results).toEqual([{ url: "https://bun.sh", title: "Bun", time: {} }])
  })

  it("surfaces an HTTP failure with the status", async () => {
    const fetchMock = vi.fn(async () => new Response("no", { status: 401 })) as unknown as typeof fetch
    await expect(
      Effect.runPromise(search({ query: "bun", model: "gpt-5.5", credential: oauth, timeoutMs: 1000, fetch: fetchMock })),
    ).rejects.toThrow(/HTTP 401/)
  })

  it("fails when the model never searched", async () => {
    const body = 'data: {"type":"response.output_item.done","item":{"type":"message","content":[{"type":"output_text","text":"hi"}]}}\n\n'
    const fetchMock = vi.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch
    await expect(
      Effect.runPromise(search({ query: "bun", model: "gpt-5.5", credential: oauth, timeoutMs: 1000, fetch: fetchMock })),
    ).rejects.toThrow(/without searching/)
  })
})
