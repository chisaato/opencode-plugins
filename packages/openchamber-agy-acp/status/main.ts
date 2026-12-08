import type { AgyAccountView } from "@misakacloud/opencode-agy-acp/accounts";
import { connectHost, type GuestStatusControl, type HostReadyContext } from "@openchamber/sdk";
import {
  applyHostReady,
  GUEST_UI_LOOK_CSS,
  mountBadge,
  mountBanner,
  mountButton,
  type BadgeHandle,
  type BannerHandle,
  type ButtonHandle,
} from "@openchamber/sdk/ui";
import {
  copyLoginCommand,
  createAgyAccountClient,
  formatClientError,
  formatStatusControlLabel,
  statusMeta,
  type FormattedError,
} from "../src/ui/client";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const STATUS_CSS = `
${AGY_SHARED_CSS}

.agy-status-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 0 4px;
}

.agy-status-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: calc(var(--oc-radius, 9px) - 2px);
  border: 1px solid color-mix(in srgb, var(--oc-border, currentColor) 60%, transparent);
  background: color-mix(in srgb, var(--oc-elevated, transparent) 72%, transparent);
}

.agy-status-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-status-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 0.8125rem;
  font-weight: 600;
}

.agy-status-email {
  font-size: 0.74rem;
  color: var(--oc-muted, inherit);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.agy-status-select {
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border-radius: calc(var(--oc-radius, 9px) - 3px);
  border: 1px solid color-mix(in srgb, var(--oc-border, currentColor) 70%, transparent);
  background: var(--oc-bg, transparent);
  color: var(--oc-fg, inherit);
  font-size: 0.78rem;
}

.agy-status-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
`;

const root = document.getElementById("root");
if (root) {
  injectStyle("agy-look", GUEST_UI_LOOK_CSS);
  injectStyle("agy-status", STATUS_CSS);

  const host = connectHost();
  const client = createAgyAccountClient(host);

  let accounts: AgyAccountView[] = [];
  let activeAccountId = "default";
  let lastError: FormattedError | null = null;
  let busy = false;

  const wrap = document.createElement("div");
  wrap.className = "agy-status-wrap";

  const bannerEl = document.createElement("div");
  const cardEl = document.createElement("div");
  cardEl.className = "agy-status-card";

  const topEl = document.createElement("div");
  topEl.className = "agy-status-top";
  const titleEl = document.createElement("div");
  titleEl.className = "agy-status-title";
  const nameSpan = document.createElement("span");
  const badgeWrap = document.createElement("span");
  titleEl.append(nameSpan, badgeWrap);
  topEl.append(titleEl);

  const emailEl = document.createElement("div");
  emailEl.className = "agy-status-email";

  const selectEl = document.createElement("select");
  selectEl.className = "agy-status-select";
  selectEl.ariaLabel = "切换 Antigravity 账号";

  const cmdEl = document.createElement("div");
  cmdEl.className = "agy-cmd-box";

  const actionsEl = document.createElement("div");
  actionsEl.className = "agy-status-actions";
  const copyBtnWrap = document.createElement("span");
  const refreshBtnWrap = document.createElement("span");
  actionsEl.append(copyBtnWrap, refreshBtnWrap);

  cardEl.append(topEl, emailEl, selectEl, cmdEl, actionsEl);
  wrap.append(bannerEl, cardEl);
  root.append(wrap);

  let bannerHandle: BannerHandle | null = null;
  const badgeHandle: BadgeHandle = mountBadge(badgeWrap, { label: "加载中", tone: "neutral" });
  const copyBtn: ButtonHandle = mountButton(copyBtnWrap, {
    label: "复制登录命令",
    variant: "outline",
    size: "xs",
    onClick: () => {
      const current = accounts.find((a) => a.id === activeAccountId);
      if (current) void copyLoginCommand(host, current.loginCommand);
    },
  });
  const refreshBtn: ButtonHandle = mountButton(refreshBtnWrap, {
    label: "刷新",
    variant: "ghost",
    size: "xs",
    onClick: () => {
      void reload();
    },
  });

  function syncHeight(): void {
    const nextHeight = Math.max(96, Math.min(440, Math.ceil(wrap.getBoundingClientRect().height) + 8));
    void host.setHeight(nextHeight).catch(() => {});
  }

  function syncStatusControls(): void {
    if (accounts.length === 0) return;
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

  function render(): void {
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

    const current = accounts.find((item) => item.id === activeAccountId) ?? accounts[0];
    cardEl.hidden = !current;
    if (current) {
      nameSpan.textContent = current.label;
      const meta = statusMeta(current.status);
      badgeHandle.update({ label: meta.label, tone: meta.tone });
      emailEl.textContent = current.email
        ? `${current.email} · ${current.home}`
        : `HOME: ${current.home}`;

      selectEl.innerHTML = "";
      for (const item of accounts) {
        const opt = document.createElement("option");
        opt.value = item.id;
        const itemMeta = statusMeta(item.status);
        opt.textContent = `${item.label}${item.email ? ` (${item.email})` : ""} [${itemMeta.label}]`;
        opt.selected = item.id === current.id;
        selectEl.append(opt);
      }
      selectEl.disabled = busy;

      const needsLogin = current.status === "unauthenticated" || current.status === "expired";
      cmdEl.hidden = !needsLogin;
      if (needsLogin) {
        cmdEl.textContent = current.loginCommand;
      }
    }

    copyBtn.update({ disabled: !current || busy });
    refreshBtn.update({ loading: busy, disabled: busy });
    syncStatusControls();
    syncHeight();
  }

  async function switchAccount(id: string): Promise<void> {
    if (busy || !id || id === activeAccountId) return;
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.setActive(id);
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      await host.toast({
        kind: res.account.status === "unauthenticated" ? "info" : "success",
        message: `已切换账号为 ${res.account.label}`,
      });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function reload(): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.list();
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  selectEl.addEventListener("change", () => {
    void switchAccount(selectEl.value);
  });

  const unsubControl = host.onStatusControl((event) => {
    if (event.id === "agy-account-select" && event.value) {
      void switchAccount(event.value);
    }
  });

  const resizeObserver = new ResizeObserver(() => syncHeight());
  resizeObserver.observe(wrap);

  let timer: ReturnType<typeof setInterval> | null = null;
  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement);
    void reload();
    if (!timer) {
      timer = setInterval(() => {
        if (!busy) void reload();
      }, 15_000);
    }
  });

  window.addEventListener("beforeunload", () => {
    if (timer) clearInterval(timer);
    resizeObserver.disconnect();
    unsubControl();
    bannerHandle?.dispose();
    badgeHandle.dispose();
    copyBtn.dispose();
    refreshBtn.dispose();
    host.dispose();
  });
}
