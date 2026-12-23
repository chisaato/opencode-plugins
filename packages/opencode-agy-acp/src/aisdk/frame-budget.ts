import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { resolveStorageDir } from "../accounts/env.ts";

export const ACP_TEXT_BUDGET_BYTES = 160_000;
export const ACP_FRAME_BUDGET_BYTES = 3 * 1024 * 1024;

const OFFLOAD_SUBDIR = "attachments-offload";
const OFFLOAD_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PRUNE_THROTTLE_MS = 60_000;
const CONTEXT_TRUNCATION_MARKER =
  "...(earlier context truncated to fit ACP 160KB frame budget)...\n\n";

// 匹配行首斜杠命令（如 /plan、/compact、/goal），同时排除 /home/user 等 Unix 文件路径
const SLASH_COMMAND_LEADING_RE = /^\/[a-zA-Z][\w-]*(?=$|[\s:;,!?])/;

const MIME_EXTENSION_MAP: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/json": ".json",
  "application/xml": ".xml",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "application/octet-stream": ".bin",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/webm": ".webm",
};

const lastPrunedByDir = new Map<string, number>();

export interface OffloadAttachmentParams {
  data: Uint8Array;
  mediaType: string;
  filename?: string;
  offloadDir?: string;
}

export interface PackAgyPromptFrameParams {
  userBlocks: ContentBlock[];
  contextResource?: { uri: string; text: string };
  systemUpdateText?: string;
  offloadDir?: string;
  textBudgetBytes?: number;
  frameBudgetBytes?: number;
  fenceSlashCommands?: boolean;
}

// 为以斜杠命令开头的用户消息套上自适应长度波浪线围栏，防止误触发 AGY 内置斜杠命令
export function fenceSlashLeadingText(text: string): string {
  const trimmedStart = text.trimStart();
  if (!SLASH_COMMAND_LEADING_RE.test(trimmedStart)) {
    return text;
  }

  let longestTildeRun = 0;
  const runs = text.match(/~+/g);
  if (runs) {
    for (const run of runs) {
      if (run.length > longestTildeRun) longestTildeRun = run.length;
    }
  }
  const fence = "~".repeat(Math.max(3, longestTildeRun + 1));
  return `[User message]\n${fence}\n${text}\n${fence}`;
}

function sanitizeExtension(filename: string | undefined, mediaType: string): string {
  if (filename) {
    const rawExt = path.extname(filename).replace(/[^a-zA-Z0-9]/g, "").slice(0, 12);
    if (rawExt) return `.${rawExt.toLowerCase()}`;
  }
  const normalizedMime = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  const mapped = MIME_EXTENSION_MAP[normalizedMime];
  if (mapped) return mapped;

  const subtype = normalizedMime.split("/")[1]?.split("+")[0]?.replace(/[^a-zA-Z0-9]/g, "");
  if (subtype) return `.${subtype.slice(0, 10)}`;
  return ".bin";
}

// 异步轻量清理超过 24 小时的旧卸载文件（跳过并发写入中的 .tmp 临时文件），不阻塞当前请求路径
export async function pruneExpiredOffloadFiles(dir: string, nowMs?: number): Promise<void>;
export async function pruneExpiredOffloadFiles(
  dir: string,
  keepFilename?: string,
  nowMs?: number,
): Promise<void>;
export async function pruneExpiredOffloadFiles(
  dir: string,
  keepFilenameOrNowMs?: string | number,
  maybeNowMs?: number,
): Promise<void> {
  const keepFilename =
    typeof keepFilenameOrNowMs === "string" ? keepFilenameOrNowMs : undefined;
  const nowMs =
    typeof keepFilenameOrNowMs === "number"
      ? keepFilenameOrNowMs
      : (maybeNowMs ?? Date.now());

  try {
    const entries = await readdir(dir);
    await Promise.all(
      entries.map(async (name) => {
        if (name.endsWith(".tmp")) return;
        if (keepFilename && name === keepFilename) return;
        const fullPath = path.join(dir, name);
        try {
          const info = await stat(fullPath);
          if (info.isFile() && nowMs - info.mtimeMs > OFFLOAD_MAX_AGE_MS) {
            await unlink(fullPath);
          }
        } catch {
          // 忽略并发删除或权限变化导致的单文件清理错误
        }
      }),
    );
  } catch {
    // 忽略目录尚不存在或不可列举的情况
  }
}

// 将非图片附件或超预算大块通过同目录唯一临时文件 + renameSync 原子落盘（目录 0o700 / 文件 0o600）
export function offloadAttachmentToDisk(params: OffloadAttachmentParams): string {
  const dir = params.offloadDir?.trim()
    ? path.resolve(params.offloadDir.trim())
    : path.join(resolveStorageDir(), OFFLOAD_SUBDIR);

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows 等不支持 POSIX chmod 的平台安全忽略
  }

  const digest = createHash("sha256").update(params.data).digest("hex").slice(0, 16);
  const ext = sanitizeExtension(params.filename, params.mediaType);
  const filename = `${digest}${ext}`;
  const targetPath = path.join(dir, filename);
  const now = Date.now();
  const rand = randomBytes(6).toString("hex");
  const tmpPath = path.join(dir, `.${filename}.${process.pid}.${now}.${rand}.tmp`);

  writeFileSync(tmpPath, params.data, { mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Windows 等不支持 POSIX chmod 的平台安全忽略
  }
  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // 忽略回滚临时文件时的清理异常
    }
    throw err;
  }

  const lastPruned = lastPrunedByDir.get(dir) ?? 0;
  if (now - lastPruned >= PRUNE_THROTTLE_MS) {
    lastPrunedByDir.set(dir, now);
    void pruneExpiredOffloadFiles(dir, now);
  }

  return targetPath;
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

// 在不切断多字节 UTF-8 字符的前提下，优先沿行边界保留前 maxBytes 字节
function truncateUtf8HeadAtLineBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;

  let safeEnd = maxBytes;
  while (safeEnd > 0 && isUtf8ContinuationByte(buf[safeEnd]!)) {
    safeEnd -= 1;
  }
  if (safeEnd === 0) return "";

  let newlineIndex = -1;
  for (let i = safeEnd - 1; i >= 0; i -= 1) {
    if (buf[i] === 0x0a) {
      newlineIndex = i;
      break;
    }
  }

  // 当最近换行点不会浪费过多预算时优先按行截断，避免长单行文本退化为空前缀
  const cutEnd =
    newlineIndex > 0 && (safeEnd - newlineIndex <= 8192 || newlineIndex >= Math.floor(safeEnd * 0.5))
      ? newlineIndex
      : safeEnd;

  return buf.subarray(0, cutEnd).toString("utf8");
}

// 在不切断多字节 UTF-8 字符的前提下，优先沿行首边界保留尾部最新 maxBytes 字节
function truncateUtf8TailAtLineBoundary(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;

  let safeStart = buf.length - maxBytes;
  while (safeStart < buf.length && isUtf8ContinuationByte(buf[safeStart]!)) {
    safeStart += 1;
  }
  if (safeStart >= buf.length) return "";

  const searchLimit = Math.min(buf.length, safeStart + 4096);
  for (let i = safeStart; i < searchLimit; i += 1) {
    if (buf[i] === 0x0a && i + 1 < buf.length) {
      safeStart = i + 1;
      break;
    }
  }

  return buf.subarray(safeStart).toString("utf8");
}

function offloadOversizedUserText(
  rawText: string,
  fencedText: string,
  budgetBytes: number,
  offloadDir: string | undefined,
): string {
  const fencedBytes = Buffer.byteLength(fencedText, "utf8");
  if (fencedBytes <= budgetBytes) {
    return fencedText;
  }
  const savedPath = offloadAttachmentToDisk({
    data: Buffer.from(rawText, "utf8"),
    mediaType: "text/plain",
    filename: "user-input.txt",
    offloadDir,
  });
  const suffix = `\n\n[Full user input saved to ${savedPath}; read it with read_file]`;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const fenceOverheadBytes = Math.max(0, fencedBytes - Buffer.byteLength(rawText, "utf8"));
  if (budgetBytes <= suffixBytes + fenceOverheadBytes) {
    return suffix.trimStart();
  }
  const headRaw = truncateUtf8HeadAtLineBoundary(
    rawText,
    budgetBytes - suffixBytes - fenceOverheadBytes,
  );
  const headDisplay = fenceOverheadBytes > 0 ? fenceSlashLeadingText(headRaw) : headRaw;
  return `${headDisplay}${suffix}`;
}

function estimateJsonFrameBytes(blocks: readonly ContentBlock[]): number {
  return Buffer.byteLength(JSON.stringify(blocks), "utf8");
}

// 打包单轮 ACP 请求帧，执行可选斜杠围栏、用户提问前置、160KB UTF-8 文本预算与 3MiB 整帧图片/音频自动落盘保护
export function packAgyPromptFrame(params: PackAgyPromptFrameParams): ContentBlock[] {
  const textBudgetBytes = params.textBudgetBytes ?? ACP_TEXT_BUDGET_BYTES;
  const frameBudgetBytes = params.frameBudgetBytes ?? ACP_FRAME_BUDGET_BYTES;
  const shouldFenceSlash = params.fenceSlashCommands !== false;
  const systemUpdate = params.systemUpdateText?.trim() ?? "";

  const preparedBlocks: ContentBlock[] = [];
  let remainingUserTextBudget = textBudgetBytes;
  if (systemUpdate) {
    const sysText = offloadOversizedUserText(
      systemUpdate,
      systemUpdate,
      remainingUserTextBudget,
      params.offloadDir,
    );
    remainingUserTextBudget = Math.max(
      0,
      remainingUserTextBudget - Buffer.byteLength(sysText, "utf8"),
    );
    preparedBlocks.push({ type: "text", text: sysText });
  }

  for (const block of params.userBlocks) {
    if (block.type !== "text") {
      preparedBlocks.push(block);
      continue;
    }
    const rawText = block.text;
    const fenced = shouldFenceSlash ? fenceSlashLeadingText(rawText) : rawText;
    const bounded = offloadOversizedUserText(
      rawText,
      fenced,
      remainingUserTextBudget,
      params.offloadDir,
    );
    remainingUserTextBudget = Math.max(
      0,
      remainingUserTextBudget - Buffer.byteLength(bounded, "utf8"),
    );
    preparedBlocks.push({ ...block, text: bounded });
  }

  let orderedBlocks: ContentBlock[];
  if (params.contextResource && params.contextResource.text.length > 0) {
    const mediaBlocks = preparedBlocks.filter((b) => b.type !== "text");
    const textBlocks = preparedBlocks.filter((b) => b.type === "text");
    const usedTextBytes = textBlocks.reduce(
      (sum, b) => sum + (b.type === "text" ? Buffer.byteLength(b.text, "utf8") : 0),
      0,
    );
    const availableContextBytes = Math.max(0, textBudgetBytes - usedTextBytes);

    let resourceText = params.contextResource.text;
    if (Buffer.byteLength(resourceText, "utf8") > availableContextBytes) {
      const markerBytes = Buffer.byteLength(CONTEXT_TRUNCATION_MARKER, "utf8");
      if (availableContextBytes > markerBytes) {
        const tail = truncateUtf8TailAtLineBoundary(
          resourceText,
          availableContextBytes - markerBytes,
        );
        resourceText = `${CONTEXT_TRUNCATION_MARKER}${tail}`;
      } else {
        resourceText = truncateUtf8HeadAtLineBoundary(
          CONTEXT_TRUNCATION_MARKER.trim(),
          availableContextBytes,
        );
      }
    }

    // 将媒体与用户请求文本前置、大型历史 resource 后置，避免 AGY 在大上下文块后静默吞掉末尾用户提问
    orderedBlocks = [
      ...mediaBlocks,
      ...textBlocks,
      ...(resourceText
        ? [
            {
              type: "resource" as const,
              resource: {
                uri: params.contextResource.uri,
                mimeType: "text/markdown",
                text: resourceText,
              },
            },
          ]
        : []),
    ];
  } else {
    orderedBlocks = preparedBlocks;
  }

  if (estimateJsonFrameBytes(orderedBlocks) > frameBudgetBytes) {
    for (let i = 0; i < orderedBlocks.length; i += 1) {
      const candidate = orderedBlocks[i]!;
      if (candidate.type !== "image" && candidate.type !== "audio") continue;

      const rawBytes = new Uint8Array(Buffer.from(candidate.data, "base64"));
      const savedPath = offloadAttachmentToDisk({
        data: rawBytes,
        mediaType: candidate.mimeType,
        offloadDir: params.offloadDir,
      });
      const mediaLabel = candidate.type === "audio" ? "audio" : "image";
      orderedBlocks[i] = {
        type: "text",
        text: `[Attached ${mediaLabel} saved to ${savedPath}; inspect it with read_file]`,
      };

      if (estimateJsonFrameBytes(orderedBlocks) <= frameBudgetBytes) {
        break;
      }
    }
  }

  return orderedBlocks;
}
