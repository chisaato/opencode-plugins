# AGY ACP 插件（`opencode-agy-acp`）后续接管 Handoff

- **来源会话**：`fd11d3e9-53bd-4e40-9f2d-87a6e64bfa87`（2026-12-10）
- **涉及包路径**：`packages/opencode-agy-acp`（关联同仓：`packages/mux`、`packages/mux-core`）
- **当前状态**：`packages/opencode-agy-acp` 工作区已有大量未提交的在研改动（accounts/OIDC/usage、question-bridge、steer 等），本次排查未改动仓库内任何源码。

---

## 一、本次实测发现的 AGY ACP 侧问题

### 1. OpenCode / OpenChamber 工具（Code Mode）“看得到名录、调不到工具”

- **现象**：
  - OpenCode 注入给 AGY 会话的系统提示词中包含 `# Code Mode` 工具目录（`opencode` 8 个工具、`openchamber`、`openchamber_knowledge`、`openchamber_memory`、`openchamber_terminal`、`openchamber_usage`、`openchamber_web`、`mux_*`、`magpie`、`frida-mcp` 等），说明里要求仅通过 `execute` 工具调用。
  - 但实际传给 AGY 模型的工具声明里**没有 `execute` 工具**，这批工具也没有通过常规 MCP 暴露给 AGY。
- **代码现状**：
  - `packages/opencode-agy-acp/src/index.ts:229-249` 与 `packages/opencode-agy-acp/src/mcp/bridge-server.ts:233` 目前只通过影子目录（`prepareShadowGeminiDir`）的 `mcp_config.json` 注入了 `opencode-subagent`（提供 `opencode_list_agents`、`opencode_run_subagent` 两个 Eager MCP 工具）。
  - `packages/opencode-agy-acp/src/acp/client.ts:265,319,347` 传给 ACP `newSession` / `loadSession` 的 `mcpServers` 固定为 `[]`。
  - 影子配置目录（如 `/tmp/opencode-agy-acp-shadow/<hash>/antigravity-cli/mcp/`）下能看到 `opencode-subagent/`（实际生效）和遗留的 `opencode-bridge/opencode_subagent.json`（未挂载）。
- **后续可选方向**：
  1. 在 `bridge-server.ts` / `stdio-server.mjs` 扩展宿主 MCP 桥接，把宿主侧专属工具（如 `openchamber_*`、`mux_*`、`opencode` session/worktree，或 `execute` 沙箱）真正暴露给 AGY；或
  2. 在传给 AGY 的提示词组装阶段过滤掉不可用的 `# Code Mode` 提示段，避免模型看到却无法调用、或误以为自己有 `execute`。

### 2. OpenCode 中途重启与交互卡死风险

- **实测事件**：在本次排查中曾发生一次 OpenCode 服务重启，AGY 侧收到系统通知 `[Notice] All your subagents and background tasks have been stopped due to server restart`，正在运行的 AGY 子代理（`28ebe5a8-bb16-49f6-b519-77ff6fdc8b35`）被直接中止；同时用户侧反馈怀疑会话在 OC 里卡死，切回终端继续。
- **重点排查入口**：
  - `packages/opencode-agy-acp/src/acp/client.ts`（ACP stdio 子进程生命周期、流事件处理与超时）
  - `packages/opencode-agy-acp/src/acp/pool.ts`（会话池复用、空闲回收、重启后 `loadSession` 恢复）
  - `packages/opencode-agy-acp/src/aisdk/language-model.ts`（AI SDK 流式转换与中断恢复）
  - `packages/opencode-agy-acp/src/acp/question-bridge.ts`、`src/acp/steer.ts`（未提交的新增交互桥接逻辑）

### 3. 影子目录与终端无缝接管说明（已验证可用）

- `prepareShadowGeminiDir`（`packages/opencode-agy-acp/src/acp/shadow-gemini.ts:157-205`）会将 `~/.gemini/antigravity-cli` 等目录软链进 `/tmp/opencode-agy-acp-shadow/<hash>/`（仅隔离 `config/hooks.json` 与 `config/mcp_config.json`）。
- 因此 OpenCode 发起的 AGY 会话 DB 实际直接落盘在 `~/.gemini/antigravity-cli/conversations/<sessionId>.db`，在终端用 `agy -r <sessionId>` 即可直接接管，无需额外指定 `--gemini-dir`（根命令 `agy` 本身也无 `--gemini-dir` 参数，该参数仅在 `agy acp` 子命令下存在）。

---

## 二、附：同仓 `mux` / `mux-core` 的 `zsh` 驻留堆积问题（备忘）

在本次内存与进程排查中同步确认了同仓 `mux` 插件的 Shell 堆积链路，留作后续一并优化的参考：

- `packages/mux-core/src/manager.ts:91`：`keepShellOnExit !== false` 默认开启驻留 shell。
- `packages/mux-core/src/backend.ts:193-215` & `61-90`：一次性 `mux_run_build` 跑完后原地执行 `ZDOTDIR=... exec "$__oc_shell" -i`，并 `source ~/.zshrc` 加载 Powerlevel10k；每个完成任务的 pane 固定驻留 **1 个主 `zsh -i` + 3 个 `PPID=6233` 的 p10k/gitstatus worker**。
- `packages/mux-core/src/manager.ts:242-246`：仅当 `(role, name, cwd)` 全同才复用 pane，不同 `name` 即调 `packages/mux-core/src/tmux.ts:318-330` 新建 tmux window（实测单项目 `oc-qbittorrent-shieldedition-aeb8da54` 堆积 38 个已完成但仍驻留 `zsh` 的窗格）。
- `packages/mux/src/index.ts:43-59` 无退出/空闲自动回收；`packages/mux-core/src/tmux.ts:229-234` 的 `pane-died` hook 因最终变成了常驻交互 `zsh` 永不触发；`packages/mux-core/src/manager.ts:412-420` 的 `mux_clean_history` 默认 `includeShell !== true` 会跳过 `shell=true` 的任务。
