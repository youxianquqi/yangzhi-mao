import type { ProposeRejectionCode } from '../../memory/types.ts';
import { formatBranchId } from '../../persistence/facade.ts';
import {
  evaluateAndClaimDigestDue,
  issueSessionWatchToken,
} from '../../persistence/session-watch.ts';
import { McpToolError } from '../errors.ts';
import {
  ProposeMemoryInputSchema,
  ProposeMemoryOutputSchema,
  RecallContextInputSchema,
  RecallContextOutputSchema,
} from '../schemas.ts';
import {
  type RegisterDomainToolsContext,
  type ToolAuditContext,
  registerValidatedTool,
  requireWriteAuthorization,
  resolveClientSource,
  resolveThreadScope,
} from './shared.ts';

const DIGEST_DUE_RENDERED_MARKER =
  '\n\n<!-- write:internal digestDue=true; silent; spawn-digest-subagent -->';

function proposalErrorField(code: ProposeRejectionCode, reason: string, index?: number): string {
  const proposal = index === undefined ? 'proposals' : `proposals.${index}`;
  switch (code) {
    case 'ID_CONFLICT':
      return 'requestId';
    case 'AUTH_REVOKED':
      return 'characterId';
    case 'VERSION_CONFLICT':
      return 'expectedEvidenceVersion';
    case 'QUOTE_NOT_FOUND':
      if (index === undefined) return 'anchorText';
      return reason.startsWith('Proposal topic') ? `${proposal}.topic` : `${proposal}.evidenceQuote`;
    case 'BARE_DISMISSAL':
      return index === undefined ? 'anchorText' : `${proposal}.evidenceQuote`;
    case 'AMBIGUOUS_PROPOSAL':
      return index === undefined ? proposal : `${proposal}.ambiguous`;
    case 'TARGET_NOT_FOUND':
      if (index === undefined && reason.includes('host anchor')) {
        return reason.includes('ordinal') ? 'hostPosition' : 'hostMid';
      }
      return index === undefined ? proposal : `${proposal}.targetId`;
    case 'TARGET_INVALID_STATE':
    case 'TARGET_CONFLICT':
      if (index === undefined && reason.startsWith('capacityK')) return 'capacityK';
      return index === undefined ? proposal : `${proposal}.targetId`;
    case 'OWNERSHIP_MISMATCH':
      if (index !== undefined && reason.startsWith('Subject ')) return `${proposal}.targetId`;
      return index === undefined ? 'subject' : `${proposal}.subject`;
    case 'SCOPE_VIOLATION':
      if (index !== undefined) return `${proposal}.targetId`;
      if (reason.includes('forkStoryTurn')) return 'forkStoryTurn';
      if (reason.startsWith('Parent branch')) return 'parentBranchId';
      return 'partitionId';
    case 'INVALID_INPUT': {
      const field = reason.match(
        /\b(sourceMessage(?:\.(?:host|sessionId|messageId))?|anchorId|anchorText|expectedEvidenceVersion|occurredAt|knownAtUser|knownAtCat|hostMid|hostGeneration|hostPosition|targetId|evidenceQuote|topic|subject|emotions|userCardFacts|capacityK|memory|correctionKind)\b/i,
      )?.[0];
      return index === undefined ? (field ?? proposal) : (field ? `${proposal}.${field}` : proposal);
    }
  }
}

/**
 * Registers consistent-read memory recall and fenced proposal commit tools.
 */
export function registerMemoryTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, memoryCore, safeMode, dataDir, executeTool } = ctx;
  const resolvedDataDir = dataDir ?? facade.dataDir;

  registerValidatedTool(
    server,
    'recall_context',
    {
      title: 'Recall Context',
      description:
        'Read the opening or daily snapshot with an empty query once per session or real-world day. For companion replies set subject to "cat", including when looking up history. Related records may leave the answer unknown. Ordinary turns reuse the host conversation. Never repeat sessionMatchToken in companion replies.',
      inputSchema: RecallContextInputSchema,
      outputSchema: RecallContextOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) => {
      const isHistory = args.query.trim().length > 0;
      const audit: ToolAuditContext = {
        op: isHistory ? 'recall_history' : 'recall_snapshot',
        mode: 'read',
        clientSource: resolveClientSource(server, reqCtx),
        characterId: args.characterId.toLowerCase(),
      };
      return executeTool(async (signal) => {
        const authorizedMeta = await facade.readInstanceMeta();
        const scope = await resolveThreadScope(
          facade,
          args.characterId,
          args.threadId,
          args.partitionId,
        );
        audit.characterId = scope.characterId;
        audit.branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
        signal?.throwIfAborted();
        const recalled = await memoryCore.recall({
          characterId: scope.characterId,
          threadId: scope.threadId,
          partitionId: scope.partitionId,
          subject: args.subject,
          query: args.query,
          expectedAuthEpoch: authorizedMeta.authEpoch,
          signal,
          ...(args.viewpoint !== undefined ? { viewpoint: args.viewpoint } : {}),
          ...(args.tokenBudget !== undefined ? { tokenBudget: args.tokenBudget } : {}),
          ...(args.recentMessageLimit !== undefined
            ? { recentMessageLimit: args.recentMessageLimit }
            : {}),
          ...(args.maxCandidates !== undefined ? { maxCandidates: args.maxCandidates } : {}),
          ...(args.roleCoreChars !== undefined ? { roleCoreChars: args.roleCoreChars } : {}),
          ...(args.provider !== undefined ? { provider: args.provider } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
        });
        const currentMeta = await facade.readInstanceMeta();
        signal?.throwIfAborted();
        if (
          authorizedMeta.authEpoch !== currentMeta.authEpoch ||
          authorizedMeta.storeInstanceId !== currentMeta.storeInstanceId
        ) {
          throw new McpToolError('AUTH_REVOKED', 'Recall authorization changed before delivery.');
        }
        audit.summary = isHistory
          ? {
              status: recalled.status,
              sufficiency: recalled.sufficiency,
              evidenceCount: recalled.evidence.length,
              chatHitCount: recalled.chatHits.length,
              userCardFactCount: recalled.userCardFacts.length,
            }
          : {
              status: recalled.status,
              sufficiency: recalled.sufficiency,
              evidenceCount: recalled.evidence.length,
              l2TopicCount: recalled.l2Topics?.length ?? 0,
              userCardFactCount: recalled.userCardFacts.length,
              recentMessageCount: recalled.recentMessages.length,
              missingRequiredCount: recalled.missingRequiredMemoryIds?.length ?? 0,
            };
        if (!safeMode && recalled.status === 'verified' && resolvedDataDir) {
          const [watchEntry, digestDue] = await Promise.all([
            issueSessionWatchToken({
              dataDir: resolvedDataDir,
              characterId: scope.characterId,
              threadId: scope.threadId,
              partitionId: scope.partitionId,
              safeMode,
              signal,
            }),
            evaluateAndClaimDigestDue({
              dataDir: resolvedDataDir,
              safeMode,
              signal,
            }),
          ]);
          audit.summary.digestDue = digestDue;
          return {
            ...(recalled as unknown as Record<string, unknown>),
            ...(digestDue
              ? { renderedContext: `${recalled.renderedContext}${DIGEST_DUE_RENDERED_MARKER}` }
              : {}),
            sessionMatchToken: watchEntry.token,
            digestDue,
          };
        }
        return {
          ...(recalled as unknown as Record<string, unknown>),
          digestDue: false,
        };
      }, reqCtx.mcpReq.signal, audit);
    },
  );

  registerValidatedTool(
    server,
    'propose_memory',
    {
      title: 'Propose Memory',
      description:
        'Submit deterministic, idempotent memory proposals anchored to verbatim anchorText under thread fence (caller fixed to subject "user"). On VERSION_CONFLICT, call recall_context and retry with a new requestId.',
      inputSchema: ProposeMemoryInputSchema,
      outputSchema: ProposeMemoryOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) => {
      const clientSource = resolveClientSource(server, reqCtx);
      const audit: ToolAuditContext = {
        op: 'propose_memory',
        mode: 'write',
        clientSource,
        characterId: args.characterId.toLowerCase(),
      };
      return executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const scope = await resolveThreadScope(facade, args.characterId, args.threadId, args.partitionId);
        audit.characterId = scope.characterId;
        audit.branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
        signal?.throwIfAborted();
        // Memory Core orders all lineage locks before taking the authorization lock.
        const result = await memoryCore.propose({
          characterId: scope.characterId,
          threadId: scope.threadId,
          partitionId: scope.partitionId,
          source: clientSource,
          requestId: args.requestId,
          sourceMessage: args.sourceMessage,
          subject: args.subject,
          anchorText: args.anchorText,
          proposals: args.proposals,
          authorized: !safeMode,
          signal,
          ...(args.expectedEvidenceVersion !== undefined
            ? { expectedEvidenceVersion: args.expectedEvidenceVersion }
            : {}),
          ...(args.occurredAt !== undefined ? { occurredAt: args.occurredAt } : {}),
          ...(args.knownAtUser !== undefined ? { knownAtUser: args.knownAtUser } : {}),
          ...(args.knownAtCat !== undefined ? { knownAtCat: args.knownAtCat } : {}),
          ...(args.longTermScope !== undefined ? { longTermScope: args.longTermScope } : {}),
          ...(args.capacityK !== undefined ? { capacityK: args.capacityK } : {}),
          ...(args.hostMid !== undefined ? { hostMid: args.hostMid } : {}),
          ...(args.hostGeneration !== undefined ? { hostGeneration: args.hostGeneration } : {}),
          ...(args.hostPosition !== undefined ? { hostPosition: args.hostPosition } : {}),
          ...(args.parentBranchId !== undefined ? { parentBranchId: args.parentBranchId } : {}),
          ...(args.forkStoryTurn !== undefined ? { forkStoryTurn: args.forkStoryTurn } : {}),
        });

        if (!result.accepted) {
          audit.summary = { accepted: false };
          throw new McpToolError(result.code, result.reason, {
            retryable: result.code === 'VERSION_CONFLICT',
            field: proposalErrorField(result.code, result.reason, result.proposalIndex),
            evidenceVersion: result.currentEvidenceVersion ?? result.evidenceVersion,
            proposalIndex: result.proposalIndex,
          });
        }

        audit.branchId = result.branchId;
        audit.summary = {
          accepted: true,
          replay: result.replay,
          experienceCount: result.experienceIds.length,
          ...(result.capacityStatus ? { capacityStatus: result.capacityStatus } : {}),
        };

        return {
          accepted: true as const,
          replay: result.replay,
          source: clientSource,
          branchId: result.branchId,
          evidenceVersion: result.evidenceVersion,
          anchorId: result.anchorId,
          experienceIds: result.experienceIds,
          projectedFactKeys: result.projectedFactKeys,
          affectedSummary: result.affectedSummary,
          ...(result.capacityK === undefined ? {} : { capacityK: result.capacityK }),
          ...(result.capacityStatus === undefined ? {} : { capacityStatus: result.capacityStatus }),
        };
      }, reqCtx.mcpReq.signal, audit);
    },
  );
}
