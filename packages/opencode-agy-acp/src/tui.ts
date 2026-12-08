import type { Plugin } from "@opencode/plugin/tui";
import { createDefaultAccountStore, type AgyAccountView } from "./accounts/index.ts";

const STATUS_BADGE: Record<AgyAccountView["status"], string> = {
  signed_in: "已登录",
  expired: "已过期",
  unauthenticated: "未登录",
  system_keyring: "系统默认/钥匙串",
};

type PendingAction =
  | { type: "add" }
  | { type: "edit"; accountId: string }
  | { type: "login"; accountId: string }
  | { type: "delete"; accountId: string };

async function showAccountManager(
  ctx: Parameters<Plugin.Definition["setup"]>[0],
  store = createDefaultAccountStore(),
): Promise<void> {
  let pending: PendingAction | undefined;

  while (true) {
    const accounts = store.listAccounts();
    const active = accounts.find((item) => item.active);
    pending = undefined;

    const selectedId = await ctx.ui.dialog.select<string>({
      title: "Antigravity 多账号管理（回车切换）",
      placeholder: "搜索或选择账号...",
      current: active?.id,
      options: accounts.map((item) => ({
        title: `${item.active ? "★ " : ""}${item.label}`,
        value: item.id,
        category: item.isDefault ? "默认" : "隔离账号",
        footer: STATUS_BADGE[item.status],
        description: `${item.id}${item.email ? ` · ${item.email}` : ""} · HOME: ${item.home}`,
      })),
      actions: [
        {
          bind: "a",
          title: "新建账号",
          selection: "none",
          side: "left",
          onTrigger: () => {
            pending = { type: "add" };
            ctx.ui.dialog.clear();
          },
        },
        {
          bind: "e",
          title: "编辑",
          side: "left",
          onTrigger: (value) => {
            pending = { type: "edit", accountId: value };
            ctx.ui.dialog.clear();
          },
        },
        {
          bind: "l",
          title: "登录命令",
          side: "right",
          onTrigger: (value) => {
            pending = { type: "login", accountId: value };
            ctx.ui.dialog.clear();
          },
        },
        {
          bind: "d",
          title: "删除",
          side: "right",
          onTrigger: (value) => {
            pending = { type: "delete", accountId: value };
            ctx.ui.dialog.clear();
          },
        },
      ],
    });

    if (selectedId) {
      const switched = store.setActiveAccount(selectedId);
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

    if (!pending) {
      return;
    }

    const action: PendingAction = pending;
    try {
      if (action.type === "add") {
        const label = await ctx.ui.dialog.prompt({
          title: "新建隔离 Antigravity 账号",
          description: "输入账号别名（例如：work、personal）。",
          placeholder: "work",
        });
        if (!label?.trim()) continue;

        const customHome = await ctx.ui.dialog.prompt({
          title: "自定义隔离 HOME 目录（留空使用默认目录）",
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
      } else if (action.type === "edit") {
        const current = accounts.find((item) => item.id === action.accountId);
        if (!current) continue;
        if (current.isDefault) {
          ctx.ui.toast.show({ variant: "info", message: "系统默认账号不可编辑" });
          continue;
        }
        const nextLabel = await ctx.ui.dialog.prompt({
          title: `编辑账号名称 (${current.id})`,
          value: current.label,
        });
        if (nextLabel === undefined) continue;
        const nextHome = await ctx.ui.dialog.prompt({
          title: `编辑账号 HOME 目录 (${current.id})`,
          value: current.home,
        });
        const updated = store.updateAccount(current.id, {
          ...(nextLabel.trim() ? { label: nextLabel.trim() } : {}),
          ...(nextHome?.trim() ? { home: nextHome.trim() } : {}),
        });
        ctx.ui.toast.show({
          variant: "success",
          message: `已更新账号 ${updated.label}`,
        });
      } else if (action.type === "login") {
        const current = accounts.find((item) => item.id === action.accountId);
        if (!current) continue;
        await ctx.ui.dialog.alert({
          title: `终端登录命令：${current.label}`,
          message: [
            `状态: ${STATUS_BADGE[current.status]}${current.email ? ` <${current.email}>` : ""}`,
            `HOME: ${current.home}`,
            "",
            "请在终端手动运行：",
            current.loginCommand,
          ].join("\n"),
        });
      } else if (action.type === "delete") {
        const current = accounts.find((item) => item.id === action.accountId);
        if (!current) continue;
        if (current.isDefault) {
          ctx.ui.toast.show({ variant: "info", message: "系统默认账号不可删除" });
          continue;
        }
        const confirmed = await ctx.ui.dialog.confirm({
          title: `移除账号 "${current.label}"？`,
          message: `仅从列表移除 (${current.id})，不会删除目录 ${current.home} 下的登录凭证文件。`,
          label: { confirm: "移除", cancel: "取消" },
        });
        if (!confirmed) continue;
        store.removeAccount(current.id);
        ctx.ui.toast.show({ variant: "success", message: `已移除账号 ${current.label}` });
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
          description: "切换、新增、编辑或查看 Antigravity 多账号终端登录命令",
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
