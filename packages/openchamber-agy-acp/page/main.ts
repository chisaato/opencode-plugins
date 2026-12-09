import type { AgyAccountConfigView, AgyAccountView } from "@misakacloud/opencode-agy-acp/accounts";
import { connectHost, type HostReadyContext } from "@openchamber/sdk";
import {
  applyHostReady,
  mountBadge,
  mountBanner,
  mountButton,
  mountCheckbox,
  mountEmpty,
  mountSpinner,
  mountTextField,
  type BadgeHandle,
  type BannerHandle,
  type ButtonHandle,
  type CheckboxHandle,
  type TextFieldHandle,
} from "@openchamber/sdk/ui";
import {
  copyLoginCommand,
  createAgyAccountClient,
  formatClientError,
  statusMeta,
  type FormattedError,
} from "../src/ui/client";
import { AGY_SHARED_CSS, injectStyle } from "../src/ui/styles";

const PAGE_CSS = `
${AGY_SHARED_CSS}

.agy-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 960px;
  margin: 0 auto;
  padding: 18px 20px;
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
  line-height: 1.5;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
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
  gap: 10px;
}

.agy-list-placeholder {
  padding: 12px 4px;
}

.agy-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 1px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 60%, transparent);
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 45%, transparent);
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
  font-weight: 600;
  font-size: var(--agy-type-body);
  line-height: 1.35;
}

.agy-card-meta {
  font-size: var(--agy-type-meta);
  line-height: 1.5;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  overflow-wrap: anywhere;
}

.agy-card-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.agy-cmd-details {
  min-width: 0;
}

.agy-cmd-details summary {
  cursor: pointer;
  font-size: var(--agy-type-meta);
  line-height: 1.45;
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
  user-select: none;
}

.agy-cmd-details[open] summary {
  margin-bottom: 6px;
}

.agy-edit-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 40%, transparent);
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
  let newLabel = "";
  let newHome = "";

  let storageDirDraft = "opencode-agy-acp";
  let envLinesDraft = "";
  let autoDetectDraft = true;
  let configDirty = false;

  let busy = false;
  let lastError: FormattedError | null = null;
  let lastCreatedHint: { label: string; command: string } | null = null;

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
  sub.textContent = "管理全局多账号隔离环境、存储路径与环境变量回填（终端手动完成登录）。";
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
  const createBtnWrap = document.createElement("div");
  createSection.append(createTitle, formGrid, createBtnWrap);

  const configSection = document.createElement("section");
  configSection.className = "agy-section";
  const configTitle = document.createElement("h2");
  configTitle.className = "agy-section-title";
  configTitle.textContent = "存储路径与环境变量回填设置";
  const storageDirWrap = document.createElement("div");
  const envFieldWrap = document.createElement("div");
  const autoDetectWrap = document.createElement("div");
  const configMetaEl = document.createElement("div");
  configMetaEl.className = "agy-card-meta agy-mono";
  const saveConfigWrap = document.createElement("div");
  configSection.append(
    configTitle,
    storageDirWrap,
    envFieldWrap,
    autoDetectWrap,
    configMetaEl,
    saveConfigWrap,
  );

  const footerMetaEl = document.createElement("div");
  footerMetaEl.className = "agy-card-meta agy-mono";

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

  const createBtn: ButtonHandle = mountButton(createBtnWrap, {
    label: "创建隔离账号",
    variant: "default",
    size: "sm",
    onClick: () => void handleCreate(),
  });

  const storageDirField: TextFieldHandle = mountTextField(storageDirWrap, {
    label: "账号存储路径（默认相对 OpenCode 配置目录）",
    value: storageDirDraft,
    placeholder: "opencode-agy-acp（或填写绝对路径 / ~/...）",
    helper: "不填绝对路径时，从 OpenCode 自身配置目录往下计算。",
    mono: true,
    onChange: (val) => {
      storageDirDraft = val;
      configDirty = true;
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

  const saveConfigBtn: ButtonHandle = mountButton(saveConfigWrap, {
    label: "保存路径与环境变量设置",
    variant: "secondary",
    size: "sm",
    onClick: () => void handleSaveConfig(),
  });

  function clearRowHandles(): void {
    for (const h of rowHandles) h.dispose();
    rowHandles = [];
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
        title: `账号 "${hint.label}" 已就绪，请在终端执行登录命令：`,
        body: hint.command,
        action: {
          label: "复制命令",
          onClick: () => void copyLoginCommand(host, hint.command),
        },
      });
    } else {
      hintBannerEl.hidden = true;
    }

    refreshBtn.update({ loading: busy, disabled: busy });
    createBtn.update({ loading: busy, disabled: busy });
    saveConfigBtn.update({ loading: busy, disabled: busy });
    labelField.update({ value: newLabel, disabled: busy });
    homeField.update({ value: newHome, disabled: busy });
    storageDirField.update({ value: storageDirDraft, disabled: busy });
    envField.update({ value: envLinesDraft, disabled: busy });
    autoDetectCheckbox.update({ checked: autoDetectDraft, disabled: busy });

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

      head.append(title);

      const metaLine = document.createElement("div");
      metaLine.className = "agy-card-meta";
      metaLine.textContent = [
        `ID: ${item.id}`,
        item.email ? `邮箱: ${item.email}` : null,
        `HOME: ${item.home}`,
      ]
        .filter(Boolean)
        .join(" · ");

      const actions = document.createElement("div");
      actions.className = "agy-card-actions";

      if (!item.active) {
        const useWrap = document.createElement("span");
        rowHandles.push(
          mountButton(useWrap, {
            label: "设为当前",
            variant: "default",
            size: "sm",
            disabled: busy,
            onClick: () => void handleSetActive(item.id),
          }),
        );
        actions.append(useWrap);
      }

      const copyWrap = document.createElement("span");
      rowHandles.push(
        mountButton(copyWrap, {
          label: "复制登录命令",
          variant: "outline",
          size: "sm",
          onClick: () => void copyLoginCommand(host, item.loginCommand),
        }),
      );
      actions.append(copyWrap);

      if (!item.isDefault) {
        const editWrap = document.createElement("span");
        rowHandles.push(
          mountButton(editWrap, {
            label: editingId === item.id ? "取消编辑" : "编辑",
            variant: "ghost",
            size: "sm",
            disabled: busy,
            onClick: () => {
              if (editingId === item.id) {
                editingId = null;
              } else {
                editingId = item.id;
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
            size: "sm",
            disabled: busy,
            onClick: () => void handleRemove(item),
          }),
        );
        actions.append(editWrap, delWrap);
      }

      const cmdDetails = document.createElement("details");
      cmdDetails.className = "agy-cmd-details";
      const cmdSummary = document.createElement("summary");
      cmdSummary.textContent = "查看终端登录命令";
      const cmdBox = document.createElement("div");
      cmdBox.className = "agy-cmd-box";
      cmdBox.textContent = item.loginCommand;
      cmdDetails.append(cmdSummary, cmdBox);

      card.append(head, metaLine, actions, cmdDetails);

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
            onChange: (val) => {
              editLabelValue = val;
            },
          }),
          mountTextField(editHomeWrap, {
            label: "修改隔离 HOME",
            value: editHomeValue,
            mono: true,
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
            disabled: busy,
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

  async function handleCreate(): Promise<void> {
    const label = newLabel.trim();
    if (!label) {
      await host.toast({ kind: "info", message: "请先填写账号别名" });
      return;
    }
    busy = true;
    lastError = null;
    render();
    try {
      const res = await client.create({
        label,
        ...(newHome.trim() ? { home: newHome.trim() } : {}),
      });
      accounts = res.accounts;
      activeAccountId = res.activeAccountId;
      stateFilePath = res.stateFilePath;
      hasLoaded = true;
      applyConfigFromSnapshot(res.config);
      newLabel = "";
      newHome = "";
      lastCreatedHint = { label: res.account.label, command: res.account.loginCommand };
      await host.toast({ kind: "success", message: `已创建账号 ${res.account.label}` });
    } catch (err) {
      lastError = formatClientError(err);
    } finally {
      busy = false;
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
    clearRowHandles();
    errorBanner?.dispose();
    hintBanner?.dispose();
    refreshBtn.dispose();
    labelField.dispose();
    homeField.dispose();
    createBtn.dispose();
    storageDirField.dispose();
    envField.dispose();
    autoDetectCheckbox.dispose();
    saveConfigBtn.dispose();
    host.dispose();
  });
}
