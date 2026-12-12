import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import type { TaskView } from "../src/types"
import { closeSessionRisks, collectCleanTargets, collectEmptySessions, countSession, isEmptyDeadSession } from "../page/sessions"

function makeTask(overrides: Partial<TaskView> & { id: string; name: string }): TaskView {
  return {
    role: "build",
    cwd: "/data/project-a",
    command: "bun test",
    status: "succeeded",
    exitCode: 0,
    source: "ai",
    muxKind: "tmux",
    muxSession: "mux-project-a",
    paneId: "%1",
    restartCount: 0,
    createdAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:01:00.000Z",
    attachCommand: "tmux attach -t mux-project-a",
    ...overrides,
  }
}

const sampleSessions = [
  {
    name: "mux-project-a",
    panes: [
      { paneId: "%1", cwd: "/data/project-a", command: "bash", dead: true, cleanable: true, task: makeTask({ id: "t-ai-ok", name: "typecheck-ai" }) },
      {
        paneId: "%2",
        cwd: "/data/project-a",
        command: "vite",
        dead: false,
        cleanable: false,
        task: makeTask({ id: "t-dev", name: "dev-server", role: "service", command: "bun run dev", runningCommand: "vite", status: "running", exitCode: undefined, source: "openchamber", paneId: "%2" }),
      },
      { paneId: "%3", cwd: "/data/project-a", command: "nvim", dead: false, cleanable: false },
    ],
  },
  {
    name: "mux-project-b",
    panes: [
      {
        paneId: "%9",
        cwd: "/data/project-b",
        command: "zsh",
        dead: false,
        cleanable: true,
        task: makeTask({ id: "t-ai-shell", name: "lint-ai", cwd: "/data/project-b", command: "bun run lint", shell: true, muxSession: "mux-project-b", paneId: "%9" }),
      },
    ],
  },
  {
    name: "human-notes",
    panes: [{ paneId: "%14", cwd: "/home/user/notes", command: "zsh", dead: true, cleanable: false }],
  },
  {
    name: "mixed-dead",
    panes: [
      { paneId: "%15", cwd: "/data/project-c", command: "bun test", dead: true, cleanable: false, task: makeTask({ id: "t-fail", name: "test-fail", status: "failed", exitCode: 1, source: "openchamber", muxSession: "mixed-dead", paneId: "%15" }) },
      { paneId: "%16", cwd: "/data/project-c", command: "bash", dead: true, cleanable: false },
    ],
  },
  {
    name: "zero-panes",
    panes: [],
  },
]

describe("openchamber-mux page logic", () => {
  it("counts managed, unmanaged, resident shell, and cleanable panes", () => {
    expect(countSession(sampleSessions[0])).toMatchObject({
      total: 3,
      managed: 2,
      runningTask: 1,
      unmanaged: 1,
      unmanagedLive: 1,
      cleanable: 1,
    })
    expect(countSession(sampleSessions[1])).toMatchObject({ total: 1, residentShell: 1, cleanable: 1 })
  })

  it("collects cleanable AI tasks and marks sessions closed by last-pane removal", () => {
    const preview = collectCleanTargets(sampleSessions)
    expect(preview.tasks.map((t) => t.id)).toEqual(["t-ai-ok", "t-ai-shell"])
    expect(preview.closingSessions).toEqual(["mux-project-b"])
    expect(preview.groups.map((g) => [g.sessionName, g.panes.length, g.totalPanes, g.willCloseSession])).toEqual([
      ["mux-project-a", 1, 3, false],
      ["mux-project-b", 1, 1, true],
    ])
  })

  it("identifies empty dead sessions regardless of exit code or source, excluding 0-pane and live sessions", () => {
    expect(collectEmptySessions(sampleSessions).map((s) => s.name)).toEqual(["human-notes", "mixed-dead"])
    expect(isEmptyDeadSession(sampleSessions[4])).toBe(false)
    expect(isEmptyDeadSession(sampleSessions[1])).toBe(false)
    expect(isEmptyDeadSession(sampleSessions[0])).toBe(false)
  })

  it("builds close-session risks for mixed and pure-unmanaged sessions", () => {
    const mixed = closeSessionRisks(sampleSessions[0])
    expect(mixed.counts.total).toBe(3)
    expect(mixed.risks.join("\n")).toContain("运行中受管任务")
    expect(mixed.risks.join("\n")).toContain("未管理（人工）窗格")

    const manualOnly = closeSessionRisks(sampleSessions[2])
    expect(manualOnly.counts.managed).toBe(0)
    expect(manualOnly.counts.unmanaged).toBe(1)
    expect(manualOnly.risks.join("\n")).not.toContain("受管任务记录")
  })

  it("declares #root and ./main.js in page/index.html", () => {
    const html = readFileSync(path.resolve(import.meta.dirname, "../page/index.html"), "utf8")
    expect(html).toContain('<div id="root"></div>')
    expect(html).toContain('<script src="./main.js"></script>')
  })
})
