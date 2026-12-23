import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import { parseRawInputRecord } from "../fs-private.ts";

const CONTEXT_LINES = 3;
const DEFAULT_MAX_DIFF_LINES = 120;
const MAX_MYERS_EDIT_DISTANCE = 1_500;
const MAX_TRACKED_FILE_BYTES = 2 * 1024 * 1024;

const NATIVE_FILE_EDIT_TOOLS = new Set([
  "edit_file",
  "write_file",
  "create_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

export function isNativeFileEditTool(toolName: string): boolean {
  return NATIVE_FILE_EDIT_TOOLS.has(toolName);
}

interface DiffOp {
  type: "context" | "add" | "del";
  line: string;
}

function splitLines(text: string | undefined): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.endsWith("\n")) {
    return normalized.slice(0, -1).split("\n");
  }
  return normalized.split("\n");
}

function trimCommonPrefixSuffix(
  oldLines: readonly string[],
  newLines: readonly string[],
): {
  prefixLen: number;
  suffixLen: number;
  midOld: string[];
  midNew: string[];
} {
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldLines[oldLines.length - 1 - suffixLen] ===
      newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  return {
    prefixLen,
    suffixLen,
    midOld: oldLines.slice(prefixLen, oldLines.length - suffixLen),
    midNew: newLines.slice(prefixLen, newLines.length - suffixLen),
  };
}

// 使用带最大编辑距离保护的 Myers 算法计算中间变更窗口，兼顾精确最小变更集与大文件 O(N) 不阻塞事件循环
function computeWindowDiffOps(a: readonly string[], b: readonly string[]): DiffOp[] {
  const m = a.length;
  const n = b.length;
  if (m === 0 && n === 0) return [];
  if (m === 0) return b.map((line) => ({ type: "add", line }));
  if (n === 0) return a.map((line) => ({ type: "del", line }));

  const limit = Math.min(m + n, MAX_MYERS_EDIT_DISTANCE);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < m && y < n && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= m && y >= n) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    return [
      ...a.map((line): DiffOp => ({ type: "del", line })),
      ...b.map((line): DiffOp => ({ type: "add", line })),
    ];
  }

  const reversedOps: DiffOp[] = [];
  let x = m;
  let y = n;
  for (let d = foundD; d > 0; d--) {
    const prevV = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (
      k === -d ||
      (k !== d && prevV[offset + k - 1]! < prevV[offset + k + 1]!)
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevV[offset + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x--;
      y--;
      reversedOps.push({ type: "context", line: a[x]! });
    }
    if (x === prevX) {
      y--;
      reversedOps.push({ type: "add", line: b[y]! });
    } else {
      x--;
      reversedOps.push({ type: "del", line: a[x]! });
    }
  }

  while (x > 0 && y > 0) {
    x--;
    y--;
    reversedOps.push({ type: "context", line: a[x]! });
  }

  reversedOps.reverse();
  return reversedOps;
}

interface IndexedDiffOp extends DiffOp {
  oldLine: number;
  newLine: number;
}

function renderUnifiedHunks(
  ops: readonly IndexedDiffOp[],
  totalOldLines: number,
  totalNewLines: number,
): string[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== "context") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) return [];

  const groups: Array<{ start: number; end: number }> = [];
  let groupStart = Math.max(0, changeIndices[0]! - CONTEXT_LINES);
  let groupEnd = Math.min(ops.length - 1, changeIndices[0]! + CONTEXT_LINES);

  for (let c = 1; c < changeIndices.length; c++) {
    const idx = changeIndices[c]!;
    const nextStart = Math.max(0, idx - CONTEXT_LINES);
    const nextEnd = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    if (nextStart <= groupEnd + 1) {
      groupEnd = nextEnd;
    } else {
      groups.push({ start: groupStart, end: groupEnd });
      groupStart = nextStart;
      groupEnd = nextEnd;
    }
  }
  groups.push({ start: groupStart, end: groupEnd });

  const rendered: string[] = [];
  for (const group of groups) {
    const slice = ops.slice(group.start, group.end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld = 0;
    let firstNew = 0;

    for (const op of slice) {
      if (op.type !== "add") {
        if (oldCount === 0) firstOld = op.oldLine;
        oldCount++;
      }
      if (op.type !== "del") {
        if (newCount === 0) firstNew = op.newLine;
        newCount++;
      }
    }

    const oldStart =
      oldCount === 0 ? (totalOldLines === 0 ? 0 : slice[0]!.oldLine - 1) : firstOld;
    const newStart =
      newCount === 0 ? (totalNewLines === 0 ? 0 : slice[0]!.newLine - 1) : firstNew;

    rendered.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
      rendered.push(`${prefix}${op.line}`);
    }
  }

  return rendered;
}

export interface FormatUnifiedFileDiffParams {
  path: string;
  oldText?: string;
  newText: string;
  maxLines?: number;
}

export function formatUnifiedFileDiff(params: FormatUnifiedFileDiffParams): string {
  const displayPath = params.path.trim() || "(file)";
  const headerPath = displayPath.startsWith("/") ? displayPath.slice(1) : displayPath;
  const maxLines =
    typeof params.maxLines === "number" && params.maxLines > 0
      ? Math.floor(params.maxLines)
      : DEFAULT_MAX_DIFF_LINES;

  const oldLines = splitLines(params.oldText);
  const newLines = splitLines(params.newText);

  const { prefixLen, suffixLen, midOld, midNew } = trimCommonPrefixSuffix(
    oldLines,
    newLines,
  );
  const midOps = computeWindowDiffOps(midOld, midNew);

  // 仅拼接窗口前后的 3 行公共上下文，避免超大文件将成千上万未改动行装入中间数组
  const preContextStart = Math.max(0, prefixLen - CONTEXT_LINES);
  const preContext = oldLines.slice(preContextStart, prefixLen);
  const postContextStart = oldLines.length - suffixLen;
  const postContext = oldLines.slice(
    postContextStart,
    Math.min(oldLines.length, postContextStart + CONTEXT_LINES),
  );

  const combinedOps: DiffOp[] = [
    ...preContext.map((line): DiffOp => ({ type: "context", line })),
    ...midOps,
    ...postContext.map((line): DiffOp => ({ type: "context", line })),
  ];

  let oldLine = preContextStart + 1;
  let newLine = preContextStart + 1;
  const indexedOps: IndexedDiffOp[] = [];
  for (const op of combinedOps) {
    indexedOps.push({ ...op, oldLine, newLine });
    if (op.type !== "add") oldLine++;
    if (op.type !== "del") newLine++;
  }

  const hunkLines = renderUnifiedHunks(indexedOps, oldLines.length, newLines.length);
  const visibleBody =
    hunkLines.length > maxLines
      ? [
          ...hunkLines.slice(0, maxLines),
          `... (${hunkLines.length - maxLines} more diff lines)`,
        ]
      : hunkLines;

  const lines = [
    "```diff",
    `--- a/${headerPath}`,
    `+++ b/${headerPath}`,
    ...visibleBody,
    "```",
  ];
  return lines.join("\n");
}

export function extractTargetFilePath(rawInput: unknown): string | undefined {
  const record = parseRawInputRecord(rawInput);
  if (!record) return undefined;

  const candidateKeys = [
    "Path",
    "TargetFile",
    "path",
    "filePath",
    "file_path",
    "target_file",
  ] as const;

  for (const key of candidateKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function isBinaryText(text: string): boolean {
  return text.includes("\0");
}

function readSafeTextFile(absPath: string): string | undefined {
  try {
    if (!existsSync(absPath)) return undefined;
    const stats = statSync(absPath);
    if (!stats.isFile() || stats.size > MAX_TRACKED_FILE_BYTES) return undefined;
    return readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
}

interface BaselineEntry {
  content: string | undefined;
}

// 跟踪单回合内 AGY 原生文件修改工具的编辑前后磁盘快照，在 ACP 未附带内联 diff 时无阻塞补齐增量 Diff
export class TurnDiffTracker {
  private readonly cwd: string;
  private readonly baselines = new Map<string, BaselineEntry>();

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  captureBeforeEdit(rawInput: unknown): void {
    const resolved = this.resolveTarget(rawInput);
    if (!resolved || this.baselines.has(resolved.absPath)) return;

    const currentDisk = readSafeTextFile(resolved.absPath);
    this.baselines.set(resolved.absPath, {
      content: currentDisk,
    });
  }

  syncAfterInlineDiff(rawInput: unknown, knownNewText?: string): void {
    const resolved = this.resolveTarget(rawInput);
    if (!resolved) return;

    const nextText = knownNewText ?? readSafeTextFile(resolved.absPath);
    if (nextText === undefined || isBinaryText(nextText)) return;

    this.baselines.set(resolved.absPath, {
      content: nextText,
    });
  }

  resolveFallbackDiff(toolName: string, rawInput: unknown): string | undefined {
    if (!isNativeFileEditTool(toolName)) return undefined;

    const resolved = this.resolveTarget(rawInput);
    if (!resolved) return undefined;

    const newContent = readSafeTextFile(resolved.absPath);
    if (newContent === undefined || isBinaryText(newContent)) {
      return undefined;
    }

    const existing = this.baselines.get(resolved.absPath);
    // 无论本次是否有可见差异，都将当前磁盘内容存为同一回合后续二次编辑的新基线
    this.baselines.set(resolved.absPath, {
      content: newContent,
    });

    if (!existing) {
      return undefined;
    }

    const baselineContent = existing.content;
    if (baselineContent !== undefined && isBinaryText(baselineContent)) {
      return undefined;
    }

    if ((baselineContent ?? "") === newContent) {
      return undefined;
    }

    return formatUnifiedFileDiff({
      path: resolved.displayPath,
      oldText: baselineContent,
      newText: newContent,
    });
  }

  private resolveTarget(
    rawInput: unknown,
  ): { absPath: string; displayPath: string } | undefined {
    const rawPath = extractTargetFilePath(rawInput);
    if (!rawPath) return undefined;

    const absPath = isAbsolute(rawPath)
      ? normalize(rawPath)
      : resolve(this.cwd, rawPath);
    const rel = relative(this.cwd, absPath).replace(/\\/g, "/");
    const displayPath =
      rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : rawPath;
    return { absPath, displayPath };
  }
}
