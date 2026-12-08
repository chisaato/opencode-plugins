# Mux 可观测性最小改进（修正版）

> **状态（2026-12-09 修正）**：本文件初版提出的 R1「pipe-pane 持久日志」方案不成立，已撤销。
> pipe-pane 只能复制已写入 pane PTY 的字节；调用方命令 `> file 2>&1` 的输出绕过 PTY 直接进文件，
> pipe-pane 恢复不了，而 `mux_logs` 唯一来源是 `capture-pane`
> （`packages/mux-core/src/tmux.ts:358-368`）。
> 权威需求文档为 `.scratch/mux-task-visibility/spec.md`（结论：值得做可观测性增量改进，
> 不值得重写；用显式外部日志来源替代 pipe-pane 假设）。本文件仅保留修正后的共识与该文档的对照。

## 背景与总判定（不变）

后台 mux 任务三处不可见（pane 无进度 / 子代理看不到 / 宿主后台列表无）：**不做新版 mux**。
状态模型健全——任务 JSON 原子写（`packages/mux-core/src/state.ts:136-146`）、退出哨兵
（`state.ts:83-119`）、读时 reconcile（`manager.ts:126-198`）、面板自适应轮询
（`packages/openchamber-mux/status/main.ts:857-912`）。根因归 Init：

- ①pane 无进度：调用方输出重定向 + 原命令结束后驻留 shell（`keepShellOnExit`，`manager.ts:82-91`）。
  重定向是调用方命令行为，mux 从不改写命令（`backend.ts:203-215`）。
- ②子代理看不到：非数据层缺陷。`mux_list` 按项目 cwd 过滤（`mux/src/tools.ts:212-227`），
  sessionId 匹配 core 已支持（`mux-core/src/types.ts:175-181`、`manager.ts:44-50`）但工具摘要丢弃了
  sessionId/source/command（`mux/src/tools.ts:63-74`），展示与回执层缺口。
- ③宿主后台列表不显示：插件未向宿主后台任务注册表注册（`mux/src/index.ts:42-59`），
  架构上属独立任务系统；是否接入须先核实宿主公开 API，不应改。

## 修正后的最小方案（与 .scratch/mux-task-visibility/spec.md 的 R 编号对照）

| 本文件 | mux-task-visibility | 内容 |
|---|---|---|
| R2 重定向警示+显式日志 | 其 R2 | `mux_run_build` 返回在检测到重定向时明确「pane/mux_logs 读不到该文件」；可选显式 `logPath` 声明（绑定创建 cwd，工具/HTTP 同一数据模型，有界尾读并标注来源）；tee 方案须保持原退出码。**不用 pipe-pane，不做正则改写/拒绝命令，不自动扫描 `work/` 猜路径** |
| R3 会话归属展示 | 其 R1+R3 | 工具摘要补 sessionId/source/command/runningCommand；`wait:false` 回执注明「启动快照，不进宿主后台列表」并给出后续查询参数；面板显示会话归属与 `shell:true`（原命令已结束 ≠ 运行中） |
| —（撤销） | 其非目标 | ~~pipe-pane 持久日志~~：捕获点在 PTY，重定向输出不可恢复（其 spec.md:114-115 同此结论） |

## 修正后的验收要点

- `> file 2>&1` 且未声明 logPath：`mux_logs` 正常返回 pane 内容并明确标注「来源为 pane 输出，
  不含重定向文件」；不再断言任何「回退读文件」行为。
- 声明 logPath 后：工具与扩展返回实际文件尾部且注明来源；文件缺失/轮转不改变任务状态语义。
- 会话归属：同 cwd 两会话任务可区分；工具摘要与面板均可见 sessionId。
- 验证以真实 tmux 隔离 socket + 独立 stateDir 的状态回读为准，聚焦 mux tools、
  mux-core manager/tmux、扩展 service/client 测试与三包 typecheck。

## Comments

- 2026-12-08 初版（已废弃其 R1）：见 git 历史前该文件的上一版本内容；R1 被 2026-12-09 用户纠正撤销。
- 本文件与 `.scratch/mux-task-visibility/spec.md` 并存仅为对照记录；实现以该文档为准。
- 均未修改 packages/、未 commit。
