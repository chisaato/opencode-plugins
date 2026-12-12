import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { createCommandRunner, createMuxClient, createMuxManager, projectMuxSession } from "../src"
import type { CommandRunner, MuxBackend, MuxManager } from "../src"

const version = spawnSync("tmux", ["-V"], { encoding: "utf8" })
const absent = (version.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"

describe.skipIf(absent)("real tmux on an isolated socket", () => {
  // 给硬盘 TMPDIR 留出 Unix socket 路径预算。
  const socketName = `oc-mux-test-${randomUUID().slice(0, 16)}`
  const backend: MuxBackend = { kind: "tmux", socketName }
  const run = createCommandRunner()
  let dir: string
  let runner: CommandRunner
  let manager: MuxManager
  const tmux = (...args: string[]) => runner("tmux", ["-L", socketName, ...args])

  beforeAll(async () => {
    expect(version.error).toBeUndefined()
    expect(version.status).toBe(0)
    dir = await mkdtemp(join(tmpdir(), "oc-mux-real-"))
    const config = join(dir, "tmux.conf")
    const shellEnv = join(dir, "sh.env")
    await writeFile(shellEnv, 'PS1="mux-test> "\n')
    await writeFile(config, `set-option -g default-shell /bin/sh\nset-option -g mouse off\nset-environment -g ENV "${shellEnv}"\n`)
    runner = (file, args, options) => {
      if (file !== "tmux" || args[0] !== "-L" || args[1] !== socketName) {
        throw new Error("Integration tests may only access the isolated tmux server")
      }
      return run(file, ["-f", config, ...args], {
        ...options, env: { ...process.env, ...options?.env, HOME: dir, XDG_CONFIG_HOME: dir, TMUX_TMPDIR: dir, TMUX: undefined },
      })
    }
    manager = createMuxManager({ backend, runner, stateDir: dir, pollIntervalMs: 30 })
  })

  afterAll(async () => {
    if (!dir) return
    try {
      if (runner) {
        const result = await runner("tmux", ["-L", socketName, "kill-server"])
        if (result.exitCode !== 0 && !/no server running|No such file or directory/.test(result.stderr)) {
          throw new Error(`Failed to remove the isolated tmux server: ${result.stderr}`)
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("records AI run exits once independently of retained shells and human reruns", async () => {
    for (const keepShellOnExit of [false, true]) {
      const result = await manager.runBuild({
        cwd: dir, name: `run-proof-${keepShellOnExit}`, source: "ai", sessionId: "ses_proof",
        command: "printf 'original-run\\n'; exit 42", keepShellOnExit, timeoutMs: 4_000,
      })
      expect(result.task.runId).toBeDefined()
      expect(result.task.exitCode).toBe(42)
      expect(await manager.readRunExit(result.task)).toEqual({ exitCode: 42, interrupted: false })
      if (keepShellOnExit) {
        await manager.sendInput(result.task.id, "echo human-rerun; false", { enter: true })
        await vi.waitFor(async () => expect(await manager.captureLogs(result.task.id)).toContain("human-rerun"))
        expect(await manager.readRunExit(result.task)).toEqual({ exitCode: 42, interrupted: false })
      }
      await manager.removeTask(result.task.id)
    }
  })

  it("records Ctrl+C even when the original AI command gracefully returns zero", async () => {
    for (const keepShellOnExit of [false, true]) {
      const ready = join(dir, `interrupt-ready-${keepShellOnExit}`)
      const { task } = await manager.runBuild({
        cwd: dir, name: `interrupt-proof-${keepShellOnExit}`, source: "ai", sessionId: "ses_proof",
        command: `trap 'exit 0' INT; touch '${ready}'; while :; do sleep 0.1; done`,
        keepShellOnExit, wait: false,
      })
      await vi.waitFor(async () => expect(await readFile(ready, "utf8")).toBe(""))
      expect((await tmux("send-keys", "-t", task.paneId, "C-c")).exitCode).toBe(0)
      await vi.waitFor(async () => expect(await manager.readRunExit(task)).toEqual({ exitCode: 0, interrupted: true }))
      await manager.removeTask(task.id)
    }
  })

  it("binds explicit logs to creation cwd, preserves failures through file loss and rotation", async () => {
    const result = await manager.runBuild({
      name: "redirected", cwd: dir, command: "printf 'external-only\\n' > explicit.log; exit 42",
      logPath: "explicit.log", sessionId: "ses_log", source: "ai", timeoutMs: 4_000,
    })
    expect(result.task).toMatchObject({ logPath: join(dir, "explicit.log"), exitCode: 42, status: "failed" })
    expect(result.tail).toContain("external-only")
    const logs = await manager.readLogs(result.task.id, 2)
    expect(logs).toMatchObject({ sources: [{ kind: "pane" }, { kind: "file", path: join(dir, "explicit.log") }] })
    expect(logs.tail).toContain("external-only")
    await rm(join(dir, "explicit.log"))
    expect((await manager.readLogs(result.task.id)).sources[1].error).toContain("ENOENT")
    expect(await manager.listTasks({ name: "redirected" })).toContainEqual(expect.objectContaining({ exitCode: 42, status: "failed" }))
    await writeFile(join(dir, "explicit.log"), "rotated\n")
    expect((await manager.readLogs(result.task.id)).tail).toContain("rotated")
    const reopened = createMuxManager({ backend, runner, stateDir: dir })
    expect(await reopened.listTasks()).toContainEqual(expect.objectContaining({ id: result.task.id, logPath: join(dir, "explicit.log") }))
  })

  it("keeps project-wide session visibility and rereads asynchronous/timeout snapshots", async () => {
    const cwd = join(dir, "visibility")
    const worktree = join(dir, "other-worktree")
    await mkdir(cwd)
    await mkdir(worktree)
    const first = await manager.runBuild({ cwd, name: "first", command: "sleep 0.3; echo first", wait: false, sessionId: "ses_one", source: "ai" })
    const second = await manager.runBuild({ cwd, name: "second", command: "sleep 0.3; exit 7", timeoutMs: 0, sessionId: "ses_two", source: "ai" })
    expect(second.timedOut).toBe(true)
    await manager.runBuild({ cwd: worktree, name: "separate", command: "true", sessionId: "ses_other" })
    expect(await manager.listTasks({ cwd })).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.task.id, sessionId: "ses_one" }),
      expect.objectContaining({ id: second.task.id, sessionId: "ses_two" }),
    ]))
    expect(await manager.listTasks({ cwd })).toHaveLength(2)
    expect(await manager.listTasks()).toContainEqual(expect.objectContaining({ cwd: worktree }))
    await vi.waitFor(async () => {
      expect(await manager.listTasks({ cwd })).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.task.id, status: "succeeded" }),
        expect.objectContaining({ id: second.task.id, status: "failed", exitCode: 7 }),
      ]))
    })
    expect(await manager.captureLogs(first.task.id)).toContain("first")
  })

  it("does not infer redirected files or detached children, and preserves caller pipefail", async () => {
    const plain = await manager.runBuild({ cwd: dir, name: "no-log-path", command: "echo hidden-output > hidden.log" })
    expect(plain.tail).not.toContain("hidden-output")
    expect(await manager.readLogs(plain.task.id)).toMatchObject({ sources: [{ kind: "pane", label: expect.stringContaining("不含调用方重定向") }] })
    const tee = await manager.runBuild({
      cwd: dir, name: "pipefail", command: "bash -o pipefail -c 'exit 42 | tee tee.log'",
    })
    expect(tee.task).toMatchObject({ status: "failed", exitCode: 42 })
    const detached = await manager.runBuild({ cwd: dir, name: "detached", command: "sleep 1 </dev/null >/dev/null 2>&1 &" })
    expect(detached.task).toMatchObject({ status: "succeeded", exitCode: 0 })
  })

  it("adopts a manual pane and restarts by input without replacing its shell", async () => {
    const session = "manual-adoption"
    const mux = createMuxClient(backend, runner)
    expect((await tmux("new-session", "-d", "-s", session)).exitCode).toBe(0)
    let paneId: string | undefined
    try {
      // An interactive shell survives C-c; a pane running sleep directly does not.
      const manual = await tmux("new-window", "-d", "-t", `${session}:`, "-c", dir, "-P", "-F", "#{pane_id}", "/bin/sh -i")
      expect(manual.exitCode).toBe(0)
      paneId = manual.stdout.trim()
      await mux.sendKeys(paneId, "export ADOPTION_MARKER=preserved; sleep 60", true)
      await vi.waitFor(async () => expect((await mux.listPanes()).find((pane) => pane.paneId === paneId)).toMatchObject({
        managed: false, foregroundCommand: expect.stringContaining("sleep 60"),
      }))
      expect((await manager.listPanes()).some((pane) => pane.paneId === paneId)).toBe(false)
      expect(await manager.listPanes({ all: true, cwd: dir })).toContainEqual(expect.objectContaining({ paneId }))
      const before = (await mux.listPanes()).find((pane) => pane.paneId === paneId)!
      const remain = await tmux("show-options", "-Apv", "-t", paneId, "remain-on-exit")
      const hooks = await tmux("show-hooks", "-p", "-t", paneId)
      const task = await manager.adoptPane({ paneId, name: "adopted" })
      expect(task).toMatchObject({
        paneId, status: "running", role: "service",
        command: expect.stringContaining("sleep 60"), runningCommand: expect.stringContaining("sleep 60"),
      })
      expect(await manager.adoptPane({ paneId, name: "ignored" })).toEqual(task)
      expect(await manager.listTasks({ name: "adopted" })).toContainEqual(expect.objectContaining({ id: task.id }))
      expect((await tmux("show-options", "-Apv", "-t", paneId, "remain-on-exit")).stdout).toBe(remain.stdout)
      expect((await tmux("show-hooks", "-p", "-t", paneId)).stdout).toBe(hooks.stdout)
      expect(await manager.restartTask(task.id, { mode: "input", command: 'echo restarted:$ADOPTION_MARKER' })).toMatchObject({
        ok: true, task: { id: task.id, paneId, panePid: before.panePid, command: task.command, restartCount: 0 },
      })
      await vi.waitFor(async () => expect(await manager.captureLogs(task.id)).toMatch(/^restarted:preserved$/m))
      expect((await mux.listPanes()).find((pane) => pane.paneId === paneId)?.panePid).toBe(before.panePid)
    } finally {
      await mux.killSession(session)
    }
  })

  it("keeps fast exit panes and metadata, capturing both exit 0 and exit 42 output", async () => {
    const options = { cwd: dir, name: "fast build", sessionId: "ses_real", timeoutMs: 4_000, keepShellOnExit: true }
    const first = await manager.runBuild({ ...options, command: "printf 'hello-fast\\n'; exit 0" })
    expect(first).toMatchObject({
      ok: true, timedOut: false, tail: expect.stringContaining("hello-fast"), task: { status: "succeeded", exitCode: 0, shell: true },
    })
    const second = await manager.runBuild({ ...options, command: "printf 'failure-fast\\n'; exit 42" })
    expect(second).toMatchObject({
      ok: false, timedOut: false, tail: expect.stringContaining("failure-fast"), task: {
        paneId: first.task.paneId, id: first.task.id, exitCode: 42, status: "failed", restartCount: 1, shell: true,
      },
    })
    const mux = createMuxClient(backend, runner)
    expect(await mux.listPanes()).toContainEqual(expect.objectContaining({
      paneId: first.task.paneId, paneDead: false, taskId: first.task.id, managed: true,
      role: "build", sessionId: "ses_real", taskName: "fast build", cwd: dir,
      sessionName: projectMuxSession(dir), command: "printf 'failure-fast\\n'; exit 42",
    }))
    expect(await manager.captureLogs(first.task.id)).toContain("failure-fast")
  })

  it("cleans only confirmed history while preserving running, manual, and default shell panes", async () => {
    const cwd = join(dir, "history-project")
    await mkdir(cwd)
    const project = { cwd, retentionDays: 0 }
    const { task: shell } = await manager.runBuild({ cwd, name: "shell", command: "exit 0", timeoutMs: 4_000, keepShellOnExit: true })
    expect(shell).toMatchObject({ status: "succeeded", shell: true })
    const { task: running } = await manager.runBuild({ cwd, name: "running", command: "exec sleep 30", wait: false })
    const { task: lost } = await manager.runBuild({ cwd, name: "lost", command: "exec sleep 30", wait: false })
    const mux = createMuxClient(backend, runner)
    await mux.killPane(lost.paneId)
    const manual = await tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `${projectMuxSession(cwd)}:`, "sleep 30")
    expect(manual.exitCode).toBe(0)
    const candidates = await manager.previewHistory(project)
    expect(candidates.map(({ id }) => id)).toEqual([lost.id])
    expect(await manager.cleanHistory({ ...project, candidates })).toEqual({ removed: [lost.id], skipped: [], failed: [] })
    const withShell = { ...project, includeShell: true }
    const shellCandidates = await manager.previewHistory(withShell)
    expect(shellCandidates.map(({ id }) => id)).toEqual([shell.id])
    expect(await manager.cleanHistory({ ...withShell, candidates: shellCandidates })).toEqual({ removed: [shell.id], skipped: [], failed: [] })
    const remaining = (await mux.listPanes()).filter((pane) => pane.sessionName === projectMuxSession(cwd))
    expect(remaining.map(({ paneId }) => paneId).sort()).toEqual([running.paneId, manual.stdout.trim()].sort())
    await manager.closeSession({ cwd })
  })

  it("retains pane options and remain-on-exit across direct respawn-pane -k", async () => {
    const mux = createMuxClient(backend, runner)
    const paneId = await mux.createManagedPane({
      id: "external-restart", role: "build", name: "external", cwd: dir, command: "exit 0", muxSession: projectMuxSession(dir),
    })
    await vi.waitFor(async () => {
      expect((await mux.listPanes()).find((pane) => pane.paneId === paneId)).toMatchObject({ paneDead: true, exitCode: 0 })
    })
    const [first] = await manager.listTasks({ name: "external" })
    await mux.respawnPane(paneId, { cwd: dir, command: "printf 'external restart\\n'; exit 42" })
    await vi.waitFor(async () => {
      expect((await manager.listTasks({ name: "external" }))[0]).toMatchObject({
        paneId, id: first.id, status: "failed", exitCode: 42, restartCount: 1,
      })
    })
    expect((await mux.listPanes()).find((pane) => pane.paneId === paneId)).toMatchObject({
      taskId: "external-restart", managed: true, taskName: "external", command: "exit 0",
    })
    const remain = await runner("tmux", ["-L", socketName, "show-options", "-p", "-v", "-t", paneId, "remain-on-exit"])
    expect(remain.stdout.trim()).toBe("on")
    expect(await mux.capturePane(paneId)).toBe("external restart")
    await mux.killPane(paneId)
    expect(await manager.listTasks({ name: "external" })).toMatchObject([{ status: "gone" }])
  })

  it("sends terminal C-c to a long-running service and preserves the stopped pane", async () => {
    const options = { cwd: dir, name: "interrupt-service" }
    const started = await manager.serviceAction({
      ...options, action: "start", command: "printf 'ready\\n'; exec sleep 30",
    })
    expect(started.task?.status).toBe("running")
    await vi.waitFor(async () => expect(await manager.captureLogs(started.task!.id)).toContain("ready"))
    const stopped = await manager.serviceAction({ ...options, action: "stop" })
    expect(stopped).toMatchObject({ ok: true, task: { status: "stopped", paneId: started.task!.paneId, shell: true } })
    expect(stopped.task?.exitCode).toBe(130)
    const marker = join(dir, "exit", `p${started.task!.paneId.slice(1)}_${started.task!.id}_${started.task!.panePid}.txt`)
    expect(await readFile(marker, "utf8")).toBe("130\n")
    await vi.waitFor(async () => expect(await manager.captureLogs(started.task!.id)).toContain("mux-test>"))
    const status = await manager.serviceAction({ ...options, action: "status" })
    expect(status.task?.status).toBe("stopped")
    await createMuxClient(backend, runner).killPane(started.task!.paneId)
    expect(await manager.listTasks({ name: options.name })).toMatchObject([{ status: "gone" }])
    await manager.pruneGone({ name: options.name })
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves literal input and command metadata containing tmux separators", async () => {
    const command = "printf 'ready\\n';\nIFS= read -r line; printf 'got:%s\\n' \"$line\";"
    const { task } = await manager.runBuild({ name: "literal input", cwd: dir, command, wait: false })
    await vi.waitFor(async () => expect(await manager.captureLogs(task.id)).toContain("ready"))
    await manager.sendInput(task.id, "C-c;", { enter: true })
    await vi.waitFor(async () => {
      expect((await manager.listTasks({ name: "literal input" }))[0]?.status).toBe("succeeded")
    })
    expect(await manager.captureLogs(task.id)).toContain("got:C-c;")
    const pane = (await createMuxClient(backend, runner).listPanes()).find((pane) => pane.taskId === task.id)
    expect(pane?.command).toBe(command)
  })

  it("unblocks wait-for promptly, preserving the pane exit code", async () => {
    const slowPoll = createMuxManager({ backend, runner, stateDir: dir, pollIntervalMs: 3_000 })
    const before = Date.now()
    const result = await slowPoll.runBuild({
      name: "wait channel", cwd: dir, command: "sleep 0.2; printf 'signalled\\n'; exit 42", timeoutMs: 5_000,
    })
    expect(Date.now() - before).toBeLessThan(2_500)
    expect(result).toMatchObject({
      ok: false, timedOut: false, tail: expect.stringContaining("signalled"), task: { status: "failed", exitCode: 42 },
    })
  })

  it("保留失败任务的交互 shell，接受未提交输入，并仅为 mux 会话设置 Byobu 键位", async () => {
    const { task } = await manager.runBuild({ cwd: dir, name: "failed shell", command: "false", keepShellOnExit: true })
    expect((await manager.listTasks({ name: task.name }))[0]).toMatchObject({ status: "failed", exitCode: 1, shell: true })
    const marker = join(dir, "exit", `p${task.paneId.slice(1)}_${task.id}_${task.panePid}.txt`)
    expect(await readFile(marker, "utf8")).toBe("1\n")
    await vi.waitFor(async () => expect(await manager.captureLogs(task.id)).toContain("mux-test>"))
    await manager.sendInput(task.id, "printf '%s\\n' pending-command", { enter: false })
    await vi.waitFor(async () => expect(await manager.captureLogs(task.id)).toContain("mux-test> printf '%s\\n' pending-command"))
    expect(await manager.captureLogs(task.id)).not.toMatch(/^pending-command$/m)

    const keys = await tmux("list-keys", "-T", "mux-byobu")
    expect(keys.stdout).toMatch(/F3\s+previous-window/)
    expect(keys.stdout).toMatch(/F4\s+next-window/)
    expect((await tmux("show-options", "-v", "-t", task.muxSession, "key-table")).stdout.trim()).toBe("mux-byobu")

    const restarted = await manager.restartTask(task.id, { command: "sleep 30" })
    expect(restarted.task).toMatchObject({ status: "running", paneId: task.paneId, restartCount: 1 })
    expect((await tmux("display-message", "-p", "-t", task.paneId, "#{pane_id}:#{pane_dead}")).stdout.trim()).toBe(`${task.paneId}:0`)
    await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("为 Byobu 创建的 mux 会话组成员启用 F3/F4/F6，不影响无关会话", async () => {
    const { task } = await manager.runBuild({ cwd: dir, name: "grouped keys", command: "sleep 30", wait: false })
    expect((await tmux("show-options", "-v", "-t", task.muxSession, "key-table")).stdout.trim()).toBe("mux-byobu")
    // 不指定名称，复现 byobu-select-session 的会话组创建方式。
    const grouped = await tmux("new-session", "-d", "-t", task.muxSession, "-P", "-F", "#{session_name}")
    expect(grouped.exitCode).toBe(0)
    const groupedSession = grouped.stdout.trim()
    expect(groupedSession).toMatch(/^oc-/)
    expect((await tmux("show-options", "-v", "-t", groupedSession, "key-table")).stdout.trim()).toBe("mux-byobu")
    for (const [key, command] of [["F3", "previous-window"], ["F4", "next-window"], ["F6", "detach-client"]]) {
      const binding = await tmux("list-keys", "-T", "mux-byobu", key)
      expect(binding.exitCode).toBe(0)
      expect(binding.stdout).toMatch(new RegExp(`${key}\\s+${command}`))
    }
    expect((await tmux("new-session", "-d", "-s", "unrelated-test-session")).exitCode).toBe(0)
    expect((await tmux("show-options", "-Av", "-t", "unrelated-test-session", "key-table")).stdout.trim()).toBe("root")
    expect((await tmux("kill-session", "-t", `=${groupedSession}`)).exitCode).toBe(0)
    expect((await tmux("kill-session", "-t", "=unrelated-test-session")).exitCode).toBe(0)
  })

  it("exit 清理非当前窗口，Ctrl+D 关闭最后一个窗口并允许 prune 清理哨兵", async () => {
    const cwd = join(dir, "shell-cleanup")
    await mkdir(cwd)
    const { task: first } = await manager.runBuild({ cwd, name: "exit", command: "false", keepShellOnExit: true })
    const { task: last } = await manager.runBuild({ cwd, name: "eof", command: "true", keepShellOnExit: true })
    const markers = [first, last].map((task) => join(dir, "exit", `p${task.paneId.slice(1)}_${task.id}_${task.panePid}.txt`))
    expect(await Promise.all(markers.map((marker) => readFile(marker, "utf8")))).toEqual(["1\n", "0\n"])
    for (const { id, paneId } of [first, last]) {
      const hooks = await tmux("show-hooks", "-p", "-t", paneId, "pane-died")
      expect(hooks.stdout).toMatch(/pane-died\[100\].*pane_dead.*kill-pane/)
      await vi.waitFor(async () => expect(await manager.captureLogs(id)).toContain("mux-test>"))
    }

    expect((await tmux("select-window", "-t", last.paneId)).exitCode).toBe(0)
    const windows = () => tmux("list-windows", "-t", first.muxSession, "-F", "#{pane_id}")
    expect((await windows()).stdout.trim().split("\n")).toEqual([first.paneId, last.paneId])
    expect((await tmux("send-keys", "-t", first.paneId, "exit", "Enter")).exitCode).toBe(0)
    await vi.waitFor(async () => {
      expect((await windows()).stdout.trim()).toBe(last.paneId)
      expect(await manager.listTasks({ cwd, name: first.name })).toMatchObject([{ id: first.id, status: "gone" }])
    })
    await expect(manager.sendInput(first.id, "anything")).rejects.toMatchObject({ code: "TASK_NO_LIVE_PANE" })

    expect((await tmux("send-keys", "-t", last.paneId, "C-d")).exitCode).toBe(0)
    await vi.waitFor(async () => {
      const session = await tmux("has-session", "-t", `=${first.muxSession}`)
      expect(session.exitCode).toBe(1)
      expect(session.stderr).toContain("can't find session")
    })
    expect(await manager.listTasks({ cwd, status: "gone" })).toHaveLength(2)
    expect(await manager.pruneGone({ cwd })).toHaveLength(2)
    expect(await manager.listTasks({ cwd })).toEqual([])
    for (const marker of markers) await expect(readFile(marker, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("mux_restart 为 hook 已清理的任务新建窗口，保留任务 ID", async () => {
    const cwd = join(dir, "restart-cleanup")
    await mkdir(cwd)
    const { task: old } = await manager.runBuild({ cwd, name: "rebuild", command: "false", keepShellOnExit: true })
    const { task: sibling } = await manager.runBuild({ cwd, name: "sibling", command: "sleep 30", wait: false })
    await vi.waitFor(async () => expect(await manager.captureLogs(old.id)).toContain("mux-test>"))
    expect((await tmux("send-keys", "-t", old.paneId, "exit", "Enter")).exitCode).toBe(0)
    await vi.waitFor(async () => expect(await manager.listTasks({ cwd, name: old.name })).toMatchObject([{ status: "gone" }]))

    const restarted = await manager.restartTask(old.id, { command: "sleep 30" })
    expect(restarted).toMatchObject({ ok: true, task: { id: old.id, muxSession: old.muxSession, status: "running", restartCount: 1 } })
    expect(restarted.task!.paneId).not.toBe(old.paneId)
    const windows = await tmux("list-windows", "-t", old.muxSession, "-F", "#{pane_id}")
    expect(new Set(windows.stdout.trim().split("\n"))).toEqual(new Set([sibling.paneId, restarted.task!.paneId]))
    const marker = join(dir, "exit", `p${old.paneId.slice(1)}_${old.id}_${old.panePid}.txt`)
    await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("启用 hook 时仍可强制停止并移除任务，重复 kill-pane 不报错", async () => {
    const cwd = join(dir, "force-stop-cleanup")
    await mkdir(cwd)
    const started = await manager.serviceAction({
      cwd, name: "force-stop", action: "start", command: "trap '' INT; printf 'ready\\n'; exec sleep 30",
    })
    const { id, paneId } = started.task!
    await vi.waitFor(async () => expect(await manager.captureLogs(id)).toContain("ready"))
    expect(await manager.stopTask(id, { timeoutMs: 0, force: true })).toMatchObject({ ok: true, task: { status: "stopped", forceStopped: true } })
    const mux = createMuxClient(backend, runner)
    expect((await mux.listPanes()).some((pane) => pane.paneId === paneId)).toBe(false)
    await expect(mux.killPane(paneId)).resolves.toBeUndefined()
    expect(await manager.removeTask(id)).toMatchObject({ ok: true })
    expect(await manager.listTasks({ cwd })).toEqual([])
  })

  it("关闭两项功能时，保留原有的 dead pane 和默认键表", async () => {
    const cwd = join(dir, "legacy")
    await mkdir(cwd)
    const legacy = createMuxManager({ backend, runner, stateDir: dir, keepShellOnExit: false, byobuKeys: false })
    const { task } = await legacy.runBuild({ cwd, name: "legacy", command: "false" })
    expect(task).toMatchObject({ status: "failed", exitCode: 1 })
    expect(task.shell).toBeUndefined()
    const pane = (await createMuxClient(backend, runner).listPanes()).find((pane) => pane.paneId === task.paneId)
    expect(pane).toMatchObject({ paneDead: true, exitCode: 1 })
    expect((await tmux("show-hooks", "-p", "-t", task.paneId, "pane-died")).stdout.trim()).toBe("")
    const keys = await runner("tmux", ["-L", socketName, "show-options", "-Av", "-t", task.muxSession, "key-table"])
    expect(keys.stdout.trim()).toBe("root")
  })

  it("按精确名称关闭项目会话，不关闭名称相近的会话", async () => {
    const cwd = join(dir, "close")
    await mkdir(cwd)
    const { task } = await manager.runBuild({ cwd, name: "close", command: "false" })
    const neighbor = `${task.muxSession}-neighbor`
    expect((await tmux("new-session", "-d", "-s", neighbor)).exitCode).toBe(0)
    expect(await manager.closeSession({ cwd })).toEqual({ ok: true, removed: 1, sessionName: task.muxSession })
    expect(await manager.closeSession({ cwd })).toEqual({ ok: true, removed: 0, sessionName: task.muxSession })
    const sessions = (await tmux("list-sessions", "-F", "#{session_name}")).stdout.trim().split("\n")
    expect(sessions).toContain(neighbor)
    expect(sessions).not.toContain(task.muxSession)
  })

  it("默认主题覆盖首窗、受管新窗和模拟 F2 新窗，并原样移植 root 鼠标绑定", async () => {
    const cwd = join(dir, "theme-powerline")
    await mkdir(cwd)
    const { task } = await manager.runBuild({ cwd, name: "theme", command: "sleep 30", wait: false, keepShellOnExit: true })
    const { task: managed } = await manager.runBuild({ cwd, name: "managed theme", command: "sleep 30", wait: false })
    const session = task.muxSession
    const sessionOptions = {
      status: "on", "status-position": "bottom", "status-interval": "1", "status-justify": "left",
      "status-style": "bg=#333333,fg=#eeeeee", "status-left-style": "default", "status-left-length": "16",
      "status-left": "#[bg=#5faf5f,fg=#1c1c1c,bold] mux #[bg=#333333,fg=#5faf5f,nobold]#[default] ",
      "status-right-style": "default", "status-right-length": "96",
      "status-right": "#[bg=#333333,fg=#4e4e4e]#[bg=#4e4e4e,fg=#eeeeee] #S #[bg=#4e4e4e,fg=#1c1c1c]#[bg=#1c1c1c,fg=#b8b8b8] %Y-%m-%d #[fg=#eeeeee,bold]%H:%M:%S #[default]",
      mouse: "on", "renumber-windows": "on", "visual-activity": "off",
      "message-style": "bg=#75507b,fg=#eeeeee,bold", "message-command-style": "bg=#333333,fg=#87d75f,bold",
    }
    await Promise.all(Object.entries(sessionOptions).map(async ([key, value]) => {
      expect((await tmux("show-options", "-v", "-t", session, key)).stdout).toBe(`${value}\n`)
    }))
    expect((await tmux("show-hooks", "-t", session, "after-new-window")).stdout).toMatch(/after-new-window\[100\].*window-status-current-format/)
    expect((await tmux("show-hooks", "-p", "-t", task.paneId, "pane-died")).stdout).toContain("pane-died[100]")

    const f2 = await tmux("list-keys", "-T", "mux-byobu", "F2")
    expect(f2.stdout).toMatch(/F2\s+new-window -c "#\{pane_current_path\}"/)
    // 模拟 F2 的 new-window 命令，不通过 manager，验证新窗只靠 hook 就能套用主题。
    const manual = await tmux("new-window", "-d", "-t", `${session}:`, "-c", "#{pane_current_path}", "-P", "-F", "#{pane_id}", "sleep 30")
    expect(manual.exitCode).toBe(0)
    for (const pane of [task.paneId, managed.paneId, manual.stdout.trim()]) {
      expect((await tmux("show-options", "-wv", "-t", pane, "window-status-format")).stdout).toBe(" #I  #W#{?window_flags,#{window_flags},} \n")
      expect((await tmux("show-options", "-wv", "-t", pane, "pane-active-border-style")).stdout.trim()).toBe("fg=#5faf5f")
      expect((await tmux("show-options", "-wv", "-t", pane, "monitor-activity")).stdout.trim()).toBe("on")
      expect((await tmux("show-options", "-wv", "-t", pane, "automatic-rename")).stdout).toBe("")
    }
    const listMouse = async (table: string) => (await tmux("list-keys", "-T", table)).stdout.split("\n")
      .flatMap((line) => line.match(new RegExp(`-T ${table}\\s+((?:[CMS]-)*(?:Mouse|Wheel|DoubleClick|TripleClick)\\S*)\\s+(.*)`))?.slice(1).join(" ") ?? [])
    const rootMouse = await listMouse("root")
    expect(rootMouse).toEqual(expect.arrayContaining([expect.stringMatching(/^MouseDown1Status /), expect.stringMatching(/^DoubleClick1Pane /)]))
    expect(await listMouse("mux-byobu")).toEqual(rootMouse)
    expect((await tmux("show-options", "-gv", "mouse")).stdout.trim()).toBe("off")
  })

  it("ascii 使用纯文本标签并传给后续窗口，off 不写外观选项或主题 hook", async () => {
    for (const statusTheme of ["ascii", "off"] as const) {
      const cwd = join(dir, `theme-${statusTheme}`)
      await mkdir(cwd)
      const variant = createMuxManager({ backend, runner, stateDir: dir, statusTheme })
      const { task } = await variant.runBuild({ cwd, name: statusTheme, command: "sleep 30", wait: false })
      const { muxSession } = task
      const right = await tmux("show-options", "-v", "-t", muxSession, "status-right")
      const hooks = await tmux("show-hooks", "-t", muxSession, "after-new-window")
      if (statusTheme === "off") {
        expect(right.stdout).toBe("")
        expect(hooks.stdout).not.toContain("after-new-window[100]")
        expect((await tmux("show-options", "-wv", "-t", task.paneId, "window-status-current-format")).stdout).toBe("")
        expect((await tmux("show-options", "-v", "-t", muxSession, "mouse")).stdout).toBe("")
      } else {
        expect(right.stdout).toBe("#S + %Y-%m-%d + %H:%M:%S\n")
        expect(hooks.stdout).toContain("after-new-window[100]")
        const manual = await tmux("new-window", "-d", "-t", `${muxSession}:`, "-P", "-F", "#{pane_id}", "sleep 30")
        expect(manual.exitCode).toBe(0)
        for (const pane of [task.paneId, manual.stdout.trim()]) {
          expect((await tmux("show-options", "-wv", "-t", pane, "window-status-current-format")).stdout).toBe(" #I:#W#{?window_flags,#{window_flags},} \n")
        }
      }
    }
  })

  it("解析 root 键表失败时绑定核心鼠标操作", async () => {
    const cwd = join(dir, "theme-mouse-fallback")
    await mkdir(cwd)
    const failingList: CommandRunner = (file, args, options) => {
      if (args[2] === "list-keys") return Promise.resolve({ exitCode: 0, stdout: "不可解析", stderr: "" })
      return runner(file, args, options)
    }
    const fallback = createMuxManager({ backend, runner: failingList, stateDir: dir })
    await fallback.runBuild({ cwd, name: "fallback", command: "sleep 30", wait: false })
    const keys = await tmux("list-keys", "-T", "mux-byobu")
    expect(keys.exitCode).toBe(0)
    for (const key of ["MouseDown1Status", "WheelUpStatus", "WheelDownStatus", "MouseDown1Pane",
      "WheelUpPane", "WheelDownPane", "MouseDrag1Pane", "MouseDrag1Border"]) {
      expect(keys.stdout).toMatch(new RegExp(`\\b${key}\\s`))
    }
  })

  it("按 role 区分 keepShellOnExit 默认策略，并支持 runBuild 单次覆盖", async () => {
    const cwd = join(dir, "role-policy")
    await mkdir(cwd)
    const defaultBuild = await manager.runBuild({ cwd, name: "default-build", command: "printf 'no-shell\\n'; exit 7" })
    expect(defaultBuild.task).toMatchObject({ status: "failed", exitCode: 7 })
    expect(defaultBuild.task.shell).toBeUndefined()
    const deadPane = (await createMuxClient(backend, runner).listPanes()).find((p) => p.paneId === defaultBuild.task.paneId)
    expect(deadPane).toMatchObject({ paneDead: true, exitCode: 7 })
    expect((await tmux("show-hooks", "-p", "-t", defaultBuild.task.paneId, "pane-died")).stdout.trim()).toBe("")

    const optedInBuild = await manager.runBuild({ cwd, name: "optin-build", command: "printf 'with-shell\\n'; exit 0", keepShellOnExit: true })
    expect(optedInBuild.task).toMatchObject({ status: "succeeded", exitCode: 0, shell: true })
    expect((await tmux("show-hooks", "-p", "-t", optedInBuild.task.paneId, "pane-died")).stdout).toContain("pane-died[100]")

    const svc = await manager.serviceAction({ cwd, name: "svc", action: "start", command: "printf 'svc-up\\n'; exec sleep 30" })
    await vi.waitFor(async () => expect(await manager.captureLogs(svc.task!.id)).toContain("svc-up"))
    const stopped = await manager.serviceAction({ cwd, name: "svc", action: "stop" })
    expect(stopped.task).toMatchObject({ status: "stopped", exitCode: 130, shell: true })
  })

  it("maxRetainedBuildPanes 按 updatedAt 升序清理最旧已完成 build，保留 running、service 和其他项目 pane", async () => {
    const cwd = join(dir, "lru-project")
    const otherCwd = join(dir, "lru-other")
    await mkdir(cwd)
    await mkdir(otherCwd)
    const lru = createMuxManager({ backend, runner, stateDir: dir, pollIntervalMs: 30, maxRetainedBuildPanes: 2 })
    const { task: svc } = await lru.serviceAction({ cwd, name: "svc", action: "start", command: "exec sleep 30" })
    const { task: running } = await lru.runBuild({ cwd, name: "running", command: "exec sleep 30", wait: false })
    const { task: other } = await lru.runBuild({ cwd: otherCwd, name: "other", command: "exit 0" })
    const { task: b1 } = await lru.runBuild({ cwd, name: "b1", command: "exit 0" })
    const { task: b2 } = await lru.runBuild({ cwd, name: "b2", command: "exit 1" })
    const { task: b3 } = await lru.runBuild({ cwd, name: "b3", command: "exit 0" })

    const tasks = await lru.listTasks()
    expect(tasks.some((t) => t.id === b1.id)).toBe(false)
    expect(tasks.map((t) => t.id)).toEqual(expect.arrayContaining([svc!.id, running.id, other.id, b2.id, b3.id]))
    const livePanes = await createMuxClient(backend, runner).listPanes()
    expect(livePanes.some((p) => p.paneId === b1.paneId)).toBe(false)
    expect(livePanes.some((p) => p.paneId === b2.paneId)).toBe(true)
    expect(livePanes.some((p) => p.paneId === running.paneId)).toBe(true)
    expect(livePanes.some((p) => p.paneId === svc!.paneId)).toBe(true)
  })
})

it.skipIf(absent || process.platform === "win32")("loads explicit tmux.conf only when the isolated server starts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-mux-explicit-"))
  const socketName = `oc-mux-conf-${randomUUID().slice(0, 16)}`
  const config = join(dir, "host config.conf")
  const cwd = join(dir, "workspace")
  const run = createCommandRunner()
  const calls: string[][] = []
  const runner: CommandRunner = (file, args, options) => {
    if (file !== "tmux" || args[0] !== "-L" || args[1] !== socketName) {
      throw new Error("Integration tests may only access the isolated tmux server")
    }
    calls.push([...args.slice(2)])
    return run(file, args, {
      ...options, env: { ...process.env, ...options?.env, HOME: dir, XDG_CONFIG_HOME: dir, TMUX_TMPDIR: dir, TMUX: undefined },
    })
  }
  const tmux = (...args: string[]) => runner("tmux", ["-L", socketName, ...args])
  const writeConfig = (style: string) => writeFile(config, [
    `set-option -g status-style ${style}`,
    `set-option -gw window-status-current-style ${style}`,
    "set-option -g key-table host-keys",
    "bind-key -T host-keys F4 next-window",
    "",
  ].join("\n"))

  try {
    await mkdir(cwd)
    await writeFile(join(cwd, "tmux.conf"), "set-option -g status-style bg=red\n")
    const originalStyle = "fg=white,bg=blue"
    await writeConfig(originalStyle)
    const client = createMuxClient({ kind: "tmux", socketName, tmuxConfig: config }, runner)
    const task = { id: "first", role: "service", name: "first", cwd, command: "sleep 30", muxSession: "one" } as const
    const first = await client.createManagedPane(task)
    await writeConfig("fg=black,bg=white")
    const second = await client.createManagedPane({ ...task, id: "second", name: "second" })
    const third = await client.createManagedPane({ ...task, id: "third", name: "third", muxSession: "two" })
    for (const session of ["one", "two"]) {
      expect((await tmux("show-options", "-Av", "-t", session, "status-style")).stdout.trim()).toBe(originalStyle)
      expect((await tmux("show-options", "-Av", "-t", session, "key-table")).stdout.trim()).toBe("host-keys")
    }
    for (const paneId of [first, second, third]) {
      expect((await tmux("show-options", "-Awv", "-t", paneId, "window-status-current-style")).stdout.trim()).toBe(originalStyle)
    }
    expect(calls.filter((args) => args.includes("-f")).map((args) => args.slice(0, 6))).toEqual(
      ["one", "one", "two"].map((session) => ["-f", config, "new-session", "-d", "-s", session]),
    )
    expect(calls.some((args) => args[0] === "source-file")).toBe(false)
  } finally {
    try {
      const result = await tmux("kill-server")
      if (result.exitCode !== 0 && !/no server running|No such file or directory/.test(result.stderr)) {
        throw new Error(`Failed to remove the isolated tmux server: ${result.stderr}`)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

const zshProbe = spawnSync("sh", ["-c", "command -v zsh"], { encoding: "utf8" })
const zshBin = zshProbe.status === 0 ? zshProbe.stdout.trim() : ""

it.skipIf(absent || !zshBin || process.platform === "win32")("isolates zsh history to the tmux session across retained shells and new windows without polluting global .zsh_history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oc-mux-zsh-hist-"))
  const socketName = `oc-mux-zsh-${randomUUID().slice(0, 16)}`
  const config = join(dir, "tmux.conf")
  const cwd = join(dir, "workspace")
  const globalHist = join(dir, ".zsh_history")
  const run = createCommandRunner()
  const runner: CommandRunner = (file, args, options) => {
    if (file !== "tmux" || args[0] !== "-L" || args[1] !== socketName) {
      throw new Error("Integration tests may only access the isolated tmux server")
    }
    return run(file, args[2] === "new-session" ? ["-f", config, ...args] : args, {
      ...options,
      env: {
        ...process.env,
        ...options?.env,
        HOME: dir,
        SHELL: zshBin,
        XDG_CONFIG_HOME: dir,
        TMUX_TMPDIR: dir,
        TMUX: undefined,
        ZDOTDIR: undefined,
      },
    })
  }
  const tmux = (...args: string[]) => runner("tmux", ["-L", socketName, ...args])

  try {
    await mkdir(cwd)
    await writeFile(globalHist, "global_zsh_entry\n")
    await writeFile(join(dir, ".zshrc"), [
      `HISTFILE=${JSON.stringify(globalHist)}`,
      "HISTSIZE=1000",
      "SAVEHIST=1000",
      "setopt SHARE_HISTORY INC_APPEND_HISTORY",
      'PS1="zsh-mux> "',
      "",
    ].join("\n"))
    await writeFile(config, `set-option -g default-shell ${zshBin}\nset-option -g mouse off\n`)

    const manager = createMuxManager({ backend: { kind: "tmux", socketName }, runner, stateDir: dir, pollIntervalMs: 30, keepShellOnExit: true })
    const { task } = await manager.runBuild({ cwd, name: "zsh-hist", command: "echo mux-ran-cmd", timeoutMs: 5_000 })
    await vi.waitFor(async () => expect(await manager.captureLogs(task.id)).toContain("zsh-mux>"))

    await manager.sendInput(task.id, "echo pane1-typed; fc -l 1", { enter: true })
    await vi.waitFor(async () => {
      const logs = await manager.captureLogs(task.id)
      expect(logs).toContain("echo mux-ran-cmd")
      expect(logs).toContain("echo pane1-typed")
    })

    const win2 = await tmux("new-window", "-d", "-t", `${task.muxSession}:`, "-P", "-F", "#{pane_id}")
    expect(win2.exitCode).toBe(0)
    const pane2 = win2.stdout.trim()
    const client = createMuxClient({ kind: "tmux", socketName }, runner)
    await vi.waitFor(async () => expect(await client.capturePane(pane2)).toContain("zsh-mux>"))
    await client.sendKeys(pane2, "echo win2-typed; fc -l 1", true)
    await vi.waitFor(async () => {
      const logs = await client.capturePane(pane2)
      expect(logs).toContain("win2-typed")
      expect(logs).toContain("echo mux-ran-cmd")
      expect(logs).toContain("echo pane1-typed")
    })

    expect(await readFile(globalHist, "utf8")).toBe("global_zsh_entry\n")

    await manager.closeSession({ cwd })
    expect(await readdir(join(dir, "history"))).toEqual([])

    const minimalMgr = createMuxManager({
      backend: { kind: "tmux", socketName }, runner, stateDir: dir, pollIntervalMs: 30,
      keepShellOnExit: true, shellRcMode: "minimal",
    })
    await writeFile(join(dir, ".zshrc"), [
      "export USER_RC_LOADED=yes",
      'PS1="user-rc> "',
      "",
    ].join("\n"))
    const { task: minTask } = await minimalMgr.runBuild({ cwd, name: "zsh-minimal", command: "echo min-ran-cmd", timeoutMs: 5_000 })
    await vi.waitFor(async () => expect(await minimalMgr.captureLogs(minTask.id)).toMatch(/[%#]$/m))
    await minimalMgr.sendInput(minTask.id, 'echo "mux=$OPENCODE_MUX user=${USER_RC_LOADED:-no}"; fc -l 1', { enter: true })
    await vi.waitFor(async () => {
      const logs = await minimalMgr.captureLogs(minTask.id)
      expect(logs).toContain("mux=1 user=no")
      expect(logs).toContain("echo min-ran-cmd")
    })
    await minimalMgr.closeSession({ cwd })
  } finally {
    try {
      const result = await tmux("kill-server")
      if (result.exitCode !== 0 && !/no server running|No such file or directory/.test(result.stderr)) {
        throw new Error(`Failed to remove the isolated tmux server: ${result.stderr}`)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})
