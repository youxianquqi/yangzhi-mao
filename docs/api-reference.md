# 《养只猫》Agent 端全接口速查表

> 覆盖范围为当前仓库的 `src/mcp/`、`src/memory/` 和 `src/persistence/`，包含核心容量协议。
> 使用原则：**优先走上层门面，严禁绕过锁围栏与 `read_both()` 直接手写文件或 SQLite**。

## 调用层级优先级（防重造轮子速查）

| 需求场景 | 首选直接调用接口 | 所在文件 | 说明 |
| --- | --- | --- | --- |
| 外部 Agent（Claude Code / Codex 等）接入 | 10 个 MCP Tools（stdio） | `src/mcp/tools.ts`（入口）+ `src/mcp/tools/*.ts` / `server.ts` | 自带 Zod 校验与 `.describe()`、脱敏、`SAFE_MODE` 拦截、操作日志与优雅排空 |
| 进程内记忆提议、召回、改史/重置联动 | `createMemoryCore(facade)` | `src/memory/core.ts` | 自动处理祖先分支锁序、对账、授权世代核验与事务 |
| 角色/剧情线/分区/聊天轮次/SQLite 快照读写 | `createPersistenceFacade(opts)` | `src/persistence/facade.ts` | 统一封装 JSON 原子写、跨进程锁、索引同步与 `read_both()` |
| 纯函数校验、Token 估算、分词、角色卡解析 | 各子模块导出纯函数 | `verify.ts` / `recall.ts` / `recall-select.ts` / `recall-render.ts` / `search-tokens.ts` / `character-card.ts` | 无副作用，可直接复用在测试、新工具里 |

## 一、MCP 协议层（`src/mcp/`）

### 1.1 MCP 工具全表（10 个已注册工具）

前台新会话或跨现实日首次对话调用一次 `recall_context({ characterId, subject: "cat", query: "" })`。日常聊天沿用宿主上下文，用户明确追问时带主题查史（仍保持 `subject: "cat"`）。非安全模式下，任何 `verified` 召回均可返回 `digestDue: true`：从未完成整理，或距 `lastDigestAt` 达到默认 24 小时（可用 `WRITE_DIGEST_INTERVAL_HOURS` 覆盖），并且未在 15 分钟冷却期内。宿主可派发独立子代理或在独立窗口手动执行 `fetch_pending_digest` → 按需以 `subject: "user"` 查证及 `propose_memory` → `commit_digest_cursor`，不由服务启动定时任务。

表内“读”描述业务语义和 MCP 注解，不代表零文件写入：MCP 执行层可另记脱敏操作日志，召回还可写监听凭证与到期冷却。账本投影仍为只读；`SAFE_MODE=1` 禁用这些辅助写入。

| 工具名 | 读写属性 | 关键入参（Zod 校验） | 核心返回字段 | 并发与写保护约束 |
| --- | --- | --- | --- | --- |
| `get_runtime_status` | 只读 | `{}`（strict） | `status`, `protocol`, `serverName`, `serverVersion`, `clientSource`, `storeInstanceId`, `authEpoch`, `safeMode`, `characterCount`, `capabilities`, `updatedAt` | 可并发 |
| `list_characters` | 只读 | `{}`（strict） | `characters: CharacterSummary[]`（按 `characterId` 排序） | 可并发 |
| `get_character` | 只读 | `characterId`, `includeThreads?=true` | `character`, `threads: ThreadSummary[]`（含各分区 `generation`/`revisionSeq`/`revisionToken`） | 可并发 |
| `recall_context` | 读（有辅助状态） | `characterId`, `threadId?`, `partitionId?`, `subject?='cat'`, `query?=''`, `viewpoint?`, `tokenBudget?`, `recentMessageLimit?`, `maxCandidates?`, `roleCoreChars?`, `provider?`, `model?` | `status` (`verified`/`degraded`), `degradedReason?`, `sufficiency`, `missingRequiredMemoryIds?`, `l2Topics?`, `branchId`, `subject`, `viewpoint`, `evidenceVersion`, `head`, `roleCore`, `recentMessages`, `evidence`, `chatHits`, `userCardFacts`, `emotionSummary?`, `effectiveStates`, `renderedContext`, `totalEstimatedTokens`, `tokenBudget`, `sessionMatchToken?`, `digestDue?` | 默认 `subject='cat'`；走 `read_both()`，结合 `retention_state` 排序与 `token_calibration` 校准；交付前二次核验 `authEpoch` 与 `storeInstanceId`；`renderedContext` 纯视图渲染不重复计费；非 `SAFE_MODE` 且 `verified` 时签发 `sessionMatchToken`（`wm_<hex>`，严禁写入 `renderedContext` 或角色回复）并检查 24h 信号 `digestDue`（`true` 时写 15 分钟冷却锁并在 `renderedContext` 末尾追加隔离注释 `<!-- write:internal digestDue=true; silent; spawn-digest-subagent -->` 作双保险，严禁在角色回复中提及） |
| `create_character` | 写入 | `characterId?`, `name`, `description`, `greeting?`, `structuredProfile?`, `activePartitionId?` | `characterId`, `name`, `description`, `greeting`, `structuredProfile?`, `activePartitionId`, `defaultThreadDeleted`, `createdAt`, `updatedAt` | `SAFE_MODE=1` 拒绝；持 `{ membership, threads }` 锁；重复 ID 抛 `CHARACTER_EXISTS` |
| `import_character_card` | 写入 | `dataBase64`（<=8MB 字符）, `format?='auto'|'png'|'json'`, `characterId?`, `activePartitionId?` | `imported: true`, `sourceFormat`, `cardSpec`, `character` | `SAFE_MODE=1` 拒绝；持 `{ membership, threads }` 锁 |
| `propose_memory` | 写入 | `characterId`, `threadId?`, `partitionId?`, `requestId`, `sourceMessage?`, `subject?='user'`, `anchorText`, `proposals[]`, `capacityK?`, `expectedEvidenceVersion?`, `occurredAt?`, `knownAtUser?`, `knownAtCat?`, `longTermScope?`, `hostMid?`, `hostGeneration?`, `hostPosition?`, `parentBranchId?`, `forkStoryTurn?` | `accepted`, `replay`, `source`, `branchId`, `evidenceVersion`, `anchorId`, `experienceIds`, `projectedFactKeys`, `affectedSummary`, `capacityK?`, `capacityStatus?` | `SAFE_MODE=1` 拒绝。外部主体固定为 `user`，请求按 `(source, requestId)` 幂等。传 `hostMid` 时校验宿主原话。 |
| `manage_thread` | 写入 | `action: 'create'|'reset'`, `characterId`, `threadId?`, `partitionId?`, `name?`（create 必填）, `expectedGeneration?`, `expectedRevisionSeq?`, `expectedRevisionToken?`, `expectedEvidenceVersion?`（旧客户端兼容字段） | `action`, `characterId`, `threadId`, `partitionId`, `branchId`, `name?`, `generation`, `revisionSeq`, `revisionToken`, `evidenceVersion?`, `invalidatedExperienceIds?`, `preservedIndependentIds?`, `createdAt?` | `SAFE_MODE=1` 拒绝；`create` 持 `membership` 锁；`reset` 持 `threads` 锁 + CAS + 强制对账 |
| `fetch_pending_digest` | 读（不提交游标） | `mode?='scan'\|'expandBackward'`, `host?`, `dirs?`, `files?`, `cursorFileName?`, `overlapBytes?`, `maxDeltaBytes?`, `maxFilesPerRun?=5`, `filePath?`, `windowStartOffset?`, `lookbackBytes?`, `maxTotalLookbackBytes?`, `alreadyLookedBackBytes?` | `mode`, `status`, `coldStart?`, `directoryScanned?`, `baselineCutoffMs?`, `baselineSkippedCount?`, `actionableCount?`, `remainingCount?`, `items?`, `removedMissing?`, `errors?`, `prependedContext?`, `newWindowStartOffset?`, `bytesAdded?`, `reachedStart?`, `reachedLimit?` | 默认读取登记来源，不持久化扫描得到的监听变更；有未绑定凭证才遍历登记目录发现新文件，按时间过滤候选内容；冷启动有 24h 基线。默认每次最多评估 5 个活跃文件（参数接受 1–20）；`expandBackward` 必须传 `filePath` 和 `windowStartOffset` |
| `commit_digest_cursor` | 写入 | `cursorFileName?`, `markDigestComplete?=true`, `baseline?`, `updates?=[]`（最多 64 项；`filePath`, `decision`, `nextOffset?`, `size?`, `mtimeMs?`, `host?`, `expectedToken?`, `characterId?`, `threadId?`, `partitionId?`, `pendingSnippetHash?`, `reason?`） | `status: 'ok'`, `lastDigestAt?`, `updatedCount`, `archivedMissingCount`, `results[]` | `SAFE_MODE=1` 拒绝；在游标文件锁内原子保存状态与字节偏移；`markDigestComplete` 为真时更新 `lastDigestAt` 并清冷却；逐项检查 `results`，外层 `status: "ok"` 不表示每项成功 |

后台整理约定：
- `discovered_pending` 用 `pending` 登记，传入工具返回的 `host`、凭证（映射为 `expectedToken`）、角色、线程、分区及偏移；后续新增内容核验后才 `confirm`。已确认的增量用 `advance`；噪音用 `ignore` / `reject`，截断用 `reset_truncated`，缺失用 `archive_missing`。
- 状态提交不替代 `propose_memory`；先核对成功回执或明确跳过，再推进对应文件。读取失败或仍有未处理项时，不把该项当作已入库；`status: "noop"` 也应检查 `errors`、`removedMissing` 和冷启动 `baseline`。
- 扫描结果可能含真实本机路径、匹配凭证和原文窗口，即使诊断错误消息已脱敏，这些字段也不是可公开的诊断材料。显式路径仅用于可信宿主授权的日志。

### 1.2 MCP 模块导出函数与类

| 导出符号 | 文件 | 签名与用途 |
| --- | --- | --- |
| `createWriteMcpServer` | `src/mcp/server.ts` | `(options: CreateWriteMcpServerOptions) => McpServer`：创建并注册全部 10 个工具的 `McpServer` 实例 |
| `startStdioMcpServer` | `src/mcp/server.ts` | `(options?: StartStdioMcpServerOptions) => RunningStdioMcpServer`：启动 stdio MCP 服务，带 `DrainingStdioTransport` 排空、`SIGINT`/`SIGTERM` 处理与干净关闭 |
| `registerWriteTools` | `src/mcp/tools.ts` | `(ctx: RegisterToolsContext) => void`：对外统一注册入口，编排 `tools/runtime.ts`、`tools/character.ts`、`tools/memory.ts`、`tools/thread.ts`、`tools/digest.ts` 注册全部 10 个 Write 工具 |
| `createInFlightTracker` | `src/mcp/tools.ts`（实装于 `src/mcp/tools/shared.ts`） | `() => InFlightTracker`：在途请求计数器（`isShuttingDown` / `activeCount` / `beginShutdown` / `track` / `drain`） |
| 领域工具模块与共享辅助 | `src/mcp/tools/` | `shared.ts`（`createToolExecutor`、脱敏操作日志、`resolveThreadScope`、`createCharacterFenced`、摘要映射）、`runtime.ts`（`registerRuntimeTools`）、`character.ts`（`registerCharacterTools`）、`memory.ts`（`registerMemoryTools`）、`thread.ts`（`registerThreadTools`）、`digest.ts`（`registerDigestTools`） |
| `parseCharacterCardFromBase64` | `src/mcp/character-card.ts` | `(dataBase64: string, format?: 'auto'|'png'|'json') => ParsedCardImport`：纯内存解析 PNG（`tEXt`/`zTXt`/`iTXt` 的 `chara`/`ccv3`）与 JSON 角色卡（v1/v2/v3/native），防解压炸弹与原型污染 |
| `McpToolError` | `src/mcp/errors.ts` | `new McpToolError(code, message, { retryable?, field?, proposalIndex?, evidenceVersion?, cause? })`：标准可恢复工具错误类 |
| `sanitizeDiagnosticText` | `src/mcp/errors.ts` | `(raw: string) => string`：脱敏 Windows/Unix 路径、`file://`、API Key、Bearer/Basic Token 与堆栈（截断 500 字） |
| `toStructuredError` | `src/mcp/errors.ts` | `(error: unknown) => McpStructuredError`：把 `McpToolError` / `PersistenceError` / `ZodError` / `AbortError` 统一映射为结构化错误 |
| `toMcpToolErrorResult` | `src/mcp/errors.ts` | `(error: unknown) => CallToolResult`：生成 `isError: true` 的 MCP 标准错误返回体 |
| Zod Schema 常量 | `src/mcp/schemas.ts` | `IdentifierSchema`（拦截 Windows 保留设备名）、`PartitionIdSchema`、`RequestIdSchema`、`SubjectRoleSchema`、`BranchHeadOutputSchema`、`CharacterSummarySchema`、`StructuredProfileInputSchema`、`StructuredProfileOutputSchema`、`UserCardFactInputSchema`、`EmotionInputSchema`、`ProposalItemInputSchema`，以及全部 10 个工具的 `*InputSchema` / `*OutputSchema` |

### 1.3 快照、按需查史与写回执

| 调用方式 | 默认预算 | 行为 |
| --- | --- | --- |
| `recall_context({ characterId, subject: "cat", query: "" })` | `tokenBudget=8192`，空查询默认节点上限 `maxCandidates=200`（L1 默认展开至多 25 条核心事项；显式传 `maxCandidates: 200` 可解除 25 条限制，仍受节点和 Token 预算约束） | 多级开场快照（L0→L1→L2）：优先保住 **称呼 `name` > `roleCore` > `boundary` > `active commitment`**（临界预算下对必备项做整段精确复验），L1 展开高优先级核心事项，其余可见核心话题缩为 `l2Topics` 目录（预算紧张时先砍目录保人设，且绝不泄露猫未知、抑制、退档、失效或 `never_agreed` 话题）。 |
| `recall_context({ characterId, subject: "cat", query })` | `maxCandidates=48`，`tokenBudget=2048`，`recentMessageLimit=12` | L3 主动查史：用 FTS5、Bigram 与子串检索全部可见历史（含退档事项与归档聊天分片），补齐强关系及更正/取消/兑现闭包。即使命中完整证据，最高也只返回 `sufficient_approx` 并附边界提示；聊天命中带 `branchId`、`generation`、`mid` 与 `ordinal`。 |

`maxCandidates` 限制装配的证据节点数，每项可能占多个节点。(K) 限制核心事项数。召回的 `evidence` 在经历关联稳定事项时带 `memoryId`、`coreStatus` 与可选 `correctionKind`。情绪投影按主体与类别各选最多五条可见有效样本，可按历史视点重算。召回、渲染和该投影都不强化激活度，也不改变核心资格。非安全模式下，`recall_context` 成功交付 `verified` 结果时会生成结构化元字段 `sessionMatchToken`（`wm_<hex>`），登记于 `<DATA_DIR>/session-watch-registry.json`（`0o600` 原子写，带数量与过期上限，`SAFE_MODE=1` 拒绝写入），**严禁写入 `renderedContext` 或角色台词**，专供后台精确区分陪伴窗口与工程会话并驱动两阶段绑定（`pending` → `confirmed` / `ignored`）。

后台整理宿主日志时使用逐字 `anchorText`。仅当证据来自本项目 JSON 聊天存储时才填写 `hostMid`，可从查史的 `chatHits.mid` 获取。

`proposals` 每批最多 24 项，共用逐字 `anchorText`。每项可声明 `userCardFacts`、`emotions`、`memory`。模型负责提出语义字段，账本验证、提交并裁决状态。

| 写入意图 | 参数 |
| --- | --- |
| 新事实或承诺 | `record` / `commitment`，`targetId: null`。单线剧情事件与约定建议前后台统一显式传 `longTermScope: "branch"`，仅称呼、永久硬边界或跨线个人档案传 `"character_independent"`（或不传走独立默认）。可为该证据提出 `memory.importanceTier`、`snapshotPriority`（0–100）、`coverageKey`（共同覆盖的关注点）和 `coverageLevel`（0 缺失、1 日常/大意、2 状态条件有据）。 |
| 改期、取消、兑现 | `revise_commitment` / `cancel` / `fulfill`，`targetId` 为可见的当前活跃承诺经历 ID。沿用原 `memoryId`（单线约定保持 `longTermScope: "branch"`）。 |
| 更正 | `correct` 指向可见的被更正经历。仅 `commitment` 目标澄清从未同意时可传 `correctionKind: "never_agreed"`，普通 `record` 事实更正传 `"fact"`（避免误用触发 `TARGET_INVALID_STATE`）。 |
| 调整核心资格或抑制 | `govern` 指向可见的事项经历 ID。用户明确要求时设置 `memory.pin`、`suppressInSnapshot`、`removeFromCore` 或 `requestCore`。 |
| 调整用户总容量 | `capacityK` 为正安全整数。用户原话放入 `anchorText`，可传 `proposals: []`。缩容先淘汰普通核心，低于受保护数量时整笔拒绝。 |

`affectedSummary[]` 按本次提议顺序返回 `experienceId`、`memoryId?`、`effectiveStatus`、`latestVersionExpId`、`coreStatus?`、`correctionKind?` 和中文 `explanation`。单项换入可带 `replacedMemoryId`。核心全受保护时，成功写入回执和相关摘要同时带 `capacityStatus: "full_all_protected"`，事项留在 `archived_history`。旧收据补投影已有内容。相同载荷重试复用已提交的版本，版本冲突重新核对目标后换请求 ID。

## 二、记忆核心层（`src/memory/`）

### 2.1 `MemoryCore` 主门面（`src/memory/core.ts`）

通过 `createMemoryCore(facade: PersistenceFacade): MemoryCore` 创建，同时在 `core.ts` 统一重导出了 `types.ts`、`verify.ts`、`ledger-ops.ts`、`recall.ts`、`retention.ts`、`emotions.ts`、`calibration.ts` 与 `collectHardProofCascadeInvalidations`。

| 方法 | 参数类型 | 返回类型 | 核心行为 |
| --- | --- | --- | --- |
| `propose` | `ProposeInput` | `Promise<ProposeResult>` | 校验授权与谱系 → 按序加线程锁 → 对账祖先与目标分支 → 校验 `hostMid` → 取短 `auth` 锁 → 幂等核验并提交 SQLite 账本（同步初始化 `retention_state`、`emotions` 与 `user_card_facts`） |
| `recall` | `RecallQuery` | `Promise<RecallResult>` | 经 `facade.coordinator.readBoth()` 生成核心快照或查询历史证据闭包，按 `token_calibration` 装配预算，按分支与知情时点投影状态。 |
| `mutate` | `MutateMemoryInput` | `Promise<MutateMemoryResult>` | 在线程锁内同步索引并执行 `edit` / `truncate` / `regenerate` 对应的经历失效（含清除 `retention_state` 保护）与替换写入 |
| `reset` | `ResetMemoryInput` | `Promise<ResetMemoryResult>` | 在线程锁内同步索引并执行分区 `reset` 对应的分支经历失效（保留 `character_independent` 独立原话） |
| `reinforce` | `ReinforceMemoryInput` | `Promise<ReinforceMemoryResult>` | 在线程锁与事务内受控提升指定活跃经历的 `activation` 与 `last_reinforced_at`（可选更新 `protected` 标记），不污染只读召回 |
| `recordTokenCalibration` | `RecordTokenCalibrationInput` | `Promise<TokenCalibrationRecord>` | 在事务内平滑更新 `(provider, model)` 的 `token_calibration` 系数与 `sample_count`，严格钳制在 `(0.1, 10.0)` |

### 2.2 确定性核验与图状态机（`src/memory/verify.ts`）

| 导出符号 | 签名 | 用途 |
| --- | --- | --- |
| `verifyProposals` | `(rawProposals: unknown, context: VerifyContext, state?: VerifyState) => VerifyResult` | 纯函数校验提议：逐字连续引用、`topic` 子串、敷衍词/裸代词拦截、主体归属、目标唯一性、`expectedEvidenceVersion` CAS 与图状态检查 |
| `buildBranchLineageLimits` | `(branches: readonly BranchRecord[], targetBranchId: string, viewpointCutoff?: number) => Map<string, BranchLineageLimit>` | 计算分支到根节点的祖先谱系与每层 `[from, to]` 剧情时点窗口（按 `forkStoryTurn` 截断并防环） |
| `filterVisibleExperiences` | `(experiences: readonly Experience[], lineageLimits, subject: SubjectRole, activeGenerationByBranch?) => Experience[]` | 按未失效、谱系时点、`knownAtUser`/`knownAtCat` 双主体知情时点与当前 `generation` 过滤可见经历 |
| `collectCompleteHardProofs` | `(visibleIds: ReadonlySet<string>, edges: readonly ExperienceEdge[]) => Map<string, readonly string[]>` | 拓扑计算每个可见节点是否存在至少一组完整无环的 `hard_proof` 证人组 |
| `hasCompleteHardProof` | `(expId: string, visibleIds: ReadonlySet<string>, edges: readonly ExperienceEdge[]) => boolean` | 判断单条经历是否具备完整硬证明闭包 |
| `resolveEffectiveStates` | `(visibleExperiences, visibleEdges) => Map<string, EffectiveExperienceState>` | 沿 `effect` 边（`status_change`/`correction`/`supersession`）拓扑求值有效状态，输出 `active`/`cancelled`/`fulfilled`/`corrected`/`superseded`/`conflict`/`unknown` |
| `isStoryTurn` / `isKnowledgeTurn` | `(value: unknown) => value is number` / `(value: unknown, occurredAt: number) => boolean` | 校验剧情时点（非负安全整数）与获知时点（`null`/`undefined` 或 `>= occurredAt`） |
| `VALID_EDGE_RELATIONS` | `Record<EdgeClass, ReadonlySet<RelationKind>>` | 合法边类与关系映射表（`hard_proof` / `effect` / `soft_link`） |

### 2.3 召回与账本底层算子（`src/memory/recall*.ts` & 拆分后的账本子模块）

| 导出符号 | 文件 | 签名与用途 |
| --- | --- | --- |
| `recallContext` | `src/memory/recall.ts` | `(facade: PersistenceFacade, query: RecallQuery, strategy?='auto', timing?) => Promise<RecallResult>`：`MemoryCore.recall` 的底层主入口；`full` 与分阶段计时仅用于内部差分和基准，不暴露给 MCP |
| `selectSnapshotRecall` / `selectHistoryRecall` / `loadVisibleLedgerState` / `computeMissingRequiredMemoryIds` | `src/memory/recall-select.ts` | 视点裁剪、L0–L3 多级选择（`DEFAULT_SNAPSHOT_L1_ITEMS = 25`）、证据闭包装配、紧凑 L2 目录构建与 `missingRequiredMemoryIds` 校验 |
| `renderRecallContext` / `estimateTokens` / `assembleRoleCore` / `finishRender` | `src/memory/recall-render.ts`（`recall.ts` 与 `core.ts` 重导出 `renderRecallContext`、`estimateTokens`、`RenderRecallContextInput`） | 纯函数渲染中文上下文摘要（`renderedContext`）、中英文 Token 估算、角色核心文本组装与极限小预算一致性回退 |
| `commitProposals` | `src/memory/ledger-ops.ts` | `(facade: PersistenceFacade, input: ProposeInput, head: HostHead) => Promise<ProposeResult>`：编排幂等校验、锚点解析、核验与事务提交（同步写入 `retention_state`、`emotions` 与 `user_card_facts`） |
| `applyMemoryMutation` | `src/memory/mutations.ts` | `(facade: PersistenceFacade, input: MutateMemoryInput, head: HostHead) => Promise<MutateMemoryResult>`：已持锁前提下执行改史级联失效 |
| `applyMemoryReset` | `src/memory/mutations.ts` | `(facade: PersistenceFacade, input: ResetMemoryInput, head: HostHead) => Promise<ResetMemoryResult>`：已持锁前提下执行分区重置失效 |
| `applyRetentionReinforcement` / `computeEffectiveActivation` | `src/memory/retention.ts` | 保留态初始化/解除保护、纯函数时空衰减计算与受控强化事务实现 |
| `insertProposalEmotions` / `loadVisibleEmotionSummary` | `src/memory/emotions.ts` | 双主体情绪落库与仅统计有效可见且具完整 `hard_proof` 的衰减分桶聚合 |
| `readTokenCalibrationFactor` / `recordTokenCalibrationTx` | `src/memory/calibration.ts` | `(provider, model)` Token 校准系数读取与平滑更新（严格钳制于 `(0.1, 10.0)`） |
| `loadVisibleUserCardFacts` | `src/memory/ledger-ops.ts` | `(db: DatabaseSync, limits, states) => RecallUserCardFact[]`：按谱系与有效状态加载去重后的最新用户卡片事实（`value === null` 视为已清除） |
| `createCapacityTransaction` | `src/memory/core-capacity.ts` | 签名 `(db: DatabaseSync, version: number, nowMs: number) => { apply, configure, refresh }`。在账本写事务内分配稳定事项、竞争核心容量、更新资格和配置。 |
| `loadMemoryItemsForBranches` | `src/memory/core-capacity.ts` | `(db: DatabaseSync, branchIds: string[]) => Map<string, VisibleMemory>`，按经历 ID 读取已关联事项及可选更正类型。 |
| `memoryForExperience` | `src/memory/core-capacity.ts` | `(db: DatabaseSync, expId: string) => MemoryItem \| undefined`，解析一个经历所属的稳定事项。 |
| `isCoreMemory` | `src/memory/core-capacity.ts` | `(status: CoreStatus) => boolean`，判断事项是否占据核心容量。 |
| `mapExperienceRow` / `mapEdgeRow` / `mapBranchRow` | `src/memory/receipts.ts` | SQLite 行对象到 `Experience` / `ExperienceEdge` / `BranchRecord` 的标准映射函数（由 `ledger-ops.ts` 重导出） |
| 锚点与收据底层辅助 | `src/memory/anchor.ts` / `src/memory/receipts.ts` | 锚点解析、`experience_edges` 写入、请求 SHA-256 与幂等 `receipts` 检查 |

## 三、持久化门面层（`src/persistence/facade.ts`）

通过 `createPersistenceFacade({ dataDir, activeWindowLimit?, shardSize?, maxReadRetries?, safeMode? }): PersistenceFacade` 创建（`safeMode` 用于禁止内部空闲维护；MCP 的写授权独立校验）。

### 3.1 元数据、锁围栏与生命周期

| 方法 | 签名 | 用途 |
| --- | --- | --- |
| `readInstanceMeta` | `() => Promise<StoreInstanceMeta>` | 读取 `storeInstanceId`、`authEpoch`、`updatedAt` |
| `bumpAuthEpoch` | `() => Promise<StoreInstanceMeta>` | 递增全局授权世代（使旧授权在途请求失效） |
| `rotateInstanceId` | `() => Promise<StoreInstanceMeta>` | 持 `auth` 锁轮换实例 ID 并同步重绑 SQLite `store_meta`（用于备份恢复） |
| `withFence` | `<T>(scope: FenceScope, fn: () => Promise<T>) => Promise<T>` | 按固定全局顺序（`membership` → 排序后 `threads` → `auth`）加跨进程互斥锁执行回调 |
| `isThreadHeldInContext` | `(threadId: string) => boolean` | 检查当前异步上下文是否已持有指定线程锁 |
| `close` | `() => Promise<void>` | 安全关闭 SQLite 连接（处理初始化/重绑竞态） |

### 3.2 `facade.chat`（JSON 聊天存储 + 自动索引同步）

| 方法 | 签名 | 用途 |
| --- | --- | --- |
| `createCharacter` | `(input: CreateCharacterInput) => Promise<CharacterRecord>` | 创建角色档案（含默认剧情线与分区）；外部调用需持 `{ membership, threads }` 锁 |
| `getCharacter` | `(characterId: string) => Promise<CharacterRecord \| null>` | 读取单个角色档案 |
| `listCharacters` | `() => Promise<CharacterRecord[]>` | 列出全部角色 |
| `createThread` | `(input: CreateThreadInput) => Promise<ThreadRecord>` | 为角色创建额外剧情线 |
| `getThread` | `(characterId: string, threadId: string) => Promise<ThreadRecord \| null>` | 读取指定剧情线 |
| `listThreads` | `(characterId: string) => Promise<ThreadRecord[]>` | 列出角色下全部剧情线 |
| `switchPartition` | `(characterId: string, threadId: string, partitionId: string) => Promise<HostHead>` | 切换活跃分区（不存在则自动初始化空分区） |
| `readHead` | `(characterId: string, threadId: string, partitionId: string) => Promise<HostHead>` | 读取分区头（`generation`/`revisionSeq`/`revisionToken`/`authEpoch`/`storeInstanceId`） |
| `readMessageByMid` | `(branchId: string, generation: number, mid: string) => Promise<StoredMessage \| null>` | 经 `chat_message_index` O(1) 定位活跃窗口或归档分片消息（含分片淘汰重试） |
| `readPage` | `(characterId, threadId, partitionId, before?, limit?) => Promise<MessagePage>` | 跨活跃窗口与历史归档分片向前分页读取消息 |
| `publishTurn` | `(input: PublishTurnInput) => Promise<PublishTurnResult>` | 在线程锁内原子提交一轮 `user`+`assistant` 消息（超窗口自动分片归档）并同步派生索引 |
| `publishMutation` | `(input: PublishMutationInput) => Promise<PublishMutationResult>` | 在线程锁内按 CAS 提交 `edit`/`regenerate`/`truncate`/`reset` 并同步清理索引 |

### 3.3 `facade.memory`、`facade.index`、`facade.coordinator`

| 命名空间 | 方法 | 签名 | 用途 |
| --- | --- | --- | --- |
| `facade.memory` | `openReadSnapshot` | `(branchId: string) => MemoryReadSnapshot` | 打开只读 SQLite 快照（带 `evidenceVersion`、`storeInstanceId`、`readBranchSync()`、`readWatermark()`、`close()`） |
| `facade.memory` | `readEvidenceVersion` | `() => Promise<number>` | 读取当前全局单调提交版本号 |
| `facade.memory` | `commitLedgerTx` | `<T>(fn: (tx: MemoryWriteTx) => T, meta?: CommitLedgerTxMeta) => Promise<CommitLedgerResult<T>>` | `BEGIN IMMEDIATE` 写事务并自动递增 `commits.evidence_version` |
| `facade.index` | `searchVisible` | `(query: VisibleSearchQuery) => Promise<SearchHit[]>` | 基于 FTS5 + Bigram 检索可见聊天与经历命中；与主召回共用宿主消息存活判定（聊天编辑/重抽/截断/重置后即使尚未显式对账也不会命中旧经历，`character_independent` 重置后仍可查） |
| `facade.index` | `ensureBranchIndexed` | `(branchId: string, hostHead: HostHead) => Promise<void>` | 检查索引水位，若滞后则自动全量重建该分支索引 |
| `facade.index` | `rebuildBranchIndex` | `(branchId: string) => Promise<void>` | 从 JSON 活跃窗口、归档分片及经历账本重建定位与搜索索引 |
| `facade` | `maintainIdle` | `(branchId: string, cursor?: IdleMaintenanceCursor) => Promise<IdleMaintenanceResult>` | 仅内部后台调用。返回 `busy`、`uninitialized`、`safe_mode`，或含检查点状态、删除数量与可选续扫游标的 `ok`；不改权威账本和收据 |
| `facade.coordinator` | `readBoth` | `<T>(scope: VerifiedReadScope, evaluate: (ctx: VerifiedReadContext) => T) => Promise<VerifiedReadResult<T>>` | `H0` → SQLite 快照 → `H1`。前台召回传 `projectionOnly: true`，从已核对索引过滤退役证据。直接读取账本的调用遇到待修复证据时返回降级。维护由写入路径显式触发。 |
| `facade.coordinator` | `reconcileBranch` | `(branchId: string, options?: ReconcileOptions) => Promise<ReconcileOutcome>` | 对账分支、触发硬证明级联失效、更新 `branch_sync`（保留 `mcp_independent`） |

### 3.4 核心容量存储

| 表 | 字段与关系 |
| --- | --- |
| `user_memory_config` | `user_id='local'` 表示单用户安装。所有角色、剧情线与双主体共享 `capacity_k`，默认 100。另存 `updated_version`。 |
| `memory_items` | `memory_id`、`user_id`、唯一 `root_exp_id`、`core_status`、`suppress_in_snapshot`、`importance_tier`、`pinned`、`snapshot_priority`、`coverage_key`、`coverage_level` 和 `updated_version`。 |
| `memory_item_experiences` | 每条 `exp_id` 对应一个 `memory_id`，可记录 `correction_kind`。事实状态沿原 `experience_edges` 在当前视点评估。 |

存储初始化时执行加法迁移，保留 `user_version=1`，用 `store_meta.core_memory_schema` 标记已执行。旧事项按已有类型化状态边回填，先保留可见活跃承诺，再按账本版本排序，满额的其余事项保存在历史。写事务与触发器共同约束 `core + protected_core ≤ capacity_k`。显式改史可清理失效事项的资格。读屏障在存储初始化后验证一致水位，只有显式写入或维护可以改变账本。

回放待校准参数包括默认容量 100、入核门槛 0.5、单项换入门槛 `delta=0.2` 和激活度权重 0.05。离散分级权重依次为普通 1、承诺 2、关系转折 3、边界 4、固定 5。每个覆盖键只计算最充分的涵盖，激活度对各项单独计分。缺省覆盖等级为 2。已声明的承诺默认使用承诺分级，提议中的 `normal` 可明确标为普通。回放时对照重要事项保留率、重述负担和无端重提频率。

## 四、持久化底层工具与纯函数（按需直接复用）

| 分类 | 导出符号 | 文件 | 用途 |
| --- | --- | --- | --- |
| 分支 ID 工具 | `formatBranchId(characterId, partitionId, threadId)` / `parseBranchId(branchId)` | `src/persistence/index-sync.ts`（`facade.ts` 已重导出） | 规范化拼装与解析 `<characterId>:<partitionId>:<threadId>` |
| 中文与混合分词 | `escapeFtsPhrase`, `extractSearchBigrams`, `buildSearchTokens`, `containsQueryGrams`, `extractQuerySearchTerms` | `src/persistence/search-tokens.ts` | FTS5 短语转义、1–2 字中文与短词 Bigram 提取、查询词拆解（NFKC 规范化） |
| 级联失效算子 | `collectHardProofCascadeInvalidations(db, initialMap)` / `applyExperienceInvalidations(db, evidenceVersion, invalidatedMap)` | `src/persistence/invalidation.ts` | 计算多 `witness_group` 硬证明级联失效集，并在事务内同步标记经历、卡片事实、索引与 `scope_versions` |
| 原子文件 IO | `atomicWriteText`, `atomicWriteJson`, `readUtf8File`, `readJsonFile`, `readJsonFileSync`, `ensurePrivateDir`, `ensurePrivateDirSync`, `assertRegularOrMissing`, `assertRegularOrMissingSync`, `unlinkWithRetry`, `cleanupOrphanTempFiles`, `retryOnTransientFsError`, `sha256Hex`, `isErrnoException`, `isTransientWindowsFsError` | `src/persistence/atomic-json.ts` | 私有权限目录、防 symlink、临时文件 + `rename` 原子写、Windows `EBUSY`/`EPERM` 退避重试、SHA-256 摘要 |
| 跨进程锁工厂 | `createLockFence(dataDir)` | `src/persistence/locks.ts` | 底层跨进程互斥锁（`acquireMembership` / `acquireThread` / `acquireAuth` / `withFence` / `is*HeldInContext`） |
| 记录编解码与校验 | `ID_PATTERN`, `PARTITION_PATTERN`, `normalizeId`, `normalizePartitionId`, `findPartition`, `isValidStoredMessage`, `isValidArchiveRef`, `isValidPartitionSession`, `isValidThreadRecord`, `isValidCharacterRecord`, `isValidInstanceMeta`, `createEmptyPartition`, `mintUniqueMid`, `buildHead` | `src/persistence/chat-record-codec.ts` | ID 校验、JSON 存档结构完整性校验、稳定 `mid` 铸造与 `HostHead` 构造 |
| 底层 Store 工厂 | `createJsonChatStore`, `createSqliteLedgerStore`, `createIndexSyncService`, `createConsistencyCoordinator`, `readBranchSyncFromDb`, `readWatermarkFromDb` | `json-chat-store.ts` / `sqlite-ledger-store.ts` / `index-sync.ts` / `coordinator.ts` | 仅在编写自定义集成测试或扩展持久化组件时使用；业务代码应通过 `createPersistenceFacade` 访问 |
| 变更与错误工厂 | `assertExpectedCas`, `applyEditMutation`, `applyRegenerateMutation`, `applyTruncateMutation`, `applyResetMutation`, `PersistenceError`, `persistenceError(code, msg, cause?)` | `chat-mutations.ts` / `types.ts` | 分区 CAS 校验、4 类改史/重置原语、标准持久化异常构造 |
| 跨宿主凭证与状态机 | `issueSessionWatchToken`, `readSessionWatchRegistry`, `getUnboundRegistryEntries`, `bindSessionWatchTokens`, `matchSessionWatchTokens`, `hostWatchStateExists`, `readHostWatchState`, `saveHostWatchState`, `evaluateAndClaimDigestDue`, `commitDigestCursorBatch`, `registerPendingWatch`, `confirmPendingWatch`, `rejectOrIgnoreWatch`, `advanceWatchCursor`, `resetWatchEntryForTruncation`, `archiveMissingWatchEntry` | `src/persistence/session-watch.ts` | 签发 `wm_<hex>` 唯一凭证并维护 `session-watch-registry.json`（含 `boundFilePath?`、`0o600`、`SAFE_MODE=1` 拒写）、24 小时现实时间戳信号与冷却锁（`evaluateAndClaimDigestDue`）、原子批量提交游标（`commitDigestCursorBatch`）与两阶段状态机 |
| 滑动窗口与向前扩读 | `readSlidingWindow`, `expandWindowLookback`, `scanFileForRegistryTokens`, `pollWatchedFile`, `pollHostWatchBatch` | `src/persistence/host-digest-window.ts` | 元数据快检、UTF-8 与换行对齐的重叠滑动窗口（`overlapContext` + `deltaChunk`）、按需向前扩读、默认每批 5 个活跃文件、文件截断重置及 `ENOENT` 归档跳过 |
| 后台增量扫描辅助 | `collectCandidateLogFiles`, `collectCandidateLogFileStats`, `runHostDigestScan`, `runHostDigestCommit` | `src/persistence/host-digest-cli.ts` | 供 `fetch_pending_digest` 复用的零全目录扫描、未绑定凭证 `mtime` 窄发现与冷启动 24 小时基线辅助 |
| 脱敏操作日志 | `appendDbOpLog` | `src/persistence/db-op-log.ts` | 写入 `<DATA_DIR>/logs/db-ops.jsonl`（`0o600`、超 2 MB 轮转 `.1`、`SAFE_MODE=1` 不落盘、静默容错） |

## 五、标准错误码与关键约束速查

| 错误码类别 | 枚举值 | 典型可重试（`retryable`） |
| --- | --- | --- |
| 持久化错误（`PersistenceErrorCode`） | `CHARACTER_BUSY`, `THREAD_CHANGED`, `STORE_INSTANCE_MISMATCH`, `CHARACTER_NOT_FOUND`, `THREAD_NOT_FOUND`, `PARTITION_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `REGENERATE_UNAVAILABLE`, `DATABASE_CLOSED`, `STREAM_ABORTED`, `INVALID_INPUT`, `LOCK_ORDER_VIOLATION`, `STORAGE_ERROR` | `CHARACTER_BUSY`、`THREAD_CHANGED`、`STORE_INSTANCE_MISMATCH`、`STREAM_ABORTED` |
| 记忆核验/提议拒绝（`ProposeRejectionCode`） | `INVALID_INPUT`, `AMBIGUOUS_PROPOSAL`, `BARE_DISMISSAL`, `QUOTE_NOT_FOUND`, `OWNERSHIP_MISMATCH`, `TARGET_NOT_FOUND`, `TARGET_CONFLICT`, `TARGET_INVALID_STATE`, `SCOPE_VIOLATION`, `VERSION_CONFLICT`, `ID_CONFLICT`, `AUTH_REVOKED` | 仅 `VERSION_CONFLICT`（须重新 `recall_context` 并换新 `requestId` 重试）；Zod 与领域参数校验报错统一返回结构化 `INVALID_INPUT` 及精确 `field` 路径（如 `proposals.0.evidenceQuote`、`sourceMessage.messageId`） |
| MCP 专属错误（`McpErrorCode` 补充） | `CHARACTER_EXISTS`, `CARD_PARSE_ERROR`, `SERVER_SHUTTING_DOWN`, `ABORTED`, `INTERNAL_ERROR` | `ABORTED` |

### 写新功能时必须遵守的 4 条硬约束
1. **锁序不可逆**：调用 `facade.withFence()` 时严禁逆序嵌套，必须严格遵循 `membership` → 字典序升序 `threads` → 短 `auth`；已持锁重入会直接抛 `LOCK_ORDER_VIOLATION`。
2. **禁止裸改文件或 SQLite**：聊天写入走 `facade.chat.publishTurn` / `publishMutation`，记忆写入走 `memoryCore.propose` / `mutate` / `reset`（或 `facade.memory.commitLedgerTx`），否则会破坏 `revisionToken`、`branch_sync` 与搜索索引水位。
3. **只读召回必走 `read_both()`**：新增任何只读查询接口（如开场快照、带主题查询）都应在 `facade.coordinator.readBoth()` 回调内读 `ctx.snapshot.db`，确保不读到跨存储撕裂状态。
4. **MCP 错误必须脱敏**：新注册 MCP 工具统一用 `executeTool` + `McpToolError`（或让 `toMcpToolErrorResult` 捕获），确保 Zod 校验、领域拒绝与持久化错误统一落为结构化 `error: { code, message, retryable, field?, ... }`，严禁向客户端透传原始文件系统路径、SQLite 报错或环境变量。

### 来源去重、容量保护与多级召回语义

1. **同消息识别与变体去重**：宿主前后台均能提供稳定消息坐标时，传入同一 `sourceMessage: { host, sessionId, messageId }`（本地聊天可用 `hostMid` 归一化）；三项取自宿主名称、原始会话及消息位置，不用摘要或随机数代替。在同一锚点且同一 `longTermScope`（单线剧情统一显式 `"branch"`，跨线档案用 `"character_independent"`）下，唯一满足子串包含关系的长短摘录自动复用同一事项；同一发言内不相交的双承诺各自成项；多候选歧义返回 `AMBIGUOUS_PROPOSAL`；次日不同 `sourceMessage` 保留独立来源。多数外部宿主前台缺少可靠坐标时省略 `sourceMessage`，由后台提交前先按关键词 `recall_context(subject: "user")` 查证防重（仅保证 `(source, requestId)` 重放）。
2. **视点默认与容量保护**：`recall_context` 默认 `subject='cat'` 防止陪伴开场误读仅用户知情内容，后台查证显式传 `subject='user'`。容量竞争中，显式 `pin` 与重要活跃约定绕过 `REPLACEMENT_DELTA`（`0.2`），`coverageKey` 按 `(branchId, subject, coverageKey)` 隔离；普通换入使用净收益门槛（`REPLACEMENT_DELTA = 0.2`）；硬保护项（显式 `pin` 或重要活跃约定）满容时绕过该门槛，优先换出损失最小的可移出普通核心；若全池 $K$ 个名额均受保护，新事项仍存入 `archived_history` 并在回执返回 `full_all_protected`。
3. **L0–L3 多级读取与极限一致性**：
   - **L0 必装层**：按 **称呼（`name`） > 角色核心设定（`roleCore`，受预算保护） > 硬边界（`boundary`） > 活跃约定（`active commitment`）** 装配，临界预算下做整段精确复验；`missingRequiredMemoryIds` 严格依据最终交付结果计算。
   - **L1 热缓存**：空查询默认节点上限 `maxCandidates = 200`，默认展开至多 **25 条**高优先级核心事项；显式传入 `maxCandidates: 200` 可解除 25 条限制，仍受节点和 Token 预算约束。
   - **L2 紧凑主题目录**：超出 L1 的可见核心事项提炼为 `l2Topics`（渲染为 `【其他已记话题（聊到时可查史）】`），预算紧张时先砍目录保人设，绝不泄露猫未知、抑制、退档、失效或 `never_agreed` 的话题。
   - **L3 主动查史与极限回退**：带 `query` 查史（默认 `2048` Token）即使命中完整闭包也最高返回 `sufficient_approx` 并附边界提示；极端小预算回退时同步清空结构化字段，保持 `renderedContext` 与 JSON 返回完全一致。

验证命令：在 Node.js `>=26.0.0` 下执行 `npm run check` 与 `npm test`（受限沙盒遇到 `spawn EPERM` 时可使用 `npm run test:inproc`）。
