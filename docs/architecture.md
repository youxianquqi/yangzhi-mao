# 微内核架构

| 层 | 职责 |
| --- | --- |
| `src/kernel.js`、`src/plugin-loader.js` | 类型化 `ctx`、白名单、服务槽、钩子、托管任务及卸载。不包含剧情插件逻辑。 |
| `server.js`、`src/chat.js` | 本机 HTTP 边界、角色与剧情线、SSE 和对话事务。 |
| `src/storage.js`、`src/plugin-collection.js`、`src/character-lock.js`、`src/agents/` | 默认 JSON、隔离的插件集合、宿主跨进程锁、Codex 与 Agent 契约。 |
| `public/` | 原生聊天壳、分页与 SSE；插件界面经声明挂载到 Shadow DOM 槽位。 |
| `plugins/` | 默认不执行，通过 `ctx` 扩展，不由核心导入。 |

```text
浏览器 → HTTP 安全边界 → 对话事务／剧情线锁 → 默认 JSON（storage 槽）
                              │ 已提交历史、角色、输入
                              ↓
                         beforePrompt → 贡献
                              ↓
                   promptBuilder 槽（无状态精确传输）
                   或默认拼装（没有适用的替换）
                              ↓
聊天预览 ← SSE delta／onDelta ← agent 槽 → 完整且有效的回复
                                                ↓
                                         wx 临时文件 + rename
                                                ↓
                                          afterTurn 通知 → 插件任务／集合
                                                ↓
浏览器 ← JSON／SSE done ←------------------- 宿主返回已提交结果

编辑／截断／删除 → 宿主提交 → onThreadMutated 通知
清空会话         → 宿主提交 → onSessionReset 通知
```

## 两层边界

宿主固定维护数字回环监听、Host／Origin／JSON 边界、CSP、跨进程锁、原子写入原语、白名单和安全模式。这些没有插件接管接口。授权插件可以替换 `agent`、`storage`、`promptBuilder` 和三个前端默认槽位。核心仍负责角色、剧情线和完整对话事务；替换存储实现仍须提供原子提交。插件只能通过 `apply(ctx, config)` 注册托管效果，不接收宿主目录或事务对象；进程内插件不属于隔离沙箱。卸载先撤销路由、钩子和槽位，再中止 scope、排空托管任务和逆序清理。默认模型是 DeepSeek，可在网页切换 MiniMax；两者与旧 Codex 存档各自隔离。

## 首次打开

设置只报告是否已配置可用的默认模型或是否有活动的替代 Agent，不替用户发起试用请求。浏览器仅在尚无模型时提供首次引导；完成或跳过后按当前浏览器保存状态。顶栏的设置和帮助始终留在宿主界面，不受默认槽位接管影响。

## 磁盘与并发

- 角色档案和默认剧情线兼容 `DATA_DIR/characters/<roleId>.json`。旧单会话记录虚拟映射到与角色同 UUID 的默认线，读取不改写。额外剧情线写在 `DATA_DIR/threads/<roleId>/<threadId>.json`，各自维护 Agent 专属的本地记录与可丢弃的远端 `sessionId`。删除最后一条剧情线返回 409。旧接口使用默认线；若该线已删除，则使用下一条仍存在的线。
- 同一剧情线的消息修改、重抽和发送共享一把跨进程锁；不同线独立。涉及成员变更或角色删除的操作另做协调。操作正在进行时返回 `409 CHARACTER_BUSY`；只有在确认同机持锁进程已退出且令牌相符时才回收遗留锁。不要在共享盘上使用锁目录。
- 一轮成功后才写入。目录与文件以 `0o700`／`0o600` 创建（Windows 由父目录 ACL 主导）；写入经过 `wx` 临时文件和 `rename`。只有提交成功才发出 `afterTurn`，携带同一提交的 revision、绝对消息位置和时间；修改通知也不覆盖未提交操作。提交前观察到 Abort 时回收子进程、释放锁、保留原文件。若连接正好在提交后断开，先重新读取历史，不要自动重发。远端 CLI 已收到的输入或会话状态无法随本地 Abort 回滚。
- 编辑只替换目标文本，不改角色也不重新生成后文；回退删除目标及之后的内容。两者均清空当前远端续聊引用。重抽用最后一个用户输入和早于它的已提交历史开启新远端会话，成功才替换最后一条助手回复，失败仍保留旧回复。默认适配器发送本地历史作为新会话的上下文，不自动重试。
- 每个角色最多 24 条剧情线。默认存储按线、按 Agent 保存最近最多 200 条活跃消息；超过窗口时，较早消息写入 `DATA_DIR/archives/<role>/<thread>/<provider>/` 的私有不可变分片。先写分片，再由主记录原子 `rename` 发布引用；只有主记录发布成功才可读到新增历史。旧版内联存档可直接读，下一次成功写入时再按需归档，无须预先迁移。模型只接收活跃窗口，不会随全量归档持续扩大请求。
- 默认每页 60 条（接口允许 1–100 条），最多取 `before` 之前的消息（不含该序号）。跨分片与活跃窗口返回同一绝对零基 `start`、总数和 `revision`。编辑、回退、重抽要求当前修订；版本冲突返回 `409 THREAD_CHANGED`，不把旧序号用于新历史。兼容角色接口仍返回原形状，归档后的 `messages` 是活跃窗口；完整历史请使用剧情线分页接口。
- 插件的 64 KiB JSON KV 和较大文件集合都位于 `DATA_DIR/plugin-data/<pluginId>/`；集合由宿主独立管理，文件只通过安全键访问。内置 `memory-v1` 在本地目录模式下使用 `DATA_DIR/plugin-data/memory-v1/memory.sqlite`（需要 Node.js >= 22.13.0 原生 `node:sqlite`，开启 `WAL` 与 `busy_timeout=5000`），通过 `BEGIN IMMEDIATE` 增量事务支持桌面与 stdio MCP 跨进程安全并发；首次空库初始化会自动从旧版 `collection/state.json` 或 `DATA_DIR/memory/` 无损迁移并保留原文件作只读备份。停机备份时请先退出桌面端与 MCP，再完整复制 `data/` 目录（含 `.sqlite`、`-wal`、`-shm`）。插件数据单独原子提交，不属于聊天事务，也不随角色删除或卸载自动清理；插件可通过通知维护自己的派生状态。只提供旧角色存储接口的替代实现可继续运行默认线，无法创建额外的剧情线。

## HTTP 与 SSE

`C = /api/characters/:id`，`T = C/threads/:threadId`，`M = T/messages`。所有 POST、PUT、PATCH 带 `Content-Type: application/json`。

| 方法与路径 | 行为 |
| --- | --- |
| `GET /api/characters` · `POST /api/characters` | 列出／创建角色，创建接收 `name`、`description`、可选 `greeting`。 |
| `GET C` · `PUT C` · `DELETE C` | 读／编辑／删除角色。 |
| `GET C/threads` · `POST C/threads` | 列出剧情线；用 `{name}` 新建，返回概要。 |
| `GET T` · `DELETE T` | 读剧情线元数据（不含聊天明细）／删除该线。 |
| `GET M?before=…&limit=60` | 返回 `{messages,start,total,revision}`；省略 `before` 获取最新页。 |
| `POST M` · `POST M/stream` | `{message,revision?}`；JSON 或 SSE。 |
| `PATCH M/:index` · `DELETE M/:index?revision=…` | `{text,revision}` 单条编辑；DELETE 从目标开始截断。序号从 0 开始。 |
| `POST M/regenerate` · `POST M/regenerate/stream` | `{revision}`；JSON 或 SSE 重抽最后一条助手回复。 |
| `DELETE T/session` | 清空本线当前 Agent 的消息和续聊引用，不影响其他线或其他 Agent。 |
| `POST C/messages` · `POST C/messages/stream` · `DELETE C/session` | 保留原路径及数据形状，作用于兼容线。 |
| `GET /api/health` · `GET /api/plugins/ui` · `GET /api/plugins/ui/defaults` | 当前 Agent／插件 UI 与生效的默认槽位接管。 |
| `GET /api/settings` · `PUT /api/settings/model` | 本机模型及插件状态，模型密钥仅回传配置状态与脱敏末尾。 |
| `POST /api/settings/model/test` · `PUT /api/settings/plugins/:id` | 有时限、限制目标的连接探测；显式更新白名单并同步进程内生命周期。 |

设置端点仅接受数字回环同源请求。模型设置与密钥原子保存于独立的 `DATA_DIR/secrets.json`（Unix `0o600`），不进入角色档案或日志；官方端点可使用更高优先级的环境变量。

SSE 请求与普通 JSON 请求共享安全校验。开流前可返回普通 4xx JSON；开流后保持 HTTP 200，使用 `text/event-stream; charset=utf-8` 和 `X-Request-Id`。

| 事件 | 数据 |
| --- | --- |
| `delta` | `{text}`：仅供预览。 |
| `done` | `{sessionId,messages,updatedAt,provider}`，剧情线路径另带 `threadId,revision,total`。正常发送的 `messages` 是本轮两条，重抽只含新助手回复。 |
| `error` | `{error,code,requestId,status}`：流内失败，不提交。 |

插件生命周期、权限与 UI 接入见[插件指南](plugin-dev.md)。桌面与 Agent 共享记忆的写入、检索与并发边界见 [memory-v1 三层架构](memory-v1.md)。
