《养只猫》快速接入指南（Claude Code / Codex / Antigravity · 3 分钟本地 stdio）

本指南帮助你用 Claude Code、Codex 或 Antigravity（反重力） 直接连接本机《养只猫》的 stdio MCP 服务（复用你已有的 AI 订阅）。多个宿主只要指向同一个 DATA_DIR 绝对路径，即可实时共享同一份角色档案与 Memory Core 记忆账本。

零折腾方式：直接让 Agent 自动配置（推荐）

在你的 Write 仓库目录下打开 Claude Code、Codex 或 Antigravity，直接发送下面这段提示词让它自动探测路径并写入配置：

请帮我自动配置当前仓库的《养只猫》本地 stdio MCP 服务（名为 `write`），按以下要求操作：

1. 先检查本机 `node -v`（必须 >= 26.0.0）并获取 `node` 的绝对路径、当前仓库的绝对路径，以及 `DATA_DIR`（默认用 `<当前仓库绝对路径>/data`）；如果 `node_modules` 缺失请先运行 `npm ci`。
2. 务必使用 `node` 绝对路径 + `--experimental-strip-types` 直接启动 `<仓库绝对路径>/src/mcp/server.ts`，不要使用 `npm run mcp`。
3. 按本机已安装的宿主写入 MCP 配置，**保留原有配置，仅新增或更新 `write` 这一项**：
   - Claude Code：写入项目级 `.mcp.json` 或执行 `claude mcp add-json write ...`；
   - Codex：执行 `codex mcp add` 或安全编辑 `~/.codex/config.toml` 添加 `[mcp_servers.write]` 与 `[mcp_servers.write.env]`（`DATA_DIR`）；
   - Antigravity：安全编辑 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`），在 `mcpServers` 下添加 `write` 节点。
4. 在不修改原文件的前提下，检查是否需要把仓库根目录的 `SKILL.md` 安装到对应的全局 skills 目录。
5. 完成后打印实际写入的配置片段让我确认，并提醒我重启会话后验证连通性。


提示：自动配置完成后，务必重启一次宿主会话，新注册的 write MCP 工具才会加载生效。