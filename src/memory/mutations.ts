import type { DatabaseSync } from 'node:sqlite';
import { formatBranchId } from '../persistence/facade.ts';
import {
  applyExperienceInvalidations,
  collectHardProofCascadeInvalidations,
} from '../persistence/invalidation.ts';
import type { HostHead, PersistenceFacade } from '../persistence/types.ts';
import { insertExperienceRow } from './anchor.ts';
import { createCapacityTransaction } from './core-capacity.ts';
import {
  bumpScopeVersion,
  ensureBranchRecord,
  mapExperienceRow,
  readCurrentVersionBeforeTx,
  TxAbortOutcome,
  writeBranchSync,
} from './receipts.ts';
import { initializeRetentionState } from './retention.ts';
import type {
  Experience,
  InvalidationReason,
  LongTermScope,
  MutateMemoryInput,
  MutateMemoryResult,
  OriginKind,
  ResetMemoryInput,
  ResetMemoryResult,
  SubjectRole,
} from './types.ts';
import { isStoryTurn } from './verify.ts';

function collectRetiredHostSources(
  db: DatabaseSync,
  branchId: string,
  head: HostHead,
  invalidated: Map<string, InvalidationReason>,
): void {
  const retired = db.prepare(
    'SELECT e.id, e.host_generation, e.host_mid FROM experiences e ' +
      'LEFT JOIN branch_sync s ON s.branch_id = e.branch_id ' +
      'LEFT JOIN chat_message_index m ON m.branch_id = e.branch_id AND m.generation = ? AND m.mid = e.host_mid ' +
      'WHERE e.branch_id = ? AND e.invalidated = 0 AND (' +
      "(e.host_mid IS NOT NULL AND (e.host_generation IS NOT ? OR m.mid IS NULL)) OR " +
      "(e.host_mid IS NULL AND e.long_term_scope = 'branch' AND COALESCE(e.host_generation, s.synced_generation, 1) < ?))",
  ).all(head.generation, branchId, head.generation, head.generation);
  for (const row of retired) {
    const id = String(row.id);
    if (!invalidated.has(id)) {
      invalidated.set(id, row.host_mid === null || row.host_generation !== head.generation ? 'reset' : 'truncate');
    }
  }
}

function listPreservedIndependentIds(db: DatabaseSync, branchId: string): string[] {
  const rows = db
    .prepare(
      "SELECT id FROM experiences WHERE branch_id = ? AND invalidated = 0 AND origin_kind = 'mcp_independent'",
    )
    .all(branchId);
  return rows.map((row) => String(row.id));
}

export async function applyMemoryMutation(
  facade: PersistenceFacade,
  input: MutateMemoryInput,
  head: HostHead,
): Promise<MutateMemoryResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const source = input.source ?? 'desktop';
  const nowIso = new Date().toISOString();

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
          } satisfies MutateMemoryResult);
        }

        const branchError = ensureBranchRecord(tx.db, branchId, undefined, undefined, nowIso);
        if (branchError) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'INVALID_INPUT',
            reason: branchError,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies MutateMemoryResult);
        }

        const activeRows = tx.db
          .prepare(
            'SELECT id, origin_kind, host_generation, host_mid, host_position ' +
              'FROM experiences WHERE branch_id = ? AND invalidated = 0',
          )
          .all(branchId);

        const removedMidSet = new Set(input.removedMids ?? []);
        const directInvalidated = new Map<string, InvalidationReason>();
        const reason: InvalidationReason = input.kind;

        for (const row of activeRows) {
          const id = String(row.id);
          const originKind = String(row.origin_kind) as OriginKind;
          const hostMid = row.host_mid === null ? null : String(row.host_mid);
          const hostGen = row.host_generation === null ? null : Number(row.host_generation);
          const hostPos = row.host_position === null ? null : Number(row.host_position);

          // Independent MCP long-term facts are never invalidated directly by chat edit/truncate/regenerate.
          if (originKind === 'mcp_independent' && hostMid === null) {
            continue;
          }

          if (hostMid !== null && removedMidSet.has(hostMid)) {
            directInvalidated.set(id, reason);
            continue;
          }

          if (input.kind === 'edit' || input.kind === 'regenerate') {
            if (
              input.ordinal !== undefined &&
              hostPos === input.ordinal &&
              (input.hostGeneration === undefined || hostGen === input.hostGeneration)
            ) {
              directInvalidated.set(id, reason);
            }
          } else if (input.kind === 'truncate') {
            if (
              input.fromOrdinal !== undefined &&
              hostPos !== null &&
              hostPos >= input.fromOrdinal &&
              (input.hostGeneration === undefined || hostGen === input.hostGeneration)
            ) {
              directInvalidated.set(id, reason);
            }
          }
        }

        collectRetiredHostSources(tx.db, branchId, head, directInvalidated);
        const allInvalidated = collectHardProofCascadeInvalidations(tx.db, directInvalidated);
        const invalidatedExperienceIds = applyExperienceInvalidations(tx.db, tx.evidenceVersion, allInvalidated);

        let replacementExpId: string | undefined;
        if (input.replacement && input.replacement.collectionEligible) {
          const rep = input.replacement;
          const subject: SubjectRole = rep.role === 'user' ? 'user' : 'cat';
          replacementExpId = `${rep.mid}:${subject}`;
          const maxTurn = Number(
            tx.db
              .prepare('SELECT COALESCE(MAX(occurred_at), 0) AS max_turn FROM experiences WHERE branch_id = ?')
              .get(branchId)?.max_turn ?? 0,
          );
          const occurredAt = rep.occurredAt ?? maxTurn + 1;
          if (!isStoryTurn(occurredAt)) {
            throw new TxAbortOutcome({
              applied: false,
              code: 'INVALID_INPUT',
              reason: 'Replacement occurredAt must be a non-negative safe integer.',
              evidenceVersion: currentVersion,
              currentEvidenceVersion: currentVersion,
            } satisfies MutateMemoryResult);
          }
          const repExp: Experience = {
            id: replacementExpId,
            branchId,
            originKind: 'desktop_chat',
            sourceActor: source,
            subject,
            eventType: rep.role === 'user' ? 'user_utterance' : 'assistant_utterance',
            quote: rep.text,
            topic: null,
            targetStatus: null,
            hostGeneration: rep.hostGeneration,
            hostMid: rep.mid,
            hostPosition: rep.ordinal,
            occurredAt,
            knownAtUser: occurredAt,
            knownAtCat: occurredAt,
            realTimeMs: rep.createdAt ? Date.parse(rep.createdAt) || Date.now() : Date.now(),
            authEpoch: rep.authEpoch,
            longTermScope: 'branch',
            createdVersion: tx.evidenceVersion,
            invalidated: false,
            invalidatedVersion: null,
            invalidatedReason: null,
          };
          const priorRow = tx.db.prepare('SELECT * FROM experiences WHERE id = ?').get(repExp.id);
          if (!priorRow) {
            insertExperienceRow(tx.db, repExp);
            initializeRetentionState(tx.db, repExp, tx.evidenceVersion);
          } else {
            const prior = mapExperienceRow(priorRow);
            if (prior.invalidated || prior.branchId !== branchId || prior.hostGeneration !== rep.hostGeneration ||
                prior.hostMid !== rep.mid || prior.quote !== rep.text || prior.subject !== subject) {
              throw new TxAbortOutcome({
                applied: false,
                code: 'INVALID_INPUT',
                reason: 'Replacement already exists with incompatible or retired evidence.',
                evidenceVersion: currentVersion,
                currentEvidenceVersion: currentVersion,
              } satisfies MutateMemoryResult);
            }
          }
        }

        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
        bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
        writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);
        createCapacityTransaction(tx.db, tx.evidenceVersion, Date.parse(nowIso)).refresh();

        return {
          applied: true,
          branchId,
          evidenceVersion: tx.evidenceVersion,
          invalidatedExperienceIds,
          preservedIndependentIds: listPreservedIndependentIds(tx.db, branchId),
          ...(replacementExpId ? { replacementExpId } : {}),
        } satisfies MutateMemoryResult;
      },
      {
        source,
        branchId,
        opKind: 'mutate',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as MutateMemoryResult;
    }
    throw err;
  }
}

export async function applyMemoryReset(
  facade: PersistenceFacade,
  input: ResetMemoryInput,
  head: HostHead,
): Promise<ResetMemoryResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const source = input.source ?? 'desktop';
  const nowIso = new Date().toISOString();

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
          } satisfies ResetMemoryResult);
        }

        const branchError = ensureBranchRecord(tx.db, branchId, undefined, undefined, nowIso);
        if (branchError) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'INVALID_INPUT',
            reason: branchError,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ResetMemoryResult);
        }

        const activeRows = tx.db
          .prepare(
            'SELECT id, host_generation, host_mid, long_term_scope ' +
              'FROM experiences WHERE branch_id = ? AND invalidated = 0',
          )
          .all(branchId);

        const directInvalidated = new Map<string, InvalidationReason>();
        for (const row of activeRows) {
          const id = String(row.id);
          const scope = String(row.long_term_scope) as LongTermScope;
          const hostGen = row.host_generation === null ? null : Number(row.host_generation);

          if (scope === 'character_independent' && row.host_mid === null) {
            continue;
          }
          if (
            input.newGeneration !== undefined &&
            hostGen !== null &&
            hostGen >= input.newGeneration
          ) {
            continue;
          }
          directInvalidated.set(id, 'reset');
        }

        collectRetiredHostSources(tx.db, branchId, head, directInvalidated);
        const allInvalidated = collectHardProofCascadeInvalidations(tx.db, directInvalidated);
        const invalidatedExperienceIds = applyExperienceInvalidations(tx.db, tx.evidenceVersion, allInvalidated);

        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
        bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
        writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);
        createCapacityTransaction(tx.db, tx.evidenceVersion, Date.parse(nowIso)).refresh();

        return {
          applied: true,
          branchId,
          evidenceVersion: tx.evidenceVersion,
          invalidatedExperienceIds,
          preservedIndependentIds: listPreservedIndependentIds(tx.db, branchId),
        } satisfies ResetMemoryResult;
      },
      {
        source,
        branchId,
        opKind: 'mutate',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as ResetMemoryResult;
    }
    throw err;
  }
}
