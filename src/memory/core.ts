import { formatBranchId, parseBranchId } from '../persistence/facade.ts';
import { PersistenceError, type HostHead, type PersistenceFacade } from '../persistence/types.ts';
import {
  applyMemoryMutation,
  applyMemoryReset,
  applyRetentionReinforcement,
  commitProposals,
  recordTokenCalibrationTx,
} from './ledger-ops.ts';
import { recallContext } from './recall.ts';
import type {
  MemoryCore,
  MutateMemoryInput,
  MutateMemoryResult,
  ProposeInput,
  ProposeResult,
  RecallQuery,
  RecallResult,
  RecordTokenCalibrationInput,
  ReinforceMemoryInput,
  ReinforceMemoryResult,
  ResetMemoryInput,
  ResetMemoryResult,
  TokenCalibrationRecord,
} from './types.ts';

export * from './types.ts';
export {
  verifyProposals,
  buildBranchLineageLimits,
  filterVisibleExperiences,
  resolveEffectiveStates,
  hasCompleteHardProof,
} from './verify.ts';
export {
  commitProposals,
  applyMemoryMutation,
  applyMemoryReset,
  applyRetentionReinforcement,
  recordTokenCalibrationTx,
} from './ledger-ops.ts';
export { computeEffectiveActivation } from './retention.ts';
export { loadVisibleEmotionSummary } from './emotions.ts';
export { readTokenCalibrationFactor } from './calibration.ts';
export { collectHardProofCascadeInvalidations } from '../persistence/invalidation.ts';
export {
  recallContext,
  renderRecallContext,
  estimateTokens,
  type RenderRecallContextInput,
} from './recall.ts';

function readProposalBranches(
  facade: PersistenceFacade,
  branchId: string,
  proposedParent: string | null | undefined,
): string[] | null {
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    const branch = snapshot.db.prepare('SELECT parent_branch_id, hidden FROM branches WHERE branch_id = ?');
    const root = branch.get(branchId);
    if (root?.hidden === 1) return null;
    const existingParent = root?.parent_branch_id ?? null;
    if (existingParent !== null && proposedParent !== undefined && existingParent !== proposedParent) return null;
    const branches = new Set([branchId]);
    let parent = existingParent ?? proposedParent ?? null;
    const scope = parseBranchId(branchId);
    while (parent !== null) {
      if (typeof parent !== 'string' || branches.has(parent)) return null;
      const parentScope = parseBranchId(parent);
      if (parentScope.characterId !== scope.characterId || parentScope.partitionId !== scope.partitionId ||
          formatBranchId(parentScope.characterId, parentScope.partitionId, parentScope.threadId) !== parent) return null;
      const row = branch.get(parent);
      if (!row || row.hidden === 1) return null;
      branches.add(parent);
      parent = row.parent_branch_id ?? null;
    }
    return [...branches];
  } catch (error) {
    if (error instanceof PersistenceError && error.code === 'INVALID_INPUT') return null;
    throw error;
  } finally {
    snapshot.close();
  }
}

function needsReconciliation(facade: PersistenceFacade, branchId: string, head: HostHead): boolean {
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    const sync = snapshot.readBranchSync();
    if (sync) {
      return sync.syncedGeneration !== head.generation ||
        sync.syncedRevisionSeq !== head.revisionSeq ||
        sync.syncedRevisionToken !== head.revisionToken ||
        sync.lastAuthEpoch !== head.authEpoch;
    }
    return head.generation > 1 || head.revisionSeq > 1 || Boolean(snapshot.db.prepare(
      'SELECT 1 FROM experiences WHERE branch_id = ? AND invalidated = 0 AND host_mid IS NOT NULL LIMIT 1',
    ).get(branchId));
  } finally {
    snapshot.close();
  }
}

export function createMemoryCore(facade: PersistenceFacade): MemoryCore {
  async function runThreadFenced<T>(threadIds: string[], fn: () => Promise<T>): Promise<T> {
    const missing = [...new Set(threadIds)].filter((id) => !facade.isThreadHeldInContext(id)).sort();
    return missing.length === 0 ? fn() : facade.withFence({ threads: missing }, fn);
  }

  async function propose(input: ProposeInput): Promise<ProposeResult> {
    const { signal } = input;
    const reject = async (code: 'AUTH_REVOKED' | 'SCOPE_VIOLATION' | 'TARGET_NOT_FOUND', reason: string): Promise<ProposeResult> => ({
      accepted: false,
      code,
      reason,
      evidenceVersion: await facade.memory.readEvidenceVersion(),
    });
    signal?.throwIfAborted();
    if (input.authorized === false) return reject('AUTH_REVOKED', 'Caller authorization is revoked.');
    const authorizedAt = await facade.readInstanceMeta();
    signal?.throwIfAborted();
    await facade.memory.readEvidenceVersion();
    signal?.throwIfAborted();

    const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
    const requiredBranches = readProposalBranches(facade, branchId, input.parentBranchId);
    if (!requiredBranches) return reject('SCOPE_VIOLATION', 'Branch or parent lineage is invalid or hidden.');

    return runThreadFenced(requiredBranches.map((id) => parseBranchId(id).threadId), async () => {
      signal?.throwIfAborted();
      const lockedBranches = readProposalBranches(facade, branchId, input.parentBranchId);
      if (!lockedBranches || lockedBranches.some((id) => !requiredBranches.includes(id))) {
        return reject('SCOPE_VIOLATION', 'Branch lineage changed before it could be locked.');
      }

      const head = await facade.chat.readHead(input.characterId, input.threadId, input.partitionId);
      signal?.throwIfAborted();
      // Reconcile ancestors first. All participating thread locks stay held through the write.
      for (const id of [...lockedBranches].reverse()) {
        const scope = parseBranchId(id);
        const branchHead = id === branchId ? head : await facade.chat.readHead(scope.characterId, scope.threadId, scope.partitionId);
        signal?.throwIfAborted();
        if (needsReconciliation(facade, id, branchHead)) {
          await facade.coordinator.reconcileBranch(id);
          signal?.throwIfAborted();
        }
      }

      if (input.hostMid != null) {
        const message = await facade.chat.readMessageByMid(branchId, head.generation, input.hostMid);
        signal?.throwIfAborted();
        if ((input.hostGeneration != null && input.hostGeneration !== head.generation) ||
            !message || !message.collectionEligible || message.role !== (input.subject === 'user' ? 'user' : 'assistant') ||
            !message.text.includes(input.anchorText)) {
          return reject('TARGET_NOT_FOUND', 'The host anchor is missing, ineligible, or no longer matches the proposal.');
        }
        if (input.hostPosition != null) {
          const snapshot = facade.memory.openReadSnapshot(branchId);
          try {
            const row = snapshot.db.prepare('SELECT ordinal FROM chat_message_index WHERE branch_id = ? AND generation = ? AND mid = ?')
              .get(branchId, head.generation, input.hostMid);
            if (row?.ordinal !== input.hostPosition) return reject('TARGET_NOT_FOUND', 'The host anchor ordinal does not match.');
          } finally {
            snapshot.close();
          }
        }
      }

      return facade.withFence({ auth: true }, async () => {
        signal?.throwIfAborted();
        const meta = await facade.readInstanceMeta();
        signal?.throwIfAborted();
        if (meta.storeInstanceId !== authorizedAt.storeInstanceId || meta.authEpoch !== authorizedAt.authEpoch ||
            meta.storeInstanceId !== head.storeInstanceId || meta.authEpoch !== head.authEpoch) {
          return reject('AUTH_REVOKED', 'Authorization changed before the proposal could be committed.');
        }
        return commitProposals(facade, input, head);
      });
    });
  }

  async function recall(query: RecallQuery): Promise<RecallResult> {
    return recallContext(facade, query);
  }

  async function mutate(input: MutateMemoryInput): Promise<MutateMemoryResult> {
    return runThreadFenced([input.threadId], async () => {
      const head = await facade.chat.readHead(input.characterId, input.threadId, input.partitionId);
      await facade.index.ensureBranchIndexed(formatBranchId(head.characterId, head.partitionId, head.threadId), head);
      return applyMemoryMutation(facade, input, head);
    });
  }

  async function reset(input: ResetMemoryInput): Promise<ResetMemoryResult> {
    return runThreadFenced([input.threadId], async () => {
      const head = await facade.chat.readHead(input.characterId, input.threadId, input.partitionId);
      await facade.index.ensureBranchIndexed(formatBranchId(head.characterId, head.partitionId, head.threadId), head);
      return applyMemoryReset(facade, input, head);
    });
  }

  async function reinforce(input: ReinforceMemoryInput): Promise<ReinforceMemoryResult> {
    if (input.skipFence) {
      return applyRetentionReinforcement(facade, input);
    }
    return runThreadFenced([input.threadId], () => applyRetentionReinforcement(facade, input));
  }

  async function recordTokenCalibration(
    input: RecordTokenCalibrationInput,
  ): Promise<TokenCalibrationRecord> {
    return recordTokenCalibrationTx(facade, input);
  }

  return {
    propose,
    recall,
    mutate,
    reset,
    reinforce,
    recordTokenCalibration,
  };
}
