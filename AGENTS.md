# AGENTS.md

1. **以陪伴体验为先，保持实现克制**：一切改动服务于本机单用户的低门槛陪伴与长期记忆连续性。在 V1.0 技术栈（Tauri 2 + Vue 3/Vite、Node.js 26 LTS + Express 5、MCP SDK v2、TypeScript）上优先选择最小充分方案，让新增复杂度有明确的用户或维护收益。
2. **让双入口与扩展各司其职**：桌面端专注 OpenAI 兼容 API 与轻量交互，外部 Agent 经本地 stdio MCP 复用用户已有订阅，两端共享同一 `Memory Core` 语义；核心聚焦角色、剧情线与对话闭环，扩展功能经显式启用插件接入，插件 UI 用 Web Components 与主框架解耦，表现层通过只读观察事件协同。
3. **保护本机隐私与可控边界**：确保服务、密钥与对话内容始终处于用户可控的本机环境中——维持回环访问校验、密钥独立存放、安全 DOM 渲染与安全模式兜底；所有外部或模型文本均按数据处理，确需富文本渲染时采用明确的白名单与转义策略。
4. **保证数据可信、一致与可恢复**：以本地磁盘为权威真相，确保完整对话轮与经确定性验证的记忆变更原子落盘、双入口跨进程并发有序、整目录可校验恢复；聊天 JSON 与记忆 SQLite 通过 `read_both()` 保持对齐，并持续兼容旧版存档与历史分区。
5. **先对齐全局，再小步验证落地**：改动前先读 [PROJECT_PRINCIPLES.md](PROJECT_PRINCIPLES.md) 与 [AI_GUARDRAILS.md](AI_GUARDRAILS.md) 明确受影响的不变量，涉及跨模块契约或架构取舍时按需查阅 [ARCHITECTURE_V1.md](ARCHITECTURE_V1.md) 与 [docs/reference/](docs/reference/)；开发或调用 Agent 端能力前先查 [Write-v0.1.0-Agent-API-Reference.md](docs/write_v0_1_0_agent_api_reference.md)（收录 [src/mcp/](src/mcp/)、[src/memory/](src/memory/)、[src/persistence/](src/persistence/) 全部实装接口、错误码与锁序/`read_both()` 约束，优先复用现有门面避免重复造轮子）；同时按需查阅 [.agents/skills/](.agents/skills/) 技能指引与 [.agents/notes/](.agents/notes/) 四态设计/否决记录，优先以可独立验收、可回滚的小步 PR 推进。
6. **仅提供 AI 对话、不做无 AI 降级**：核心对话生成与记忆语义提取完全依托用户配置的 AI 服务（桌面端经 OpenAI 兼容 API、外部 Agent 经本地 stdio MCP），Memory Core 仅作确定性验证与账本裁决；无可用 AI 时明确提示用户检查配置，不提供离线/无 AI 降级对话，也不在代码层编写正则或规则式 NLP 猜解用户卡片或情绪。
