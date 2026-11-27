# 《养只猫》技术架构

《养只猫》面向本机单用户提供长期陪伴记忆服务。用户在自己习惯的 AI 宿主（Claude Code、Codex、Antigravity 等）里聊天，宿主调用用户配置好的大模型并维护当前会话；记忆服务使用 **Node.js 26 LTS（`>=26.0.0`）**、TypeScript、MCP SDK v2 与 SQLite WAL，通过本机 **stdio** 暴露 8 个工具（不开放任何网络端口）。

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
    Job -->|"读取新增原话"| Logs
    Job -->|"subject='user' 查证并批量提议"| Mcp
    Mcp --> Memory
    Mcp -->|"角色与剧情线"| Store
    Memory --> Store
    Store --> Json
    Store --> Sqlite
```

| 分层 | 所在路径 | 核心职责（做什么 / 不做什么） |
| --- | --- | --- |
| **Agent 宿主** | 外部客户端 | 调用用户模型、承接当天聊天、安装陪伴规范、调度独立后台整理与增量游标；不直接碰存储文件 |
| **MCP 协议层** | `src/mcp/` | 注册 8 个 stdio 工具、Zod 参数校验、结构化 `INVALID_INPUT`（含精确 `field`）、`SAFE_MODE=1` 写拦截、诊断脱敏与优雅排空 |
| **记忆核心** | `src/memory/` | 校验逐字原话与目标、解算状态与证据闭包、裁决 `K=100` 容量竞争；召回模块拆分为 [recall.ts](../src/memory/recall.ts)、[recall-select.ts](../src/memory/recall-select.ts)、[recall-render.ts](../src/memory/recall-render.ts) |
| **持久化门面** | `src/persistence/` | JSON 原子存储与历史归档分片、跨进程互斥围栏、SQLite WAL 账本、FTS5/Bigram 检索（含对账前存活判定）、只读屏障 `read_both()` 与显式对账 |

---

## 2. 什么时候调用记忆服务？

| 时机 | 宿主行为 | 核心效果 |
| --- | --- | --- |
| **开场 / 跨日首轮** | 传空 `query` 调用 `recall_context`（默认 `subject: "cat"`） | 按 L0→L1→L2 分级装配快照，保住称呼、人设、边界与活跃约定，不把未提话题堆满上下文 |
| **当天普通陪聊** | 完全沿用宿主上下文 | 零写工具、零逐轮召回，回复流畅无延迟 |
| **明确追问旧事** | 带具体 `query` 与可选 `viewpoint` 查史（L3） | 跨全部可见历史（含退档记忆与归档聊天分片）检索并补齐证据闭包；最高返回 `sufficient_approx` |
| **明确要求记住 / 纠错** | 提交逐字 `anchorText` 提议（`subject: "user"`） | 核验后原子落盘并回传 `affectedSummary`，当前会话立即更新理解 |
| **独立后台整理** | 定时读取本地会话增量；无改动直接 `NOOP` | 过滤纯编程会话，以 `subject: "user"` 查证后分批提交；成功或跳过后推进宿主游标 |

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
| **L1 热缓存（开场空查询）** | 默认展开 **25 条**核心事项（Schema 默认 `maxCandidates=100`，显式传 `maxCandidates: 200` 可全量展开 $K=100$），默认 `8192` Token | 只预载可见且未抑制的 `core` / `protected_core` 活跃事项 |
| **L2 紧凑主题目录（开场）** | 超出 L1 的核心话题缩为 `l2Topics` | 渲染为 `【其他已记话题（聊到时可查史）】`；预算紧张时先砍目录保人设，绝不泄露猫未知、抑制、退档、失效或 `never_agreed` 的话题 |
| **L3 主动查史（非空 `query`）** | 默认 `48` 证据节点、`2048` Token、`recentMessageLimit=12` | 跨全部可见历史与归档聊天分片执行 FTS5 + Bigram + 子串搜索；最高报 `sufficient_approx` 并附边界提示；极限小预算回退时同步清空结构化字段 |

```mermaid
flowchart TD
    Schedule["宿主独立 Automations 或 Scheduled"] --> Scan{"本地会话有新增内容"}
    Scan -->|"无"| Noop["返回 NOOP"]
    Scan -->|"有"| Extract["筛选陪伴片段并按 subject='user' 查证"]
    Extract --> Commit["带 sourceMessage 与逐字 anchorText 批量提议"]
    Commit -->|"已落盘或明确跳过"| Cursor["原子推进连续处理游标"]
    Commit -->|"可重试冲突"| Retry["保留片段；VERSION_CONFLICT 刷新后换新 requestId"]
```

---

## 4. 一致性、前后台去重与容量竞争

- **只读屏障 `read_both()`**：采样 JSON 头 `H0`，核对本分支与祖先同步水位，在固定 SQLite 快照上投影，再复核 `H1`、实例 ID 与授权世代；失配时有限重试或显式降级。底层 `index.searchVisible` 与主召回共用宿主消息存活判定，即使在显式对账前也能过滤已编辑/重抽/截断/重置的旧经历，而 `character_independent` 独立原话在 `reset` 后仍可查。
- **开场按需读取**：从未抑制的核心版本和卡片投影所需来源出发，在同一个 SQLite 快照内补齐出向硬证明与状态目标、入向状态来源及原话隔离依赖。历史开场仍使用请求的知情/分叉上限；多重证明、汇合状态边或过大的闭包回退全量投影。公开视点与情绪参考另取谱系内最大可见发生时点。没有跨请求的 HEAD 状态缓存。
- **查史候选下推**：原 FTS5/Bigram 的命中与权重不变。独立派生索引找出可能命中归一化原话/主题子串的经历，精确复验权威字段；缺少索引或查询包含未覆盖短词时保留全量子串路径。激活度只为排序候选读取，核心资格只为待渲染闭包读取。L2 目录继续使用开场优先级、时间及稳定 ID 排序，并跳过 L0/L1 已覆盖的主题。
- **显式空闲维护**：内部调用方在后台对账之后、确定空闲时调用 `maintainIdle()`，以零等待围栏和 SQLite 连接分批清除陈旧派生索引，并从工作线程检查点与优化统计。无自动定时器，不由召回触发；收据保留原有永久重放与同号异文拒绝语义。
- **前后台同消息识别与变体去重**：外部宿主传同一 `sourceMessage: { host, sessionId, messageId }`（本地聊天用 `hostMid` 归一化）时，在同一锚点下唯一满足子串包含关系的长短摘录自动复用同一事项；同一发言内不相交的双承诺各自成项；多候选歧义返回 `AMBIGUOUS_PROPOSAL`；次日不同 `sourceMessage` 保留独立来源。
- **原子写入与容量池**：遵循 `membership` → 字典序 `threads` → 短 `auth` 锁序与 `BEGIN IMMEDIATE`。每位用户跨角色、剧情线共享默认 $K=100$ 核心名额；显式 `pin` 与重要活跃约定绕过 `REPLACEMENT_DELTA`（`0.2`）；`coverageKey` 按 `(branchId, subject, coverageKey)` 隔离。全受保护满额时新经历存入 `archived_history` 并在回执明确告知。

---

## 5. MCP 工具总览

详细入参 Schema、返回结构与错误码见 [Agent API](api-reference.md)，存储布局见 [数据层架构](data-schema.md)，数学公式见 [记忆数学模型](memory-model.md)。

| 领域 | 工具 | 一句话用途 |
| --- | --- | --- |
| 运行检查 | `get_runtime_status` | 检查服务就绪状态、实例 ID、授权世代与 `safeMode` |
| 角色管理 | `list_characters`、`get_character`、`create_character`、`import_character_card` | 发现角色、读取剧情线与分区头、文本建角或 Base64 导入角色卡 |
| 记忆读写 | `recall_context`、`propose_memory` | 分级读取开场快照/按需查史；提交带逐字证据的记忆提议或容量/治理调控 |
| 剧情线 | `manage_thread` | 创建额外剧情线或按 CAS 重置指定分区 |
