# 🐈 养只猫（Raise a Cat）

<img src="assets/project-avatar.webp" alt="养只猫项目头像" width="180">

《养只猫》是本机单用户的 AI 角色陪伴与长期记忆服务。通过 stdio MCP，把经历记忆接入 Claude Code、Codex 或 Antigravity，继续使用你已有的 AI 订阅。

## 它怎样记住你

| 时机 | 行为 |
| --- | --- |
| 新会话或跨现实日首次对话 | 读取一次 Top-K 快照，优先带入用户边界、称呼和活跃承诺。 |
| 当天普通陪聊 | 由宿主延续当前对话，零写工具、零逐轮召回。 |
| 明确追问旧事 | 按主题查询可见历史，包括退档经历，核对当时原话与后续变更。 |
| 明确要求记住、取消或更正 | 以原话提议变更，并用写回执更新当前对话。 |
| 独立后台整理 | 宿主增量读取本地会话，提交有价值的经历。原话无变化时直接返回 `NOOP`。 |

核心容量默认 100 件。同一承诺的改期、取消与兑现共用一个事项身份，退档后仍可查证。角色、剧情线、已有聊天分片和 SQLite 记忆账本保存在本机 `DATA_DIR`。

## 快速接入

安装 Node.js 26 LTS 后运行 `npm ci`，按宿主配置本地 stdio 服务，详见 [接入与后台任务](docs/setup.md)。

本地验证执行 `npm run check` 与 `npm test`。当前 package 版本为 `v0.1.0`。

## 项目文档导航

| 文档 | 说明 |
| --- | --- |
| [接入与后台任务](docs/setup.md) | 本地 stdio MCP 接入配置与宿主独立后台整理提示词 |
| [项目原则与开发护栏](docs/principles.md) | 宿主与记忆服务职责边界、权威数据原则与 G01–G16 核对清单 |
| [技术架构](docs/architecture.md) | 模块职责边界、MCP 工具概览及前台/后台数据流 |
| [记忆数学模型](docs/memory-model.md) | 三种价值函数、容量竞争、因果闭包与初始参数 |
| [数据层架构](docs/data-schema.md) | `DATA_DIR` 布局、JSON 契约、SQLite Schema 与崩溃恢复 |
| [Agent API](docs/api-reference.md) | 8 个 MCP 工具、Memory Core 与 Persistence Facade 接口速查 |

其他参考：[本地研发工作台](sites/write-memory-workbench/README.md) · [M1–M4 历史归档](docs/archived/v0.1.0-m1-m4/)
