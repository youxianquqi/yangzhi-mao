# 05 · 后台凭证、滑窗与游标

[返回模块耦合图索引](../module-coupling-diagram.md)

```mermaid
flowchart TD
    MCP["tools/memory.ts：recall_context verified 结果"] -.->|"非安全模式签发凭证并判断是否到期"| Watch["session-watch.ts：凭证、冷却与绑定状态机"]
    Watch -.->|"独立登记表锁"| Reg[("session-watch-registry.json")]
    MCP -.->|"宿主契约：日志需保留可匹配元字段，不进角色回复"| Logs[("宿主会话日志")]
    MCP -.->|"digestDue；也可手动发起"| Job["宿主独立子代理"]
    Job --> Digest["tools/digest.ts：fetch_pending_digest / commit_digest_cursor"]
    Digest -->|"scan"| CLI["host-digest-cli.ts：MCP 复用扫描辅助"]
    Digest -->|"expandBackward"| Window["host-digest-window.ts：流式匹配、重叠滑窗、向前扩读"]
    CLI -->|"查监听及凭证"| Watch
    CLI --> Window
    Window --> Logs
    Digest -->|"提交绑定决策或进度"| Watch
    Server["server.ts：非安全模式登记已配置的宿主"] --> Watch
    Watch -.-> Sources[("digest-sources.json")]
    Watch -.->|"独立游标锁内原子保存"| Cursor[("host-digest-cursor.json")]
    Job -.->|"查证 subject=user，再按需要提交与处理回执"| Tools["MCP：recall_context / propose_memory"]
```

- 凭证用于定位会话，不是 `sourceMessage`，也不直接授权提交记忆。初次匹配建立 `pending`，宿主确认或分类后可转 `confirmed / ignored / rejected`；窗口区分重叠上下文与完整换行对齐的增量，并处理截断和文件消失。
- MCP 扫描不持久化扫描状态；`commit_digest_cursor` 持锁原子保存游标，凭证绑定另有登记表锁，不与记忆提议构成同一事务。宿主必须根据入库回执与逐项游标回执判断何时推进 `byteOffset`。
- [后台工具](../../src/mcp/tools/digest.ts) · [凭证与状态](../../src/persistence/session-watch.ts) · [滑窗和扩读](../../src/persistence/host-digest-window.ts) · [扫描辅助](../../src/persistence/host-digest-cli.ts)

下一步：[只读查询与签发边界](recall.md)｜[原话坐标、提议与幂等](proposal.md)。
