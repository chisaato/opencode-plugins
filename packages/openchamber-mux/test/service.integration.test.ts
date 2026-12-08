import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCommandRunner, createMuxManager } from "@misakacloud/opencode-mux-core"
import { describe, expect, it } from "vitest"
import { createServiceServer } from "../service/app"

describe.skipIf(spawnSync("tmux", ["-V"]).status !== 0)("real HTTP and tmux visibility", () => {
  it("shares state, reports config mismatches, and reads declared redirected logs without altering exit state", async () => {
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
      expect((await manager.listPanes()).find((pane) => pane.taskId === result.task.id)).toMatchObject({ paneDead: false })
    } finally {
      const closed = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await closed
      await runner("tmux", ["-L", socketName, "kill-server"])
      await rm(dir, { recursive: true, force: true })
    }
  })
})
