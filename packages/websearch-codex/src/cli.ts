import { spawn } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { WebSearch } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { linksFromText, normalize } from "./sse.js"

export const SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          url: { type: "string" },
          title: { type: "string" },
          content: { type: "string" },
        },
        required: ["url", "title", "content"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
} as const

export const prompt = (query: string) =>
  [
    "You are a web search relay.",
    "Call the web search tool exactly once, using the query below verbatim.",
    "Do not answer from memory and do not call any other tool.",
    "Then return JSON matching the schema: for every result, its URL, title and a short snippet.",
    "Do not invent URLs.",
    "",
    "<query>",
    query,
    "</query>",
  ].join("\n")

export const args = (schema: string, query: string) => [
  "exec",
  "--json",
  "--ephemeral",
  "--skip-git-repo-check",
  "-C",
  tmpdir(),
  "-c",
  'web_search="live"',
  "--output-schema",
  schema,
  prompt(query),
]

export interface Parsed {
  readonly queries: readonly string[]
  readonly messages: readonly string[]
  readonly error?: string
}

export function parseJsonl(output: string): Parsed {
  const queries: string[] = []
  const messages: string[] = []
  let error: string | undefined
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const item =
      typeof event.item === "object" && event.item !== null ? (event.item as Record<string, unknown>) : undefined
    if (event.type === "item.completed" && item?.type === "web_search" && typeof item.query === "string") {
      queries.push(item.query)
    }
    if (event.type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string") {
      messages.push(item.text)
    }
    const failure =
      event.type === "turn.failed"
        ? (event.error as Record<string, unknown> | undefined)?.message
        : event.type === "error"
          ? event.message
          : undefined
    if (typeof failure === "string" && !/^Reconnecting\.\.\./i.test(failure)) error = failure
  }
  return { queries, messages, ...(error ? { error } : {}) }
}

export function resultsFromMessage(text: string | undefined): WebSearch.Result[] {
  if (!text) return []
  try {
    const value = JSON.parse(text) as unknown
    if (typeof value === "object" && value !== null && Array.isArray((value as Record<string, unknown>).results)) {
      return normalize((value as { results: unknown[] }).results)
    }
  } catch {
    // Not JSON: fall back to the links the answer cites.
  }
  return linksFromText(text)
}

export interface Input {
  readonly executable: string
  readonly query: string
  readonly timeoutMs: number
}

export const search = (input: Input) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "opencode-codex-search-")),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (directory) =>
      Effect.gen(function* () {
        const schema = join(directory, "schema.json")
        yield* Effect.tryPromise({
          try: () => writeFile(schema, JSON.stringify(SCHEMA)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        })
        const output = yield* run(input.executable, args(schema, input.query), directory, input.timeoutMs)
        const parsed = parseJsonl(output)
        const results = resultsFromMessage(parsed.messages.at(-1))
        if (results.length === 0 && parsed.error) return yield* Effect.fail(new Error(parsed.error))
        if (results.length === 0 && parsed.messages.length === 0) {
          return yield* Effect.fail(new Error("Codex finished without an answer"))
        }
        return results satisfies readonly WebSearch.Result[]
      }),
    (directory) =>
      Effect.tryPromise(() => rm(directory, { recursive: true, force: true })).pipe(Effect.ignore),
  )

function run(executable: string, args: readonly string[], cwd: string, timeoutMs: number) {
  return Effect.tryPromise({
    try: (signal) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"], signal })
        let stdout = ""
        let stderr = ""
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk))
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk))
        child.on("error", reject)
        child.on("close", (code) =>
          code === 0
            ? resolve(stdout)
            : reject(new Error(`codex exited with ${code}: ${stderr.slice(-800) || stdout.slice(-800)}`)),
        )
      }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(
    Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () => Effect.fail(new Error(`Codex web search timed out after ${timeoutMs}ms`)),
    }),
  )
}
