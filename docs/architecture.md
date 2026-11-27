# 《养只猫》技术架构

《养只猫》提供本机单用户的长期记忆。用户在自己的 Agent 宿主里聊天，宿主调用模型并管理当前上下文。MCP 服务使用 Node.js 26 LTS、TypeScript 和 MCP SDK v2，通过 stdio 提供 8 个工具。

## 模块与数据边界

```mermaid
flowchart TB
    Host["前台 Agent 宿主"]
    Job["宿主独立后台任务"]
    Logs["宿主本地会话记录"]
    Mcp["stdio MCP"]
    Memory["Memory Core"]
    Store["持久化门面"]
    Json["JSON 角色与聊天分片"]
    Sqlite["SQLite WAL 记忆账本"]
    Host -->|"初始化或按需调用"| Mcp
    Job -->|"读取新增原话"| Logs
    Job -->|"批量提交记忆提议"| Mcp
    Mcp --> Memory
    Mcp -->|"角色与剧情线"| Store
    Memory --> Store
    Store --> Json
    Store --> Sqlite
```

| 层 | 职责 |
| --- | --- |
| Agent 宿主 | 调用用户配置的模型，管理当前对话，安装前台陪伴说明，运行独立后台任务。 |
| `src/mcp/` | stdio 生命周期、注册工具、结构校验、安全模式、作用域和诊断脱敏。 |
| `src/memory/` | 核验 AI 提议，解算事实状态及证据闭包，裁决 Top-K 容量，生成快照和查询投影。 |
| `src/persistence/` | JSON 原子存储、归档分片、跨进程互斥、SQLite WAL、FTS5 / Bigram、只读屏障及显式对账。 |

## 调用时机

- **会话初始化**。新会话或跨现实日首次对话以空查询读取一次 Top-K 快照。优先带入边界、称呼与活跃承诺。
- **普通陪聊**。延续宿主上下文，零写工具、零逐轮召回。独立任务由宿主自身调度。
- **按需查史**。带主题和可选视点查询，扩展可见证据闭包，支持退档经历。
- **显式写入**。用户要求记住、取消或更正时提交原话提议，以 `affectedSummary` 更新当前上下文。
- **后台整理**。独立任务先检查宿主本地会话增量，无变化时返回 `NOOP`。变化时逐段提议并在成功后推进宿主游标。

## 前台与后台数据流

前台由宿主维护当天上下文。后台整理读取宿主授权的本地会话文件，拥有独立的调度与处理游标。

```mermaid
flowchart TD
    Message["收到用户消息"] --> First{"新会话或跨现实日首轮"}
    First -->|"是"| Init["空查询读取 Top-K 快照"]
    First -->|"否"| Context["沿用宿主上下文"]
    Init --> Context
    Context --> Intent{"当前是否需要记忆工具"}
    Intent -->|"明确追问旧事"| History["按主题查史并核对证据"]
    Intent -->|"明确记住、取消或更正"| Propose["提交原话提议并使用回执"]
    Intent -->|"普通陪聊"| Reply["角色回复"]
    History --> Reply
    Propose --> Reply
```

| 前台读取 | 默认值 | 选择范围 |
| --- | --- | --- |
| 空查询 Top-K 快照 | 100 个证据候选，8192 Token | 可见的核心事项，优先边界、称呼与活跃承诺 |
| 带主题查史 | 48 个证据候选，2048 Token | 全部可见历史，包括退档经历，按视点补齐状态边与证明 |

```mermaid
flowchart TD
    Schedule["宿主独立 Automations 或 Scheduled"] --> Scan{"本地会话有新增内容"}
    Scan -->|"无"| Noop["返回 NOOP"]
    Scan -->|"有"| Extract["筛选陪伴片段并核对记忆"]
    Extract --> Commit["批量提交有原话证据的提议"]
    Commit -->|"已落盘或明确跳过"| Cursor["原子推进连续处理游标"]
    Commit -->|"可重试失败"| Retry["保留片段与请求标识"]
```

普通陪聊全程零写工具、零逐轮召回。前台会话无循环调度。程序可通过持久化门面访问已有 JSON 历史，宿主会话整理可用逐字 `anchorText` 提交独立原话。

## 一致性与容量

`read_both()` 采样宿主头 `H0`，核对本分支与祖先，读取同一 SQLite 快照，再以 `H1` 复核实例、世代、修订和授权。失配时有界重试或显式降级。写入或维护流程负责对账，事实投影与召回的强化量为零。

账本写入遵循成员锁、排序后的线程锁、短授权锁和 `BEGIN IMMEDIATE`。同一批提议以逐字原话、状态边、事实版本与收据共同提交。稳定事项通过 `memory_item_experiences` 关联经历版本。用户的所有角色及剧情线共享默认 100 个核心名额。满额时原子裁决替换，全受保护时将新记录保存为历史并明确反馈。

## MCP 工具

| 领域 | 工具 |
| --- | --- |
| 运行检查 | `get_runtime_status` |
| 角色 | `list_characters`、`get_character`、`create_character`、`import_character_card` |
| 记忆 | `recall_context`、`propose_memory` |
| 剧情线 | `manage_thread` |

[接入与后台任务](setup.md) · [Agent API](api-reference.md) · [数据层架构](data-schema.md) · [记忆数学模型](memory-model.md)
