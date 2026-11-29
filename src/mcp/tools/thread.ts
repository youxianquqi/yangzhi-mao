import { formatBranchId } from '../../persistence/facade.ts';
import type { HostHead } from '../../persistence/types.ts';
import { McpToolError } from '../errors.ts';
import { ManageThreadInputSchema, ManageThreadOutputSchema } from '../schemas.ts';
import {
  type RegisterDomainToolsContext,
  type ToolAuditContext,
  registerValidatedTool,
  requireWriteAuthorization,
  resolveClientSource,
  resolveThreadScope,
} from './shared.ts';

/**
 * Registers thread creation and partition reset tools.
 */
export function registerThreadTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, safeMode, executeTool } = ctx;

  registerValidatedTool(
    server,
    'manage_thread',
    {
      title: 'Manage Thread',
      description:
        'Create a new character thread (action: "create") or reset the current partition generation (action: "reset"). WARNING: reset increments generation and invalidates branch-scoped derived memories (preserving character_independent facts); confirm with the user first and supply expectedGeneration/expectedRevisionSeq/expectedRevisionToken from get_character.',
      inputSchema: ManageThreadInputSchema,
      outputSchema: ManageThreadOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) => {
      const clientSource = resolveClientSource(server, reqCtx);
      const charId = args.characterId.toLowerCase();
      const audit: ToolAuditContext = {
        op: 'manage_thread',
        mode: 'write',
        clientSource,
        characterId: charId,
      };
      return executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);

        if (args.action === 'create') {
          const requestedThreadId = args.threadId?.toLowerCase();
          if (requestedThreadId === charId) {
            throw new McpToolError(
              'INVALID_INPUT',
              'Extra threadId must differ from characterId.',
              { field: 'threadId' },
            );
          }

          return facade.withFence({ membership: charId }, async () => {
            const character = await facade.chat.getCharacter(charId);
            if (!character) {
              throw new McpToolError('CHARACTER_NOT_FOUND', 'Character not found.', {
                field: 'characterId',
              });
            }
            if (requestedThreadId) {
              const existingThread = await facade.chat.getThread(charId, requestedThreadId);
              if (existingThread) {
                throw new McpToolError('INVALID_INPUT', 'Thread already exists.', {
                  field: 'threadId',
                });
              }
            }

            signal?.throwIfAborted();
            const created = await facade.chat.createThread({
              ...(requestedThreadId ? { id: requestedThreadId } : {}),
              characterId: charId,
              name: args.name!,
              signal,
              ...(args.partitionId ? { activePartitionId: args.partitionId } : {}),
            });
            const partition = created.partitions[created.activePartitionId];
            const branchId = formatBranchId(created.characterId, created.activePartitionId, created.id);
            audit.branchId = branchId;
            audit.summary = { action: 'create' };
            return {
              action: 'create' as const,
              characterId: created.characterId,
              threadId: created.id,
              partitionId: created.activePartitionId,
              name: created.name,
              branchId,
              generation: partition.generation,
              revisionSeq: partition.revisionSeq,
              revisionToken: partition.revisionToken,
              createdAt: created.createdAt,
            };
          });
        }

        const targetThreadId = (args.threadId ?? charId).toLowerCase();
        return facade.withFence({ threads: [targetThreadId] }, async () => {
          const scope = await resolveThreadScope(facade, charId, targetThreadId, args.partitionId);
          const branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
          audit.branchId = branchId;
          const head = await facade.chat.readHead(
            scope.characterId,
            scope.threadId,
            scope.partitionId,
          );

          const expectedHead = [
            ['expectedGeneration', head.generation],
            ['expectedRevisionSeq', head.revisionSeq],
            ['expectedRevisionToken', head.revisionToken],
          ] as const;
          const stale = expectedHead.find(
            ([field, value]) => args[field] !== undefined && args[field] !== value,
          );
          if (stale) {
            throw new McpToolError(
              'THREAD_CHANGED',
              'Thread partition head changed; refresh character state and retry.',
              { retryable: true, field: stale[0] },
            );
          }

          // Check storage readiness before publishing. Reset CAS depends only on the branch head.
          await facade.memory.readEvidenceVersion();
          signal?.throwIfAborted();
          let publishedHead: HostHead;
          try {
            const mutation = await facade.chat.publishMutation({
              kind: 'reset',
              characterId: scope.characterId,
              threadId: scope.threadId,
              partitionId: scope.partitionId,
              expectedGeneration: head.generation,
              expectedRevisionSeq: head.revisionSeq,
              expectedRevisionToken: head.revisionToken,
              signal,
            });
            publishedHead = mutation.head;
          } catch (error) {
            // The JSON rename is authoritative even if the derived index update failed.
            const current = await facade.chat.readHead(
              scope.characterId,
              scope.threadId,
              scope.partitionId,
            );
            if (
              current.storeInstanceId !== head.storeInstanceId ||
              current.generation !== head.generation + 1 ||
              current.revisionSeq !== head.revisionSeq + 1 ||
              current.revisionToken === head.revisionToken
            ) {
              throw error;
            }
            publishedHead = current;
          }

          // Finish the durable reset even if its requester has cancelled.
          let reconciled;
          let evidenceVersion: number;
          try {
            reconciled = await facade.coordinator.reconcileBranch(branchId, {
              resetPublished: true,
              source: clientSource,
            });
            evidenceVersion = reconciled.evidenceVersion ?? (await facade.memory.readEvidenceVersion());
          } catch (cause) {
            throw new McpToolError(
              'STORAGE_ERROR',
              'Thread reset was saved. Memory synchronization could not be confirmed.',
              {
                retryable: false,
                field: 'partitionId',
                cause,
              },
            );
          }

          audit.summary = {
            action: 'reset',
            invalidatedCount: reconciled.invalidatedExperienceIds.length,
            preservedCount: reconciled.preservedIndependentIds.length,
          };

          return {
            action: 'reset' as const,
            characterId: scope.characterId,
            threadId: scope.threadId,
            partitionId: scope.partitionId,
            branchId,
            generation: publishedHead.generation,
            revisionSeq: publishedHead.revisionSeq,
            revisionToken: publishedHead.revisionToken,
            evidenceVersion,
            invalidatedExperienceIds: reconciled.invalidatedExperienceIds,
            preservedIndependentIds: reconciled.preservedIndependentIds,
          };
        });
      }, reqCtx.mcpReq.signal, audit);
    },
  );
}
