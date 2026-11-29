# 《养只猫》Write v0.1.0：模块耦合图索引

按正在修改或排查的**调用链**打开对应的一篇，不必先读全图。需要跨两条链路时，先跟随局部图末尾的交叉链接；只有核对全局分层或数据流时，再打开[全量模块耦合图](module-coupling/full.md)。

| 正在查什么 | 关键词 | 只读这篇 |
| --- | --- | --- |
| MCP 工具注册、输入输出校验、授权入口、角色及剧情线管理 | `server.ts`、`registerWriteTools`、`SAFE_MODE`、`manage_thread` | [01 · MCP 协议与角色管理](module-coupling/mcp.md) |
| 开场、查史、可见性、只读快照与降级 | `recall_context`、`readBoth`、`projectionOnly`、`recall-select.ts` | [02 · 召回与一致性读](module-coupling/recall.md) |
| 提议、原话归属、幂等、状态边与核心容量 | `propose_memory`、`sourceMessage`、`longTermScope`、`receipts`、`core_status` | [03 · 提议与记忆事务](module-coupling/proposal.md) |
| JSON 改史/重置、定位与搜索水位、失效与维护 | `publishMutation`、`reconcileBranch`、`branch_sync`、`maintainIdle` | [04 · 聊天存储、索引与重置](module-coupling/persistence.md) |
| 前后台会话绑定、凭证、滑窗与游标 | `sessionMatchToken`、`host-digest-cli.ts`、`pending`、`byteOffset` | [05 · 后台凭证、滑窗与游标](module-coupling/host-digest.md) |

文档依据 `src/` 的实际代码；接口细节另见[技术架构](architecture.md)与 [Agent API](api-reference.md)。
