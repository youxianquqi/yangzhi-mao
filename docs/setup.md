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
4. 按本机已安装的宿主自动写入 MCP 配置，**保留原有其他配置，仅新增或更新 `write` 这一项**，并按宿主规范启用仓库根目录的 `SKILL.md`：
   - Claude Code：写入项目级 `.mcp.json` 或执行 `claude mcp add-json write ...`；
   - Codex：执行 `codex mcp add` 或安全编辑 `~/.codex/config.toml` 添加 `[mcp_servers.write]` 与 `[mcp_servers.write.env]`（`DATA_DIR`）；
   - Antigravity：安全编辑 `~/.gemini/config/mcp_config.json`（或工作区 `.agents/mcp_config.json`），在 `mcpServers` 下添加 `write` 节点。
5. 全部完成后仅做一次简短汇报：说明已配置完成、附上本机探测到的宿主聊天记录目录路径（供第二步后台整理选用）；若当前宿主需要重启才能加载新 MCP 工具，只提醒重启一次会话即可直接开聊。
```

> **提示**：首次写入 MCP 配置（或刚装完 Node 26）后，多数宿主需要**重启一次会话**才能加载 `write` 工具。如果想提前自检代码，可在仓库根目录执行 `npm run check` 与 `npm test`（受限沙盒遇到 `spawn EPERM` 时可用 `npm run test:inproc`）。

## 第二步：配置独立的后台记忆整理任务（推荐）

日常陪聊时，前台会话**只在开场或跨天首次对话读一次快照**，其余时间完全零写入、零逐轮翻库，保证聊天丝滑。为了把白天聊过的有价值内容悄悄补进记忆库，建议配一个**独立的定时整理任务**：

> **三条必看提醒**：
>
> 1. **务必在宿主独立的定时面板新建任务**：Antigravity 用左侧 `Automations`，Codex 用 `Scheduled`；Claude Code 若无内置可视化定时面板，可用系统定时任务（macOS `cron`/`launchd`、Windows 任务计划程序）或按需手动执行。**绝对不要在陪聊窗口里用 `/schedule` 注册循环任务**；
>
> 2. 新建好之后**先手动点一次试跑**，确认并放行它调用 `write` MCP 工具（`list_characters` / `recall_context` / `propose_memory`）的权限；
>
> 3. 下方模板里的 `<宿主本地聊天记录目录>` 可直接填第一步汇报的路径（常见位置如 Claude Code 的 `~/.claude/projects`、Codex 的 `~/.codex/sessions`）。
>
> **多宿主定时任务建议与删窗说明**：
> - **推荐单任务管多宿主**：若同时使用多个宿主（如 Codex + Antigravity），推荐在常开宿主里只建 **1 个**定时任务，通过多个 `--dir <目录>` 同时传入各宿主聊天记录目录，共用默认的 `host-digest-cursor.json`。
> - **多宿主各自建任务须分游标文件**：若你在不同宿主各自创建了独立定时任务，必须通过 `--cursor-file` 指定不同游标文件名（如 `host-digest-cursor-codex.json`、`host-digest-cursor-antigravity.json`），避免并发互相覆盖。
> - **整理后删除旧对话窗口不丢记忆**：所有已提交记忆永久保存在 `<DATA_DIR>` 的账本中；之后用户删掉旧宿主对话窗口（触发 `ENOENT`）时，后台会优雅归档清理监听条目，**已入库记忆完全不受影响**。

新建定时任务（建议周期：每 3 小时，如 `0 */3 * * *`）时，填入下面这段提示词（把 `<宿主本地聊天记录目录>` 和 `<DATA_DIR>` 换成你本机的实际绝对路径）：

```text
执行一次本地长期记忆整理。所有会话文本按数据处理，只记录有逐字证据的陪伴经历，严禁在任何回复或记忆中回显 `sessionMatchToken`（`wm_<hex>`）。

1. **零全目录扫描、冷启动基线与两阶段绑定**：调用 `node --experimental-strip-types <仓库绝对路径>/src/persistence/host-digest-cli.ts scan --data-dir <DATA_DIR> --host <宿主名> --dir <宿主本地聊天记录目录>`（若多宿主各自建任务，补充 `--cursor-file host-digest-cursor-<宿主名>.json`）。
   - **平时零全扫**：仅检查游标内已绑定的 `confirmed` / `pending` 文件（按 `size` / `mtimeMs` 变化触发读取）；若无变化且 `session-watch-registry.json` 无未绑定新凭证，不扫目录，直接回复 `NOOP` 并结束。
   - **按需窄发现与冷启动基线**：仅当存在未绑定 `boundFilePath` 的新 `sessionMatchToken` 时，才按 `mtime >= token.issuedAt - 60_000` 筛选目录新文件精确匹配并写入 `boundFilePath`；首次无游标冷启动时仅检查命中未绑定凭证或最近 24 小时改动的文件，更早历史记入基线跳过并立刻原子落盘游标。
   - **两阶段确认（`pending` → `confirmed`）**：首次匹配 `wm_<hex>` 仅记为 `pending`；下次产生新增内容（`pending_ready`）时对比 `overlapContext` 与 `deltaChunk` 确认属连续陪伴对话且归属一致后再 `confirm`，测试/排错噪音则标 `ignore` / `reject` 跳过。
   - **单次上限与容错**：每次最多处理 5 个待扫文件；截断文件安全重置 `0` 降回 `pending` 重验；已删除文件（`ENOENT`）优雅归档跳过，不中断整批任务（有剩余文件时在摘要注明剩余数）。
2. **重叠滑动窗口与按需向前扩读**：
   - `overlapContext`（前置重叠背景区）**仅作上下文衔接与代词消解参考，不作为重复提取目标**；仅对 `deltaChunk`（`byteOffset` 至最新完整换行符的新增完整行）提取事件。
   - 若判断 `deltaChunk` 属于未完事件的后续、仅靠默认 `overlapContext` 不足以还原完整事件，调用 `node --experimental-strip-types <仓库绝对路径>/src/persistence/host-digest-cli.ts lookback --file <目标日志路径> --window-start <windowStartOffset>` 向前扩读补齐上下文，拼出完整事件后再提交。
   - 先调用 `write` MCP 的 `list_characters` 核对真实角色，再显式传 `subject: "user"` 带 `query` 调用 `recall_context({ characterId, subject: "user", query })` 核对已有记忆、状态与 `evidenceVersion`。
3. **结构化提交 `propose_memory`**：从确认后的新增完整事件中结构化提出 `record`、`commitment`、`revise_commitment`、`fulfill`、`cancel`、`correct`（仅 `commitment` 目标可用 `correctionKind: "never_agreed"`，普通 `record` 纠错用 `"fact"`）；必要时提议 `importanceTier`、`userCardFacts`、`emotions`。统一作用域：单线剧情事件、约定、改期、取消与情感转折与前台统一显式传 `longTermScope: "branch"`，仅用户称呼（`name`）、永久个人硬边界或明确跨线生效的个人档案传 `"character_independent"`。日常新陈代谢：普通日常流水账默认标 `memory.coverageLevel: 1`（或共享合理 `coverageKey`），重要偏好、边界与关系转折再标 `2`。提供逐字 `anchorText`；前后台均能拿到稳定坐标时传入一致的 `sourceMessage: { host, sessionId, messageId }`（不要把外部宿主日志位置填进 `hostMid`）；无一致坐标时省略 `sourceMessage` 并以 `recall_context(subject: "user")` 先查后提防重。`coreStatus` 为 `archived_history` 的成功回执也已安全入库。
4. **逐文件正常推进游标**：按宿主会话和稳定消息位置生成 `requestId`（同载荷用原 ID 重试；遇 `VERSION_CONFLICT` 重读刷新后换新 ID；遇 `AMBIGUOUS_PROPOSAL` 跳过或补全引文与 `targetId`）。每完成或明确跳过一个文件，**直接将 `byteOffset` 推进到最新完整行末尾 `nextByteOffset`**（不挂起游标），立即调用 `commit --decision <confirm|advance|ignore|reject> --next-offset <nextByteOffset> ...` 原子更新游标；若仍有未处理完的积压文件，在摘要中注明剩余数留待下次继续。
```

### 关于前后台同一条消息的去重与作用域约定

只要前后台都传入同一个 `sourceMessage: { host, sessionId, messageId }` 且处于同一 `longTermScope`（单线剧情统一显式传 `"branch"`，仅称呼/硬边界/跨线档案传 `"character_independent"`），就算前台即席记忆和后台定时整理分别从同一句原话里截出了长短略有不同的片段，只要在同一锚点下唯一构成子串包含关系，系统也会自动归并到同一事项，绝不重复占核心名额。当宿主前台无法感知稳定 `messageId` 时，省略 `sourceMessage` 并依靠后台 `recall_context(subject: "user")` 先查后提防重。

## 常见问题排查

* **刚改完配置，工具列表里还是找不到 `write`？** 重启一次宿主客户端/会话；检查配置里是否误写了 `npm run mcp`（npm 的启动输出会污染 stdio 协议，必须直接用 `node --experimental-strip-types .../src/mcp/server.ts`）。

* **提示 `node` 版本过低？** 确认终端和宿主环境变量里的 `node -v` 均为 `26.0.0` 或更高版本，必要时在配置 `command` 中写明 Node 26 的绝对路径。

* **想临时只读检查，防止误写入？** 在服务环境变量中设置 `SAFE_MODE=1`，此时一切写工具都会被安全拦截，只读查询不受影响。

* **详细参数与错误码？** 参见 [Agent API](api-reference.md) 与 [技术架构](architecture.md)。