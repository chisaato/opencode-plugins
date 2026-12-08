# Mux 后台任务可见性：在现有三包内补齐，而非重写

## 背景与结论

后台长任务在 pane、子代理会话和宿主后台命令列表中都不明显，导致使用者无法判断是否仍在运行。

值得发布现有 mux 的可观测性增量版本；没有证据支持新建一套 mux 或重写状态管理器。
本需求优先解决任务归属、日志来源和状态语义不清的问题，不承诺把任意脱离 pane 的进程自动纳管。
本次仅评估仓库源码，未读取原故障项目命令、运行记录、已安装扩展版本或宿主实现；
下述是机制判定与可验证假设，不是对该次现场故障的已复现诊断。

## 现状机制与证据

1. `mux_run_build` 把传入命令交给核心库，并记录 `source:"ai"`、调用会话 `sessionId`：
   `packages/mux/src/tools.ts:83-88`、`packages/mux/src/tools.ts:143-159`。
   `wait:false` 只返回启动快照，且 `tail` 为 `""`；没有在返回后继续通知调用会话的逻辑：
   `packages/mux-core/src/manager.ts:279-294`。
2. 任务记录按 ID 保存在 `stateDir/tasks/<id>.json`，临时写入后 rename：
   `packages/mux-core/src/state.ts:34-41`、`packages/mux-core/src/state.ts:136-146`。
   POSIX 驻留 shell 模式另有按 pane、任务 ID、PID 隔离的退出码哨兵：
   `packages/mux-core/src/state.ts:83-119`。
3. 查询时合并 live pane 与磁盘任务记录，重新写入变化状态；不是后台持续更新 JSON 的守护进程：
   `packages/mux-core/src/manager.ts:126-198`、`packages/mux-core/src/manager.ts:619-624`。
   退出码 0 为 succeeded，非零且小于 128 为 failed，至少 128 为 stopped；
   无退出码且 pane 未死为 running；原命令已退出、pane 仍活着则 `shell:true`：
   `packages/mux-core/src/manager.ts:37-42`、`packages/mux-core/src/manager.ts:98-103`。
4. 命令运行在 `new-session -d` / `new-window -d` 创建的 pane 中，再通过 `respawn-pane` 启动：
   `packages/mux-core/src/tmux.ts:313-340`、`packages/mux-core/src/tmux.ts:217-237`。
   POSIX 默认先执行原命令、记录退出码，再进入交互 shell：
   `packages/mux-core/src/manager.ts:82-91`、`packages/mux-core/src/backend.ts:203-215`。
   包装器没有把用户 stdout/stderr 重定向到 `work/`；其中的重定向仅用于内部哨兵或通知。
5. `mux_logs` 的日志来源是 `capture-pane`，不是独立日志文件：
   `packages/mux/src/tools.ts:181-189`、`packages/mux-core/src/manager.ts:603-608`、
   `packages/mux-core/src/tmux.ts:358-368`。
   因此调用者把输出重定向到文件时，pane、mux_logs 和扩展日志视图都读不到该文件；
   pane 销毁后当前 API 也不能回看输出。shell 历史文件并不等于任务输出日志。
6. 子代理没有数据层隔离：`mux_list` 默认按项目绝对 cwd 过滤，不按 sessionId 过滤；
   `all:true` 可跨项目查询：`packages/mux/src/tools.ts:212-227`。
   core 已支持 sessionId 匹配：`packages/mux-core/src/types.ts:175-181`、
   `packages/mux-core/src/manager.ts:44-50`。
   但工具摘要丢掉了 sessionId、source、command、runningCommand：
   `packages/mux/src/tools.ts:63-74`。子代理是否获得这些工具，仍取决于宿主授权。
7. OpenChamber 已有独立的 Work Status 扩展区，不是只有后台命令列表：
   `packages/openchamber-mux/package.json:57-76` 注册 `statusSection`。
   数据链为状态区 → SDK `host.serviceRequest` → 扩展 `GET /tasks` →
   同一 core manager 的 `listTasks`：
   `packages/openchamber-mux/status/main.ts:857-912`、
   `packages/openchamber-mux/src/ui/client.ts:254-297`、
   `packages/openchamber-mux/service/app.ts:162-171`。
   运行中/展开日志时轮询 1800ms，否则 4500ms；展开后读取 `/tasks/:id/logs`。
   按宿主提供的当前项目目录筛选，不按调用会话筛选：
   `packages/openchamber-mux/status/main.ts:875-892`、
   `packages/openchamber-mux/status/main.ts:914-941`。
8. 扩展服务自行 `createMuxManager()`，不读取 OpenCode 插件 options：
   `packages/openchamber-mux/service/main.ts:12-14`；
   插件则接受 stateDir/socketName 等：
   `packages/mux/src/index.ts:45-50`。
   两端必须共享主机、用户、socket、stateDir；仅安装独立插件没有扩展状态区：
   `packages/openchamber-mux/README.md:20-26`、
   `packages/openchamber-mux/README.md:58-68`。

## 三处不可见的根因判定

- **pane 无进度**：调用方输出重定向，不是 mux 自动吞日志；没有输出不等于没有运行。
  仅剩 shell 提示符通常意味着受管的原命令已结束。若真实工作仍在跑，应核对原命令是否用了
  `&`、nohup、自行 daemonize，或经 `mux_input` 在驻留 shell 里另起任务。
  这些情况不能仅凭 pane 存活推断原任务仍在运行。未拿到原命令前不能确定是哪一种。
- **子代理会话看不到**：不是 mux 任务只能在发起会话查询。可能是工具未授权、cwd/worktree
  不一致，或没有主动查询；真正的产品缺口是缺少会话归属信息和返回后的状态提醒。
- **宿主后台命令列表没有**：本插件只注册工具，没有向宿主后台任务注册表写入或订阅状态的适配：
  `packages/mux/src/index.ts:42-59`。这属于独立任务系统的集成缺口，不能据此断言任务丢失；
  本仓库没有宿主后台列表实现，是否可接入要先核实公开 API。
  若指的是扩展的 Mux Tasks / Work Status 区也没有，则不应归因于“设计就不显示”：
  应优先核对安装启用/权限、已部署 bundle 与源码版本、项目路径及共享配置。

## 目标

在不改变原命令执行语义、退出码、交互能力和独立 tmux 生命周期的前提下，让使用者明确知道：
任务是什么、由哪个会话发起、受管的是哪条命令、日志从哪里读，以及到哪里查看后续状态。

## 最小需求

### R1：补齐任务摘要与后台启动回执

- 工具摘要增加 sessionId（可缺省）、source、command、runningCommand（可缺省）。
- `wait:false` 与等待超时回执明确说明：这是启动/等待快照，不会自动进入宿主后台命令列表；
  给出本任务 ID、mux_list / mux_logs 的后续查询参数及已有 attachCommand。
- `shell:true` 明确显示“原命令已结束，当前为驻留 shell”，不将它描述成构建仍在运行。
- 提示受管命令应保持前台；mux 本身已经后台运行，无需再加 `&`/nohup。
  不用正则改写或拒绝任意 shell 命令，也不把命令字符串启发式识别当作正确性保证。

### R2：日志来源契约与显式外部日志引用

- 当前默认行为继续明确标识为“pane 输出”，不能声称它包括调用方重定向的文件内容。
- 若调用者必须重定向，允许显式声明日志文件路径（如 logPath）；绑定创建时 cwd，经过
  插件/core/HTTP 同一数据模型传递，工具和扩展提供有界尾读，并在响应中标识来源。
- 只读明确指定的普通文件；缺失、权限不足、轮转/截断等不能破坏任务状态查询；
  不自动扫描 `work/`、不解释重定向表达式猜路径，不把文件内容当作 shell 命令执行。
- 不增加日志路径时，正常前台 stdout/stderr 直接输出到 pane；需要另存时可使用保持原任务
  退出码的 tee 方案，不能把管道最后一个 tee 的成功状态冒充构建成功。

### R3：让已有 Work Status 可排查、可归属

- 显示会话归属及原命令/当前前台命令的区别；默认仍展示整个项目，不默认隐藏其他会话任务。
- 插件与扩展健康/诊断响应提供实际 stateDir、socket/backend、项目 cwd 与版本信息；
  帮助辨认“真没任务”与“连到了不同注册表”。本机路径只在本地诊断展示，不上传。
- 继续使用已有独立 Mux Tasks 状态区，不另造一套任务列表。

## 非目标与后续

- 不重写 tmux 后端、锁、状态机，不默认追踪任意 fork/daemon 子进程。
- 不要求 mux 任务立即出现在宿主原生后台列表；先核实宿主稳定扩展 API，再决定适配。
- 自动完成通知/唤醒需要宿主支持、订阅归属、重启恢复和去重，另行设计，不以临时常驻轮询伪装。
- 全量持久日志可作为独立后续需求：须考虑容量、轮转、权限、代次和清理。`pipe-pane` 只能
  复制已写到 PTY 的字节，**不能**找回 `> file 2>&1` 绕过 PTY 的输出；不能用它替代 R2。

## 验收与验证计划（后续实现时执行）

1. 同一 cwd 两个会话发起不同名任务：两边 mux_list 均可看到并区分归属；不同 worktree
   默认不混合，all:true 能发现；未授权工具作为宿主条件明确提示。
2. 前台持续输出、静默任务、成功/失败退出分别显示真实状态；原命令退出后的 shell 不算运行中。
3. `wait:false`、等待超时、再次查询输出均能找到同一任务；不能只测试工具启动瞬间。
4. `> file 2>&1` 场景：未声明 logPath 时明确 pane 来源；声明后 mux_logs 和扩展均返回实际文件
   尾部且注明来源；缺文件/轮转不改变退出状态。tee 场景非零退出不能被覆盖。
5. 后台自脱离场景：承认只记录启动器结果，不把尚存子进程误报成已受管的 running。
6. 真实 tmux 隔离 socket + 独立 stateDir 验证 pane/list/logs/HTTP 状态一致；
   配置错配能由诊断字段发现。psmux 无对应新能力时明确能力差异，不静默误报。
7. 聚焦执行 mux tools、mux-core manager/tmux integration、扩展 service/client 的相关测试及
   三包 typecheck；不以全量构建代替真实状态回读。

## 范围与成本（AI 辅助开发，非承诺）

- R1：工具层摘要/文案与聚焦测试，约 1–2 小时。
- R2：类型/状态兼容、文件尾读、工具与服务接口、展示和测试，约 4–8 小时。
- R3：复用现有状态区，诊断与归属展示、部署联调，约 2–5 小时。
- 合计约 1–2 个工作日；主要不确定性是日志轮转/大文件边界与真实宿主集成复核。
  上述含 AI 编码与人工审查；安装授权、真实故障现场回放等外部等待另计。

## 已有文档的差异说明

本次开始时已有未跟踪的 `.scratch/mux-observability/spec.md`，不覆盖该文件。
其中“pipe-pane 持久日志可以恢复重定向输出”的验收与建议不成立：
见 `.scratch/mux-observability/spec.md:78-89`、`.scratch/mux-observability/spec.md:99-102`。
本需求用显式外部日志来源替代该假设；亦不把未经检查的宿主后台列表实现写成确定事实。

## Comments

- 本次仅新增本需求文档；未修改 packages/、未 commit、未执行全量构建。
- ccc CLI 不可用（command not found），已阅读其安装说明；为保持本次只读调查，不安装或建立索引，
  改用本地文件读取与精确文本检索。
