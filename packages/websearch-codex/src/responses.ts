import type { Credential, WebSearch } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { collect, parseEvents } from "./sse.js"

export const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses"
export const OPENAI_URL = "https://api.openai.com/v1/responses"

const SYSTEM = [
  "You are a web search relay.",
  "Call the web search tool exactly once, with the user's message as the query, verbatim.",
  "Do not answer from memory and do not call any other tool.",
].join(" ")

export interface SearchInput {
  readonly query: string
  readonly model: string
  readonly credential: Credential.Value
  readonly timeoutMs: number
  readonly fetch?: typeof fetch
}

interface Prepared {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: Readonly<Record<string, unknown>>
}

function tokenClaims(access: string): Record<string, any> | undefined {
  const part = access.split(".")[1]
  if (!part) return
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, any>
  } catch {
    return
  }
}

// Legacy Codex sign-ins keep the account in the token claims (or metadata).
// The backend routes on this header, so read it the way OpenCode's own OpenAI
// provider does.
function accountID(credential: Credential.OAuth): string | undefined {
  const claims = tokenClaims(credential.access)
  if (claims) {
    const found =
      claims.chatgpt_account_id ??
      claims["https://api.openai.com/auth"]?.chatgpt_account_id ??
      claims.organizations?.[0]?.id
    if (typeof found === "string") return found
  }
  return typeof credential.metadata?.accountID === "string" ? credential.metadata.accountID : undefined
}

export function prepare(input: Omit<SearchInput, "timeoutMs" | "fetch">): Prepared | undefined {
  // OpenCode's "Sign in with ChatGPT" token-sharing credential is minted for
  // the public API and admitted only on its Responses route. The legacy Codex
  // sign-ins (account id in metadata) use the ChatGPT Codex backend instead.
  const tokenSharing =
    input.credential.type === "oauth" && typeof input.credential.metadata?.clientID === "string"
  const auth =
    input.credential.type === "oauth"
      ? tokenSharing
        ? {
            url: OPENAI_URL,
            headers: { authorization: `Bearer ${input.credential.access}` },
          }
        : {
            url: CODEX_URL,
            headers: {
              authorization: `Bearer ${input.credential.access}`,
              originator: "opencode",
              ...(accountID(input.credential) ? { "chatgpt-account-id": accountID(input.credential)! } : {}),
            },
          }
      : input.credential.type === "key"
        ? { url: OPENAI_URL, headers: { authorization: `Bearer ${input.credential.key}` } }
        : undefined
  if (!auth) return undefined
  return {
    ...auth,
    body: {
      model: input.model,
      input: [
        { type: "message", role: "developer", content: SYSTEM },
        { type: "message", role: "user", content: [{ type: "input_text", text: input.query }] },
      ],
      tools: [{ type: "web_search" }],
      tool_choice: "auto",
      parallel_tool_calls: false,
      reasoning: { effort: "low" },
      store: false,
      stream: true,
      include: ["web_search_call.action.sources"],
    },
  }
}

export const search = (input: SearchInput) =>
  Effect.gen(function* () {
    const prepared = prepare(input)
    if (!prepared) {
      return yield* Effect.fail(
        new Error("The active OpenAI credential cannot make requests. Connect OpenAI with a key or sign in again."),
      )
    }
    const body = yield* Effect.tryPromise({
      try: (signal) => request(prepared, input.fetch ?? fetch, signal),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }).pipe(
      Effect.timeoutOrElse({
        duration: input.timeoutMs,
        orElse: () => Effect.fail(new Error(`Codex web search timed out after ${input.timeoutMs}ms`)),
      }),
    )
    const collected = collect(parseEvents(body))
    if (!collected.searched) {
      return yield* Effect.fail(new Error("Codex finished without searching the web"))
    }
    return collected.results satisfies readonly WebSearch.Result[]
  })

async function request(prepared: Prepared, fetch: typeof globalThis.fetch, signal: AbortSignal) {
  const response = await fetch(prepared.url, {
    method: "POST",
    headers: {
      ...prepared.headers,
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body: JSON.stringify(prepared.body),
    signal,
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Codex web search failed (HTTP ${response.status}): ${text.slice(0, 500)}`)
  }
  return text
}
