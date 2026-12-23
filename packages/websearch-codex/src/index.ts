import { existsSync } from "node:fs"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { search as cliSearch } from "./cli.js"
import { pickModel } from "./model.js"
import { readOptions } from "./options.js"
import { search as responsesSearch } from "./responses.js"

export function findExecutable(name: string): string | undefined {
  if (name.includes("/") || name.includes("\\")) return existsSync(name) ? name : undefined
  const separator = process.platform === "win32" ? ";" : ":"
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const directory of (process.env.PATH ?? "").split(separator)) {
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = join(directory, name + extension)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

// One provider, two ways to reach Codex's search:
// - responses: the OpenAI account OpenCode already has, calling the hosted
//   web_search tool on its Responses route. The main chat model is irrelevant.
// - cli: a one-shot `codex exec` relay when the Codex CLI is installed.
export default Plugin.define({
  id: "misakacloud.websearch-codex",
  effect: (ctx) =>
    Effect.gen(function* () {
      const options = readOptions(ctx.options)
      const openai = yield* ctx.integration.connection.active("openai")
      const codex = findExecutable(options.codexPath ?? "codex")
      const backend =
        options.backend === "responses"
          ? openai
            ? ("responses" as const)
            : undefined
          : options.backend === "cli"
            ? codex
              ? ("cli" as const)
              : undefined
            : openai
              ? ("responses" as const)
              : codex
                ? ("cli" as const)
                : undefined
      if (!backend) return

      yield* ctx.websearch.transform((editor) => {
        editor.add({
          id: "codex",
          name: options.name,
          execute: (input) =>
            Effect.gen(function* () {
              if (backend === "responses") {
                const connection = yield* ctx.integration.connection.active("openai")
                if (!connection) return yield* Effect.fail(new Error("Connect an OpenAI account first"))
                const credential = yield* ctx.integration.connection.resolve(connection)
                if (!credential) {
                  return yield* Effect.fail(new Error("The active OpenAI credential is unavailable"))
                }
                const models = yield* ctx.model.list({ types: ["chat"] })
                const model = pickModel(models.data, options.model)
                if (!model) return yield* Effect.fail(new Error("No OpenAI model is available for web search"))
                return yield* responsesSearch({
                  query: input.query,
                  model,
                  credential,
                  timeoutMs: options.timeoutMs,
                })
              }
              return yield* cliSearch({
                executable: codex ?? options.codexPath ?? "codex",
                query: input.query,
                timeoutMs: options.timeoutMs,
              })
            }),
        })
      })
    }),
})
