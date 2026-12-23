import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import {
  ensurePrivateDir,
  isPlainObject,
  stripUtf8Bom,
  writePrivateFileAtomic,
} from "../fs-private.ts";

const SEND_IMMEDIATELY_VALUE = "send-immediately";

export interface EnsureQueuedMessagesOptions {
  createIfMissing?: boolean;
}

// 通过同目录临时文件 + renameSync 原子落盘，避免并发启动时读到半写 JSON
function writeJsonObjectAtomic(targetPath: string, payload: Record<string, unknown>): void {
  writePrivateFileAtomic(targetPath, `${JSON.stringify(payload, null, 2)}\n`);
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasNonDirectoryEntry(entryPath: string): boolean {
  try {
    const st = lstatSync(entryPath);
    if (st.isSymbolicLink()) {
      return !isExistingDirectory(entryPath);
    }
    return !st.isDirectory();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ENOENT";
  }
}

// 若 settings.json 是符号链接则跟随真实目标路径写回，避免 renameSync 破坏用户软链本身
function resolveSettingsTarget(
  settingsPath: string,
): { exists: boolean; targetPath: string } | null {
  let linkStat;
  try {
    linkStat = lstatSync(settingsPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") {
      return { exists: false, targetPath: settingsPath };
    }
    return null;
  }

  if (!linkStat.isSymbolicLink()) {
    return linkStat.isFile() ? { exists: true, targetPath: settingsPath } : null;
  }

  try {
    const realTarget = realpathSync(settingsPath);
    return { exists: true, targetPath: realTarget };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") return null;
    try {
      const linkTarget = path.resolve(path.dirname(settingsPath), readlinkSync(settingsPath));
      if (!existsSync(path.dirname(linkTarget))) return null;
      return { exists: false, targetPath: linkTarget };
    } catch {
      return null;
    }
  }
}

// 为已初始化（或显式允许建目录）的账号目录默认开启 send-immediately 以支持运行中实时 steer，尊重已有设置且绝不覆盖损坏文件
export function ensureQueuedMessagesSendImmediately(
  accountHome: string,
  options?: EnsureQueuedMessagesOptions,
): boolean {
  const trimmedHome = accountHome.trim();
  if (!trimmedHome) return false;

  const geminiDir = path.join(trimmedHome, ".gemini");
  const cliDir = path.join(geminiDir, "antigravity-cli");
  const cliDirExists = isExistingDirectory(cliDir);

  if (!cliDirExists) {
    const createIfMissing = options?.createIfMissing === true;
    const geminiDirExists = isExistingDirectory(geminiDir);
    if (!geminiDirExists && !createIfMissing) {
      return false;
    }
    if (
      hasNonDirectoryEntry(trimmedHome) ||
      hasNonDirectoryEntry(geminiDir) ||
      hasNonDirectoryEntry(cliDir)
    ) {
      return false;
    }
    try {
      if (!isExistingDirectory(trimmedHome)) {
        if (!createIfMissing) return false;
        ensurePrivateDir(trimmedHome);
      }
      if (!geminiDirExists) {
        ensurePrivateDir(geminiDir);
      }
      ensurePrivateDir(cliDir);
    } catch {
      return false;
    }
  }

  const settingsPath = path.join(cliDir, "settings.json");
  const resolved = resolveSettingsTarget(settingsPath);
  if (!resolved) return false;

  try {
    if (!resolved.exists) {
      writeJsonObjectAtomic(resolved.targetPath, {
        queuedMessages: SEND_IMMEDIATELY_VALUE,
      });
      return true;
    }

    const raw = stripUtf8Bom(readFileSync(resolved.targetPath, "utf8"));
    if (raw.trim().length === 0) {
      writeJsonObjectAtomic(resolved.targetPath, {
        queuedMessages: SEND_IMMEDIATELY_VALUE,
      });
      return true;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return false;
    }

    if (!isPlainObject(parsed)) {
      return false;
    }

    const current = parsed.queuedMessages;
    if (
      current !== undefined &&
      current !== null &&
      !(typeof current === "string" && current.trim().length === 0)
    ) {
      return false;
    }

    writeJsonObjectAtomic(resolved.targetPath, {
      ...parsed,
      queuedMessages: SEND_IMMEDIATELY_VALUE,
    });
    return true;
  } catch {
    return false;
  }
}
