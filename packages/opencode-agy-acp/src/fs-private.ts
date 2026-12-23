import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stripUtf8Bom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

export function parseRawInputRecord(rawInput: unknown): Record<string, unknown> | undefined {
  if (isPlainObject(rawInput)) return rawInput;
  if (typeof rawInput === "string") {
    try {
      const parsed: unknown = JSON.parse(rawInput);
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      chmodSync(dirPath, 0o700);
    } catch {
      // ignore chmod failures on filesystems without POSIX permissions
    }
  }
}

export interface WritePrivateFileAtomicOptions {
  unlinkExistingSymlink?: boolean;
}

// 确保父目录 0o700 并通过同目录唯一临时文件 + renameSync 原子落盘，可选先断开目标路径残留软链以防穿透改写
export function writePrivateFileAtomic(
  targetPath: string,
  content: string | Uint8Array,
  options?: WritePrivateFileAtomicOptions,
): void {
  const dir = path.dirname(targetPath);
  ensurePrivateDir(dir);

  if (options?.unlinkExistingSymlink) {
    rmSync(targetPath, { recursive: true, force: true });
  }

  const fileName = path.basename(targetPath);
  const tmpPath = path.join(
    dir,
    `.${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
  );

  try {
    if (typeof content === "string") {
      writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    } else {
      writeFileSync(tmpPath, content, { mode: 0o600 });
    }
    if (process.platform !== "win32") {
      try {
        chmodSync(tmpPath, 0o600);
      } catch {
        // ignore chmod failures on filesystems without POSIX permissions
      }
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}
