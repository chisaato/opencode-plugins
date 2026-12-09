export interface TrackedSessionRecord {
  id: string;
  parentID?: string;
  directory?: string;
  isChild: boolean;
  depth: number;
  hydrated: boolean;
}

export interface SessionInfoInput {
  id: string;
  parentID?: string;
  directory?: string;
  metadata?: Record<string, unknown>;
}

const DEFAULT_MAX_SESSIONS = 1000;

function readBridgeDepth(metadata: Record<string, unknown> | undefined): number | undefined {
  if (!metadata) return undefined;
  const raw = metadata.agyBridgeDepth;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return undefined;
}

export class SessionTracker {
  private readonly sessions = new Map<string, TrackedSessionRecord>();
  private readonly maxSessions: number;

  constructor(maxSessions = DEFAULT_MAX_SESSIONS) {
    this.maxSessions = Math.max(10, Math.trunc(maxSessions));
  }

  has(sessionID: string): boolean {
    return this.sessions.has(sessionID);
  }

  needsHydration(sessionID: string): boolean {
    return !(this.sessions.get(sessionID)?.hydrated ?? false);
  }

  recordSessionInfo(info: SessionInfoInput): TrackedSessionRecord {
    const existing = this.sessions.get(info.id);
    const parentID = info.parentID ?? existing?.parentID;
    const directory = info.directory?.trim() || existing?.directory;
    const metaDepth = readBridgeDepth(info.metadata);
    const parentDepth = parentID ? (this.sessions.get(parentID)?.depth ?? 0) : 0;
    const computedDepth = metaDepth ?? (parentID ? parentDepth + 1 : 0);
    const depth = Math.max(existing?.depth ?? 0, computedDepth);
    const isChild = Boolean(parentID || existing?.isChild || (metaDepth !== undefined && metaDepth > 0));

    const record: TrackedSessionRecord = {
      id: info.id,
      ...(parentID ? { parentID } : {}),
      ...(directory ? { directory } : {}),
      isChild,
      depth,
      hydrated: true,
    };
    this.setBounded(info.id, record);
    return record;
  }

  recordMoved(sessionID: string, directory: string): TrackedSessionRecord {
    const existing = this.sessions.get(sessionID);
    const trimmed = directory.trim();
    const record: TrackedSessionRecord = {
      id: sessionID,
      ...(existing?.parentID ? { parentID: existing.parentID } : {}),
      ...(trimmed ? { directory: trimmed } : existing?.directory ? { directory: existing.directory } : {}),
      isChild: existing?.isChild ?? false,
      depth: existing?.depth ?? 0,
      hydrated: existing?.hydrated ?? false,
    };
    this.setBounded(sessionID, record);
    return record;
  }

  recordBridgeChild(
    childSessionID: string,
    parentSessionID: string | undefined,
    depth: number,
    directory?: string,
  ): TrackedSessionRecord {
    const existing = this.sessions.get(childSessionID);
    const trimmedDir = directory?.trim() || existing?.directory;
    const resolvedDepth = Math.max(existing?.depth ?? 0, depth);
    const record: TrackedSessionRecord = {
      id: childSessionID,
      ...(parentSessionID ?? existing?.parentID
        ? { parentID: parentSessionID ?? existing?.parentID }
        : {}),
      ...(trimmedDir ? { directory: trimmedDir } : {}),
      isChild: true,
      depth: resolvedDepth,
      hydrated: true,
    };
    this.setBounded(childSessionID, record);
    return record;
  }

  deleteSession(sessionID: string): void {
    this.sessions.delete(sessionID);
  }

  getDirectory(sessionID?: string): string | undefined {
    if (!sessionID) return undefined;
    return this.sessions.get(sessionID)?.directory;
  }

  isChildSession(sessionID?: string): boolean {
    if (!sessionID) return false;
    return this.sessions.get(sessionID)?.isChild ?? false;
  }

  getDepth(sessionID?: string): number {
    if (!sessionID) return 0;
    return this.sessions.get(sessionID)?.depth ?? 0;
  }

  private setBounded(sessionID: string, record: TrackedSessionRecord): void {
    if (this.sessions.has(sessionID)) {
      this.sessions.delete(sessionID);
    } else if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey) this.sessions.delete(oldestKey);
    }
    this.sessions.set(sessionID, record);
  }
}
