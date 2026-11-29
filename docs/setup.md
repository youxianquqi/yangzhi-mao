# 《养只猫》本地 stdio 接入与后台任务指南

> **这份指南适合谁？** 正在把《养只猫》接到 Claude Code、Codex 或 Antigravity（反重力）的本机用户。做完下面两步，你就能直接用自己平时的 AI 聊天窗口陪角色说话；多个工具只要指向同一个 `DATA_DIR` 绝对路径，就能实时共享同一份角色档案与记忆账本。

## 第一步：一键启动与自动配置

在你的 Write 仓库目录下打开 Claude Code、Codex 或 Antigravity，**直接发送「启动养只猫」**即可——AI 会先检查是否已配置好，已就绪直接入戏，未就绪则自动配完，不再反复追问你。如果想把完整指令一次发给 AI，也可以直接复制下面这段：

```text
启动养只猫：先检查本机是否已完成当前仓库的 `write` 本地 stdio MCP 配置，再直接完成后续流程，不要中途反复向我确认：

1. **先查是否已就绪**：尝试调用 `write` MCP（如 `get_runtime_status` / `list_characters`）或检查当前宿主的 MCP 配置是否已正确指向当前仓库且 `node -v >= 26.0.0`、`node_modules` 存在。
   - **若已配置且可直接调用**：跳过安装与配置，直接读取角色并调用 `recall_context({ characterId, subject: "cat", query: "" })` 入戏开聊（若尚无角色，直接帮我创建或导入第一个角色）。
   - **若未配置或不完整**：直接按下方第 2–5 步一次性自动完成。
2. 检查本机 `node -v`（必须 >= 26.0.0）。若未安装或版本低于 26.0.0，直接通过系统包管理器（Windows 用 `winget`、macOS 用 `brew`，或 `nvm`）安装 Node.js 26 LTS（仅在遇到系统管理员确认弹窗时提示我点击允许）。就绪后获取 `node` 绝对路径、当前仓库绝对路径及 `DATA_DIR`（默认 `<当前仓库绝对路径>/data`）；缺失 `node_modules` 时直接运行 `npm ci`。
3. 使用 `node` 绝对路径 + `--experimental-strip-types` 直接启动 `<仓库绝对路径>/src/mcp/server.ts`，不要使用 `npm run mcp`。
4. 按本机实际安装的宿主写入 MCP 配置，**保留原有其他配置，仅新增或更新 `write` 这一项**。设置 `DATA_DIR`；若启用后台整理，再填写 `HOST_NAME`（稳定的宿主名称）与 `HOST_LOG_DIR`（已核实并授权读取的本机聊天日志绝对路径）。不要猜目录或把用户主目录当作日志来源。非安全模式下，服务启动会把来源去重登记到 `<DATA_DIR>/digest-sources.json`。按宿主规范启用仓库根目录的 `SKILL.md`：
   - Claude Code：写入项目级 `.mcp.json` 或执行 `claude mcp add-json write ...`（`env` 含 `DATA_DIR`、`HOST_NAME="claude-code"`、`HOST_LOG_DIR`）；
   - Codex：执行 `codex mcp add` 或安全编辑 `~/.codex/config.toml` 添加 `[mcp_servers.write]` 与 `[mcp_servers.write.env]`（`DATA_DIR`、`HOST_NAME="codex"`、`HOST_LOG_DIR`）；
   - Antigravity：安全编辑 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`），在 `mcpServers` 下添加 `write` 节点（`env` 含 `DATA_DIR`、`HOST_NAME="antigravity"`、`HOST_LOG_DIR`）。
5. 全部完成后仅做一次简短汇报：说明已配置完成；若当前宿主需要重启才能加载新 MCP 工具，只提醒重启一次会话即可直接开聊。
```

> **提示**：首次写入 MCP 配置（或刚装完 Node 26）后，多数宿主需要**重启一次会话**才能加载 `write` 工具。如果想提前自检代码，可在仓库根目录执行 `npm run check` 与 `npm test`（受限沙盒遇到 `spawn EPERM` 时可用 `npm run test:inproc`）。

## 第二步：按需启用后台记忆整理（无需配置定时任务）

日常陪聊时，前台会话**只在开场或跨天首次对话读一次快照**，当天普通对话不调用写工具，也不逐轮翻库；确需查证或用户明确要求记住时例外。

**无需额外配置任何系统定时任务（任务计划程序 / `launchd` / `crontab`）、无头 CLI 或宿主 Scheduled 面板**：
- 非安全模式下，任何 `verified` 的 `recall_context` 都可签发结构化 `sessionMatchToken` 并检查上次整理完成时间；宿主应把凭证保留在可扫描的工具记录中，不得把它写进角色回复。如果宿主不保留该工具记录，后台无法依靠凭证自动绑定这一会话。
- 首次尚无 `lastDigestAt`，或距上次完成已满 **24 小时**（`WRITE_DIGEST_INTERVAL_HOURS` 可覆盖），且未处于 15 分钟冷却期时，返回 `digestDue: true`，并在 `renderedContext` 末尾附内部标记。它只是到期信号，不代表已经发现增量；没有召回就不会自动派发。
- 宿主在具备并获准使用独立子代理时，照常回复前台，同时把整理交给子代理：按 [后台整理技能](../.agents/skills/write-memory-digest/SKILL.md) 执行 `fetch_pending_digest` → 按需查证与 `propose_memory` → `commit_digest_cursor`。不支持派发时，在另一个窗口手动要求整理即可；不用在陪聊窗口执行或注册循环任务。

> `archive_missing` 只清理确认已缺失的宿主日志监听条目，不删除已提交的账本记忆。未整理就删掉的宿主原话不能靠它补回。真实配置、日志和备份不要提交 GitHub（见 [提交范围](github-submission.md)）。

### 关于前后台同一条消息的去重与作用域约定

只要前后台都传入同一个 `sourceMessage: { host, sessionId, messageId }` 且处于同一 `longTermScope`（单线剧情统一显式传 `"branch"`，仅称呼/硬边界/跨线档案传 `"character_independent"`），前台即席记忆和后台整理从同一句原话截取的长短片段，只要在同一锚点下唯一构成子串包含关系，就归并到同一事项。没有稳定 `messageId` 时省略 `sourceMessage`，由后台用 `recall_context(subject: "user")` 先查证再提议。

## 常见问题排查

* **刚改完配置，工具列表里还是找不到 `write`？** 重启一次宿主客户端/会话；检查配置里是否误写了 `npm run mcp`（npm 的启动输出会污染 stdio 协议，必须直接用 `node --experimental-strip-types .../src/mcp/server.ts`）。

* **提示 `node` 版本过低？** 确认终端和宿主环境变量里的 `node -v` 均为 `26.0.0` 或更高版本，必要时在配置 `command` 中写明 Node 26 的绝对路径。

* **想临时只读检查，防止误写入？** 在服务环境变量中设置 `SAFE_MODE=1`，此时一切写工具都会被安全拦截，只读查询不受影响。

* **如何排查跨 Agent 或后台任务对记忆库的读写？** 查看 `<DATA_DIR>/logs/db-ops.jsonl`（仅记录时间戳、`clientSource`、操作名、耗时与计数等脱敏元数据，达到约 2 MiB 时轮转至 `db-ops.jsonl.1`，`SAFE_MODE=1` 下不写入）。

* **详细参数与错误码？** 参见 [Agent API](api-reference.md) 与 [技术架构](architecture.md)。
