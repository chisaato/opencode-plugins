import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

let debugOverride: boolean | undefined;

export function setDebugOverride(enabled: boolean | undefined): void {
  debugOverride = enabled;
}

export function isDebugEnabled(): boolean {
  if (debugOverride !== undefined) return debugOverride;
  const value = (process.env.OPENCODE_AGY_DEBUG ?? "").toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function getAgyLogFilePath(): string {
  const base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "opencode-agy-acp", "debug.log");
}

function formatArg(arg: unknown): string {
  if (typeof arg === "string") return arg;
  if (arg instanceof Error) {
    return arg.stack || `${arg.name}: ${arg.message}`;
  }
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function writeLogFile(line: string): void {
  try {
    const path = getAgyLogFilePath();
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${line}\n`, "utf8");
  } catch {
    // 日志写入失败不应影响插件主流程
  }
}

function emit(level: "debug" | "warn" | "error", args: unknown[]): void {
  const line = `${new Date().toISOString()} level=${level} ${args.map(formatArg).join(" ")}`;
  console.error(line);
  if (level !== "debug" || isDebugEnabled()) {
    writeLogFile(line);
  }
}

export const log = {
  debug(...args: unknown[]): void {
    if (!isDebugEnabled()) return;
    emit("debug", args);
  },
  warn(...args: unknown[]): void {
    emit("warn", args);
  },
  error(...args: unknown[]): void {
    emit("error", args);
  },
  filePath(): string {
    return getAgyLogFilePath();
  },
};
