import { execFileSync, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMuxManager } from "@misakacloud/opencode-mux-core"
import { expect, it, vi } from "vitest"
import mux, { type createMuxTools } from "../index"

// 用户级配置会覆盖测试 socket，隔离该入口。
vi.mock("node:os", async importOriginal => ({
  ...await importOriginal<typeof import("node:os")>(), userInfo: () => ({ homedir: "" }),
}))

const available = spawnSync("tmux", ["-V"]).status === 0

it.skipIf(!available)("只向发起会话投递 AI 命令的退出结果，人工接管和面板重启静默", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mux-notify-"))
  const socketName = `notify-${randomUUID().slice(0, 12)}`
  const options = { socketName, stateDir: cwd, byobuKeys: false, statusTheme: "off" as const }
  const panel = createMuxManager(options)
  const tmux = (...args: string[]) => execFileSync("tmux", ["-L", socketName, ...args])
  const tools: ReturnType<typeof createMuxTools> = []
  const synthetic = vi.fn().mockResolvedValue(undefined)
  const dispose = await mux.setup({
    location: { directory: cwd }, options, session: { synthetic },
    tool: { transform: async apply => {
      apply({ list: () => [], add: (tool: typeof tools[number]) => tools.push(tool) } as unknown as Parameters<typeof apply>[0])
      return { dispose: async () => {} }
    } },
  })
  const call = async (name: string, input: object) =>
    (await tools.find(tool => tool.name === name)!.execute(input, { sessionID: "ses_owner" })).metadata
  const gated = "while [ ! -f release ]; do sleep 0.05; done"
  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "isolated", "sleep 60", ";", "set", "-g", "default-shell", "/bin/sh")
    const sync = await call("mux_run_build", { name: "sync", command: "exit 0" })
    expect(sync.status).toBe("succeeded")
    const start = (name: string) => call("mux_service", { action: "start", name, command: `${gated}; exit 9` })
    const manual = await call("mux_service", {
      action: "start", name: "manual", command: `trap 'exit 0' INT; touch ready; ${gated}`,
    })
    await vi.waitFor(async () => expect(await readFile(join(cwd, "ready"), "utf8")).toBe(""))
    tmux("send-keys", "-t", String(manual.paneId), "C-c")
    await vi.waitFor(async () => {
      expect((await panel.listTasks({ name: "manual" }))[0].shell).toBe(true)
    }, { timeout: 3000 })
    tmux("send-keys", "-t", String(manual.paneId), "sh -c 'echo rerun > marker; exit 7'", "Enter")
    await vi.waitFor(async () => expect(await readFile(join(cwd, "marker"), "utf8")).toBe("rerun\n"), { timeout: 3000 })
    const replaced = await start("panel")
    await panel.restartTask(String(replaced.id), { source: "openchamber", command: "exit 4" })
    await start("stop")
    await call("mux_service", { action: "stop", name: "stop" })
    const service = await start("crash")
    await start("crash")
    const original = await start("restart")
    const restarted = await call("mux_restart", { id: original.id, command: `${gated}; exit 5` })
    const build = await call("mux_run_build", { name: "async", wait: false, command: `${gated}; exit 0` })
    const late = await call("mux_run_build", { name: "late", timeoutMs: 0, command: `${gated}; exit 42` })
    expect(late.timedOut).toBe(true)
    await writeFile(join(cwd, "release"), "")
    await vi.waitFor(() => expect(synthetic).toHaveBeenCalledTimes(4), { timeout: 4000 })
    for (const [task, exitCode] of [[service, 9], [build, 0], [late, 42], [restarted, 5]] as const) {
      expect(synthetic).toHaveBeenCalledWith(expect.objectContaining({
        sessionID: "ses_owner", delivery: "queue", resume: true,
        metadata: { taskId: task.id, runId: expect.any(String), exitCode, status: exitCode ? "failed" : "succeeded" },
      }))
    }
  } finally {
    dispose?.()
    spawnSync("tmux", ["-L", socketName, "kill-server"])
    await rm(cwd, { recursive: true, force: true })
  }
}, 15_000)
