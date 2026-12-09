import { describe, expect, it } from "vitest"
import type { TaskView } from "../src/types"
import { taskCommandText, taskOwnership, taskShortStatusLabel, taskStatusLabel } from "../src/ui/tasks"

describe("task visibility presentation", () => {
  const task = {
    id: "t", name: "build", cwd: "/project", command: "build > out.log", runningCommand: "zsh",
    source: "ai", sessionId: "ses_123456789012345", status: "failed", shell: true,
  } as TaskView

  it("distinguishes owner, original command, foreground command and resident shell", () => {
    expect(taskOwnership(task)).toBe("AI 触发 · session ses_12345678")
    expect(taskCommandText(task)).toBe("原命令: $ build > out.log · 当前前台: zsh")
    expect(taskStatusLabel(task)).toBe("原命令已结束，当前为驻留 shell")
    expect(taskShortStatusLabel(task)).toBe("驻留 shell")
  })

  it("returns concise status labels for non-shell tasks", () => {
    expect(taskShortStatusLabel({ ...task, shell: undefined, status: "running" })).toBe("运行")
    expect(taskShortStatusLabel({ ...task, shell: undefined, status: "failed" })).toBe("失败")
    expect(taskShortStatusLabel({ ...task, shell: undefined, status: "stopped" })).toBe("停止")
    expect(taskShortStatusLabel({ ...task, shell: undefined, status: "succeeded" })).toBe("成功")
    expect(taskShortStatusLabel({ ...task, shell: undefined, status: "gone" })).toBe("失效")
  })

  it("omits ownership fields that are unknown", () => {
    expect(taskOwnership({ ...task, source: undefined, sessionId: undefined })).toBe("")
    expect(taskOwnership({ ...task, sessionId: undefined })).toBe("AI 触发")
  })
})
