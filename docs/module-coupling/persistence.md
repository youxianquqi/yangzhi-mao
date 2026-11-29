# 04 · 聊天存储、索引与重置

[返回模块耦合图索引](../module-coupling-diagram.md)

```mermaid
flowchart TD
    Tool["tools/thread.ts：manage_thread(reset)"] ==>|"目标线程锁 + 分区头 CAS"| Facade["facade.ts：publishMutation / publishTurn"]
    Facade ==>|"先提交，线程锁保持到同步完成"| Chat["json-chat-store.ts / chat-mutations.ts：活跃窗口与归档分片"]
    Facade -.->|"再同步 SQLite"| Index["index-sync.ts：同步或重建派生索引"]
    Index -.->|"重建时读活跃窗口与分片"| Chat
    Index -.-> Water[("chat_message_index、chat_search_fts、search_bigrams、index_sync_watermark")]
    Tool -.->|"reset 发布后，仍在同一线程锁"| Coord["coordinator.ts：reconcileBranch"]
    Coord -.-> Index
    Coord -.->|"级联失效 + 更新 branch_sync"| Inv["invalidation.ts / SQLite 账本"]
    Core["core.ts：进程内 MemoryCore.mutate / reset"] ==>|"对已变更的宿主头处理账本"| Mutation["mutations.ts：失效事务"]
    Mutation --> Inv
    Mutation --> Capacity["core-capacity.ts：refresh 核心资格"]
    Facade -.->|"显式调用、零等待围栏"| Idle["idle-maintenance.ts：派生清理与 WAL 检查点"]
```

- 主锁序：`membership →` 字典序 `threads → auth`。JSON 原子提交与 SQLite 索引更新不是同一事务；靠分区头的 `generation / revisionSeq / revisionToken`、索引水位及显式对账衔接。
- `chat_message_index` 以 `branch_id / generation / mid` 定位活跃窗口或归档分片并提供 `ordinal`。`branch_sync` 记录账本对账，`index_sync_watermark` 记录派生索引进度，不能互换。
- MCP 重置经协调器对账；进程内改史/重置另有 `refresh()`。当前协调器不刷新核心资格，失效事项可能在下一次刷新前继续计入核心池。`maintainIdle()` 是独立维护，不由召回触发。
- [门面提交顺序](../../src/persistence/facade.ts) · [索引同步](../../src/persistence/index-sync.ts) · [对账](../../src/persistence/coordinator.ts) · [进程内重置](../../src/memory/mutations.ts)

下一步：[只读端如何核对水位](recall.md)｜[提议怎样使用围栏](proposal.md)。宿主日志游标不在此存储中，见[后台整理](host-digest.md)。
