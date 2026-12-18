# 时间戳 Python 插件示例

这是一个可复制的“输入驱动 Python action”模板：

- `manifest.json` 声明 `action` workflow 和 `python.execute` 权限；
- `main.js` 导出 `activate()`，在 `execute()` 中调用 `context.api.runPython()`；
- `python/main.py` 通过 JSON Lines 接收任务，返回 `result.items`；
- JS 检查响应的 `ok`，失败时抛出 `error`，成功时返回 `response.result`；
- 宿主会把每个 item 转成 `result`，因此按 Enter 选择某一项时会复制其 `data` 到剪贴板。

复制此目录后，至少需要修改 `manifest.json` 的 `id`、名称、关键词，以及 Python 的任务逻辑。

支持输入秒级或毫秒级时间戳转换为本地日期时间，也支持输入 `2026-12-18 17:44:02` 格式的日期时间转换为秒级时间戳。未指定时区的日期按电脑本地时区解析，转换结果显示在第一项，按 Enter 复制。
