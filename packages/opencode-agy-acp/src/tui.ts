import type { Plugin } from "@opencode/plugin/tui";
import {
  createDefaultAccountStore,
  DEFAULT_STORAGE_SUBDIR,
  type AgyAccountStore,
  type AgyAccountView,
} from "./accounts/index.ts";

const STATUS_BADGE: Record<AgyAccountView["status"], string> = {
  signed_in: "已登录",
  expired: "已过期",
  unauthenticated: "未登录",
  system_keyring: "系统默认/钥匙串",
};

async function pickTargetAccount(
  ctx: Parameters<Plugin.Definition["setup"]>[0],
  accounts: AgyAccountView[],
  title: string,
  includeDefault: boolean,
): Promise<AgyAccountView | undefined> {
  const candidates = includeDefault ? accounts : accounts.filter((item) => !item.isDefault);
  if (candidates.length === 0) {
    ctx.ui.toast.show({ variant: "info", message: "暂无可操作的隔离账号，请先新建账号。" });
    return undefined;
  }
  const chosenId = await ctx.ui.dialog.select<string>({
    title,
    placeholder: "选择目标账号...",
    options: candidates.map((item) => ({
      title: `${item.active ? "★ " : ""}${item.label}`,
      value: item.id,
      footer: STATUS_BADGE[item.status],
      description: `${item.id}${item.email ? ` · ${item.email}` : ""} · HOME: ${item.home}`,
    })),
  });
  if (!chosenId) return undefined;
  return candidates.find((item) => item.id === chosenId);
}

async function showConfigDialog(
  ctx: Parameters<Plugin.Definition["setup"]>[0],
  store: AgyAccountStore,
): Promise<void> {
  while (true) {
    const cfg = store.getConfig();
    const envPairs = Object.entries(cfg.env);
    const choice = await ctx.ui.dialog.select<string>({
      title: "Antigravity 存储路径与环境变量设置",
      placeholder: "选择要修改的设置项...",
      options: [
        {
          title: `账号存储路径: ${cfg.storageDir}`,
          value: "cfg:dir",
          description: `实际路径: ${cfg.resolvedStorageDir}（相对路径从 ${cfg.opencodeConfigDir} 往下算）`,
        },
        {
          title: `存在性探测工具目录: ${cfg.autoDetectExistingToolHomes ? "开启" : "关闭"}`,
          value: "cfg:autodetect",
          description: "仅在真实 HOME 下对应工具目录实际存在时回填（不硬编码注入不存在的路径）",
        },
        {
          title: `+ 添加或更新自定义回填环境变量（当前 ${envPairs.length} 项）`,
          value: "cfg:env:add",
          description: "格式 KEY=VALUE，值支持 ~ 或 ${REAL_HOME} 展开为真实 HOME",
        },
        ...envPairs.map(([key, val]) => ({
          title: `✕ 删除环境变量 ${key}`,
          value: `cfg:env:del:${key}`,
          description: `当前值: ${val}`,
        })),
      ],
    });

    if (!choice) return;

    if (choice === "cfg:dir") {
      const nextDir = await ctx.ui.dialog.prompt({
        title: "设置账号存储路径",
        description: `留空或填 ${DEFAULT_STORAGE_SUBDIR} 恢复默认；相对路径将基于 OpenCode 配置目录 (${cfg.opencodeConfigDir}) 解析。`,
        placeholder: DEFAULT_STORAGE_SUBDIR,
        value: cfg.storageDir,
      });
      if (nextDir === undefined) continue;
      const updated = store.updateConfig({ storageDir: nextDir.trim() || DEFAULT_STORAGE_SUBDIR });
      ctx.ui.toast.show({
        variant: "success",
        message: `存储路径已更新为 ${updated.resolvedStorageDir}`,
      });
    } else if (choice === "cfg:autodetect") {
      const next = !cfg.autoDetectExistingToolHomes;
      store.updateConfig({ autoDetectExistingToolHomes: next });
      ctx.ui.toast.show({
        variant: "success",
        message: `已${next ? "开启" : "关闭"}按真实存在性探测工具目录`,
      });
    } else if (choice === "cfg:env:add") {
      const raw = await ctx.ui.dialog.prompt({
        title: "设置自定义回填环境变量",
        description: "输入 KEY=VALUE（例如：VOLTA_HOME=~/.volta 或 MY_PROXY=http://127.0.0.1:7890）",
        placeholder: "KEY=VALUE",
      });
      if (!raw?.trim()) continue;
      const eq = raw.indexOf("=");
      if (eq <= 0 || !raw.slice(0, eq).trim() || !raw.slice(eq + 1).trim()) {
        ctx.ui.toast.show({ variant: "error", message: "格式无效，请使用 KEY=VALUE" });
        continue;
      }
      const key = raw.slice(0, eq).trim();
      const val = raw.slice(eq + 1).trim();
      store.updateConfig({ env: { ...cfg.env, [key]: val } });
      ctx.ui.toast.show({ variant: "success", message: `已保存 ${key}` });
    } else if (choice.startsWith("cfg:env:del:")) {
      const key = choice.slice("cfg:env:del:".length);
      const nextEnv = { ...cfg.env };
      delete nextEnv[key];
      store.updateConfig({ env: nextEnv });
      ctx.ui.toast.show({ variant: "success", message: `已删除 ${key}` });
    }
  }
}

async function showAccountManager(
  ctx: Parameters<Plugin.Definition["setup"]>[0],
  store = createDefaultAccountStore(),
): Promise<void> {
  while (true) {
    const accounts = store.listAccounts();
    const active = accounts.find((item) => item.active);

    const selection = await ctx.ui.dialog.select<string>({
      title: "Antigravity 多账号管理",
      placeholder: "搜索账号或操作...",
      current: active ? `use:${active.id}` : undefined,
      options: [
        ...accounts.map((item) => ({
          title: `${item.active ? "★ " : ""}${item.label}`,
          value: `use:${item.id}`,
          category: "切换账号（回车生效）",
          footer: STATUS_BADGE[item.status],
          description: `${item.id}${item.email ? ` · ${item.email}` : ""} · HOME: ${item.home}`,
        })),
        {
          title: "+ 新建隔离账号",
          value: "action:add",
          category: "管理操作",
          description: `在 ${store.accountsDir} 下创建独立 HOME 并生成终端登录命令`,
        },
        {
          title: "✎ 编辑隔离账号",
          value: "action:edit",
          category: "管理操作",
          description: "修改隔离账号的别名或 HOME 路径",
        },
        {
          title: "# 查看终端登录命令",
          value: "action:login",
          category: "管理操作",
          description: "复制/查看对应账号的 HOME + SSH_CONNECTION 登录命令",
        },
        {
          title: "✕ 移除隔离账号",
          value: "action:delete",
          category: "管理操作",
          description: "仅从配置列表移除，不删除目录中的凭证文件",
        },
        {
          title: "⚙ 存储路径与环境变量设置",
          value: "action:config",
          category: "管理操作",
          description: `当前存储目录: ${store.stateDir}`,
        },
      ],
    });

    if (!selection) return;

    try {
      if (selection.startsWith("use:")) {
        const accountId = selection.slice(4);
        const switched = store.setActiveAccount(accountId);
        ctx.ui.toast.show({
          variant:
            switched.status === "unauthenticated" || switched.status === "expired"
              ? "warning"
              : "success",
          title: "已切换 Antigravity 账号",
          message: `${switched.label} (${STATUS_BADGE[switched.status]})`,
        });
        if (switched.status === "unauthenticated" || switched.status === "expired") {
          await ctx.ui.dialog.alert({
            title: `账号 "${switched.label}" 需要先在终端登录`,
            message: `请复制并在终端运行以下隔离登录命令（插件不会自动拉起浏览器）：\n\n${switched.loginCommand}`,
          });
        }
        return;
      }

      if (selection === "action:add") {
        const label = await ctx.ui.dialog.prompt({
          title: "新建隔离 Antigravity 账号",
          description: "输入账号别名（例如：work、personal）。",
          placeholder: "work",
        });
        if (!label?.trim()) continue;

        const customHome = await ctx.ui.dialog.prompt({
          title: "自定义隔离 HOME 目录（留空使用当前存储目录）",
          description: `留空将保存在 ${store.accountsDir}/<id>`,
          placeholder: "/path/to/isolated-home",
        });

        const created = store.createAccount({
          label: label.trim(),
          ...(customHome?.trim() ? { home: customHome.trim() } : {}),
        });
        await ctx.ui.dialog.alert({
          title: `已创建账号 "${created.label}"`,
          message: [
            `HOME: ${created.home}`,
            "",
            "请在终端手动运行以下命令完成登录：",
            created.loginCommand,
          ].join("\n"),
        });
      } else if (selection === "action:edit") {
        const target = await pickTargetAccount(ctx, accounts, "选择要编辑的隔离账号", false);
        if (!target) continue;
        const nextLabel = await ctx.ui.dialog.prompt({
          title: `编辑账号名称 (${target.id})`,
          value: target.label,
        });
        if (nextLabel === undefined) continue;
        const nextHome = await ctx.ui.dialog.prompt({
          title: `编辑账号 HOME 目录 (${target.id})`,
          value: target.home,
        });
        const updated = store.updateAccount(target.id, {
          ...(nextLabel.trim() ? { label: nextLabel.trim() } : {}),
          ...(nextHome?.trim() ? { home: nextHome.trim() } : {}),
        });
        ctx.ui.toast.show({ variant: "success", message: `已更新账号 ${updated.label}` });
      } else if (selection === "action:login") {
        const target = await pickTargetAccount(ctx, accounts, "选择要查看登录命令的账号", true);
        if (!target) continue;
        await ctx.ui.dialog.alert({
          title: `终端登录命令：${target.label}`,
          message: [
            `状态: ${STATUS_BADGE[target.status]}${target.email ? ` <${target.email}>` : ""}`,
            `HOME: ${target.home}`,
            "",
            "请在终端手动运行：",
            target.loginCommand,
          ].join("\n"),
        });
      } else if (selection === "action:delete") {
        const target = await pickTargetAccount(ctx, accounts, "选择要移除的隔离账号", false);
        if (!target) continue;
        const confirmed = await ctx.ui.dialog.confirm({
          title: `移除账号 "${target.label}"？`,
          message: `仅从列表移除 (${target.id})，不会删除目录 ${target.home} 下的登录凭证文件。`,
          label: { confirm: "移除", cancel: "取消" },
        });
        if (!confirmed) continue;
        store.removeAccount(target.id);
        ctx.ui.toast.show({ variant: "success", message: `已移除账号 ${target.label}` });
      } else if (selection === "action:config") {
        await showConfigDialog(ctx, store);
      }
    } catch (err) {
      ctx.ui.toast.show({
        variant: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export const AgyAcpTuiPlugin: Plugin.Definition = {
  id: "misakacloud.opencode-agy-acp-tui",
  async setup(ctx) {
    const store = createDefaultAccountStore();
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "agy.account.manage",
          title: "Antigravity Accounts",
          description: "切换、新增、编辑隔离账号及配置存储路径/回填环境变量",
          group: "Antigravity",
          palette: true,
          slash: { name: "agy-account", arguments: true },
          async run(input) {
            const raw = (input ?? "").trim();
            if (raw.startsWith("use ")) {
              const target = raw.slice(4).trim();
              if (target) {
                try {
                  const switched = store.setActiveAccount(target);
                  ctx.ui.toast.show({
                    variant: "success",
                    title: "已切换 Antigravity 账号",
                    message: `${switched.label} (${STATUS_BADGE[switched.status]})`,
                  });
                } catch (err) {
                  ctx.ui.toast.show({
                    variant: "error",
                    message: err instanceof Error ? err.message : String(err),
                  });
                }
                return;
              }
            }
            await showAccountManager(ctx, store);
          },
        },
      ],
    }));
  },
};

export default AgyAcpTuiPlugin;
