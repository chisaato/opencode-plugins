import { connectHost, type HostReadyContext } from "@openchamber/sdk"
import {
  applyHostReady,
  mountBanner,
  mountButton,
  mountEmpty,
  mountSpinner,
  type BannerHandle,
  type ButtonHandle,
  type EmptyHandle,
} from "@openchamber/sdk/ui"
import type { MuxPaneView, MuxSessionView } from "../src/types"
import { createMuxClient, formatClientError, type FormattedError } from "../src/ui/client"
import { injectStyle, MUX_SHARED_CSS } from "../src/ui/styles"
import { formatRelativeTime, roleLabel, shortPath, sourceLabel, statusMeta, taskShortStatusLabel, taskStatusLabel } from "../src/ui/tasks"
import { closeSessionRisks, collectCleanTargets, collectEmptySessions, countSession, isCleanablePane } from "./sessions"

const PAGE_CSS = `
${MUX_SHARED_CSS}
.mux-page { display: flex; flex-direction: column; gap: 10px; max-width: 920px; margin: 0 auto; padding: 14px 16px 20px; }
.mux-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px 10px; }
.mux-inline { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.mux-col { display: flex; flex-direction: column; gap: 8px; }
.mux-title { margin: 0; font-size: calc(17rem / 14); line-height: 1.25; font-weight: 600; }
.mux-sub, .mux-micro { margin: 0; font-size: var(--mux-type-meta); color: var(--oc-muted, var(--surface-muted-foreground, #71717a)); }
.mux-micro { font-size: var(--mux-type-micro); }
.mux-card { padding: 10px 12px; border-radius: var(--oc-radius, var(--radius, 9px)); border: 1px solid color-mix(in srgb, var(--oc-border, rgb(128 128 128 / 0.25)) 60%, transparent); background: color-mix(in srgb, var(--oc-elevated, transparent) 72%, transparent); }
.mux-session-head { padding-bottom: 8px; border-bottom: 1px solid color-mix(in srgb, var(--oc-border, rgb(128 128 128 / 0.25)) 45%, transparent); }
.mux-session-name { margin: 0; font-size: var(--mux-type-section); font-weight: 600; }
.mux-pane-row { display: flex; flex-direction: column; gap: 2px; padding: 7px 0; }
.mux-pane-row + .mux-pane-row { border-top: 1px solid color-mix(in srgb, var(--oc-border, rgb(128 128 128 / 0.25)) 34%, transparent); }
.mux-pane-title { font-size: var(--mux-type-label); font-weight: 600; }
.mux-pane-detail { display: flex; flex-wrap: wrap; gap: 2px 10px; padding-left: 13px; }
.mux-ellip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
[data-tone="info"] { color: var(--oc-info-text, var(--oc-info, var(--status-info, #3b82f6))); }
[data-tone="success"] { color: var(--oc-success-text, var(--oc-success, var(--status-success, #22c55e))); }
[data-tone="warning"] { color: var(--oc-warning-text, var(--oc-warning, var(--status-warning, #f59e0b))); }
[data-tone="error"] { color: var(--oc-error-text, var(--oc-error, var(--status-error, #ef4444))); }
dialog.mux-dialog { margin: auto; z-index: 60; width: min(480px, calc(100vw - 28px)); max-height: 88dvh; padding: 14px 16px; border-radius: 12px; border: 1px solid var(--oc-sdk-float-edge, color-mix(in srgb, var(--oc-border, currentColor) 75%, transparent)); background: var(--surface-elevated, var(--oc-elevated, var(--surface-background, #1c1c1e))); color: var(--oc-elevated-fg, var(--oc-fg, inherit)); box-shadow: var(--oc-sdk-float, 0 12px 32px rgb(0 0 0 / 0.28)); }
dialog.mux-dialog[open] { display: flex; flex-direction: column; gap: 10px; overflow-y: auto; overscroll-behavior: contain; }
dialog.mux-dialog::backdrop { background: rgb(0 0 0 / 0.45); }
.mux-dialog-box { margin: 0; padding: 8px 10px; border-radius: 6px; font-size: var(--mux-type-meta); line-height: 1.45; border: 1px solid color-mix(in srgb, var(--oc-border, currentColor) 30%, transparent); background: color-mix(in srgb, var(--oc-fg, currentColor) 4%, transparent); }
.mux-dialog-box[data-tone="error"] { border-color: color-mix(in srgb, var(--oc-error, #ef4444) 45%, transparent); background: color-mix(in srgb, var(--oc-error, #ef4444) 9%, transparent); }
.mux-dialog-box[data-tone="warning"] { border-color: color-mix(in srgb, var(--oc-warning, #f59e0b) 45%, transparent); background: color-mix(in srgb, var(--oc-warning, #f59e0b) 9%, transparent); }
.mux-dialog-list { margin: 0; padding: 6px 10px 6px 24px; max-height: 220px; overflow-y: auto; font-size: var(--mux-type-meta); border-radius: 6px; border: 1px solid color-mix(in srgb, var(--oc-border, currentColor) 28%, transparent); }
.mux-dialog-foot { display: flex; justify-content: flex-end; gap: 8px; }
`

type CleanTargets = ReturnType<typeof collectCleanTargets>
type CleanResult = { removed: string[]; skipped: string[]; failed: { id: string; message: string }[] }
type EmptyResult = { removed: string[]; failed: { name: string; message: string }[] }
type DialogState =
  | { kind: "close"; session: MuxSessionView; busy: boolean; error: string }
  | { kind: "clean"; preview: CleanTargets; busy: boolean; error: string; result: CleanResult | null }
  | { kind: "empty"; sessions: MuxSessionView[]; busy: boolean; result: EmptyResult | null }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function toned(text: string, tone?: string, className?: string): HTMLSpanElement {
  const node = el("span", className, text)
  if (tone) node.dataset.tone = tone
  return node
}

function listBox(items: string[], className = "mux-dialog-list mux-mono", tone?: string): HTMLUListElement {
  const ul = el("ul", className)
  if (tone) ul.dataset.tone = tone
  for (const text of items) ul.append(el("li", undefined, text))
  return ul
}

function renderPaneRow(pane: MuxPaneView): HTMLElement {
  const row = el("div", "mux-pane-row")
  row.dataset.paneId = pane.paneId
  const task = pane.task

  const dot = el("span", "mux-dot")
  dot.dataset.status = task ? task.status : (pane.dead ? "gone" : "running")
  const kindText = task ? [roleLabel(task.role), sourceLabel(task.source)].filter(Boolean).join(" · ") : "未管理"
  const left = el("div", "mux-inline")
  left.append(dot, el("span", "mux-micro mux-mono", pane.paneId), el("span", "mux-pane-title", task ? task.name : (pane.command || "未命名窗格")), toned(kindText, task ? undefined : "warning", "mux-micro"))

  const right = el("div", "mux-inline mux-micro mux-num")
  const stateEl = toned(task ? taskShortStatusLabel(task) : (pane.dead ? "已退出" : "运行中"), task ? statusMeta(task.status).tone : (pane.dead ? undefined : "info"))
  if (task) stateEl.title = taskStatusLabel(task)
  right.append(stateEl)
  if (task && task.exitCode !== undefined && task.status !== "running") right.append("·", toned(`exit ${task.exitCode}`, task.exitCode === 0 ? "success" : "error", "mux-mono"))
  else if (pane.dead && task?.status === "running") right.append("·", el("span", undefined, "窗格已退出"))
  if (isCleanablePane(pane)) right.append("·", toned("可清理", "success"))
  const rel = task?.updatedAt ? formatRelativeTime(task.updatedAt) : ""
  if (rel) right.append("·", el("span", undefined, rel))

  const top = el("div", "mux-row")
  top.append(left, right)

  const detail = el("div", "mux-pane-detail mux-micro mux-mono")
  const fg = task ? (task.runningCommand || (pane.command && pane.command !== task.command ? pane.command : "")) : ""
  const cmd = task ? `$ ${task.command}${fg ? ` · 前台: ${fg}` : ""}` : `$ ${pane.command || "(无命令)"}`
  const cmdEl = el("span", "mux-ellip", cmd)
  cmdEl.title = cmd
  detail.append(cmdEl)
  const cwd = pane.cwd || task?.cwd || ""
  if (cwd) {
    const cwdEl = el("span", "mux-ellip", shortPath(cwd))
    cwdEl.title = cwd
    detail.append(cwdEl)
  }
  if (task?.sessionId) detail.append(el("span", undefined, `ses ${task.sessionId.slice(0, 12)}`))

  row.append(top, detail)
  return row
}

const host = connectHost()
const client = createMuxClient(host)
const root = document.getElementById("root")

if (root) {
  injectStyle("mux-page", PAGE_CSS)

  const app = el("div", "oc-sdk mux-page")
  const head = el("header", "mux-row")
  head.append(el("h1", "mux-title", "Mux 全局会话"))
  const emptyActionSlot = el("span")
  const cleanSlot = el("span")
  const refreshSlot = el("span")
  const headActions = el("div", "mux-inline")
  headActions.append(emptyActionSlot, cleanSlot, refreshSlot)
  head.append(headActions)

  const bannerSlot = el("div")
  const loadingSlot = el("div")
  const emptySlot = el("div")
  const listEl = el("main", "mux-col")
  listEl.setAttribute("aria-label", "复用器会话列表")

  // 共用原生确认弹窗（关闭会话 / 关闭空会话 / 批量清理）
  const dialogEl = el("dialog", "mux-dialog")
  dialogEl.setAttribute("closedby", "any")
  dialogEl.setAttribute("aria-labelledby", "mux-dialog-title")
  const dialogTitle = el("h2", "mux-session-name")
  dialogTitle.id = "mux-dialog-title"
  const dialogSub = el("div", "mux-sub")
  const dialogBody = el("div", "mux-col")
  const dialogError = toned("", "error", "mux-dialog-box")
  dialogError.hidden = true
  const cancelSlot = el("span")
  const confirmSlot = el("span")
  const dialogFoot = el("div", "mux-dialog-foot")
  dialogFoot.append(cancelSlot, confirmSlot)
  dialogEl.append(dialogTitle, dialogSub, dialogBody, dialogError, dialogFoot)

  app.append(head, bannerSlot, loadingSlot, emptySlot, listEl, dialogEl)
  root.append(app)

  let sessions: MuxSessionView[] = []
  let hasLoaded = false
  let loading = false
  let loadSeq = 0
  let lastError: FormattedError | null = null
  let dialog: DialogState | null = null
  let bannerHandle: BannerHandle | null = null
  let emptyHandle: EmptyHandle | null = null
  let cardButtons: ButtonHandle[] = []

  const spinner = mountSpinner(loadingSlot, { label: "正在加载全局会话..." })
  const closeEmptyBtn = mountButton(emptyActionSlot, {
    label: "关闭空会话",
    variant: "outline",
    size: "sm",
    disabled: true,
    onClick: () => {
      if (loading || dialog?.busy) return
      const emptySessions = collectEmptySessions(sessions)
      if (emptySessions.length === 0) return toast("info", "当前没有全部窗格已退出的空会话")
      dialog = { kind: "empty", sessions: emptySessions, busy: false, result: null }
      renderDialog()
    },
  })
  const cleanBtn = mountButton(cleanSlot, {
    label: "清理成功 AI 窗格",
    variant: "outline",
    size: "sm",
    disabled: true,
    onClick: () => {
      if (loading || dialog?.busy) return
      const preview = collectCleanTargets(sessions)
      if (preview.tasks.length === 0) return toast("info", "当前没有可清理的 exit=0 AI 窗格")
      dialog = { kind: "clean", preview, busy: false, error: "", result: null }
      renderDialog()
    },
  })
  const refreshBtn = mountButton(refreshSlot, { label: "刷新", variant: "outline", size: "sm", onClick: () => void reload() })
  const dismissDialog = (): void => {
    if (!dialog || dialog.busy) return
    dialog = null
    renderDialog()
  }
  const cancelBtn = mountButton(cancelSlot, { label: "取消", variant: "outline", size: "sm", onClick: dismissDialog })
  const confirmBtn = mountButton(confirmSlot, { label: "确认", variant: "destructive", size: "sm", onClick: () => void executeDialogAction() })
  const cancelBtnEl = cancelSlot.querySelector("button")
  if (cancelBtnEl) cancelBtnEl.autofocus = true
  dialogEl.addEventListener("cancel", (e) => { if (dialog?.busy) e.preventDefault() })
  dialogEl.addEventListener("close", dismissDialog)

  function toast(kind: "info" | "success" | "error", message: string): void {
    void host.toast({ kind, message }).catch(() => {})
  }

  async function reload(): Promise<void> {
    const seq = ++loadSeq
    loading = true
    lastError = null
    render()
    try {
      const res = await client.listSessions()
      if (seq !== loadSeq) return
      sessions = res.sessions
      lastError = null
    } catch (error) {
      if (seq !== loadSeq) return
      lastError = formatClientError(error)
    } finally {
      if (seq === loadSeq) {
        hasLoaded = true
        loading = false
        render()
      }
    }
  }

  async function executeDialogAction(): Promise<void> {
    const current = dialog
    if (!current || current.busy) return
    current.busy = true
    if (current.kind !== "empty") current.error = ""
    render()

    if (current.kind === "close") {
      try {
        const res = await client.closeMuxSession(current.session)
        dialog = null
        // removed 是任务记录数，纯手工会话返回 0 也表示关闭成功
        toast("success", res.removed > 0 ? `已关闭会话 ${current.session.name}，移除 ${res.removed} 条任务记录` : `已关闭会话 ${current.session.name}`)
        await reload()
      } catch (error) {
        const detail = formatClientError(error).detail
        current.busy = false
        current.error = detail
        toast("error", `关闭会话失败：${detail}`)
        render()
      }
      return
    }

    if (current.kind === "empty") {
      if (current.result !== null) return
      const removed: string[] = []
      const failed: { name: string; message: string }[] = []
      try {
        for (const session of current.sessions) {
          try {
            await client.closeEmptySession(session)
            removed.push(session.name)
          } catch (error) {
            failed.push({ name: session.name, message: formatClientError(error).detail })
          }
        }
        current.busy = false
        if (failed.length === 0) {
          dialog = null
          toast("success", `已关闭 ${removed.length} 个空会话`)
        } else {
          current.result = { removed, failed }
          toast("error", `关闭空会话失败 ${failed.length} 项（已关闭 ${removed.length} 项）`)
        }
      } finally {
        await reload()
      }
      return
    }

    if (current.result !== null) return
    try {
      const res = await client.cleanSucceeded(current.preview.tasks)
      current.busy = false
      if (res.skipped.length === 0 && res.failed.length === 0) {
        dialog = null
        toast("success", `已清理 ${res.removed.length} 个成功 AI 窗格`)
      } else {
        current.result = res
        toast(res.failed.length > 0 ? "error" : "info", res.failed.length > 0 ? `清理部分完成：成功 ${res.removed.length}，失败 ${res.failed.length}` : `已清理 ${res.removed.length} 项，跳过 ${res.skipped.length} 项`)
      }
    } catch (error) {
      const detail = formatClientError(error).detail
      current.busy = false
      current.error = detail
      toast("error", `批量清理失败：${detail}`)
    } finally {
      await reload()
    }
  }

  function renderDialog(): void {
    if (!dialog) {
      if (typeof dialogEl.close === "function" && dialogEl.open) dialogEl.close()
      else dialogEl.removeAttribute("open")
      return
    }
    const wasOpen = dialogEl.open || dialogEl.hasAttribute("open")
    dialogEl.setAttribute("closedby", dialog.busy ? "none" : "any")
    dialogBody.textContent = ""

    if (dialog.kind === "close") {
      const { counts, risks } = closeSessionRisks(dialog.session)
      dialogTitle.textContent = "确认关闭会话"
      dialogTitle.dataset.tone = "error"
      dialogSub.textContent = `${dialog.session.name} · 共 ${counts.total} 窗格（运行中任务 ${counts.runningTask} / 未管理 ${counts.unmanaged} / 驻留 ${counts.residentShell}）`
      const riskBox = listBox(risks, "mux-dialog-box", "error")
      riskBox.style.paddingLeft = "24px"
      dialogBody.append(riskBox)
      if (dialog.session.panes.length > 0) {
        dialogBody.append(listBox(dialog.session.panes.map((p) =>
          `${p.paneId} [${p.task ? taskShortStatusLabel(p.task) : (p.dead ? "未管理·已退出" : "未管理·运行中")}] ${p.task ? p.task.name : (p.command || "未命名")} — $ ${p.task ? p.task.command : (p.command || "(无命令)")}`,
        )))
      }
      cancelBtn.update({ label: "取消", disabled: dialog.busy })
      confirmSlot.hidden = false
      confirmBtn.update({ label: "确认关闭会话", loading: dialog.busy, disabled: dialog.busy })
    } else if (dialog.kind === "empty") {
      const { sessions: targets, result } = dialog
      dialogTitle.textContent = "确认关闭空会话"
      dialogTitle.dataset.tone = "warning"
      dialogSub.textContent = `这 ${targets.length} 个会话的所有窗格均已退出。`
      if (result === null) {
        const notice = el("div", "mux-dialog-box", "关闭后将清除终端输出及关联任务记录，包括失败任务和手动打开的终端。")
        notice.dataset.tone = "warning"
        dialogBody.append(notice, listBox(targets.map((s) => {
          const failedCount = s.panes.filter((p) => p.task && (p.task.status === "failed" || (p.task.exitCode ?? 0) !== 0)).length
          const manualCount = s.panes.filter((p) => !p.task).length
          const tags = [`${s.panes.length} 个已退出窗格`]
          if (failedCount > 0) tags.push(`${failedCount} 个失败/异常`)
          if (manualCount > 0) tags.push(`${manualCount} 个人工终端`)
          return `${s.name}（${tags.join("，")}）`
        })))
      } else {
        const box = el("div", "mux-dialog-box", `已关闭 ${result.removed.length} 个 · 失败 ${result.failed.length} 个`)
        box.dataset.tone = "error"
        dialogBody.append(box, listBox(result.failed.map((f) => `${f.name}：${f.message}`)))
      }
      cancelBtn.update({ label: result ? "关闭" : "取消", disabled: dialog.busy })
      confirmSlot.hidden = result !== null
      confirmBtn.update({ label: `确认关闭 (${targets.length})`, loading: dialog.busy, disabled: dialog.busy })
    } else {
      const { preview, result } = dialog
      dialogTitle.textContent = "清理成功 AI 窗格"
      delete dialogTitle.dataset.tone
      dialogSub.textContent = `共 ${preview.tasks.length} 个 exit=0 的 AI 遗留窗格，涉及 ${preview.groups.length} 个会话`
      if (result === null) {
        const notice = el("div", "mux-dialog-box", preview.closingSessions.length > 0
          ? `移除最后一个窗格会自动关闭会话。本次将连带关闭 ${preview.closingSessions.length} 个会话：${preview.closingSessions.join("、")}。`
          : "移除最后一个窗格会自动关闭对应会话；本次涉及的会话均有保留窗格，不会关闭会话。")
        if (preview.closingSessions.length > 0) notice.dataset.tone = "warning"
        dialogBody.append(notice, listBox(preview.groups.flatMap((g) => {
          const suffix = g.willCloseSession ? `（清理 ${g.panes.length}/${g.totalPanes}，将关闭会话）` : `（清理 ${g.panes.length}/${g.totalPanes}）`
          return g.panes.map((p) => `${g.sessionName}${suffix} · ${p.paneId} ${p.task.name} — $ ${p.task.command}`)
        })))
      } else {
        dialogBody.append(el("div", "mux-dialog-box", `已清理 ${result.removed.length} 项 · 跳过 ${result.skipped.length} 项 · 失败 ${result.failed.length} 项`))
        const lines = [...result.skipped.map((id) => `已跳过：${id}`), ...result.failed.map((f) => `失败：${f.id} — ${f.message}`)]
        if (lines.length > 0) dialogBody.append(listBox(lines))
      }
      cancelBtn.update({ label: result ? "关闭" : "取消", disabled: dialog.busy })
      confirmSlot.hidden = result !== null
      confirmBtn.update({ label: `确认清理 (${preview.tasks.length})`, loading: dialog.busy, disabled: dialog.busy })
    }

    const errText = dialog.kind === "empty" ? "" : dialog.error
    dialogError.hidden = !errText
    if (errText) dialogError.textContent = errText
    if (typeof dialogEl.showModal === "function") {
      if (!dialogEl.open) dialogEl.showModal()
    } else if (!dialogEl.hasAttribute("open")) dialogEl.setAttribute("open", "")
    if (!wasOpen) cancelBtnEl?.focus()
  }

  function syncSlot<T extends { update: (p: any) => void; dispose: () => void }, P>(
    slot: HTMLElement,
    handle: T | null,
    props: P | null,
    mount: (root: Element, initial: P) => T,
  ): T | null {
    slot.hidden = !props
    if (!props) {
      handle?.dispose()
      return null
    }
    if (!handle) return mount(slot, props)
    handle.update(props)
    return handle
  }

  function onSessionCard(session: MuxSessionView, busy: boolean): HTMLElement {
    const c = countSession(session)
    const card = el("section", "mux-card")
    card.dataset.session = session.name

    const parts = [`${c.total} 窗格`]
    if (c.runningTask > 0) parts.push(`${c.runningTask} 运行中`)
    if (c.unmanaged > 0) parts.push(`${c.unmanaged} 未管理`)
    if (c.cleanable > 0) parts.push(`${c.cleanable} 可清理`)

    const metaWrap = el("div", "mux-inline")
    metaWrap.append(el("h2", "mux-session-name mux-mono", session.name), el("span", "mux-micro mux-num", parts.join(" · ")))

    const closeSlot = el("span")
    cardButtons.push(mountButton(closeSlot, {
      label: "关闭会话",
      variant: "destructive",
      size: "xs",
      loading: dialog?.kind === "close" && dialog.busy && dialog.session.name === session.name,
      disabled: busy || loading,
      onClick: () => {
        if (dialog?.busy) return
        dialog = { kind: "close", session, busy: false, error: "" }
        renderDialog()
      },
    }))

    const cardHead = el("header", "mux-row mux-session-head")
    cardHead.append(metaWrap, closeSlot)
    card.append(cardHead)
    if (session.panes.length === 0) card.append(el("div", "mux-sub", "该会话当前没有窗格。"))
    else for (const pane of session.panes) card.append(renderPaneRow(pane))
    return card
  }

  function render(): void {
    const emptyCount = collectEmptySessions(sessions).length
    const cleanableCount = sessions.reduce((sum, s) => sum + countSession(s).cleanable, 0)
    const busy = Boolean(dialog?.busy)
    closeEmptyBtn.update({
      label: emptyCount > 0 ? `关闭空会话 (${emptyCount})` : "关闭空会话",
      variant: emptyCount > 0 ? "secondary" : "outline",
      loading: dialog?.kind === "empty" && dialog.busy,
      disabled: loading || busy || emptyCount === 0,
    })
    cleanBtn.update({
      label: cleanableCount > 0 ? `清理成功 AI 窗格 (${cleanableCount})` : "清理成功 AI 窗格",
      variant: cleanableCount > 0 ? "secondary" : "outline",
      loading: dialog?.kind === "clean" && dialog.busy,
      disabled: loading || busy || cleanableCount === 0,
    })
    refreshBtn.update({ loading, disabled: busy })

    bannerHandle = syncSlot(bannerSlot, bannerHandle, lastError
      ? { tone: (lastError.setupRequired ? "warning" : "error") as "warning" | "error", title: lastError.title, body: lastError.detail, action: { label: "重试", onClick: () => void reload() } }
      : null, mountBanner)

    for (const b of cardButtons) b.dispose()
    cardButtons = []

    const initialLoading = !hasLoaded && loading && !lastError
    loadingSlot.hidden = !initialLoading
    listEl.hidden = initialLoading || sessions.length === 0
    listEl.textContent = ""

    emptyHandle = syncSlot(emptySlot, emptyHandle, !initialLoading && sessions.length === 0 && !lastError
      ? { title: "当前没有复用器会话", body: "后端当前未检测到任何活跃或残留的 tmux / psmux 会话。", action: { label: "刷新", onClick: () => void reload() } }
      : null, mountEmpty)

    if (!initialLoading && sessions.length > 0) {
      for (const session of sessions) listEl.append(onSessionCard(session, busy))
    }
    renderDialog()
  }

  let started = false
  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement)
    if (!started) {
      started = true
      void reload()
    }
  })

  render()

  window.addEventListener("beforeunload", () => {
    for (const h of [...cardButtons, bannerHandle, emptyHandle, spinner, closeEmptyBtn, cleanBtn, refreshBtn, cancelBtn, confirmBtn, host]) {
      h?.dispose()
    }
  })
}
