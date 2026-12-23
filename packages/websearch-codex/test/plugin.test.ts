import type { Model, WebSearch } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import plugin, { findExecutable } from "../src/index"
import { pickModel } from "../src/model"

const oauth = {
  type: "oauth",
  methodID: "chatgpt-browser",
  refresh: "refresh",
  access: "access",
  expires: 0,
  metadata: { accountID: "account-1" },
}

const SSE = [
  'data: {"type":"response.output_item.done","item":{"type":"web_search_call","action":{"type":"search","sources":[{"url":"https://bun.sh","title":"Bun"}]}}}',
  "",
  "data: [DONE]",
  "",
].join("\n")

interface Added {
  id: string
  name: string
  execute: (input: { query: string }) => Effect.Effect<readonly WebSearch.Result[], unknown>
}

async function load(options: Record<string, unknown>, active: unknown = { id: "cred_1" }) {
  const added: Added[] = []
  const ctx = {
    options,
    integration: {
      connection: {
        active: () => Effect.succeed(active),
        resolve: () => Effect.succeed(oauth),
      },
    },
    model: {
      list: () =>
        Effect.succeed({
          location: {},
          data: [{ providerID: "openai", id: "gpt-5.5", modelID: "gpt-5.5" }] as unknown as Model.Info[],
        }),
    },
    websearch: {
      transform: (callback: (editor: unknown) => void) =>
        Effect.sync(() => {
          callback({
            add: (definition: Added) => added.push(definition),
            default: { get: () => undefined, set: () => undefined },
          })
          return { dispose: Effect.void }
        }),
    },
  }
  await Effect.runPromise(Effect.scoped(plugin.effect(ctx as never)))
  return added
}

afterEach(() => vi.unstubAllGlobals())

describe("codex websearch plugin", () => {
  it("registers a Codex provider when an OpenAI account is connected", async () => {
    const added = await load({ backend: "responses" })
    expect(added.map(({ id, name }) => ({ id, name }))).toEqual([{ id: "codex", name: "Codex" }])
  })

  it("runs the hosted search independently of the main chat model", async () => {
    const added = await load({ backend: "responses" })
    const fetchMock = vi.fn(async () => new Response(SSE, { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    const results = await Effect.runPromise(added[0]!.execute({ query: "bun" }))
    expect(results).toEqual([{ url: "https://bun.sh", title: "Bun", time: {} }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("does not register when neither backend is available", async () => {
    const added = await load({ backend: "auto", codexPath: "/does/not/exist" }, null)
    expect(added).toEqual([])
  })

  it("finds an executable by absolute path", () => {
    expect(findExecutable("/bin/sh")).toBe("/bin/sh")
    expect(findExecutable("/does/not/exist")).toBeUndefined()
  })
})

describe("pickModel", () => {
  const models = [
    { providerID: "openai", id: "gpt-5.5" },
    { providerID: "openai", id: "gpt-5.3-codex" },
    { providerID: "subq", id: "subq-savant-1.4" },
  ] as unknown as Model.Info[]

  it("prefers a Codex model", () => {
    expect(pickModel(models)).toBe("gpt-5.3-codex")
  })

  it("prefers Luna over Codex", () => {
    expect(pickModel([...models, { providerID: "openai", id: "gpt-6-luna" } as unknown as Model.Info])).toBe(
      "gpt-6-luna",
    )
  })

  it("honors an explicit model even when it is not listed", () => {
    expect(pickModel(models, "gpt-custom")).toBe("gpt-custom")
  })

  it("strips the provider prefix from an explicit model", () => {
    expect(pickModel(models, "openai/gpt-6.3-astra")).toBe("gpt-6.3-astra")
  })

  it("returns nothing without OpenAI models", () => {
    expect(pickModel([models[2]!])).toBeUndefined()
  })
})
