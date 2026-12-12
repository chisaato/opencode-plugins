import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCommandRunner, createMuxManager } from "@misakacloud/opencode-mux-core"
import { describe, expect, it } from "vitest"
import { createServiceServer } from "../service/app"
import type { MuxSessionView } from "../src/types"

describe.skipIf(spawnSync("tmux", ["-V"]).status !== 0)("real HTTP and tmux visibility", () => {
  it("shares task state and logs, cleans only successful AI panes and closes exact sessions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mux-http-"))
    const socketName = `mux-http-${randomUUID()}`
    const run = createCommandRunner()
    const config = join(dir, "tmux.conf")
    await writeFile(config, "set-option -g default-shell /bin/sh\n")
    const runner: typeof run = (exe, args, options) => run(exe, ["-f", config, ...args], {
      ...options, env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, SHELL: "/bin/sh", TMUX_TMPDIR: dir, TMUX: undefined },
    })
    const backend = { kind: "tmux" as const, socketName }
    const manager = createMuxManager({ backend, runner, stateDir: join(dir, "state") })
    const extensionManager = createMuxManager({ backend, runner, stateDir: manager.stateDir })
    const server = createServiceServer({ manager: extensionManager, token: "local-test" }).listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Expected TCP address")
    const get = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${address.port}${path}`, { headers: { Authorization: "Bearer local-test" } })
      expect(response.status).toBe(200)
      return response.json()
    }
    const post = (path: string, body: object) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST", headers: { Authorization: "Bearer local-test" }, body: JSON.stringify(body),
    })
    try {
      const result = await manager.runBuild({
        cwd: dir, name: "redirected", command: "echo http-log > output.log; exit 7",
        logPath: "output.log", sessionId: "ses_http", source: "ai", timeoutMs: 4_000,
      })
      expect((await get("/tasks")).tasks).toContainEqual(expect.objectContaining({
        id: result.task.id, status: "failed", exitCode: 7, sessionId: "ses_http", logPath: join(dir, "output.log"),
      }))
      expect(await get(`/tasks/${result.task.id}/logs`)).toMatchObject({
        status: "failed", exitCode: 7, tail: expect.stringContaining("http-log"),
        sources: [{ kind: "pane" }, { kind: "file", path: join(dir, "output.log") }],
      })
      await rm(join(dir, "output.log"))
      expect(await get(`/tasks/${result.task.id}/logs`)).toMatchObject({
        status: "failed", exitCode: 7, sources: [{ kind: "pane" }, { kind: "file", error: expect.stringContaining("ENOENT") }],
      })
      const health = await get("/health")
      expect(health).toMatchObject({ stateDir: manager.stateDir, backend: { kind: "tmux", socketName }, capabilities: { residentShell: true } })
      const mismatched = createMuxManager({ backend, runner, stateDir: join(dir, "different") })
      expect(health.stateDir).not.toBe(mismatched.stateDir)
      expect((await manager.listPanes()).find((pane) => pane.taskId === result.task.id)).toMatchObject({ paneDead: true })

      const ok = await manager.runBuild({
        cwd: dir, name: "success", command: "exit 0", source: "ai", sessionId: "ses_http",
      })
      const manual = await runner("tmux", ["-L", socketName, "new-session", "-d", "-s", "manual", "sleep 60"])
      expect(manual.exitCode).toBe(0)
      const sessions = async (): Promise<MuxSessionView[]> => (await get("/sessions")).sessions
      const overview = await sessions()
      expect(overview.map(s => s.name)).toEqual(expect.arrayContaining(["manual", ok.task.muxSession]))
      const panes = overview.find(s => s.name === ok.task.muxSession)!.panes
      expect(panes.filter(p => p.cleanable).map(p => p.paneId)).toEqual([ok.task.paneId])
      const snapshot = { name: ok.task.muxSession, paneIds: panes.map(p => p.paneId) }
      const live = await runner("tmux", ["-L", socketName, "new-window", "-d", "-P", "-F", "#{pane_id}",
        "-t", `${snapshot.name}:`, "sleep 60"])
      expect(live.exitCode).toBe(0)
      const mixed = { name: snapshot.name, paneIds: [...snapshot.paneIds, live.stdout.trim()] }
      expect((await post("/sessions/close-empty", mixed)).status).toBe(409)
      expect((await runner("tmux", ["-L", socketName, "kill-pane", "-t", live.stdout.trim()])).exitCode).toBe(0)
      const cleaned = await post("/sessions/clean-succeeded", { candidates: panes.map(p => p.task) })
      expect(await cleaned.json()).toEqual({ removed: [ok.task.id], skipped: [result.task.id], failed: [] })
      expect((await post("/sessions/close", snapshot)).status).toBe(409)
      const close = await post("/sessions/close-empty", { name: snapshot.name, paneIds: [result.task.paneId] })
      expect(await close.json()).toEqual({ removed: 1 })
      const remaining = await sessions()
      expect(remaining.map(s => s.name)).toEqual(["manual"])
      const manualClose = await post("/sessions/close", { name: "manual", paneIds: remaining[0].panes.map(p => p.paneId) })
      expect(await manualClose.json()).toEqual({ removed: 0 })
      expect(await sessions()).toEqual([])
      expect(await manager.listTasks()).toEqual([])
    } finally {
      const closed = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await closed
      await runner("tmux", ["-L", socketName, "kill-server"])
      await rm(dir, { recursive: true, force: true })
    }
  })
})
