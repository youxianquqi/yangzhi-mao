# 《养只猫》V1.0 数据层架构与 SQLite Schema 设计规范

> **适用版本**：技术架构 V1.0（全新干净设计，不背负 v0.1.0 旧库迁移包袱）
> **架构基线**：方案 A 统一持久化（Chat JSON 权威 + Memory SQLite WAL 权威 + SQLite 可重建派生索引 + 统一 Persistence Facade 与跨存储一致性协调器）· 对齐 M4 `K01–K06` 与 `G01–G16`

---

## 一、`DATA_DIR` 统一目录布局

所有本机持久化数据收敛在同一 `DATA_DIR` 下，停机备份以完整复制 `DATA_DIR` 为唯一单位：

```text
DATA_DIR/
├── instance.json                           # 唯一 storeInstanceId（防备份回滚 ABA）与全局 authEpoch γ
├── secrets.json                            # API Key 与 OpenAI 兼容模型配置（0o600，绝不入日志/记忆）
├── plugins.json                            # 显式插件白名单与插件配置（0o600）
├── characters/<characterId>.json           # 角色档案 + 默认剧情线主档（wx + rename）
├── threads/<characterId>/<threadId>.json   # 额外剧情线主档（wx + rename）
├── archives/<characterId>/<threadId>/<partitionId>/<shardId>.json  # 不可变历史归档分片
├── memory/
│   ├── memory.sqlite                       # 记忆权威账本 + 聊天可重建定位/搜索索引（WAL + BEGIN IMMEDIATE）
│   ├── memory.sqlite-wal
│   └── memory.sqlite-shm
├── plugin-data/<pluginId>/                 # 第三方/可选扩展隔离数据目录
└── locks/                                  # 跨进程硬链接互斥围栏（membership / thread / auth）
```

---

## 二、Chat Domain（JSON 权威格式 · TypeScript 契约）

**权威归属**：`Chat Service` 经由统一 `PersistenceFacade` 写入；`Memory Core`（桌面实例 D 与 MCP 实例 M）仅通过协调器的 `readBoth()` 只读核对。

### 2.1 `instance.json`（全局实例与授权世代）

```ts
export interface StoreInstanceMeta {
  schemaVersion: 1;
  /** 每次新建目录或从备份恢复到新目录时生成新 UUID，杜绝回滚造成的 ABA 假相等 */
  storeInstanceId: string;
  /** 全局授权世代 γ：插件启停、权限范围变更时严格单调递增 */
  authEpoch: number;
  updatedAt: string;
}
```

### 2.2 角色、剧情线与稳定消息身份 `mid`（对应 `K01` / `K03`）

```ts
export type MessageRole = 'user' | 'assistant';

export interface StoredMessage {
  /** 不可复用的内容版本身份（UUID v7 或 v4）：新增/编辑正文/重抽新回复/同文重建均生成新 mid */
  mid: string;
  role: MessageRole;
  text: string;
  createdAt: string;
  /** 本轮提交时生效的全局授权世代 γ */
  authEpoch: number;
  /** 本轮是否允许被记忆引擎采集（插件停用期间提交的消息记为 false，不自动补录） */
  collectionEligible: boolean;
}

export interface ArchiveShardRef {
  shardId: string;
  /** 零基闭开区间 [start, end)，用于分页定位 */
  start: number;
  end: number;
  /** 分片文件规范化内容的 SHA-256，防篡改与恢复校验 */
  contentSha256: string;
}

export interface PartitionSession {
  /** 逻辑历史分区 ID（独立于模型服务商，支持未来跨模型连续或独立分叉） */
  partitionId: string;
  /** 会话世代 g：每次 reset 严格 +1，与 mid 联合确保旧世代身份永不复用 */
  generation: number;
  /** 单调递增修订号 r_b（配合 UUID revisionToken 防 ABA，禁止按 UUID 字典序比较） */
  revisionSeq: number;
  revisionToken: string;
  /** 远端续聊提示（可随时丢弃，不作权威状态） */
  sessionId: string | null;
  /** 活跃窗口（最近 <= 200 条） */
  messages: StoredMessage[];
  /** 不可变历史归档分片引用（先落分片，再原子 rename 主档发布引用） */
  archive: ArchiveShardRef[];
}

export interface ThreadRecord {
  schemaVersion: 1;
  id: string;
  characterId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  activePartitionId: string;
  /** 按 partitionId 独立隔离每个分区的修订、世代与消息，切分区再切回绝不串头 */
  partitions: Record<string, PartitionSession>;
}

export interface CharacterRecord extends ThreadRecord {
  description: string;
  greeting: string;
  /** 结构化角色核（可选，支撑 S2 分字段预算裁剪，不再 500 字符硬截断） */
  structuredProfile?: {
    identity?: string;
    personality?: string;
    speechStyle?: string;
    relationships?: string;
    currentState?: string;
  };
  defaultThreadDeleted?: boolean;
}
```

### 2.3 关键不变量
- **重抽（`regenerate`）**：保留最后一条 `user` 消息的 `mid`，仅将新生成的 `assistant` 回复分配新 `mid`。
- **编辑（`edit`）**：文本发生实质变更时生成新 `mid`；若判为无操作（no-op）则显式保留原 `mid`。
- **重置（`reset`）**：当前 `partition` 的 `generation += 1`、`revisionSeq += 1`、清空 `messages` 与 `archive`，其他分区与剧情线不受影响。

---

## 三、Memory Domain（`memory.sqlite` 权威账本与派生视图 · Schema v1）

### 3.1 连接初始化与事务规范（`node:sqlite`）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA user_version = 1;
```

- **写事务**：一律使用 `BEGIN IMMEDIATE ... COMMIT`（绝不在事务内调用远端 LLM 或长时间 I/O）。
- **读事务**：`readBoth()` 内使用 `BEGIN DEFERRED` + 首次 `SELECT` 固定一致读水位 $v$，读完后二次核对宿主 `H0 === H1`。

### 3.2 权威账本与派生视图建表 SQL（12 张核心表）

```sql
-- ============================================================
-- 1. 存储元数据与单调提交日志（消除 commits.length 序列漂移）
-- ============================================================
CREATE TABLE store_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
-- 必填键：'store_instance_id', 'schema_version', 'created_at'

CREATE TABLE commits (
  evidence_version INTEGER PRIMARY KEY AUTOINCREMENT,
  source           TEXT NOT NULL,          -- 'desktop' | 'mcp:<client>' | 'system:repair'
  branch_id        TEXT,                   -- 可为空（如跨分支隐藏）
  op_kind          TEXT NOT NULL,          -- 'turn' | 'propose' | 'mutate' | 'repair' | 'maintenance' | 'hide'
  created_at       TEXT NOT NULL
) STRICT;

-- ============================================================
-- 2. 分支谱系与双入口同步/授权状态（支撑 K02 read_both + K03 C_b/I_b/ρ_b）
-- ============================================================
CREATE TABLE branches (
  branch_id         TEXT PRIMARY KEY,      -- canonical: <characterId>:<partitionId>:<threadId>
  character_id      TEXT NOT NULL,
  partition_id      TEXT NOT NULL,
  thread_id         TEXT NOT NULL,
  parent_branch_id  TEXT REFERENCES branches(branch_id),
  fork_story_turn   INTEGER,               -- 从父分支继承的剧情时点上限（NULL 表示根分支）
  hidden            INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  created_at        TEXT NOT NULL
) STRICT;

CREATE INDEX idx_branches_char_thread ON branches(character_id, thread_id) WHERE hidden = 0;

CREATE TABLE branch_sync (
  branch_id              TEXT PRIMARY KEY REFERENCES branches(branch_id),
  synced_generation      INTEGER NOT NULL DEFAULT 0,   -- ρ_b.g：已核对的宿主世代
  synced_revision_seq    INTEGER NOT NULL DEFAULT 0,   -- ρ_b.r：已核对的宿主修订序号
  synced_revision_token  TEXT,                         -- ρ_b.token：防 ABA 令牌
  last_auth_epoch        INTEGER NOT NULL DEFAULT 0,   -- γ：已核对的授权世代
  processed_cursor_json  TEXT NOT NULL DEFAULT '{}',   -- I_b：已处理/跳过的授权区间摘要
  updated_version        INTEGER NOT NULL DEFAULT 0
) STRICT;

-- ============================================================
-- 3. 权威经历账本（append-only 原文 + 逻辑失效标记）
-- ============================================================
CREATE TABLE experiences (
  id                  TEXT PRIMARY KEY,
  branch_id           TEXT NOT NULL REFERENCES branches(branch_id),
  origin_kind         TEXT NOT NULL CHECK (origin_kind IN ('desktop_chat', 'mcp_independent', 'derived')),
  source_actor        TEXT NOT NULL,       -- 'desktop' | 'mcp:<client>'
  subject             TEXT NOT NULL CHECK (subject IN ('user', 'cat')),
  event_type          TEXT NOT NULL CHECK (event_type IN (
                        'user_utterance', 'assistant_utterance',
                        'fact', 'commitment', 'cancel', 'fulfill', 'correction', 'supersession', 'link_note'
                      )),
  quote               TEXT NOT NULL,       -- 原文锚点（或已核验的连续子串）
  topic               TEXT,                -- 可选主题标签（须为原文子串）
  target_status       TEXT CHECK (target_status IN ('active', 'cancelled', 'fulfilled') OR target_status IS NULL),

  -- 宿主聊天内容锚点（仅 desktop_chat 或依赖桌面消息的条目填充，对应 K01）
  host_generation     INTEGER,
  host_mid            TEXT,                -- 绑定 Chat JSON 的稳定 mid
  host_position       INTEGER,             -- 展示/排序辅助序号，不作为唯一身份

  -- 双主体与双时钟坐标（对应问题 2 / 问题 4）
  occurred_at         INTEGER NOT NULL,    -- 剧情时点 τ（整数单调序）
  known_at_user       INTEGER,             -- 用户获知时点 κ_user（NULL 表示未知）
  known_at_cat        INTEGER,             -- 角色获知时点 κ_cat（NULL 表示角色尚未知）
  real_time_ms        INTEGER NOT NULL,    -- 现实墙钟（毫秒），仅用于双时钟衰减与审计，不裁决因果

  -- 授权与生命周期元数据
  auth_epoch          INTEGER NOT NULL,    -- 受理时的授权世代 γ
  long_term_scope     TEXT NOT NULL DEFAULT 'branch' CHECK (long_term_scope IN ('branch', 'character_independent')),
  created_version     INTEGER NOT NULL REFERENCES commits(evidence_version),
  invalidated         INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1)),
  invalidated_version INTEGER REFERENCES commits(evidence_version),
  invalidated_reason  TEXT                 -- 'edit' | 'truncate' | 'regenerate' | 'reset' | 'auth_revoked'
) STRICT;

CREATE INDEX idx_exp_branch_active_time ON experiences(branch_id, occurred_at) WHERE invalidated = 0;
CREATE INDEX idx_exp_host_mid ON experiences(branch_id, host_generation, host_mid) WHERE host_mid IS NOT NULL;
CREATE INDEX idx_exp_branch_version ON experiences(branch_id, created_version);
CREATE INDEX idx_exp_branch_inv_version ON experiences(branch_id, invalidated_version) WHERE invalidated = 1;

-- ============================================================
-- 4. 类型化有向边表（彻底分离硬证明、状态效果与软关联，对应 D13 / 问题 2）
-- ============================================================
CREATE TABLE experience_edges (
  from_exp_id     TEXT NOT NULL REFERENCES experiences(id),
  to_exp_id       TEXT NOT NULL REFERENCES experiences(id),
  edge_class      TEXT NOT NULL CHECK (edge_class IN ('hard_proof', 'effect', 'soft_link')),
  relation_kind   TEXT NOT NULL CHECK (relation_kind IN (
                    'provenance', 'causal_parent',
                    'status_change', 'correction', 'supersession',
                    'semantic_link'
                  )),
  witness_group   INTEGER NOT NULL DEFAULT 0,
  created_version INTEGER NOT NULL REFERENCES commits(evidence_version),
  PRIMARY KEY (from_exp_id, to_exp_id, relation_kind),
  CHECK (from_exp_id <> to_exp_id)
) STRICT;

CREATE INDEX idx_edges_target_class ON experience_edges(to_exp_id, edge_class, relation_kind);
CREATE INDEX idx_edges_source_class ON experience_edges(from_exp_id, edge_class);

-- ============================================================
-- 5. 幂等收据与细粒度乐观并发版本（对应 K05 / G04 / G10）
-- ============================================================
CREATE TABLE receipts (
  source           TEXT NOT NULL,
  request_id       TEXT NOT NULL,
  branch_id        TEXT NOT NULL REFERENCES branches(branch_id),
  input_sha256     TEXT NOT NULL,
  auth_epoch       INTEGER NOT NULL,
  evidence_version INTEGER NOT NULL REFERENCES commits(evidence_version),
  result_json      TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  PRIMARY KEY (source, request_id)
) STRICT;

CREATE INDEX idx_receipts_branch_time ON receipts(branch_id, created_at);

CREATE TABLE scope_versions (
  scope_key        TEXT PRIMARY KEY,       -- 'branch:<id>' | 'exp:<id>' | 'card:<branchId>'
  version          INTEGER NOT NULL DEFAULT 0,
  updated_version  INTEGER NOT NULL REFERENCES commits(evidence_version)
) STRICT;

-- ============================================================
-- 6. 记忆派生视图表（全部可从权威账本重建，严格按分支隔离）
-- ============================================================
CREATE TABLE emotions (
  id              TEXT PRIMARY KEY,
  branch_id       TEXT NOT NULL REFERENCES branches(branch_id),
  subject         TEXT NOT NULL CHECK (subject IN ('user', 'cat')),
  category        TEXT NOT NULL,
  source_exp_id   TEXT NOT NULL REFERENCES experiences(id),
  intensity       REAL NOT NULL CHECK (intensity >= 0.0 AND intensity <= 1.0),
  confidence      REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  occurred_at     INTEGER NOT NULL,
  wall_clock_ms   INTEGER NOT NULL,
  created_version INTEGER NOT NULL REFERENCES commits(evidence_version)
) STRICT;

CREATE INDEX idx_emotions_bucket ON emotions(branch_id, subject, category);
CREATE INDEX idx_emotions_source ON emotions(source_exp_id);

CREATE TABLE user_card_facts (
  id              TEXT PRIMARY KEY,
  branch_id       TEXT NOT NULL REFERENCES branches(branch_id),
  fact_key        TEXT NOT NULL,
  value_json      TEXT NOT NULL,
  source_exp_id   TEXT NOT NULL REFERENCES experiences(id),
  occurred_at     INTEGER NOT NULL,
  invalidated     INTEGER NOT NULL DEFAULT 0 CHECK (invalidated IN (0, 1))
) STRICT;

CREATE INDEX idx_card_branch_key ON user_card_facts(branch_id, fact_key, occurred_at) WHERE invalidated = 0;

CREATE TABLE retention_state (
  exp_id             TEXT PRIMARY KEY REFERENCES experiences(id),
  branch_id          TEXT NOT NULL REFERENCES branches(branch_id),
  activation         REAL NOT NULL DEFAULT 1.0,
  protected          INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
  protection_reason  TEXT,
  last_reinforced_at INTEGER NOT NULL,
  updated_version    INTEGER NOT NULL REFERENCES commits(evidence_version)
) STRICT;

CREATE INDEX idx_retention_branch ON retention_state(branch_id, activation DESC);

CREATE TABLE token_calibration (
  provider        TEXT NOT NULL,
  model           TEXT NOT NULL,
  factor          REAL NOT NULL DEFAULT 1.0 CHECK (factor > 0.1 AND factor < 10.0),
  sample_count    INTEGER NOT NULL DEFAULT 0,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (provider, model)
) STRICT;
```

---

## 四、SQLite 可重建派生索引层（`mid` 快速定位 + 聊天原文搜索 + 同步水位）

**核心原则**：本节全部 4 张表均为**纯派生加速层（Rebuildable Derived Indexes）**，绝不作为权威源；任意损坏、缺失或水位滞后时，均可从 Chat JSON（主档 + 归档分片）与 `experiences` 按单分区无损重建。

```sql
-- ============================================================
-- 7. mid -> JSON 活跃窗口 / 不可变归档分片 O(1) 快速定位表
-- ============================================================
CREATE TABLE chat_message_index (
  branch_id           TEXT NOT NULL,       -- <characterId>:<partitionId>:<threadId>
  generation          INTEGER NOT NULL,    -- 所属会话世代 g
  mid                 TEXT NOT NULL,       -- 稳定消息内容身份
  ordinal             INTEGER NOT NULL,    -- 分区内零基顺序位置（用于分页与区间截断）
  location_kind       TEXT NOT NULL CHECK (location_kind IN ('active', 'shard')),
  shard_id            TEXT,                -- location_kind='shard' 时指向具体归档分片文件名
  role                TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content_sha256      TEXT NOT NULL,       -- 与 JSON 原文核验的一致性摘要
  auth_epoch          INTEGER NOT NULL,
  collection_eligible INTEGER NOT NULL CHECK (collection_eligible IN (0, 1)),
  created_at          TEXT NOT NULL,
  PRIMARY KEY (branch_id, generation, mid),
  CHECK ((location_kind = 'active' AND shard_id IS NULL) OR (location_kind = 'shard' AND shard_id IS NOT NULL))
) STRICT;

-- 按序范围扫描（truncate(k) 直接拿到 ordinal >= k 的全部 mid，无需读归档 JSON）
CREATE INDEX idx_chat_msg_branch_ordinal ON chat_message_index(branch_id, generation, ordinal);
CREATE INDEX idx_chat_msg_shard ON chat_message_index(branch_id, shard_id) WHERE shard_id IS NOT NULL;

-- ============================================================
-- 8. 聊天原文与经历的可重建搜索索引（FTS5 + 中文 1-2 字 Bigram 补齐）
-- ============================================================
-- 8.1 FTS5 全文倒排（拉丁词元与 >=3 字中文短语；contentless/external 均以主表为准，此处存副本便于单次命中过滤）
CREATE VIRTUAL TABLE chat_search_fts USING fts5(
  doc_id UNINDEXED,          -- 'chat:<mid>' | 'exp:<id>'
  branch_id UNINDEXED,
  doc_kind UNINDEXED,        -- 'chat' | 'experience'
  generation UNINDEXED,
  occurred_at UNINDEXED,
  body,
  tokenize = 'trigram'
);

-- 8.2 中文单字/双字短语倒排（补齐 trigram 无法匹配 2 字中文名如“小雨”“铃铛”的短板）
CREATE TABLE search_bigrams (
  branch_id    TEXT NOT NULL,
  gram         TEXT NOT NULL,              -- 1-2 字中文词元或精确短标签
  doc_kind     TEXT NOT NULL CHECK (doc_kind IN ('chat', 'experience')),
  doc_id       TEXT NOT NULL,              -- mid 或 experience.id
  generation   INTEGER NOT NULL,
  occurred_at  INTEGER NOT NULL,
  PRIMARY KEY (branch_id, gram, doc_kind, doc_id)
) STRICT;

CREATE INDEX idx_bigrams_doc ON search_bigrams(branch_id, doc_kind, doc_id);

-- ============================================================
-- 9. 派生索引同步水位表（支撑增量更新与崩溃自动追平）
-- ============================================================
CREATE TABLE index_sync_watermark (
  branch_id               TEXT PRIMARY KEY,
  indexed_generation      INTEGER NOT NULL DEFAULT 0,
  indexed_revision_seq    INTEGER NOT NULL DEFAULT 0,
  indexed_revision_token  TEXT,
  status                  TEXT NOT NULL DEFAULT 'clean' CHECK (status IN ('clean', 'stale', 'rebuilding')),
  updated_at              TEXT NOT NULL
) STRICT;
```

**视点安全纪律**：`chat_search_fts` 与 `search_bigrams` 仅作为初筛召回加速，所有候选命中后必须立即回表执行 `branch_id`、祖先分叉上限、主体知情时点（`known_at_user` / `known_at_cat`）与 `invalidated = 0` 硬过滤；BM25 / IDF 统计不得跨视点泄漏未来信息。

---

## 五、统一 Persistence Facade 接口契约

业务层（`Chat Service`、`Memory Core`、`MCP Tools`）不再直接拼文件路径或各自操作 SQLite，统一通过单一 `PersistenceFacade` 访问双存储：

```ts
export interface HostHead {
  storeInstanceId: string;
  characterId: string;
  threadId: string;
  partitionId: string;
  generation: number;
  revisionSeq: number;
  revisionToken: string;
  authEpoch: number;
}

export interface PersistenceFacade {
  // 1. 宿主元信息与跨进程互斥围栏（固定加锁序：membership -> sorted thread -> short auth）
  readInstanceMeta(): Promise<StoreInstanceMeta>;
  withFence<T>(scope: { membership?: string; threads?: string[]; auth?: boolean }, fn: () => Promise<T>): Promise<T>;

  // 2. Chat Domain（JSON 权威读写 + 自动驱动派生定位/搜索索引增量更新）
  chat: {
    readHead(characterId: string, threadId: string, partitionId: string): Promise<HostHead>;
    readMessageByMid(branchId: string, generation: number, mid: string): Promise<StoredMessage | null>; // 走 chat_message_index O(1) 定位
    readPage(characterId: string, threadId: string, partitionId: string, before?: number, limit?: number): Promise<MessagePage>;
    publishTurn(input: PublishTurnInput): Promise<{ head: HostHead; userMid: string; assistantMid: string }>;
    publishMutation(input: PublishMutationInput): Promise<{ head: HostHead; removedMids: string[]; replacedMid?: string }>;
  };

  // 3. Memory Domain（SQLite 权威账本事务）
  memory: {
    openReadSnapshot(branchId: string): MemoryReadSnapshot; // BEGIN DEFERRED + 固定水位 v
    commitLedgerTx<T>(fn: (tx: MemoryWriteTx) => T): Promise<{ evidenceVersion: number; value: T }>; // BEGIN IMMEDIATE
  };

  // 4. 派生搜索与索引维护（纯派生，可随时重建）
  index: {
    searchVisible(query: VisibleSearchQuery): Promise<SearchHit[]>;
    ensureBranchIndexed(branchId: string, hostHead: HostHead): Promise<void>;
    rebuildBranchIndex(branchId: string): Promise<void>;
  };

  // 5. 跨存储一致性协调器（双入口唯一读/对账入口）
  coordinator: ConsistencyCoordinator;
}
```

---

## 六、跨存储一致性协调器与索引增量/崩溃恢复协议

### 6.1 跨存储一致性协调器（`ConsistencyCoordinator`）

```ts
export interface ConsistencyCoordinator {
  /**
   * 桌面端准备 Prompt 与 MCP recall_context 共用的读取屏障（K02）。
   * 保证返回的聊天视图、派生索引与 SQLite 账本对齐到同一共同观察点。
   */
  readBoth<T>(
    scope: { characterId: string; threadId: string; partitionId: string; subject: 'user' | 'cat'; viewpoint?: number },
    evaluate: (ctx: VerifiedReadContext) => T
  ): Promise<VerifiedReadResult<T>>;

  /**
   * 宿主提交后或发现失步时执行的有界对账：
   * 同步 chat_message_index / 搜索索引，并沿 hard_proof 反向边失效受损记忆、推进 branch_sync。
   */
  reconcileBranch(branchId: string): Promise<ReconcileOutcome>;
}
```

**`readBoth()` 完整执行时序**：
1. 采样 `H0 = readHead(characterId, threadId, partitionId)`（含 `storeInstanceId`, `generation`, `revisionSeq`, `revisionToken`, `authEpoch`）。
2. 检查 `index_sync_watermark` 与 `branch_sync`：
   - 若 `index_sync_watermark` 落后于 `H0`，触发有界 `ensureBranchIndexed`（在锁内增量追平或单分区重建）。
   - 若 `branch_sync` 落后于 `H0`（如插件停用期间改史或进程崩溃），进入 `reconcileBranch()` 或隔离依赖旧史的断言。
3. 开启 SQLite 一致读事务并固定水位 $v$，校验 `store_meta.store_instance_id === H0.storeInstanceId`。
4. 在固定快照上执行 `evaluate(ctx)`。
5. 复采样 `H1 = readHead(...)`：
   - 若 `H0 === H1` 且 `authEpoch` 未撤销，返回已核对结果。
   - 若 `H0 !== H1`，有界重试（最多 3 次）；重试耗尽则降级——**仅返回独立已证且仍获授权的 MCP 事实，或返回显式缺据/重试状态**。

### 6.2 索引增量更新策略（正常热路径）

在 `PersistenceFacade.chat.publishTurn` / `publishMutation` 完成 JSON 原子 `rename` 之后、释放剧情线锁之前，立即在一次短 `BEGIN IMMEDIATE` 事务内增量同步派生索引：

| 聊天操作 | `chat_message_index` 增量动作 | 搜索索引（FTS5 + Bigram）动作 | `index_sync_watermark` |
| --- | --- | --- | --- |
| **普通追加 / 归档切分** | `INSERT` 2 条新 `mid`；若触发归档切分，批量 `UPDATE location_kind='shard', shard_id=?` | `INSERT` 2 条正文词元与 Bigram（归档搬移不改正文，搜索索引零变动） | 推进至 `(g, r_seq, r_token, 'clean')` |
| **编辑 `edit(k)`** | `DELETE` 旧 `mid`、`INSERT` 新 `mid`（相同 `ordinal`） | 删除旧 `doc_id` 词元，插入新 `doc_id` 词元 | 推进至最新头 |
| **重抽 `regenerate`** | 保留最后一条 `user` 的 `mid`；替换最后一条 `assistant` 的 `mid` | 仅更新被替换 `assistant` 行的词元 | 推进至最新头 |
| **截断 `truncate(k)`** | 先查 `ordinal >= k` 拿 `removedMids[]`（顺便交给记忆失效），再 `DELETE` 这些行 | 按 `removedMids[]` 批量删除对应搜索记录 | 推进至最新头 |
| **重置 `reset`** | 保留或按策略清理旧 `generation` 索引行（新世代 `g+1` 为空） | 清理旧世代聊天搜索记录（保留独立有效 `experience` 搜索记录） | 推进至 `(g+1, r_seq, r_token, 'clean')` |

### 6.3 崩溃恢复状态机（覆盖所有双提交窗口）

| 崩溃窗口 | 磁盘真实状态 | 下次任意入口（Desktop 或 MCP）恢复动作 |
| --- | --- | --- |
| **窗口 1：JSON `rename` 之前崩溃** | 归档临时分片可能残留，主档仍指向旧头，SQLite 未变 | 清理孤儿临时文件，系统零状态损坏，直接从旧头继续。 |
| **窗口 2：JSON `rename` 成功，派生索引事务之前崩溃** | Chat JSON 已推进至 `r_new`，`index_sync_watermark` 仍停在 `r_old` | `readBoth()` 检出 `watermark !== H0` → 持线锁将水位置 `rebuilding` → 对比主档 + 分片与 `chat_message_index`（差异小则增量补齐，跨世代或差异不可判定则按单分区重建 `chat_message_index` 与搜索索引）→ 恢复 `clean`。 |
| **窗口 3：派生索引已更新，Memory Core 记忆事务之前崩溃** | Chat JSON 与定位索引均在 `r_new`，`branch_sync` 仍停在 `r_old` | `readBoth()` 检出 `branch_sync !== H0` → 对 `collectionEligible = true` 的缺失轮执行 `reconcileBranch()`（补建或按被删 `mid` 级联失效受损记忆）；对 `collectionEligible = false`（停用窗口）仅核对失效与推进 `branch_sync`，不自动补采。 |
| **窗口 4：SQLite `COMMIT` 成功，客户端回包前崩溃** | 账本与 `receipts` 已落盘 | 客户端持原 `requestId` 重试时命中 `receipts`，校验 `input_sha256` 与当前授权后直接重放原回执，零重复写入。 |
| **窗口 5：从备份恢复到新目录** | 整目录复制后重新启动 | 恢复流程生成新 `storeInstanceId` 同步写入 `instance.json` 与 `store_meta`，自动作废所有旧内存缓存与旧预览凭证，强制全量校验 `branch_sync` 与 `index_sync_watermark`。 |
