# 03 · 提议与记忆事务

[返回模块耦合图索引](../module-coupling-diagram.md)

```mermaid
flowchart TD
    Host["前台明确指令 / 后台批量整理"] --> Tool["tools/memory.ts：propose_memory，外部 subject=user"]
    Tool ==>|"安全模式拦截；解析作用域"| Core["core.ts：MemoryCore.propose"]
    Core ==>|"排序后锁住谱系线程，必要时先对账祖先"| Fence["facade.ts / locks.ts / coordinator.ts"]
    Core -->|"提供 hostMid 时核对角色、原话和位置"| Chat["JSON 聊天与 chat_message_index"]
    Core ==>|"短 auth 锁内复核 storeInstanceId / authEpoch"| Ledger["ledger-ops.ts：commitProposals"]
    Ledger --> Anchor["anchor.ts / receipts.ts：锚点、来源变体、请求幂等"]
    Ledger --> Verify["verify.ts：逐字核验、目标与状态合法性"]
    Ledger --> Capacity["core-capacity.ts / retention.ts：容量与保留态"]
    Ledger ==>|"facade.memory.commitLedgerTx · BEGIN IMMEDIATE"| DB[("SQLite：commits / experiences / experience_edges / receipts 及投影表")]
```

- `sourceMessage={host,sessionId,messageId}` 加 `branchId / authEpoch` 决定规范锚点；本地 `hostMid` 是另一条锚点路径，不会自动与外部坐标合并。变体复用还要求同一锚点、同一 `longTermScope` 等条件和唯一的原文包含匹配。
- `receipts` 的 `(source, request_id)` 与请求哈希负责重放和同号异文拒绝；这与更换 `requestId` 后仍可能命中的同消息去重是两件事。
- 核心池容量对单用户跨角色、剧情线共享；更改核心资格会影响开场，但退档不等于删除查史证据。
- [提议围栏](../../src/memory/core.ts) · [来源锚点](../../src/memory/anchor.ts) · [收据](../../src/memory/receipts.ts) · [事务编排](../../src/memory/ledger-ops.ts)

下一步：[召回怎样读取提议结果](recall.md)｜[失效、重置与核心池](persistence.md)｜[后台提交顺序](host-digest.md)。
