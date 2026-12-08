#!/usr/bin/env node
import {
  createDefaultAccountStore,
  DEFAULT_STORAGE_SUBDIR,
  type AgyAccountConfigView,
  type AgyAccountView,
} from "./accounts/index.ts";

const STATUS_TEXT: Record<AgyAccountView["status"], string> = {
  signed_in: "signed_in",
  expired: "expired",
  unauthenticated: "unauthenticated",
  system_keyring: "system_keyring",
};

function printUsage(): void {
  console.log(
    [
      "Usage: agy-account <command>",
      "",
      "Commands:",
      "  list                         List all Antigravity accounts and status",
      "  use <id|label>               Switch active Antigravity account",
      "  add <label> [home]           Create isolated account and print terminal login command",
      "  rename <id|label> <label>    Rename an isolated account",
      "  remove <id|label>            Remove an isolated account entry (keeps directory)",
      "  env [id|label]               Print terminal login command for account",
      "  config                       Show storage path & env backfill config",
      "  config dir <path|default>    Set account storage directory (relative to OpenCode config dir)",
      "  config env <KEY=VALUE>       Add or update a custom backfill env var",
      "  config unset <KEY>           Remove a custom backfill env var",
      "  config autodetect <on|off>   Toggle disk-existence auto-detection for tool homes",
    ].join("\n"),
  );
}

function printConfig(cfg: AgyAccountConfigView): void {
  console.log(`Config file: ${cfg.configFilePath}`);
  console.log(`OpenCode config dir: ${cfg.opencodeConfigDir}`);
  console.log(`Storage dir setting: ${cfg.storageDir}`);
  console.log(`Resolved storage dir: ${cfg.resolvedStorageDir}`);
  console.log(`Auto-detect existing tool homes: ${cfg.autoDetectExistingToolHomes ? "on" : "off"}`);
  const entries = Object.entries(cfg.env);
  if (entries.length === 0) {
    console.log("Custom backfill env: (none)");
  } else {
    console.log("Custom backfill env:");
    for (const [k, v] of entries) {
      console.log(`  ${k}=${v}`);
    }
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const sub = (args[0] ?? "list").toLowerCase();
  const store = createDefaultAccountStore();

  if (sub === "help" || sub === "-h" || sub === "--help") {
    printUsage();
    return;
  }

  if (sub === "config") {
    const action = (args[1] ?? "show").toLowerCase();
    if (action === "show" || action === "get") {
      printConfig(store.getConfig());
      return;
    }
    if (action === "dir" || action === "storage") {
      const nextDir = args.slice(2).join(" ").trim();
      if (!nextDir) throw new Error("Usage: agy-account config dir <path|default>");
      printConfig(
        store.updateConfig({
          storageDir: nextDir === "default" ? DEFAULT_STORAGE_SUBDIR : nextDir,
        }),
      );
      return;
    }
    if (action === "env") {
      const pair = args.slice(2).join(" ").trim();
      const eq = pair.indexOf("=");
      if (eq <= 0 || !pair.slice(0, eq).trim() || !pair.slice(eq + 1).trim()) {
        throw new Error("Usage: agy-account config env <KEY=VALUE>");
      }
      const key = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      const cur = store.getConfig();
      printConfig(store.updateConfig({ env: { ...cur.env, [key]: val } }));
      return;
    }
    if (action === "unset" || action === "rm-env") {
      const key = args[2]?.trim();
      if (!key) throw new Error("Usage: agy-account config unset <KEY>");
      const cur = store.getConfig();
      const nextEnv = { ...cur.env };
      delete nextEnv[key];
      printConfig(store.updateConfig({ env: nextEnv }));
      return;
    }
    if (action === "autodetect") {
      const val = (args[2] ?? "").toLowerCase();
      if (val !== "on" && val !== "off" && val !== "true" && val !== "false") {
        throw new Error("Usage: agy-account config autodetect <on|off>");
      }
      printConfig(store.updateConfig({ autoDetectExistingToolHomes: val === "on" || val === "true" }));
      return;
    }
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (sub === "list" || sub === "ls") {
    for (const item of store.listAccounts()) {
      const marker = item.active ? "*" : " ";
      const email = item.email ? ` <${item.email}>` : "";
      console.log(`${marker} ${item.id}\t${item.label}${email}\t[${STATUS_TEXT[item.status]}]\t${item.home}`);
    }
    return;
  }

  if (sub === "use" || sub === "switch") {
    const query = args.slice(1).join(" ").trim();
    if (!query) throw new Error("Missing <id|label>");
    const switched = store.setActiveAccount(query);
    console.log(`Active account: ${switched.label} (${switched.id}) [${STATUS_TEXT[switched.status]}]`);
    if (switched.status === "unauthenticated" || switched.status === "expired") {
      console.log(`Run in terminal to sign in:\n${switched.loginCommand}`);
    }
    return;
  }

  if (sub === "add" || sub === "create") {
    const label = args[1]?.trim();
    const home = args[2]?.trim();
    if (!label) throw new Error("Missing <label>");
    const created = store.createAccount({ label, ...(home ? { home } : {}) });
    console.log(`Created account: ${created.label} (${created.id})`);
    console.log(`HOME: ${created.home}`);
    console.log(`Run in terminal to sign in:\n${created.loginCommand}`);
    return;
  }

  if (sub === "rename" || sub === "edit") {
    const query = args[1]?.trim();
    const label = args.slice(2).join(" ").trim();
    if (!query || !label) throw new Error("Usage: agy-account rename <id|label> <newLabel>");
    const resolved = store.resolveAccount(query);
    const updated = store.updateAccount(resolved.id, { label });
    console.log(`Updated account: ${updated.label} (${updated.id})`);
    return;
  }

  if (sub === "remove" || sub === "rm" || sub === "delete") {
    const query = args[1]?.trim();
    if (!query) throw new Error("Missing <id|label>");
    const resolved = store.resolveAccount(query);
    const result = store.removeAccount(resolved.id);
    console.log(`Removed ${result.removedId}. Active account: ${result.activeAccountId}`);
    return;
  }

  if (sub === "env" || sub === "login") {
    const query = args.slice(1).join(" ").trim() || undefined;
    const resolved = store.resolveAccount(query);
    console.log(resolved.loginCommand);
    return;
  }

  printUsage();
  process.exitCode = 1;
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
