# 更新日志

## [Unreleased]

- 收口为本机单用户 stdio MCP 记忆服务，基于 Node.js 26 LTS（`>=26.0.0`）、TypeScript 与 SQLite WAL，注册 10 个工具。
- `recall_context` 按上次整理时间提供 `digestDue`；独立子代理可用 `fetch_pending_digest` 读取分段增量，用 `commit_digest_cursor` 管理监听状态和游标，无需前台定时任务。
- 新增本机脱敏操作日志 `logs/db-ops.jsonl`，记录操作元数据；`SAFE_MODE=1` 时不写日志。
- 实现 L0–L3 多级开场读取与按需查史（`recall.ts` / `recall-select.ts` / `recall-render.ts`）：`recall_context` 默认 `subject: "cat"`，L0 保称呼/人设/边界/活跃约定，L1 默认展开 25 条（显式传 `maxCandidates: 200` 可解除 25 条限制，仍受预算约束），L2 输出 `l2Topics` 紧凑目录，L3 开放查史最高返回 `sufficient_approx` 并在极限回退时同步清空结构化字段。
- 支持前后台同消息坐标（`sourceMessage` / `hostMid`）与唯一包含关系变体去重；显式 `pin` 与重要活跃约定绕过 `REPLACEMENT_DELTA`，`coverageKey` 按 `(branchId, subject, coverageKey)` 隔离。
- 底层 `index.searchVisible` 与主召回共用宿主消息存活判定，在显式对账前屏蔽已改史或重置的旧聊天经历（保留独立长期记忆）；MCP 参数校验统一输出结构化 `INVALID_INPUT` 与精确 `field` 路径。
- 补充 `npm run test:inproc` 进程内测试入口；旧文档与 M1–M4 快照见 [历史归档](docs/archived/README.md)，当前理论与实现对照见 [记忆数学模型](docs/memory-model.md) 与 [技术架构](docs/architecture.md)。
