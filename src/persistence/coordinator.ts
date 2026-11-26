import type { DatabaseSync } from 'node:sqlite';
import { applyExperienceInvalidations, collectHardProofCascadeInvalidations } from './invalidation.ts';
import { formatBranchId, type IndexSyncService, parseBranchId } from './index-sync.ts';
import type { JsonChatStore } from './json-chat-store.ts';
import type { LockFence } from './locks.ts';
import { readBranchSyncFromDb, readWatermarkFromDb, type SqliteLedgerStore } from './sqlite-ledger-store.ts';
import {
  type BranchSyncRecord,
  type ConsistencyCoordinator,
  type DegradedReason,
  type HostHead,
  type InvalidationReason,
  type ReconcileOptions,
  type ReconcileOutcome,
  type VerifiedReadContext,
  type VerifiedReadResult,
  type VerifiedReadScope,
  PersistenceError,
  persistenceError,
} from './types.ts';

const DEFAULT_MAX_READ_RETRIES = 3;

interface AncestorLink {
  branchId: string;
  forkStoryTurn: number | null;
}

function readAncestors(db: DatabaseSync, branchId: string): AncestorLink[] | null {
  const parentOf = db.prepare(
    'SELECT child.parent_branch_id, child.fork_story_turn FROM branches child ' +
      'JOIN branches parent ON parent.branch_id = child.parent_branch_id AND parent.hidden = 0 ' +
      'WHERE child.branch_id = ? AND child.hidden = 0',
  );
  const ancestors: AncestorLink[] = [];
  const visited = new Set([branchId]);
  let cursor = branchId;
  for (let row = parentOf.get(cursor); row; row = parentOf.get(cursor)) {
    cursor = String(row.parent_branch_id);
    if (visited.has(cursor)) return null;
    visited.add(cursor);
    ancestors.push({
      branchId: cursor,
      forkStoryTurn: row.fork_story_turn === null ? null : Number(row.fork_story_turn),
    });
  }
  return ancestors;
}

function sameAncestors(a: AncestorLink[], b: AncestorLink[] | null): boolean {
  return b !== null && a.length === b.length && a.every((ancestor, i) =>
    ancestor.branchId === b[i].branchId && ancestor.forkStoryTurn === b[i].forkStoryTurn);
}

function headsEqual(a: HostHead, b: HostHead): boolean {
  return (
    a.storeInstanceId === b.storeInstanceId &&
    a.characterId === b.characterId &&
    a.threadId === b.threadId &&
    a.partitionId === b.partitionId &&
    a.generation === b.generation &&
    a.revisionSeq === b.revisionSeq &&
    // Strictly compare opaque revisionToken identity, never lexicographical ordering.
    a.revisionToken === b.revisionToken &&
    a.authEpoch === b.authEpoch
  );
}

function isBranchSyncBehindHead(
  db: DatabaseSync,
  branchId: string,
  head: HostHead,
  branchSync: BranchSyncRecord | null = readBranchSyncFromDb(db, branchId),
): boolean {
  if (!branchSync) {
    return head.revisionSeq > 1 || head.generation > 1 || Boolean(db
      .prepare('SELECT 1 FROM experiences WHERE branch_id = ? AND host_mid IS NOT NULL AND invalidated = 0 LIMIT 1')
      .get(branchId));
  }
  return (
    branchSync.syncedGeneration !== head.generation ||
    branchSync.syncedRevisionSeq !== head.revisionSeq ||
    branchSync.syncedRevisionToken !== head.revisionToken ||
    branchSync.lastAuthEpoch !== head.authEpoch
  );
}

function isWatermarkBehindHead(
  watermark: ReturnType<ReturnType<SqliteLedgerStore['openReadSnapshot']>['readWatermark']>,
  head: HostHead,
): boolean {
  return (
    watermark === null ||
    watermark.status !== 'clean' ||
    watermark.indexedGeneration !== head.generation ||
    watermark.indexedRevisionSeq !== head.revisionSeq ||
    watermark.indexedRevisionToken !== head.revisionToken
  );
}

export function createConsistencyCoordinator(
  chatStore: JsonChatStore,
  ledgerStore: SqliteLedgerStore,
  indexSync: IndexSyncService,
  locks: LockFence,
  options: { maxReadRetries?: number; activeWindowLimit?: number } = {},
): ConsistencyCoordinator {
  const maxRetries = options.maxReadRetries ?? DEFAULT_MAX_READ_RETRIES;

  async function reconcileLocked(branchId: string, options: ReconcileOptions): Promise<ReconcileOutcome> {
    const { characterId, partitionId, threadId } = parseBranchId(branchId);
    const timeline = await chatStore.readPartitionTimeline(characterId, threadId, partitionId);
    const { head, partition, shards } = timeline;

    await indexSync.ensureBranchIndexed(branchId, head);

    const now = new Date().toISOString();
    const activeMidSet = new Set<string>();
    let hasUncollectedMessages = false;

    for (const { messages } of shards) {
      for (const msg of messages) {
        activeMidSet.add(msg.mid);
        if (!msg.collectionEligible) hasUncollectedMessages = true;
      }
    }
    for (const msg of partition.messages) {
      activeMidSet.add(msg.mid);
      if (!msg.collectionEligible) hasUncollectedMessages = true;
    }

    const indexedMessages = activeMidSet.size;

    return ledgerStore.runWriteTx((db) => {
      db.prepare(
        'INSERT OR IGNORE INTO branches (branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at) ' +
          'VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)',
      ).run(branchId, characterId, partitionId, threadId, now);

      const prevRow = db
        .prepare(
          'SELECT synced_generation, synced_revision_seq, synced_revision_token, last_auth_epoch, processed_cursor_json, updated_version ' +
            'FROM branch_sync WHERE branch_id = ?',
        )
        .get(branchId);

      const previousHead = prevRow
        ? {
            generation: Number(prevRow.synced_generation),
            revisionSeq: Number(prevRow.synced_revision_seq),
            revisionToken:
              prevRow.synced_revision_token === null ? null : String(prevRow.synced_revision_token),
          }
        : null;

      const hadLag =
        !prevRow ||
        Number(prevRow.synced_generation) !== head.generation ||
        Number(prevRow.synced_revision_seq) !== head.revisionSeq ||
        (prevRow.synced_revision_token === null ? null : String(prevRow.synced_revision_token)) !==
          head.revisionToken ||
        Number(prevRow.last_auth_epoch) !== head.authEpoch;

      const expRows = db
        .prepare(
          'SELECT id, origin_kind, host_generation, host_mid, long_term_scope ' +
            'FROM experiences WHERE branch_id = ? AND invalidated = 0',
        )
        .all(branchId);

      const directInvalidated = new Map<string, InvalidationReason>();
      for (const row of expRows) {
        const id = String(row.id);
        const hostMid = row.host_mid === null ? null : String(row.host_mid);
        const hostGen = row.host_generation === null ? null : Number(row.host_generation);

        if (hostMid === null) {
          const retiredGeneration = hostGen === null && options.resetPublished
            ? head.generation - 1
            : hostGen ?? previousHead?.generation ?? 1;
          if (row.long_term_scope === 'branch' && retiredGeneration < head.generation) {
            directInvalidated.set(id, 'reset');
          }
        } else if (hostGen !== head.generation) {
          directInvalidated.set(id, 'reset');
        } else if (!activeMidSet.has(hostMid)) {
          directInvalidated.set(id, 'truncate');
        }
      }

      const toInvalidate = collectHardProofCascadeInvalidations(db, directInvalidated);
      let commitVersion: number | null = null;
      let invalidatedExperienceIds: string[] = [];

      if (toInvalidate.size > 0) {
        const commitRes = db
          .prepare('INSERT INTO commits (source, branch_id, op_kind, created_at) VALUES (?, ?, ?, ?)')
          .run(options.source ?? 'system:repair', branchId, 'repair', now);
        commitVersion = Number(commitRes.lastInsertRowid);
        invalidatedExperienceIds = applyExperienceInvalidations(db, commitVersion, toInvalidate);
      }

      const maxVersion =
        commitVersion ??
        Number(db.prepare('SELECT COALESCE(MAX(evidence_version), 0) AS v FROM commits').get()?.v ?? 0);

      let preservedDigest: Record<string, unknown> = {};
      if (prevRow?.processed_cursor_json) {
        try {
          const prevCursor = JSON.parse(String(prevRow.processed_cursor_json)) as Record<string, unknown>;
          if (
            prevCursor &&
            typeof prevCursor === 'object' &&
            prevCursor.digestGeneration === head.generation &&
            typeof prevCursor.digestLastOrdinal === 'number' &&
            Number.isInteger(prevCursor.digestLastOrdinal) &&
            prevCursor.digestLastOrdinal >= 0 &&
            typeof prevCursor.digestLastMid === 'string' &&
            activeMidSet.has(prevCursor.digestLastMid)
          ) {
            preservedDigest = {
              digestGeneration: prevCursor.digestGeneration,
              digestLastOrdinal: prevCursor.digestLastOrdinal,
              digestLastMid: prevCursor.digestLastMid,
              ...(typeof prevCursor.digestUpdatedAt === 'string'
                ? { digestUpdatedAt: prevCursor.digestUpdatedAt }
                : {}),
            };
          }
        } catch {
          // Ignore malformed legacy cursor JSON and overwrite cleanly.
        }
      }

      const cursorSummary = JSON.stringify({
        ...preservedDigest,
        authEpoch: head.authEpoch,
        skippedUncollected: hasUncollectedMessages,
        reconciledAt: now,
      });

      db.prepare(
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
      ).run(
        branchId,
        head.generation,
        head.revisionSeq,
        head.revisionToken,
        head.authEpoch,
        cursorSummary,
        maxVersion,
      );

      const status: ReconcileOutcome['status'] =
        invalidatedExperienceIds.length > 0 ? 'repaired' : hadLag ? 'synced' : 'noop';
      const preservedIndependentIds = expRows
        .filter((row) => row.origin_kind === 'mcp_independent' && !toInvalidate.has(String(row.id)))
        .map((row) => String(row.id));

      return {
        branchId,
        status,
        previousHead,
        currentHead: head,
        indexedMessages,
        invalidatedExperienceIds,
        preservedIndependentIds,
        evidenceVersion: commitVersion,
      };
    });
  }

  async function reconcileBranch(
    branchId: string,
    options: ReconcileOptions = {},
  ): Promise<ReconcileOutcome> {
    const { threadId } = parseBranchId(branchId);
    if (locks.isThreadHeldInContext(threadId)) {
      return reconcileLocked(branchId, options);
    }
    if (options.resetPublished) {
      throw persistenceError('LOCK_ORDER_VIOLATION', 'Reconcile a just-published reset under its thread fence.');
    }
    return locks.withFence({ threads: [threadId] }, () => reconcileLocked(branchId, options));
  }

  async function readBoth<T>(
    scope: VerifiedReadScope,
    evaluate: (ctx: VerifiedReadContext) => T,
  ): Promise<VerifiedReadResult<T>> {
    const branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
    const readHead = () => chatStore.readHead(scope.characterId, scope.threadId, scope.partitionId);
    const totalAttempts = 1 + Math.max(0, maxRetries);
    let expectedAuthEpoch = scope.expectedAuthEpoch;
    let lastHead = await readHead();
    let exhaustedReason: DegradedReason = 'head_unstable';

    const degrade = (reason: DegradedReason, head: HostHead, attempts: number): VerifiedReadResult<T> => ({
      status: 'degraded',
      reason,
      head,
      branchId,
      attempts,
      independentOnly: true,
      value: null,
    });

    async function readAncestorHeads(ancestors: AncestorLink[]): Promise<HostHead[] | null> {
      try {
        return await Promise.all(ancestors.map(({ branchId: ancestorId }) => {
          const ancestor = parseBranchId(ancestorId);
          return chatStore.readHead(ancestor.characterId, ancestor.threadId, ancestor.partitionId);
        }));
      } catch (cause) {
        if (cause instanceof PersistenceError &&
            (cause.code === 'CHARACTER_NOT_FOUND' || cause.code === 'THREAD_NOT_FOUND' || cause.code === 'PARTITION_NOT_FOUND')) {
          return null;
        }
        throw cause;
      }
    }

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      // Pin the authorization epoch to the request so concurrency retries cannot
      // upgrade a revoked request into one authorized under a newer epoch.
      const h0 = lastHead;
      expectedAuthEpoch ??= h0.authEpoch;
      if (h0.authEpoch !== expectedAuthEpoch || (scope.isAuthorized && !await scope.isAuthorized(h0))) {
        return degrade('auth_revoked', h0, attempt);
      }

      try {
        await ledgerStore.ensureOpen();
      } catch (cause) {
        if (!(cause instanceof PersistenceError) || cause.code !== 'STORE_INSTANCE_MISMATCH') throw cause;
        const current = await readHead();
        return degrade(current.authEpoch !== expectedAuthEpoch ? 'auth_revoked' : 'store_instance_mismatch', current, attempt);
      }
      const probe = ledgerStore.openReadSnapshot(branchId);
      let needIndexSync: boolean;
      let needReconcile: boolean;
      let ancestors: AncestorLink[] | null;
      try {
        if (probe.storeInstanceId !== h0.storeInstanceId) {
          return degrade('store_instance_mismatch', h0, attempt);
        }
        needIndexSync = isWatermarkBehindHead(probe.readWatermark(), h0);
        needReconcile = isBranchSyncBehindHead(probe.db, branchId, h0);
        ancestors = readAncestors(probe.db, branchId);
      } finally {
        probe.close();
      }

      if (ancestors === null) return degrade('branch_sync_stale', h0, attempt);
      const ancestorHeads = await readAncestorHeads(ancestors);
      if (ancestorHeads === null) return degrade('branch_sync_stale', h0, attempt);
      if (ancestorHeads.some((head) => head.authEpoch !== expectedAuthEpoch)) {
        return degrade('auth_revoked', await readHead(), attempt);
      }
      if (ancestorHeads.some((head) => head.storeInstanceId !== h0.storeInstanceId)) {
        return degrade('store_instance_mismatch', await readHead(), attempt);
      }

      try {
        for (const [i, ancestor] of ancestors.entries()) {
          const ancestorId = ancestor.branchId;
          const ancestorHead = ancestorHeads[i];
          const ancestorProbe = ledgerStore.openReadSnapshot(ancestorId);
          let reconcileAncestor: boolean;
          let indexAncestor: boolean;
          try {
            reconcileAncestor = isBranchSyncBehindHead(ancestorProbe.db, ancestorId, ancestorHead);
            indexAncestor = isWatermarkBehindHead(ancestorProbe.readWatermark(), ancestorHead);
          } finally {
            ancestorProbe.close();
          }
          if (reconcileAncestor) await reconcileBranch(ancestorId);
          else if (indexAncestor) await indexSync.ensureBranchIndexed(ancestorId, ancestorHead);
        }

        // Ordinary repair at H0 does not consume a concurrency retry.
        if (needReconcile) await reconcileBranch(branchId);
        else if (needIndexSync) await indexSync.ensureBranchIndexed(branchId, h0);
      } catch (cause) {
        if (!(cause instanceof PersistenceError) || cause.code !== 'CHARACTER_BUSY') throw cause;
        lastHead = await readHead();
        if (lastHead.authEpoch !== expectedAuthEpoch) return degrade('auth_revoked', lastHead, attempt);
        exhaustedReason = 'head_unstable';
        continue;
      }

      const activeWindow = await chatStore.readActiveWindow(
        scope.characterId,
        scope.threadId,
        scope.partitionId,
      );
      lastHead = activeWindow.head;
      if (lastHead.authEpoch !== expectedAuthEpoch) return degrade('auth_revoked', lastHead, attempt);
      if (!headsEqual(lastHead, h0)) {
        exhaustedReason = 'head_unstable';
        continue;
      }

      const snapshot = ledgerStore.openReadSnapshot(branchId);
      let evaluated: { value: T; version: number } | undefined;
      try {
        if (snapshot.storeInstanceId !== h0.storeInstanceId) {
          return degrade('store_instance_mismatch', h0, attempt);
        }
        const branchSync = snapshot.readBranchSync();
        const indexWatermark = snapshot.readWatermark();
        const lineageCurrent = sameAncestors(ancestors, readAncestors(snapshot.db, branchId)) &&
          ancestors.every(({ branchId: ancestorId }, i) =>
            !isBranchSyncBehindHead(snapshot.db, ancestorId, ancestorHeads[i]) &&
            !isWatermarkBehindHead(readWatermarkFromDb(snapshot.db, ancestorId), ancestorHeads[i]));
        if (lineageCurrent && !isBranchSyncBehindHead(snapshot.db, branchId, h0, branchSync) &&
            !isWatermarkBehindHead(indexWatermark, h0)) {
          evaluated = {
            version: snapshot.evidenceVersion,
            value: evaluate({
              head: h0,
              branchId,
              subject: scope.subject,
              ...(scope.viewpoint === undefined ? {} : { viewpoint: scope.viewpoint }),
              evidenceVersion: snapshot.evidenceVersion,
              snapshot,
              activeMessages: activeWindow.messages,
              branchSync,
              indexWatermark,
            }),
          };
        }
      } finally {
        snapshot.close();
      }

      const finalAncestorHeads = await readAncestorHeads(ancestors);
      const h1 = await readHead();
      lastHead = h1;
      if (h1.authEpoch !== expectedAuthEpoch ||
          finalAncestorHeads?.some((head) => head.authEpoch !== expectedAuthEpoch) ||
          (scope.isAuthorized && !await scope.isAuthorized(h1))) {
        return degrade('auth_revoked', h1, attempt);
      }
      if (scope.isAuthorized) {
        const latest = await chatStore.readInstanceMeta();
        if (latest.authEpoch !== expectedAuthEpoch) {
          return degrade('auth_revoked', { ...h1, ...latest }, attempt);
        }
        if (latest.storeInstanceId !== h1.storeInstanceId) {
          return degrade('store_instance_mismatch', h1, attempt);
        }
      }
      if (!headsEqual(h0, h1) || finalAncestorHeads === null ||
          finalAncestorHeads.some((head, i) => !headsEqual(ancestorHeads[i], head))) {
        exhaustedReason = 'head_unstable';
        continue;
      }
      if (!evaluated) {
        exhaustedReason = 'branch_sync_stale';
        continue;
      }
      return {
        status: 'verified',
        head: h1,
        branchId,
        evidenceVersion: evaluated.version,
        attempts: attempt,
        value: evaluated.value,
      };
    }

    return degrade(exhaustedReason, lastHead, totalAttempts);
  }

  return {
    readBoth,
    reconcileBranch,
  };
}
