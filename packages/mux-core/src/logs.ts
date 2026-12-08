import { constants } from "node:fs"
import { lstat, open } from "node:fs/promises"

export const MAX_LOG_TAIL_BYTES = 64 * 1024
export const PANE_LOG_LABEL = "pane 输出，不含调用方重定向到文件的内容"

/** 每次重新打开路径以支持轮转；非普通文件（包括符号链接）不读取。 */
export async function readLogTail(path: string, lines = 100): Promise<string> {
  if (!Number.isSafeInteger(lines) || lines < 0) throw new RangeError("lines must be a non-negative integer")
  if (lines === 0) return ""
  if (!(await lstat(path)).isFile()) throw new Error("Not a regular log file")
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new Error("Not a regular log file")
    const start = Math.max(0, stat.size - MAX_LOG_TAIL_BYTES)
    const buffer = Buffer.alloc(Math.min(stat.size, MAX_LOG_TAIL_BYTES))
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
    let text = buffer.subarray(0, bytesRead).toString("utf8")
    // 不返回从字节窗口中间开始的残缺行或 UTF-8 字符。
    if (start > 0) text = text.includes("\n") ? text.slice(text.indexOf("\n") + 1) : ""
    return text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n").slice(-lines).join("\n")
  } finally {
    await file.close()
  }
}
