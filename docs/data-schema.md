# 《养只猫》数据层架构与 SQLite Schema 设计规范

> **适用版本**：当前技术架构。既有 Schema v1 账本通过加法迁移获得稳定事项和核心容量。
> JSON 与 SQLite WAL 分别保存各自的权威数据。数据门面管理索引及跨存储一致性。稳定事项、Top-K 容量和读取协议对齐 [记忆数学模型](memory-model.md)。

---

## 一、`DATA_DIR` 统一目录布局

所有本机持久化数据收敛在同一 `DATA_DIR` 下，停机备份以完整复制 `DATA_DIR` 为唯一单位：

```text
DATA_DIR/
├── instance.json                           # 唯一 storeInstanceId（防备份回滚 ABA）与全局 authEpoch γ
├── characters/<characterId>.json           # 角色档案 + 默认剧情线主档（wx + rename）
├── threads/<characterId>/<threadId>.json   # 额外剧情线主档（wx + rename）
├── archives/<characterId>/<threadId>/<partitionId>/<shardId>.json  # 不可变历史归档分片
├── host-digest-cursor.json                  # 24h 整理时间戳（lastDigestAt / digestCooldownUntil）、两阶段监听状态与字节游标（0o600）
├── digest-sources.json                      # 多宿主本地对话目录自动登记表（[{ host, logDir, updatedAt }]，0o600 原子写）
├── session-watch-registry.json             # recall_context 签发的 wm_<hex> 凭证与 boundFilePath? 登记表（0o600 原子写）
├── memory/
│   ├── memory.sqlite                       # 记忆权威账本 + 聊天可重建定位/搜索索引（WAL + BEGIN IMMEDIATE）
│   ├── memory.sqlite-wal
│   └── memory.sqlite-shm
├── logs/
│   ├── db-ops.jsonl                        # 脱敏数据库/MCP 读写元数据日志（0o600，约 2 MiB 轮转；SAFE_MODE=1 不写入）
│   └── db-ops.jsonl.1                      # 上一份操作日志（若已轮转）
└── locks/                                  # 跨进程硬链接互斥围栏（membership / thread / auth）
```

### 后台整理与诊断文件

- `digest-sources.json` 保存已登记宿主和真实日志路径；`session-watch-registry.json` 保存监听凭证及可选绑定路径。它们不是记忆原话或授权证据。
- `host-digest-cursor.json` 独立记录 `baseline`、按文件的监听状态/字节游标、`archivedMissing`，以及 `lastDigestAt`、`digestCooldownUntil`。游标提交在独立锁内原子保存，凭证登记/绑定另有自己的文件锁；这些更新不与 SQLite 记忆事务共同提交。
- 操作日志记录时间、进程、来源、操作类型、耗时、结果和获准保留的计数/标识，不记录聊天正文。它不提供重放或恢复能力。安全模式不追加操作日志、不登记来源、不签发凭证或提交游标。相关文件均为本机数据，见 [GitHub 提交范围](github-submission.md)。

---

## 二、Chat Domain（JSON 权威格式 · TypeScript 契约）

本地角色、剧情线和已有聊天分片由 `PersistenceFacade` 管理，`Memory Core` 通过 `readBoth()` 核对。普通会话和模型认证由宿主管理，后台会话增量游标由宿主单独保存。

### 2.1 `instance.json`（全局实例与授权世代）

```ts
export interface StoreInstanceMeta {
  schemaVersion: 1;
  /** 每次新建目录或从备份恢复到新目录时生成新 UUID，杜绝回滚造成的 ABA 假相等 */
  storeInstanceId: string;
  /** 全局授权世代 γ：权限范围变更时单调递增 */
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
  /** 本轮原话是否允许用于记忆提议的锚点 */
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
- **读事务**：`readBoth()` 内使用 `BEGIN DEFERRED` + 首次 `SELECT` 固定一致读水位 $v$，读完后二次核对宿主 `H0 === H1`（详见第 6 节）。
- **底层可见检索**：`index.searchVisible` 与主召回共用宿主消息存活判定（校验 `chat_message_index` 与 `clean` 水位及分支世代），因此聊天编辑、重抽、截断或重置后即便尚未显式对账，也不会命中已退役的旧经历；`character_independent` 独立长期记忆在分区重置后仍保留可查。

### 3.2 权威账本与派生视图建表 SQL（12 张核心表，含 3 张核心容量表与 4 张可重建索引表共 19 张逻辑表）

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
-- 2. 分支谱系、对账与授权状态（支撑 K02 read_both + K03 C_b/I_b/ρ_b）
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
  processed_cursor_json  TEXT NOT NULL DEFAULT '{}',   -- 本地分区对账摘要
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

  -- 已有 JSON 聊天内容锚点，保留旧库来源类型以兼容历史数据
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

### 3.3 核心事项与容量

| 表 | 主字段 |
| --- | --- |
| `user_memory_config` | 单用户键 `user_id='local'`、`capacity_k`（默认 100）、`updated_version` |
| `memory_items` | `memory_id`、`user_id`、唯一 `root_exp_id`、`core_status`、`suppress_in_snapshot`、`importance_tier`、`pinned`、`snapshot_priority`、`coverage_key`、`coverage_level`、`updated_version` |
| `memory_item_experiences` | `exp_id`、`memory_id`、可选 `correction_kind` |

事实状态继续沿经历和效果边按视点解析。核心资格拥有独立状态，受 `capacity_k` 和 SQLite 触发器约束。迁移、建表、引用和索引以实际 [schema-v1.sql](../src/persistence/schema-v1.sql) 为准，安装标记为 `store_meta.core_memory_schema`。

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

**查史子串候选（v1 可选扩展）**：`recall_substring_fts` 是独立、区分大小写的 trigram 派生索引，包含经过 JavaScript NFKC + 小写转换的经历原话和主题（字符间隔符支持单个汉字）；不参与原 FTS 权重。`recall_substring_dirty(exp_id)` 记录未完成独立索引的经历，写入/更新触发器与权威存储同事务维护；候选总是并集 dirty ID，之后用权威字段做精确子串比较。`store_meta.recall_substring_schema` 记录格式和 Unicode/ICU 版本。旧 v1 只读召回不安装扩展：首次显式写事务幂等安装并由 `experiences` 回填，`rebuildBranchIndex` 可逐分区重建。不改 `user_version`，不修改权威行或收据。

**空闲维护**：`maintainIdle` 每次至多查看各索引/经历表 128 行；只移除已失效且失效提交早于 30 天的经历索引项，不删除原文、提交或收据。不登记新的证据版本。调用方使用续扫游标或从头开始周期性扫；忙时不等待 SQLite，不在锁内重试。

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

  // 5. 跨存储一致性协调器
  coordinator: ConsistencyCoordinator;
}
```

---

## 六、跨存储一致性协调器与索引增量/崩溃恢复协议

### 6.1 跨存储一致性协调器（`ConsistencyCoordinator`）

```ts
export interface ConsistencyCoordinator {
  /**
   * MCP 召回与内部查询共用的只读屏障。
   * 保证返回的聊天视图、派生索引与 SQLite 账本对齐到同一共同观察点。
   */
  readBoth<T>(
    scope: VerifiedReadScope,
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
2. 检查当前分支和祖先的 `index_sync_watermark` 与 `branch_sync`。索引落后时只读重试或降级。前台召回从已核对的索引过滤失效原话，读取原始账本的调用遇到待对账证据时降级。
3. 开启 SQLite 一致读事务并固定水位 $v$，校验 `store_meta.store_instance_id === H0.storeInstanceId`。
4. 在固定快照上执行 `evaluate(ctx)`。
5. 复采样 `H1 = readHead(...)`：
   - 若 `H0 === H1` 且 `authEpoch` 未撤销，返回 `{ status: 'verified', ... }`。
   - 若 `H0 !== H1` 或水印滞后，有界重试（默认最多 3 次）；重试耗尽或授权/实例失配时返回降级结果 `{ status: 'degraded', reason, independentOnly: true, value: null }`（上层 `recallContext` 据此返回 `status: 'degraded'`、`sufficiency: 'insufficient'` 与仅含 `roleCore` 的降级提示文本）。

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

| 崩溃窗口 | 磁盘真实状态 | 恢复动作 |
| --- | --- | --- |
| **窗口 1：JSON `rename` 之前崩溃** | 归档临时分片可能残留，主档仍指向旧头，SQLite 未变 | 清理孤儿临时文件，系统零状态损坏，直接从旧头继续。 |
| **窗口 2：JSON `rename` 成功，派生索引事务之前崩溃** | Chat JSON 已推进至 `r_new`，`index_sync_watermark` 仍停在 `r_old` | 写入或维护流程在锁内调用 `ensureBranchIndexed`，按主档和归档分片恢复 `clean`。索引恢复前，读取返回降级状态。 |
| **窗口 3：派生索引已更新，Memory Core 记忆事务之前崩溃** | Chat JSON 与定位索引均在 `r_new`，`branch_sync` 仍停在 `r_old` | 前台召回只投影现有的有效来源。写入或维护流程调用 `reconcileBranch()`，按被删 `mid` 级联失效并推进水位。 |
| **窗口 4：SQLite `COMMIT` 成功，客户端回包前崩溃** | 账本与 `receipts` 已落盘 | 客户端持原 `requestId` 重试时命中 `receipts`，校验 `input_sha256` 与当前授权后直接重放原回执，零重复写入。 |
| **窗口 5：从备份恢复到新目录** | 整目录复制后重新启动 | 恢复流程生成新 `storeInstanceId` 同步写入 `instance.json` 与 `store_meta`，自动作废所有旧内存缓存与旧预览凭证，强制全量校验 `branch_sync` 与 `index_sync_watermark`。 |
