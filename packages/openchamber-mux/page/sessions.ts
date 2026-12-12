import type { MuxPaneView, MuxSessionView, TaskView } from "../src/types"

export function isCleanablePane(pane: MuxPaneView): pane is MuxPaneView & { task: TaskView } {
  return pane.cleanable && pane.task !== undefined
}

export function isEmptyDeadSession(session: MuxSessionView): boolean {
  return session.panes.length > 0 && session.panes.every((pane) => pane.dead)
}

export function collectEmptySessions(sessions: readonly MuxSessionView[]): MuxSessionView[] {
  return sessions.filter(isEmptyDeadSession)
}

export function countSession(session: MuxSessionView) {
  let managed = 0
  let runningTask = 0
  let residentShell = 0
  let unmanaged = 0
  let unmanagedLive = 0
  let cleanable = 0

  for (const pane of session.panes) {
    if (isCleanablePane(pane)) cleanable += 1
    if (pane.task) {
      managed += 1
      if (pane.task.status === "running") runningTask += 1
      else if (!pane.dead) residentShell += 1
    } else {
      unmanaged += 1
      if (!pane.dead) unmanagedLive += 1
    }
  }
  return { total: session.panes.length, managed, runningTask, residentShell, unmanaged, unmanagedLive, cleanable }
}

export function collectCleanTargets(sessions: readonly MuxSessionView[]) {
  const tasks: TaskView[] = []
  const groups: Array<{
    sessionName: string
    totalPanes: number
    panes: Array<MuxPaneView & { task: TaskView }>
    willCloseSession: boolean
  }> = []
  const closingSessions: string[] = []

  for (const session of sessions) {
    const panes = session.panes.filter(isCleanablePane)
    if (panes.length === 0) continue
    const willCloseSession = session.panes.length > 0 && panes.length === session.panes.length
    if (willCloseSession) closingSessions.push(session.name)
    for (const pane of panes) tasks.push(pane.task)
    groups.push({ sessionName: session.name, totalPanes: session.panes.length, panes, willCloseSession })
  }
  return { tasks, groups, closingSessions }
}

export function closeSessionRisks(session: MuxSessionView) {
  const counts = countSession(session)
  const risks = [`共 ${counts.total} 个窗格将被直接销毁，已 attach 的终端会断开，操作不可撤销。`]
  if (counts.runningTask > 0) risks.push(`含 ${counts.runningTask} 个运行中受管任务，进程会被终止。`)
  if (counts.unmanaged > 0) {
    risks.push(`含 ${counts.unmanaged} 个未管理（人工）窗格${counts.unmanagedLive > 0 ? `（${counts.unmanagedLive} 个运行中）` : ""}，手动进程会一并关闭。`)
  }
  if (counts.residentShell > 0) risks.push(`含 ${counts.residentShell} 个驻留 shell 窗格，终端现场将被清除。`)
  if (counts.managed > 0) risks.push(`同步移除 ${counts.managed} 条受管任务记录。`)
  return { counts, risks }
}
