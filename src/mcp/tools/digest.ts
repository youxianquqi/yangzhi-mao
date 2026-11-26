import { loadActiveCommitments, type ActiveCommitmentSummary } from '../../memory/core.ts';
import { formatBranchId } from '../../persistence/facade.ts';
import type { DegradedReason, HostHead, PersistenceFacade, StoredMessage } from '../../persistence/types.ts';
import { McpToolError } from '../errors.ts';
import {
  AppendTurnInputSchema,
  AppendTurnOutputSchema,
  GetPendingTurnsInputSchema,
  GetPendingTurnsOutputSchema,
  MarkTurnsDigestedInputSchema,
  MarkTurnsDigestedOutputSchema,
} from '../schemas.ts';
import {
  type RegisterDomainToolsContext,
  requireWriteAuthorization,
  resolveClientSource,
  resolveThreadScope,
} from './shared.ts';

interface BranchScopeRef {
  characterId: string;
  threadId: string;
  partitionId: string;
}

interface PendingBranchSummary {
  characterId: string;
  threadId: string;
  partitionId: string;
  pendingCount: number;
  latestOrdinal: number;
  latestMid: string;
}

interface PendingIndexRow {
  mid: string;
  ordinal: number;
  role: 'user' | 'assistant';
  createdAt: string;
  text?: string;
}

interface DigestCursorState {
  digestGeneration?: number;
  digestLastOrdinal?: number;
  digestLastMid?: string;
  digestUpdatedAt?: string;
  [key: string]: unknown;
}

const MAX_READ_PAGE_LIMIT = 100;
const MAX_PENDING_READ_RETRIES = 3;

function parseCursorObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed cursor JSON and treat as empty.
  }
  return {};
}

function resolveDigestedOrdinal(
  db: ReturnType<PersistenceFacade['memory']['openReadSnapshot']>['db'],
  branchId: string,
  generation: number,
  cursorJson: string | null | undefined,
): number {
  const cursor = parseCursorObject(cursorJson) as DigestCursorState;
  if (
    cursor.digestGeneration !== generation ||
    typeof cursor.digestLastOrdinal !== 'number' ||
    !Number.isInteger(cursor.digestLastOrdinal) ||
    cursor.digestLastOrdinal < 0 ||
    typeof cursor.digestLastMid !== 'string' ||
    cursor.digestLastMid.length === 0
  ) {
    return -1;
  }

  const anchorRow = db
    .prepare('SELECT mid FROM chat_message_index WHERE branch_id = ? AND generation = ? AND ordinal = ?')
    .get(branchId, generation, cursor.digestLastOrdinal);
  if (!anchorRow || String(anchorRow.mid) !== cursor.digestLastMid) {
    return -1;
  }
  return cursor.digestLastOrdinal;
}

function throwForDegradedRead(reason: DegradedReason): never {
  if (reason === 'auth_revoked') {
    throw new McpToolError('AUTH_REVOKED', 'Authorization revoked while reading pending turns.', {
      retryable: false,
    });
  }
  if (reason === 'store_instance_mismatch') {
    throw new McpToolError(
      'STORE_INSTANCE_MISMATCH',
      'Store instance changed while reading pending turns; refresh runtime status and retry.',
      { retryable: true },
    );
  }
  throw new McpToolError(
    'THREAD_CHANGED',
    'Thread state changed concurrently while reading pending turns; retry.',
    { retryable: true },
  );
}

async function enumerateScopes(
  facade: PersistenceFacade,
  characterId?: string,
  threadId?: string,
  partitionId?: string,
): Promise<{ scopes: BranchScopeRef[]; explicitSingle: boolean }> {
  if (characterId !== undefined && (threadId !== undefined || partitionId !== undefined)) {
    const resolved = await resolveThreadScope(facade, characterId, threadId, partitionId);
    return {
      scopes: [
        {
          characterId: resolved.characterId,
          threadId: resolved.threadId,
          partitionId: resolved.partitionId,
        },
      ],
      explicitSingle: true,
    };
  }

  const scopes: BranchScopeRef[] = [];
  if (characterId !== undefined) {
    const charKey = characterId.toLowerCase();
    const threads = await facade.chat.listThreads(charKey);
    threads.sort((a, b) => a.id.localeCompare(b.id));
    for (const thread of threads) {
      const partIds = Object.values(thread.partitions)
        .map((p) => p.partitionId.toLowerCase())
        .sort();
      for (const partId of partIds) {
        scopes.push({ characterId: charKey, threadId: thread.id, partitionId: partId });
      }
    }
    return { scopes, explicitSingle: false };
  }

  const characters = await facade.chat.listCharacters();
  characters.sort((a, b) => a.characterId.localeCompare(b.characterId));
  for (const char of characters) {
    const threads = await facade.chat.listThreads(char.characterId);
    threads.sort((a, b) => a.id.localeCompare(b.id));
    for (const thread of threads) {
      const partIds = Object.values(thread.partitions)
        .map((p) => p.partitionId.toLowerCase())
        .sort();
      for (const partId of partIds) {
        scopes.push({ characterId: char.characterId, threadId: thread.id, partitionId: partId });
      }
    }
  }
  return { scopes, explicitSingle: false };
}

async function inspectBranchSummary(
  facade: PersistenceFacade,
  scope: BranchScopeRef,
  expectedAuthEpoch: number,
  signal: AbortSignal | undefined,
): Promise<PendingBranchSummary | null> {
  const result = await facade.coordinator.readBoth(
    {
      characterId: scope.characterId,
      threadId: scope.threadId,
      partitionId: scope.partitionId,
      subject: 'user',
      expectedAuthEpoch,
      ...(signal ? { isAuthorized: () => !signal.aborted } : {}),
    },
    (ctx) => {
      signal?.throwIfAborted();
      const digestedOrdinal = resolveDigestedOrdinal(
        ctx.snapshot.db,
        ctx.branchId,
        ctx.head.generation,
        ctx.branchSync?.processedCursorJson,
      );
      const countRow = ctx.snapshot.db
        .prepare(
          'SELECT COUNT(*) AS cnt FROM chat_message_index ' +
            'WHERE branch_id = ? AND generation = ? AND ordinal > ? AND collection_eligible = 1',
        )
        .get(ctx.branchId, ctx.head.generation, digestedOrdinal);
      const pendingCount = Number(countRow?.cnt ?? 0);
      if (pendingCount === 0) return null;

      const latestRow = ctx.snapshot.db
        .prepare(
          'SELECT ordinal, mid FROM chat_message_index ' +
            'WHERE branch_id = ? AND generation = ? AND ordinal > ? AND collection_eligible = 1 ' +
            'ORDER BY ordinal DESC LIMIT 1',
        )
        .get(ctx.branchId, ctx.head.generation, digestedOrdinal);
      if (!latestRow) return null;

      return {
        characterId: scope.characterId,
        threadId: scope.threadId,
        partitionId: scope.partitionId,
        pendingCount,
        latestOrdinal: Number(latestRow.ordinal),
        latestMid: String(latestRow.mid),
      };
    },
  );

  if (result.status === 'degraded') {
    throwForDegradedRead(result.reason);
  }
  return result.value;
}

async function readMessagesFromPages(
  facade: PersistenceFacade,
  scope: BranchScopeRef,
  head: HostHead,
  rows: PendingIndexRow[],
  signal: AbortSignal | undefined,
): Promise<Array<{ mid: string; ordinal: number; role: 'user' | 'assistant'; text: string; createdAt: string }> | null> {
  const byOrdinal = new Map<number, StoredMessage>();
  const missingOrdinals = rows.filter((r) => r.text === undefined).map((r) => r.ordinal);
  if (missingOrdinals.length > 0) {
    let idx = 0;
    while (idx < missingOrdinals.length) {
      signal?.throwIfAborted();
      const chunkStart = missingOrdinals[idx];
      let chunkEnd = chunkStart;
      while (
        idx + 1 < missingOrdinals.length &&
        missingOrdinals[idx + 1] - chunkStart < MAX_READ_PAGE_LIMIT
      ) {
        idx++;
        chunkEnd = missingOrdinals[idx];
      }
      const pageLimit = chunkEnd - chunkStart + 1;
      const page = await facade.chat.readPage(
        scope.characterId,
        scope.threadId,
        scope.partitionId,
        chunkEnd + 1,
        pageLimit,
      );
      if (page.generation !== head.generation || page.revisionToken !== head.revisionToken) {
        return null;
      }
      for (let i = 0; i < page.messages.length; i++) {
        byOrdinal.set(page.start + i, page.messages[i]);
      }
      idx++;
    }
  }

  const out: Array<{ mid: string; ordinal: number; role: 'user' | 'assistant'; text: string; createdAt: string }> = [];
  for (const row of rows) {
    if (row.text !== undefined) {
      out.push({
        mid: row.mid,
        ordinal: row.ordinal,
        role: row.role,
        text: row.text,
        createdAt: row.createdAt,
      });
      continue;
    }
    const fetched = byOrdinal.get(row.ordinal);
    if (!fetched || fetched.mid !== row.mid) {
      return null;
    }
    out.push({
      mid: fetched.mid,
      ordinal: row.ordinal,
      role: fetched.role,
      text: fetched.text,
      createdAt: fetched.createdAt,
    });
  }
  return out;
}

async function readBranchDetail(
  facade: PersistenceFacade,
  scope: BranchScopeRef,
  limit: number,
  expectedAuthEpoch: number,
  signal: AbortSignal | undefined,
): Promise<{
  branchId: string;
  evidenceVersion: number;
  head: HostHead;
  branchPendingCount: number;
  messages: Array<{ mid: string; ordinal: number; role: 'user' | 'assistant'; text: string; createdAt: string }>;
  activeCommitments: ActiveCommitmentSummary[];
}> {
  for (let attempt = 1; attempt <= MAX_PENDING_READ_RETRIES; attempt++) {
    signal?.throwIfAborted();
    const readResult = await facade.coordinator.readBoth(
      {
        characterId: scope.characterId,
        threadId: scope.threadId,
        partitionId: scope.partitionId,
        subject: 'user',
        expectedAuthEpoch,
        ...(signal ? { isAuthorized: () => !signal.aborted } : {}),
      },
      (ctx) => {
        signal?.throwIfAborted();
        const digestedOrdinal = resolveDigestedOrdinal(
          ctx.snapshot.db,
          ctx.branchId,
          ctx.head.generation,
          ctx.branchSync?.processedCursorJson,
        );
        const countRow = ctx.snapshot.db
          .prepare(
            'SELECT COUNT(*) AS cnt FROM chat_message_index ' +
              'WHERE branch_id = ? AND generation = ? AND ordinal > ? AND collection_eligible = 1',
          )
          .get(ctx.branchId, ctx.head.generation, digestedOrdinal);
        const branchPendingCount = Number(countRow?.cnt ?? 0);

        const activeByMid = new Map(ctx.activeMessages.map((msg) => [msg.mid, msg]));
        const indexRows = branchPendingCount === 0
          ? []
          : ctx.snapshot.db
              .prepare(
                'SELECT mid, ordinal, role, created_at FROM chat_message_index ' +
                  'WHERE branch_id = ? AND generation = ? AND ordinal > ? AND collection_eligible = 1 ' +
                  'ORDER BY ordinal ASC LIMIT ?',
              )
              .all(ctx.branchId, ctx.head.generation, digestedOrdinal, limit);

        const pendingRows: PendingIndexRow[] = indexRows.map((row) => {
          const mid = String(row.mid);
          const active = activeByMid.get(mid);
          return {
            mid,
            ordinal: Number(row.ordinal),
            role: String(row.role) as 'user' | 'assistant',
            createdAt: String(row.created_at),
            ...(active ? { text: active.text } : {}),
          };
        });

        const activeCommitments = loadActiveCommitments(
          ctx.snapshot.db,
          ctx.branchId,
          ctx.head.generation,
          'user',
        );

        return {
          branchPendingCount,
          pendingRows,
          activeCommitments,
        };
      },
    );

    if (readResult.status === 'degraded') {
      throwForDegradedRead(readResult.reason);
    }

    const messages = await readMessagesFromPages(
      facade,
      scope,
      readResult.head,
      readResult.value.pendingRows,
      signal,
    );
    if (messages !== null) {
      return {
        branchId: readResult.branchId,
        evidenceVersion: readResult.evidenceVersion,
        head: readResult.head,
        branchPendingCount: readResult.value.branchPendingCount,
        messages,
        activeCommitments: readResult.value.activeCommitments,
      };
    }
  }

  throw new McpToolError(
    'THREAD_CHANGED',
    'Thread state changed while reading archived pending turns; retry.',
    { retryable: true },
  );
}

/**
 * Registers asynchronous turn-append, pending-turn inspection, and digest-cursor advancement tools.
 */
export function registerDigestTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, safeMode, executeTool } = ctx;

  server.registerTool(
    'append_turn',
    {
      title: 'Append Turn',
      description:
        'Atomically append one completed user+assistant conversation turn to the JSON chat store without running memory extraction. Use in foreground conversation turns for millisecond latency.',
      inputSchema: AppendTurnInputSchema,
      outputSchema: AppendTurnOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const scope = await resolveThreadScope(facade, args.characterId, args.threadId, args.partitionId);
        signal?.throwIfAborted();
        const result = await facade.chat.publishTurn({
          characterId: scope.characterId,
          threadId: scope.threadId,
          partitionId: scope.partitionId,
          userText: args.userText,
          assistantText: args.assistantText,
          collectionEligible: true,
          ...(args.expectedGeneration !== undefined ? { expectedGeneration: args.expectedGeneration } : {}),
          ...(args.expectedRevisionSeq !== undefined ? { expectedRevisionSeq: args.expectedRevisionSeq } : {}),
          ...(args.expectedRevisionToken !== undefined
            ? { expectedRevisionToken: args.expectedRevisionToken }
            : {}),
          signal,
        });
        return {
          head: result.head,
          userMid: result.userMid,
          assistantMid: result.assistantMid,
        };
      }, reqCtx.mcpReq.signal),
  );

  server.registerTool(
    'get_pending_turns',
    {
      title: 'Get Pending Turns',
      description:
        'Inspect undigested chat turns via read_both() against branch_sync.processed_cursor_json. Use summaryOnly: true for lightweight periodic polling, or summaryOnly: false to fetch incremental messages, head, evidenceVersion, and activeCommitments for batch memory digestion.',
      inputSchema: GetPendingTurnsInputSchema,
      outputSchema: GetPendingTurnsOutputSchema,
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
        signal?.throwIfAborted();
        const { scopes, explicitSingle } = await enumerateScopes(
          facade,
          args.characterId,
          args.threadId,
          args.partitionId,
        );

        const branches: PendingBranchSummary[] = [];
        for (const scope of scopes) {
          signal?.throwIfAborted();
          const summary = await inspectBranchSummary(facade, scope, authorizedMeta.authEpoch, signal);
          if (summary) branches.push(summary);
        }
        const totalPending = branches.reduce((sum, item) => sum + item.pendingCount, 0);

        if (args.summaryOnly) {
          const currentMeta = await facade.readInstanceMeta();
          signal?.throwIfAborted();
          if (
            authorizedMeta.authEpoch !== currentMeta.authEpoch ||
            authorizedMeta.storeInstanceId !== currentMeta.storeInstanceId
          ) {
            throw new McpToolError('AUTH_REVOKED', 'Pending turns authorization changed before delivery.');
          }
          return {
            hasPending: totalPending > 0,
            pendingCount: totalPending,
            branches,
          };
        }

        let detailScope: BranchScopeRef | null = null;
        if (explicitSingle) {
          detailScope = scopes[0];
        } else if (branches.length > 0) {
          detailScope = {
            characterId: branches[0].characterId,
            threadId: branches[0].threadId,
            partitionId: branches[0].partitionId,
          };
        } else if (args.characterId !== undefined && scopes.length > 0) {
          detailScope = scopes[0];
        }

        if (!detailScope) {
          const currentMeta = await facade.readInstanceMeta();
          signal?.throwIfAborted();
          if (
            authorizedMeta.authEpoch !== currentMeta.authEpoch ||
            authorizedMeta.storeInstanceId !== currentMeta.storeInstanceId
          ) {
            throw new McpToolError('AUTH_REVOKED', 'Pending turns authorization changed before delivery.');
          }
          return {
            hasPending: false,
            pendingCount: 0,
            branches: [],
            hasMore: false,
            messages: [],
            activeCommitments: [],
          };
        }

        const detail = await readBranchDetail(
          facade,
          detailScope,
          args.limit,
          authorizedMeta.authEpoch,
          signal,
        );

        const currentMeta = await facade.readInstanceMeta();
        signal?.throwIfAborted();
        if (
          authorizedMeta.authEpoch !== currentMeta.authEpoch ||
          authorizedMeta.storeInstanceId !== currentMeta.storeInstanceId
        ) {
          throw new McpToolError('AUTH_REVOKED', 'Pending turns authorization changed before delivery.');
        }

        return {
          hasPending: totalPending > 0,
          pendingCount: totalPending,
          branches,
          branchId: detail.branchId,
          characterId: detailScope.characterId,
          threadId: detailScope.threadId,
          partitionId: detailScope.partitionId,
          evidenceVersion: detail.evidenceVersion,
          head: detail.head,
          hasMore: detail.branchPendingCount > detail.messages.length,
          messages: detail.messages,
          activeCommitments: detail.activeCommitments,
        };
      }, reqCtx.mcpReq.signal),
  );

  server.registerTool(
    'mark_turns_digested',
    {
      title: 'Mark Turns Digested',
      description:
        'Advance the digest cursor (digestGeneration, digestLastOrdinal, digestLastMid) inside branch_sync.processed_cursor_json under thread fence and SQLite transaction, even when a batch contained only small talk and no propose_memory calls.',
      inputSchema: MarkTurnsDigestedInputSchema,
      outputSchema: MarkTurnsDigestedOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const clientSource = resolveClientSource(server, reqCtx);
        const scope = await resolveThreadScope(facade, args.characterId, args.threadId, args.partitionId);
        const branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
        signal?.throwIfAborted();

        return facade.withFence({ threads: [scope.threadId] }, async () => {
          signal?.throwIfAborted();
          const head = await facade.chat.readHead(scope.characterId, scope.threadId, scope.partitionId);
          if (args.generation !== head.generation) {
            throw new McpToolError(
              'THREAD_CHANGED',
              'Partition generation changed; refresh pending turns before marking digested.',
              { retryable: true, field: 'generation' },
            );
          }

          let needReconcile = false;
          const probe = facade.memory.openReadSnapshot(branchId);
          try {
            if (probe.storeInstanceId !== head.storeInstanceId) {
              throw new McpToolError(
                'STORE_INSTANCE_MISMATCH',
                'Store instance changed; refresh runtime status and retry.',
                { retryable: true },
              );
            }
            const sync = probe.readBranchSync();
            const watermark = probe.readWatermark();
            needReconcile =
              !sync ||
              sync.syncedGeneration !== head.generation ||
              sync.syncedRevisionSeq !== head.revisionSeq ||
              sync.syncedRevisionToken !== head.revisionToken ||
              sync.lastAuthEpoch !== head.authEpoch ||
              !watermark ||
              watermark.status !== 'clean' ||
              watermark.indexedGeneration !== head.generation ||
              watermark.indexedRevisionSeq !== head.revisionSeq ||
              watermark.indexedRevisionToken !== head.revisionToken;
          } finally {
            probe.close();
          }

          if (needReconcile) {
            await facade.coordinator.reconcileBranch(branchId, { source: clientSource });
          }

          signal?.throwIfAborted();
          const checkSnap = facade.memory.openReadSnapshot(branchId);
          try {
            const msgRow = checkSnap.db
              .prepare(
                'SELECT ordinal FROM chat_message_index WHERE branch_id = ? AND generation = ? AND mid = ?',
              )
              .get(branchId, args.generation, args.lastMid);
            if (!msgRow) {
              throw new McpToolError('MESSAGE_NOT_FOUND', 'Target message not found in current generation.', {
                field: 'lastMid',
              });
            }
            if (Number(msgRow.ordinal) !== args.lastOrdinal) {
              throw new McpToolError('INVALID_INPUT', 'lastOrdinal does not match lastMid.', {
                field: 'lastOrdinal',
              });
            }

            const existingSync = checkSnap.readBranchSync();
            const existingCursor = parseCursorObject(existingSync?.processedCursorJson) as DigestCursorState;
            if (
              existingCursor.digestGeneration === args.generation &&
              typeof existingCursor.digestLastOrdinal === 'number' &&
              Number.isInteger(existingCursor.digestLastOrdinal) &&
              existingCursor.digestLastOrdinal >= args.lastOrdinal &&
              typeof existingCursor.digestLastMid === 'string'
            ) {
              return {
                branchId,
                characterId: scope.characterId,
                threadId: scope.threadId,
                partitionId: scope.partitionId,
                generation: args.generation,
                lastOrdinal: existingCursor.digestLastOrdinal,
                lastMid: existingCursor.digestLastMid,
                updated: false,
                evidenceVersion: checkSnap.evidenceVersion,
              };
            }
          } finally {
            checkSnap.close();
          }

          signal?.throwIfAborted();
          const now = new Date().toISOString();
          const txResult = await facade.memory.commitLedgerTx(
            (tx) => {
              tx.db
                .prepare(
                  'INSERT OR IGNORE INTO branches (branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at) ' +
                    'VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)',
                )
                .run(branchId, scope.characterId, scope.partitionId, scope.threadId, now);

              const msgRow = tx.db
                .prepare(
                  'SELECT ordinal FROM chat_message_index WHERE branch_id = ? AND generation = ? AND mid = ?',
                )
                .get(branchId, args.generation, args.lastMid);
              if (!msgRow) {
                throw new McpToolError('MESSAGE_NOT_FOUND', 'Target message not found in current generation.', {
                  field: 'lastMid',
                });
              }
              if (Number(msgRow.ordinal) !== args.lastOrdinal) {
                throw new McpToolError('INVALID_INPUT', 'lastOrdinal does not match lastMid.', {
                  field: 'lastOrdinal',
                });
              }

              const prevRow = tx.db
                .prepare('SELECT processed_cursor_json FROM branch_sync WHERE branch_id = ?')
                .get(branchId);
              const existingCursor = parseCursorObject(
                prevRow ? String(prevRow.processed_cursor_json) : null,
              ) as DigestCursorState;

              if (
                existingCursor.digestGeneration === args.generation &&
                typeof existingCursor.digestLastOrdinal === 'number' &&
                Number.isInteger(existingCursor.digestLastOrdinal) &&
                existingCursor.digestLastOrdinal >= args.lastOrdinal &&
                typeof existingCursor.digestLastMid === 'string'
              ) {
                return {
                  lastOrdinal: existingCursor.digestLastOrdinal,
                  lastMid: existingCursor.digestLastMid,
                  updated: false,
                };
              }

              const nextCursor = JSON.stringify({
                ...existingCursor,
                authEpoch: head.authEpoch,
                digestGeneration: args.generation,
                digestLastOrdinal: args.lastOrdinal,
                digestLastMid: args.lastMid,
                digestUpdatedAt: now,
              });

              tx.db
                .prepare(
                  'INSERT INTO branch_sync ' +
                    '(branch_id, synced_generation, synced_revision_seq, synced_revision_token, last_auth_epoch, processed_cursor_json, updated_version) ' +
                    'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
                    'ON CONFLICT(branch_id) DO UPDATE SET ' +
                    'synced_generation = excluded.synced_generation, ' +
                    'synced_revision_seq = excluded.synced_revision_seq, ' +
                    'synced_revision_token = excluded.synced_revision_token, ' +
                    'last_auth_epoch = excluded.last_auth_epoch, ' +
                    'processed_cursor_json = excluded.processed_cursor_json, ' +
                    'updated_version = excluded.updated_version',
                )
                .run(
                  branchId,
                  head.generation,
                  head.revisionSeq,
                  head.revisionToken,
                  head.authEpoch,
                  nextCursor,
                  tx.evidenceVersion,
                );

              return {
                lastOrdinal: args.lastOrdinal,
                lastMid: args.lastMid,
                updated: true,
              };
            },
            {
              source: clientSource,
              branchId,
              opKind: 'maintenance',
              createdAt: now,
            },
          );

          return {
            branchId,
            characterId: scope.characterId,
            threadId: scope.threadId,
            partitionId: scope.partitionId,
            generation: args.generation,
            lastOrdinal: txResult.value.lastOrdinal,
            lastMid: txResult.value.lastMid,
            updated: txResult.value.updated,
            evidenceVersion: txResult.evidenceVersion,
          };
        });
      }, reqCtx.mcpReq.signal),
  );
}
