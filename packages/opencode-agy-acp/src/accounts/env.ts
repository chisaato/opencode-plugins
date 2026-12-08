import os from "node:os";
import path from "node:path";

const SSH_LOOPBACK_CONNECTION = "127.0.0.1 0 127.0.0.1 0";

export function resolveRealHome(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const fromEnv = platform === "win32" ? baseEnv.USERPROFILE : baseEnv.HOME;
  if (typeof fromEnv === "string" && fromEnv.trim()) {
    return path.resolve(fromEnv.trim());
  }
  return os.homedir();
}

export function resolveStateRoot(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const realHome = resolveRealHome(baseEnv, platform);
  const xdgState = baseEnv.XDG_STATE_HOME?.trim();
  const baseState = xdgState ? path.resolve(xdgState) : path.join(realHome, ".local", "state");
  return path.join(baseState, "opencode-agy-acp");
}

export function resolveAccountsDir(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return path.join(resolveStateRoot(baseEnv, platform), "accounts");
}

function namedEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  win: boolean,
): string {
  if (!win) {
    const val = env[name];
    return typeof val === "string" ? val : "";
  }
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  const val = key === undefined ? undefined : env[key];
  return typeof val === "string" ? val : "";
}

// 覆盖 HOME 后把工具管理器目录按真实 HOME/XDG 回填，避免 mise/asdf/volta 等 shim 找不到工具
export function buildToolHomeEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const home = namedEnv(baseEnv, win ? "USERPROFILE" : "HOME", win) || os.homedir();
  const xdg = (name: string, ...dflt: string[]) => namedEnv(baseEnv, name, win) || p.join(home, ...dflt);

  const out: Record<string, string> = {
    MISE_CONFIG_DIR: p.join(xdg("XDG_CONFIG_HOME", ".config"), "mise"),
    MISE_STATE_DIR: p.join(xdg("XDG_STATE_HOME", ".local", "state"), "mise"),
    RUSTUP_HOME: p.join(home, ".rustup"),
    CARGO_HOME: p.join(home, ".cargo"),
  };

  if (!win) {
    const cacheRoot =
      platform === "darwin"
        ? xdg("XDG_CACHE_HOME", "Library", "Caches")
        : xdg("XDG_CACHE_HOME", ".cache");
    Object.assign(out, {
      MISE_DATA_DIR: p.join(xdg("XDG_DATA_HOME", ".local", "share"), "mise"),
      MISE_CACHE_DIR: p.join(cacheRoot, "mise"),
      MISE_TILDE_HOME: home,
      ASDF_DATA_DIR: p.join(home, ".asdf"),
      ASDF_CONFIG_FILE: p.join(home, ".asdfrc"),
      VOLTA_HOME: p.join(home, ".volta"),
      PYENV_ROOT: p.join(home, ".pyenv"),
      RBENV_ROOT: p.join(home, ".rbenv"),
      NODENV_ROOT: p.join(home, ".nodenv"),
    });
  }

  for (const name of Object.keys(out)) {
    if (namedEnv(baseEnv, name, win)) {
      delete out[name];
    }
  }
  return out;
}

export function buildAgyAccountEnv(
  account: { isDefault: boolean; home: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const disableAutoUpdate = baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true";
  if (account.isDefault) {
    return {
      ...baseEnv,
      AGY_CLI_DISABLE_AUTO_UPDATE: disableAutoUpdate,
    };
  }

  return {
    ...baseEnv,
    ...buildToolHomeEnv(baseEnv, platform),
    HOME: account.home,
    ...(platform === "win32" ? { USERPROFILE: account.home } : {}),
    // 伪造 SSH_CONNECTION 强制 agy 跳过共享系统钥匙串，改用账号 HOME 下的 token 文件
    SSH_CONNECTION: SSH_LOOPBACK_CONNECTION,
    AGY_CLI_DISABLE_AUTO_UPDATE: disableAutoUpdate,
  };
}

export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildLoginCommand(account: { isDefault: boolean; home: string }): string {
  if (account.isDefault) {
    return "agy acp --login";
  }
  return `HOME=${shellQuote(account.home)} SSH_CONNECTION="${SSH_LOOPBACK_CONNECTION}" agy acp --login`;
}
