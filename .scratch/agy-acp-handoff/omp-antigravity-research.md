# `omp-antigravity-bridge` & `omp-antigravity` AGY 接法深度调研与本仓优化清单

- **调研日期**：2026-12-21
- **对照基线**：本仓 `HEAD a7a8187`（`packages/opencode-agy-acp`、`packages/openchamber-agy-acp`）
- **参考仓库**：
  1. `trozzelle/omp-antigravity-bridge`（简称 **Bridge**）
  2. `alphastorm/omp-antigravity`（简称 **Alphastorm**）

---

## 一、三套方案的顶层架构范式对比

两套外部参考实现代表了接入 `agy acp` 的**两种不同控制权边界**，而本仓当前处于“重度复用 AGY 原生 Agent + 深度融合多账号/GUI 生态”的路线：

| 维度 | `alphastorm/omp-antigravity` | `trozzelle/omp-antigravity-bridge` | 本仓 `opencode-agy-acp` (+ `openchamber-agy-acp`) |
| --- | --- | --- | --- |
| **核心定位** | **纯模型传输层（Model-Only Transport）**：剥夺 AGY 一切自带工具、目录访问与会话记忆，宿主掌握 100% 工具执行与唯一历史真相源（`README.md:11`, `docs/ARCHITECTURE.md:8-12`） | **混合双引擎重型桥接（ACP 主力 + `stream-json` 回退 + `agy -p` 专职工具）**：保留 AGY 原生能力与 `~/.gemini` 生态，同时通过 HTTP MCP Park 往返桥接宿主全量工具/CodeMode/Skills，并做双向增量历史同步（`docs/ENGINES.md:13-48`） | **AGY 原生托管执行（Provider-Executed Harness）+ 多账号工作台**：保留 AGY 原生工具与 `~/.gemini` 生态，通过 AI SDK V3 映射 `providerExecuted: true` 工具流，辅以 stdio-TCP 子代理反向桥、Elicitation 问答桥、实时 Steer 与四端账号/配额/Steps GUI |
| **工具归属与宿主工具暴露** | `--agent omp-host`（`excludeDefaultComponents: true`）+ 空 `0700` workspace + 禁 ACP FS/Terminal；所有宿主工具通过本地 HTTP MCP `ToolBridge` 挂起请求（150ms/1s 聚批），回宿主执行后走 9KB/150s 内联或 `[OMP tool results]` 延迟续接（`src/acp.ts:35-42,278`, `src/bridge.ts:91-167`, `src/session.ts:328-379,722-759`） | 单 Realm 共享 Stateless HTTP MCP Server（`x-bridge-token` 多会话路由 + `clampProtocolVersionHeader` 兼容 SDK 版本）；Direct（核心文件/Shell，设 `_meta["antigravity/alwaysLoad"]` + `_meta.antigravity.eagerMcpServers`）+ Deferred（`bridge_tool_info` / `bridge_call_tool`）双层目录 + 宿主 `codemode` 沙箱透传 + `activate_skill`；超过 20s/120s 自动升级 `bridge_poll_result`（110s 长轮询）防 180s 硬超时（`src/mcp-server.ts:122-144,290-652`, `src/bridge-catalog.ts:73-311`, `src/provider.ts:993-1316`） | 仅通过影子 `mcp_config.json` + `stdio-server.mjs` 暴露 `opencode_list_agents` 与 `opencode_run_subagent` 两个子代理工具（`src/mcp/bridge-server.ts:151-214`）；ACP `mcpServers` 传 `[]`；未暴露宿主普通工具/LSP/MCP，CodeMode 通过 `stripUnavailableCodeModeSection` 从提示词剥离（`src/aisdk/prompt.ts:124-183`） |
| **权限与安全边界** | 零信任：只放行 `mcp_omp_*` 的 `request_permission`，一旦收到 `available_commands_update` 含默认命令或非桥接工具请求立即 `#violation` 熔断杀进程组（`src/session.ts:253-262,297-326,399-409`） | 双层 Fail-Closed 闸门：影子 `config/hooks.json` 注入 `PreToolUse` 轮询票据脚本（`timeout = parkBudget + 60s` 且任何异常 `exit 0` 输出 `{"decision":"deny"}` 防 AGY 1.5.25+ fail-open）映射到宿主 `antigravity_native_approval` 工具 + ACP `request_permission` 挂起弹窗与会话级记忆（`src/approval-hook.ts:73-188,248-289`, `src/acp/connection.ts:445-518`） | `handlePermission` 硬编码自动批准全部 `requestPermission`（`src/acp/client.ts:302-316`），无 `PreToolUse` 审批钩子，OpenCode 只读子代理或受限目录策略会被 AGY 原生写文件/`run_command` 穿透 |
| **有状态会话同步** | `messageKey` + `delivered[]` 严格前缀匹配 + 配置 `fingerprint`（含 model/effort/instructions/tools）；任何 rewind/branch/compaction/切模型立即销毁旧进程组并从宿主 transcript 按 `180KB` 分片全量冷重放（`src/convert.ts:60-69,160-225`, `src/session.ts:84-94,891-951`） | `digest`（`watermark` + `boundaryFingerprint` 增量补齐外部模型与宿主命令）与 `sync`（链式 SHA-256 前缀状态机）双模；Compaction 前向摘要器注入 AGY 原生读写文件列表，压缩后强制轮转 `conversationId` 并用 `\0summary-owed` 保证摘要送达；`systemPromptHash` 支持最多 8 次 append-only 热更新（`src/provider.ts:314-368,486-514,848-859,2543-2556`, `src/omp/compaction-delivery.ts:75-202`） | 仅持久化 `agySessionId`；`priorHistoryText`（48KB 纯文本截断、丢图片）**仅在 `isFreshSession === true` 发送**（`src/acp/client.ts:552-556`）。中途切去 Claude 再切回已绑定 AGY、宿主 Compaction 或 Undo/Rewind 均会导致上下文失步；中途切换 Agent 模式的 `systemPrompt` 变化也不会同步 |
| **本仓显著领先项** | 单系统账号、无 Elicitation、无实时 Steer、无 Steps 面板、无子代理反向调度 | 单账号检测、无 `createElicitation` 表单接管（靠提示词劝阻）、忽略了 `update_steps` 面板、Steer 依赖工具响应顺风车 | **多账号隔离 HOME + 应用内 OIDC 登录 + Token 导入 + 配额面板 + OpenCode 凭证双向同步**；**原生 `elicitation.form` -> `QuestionToolBridge`**；**并发 `session/prompt` 实时 Steer + 掩码回退**；**`AgyStepsStore` + OpenChamber 可视化面板**；**BillionContext / Hindsight 原生兼容** |

---

## 二、两仓通过实测探测揭示的 AGY 底层协议陷阱（本仓当前未防御）

以下发现均来自两仓真实探测脚本（`probe-*.mjs`）与生产排障记录，直接影响本仓稳定性：

### 1. 原生 `agy acp` 不发 `usage_update`，`PromptResponse.usage` 是多步累加计费和（P0 爆窗隐患）
- **证据**：`Bridge:scripts/probe-acp-usage.mjs`、`Bridge:src/acp/driver.ts:161-173,679-690,1176-1194`、`Alphastorm:src/convert.ts:249-264`。
- **机理**：原生 `agy acp`（不挂 `billion-context` 等第三方代理时）从不发送 `usage_update` 通知帧。而 `PromptResponse.usage` 中的 `inputTokens` 与 `cachedReadTokens` 是**该轮内部所有工具循环推理步的累加和**（例如单轮调 17 次工具 = 18 次推理，前缀被重复计入 18 次，真实上下文占 7% 时原始返回值高达 107%）。
- **本仓问题**：`packages/opencode-agy-acp/src/usage.ts:59-74` 仅在 `usage.contextUsedTokens`（来自 `usage_update.used`）存在时才缩放 `promptTokens`。原生直连下 `contextUsedTokens` 恒为 `undefined`，多步工具调用后返回给 OpenCode 的上下文占用会虚高 N 倍，导致**上下文进度条暴涨并提前误触发自动 Compaction**。

### 2. 未设 `mode: "accept-edits"` + Approved-id Supersede 假失败工具块（P0 UI 假报错）
- **证据**：`Bridge:docs/ACP-PROTOCOL-REFERENCE.md:434-439`、`Bridge:src/acp/events.ts:86-92`、`Bridge:src/acp/driver.ts:216-219,564-575,705-713`。
- **机理**：当 ACP 会话处于默认 `"default"` 模式时，每次写文件/跑命令都会触发 `session/request_permission`。客户端返回 `allow` 后，AGY 服务端会对**原审批 `toolCallId` 发送一条 `status: "failed", rawOutput: "Tool call was approved but never executed."`**，然后在**另一个新 `toolCallId`** 下真正执行该操作。
- **本仓问题**：`packages/opencode-agy-acp/src/acp/client.ts:503-535` 只设置了 `model` 和 `thought_level`，未设 `configId: "mode", value: "accept-edits"`；同时 `src/aisdk/stream.ts:284-298` 未过滤 `"approved but never executed"`，导致每次自动批准原生写操作都会在 OpenCode 界面留下一个红色假失败工具块，且多了一次无意义的 RPC 往返。

### 3. 第三方 Coding Agent 默认 System Prompt 指纹触发“0% 配额下的假 `429 RESOURCE_EXHAUSTED`”
- **证据**：`Bridge:scripts/probe-429-identity.mjs`、`Bridge:src/sysprompt-agent.ts:49-93`、`Bridge:src/omp/context.ts:82-221`、`Alphastorm:docs/COMPATIBILITY.md:36-58`、`Alphastorm:src/convert.ts:37-45`。
- **机理**：两仓分别独立实测确认，在账号配额 99%~100% 剩余时，只要通过 `_meta.antigravity.systemPrompt.append` 注入特定第三方 Harness 的默认提示词特征行（如 `pi` 的 `"running inside pi, a coding agent harness"` / `"- When asked about: extensions (docs/"`，或 OMP 提示词在 Gemini 4 `carbon`/`argon` 下的 `"RFC 2119 keywords: MUST, REQUIRED..."` 行），服务端立即 100% 返回 `429 RESOURCE_EXHAUSTED`。此外，把宿主几十 KB 的原生工具说明塞给 AGY 既浪费上下文又诱导幻觉。
- **本仓问题**：`packages/opencode-agy-acp/src/aisdk/prompt.ts:198-205` 目前仅剥离了 `# Code Mode`，仍将 OpenCode 完整默认身份句、RFC 2119 规则或内置工具说明原样传给 AGY。

### 4. `queuedMessages` 默认 `"queue"` 导致实时 Steer 被排到回合末尾
- **证据**：`Bridge:src/queued-messages.ts:15-152`、`Alphastorm:docs/COMPATIBILITY.md:125-132`。
- **机理**：AGY `v1.2.14+` 默认将 `~/.gemini/antigravity-cli/settings.json` 中的 `queuedMessages` 视为 `"queue"`。在该默认配置下，运行中并发发出的第二个 `session/prompt` 会被服务端排到当前 turn 结束后才处理，而非实时打断当前推理。
- **本仓问题**：本仓实现了精巧的并发 `steerInSession`（`src/acp/pool.ts:321-351`, `src/acp/steer.ts`），但未确保影子/隔离账号 `settings.json` 中 `queuedMessages` 默认设为 `"send-immediately"`。

### 5. 上游 429 / Quota / Auth 软错误伪装成正常 `end_turn` 文本 & `<SYSTEM_MESSAGE>` 反刍泄漏
- **证据**：`Alphastorm:src/session.ts:55-56,281-288,415-436,619-650`、`Bridge:src/quota-notice.ts:1-55`、`Bridge:src/quota-memo.ts:1-57`、`Bridge:src/auth-state.ts:86-114`、`Bridge:src/executor-notice.ts:1-34`、`Bridge:src/stream-sanitizer.ts:1-180`。
- **机理**：
  1. AGY 遇到 429 限流重试、配额耗尽（`quota reached ... resets in 153h...`）、认证过期或后端 404/503 时，常以 `⚠ API error (attempt N): ...` 或 `⚠ RESOURCE_EXHAUSTED (code 429): ...` 作为普通 `agent_message_chunk` 文本吐出并以 `end_turn` 结束（或返回 0 输出的空 `end_turn`）。
  2. 子代理或后台任务唤醒时，AGY 注入 `The following is a <SYSTEM_MESSAGE> not actually sent by the user...\n<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>`，Gemini Flash 等模型频繁在回复开头逐字反刍整段标签。
- **本仓问题**：`src/constants.ts:21-24` 仅匹配 `agent executor error:`，未拦截 `⚠` 重试警告/429/quota/auth 软错误，且空 `end_turn` 与 `refusal` 均被当成正常 `"stop"`（`src/aisdk/stream.ts:30-34`），导致 OpenCode `auto-retry` 等插件无法感知 429/错误，且警告文本污染历史；同时 `client.ts:335-336` 无 `<SYSTEM_MESSAGE>` 流式剥离。

### 6. 双重静默截断（~191 KB 文本截断 & ~3.82 MiB JSON-RPC 帧截断）与斜杠命令注入
- **证据**：`Bridge:scripts/omp/probe-acp-message-cut.mjs`、`Bridge:scripts/probe-acp-frame.mjs`、`Bridge:src/acp/message-budget.ts:9-107`、`Bridge:src/acp/frame-pack.ts:16-194`、`Alphastorm:src/convert.ts:71-75,160-225`。
- **机理**：
  1. 单次 `session/prompt` 文本（含 `resource`）超过 ~191,401 UTF-8 bytes 时，AGY 不报错但 100% 丢失末尾提问；大 `resource` 块放在用户提问前面时模型也易漏读末尾提问（需 `requestFirst` 将用户提问前置）。
  2. 整条 JSON-RPC 出站帧超过 ~3.82 MiB（如含多张高清截图）时，服务端静默截断 resource。
  3. 用户消息若以 `/compact`、`/plan` 等 `/` 开头且未加围栏，会被 AGY 当作内置斜杠命令拦截（如 `/plan` 直接在工作区写文件）。

### 7. `mcp_config.json` 中 `disabled: true` 条目击穿第 2 轮服务端 Prompt Cache
- **证据**：`Bridge:src/acp/home.ts:44-47,53-74`。
- **机理**：`disabled: true` 的 MCP Server 虽不启动，但 AGY 会在会话**第 2 轮请求**才把它们的名字写入 `<mcp_servers>` 系统提示段，导致每个会话第 2 轮必丢服务端前缀缓存。
- **本仓问题**：`packages/opencode-agy-acp/src/acp/shadow-gemini.ts:78-95,187-203` 克隆 `mcp_config.json` 时未过滤 `disabled === true` 的条目。

---

## 三、本仓可落地的分级优化路线图

### P0：高收益、低改造成本的立竿见影修复（强烈建议优先落地）

1. **补齐无 `usage_update` 时的 `toolBatches` 上下文窗口折算**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/client.ts`、`packages/opencode-agy-acp/src/usage.ts`
   - **做法**：在 `AgyAcpClient` 流式回调中统计每轮工具推理批次数 `toolBatches`（文本/思考后首次出现 `tool_call` 计 `+1`，同批并发工具不重复计）；在 `normalizeAgyUsage` 中当 `contextUsedTokens == null && toolBatches > 0` 时，按 `input + Math.ceil(cacheTotal / (toolBatches + 1))` 折算真实上下文窗口占用并等比缩放 `cacheRead`。
2. **设置 `mode: "accept-edits"` + 过滤 `"approved but never executed"` + 增强原生 Diff 还原**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/client.ts`、`packages/opencode-agy-acp/src/aisdk/stream.ts`
   - **做法**：
     - 在 `configureModel`（或 `configureSession`）中对默认托管模式设置 `configId: "mode", value: "accept-edits"`；
     - 在 `stream.ts` 丢弃 `status === "failed"` 且 `rawOutput` 含 `"approved but never executed"` 的幽灵失败帧，支持从 `_meta.mcp.tool` / `call_mcp_tool` 解包真实工具名；
     - 修复 `stream.ts:110-113` 只输出 `"Diff: <path>"` 的问题：在 `tool_call` 起始帧缓存 `content[]` 中的 `{ type: "diff", path, oldText, newText }`，在 `tool_call_update` 完成时渲染完整的 unified / 行号 diff，让 OpenCode 侧直接看到 AGY 改了什么代码。
3. **软错误（429 / Quota / Auth / 空 `end_turn`）精准识别、警告剥离与 `<SYSTEM_MESSAGE>` 流清洗**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/client.ts`、`packages/opencode-agy-acp/src/aisdk/stream.ts`、`packages/opencode-agy-acp/src/constants.ts`
   - **做法**：
     - 流式拦截 `⚠ API error (attempt N): ...` 重试通知避免混入助手正文；识别 `RESOURCE_EXHAUSTED` / `429` / `quota reached` / `authentication required` / 空输出 `end_turn` / `refusal`，主动抛出带明确状态语义的错误（可配合进程级 `quota-memo` 记录模型 `resetsIn` 冷却时间短路无效重试），联动本仓 `auto-retry` 插件；
     - 引入轻量 `StreamSanitizer` 状态机剥离模型反刍的 `The following is a <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` 块；对 `stderrTail` 做 Token/Key 脱敏。
4. **打通实时 Steer 最后一公里 + 清洗影子 `mcp_config.json` 与冲突认证环境变量**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/shadow-gemini.ts`、`packages/opencode-agy-acp/src/accounts/env.ts`
   - **做法**：
     - 确保默认/隔离账号的 `antigravity-cli/settings.json` 在未显式配置 `queuedMessages` 时自动设为 `"send-immediately"`；
     - `shadow-gemini.ts` 合并 `mcp_config.json` 时剔除 `disabled === true` 的条目保第 2 轮 Prompt Cache，并将影子根目录从公共 `/tmp/opencode-agy-acp-shadow` 移至用户私有 `0700` 状态目录（附启动期死 PID 清扫）；
     - `buildAgyAccountEnv` 默认剥离宿主环境中的 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`AGY_ADC_AUTH`，防止外部环境变量劫持 AGY 登录态与计费通道。

### P1：有状态会话一致性、性能与防截断优化

5. **有状态会话的水位线（Watermark）+ 边界指纹增量同步与 Compaction 轮转**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/session-map.ts`、`packages/opencode-agy-acp/src/aisdk/prompt.ts`、`packages/opencode-agy-acp/src/acp/client.ts`
   - **做法**：
     - `AgySessionBindingStore` 扩展存储 `{ agySessionId, watermarkCount, boundaryFingerprint, systemPromptHash }`；
     - 当检测到宿主发生 **Compaction** 或 **Undo/Rewind/Branch**（`prompt.length < watermarkCount` 或边界指纹失配）时，主动放弃旧 `agySessionId` 触发 `newSession` 轮转，释放 AGY 侧旧上下文并注入最新摘要/历史；
     - 当 `isFreshSession === false` 但中途曾切去其他模型（如 Claude）再切回 AGY 时，提取 `[watermarkCount, currentTurn)` 之间的非 AGY 轮次作为 ACP `resource` 块增量补齐；
     - 若会话中途 `systemPromptHash` 变化（如 OpenCode 内从 `build` 切到 `plan` agent），以 append-only 更新块补发新指令。
6. **Oneshot（标题 / 压缩 / 摘要）共享常驻轻量进程池化 + 模型目录持久化缓存**
   - **目标文件**：`packages/opencode-agy-acp/src/acp/pool.ts`、`packages/opencode-agy-acp/src/acp/client.ts`、`packages/opencode-agy-acp/src/models.ts`
   - **做法**：
     - 对 `kind !== "primary"` 的隔离请求不再每次 `spawn` + `SIGTERM`（省去每次 5~6s 冷启动），改为每账号复用一个不挂 `subagentBridge` 的常驻轻量 `AgyAcpClient`，每次仅调 `newSession` + 完成后 `session/close`；
     - 将 `discoverCatalog` 结果按账号缓存到磁盘（启动秒回缓存 + 后台刷新），更新 `DEFAULT_FALLBACK_MODELS`（补齐 Gemini 4 / `xhigh` / Claude 系列），按模型家族设置准确的 `context` 窗口上限（Gemini `500K~1M` / Claude `200K` / GPT-OSS `128K`），并对 `thought_level` 做就近 clamp。
7. **System Prompt 瘦身避风控 + 160 KB 文本/3 MiB 帧预算保护 + 斜杠命令围栏 + 动态流看门狗**
   - **目标文件**：`packages/opencode-agy-acp/src/aisdk/prompt.ts`、`packages/opencode-agy-acp/src/acp/client.ts`
   - **做法**：
     - 裁剪 OpenCode 默认系统提示词中与 AGY 冲突的宿主身份句、宿主专属内置工具说明与 Gemini 4 敏感的 `RFC 2119 keywords:` 原文，仅保留项目规则（`AGENTS.md`）、环境信息与自定义指令；
     - 对 `/` 开头的非命令用户输入或历史重放加 `~~~` 自适应围栏；控制单帧文本 `<= 160 KB`（历史走 `resource` 且将当前提问块前置）、整帧 `<= 3 MiB`（超限旧图片自动落盘附路径）；
     - 为 `prompt()` 增加无活动死锁看门狗（默认 5~10min，自动识别 `pendingTools`、`invoke_subagent`/`swarm`/`schedule` 异步任务与 `thought` 后大文件参数生成期放宽至 30min）；进程采用 `detached: true` + `-pid` 进程组回收与 `process.once("exit")` 兜底。

### P2：架构级演进与工程体验增强（按需规划）

8. **面向只读子代理 / 严格权限模式的宿主权限闸门（Approval Gate / Restricted Agent）**
   - 借鉴 `Bridge` 的 `PreToolUse` Fail-Closed hook（注意 `exit 0` + `{"decision":"deny"}` 与 `timeout > parkBudget`）或 `Alphastorm` 的受限 `--agent`（`excludeDefaultComponents: true`），至少在 OpenCode 的只读子代理（如 `explore` / `plan`）下封禁 AGY 原生文件写入与高危 `run_command`，或将 `client.ts:handlePermission` 接入 OpenCode 的权限审批流。
9. **可选的宿主工具反向桥接（Deferred MCP `bridge_tool_info` / `bridge_call_tool`）**
   - 若希望 AGY 也能按需调用 OpenCode 侧挂载的专属工具（如 `openchamber_*`、`mux_*`、LSP 等）而不撑爆 AGY 工具声明体积，无需全量直出，可直接在现有 `bridge-server.ts` 上扩展 `bridge_tool_info` + `bridge_call_tool` 两个二阶段代理工具（或借鉴 HTTP MCP Park 往返交给宿主执行）。
10. **`/agy-doctor` 零生成一键诊断命令与 `fake-agy` 子进程集成测试基座**
    - 在现有 `/agy` / `opencode-agy-acp` CLI 与 OpenChamber 面板增加零 Token 消耗的 `doctor` 自检（检查 `agy` 版本、协议版本、关键 capabilities、`authenticate` 登录态与 `tier`、活跃池内会话状态与最近重建原因）；测试层引入类似 `Alphastorm:test/fixtures/fake-agy.ts` 的真实 stdio 子进程替身覆盖极端流中断与进程组回收。
