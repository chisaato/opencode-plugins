import { connectHost, type HostReadyContext } from "@openchamber/sdk";
import { applyHostReady } from "@openchamber/sdk/ui";
import { createAgyAccountClient } from "../src/ui/client";
import { mountStepsView } from "../src/ui/steps-view";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const PANEL_CSS = `
${AGY_SHARED_CSS}

.agy-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 760px;
  margin: 0 auto;
  padding: 14px;
}

.agy-panel-header {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.agy-panel-heading {
  margin: 0;
  font-size: var(--agy-type-section);
  line-height: 1.3;
  font-weight: 600;
}

.agy-panel-sub {
  margin: 0;
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}
`;

const root = document.getElementById("root");
if (root) {
  injectStyle("agy-panel", PANEL_CSS);

  const host = connectHost();
  const client = createAgyAccountClient(host);

  const appEl = document.createElement("div");
  appEl.className = "agy-panel";

  const headerEl = document.createElement("div");
  headerEl.className = "agy-panel-header";
  const h1 = document.createElement("h1");
  h1.className = "agy-panel-heading";
  h1.textContent = "AGY Steps";
  const sub = document.createElement("p");
  sub.className = "agy-panel-sub";
  sub.textContent = "实时跟踪当前会话的 update_steps 计划与修订历史；账号管理请前往左侧「AGY 账号」页面。";
  headerEl.append(h1, sub);

  const bodyEl = document.createElement("div");
  appEl.append(headerEl, bodyEl);
  root.append(appEl);

  const stepsView = mountStepsView(bodyEl, {
    host,
    client,
    compact: false,
  });

  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement);
    void stepsView.refresh();
  });

  window.addEventListener("beforeunload", () => {
    stepsView.dispose();
    host.dispose();
  });
}
