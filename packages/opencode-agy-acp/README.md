# @misakacloud/opencode-agy-acp

OpenCode V2 插件：通过本机 `agy acp`（Agent Client Protocol）与本地 OpenAI-compatible 代理桥接，将 Antigravity（`agy`）作为独立 Provider 接入 OpenCode。

> **说明**：由于谷歌政策不明朗，该插件暂不发布到 npm。如需安装，请从源码运行。

## 前置条件

1. 本机已安装 Antigravity CLI（`agy >= 1.5.1`）并已完成登录。
2. 注意登录态差异：`agy 1.5.14+` 在 SSH 会话下读取 token 文件，在本地桌面会话下读取系统 keyring，两者的登录态可能不同。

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

如需开启调试日志，可改用对象形式传入 `options.debug`：

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/packages/opencode-agy-acp",
      "options": {
        "debug": true
      }
    }
  ]
}
```

修改后重启 / 重载 OpenCode 实例即可生效。

## 工作方式（原型说明）

- **协议桥接**：插件通过 `@agentclientprotocol/sdk` 启动 `agy acp --stdio` 子进程，并使用本机 `127.0.0.1` 随机端口的 OpenAI-compatible HTTP 代理向 OpenCode 提供 `antigravity` Provider。
- **模型与思考等级发现**：加载后在后台自动探测 `agy` 支持的模型列表及各模型对应的 `thought_level`（映射为 OpenCode 的 model variants）；未显式选择 variant（`default`）时自动沿用 `agy` 默认值。
- **工具与权限（原型边界）**：由于 `agy acp` 不允许禁用内置提示词与原生工具，当前原型中工具调用由 `agy` 内部执行，ACP `requestPermission` 默认自动放行 `allow_once`。

## 日志与排障

OpenCode 不会将插件 `stderr` 写入 `opencode.log`。本插件会双写日志到独立文件：

- 日志路径：`~/.local/share/opencode-agy-acp/debug.log`（遵循 `XDG_DATA_HOME`）
- `warn` / `error` 级别默认始终落盘；`debug` 日志可通过配置 `"options": { "debug": true }` 或环境变量 `OPENCODE_AGY_DEBUG=1` 开启。

```sh
tail -f ~/.local/share/opencode-agy-acp/debug.log
```
