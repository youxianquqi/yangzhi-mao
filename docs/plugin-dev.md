# 插件开发与启停

Write 参考 [Cordis 的上下文与可逆效果](https://github.com/cordiverse/cordis)，但不依赖 Cordis。插件默认关闭，不安装包、不扫描目录。网页只列出发行版固定的内置插件以及本机白名单已有的有效 ID，不会扫描其他目录。以本地 ESM 编写，在项目 `plugins/<id>/` 中放入 `plugin.json` 和入口。可从 [`plugins/_template`](../plugins/_template/) 复制，替换目录、manifest 和组件名。

```json
{
  "id": "my-sidebar",
  "name": "My Sidebar",
  "version": "0.1.0",
  "entry": "index.js",
  "slots": ["sidebar"],
  "permissions": ["ui"]
}
```

`id` 与目录一致，用小写字母、数字和连接号；`entry` 是同目录 JS 文件名。入口固定为 `apply(ctx, config)`；配置来自白名单中的 `config` 对象。禁止绕过 `ctx` 传递私密运行时对象（如数据目录、锁和事务回调）。声明的权限只约束 `ctx` API；进程内插件与宿主共享信任边界。不要在 import 阶段启动任务或产生副作用；放进 `apply`，及时登记清理。初始化失败时内核撤回已登记的托管效果。

```js
/** @param {import('../../src/kernel.js').PluginContext} ctx @param {Readonly<Record<string,unknown>>} _config */
export function apply(ctx, _config) {
    ctx.ui.registerSlot('sidebar', { tag: 'my-sidebar-panel', entry: 'sidebar.js' });
}
```

## ctx 契约

| API | 用法／限制 |
| --- | --- |
| `provide(name, impl)` / `inject(name)` | `agent`（`provide:agent`）为 `{id, run}`，`run` 可带 `.stream`；`storage`（`provide:storage`）是角色／剧情线存储服务；`promptBuilder`（`provide:prompt`）组装精确的模型输入。注入和提供均需相应权限。最后生效的替换卸载后回退到前一个实现；没有替代提示词构建器时，`inject('promptBuilder')` 返回 `undefined`，宿主使用默认拼装。 |
| `on(event, handler)` | 需 `hooks`。见下表。监听器的错误单独记录，不替换正常结果。 |
| `storage.namespace(pluginId)` | 需 `storage`，且只能打开自己的 ID。轻量 JSON KV：`get(key)`、`set(key,value,signal?)`、`delete(key)`；每项最多 64 KiB。 |
| `storage.collection(pluginId)` | 需 `storage`，且只能打开自己的 ID。独立的 JSON 文件集合，支持原子写入及读改写，见下文。 |
| `tasks.run(fn)` | 需 `tasks`。将 `fn(signal)` 加入插件自己的有界 FIFO 队列；返回是否入队。异常单独记录，不阻塞后续任务。卸载时中止运行中的任务、丢弃未开始的任务并等待正在运行的任务退出。任务须响应宿主传入的 signal。 |
| `catalog.hasCharacter(id)` / `catalog.hasTimeline(id)` | 需 `catalog`。异步布尔存在性查询，不返回角色、消息或存档路径。已退役的默认剧情线不算存在。 |
| `migration.readCharacterField(id, field)` | 需 `migrate`。只读旧角色记录的非核心字段，不用于查询存在性，不能读取当前或非活动会话的消息。 |
| `routes.register(method, resource, handler)` | 需 `routes`。受控路径 `/api/plugins/<pluginId>/<resource>/<role-uuid>`；支持 GET、POST、PUT、DELETE。处理函数接收 `{id,body,signal}`，返回 JSON。与核心共用 Host／Origin 和 JSON 限制，不能挂任意 Express 中间件。 |
| `ui.registerSlot(slot, {tag,entry,style?})` | 需 `ui` 且 manifest 声明插槽，只公开已注册的同目录 JS 和可选 CSS 文件。 |
| `onDispose(fn)` / `signal` | 无需额外权限。注册逆序清理（也可从 apply 返回清理函数）；卸载时先撤销路由、钩子、槽位和服务，中止 scope 和排空托管任务，再运行清理。插件自己的定时器、网络请求等也应响应中止。 |

| 事件 | 参数与时机 |
| --- | --- |
| `beforePrompt` | 开始调用 Agent 前：`{characterId,threadId,character,message,sessionId,stateless,signal}`。可返回 JSON，内核将其作为 `{pluginId,data}` 汇总给提示词构建器；默认由 Agent 拼装为上下文。 |
| `onDelta` | `{characterId,threadId,text}`，预览片段，尽力通知；慢监听器可能跳过片段，不阻塞回复。 |
| `afterTurn` | 整轮已原子提交：`{characterId,threadId,sessionId,revisionId,position,regenerate,userText,assistantReply,timestamp,provider?}`。`position` 是用户消息的绝对零基序号（重抽沿用原序号），`timestamp` 是提交时的 ISO 时间。失败或中止且未提交时不发出。 |
| `onThreadMutated` | 编辑、截断或删除已提交：`{kind:'edit'｜'truncate'｜'delete-thread'｜'delete-character',characterId,threadId,index?,provider?,revisionId?,timestamp?,message?}`。编辑／截断带绝对零基 `index` 与活跃 `provider`；编辑另有新修订、提交时间与冻结的 `{role,text}`。删除角色时每条剧情线各发一条，不限定模型分区。 |
| `onSessionReset` | `{characterId,threadId,sessionId:null,provider?}`，重置已提交。 |
| `onMemoryRetrieved` | `{characterId,threadId,retrieval:{selectedCount,structurallySufficient,semanticSource:'model'｜'fallback'}}`，当前提示词检索/装配完成；不表示回复已经提交。`selectedCount` 是装配项数，不是原始证据条数。 |
| `onEmotionChanged` | `{characterId,threadId,emotion:{before,after}}`，后台提交后，角色可见情绪提示发生变化。值为 `null` 或 `cheerful`、`affectionate`、`curious`、`startled`、`hurt`、`irritated`。 |
| `onReplyGenerated` | `{characterId,threadId,reply:{revisionId,characters}}`，完整回复落盘后通知；`characters` 为 Unicode 码点数，不含正文。 |
| `onCharacterStateChanged` | `{characterId,state:{kind:'created'｜'updated'｜'deleted'}}`，角色增、改、删提交后通知；不含角色资料。 |

通知负载只读；旧事件新增的 `provider`、编辑元数据可解构读取，但不改变原事件的枚举字段。提交后通知有限时，可用于小型同步清理；耗时工作用 `ctx.tasks`，不要等待网络或模型调用。

后四个事件供表现层通过 `hooks` 订阅：快照含固定字段、深冻结，不含原文、提示词、密钥或存储句柄。它们是尽力通知，不阻塞回复，不是可靠消息队列；忙碌监听器可能错过下一次通知。异常及超时按现有钩子机制隔离。仅当前提示词构建器可用 `reportMemory` 上报两种记忆观测；订阅不会获得发布权限或跨插件存储权限。

```js
export function apply(ctx) {
    ctx.on('onReplyGenerated', ({ characterId, reply }) => {
        // 仅通知表现层某角色已有一条已提交回复；不读取或写入原始经历。
        console.info(characterId, reply.characters);
    });
}
```

### 提示词构建与后台任务

`ctx.provide('promptBuilder', async turn => prompt)` 接收只读回合快照：`characterId`、`threadId`、`character`、`message`、`sessionId`、`provider`、`model`、`revisionId`、`position`、`regenerate`、`signal`、已提交历史窗口 `history` 和 `contributions`。兼容请求中的 `memory` 字段通过可选 JSON `options` 传入。构建器返回 `{messages:[{role,content},…],outputTokens}`，消息角色为 `system`、`user` 或 `assistant`。只有声明 `stateless: true` 和 `promptTransport: {model}`、能够按原样发送该结构的 Agent 使用此槽位。角色资料、消息及贡献都应视为不可信数据。

构建器不落剧情线存档，不启动依赖成功提交的工作；用 `revisionId` 对应 `afterTurn`。构建器的 4xx 校验错误正常返回；其他构建故障记录诊断并终止该轮，不以默认历史替换用户选定的上下文。没有适用构建器时使用默认拼装；显式提供记忆视点时则拒绝请求。卸载取消仍使用该构建器的回合（已提交记录不会回滚）。

### 集合存储

`ctx.storage.collection(pluginId)` 与 KV 使用不同文件：`DATA_DIR/plugin-data/<pluginId>/collection/<key>.json`。支持异步 `get(key)`、`set(key,value,signal?)`、`delete(key,signal?)` 和 `update(key,change,signal?)`。`get` 读不到文件时返回 `undefined`；`update` 在集合的写入锁内以旧值计算新 JSON，回调返回 `undefined` 表示不改。回调内不要再次写入同一集合（即使键不同）；不同进程竞争写锁时返回 409。写操作绑定插件卸载信号，已提交的写入不回滚。

键只能用小写 ASCII 字母、数字、下划线和连字符，必须以字母或数字开头，最长 96 字符，禁止路径和设备名。每文件默认最大 16 MiB，宿主可配置至 64 MiB。集合和对话是独立的事务，卸载不删除文件。`readLegacy(key)` 仅为内置 `memory-v1` 提供固定键的只读迁移入口，返回 UTF-8 文本或 `undefined`；不能用来读取任意文件。

例如 manifest 声明 `"permissions": ["hooks", "tasks", "storage"]` 后，可在剧情线提交后异步维护一个派生记录：

```js
/** @param {import('../../src/kernel.js').PluginContext} ctx @param {Readonly<Record<string,unknown>>} _config */
export function apply(ctx, _config) {
    const turns = ctx.storage.collection('my-turn-index'); // 必须与 manifest ID 一致
    ctx.on('afterTurn', ({ threadId, revisionId, timestamp }) => {
        ctx.tasks.run(signal => turns.set(threadId, { revisionId, timestamp }, signal));
    });
}
```

## Web Components

浏览器模块用 `customElements.define()` 注册组件；用 `attachShadow({mode:'open'})` 隔离样式。宿主在当前角色实例上设置 `character-id` 和 `thread-id` 属性：`sidebar` 每个注册项一个；`message-actions` 仅给已提交的消息挂载，另外提供只读的 `.message`（`role,text,index`，其中 `index` 是剧情线中的绝对零基序号）。组件可用 `observedAttributes` 随角色变更刷新，用 `disconnectedCallback` 停止自己的请求或监听。组件名称需用插件 ID 作前缀。

CSS 通过注册的同源文件加载；在 Shadow DOM 里加 `<link rel="stylesheet">`，路径可用 `new URL('./sidebar.css', import.meta.url)`。样式可继承宿主的 `--text`、`--panel`、`--border`、`--accent` 等主题 Token（以[样式表](../public/styles.css)为准）。不要拼接 HTML；用 `createElement` 和 `textContent`。Shadow DOM 只隔离样式，同源脚本并不隔离权限。

### 工具栏扩展与角色卡

`toolbar` 是增补插槽，不替换设置与帮助；即使没有选择角色也会挂载。工具可通过正常的同源 API 创建角色，成功后从组件发送冒泡、可穿过 Shadow DOM 的 `write-character-created`（`detail` 为已创建角色的 ID），宿主将刷新角色列表。

内置 `card-importer` 默认关闭。在网页设置启用后，从顶栏导入 [Character Card V2](https://github.com/malfoyslastname/character-card-spec-v2/blob/main/spec_v2.md)／SillyTavern JSON 或含 `chara` 文本块的 PNG。PNG 限 10 MiB，JSON／解码卡内容限 1 MiB；浏览器在本机解析，只把预览确认后的角色名称、设定和开场白提交到既有角色接口，不上传原图。人物志、系统提示、附件和扩展字段不会导入。

## 配置与卸载

将已审查的目录放入 `plugins/`，在 `DATA_DIR/plugins.json` 中显式启用。例如：

```json
{
  "plugins": {
    "story-clues": { "enabled": true },
    "agent-openai-compat": {
      "enabled": true,
      "config": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "填入可用模型名",
        "apiKeyEnv": "OPENAI_API_KEY"
      }
    },
    "persona-guard": {
      "enabled": true,
      "config": { "persona": "我是一名侦探，自己决定行动。", "noTakeover": true, "noRepetition": true }
    },
    "agent-antigravity": { "enabled": false }
  }
}
```

- 模型插件会对 `baseUrl` 追加 `/chat/completions`。DeepSeek 可配置 `https://api.deepseek.com`，Ollama 可配置 `http://127.0.0.1:11434/v1`。HTTPS 或回环 HTTP，不跟随重定向。设 `apiKeyEnv` 时填环境变量名，不在文件里填密钥；本机无鉴权可省略。可选 `timeoutMs`（1000–600000）。此插件会发送该 Agent 下保存的历史、角色、当前消息和钩子上下文；改指另一服务前先按需重置历史。
- 线索本按剧情线保存。原角色的旧笔记仍可在默认线读取，新增剧情线互不共享。兼容 HTTP Agent 声明 `stateless: true`，每轮会重新读取最新已保存的阶段摘要与线索；有状态 CLI 只在开启远端会话时注入。
- 编辑或截断消息保留线索本；删除剧情线清理其专属笔记，删除角色同时清理旧版角色笔记。
- `memory-v1` 在网页设置中默认关闭，可热启停。启用后为支持精确 Prompt 的模型接管拼装；只使用选定视点可见的证据，不拼接通用历史窗口或其他插件的贡献，以免把视点之后的资料混入请求。用提交事件记录已完成回合，后台更新派生记忆。启用期间收到重抽、编辑、截断或删除通知后，相应证据与派生投影会失效或重算，不再参与后续检索。停掉旧版进程后，首次提交记忆时可从旧版记忆文件（包括待发布日志）导入，不改写旧文件。角色与聊天记录始终由宿主维护。
- `persona-guard` 每轮附加用户人设（最多 2000 字符）与软提示，`noTakeover`、`noRepetition` 默认启用，可单独关闭。不检查或改写输出，也不保证模型遵守。
- Antigravity 插件依赖已登录的 `agy`，可配 `bin`、`timeoutMs`，也兼容 `AGY_BIN`、`AGY_TIMEOUT_MS`。仍要求 CLI 确认会话级严格工具权限，不自动降级。
- 网页设置可热启停固定的内置插件，也可停用已在白名单中的插件。手动修改白名单后须重启；宿主可用 `kernel.unregister(id)` 或 `kernel.dispose()` 。卸载不会抹去已保存的角色、线索或历史。浏览器不会清出已加载的模块；组件应在断开时停止自己的副作用，必要时刷新页面。
- 结构化日志含 `plugin_failed`、阶段和错误码，不含模型密钥或提示词。异步故障隔离不会阻止恶意原生插件阻塞或退出 Node 进程。只启用你信任的代码。

## 接管或隐藏默认能力

manifest 可增加可选数组 `"overrides": ["agent", "thread-selector"]`、`"hides": ["character-sidebar"]`。仅支持下列命名默认能力，不可接管本机监听、Host／Origin、CSP、宿主锁、安全模式或设置与帮助入口。

| 能力 | 覆盖要求 | 可隐藏 |
| --- | --- | --- |
| `agent`、`storage` | 声明对应 `provide:*` 权限并调用 `ctx.provide()`，不得提供空值。替换存储应遵守原子提交和取消契约。 | 否 |
| `promptBuilder` | 声明 `provide:prompt` 并调用 `ctx.provide('promptBuilder', impl)`。在 `overrides` 中声明后会显示在网页设置。 | 否 |
| `character-sidebar`、`thread-selector`、`main-view` | 声明 `ui` 权限和对应 `slots`，并将替代组件注册到同名插槽。 | 是 |

一个插件不能同时在两个数组里声明同一能力。普通 `sidebar` 插槽仍用于添加面板，不会接管默认角色选择器。多插件竞争时，最后成功激活者生效，日志用 `SLOT_CONFLICT` 标记槽位和双方 ID；停用后恢复仍活动的上一个实现，没有替换时恢复默认。替代模块加载失败时默认界面仍可用。角色和剧情线替代选择器可发送冒泡、可穿过 Shadow DOM 的 `write-select-character` 或 `write-select-thread` 事件，`detail` 为目标 ID。

遇到插件故障，先停止服务，再以 `SAFE_MODE=1` 启动（PowerShell：`$env:SAFE_MODE='1'; npm start`；macOS/Linux：`SAFE_MODE=1 npm start`）。此时不导入任何白名单插件，设置页仍可保存开关；关闭有问题的插件后，清除变量并重新启动。

## 如何借助 AI 自行配置其他兼容模型或 CLI 插件

- 普通用户只需在网页设置中选 DeepSeek 或 MiniMax，填入官网 API Key。模型调用会将角色信息、当前消息和必要上下文发送到配置的模型端点。连接测试只访问该预设允许的官方域和数字回环地址，不发送存档。
- 进阶配置时，把供应商的公开 API 文档和本指南交给 AI，不要交出真正的密钥或存档。可提示：「请根据这份文档为 Write 配置支持 Chat Completions SSE 的 `agent-openai-compat`，注明准确的 Base URL、模型名和密钥环境变量名，只输出 `plugins.json` 片段与离线测试方式。」先检查地址是否可信，再配置环境变量。
- Codex 仍可用：先自行安装并登录，再设置 `WRITE_AGENT=codex` 后启动；Antigravity 使用现有的 `agent-antigravity` 插件。要写其他 CLI 插件，请 AI 按 `AgentAdapter` 契约及 `plugins/_template` 起草，保持直接启动进程、禁用工具和只读沙箱，并用本地假的 CLI 测试取消、超时和完整结束。不要启用不支持严格权限的适配器。
