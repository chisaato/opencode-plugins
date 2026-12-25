import type {
  AgyAccountConfigView,
  AgyAccountQuotaSnapshot,
  AgyAccountView,
  AgyQuotaBucket,
} from "@misakacloud/opencode-agy-acp/accounts";
import { connectHost, type HostReadyContext } from "@openchamber/sdk";
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountCheckbox,
  mountEmpty,
  mountProgress,
  mountSpinner,
  mountTextField,
  type BadgeHandle,
  type BannerHandle,
  type ButtonHandle,
  type CheckboxHandle,
  type TextFieldHandle,
  type Tone,
} from "@openchamber/sdk/ui";
import {
  copyLoginCommand,
  createAgyAccountClient,
  formatClientError,
  openExternalUrl,
  statusMeta,
  tryCopyText,
  type FormattedError,
} from "../src/ui/client";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const PAGE_CSS = `
${AGY_SHARED_CSS}

.agy-page {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 960px;
  margin: 0 auto;
  padding: 14px 18px;
}

.agy-page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.agy-page-heading {
  margin: 0;
  font-size: var(--agy-type-page-title);
  line-height: 1.25;
  font-weight: 600;
}

.agy-page-sub {
  margin: 2px 0 0;
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--oc-radius, var(--radius, 9px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 60%, transparent);
  background: color-mix(in srgb, var(--oc-elevated, var(--surface-elevated, transparent)) 72%, transparent);
}

.agy-section-title {
  margin: 0;
  font-size: var(--agy-type-section);
  line-height: 1.3;
  font-weight: 600;
}

.agy-disclosure {
  gap: 0;
}

.agy-disclosure-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  cursor: pointer;
  list-style: none;
  user-select: none;
}

.agy-disclosure-summary::-webkit-details-marker {
  display: none;
}

.agy-disclosure-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.agy-disclosure-chevron {
  display: inline-block;
  font-size: var(--agy-type-meta);
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  transition: transform 0.15s ease;
}

.agy-disclosure[open] .agy-disclosure-chevron {
  transform: rotate(90deg);
}

.agy-disclosure-meta {
  font-size: var(--agy-type-meta);
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-disclosure-body {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 45%, transparent);
}

.agy-inline-disclosure {
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 2px));
  border: 1px dashed color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 75%, transparent);
  padding: 7px 10px;
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 35%, transparent);
}

.agy-inline-disclosure summary {
  cursor: pointer;
  font-size: var(--agy-type-label);
  font-weight: 500;
  color: var(--oc-fg, var(--surface-foreground, inherit));
  user-select: none;
}

.agy-inline-disclosure-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 8px;
}

.agy-form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

@media (max-width: 640px) {
  .agy-form-grid {
    grid-template-columns: 1fr;
  }
}

.agy-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-list-placeholder {
  padding: 10px 4px;
}

.agy-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 2px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 50%, transparent);
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 40%, transparent);
}

.agy-card[data-active="true"] {
  border-color: var(--oc-primary, var(--primary, #3b82f6));
}

.agy-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.agy-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  font-weight: 600;
  font-size: var(--agy-type-body);
  line-height: 1.3;
}

.agy-card-email {
  font-weight: 400;
  font-size: var(--agy-type-meta);
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-card-meta {
  font-size: var(--agy-type-micro);
  line-height: 1.35;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-card-meta-wrap {
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  overflow-wrap: anywhere;
}

.agy-card-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
}

.agy-quota-strip {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 5px;
  border-top: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 40%, transparent);
}

.agy-quota-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 14px;
}

@media (max-width: 680px) {
  .agy-quota-grid {
    grid-template-columns: 1fr;
  }
}

.agy-quota-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.agy-quota-group-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
}

.agy-quota-group-title {
  font-size: var(--agy-type-micro);
  font-weight: 600;
  line-height: 1.25;
  color: var(--oc-fg, var(--surface-foreground, inherit));
}

.agy-quota-stamp {
  font-size: var(--agy-type-micro);
  line-height: 1.25;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  white-space: nowrap;
}

.agy-quota-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: var(--agy-type-micro);
  line-height: 1.3;
}

.agy-quota-win {
  flex: 0 0 32px;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-quota-bar {
  flex: 1 1 64px;
  min-width: 48px;
  max-width: 120px;
}

.agy-quota-bar .oc-sdk-progress-track {
  height: 5px;
}

.agy-quota-pct {
  flex: 0 0 34px;
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.agy-quota-reset {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-quota-error {
  font-size: var(--agy-type-micro);
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, #dc2626))));
  overflow-wrap: anywhere;
}

.agy-edit-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 40%, transparent);
}

.agy-inline-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.agy-oidc-url {
  font-size: var(--agy-type-micro);
  line-height: 1.4;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  word-break: break-all;
}
`;

function formatEnvLines(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseEnvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(`环境变量行格式无效（应为 KEY=VALUE）：${trimmed}`);
    }
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!key) throw new Error(`环境变量键名为空：${trimmed}`);
    if (val) out[key] = val;
  }
  return out;
}

function countEnvLines(raw: string): number {
  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.indexOf("=") > 0) count += 1;
  }
  return count;
}

function formatClockTime(ms: number): string {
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

function formatResetCompact(resetTime: string | undefined): { short: string; full: string } {
  if (!resetTime) return { short: "满额", full: "未消耗（满额）" };
  const targetMs = Date.parse(resetTime);
  if (Number.isNaN(targetMs)) return { short: resetTime, full: resetTime };
  const diffMs = targetMs - Date.now();
  const formattedDate = (() => {
    try {
      return new Date(targetMs).toLocaleString([], {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return resetTime;
    }
  })();

  if (diffMs <= 0) {
    return { short: `已重置 ${formattedDate}`, full: `预计已重置（${formattedDate}）` };
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}h`);
  if (days === 0 && minutes > 0) parts.push(`${minutes}m`);
  const rel = parts.length > 0 ? parts.join("") : "<1m";
  return {
    short: `${rel} · ${formattedDate}`,
    full: `${rel}后重置（${formattedDate}）`,
  };
}

function formatWindowShort(bucket: AgyQuotaBucket): string {
  const w = bucket.window.trim().toLowerCase();
  if (w === "5h") return "5h";
  if (w === "weekly") return "每周";
  if (w === "monthly") return "每月";
  return bucket.name;
}

function quotaTone(remainingPct: number | null): Tone {
  if (remainingPct === null) return "neutral";
  if (remainingPct >= 40) return "success";
  if (remainingPct >= 15) return "warning";
  return "error";
}

function formatQuotaSource(source: AgyAccountQuotaSnapshot["source"]): string {
  return source === "active_session" ? "会话" : "手动";
}

function compactHomePath(home: string, realHome?: string): string {
  if (realHome && home.startsWith(`${realHome}/`)) {
    return `~/${home.slice(realHome.length + 1)}`;
  }
  return home;
}

const root = document.getElementById("root");
if (root) {
  injectStyle("agy-page", PAGE_CSS);

  const host = connectHost();
  const client = createAgyAccountClient(host);

  let accounts: AgyAccountView[] = [];
  let activeAccountId = "default";
  let stateFilePath = "";
  let currentConfig: AgyAccountConfigView | null = null;
  let hasLoaded = false;

  let editingId: string | null = null;
  let editLabelValue = "";
  let editHomeValue = "";

  let importingId: string | null = null;
  let importTokenJson = "";
  let importSourcePath = "";

  let startingOidcId: string | null = null;
  let oidcState: {
    accountId: string;
    sessionId: string;
    authUrl: string;
    codeInput: string;
    submitting: boolean;
  } | null = null;

  let newLabel = "";
  let newHome = "";
  let createImportExpanded = false;
  let createTokenJson = "";
  let createTokenPath = "";

  let configExpanded = false;
  let storageDirDraft = "opencode-agy-acp";
  let envLinesDraft = "";
  let autoDetectDraft = true;
  let syncUsageDraft = true;
  let configDirty = false;

  const openCmdIds = new Set<string>();
  let queryingUsageId: string | null = null;
  let busy = false;
  let lastError: FormattedError | null = null;
  let lastCreatedHint: { label: string; command: string; copied: boolean } | null = null;

  const appEl = document.createElement("div");
  appEl.className = "agy-page";

  const headerEl = document.createElement("div");
  headerEl.className = "agy-page-header";
  const headingWrap = document.createElement("div");
  const h1 = document.createElement("h1");
  h1.className = "agy-page-heading";
  h1.textContent = "Antigravity (AGY) 账号管理";
  const sub = document.createElement("p");
  sub.className = "agy-page-sub";
  sub.textContent = "管理多账号隔离环境、导入已有凭证与查看配额用量（仅手动查询或活跃会话同步，绝不后台轮询）。";
  headingWrap.append(h1, sub);
  const refreshWrap = document.createElement("div");
  headerEl.append(headingWrap, refreshWrap);

  const bannerEl = document.createElement("div");
  const hintBannerEl = document.createElement("div");

  const accountsSection = document.createElement("section");
  accountsSection.className = "agy-section";
  const accountsTitle = document.createElement("h2");
  accountsTitle.className = "agy-section-title";
  accountsTitle.textContent = "已配置账号";
  const listEl = document.createElement("div");
  listEl.className = "agy-list";
  accountsSection.append(accountsTitle, listEl);

  const createSection = document.createElement("section");
  createSection.className = "agy-section";
  const createTitle = document.createElement("h2");
  createTitle.className = "agy-section-title";
  createTitle.textContent = "新建隔离账号";
  const formGrid = document.createElement("div");
  formGrid.className = "agy-form-grid";
  const labelFieldWrap = document.createElement("div");
  const homeFieldWrap = document.createElement("div");
  formGrid.append(labelFieldWrap, homeFieldWrap);

  const createImportDetails = document.createElement("details");
  createImportDetails.className = "agy-inline-disclosure";
  createImportDetails.open = createImportExpanded;
  const createImportSummary = document.createElement("summary");
  createImportSummary.textContent = "同时导入已有 Token（可选，免终端登录）";
  const createImportBody = document.createElement("div");
  createImportBody.className = "agy-inline-disclosure-body";
  const createTokenJsonWrap = document.createElement("div");
  const createTokenPathWrap = document.createElement("div");
  createImportBody.append(createTokenJsonWrap, createTokenPathWrap);
  createImportDetails.append(createImportSummary, createImportBody);
  createImportDetails.addEventListener("toggle", () => {
    createImportExpanded = createImportDetails.open;
  });

  const createActionsWrap = document.createElement("div");
  createActionsWrap.className = "agy-inline-actions";
  const createBtnWrap = document.createElement("div");
  const createOidcBtnWrap = document.createElement("div");
  createActionsWrap.append(createBtnWrap, createOidcBtnWrap);
  createSection.append(createTitle, formGrid, createImportDetails, createActionsWrap);

  // 高级路径与环境变量回填默认折叠隐藏，点开后展开
  const configSection = document.createElement("details");
  configSection.className = "agy-section agy-disclosure";
  configSection.open = configExpanded;
  const configSummary = document.createElement("summary");
  configSummary.className = "agy-disclosure-summary";
  const configSummaryLeft = document.createElement("span");
  configSummaryLeft.className = "agy-disclosure-left";
  const configChevron = document.createElement("span");
  configChevron.className = "agy-disclosure-chevron";
  configChevron.textContent = "▸";
  const configTitle = document.createElement("h2");
  configTitle.className = "agy-section-title";
  configTitle.textContent = "存储路径与环境变量回填设置";
  configSummaryLeft.append(configChevron, configTitle);
  const configSummaryMeta = document.createElement("span");
  configSummaryMeta.className = "agy-disclosure-meta agy-mono";
  configSummary.append(configSummaryLeft, configSummaryMeta);

  const configBody = document.createElement("div");
  configBody.className = "agy-disclosure-body";
  const storageDirWrap = document.createElement("div");
  const envFieldWrap = document.createElement("div");
  const autoDetectWrap = document.createElement("div");
  const syncUsageWrap = document.createElement("div");
  const configMetaEl = document.createElement("div");
  configMetaEl.className = "agy-card-meta-wrap agy-mono";
  const saveConfigWrap = document.createElement("div");
  configBody.append(
    storageDirWrap,
    envFieldWrap,
    autoDetectWrap,
    syncUsageWrap,
    configMetaEl,
    saveConfigWrap,
  );
  configSection.append(configSummary, configBody);
  configSection.addEventListener("toggle", () => {
    configExpanded = configSection.open;
  });

  const footerMetaEl = document.createElement("div");
  footerMetaEl.className = "agy-card-meta-wrap agy-mono";

  appEl.append(
    headerEl,
    bannerEl,
    hintBannerEl,
    accountsSection,
    createSection,
    configSection,
    footerMetaEl,
  );
  root.append(appEl);

  let errorBanner: BannerHandle | null = null;
  let hintBanner: BannerHandle | null = null;
  let rowHandles: Array<{ dispose: () => void }> = [];

  const refreshBtn: ButtonHandle = mountButton(refreshWrap, {
    label: "刷新状态",
    variant: "outline",
    size: "sm",
    onClick: () => void reload(),
  });

  const labelField: TextFieldHandle = mountTextField(labelFieldWrap, {
    label: "账号别名",
    value: "",
    placeholder: "例如：work / personal",
    onChange: (val) => {
      newLabel = val;
    },
  });

  const homeField: TextFieldHandle = mountTextField(homeFieldWrap, {
    label: "自定义隔离 HOME（可选）",
    value: "",
    placeholder: "留空保存到当前配置目录",
    mono: true,
    onChange: (val) => {
      newHome = val;
    },
  });

  const createTokenJsonField: TextFieldHandle = mountTextField(createTokenJsonWrap, {
    label: "粘贴 Token JSON",
    value: "",
    placeholder: '{"id_token_email":"you@gmail.com","token":{"access_token":"...","refresh_token":"..."}}',
    helper: "支持完整 antigravity-oauth-token 文件内容，或含 access_token / refresh_token 的 JSON。",
    multiline: true,
    rows: 3,
    mono: true,
    onChange: (val) => {
      createTokenJson = val;
      createOidcBtn.update({
        disabled:
          busy ||
          queryingUsageId !== null ||
          startingOidcId !== null ||
          Boolean(oidcState?.submitting) ||
          Boolean(createTokenJson.trim() || createTokenPath.trim()),
      });
    },
  });

  const createTokenPathField: TextFieldHandle = mountTextField(createTokenPathWrap, {
    label: "或从本地 Token 文件路径导入（可选）",
    value: "",
    placeholder: "~/.gemini/antigravity-cli/antigravity-oauth-token",
    helper: "与上方 JSON 任选其一即可；路径支持 ~ 或 ${REAL_HOME}。",
    mono: true,
    onChange: (val) => {
      createTokenPath = val;
      createOidcBtn.update({
        disabled:
          busy ||
          queryingUsageId !== null ||
          startingOidcId !== null ||
          Boolean(oidcState?.submitting) ||
          Boolean(createTokenJson.trim() || createTokenPath.trim()),
      });
    },
  });

  const createBtn: ButtonHandle = mountButton(createBtnWrap, {
    label: "创建隔离账号",
    variant: "default",
    size: "sm",
    onClick: () => void handleCreate(false),
  });

  const createOidcBtn: ButtonHandle = mountButton(createOidcBtnWrap, {
    label: "创建并 OIDC 登录",
    variant: "secondary",
    size: "sm",
    onClick: () => void handleCreate(true),
  });

  const storageDirField: TextFieldHandle = mountTextField(storageDirWrap, {
    label: "账号存储路径",
    value: storageDirDraft,
    placeholder: "opencode-agy-acp（或填写绝对路径 / ~/...）",
    helper: "留空或填 opencode-agy-acp 使用本机数据目录。其他相对路径以 OpenCode 配置目录为起点。",
    mono: true,
    onChange: (val) => {
      storageDirDraft = val;
      configDirty = true;
      updateConfigSummaryMeta();
    },
  });

  const envField: TextFieldHandle = mountTextField(envFieldWrap, {
    label: "自定义回填环境变量（每行一个 KEY=VALUE）",
    value: envLinesDraft,
    placeholder: "VOLTA_HOME=~/.volta\nMY_CUSTOM_DIR=${REAL_HOME}/.mytool",
    helper: "不硬编码固定工具列表；仅在需要覆盖或补充本机独有变量时填写，值支持 ~ 与 ${REAL_HOME}。",
    multiline: true,
    rows: 4,
    mono: true,
    onChange: (val) => {
      envLinesDraft = val;
      configDirty = true;
      updateConfigSummaryMeta();
    },
  });

  const autoDetectCheckbox: CheckboxHandle = mountCheckbox(autoDetectWrap, {
    label: "按真实目录存在性自动探测常见工具目录（mise / rustup / cargo / volta 等）",
    description: "仅当真实 HOME 下对应目录实际存在且当前环境未定义时回填，不存在的目录绝不注入。",
    checked: autoDetectDraft,
    onChange: (checked) => {
      autoDetectDraft = checked;
      configDirty = true;
    },
  });

  const syncUsageCheckbox: CheckboxHandle = mountCheckbox(syncUsageWrap, {
    label: "使用活跃会话时自动同步当前账号用量（节流保护）",
    description: "仅在主会话完成实际对话后触发一次，同一账号至少间隔 10 分钟；绝不在后台定时轮询。",
    checked: syncUsageDraft,
    onChange: (checked) => {
      syncUsageDraft = checked;
      configDirty = true;
      updateConfigSummaryMeta();
    },
  });

  const saveConfigBtn: ButtonHandle = mountButton(saveConfigWrap, {
    label: "保存路径与环境变量设置",
    variant: "secondary",
    size: "sm",
    onClick: () => void handleSaveConfig(),
  });

  function updateConfigSummaryMeta(): void {
    const dirLabel = storageDirDraft.trim() || "opencode-agy-acp";
    const envCount = countEnvLines(envLinesDraft);
    const syncLabel = syncUsageDraft ? "开" : "关";
    configSummaryMeta.textContent = `目录: ${dirLabel} · 自定义变量 ${envCount} 项 · 活跃同步: ${syncLabel}`;
  }

  function clearRowHandles(): void {
    for (const h of rowHandles) h.dispose();
    rowHandles = [];
  }

  function renderQuotaStrip(item: AgyAccountView): HTMLElement | null {
    const quota = item.quota;
    const hasGroups = Boolean(quota?.groups && quota.groups.length > 0);
    if (!hasGroups && !quota?.lastError) {
      return null;
    }

    const strip = document.createElement("div");
    strip.className = "agy-quota-strip";

    if (hasGroups && quota) {
      const grid = document.createElement("div");
      grid.className = "agy-quota-grid";

      quota.groups.forEach((group, groupIndex) => {
        const groupEl = document.createElement("div");
        groupEl.className = "agy-quota-group";

        const groupHead = document.createElement("div");
        groupHead.className = "agy-quota-group-head";
        const groupTitle = document.createElement("span");
        groupTitle.className = "agy-quota-group-title";
        groupTitle.textContent = group.name;
        groupHead.append(groupTitle);

        if (groupIndex === 0 && quota.fetchedAt > 0) {
          const stamp = document.createElement("span");
          stamp.className = "agy-quota-stamp agy-mono";
          stamp.textContent = `${formatQuotaSource(quota.source)} · ${formatClockTime(quota.fetchedAt)}`;
          groupHead.append(stamp);
        }
        groupEl.append(groupHead);

        for (const bucket of group.buckets) {
          const line = document.createElement("div");
          line.className = "agy-quota-line";

          const remainingPct =
            bucket.disabled || bucket.remainingFraction === null
              ? null
              : Math.round(bucket.remainingFraction * 100);

          const winEl = document.createElement("span");
          winEl.className = "agy-quota-win";
          winEl.textContent = formatWindowShort(bucket);

          const barWrap = document.createElement("div");
          barWrap.className = "agy-quota-bar";
          rowHandles.push(
            mountProgress(barWrap, {
              value: remainingPct ?? 0,
              tone: quotaTone(remainingPct),
            }),
          );

          const pctEl = document.createElement("span");
          pctEl.className = "agy-quota-pct agy-mono";
          pctEl.textContent = remainingPct === null ? "禁用" : `${remainingPct}%`;

          const resetInfo = bucket.disabled
            ? { short: "不可用", full: "当前配额窗口不可用" }
            : formatResetCompact(bucket.resetTime);
          const resetEl = document.createElement("span");
          resetEl.className = "agy-quota-reset";
          resetEl.title = resetInfo.full;
          resetEl.textContent = resetInfo.short;

          line.append(winEl, barWrap, pctEl, resetEl);
          groupEl.append(line);
        }

        grid.append(groupEl);
      });

      strip.append(grid);
    }

    if (quota?.lastError) {
      const errEl = document.createElement("div");
      errEl.className = "agy-quota-error";
      const timePart = quota.lastErrorAt ? ` (${formatClockTime(quota.lastErrorAt)})` : "";
      errEl.textContent = `上次用量查询失败${timePart}：${quota.lastError}`;
      strip.append(errEl);
    }

    return strip;
  }

  function render(): void {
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

    hintBanner?.dispose();
    hintBanner = null;
    hintBannerEl.innerHTML = "";
    if (lastCreatedHint) {
      hintBannerEl.hidden = false;
      const hint = lastCreatedHint;
      hintBanner = mountBanner(hintBannerEl, {
        tone: "info",
        title: hint.copied
          ? `账号 "${hint.label}" 已创建，登录命令已复制到剪贴板：`
          : `账号 "${hint.label}" 已就绪，请在终端执行登录命令：`,
        body: hint.command,
        action: {
          label: hint.copied ? "再次复制命令" : "复制命令",
          onClick: () => void copyLoginCommand(host, hint.command),
        },
      });
    } else {
      hintBannerEl.hidden = true;
    }

    const disabledAll =
      busy ||
      queryingUsageId !== null ||
      startingOidcId !== null ||
      Boolean(oidcState?.submitting);
    refreshBtn.update({ loading: busy, disabled: disabledAll });
    createBtn.update({ loading: busy, disabled: disabledAll });
    createOidcBtn.update({
      loading: startingOidcId !== null && busy,
      disabled: disabledAll || Boolean(createTokenJson.trim() || createTokenPath.trim()),
    });
    saveConfigBtn.update({ loading: busy, disabled: disabledAll });
    labelField.update({ value: newLabel, disabled: disabledAll });
    homeField.update({ value: newHome, disabled: disabledAll });
    createTokenJsonField.update({ value: createTokenJson, disabled: disabledAll });
    createTokenPathField.update({ value: createTokenPath, disabled: disabledAll });
    createImportDetails.open = createImportExpanded;

    configSection.open = configExpanded;
    storageDirField.update({ value: storageDirDraft, disabled: disabledAll });
    envField.update({ value: envLinesDraft, disabled: disabledAll });
    autoDetectCheckbox.update({ checked: autoDetectDraft, disabled: disabledAll });
    syncUsageCheckbox.update({ checked: syncUsageDraft, disabled: disabledAll });
    updateConfigSummaryMeta();

    if (currentConfig) {
      configMetaEl.textContent = [
        `OpenCode 配置目录: ${currentConfig.opencodeConfigDir}`,
        `解析后存储目录: ${currentConfig.resolvedStorageDir}`,
        `配置文件: ${currentConfig.configFilePath}`,
      ].join("\n");
      configMetaEl.style.whiteSpace = "pre-wrap";
    } else {
      configMetaEl.textContent = "";
    }

    clearRowHandles();
    listEl.innerHTML = "";

    if (accounts.length === 0) {
      if (!hasLoaded || busy) {
        const loadingWrap = document.createElement("div");
        loadingWrap.className = "agy-list-placeholder";
        rowHandles.push(mountSpinner(loadingWrap, { label: "正在加载账号列表…" }));
        listEl.append(loadingWrap);
      } else {
        rowHandles.push(
          mountEmpty(listEl, {
            title: "暂无已配置账号",
            body: "请在下方新建隔离账号，或点击右上角刷新状态。",
          }),
        );
      }
    }

    const realHome = accounts.find((item) => item.isDefault)?.home;
    for (const item of accounts) {
      const card = document.createElement("div");
      card.className = "agy-card";
      card.dataset.active = String(item.active);

      const head = document.createElement("div");
      head.className = "agy-card-head";
      const title = document.createElement("div");
      title.className = "agy-card-title";
      const labelSpan = document.createElement("span");
      labelSpan.textContent = item.label;
      const statusBadgeWrap = document.createElement("span");
      const meta = statusMeta(item.status);
      const statusBadge: BadgeHandle = mountBadge(statusBadgeWrap, {
        label: meta.label,
        tone: meta.tone,
      });
      rowHandles.push(statusBadge);
      title.append(labelSpan, statusBadgeWrap);

      if (item.active) {
        const activeWrap = document.createElement("span");
        rowHandles.push(mountBadge(activeWrap, { label: "当前使用", tone: "primary" }));
        title.append(activeWrap);
      }

      if (item.quota?.tier) {
        const tierWrap = document.createElement("span");
        rowHandles.push(mountBadge(tierWrap, { label: item.quota.tier, tone: "neutral" }));
        title.append(tierWrap);
      }

      if (item.email) {
        const emailSpan = document.createElement("span");
        emailSpan.className = "agy-card-email";
        emailSpan.textContent = item.email;
        title.append(emailSpan);
      }

      const actions = document.createElement("div");
      actions.className = "agy-card-actions";

      if (!item.active) {
        const useWrap = document.createElement("span");
        rowHandles.push(
          mountButton(useWrap, {
            label: "设为当前",
            variant: "default",
            size: "xs",
            disabled: disabledAll,
            onClick: () => void handleSetActive(item.id),
          }),
        );
        actions.append(useWrap);
      }

      if (item.status === "signed_in" || item.status === "system_keyring") {
        const usageWrap = document.createElement("span");
        const isQuerying = queryingUsageId === item.id;
        rowHandles.push(
          mountButton(usageWrap, {
            label: item.quota?.groups.length ? "刷新用量" : "查询用量",
            variant: "secondary",
            size: "xs",
            loading: isQuerying,
            disabled: disabledAll,
            onClick: () => void handleQueryUsage(item),
          }),
        );
        actions.append(usageWrap);
      }

      const copyWrap = document.createElement("span");
      rowHandles.push(
        mountButton(copyWrap, {
          label: "复制命令",
          variant: "outline",
          size: "xs",
          onClick: () => void copyLoginCommand(host, item.loginCommand),
        }),
      );
      actions.append(copyWrap);

      const cmdToggleWrap = document.createElement("span");
      const cmdOpen = openCmdIds.has(item.id);
      rowHandles.push(
        mountButton(cmdToggleWrap, {
          label: cmdOpen ? "收起命令" : "命令",
          variant: "ghost",
          size: "xs",
          onClick: () => {
            if (openCmdIds.has(item.id)) openCmdIds.delete(item.id);
            else openCmdIds.add(item.id);
            render();
          },
        }),
      );
      actions.append(cmdToggleWrap);

      if (!item.isDefault || (item.status !== "signed_in" && item.status !== "system_keyring")) {
        const oidcBtnWrap = document.createElement("span");
        const isStartingThis = startingOidcId === item.id;
        const isOidcOpen = oidcState?.accountId === item.id;
        rowHandles.push(
          mountButton(oidcBtnWrap, {
            label: isOidcOpen ? "取消登录" : "OIDC 登录",
            variant: !item.isDefault && item.status === "unauthenticated" ? "secondary" : "outline",
            size: "xs",
            loading: isStartingThis,
            disabled: disabledAll,
            onClick: () => {
              if (isOidcOpen) {
                void handleCancelOidc();
              } else {
                void handleStartOidc(item);
              }
            },
          }),
        );
        actions.append(oidcBtnWrap);
      }

      if (!item.isDefault) {
        const importWrap = document.createElement("span");
        rowHandles.push(
          mountButton(importWrap, {
            label: importingId === item.id ? "取消导入" : "导入 Token",
            variant: "outline",
            size: "xs",
            disabled: disabledAll,
            onClick: () => {
              if (importingId === item.id) {
                importingId = null;
              } else {
                importingId = item.id;
                editingId = null;
                importTokenJson = "";
                importSourcePath = "";
              }
              render();
            },
          }),
        );

        const editWrap = document.createElement("span");
        rowHandles.push(
          mountButton(editWrap, {
            label: editingId === item.id ? "取消" : "编辑",
            variant: "ghost",
            size: "xs",
            disabled: disabledAll,
            onClick: () => {
              if (editingId === item.id) {
                editingId = null;
              } else {
                editingId = item.id;
                importingId = null;
                editLabelValue = item.label;
                editHomeValue = item.home;
              }
              render();
            },
          }),
        );

        const delWrap = document.createElement("span");
        rowHandles.push(
          mountButton(delWrap, {
            label: "移除",
            variant: "destructive",
            size: "xs",
            disabled: disabledAll,
            onClick: () => void handleRemove(item),
          }),
        );
        actions.append(importWrap, editWrap, delWrap);
      }

      head.append(title, actions);

      const metaLine = document.createElement("div");
      metaLine.className = "agy-card-meta agy-mono";
      const fullMeta = `${item.id} · ${item.home}`;
      metaLine.title = fullMeta;
      metaLine.textContent = `${item.id} · ${compactHomePath(item.home, realHome)}`;

      card.append(head, metaLine);

      const quotaStrip = renderQuotaStrip(item);
      if (quotaStrip) {
        card.append(quotaStrip);
      }

      if (cmdOpen) {
        const cmdBox = document.createElement("div");
        cmdBox.className = "agy-cmd-box";
        cmdBox.textContent = item.loginCommand;
        card.append(cmdBox);
      }

      if (oidcState?.accountId === item.id) {
        const currentOidc = oidcState;
        const oidcBox = document.createElement("div");
        oidcBox.className = "agy-edit-box";

        const oidcHint = document.createElement("div");
        oidcHint.className = "agy-card-meta-wrap";
        oidcHint.textContent =
          "已在浏览器尝试打开 Google 授权页；完成授权后，请将最终跳转页面的完整 URL（或 authorization code）粘贴到下方：";

        const oidcUrlEl = document.createElement("div");
        oidcUrlEl.className = "agy-oidc-url agy-mono";
        oidcUrlEl.textContent = currentOidc.authUrl;

        const linkActionRow = document.createElement("div");
        linkActionRow.className = "agy-inline-actions";
        const reopenWrap = document.createElement("span");
        const copyUrlWrap = document.createElement("span");
        rowHandles.push(
          mountButton(reopenWrap, {
            label: "重新打开授权页",
            variant: "outline",
            size: "xs",
            disabled: currentOidc.submitting,
            onClick: () => {
              void openExternalUrl(host, currentOidc.authUrl);
            },
          }),
          mountButton(copyUrlWrap, {
            label: "复制授权链接",
            variant: "ghost",
            size: "xs",
            disabled: currentOidc.submitting,
            onClick: () => {
              void tryCopyText(host, currentOidc.authUrl).then((ok) =>
                host.toast({
                  kind: ok ? "success" : "error",
                  message: ok ? "已复制 Google 授权链接" : "复制授权链接失败",
                }),
              );
            },
          }),
        );
        linkActionRow.append(reopenWrap, copyUrlWrap);

        const codeFieldWrap = document.createElement("div");
        rowHandles.push(
          mountTextField(codeFieldWrap, {
            label: "回调 URL 或 Authorization Code",
            value: currentOidc.codeInput,
            placeholder: "https://antigravity.google/oauth-callback?code=... 或 4/0A...",
            mono: true,
            disabled: currentOidc.submitting,
            onChange: (val) => {
              if (oidcState && oidcState.sessionId === currentOidc.sessionId) {
                oidcState.codeInput = val;
              }
            },
          }),
        );

        const oidcActionRow = document.createElement("div");
        oidcActionRow.className = "agy-inline-actions";
        const completeWrap = document.createElement("span");
        const cancelWrap = document.createElement("span");
        rowHandles.push(
          mountButton(completeWrap, {
            label: "完成 OIDC 登录",
            variant: "default",
            size: "sm",
            loading: currentOidc.submitting,
            disabled: disabledAll,
            onClick: () => void handleCompleteOidc(item),
          }),
          mountButton(cancelWrap, {
            label: "取消",
            variant: "ghost",
            size: "sm",
            disabled: currentOidc.submitting,
            onClick: () => void handleCancelOidc(),
          }),
        );
        oidcActionRow.append(completeWrap, cancelWrap);
        oidcBox.append(oidcHint, oidcUrlEl, linkActionRow, codeFieldWrap, oidcActionRow);
        card.append(oidcBox);
      }

      if (!item.isDefault && importingId === item.id) {
        const importBox = document.createElement("div");
        importBox.className = "agy-edit-box";
        const importHint = document.createElement("div");
        importHint.className = "agy-card-meta agy-mono";
        importHint.textContent = `导入目标文件: ${item.tokenPath}`;

        const importJsonWrap = document.createElement("div");
        const importPathWrap = document.createElement("div");
        rowHandles.push(
          mountTextField(importJsonWrap, {
            label: "粘贴 Token JSON",
            value: importTokenJson,
            placeholder: '{"id_token_email":"you@gmail.com","token":{"access_token":"...","refresh_token":"..."}}',
            multiline: true,
            rows: 3,
            mono: true,
            disabled: disabledAll,
            onChange: (val) => {
              importTokenJson = val;
            },
          }),
          mountTextField(importPathWrap, {
            label: "或从本地 Token 文件路径导入（可选）",
            value: importSourcePath,
            placeholder: "~/.gemini/antigravity-cli/antigravity-oauth-token",
            mono: true,
            disabled: disabledAll,
            onChange: (val) => {
              importSourcePath = val;
            },
          }),
        );

        const importActionRow = document.createElement("div");
        importActionRow.className = "agy-inline-actions";
        const confirmImportWrap = document.createElement("span");
        const cancelImportWrap = document.createElement("span");
        rowHandles.push(
          mountButton(confirmImportWrap, {
            label: "确认导入 Token",
            variant: "secondary",
            size: "sm",
            loading: busy,
            disabled: disabledAll,
            onClick: () => void handleImportToken(item),
          }),
          mountButton(cancelImportWrap, {
            label: "取消",
            variant: "ghost",
            size: "sm",
            disabled: disabledAll,
            onClick: () => {
              importingId = null;
              render();
            },
          }),
        );
        importActionRow.append(confirmImportWrap, cancelImportWrap);
        importBox.append(importHint, importJsonWrap, importPathWrap, importActionRow);
        card.append(importBox);
      }

      if (!item.isDefault && editingId === item.id) {
        const editBox = document.createElement("div");
        editBox.className = "agy-edit-box";
        const editGrid = document.createElement("div");
        editGrid.className = "agy-form-grid";
        const editLabelWrap = document.createElement("div");
        const editHomeWrap = document.createElement("div");
        rowHandles.push(
          mountTextField(editLabelWrap, {
            label: "修改别名",
            value: editLabelValue,
            disabled: disabledAll,
            onChange: (val) => {
              editLabelValue = val;
            },
          }),
          mountTextField(editHomeWrap, {
            label: "修改隔离 HOME",
            value: editHomeValue,
            mono: true,
            disabled: disabledAll,
            onChange: (val) => {
              editHomeValue = val;
            },
          }),
        );
        editGrid.append(editLabelWrap, editHomeWrap);

        const saveWrap = document.createElement("div");
        rowHandles.push(
          mountButton(saveWrap, {
            label: "保存修改",
            variant: "secondary",
            size: "sm",
            disabled: disabledAll,
            onClick: () => void handleSaveEdit(item.id),
          }),
        );
        editBox.append(editGrid, saveWrap);
        card.append(editBox);
      }

      listEl.append(card);
    }

    footerMetaEl.textContent = stateFilePath ? `账号状态文件: ${stateFilePath}` : "";
    void activeAccountId;
  }

  function applyConfigFromSnapshot(cfg: AgyAccountConfigView | undefined, forceSyncDraft = false): void {
    if (!cfg) return;
    currentConfig = cfg;
    if (!configDirty || forceSyncDraft) {
      storageDirDraft = cfg.storageDir;
      envLinesDraft = formatEnvLines(cfg.env);
      autoDetectDraft = cfg.autoDetectExistingToolHomes;
      syncUsageDraft = cfg.syncUsageOnActiveSession;
      configDirty = false;
    }
  }

  async function reload(forceSyncDraft = false): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.list();
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      stateFilePath = res.stateFilePath;
      applyConfigFromSnapshot(res.config, forceSyncDraft);
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      hasLoaded = true;
      busy = false;
      render();
    }
  }

  async function handleCreate(startOidcAfterCreate = false): Promise<void> {
    const label = newLabel.trim();
    if (!label) {
      await host.toast({ kind: "info", message: "请先填写账号别名" });
      return;
    }
    const tokenJson = createTokenJson.trim();
    const sourcePath = createTokenPath.trim();
    if (tokenJson && sourcePath) {
      await host.toast({ kind: "error", message: "请只选择粘贴 Token JSON 或填写文件路径其中一种方式" });
      return;
    }
    const hasTokenImport = Boolean(tokenJson || sourcePath);
    if (hasTokenImport && startOidcAfterCreate) {
      await host.toast({ kind: "info", message: "已填写导入 Token 时请直接点击“创建隔离账号”" });
      return;
    }

    busy = true;
    lastError = null;
    render();
    let createdAccount: AgyAccountView | null = null;
    try {
      const res = await client.create({
        label,
        ...(newHome.trim() ? { home: newHome.trim() } : {}),
        ...(hasTokenImport
          ? {
              tokenImport: {
                ...(tokenJson ? { tokenJson } : {}),
                ...(sourcePath ? { sourcePath } : {}),
              },
            }
          : {}),
      });
      createdAccount = res.account;
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      stateFilePath = res.stateFilePath;
      hasLoaded = true;
      applyConfigFromSnapshot(res.config);
      newLabel = "";
      newHome = "";
      createTokenJson = "";
      createTokenPath = "";
      createImportExpanded = false;

      if (hasTokenImport) {
        lastCreatedHint = null;
        await host.toast({
          kind: "success",
          message: `已创建账号 ${res.account.label} 并导入 Token`,
        });
      } else if (!startOidcAfterCreate) {
        const copied = await tryCopyText(host, res.account.loginCommand);
        lastCreatedHint = {
          label: res.account.label,
          command: res.account.loginCommand,
          copied,
        };
        await host.toast({
          kind: "success",
          message: copied
            ? `已创建账号 ${res.account.label}，已复制终端登录命令`
            : `已创建账号 ${res.account.label}，请复制上方登录命令`,
        });
      } else {
        lastCreatedHint = null;
      }
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }

    if (createdAccount && startOidcAfterCreate) {
      await handleStartOidc(createdAccount);
    }
  }

  async function handleStartOidc(item: AgyAccountView): Promise<void> {
    if (startingOidcId !== null || busy || oidcState?.submitting) return;
    if (oidcState) {
      const prev = oidcState;
      oidcState = null;
      void client.cancelOidcLogin(prev.accountId, prev.sessionId).catch(() => {});
    }

    startingOidcId = item.id;
    lastError = null;
    editingId = null;
    importingId = null;
    render();
    try {
      const res = await client.startOidcLogin(item.id);
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      oidcState = {
        accountId: item.id,
        sessionId: res.sessionId,
        authUrl: res.authUrl,
        codeInput: "",
        submitting: false,
      };
      render();
      const opened = await openExternalUrl(host, res.authUrl);
      await host.toast({
        kind: "info",
        message: opened
          ? `已打开 Google 授权页，请完成登录并粘贴回调 URL`
          : `请点击“复制授权链接”在浏览器中完成登录并粘贴回调 URL`,
      });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      startingOidcId = null;
      render();
    }
  }

  async function handleCompleteOidc(item: AgyAccountView): Promise<void> {
    if (!oidcState || oidcState.accountId !== item.id || oidcState.submitting) return;
    const codeOrUrl = oidcState.codeInput.trim();
    if (!codeOrUrl) {
      await host.toast({ kind: "info", message: "请先粘贴回调页面完整 URL 或 Authorization Code" });
      return;
    }

    oidcState.submitting = true;
    lastError = null;
    render();
    try {
      const res = await client.completeOidcLogin(item.id, {
        sessionId: oidcState.sessionId,
        codeOrUrl,
      });
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      oidcState = null;
      await host.toast({ kind: "success", message: `账号 ${res.account.label} OIDC 登录成功` });
    } catch (err) {
      lastError = formatClientError(err);
      if (oidcState) {
        oidcState.submitting = false;
      }
    } finally {
      render();
    }
  }

  async function handleCancelOidc(): Promise<void> {
    if (!oidcState || oidcState.submitting) return;
    const target = oidcState;
    oidcState = null;
    render();
    try {
      await client.cancelOidcLogin(target.accountId, target.sessionId);
    } catch {
      // ignore cancel errors
    }
  }

  async function handleImportToken(item: AgyAccountView): Promise<void> {
    const tokenJson = importTokenJson.trim();
    const sourcePath = importSourcePath.trim();
    if (!tokenJson && !sourcePath) {
      await host.toast({ kind: "info", message: "请粘贴 Token JSON 或填写本地文件路径" });
      return;
    }
    if (tokenJson && sourcePath) {
      await host.toast({ kind: "error", message: "请只选择粘贴 Token JSON 或填写文件路径其中一种方式" });
      return;
    }
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.importToken(item.id, {
        ...(tokenJson ? { tokenJson } : {}),
        ...(sourcePath ? { sourcePath } : {}),
      });
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      importingId = null;
      importTokenJson = "";
      importSourcePath = "";
      await host.toast({ kind: "success", message: `已为账号 ${res.account.label} 导入 Token` });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function handleQueryUsage(item: AgyAccountView): Promise<void> {
    if (queryingUsageId !== null || busy) return;
    queryingUsageId = item.id;
    lastError = null;
    render();
    try {
      const res = await client.queryUsage(item.id);
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      await host.toast({ kind: "success", message: `已更新账号 ${item.label} 用量` });
    } catch (err) {
      lastError = formatClientError(err);
      // 后端会保留旧快照并记录 lastError，刷新列表同步错误信息
      try {
        const latest = await client.list();
        accounts = latest.accounts;
        activeAccountId = latest.activeAccountId;
      } catch {
        // ignore secondary list failure
      }
    } finally {
      queryingUsageId = null;
      render();
    }
  }

  async function handleSetActive(id: string): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.setActive(id);
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      await host.toast({ kind: "success", message: `已切换到账号 ${res.account.label}` });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function handleSaveEdit(id: string): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.update(id, {
        label: editLabelValue.trim(),
        home: editHomeValue.trim(),
      });
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      editingId = null;
      await host.toast({ kind: "success", message: `已更新账号 ${res.account.label}` });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function handleRemove(item: AgyAccountView): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.remove(item.id);
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      applyConfigFromSnapshot(res.config);
      if (editingId === item.id) editingId = null;
      if (importingId === item.id) importingId = null;
      if (oidcState?.accountId === item.id) oidcState = null;
      openCmdIds.delete(item.id);
      await host.toast({ kind: "success", message: `已移除账号 ${item.label}` });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  async function handleSaveConfig(): Promise<void> {
    busy = true;
    lastError = null;
    render();
    try {
      const env = parseEnvLines(envLinesDraft);
      const res = await client.updateConfig({
        storageDir: storageDirDraft.trim(),
        autoDetectExistingToolHomes: autoDetectDraft,
        syncUsageOnActiveSession: syncUsageDraft,
        env,
      });
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      stateFilePath = res.stateFilePath;
      hasLoaded = true;
      applyConfigFromSnapshot(res.config, true);
      await host.toast({ kind: "success", message: "已保存存储路径与环境变量配置" });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
      render();
    }
  }

  render();

  host.onReady((ctx: HostReadyContext) => {
    applyHostReady(ctx, document.documentElement);
    void reload(true);
  });

  window.addEventListener("beforeunload", () => {
    if (oidcState) {
      void client.cancelOidcLogin(oidcState.accountId, oidcState.sessionId).catch(() => {});
    }
    clearRowHandles();
    errorBanner?.dispose();
    hintBanner?.dispose();
    refreshBtn.dispose();
    labelField.dispose();
    homeField.dispose();
    createTokenJsonField.dispose();
    createTokenPathField.dispose();
    createBtn.dispose();
    createOidcBtn.dispose();
    storageDirField.dispose();
    envField.dispose();
    autoDetectCheckbox.dispose();
    syncUsageCheckbox.dispose();
    saveConfigBtn.dispose();
    host.dispose();
  });
}
