import type {
  AgySessionStepsRecord,
  AgyStepItem,
  AgyStepStatus,
} from "@misakacloud/opencode-agy-acp/steps";
import type { HostClient, SessionSnapshot } from "@openchamber/sdk";
import {
  mountBadge,
  mountBanner,
  mountButton,
  mountEmpty,
  mountProgress,
  type BannerHandle,
  type ButtonHandle,
  type Handle,
  type Tone,
} from "@openchamber/sdk/ui";
import { formatClientError, type AgyAccountClient, type FormattedError } from "./client";
import { injectStyle } from "./styles";

const STEPS_VIEW_CSS = `
.agy-steps-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.agy-steps-root[data-compact="true"] {
  gap: 8px;
}

.agy-steps-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.agy-steps-toolbar-meta {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-steps-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.agy-steps-detail {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--oc-radius, var(--radius, 9px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 60%, transparent);
  background: color-mix(in srgb, var(--oc-elevated, var(--surface-elevated, transparent)) 72%, transparent);
  min-width: 0;
}

.agy-steps-root[data-compact="true"] .agy-steps-detail {
  gap: 6px;
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
}

.agy-steps-compact-progress {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.agy-steps-compact-bar {
  flex: 1 1 auto;
  min-width: 0;
}

.agy-steps-compact-count {
  flex-shrink: 0;
  font-size: var(--agy-type-meta);
  line-height: 1.3;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-steps-compact-count[data-tone="primary"] {
  color: var(--oc-primary-text, var(--primary-text, var(--oc-primary, var(--primary, #3b82f6))));
}

.agy-steps-compact-count[data-tone="success"] {
  color: var(--oc-success-text, var(--success-text, var(--oc-success, var(--status-success, #16a34a))));
}

.agy-steps-compact-count[data-tone="error"] {
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
}

.agy-steps-detail-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.agy-steps-detail-title {
  margin: 0;
  font-size: var(--agy-type-body);
  line-height: 1.35;
  font-weight: 600;
  overflow-wrap: anywhere;
}

.agy-steps-root[data-compact="true"] .agy-steps-detail-title {
  font-size: var(--agy-type-label);
}

.agy-steps-detail-meta {
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  overflow-wrap: anywhere;
}

.agy-steps-counts {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.agy-steps-empty-inline {
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  padding: 4px 2px;
}

.agy-steps-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-steps-root[data-compact="true"] .agy-steps-list {
  gap: 2px;
}

.agy-step-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 2px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 55%, transparent);
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 55%, transparent);
}

.agy-steps-root[data-compact="true"] .agy-step-item {
  gap: 6px;
  padding: 2px 0;
  border: none;
  border-radius: 0;
  background: transparent;
}

.agy-steps-root[data-compact="false"] .agy-step-item[data-status="in_progress"] {
  border-color: color-mix(in srgb, var(--oc-primary-text, var(--primary-text, var(--oc-primary, var(--primary, #3b82f6)))) 75%, transparent);
  border-left-width: 3px;
  border-left-color: var(--oc-primary-text, var(--primary-text, var(--oc-primary, var(--primary, #3b82f6))));
  background: color-mix(in srgb, var(--oc-primary, var(--primary, #3b82f6)) 8%, transparent);
}

.agy-steps-root[data-compact="false"] .agy-step-item[data-status="failed"] {
  border-color: color-mix(in srgb, var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626)))) 70%, transparent);
  border-left-width: 3px;
  border-left-color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
}

.agy-steps-root[data-compact="true"] .agy-step-item[data-status="failed"] .agy-step-title {
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
}

.agy-step-icon {
  flex-shrink: 0;
  width: 18px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--agy-type-body);
  font-weight: 700;
}

.agy-steps-root[data-compact="true"] .agy-step-icon {
  width: 14px;
  height: 18px;
  font-size: var(--agy-type-label);
}

.agy-step-icon[data-status="done"] {
  color: var(--oc-success-text, var(--success-text, var(--oc-success, var(--status-success, #16a34a))));
}

.agy-step-icon[data-status="in_progress"] {
  color: var(--oc-primary-text, var(--primary-text, var(--oc-primary, var(--primary, #3b82f6))));
}

.agy-step-icon[data-status="pending"],
.agy-step-icon[data-status="skipped"] {
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-step-icon[data-status="failed"] {
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
}

.agy-step-body {
  min-width: 0;
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.agy-step-title {
  font-size: var(--agy-type-body);
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.agy-steps-root[data-compact="true"] .agy-step-title {
  font-size: var(--agy-type-label);
  line-height: 1.4;
}

.agy-step-item[data-status="done"] .agy-step-title,
.agy-step-item[data-status="skipped"] .agy-step-title {
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  text-decoration: line-through;
}

.agy-step-item[data-status="in_progress"] .agy-step-title {
  font-weight: 600;
}

.agy-steps-history {
  border-top: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 45%, transparent);
  padding-top: 8px;
}

.agy-steps-history summary {
  cursor: pointer;
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  font-weight: 600;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  user-select: none;
}

.agy-steps-root[data-compact="true"] .agy-steps-history summary {
  font-size: var(--agy-type-micro);
}

.agy-steps-history-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}

.agy-steps-rev {
  padding: 6px 8px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 3px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 45%, transparent);
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 45%, transparent);
  font-size: var(--agy-type-meta);
  line-height: 1.45;
}

.agy-steps-root[data-compact="true"] .agy-steps-history {
  padding-top: 6px;
}

.agy-steps-root[data-compact="true"] .agy-steps-history-list {
  gap: 4px;
  margin-top: 6px;
}

.agy-steps-root[data-compact="true"] .agy-steps-rev {
  padding: 2px 0;
  border: none;
  border-radius: 0;
  background: transparent;
  font-size: var(--agy-type-micro);
}

.agy-steps-rev-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}
`;

export function stepStatusMeta(status: AgyStepStatus): {
  label: string;
  tone: Tone;
  symbol: string;
} {
  switch (status) {
    case "done":
      return { label: "已完成", tone: "success", symbol: "✓" };
    case "in_progress":
      return { label: "进行中", tone: "primary", symbol: "●" };
    case "skipped":
      return { label: "已跳过", tone: "neutral", symbol: "–" };
    case "failed":
      return { label: "失败", tone: "error", symbol: "!" };
    case "pending":
      return { label: "待处理", tone: "neutral", symbol: "○" };
  }
}

function baseDirName(dirPath: string | undefined): string {
  if (!dirPath) return "";
  const parts = dirPath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? dirPath;
}

function formatTimestamp(ms: number): string {
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}

function pickProgressTone(record: AgySessionStepsRecord): Tone {
  if (record.counts.failed > 0) return "error";
  if (record.counts.total > 0 && record.counts.done === record.counts.total) return "success";
  if (record.counts.inProgress > 0) return "primary";
  return "info";
}

export interface StepsViewOptions {
  host: HostClient;
  client: AgyAccountClient;
  compact?: boolean;
  onHeightChange?: () => void;
}

export interface StepsViewHandle {
  refresh: () => Promise<void>;
  dispose: () => void;
}

export function mountStepsView(
  container: HTMLElement,
  options: StepsViewOptions,
): StepsViewHandle {
  injectStyle("agy-steps-view", STEPS_VIEW_CSS);
  const { host, client, compact = false, onHeightChange } = options;

  let hostSession: SessionSnapshot | null = null;
  let currentRecord: AgySessionStepsRecord | null = null;
  let busy = false;
  let refreshPending = false;
  let requestSeq = 0;
  let lastError: FormattedError | null = null;
  let historyExpanded = false;
  let disposed = false;

  const rootEl = document.createElement("div");
  rootEl.className = "agy-steps-root";
  rootEl.dataset.compact = String(compact);

  const bannerEl = document.createElement("div");
  const toolbarEl = document.createElement("div");
  toolbarEl.className = "agy-steps-toolbar";
  const toolbarMetaEl = document.createElement("div");
  toolbarMetaEl.className = "agy-steps-toolbar-meta agy-mono";
  const toolbarActionsEl = document.createElement("div");
  toolbarActionsEl.className = "agy-steps-toolbar-actions";
  const refreshBtnWrap = document.createElement("span");
  const clearBtnWrap = document.createElement("span");
  toolbarActionsEl.append(refreshBtnWrap, clearBtnWrap);
  toolbarEl.append(toolbarMetaEl, toolbarActionsEl);

  const detailWrapEl = document.createElement("div");
  detailWrapEl.style.minWidth = "0";

  if (compact) {
    rootEl.append(bannerEl, detailWrapEl);
  } else {
    rootEl.append(bannerEl, toolbarEl, detailWrapEl);
  }
  container.append(rootEl);

  let errorBanner: BannerHandle | null = null;
  let dynamicHandles: Array<Handle<unknown> | { dispose: () => void }> = [];

  const refreshBtn: ButtonHandle | null = compact
    ? null
    : mountButton(refreshBtnWrap, {
        label: "刷新",
        variant: "outline",
        size: "sm",
        onClick: () => void refresh(),
      });

  const clearBtn: ButtonHandle | null = compact
    ? null
    : mountButton(clearBtnWrap, {
        label: "清除当前",
        variant: "ghost",
        size: "sm",
        onClick: () => {
          if (hostSession?.id) void handleDeleteCurrent(hostSession.id);
        },
      });

  function clearDynamicHandles(): void {
    for (const h of dynamicHandles) h.dispose();
    dynamicHandles = [];
  }

  function renderStepRow(step: AgyStepItem): HTMLLIElement {
    const li = document.createElement("li");
    li.className = "agy-step-item";
    li.dataset.status = step.status;

    const meta = stepStatusMeta(step.status);
    const iconEl = document.createElement("span");
    iconEl.className = "agy-step-icon";
    iconEl.dataset.status = step.status;
    iconEl.textContent = meta.symbol;

    const bodyEl = document.createElement("div");
    bodyEl.className = "agy-step-body";

    const titleEl = document.createElement("span");
    titleEl.className = "agy-step-title";
    titleEl.textContent = step.title;

    bodyEl.append(titleEl);
    if (!compact) {
      const badgeWrap = document.createElement("span");
      dynamicHandles.push(mountBadge(badgeWrap, { label: meta.label, tone: meta.tone }));
      bodyEl.append(badgeWrap);
    }

    li.append(iconEl, bodyEl);
    return li;
  }

  function renderDetail(record: AgySessionStepsRecord | null): void {
    detailWrapEl.innerHTML = "";
    if (!record || record.steps.length === 0) {
      if (compact) {
        const emptyInline = document.createElement("div");
        emptyInline.className = "agy-steps-empty-inline";
        emptyInline.textContent = hostSession?.id
          ? "当前会话暂无 AGY Steps"
          : "未选择会话，暂无 AGY Steps";
        detailWrapEl.append(emptyInline);
      } else {
        const emptyBox = document.createElement("div");
        emptyBox.className = "agy-steps-detail";
        dynamicHandles.push(
          mountEmpty(emptyBox, {
            title: hostSession?.id ? "当前会话暂无 AGY Steps" : "未选中活动会话",
            body: "当 Antigravity 模型在当前会话调用 update_steps 更新执行步骤时，进度与修订历史会自动同步到这里。",
          }),
        );
        detailWrapEl.append(emptyBox);
      }
      return;
    }

    const detailEl = document.createElement("div");
    detailEl.className = "agy-steps-detail";

    const percent =
      record.counts.total > 0
        ? Math.round((record.counts.done / record.counts.total) * 100)
        : 0;
    const tone = pickProgressTone(record);

    if (compact) {
      const compactProgressRow = document.createElement("div");
      compactProgressRow.className = "agy-steps-compact-progress";
      const barWrap = document.createElement("div");
      barWrap.className = "agy-steps-compact-bar";
      dynamicHandles.push(
        mountProgress(barWrap, {
          value: percent,
          tone,
        }),
      );
      const countEl = document.createElement("span");
      countEl.className = "agy-steps-compact-count agy-mono";
      countEl.dataset.tone = tone;
      countEl.textContent = `${record.counts.done}/${record.counts.total}`;
      compactProgressRow.append(barWrap, countEl);
      detailEl.append(compactProgressRow);
    } else {
      const headEl = document.createElement("div");
      headEl.className = "agy-steps-detail-head";
      const headInfo = document.createElement("div");
      headInfo.style.minWidth = "0";

      const titleEl = document.createElement("h2");
      titleEl.className = "agy-steps-detail-title";
      const dirName = baseDirName(record.directory);
      titleEl.textContent = hostSession?.title || dirName || record.sessionId;
      headInfo.append(titleEl);

      const metaEl = document.createElement("div");
      metaEl.className = "agy-steps-detail-meta agy-mono";
      metaEl.textContent = [
        `会话: ${record.sessionId}`,
        record.modelId ? `模型: ${record.modelId}` : null,
        record.accountId ? `账号: ${record.accountId}` : null,
        record.updatedAt ? `更新: ${formatTimestamp(record.updatedAt)}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      headInfo.append(metaEl);

      const headActions = document.createElement("div");
      headActions.style.display = "flex";
      headActions.style.alignItems = "center";
      headActions.style.gap = "6px";
      const ratioWrap = document.createElement("span");
      dynamicHandles.push(
        mountBadge(ratioWrap, {
          label: `${record.counts.done}/${record.counts.total}`,
          tone,
        }),
      );
      headActions.append(ratioWrap);
      headEl.append(headInfo, headActions);

      const progressWrap = document.createElement("div");
      dynamicHandles.push(
        mountProgress(progressWrap, {
          value: percent,
          tone,
          label: `${record.counts.done}/${record.counts.total} 已完成 (${percent}%)`,
        }),
      );

      detailEl.append(headEl, progressWrap);
    }

    if (!compact) {
      const countsEl = document.createElement("div");
      countsEl.className = "agy-steps-counts";
      const badges: Array<{ label: string; tone: Tone }> = [
        { label: `完成 ${record.counts.done}`, tone: "success" },
      ];
      if (record.counts.inProgress > 0) {
        badges.push({ label: `进行中 ${record.counts.inProgress}`, tone: "primary" });
      }
      if (record.counts.pending > 0) {
        badges.push({ label: `待处理 ${record.counts.pending}`, tone: "neutral" });
      }
      if (record.counts.skipped > 0) {
        badges.push({ label: `跳过 ${record.counts.skipped}`, tone: "neutral" });
      }
      if (record.counts.failed > 0) {
        badges.push({ label: `失败 ${record.counts.failed}`, tone: "error" });
      }
      for (const b of badges) {
        const wrap = document.createElement("span");
        dynamicHandles.push(mountBadge(wrap, b));
        countsEl.append(wrap);
      }
      detailEl.append(countsEl);
    }

    const listEl = document.createElement("ul");
    listEl.className = "agy-steps-list";
    for (const step of record.steps) {
      listEl.append(renderStepRow(step));
    }
    detailEl.append(listEl);

    if (record.history.length > 1) {
      const historyDetails = document.createElement("details");
      historyDetails.className = "agy-steps-history";
      historyDetails.open = historyExpanded;
      historyDetails.addEventListener("toggle", () => {
        historyExpanded = historyDetails.open;
        onHeightChange?.();
      });

      const summary = document.createElement("summary");
      summary.textContent = `变更历史（${record.history.length} 次记录）`;
      const revList = document.createElement("div");
      revList.className = "agy-steps-history-list";

      const ordered = [...record.history].reverse();
      ordered.forEach((rev, idx) => {
        const revEl = document.createElement("div");
        revEl.className = "agy-steps-rev";
        const revHead = document.createElement("div");
        revHead.className = "agy-steps-rev-head";
        const revTitle = document.createElement("span");
        revTitle.textContent = `#${ordered.length - idx} · ${rev.summary}`;
        const revTime = document.createElement("span");
        revTime.textContent = formatTimestamp(rev.updatedAt);
        revHead.append(revTitle, revTime);
        revEl.append(revHead);
        revList.append(revEl);
      });

      historyDetails.append(summary, revList);
      detailEl.append(historyDetails);
    }

    detailWrapEl.append(detailEl);
  }

  function render(): void {
    if (disposed) return;

    errorBanner?.dispose();
    errorBanner = null;
    bannerEl.innerHTML = "";
    if (lastError) {
      bannerEl.hidden = false;
      errorBanner = mountBanner(bannerEl, {
        tone: "error",
        title: lastError.title,
        body: lastError.detail,
      });
    } else {
      bannerEl.hidden = true;
    }

    clearDynamicHandles();

    if (!compact) {
      toolbarMetaEl.textContent = hostSession?.id
        ? `当前会话: ${hostSession.title || hostSession.id}`
        : "等待选择会话";
      refreshBtn?.update({ loading: busy, disabled: busy });
      clearBtn?.update({ disabled: busy || !currentRecord });
    }

    renderDetail(currentRecord);
    onHeightChange?.();
  }

  async function refresh(): Promise<void> {
    if (disposed) return;
    if (busy) {
      refreshPending = true;
      return;
    }
    const sid = hostSession?.id ?? null;
    if (!sid) {
      refreshPending = false;
      requestSeq += 1;
      if (currentRecord !== null || lastError !== null) {
        currentRecord = null;
        lastError = null;
        render();
      }
      return;
    }
    const seq = ++requestSeq;
    refreshPending = false;
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.getSessionSteps(sid);
      if (disposed || seq !== requestSeq || hostSession?.id !== sid) return;
      currentRecord = res.session;
    } catch (err) {
      if (!disposed && seq === requestSeq && hostSession?.id === sid && (!compact || !currentRecord)) {
        lastError = formatClientError(err);
      }
    } finally {
      if (!disposed) {
        busy = false;
        render();
        if (refreshPending) {
          refreshPending = false;
          void refresh();
        }
      }
    }
  }

  async function handleDeleteCurrent(sessionId: string): Promise<void> {
    if (disposed || busy) return;
    busy = true;
    lastError = null;
    render();
    try {
      await client.deleteSessionSteps(sessionId);
      if (disposed) return;
      if (hostSession?.id === sessionId) {
        currentRecord = null;
      }
      await host.toast({ kind: "success", message: "已移除当前会话的 Steps 记录" });
    } catch (err) {
      if (!disposed) lastError = formatClientError(err);
    } finally {
      if (!disposed) {
        busy = false;
        render();
      }
    }
  }

  const unsubSession = host.onSession((session) => {
    const prevId = hostSession?.id ?? null;
    const nextId = session?.id ?? null;
    hostSession = session;
    if (nextId !== prevId) {
      currentRecord = null;
      historyExpanded = false;
      render();
    }
    void refresh();
  });

  const unsubLifecycle = host.onSessionLifecycle((evt) => {
    if (!hostSession?.id || evt.sessionId === hostSession.id) {
      void refresh();
    }
  });

  const pollTimer = setInterval(() => {
    if (!disposed && !busy && hostSession?.id && document.visibilityState !== "hidden") {
      void refresh();
    }
  }, 3_000);

  render();

  return {
    refresh,
    dispose: () => {
      disposed = true;
      clearInterval(pollTimer);
      unsubSession();
      unsubLifecycle();
      clearDynamicHandles();
      errorBanner?.dispose();
      refreshBtn?.dispose();
      clearBtn?.dispose();
      rootEl.remove();
    },
  };
}
