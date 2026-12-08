import { describe, expect, it } from "vitest"
import type { TaskView } from "../src/types"
import { taskCommandText, taskOwnership, taskStatusLabel } from "../src/ui/tasks"

describe("task visibility presentation", () => {
  const task = {
    id: "t", name: "build", cwd: "/project", command: "build > out.log", runningCommand: "zsh",
    source: "ai", sessionId: "ses_123456789012345", status: "failed", shell: true,
  } as TaskView

  it("distinguishes owner, original command, foreground command and resident shell", () => {
    expect(taskOwnership(task)).toBe("AI 触发 · session ses_12345678")
    expect(taskCommandText(task)).toBe("原命令: $ build > out.log · 当前前台: zsh")
    expect(taskStatusLabel(task)).toBe("原命令已结束，当前为驻留 shell")
  })

  it("omits ownership fields that are unknown", () => {
    expect(taskOwnership({ ...task, source: undefined, sessionId: undefined })).toBe("")
    expect(taskOwnership({ ...task, sessionId: undefined })).toBe("AI 触发")
  })
})
