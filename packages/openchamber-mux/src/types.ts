import type {
  CleanHistoryOptions,
  CleanHistoryResult,
  HistoryOptions,
  ManagedTask,
  MuxBackend,
  ServiceAction,
  TaskRole,
  TaskStatus,
  TaskLogSource,
} from "@misakacloud/opencode-mux-core"

export interface TaskView extends ManagedTask {
  attachCommand: string
}

export interface MuxPaneView {
  paneId: string
  cwd: string
  command: string
  dead: boolean
  task?: TaskView
  cleanable: boolean
}

export interface MuxSessionView {
  name: string
  panes: MuxPaneView[]
}

export interface HealthResponse {
  ok: true
  backend: MuxBackend | null
  stateDir: string
  cwd: string
  version: string
  capabilities: { residentShell: boolean }
}

export interface TasksResponse {
  tasks: TaskView[]
  backend: MuxBackend | null
}

export interface RunBuildBody {
  name: string
  command: string
  cwd: string
  logPath?: string
  wait?: boolean
  timeoutMs?: number
  tailLines?: number
}

export interface RunBuildHttpResponse {
  ok: boolean
  task: TaskView
  tail: string
  timedOut: boolean
}

export interface ServiceActionBody {
  action: ServiceAction
  name: string
  cwd: string
  logPath?: string
  command?: string
  restartIfRunning?: boolean
  force?: boolean
  timeoutMs?: number
}

export interface ServiceActionHttpResponse {
  ok: boolean
  task?: TaskView
  timedOut?: boolean
}

export interface RestartTaskBody {
  command?: string
}

export interface StopTaskBody {
  force?: boolean
  timeoutMs?: number
}

export interface LogsResponse {
  id: string
  status: TaskStatus
  exitCode?: number
  tail: string
  attachCommand: string
  sources: TaskLogSource[]
}

export interface InputBody {
  input: string
  enter?: boolean
}

export interface PruneBody {
  cwd?: string
  sessionId?: string
  role?: TaskRole
}

export interface PruneResponse {
  pruned: ManagedTask[]
}

export interface HistoryPreviewBody extends HistoryOptions {}

export interface HistoryPreviewResponse {
  tasks: ManagedTask[]
}

export interface HistoryCleanBody extends CleanHistoryOptions {}

export interface HistoryCleanResponse extends CleanHistoryResult {}

export interface SessionCloseBody {
  cwd: string
}

export interface SessionCloseResponse {
  ok: true
  removed: number
  sessionName: string
}

export interface ErrorResponse {
  error: string
}
