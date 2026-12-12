import type { Plugin } from "@opencode/plugin"
import type { ManagedTask, MuxManager } from "@misakacloud/opencode-mux-core"

type Inbox = Pick<Plugin.Context["session"], "synthetic">

export function createRunNotifications(manager: Pick<MuxManager, "readRunExit" | "listTasks">, inbox: Inbox) {
  const pending = new Map<string, ManagedTask>()
  let timer: NodeJS.Timeout | undefined
  let disposed = false
  let nextSweep = 0

  function schedule() {
    if (!disposed && pending.size && !timer) timer = setTimeout(check, 1000).unref()
  }

  async function check() {
    try {
      const runs = [...pending.values()]
      const exits = await Promise.all(runs.map(task => manager.readRunExit(task)))
      // 无退出凭据的 pane 可能已被外部销毁。低频清理监听，不将消失当成退出信号。
      if (!exits.some(Boolean) && Date.now() < nextSweep) return
      const tasks = await manager.listTasks()
      nextSweep = Date.now() + 60_000
      for (const [index, run] of runs.entries()) {
        if (disposed || pending.get(run.id) !== run) continue
        const current = tasks.find(task => task.id === run.id)
        const exit = exits[index]
        if (!current || current.runId !== run.runId || current.sessionId !== run.sessionId ||
          current.stopRequested || current.status === "gone" || current.status === "stopped") {
          pending.delete(run.id)
          continue
        }
        if (!exit) continue
        pending.delete(run.id)
        if (exit.interrupted || exit.exitCode >= 128 || !run.sessionId || !run.runId) continue
        const status = exit.exitCode === 0 ? "succeeded" : "failed"
        // 不抓取 pane 内容：此时用户可能已在驻留 shell 里执行其他命令。
        await inbox.synthetic({
          sessionID: run.sessionId, delivery: "queue", resume: true,
          text: `[mux] ${run.role} ${JSON.stringify(run.name)} ${status} exitCode=${exit.exitCode} id=${run.id}`,
          metadata: { taskId: run.id, runId: run.runId, status, exitCode: exit.exitCode },
        }).catch(error => console.warn("[mux] 退出通知投递失败", run.id, error))
      }
    } catch (error) {
      console.warn("[mux] 检查退出凭据失败", error)
    } finally {
      timer = undefined
      schedule()
    }
  }

  return {
    track(task: ManagedTask) {
      if (disposed || !task.runId || task.source !== "ai" || !task.sessionId) return
      pending.set(task.id, task)
      schedule()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
      pending.clear()
    },
  }
}
