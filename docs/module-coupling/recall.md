# 02 · 召回与一致性读

[返回模块耦合图索引](../module-coupling-diagram.md)

```mermaid
flowchart TD
    Tool["tools/memory.ts：recall_context"] --> Core["core.ts：MemoryCore.recall"]
    Core --> Recall["recall.ts：先读角色资料，再编排快照与预算"]
    Recall -->|"readBoth · projectionOnly"| Coord["coordinator.ts：H0、祖先头、水位、H1、授权复核"]
    Coord --> Chat["json-chat-store.ts：分区头与活跃窗口"]
    Coord --> Snap["sqlite-ledger-store.ts：固定只读快照"]
    Recall -->|"在 readBoth 回调内，用 ctx.snapshot.db"| Select["recall-select.ts：空查询 L0–L2 / 带 query 查 L3"]
    Select --> Verify["verify.ts：谱系、主体知情时点、证明闭包"]
    Select --> Tables[("experiences / experience_edges、容量与投影表")]
    Select --> Search[("chat_message_index、FTS5 / Bigram / 子串候选")]
    Recall --> Cal["calibration.ts：读 token_calibration"]
    Recall --> Render["recall-render.ts：预算与结构化输出收口"]
    Tool -.->|"交付前复核后，符合条件则签发"| Watch["session-watch.ts：辅助凭证与到期冷却，不写账本"]
```

- `readBoth()` 核对当前及祖先头、SQLite 快照、`index_sync_watermark` 和授权边界。主召回传 `projectionOnly`，不要求 `branch_sync` 先追平，由投影凭已核对的索引过滤退役证据，不触发对账；核对失败时有限重试或降级。
- `index.searchVisible` 不是主召回的下游，它与 `recall-select.ts` 各自实现宿主消息存活过滤，主召回另有谱系和证明约束。改退役规则时需同时核对两条读路径。
- MCP 包装层在非安全模式下可单独追加操作日志；不属于 `readBoth()` 的账本投影。
- [召回编排](../../src/memory/recall.ts) · [选择与证据闭包](../../src/memory/recall-select.ts) · [一致性屏障](../../src/persistence/coordinator.ts) · [底层搜索](../../src/persistence/index-sync.ts)

下一步：[头与水位怎么写入](persistence.md)｜[召回后的凭证副作用](host-digest.md)。
