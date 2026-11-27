import type { DatabaseSync } from 'node:sqlite';
import { formatBranchId } from '../persistence/facade.ts';
import type { PersistenceFacade } from '../persistence/types.ts';
import {
  bumpScopeVersion,
  ensureBranchRecord,
  readCurrentVersionBeforeTx,
  TxAbortOutcome,
} from './receipts.ts';
import type {
  Experience,
  ReinforceMemoryInput,
  ReinforceMemoryResult,
  RetentionStateRecord,
} from './types.ts';
import { isStoryTurn } from './verify.ts';

const TURN_DECAY_TAU = 32;
const WALL_DECAY_DAYS_TAU = 14;
const MS_PER_DAY = 86_400_000;
const PROTECTED_ACTIVATION_FLOOR = 0.85;
const MIN_ACTIVATION = 0.05;
const MAX_ACTIVATION = 5.0;
const DEFAULT_REINFORCE_BOOST = 0.5;

export type ProtectionReason =
  | 'active_commitment'
  | 'user_card_fact'
  | 'character_independent';

function resolveNonCommitmentProtection(
  subject: string,
  longTermScope: string,
  hasUserCardFacts: boolean,
): { protectedFlag: number; reason: ProtectionReason | null } {
  if (subject === 'user' && hasUserCardFacts) {
    return { protectedFlag: 1, reason: 'user_card_fact' };
  }
  if (longTermScope === 'character_independent') {
    return { protectedFlag: 1, reason: 'character_independent' };
  }
  return { protectedFlag: 0, reason: null };
}

function resolveInitialProtection(
  exp: Experience,
  hasUserCardFacts: boolean,
): { protectedFlag: number; reason: ProtectionReason | null } {
  if (exp.eventType === 'commitment' && exp.targetStatus === 'active') {
    return { protectedFlag: 1, reason: 'active_commitment' };
  }
  return resolveNonCommitmentProtection(exp.subject, exp.longTermScope, hasUserCardFacts);
}

/**
 * Initializes a retention_state row for a newly persisted experience.
 */
export function initializeRetentionState(
  db: DatabaseSync,
  exp: Experience,
  txVersion: number,
  hasUserCardFacts = false,
): void {
  const { protectedFlag, reason } = resolveInitialProtection(exp, hasUserCardFacts);
  db.prepare(
    'INSERT OR IGNORE INTO retention_state ' +
      '(exp_id, branch_id, activation, protected, protection_reason, last_reinforced_at, updated_version) ' +
      'VALUES (?, ?, 1.0, ?, ?, ?, ?)',
  ).run(exp.id, exp.branchId, protectedFlag, reason, exp.realTimeMs, txVersion);
}

/**
 * Releases commitment protection after fulfill/cancel unless another retention condition still holds.
 */
export function releaseRetentionProtection(
  db: DatabaseSync,
  expId: string,
  txVersion: number,
): void {
  const expRow = db
    .prepare('SELECT subject, long_term_scope FROM experiences WHERE id = ? AND invalidated = 0')
    .get(expId);

  let protectedFlag = 0;
  let reason: ProtectionReason | null = null;
  if (expRow) {
    const subject = String(expRow.subject);
    const hasActiveCardFact =
      subject === 'user' &&
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM user_card_facts WHERE source_exp_id = ? AND invalidated = 0 AND value_json <> 'null' LIMIT 1",
          )
          .get(expId),
      );
    ({ protectedFlag, reason } = resolveNonCommitmentProtection(
      subject,
      String(expRow.long_term_scope),
      hasActiveCardFact,
    ));
  }

  db.prepare(
    'UPDATE retention_state SET protected = ?, protection_reason = ?, updated_version = ? ' +
      'WHERE exp_id = ?',
  ).run(protectedFlag, reason, txVersion, expId);
}

/**
 * Loads retention_state rows for active experiences across the visible lineage.
 */
export function loadVisibleRetentionStates(
  db: DatabaseSync,
  branchIds: readonly string[],
): Map<string, RetentionStateRecord> {
  if (branchIds.length === 0) return new Map();
  const placeholders = branchIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      'SELECT r.exp_id, r.branch_id, r.activation, r.protected, r.protection_reason, ' +
        'r.last_reinforced_at, r.updated_version ' +
        'FROM retention_state r ' +
        'JOIN experiences e ON e.id = r.exp_id ' +
        `WHERE r.branch_id IN (${placeholders}) AND e.invalidated = 0`,
    )
    .all(...branchIds);

  return mapRetentionStates(rows);
}

export function loadRetentionStatesForExperiences(
  db: DatabaseSync, branchIds: readonly string[], ids: readonly string[],
): Map<string, RetentionStateRecord> {
  if (!ids.length) return new Map();
  return mapRetentionStates(db.prepare(`
    SELECT r.* FROM json_each(?) ids
    CROSS JOIN retention_state r ON r.exp_id = ids.value
    CROSS JOIN experiences e ON e.id = r.exp_id
    WHERE e.invalidated = 0 AND r.branch_id IN (${branchIds.map(() => '?').join(', ')})
  `).all(JSON.stringify(ids), ...branchIds));
}

function mapRetentionStates(rows: Record<string, unknown>[]): Map<string, RetentionStateRecord> {
  const result = new Map<string, RetentionStateRecord>();
  for (const row of rows) {
    const record: RetentionStateRecord = {
      expId: String(row.exp_id),
      branchId: String(row.branch_id),
      activation: Number(row.activation),
      protected: Number(row.protected) === 1,
      protectionReason: row.protection_reason === null ? null : String(row.protection_reason),
      lastReinforcedAt: Number(row.last_reinforced_at),
      updatedVersion: Number(row.updated_version),
    };
    result.set(record.expId, record);
  }
  return result;
}

/**
 * Purely computes time- and turn-decayed activation for ranking without mutating storage.
 */
export function computeEffectiveActivation(
  exp: Experience,
  retention: RetentionStateRecord | undefined,
  referenceTurn: number,
  nowMs: number,
): number {
  const baseActivation = retention?.activation ?? 1.0;
  const lastReinforcedAt = retention?.lastReinforcedAt ?? exp.realTimeMs;
  const turnDelta = Math.max(0, referenceTurn - exp.occurredAt);
  const daysElapsed = Math.max(0, nowMs - lastReinforcedAt) / MS_PER_DAY;
  const decayed = baseActivation *
    Math.exp(-turnDelta / TURN_DECAY_TAU) *
    Math.exp(-daysElapsed / WALL_DECAY_DAYS_TAU);

  if (retention?.protected) {
    return Math.max(decayed, baseActivation * PROTECTED_ACTIVATION_FLOOR);
  }
  return decayed;
}

/**
 * Reinforces activation (and optionally protection) of active experiences in a fenced write tx.
 */
export async function applyRetentionReinforcement(
  facade: PersistenceFacade,
  input: ReinforceMemoryInput,
): Promise<ReinforceMemoryResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const source = input.source ?? 'desktop';
  const boost = input.boost ?? DEFAULT_REINFORCE_BOOST;
  const realTimeMs = input.realTimeMs ?? Date.now();
  const nowIso = new Date().toISOString();

  if (
    !Array.isArray(input.expIds) ||
    input.expIds.length === 0 ||
    input.expIds.some((id) => typeof id !== 'string' || id.trim().length === 0) ||
    typeof boost !== 'number' ||
    !Number.isFinite(boost) ||
    boost <= 0 ||
    boost > MAX_ACTIVATION ||
    !isStoryTurn(realTimeMs)
  ) {
    const currentVersion = await facade.memory.readEvidenceVersion();
    return {
      applied: false,
      code: 'INVALID_INPUT',
      reason: 'reinforce requires non-empty expIds, finite boost in (0, 5], and valid realTimeMs.',
      evidenceVersion: currentVersion,
      currentEvidenceVersion: currentVersion,
    };
  }

  const uniqueExpIds = Array.from(new Set(input.expIds));

  try {
    const result = await facade.memory.commitLedgerTx(
      (tx) => {
        const currentVersion = readCurrentVersionBeforeTx(tx.db, tx.evidenceVersion);
        if (
          input.expectedEvidenceVersion !== undefined &&
          input.expectedEvidenceVersion !== currentVersion
        ) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'VERSION_CONFLICT',
            reason: `Expected evidenceVersion ${input.expectedEvidenceVersion}, current is ${currentVersion}.`,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ReinforceMemoryResult);
        }

        const branchError = ensureBranchRecord(tx.db, branchId, undefined, undefined, nowIso);
        if (branchError) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'INVALID_INPUT',
            reason: branchError,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ReinforceMemoryResult);
        }

        const getExp = tx.db.prepare(
          'SELECT id, branch_id, event_type, target_status, long_term_scope, real_time_ms ' +
            'FROM experiences WHERE id = ? AND branch_id = ? AND invalidated = 0',
        );
        const getRet = tx.db.prepare(
          'SELECT activation, protected, protection_reason, last_reinforced_at FROM retention_state WHERE exp_id = ?',
        );
        const upsertRet = tx.db.prepare(
          'INSERT INTO retention_state ' +
            '(exp_id, branch_id, activation, protected, protection_reason, last_reinforced_at, updated_version) ' +
            'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(exp_id) DO UPDATE SET ' +
            'activation = excluded.activation, ' +
            'protected = excluded.protected, ' +
            'protection_reason = excluded.protection_reason, ' +
            'last_reinforced_at = excluded.last_reinforced_at, ' +
            'updated_version = excluded.updated_version',
        );

        const reinforcedIds: string[] = [];
        for (const expId of uniqueExpIds) {
          const expRow = getExp.get(expId, branchId);
          if (!expRow) {
            throw new TxAbortOutcome({
              applied: false,
              code: 'TARGET_NOT_FOUND',
              reason: `Active experience "${expId}" was not found in branch "${branchId}".`,
              evidenceVersion: currentVersion,
              currentEvidenceVersion: currentVersion,
            } satisfies ReinforceMemoryResult);
          }

          const existing = getRet.get(expId);
          const prevActivation = existing ? Number(existing.activation) : 1.0;
          const nextActivation = Math.min(MAX_ACTIVATION, Math.max(MIN_ACTIVATION, prevActivation + boost));
          const prevProtected = existing ? Number(existing.protected) : 0;
          const prevReason = existing && existing.protection_reason !== null
            ? String(existing.protection_reason)
            : null;
          const nextProtected = input.protected !== undefined ? Number(input.protected) : prevProtected;
          const nextReason = input.protected === false
            ? null
            : input.protectionReason !== undefined
              ? input.protectionReason
              : nextProtected === 1
                ? (prevReason ?? 'reinforced')
                : null;
          const prevTime = existing ? Number(existing.last_reinforced_at) : Number(expRow.real_time_ms);
          const nextTime = Math.max(prevTime, realTimeMs);

          upsertRet.run(
            expId,
            branchId,
            nextActivation,
            nextProtected,
            nextReason,
            nextTime,
            tx.evidenceVersion,
          );
          bumpScopeVersion(tx.db, `exp:${expId}`, tx.evidenceVersion);
          reinforcedIds.push(expId);
        }

        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);

        return {
          applied: true,
          branchId,
          evidenceVersion: tx.evidenceVersion,
          reinforcedIds,
        } satisfies ReinforceMemoryResult;
      },
      {
        source,
        branchId,
        opKind: 'maintenance',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as ReinforceMemoryResult;
    }
    throw err;
  }
}
