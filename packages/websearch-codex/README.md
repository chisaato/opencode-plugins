# @misakacloud/opencode-websearch-codex

OpenCode V2 插件：把 Codex 的网页搜索注册成 OpenCode 的 `websearch` provider（ID `codex`）。

它和主模型无关：即使当前对话跑在 Claude、Antigravity 或其他模型上，`websearch` 工具也会按自己的 provider 发起一次独立的 Codex 搜索请求。

## 两种后端

| 后端 | 何时使用 | 说明 |
| --- | --- | --- |
| `responses` | OpenCode 里已连接 OpenAI 账号 | 用当前 OpenAI 账号（ChatGPT 登录或 API key）调用 Responses 的 hosted `web_search`；`Sign in with ChatGPT` 的 token-sharing 凭据走公共 Responses API，旧 Codex 登录走 Codex 后端 |
| `cli` | 本机装有 Codex CLI | 起一次 `codex exec --json -c 'web_search="live"'`，让它搜索并把结果按 JSON schema 返回 |

默认 `backend: "auto"`：有 OpenAI 账号优先 `responses`，否则在找到 `codex` 可执行文件时用 `cli`。

## 安装

在 OpenCode 配置里加入本包，并选中 provider：

```jsonc title="opencode.jsonc"
{
  "plugins": ["/path/to/opencode-plugins/packages/websearch-codex"],
  "websearch": {
    "provider": "codex"
  }
}
```

可选配置：

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-plugins/packages/websearch-codex",
      "options": {
        // auto | responses | cli
        "backend": "auto",
        // 只用于 responses 后端；默认挑 Luna（便宜档），没有则最新的 GPT 模型
        "model": "gpt-6-luna",
        // 只用于 cli 后端；默认在 PATH 里找 codex
        "codexPath": "/usr/local/bin/codex",
        "timeoutMs": 60000,
        "name": "Codex"
      }
    }
  ]
}
```

修改配置后 OpenCode 会自动重载插件，不需要重启。

## 权限

搜索沿用 OpenCode 的 `websearch` 权限动作，资源是搜索查询。默认未显式允许时会询问。

## 限制

- `responses` 使用当前激活的 OpenAI 账号；切换账号后按 OpenCode 的凭据切换生效。
- `responses` 需要账号的模型列表里至少有一个 OpenAI 模型；ChatGPT 套餐只会列出 Codex 可用的模型，模型名不要带 `openai/` 前缀。
- `cli` 依赖本机的 `codex` 登录（`codex login`）。`codex exec --json` 目前只输出搜索查询，不输出原始结果列表，所以结果来自模型按 schema 返回的链接和摘要。
- 两种后端都只返回链接、标题和摘要，不抓取页面全文。
