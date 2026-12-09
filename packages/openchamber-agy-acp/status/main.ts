import type { AgyAccountView, AgyQuotaBucket } from "@misakacloud/opencode-agy-acp/accounts";
import { connectHost, type GuestStatusControl, type HostReadyContext } from "@openchamber/sdk";
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  type BadgeHandle,
  type BannerHandle,
  type ButtonHandle,
  type Tone,
} from "@openchamber/sdk/ui";
import {
  createAgyAccountClient,
  formatClientError,
  formatStatusControlLabel,
  statusMeta,
  type FormattedError,
} from "../src/ui/client";
import { mountStepsView } from "../src/ui/steps-view";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const STATUS_CSS = `
${AGY_SHARED_CSS}

.agy-status-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 0;
}

.agy-status-quota {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 2px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 55%, transparent);
  background: color-mix(in srgb, var(--oc-elevated, var(--surface-elevated, transparent)) 68%, transparent);
}

.agy-status-quota-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.agy-status-quota-title {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
  font-size: var(--agy-type-meta);
  font-weight: 600;
}

.agy-status-quota-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-status-quota-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
}

.agy-status-quota-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 55%, transparent);
  font-size: var(--agy-type-micro);
  line-height: 1.4;
}

.agy-status-quota-pill[data-tone="success"] {
  color: var(--oc-success-text, var(--success-text, var(--oc-success, var(--status-success, #16a34a))));
}

.agy-status-quota-pill[data-tone="warning"] {
  color: var(--oc-warning-text, var(--warning-text, var(--oc-warning, var(--status-warning, #d97706))));
}

.agy-status-quota-pill[data-tone="error"] {
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
}

.agy-status-quota-note {
  font-size: var(--agy-type-micro);
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  line-height: 1.35;
}
`;

function shortGroupLabel(name: string): string {
  if (/gemini/i.test(name)) return "Gem";
  if (/claude|gpt|3p/i.test(name)) return "3P";
  return name.trim().slice(0, 8) || "AGY";
}

function shortWindowLabel(bucket: AgyQuotaBucket): string {
  if (bucket.window === "5h") return "5h";
  if (bucket.window === "weekly") return "W";
  return bucket.name.trim().slice(0, 6) || bucket.id;
}

function bucketTone(remainingFraction: number | null, disabled?: boolean): Tone {
  if (disabled || remainingFraction === null) return "neutral";
  if (remainingFraction <= 0.15) return "error";
  if (remainingFraction <= 0.4) return "warning";
  return "success";
}

const root = document.getElementById("root");
if (root) {
  injectStyle("agy-status", STATUS_CSS);

  const host = connectHost();
  const client = createAgyAccountClient(host);

  let accounts: AgyAccountView[] = [];
  let activeAccountId = "default";
  let lastError: FormattedError | null = null;
  let busy = false;
  let reloading = false;
  let reloadPending = false;
  let accountRequestSeq = 0;
  let disposed = false;

  const wrap = document.createElement("div");
  wrap.className = "agy-status-wrap";

  const bannerEl = document.createElement("div");
  const quotaStripEl = document.createElement("div");
  const stepsHostEl = document.createElement("div");
  wrap.append(bannerEl, quotaStripEl, stepsHostEl);
  root.append(wrap);

  let bannerHandle: BannerHandle | null = null;
  let quotaHandles: Array<BadgeHandle | ButtonHandle> = [];

  function clearQuotaHandles(): void {
    for (const h of quotaHandles) h.dispose();
    quotaHandles = [];
  }

  function syncHeight(): void {
    if (disposed) return;
    const nextHeight = Math.max(48, Math.min(480, Math.ceil(wrap.getBoundingClientRect().height) + 6));
    void host.setHeight(nextHeight).catch(() => {});
  }

  function syncStatusControls(): void {
    if (disposed || accounts.length === 0) return;
    const controls: GuestStatusControl[] = [
      {
        kind: "select",
        id: "agy-account-select",
        label: "AGY",
        value: activeAccountId,
        disabled: busy,
        options: accounts.slice(0, 16).map((item) => ({
          value: item.id.slice(0, 80),
          label: formatStatusControlLabel(item),
        })),
      },
    ];
    void host.setStatusControls(controls).catch(() => {});
  }

  function renderQuotaStrip(): void {
    clearQuotaHandles();
    quotaStripEl.innerHTML = "";
    const active = accounts.find((item) => item.id === activeAccountId) ?? accounts[0];
    if (!active) {
      quotaStripEl.hidden = true;
      return;
    }

    quotaStripEl.hidden = false;
    const card = document.createElement("div");
    card.className = "agy-status-quota";

    const head = document.createElement("div");
    head.className = "agy-status-quota-head";
    const title = document.createElement("div");
    title.className = "agy-status-quota-title";
    const nameEl = document.createElement("span");
    nameEl.className = "agy-status-quota-name";
    nameEl.textContent = active.label;
    title.append(nameEl);

    if (active.quota?.tier) {
      const tierWrap = document.createElement("span");
      quotaHandles.push(mountBadge(tierWrap, { label: active.quota.tier, tone: "neutral" }));
      title.append(tierWrap);
    } else {
      const meta = statusMeta(active.status);
      const statusWrap = document.createElement("span");
      quotaHandles.push(mountBadge(statusWrap, { label: meta.label, tone: meta.tone }));
      title.append(statusWrap);
    }
    head.append(title);

    if (active.status === "signed_in" || active.status === "system_keyring") {
      const btnWrap = document.createElement("span");
      quotaHandles.push(
        mountButton(btnWrap, {
          label: active.quota?.groups.length ? "刷新额度" : "查额度",
          variant: "ghost",
          size: "xs",
          loading: busy,
          disabled: busy,
          onClick: () => void refreshActiveQuota(active.id),
        }),
      );
      head.append(btnWrap);
    }
    card.append(head);

    const groups = active.quota?.groups ?? [];
    if (groups.length > 0) {
      const pills = document.createElement("div");
      pills.className = "agy-status-quota-pills";
      for (const group of groups) {
        const gLabel = shortGroupLabel(group.name);
        for (const bucket of group.buckets) {
          const pct =
            bucket.disabled || bucket.remainingFraction === null
              ? null
              : Math.round(bucket.remainingFraction * 100);
          const pill = document.createElement("span");
          pill.className = "agy-status-quota-pill agy-mono";
          pill.dataset.tone = bucketTone(bucket.remainingFraction, bucket.disabled);
          pill.textContent = `${gLabel} ${shortWindowLabel(bucket)} ${pct === null ? "N/A" : `${pct}%`}`;
          pill.title = bucket.resetTime
            ? `${group.name} · ${bucket.name} (重置: ${bucket.resetTime})`
            : `${group.name} · ${bucket.name}`;
          pills.append(pill);
        }
      }
      card.append(pills);
    } else {
      const note = document.createElement("div");
      note.className = "agy-status-quota-note";
      note.textContent =
        active.status === "unauthenticated" || active.status === "expired"
          ? "当前账号未登录，请前往「AGY 账号」完成登录。"
          : active.quota?.lastError
            ? `额度查询失败：${active.quota.lastError}`
            : "暂无额度缓存，点击「查额度」或完成一次对话后显示。";
      card.append(note);
    }

    quotaStripEl.append(card);
  }

  function render(): void {
    if (disposed) return;
    bannerHandle?.dispose();
    bannerHandle = null;
    bannerEl.innerHTML = "";
    if (lastError) {
      bannerEl.hidden = false;
      bannerHandle = mountBanner(bannerEl, {
        tone: "error",
        title: lastError.title,
        body: lastError.detail,
      });
    } else {
      bannerEl.hidden = true;
    }
    renderQuotaStrip();
    syncStatusControls();
    syncHeight();
  }

  async function refreshActiveQuota(id: string): Promise<void> {
    if (disposed || busy) return;
    busy = true;
    lastError = null;
    accountRequestSeq += 1;
    render();
    try {
      const res = await client.queryUsage(id);
      if (disposed) return;
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
    } catch (err) {
      if (!disposed) lastError = formatClientError(err);
    } finally {
      if (!disposed) {
        busy = false;
        render();
      }
    }
  }

  async function switchAccount(id: string): Promise<void> {
    if (disposed || busy || !id || id === activeAccountId) return;
    busy = true;
    lastError = null;
    accountRequestSeq += 1;
    render();
    try {
      const res = await client.setActive(id);
      if (disposed) return;
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      await host.toast({
        kind: res.account.status === "unauthenticated" ? "info" : "success",
        message: `已切换账号为 ${res.account.label}`,
      });
    } catch (err) {
      if (!disposed) lastError = formatClientError(err);
    } finally {
      if (!disposed) {
        busy = false;
        render();
      }
    }
  }

  async function reloadAccounts(): Promise<void> {
    if (disposed) return;
    if (reloading) {
      reloadPending = true;
      return;
    }
    const seq = ++accountRequestSeq;
    reloading = true;
    reloadPending = false;
    try {
      const res = await client.list();
      if (disposed || seq !== accountRequestSeq) return;
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      lastError = null;
    } catch (err) {
      if (!disposed && seq === accountRequestSeq) {
        lastError = formatClientError(err);
      }
    } finally {
      reloading = false;
      if (!disposed) {
        render();
        if (reloadPending) {
          reloadPending = false;
          void reloadAccounts();
        }
      }
    }
  }

  const stepsView = mountStepsView(stepsHostEl, {
    host,
    client,
    compact: true,
    onHeightChange: syncHeight,
  });

  const unsubControl = host.onStatusControl((event) => {
    if (event.id === "agy-account-select" && event.value) {
      void switchAccount(event.value);
    }
  });

  let lifecycleTimer: ReturnType<typeof setTimeout> | null = null;
  const unsubLifecycle = host.onSessionLifecycle(() => {
    if (disposed || document.visibilityState === "hidden") return;
    if (lifecycleTimer) clearTimeout(lifecycleTimer);
    lifecycleTimer = setTimeout(() => {
      lifecycleTimer = null;
      if (!disposed && !busy) void reloadAccounts();
    }, 600);
  });

  const onVisibilityChange = () => {
    if (!disposed && !busy && document.visibilityState === "visible") {
      void reloadAccounts();
    }
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  const resizeObserver = new ResizeObserver(() => syncHeight());
  resizeObserver.observe(wrap);

  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement);
    void reloadAccounts();
    void stepsView.refresh();
  });

  window.addEventListener("beforeunload", () => {
    disposed = true;
    if (lifecycleTimer) clearTimeout(lifecycleTimer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    resizeObserver.disconnect();
    unsubControl();
    unsubLifecycle();
    stepsView.dispose();
    clearQuotaHandles();
    bannerHandle?.dispose();
    host.dispose();
  });
}
