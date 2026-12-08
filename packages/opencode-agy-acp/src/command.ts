import type { Plugin } from "@opencode/plugin";
import type { AgyAccountStore, AgyAccountView } from "./accounts/index.ts";

const STATUS_LABELS: Record<AgyAccountView["status"], string> = {
  signed_in: "已登录",
  expired: "凭证已过期",
  unauthenticated: "未登录",
  system_keyring: "系统默认 / 钥匙串",
};

const USAGE_TEXT = [
  "用法: /agy-account [子命令]",
  "  list                         查看所有 Antigravity 账号及登录状态",
  "  use <id|label>               切换当前使用的 Antigravity 账号",
  "  add <label> [home]           新增隔离 HOME 账号并输出登录命令",
  "  rename <id|label> <newLabel> 修改隔离账号名称",
  "  remove <id>                  移除隔离账号配置（不删除目录文件）",
  "  env [id|label]               输出对应账号的手动终端登录命令",
  "  help                         显示本帮助",
].join("\n");

function splitCommandArgs(raw: string): string[] {
  const args: string[] = [];
  const tokenRe = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  return args;
}

function formatAccountRow(item: AgyAccountView): string {
  const marker = item.active ? "*" : " ";
  const email = item.email ? ` <${item.email}>` : "";
  const status = STATUS_LABELS[item.status];
  return `${marker} ${item.label} (${item.id})${email} — [${status}]\n  HOME: ${item.home}`;
}

export interface RegisterAccountCommandOptions {
  store: AgyAccountStore;
  onAccountChanged?: (activeId: string) => Promise<void> | void;
}

export function executeAccountCommandArgs(
  rawArgs: string,
  store: AgyAccountStore,
): { text: string; changedActiveId?: string } {
  const args = splitCommandArgs(rawArgs.trim());
  const sub = (args[0] ?? "list").toLowerCase();

  if (sub === "help" || sub === "-h" || sub === "--help") {
    return { text: USAGE_TEXT };
  }

  if (sub === "list" || sub === "ls") {
    const accounts = store.listAccounts();
    const lines = accounts.map(formatAccountRow);
    return {
      text: [
        "Antigravity 账号列表（* 为当前激活）：",
        ...lines,
        "",
        "提示：未登录账号请在终端手动运行 `/agy-account env <id>` 输出的命令完成登录。",
      ].join("\n"),
    };
  }

  if (sub === "use" || sub === "switch") {
    const target = args.slice(1).join(" ").trim();
    if (!target) {
      throw new Error("请指定要切换的账号 ID 或名称，例如：/agy-account use work");
    }
    const switched = store.setActiveAccount(target);
    const lines = [
      `已切换 Antigravity 当前账号为: ${switched.label} (${switched.id})`,
      `状态: ${STATUS_LABELS[switched.status]}${switched.email ? ` <${switched.email}>` : ""}`,
      `HOME: ${switched.home}`,
    ];
    if (switched.status === "unauthenticated" || switched.status === "expired") {
      lines.push("", "该账号尚未登录或凭证已过期，请在终端手动执行以下命令后使用：", switched.loginCommand);
    }
    return { text: lines.join("\n"), changedActiveId: switched.id };
  }

  if (sub === "add" || sub === "create") {
    const label = args[1]?.trim();
    const customHome = args[2]?.trim();
    if (!label) {
      throw new Error("请提供账号名称，例如：/agy-account add work [可选自定义HOME目录]");
    }
    const created = store.createAccount({ label, ...(customHome ? { home: customHome } : {}) });
    return {
      text: [
        `已创建隔离账号: ${created.label} (${created.id})`,
        `HOME: ${created.home}`,
        "",
        "请在终端手动执行以下命令登录（插件不会自动弹出窗口）：",
        created.loginCommand,
        "",
        `登录完成后可执行 \`/agy-account use ${created.id}\` 切换到该账号。`,
      ].join("\n"),
    };
  }

  if (sub === "rename" || sub === "edit") {
    const targetQuery = args[1]?.trim();
    const nextLabel = args.slice(2).join(" ").trim();
    if (!targetQuery || !nextLabel) {
      throw new Error("用法：/agy-account rename <id|label> <newLabel>");
    }
    const target = store.resolveAccount(targetQuery);
    const updated = store.updateAccount(target.id, { label: nextLabel });
    return {
      text: `已更新账号名称: ${updated.label} (${updated.id})`,
    };
  }

  if (sub === "remove" || sub === "rm" || sub === "delete") {
    const targetQuery = args[1]?.trim();
    if (!targetQuery) {
      throw new Error("用法：/agy-account remove <id|label>");
    }
    const resolved = store.resolveAccount(targetQuery);
    const result = store.removeAccount(resolved.id);
    return {
      text: `已移除账号配置 ${resolved.label} (${result.removedId})，当前激活账号：${result.activeAccountId}。`,
      changedActiveId: result.activeAccountId,
    };
  }

  if (sub === "env" || sub === "login") {
    const targetQuery = args.slice(1).join(" ").trim() || undefined;
    const resolved = store.resolveAccount(targetQuery);
    return {
      text: [
        `账号: ${resolved.label} (${resolved.id})`,
        `HOME: ${resolved.home}`,
        "",
        "请在终端手动执行以下命令登录：",
        resolved.loginCommand,
      ].join("\n"),
    };
  }

  throw new Error(`未知子命令 "${sub}"。\n\n${USAGE_TEXT}`);
}

export async function registerAccountCommand(
  ctx: Parameters<Plugin.Plugin["setup"]>[0],
  options: RegisterAccountCommandOptions,
): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "agy-account",
      description: "查看或切换 Antigravity 隔离账号 [list|use|add|rename|remove|env]",
      async execute(input) {
        let outputText: string;
        let changedActiveId: string | undefined;
        try {
          const res = executeAccountCommandArgs(input.prompt.text, options.store);
          outputText = res.text;
          changedActiveId = res.changedActiveId;
        } catch (err) {
          outputText = err instanceof Error ? err.message : String(err);
        }

        if (changedActiveId && options.onAccountChanged) {
          await Promise.resolve(options.onAccountChanged(changedActiveId)).catch(() => {});
        }

        await ctx.session.synthetic({
          sessionID: input.sessionID,
          text: outputText,
          resume: false,
          delivery: input.delivery,
        });
      },
    });
  });
}
