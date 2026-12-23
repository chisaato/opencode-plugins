export type Backend = "auto" | "responses" | "cli"

export interface Options {
  readonly backend: Backend
  readonly model?: string
  readonly codexPath?: string
  readonly timeoutMs: number
  readonly name: string
}

const DEFAULT_TIMEOUT_MS = 60_000

export function readOptions(raw: unknown): Options {
  const value = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {}
  const backend =
    value.backend === "responses" || value.backend === "cli" || value.backend === "auto"
      ? value.backend
      : "auto"
  return {
    backend,
    ...(typeof value.model === "string" && value.model.trim() ? { model: value.model.trim() } : {}),
    ...(typeof value.codexPath === "string" && value.codexPath.trim()
      ? { codexPath: value.codexPath.trim() }
      : {}),
    timeoutMs:
      typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs) && value.timeoutMs > 0
        ? value.timeoutMs
        : DEFAULT_TIMEOUT_MS,
    name: typeof value.name === "string" && value.name.trim() ? value.name.trim() : "Codex",
  }
}
