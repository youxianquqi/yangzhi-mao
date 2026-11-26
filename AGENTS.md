AGENTS.md

以陪伴体验为先，保持实现克制。

让双入口与扩展各司其职。

先对齐全局，再小步验证落地：改动前先读 [PROJECT_PRINCIPLES.md](PROJECT_PRINCIPLES.md) 与 [AI_GUARDRAILS.md](AI_GUARDRAILS.md) 明确受影响的不变量，涉及跨模块契约或架构取舍时按需查阅 [ARCHITECTURE_V1.md](ARCHITECTURE_V1.md) 与 [docs/reference/](docs/reference/)；开发或调用 Agent 端能力前先查 [Write-v0.1.0-Agent-API-Reference.md](docs/write_v0_1_0_agent_api_reference.md)（收录 [src/mcp/](src/mcp/)、[src/memory/](src/memory/)、[src/persistence/](src/persistence/) 全部实装接口、错误码与锁序/read_both() 约束，优先复用现有门面避免重复造轮子）；

仅提供 AI 对话、不做无 AI 降级