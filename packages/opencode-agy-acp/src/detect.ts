import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { MIN_AGY_VERSION, MIN_AGY_VERSION_LABEL } from "./constants.ts";

const execFileAsync = promisify(execFile);

const SSH_SESSION_VARS = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"] as const;

export interface AgyDetectionResult {
  installed: boolean;
  version?: string;
  versionOk: boolean;
  sshSession: boolean;
  diagnostic: string;
}

export function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] !== minimum[i]) {
      return actual[i]! > minimum[i]!;
    }
  }
  return true;
}

/**
 * 参照 Paseo: agy 1.5.14+ 在 SSH 会话读取 token 文件，非 SSH 读取系统 keyring，
 * 两者的登录态可能不一致。
 */
export function describeSignInContext(env: NodeJS.ProcessEnv = process.env): {
  sshSession: boolean;
  hint: string;
} {
  const sshVar = SSH_SESSION_VARS.find((name) => Boolean(env[name]));
  if (sshVar) {
    return {
      sshSession: true,
      hint: `SSH session (${sshVar}): agy reads token file (may differ from desktop keyring sign-in).`,
    };
  }
  return {
    sshSession: false,
    hint: "Local session: agy reads OS keyring (may differ from SSH token-file sign-in).",
  };
}

export async function readAgyVersion(
  command = "agy",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const { stdout } = await execFileAsync(command, ["--version"], {
    env,
    timeout: 5000,
    maxBuffer: 8192,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  const match = /\b\d+\.\d+\.\d+\S*/.exec(stdout);
  return match?.[0] ?? (firstLine || undefined);
}

export async function detectAgyCli(
  command = "agy",
  env: NodeJS.ProcessEnv = process.env,
): Promise<AgyDetectionResult> {
  const signIn = describeSignInContext(env);
  try {
    const version = await readAgyVersion(command, env);
    if (!version) {
      return {
        installed: false,
        versionOk: false,
        sshSession: signIn.sshSession,
        diagnostic: `agy did not report a version. Install Antigravity CLI >= ${MIN_AGY_VERSION_LABEL}. ${signIn.hint}`,
      };
    }
    const parsed = parseSemverTriplet(version);
    const versionOk = parsed ? isVersionAtLeast(parsed, MIN_AGY_VERSION) : true;
    if (!versionOk) {
      return {
        installed: true,
        version,
        versionOk: false,
        sshSession: signIn.sshSession,
        diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Please upgrade. ${signIn.hint}`,
      };
    }
    return {
      installed: true,
      version,
      versionOk: true,
      sshSession: signIn.sshSession,
      diagnostic: `Antigravity CLI ${version} ready. ${signIn.hint}`,
    };
  } catch (err) {
    return {
      installed: false,
      versionOk: false,
      sshSession: signIn.sshSession,
      diagnostic: `Antigravity CLI (${command}) not found or failed to run: ${
        err instanceof Error ? err.message : String(err)
      }. ${signIn.hint}`,
    };
  }
}
