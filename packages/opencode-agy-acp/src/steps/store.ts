import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { computeStepCounts, formatStepSummary, normalizeStepStatus } from "./format.ts";
import type {
  AgySessionStepsRecord,
  AgyStepItem,
  AgyStepRevision,
} from "./types.ts";

const DEFAULT_MAX_SESSIONS = 100;
const DEFAULT_MAX_HISTORY = 30;
const DEFAULT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STEPS_DIR_NAME = "steps";
const LEGACY_STEPS_FILE_NAME = "steps.json";

export interface AgyStepsStoreOptions {
  resolveStateDir: () => string;
  maxSessions?: number;
  maxHistory?: number;
  maxAgeMs?: number;
}

export interface RecordStepsUpdateInput {
  sessionId: string;
  directory?: string;
  modelId?: string;
  accountId?: string;
  callId?: string;
  steps: AgyStepItem[];
  updatedAt?: number;
}

function sessionFileName(sessionId: string): string {
  if (
    /^[A-Za-z0-9._-]{1,120}$/.test(sessionId) &&
    sessionId !== "." &&
    sessionId !== ".." &&
    !sessionId.endsWith(".json") &&
    !sessionId.startsWith(".")
  ) {
    return `${sessionId}.json`;
  }
  const digest = createHash("sha256").update(sessionId).digest("hex").slice(0, 32);
  return `enc_${digest}.json`;
}

function cloneSteps(steps: readonly AgyStepItem[]): AgyStepItem[] {
  return steps.map((step) => ({
    title: step.title.trim(),
    status: normalizeStepStatus(step.status),
  }));
}

function stepsEqual(a: readonly AgyStepItem[], b: readonly AgyStepItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.title !== b[i]!.title || a[i]!.status !== b[i]!.status) {
      return false;
    }
  }
  return true;
}

function sanitizeRevision(raw: unknown): AgyStepRevision | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as {
    updatedAt?: unknown;
    callId?: unknown;
    steps?: unknown;
    summary?: unknown;
  };
  if (!Array.isArray(obj.steps)) return null;
  const steps: AgyStepItem[] = [];
  for (const entry of obj.steps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const title = typeof (entry as { title?: unknown }).title === "string"
      ? (entry as { title: string }).title.trim()
      : "";
    if (!title) continue;
    steps.push({
      title,
      status: normalizeStepStatus((entry as { status?: unknown }).status),
    });
  }
  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  const callId = typeof obj.callId === "string" && obj.callId ? obj.callId : undefined;
  const summary =
    typeof obj.summary === "string" && obj.summary.trim()
      ? obj.summary.trim()
      : formatStepSummary(steps);

  return {
    updatedAt,
    ...(callId ? { callId } : {}),
    steps,
    summary,
  };
}

function sanitizeRecord(sessionId: string, raw: unknown): AgySessionStepsRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as {
    directory?: unknown;
    modelId?: unknown;
    accountId?: unknown;
    updatedAt?: unknown;
    steps?: unknown;
    history?: unknown;
  };
  if (!Array.isArray(obj.steps)) return null;

  const steps: AgyStepItem[] = [];
  for (const entry of obj.steps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const title = typeof (entry as { title?: unknown }).title === "string"
      ? (entry as { title: string }).title.trim()
      : "";
    if (!title) continue;
    steps.push({
      title,
      status: normalizeStepStatus((entry as { status?: unknown }).status),
    });
  }

  const updatedAt =
    typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0;
  const summary = formatStepSummary(steps);
  const counts = computeStepCounts(steps);
  const history: AgyStepRevision[] = [];
  if (Array.isArray(obj.history)) {
    for (const rev of obj.history) {
      const parsed = sanitizeRevision(rev);
      if (parsed) history.push(parsed);
    }
  }
  if (history.length === 0 && steps.length > 0) {
    history.push({ updatedAt, steps: cloneSteps(steps), summary });
  }

  const directory =
    typeof obj.directory === "string" && obj.directory.trim() ? obj.directory.trim() : undefined;
  const modelId =
    typeof obj.modelId === "string" && obj.modelId.trim() ? obj.modelId.trim() : undefined;
  const accountId =
    typeof obj.accountId === "string" && obj.accountId.trim() ? obj.accountId.trim() : undefined;

  return {
    sessionId,
    ...(directory ? { directory } : {}),
    ...(modelId ? { modelId } : {}),
    ...(accountId ? { accountId } : {}),
    updatedAt,
    steps,
    summary,
    counts,
    history,
  };
}

export class AgyStepsStore {
  private readonly resolveStateDir: () => string;
  private readonly maxSessions: number;
  private readonly maxHistory: number;
  private readonly maxAgeMs: number;

  constructor(options: AgyStepsStoreOptions) {
    this.resolveStateDir = options.resolveStateDir;
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxHistory = Math.max(1, options.maxHistory ?? DEFAULT_MAX_HISTORY);
    this.maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  }

  get stepsDir(): string {
    return path.join(this.resolveStateDir(), STEPS_DIR_NAME);
  }

  get stateFilePath(): string {
    return this.stepsDir;
  }

  sessionFilePath(sessionId: string): string {
    return path.join(this.stepsDir, sessionFileName(sessionId));
  }

  private legacyFilePath(): string {
    return path.join(this.resolveStateDir(), LEGACY_STEPS_FILE_NAME);
  }

  private migrateLegacyFileIfNeeded(): void {
    const legacyPath = this.legacyFilePath();
    if (!existsSync(legacyPath)) return;

    let raw: string;
    try {
      raw = readFileSync(legacyPath, "utf8");
    } catch {
      return;
    }

    try {
      const parsed = JSON.parse(raw) as { sessions?: unknown };
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawSessions = parsed.sessions;
        if (rawSessions && typeof rawSessions === "object" && !Array.isArray(rawSessions)) {
          for (const [rawId, entry] of Object.entries(rawSessions as Record<string, unknown>)) {
            const sessionId = rawId.trim();
            if (!sessionId) continue;
            const sanitized = sanitizeRecord(sessionId, entry);
            if (!sanitized) continue;
            const targetPath = this.sessionFilePath(sessionId);
            if (!existsSync(targetPath)) {
              this.writeSessionFile(sessionId, sanitized);
            }
          }
        }
      }
    } catch {
      // Corrupt legacy file; remove so it does not retry every operation
    }

    try {
      rmSync(legacyPath, { force: true });
    } catch {
      // ignore cleanup error
    }
  }

  private readSessionFile(filePath: string): AgySessionStepsRecord | null {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }

    const rawSessionId = (parsed as { sessionId?: unknown }).sessionId;
    if (typeof rawSessionId !== "string" || !rawSessionId.trim()) {
      return null;
    }

    return sanitizeRecord(rawSessionId.trim(), parsed);
  }

  private writeSessionFile(sessionId: string, record: AgySessionStepsRecord): void {
    const targetPath = this.sessionFilePath(sessionId);
    const dir = path.dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const fileName = path.basename(targetPath);
    const tmpPath = path.join(
      dir,
      `.${fileName}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    );
    try {
      writeFileSync(tmpPath, JSON.stringify(record, null, 2), "utf8");
      renameSync(tmpPath, targetPath);
    } catch (err) {
      rmSync(tmpPath, { force: true });
      throw err;
    }
  }

  private listSessionFileNames(): string[] {
    try {
      return readdirSync(this.stepsDir).filter(
        (name) => !name.startsWith(".") && name.endsWith(".json"),
      );
    } catch {
      return [];
    }
  }

  recordUpdate(input: RecordStepsUpdateInput): AgySessionStepsRecord {
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      throw new Error("sessionId is required");
    }
    this.migrateLegacyFileIfNeeded();

    const steps = cloneSteps(input.steps).filter((step) => step.title.length > 0);
    const updatedAt = input.updatedAt ?? Date.now();
    const summary = formatStepSummary(steps);
    const counts = computeStepCounts(steps);

    const existingRaw = this.readSessionFile(this.sessionFilePath(sessionId));
    const existing = existingRaw?.sessionId === sessionId ? existingRaw : null;
    const history = existing ? [...existing.history] : [];
    const latest = history[history.length - 1];
    if (!latest || !stepsEqual(latest.steps, steps)) {
      history.push({
        updatedAt,
        ...(input.callId ? { callId: input.callId } : {}),
        steps: cloneSteps(steps),
        summary,
      });
      if (history.length > this.maxHistory) {
        history.splice(0, history.length - this.maxHistory);
      }
    }

    const directory = input.directory?.trim() || existing?.directory;
    const modelId = input.modelId?.trim() || existing?.modelId;
    const accountId = input.accountId?.trim() || existing?.accountId;

    const record: AgySessionStepsRecord = {
      sessionId,
      ...(directory ? { directory } : {}),
      ...(modelId ? { modelId } : {}),
      ...(accountId ? { accountId } : {}),
      updatedAt,
      steps,
      summary,
      counts,
      history,
    };

    this.writeSessionFile(sessionId, record);
    this.prune(updatedAt, sessionId);
    return record;
  }

  listSessions(): AgySessionStepsRecord[] {
    this.migrateLegacyFileIfNeeded();
    const sessions: AgySessionStepsRecord[] = [];
    for (const file of this.listSessionFileNames()) {
      const record = this.readSessionFile(path.join(this.stepsDir, file));
      if (record) sessions.push(record);
    }
    return sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSession(sessionId: string): AgySessionStepsRecord | null {
    const trimmed = sessionId.trim();
    if (!trimmed) return null;
    this.migrateLegacyFileIfNeeded();
    const record = this.readSessionFile(this.sessionFilePath(trimmed));
    if (!record || record.sessionId !== trimmed) return null;
    return record;
  }

  deleteSession(sessionId: string): boolean {
    const trimmed = sessionId.trim();
    if (!trimmed) return false;
    this.migrateLegacyFileIfNeeded();
    const targetPath = this.sessionFilePath(trimmed);
    if (!existsSync(targetPath)) {
      return false;
    }
    rmSync(targetPath, { force: true });
    return true;
  }

  clearAll(): void {
    this.migrateLegacyFileIfNeeded();
    for (const file of this.listSessionFileNames()) {
      rmSync(path.join(this.stepsDir, file), { force: true });
    }
    rmSync(this.legacyFilePath(), { force: true });
  }

  prune(now = Date.now(), protectSessionId?: string): number {
    this.migrateLegacyFileIfNeeded();
    const protectedFile = protectSessionId ? sessionFileName(protectSessionId) : undefined;
    const dir = this.stepsDir;
    const kept: Array<{ filePath: string; record: AgySessionStepsRecord }> = [];
    let deleted = 0;

    for (const file of this.listSessionFileNames()) {
      const filePath = path.join(dir, file);
      const record = this.readSessionFile(filePath);
      if (!record) {
        if (file !== protectedFile) {
          rmSync(filePath, { force: true });
          deleted += 1;
        }
        continue;
      }
      if (
        this.maxAgeMs > 0 &&
        record.sessionId !== protectSessionId &&
        now - record.updatedAt > this.maxAgeMs
      ) {
        rmSync(filePath, { force: true });
        deleted += 1;
        continue;
      }
      kept.push({ filePath, record });
    }

    if (kept.length > this.maxSessions) {
      kept.sort((a, b) => a.record.updatedAt - b.record.updatedAt);
      let remaining = kept.length;
      for (const item of kept) {
        if (remaining <= this.maxSessions) break;
        if (item.record.sessionId === protectSessionId) continue;
        rmSync(item.filePath, { force: true });
        deleted += 1;
        remaining -= 1;
      }
    }

    return deleted;
  }
}
