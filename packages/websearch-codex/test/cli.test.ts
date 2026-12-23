import { describe, expect, it } from "vitest"
import { args, parseJsonl, resultsFromMessage } from "../src/cli"

const MESSAGE = JSON.stringify({
  results: [
    { url: "https://bun.sh", title: "Bun", content: "fast" },
    { url: "https://bun.sh", title: "Bun again", content: "" },
  ],
})

const JSONL = [
  '{"type":"thread.started","thread_id":"t"}',
  '{"type":"item.completed","item":{"id":"item_7","type":"web_search","query":"bun release"}}',
  `{"type":"item.completed","item":{"id":"item_8","type":"agent_message","text":${JSON.stringify(MESSAGE)}}}`,
  '{"type":"turn.completed","usage":{"input_tokens":1}}',
].join("\n")

describe("parseJsonl", () => {
  it("keeps search queries and agent messages", () => {
    expect(parseJsonl(JSONL)).toEqual({ queries: ["bun release"], messages: [MESSAGE] })
  })

  it("records a failed turn but ignores reconnect notices", () => {
    const output = [
      '{"type":"error","message":"Reconnecting... 1/5"}',
      '{"type":"turn.failed","error":{"message":"model response stream ended unexpectedly"}}',
    ].join("\n")
    expect(parseJsonl(output).error).toBe("model response stream ended unexpectedly")
  })

  it("skips malformed lines", () => {
    expect(parseJsonl("not json\n\n")).toEqual({ queries: [], messages: [] })
  })
})

describe("resultsFromMessage", () => {
  it("reads the schema-constrained JSON and dedupes", () => {
    expect(resultsFromMessage(MESSAGE)).toEqual([
      { url: "https://bun.sh", title: "Bun", content: "fast", time: {} },
    ])
  })

  it("falls back to links in a plain answer", () => {
    expect(resultsFromMessage("See [Bun](https://bun.sh).")).toEqual([
      { url: "https://bun.sh", title: "Bun", time: {} },
    ])
  })

  it("returns nothing without an answer", () => {
    expect(resultsFromMessage(undefined)).toEqual([])
  })
})

describe("args", () => {
  it("enables live search and the output schema in exec mode", () => {
    const value = args("/tmp/schema.json", "bun release")
    expect(value).toContain('web_search="live"')
    expect(value).toContain("--output-schema")
    expect(value).toContain("/tmp/schema.json")
    expect(value.at(-1)).toContain("<query>\nbun release\n</query>")
  })
})
