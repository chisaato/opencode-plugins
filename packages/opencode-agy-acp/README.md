# @misakacloud/opencode-agy-acp

OpenCode V2 插件：通过 AI SDK V3 (`aisdk:@misakacloud/opencode-agy-acp`) 直接桥接本机 `agy acp`（Agent Client Protocol），将 Antigravity（`agy`）作为独立 Provider 接入 OpenCode。

> **说明**：由于谷歌政策不明朗，该插件暂不发布到 npm。如需安装，请从源码运行。

与其他插件、客户端、多账号及会话机制的配合情况，见 [兼容性说明](./COMPATIBILITY.md)。

## 运行中交互

- AGY 主会话运行时，纯文本 steer 输入会立即发送到当前 ACP 会话，不等待当前回复结束；同一消息不会在后续模型步骤重复发送。发送失败或会话尚未就绪时保留正常排队行为。
- 带附件的输入由 OpenCode 正常排队、解析，不会只发送文字而丢掉附件。目前 ACP 提示转换支持内嵌图片；不支持的附件会明确报错。
- AGY 的 `elicitation/create` 选择题使用 OpenCode 原生 `question` 交互，支持单选、多选及自由填写。答案按原 schema key 和选项 ID 回传；空答案不会默认选中第一项，取消会回传 `cancel`。等待答案期间仍可停止当前运行。

## 前置条件

1. 本机已安装 Antigravity CLI（`agy >= 1.5.1`）。
2. 默认账号使用本机现有 `agy` 登录态；如需多账号并行，可创建隔离 HOME 账号并按提示在终端手动登录。

## 从源码安装与配置

1. 克隆仓库并安装依赖：

```sh
git clone https://github.com/chisaato/opencode-plugins.git
cd opencode-plugins
bun install
```

2. 在 OpenCode 配置文件（`opencode.json` 或 `opencode.jsonc`）的 `plugins` 中添加本地包路径：

```jsonc
{
  "plugins": [
    // 基础用法：直接填写本地源码包路径
    "/path/to/opencode-plugins/packages/opencode-agy-acp"
  ]
}
```

如需开启调试日志、指定账号存储路径或自定义回填环境变量，可改用对象形式传入 `options`：

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/packages/opencode-agy-acp",
      "options": {
        "debug": true,
        // 可选：省略时使用本机数据目录
        "storageDir": "~/agy-accounts",
        // 可选：仅当真实 HOME 下存在对应工具目录时自动探测回填（默认 true）
        "autoDetectExistingToolHomes": true,
        // 可选：额外回填的任意环境变量，支持 ~ 或 ${REAL_HOME} 展开为真实 HOME
        "env": {
          "MY_TOOL_HOME": "~/.mytool"
        },
        // 可选：是否透传本机 BillionContext HTTP 代理到 agy acp（默认检测到即开启）
        "billionContext": true,
        // 可选：是否在检测到 AGY Hindsight hook 时通过影子 --gemini-dir 去重（默认 true）
        "disableAgyHindsight": true,
        // 可选：是否通过影子 mcp_config.json 注入本地 OpenCode 子代理 MCP Bridge（默认 true）
        "subagentBridge": true,
        // 可选：AGY <-> OpenCode 子代理最大嵌套深度（默认 2，范围 1-5）
        "maxSubagentDepth": 2
      }
    }
  ]
}
```

修改后重启 / 重载 OpenCode 实例即可生效。

## 多账号隔离、存储路径与环境变量回填

- **隔离原理**：默认 `System Default` 直接复用本机当前已登录的 AGY 账号（不修改 `HOME`），从第 2 个添加的隔离账号起使用独立 `HOME` + `SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0"` 写入独立目录下的 `antigravity-oauth-token`。
- **动态环境变量回填**：不再硬编码强制注入固定的工具目录；默认仅当真实 `HOME` 下对应工具目录实际存在且父环境未设置时才回填（可通过 `autoDetectExistingToolHomes: false` 关闭），并支持通过 `env` 配置补充或覆盖你本机特有的任意环境变量。
- **本机数据**：共享配置仍在 `<OpenCode配置目录>/opencode-agy-acp.json`。`storageDir` 留空或为 `opencode-agy-acp` 时，账号、用量、会话步骤和附件默认存入 `$XDG_DATA_HOME/opencode-agy-acp`（通常为 `~/.local/share/opencode-agy-acp`），Windows 使用 `%LOCALAPPDATA%\opencode-agy-acp`。其他相对路径仍基于 OpenCode 配置目录；支持 `~/...`、绝对路径和 `OPENCODE_AGY_STORAGE_DIR` 覆盖。
- **旧版迁移**：不会自动搬动同步目录中的凭据。停止使用 agy 后，将 `<OpenCode配置目录>/opencode-agy-acp/` 的内容复制到本机数据目录，不要覆盖已有账号。将新 `accounts.json` 中指向旧目录下 `accounts/` 的 `home` 改为新路径，保留自定义外部路径。逐台确认账号可用后再清理旧目录，避免同步删除其他机器的数据。
- **登录与授权**：支持两种方式——在 OpenCode 连接或 OpenChamber **AGY 账号**页通过 `agy acp --login` 发起 Google OIDC 授权并尝试打开浏览器完成回调（`auto` / `oidc` 模式），或选择仅绑定并复制隔离环境变量的 `agy acp --login` 命令在终端手动执行（`bind` 模式）。

四端入口共享同一份配置与账号状态：

1. **OpenChamber 页面、状态栏与会话 Steps**：配套扩展 [`@misakacloud/openchamber-agy-acp`](../openchamber-agy-acp/README.md) 在左侧全局页面提供 **AGY 账号**管理（账号 CRUD、登录命令复制、存储路径与回填变量编辑），在状态栏与侧栏标题提供下拉秒切，并在右侧会话侧栏及扩展面板专注展示当前会话的 **AGY Steps** 进度。
2. **OpenCode Web / OpenChamber 原生连接**：在 Provider Connections 中选择 `Antigravity (ACP)` 绑定/切换账号别名。
3. **OpenCode TUI 与斜杠命令**：
   - TUI 模式下按 `Ctrl+P` 搜索 `Antigravity Accounts` 或输入 `/agy-account` 打开交互式管理弹窗（含「存储路径与环境变量设置」）；
   - 非 TUI / Web 聊天中可执行 `/agy-account list|use|add|rename|remove|env|config`。
4. **独立 CLI**：

```sh
bun run ./packages/opencode-agy-acp/src/cli.ts list
bun run ./packages/opencode-agy-acp/src/cli.ts config dir /path/to/storage
bun run ./packages/opencode-agy-acp/src/cli.ts config env MY_VAR=~/val
```

## 工作方式（原型说明）

- **协议桥接**：插件通过 `@opencode` AI SDK V3 接口（`aisdk:@misakacloud/opencode-agy-acp` / `AgyLanguageModel`）直连 `@agentclientprotocol/sdk` 拉起的 `agy acp --stdio` 子进程，不再需要本地 HTTP 中转代理，原生支持流式思考、工具调用状态/结果卡片与 `elicitation` 交互。
- **OpenCode 数据库持久化与中途切模型续接**：借助 OpenCode 插件存储（`ctx.storage`）持久化 `accountId + openCodeSessionID + cwd → agySessionId` 映射；进程重启或空闲回收后优先通过 ACP `loadSession` 恢复原会话。当同一 OpenCode 会话从其他模型中途切到 Antigravity 时，首个新建 AGY 会话会自动附带前置对话摘要上下文，后续轮次保持增量发送。
- **上下文窗口**：由于 `agy acp` 协议本身不返回模型 `context` 上限，模型默认上限保守设为 `510K`（`510_000`）。
- **与 BillionContext / Hindsight 条件共存**：
  - 由于走 AI SDK V3 直连 ACP（已下线本地 OpenAI HTTP 代理），OpenCode 侧针对 HTTP Provider 的 BillionContext 拦截不会误触发；同时 `extractAgyPromptFromV3` 会自动合并末尾连续 `user` 消息，保留 Hindsight 等插件注入的上下文。
  - 若检测到本机运行了真实 HTTP `BILLION_CONTEXT_PROXY`（非 `billion-context.inline`），插件会自动通过 `CLOUD_CODE_URL` / `--cloud_code_endpoint` 将 `agy acp` 的上游请求接入 BillionContext。
  - 若检测到目标账号 `.gemini/config/hooks.json` 挂载了 Hindsight hook，插件会按需生成只读影子 `--gemini-dir` 剥离其中的 Hindsight hook（不修改用户原 `~/.gemini`），保留全部登录态与 MCP 配置并避免双端重复检索记忆。
- **影子配置 MCP Bridge（AGY 调度 OpenCode 子代理）**：
  - 当 AGY 作为主会话或编排模型运行时，插件默认通过本地临时回环 TCP + stdio MCP (`opencode-subagent`)，以只读影子 `--gemini-dir/config/mcp_config.json` 的方式把 `opencode_list_agents` 与 `opencode_run_subagent` 注入当前 `agy acp` 会话，**不会修改用户真实的 `~/.gemini/config/mcp_config.json`，也不会影响日常独立使用 `agy` CLI / 桌面端**。
  - 内置 `maxSubagentDepth` 嵌套深度限制（默认 `2`）和父会话取消/中断透传，子会话结束后临时影子目录与闲置子进程会快速回收清理。可通过 `"subagentBridge": false` 关闭。
- **OpenCode 子代理选用 AGY 的动态目录与权限穿透注意**：
  - 插件会按 OpenCode 会话动态跟踪真实工作目录（适配 git worktree 子代理与 `session.moved`），子代理会话优先按更短的空闲 TTL（默认 2 分钟）回收后台进程。
  - **权限穿透注意事项**：当 OpenCode 的只读或受限子代理（如 `explore`、`plan` 等）配置了 `antigravity/*` 模型时，由于 `agy acp` 协议不允许外部禁用 AGY 的内置工具与系统提示词，ACP `requestPermission` 默认会放行 AGY 内部工具执行；因此 **AGY 内部的文件/命令工具会穿透 OpenCode 侧配置的只读权限限制**。如需严格强制只读/禁止写入，请为这类子代理指定原生 OpenCode 模型（如 Claude/DeepSeek/OpenAI 等）。
- **模型与思考等级**：后台探测 `agy` 支持的模型列表及 `thought_level`（映射为 OpenCode variants）；Orchestrator 系列模型在 `agy acp` 协议层不提供 `thought_level`，因此保留默认不传思考等级。
- **工具与权限（原型边界）**：由于 `agy acp` 不允许禁用内置提示词与原生工具，当前原型中工具调用由 `agy` 内部执行，ACP `requestPermission` 默认自动放行 `allow_once`。

## 日志与排障

OpenCode 不会将插件 `stderr` 写入 `opencode.log`。本插件会双写日志到独立文件：

- 日志路径：`~/.local/share/opencode-agy-acp/debug.log`（遵循 `XDG_DATA_HOME`）
- `warn` / `error` 级别默认始终落盘；`debug` 日志可通过配置 `"options": { "debug": true }` 或环境变量 `OPENCODE_AGY_DEBUG=1` 开启。

```sh
tail -f ~/.local/share/opencode-agy-acp/debug.log
```
