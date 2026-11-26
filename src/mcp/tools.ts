import { randomUUID } from 'node:crypto';
import {
  CLIENT_INFO_META_KEY,
  type CallToolResult,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { formatBranchId } from '../persistence/facade.ts';
import type {
  CharacterRecord,
  HostHead,
  PersistenceFacade,
  StructuredProfile,
  ThreadRecord,
} from '../persistence/types.ts';
import type { MemoryCore, ProposeRejectionCode } from '../memory/types.ts';
import { parseCharacterCardFromBase64, type ParsedCardImport } from './character-card.ts';
import { McpToolError, toMcpToolErrorResult } from './errors.ts';
import {
  CreateCharacterInputSchema,
  CreateCharacterOutputSchema,
  GetCharacterInputSchema,
  GetCharacterOutputSchema,
  GetRuntimeStatusInputSchema,
  GetRuntimeStatusOutputSchema,
  ImportCharacterCardInputSchema,
  ImportCharacterCardOutputSchema,
  ListCharactersInputSchema,
  ListCharactersOutputSchema,
  ManageThreadInputSchema,
  ManageThreadOutputSchema,
  ProposeMemoryInputSchema,
  ProposeMemoryOutputSchema,
  RecallContextInputSchema,
  RecallContextOutputSchema,
} from './schemas.ts';

export { parseCharacterCardFromBase64, type ParsedCardImport };

export interface InFlightTracker {
  isShuttingDown(): boolean;
  activeCount(): number;
  beginShutdown(): void;
  track<T>(fn: () => Promise<T>): Promise<T>;
  drain(timeoutMs?: number): Promise<boolean>;
}

/**
 * Tracks active tool invocations so shutdown can reject new calls and drain in-flight work.
 */
export function createInFlightTracker(): InFlightTracker {
  let shuttingDown = false;
  let active = 0;
  let drainWaiters: Array<() => void> = [];

  function notifyIfDrained(): void {
    if (active === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  return {
    isShuttingDown: () => shuttingDown,
    activeCount: () => active,
    beginShutdown(): void {
      shuttingDown = true;
    },
    async track<T>(fn: () => Promise<T>): Promise<T> {
      if (shuttingDown) {
        throw new McpToolError('SERVER_SHUTTING_DOWN', 'MCP server is shutting down.', {
          retryable: false,
        });
      }
      active++;
      try {
        return await fn();
      } finally {
        active--;
        notifyIfDrained();
      }
    },
    async drain(timeoutMs = 5000): Promise<boolean> {
      if (active === 0) return true;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const onDrained = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          drainWaiters = drainWaiters.filter((w) => w !== onDrained);
          resolve(false);
        }, Math.max(0, timeoutMs));
        drainWaiters.push(onDrained);
      });
    },
  };
}

export interface RegisterToolsContext {
  server: McpServer;
  facade: PersistenceFacade;
  memoryCore: MemoryCore;
  serverName: string;
  serverVersion: string;
  safeMode: boolean;
  tracker?: InFlightTracker;
  shutdownSignal?: AbortSignal;
}

function sanitizeClientSlug(rawName: unknown): string {
  if (typeof rawName !== 'string') return 'client';
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 64);
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(normalized) ? normalized : 'client';
}

function resolveClientSource(server: McpServer, ctx: ServerContext): string {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const envelopeClient = envelope?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
  const legacyClient = server.server.getClientVersion();
  const rawName = envelopeClient?.name ?? legacyClient?.name;
  return `mcp:${sanitizeClientSlug(rawName)}`;
}

function toCharacterSummary(char: CharacterRecord) {
  return {
    characterId: char.characterId,
    name: char.name,
    description: char.description,
    greeting: char.greeting,
    ...(char.structuredProfile ? { structuredProfile: char.structuredProfile } : {}),
    activePartitionId: char.activePartitionId,
    defaultThreadDeleted: Boolean(char.defaultThreadDeleted),
    createdAt: char.createdAt,
    updatedAt: char.updatedAt,
  };
}

function toThreadSummary(thread: ThreadRecord) {
  return {
    threadId: thread.id,
    characterId: thread.characterId,
    name: thread.name,
    activePartitionId: thread.activePartitionId,
    partitions: Object.values(thread.partitions).map((part) => ({
      partitionId: part.partitionId,
      generation: part.generation,
      revisionSeq: part.revisionSeq,
      revisionToken: part.revisionToken,
      activeMessageCount: part.messages.length,
      archiveShardCount: part.archive.length,
    })),
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

function toolSuccess<T extends Record<string, unknown>>(payload: T): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
  };
}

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
    case 'TARGET_INVALID_STATE':
    case 'TARGET_CONFLICT':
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
      const field = reason.match(/\b(anchorText|expectedEvidenceVersion|occurredAt|knownAtUser|knownAtCat|targetId|evidenceQuote|topic|subject|emotions|userCardFacts)\b/i)?.[0];
      return index === undefined ? (field ?? proposal) : (field ? `${proposal}.${field}` : proposal);
    }
  }
}

async function resolveThreadScope(
  facade: PersistenceFacade,
  rawCharacterId: string,
  rawThreadId?: string,
  rawPartitionId?: string,
): Promise<{
  character: CharacterRecord;
  thread: ThreadRecord;
  characterId: string;
  threadId: string;
  partitionId: string;
}> {
  const characterId = rawCharacterId.toLowerCase();
  const threadId = (rawThreadId ?? characterId).toLowerCase();

  const character = await facade.chat.getCharacter(characterId);
  if (!character) {
    throw new McpToolError('CHARACTER_NOT_FOUND', 'Character not found.', {
      field: 'characterId',
    });
  }

  if (threadId === characterId && character.defaultThreadDeleted) {
    throw new McpToolError('THREAD_NOT_FOUND', 'Default thread was deleted for this character.', {
      field: 'threadId',
    });
  }

  const thread =
    threadId === characterId ? character : await facade.chat.getThread(characterId, threadId);
  if (!thread) {
    throw new McpToolError('THREAD_NOT_FOUND', 'Thread not found.', {
      field: 'threadId',
    });
  }

  const partitionId = (rawPartitionId ?? thread.activePartitionId).toLowerCase();
  const matches = Object.keys(thread.partitions).filter((key) => key.toLowerCase() === partitionId);
  if (matches.length === 0) {
    throw new McpToolError('PARTITION_NOT_FOUND', 'Partition not found.', {
      field: 'partitionId',
    });
  }
  if (matches.length > 1) {
    throw new McpToolError('STORAGE_ERROR', 'Stored partition identifiers differ only by case.', {
      field: 'partitionId',
    });
  }

  return { character, thread, characterId, threadId, partitionId };
}

/**
 * Registers all read-only and fenced-write MCP tools on the provided McpServer instance.
 */
export function registerWriteTools(ctx: RegisterToolsContext): void {
  const { server, facade, memoryCore, serverName, serverVersion, safeMode, tracker, shutdownSignal } = ctx;

  async function executeTool<T extends Record<string, unknown>>(
    fn: (signal: AbortSignal | undefined) => Promise<T>,
    requestSignal?: AbortSignal,
  ): Promise<CallToolResult> {
    try {
      const signal = requestSignal && shutdownSignal
        ? AbortSignal.any([requestSignal, shutdownSignal])
        : requestSignal ?? shutdownSignal;
      const execute = () => {
        signal?.throwIfAborted();
        return fn(signal);
      };
      const payload = tracker ? await tracker.track(execute) : await execute();
      return toolSuccess(payload);
    } catch (error) {
      return toMcpToolErrorResult(error);
    }
  }

  function requireWriteAuthorization(): void {
    if (safeMode) {
      throw new McpToolError('AUTH_REVOKED', 'Writes are disabled in safe mode.', {
        retryable: false,
      });
    }
  }

  async function createCharacterFenced(input: {
    characterId?: string;
    name: string;
    description: string;
    greeting?: string;
    structuredProfile?: StructuredProfile;
    activePartitionId?: string;
    signal?: AbortSignal;
  }): Promise<CharacterRecord> {
    const targetId = (input.characterId ?? randomUUID()).toLowerCase();
    return facade.withFence(
      { membership: targetId, threads: [targetId] },
      async () => {
        const existing = await facade.chat.getCharacter(targetId);
        if (existing) {
          throw new McpToolError('CHARACTER_EXISTS', 'Character ID already exists.', {
            field: 'characterId',
          });
        }
        input.signal?.throwIfAborted();
        return facade.chat.createCharacter({
          id: targetId,
          name: input.name,
          description: input.description,
          ...(input.greeting !== undefined ? { greeting: input.greeting } : {}),
          signal: input.signal,
          ...(input.activePartitionId ? { activePartitionId: input.activePartitionId } : {}),
          ...(input.structuredProfile ? { structuredProfile: input.structuredProfile } : {}),
        });
      },
    );
  }

  // --------------------------------------------------------------------------
  // Read-only tools (concurrent)
  // --------------------------------------------------------------------------

  server.registerTool(
    'get_runtime_status',
    {
      title: 'Get Runtime Status',
      description: 'Read local storage instance metadata, auth epoch, and active MCP runtime status.',
      inputSchema: GetRuntimeStatusInputSchema,
      outputSchema: GetRuntimeStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, reqCtx) =>
      executeTool(async () => {
        const [meta, characters] = await Promise.all([
          facade.readInstanceMeta(),
          facade.chat.listCharacters(),
        ]);
        return {
          status: 'ready' as const,
          protocol: 'mcp-stdio' as const,
          serverName,
          serverVersion,
          clientSource: resolveClientSource(server, reqCtx),
          storeInstanceId: meta.storeInstanceId,
          authEpoch: meta.authEpoch,
          safeMode,
          characterCount: characters.length,
          capabilities: [
            'get_runtime_status',
            'list_characters',
            'get_character',
            'recall_context',
            'create_character',
            'import_character_card',
            'propose_memory',
            'manage_thread',
          ],
          updatedAt: meta.updatedAt,
        };
      }),
  );

  server.registerTool(
    'list_characters',
    {
      title: 'List Characters',
      description: 'List all locally stored characters with sanitized profile metadata.',
      inputSchema: ListCharactersInputSchema,
      outputSchema: ListCharactersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      executeTool(async () => {
        const characters = await facade.chat.listCharacters();
        characters.sort((a, b) => a.characterId.localeCompare(b.characterId));
        return {
          characters: characters.map(toCharacterSummary),
        };
      }),
  );

  server.registerTool(
    'get_character',
    {
      title: 'Get Character',
      description: 'Fetch one character profile and optionally its threads and partition metadata.',
      inputSchema: GetCharacterInputSchema,
      outputSchema: GetCharacterOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeTool(async () => {
        const charId = args.characterId.toLowerCase();
        const character = await facade.chat.getCharacter(charId);
        if (!character) {
          throw new McpToolError('CHARACTER_NOT_FOUND', 'Character not found.', {
            field: 'characterId',
          });
        }
        const threads =
          args.includeThreads === false ? [] : await facade.chat.listThreads(charId);
        threads.sort((a, b) => a.id.localeCompare(b.id));
        return {
          character: toCharacterSummary(character),
          threads: threads.map(toThreadSummary),
        };
      }),
  );

  server.registerTool(
    'recall_context',
    {
      title: 'Recall Context',
      description:
        'Recall verified role core, recent messages, evidence closure, and user card facts via read_both().',
      inputSchema: RecallContextInputSchema,
      outputSchema: RecallContextOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        const authorizedMeta = await facade.readInstanceMeta();
        const scope = await resolveThreadScope(
          facade,
          args.characterId,
          args.threadId,
          args.partitionId,
        );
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
        if (authorizedMeta.authEpoch !== currentMeta.authEpoch ||
            authorizedMeta.storeInstanceId !== currentMeta.storeInstanceId) {
          throw new McpToolError('AUTH_REVOKED', 'Recall authorization changed before delivery.');
        }
        return recalled as unknown as Record<string, unknown>;
      }, reqCtx.mcpReq.signal),
  );

  // --------------------------------------------------------------------------
  // Write tools (serialized via facade.withFence)
  // --------------------------------------------------------------------------

  server.registerTool(
    'create_character',
    {
      title: 'Create Character',
      description:
        'Create a new character directly from structured text fields without Base64 card encoding.',
      inputSchema: CreateCharacterInputSchema,
      outputSchema: CreateCharacterOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization();
        const created = await createCharacterFenced({
          characterId: args.characterId,
          name: args.name,
          description: args.description,
          greeting: args.greeting,
          structuredProfile: args.structuredProfile,
          activePartitionId: args.activePartitionId,
          signal,
        });
        return toCharacterSummary(created);
      }, reqCtx.mcpReq.signal),
  );

  server.registerTool(
    'import_character_card',
    {
      title: 'Import Character Card',
      description:
        'Import a character card from Base64-encoded PNG (tEXt/zTXt/iTXt chara/ccv3) or JSON bytes.',
      inputSchema: ImportCharacterCardInputSchema,
      outputSchema: ImportCharacterCardOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization();
        const parsed = parseCharacterCardFromBase64(args.dataBase64, args.format);
        const created = await createCharacterFenced({
          characterId: args.characterId,
          name: parsed.name,
          description: parsed.description,
          greeting: parsed.greeting,
          structuredProfile: parsed.structuredProfile,
          activePartitionId: args.activePartitionId,
          signal,
        });

        return {
          imported: true as const,
          sourceFormat: parsed.sourceFormat,
          cardSpec: parsed.cardSpec,
          character: toCharacterSummary(created),
        };
      }, reqCtx.mcpReq.signal),
  );

  server.registerTool(
    'propose_memory',
    {
      title: 'Propose Memory',
      description:
        'Submit deterministic, idempotent memory proposals anchored to verbatim anchorText under thread fence.',
      inputSchema: ProposeMemoryInputSchema,
      outputSchema: ProposeMemoryOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization();
        const clientSource = resolveClientSource(server, reqCtx);
        const scope = await resolveThreadScope(facade, args.characterId, args.threadId, args.partitionId);
        signal?.throwIfAborted();
        // Memory Core orders all lineage locks before taking the authorization lock.
        const result = await memoryCore.propose({
          characterId: scope.characterId,
          threadId: scope.threadId,
          partitionId: scope.partitionId,
          source: clientSource,
          requestId: args.requestId,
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
          ...(args.parentBranchId !== undefined ? { parentBranchId: args.parentBranchId } : {}),
          ...(args.forkStoryTurn !== undefined ? { forkStoryTurn: args.forkStoryTurn } : {}),
        });

        if (!result.accepted) {
          throw new McpToolError(result.code, result.reason, {
            retryable: result.code === 'VERSION_CONFLICT',
            field: proposalErrorField(result.code, result.reason, result.proposalIndex),
            evidenceVersion: result.currentEvidenceVersion ?? result.evidenceVersion,
            proposalIndex: result.proposalIndex,
          });
        }

        return {
          accepted: true as const,
          replay: result.replay,
          source: clientSource,
          branchId: result.branchId,
          evidenceVersion: result.evidenceVersion,
          anchorId: result.anchorId,
          experienceIds: result.experienceIds,
          projectedFactKeys: result.projectedFactKeys,
        };
      }, reqCtx.mcpReq.signal),
  );

  server.registerTool(
    'manage_thread',
    {
      title: 'Manage Thread',
      description:
        'Create a new character thread or reset the current partition generation under cross-process fence.',
      inputSchema: ManageThreadInputSchema,
      outputSchema: ManageThreadOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization();
        const clientSource = resolveClientSource(server, reqCtx);
        const charId = args.characterId.toLowerCase();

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
            return {
              action: 'create' as const,
              characterId: created.characterId,
              threadId: created.id,
              partitionId: created.activePartitionId,
              name: created.name,
              branchId: formatBranchId(created.characterId, created.activePartitionId, created.id),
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
          const stale = expectedHead.find(([field, value]) => args[field] !== undefined && args[field] !== value);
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
            const current = await facade.chat.readHead(scope.characterId, scope.threadId, scope.partitionId);
            if (current.storeInstanceId !== head.storeInstanceId ||
                current.generation !== head.generation + 1 ||
                current.revisionSeq !== head.revisionSeq + 1 ||
                current.revisionToken === head.revisionToken) {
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
            evidenceVersion = reconciled.evidenceVersion ?? await facade.memory.readEvidenceVersion();
          } catch (cause) {
            throw new McpToolError('STORAGE_ERROR', 'Thread reset was saved. Memory synchronization could not be confirmed.', {
              retryable: false,
              field: 'partitionId',
              cause,
            });
          }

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
      }, reqCtx.mcpReq.signal),
  );
}
