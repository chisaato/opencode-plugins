# @misakacloud/openchamber-agy-acp

配套 `@misakacloud/opencode-agy-acp` 的 OpenChamber 伴生扩展，用于在 OpenChamber 中追踪 Antigravity (`update_steps`) 执行进度，并直观查看、切换与配置 Antigravity 隔离账号。

> **说明**：由于谷歌政策不明朗，配套的 `opencode-agy-acp` 与本扩展暂不发布到 npm。如需安装，请从源码构建后在 OpenChamber 中以本地目录形式安装。

## 提供能力

- **全局 AGY 账号页面（`page`）**：位于 OpenChamber 左侧全局页面栏（`AGY 账号`），提供：
  - 新建隔离账号、发起应用内 OIDC 登录（自动尝试打开浏览器授权页）或导入 Token、查询用量配额、切换当前账号、编辑别名或自定义 `HOME`、移除配置、复制终端 `HOME=... SSH_CONNECTION=... agy acp --login` 命令；
  - 配置**账号存储路径**（默认使用本机数据目录，详见[路径规则和旧版迁移](../opencode-agy-acp/README.md#多账号隔离存储路径与环境变量回填)）以及**自定义回填环境变量**、存在性自动探测与活跃会话用量自动同步开关。
- **OpenChamber 用量集成（`quota`）与状态栏展示**：注册为 OpenChamber 用量提供方（`ext-opencode-agy-acp`），可在 OpenChamber 用量页、Work Status / 顶栏及右侧会话侧栏展示当前激活账号的 Antigravity 配额窗口。
- **状态栏快速切换（`setStatusControls`）**：在 OpenChamber 状态栏与右侧折叠栏标题提供 `AGY` 下拉框，一眼看清当前账号并一键切换。
- **会话侧栏与扩展面板（`statusSection` & `panel`）**：专注实时跟踪当前会话的 **AGY Steps**（读取插件按会话独立落盘的 `steps/<sessionId>.json`；归档保留、删除会话即自动清理，并带过期清理），完整呈现 `pending` / `in_progress` / `done` / `skipped` / `failed` 五种状态、进度条与每次 `update_steps` 变更历史，不依赖 OpenCode 实验性任务开关。
- **聊天气泡美化（`tools`）**：为 `update_steps` 提供 `AGY Steps` 折叠卡片与 Markdown 任务清单渲染，替代原始裸 JSON。

## 本地构建与使用

1. 在仓库根目录安装依赖并构建：

```sh
bun install
bun run --filter ./packages/openchamber-agy-acp build
```

如需打包成 OpenChamber 扩展压缩包（默认读取 `package.json` 版本，也可用 `-- --version <semver>` 指定），可运行：

```sh
bun run --filter ./packages/openchamber-agy-acp package
# 或指定版本：
bun run --filter ./packages/openchamber-agy-acp package -- --version 0.1.0
```

打包后会在扩展目录生成 `openchamber-agy-acp-<version>.zip`，可用于直接导入 OpenChamber。

2. 在 OpenChamber 中加载本地扩展目录 `/path/to/opencode-plugins/packages/openchamber-agy-acp`（或导入打包生成的 `.zip`；扩展与 `opencode-agy-acp` 共享 `<OpenCode配置目录>/opencode-agy-acp.json`、`accounts.json`、`usage/` 配额缓存及 `steps/` 会话目录）。
3. 扩展支持在 **AGY 账号**页通过 **OIDC 登录** 直接触发 `agy acp --login` 并尝试打开外部授权页，也可复制隔离终端命令手动完成登录。
