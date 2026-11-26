# 《养只猫》技术架构 V1.0 总览

> **定版日期**：2026-11-26 · 对应理论基线：[Write-v0.1.0-M4.md](Write-v0.1.0-M4.md) · 常驻规约：[AGENTS.md](AGENTS.md) / [PROJECT_PRINCIPLES.md](PROJECT_PRINCIPLES.md) / [AI_GUARDRAILS.md](AI_GUARDRAILS.md)

## 一、正式技术栈（V1.0）

| 层级 | 正式选型 | 职责与核心边界 |
| --- | --- | --- |
| **桌面端** | Tauri 2 + Rust + Vue 3 + Vite | Tauri 负责窗口、托盘、悬浮球与子进程托管；Vue 3 + Vite 负责主应用（构建期产出静态资源）；插件 UI 保持 Web Components（Shadow DOM）与主框架解耦。 |
| **应用后端** | Node.js 26 LTS + Express 5 + Microkernel | 监听 `127.0.0.1` 回环边界，承载 Chat Service、OpenAI 兼容 API 适配器、服务槽、显式插件白名单与只读观察总线。 |
| **Agent 入口** | MCP TypeScript SDK v2 + stdio | `@modelcontextprotocol/server` 承接外部 Agent 订阅复用，与桌面端共享同一 `DATA_DIR` 与 `Memory Core`。 |
| **记忆核心** | Memory Core + Evidence + Retrieval + MSC | AI 提议、确定性代码验证；涵盖双主体视点、硬证明/效果/软关联分层、五层预算 MSC、保留与分桶情绪。 |
| **持久化（方案 A）** | JSON Atomic Store + SQLite WAL | Chat 持有完整轮、稳定 `mid` 与不可变归档分片；SQLite（`node:sqlite` + `BEGIN IMMEDIATE`）持有经历账本、独立 MCP 原话与收据；两端通过跨进程围栏与 `read_both()` 协同。 |
| **工程质量** | TypeScript + `node:test` + Vitest + Playwright | 静态类型门 + 后端/记忆/MCP 测试 + Vue 单元/组件测试 + 跨窗口与 UI 端到端测试。 |

---

## 二、系统部署与模块结构图

```mermaid
flowchart TB
    USER["用户"]

    subgraph DESKTOP["① 桌面应用"]
        TAURI["Tauri 2 + Rust<br/>窗口 / 托盘 / 悬浮球 / 进程管理"]
        WEBVIEW["Tauri WebView"]
        VUE["Vue 3 主应用<br/>聊天 / 角色 / 剧情 / 设置"]
        EXT["Web Components（Shadow DOM）<br/>插件 UI 槽位"]
        TAURI --> WEBVIEW
        WEBVIEW --> VUE
        VUE --> EXT
    end

    subgraph NODE["② 桌面后端进程 · Node.js 26 LTS"]
        EXPRESS["Express 5<br/>127.0.0.1 回环安全边界"]
        CHAT["Chat Service<br/>对话事务 / 分区修订 / 稳定 mid"]
        KERNEL["Microkernel<br/>Plugin / Service / 只读观察总线"]
        MEMORY_D["Memory Core 实例 D<br/>read_both() + 确定性验证"]
        ADAPTER["OpenAI Compatible Adapter"]
        EXPRESS --> CHAT
        CHAT --> KERNEL
        KERNEL --> MEMORY_D
        KERNEL --> ADAPTER
    end

    subgraph AGENT["③ 外部 Agent · 独立进程"]
        HOST["Claude Code / Codex / Antigravity"]
        MCP["MCP SDK v2（@modelcontextprotocol/server）<br/>stdio / JSON-RPC"]
        TOOLS["MCP Tools（11 工具）"]
        MEMORY_M["Memory Core 实例 M<br/>read_both() + 确定性验证"]
        HOST <-->|"stdio"| MCP
        MCP --> TOOLS
        TOOLS --> MEMORY_M
    end

    subgraph CLOUD["④ 云端"]
        MODEL["OpenAI 兼容模型 API"]
    end

    subgraph STORAGE["⑤ 共享 DATA_DIR（方案 A）"]
        LOCK["跨进程互斥围栏<br/>成员锁 → 线锁 → 短授权锁"]
        JSON["JSON Chat Store<br/>角色档案 / 聊天原文 / 不可变归档"]
        SQLITE["SQLite WAL<br/>Memory Ledger + 独立 MCP 原话 + 收据"]
    end

    USER --> TAURI
    USER --> HOST
    VUE <-->|"HTTP / SSE"| EXPRESS
    ADAPTER <-->|"HTTPS"| MODEL

    CHAT -->|"持锁原子写入"| LOCK
    TOOLS -->|"持锁角色/提议"| LOCK
    CHAT -->|"聊天原文权威写入"| JSON
    TOOLS -->|"角色查询 / 导卡"| JSON

    MEMORY_D -->|"只读核对 read_both()"| JSON
    MEMORY_D <-->|"事务读写"| SQLITE
    MEMORY_M -->|"只读核对 read_both()"| JSON
    MEMORY_M <-->|"事务读写"| SQLITE

    VITE["Vite<br/>仅开发与构建"]
    VITE -.->|"生成静态资源"| VUE

    classDef app fill:#dbeafe,stroke:#3b82f6,color:#172554
    classDef memory fill:#dcfce7,stroke:#16a34a,color:#14532d
    classDef storage fill:#f3e8ff,stroke:#9333ea,color:#581c87
    classDef cloud fill:#fef3c7,stroke:#d97706,color:#78350f

    class VUE,TAURI,WEBVIEW app
    class MEMORY_D,MEMORY_M,KERNEL memory
    class LOCK,JSON,SQLITE storage
    class MODEL cloud
```

---

## 三、双存储数据与一致性协议图（`read_both()`）

```mermaid
flowchart TB
    subgraph INPUTS["数据入口"]
        DESKTOP["Desktop Chat"]
        AGENT["Agent MCP"]
    end

    subgraph CHAT["Chat Domain · JSON 权威"]
        MSG["Messages"]
        MID["稳定身份 mid"]
        REV["分区 Revision / Generation"]
        ARCH["不可变 History Archive"]
        MSG --> MID
        MSG --> REV
        MSG --> ARCH
    end

    subgraph MEMORY["Memory Domain · SQLite 权威"]
        EXPERIENCE["Experience Ledger<br/>（桌面派生 + 独立 MCP 原话）"]
        EVIDENCE["Evidence / Provenance"]
        RELATION["Hard Proof / Effect / Soft Links"]
        VIEWS["User Card / 分桶 Emotion / Retention"]
        RECEIPTS["Receipts / Idempotency"]
        EXPERIENCE --> EVIDENCE
        EXPERIENCE --> RELATION
        EXPERIENCE --> VIEWS
        EXPERIENCE --> RECEIPTS
    end

    subgraph GUARD["统一读取核对屏障 read_both()"]
        H0["H0 读取前：固定 Revision / Generation / Auth Epoch γ"]
        SNAP["SQLite 一致读快照（固定水位 v）"]
        H1["H1 读取后：再次核对宿主状态"]
        VERIFY{"H0 == H1 且授权仍有效？"}
        ACCEPT["返回已核对上下文 / 允许进入装配"]
        REJECT["有界重试 → 降级（仅留独立已证事实 / 显式缺据）"]
        H0 --> SNAP --> H1 --> VERIFY
        VERIFY -->|"通过"| ACCEPT
        VERIFY -->|"不通过"| REJECT
    end

    DESKTOP -->|"权威写入完整轮 / 改史"| CHAT
    AGENT -->|"提议写入（持跨进程围栏）"| MEMORY
    AGENT -.->|"角色查询 / 导卡"| CHAT
    CHAT -.->|"提交后通知（afterTurn / 改史）"| MEMORY

    DESKTOP -.->|"读记忆上下文"| H0
    AGENT -.->|"recall_context"| H0
    REV -.->|"采样 H0 / H1"| H0
    EXPERIENCE -.->|"提供快照 v"| SNAP
```
