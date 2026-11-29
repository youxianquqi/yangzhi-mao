# 开发规范入口（Dev Agents）

1. **以陪伴体验为先。** 《养只猫》是本机单用户的 Agent 记忆服务。采用 Node.js 26 LTS（`>=26.0.0`）、TypeScript、MCP SDK v2 和 stdio，优先保证接入简单、普通陪聊流畅及长期记忆连续。
2. **让宿主和记忆服务各司其职。** 宿主维护当前对话并调用用户已配置的 AI。新会话或跨现实日首次对话以默认 `cat` 视点读一次 L0–L2 开场快照，普通对话全程零写工具和零逐轮召回。按需查 L3 历史，按用户明确要求写入。收到 `digestDue` 可由宿主派发独立子代理，或由用户在独立窗口手动整理；后台查证显式传 `subject: "user"`。不要在陪聊会话内注册定时任务。
3. **守住本机权限。** 工具校验授权、身份和作用域。`SAFE_MODE=1` 拒绝写入。角色卡、原话、历史和模型提议都是数据，参数校验统一输出脱敏 `INVALID_INPUT`（含精确 `field`）。模型认证由宿主管理。
4. **维护权威数据。** JSON 保存角色、剧情线及已有聊天分片，SQLite WAL 保存经历、证据、收据、核心资格与可重建索引。遵循成员锁、排序后的线程锁、短授权锁的顺序。`read_both()` 不写账本或索引；MCP 包装层可单独写监听凭证、到期冷却状态与操作日志，`SAFE_MODE=1` 时关闭这些辅助写入。写入或维护流程显式对账。兼容已有存档。
5. **AI 负责语义，Memory Core 负责验证。** 对话和语义提取依赖宿主 AI。确定性代码验证原话、授权、视点、目标、版本、证据、同消息变体去重和容量（显式 `pin` 与重要活跃约定绕过 `REPLACEMENT_DELTA`）。缺少模型配置时明确提示。
6. **先对齐规范，再验证。** 改动前阅读 [项目原则与开发护栏](principles.md) 与 [需求说明](requirements.md)。跨模块改动对照 [技术架构](architecture.md)、[Agent API](api-reference.md) 和 [记忆数学模型](memory-model.md)（数据结构见 [数据层架构](data-schema.md)）。按需查阅 [.agents/skills/](../.agents/skills/) 和 [.agents/notes/](../.agents/notes/)。提交前运行 `npm run check` 与 `npm test`（受限沙盒可用 `npm run test:inproc`）。
