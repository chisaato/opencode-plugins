import { Effect } from "effect"
import { Tool } from "@opencode/plugin/effect"
import { describe, expect, it, vi } from "vitest"
import plugin from "../src"

vi.mock("node:fs", () => ({
  existsSync: () => true,
  readFileSync: () => JSON.stringify({ models: ["hub/Echo-*", "lab/v1.2"] }),
}))

describe("loop-guard hooks", () => {
  it("shortens terminal receipts and interrupts on bili's third failure or any refusal", async () => {
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void, unknown>>()
    const domain = { hook: (name: string, fn: (event: unknown) => Effect.Effect<void, unknown>) =>
      Effect.sync(() => hooks.set(name, fn)) }
    const interrupt = vi.fn(() => Effect.succeed({ interrupted: true }))
    await Effect.runPromise(Effect.scoped(plugin.effect({ session: { ...domain, interrupt }, tool: domain } as never)))
    const run = (name: string, event: unknown) => Effect.runPromise(hooks.get(name)!(event))
    const sessionID = "replay"
    const messages: unknown[] = []
    const context = async () => {
      const request = { sessionID, model: { id: "Echo-h", providerID: "hub" }, tools: { shell: {}, compress: {} }, messages, system: [] }
      await run("context", request)
      return request.tools
    }
    await context()
    const refusal = "[Compression refused: this call carried no usable ranges and the compress circuit breaker is still armed (8 consecutive failures)]"
    for (let i = 0; i < 15; i++) {
      const id = `call-${i}`
      const input = { content: `[stale compress — summary archived in block(s) b${i}; restore with decompress({ blockId: "b${i}" })]` }
      const event = { sessionID, tool: "compress", id, input }
      await run("execute.before", event)
      await run("execute.after", { ...event, status: "completed", result: { content: "[Compression FAILED: invalid input]" } })
      messages.push({ role: "assistant", content: [
        { type: "text", text: "\n".repeat(i) + "等两路回报中。" },
        { type: "tool-call", id, name: "compress", input },
      ] }, { role: "tool", content: [] })
      expect(Object.keys(await context())).toEqual(["shell", "compress"])
      expect(interrupt).not.toHaveBeenCalled()
    }
    const event = { sessionID, tool: "compress", input: { content: "m00001–m00002 topic\nsummary" }, status: "completed" }
    await run("execute.before", event)
    for (const content of ["[Compression FAILED again — this exact call has now failed 2 time(s)]", "[Compression no-op: nothing was folded]", `[Compressed m00001] ${refusal}`]) {
      await run("execute.after", { ...event, result: { content } })
    }
    await run("execute.after", { ...event, tool: "shell", result: { content: refusal } })
    expect(interrupt).not.toHaveBeenCalled()
    const short = "Compression rejected. Stop compressing. Continue the original task."
    const third = "[Compression FAILED again — nothing was compressed. [COMPRESS CIRCUIT BREAKER: 3 consecutive compress failures in this session — STOP calling compress now]]"
    const result = { content: [{ type: "text", text: third }] }
    const completed = { ...event, result }
    await run("execute.after", completed)
    expect(completed.result.content[0].text).toBe(short)
    await run("execute.after", { ...event, result })
    expect(interrupt).not.toHaveBeenCalled()
    await context()
    await context()
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(interrupt).toHaveBeenCalledWith({ sessionID, resume: false })
    expect(hooks.has("http.request")).toBe(false)
    await run("prompt", { sessionID })
    expect(await context()).toHaveProperty("compress")
    interrupt.mockClear()
    await run("execute.before", event)
    const failure = { ...event, tool: "mcp__bili__compress", status: "error", error: new Tool.Error({ message: refusal }) }
    await run("execute.after", failure)
    expect(failure.error.message).toBe(short)
    expect(interrupt).not.toHaveBeenCalled()
    await context()
    expect(interrupt).toHaveBeenCalledTimes(1)
    await run("prompt", { sessionID })
    await context()
    const denied = { ...event, result: { content: "[Compression refused: no visible context]" } }
    await run("execute.after", denied)
    expect(denied.result.content).toBe(short)
    expect(interrupt).toHaveBeenCalledTimes(1)
    await context()
    expect(interrupt).toHaveBeenCalledTimes(2)
    await run("prompt", { sessionID })
    await context()
    await run("execute.after", { ...event, result: { content: refusal } })
    await run("prompt", { sessionID })
    await context()
    expect(interrupt).toHaveBeenCalledTimes(2)
  })
  it("isolates sessions, only gates selected models and releases tools after idle", async () => {
    const hooks = new Map<string, (event: unknown) => Effect.Effect<void, unknown>>()
    const domain = {
      hook: (name: string, fn: (event: unknown) => Effect.Effect<void, unknown>) =>
        Effect.sync(() => hooks.set(name, fn)),
    }
    const interrupt = vi.fn(() => Effect.succeed({ interrupted: true }))
    await Effect.runPromise(Effect.scoped(plugin.effect({ session: { ...domain, interrupt }, tool: domain } as never)))
    const run = (name: string, event: unknown) => Effect.runPromise(hooks.get(name)!(event))
    const context = async (sessionID: string, id = "Echo-h", providerID = "hub") => {
      const request = { sessionID, model: { id, providerID }, tools: { shell: {} }, system: [], messages: [] }
      await run("context", request)
      return request
    }
    const call = async (sessionID: string) => {
      const event = { sessionID, tool: "shell", input: { command: "echo done" } }
      await run("execute.before", event)
      const result = { ...event, status: "completed", result: { content: "done" } }
      await run("execute.after", result)
      return result.result.content
    }
    await context("a")
    await context("b", "v1x2", "lab")
    for (let i = 1; i <= 12; i++) {
      expect(await call("b")).toBe("done")
      if (i >= 9) await expect(call("a")).rejects.toThrow(/Loop guard/)
      else expect((await call("a")).includes("Loop guard")).toBe(i === 6)
      expect(interrupt).toHaveBeenCalledTimes(i === 12 ? 1 : 0)
      if (i < 12) expect((await context("a")).tools).toEqual({ shell: {} })
    }
    expect(interrupt).toHaveBeenCalledWith({ sessionID: "a", resume: false })
    await expect(call("a")).rejects.toThrow(/Loop guard/)
    expect(interrupt).toHaveBeenCalledTimes(1)
    await run("experimental.idle", { sessionID: "a" })
    expect((await context("a")).tools).toHaveProperty("shell")
    expect(await call("a")).toBe("done")
    await context("c", "v1.2", "lab")
    const event = { sessionID: "c", tool: "read", input: { path: "missing" } }
    for (let i = 1; i <= 8; i++) {
      await run("execute.before", event)
      const result = { ...event, status: "error", error: new Tool.Error({ message: "missing" }) }
      await run("execute.after", result)
      expect(result.error.message.includes("Loop guard")).toBe(i === 6)
    }
    await expect(run("execute.before", event)).rejects.toThrow(/Loop guard/)
    await context("c", "other")
    await run("execute.before", event)
  })
})
