# 《养只猫》Write v0.1.0 Agent 端全接口速查表

> 覆盖范围：`src/mcp/`、`src/memory/`、`src/persistence/`（对应 `Write-0.1.0-source.zip` 实装代码）。
> 使用原则：**优先走上层门面，严禁绕过锁围栏与 `read_both()` 直接手写文件或 SQLite**。

## 调用层级优先级（防重造轮子速查）

| 需求场景 | 首选直接调用接口 | 所在文件 | 说明 |
| --- | --- | --- | --- |
| 外部 Agent（Claude Code / Codex 等）接入 | 11 个 MCP Tools（stdio） | `src/mcp/tools.ts`（入口）+ `src/mcp/tools/*.ts` / `server.ts` | 自带 Zod 校验与 `.describe()`、脱敏、`SAFE_MODE` 拦截与优雅排空 |
| 进程内记忆提议、召回、改史/重置联动 | `createMemoryCore(facade)` | `src/memory/core.ts` | 自动处理祖先分支锁序、对账、授权世代核验与事务 |
| 角色/剧情线/分区/聊天轮次/SQLite 快照读写 | `createPersistenceFacade(opts)` | `src/persistence/facade.ts` | 统一封装 JSON 原子写、跨进程锁、索引同步与 `read_both()` |
| 纯函数校验、Token 估算、分词、角色卡解析 | 各子模块导出纯函数 | `verify.ts` / `recall.ts` / `search-tokens.ts` / `character-card.ts` | 无副作用，可直接复用在测试、新工具或插件里 |

## 一、MCP 协议层（`src/mcp/`）

### 1.1 MCP 工具全表（11 个已注册工具）

| 工具名 | 读写属性 | 关键入参（Zod 校验） | 核心返回字段 | 并发与写保护约束 |
| --- | --- | --- | --- | --- |
| `get_runtime_status` | 只读 | `{}`（strict） | `status`, `protocol`, `serverName`, `serverVersion`, `clientSource`, `storeInstanceId`, `authEpoch`, `safeMode`, `characterCount`, `capabilities`, `updatedAt` | 可并发 |
| `list_characters` | 只读 | `{}`（strict） | `characters: CharacterSummary[]`（按 `characterId` 排序） | 可并发 |
| `get_character` | 只读 | `characterId`, `includeThreads?=true` | `character`, `threads: ThreadSummary[]`（含各分区 `generation`/`revisionSeq`/`revisionToken`） | 可并发 |
| `recall_context` | 只读 | `characterId`, `threadId?`, `partitionId?`, `subject?='user'`, `query?=''`, `viewpoint?`, `tokenBudget?`, `recentMessageLimit?`, `maxCandidates?`, `roleCoreChars?`, `provider?`, `model?` | `status` (`verified`/`degraded`), `sufficiency`, `evidenceVersion`, `head`, `roleCore`, `recentMessages`, `evidence`, `chatHits`, `userCardFacts`, `emotionSummary?`, `effectiveStates`, `totalEstimatedTokens`, `tokenBudget` | 走 `read_both()`，结合 `retention_state` 排序与 `token_calibration` 校准；交付前二次核验 `authEpoch` 与 `storeInstanceId` |
| `create_character` | 写入 | `characterId?`, `name`, `description`, `greeting?`, `structuredProfile?`, `activePartitionId?` | `characterId`, `name`, `description`, `greeting`, `structuredProfile?`, `activePartitionId`, `defaultThreadDeleted`, `createdAt`, `updatedAt` | `SAFE_MODE=1` 拒绝；持 `{ membership, threads }` 锁；重复 ID 抛 `CHARACTER_EXISTS` |
| `import_character_card` | 写入 | `dataBase64`（<=8MB 字符）, `format?='auto'|'png'|'json'`, `characterId?`, `activePartitionId?` | `imported: true`, `sourceFormat`, `cardSpec`, `character` | `SAFE_MODE=1` 拒绝；持 `{ membership, threads }` 锁 |
| `propose_memory` | 写入 | `characterId`, `threadId?`, `partitionId?`, `requestId`, `subject?='user'`, `anchorText`, `proposals[]` (1–24，支持 `userCardFacts?` 与 `emotions?`), `expectedEvidenceVersion?`, `occurredAt?`, `knownAtUser?`, `knownAtCat?`, `longTermScope?`, `hostMid?`, `hostGeneration?`, `hostPosition?`, `parentBranchId?`, `forkStoryTurn?` | `accepted: true`, `replay`, `source` (`mcp:<client>`), `branchId`, `evidenceVersion`, `anchorId`, `experienceIds`, `projectedFactKeys` | `SAFE_MODE=1` 拒绝；仅允许 `subject='user'`；按 `(source, requestId)` 幂等重放；传 `hostMid` 时校验宿主消息原话并绑定 `desktop_chat` 根 |
| `manage_thread` | 写入 | `action: 'create'|'reset'`, `characterId`, `threadId?`, `partitionId?`, `name?`（create 必填）, `expectedGeneration?`, `expectedRevisionSeq?`, `expectedRevisionToken?` | `action`, `characterId`, `threadId`, `partitionId`, `branchId`, `generation`, `revisionSeq`, `revisionToken`, `evidenceVersion?`, `invalidatedExperienceIds?`, `preservedIndependentIds?`, `createdAt?` | `SAFE_MODE=1` 拒绝；`create` 持 `membership` 锁；`reset` 持 `threads` 锁 + CAS + 强制对账 |
| `append_turn` | 写入 | `characterId`, `threadId?`, `partitionId?`, `userText`, `assistantText`, `expectedGeneration?`, `expectedRevisionSeq?`, `expectedRevisionToken?` | `head`, `userMid`, `assistantMid` | `SAFE_MODE=1` 拒绝；经 `facade.chat.publishTurn({ collectionEligible: true })` 原子落盘原文，不做记忆提炼 |
| `get_pending_turns` | 只读 | `summaryOnly?=false`, `characterId?`, `threadId?`, `partitionId?`, `limit?=40`（上限 100） | `hasPending`, `pendingCount`, `branches[]`；`summaryOnly: false` 另含 `branchId?`, `characterId?`, `threadId?`, `partitionId?`, `evidenceVersion?`, `head?`, `hasMore?`, `messages?`, `activeCommitments?` | 走 `read_both()`（跨分片时结合 `facade.chat.readPage` 校验修订一致）比对 `branch_sync.processed_cursor_json`；只读不改库 |
| `mark_turns_digested` | 写入 | `characterId`, `threadId?`, `partitionId?`, `generation`, `lastOrdinal`, `lastMid` | `branchId`, `characterId`, `threadId`, `partitionId`, `generation`, `lastOrdinal`, `lastMid`, `updated`, `evidenceVersion` | `SAFE_MODE=1` 拒绝；持线程锁与 `commitLedgerTx` 事务单调推进 `branch_sync.processed_cursor_json` |

### 1.2 MCP 模块导出函数与类

| 导出符号 | 文件 | 签名与用途 |
| --- | --- | --- |
| `createWriteMcpServer` | `src/mcp/server.ts` | `(options: CreateWriteMcpServerOptions) => McpServer`：创建并注册全部 11 个工具的 `McpServer` 实例 |
| `startStdioMcpServer` | `src/mcp/server.ts` | `(options?: StartStdioMcpServerOptions) => RunningStdioMcpServer`：启动 stdio MCP 服务，带 `DrainingStdioTransport` 排空、`SIGINT`/`SIGTERM` 处理与干净关闭 |
| `registerWriteTools` | `src/mcp/tools.ts` | `(ctx: RegisterToolsContext) => void`：对外统一注册入口，编排 `tools/runtime.ts`、`tools/character.ts`、`tools/memory.ts`、`tools/thread.ts`、`tools/digest.ts` 注册全部 11 个 Write 工具 |
| `createInFlightTracker` | `src/mcp/tools.ts`（实装于 `src/mcp/tools/shared.ts`） | `() => InFlightTracker`：在途请求计数器（`isShuttingDown` / `activeCount` / `beginShutdown` / `track` / `drain`） |
| 领域工具模块与共享辅助 | `src/mcp/tools/` | `shared.ts`（`createToolExecutor`、`resolveThreadScope`、`createCharacterFenced`、摘要映射）、`runtime.ts`（`registerRuntimeTools`）、`character.ts`（`registerCharacterTools`）、`memory.ts`（`registerMemoryTools`）、`thread.ts`（`registerThreadTools`）、`digest.ts`（`registerDigestTools`） |
| `parseCharacterCardFromBase64` | `src/mcp/character-card.ts` | `(dataBase64: string, format?: 'auto'|'png'|'json') => ParsedCardImport`：纯内存解析 PNG（`tEXt`/`zTXt`/`iTXt` 的 `chara`/`ccv3`）与 JSON 角色卡（v1/v2/v3/native），防解压炸弹与原型污染 |
| `McpToolError` | `src/mcp/errors.ts` | `new McpToolError(code, message, { retryable?, field?, proposalIndex?, evidenceVersion?, cause? })`：标准可恢复工具错误类 |
| `sanitizeDiagnosticText` | `src/mcp/errors.ts` | `(raw: string) => string`：脱敏 Windows/Unix 路径、`file://`、API Key、Bearer/Basic Token 与堆栈（截断 500 字） |
| `toStructuredError` | `src/mcp/errors.ts` | `(error: unknown) => McpStructuredError`：把 `McpToolError` / `PersistenceError` / `ZodError` / `AbortError` 统一映射为结构化错误 |
| `toMcpToolErrorResult` | `src/mcp/errors.ts` | `(error: unknown) => CallToolResult`：生成 `isError: true` 的 MCP 标准错误返回体 |
| Zod Schema 常量 | `src/mcp/schemas.ts` | `IdentifierSchema`（拦截 Windows 保留设备名）、`PartitionIdSchema`、`RequestIdSchema`、`SubjectRoleSchema`、`BranchHeadOutputSchema`、`CharacterSummarySchema`、`StructuredProfileInputSchema`、`StructuredProfileOutputSchema`、`UserCardFactInputSchema`、`EmotionInputSchema`、`ProposalItemInputSchema`，以及全部 11 个工具的 `*InputSchema` / `*OutputSchema` |

## 二、记忆核心层（`src/memory/`）

### 2.1 `MemoryCore` 主门面（`src/memory/core.ts`）

通过 `createMemoryCore(facade: PersistenceFacade): MemoryCore` 创建，同时在 `core.ts` 统一重导出了 `types.ts`、`verify.ts`、`ledger-ops.ts`、`recall.ts`、`retention.ts`、`emotions.ts`、`calibration.ts` 与 `collectHardProofCascadeInvalidations`。

| 方法 | 参数类型 | 返回类型 | 核心行为 |
| --- | --- | --- | --- |
| `propose` | `ProposeInput` | `Promise<ProposeResult>` | 校验授权与谱系 → 按序加线程锁 → 对账祖先与目标分支 → 校验 `hostMid` → 取短 `auth` 锁 → 幂等核验并提交 SQLite 账本（同步初始化 `retention_state`、`emotions` 与 `user_card_facts`） |
| `recall` | `RecallQuery` | `Promise<RecallResult>` | 经 `facade.coordinator.readBoth()` 召回角色核、近期消息、三路检索+`recent` 证据闭包、聊天命中、`userCardFacts` 与双主体分桶 `emotionSummary`，结合 `retention_state` 排序与 `token_calibration` 校准按预算装配 |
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

### 2.3 召回与账本底层算子（`src/memory/recall.ts` & 拆分后的账本子模块）

| 导出符号 | 文件 | 签名与用途 |
| --- | --- | --- |
| `recallContext` | `src/memory/recall.ts` | `(facade: PersistenceFacade, query: RecallQuery) => Promise<RecallResult>`：`MemoryCore.recall` 的底层实现 |
| `loadActiveCommitments` | `src/memory/recall.ts`（`core.ts` 已重导出） | `(db: DatabaseSync, branchId: string, headGeneration: number, subject?: SubjectRole) => ActiveCommitmentSummary[]`：在 `read_both()` 快照内按可见性、完整 `hard_proof` 与状态机提取当前活跃承诺 |
| `estimateTokens` | `src/memory/recall.ts` | `(text: string) => number`：中英文混合 Token 估算（CJK 1 token/字，ASCII 字母数字按 4 字符向上取整，其他符号 2 token） |
| `commitProposals` | `src/memory/ledger-ops.ts` | `(facade: PersistenceFacade, input: ProposeInput, head: HostHead) => Promise<ProposeResult>`：编排幂等校验、锚点解析、核验与事务提交（同步写入 `retention_state`、`emotions` 与 `user_card_facts`） |
| `applyMemoryMutation` | `src/memory/mutations.ts` | `(facade: PersistenceFacade, input: MutateMemoryInput, head: HostHead) => Promise<MutateMemoryResult>`：已持锁前提下执行改史级联失效 |
| `applyMemoryReset` | `src/memory/mutations.ts` | `(facade: PersistenceFacade, input: ResetMemoryInput, head: HostHead) => Promise<ResetMemoryResult>`：已持锁前提下执行分区重置失效 |
| `applyRetentionReinforcement` / `computeEffectiveActivation` | `src/memory/retention.ts` | 保留态初始化/解除保护、纯函数时空衰减计算与受控强化事务实现 |
| `insertProposalEmotions` / `loadVisibleEmotionSummary` | `src/memory/emotions.ts` | 双主体情绪落库与仅统计有效可见且具完整 `hard_proof` 的衰减分桶聚合 |
| `readTokenCalibrationFactor` / `recordTokenCalibrationTx` | `src/memory/calibration.ts` | `(provider, model)` Token 校准系数读取与平滑更新（严格钳制于 `(0.1, 10.0)`） |
| `loadVisibleUserCardFacts` | `src/memory/ledger-ops.ts` | `(db: DatabaseSync, limits, states) => RecallUserCardFact[]`：按谱系与有效状态加载去重后的最新用户卡片事实（`value === null` 视为已清除） |
| `mapExperienceRow` / `mapEdgeRow` / `mapBranchRow` | `src/memory/receipts.ts` | SQLite 行对象到 `Experience` / `ExperienceEdge` / `BranchRecord` 的标准映射函数（由 `ledger-ops.ts` 重导出） |
| 锚点与收据底层辅助 | `src/memory/anchor.ts` / `src/memory/receipts.ts` | 锚点解析、`experience_edges` 写入、请求 SHA-256 与幂等 `receipts` 检查 |

## 三、持久化门面层（`src/persistence/facade.ts`）

通过 `createPersistenceFacade({ dataDir, activeWindowLimit?, shardSize?, maxReadRetries? }): PersistenceFacade` 创建。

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
| `facade.index` | `searchVisible` | `(query: VisibleSearchQuery) => Promise<SearchHit[]>` | 基于 FTS5 + Bigram 检索可见聊天与经历命中 |
| `facade.index` | `ensureBranchIndexed` | `(branchId: string, hostHead: HostHead) => Promise<void>` | 检查索引水位，若滞后则自动全量重建该分支索引 |
| `facade.index` | `rebuildBranchIndex` | `(branchId: string) => Promise<void>` | 强制从 JSON 活跃窗口与归档分片重建定位与搜索索引 |
| `facade.coordinator` | `readBoth` | `<T>(scope: VerifiedReadScope, evaluate: (ctx: VerifiedReadContext) => T) => Promise<VerifiedReadResult<T>>` | 双存储一致读屏障（`H0` → 祖先与本分支追平 → SQLite 快照求值 → `H1` 复核；失败重试或降级） |
| `facade.coordinator` | `reconcileBranch` | `(branchId: string, options?: ReconcileOptions) => Promise<ReconcileOutcome>` | 对账分支、触发硬证明级联失效、更新 `branch_sync`（保留 `mcp_independent`） |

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

## 五、标准错误码与关键约束速查

| 错误码类别 | 枚举值 | 典型可重试（`retryable`） |
| --- | --- | --- |
| 持久化错误（`PersistenceErrorCode`） | `CHARACTER_BUSY`, `THREAD_CHANGED`, `STORE_INSTANCE_MISMATCH`, `CHARACTER_NOT_FOUND`, `THREAD_NOT_FOUND`, `PARTITION_NOT_FOUND`, `MESSAGE_NOT_FOUND`, `REGENERATE_UNAVAILABLE`, `DATABASE_CLOSED`, `STREAM_ABORTED`, `INVALID_INPUT`, `LOCK_ORDER_VIOLATION`, `STORAGE_ERROR` | `CHARACTER_BUSY`、`THREAD_CHANGED`、`STORE_INSTANCE_MISMATCH`、`STREAM_ABORTED` |
| 记忆核验/提议拒绝（`ProposeRejectionCode`） | `INVALID_INPUT`, `AMBIGUOUS_PROPOSAL`, `BARE_DISMISSAL`, `QUOTE_NOT_FOUND`, `OWNERSHIP_MISMATCH`, `TARGET_NOT_FOUND`, `TARGET_CONFLICT`, `TARGET_INVALID_STATE`, `SCOPE_VIOLATION`, `VERSION_CONFLICT`, `ID_CONFLICT`, `AUTH_REVOKED` | 仅 `VERSION_CONFLICT`（须重新 `recall_context` 并换新 `requestId` 重试） |
| MCP 专属错误（`McpErrorCode` 补充） | `CHARACTER_EXISTS`, `CARD_PARSE_ERROR`, `SERVER_SHUTTING_DOWN`, `ABORTED`, `INTERNAL_ERROR` | `ABORTED` |

### 写新功能时必须遵守的 4 条硬约束
1. **锁序不可逆**：调用 `facade.withFence()` 时严禁逆序嵌套，必须严格遵循 `membership` → 字典序升序 `threads` → 短 `auth`；已持锁重入会直接抛 `LOCK_ORDER_VIOLATION`。
2. **禁止裸改文件或 SQLite**：聊天写入走 `facade.chat.publishTurn` / `publishMutation`，记忆写入走 `memoryCore.propose` / `mutate` / `reset`（或 `facade.memory.commitLedgerTx`），否则会破坏 `revisionToken`、`branch_sync` 与搜索索引水位。
3. **只读召回必走 `read_both()`**：新增任何只读查询接口（如开场 `recent` 召回、承诺列表查询）都应在 `facade.coordinator.readBoth()` 回调内读 `ctx.snapshot.db`，确保不读到跨存储撕裂状态。
4. **MCP 错误必须脱敏**：新注册 MCP 工具统一用 `executeTool` + `McpToolError`（或让 `toMcpToolErrorResult` 捕获），严禁向客户端直接透传原始文件系统路径、SQLite 报错或环境变量。
