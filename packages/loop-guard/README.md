# OpenCode Loop Guard

只对指定模型检测重复工具调用，不限制总步数。将此包目录的绝对路径放到 OpenCode `plugins` 列表末尾，直接加载 `src/index.ts`。

在 `~/.config/opencode/loop-guard.json`（遵循 `XDG_CONFIG_HOME`）配置：

```json
{ "models": ["example/Echo-*", "*/some-model"] }
```

按 `providerID/id` 全串匹配，区分大小写，`*` 可以跨 `/`。缺少文件或列表为空时不启用。修改后用 `/reload` 重新加载插件。

每个会话独立观察最近 24 条记录。同工具、同类输入、相同结果在第 6 次提醒，第 9 次起在执行前拒绝，第 12 次停止本轮。被拒绝的尝试也计数。新用户提示、进入空闲或切换模型后重置。

`compress` 例外：先交给 billion-context 执行，不检查输入或历史正文。收到 `[Compression refused:` 或 `[Compression FAILED` 回执中 `COMPRESS CIRCUIT BREAKER` 报告连续失败达到 3 次时，先在 `execute.after` 将回执缩短为 `Compression rejected. Stop compressing. Continue the original task.`。让工具正常结束并保存回执，等下一次主请求的 `session.context` 再中断。新用户输入、进入空闲或切换模型会取消待处理中断。其他失败、no-op 和成功回执保留原文。

所有停止条件都调用 OpenCode `session.interrupt({ sessionID, resume: false })`，原因写入服务日志。不修改工具列表、不伪造 HTTP 错误，也不自动续写。手动发送「继续」可重新开始。

普通工具只对部分追加日志的编号、时间做归一化。结果变化时重新计数。无法撤回已发出的并行调用，也无法判断输出不变的操作是否仍有外部进展；不建议对需要持续轮询的所有模型全局启用。
