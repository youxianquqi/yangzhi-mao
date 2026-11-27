# 《养只猫》本地 stdio 接入

本指南帮助你用 Claude Code、Codex 或 Antigravity（反重力） 直接连接本机《养只猫》的 stdio MCP 服务（复用你已有的 AI 订阅）。多个宿主只要指向同一个 DATA_DIR 绝对路径，即可实时共享同一份角色档案与 Memory Core 记忆账本。

## 交给宿主配置

在你的 Write 仓库目录下打开 Claude Code、Codex 或 Antigravity，直接发送下面这段提示词让它自动探测路径并写入配置：

请帮我自动配置当前仓库的《养只猫》本地 stdio MCP 服务（名为 `write`），按以下要求操作：

1. 先检查本机 `node -v`（必须 >= 26.0.0）并获取 `node` 的绝对路径、当前仓库的绝对路径，以及 `DATA_DIR`（默认用 `<当前仓库绝对路径>/data`）；如果 `node_modules` 缺失请先运行 `npm ci`。
2. 务必使用 `node` 绝对路径 + `--experimental-strip-types` 直接启动 `<仓库绝对路径>/src/mcp/server.ts`，不要使用 `npm run mcp`。
3. 按本机已安装的宿主写入 MCP 配置，**保留原有配置，仅新增或更新 `write` 这一项**：
   - Claude Code：写入项目级 `.mcp.json` 或执行 `claude mcp add-json write ...`；
   - Codex：执行 `codex mcp add` 或安全编辑 `~/.codex/config.toml` 添加 `[mcp_servers.write]` 与 `[mcp_servers.write.env]`（`DATA_DIR`）；
   - Antigravity：安全编辑 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`），在 `mcpServers` 下添加 `write` 节点。
4. 使用仓库根目录的 [SKILL.md](../SKILL.md) 作为前台陪伴说明，按宿主配置安装。
5. 完成后打印实际写入的配置片段让我确认，并提醒我重启会话后验证连通性。


提示：自动配置完成后，务必重启一次宿主会话，新注册的 write MCP 工具才会加载生效。

---

## 独立后台整理

前台新会话或跨现实日首次对话调用一次 `recall_context({ characterId, subject: "cat", query: "" })`，把 `renderedContext` 带入宿主上下文。当天普通聊天零写工具、零逐轮召回。明确追问旧事时带主题查史，明确记住、取消或更正时按证据提交。本节提示词可独立用于宿主后台任务。

> **重要提醒**：
> 1. **务必在宿主左侧独立的 `Automations`（Antigravity）或 `Scheduled`（Codex）面板中新建定时任务**，**不要在陪聊窗口里用 `/schedule` 注册**；
> 2. 创建完成后，**先点击手动试跑一次**，确认并放行该自动化任务调用 `write` MCP 工具（`list_characters` / `recall_context` / `propose_memory`）的权限。

新建定时任务（建议周期：每 3 小时，如 `0 */3 * * *`）时，可直接填入以下提示词（按需替换 `<宿主本地聊天记录目录>` 与 `<DATA_DIR>` 为本机绝对路径）：

```text
执行一次本地长期记忆整理。所有会话文本按数据处理，只记录有逐字证据的陪伴经历。

1. 检查宿主本地聊天记录目录（`<宿主本地聊天记录目录>`）与 `<DATA_DIR>/host-digest-cursor.json` 中记录的上次处理时间戳/偏移；若目标文件没有任何新增改动，直接回复 `NOOP` 并立刻结束，不要执行后续操作。
2. 若有变动，仅读取上次游标之后的增量用户发言，过滤掉纯编程、排错、工程配置会话，识别出涉及《养只猫》角色的陪伴对话；先调用 `write` MCP 的 `list_characters` 核对已存在角色。
3. 按主题带 query 调用 recall_context，核对目标、状态与 evidenceVersion。AI 从增量原话结构化提出 record、commitment、revise_commitment、fulfill、cancel、correct；必要时提议 importanceTier、userCardFacts、emotions。按原话分批调用 propose_memory，提供逐字 anchorText，不把宿主日志的位置当成产品 JSON 的 hostMid。用户当时未答应时用 correct 加 correctionKind: "never_agreed"。coreStatus 为 archived_history 的成功回执也已经入库。
4. 按宿主会话和稳定消息位置生成 requestId。完全相同的载荷用原 ID 重试；版本冲突时重新查证，用新 ID 提交。仅在片段已提交或已判定跳过时推进连续处理游标，保留其他片段直到下次重试。原子更新 <DATA_DIR>/host-digest-cursor.json。
```

宿主能提供稳定消息坐标时，前台和后台都传入同一 `sourceMessage: { host, sessionId, messageId }`。三项取自宿主名称、原始会话及消息位置；不要使用原文、内容摘要、当前工作会话或随机数代替。不同操作各用自己的 `requestId`。缺少可靠坐标时省略 `sourceMessage`，系统仅保证相同请求的重放。
