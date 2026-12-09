import type { AgyAccountView } from "@misakacloud/opencode-agy-acp/accounts";
import { connectHost, type GuestStatusControl, type HostReadyContext } from "@openchamber/sdk";
import {
  applyHostReady,
  mountBanner,
  type BannerHandle,
} from "@openchamber/sdk/ui";
import {
  createAgyAccountClient,
  formatClientError,
  formatStatusControlLabel,
  type FormattedError,
} from "../src/ui/client";
import { mountStepsView } from "../src/ui/steps-view";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const STATUS_CSS = `
${AGY_SHARED_CSS}

.agy-status-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 4px 2px;
}
`;

const root = document.getElementById("root");
if (root) {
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
  const stepsHostEl = document.createElement("div");
  wrap.append(bannerEl, stepsHostEl);
  root.append(wrap);

  let bannerHandle: BannerHandle | null = null;

  function syncHeight(): void {
    const nextHeight = Math.max(48, Math.min(480, Math.ceil(wrap.getBoundingClientRect().height) + 6));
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

  function renderError(): void {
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
    syncStatusControls();
    syncHeight();
  }

  async function switchAccount(id: string): Promise<void> {
    if (busy || !id || id === activeAccountId) return;
    busy = true;
    lastError = null;
    renderError();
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
      renderError();
    }
  }

  async function reloadAccounts(): Promise<void> {
    try {
      const res = await client.list();
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      lastError = null;
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      renderError();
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

  const resizeObserver = new ResizeObserver(() => syncHeight());
  resizeObserver.observe(wrap);

  let accountTimer: ReturnType<typeof setInterval> | null = null;
  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement);
    void reloadAccounts();
    void stepsView.refresh();
    if (!accountTimer) {
      accountTimer = setInterval(() => {
        if (!busy && document.visibilityState !== "hidden") {
          void reloadAccounts();
        }
      }, 30_000);
    }
  });

  window.addEventListener("beforeunload", () => {
    if (accountTimer) clearInterval(accountTimer);
    resizeObserver.disconnect();
    unsubControl();
    stepsView.dispose();
    bannerHandle?.dispose();
    host.dispose();
  });
}
