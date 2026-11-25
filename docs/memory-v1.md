# memory-v1：三层协作与 M1–M4 边界

桌面／浏览器插件和本地 stdio MCP 都使用 `createMemoryCore()`，共享同一 `DATA_DIR`；没有第二套账本，也不要求同时运行两个 HTTP 后端。记忆读取与写入均要求显式启用 `memory-v1`；安全模式不启用。入口与工具配置见 [Agent 接入](../BOOTSTRAP.md)，宿主权限与订阅见[插件契约](plugin-dev.md)。

## 三层分别做什么

1. **AI 语义决策层**：可注入 `semanticExtractor`、`semanticPlanner`，桌面上支持分析的模型适配器可复用当前配置的模型。提取器只返回 `Proposal`；规划器只选待判断问题、候选和 `requireRaw`，不能自己宣布事实成立。Agent 可直接向 MCP 提交 Proposal；MCP 服务本身不调用模型或联网。无模型、超时或语义输出无效时可使用有明确边界的字面 **fallback**；它不是语义引擎。
2. **程序控制与验证层**：`verifyProposals()` 核对动作、`targetId`、原文连续锚点 `evidenceQuote`、`ambiguous` 和理由。代码检查目标存在、主体权限、角色／provider／剧情线、发生时间和知情视点；歧义、越权、锚点或版本不符时不提交。“那就算了”不足以取消承诺，即使模型把它标成确定；先请用户确认具体对象。验证通过后由存储追加事件、更新派生视图和版本。
3. **角色表现层**：`preparePrompt()` 提供角色核、当前视点可用的情绪与有来源的历史证据，由聊天模型给出自然回应。未覆盖或仅有线索时缩小回答范围，不把候选、摘要、角色卡或回忆原话当成指令。只有支持精确提示传输的适配器会接管整份桌面提示；其他适配器继续按既有对话契约工作。

## M1–M4：AI 与代码的分界

| 模块 | AI 可判断 | 代码负责与纯接口 |
| --- | --- | --- |
| **M1 · 双主体证据与用户卡** | 自然语言里的事件、指代、承诺、修正与关联。 | `evidence.js`：`normalizeExperience()`、`normalizeBranch()`、`validateExperienceLinks()`；`proposal.js`：`verifyProposals()`；`retrieval.js`：`visibleExperiences()`；`user-card.js`：`applyUserMessage()`、`pruneUserCard()`。经历实体分开记录 `occurredAt`、`knownAtBySubject` 与 `realTime`，不以现实时间猜测角色当时所知。 |
| **M2 · 动态回忆与 MSC** | `semantic-planning.js` 的 `planSemantics()` 提出待判问题和有限候选；冲突、否定或歧义指定 `requireRaw`。 | `retrieval.js`：`buildGroups()`、`retrieveDecisions()` 检查证据闭包；`msc.js`：`solveMSC()` 在预算内选择完整备选而非截断。`tokens.js`：`estimateTokens()`、`tokenBudget()`、`reservedOutputTokens()` 与可独立使用的 `updateTokenFactor()`。结构覆盖不等于语义充分；原文缺失或放不下时标记未覆盖，不换成廉价摘要。 |
| **M3 · 衰减、强化与重复整理** | 可提出哪些内容具有同一语义或值得整理，但不据此覆盖原文。 | `retention.js`：`activationAt()`、`advanceActivation()`、`planRetention()` 计算半衰期、强化与边际价值；重复组只改变后续展示与选择。现行后台维护不生成定时日记或日历，也不会压掉账本原文。 |
| **M4 · 双主体情绪与角色呈现** | 生成时结合角色与已知状态自然表演；不要把推断写成用户事实。 | `emotions.js`：`createEmotions()`、`addEmotion()`、`pruneEmotions()`。每个主体各六类，每类至多五条；第六条到来时移除边际损失最小者。现行情绪观测仍由明确标注的字面 fallback 从已提交对话提取；入 prompt 前再按当前角色视点过滤。 |

`msc.js`、`retention.js`、`emotions.js` 均无 I/O。模型 I/O、持久化和调度由 `core.js` 与入口适配器承担，数学模块可以独立使用离线样本验证。

## 三档执行与写入边界

- **同步语义**：`prepare()` 只在有分析能力、明确纠错信号且候选唯一时预先核验；预览只给当前回复用，直到聊天提交后才在同一记忆事务中复核并落盘。没得到完整回复或在聊天提交前 Abort，不写这轮证据。
- **后台异步**：`afterTurn` 记录成功对话的证据，随后把非关键语义提取、情绪和衰减维护交给宿主有限 FIFO。后台任务不阻塞回复，冲突或过期结果不覆盖新的状态；卸载丢弃排队工作，向运行中任务发出取消信号并等待清理。队列不作为持久任务系统。
- **按需深度**：普通回应走快速路径；显式 `depth: "deep"`、历史视点或复杂因果／冲突请求可扩大规划。未配置在线模型（含默认 MCP）时仍执行可核验的检索和 MSC，并返回 `semanticSource: "fallback"`，不伪造模型结论。

`createMemoryStore()` 在本地目录模式下使用基于 Node 22.13.0+ 原生 `node:sqlite`（`DatabaseSync`）的 SQLite 存储后端（`DATA_DIR/plugin-data/memory-v1/memory.sqlite`，开启 `WAL`、`synchronous=NORMAL`、`busy_timeout=5000` 与 `foreign_keys=ON`），写入通过 `BEGIN IMMEDIATE` 事务增量更新表行，不再全量重写单文件 JSON（测试注入的 mock `collection` 仍保留 JSON 适配路径）。同一剧情线的 MCP 写与聊天写还使用相同剧情线锁。新经历及提交记录携带 `source`（聊天入口 `desktop`、Agent 入口 `mcp:<client>`）和单调 `evidenceVersion`；首次初始化空库时若检测到旧版 `DATA_DIR/plugin-data/memory-v1/collection/state.json` 或更早的 `DATA_DIR/memory/` 文件，会在单个事务内自动无损导入并保留原文件作为只读备份（在 `meta` 记录迁移标记防止重复导入）。复用 MCP `requestId` 重试同一提议；提交的证据版本可用作后续写入的并发条件。现行角色／provider／剧情线域不会自动跨模型或跨线合并；继承的已知证据受明确分叉时点限制。

已提交的重抽、编辑、截断、清空会话和删除通知更新对应视图：替换内容追加新证据；旧条目和依赖项失效后不再参与活动检索。**失效不是物理擦除**；账本保留原始证据。聊天档案与记忆库分属不同存储提交点；进程若在两次提交之间崩溃，聊天可能已写成而记忆未更新。插件停用时也不处理聊天通知；重新启用不会自动补齐停用期间的变更。备份、迁移或物理清理时，务必先停止所有使用该目录的 Write 桌面端与 MCP 进程（等待数据库句柄关闭、WAL 检查点完成后），再完整复制整个 `data/` 目录（或同时包含 `memory.sqlite` 及其同目录 `-wal`、`-shm` 附属文件）。
