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

-- Core memory extension (additive schema v1 migration)
CREATE TABLE IF NOT EXISTS user_memory_config (
  user_id TEXT PRIMARY KEY CHECK (user_id = 'local'),
  capacity_k INTEGER NOT NULL DEFAULT 100 CHECK (capacity_k >= 1),
  updated_version INTEGER REFERENCES commits(evidence_version)
) STRICT;

INSERT OR IGNORE INTO user_memory_config (user_id) VALUES ('local');

CREATE TABLE IF NOT EXISTS memory_items (
  memory_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user_memory_config(user_id),
  root_exp_id TEXT NOT NULL UNIQUE REFERENCES experiences(id),
  core_status TEXT NOT NULL CHECK (core_status IN ('candidate', 'core', 'protected_core', 'archived_history')),
  suppress_in_snapshot INTEGER NOT NULL DEFAULT 0 CHECK (suppress_in_snapshot IN (0, 1)),
  importance_tier TEXT NOT NULL CHECK (importance_tier IN ('pinned', 'boundary', 'relationship_turn', 'commitment', 'normal')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  snapshot_priority INTEGER NOT NULL DEFAULT 0 CHECK (snapshot_priority BETWEEN 0 AND 100),
  coverage_key TEXT,
  coverage_level INTEGER NOT NULL DEFAULT 2 CHECK (coverage_level BETWEEN 0 AND 2),
  updated_version INTEGER NOT NULL REFERENCES commits(evidence_version)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_memory_core ON memory_items(user_id, core_status);

CREATE TABLE IF NOT EXISTS memory_item_experiences (
  exp_id TEXT PRIMARY KEY REFERENCES experiences(id),
  memory_id TEXT NOT NULL REFERENCES memory_items(memory_id),
  correction_kind TEXT CHECK (correction_kind IN ('never_agreed', 'fact')),
  UNIQUE (memory_id, exp_id)
) STRICT;

CREATE TRIGGER IF NOT EXISTS memory_capacity_insert
BEFORE INSERT ON memory_items
WHEN NEW.core_status IN ('core', 'protected_core')
 AND (SELECT count(*) FROM memory_items WHERE user_id = NEW.user_id
      AND core_status IN ('core', 'protected_core')) >=
     (SELECT capacity_k FROM user_memory_config WHERE user_id = NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'Core memory capacity exceeded');
END;

CREATE TRIGGER IF NOT EXISTS memory_capacity_update
BEFORE UPDATE OF core_status ON memory_items
WHEN NEW.core_status IN ('core', 'protected_core') AND OLD.core_status NOT IN ('core', 'protected_core')
 AND (SELECT count(*) FROM memory_items WHERE user_id = NEW.user_id
      AND core_status IN ('core', 'protected_core')) >=
     (SELECT capacity_k FROM user_memory_config WHERE user_id = NEW.user_id)
BEGIN
  SELECT RAISE(ABORT, 'Core memory capacity exceeded');
END;

CREATE TRIGGER IF NOT EXISTS memory_capacity_config
BEFORE UPDATE OF capacity_k ON user_memory_config
WHEN NEW.capacity_k < (SELECT count(*) FROM memory_items WHERE user_id = NEW.user_id
                       AND core_status IN ('core', 'protected_core'))
BEGIN
  SELECT RAISE(ABORT, 'Core memory capacity exceeded');
END;
