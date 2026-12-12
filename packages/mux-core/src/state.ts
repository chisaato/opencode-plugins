import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { zshHistoryRcFiles } from "./backend"
import type { ManagedTask, SessionHistoryTarget, ShellRcMode } from "./types"

export function resolveMuxStateDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.OPENCODE_MUX_STATE_DIR || (env.XDG_STATE_HOME
    ? join(env.XDG_STATE_HOME, "opencode-mux") : join(home, ".local", "state", "opencode-mux"))
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT"
}

/** 文件名限制不允许路径分隔符、保留设备名或目录遍历。 */
export function isSafeTaskId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)
}

function checkTask(value: unknown, id: string): value is ManagedTask {
  if (!value || typeof value !== "object") return false
  const task = value as Partial<ManagedTask>
  return task.id === id
    && (task.role === "build" || task.role === "service")
    && (task.muxKind === "tmux" || task.muxKind === "psmux")
    && ["running", "succeeded", "failed", "stopped", "gone"].includes(task.status ?? "")
    && typeof task.name === "string" && typeof task.cwd === "string" && typeof task.command === "string"
    && (task.logPath === undefined || typeof task.logPath === "string")
    && (task.runId === undefined || (typeof task.runId === "string" && isSafeTaskId(task.runId)))
    && typeof task.muxSession === "string" && /^%\d+$/.test(task.paneId ?? "")
    && Number.isSafeInteger(task.restartCount) && typeof task.createdAt === "string" && typeof task.updatedAt === "string"
}

export function createMuxState(stateDir = resolveMuxStateDir()) {
  const dir = join(stateDir, "tasks")
  const exitDir = resolve(stateDir, "exit")
  const historyDir = resolve(stateDir, "history")
  const pathFor = (id: string) => {
    if (!isSafeTaskId(id)) throw new Error(`Invalid mux task id: ${id}`)
    return join(dir, `${id}.json`)
  }

  function sessionHistoryPath(sessionName: string): string {
    const slug = sessionName.replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 64).replace(/^-+|-+$/g, "") || "session"
    const hash = createHash("sha256").update(sessionName).digest("hex").slice(0, 12)
    return join(historyDir, `${slug}-${hash}`)
  }

  async function prepareSessionHistory(
    sessionName: string,
    { reset = false, shellRcMode = "user" }: { reset?: boolean; shellRcMode?: ShellRcMode } = {},
  ): Promise<SessionHistoryTarget> {
    const sessionDir = sessionHistoryPath(sessionName)
    const zshDir = join(sessionDir, "zsh")
    const target: SessionHistoryTarget = {
      zshDir,
      zshHistoryFile: join(sessionDir, "zsh_history"),
      bashHistoryFile: join(sessionDir, "bash_history"),
    }
    if (reset) await rm(sessionDir, { recursive: true, force: true })
    await mkdir(historyDir, { recursive: true, mode: 0o700 })
    await mkdir(sessionDir, { recursive: true, mode: 0o700 })
    await mkdir(zshDir, { recursive: true, mode: 0o700 })
    const files = zshHistoryRcFiles(target.zshHistoryFile, shellRcMode)
    await Promise.all(Object.entries(files).map(async ([name, content]) => {
      const dest = join(zshDir, name)
      if (!reset && await readFile(dest, "utf8").catch(() => undefined) === content) return
      const temp = join(zshDir, `.${randomUUID()}.tmp`)
      try {
        await writeFile(temp, content, { flag: "wx", mode: 0o600 })
        await rename(temp, dest)
      } finally {
        await rm(temp, { force: true })
      }
    }))
    return target
  }

  async function deleteSessionHistory(sessionName: string): Promise<void> {
    await rm(sessionHistoryPath(sessionName), { recursive: true, force: true })
  }

  function exitFilePrefix(paneId: string, id: string): string {
    if (!/^%\d+$/.test(paneId)) throw new Error(`Invalid mux pane id: ${paneId}`)
    if (!isSafeTaskId(id)) throw new Error(`Invalid mux task id: ${id}`)
    // pane 编号可被不同服务器复用；任务 ID 和 PID 区分不同任务及每次启动。
    return join(exitDir, `p${paneId.slice(1)}_${id}_`)
  }

  async function prepareExitFile(paneId: string, id: string): Promise<string> {
    const prefix = exitFilePrefix(paneId, id)
    await mkdir(exitDir, { recursive: true, mode: 0o700 })
    return prefix
  }

  async function findExitFiles(paneId: string, id: string): Promise<string[]> {
    const prefix = basename(exitFilePrefix(paneId, id))
    try {
      return (await readdir(exitDir)).filter((name) => name.startsWith(prefix) && /^\d+\.txt$/.test(name.slice(prefix.length)))
        .map((name) => join(exitDir, name))
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }

  async function readExitRecord({ paneId, id, panePid }: Pick<ManagedTask, "paneId" | "id" | "panePid">) {
    // tmux 不为 dead pane 提供 PID；首次发现就已退出时，按任务查找唯一的哨兵。
    const files = panePid === undefined ? await findExitFiles(paneId, id) : [`${exitFilePrefix(paneId, id)}${panePid}.txt`]
    if (files.length !== 1) return undefined
    try {
      const match = /^(\d+)\n(?:([a-zA-Z0-9_-]+) ([01])\n)?$/.exec(await readFile(files[0], "utf8"))
      if (!match || !Number.isSafeInteger(Number(match[1]))) return undefined
      return { exitCode: Number(match[1]), runId: match[2], interrupted: match[3] === "1" }
    } catch (error) {
      if (isMissing(error)) return undefined
      throw error
    }
  }

  async function readExitCode(task: Pick<ManagedTask, "paneId" | "id" | "panePid">): Promise<number | undefined> {
    return (await readExitRecord(task))?.exitCode
  }

  async function readRunExit(task: ManagedTask): Promise<{ exitCode: number; interrupted: boolean } | undefined> {
    if (!task.runId || !isSafeTaskId(task.runId)) return undefined
    const record = await readExitRecord(task)
    if (!record || record.runId !== task.runId) return undefined
    return { exitCode: record.exitCode, interrupted: record.interrupted }
  }

  async function deleteExitFile({ paneId, id, panePid }: Pick<ManagedTask, "paneId" | "id" | "panePid">): Promise<void> {
    const files = panePid === undefined ? await findExitFiles(paneId, id) : [`${exitFilePrefix(paneId, id)}${panePid}.txt`]
    await Promise.all(files.map((file) => rm(file, { force: true })))
  }

  async function readTask(id: string): Promise<ManagedTask | undefined> {
    try {
      const value: unknown = JSON.parse(await readFile(pathFor(id), "utf8"))
      return checkTask(value, id) ? value : undefined
    } catch (error) {
      if (isMissing(error) || error instanceof SyntaxError) return undefined
      throw error
    }
  }

  async function writeTask(task: ManagedTask): Promise<void> {
    const dest = pathFor(task.id)
    const temp = join(dir, `.${randomUUID()}.tmp`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temp, `${JSON.stringify(task, null, 2)}\n`, { flag: "wx", mode: 0o600 })
      await rename(temp, dest)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async function deleteTask(id: string): Promise<void> {
    await rm(pathFor(id), { force: true })
  }

  async function listTasks(): Promise<ManagedTask[]> {
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      const ids = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => entry.name.slice(0, -5)).filter(isSafeTaskId).sort()
      return (await Promise.all(ids.map(readTask))).filter((task): task is ManagedTask => task !== undefined)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  }

  return {
    stateDir, readTask, writeTask, deleteTask, listTasks,
    prepareExitFile, readExitCode, readRunExit, deleteExitFile,
    prepareSessionHistory, deleteSessionHistory,
  }
}

export type MuxState = ReturnType<typeof createMuxState>
