import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../persistence/atomic-json.ts';
import { parseBranchId } from '../persistence/facade.ts';
import { persistenceError, type HostHead } from '../persistence/types.ts';
import type {
  AffectedMemorySummary,
  CorrectionKind,
  EffectiveStatus,
  BranchRecord,
  EdgeClass,
  Experience,
  ExperienceEdge,
  ExperienceEventType,
  InvalidationReason,
  LongTermScope,
  OriginKind,
  ProposeInput,
  ProposeResult,
  RelationKind,
  SubjectRole,
  TargetStatus,
} from './types.ts';
import { isStoryTurn } from './verify.ts';

export function summarizeAffectedExperience(
  experienceId: string,
  effectiveStatus: EffectiveStatus,
  latestVersionExpId: string,
  quote: string,
  correctionKind?: CorrectionKind,
): AffectedMemorySummary {
  const prefix: Record<EffectiveStatus, string> = {
    active: '已记录',
    cancelled: '约定已取消',
    fulfilled: '约定已兑现',
    corrected: '旧理解已更正',
    superseded: '旧版本已替换',
    conflict: '记录有冲突',
    unknown: '目前缺少完整证据',
  };
  const label = correctionKind === 'never_agreed' ? '旧理解已更正，用户当时未答应' : prefix[effectiveStatus];
  return {
    experienceId,
    effectiveStatus,
    latestVersionExpId,
    explanation: quote ? `${label}：${quote}` : label,
    ...(correctionKind === undefined ? {} : { correctionKind }),
  };
}

export class TxAbortOutcome extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('TxAbortOutcome');
    this.outcome = outcome;
  }
}

export function mapExperienceRow(row: Record<string, unknown>): Experience {
  return {
    id: String(row.id),
    branchId: String(row.branch_id),
    originKind: String(row.origin_kind) as OriginKind,
    sourceActor: String(row.source_actor),
    subject: String(row.subject) as SubjectRole,
    eventType: String(row.event_type) as ExperienceEventType,
    quote: String(row.quote),
    topic: row.topic === null ? null : String(row.topic),
    targetStatus: row.target_status === null ? null : (String(row.target_status) as TargetStatus),
    hostGeneration: row.host_generation === null ? null : Number(row.host_generation),
    hostMid: row.host_mid === null ? null : String(row.host_mid),
    hostPosition: row.host_position === null ? null : Number(row.host_position),
    occurredAt: Number(row.occurred_at),
    knownAtUser: row.known_at_user === null ? null : Number(row.known_at_user),
    knownAtCat: row.known_at_cat === null ? null : Number(row.known_at_cat),
    realTimeMs: Number(row.real_time_ms),
    authEpoch: Number(row.auth_epoch),
    longTermScope: String(row.long_term_scope) as LongTermScope,
    createdVersion: Number(row.created_version),
    invalidated: Number(row.invalidated) === 1,
    invalidatedVersion: row.invalidated_version === null ? null : Number(row.invalidated_version),
    invalidatedReason:
      row.invalidated_reason === null ? null : (String(row.invalidated_reason) as InvalidationReason),
  };
}

export function mapEdgeRow(row: Record<string, unknown>): ExperienceEdge {
  return {
    fromExpId: String(row.from_exp_id),
    toExpId: String(row.to_exp_id),
    edgeClass: String(row.edge_class) as EdgeClass,
    relationKind: String(row.relation_kind) as RelationKind,
    witnessGroup: Number(row.witness_group),
    createdVersion: Number(row.created_version),
  };
}

export function mapBranchRow(row: Record<string, unknown>): BranchRecord {
  return {
    branchId: String(row.branch_id),
    characterId: String(row.character_id),
    partitionId: String(row.partition_id),
    threadId: String(row.thread_id),
    parentBranchId: row.parent_branch_id === null ? null : String(row.parent_branch_id),
    forkStoryTurn: row.fork_story_turn === null ? null : Number(row.fork_story_turn),
    hidden: Number(row.hidden) === 1,
    createdAt: String(row.created_at),
  };
}

export function readCurrentVersionBeforeTx(db: DatabaseSync, txVersion: number): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(evidence_version), 0) AS v FROM commits WHERE evidence_version < ?')
    .get(txVersion);
  return Number(row?.v ?? 0);
}

export function ensureBranchRecord(
  db: DatabaseSync,
  branchId: string,
  parentBranchId: string | null | undefined,
  forkStoryTurn: number | null | undefined,
  nowIso: string,
): string | null {
  const existing = db
    .prepare('SELECT branch_id, parent_branch_id, fork_story_turn, hidden FROM branches WHERE branch_id = ?')
    .get(branchId);

  if (existing?.hidden === 1) return 'Branch is hidden.';
  const { characterId, partitionId, threadId } = parseBranchId(branchId);
  const resolvedParent = parentBranchId === undefined ? existing?.parent_branch_id ?? null : parentBranchId;
  if (resolvedParent !== null && typeof resolvedParent !== 'string') return 'Invalid parent branch.';
  if (resolvedParent === null && forkStoryTurn != null) return 'forkStoryTurn requires a parent branch.';
  const resolvedFork = resolvedParent === null
    ? null
    : forkStoryTurn ?? Number(existing?.fork_story_turn ?? 0);

  if (existing && existing.parent_branch_id === resolvedParent && existing.fork_story_turn === resolvedFork) return null;
  if (existing && (existing.parent_branch_id !== null ||
      db.prepare('SELECT 1 FROM experiences WHERE branch_id = ? LIMIT 1').get(branchId) ||
      db.prepare('SELECT 1 FROM branches WHERE parent_branch_id = ? LIMIT 1').get(branchId))) {
    return 'Existing branch lineage cannot be changed.';
  }

  if (resolvedParent !== null) {
    const parentRow = db
      .prepare('SELECT character_id, partition_id, fork_story_turn, hidden FROM branches WHERE branch_id = ?')
      .get(resolvedParent);
    if (resolvedParent === branchId || !parentRow || parentRow.hidden === 1 ||
        parentRow.character_id !== characterId || parentRow.partition_id !== partitionId) {
      return 'Parent branch does not exist, is hidden, or belongs to a different scope.';
    }
    const parentFork = parentRow.fork_story_turn === null ? 0 : Number(parentRow.fork_story_turn);
    if (!isStoryTurn(resolvedFork) || resolvedFork < parentFork) return 'Invalid forkStoryTurn relative to parent branch.';
  }

  if (existing) {
    db.prepare('UPDATE branches SET parent_branch_id = ?, fork_story_turn = ? WHERE branch_id = ?')
      .run(resolvedParent, resolvedFork, branchId);
  } else {
    db.prepare(
      'INSERT INTO branches ' +
        '(branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    ).run(branchId, characterId, partitionId, threadId, resolvedParent, resolvedFork, nowIso);
  }
  return null;
}

export function bumpScopeVersion(db: DatabaseSync, scopeKey: string, txVersion: number): void {
  db.prepare(
    'INSERT INTO scope_versions (scope_key, version, updated_version) VALUES (?, 1, ?) ' +
      'ON CONFLICT(scope_key) DO UPDATE SET version = scope_versions.version + 1, updated_version = excluded.updated_version ' +
      'WHERE scope_versions.updated_version <> excluded.updated_version',
  ).run(scopeKey, txVersion);
}

export function writeBranchSync(db: DatabaseSync, branchId: string, head: HostHead, version: number): void {
  const currentInstance = db.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get();
  if (currentInstance?.value !== head.storeInstanceId) {
    throw persistenceError('STORE_INSTANCE_MISMATCH', 'The ledger instance changed before the memory transaction.');
  }
  db.prepare(
    'INSERT INTO branch_sync ' +
      '(branch_id, synced_generation, synced_revision_seq, synced_revision_token, last_auth_epoch, updated_version) ' +
      'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(branch_id) DO UPDATE SET ' +
      'synced_generation = excluded.synced_generation, synced_revision_seq = excluded.synced_revision_seq, ' +
      'synced_revision_token = excluded.synced_revision_token, last_auth_epoch = excluded.last_auth_epoch, ' +
      'updated_version = excluded.updated_version',
  ).run(branchId, head.generation, head.revisionSeq, head.revisionToken, head.authEpoch, version);
}

function sortObjectKeys(_key: string, value: unknown): unknown {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError('Request numbers must be finite.');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function hashProposalRequest(branchId: string, input: ProposeInput): string {
  const requestPayload = {
    branchId,
    subject: input.subject,
    anchorText: input.anchorText,
    proposals: input.proposals,
    capacityK: input.capacityK,
    expectedEvidenceVersion: input.expectedEvidenceVersion,
    anchorId: input.anchorId,
    sourceMessage: input.sourceMessage,
    originKind: input.originKind,
    hostGeneration: input.hostGeneration ?? null,
    hostMid: input.hostMid ?? null,
    hostPosition: input.hostPosition ?? null,
    occurredAt: input.occurredAt,
    knownAtUser: input.knownAtUser,
    knownAtCat: input.knownAtCat,
    longTermScope: input.longTermScope ?? null,
    realTimeMs: input.realTimeMs,
    parentBranchId: input.parentBranchId,
    forkStoryTurn: input.forkStoryTurn,
    additionalEdges: input.additionalEdges,
  };
  return sha256Hex(JSON.stringify(requestPayload, sortObjectKeys));
}

export function assertPreconditionsAndCheckReceipt(
  db: DatabaseSync,
  input: ProposeInput,
  currentVersion: number,
  currentAuthEpoch: number,
  inputSha256: string,
): void {
  if (input.authorized === false) {
    throw new TxAbortOutcome({
      accepted: false,
      code: 'AUTH_REVOKED',
      reason: 'Caller authorization is revoked.',
      evidenceVersion: currentVersion,
    } satisfies ProposeResult);
  }

  const existingReceipt = db
    .prepare(
      'SELECT input_sha256, auth_epoch, evidence_version, result_json ' +
        'FROM receipts WHERE source = ? AND request_id = ?',
    )
    .get(input.source, input.requestId);

  if (existingReceipt) {
    if (Number(existingReceipt.auth_epoch) !== currentAuthEpoch) {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'AUTH_REVOKED',
        reason: 'Authorization has changed since the original receipt.',
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
    if (String(existingReceipt.input_sha256) !== inputSha256) {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'ID_CONFLICT',
        reason: `Request ID "${input.requestId}" already committed with different input content.`,
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }

    const stored = JSON.parse(String(existingReceipt.result_json)) as Extract<
      ProposeResult,
      { accepted: true }
    >;
    throw new TxAbortOutcome({
      ...stored,
      affectedSummary: stored.affectedSummary ?? stored.experienceIds.map((id) => {
        const exp = stored.experiences.find((item) => item.id === id);
        const target = stored.edges.find((edge) => edge.fromExpId === id && edge.edgeClass === 'effect');
        const status = exp?.eventType === 'correction' ? 'corrected' : exp?.targetStatus ?? (exp ? 'active' : 'unknown');
        const experienceId = target?.toExpId ?? id;
        const item = db.prepare('SELECT memory_id FROM memory_item_experiences WHERE exp_id = ?').get(experienceId);
        return {
          ...summarizeAffectedExperience(experienceId, status, id, exp?.quote ?? ''),
          ...(item ? { memoryId: String(item.memory_id) } : {}),
        };
      }),
      replay: true,
    } satisfies ProposeResult);
  }

  if (
    input.expectedEvidenceVersion !== undefined &&
    input.expectedEvidenceVersion !== currentVersion
  ) {
    throw new TxAbortOutcome({
      accepted: false,
      code: 'VERSION_CONFLICT',
      reason: `Expected evidenceVersion ${input.expectedEvidenceVersion}, current is ${currentVersion}.`,
      evidenceVersion: currentVersion,
      currentEvidenceVersion: currentVersion,
    } satisfies ProposeResult);
  }
}
