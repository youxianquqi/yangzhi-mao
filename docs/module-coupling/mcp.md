# 01 · MCP 协议与角色管理

[返回模块耦合图索引](../module-coupling-diagram.md)

```mermaid
flowchart TD
    Host["前台 Agent 或宿主后台任务"] -->|"stdio"| Server["server.ts：装配 Facade / MemoryCore、停机排空"]
    Server --> Reg["tools.ts：注册 10 个工具"]
    Reg --> Runtime["tools/runtime.ts：get_runtime_status"]
    Reg --> Character["tools/character.ts：角色列表、详情、创建、导入"]
    Reg --> Thread["tools/thread.ts：manage_thread"]
    Reg --> Memory["tools/memory.ts：recall_context / propose_memory"]
    Reg --> Digest["tools/digest.ts：fetch_pending_digest / commit_digest_cursor"]
    Runtime & Character & Thread & Memory & Digest --> Shared["tools/shared.ts / schemas.ts / errors.ts：执行包装、校验、脱敏"]
    Character --> Card["character-card.ts：Base64 角色卡解析"]
    Runtime & Character & Thread --> Facade["facade.ts：实例 / 角色 / 剧情线持久化门面"]
    Memory --> Core["core.ts：注入的 MemoryCore"]
    Memory -.->|"verified 且非安全模式时写辅助凭证"| Watch["session-watch.ts：签发 sessionMatchToken、判断 digestDue"]
    Digest --> Watch
    Shared -.-> Audit["db-op-log.ts：非安全模式下记录操作元数据"]
```

- `SAFE_MODE` 在 MCP 写工具入口拦截；凭证模块也有自己的写保护。`get_runtime_status` 和角色查询不是双存储召回，不走 `readBoth()`。
- 建角色取成员锁及默认线程锁；创建附加剧情线取成员锁。重置在目标线程锁内经门面发布再对账，不调用 `MemoryCore.reset`。
- [注册入口](../../src/mcp/server.ts) · [工具包装与锁入口](../../src/mcp/tools/shared.ts) · [剧情线处理器](../../src/mcp/tools/thread.ts)

下一步：[召回](recall.md)｜[提议](proposal.md)｜[重置与索引](persistence.md)｜[后台凭证](host-digest.md)。
