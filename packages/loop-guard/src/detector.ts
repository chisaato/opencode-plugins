import { createHash } from 'node:crypto'

type Decision = 'allow' | 'block' | 'force'

const WINDOW = 24

function isTool(tool: string, name: string): boolean {
  return tool === name || tool.endsWith(`.${name}`)
}

export function isCompress(tool: string): boolean {
  return isTool(tool, 'compress') || tool === 'mcp__bili__compress'
}

export function compressionStopReason(text: string): string | undefined {
  if (/^\s*\[Compression refused:/i.test(text)) return 'billion-context 已拒绝压缩'
  if (!/^\s*\[Compression FAILED\b/i.test(text)) return
  const streak = text.match(/\[COMPRESS CIRCUIT BREAKER:\s*(\d+) consecutive compress failures\b/i)
  if (streak && Number(streak[1]) >= 3) return `billion-context 已连续压缩失败 ${streak[1]} 次`
}

function normalizeReplayNoise(text: string): string {
  return text
    .replace(
      /^(#{1,6}[ \t]+[^\n]+?)[ \t]+\d+[ \t]*[（(]\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?[）)][ \t]*$/gm,
      '$1 <number> (<time>)',
    )
    .replace(
      /^(time|timestamp)\s*[:=]\s*\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:\d{2})?\s*$/gmi,
      '$1<time>',
    )
    .replace(
      /^((?:seq(?:uence)?|iteration|attempt|round|序号)\s*[:：=#]\s*)\d+\s*$/gmi,
      '$1<number>',
    )
}

function normalizeShell(command: string): string {
  // Only normalize replay metadata inside a plain append heredoc followed by done.
  // Keep the destination, delimiter, shell suffix and all other payload data intact.
  const lines = command.split('\n')
  const header = /^cat\s+>>\s*(.+?)\s+<<\s*(['"]?)(\w+)\2\s*$/.exec(lines[0])
  if (!header) return command
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === header[3])
  if (end < 0 || !/^(?:echo|printf)\s+(['"]?)done\1;?$/.test(lines.slice(end + 1).join('\n').trim())) {
    return command
  }
  return [
    lines[0],
    normalizeReplayNoise(lines.slice(1, end).join('\n')),
    ...lines.slice(end),
  ].join('\n')
}

function family(tool: string, input: unknown): string {
  const shell = isTool(tool, 'shell') || isTool(tool, 'bash')
  const encoded = JSON.stringify(input, (key, value: unknown) => {
    if (typeof value === 'string') {
      if (shell && (key === '' || key === 'command' || key === 'cmd')) {
        return normalizeShell(value)
      }
      return value
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
  return tool + ':' + hash(encoded ?? '')
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export class Detector {
  private readonly completed: { key: string; hash: string }[] = []
  private readonly blocked = new Map<string, number>()

  private repetitions(key: string, outputHash?: string): number {
    let expected = outputHash
    let count = 0
    for (let i = this.completed.length - 1; i >= 0; i--) {
      const record = this.completed[i]
      if (record.key !== key) continue
      expected ??= record.hash
      if (record.hash !== expected) break
      count++
    }
    return count
  }

  before(tool: string, input: unknown): Decision {
    if (isCompress(tool)) return 'allow'
    const key = family(tool, input)
    const count = this.repetitions(key) + (this.blocked.get(key) ?? 0)
    if (count < 8) return 'allow'
    this.blocked.set(key, (this.blocked.get(key) ?? 0) + 1)
    return count >= 11 ? 'force' : 'block'
  }

  after(tool: string, input: unknown, output: string): boolean {
    const key = family(tool, input)
    const outputHash = hash(output)
    const count = this.repetitions(key, outputHash) + 1
    this.completed.push({ key, hash: outputHash })
    if (this.completed.length > WINDOW) this.completed.shift()
    this.blocked.delete(key)
    for (const blockedKey of this.blocked.keys()) {
      if (!this.completed.some((record) => record.key === blockedKey)) this.blocked.delete(blockedKey)
    }
    return count === 6
  }
}
