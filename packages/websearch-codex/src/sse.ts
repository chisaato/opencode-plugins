import type { WebSearch } from "@opencode/plugin/effect"

type Json = Record<string, unknown>

const record = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined

const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const string = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)

// OpenAI Responses SSE frames carry one JSON payload per `data:` line. Some
// gateways answer with a plain JSON body instead, so accept both.
export function parseEvents(body: string): Json[] {
  const trimmed = body.trim()
  if (!trimmed) return []
  if (!trimmed.includes("data:") && !trimmed.includes("event:")) {
    const direct = parseJson(trimmed)
    return direct ? [direct] : []
  }
  const events: Json[] = []
  for (const frame of trimmed.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
    if (!data || data === "[DONE]") continue
    const parsed = parseJson(data)
    if (parsed) events.push(parsed)
  }
  return events
}

function parseJson(value: string): Json | undefined {
  try {
    return record(JSON.parse(value))
  } catch {
    return undefined
  }
}

export interface Collected {
  readonly results: readonly WebSearch.Result[]
  // Whether the response actually contains a web search, so an empty list can
  // be told apart from the model never calling the tool.
  readonly searched: boolean
}

export function toResult(value: unknown): WebSearch.Result | undefined {
  const item = record(value)
  if (!item) return
  const url = string(item.url) ?? string(item.link) ?? string(item.uri)
  if (!url || !/^https?:\/\//i.test(url)) return
  const title = string(item.title) ?? string(item.name)
  const content = string(item.snippet) ?? string(item.content) ?? string(item.text)
  return {
    url,
    ...(title ? { title } : {}),
    ...(content ? { content } : {}),
    time: {},
  }
}

export function normalize(values: readonly unknown[]): WebSearch.Result[] {
  return dedupe(values.flatMap((value) => {
    const result = toResult(value)
    return result ? [result] : []
  }))
}

export function collect(events: readonly Json[]): Collected {
  const results: WebSearch.Result[] = []
  const text: string[] = []
  let searched = false

  const add = (value: unknown) => {
    const result = toResult(value)
    if (result) results.push(result)
  }

  const visit = (value: unknown) => {
    const item = record(value)
    if (!item) return
    if (item.type === "web_search_call") {
      searched = true
      const action = record(item.action)
      for (const source of list(action?.sources)) add(source)
      for (const result of list(item.results)) add(result)
      return
    }
    if (item.type === "message") {
      for (const part of list(item.content)) {
        const block = record(part)
        if (block?.type === "output_text") {
          const value = string(block.text)
          if (value) text.push(value)
        }
      }
    }
  }

  for (const event of events) {
    const type = string(event.type)
    if (type === "response.output_item.done") visit(event.item)
    if (type === "response.completed") {
      const response = record(event.response)
      for (const item of list(response?.output)) visit(item)
      const output = string(response?.output_text)
      if (output) text.push(output)
    }
    if (type === "response.output_text.delta") {
      const delta = string(event.delta)
      if (delta) text.push(delta)
    }
  }

  const merged = dedupe(results)
  if (merged.length > 0) return { results: merged, searched }
  const fallback = linksFromText(text.join(""))
  return { results: fallback, searched: searched || fallback.length > 0 }
}

export function dedupe(results: readonly WebSearch.Result[]): WebSearch.Result[] {
  const seen = new Map<string, WebSearch.Result>()
  for (const result of results) {
    const existing = seen.get(result.url)
    if (!existing) {
      seen.set(result.url, result)
      continue
    }
    seen.set(result.url, {
      ...existing,
      ...(existing.title ? {} : result.title ? { title: result.title } : {}),
      ...(existing.content ? {} : result.content ? { content: result.content } : {}),
    })
  }
  return Array.from(seen.values())
}

// Last resort when a gateway returns only the assistant text: keep the links
// it cites, with the surrounding line as the snippet.
export function linksFromText(text: string): WebSearch.Result[] {
  const results: WebSearch.Result[] = []
  const markdown = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g
  for (const match of text.matchAll(markdown)) {
    results.push({ url: match[2]!, title: match[1]!, time: {} })
  }
  const bare = /https?:\/\/[^\s<>"')]+/g
  for (const match of text.matchAll(bare)) {
    const url = match[0].replace(/[.,;:!?。，；：！？]+$/, "")
    results.push({ url, time: {} })
  }
  return dedupe(results)
}
