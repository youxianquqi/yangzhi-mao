import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../persistence/atomic-json.ts';
import { formatBranchId } from '../persistence/facade.ts';
import {
  persistenceError,
  type HostHead,
  type MemoryWriteTx,
  type PersistenceFacade,
} from '../persistence/types.ts';
import {
  type BranchLedgerState,
  buildProposedExperience,
  canReusePriorExperience,
  insertExperienceRow,
  insertProposalEdges,
  loadActiveStateForBranch,
  resolveOrCreateAnchor,
  verifyProposalBatch,
} from './anchor.ts';
import { insertProposalEmotions } from './emotions.ts';
import {
  assertPreconditionsAndCheckReceipt,
  bumpScopeVersion,
  ensureBranchRecord,
  hashProposalRequest,
  readCurrentVersionBeforeTx,
  TxAbortOutcome,
  writeBranchSync,
} from './receipts.ts';
import { initializeRetentionState, releaseRetentionProtection } from './retention.ts';
import type {
  Experience,
  ExperienceEdge,
  ProposeInput,
  ProposeResult,
  RecallUserCardFact,
  VerifiedProposal,
} from './types.ts';
import { buildBranchLineageLimits, resolveEffectiveStates } from './verify.ts';

export { applyMemoryMutation, applyMemoryReset } from './mutations.ts';
export { recordTokenCalibrationTx } from './calibration.ts';
export { applyRetentionReinforcement } from './retention.ts';
export { mapBranchRow, mapEdgeRow, mapExperienceRow } from './receipts.ts';

// ============================================================================
// User Card Facts Read & Synchronous Projection
// ============================================================================

export function loadVisibleUserCardFacts(
  db: DatabaseSync,
  limits: ReturnType<typeof buildBranchLineageLimits>,
  states: ReturnType<typeof resolveEffectiveStates>,
): RecallUserCardFact[] {
  const branchIds = [...limits.keys()];
  if (branchIds.length === 0) return [];
  const placeholders = branchIds.map(() => '?').join(', ');
  const lineageRank = new Map(branchIds.map((id, i) => [id, i]));
  const rows = db
    .prepare(
      'SELECT branch_id, fact_key, value_json, source_exp_id, occurred_at FROM user_card_facts ' +
        `WHERE branch_id IN (${placeholders}) AND invalidated = 0 ORDER BY occurred_at ASC, rowid ASC`,
    )
    .all(...branchIds);
  rows.sort((a, b) => lineageRank.get(String(b.branch_id))! - lineageRank.get(String(a.branch_id))!);
  const map = new Map<string, RecallUserCardFact>();
  for (const row of rows) {
    const limit = limits.get(String(row.branch_id))!;
    const occurredAt = Number(row.occurred_at);
    const sourceExpId = String(row.source_exp_id);
    if (occurredAt < limit.from || occurredAt > limit.to || states.get(sourceExpId)?.status !== 'active') continue;
    const factKey = String(row.fact_key);
    let value: unknown;
    try {
      value = JSON.parse(String(row.value_json));
    } catch (cause) {
      throw persistenceError(
        'STORAGE_ERROR',
        `Corrupted JSON in user_card_facts.value_json for factKey "${factKey}".`,
        cause,
      );
    }
    if (value === null) map.delete(factKey);
    else map.set(factKey, { factKey, value, sourceExpId, occurredAt });
  }
  return [...map.values()];
}

function projectUserCardFacts(
  db: DatabaseSync,
  branchId: string,
  exp: Experience,
  proposal: VerifiedProposal,
): string[] {
  if (exp.subject !== 'user' || !proposal.userCardFacts?.length) return [];

  const stmt = db.prepare(
    'INSERT INTO user_card_facts (id, branch_id, fact_key, value_json, source_exp_id, occurred_at, invalidated) ' +
      'VALUES (?, ?, ?, ?, ?, ?, 0)',
  );
  const keys: string[] = [];
  for (let i = 0; i < proposal.userCardFacts.length; i++) {
    const { factKey, value } = proposal.userCardFacts[i];
    const factId = `card:${sha256Hex(`${branchId}\0${exp.id}\0${factKey}\0${i}`)}`;
    stmt.run(factId, branchId, factKey, JSON.stringify(value), exp.id, exp.occurredAt);
    keys.push(factKey);
  }
  return keys;
}

// ============================================================================
// Proposal Commit Orchestration
// ============================================================================

function persistVerifiedProposals(
  db: DatabaseSync,
  branchId: string,
  input: ProposeInput,
  head: HostHead,
  anchorExp: Experience,
  isNewAnchor: boolean,
  proposals: readonly VerifiedProposal[],
  state: BranchLedgerState,
  txVersion: number,
  currentAuthEpoch: number,
  currentVersion: number,
  realTimeMs: number,
): {
  createdExperiences: Experience[];
  createdEdges: ExperienceEdge[];
  experienceIds: string[];
  projectedFactKeys: string[];
} {
  const createdExperiences: Experience[] = [];
  const createdEdges: ExperienceEdge[] = [];
  if (isNewAnchor) {
    insertExperienceRow(db, anchorExp);
    initializeRetentionState(db, anchorExp, txVersion);
    createdExperiences.push(anchorExp);
  }

  const visibleMap = new Map(state.experiences.map((e) => [e.id, e]));
  const projectedFactKeys = new Set<string>();
  const experienceIds: string[] = [];

  for (const proposal of proposals) {
    const targetExp = proposal.targetId ? visibleMap.get(proposal.targetId) : undefined;
    const newExp = buildProposedExperience(
      branchId,
      input,
      head,
      anchorExp,
      proposal,
      targetExp,
      txVersion,
      currentAuthEpoch,
      realTimeMs,
    );

    const prior = visibleMap.get(newExp.id);
    if (prior) {
      if (!canReusePriorExperience(prior, newExp, state.edges, proposal, input.additionalEdges, currentAuthEpoch)) {
        throw new TxAbortOutcome({
          accepted: false,
          code: 'ID_CONFLICT',
          reason: 'This original already has an incompatible derived experience.',
          evidenceVersion: currentVersion,
        } satisfies ProposeResult);
      }
      experienceIds.push(prior.id);
      continue;
    }

    if (db.prepare('SELECT 1 FROM experiences WHERE id = ?').get(newExp.id)) {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'ID_CONFLICT',
        reason: 'This derived experience was retired and cannot be republished.',
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }

    insertExperienceRow(db, newExp);
    const hasCardFacts = newExp.subject === 'user' && (proposal.userCardFacts?.length ?? 0) > 0;
    initializeRetentionState(db, newExp, txVersion, hasCardFacts);
    createdExperiences.push(newExp);
    experienceIds.push(newExp.id);
    createdEdges.push(
      ...insertProposalEdges(db, newExp.id, anchorExp.id, proposal, input.additionalEdges, txVersion),
    );
    insertProposalEmotions(db, branchId, newExp, proposal, txVersion);

    if ((proposal.action === 'fulfill' || proposal.action === 'cancel') && proposal.targetId !== null) {
      releaseRetentionProtection(db, proposal.targetId, txVersion);
    }

    for (const key of projectUserCardFacts(db, branchId, newExp, proposal)) {
      projectedFactKeys.add(key);
    }
  }

  return {
    createdExperiences,
    createdEdges,
    experienceIds,
    projectedFactKeys: Array.from(projectedFactKeys),
  };
}

function finalizeProposalCommit(
  tx: MemoryWriteTx,
  branchId: string,
  input: ProposeInput,
  head: HostHead,
  anchorId: string,
  inputSha256: string,
  currentAuthEpoch: number,
  nowIso: string,
  persisted: ReturnType<typeof persistVerifiedProposals>,
): Extract<ProposeResult, { accepted: true }> {
  bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
  writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);
  if (persisted.projectedFactKeys.length > 0) {
    bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
  }

  const acceptedResult: Extract<ProposeResult, { accepted: true }> = {
    accepted: true,
    replay: false,
    evidenceVersion: tx.evidenceVersion,
    branchId,
    anchorId,
    experienceIds: persisted.experienceIds,
    experiences: persisted.createdExperiences,
    edges: persisted.createdEdges,
    projectedFactKeys: persisted.projectedFactKeys,
  };

  tx.db
    .prepare(
      'INSERT INTO receipts (source, request_id, branch_id, input_sha256, auth_epoch, evidence_version, result_json, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      input.source,
      input.requestId,
      branchId,
      inputSha256,
      currentAuthEpoch,
      tx.evidenceVersion,
      JSON.stringify(acceptedResult),
      nowIso,
    );

  return acceptedResult;
}

export async function commitProposals(
  facade: PersistenceFacade,
  input: ProposeInput,
  head: HostHead,
): Promise<ProposeResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const currentAuthEpoch = head.authEpoch;
  let inputSha256: string;
  try {
    inputSha256 = hashProposalRequest(branchId, input);
  } catch {
    return {
      accepted: false,
      code: 'INVALID_INPUT',
      reason: 'Request contents must be JSON serializable.',
      evidenceVersion: await facade.memory.readEvidenceVersion(),
    };
  }
  const nowIso = new Date().toISOString();

  try {
    const result = await facade.memory.commitLedgerTx(
      (tx) => {
        input.signal?.throwIfAborted();
        const currentVersion = readCurrentVersionBeforeTx(tx.db, tx.evidenceVersion);
        assertPreconditionsAndCheckReceipt(tx.db, input, currentVersion, currentAuthEpoch, inputSha256);

        const branchError = ensureBranchRecord(
          tx.db,
          branchId,
          input.parentBranchId,
          input.forkStoryTurn,
          nowIso,
        );
        if (branchError) {
          throw new TxAbortOutcome({
            accepted: false,
            code: 'SCOPE_VIOLATION',
            reason: branchError,
            evidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }

        const state = loadActiveStateForBranch(tx.db, branchId);
        const { anchorExp, isNewAnchor, realTimeMs } = resolveOrCreateAnchor(
          tx.db,
          branchId,
          input,
          head,
          tx.evidenceVersion,
          currentVersion,
          currentAuthEpoch,
        );
        const proposals = verifyProposalBatch(input, branchId, anchorExp, state, currentVersion);
        const persisted = persistVerifiedProposals(
          tx.db,
          branchId,
          input,
          head,
          anchorExp,
          isNewAnchor,
          proposals,
          state,
          tx.evidenceVersion,
          currentAuthEpoch,
          currentVersion,
          realTimeMs,
        );
        const acceptedResult = finalizeProposalCommit(
          tx,
          branchId,
          input,
          head,
          anchorExp.id,
          inputSha256,
          currentAuthEpoch,
          nowIso,
          persisted,
        );

        input.signal?.throwIfAborted();
        return acceptedResult;
      },
      {
        source: input.source,
        branchId,
        opKind: 'propose',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as ProposeResult;
    }
    throw err;
  }
}
