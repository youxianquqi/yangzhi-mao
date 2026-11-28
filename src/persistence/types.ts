import type { DatabaseSync } from 'node:sqlite';

export type PersistenceErrorCode =
  | 'INVALID_INPUT'
  | 'CHARACTER_NOT_FOUND'
  | 'THREAD_NOT_FOUND'
  | 'PARTITION_NOT_FOUND'
  | 'MESSAGE_NOT_FOUND'
  | 'CHARACTER_BUSY'
  | 'THREAD_CHANGED'
  | 'REGENERATE_UNAVAILABLE'
  | 'STORE_INSTANCE_MISMATCH'
  | 'DATABASE_CLOSED'
  | 'LOCK_ORDER_VIOLATION'
  | 'STREAM_ABORTED'
  | 'STORAGE_ERROR';

const ERROR_STATUS: Record<PersistenceErrorCode, number> = {
  INVALID_INPUT: 400,
  CHARACTER_NOT_FOUND: 404,
  THREAD_NOT_FOUND: 404,
  PARTITION_NOT_FOUND: 404,
  MESSAGE_NOT_FOUND: 404,
  CHARACTER_BUSY: 409,
  THREAD_CHANGED: 409,
  REGENERATE_UNAVAILABLE: 409,
  STORE_INSTANCE_MISMATCH: 409,
  STREAM_ABORTED: 499,
  STORAGE_ERROR: 500,
  LOCK_ORDER_VIOLATION: 500,
  DATABASE_CLOSED: 503,
};

export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;
  readonly status: number;

  constructor(code: PersistenceErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'PersistenceError';
    this.code = code;
    this.status = ERROR_STATUS[code];
  }
}

export function persistenceError(
  code: PersistenceErrorCode,
  message: string,
  cause?: unknown,
): PersistenceError {
  return new PersistenceError(code, message, cause !== undefined ? { cause } : undefined);
}

// ============================================================================
// Section 2: Chat Domain (JSON Authoritative Types)
// ============================================================================

export interface StoreInstanceMeta {
  schemaVersion: 1;
  /** Regenerated on new directory or backup restore to a new directory to prevent ABA false equality. */
  storeInstanceId: string;
  /** Global authorization epoch gamma: strictly monotonically incremented on plugin/scope changes. */
  authEpoch: number;
  updatedAt: string;
}

export type MessageRole = 'user' | 'assistant';

export interface StoredMessage {
  /** Non-reusable content version identity (UUID v7 or v4). */
  mid: string;
  role: MessageRole;
  text: string;
  createdAt: string;
  /** Global authorization epoch gamma active when this turn committed. */
  authEpoch: number;
  /** Whether memory engine collection was authorized for this turn. */
  collectionEligible: boolean;
}

export interface ArchiveShardRef {
  shardId: string;
  /** Zero-based half-open interval [start, end). */
  start: number;
  end: number;
  /** SHA-256 hex digest of canonical shard file bytes. */
  contentSha256: string;
}

export interface PartitionSession {
  /** Logical history partition ID (decoupled from model provider). */
  partitionId: string;
  /** Session generation g: incremented strictly by +1 on each reset. */
  generation: number;
  /** Monotonic revision counter r_b (paired with UUID revisionToken against ABA). */
  revisionSeq: number;
  revisionToken: string;
  /** Ephemeral remote continuation hint (never authoritative). */
  sessionId: string | null;
  /** Active window (up to 200 recent messages by default). */
  messages: StoredMessage[];
  /** Immutable archive shard references (staged before main record rename). */
  archive: ArchiveShardRef[];
}

export interface StructuredProfile {
  identity?: string;
  personality?: string;
  speechStyle?: string;
  relationships?: string;
  currentState?: string;
}

export interface ThreadRecord {
  schemaVersion: 1;
  id: string;
  characterId: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  activePartitionId: string;
  /** Per-partition isolated generation, revision, and timeline state. */
  partitions: Record<string, PartitionSession>;
}

export interface CharacterRecord extends ThreadRecord {
  description: string;
  greeting: string;
  structuredProfile?: StructuredProfile;
  defaultThreadDeleted?: boolean;
}

// ============================================================================
// Section 3 & 4: Memory Domain & Derived Index Types
// ============================================================================

export type SubjectRole = 'user' | 'cat';
export type OriginKind = 'desktop_chat' | 'mcp_independent' | 'derived';
export type ExperienceEventType =
  | 'user_utterance'
  | 'assistant_utterance'
  | 'fact'
  | 'commitment'
  | 'cancel'
  | 'fulfill'
  | 'correction'
  | 'supersession'
  | 'link_note';
export type TargetStatus = 'active' | 'cancelled' | 'fulfilled';
export type EdgeClass = 'hard_proof' | 'effect' | 'soft_link';
export type RelationKind =
  | 'provenance'
  | 'causal_parent'
  | 'status_change'
  | 'correction'
  | 'supersession'
  | 'semantic_link';
export type CommitOpKind = 'turn' | 'propose' | 'mutate' | 'repair' | 'maintenance' | 'hide';
export type InvalidationReason = 'edit' | 'truncate' | 'regenerate' | 'reset' | 'auth_revoked';
export type LongTermScope = 'branch' | 'character_independent';
export type IndexLocationKind = 'active' | 'shard';
export type IndexSyncStatus = 'clean' | 'stale' | 'rebuilding';

export interface BranchRecord {
  branchId: string;
  characterId: string;
  partitionId: string;
  threadId: string;
  parentBranchId: string | null;
  forkStoryTurn: number | null;
  hidden: boolean;
  createdAt: string;
}

export interface BranchSyncRecord {
  branchId: string;
  syncedGeneration: number;
  syncedRevisionSeq: number;
  syncedRevisionToken: string | null;
  lastAuthEpoch: number;
  processedCursorJson: string;
  updatedVersion: number;
}

export interface ChatMessageIndexEntry {
  branchId: string;
  generation: number;
  mid: string;
  ordinal: number;
  locationKind: IndexLocationKind;
  shardId: string | null;
  role: MessageRole;
  contentSha256: string;
  authEpoch: number;
  collectionEligible: boolean;
  createdAt: string;
}

export interface IndexSyncWatermark {
  branchId: string;
  indexedGeneration: number;
  indexedRevisionSeq: number;
  indexedRevisionToken: string | null;
  status: IndexSyncStatus;
  updatedAt: string;
}

export interface ExperienceRow {
  id: string;
  branchId: string;
  originKind: OriginKind;
  sourceActor: string;
  subject: SubjectRole;
  eventType: ExperienceEventType;
  quote: string;
  topic: string | null;
  targetStatus: TargetStatus | null;
  hostGeneration: number | null;
  hostMid: string | null;
  hostPosition: number | null;
  occurredAt: number;
  knownAtUser: number | null;
  knownAtCat: number | null;
  realTimeMs: number;
  authEpoch: number;
  longTermScope: LongTermScope;
  createdVersion: number;
  invalidated: boolean;
  invalidatedVersion: number | null;
  invalidatedReason: InvalidationReason | null;
}

// ============================================================================
// Section 5: Unified PersistenceFacade Contract
// ============================================================================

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

export interface FenceScope {
  membership?: string;
  threads?: readonly string[];
  auth?: boolean;
  /** Background work must not queue behind an active authorization fence. */
  tryAuth?: boolean;
}

export interface MessagePage {
  messages: StoredMessage[];
  start: number;
  total: number;
  generation: number;
  revisionSeq: number;
  revisionToken: string;
}

export interface PublishTurnInput {
  characterId: string;
  threadId: string;
  partitionId: string;
  userText: string;
  assistantText: string;
  collectionEligible: boolean;
  sessionId?: string | null;
  expectedGeneration?: number;
  expectedRevisionSeq?: number;
  expectedRevisionToken?: string;
  authEpoch?: number;
  now?: string;
  signal?: AbortSignal;
}

export interface PublishTurnResult {
  head: HostHead;
  userMid: string;
  assistantMid: string;
}

export interface EditMutationInput {
  kind: 'edit';
  characterId: string;
  threadId: string;
  partitionId: string;
  ordinal: number;
  text: string;
  collectionEligible: boolean;
  expectedGeneration?: number;
  expectedRevisionSeq: number;
  expectedRevisionToken: string;
  sessionId?: string | null;
  authEpoch?: number;
  now?: string;
  signal?: AbortSignal;
}

export interface RegenerateMutationInput {
  kind: 'regenerate';
  characterId: string;
  threadId: string;
  partitionId: string;
  assistantText: string;
  collectionEligible: boolean;
  expectedGeneration?: number;
  expectedRevisionSeq: number;
  expectedRevisionToken: string;
  sessionId?: string | null;
  authEpoch?: number;
  now?: string;
  signal?: AbortSignal;
}

export interface TruncateMutationInput {
  kind: 'truncate';
  characterId: string;
  threadId: string;
  partitionId: string;
  fromOrdinal: number;
  expectedGeneration?: number;
  expectedRevisionSeq: number;
  expectedRevisionToken: string;
  sessionId?: string | null;
  now?: string;
  signal?: AbortSignal;
}

export interface ResetMutationInput {
  kind: 'reset';
  characterId: string;
  threadId: string;
  partitionId: string;
  expectedGeneration?: number;
  expectedRevisionSeq: number;
  expectedRevisionToken: string;
  now?: string;
  signal?: AbortSignal;
}

export type PublishMutationInput =
  | EditMutationInput
  | RegenerateMutationInput
  | TruncateMutationInput
  | ResetMutationInput;

export interface PublishMutationResult {
  head: HostHead;
  removedMids: string[];
  replacedMid?: string;
}

export interface CreateCharacterInput {
  id?: string;
  name: string;
  description: string;
  greeting?: string;
  activePartitionId?: string;
  structuredProfile?: StructuredProfile;
  now?: string;
  signal?: AbortSignal;
}

export interface CreateThreadInput {
  id?: string;
  characterId: string;
  name: string;
  activePartitionId?: string;
  now?: string;
  signal?: AbortSignal;
}

export interface MemoryReadSnapshot {
  readonly branchId: string;
  readonly evidenceVersion: number;
  readonly storeInstanceId: string;
  readonly db: DatabaseSync;
  readBranchSync(): BranchSyncRecord | null;
  readWatermark(): IndexSyncWatermark | null;
  close(): void;
}

export interface MemoryWriteTx {
  readonly evidenceVersion: number;
  readonly db: DatabaseSync;
  readonly source: string;
  readonly branchId: string | null;
  readonly opKind: CommitOpKind;
}

export interface CommitLedgerTxMeta {
  source?: string;
  branchId?: string | null;
  opKind?: CommitOpKind;
  createdAt?: string;
}

export interface CommitLedgerResult<T> {
  evidenceVersion: number;
  value: T;
}

export interface VisibleSearchQuery {
  branchId: string;
  query: string;
  subject?: SubjectRole;
  docKinds?: readonly ('chat' | 'experience')[];
  generation?: number;
  maxOccurredAt?: number;
  limit?: number;
}

export interface SearchHit {
  docId: string;
  rawDocId: string;
  branchId: string;
  docKind: 'chat' | 'experience';
  generation: number;
  occurredAt: number;
  snippet: string;
  matchedBy: 'fts' | 'bigram' | 'both';
  score: number;
}

// ============================================================================
// Section 6: ConsistencyCoordinator Contract
// ============================================================================

export interface VerifiedReadScope {
  characterId: string;
  threadId: string;
  partitionId: string;
  subject: SubjectRole;
  viewpoint?: number;
  expectedAuthEpoch?: number;
  /** Use the current host index to project evidence without running maintenance. */
  projectionOnly?: boolean;
  isAuthorized?: (head: HostHead) => boolean | Promise<boolean>;
}

export interface VerifiedReadContext {
  head: HostHead;
  branchId: string;
  subject: SubjectRole;
  viewpoint?: number;
  evidenceVersion: number;
  snapshot: MemoryReadSnapshot;
  activeMessages: StoredMessage[];
  branchSync: BranchSyncRecord | null;
  indexWatermark: IndexSyncWatermark | null;
}

export type DegradedReason =
  | 'head_unstable'
  | 'store_instance_mismatch'
  | 'branch_sync_stale'
  | 'auth_revoked';

export type VerifiedReadResult<T> =
  | {
      status: 'verified';
      head: HostHead;
      branchId: string;
      evidenceVersion: number;
      attempts: number;
      value: T;
    }
  | {
      status: 'degraded';
      reason: DegradedReason;
      head: HostHead;
      branchId: string;
      attempts: number;
      independentOnly: true;
      value: T | null;
    };

export interface ReconcileOutcome {
  branchId: string;
  status: 'synced' | 'repaired' | 'noop';
  previousHead: {
    generation: number;
    revisionSeq: number;
    revisionToken: string | null;
  } | null;
  currentHead: HostHead;
  indexedMessages: number;
  invalidatedExperienceIds: string[];
  preservedIndependentIds: string[];
  evidenceVersion: number | null;
}

export interface ReconcileOptions {
  /** The caller has just published a reset while holding the thread fence. */
  resetPublished?: boolean;
  source?: string;
}

export interface ConsistencyCoordinator {
  /**
   * Shared read barrier for MCP recall and internal ledger reads.
   * Verifies a common observation point without repairing storage. Call reconcileBranch
   * separately on a write or maintenance path when the authoritative state needs repair.
   */
  readBoth<T>(
    scope: VerifiedReadScope,
    evaluate: (ctx: VerifiedReadContext) => T,
  ): Promise<VerifiedReadResult<T>>;

  /**
   * Bounded reconciliation executed after host commits or when desync is detected:
   * syncs chat_message_index / search indexes, cascades invalidation along hard_proof
   * reverse edges, and advances branch_sync.
   */
  reconcileBranch(branchId: string, options?: ReconcileOptions): Promise<ReconcileOutcome>;
}

export interface PersistenceFacade {
  readonly dataDir?: string;
  // 1. Host metadata & cross-process lock fence (membership -> sorted threads -> short auth)
  readInstanceMeta(): Promise<StoreInstanceMeta>;
  bumpAuthEpoch(): Promise<StoreInstanceMeta>;
  rotateInstanceId(): Promise<StoreInstanceMeta>;
  withFence<T>(scope: FenceScope, fn: () => Promise<T>): Promise<T>;
  isThreadHeldInContext(threadId: string): boolean;

  // 2. Chat Domain (JSON authoritative read/write + incremental derived index updates)
  chat: {
    readHead(characterId: string, threadId: string, partitionId: string): Promise<HostHead>;
    readMessageByMid(branchId: string, generation: number, mid: string): Promise<StoredMessage | null>;
    readPage(
      characterId: string,
      threadId: string,
      partitionId: string,
      before?: number,
      limit?: number,
    ): Promise<MessagePage>;
    publishTurn(input: PublishTurnInput): Promise<PublishTurnResult>;
    publishMutation(input: PublishMutationInput): Promise<PublishMutationResult>;
    createCharacter(input: CreateCharacterInput): Promise<CharacterRecord>;
    getCharacter(characterId: string): Promise<CharacterRecord | null>;
    listCharacters(): Promise<CharacterRecord[]>;
    createThread(input: CreateThreadInput): Promise<ThreadRecord>;
    getThread(characterId: string, threadId: string): Promise<ThreadRecord | null>;
    listThreads(characterId: string): Promise<ThreadRecord[]>;
    switchPartition(characterId: string, threadId: string, partitionId: string): Promise<HostHead>;
  };

  // 3. Memory Domain (SQLite authoritative ledger transactions)
  memory: {
    openReadSnapshot(branchId: string): MemoryReadSnapshot;
    readEvidenceVersion(): Promise<number>;
    commitLedgerTx<T>(fn: (tx: MemoryWriteTx) => T, meta?: CommitLedgerTxMeta): Promise<CommitLedgerResult<T>>;
  };

  // 4. Derived Search & Index Maintenance (purely derived, rebuildable per partition)
  index: {
    searchVisible(query: VisibleSearchQuery): Promise<SearchHit[]>;
    ensureBranchIndexed(branchId: string, hostHead: HostHead): Promise<void>;
    rebuildBranchIndex(branchId: string): Promise<void>;
  };

  // 5. Cross-store consistency coordinator
  coordinator: ConsistencyCoordinator;

  /** Explicit idle maintenance; never invoked by recall or an MCP tool. */
  maintainIdle(branchId: string, cursor?: IdleMaintenanceCursor): Promise<IdleMaintenanceResult>;

  // 6. Lifecycle cleanup
  close(): Promise<void>;
}

export interface CreatePersistenceFacadeOptions {
  dataDir: string;
  activeWindowLimit?: number;
  shardSize?: number;
  maxReadRetries?: number;
  safeMode?: boolean;
}

export interface IdleMaintenanceCursor {
  chat: number | null;
  substring: number | null;
  experience: number | null;
}

export type IdleMaintenanceResult =
  | { status: 'busy' | 'uninitialized' | 'safe_mode' }
  | { status: 'ok'; checkpoint: 'busy' | 'truncated'; removed: number; next?: IdleMaintenanceCursor };
