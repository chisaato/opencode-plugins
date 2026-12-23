import { describe, expect, it } from "vitest"
import { collect, linksFromText, normalize, parseEvents } from "../src/sse"

const SSE = [
  "event: response.output_item.done",
  'data: {"type":"response.output_item.done","item":{"id":"ws_1","type":"web_search_call","status":"completed","action":{"type":"search","query":"bun release","sources":[{"type":"url","url":"https://bun.sh/blog","title":"Bun Blog"},{"type":"url","url":"https://bun.sh/blog","title":"Bun Blog"}]}}}',
  "",
  "event: response.output_item.done",
  'data: {"type":"response.output_item.done","item":{"id":"msg_1","type":"message","content":[{"type":"output_text","text":"See [Bun](https://bun.sh/blog)."}]}}',
  "",
  "data: [DONE]",
  "",
].join("\n")

describe("parseEvents", () => {
  it("reads SSE frames and skips the done marker", () => {
    expect(parseEvents(SSE).map((event) => event.type)).toEqual([
      "response.output_item.done",
      "response.output_item.done",
    ])
  })

  it("reads a plain JSON body from gateways that do not stream", () => {
    expect(parseEvents('{"type":"response.completed","response":{"output":[]}}')).toHaveLength(1)
  })

  it("ignores malformed frames", () => {
    expect(parseEvents("data: {oops\n\ndata: {\"ok\":true}\n")).toEqual([{ ok: true }])
  })
})

describe("collect", () => {
  it("takes sources from web search calls, deduped, and reports that a search happened", () => {
    const collected = collect(parseEvents(SSE))
    expect(collected.searched).toBe(true)
    expect(collected.results).toEqual([
      { url: "https://bun.sh/blog", title: "Bun Blog", time: {} },
    ])
  })

  it("reads the final response output", () => {
    const collected = collect([
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "web_search_call",
              action: { type: "search", sources: [{ url: "https://example.com/a", title: "A" }] },
            },
          ],
        },
      },
    ])
    expect(collected.results).toEqual([{ url: "https://example.com/a", title: "A", time: {} }])
  })

  it("falls back to links in the assistant text", () => {
    const collected = collect([
      {
        type: "response.output_item.done",
        item: { type: "message", content: [{ type: "output_text", text: "Read [Bun](https://bun.sh)." }] },
      },
    ])
    expect(collected.searched).toBe(true)
    expect(collected.results).toEqual([{ url: "https://bun.sh", title: "Bun", time: {} }])
  })

  it("reports no search when the model only talks", () => {
    const collected = collect([
      { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "hi" }] } },
    ])
    expect(collected).toEqual({ results: [], searched: false })
  })
})

describe("helpers", () => {
  it("normalizes raw result objects and drops non-http links", () => {
    expect(
      normalize([
        { url: "https://example.com", title: "Example", snippet: "Text" },
        { url: "ftp://example.com" },
        { link: "https://example.com/2", name: "Two" },
      ]),
    ).toEqual([
      { url: "https://example.com", title: "Example", content: "Text", time: {} },
      { url: "https://example.com/2", title: "Two", time: {} },
    ])
  })

  it("keeps markdown and bare links once", () => {
    expect(linksFromText("[A](https://a.example) and https://a.example and https://b.example.")).toEqual([
      { url: "https://a.example", title: "A", time: {} },
      { url: "https://b.example", time: {} },
    ])
  })
})
