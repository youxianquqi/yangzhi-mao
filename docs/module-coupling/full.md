# 《养只猫》Write v0.1.0：全量模块耦合图

[返回索引，按主题选读](../module-coupling-diagram.md)

依据当前 `src/` 源码，参照[技术架构](../architecture.md)和 [Agent API](../api-reference.md)。图中展示关键调用、存储和状态边界，不枚举所有类型引用。

**R**：经 `read_both()`（源码名 `readBoth`）的记忆查询；**W**：受围栏保护的业务写入；**B**：后台辅助状态、对账或派生索引维护；**S**：不经双存储屏障的单存储读取。实线表示调用或数据访问，粗线表示业务写入，虚线表示维护流或跨进程契约。

```mermaid
flowchart TD
    subgraph HOST["外部宿主"]
        Front["前台 Agent：开场、查史、明确记忆指令"]
        Job["宿主独立子代理：归属确认、语义提议、回执判定"]
        Logs[("宿主本地会话日志")]
    end

    subgraph MCP["src/mcp · 协议与工具"]
        Server["server.ts / tools.ts：stdio 装配与工具注册"]
        Gate["schemas.ts / tools/shared.ts / errors.ts：校验、执行包装、脱敏"]
        MemTool["tools/memory.ts：recall_context / propose_memory"]
        Char["tools/character.ts / character-card.ts：角色读取、创建、导入"]
        Thread["tools/thread.ts：剧情线创建、分区重置"]
        Runtime["tools/runtime.ts：运行状态"]
        Digest["tools/digest.ts：增量读取与游标提交"]
    end

    subgraph MEM["src/memory · 记忆核心与状态机"]
        Core["core.ts：MemoryCore、谱系围栏与授权复核"]
        Recall["recall.ts：一致读、预算与召回编排"]
        Select["recall-select.ts：L0–L3、可见性与证据闭包"]
        Render["recall-render.ts：上下文渲染与预算收口"]
        Verify["verify.ts：逐字核验、谱系视点、状态投影"]
        Ledger["ledger-ops.ts：提议事务与写回执"]
        Anchor["anchor.ts / receipts.ts：来源锚点、行映射与幂等"]
        Capacity["core-capacity.ts / retention.ts：核心资格与保留态"]
        Mutation["mutations.ts：进程内改史、重置后账本处理"]
        Aux["emotions.ts / calibration.ts：情绪投影与 Token 校准"]
    end

    subgraph PERSIST["src/persistence · 持久化与索引"]
        Facade["facade.ts：持久化门面"]
        Coord["coordinator.ts：readBoth / reconcileBranch"]
        Lock["locks.ts：membership → 排序 threads → auth"]
        Chat["json-chat-store.ts / chat-record-codec.ts / chat-mutations.ts：主档、聊天分片、CAS"]
        Sql["sqlite-ledger-store.ts / schema-v1.sql：WAL、快照、事务与 schema"]
        Idx["index-sync.ts / search-tokens.ts：定位、FTS5、Bigram"]
        Sub["recall-substring-index.ts：原话与主题子串候选"]
        Inv["invalidation.ts：硬证明级联失效"]
        Idle["idle-maintenance.ts：显式空闲清理与检查点"]
        Watch["session-watch.ts：凭证签发与游标状态机"]
        Win["host-digest-window.ts：凭证匹配、滑窗、扩读"]
        CLI["host-digest-cli.ts：MCP 复用扫描辅助"]
        Audit["db-op-log.ts：运行操作元数据"]
        Atomic["atomic-json.ts：私有目录、原子改名、文件校验"]
        J[("instance.json、characters / threads / archives JSON")]
        DB[("memory/memory.sqlite：权威账本与派生索引")]
        WJ[("session-watch-registry.json / host-digest-cursor.json / digest-sources.json")]
    end

    Front -->|"R / W · stdio"| Server
    Job -.->|"R · subject=user 查证；W · 批量提议"| Server
    Server --> MemTool & Char & Thread & Runtime & Digest
    Server -->|"装配"| Core & Facade
    MemTool & Char & Thread & Runtime & Digest --> Gate
    Gate -.->|"B · 非安全模式的操作日志"| Audit
    MemTool -->|"R / W · 注入的 MemoryCore"| Core
    Char -->|"S / W · 读角色、建角或导入"| Facade
    Thread -->|"W · 门面创建，或 CAS reset 后显式对账"| Facade
    Runtime -->|"S · 实例元数据与角色列表"| Facade

    Core -->|"R"| Recall
    Recall -->|"R · projectionOnly"| Coord
    Coord -->|"R · H0 / H1、祖先头、活跃窗口"| Chat
    Coord -->|"R · 固定 SQLite 快照"| Sql
    Recall -->|"R · 用快照连接执行"| Select
    Recall --> Render & Aux
    Select --> Verify & Capacity & Aux & Sub
    Select -->|"行映射与用户卡事实投影"| Ledger
    Core ==>|"W · 谱系线程锁、对账、短 auth"| Facade
    Core ==>|"W · commitProposals"| Ledger
    Core -->|"进程内 mutate / reset，经 ledger-ops 重导出"| Mutation
    Ledger --> Anchor & Verify & Capacity & Aux
    Anchor --> Sub
    Mutation --> Inv & Capacity
    Ledger & Mutation ==>|"W · facade.memory.commitLedgerTx"| Facade
    Facade --> Lock & Coord
    Facade ==>|"W · SQLite BEGIN IMMEDIATE"| Sql
    Facade ==>|"W · 线程锁内先提交聊天 JSON"| Chat
    Chat --> Atomic
    Chat --> J
    Sql --> DB

    Facade -.->|"B · publish 后同步，或显式维护"| Idx
    Coord -.->|"B · ensureBranchIndexed"| Idx
    Coord -.->|"B · 对账时级联失效"| Inv
    Coord -.->|"B · 对账事务更新 branch_sync"| Sql
    Idx -.->|"B · 从活跃窗口和归档重建"| Chat
    Idx -.->|"B · 更新定位、搜索、水位"| Sql
    Idx -.->|"B · 重建子串索引"| Sub
    Sub -->|"查询候选、事务内维护索引"| DB
    Inv -.->|"B · 调用方事务内标失效及清索引"| DB
    Facade -.->|"B · 显式 maintainIdle，无自动定时器"| Idle
    Idle -.->|"B · 零等待围栏"| Lock
    Idle -.->|"B · 独立连接清理派生数据"| DB

    MemTool -.->|"B · 非安全模式且 verified 时签发凭证并检查冷却"| Watch
    MemTool -.->|"digestDue 信号，或用户手动发起"| Job
    Server -.->|"B · 非安全模式启动时登记已配置来源"| Watch
    Watch --> Atomic
    Watch -.->|"B · 独立辅助锁下写入"| WJ
    Front -.->|"宿主契约：工具元字段须能被日志扫描到"| Logs
    Job -.->|"stdio · 读取增量和提交游标"| Digest
    Digest -->|"scan"| CLI
    Digest -->|"expandBackward"| Win
    Digest -->|"commit_digest_cursor"| Watch
    CLI -.-> Win & Watch
    CLI -->|"仅复用 errors.ts 的诊断脱敏"| Gate
    Win -.->|"B · 流式匹配、重叠字节窗口、按需扩读"| Logs
    Win -.->|"B · 匹配凭证与更新绑定状态"| Watch
```

## 图中关键边界

- **只读屏障不等于整个工具无写入。** `readBoth()` 的稳态投影不写账本、不对账；MCP 的 `recall_context` 可额外签发 `sessionMatchToken`、判断到期并写冷却；MCP 执行层另记操作元数据。到期判断未限定空查询或 `subject: "cat"`。见 [MCP 召回](../../src/mcp/tools/memory.ts)和[读屏障](../../src/persistence/coordinator.ts)。
- **JSON 与 SQLite 不共用事务。** 聊天写入在线程锁内先提交 JSON，再同步 SQLite 派生索引；`readBoth()` 以头、水位和快照核对拒绝撕裂结果。记忆提议主要写 SQLite，不重写聊天分片。见[持久化门面](../../src/persistence/facade.ts)。
- **宿主凭证与原话身份是两套契约。** `sessionMatchToken` 用于后台发现和绑定会话；提议去重依赖 `sourceMessage` 或本地 `hostMid` 锚点，以及相符的 `longTermScope` 等字段。MCP 的 `commit_digest_cursor` 只保存绑定决策、游标或完成时间，不提交记忆；记忆回执与游标推进由宿主衔接。见[来源锚点](../../src/memory/anchor.ts)和[后台工具](../../src/mcp/tools/digest.ts)。
