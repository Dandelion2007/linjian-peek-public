# public v0.3.9.0 截图返回修复

- Cloudflare MCP 的 `peek_screen` 会在手机上传截图后直接返回 `image` 内容，不再只返回文字回执。
- `latest_screen` / `peek_screen` 返回结构统一为 `content: [{ type: "text" }, { type: "image" }]`，并附带 `structuredContent` 元数据。
- 避免外层处理时出现 `(x.content || []).filter is not a function`。
