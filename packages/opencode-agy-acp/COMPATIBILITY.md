# 兼容性说明

这份文档简单交代一下 `opencode-agy-acp` 跟常见插件、客户端和工作流的配合情况，不绕技术细节，直接说能干嘛、怎么生效、有什么边界。

## 1. BillionContext

- **OpenCode 侧不冲突**：插件通过 AI SDK V3 直连 `agy acp`（不经过本地 OpenAI HTTP 代理），不会触发 OpenCode 侧对 HTTP 模型的压缩拦截。
- **AGY 侧按需接管**：如果检测到你本机正在跑 BillionContext 的 HTTP 代理（不包括只运行在进程内的 inline 模式），插件会自动把 `agy` 的上游请求转过去，让 BillionContext 直接对 AGY 的上下文做压缩。
- **可控开关**：不需要时，在插件配置里加 `"billionContext": false` 就能关掉。

## 2. Hindsight

- **解决双倍查询问题**：如果你同时在 OpenCode 和 AGY 里装了 Hindsight，每句话都会在两边各查一次记忆，既慢又费钱。
- **临时影子隔离**：本插件默认在启动 `agy` 前，用一份临时的影子配置把 AGY 侧的 Hindsight Hook 关掉，只保留 OpenCode 这一边查出来的记忆传过去；你原本 `~/.gemini` 里的任何文件都不会被改动，登录态和 MCP 工具也会原样保留。
- **可控开关**：如果想让 AGY 自己单独跑 Hindsight，在插件配置里设 `"disableAgyHindsight": false` 即可。

## 3. OpenCode 客户端与 OpenChamber

- **多端都能切号**：无论你用的是 OpenCode Web、OpenCode TUI（`/agy-account` 交互弹窗）、OpenCode CLI，还是配套的 OpenChamber 扩展（状态栏快速切换 + 管理面板），它们读写的是同一份共享配置，在哪边切号都能立刻生效。
- **OpenCode 原生连接**：也支持直接在 OpenCode / OpenChamber 的 Provider 连接设置里绑定和切换账号。

## 4. 会话续接、子代理与中途切模型

- **重启或空闲后继续聊**：插件会把 OpenCode 会话和 AGY 会话的对应关系存进 OpenCode 自己的数据库里。就算重启了 OpenCode，或者后台进程超时回收，下次发消息会先尝试把原 AGY 会话接回来，不用每次从头重放整段历史。
- **中途切模型不断片**：你在同一个对话里先用别的模型聊了几轮，中途切到 AGY 时，第一句会自动把前面聊过的内容打包带过去接上；之后同一轮对话就只发新消息。反之，从 AGY 切回 DeepSeek 等其他模型时，插件也会自动把 AGY 执行过的工具步骤转成普通文本摘要带过去，不会因为协议不兼容报错。
- **子代理双向协作与动态目录**：
  - **OpenCode 拉起 AGY 子代理**：每个子代理都会按各自真实的 OpenCode 会话目录（含 git worktree 独立目录）隔离出自己的 AGY 会话进程，互不串上下文；子代理空闲约 2 分钟就会自动回收后台进程。
  - **AGY 调度 OpenCode 子代理（影子 MCP Bridge）**：主对话用 AGY 时，插件会在临时影子 `--gemini-dir` 的 `mcp_config.json` 里注入一个本地工具（`opencode_list_agents` / `opencode_run_subagent`），让 AGY 也能反过来把子任务交给 OpenCode 里配好的其他 Agent 或 DeepSeek/Claude 等非 AGY 模型去跑。只在 OpenCode 拉起的会话里临时生效，不会改你真实的 `~/.gemini/config/mcp_config.json`，平时单独用 `agy` 完全无感；同时带防无限套娃的深度上限（默认 2 层）和取消联动。
- **工具步骤与 AGY Steps 展示**：AGY 在后台执行文件读写、搜索、命令等工具调用时，OpenCode 界面（Web / TUI / OpenChamber）会直接展示完整的工具卡片和执行结果，同时不会由 OpenCode 重复执行一遍；针对 `update_steps`，插件会额外格式化进度清单并按会话独立落盘到 `steps/<sessionId>.json`（避免多会话并发写冲突；归档时保留、删除会话时自动清理，并附带 14 天过期与最多 100 条会话兜底清理）。配合 OpenChamber 伴生扩展可在右侧会话侧栏实时查看当前会话的 **AGY Steps**（左侧全局页面专门负责 **AGY 账号**管理），聊天气泡也会直接美化渲染进度卡片，不依赖 OpenCode 实验性的 `experimental.todo` 开关。

## 5. 多账号与原有登录态

- **保留系统默认账号**：你现在系统里已经登录好的 AGY 账号默认就是 `System Default`，直接可用，不用重登一遍；从你手工新增的第 2 个账号开始，才会在独立目录里做隔离。
- **支持应用内发起 OIDC 登录**：新增或未登录账号可直接通过应用内的 Google OIDC 流程发起 `agy acp --login` 并尝试在浏览器打开授权链接，完成授权后粘贴回调 URL / code 即可；同时也保留隔离环境变量的终端登录命令供手动登录。
- **环境变量按需回填**：切换账号 `HOME` 时，不再硬编码塞一堆不一定存在的工具目录；只会在真实目录确实存在时按需补回，或者由你在设置里自定义本机独有的环境变量。

## 6. 用量统计与价格映射

- **Token 与思考统计**：正常向 OpenCode / OpenChamber 上报输入、输出、缓存读取/写入和思考 Token，并根据实时上下文占用对多步工具调用的累计用量做收敛，可配合 `opencode-auto-model-config` 等插件映射原生厂商价格并统计费用。
- **上下文窗口**：由于 AGY 本身没有通过协议返回精确窗口上限，插件按保守值 `510K`（`510_000`）向 OpenCode 声明上下文大小。

## 7. 已知不支持的场景

- **Orchestrator 思考强度与指定执行模型**：AGY 自己把 Orchestrator 系列模型的思考等级和内部执行代理锁死了，这类型号没法选思考强度，也没法指定底层执行模型。想自由搭配规划模型和执行模型，建议直接在 OpenCode 的多 Agent 里分别配置。
- **工具执行归属与只读子代理权限穿透**：由于 AGY 不允许外部禁用内置工具和系统提示词，使用 AGY 模型时的工具调用由 AGY 内部直接执行并把步骤和结果实时回传给 OpenCode 展示（OpenCode 只做展示，不二次接管执行）。**注意**：如果你在 OpenCode 里给 `explore` / `plan` 这类“只读子代理”也选用了 `antigravity/*` 模型，AGY 自己的内置工具会绕过 OpenCode 的只读限制直接跑起来（存在权限穿透）。需要严格卡死只读权限的子代理，建议改配原生 OpenCode 模型。
