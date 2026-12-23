import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin, Tool } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { compressionStopReason, Detector, isCompress } from "./detector"

const shortReceipt = "Compression rejected. Stop compressing. Continue the original task."

function loadModels(): string[] {
  const dir = process.env.OPENCODE_TEST_HOME
    ? join(process.env.OPENCODE_TEST_HOME, ".config")
    : process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
  const path = join(dir, "opencode", "loop-guard.json")
  if (!existsSync(path)) return []
  const { models } = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(models) || !models.every(item => typeof item === "string")) {
    throw new Error(`${path}: expected a models array of strings`)
  }
  return models
}

// 同 auto-retry：仅 * 是通配符，可跨 /。
function modelPattern(pattern: string) {
  const source = pattern.split("*").map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  return new RegExp(`^${source}$`)
}

export default Plugin.define({
  id: "opencode-loop-guard",
  effect: ctx => Effect.gen(function* () {
    const patterns = loadModels().map(modelPattern)
    if (!patterns.length) return
    const sessions = new Map<string, {
      model: string; detector: Detector; stopping?: boolean; pendingStop?: string
    }>()

    yield* ctx.session.hook("prompt", ({ sessionID }) => Effect.sync(() => {
      sessions.delete(sessionID)
    }))
    yield* ctx.session.hook("experimental.idle", ({ sessionID }) => Effect.sync(() => {
      sessions.delete(sessionID)
    }))
    const stop = (sessionID: Parameters<typeof ctx.session.interrupt>[0]["sessionID"], reason: string) =>
      Effect.gen(function* () {
        const state = sessions.get(sessionID)
        if (!state || state.stopping) return
        state.stopping = true
        yield* Effect.logWarning(`Loop Guard：${reason}。本轮中断后可发送「继续」。`, { sessionID })
        yield* ctx.session.interrupt({ sessionID, resume: false }).pipe(Effect.catch(Effect.logError))
      })
    yield* ctx.session.hook("context", request => Effect.gen(function* () {
      const key = `${request.model.providerID}/${request.model.id}`
      const current = sessions.get(request.sessionID)
      if (current?.model !== key || current.stopping) {
        sessions.delete(request.sessionID)
        if (patterns.some(pattern => pattern.test(key))) {
          sessions.set(request.sessionID, { model: key, detector: new Detector() })
        }
      } else if (current.pendingStop) {
        yield* stop(request.sessionID, current.pendingStop)
      }
    }))
    yield* ctx.tool.hook("execute.before", event => Effect.gen(function* () {
      const state = sessions.get(event.sessionID)
      if (!state) return
      const decision = state.stopping ? "force" : state.detector.before(event.tool, event.input)
      if (decision === "allow") return
      if (decision === "force") yield* stop(event.sessionID, `${event.tool} 重复尝试 12 次，结果无变化`)
      return yield* Effect.fail(new Tool.Error({
        message: "Loop guard: repeated call blocked before execution. Do not retry. Change approach or reply in text.",
        metadata: { loopGuardBlocked: true },
      }))
    }))
    yield* ctx.tool.hook("execute.after", event => Effect.sync(() => {
      const state = sessions.get(event.sessionID)
      if (!state) return
      // bili 的拒绝通常是成功执行的工具返回的文本，不是 Tool.Error。
      if (isCompress(event.tool)) {
        const content = event.status === "error" ? event.error.message : event.result.content ?? event.result.output
        const receipt = typeof content === "string" ? content
          : Array.isArray(content) ? content.find(part => part.type === "text")?.text : undefined
        if (typeof receipt !== "string") return
        const reason = compressionStopReason(receipt)
        if (!reason) return
        if (event.status === "error") {
          event.error = new Tool.Error({ ...event.error, message: shortReceipt })
        } else {
          const parts = event.result.content
          event.result = {
            ...event.result,
            content: typeof parts === "string" || !parts ? shortReceipt
              : parts.map(part => part.type === "text" && part.text === receipt ? { ...part, text: shortReceipt } : part),
          }
        }
        // 此时工具结果还未落库；等下一次主请求构造上下文时再中断。
        state.pendingStop ??= reason
        return
      }
      const warning = "\nLoop guard: 6 similar calls with unchanged results. Stop repeating this action."
      if (event.status === "error") {
        if (event.error.metadata?.loopGuardBlocked) return
        if (state.detector.after(event.tool, event.input, `error:${event.error.message}`)) {
          event.error = new Tool.Error({ ...event.error, message: event.error.message + warning })
        }
        return
      }
      const { content, output } = event.result
      const text = typeof content === "string" ? content : JSON.stringify(content?.length ? content : output)
      if (!text || !state.detector.after(event.tool, event.input, text)) return
      event.result = {
        ...event.result,
        content: typeof content === "string" ? content + warning : [...(content ?? []), { type: "text", text: warning }],
      }
    }))
  }),
})
