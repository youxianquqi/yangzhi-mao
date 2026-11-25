# 养只猫：Agent 接入与离线自检

这是一份给本机 Agent 的初始化清单。从可信的 Write 源码目录执行；不需要 Rust、前端构建器或模型密钥来验证 MCP。

1. **检查工具链。** 在仓库根目录运行 `node --version` 和 `npm --version`，要求 Node.js 22 或更高版本。若缺少 Node、需要提权或需要改变系统配置，请先说明原因并交给用户确认。
2. **按锁文件安装并校验。** 有 npm 缓存时运行 `npm ci --offline`。若缺少缓存，先征得用户同意联网，再运行 `npm ci`；不要替换锁文件或添加依赖。执行 `npm run check`、`npm test`，两者均应在断网时通过。
3. **选定数据目录。** `DATA_DIR` 应指向本机、当前用户可写的可信绝对路径。源码版默认使用项目的 `data/`，Windows 桌面安装版默认使用 `%LOCALAPPDATA%\local.write.yangzhimao\data`；请将环境变量展开成绝对路径写进宿主配置。MCP 启动时会初始化所需目录，不必手造空 JSON。共享已有存档前先向用户确认路径；不要清空、覆盖或复制对话、插件文件及密钥。用于自检时优先使用单独的空目录。
4. **为宿主添加本地 stdio 服务。** 在 Codex、Claude Code 或 Gemini CLI 的 MCP 设置中，添加名为 `write` 的服务并选择 stdio。以下是配置要素；由宿主使用自己的 JSON/TOML 格式保存。文件路径改为上一步确认的实际绝对路径，不要把密钥放进配置。

   ```json
   {
     "command": "node",
     "args": ["C:/Code/Write/mcp/server.mjs"],
     "env": { "DATA_DIR": "C:/Users/you/AppData/Local/local.write.yangzhimao/data" }
   }
   ```

   让宿主直接启动 `node`，不要添加 shell 管道或在 stdout 打印日志。`npm run mcp --silent` 可在源码目录手动启动；普通 `npm run mcp` 的 npm 启动提示不属于协议，请勿把它接到宿主的 stdio。若需要编辑宿主全局配置或授予工具权限，先向用户确认。这个 MCP 不启动 HTTP，也不要通过代理暴露给网络。
5. **验证连通。** 让宿主连接 `write` 并调用 `list_characters`；空目录返回空角色列表也是成功。不想改宿主配置时，可在仓库根目录用 PowerShell 验证握手与五个工具的发现：

   ```powershell
   @'
   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"offline-check","version":"1"}}}
   {"jsonrpc":"2.0","method":"notifications/initialized"}
   {"jsonrpc":"2.0","id":2,"method":"tools/list"}
   '@ | node .\mcp\server.mjs
   ```

   异步 `tools/call` 由宿主或离线测试发出；要等到响应再关闭 stdin。

`list_characters`、`get_character` 和用户授权的角色卡导入不要求启用插件。`recall_context` 和 `propose_memory` 要求同一 `DATA_DIR` 在桌面设置中显式启用「经历记忆」(`memory-v1`)；`SAFE_MODE=1` 时不启用记忆工具。桌面和 MCP 可以共享同一数据目录，不需要再启动第二个桌面/浏览器后端。备份或迁移时先退出两个入口。MCP 本身不发起网络或模型请求，但宿主若使用在线模型，工具响应可能进入该模型的上下文；共享私有存档前请用户确认宿主的处理边界。Agent 接入后的使用规则见 [SKILL.md](SKILL.md)。
