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
  findReusableAnchorVariant,
  insertExperienceRow,
  insertProposalEdges,
  loadActiveStateForBranch,
  resolveOrCreateAnchor,
  verifyProposalBatch,
} from './anchor.ts';
import { createCapacityTransaction, memoryForExperience } from './core-capacity.ts';
import { insertProposalEmotions } from './emotions.ts';
import {
  assertPreconditionsAndCheckReceipt,
  bumpScopeVersion,
  ensureBranchRecord,
  hashProposalRequest,
  readCurrentVersionBeforeTx,
  summarizeAffectedExperience,
  TxAbortOutcome,
  writeBranchSync,
} from './receipts.ts';
import { initializeRetentionState, releaseRetentionProtection } from './retention.ts';
import type {
  Experience,
  AffectedMemorySummary,
  ExperienceEdge,
  ProposeInput,
  ProposeResult,
  RecallUserCardFact,
  VerifiedProposal,
} from './types.ts';
import { buildBranchLineageLimits, filterVisibleExperiences, projectVisibleExperienceStates, resolveEffectiveStates } from './verify.ts';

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
  capacity: ReturnType<typeof createCapacityTransaction>,
): {
  createdExperiences: Experience[];
  createdEdges: ExperienceEdge[];
  experienceIds: string[];
  projectedFactKeys: string[];
  results: { id: string; proposal: VerifiedProposal; capacity: Partial<AffectedMemorySummary> }[];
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
  const results: ReturnType<typeof persistVerifiedProposals>['results'] = [];

  for (let proposalIndex = 0; proposalIndex < proposals.length; proposalIndex++) {
    const proposal = proposals[proposalIndex];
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
      results.push({ id: prior.id, proposal, capacity: {} });
      continue;
    }

    const variant = findReusableAnchorVariant(
      anchorExp.id,
      newExp,
      [...state.experiences, ...createdExperiences],
      [...state.edges, ...createdEdges],
      proposal,
      input.additionalEdges,
      currentAuthEpoch,
    );
    if (variant.kind === 'ambiguous') {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'AMBIGUOUS_PROPOSAL',
        reason: 'Multiple matching candidates exist under the same original; specify targetId or a more complete verbatim quote.',
        proposalIndex,
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
    if (variant.kind === 'unique') {
      experienceIds.push(variant.experience.id);
      results.push({ id: variant.experience.id, proposal, capacity: {} });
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

    if (targetExp?.branchId === branchId && targetExp.eventType === 'commitment' && proposal.targetId !== null &&
        ['fulfill', 'cancel', 'correct', 'revise_commitment'].includes(proposal.action)) {
      releaseRetentionProtection(db, proposal.targetId, txVersion);
    }

    for (const key of projectUserCardFacts(db, branchId, newExp, proposal)) {
      projectedFactKeys.add(key);
    }
    results.push({ id: newExp.id, proposal, capacity: capacity.apply(newExp, proposal, targetExp, currentVersion) });
  }

  return {
    createdExperiences,
    createdEdges,
    experienceIds,
    projectedFactKeys: Array.from(projectedFactKeys),
    results,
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
  state: BranchLedgerState,
): Extract<ProposeResult, { accepted: true }> {
  bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
  writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);
  if (persisted.projectedFactKeys.length > 0) {
    bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
  }

  const generations = new Map(tx.db.prepare('SELECT branch_id, synced_generation FROM branch_sync').all()
    .map((row) => [String(row.branch_id), Number(row.synced_generation)]));
  const visible = filterVisibleExperiences(
    [...state.experiences, ...persisted.createdExperiences],
    buildBranchLineageLimits(state.branches, branchId),
    input.subject,
    generations,
  );
  const edges = [...state.edges, ...persisted.createdEdges];
  const { states } = projectVisibleExperienceStates(visible, edges);
  const visibleById = new Map(visible.filter((exp) => states.has(exp.id)).map((exp) => [exp.id, exp]));
  const affectedSummary = persisted.results.map(({ id, proposal, capacity }) => {
    const experienceId = proposal.action === 'link' ? id : (proposal.targetId ?? id);
    const item = memoryForExperience(tx.db, experienceId);
    const rootState = states.get(item?.rootExpId ?? experienceId);
    const revised = rootState?.status === 'superseded' ? rootState.sourceExpIds
      .map((expId) => visibleById.get(expId))
      .filter((exp): exp is Experience => exp?.eventType === 'commitment' && states.get(exp.id)?.status !== 'superseded')
      .sort((a, b) => b.occurredAt - a.occurredAt || b.createdVersion - a.createdVersion)[0] : undefined;
    const effective = revised ? states.get(revised.id) : rootState;
    const latestId = effective?.latestVersionExpId ?? id;
    const status = effective?.status;
    const correction = status === 'corrected'
      ? tx.db.prepare('SELECT correction_kind FROM memory_item_experiences WHERE exp_id = ?').get(latestId)
      : undefined;
    const summary = summarizeAffectedExperience(experienceId, status ?? 'unknown', latestId,
      visibleById.get(latestId)?.quote ?? '', correction?.correction_kind === 'never_agreed' ? 'never_agreed'
        : correction?.correction_kind === 'fact' ? 'fact' : undefined);
    return {
      ...summary,
      ...(item ? { memoryId: item.memoryId, coreStatus: item.coreStatus } : {}),
      ...capacity,
      ...(item?.pinned && item.coreStatus === 'protected_core' &&
        (proposal.memory?.pin === true || proposal.memory?.importanceTier === 'pinned')
        ? { explanation: summary.explanation + '。已固定在核心记忆中。' } : {}),
      ...(capacity.capacityStatus ? {
        explanation: `${summary.explanation}。已记录到历史库，因核心名额已满且全受保护尚未入核。`,
      } : {}),
    };
  });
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
    affectedSummary,
    ...(input.capacityK === undefined ? {} : { capacityK: input.capacityK }),
    ...(affectedSummary.some((summary) => summary.capacityStatus === 'full_all_protected')
      ? { capacityStatus: 'full_all_protected' as const } : {}),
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
        if (input.capacityK !== undefined &&
            (input.subject !== 'user' || !Number.isSafeInteger(input.capacityK) || input.capacityK < 1)) {
          throw new TxAbortOutcome({
            accepted: false, code: 'INVALID_INPUT', reason: 'capacityK must be a positive safe integer set by the user.',
            evidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }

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
        const capacity = createCapacityTransaction(tx.db, tx.evidenceVersion, Date.parse(nowIso));
        if (input.capacityK !== undefined) capacity.configure(input.capacityK, currentVersion);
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
          capacity,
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
          state,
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
