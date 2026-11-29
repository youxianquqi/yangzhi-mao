# 《养只猫》技术架构

《养只猫》面向本机单用户提供长期陪伴记忆服务。用户在自己习惯的 AI 宿主（Claude Code、Codex、Antigravity 等）里聊天，宿主调用用户配置好的大模型并维护当前会话；记忆服务使用 **Node.js 26 LTS（`>=26.0.0`）**、TypeScript、MCP SDK v2 与 SQLite WAL，通过本机 **stdio** 入口（[server.ts](../src/mcp/server.ts)）暴露 10 个工具，**不开放任何网络端口**，所有数据均保存在本机 `DATA_DIR` 中。多个宿主只要指向同一个 `DATA_DIR` 即可共享长期记忆，各自聊天窗口内的即时对话保持独立。

> **核心设计直觉**：**让 AI 宿主专心陪聊与理解语义，让本机服务专心把关事实、视点与账本。** 平时闲聊不打扰数据库，后台整理可以异步慢慢补；但只要有一条记忆要入库或改状态，就必须能追回逐字原话，并确保猫只能看到它此刻有权知道的证据。

---

## 1. 模块分工与数据边界

```mermaid
flowchart TB
    Host["前台 Agent 宿主"]
    Job["宿主独立后台任务"]
    Logs["宿主本地会话记录"]
    Mcp["stdio MCP (src/mcp/)"]
    Memory["Memory Core (src/memory/)"]
    Store["持久化门面 (src/persistence/)"]
    Json["JSON 角色与聊天分片"]
    Sqlite["SQLite WAL 记忆账本"]
    Host -->|"开场快照或按需查史/写入"| Mcp
    Mcp -->|"到期信号，由宿主决定派发"| Job
    Logs -->|"由增量扫描读取"| Mcp
    Job -->|"subject='user' 查证并批量提议"| Mcp
    Mcp --> Memory
    Mcp -->|"角色与剧情线"| Store
    Memory --> Store
    Store --> Json
    Store --> Sqlite
```

| 分层 | 入口 / 路径 | 核心职责（做什么） | 明确不管什么 |
| --- | --- | --- | --- |
| **Agent 宿主 / 后台子代理** | 外部客户端 | 调用用户模型、承接当天聊天、安装陪伴规范；收到 `digestDue: true` 时在后台派发独立子代理读取本地日志增量并提交整理 | 不直接读写 SQLite 或绕过门面改 JSON |
| **MCP 协议层** | [tools.ts](../src/mcp/tools.ts)（`src/mcp/`） | 暴露 10 个 stdio 工具、Zod 严格校验、把报错统一脱敏为结构化 `INVALID_INPUT`（含精确 `field` 路径）、拦截 `SAFE_MODE=1` 写入、停机时优雅排空在途请求 | 不做语义提取，不猜测用户意图，不 `spawn` 外部进程 |
| **记忆核心** | [core.ts](../src/memory/core.ts)（`src/memory/`） | 核验逐字原话与目标唯一性、按双主体与分叉视点裁剪可见性、解算有效状态与 `K=100` 容量竞争、按 L0–L3 分级装配上下文；召回拆分为 [recall.ts](../src/memory/recall.ts)、[recall-select.ts](../src/memory/recall-select.ts)、[recall-render.ts](../src/memory/recall-render.ts) | 不调用大模型，不用正则表达式代替 AI 语义理解 |
| **持久化门面** | [facade.ts](../src/persistence/facade.ts)（`src/persistence/`） | JSON 原子存储与历史归档分片、跨进程互斥锁、SQLite WAL 账本、FTS5/Bigram 索引同步及跨存储只读屏障 `read_both()`（[coordinator.ts](../src/persistence/coordinator.ts)）与显式对账 | 不把搜索索引初筛结果直接当作最终事实 |

### 三层存储与“三种价值”分离

- **宿主聊天日志与凭证表**：日常陪聊原话由宿主自己保管；`recall_context` 签发的 `sessionMatchToken`（`wm_<hex>`）登记于 `DATA_DIR/session-watch-registry.json`，后台监听与两阶段字节游标保存在 `DATA_DIR/host-digest-cursor.json`（多宿主各自设任务时可分文件）。平时零全目录扫描，仅在存在未绑定凭证时按 `issuedAt - 60_000` 窄发现新窗口；只要宿主能给出稳定消息坐标，前后台就共用 `sourceMessage: { host, sessionId, messageId }`（本地 JSON 聊天消息可用 `hostMid` 归一化）认出同一条发言。
- **`DATA_DIR` 下的 JSON**：保存实例元信息 `instance.json`、角色与剧情线主档，以及不可变归档分片。每次 `turn` 按完整一轮原子提交，每条消息分配不可复用的内容版本 ID `mid`。
- **`memory/memory.sqlite`（SQLite WAL）**：保存 `experiences`（原文锚点、事件类型、双时钟坐标与 `long_term_scope`）、`experience_edges`（分离 `hard_proof` 硬证明、`effect` 状态变化与 `soft_link` 语义关联）、`memory_items`（`K=100` 核心池资格）、`receipts`（幂等收据）及可随时从 JSON 重建的定位与搜索索引。

> **状态与价值解耦**：改期不是“涂改”旧记录，而是新增一条带时间线和效果边的“改期经历”挂在原事项上。系统把三件事彻底拆开：**长期保留价值 $L_i$** 决定哪些事项留在 $K=100$ 核心池、**快照价值 $R^{\mathrm{snapshot}}$** 决定开场快照要不要主动带入、**查询价值 $R^{\mathrm{query}}$** 决定追问旧事时从全量历史取哪些证据（数学定义见 [记忆数学模型](memory-model.md)）。因此“现在约在哪天”由可见状态边推导，“下次开场要不要带入”由核心资格决定，改过三次时间的约定仍然只占 1 个核心名额。

---

## 2. 什么时候调用记忆服务？

| 时机 | 宿主行为 | 核心效果 |
| --- | --- | --- |
| **开场 / 跨日首轮** | 传空 `query` 调用 `recall_context`（默认 `subject: "cat"`） | 按 L0→L1→L2 分级装配快照，保住称呼、人设、边界与活跃约定，不把未提话题堆满上下文 |
| **当天普通陪聊** | 完全沿用宿主上下文 | 零写工具、零逐轮召回，回复流畅无延迟 |
| **明确追问旧事** | 带具体 `query` 与可选 `viewpoint` 查史（L3） | 跨全部可见历史（含退档记忆与归档聊天分片）检索并补齐证据闭包；最高返回 `sufficient_approx` |
| **明确要求记住 / 纠错** | 提交逐字 `anchorText` 提议（`subject: "user"`） | 核验后原子落盘并回传 `affectedSummary`，当前会话立即更新理解 |
| **后台子代理整理** | 收到 `digestDue: true` 后由宿主派发，或在独立窗口手动调用 `fetch_pending_digest` | 优先检查已监听文件，只在有未绑定凭证时发现新文件；用 `subject: "user"` 查证，对已处理的窗口提交游标 |

---

## 3. 前台与后台数据流

```mermaid
flowchart TD
    Message["收到用户消息"] --> First{"新会话或跨现实日首轮"}
    First -->|"是"| Init["空查询读取 L0–L2 开场快照 (subject='cat')"]
    First -->|"否"| Context["沿用宿主上下文"]
    Init --> Context
    Context --> Intent{"当前是否需要记忆工具"}
    Intent -->|"明确追问旧事"| History["带 query 查 L3 历史并核对证据"]
    Intent -->|"明确记住、取消或更正"| Propose["提交逐字原话提议并使用回执"]
    Intent -->|"普通陪聊"| Reply["角色回复"]
    History --> Reply
    Propose --> Reply
```

### L0–L3 多级读取与预算装配

| 级别 / 模式 | 默认预算与条数 | 装配范围与边界保护 |
| --- | --- | --- |
| **L0 必装层（开场）** | 优先于一切可选内容 | 严格按 **称呼（`name`） > 角色设定（`roleCore`，受预算保护） > 硬边界（`boundary`） > 活跃约定（`active commitment`）** 装配，临界预算下做整段精确复验；缺席必备项写入 `missingRequiredMemoryIds` |
| **L1 热缓存（开场空查询）** | 空查询默认节点上限 `maxCandidates = 200`，L1 默认展开至多 **25 条**核心事项；显式传 `maxCandidates: 200` 可解除 25 条限制，仍受节点和 Token 预算约束（默认 `8192` Token） | 只预载可见且未抑制的 `core` / `protected_core` 活跃事项 |
| **L2 紧凑主题目录（开场）** | 超出 L1 的核心话题缩为 `l2Topics` | 渲染为 `【其他已记话题（聊到时可查史）】`；预算紧张时先砍目录保人设，绝不泄露猫未知、抑制、退档、失效或 `never_agreed` 的话题 |
| **L3 主动查史（非空 `query`）** | 默认 `48` 证据节点、`2048` Token、`recentMessageLimit=12` | 跨全部可见历史与归档聊天分片执行 FTS5 + Bigram + 子串搜索；最高报 `sufficient_approx` 并附边界提示；极限小预算回退时同步清空结构化字段 |

```mermaid
flowchart TD
    Open["recall_context 返回 digestDue: true (满 24h 且过冷却期)"] --> Subagent["宿主后台派发独立子代理 (前台零阻塞)"]
    Subagent --> Fetch["调用 fetch_pending_digest（按需发现、24h 基线、默认每批 5 个活跃文件）"]
    Fetch -->|"无待办且无错误"| FinishNoop["提交完成时间并返回 NOOP"]
    Fetch -->|"匹配到新日志"| Pending["commit_digest_cursor 登记 pending，等后续增量确认"]
    Fetch -->|"pending_ready / confirmed_ready"| Expand{"事件是否完整"}
    Expand -->|"不完整"| Lookback["fetch_pending_digest(mode='expandBackward')"]
    Lookback --> Commit
    Expand -->|"完整"| Commit["subject='user' 查证并 propose_memory"]
    Commit --> Cursor["commit_digest_cursor 提交成功窗口的状态和游标"]
```

---

## 4. 一致性、前后台去重与异常兜底

- **只读屏障 `read_both()`**：采样 JSON 头 `H0`，核对本分支与祖先同步水位，在固定 SQLite 快照上投影，再复核 `H1`、实例 ID 与授权世代；失配时有限重试或显式降级。投影不写账本、索引或记忆权重；底层 `index.searchVisible` 与主召回共用宿主消息存活判定，即使在显式对账前也能过滤已退役的旧经历。独立原话在 `reset` 后仍可查。
- **MCP 辅助状态不属于账本事务**：非安全模式下，任何 `verified` 召回均可签发监听凭证并判断是否到期（不限空查询或特定视点）。到期会写入 15 分钟冷却；MCP 执行层也可追加脱敏操作日志。扫描工具不提交监听状态；游标提交不代替记忆提议。见 [Agent API](api-reference.md) 与 [后台调用链](module-coupling/host-digest.md)。
- **开场按需读取与查史下推**：从未抑制的核心版本和卡片投影所需来源出发，在同一个 SQLite 快照内补齐出向硬证明与状态目标、入向状态来源及原话隔离依赖（多重证明、汇合状态边或过大闭包回退全量投影；公开视点与情绪参考另取谱系内最大可见发生时点，无跨请求 HEAD 缓存）。查史阶段原 FTS5/Bigram 命中与权重不变，独立派生索引下推归一化原话/主题子串后再精确复验权威字段（详见 [召回性能审查](recall-performance.md)）。
- **显式空闲维护**：内部调用方在后台对账之后、确定空闲时调用 `maintainIdle()`，以零等待围栏和 SQLite 连接分批清除陈旧派生索引，并从工作线程检查点与优化统计。无自动定时器，不由召回触发；收据保留原有永久重放与同号异文拒绝语义。
- **前后台同消息识别与变体去重**：外部宿主传同一 `sourceMessage: { host, sessionId, messageId }`（本地聊天用 `hostMid` 归一化）时，在同一锚点下唯一满足子串包含关系的长短摘录自动复用同一事项；同一发言内不相交的双承诺各自成项；多候选歧义返回 `AMBIGUOUS_PROPOSAL`；次日不同 `sourceMessage` 保留独立来源。
- **原子写入与容量池**：遵循 `membership` → 字典序 `threads` → 短 `auth` 锁序与 `BEGIN IMMEDIATE`。每位用户跨角色、剧情线共享默认 $K=100$ 核心名额；显式 `pin` 与重要活跃约定绕过 `REPLACEMENT_DELTA`（`0.2`），`coverageKey` 按 `(branchId, subject, coverageKey)` 隔离。全受保护满额时新经历存入 `archived_history` 并在回执明确告知。

### 异常与改史兜底表

| 意外场景 | 系统兜底行为 |
| --- | --- |
| **同请求重试或并发写冲突** | 同 `(source, requestId)` 且同载荷直接重放原回执；同号异文返 `ID_CONFLICT`；版本落后返 `VERSION_CONFLICT` 提示先重读刷新再用新 `requestId` 提交。 |
| **聊天编辑、重抽、截断或重置** | **即使尚未显式运行对账**，底层 `index.searchVisible` 也与主召回共用同一套宿主消息存活判定，立刻屏蔽已退役的旧聊天经历；独立长期记忆（`character_independent`）在 `reset` 后依然可查。显式对账时再沿 `hard_proof` 反向级联失效并清理搜索索引。 |
| **安全模式或授权变更** | `SAFE_MODE=1` 拦截所有写入；读取交付前再次核验 `authEpoch` 与 `storeInstanceId`，发生变化即拒交旧结果。 |
| **备份与跨目录恢复** | 停机后完整打包 `DATA_DIR`；恢复到新目录时轮换 `storeInstanceId` 使旧缓存与旧快照凭证自动失效。 |

---

## 5. MCP 工具总览

详细入参 Schema、返回结构与错误码见 [Agent API](api-reference.md)，存储布局见 [数据层架构](data-schema.md)，数学公式见 [记忆数学模型](memory-model.md)。

| 领域 | 工具 | 一句话用途 |
| --- | --- | --- |
| 运行检查 | `get_runtime_status` | 检查服务就绪状态、实例 ID、授权世代与 `safeMode` |
| 角色管理 | `list_characters`、`get_character`、`create_character`、`import_character_card` | 发现角色、读取剧情线与分区头、文本建角或 Base64 导入角色卡 |
| 记忆读写 | `recall_context`、`propose_memory` | 分级读取开场快照/按需查史；提交带逐字证据的记忆提议或容量/治理调控 |
| 剧情线 | `manage_thread` | 创建额外剧情线或按 CAS 重置指定分区 |
| 后台整理 | `fetch_pending_digest`、`commit_digest_cursor` | 读取增量窗口和扩读上文；显式提交监听状态、游标与整理完成时间 |

---

## 6. 验证清单

在 Node.js `>=26.0.0` 下运行 `npm run check`（`tsc --noEmit`）与 `npm test`（受限沙盒遇到 `spawn EPERM` 时可使用 `npm run test:inproc`）：

| 验证目标 | 对应测试入口 | 核心检查点 |
| --- | --- | --- |
| **stdio 接入与陪聊（`R01、R02、R04`）** | [agent-e2e-eval.test.ts](../test/agent-e2e-eval.test.ts) | 工具发现、默认 `cat` 开场快照、零逐轮写陪聊、重启恢复与重置 |
| **监听与后台整理（`R07`）** | [digest-tools.test.ts](../test/mcp/digest-tools.test.ts) · [session-watch.test.ts](../test/persistence/session-watch.test.ts) | 到期和冷却、多宿主来源、两阶段绑定、增量窗口与游标 |
| **操作日志（`N01、N03`）** | [db-op-log.test.ts](../test/persistence/db-op-log.test.ts) | 元数据脱敏、轮转、I/O 失败降级、安全模式不写日志 |
| **多级召回、去重、视点与容量（`R03、R05、R06、N02`）** | [memory-dynamics.test.ts](../test/memory/memory-dynamics.test.ts) · [core-capacity.test.ts](../test/memory/core-capacity.test.ts) · [core-capacity-mcp.test.ts](../test/mcp/core-capacity-mcp.test.ts) | L0–L3 分级与极限回退、`sourceMessage` 变体去重、`pin` 保护、`coverageKey` 隔离、多进程抢名额与重放 |
| **安全边界、搜索可见性与崩溃恢复（`N01、N03、N04`）** | [mcp-review.test.ts](../test/mcp/mcp-review.test.ts) · [persistence-review.test.ts](../test/persistence/persistence-review.test.ts) · [persistence-v1.test.ts](../test/persistence/persistence-v1.test.ts) | `SAFE_MODE`、`INVALID_INPUT` 精确 `field`、对账前 `searchVisible` 过滤、锁序、水位失配降级与旧档兼容 |

[开发规范入口](dev-agents.md) · [需求说明](requirements.md) · [接入与后台任务](setup.md) · [项目原则与开发护栏](principles.md) · [Agent API](api-reference.md) · [数据层架构](data-schema.md) · [记忆数学模型](memory-model.md) · [召回性能审查](recall-performance.md)
