import { formatBranchId } from '../persistence/facade.ts';
import { extractQuerySearchTerms } from '../persistence/search-tokens.ts';
import type { PersistenceFacade, StoredMessage } from '../persistence/types.ts';
import { persistenceError } from '../persistence/types.ts';
import { readTokenCalibrationFactor } from './calibration.ts';
import {
  assembleRoleCore,
  estimateTokens,
  finishRender,
  renderRecallContext,
  type RenderRecallContextInput,
} from './recall-render.ts';
import {
  computeMissingRequiredMemoryIds,
  loadSnapshotLedgerPage,
  loadVisibleLedgerState,
  selectHistoryRecall,
  selectSnapshotRecall,
  type RecallTiming,
} from './recall-select.ts';
import type {
  AssembledRoleCore,
  RecallChatHit,
  RecallEmotionBucket,
  RecallEvidenceItem,
  RecallQuery,
  RecallResult,
  RecallUserCardFact,
} from './types.ts';

const DEFAULT_TOKEN_BUDGET = 2048;
const DEFAULT_RECENT_MESSAGES = 12;
const DEFAULT_MAX_CANDIDATES = 48;
const DEFAULT_SNAPSHOT_MAX_CANDIDATES = 200;
const DEFAULT_ROLE_CORE_CHARS = 800;

export { estimateTokens, renderRecallContext, type RenderRecallContextInput };

export async function recallContext(
  facade: PersistenceFacade,
  query: RecallQuery,
  /** Internal differential oracle; not exposed through MCP. */
  strategy: 'auto' | 'full' = 'auto',
  timing?: RecallTiming,
): Promise<RecallResult> {
  query.signal?.throwIfAborted();
  const character = await facade.chat.getCharacter(query.characterId);
  query.signal?.throwIfAborted();
  if (!character) {
    throw persistenceError('CHARACTER_NOT_FOUND', 'Character not found.');
  }

  const queryTerms = extractQuerySearchTerms(query.query);
  const snapshot = !queryTerms.trimmed;
  const tokenBudget = query.tokenBudget ?? (snapshot ? 8192 : DEFAULT_TOKEN_BUDGET);
  const recentLimit = query.recentMessageLimit ?? DEFAULT_RECENT_MESSAGES;
  const maxCandidates = query.maxCandidates ?? (snapshot ? DEFAULT_SNAPSHOT_MAX_CANDIDATES : DEFAULT_MAX_CANDIDATES);
  const roleCoreChars = query.roleCoreChars ?? DEFAULT_ROLE_CORE_CHARS;

  const { roleCore, truncated: roleCoreTruncated } = assembleRoleCore(character, roleCoreChars);
  const branchId = formatBranchId(query.characterId, query.partitionId, query.threadId);

  const readResult = await facade.coordinator.readBoth(
    {
      characterId: query.characterId,
      threadId: query.threadId,
      partitionId: query.partitionId,
      subject: query.subject,
      viewpoint: query.viewpoint,
      expectedAuthEpoch: query.expectedAuthEpoch,
      projectionOnly: true,
      ...(query.signal ? { isAuthorized: () => !query.signal!.aborted } : {}),
    },
    (ctx) => {
      query.signal?.throwIfAborted();
      const db = ctx.snapshot.db;
      const calibrationFactor = readTokenCalibrationFactor(db, query.provider, query.model);
      const countTokens = (text: string): number =>
        calibrationFactor === 1 ? estimateTokens(text) : Math.ceil(estimateTokens(text) * calibrationFactor);
      const calibratedRoleCore: AssembledRoleCore =
        calibrationFactor === 1
          ? roleCore
          : {
              ...roleCore,
              estimatedTokens: Math.ceil(roleCore.estimatedTokens * calibrationFactor),
            };

      const ledgerArgs = [db, ctx.branchId, ctx.head.generation, ctx.subject, ctx.viewpoint, timing] as const;
      const page = snapshot && strategy === 'auto' ? loadSnapshotLedgerPage(...ledgerArgs) : undefined;
      const visibleState = page === undefined ? loadVisibleLedgerState(...ledgerArgs) : page;

      if (!visibleState) {
        const empty = {
          status: 'verified' as const,
          snapshot,
          roleCore: calibratedRoleCore,
          recentMessages: [] as StoredMessage[],
          evidence: [] as RecallEvidenceItem[],
          chatHits: [] as RecallChatHit[],
          userCardFacts: [] as RecallUserCardFact[],
          emotionSummary: [] as RecallEmotionBucket[],
          l2Topics: [] as string[],
          sufficiency: 'insufficient' as const,
        };
        return {
          ...empty,
          viewpoint: query.viewpoint ?? 0,
          missingRequiredMemoryIds: [] as string[],
          effectiveStates: {},
          ...finishRender(empty, tokenBudget, countTokens),
        };
      }

      const selectParams = {
        db,
        branchId: ctx.branchId,
        headGeneration: ctx.head.generation,
        viewpoint: ctx.viewpoint,
        rawQuery: query.query,
        tokenBudget,
        recentLimit,
        maxCandidates,
        explicitMaxCandidates: query.maxCandidates,
        roleCore: calibratedRoleCore,
        roleCoreTruncated,
        activeMessages: ctx.activeMessages,
        visibleState,
        countTokens,
        useLocalHistory: strategy === 'auto',
        timing,
      };
      const selectStart = timing && performance.now();
      const selected = snapshot ? selectSnapshotRecall(selectParams) : selectHistoryRecall(selectParams);
      if (selectStart !== undefined) timing?.('selection', performance.now() - selectStart);
      const assembly = {
        status: 'verified' as const,
        snapshot,
        roleCore: calibratedRoleCore,
        sufficiency: selected.sufficiency,
        evidence: selected.evidence,
        recentMessages: selected.recentMessages,
        chatHits: selected.chatHits,
        userCardFacts: selected.userCardFacts,
        emotionSummary: selected.emotionSummary,
        l2Topics: selected.l2Topics,
      };
      const renderStart = timing && performance.now();
      const finished = finishRender(assembly, tokenBudget, countTokens);
      if (renderStart !== undefined) timing?.('render', performance.now() - renderStart);
      const missingRequiredMemoryIds = computeMissingRequiredMemoryIds(
        selected.requiredMemories,
        finished.evidence,
        finished.userCardFacts,
      );
      return {
        ...finished,
        viewpoint: selected.viewpoint,
        effectiveStates: finished.evidence.length > 0 ? selected.effectiveStates : {},
        missingRequiredMemoryIds,
      };
    },
  );

  query.signal?.throwIfAborted();
  if (readResult.status === 'degraded') {
    const degradedPayload = {
      status: 'degraded' as const,
      degradedReason: readResult.reason,
      sufficiency: 'insufficient' as const,
      branchId,
      subject: query.subject,
      viewpoint: query.viewpoint ?? 0,
      evidenceVersion: 0,
      head: readResult.head,
      roleCore,
      recentMessages: [] as StoredMessage[],
      evidence: [] as RecallEvidenceItem[],
      chatHits: [] as RecallChatHit[],
      userCardFacts: [] as RecallUserCardFact[],
      emotionSummary: [] as RecallEmotionBucket[],
      l2Topics: [] as string[],
      effectiveStates: {},
      totalEstimatedTokens: roleCore.estimatedTokens,
      tokenBudget,
    };
    const finished = finishRender({ ...degradedPayload, snapshot }, tokenBudget, estimateTokens);
    return {
      ...degradedPayload,
      ...finished,
    };
  }

  return {
    status: 'verified' as const,
    sufficiency: readResult.value.sufficiency,
    branchId: readResult.branchId,
    subject: query.subject,
    viewpoint: readResult.value.viewpoint,
    evidenceVersion: readResult.evidenceVersion,
    head: readResult.head,
    roleCore: readResult.value.roleCore,
    recentMessages: readResult.value.recentMessages,
    evidence: readResult.value.evidence,
    chatHits: readResult.value.chatHits,
    userCardFacts: readResult.value.userCardFacts,
    emotionSummary: readResult.value.emotionSummary,
    ...(readResult.value.l2Topics.length > 0 ? { l2Topics: readResult.value.l2Topics } : {}),
    effectiveStates: readResult.value.effectiveStates,
    totalEstimatedTokens: readResult.value.totalEstimatedTokens,
    tokenBudget,
    renderedContext: readResult.value.renderedContext,
    missingRequiredMemoryIds: readResult.value.missingRequiredMemoryIds,
  };
}
