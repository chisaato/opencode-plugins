# @misakacloud/openchamber-agy-acp

配套 `@misakacloud/opencode-agy-acp` 的 OpenChamber 伴生扩展，用于在 OpenChamber 中直观查看、切换与配置 Antigravity 隔离账号。

> **说明**：由于谷歌政策不明朗，配套的 `opencode-agy-acp` 与本扩展暂不发布到 npm。如需安装，请从源码构建后在 OpenChamber 中以本地目录形式安装。

## 提供能力

- **状态栏快速切换（`setStatusControls`）**：在 OpenChamber 状态栏直接显示 `AGY` 下拉框，一目了然并支持一键切换账号。
- **侧栏状态卡片（`statusSection`）**：展示当前账号别名、邮箱、登录状态、`HOME` 目录与快捷复制登录命令按钮。
- **完整管理面板（`panel`）**：
  - 新建隔离账号、编辑别名或自定义 `HOME`、移除配置、复制终端 `HOME=... SSH_CONNECTION=... agy acp --login` 命令；
  - 配置**账号存储路径**（相对路径默认从 OpenCode 配置目录往下算，也支持 `~/...` 与绝对路径）以及**自定义回填环境变量**、存在性自动探测开关。

## 本地构建与使用

1. 在仓库根目录安装依赖并构建：

```sh
bun install
bun run --filter ./packages/openchamber-agy-acp build
```

2. 在 OpenChamber 中加载本地扩展目录 `/path/to/opencode-plugins/packages/openchamber-agy-acp`（扩展与 `opencode-agy-acp` 共享 `<OpenCode配置目录>/opencode-agy-acp.json` 及 `accounts.json`）。
3. 扩展绝不会自动运行 `agy` 登录或拉起浏览器，新增未登录账号后请复制页面提供的命令并在终端手动完成登录。
