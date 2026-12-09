export type AgyStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface AgyStepItem {
  title: string;
  status: AgyStepStatus;
}

export interface AgyStepCounts {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
}

export interface AgyStepRevision {
  updatedAt: number;
  callId?: string;
  steps: AgyStepItem[];
  summary: string;
}

export interface AgySessionStepsRecord {
  sessionId: string;
  directory?: string;
  modelId?: string;
  accountId?: string;
  updatedAt: number;
  steps: AgyStepItem[];
  summary: string;
  counts: AgyStepCounts;
  history: AgyStepRevision[];
}

export interface AgyStepsStateFile {
  version: 1;
  sessions: Record<string, AgySessionStepsRecord>;
}
