import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from './atomic-json.ts';
import { rebuildRecallSubstringIndex } from './recall-substring-index.ts';
import { normalizePartitionId } from './json-chat-store.ts';
import type {
  CommittedMutationPayload,
  CommittedTurnPayload,
  JsonChatStore,
  PartitionTimelineSnapshot,
} from './json-chat-store.ts';
import type { LockFence } from './locks.ts';
import {
  buildSearchTokens,
  containsQueryGrams,
  escapeFtsPhrase,
  extractSearchBigrams,
} from './search-tokens.ts';
import type { SqliteLedgerStore } from './sqlite-ledger-store.ts';
import {
  type ChatMessageIndexEntry,
  type HostHead,
  type IndexLocationKind,
  type IndexSyncStatus,
  type IndexSyncWatermark,
  type MessageRole,
  type SearchHit,
  type StoredMessage,
  type VisibleSearchQuery,
  persistenceError,
} from './types.ts';

export { escapeFtsPhrase, extractSearchBigrams };

export interface ParsedBranchId {
  characterId: string;
  partitionId: string;
  threadId: string;
}

export interface IndexSyncService {
  lookupMessageLocation(
    branchId: string,
    generation: number,
    mid: string,
  ): Promise<ChatMessageIndexEntry | null>;
  syncTurn(payload: CommittedTurnPayload): Promise<void>;
  syncMutation(payload: CommittedMutationPayload): Promise<string[]>;
  ensureBranchIndexed(branchId: string, hostHead: HostHead): Promise<void>;
  rebuildBranchIndex(branchId: string): Promise<void>;
  searchVisible(query: VisibleSearchQuery): Promise<SearchHit[]>;
}

export function formatBranchId(
  characterId: string,
  partitionId: string,
  threadId: string,
): string {
  return `${characterId.toLowerCase()}:${normalizePartitionId(partitionId)}:${threadId.toLowerCase()}`;
}

export function parseBranchId(branchId: string): ParsedBranchId {
  if (typeof branchId !== 'string') {
    throw persistenceError('INVALID_INPUT', 'branchId must be a string.');
  }
  const parts = branchId.split(':');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    throw persistenceError('INVALID_INPUT', `Invalid canonical branchId: ${branchId}`);
  }
  return {
    characterId: parts[0].toLowerCase(),
    partitionId: normalizePartitionId(parts[1]),
    threadId: parts[2].toLowerCase(),
  };
}

function upsertWatermarkInDb(
  db: DatabaseSync,
  branchId: string,
  generation: number,
  revisionSeq: number,
  revisionToken: string | null,
  status: IndexSyncStatus,
  updatedAt: string,
): void {
  db.prepare(
    'INSERT INTO index_sync_watermark ' +
      '(branch_id, indexed_generation, indexed_revision_seq, indexed_revision_token, status, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(branch_id) DO UPDATE SET ' +
      'indexed_generation = excluded.indexed_generation, ' +
      'indexed_revision_seq = excluded.indexed_revision_seq, ' +
      'indexed_revision_token = excluded.indexed_revision_token, ' +
      'status = excluded.status, ' +
      'updated_at = excluded.updated_at',
  ).run(branchId, generation, revisionSeq, revisionToken, status, updatedAt);
}

function insertChatMessageIndexRow(
  db: DatabaseSync,
  branchId: string,
  generation: number,
  msg: StoredMessage,
  ordinal: number,
  locationKind: IndexLocationKind,
  shardId: string | null,
): void {
  db.prepare(
    'INSERT INTO chat_message_index ' +
      '(branch_id, generation, mid, ordinal, location_kind, shard_id, role, content_sha256, auth_epoch, collection_eligible, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(branch_id, generation, mid) DO UPDATE SET ' +
      'ordinal = excluded.ordinal, ' +
      'location_kind = excluded.location_kind, ' +
      'shard_id = excluded.shard_id, ' +
      'role = excluded.role, ' +
      'content_sha256 = excluded.content_sha256, ' +
      'auth_epoch = excluded.auth_epoch, ' +
      'collection_eligible = excluded.collection_eligible, ' +
      'created_at = excluded.created_at',
  ).run(
    branchId,
    generation,
    msg.mid,
    ordinal,
    locationKind,
    shardId,
    msg.role,
    sha256Hex(msg.text),
    msg.authEpoch,
    msg.collectionEligible ? 1 : 0,
    msg.createdAt,
  );
}

function insertSearchDocument(
  db: DatabaseSync,
  branchId: string,
  docKind: 'chat' | 'experience',
  rawDocId: string,
  generation: number,
  occurredAt: number,
  body: string,
): void {
  const ftsDocId = `${docKind === 'chat' ? 'chat' : 'exp'}:${rawDocId}`;
  db.prepare(
    'INSERT INTO chat_search_fts (doc_id, branch_id, doc_kind, generation, occurred_at, body) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ftsDocId, branchId, docKind, generation, occurredAt, body.normalize('NFKC'));

  const insertGram = db.prepare(
    'INSERT OR IGNORE INTO search_bigrams (branch_id, gram, doc_kind, doc_id, generation, occurred_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const gram of extractSearchBigrams(body)) {
    insertGram.run(branchId, gram, docKind, rawDocId, generation, occurredAt);
  }
}

function deleteSearchDocument(
  db: DatabaseSync,
  branchId: string,
  docKind: 'chat' | 'experience',
  rawDocId: string,
): void {
  const ftsDocId = `${docKind === 'chat' ? 'chat' : 'exp'}:${rawDocId}`;
  db.prepare('DELETE FROM chat_search_fts WHERE branch_id = ? AND doc_kind = ? AND doc_id = ?').run(
    branchId,
    docKind,
    ftsDocId,
  );
  db.prepare('DELETE FROM search_bigrams WHERE branch_id = ? AND doc_kind = ? AND doc_id = ?').run(
    branchId,
    docKind,
    rawDocId,
  );
}

function readWatermarkRow(db: DatabaseSync, branchId: string): IndexSyncWatermark | null {
  const row = db
    .prepare(
      'SELECT branch_id, indexed_generation, indexed_revision_seq, indexed_revision_token, status, updated_at ' +
        'FROM index_sync_watermark WHERE branch_id = ?',
    )
    .get(branchId);
  if (!row) return null;
  return {
    branchId: String(row.branch_id),
    indexedGeneration: Number(row.indexed_generation),
    indexedRevisionSeq: Number(row.indexed_revision_seq),
    indexedRevisionToken: row.indexed_revision_token === null ? null : String(row.indexed_revision_token),
    status: String(row.status) as IndexSyncStatus,
    updatedAt: String(row.updated_at),
  };
}

function isWatermarkCleanForHead(watermark: IndexSyncWatermark | null, head: HostHead): boolean {
  return (
    watermark !== null &&
    watermark.status === 'clean' &&
    watermark.indexedGeneration === head.generation &&
    watermark.indexedRevisionSeq === head.revisionSeq &&
    watermark.indexedRevisionToken === head.revisionToken
  );
}

export function createIndexSyncService(
  chatStore: JsonChatStore,
  ledgerStore: SqliteLedgerStore,
  locks: LockFence,
): IndexSyncService {
  async function lookupMessageLocation(
    branchId: string,
    generation: number,
    mid: string,
  ): Promise<ChatMessageIndexEntry | null> {
    const db = await ledgerStore.ensureOpen();
    const row = db
      .prepare(
        'SELECT branch_id, generation, mid, ordinal, location_kind, shard_id, role, content_sha256, auth_epoch, collection_eligible, created_at ' +
          'FROM chat_message_index WHERE branch_id = ? AND generation = ? AND mid = ?',
      )
      .get(branchId, generation, mid);
    if (!row) return null;
    return {
      branchId: String(row.branch_id),
      generation: Number(row.generation),
      mid: String(row.mid),
      ordinal: Number(row.ordinal),
      locationKind: String(row.location_kind) as IndexLocationKind,
      shardId: row.shard_id === null ? null : String(row.shard_id),
      role: String(row.role) as MessageRole,
      contentSha256: String(row.content_sha256),
      authEpoch: Number(row.auth_epoch),
      collectionEligible: Number(row.collection_eligible) === 1,
      createdAt: String(row.created_at),
    };
  }

  async function syncTurn(payload: CommittedTurnPayload): Promise<void> {
    const { previousHead, head, userMessage, userOrdinal, assistantMessage, assistantOrdinal, newlyArchivedShards } = payload;
    const branchId = formatBranchId(head.characterId, head.partitionId, head.threadId);
    const now = new Date().toISOString();

    const synced = await ledgerStore.runWriteTx((db) => {
      const watermark = readWatermarkRow(db, branchId);
      if (isWatermarkCleanForHead(watermark, head)) return true;
      if (!isWatermarkCleanForHead(watermark, previousHead)) return false;
      for (const shard of newlyArchivedShards) {
        const updateLocation = db.prepare(
          "UPDATE chat_message_index SET location_kind = 'shard', shard_id = ? " +
            'WHERE branch_id = ? AND generation = ? AND mid = ?',
        );
        for (const msg of shard.messages) {
          updateLocation.run(shard.shardId, branchId, head.generation, msg.mid);
        }
      }

      insertChatMessageIndexRow(db, branchId, head.generation, userMessage, userOrdinal, 'active', null);
      insertChatMessageIndexRow(
        db,
        branchId,
        head.generation,
        assistantMessage,
        assistantOrdinal,
        'active',
        null,
      );

      insertSearchDocument(
        db,
        branchId,
        'chat',
        userMessage.mid,
        head.generation,
        userOrdinal,
        userMessage.text,
      );
      insertSearchDocument(
        db,
        branchId,
        'chat',
        assistantMessage.mid,
        head.generation,
        assistantOrdinal,
        assistantMessage.text,
      );

      upsertWatermarkInDb(
        db,
        branchId,
        head.generation,
        head.revisionSeq,
        head.revisionToken,
        'clean',
        now,
      );
      return true;
    });
    if (!synced) await rebuildBranchIndex(branchId);
  }

  async function syncMutation(payload: CommittedMutationPayload): Promise<string[]> {
    const { previousHead, head } = payload;
    const branchId = formatBranchId(head.characterId, head.partitionId, head.threadId);
    const now = new Date().toISOString();

    const synced = await ledgerStore.runWriteTx((db) => {
      if (!isWatermarkCleanForHead(readWatermarkRow(db, branchId), previousHead)) return null;
      const removed = new Set(payload.removedMids);

      if (payload.kind === 'edit' || payload.kind === 'regenerate') {
        for (const oldMid of payload.removedMids) {
          db.prepare('DELETE FROM chat_message_index WHERE branch_id = ? AND generation = ? AND mid = ?').run(
            branchId,
            head.generation,
            oldMid,
          );
          deleteSearchDocument(db, branchId, 'chat', oldMid);
        }
        if (payload.replacedOldShardId && payload.replacedShardId) {
          db.prepare(
            'UPDATE chat_message_index SET shard_id = ? WHERE branch_id = ? AND generation = ? AND shard_id = ?',
          ).run(payload.replacedShardId, branchId, head.generation, payload.replacedOldShardId);
        }
        if (payload.replacedMessage && payload.replacedOrdinal !== undefined) {
          const locationKind = payload.replacedLocationKind ?? 'active';
          const shardId = payload.replacedShardId ?? null;
          insertChatMessageIndexRow(
            db,
            branchId,
            head.generation,
            payload.replacedMessage,
            payload.replacedOrdinal,
            locationKind,
            shardId,
          );
          insertSearchDocument(
            db,
            branchId,
            'chat',
            payload.replacedMessage.mid,
            head.generation,
            payload.replacedOrdinal,
            payload.replacedMessage.text,
          );
        }
      } else if (payload.kind === 'truncate' && payload.truncateFromOrdinal !== undefined) {
        const indexedRows = db
          .prepare(
            'SELECT mid FROM chat_message_index WHERE branch_id = ? AND generation = ? AND ordinal >= ? ORDER BY ordinal ASC',
          )
          .all(branchId, head.generation, payload.truncateFromOrdinal);
        for (const row of indexedRows) {
          removed.add(String(row.mid));
        }

        db.prepare('DELETE FROM chat_message_index WHERE branch_id = ? AND generation = ? AND ordinal >= ?').run(
          branchId,
          head.generation,
          payload.truncateFromOrdinal,
        );

        for (const mid of removed) {
          deleteSearchDocument(db, branchId, 'chat', mid);
        }

        if (payload.relocatedActiveMessages?.length) {
          const moveStmt = db.prepare(
            "UPDATE chat_message_index SET location_kind = 'active', shard_id = NULL " +
              'WHERE branch_id = ? AND generation = ? AND mid = ?',
          );
          for (const item of payload.relocatedActiveMessages) {
            moveStmt.run(branchId, head.generation, item.mid);
          }
        }
      } else if (payload.kind === 'reset') {
        db.prepare('DELETE FROM chat_message_index WHERE branch_id = ? AND generation < ?').run(
          branchId,
          head.generation,
        );
        // Preserve independent experience search records; clear only chat search entries.
        db.prepare("DELETE FROM chat_search_fts WHERE branch_id = ? AND doc_kind = 'chat'").run(branchId);
        db.prepare("DELETE FROM search_bigrams WHERE branch_id = ? AND doc_kind = 'chat'").run(branchId);
      }

      upsertWatermarkInDb(
        db,
        branchId,
        head.generation,
        head.revisionSeq,
        head.revisionToken,
        'clean',
        now,
      );

      return Array.from(removed);
    });
    if (synced !== null) return synced;
    await rebuildBranchIndex(branchId);
    return payload.removedMids;
  }

  async function rebuildLocked(branchId: string): Promise<void> {
    const { characterId, partitionId, threadId } = parseBranchId(branchId);
    const snapshot: PartitionTimelineSnapshot = await chatStore.readPartitionTimeline(
      characterId,
      threadId,
      partitionId,
    );
    const { head, partition, shards } = snapshot;
    const now = new Date().toISOString();

    // Mark rebuilding first so any concurrent crash leaves explicit rebuilding marker
    await ledgerStore.runWriteTx((db) => {
      const existing = readWatermarkRow(db, branchId);
      upsertWatermarkInDb(
        db,
        branchId,
        existing?.indexedGeneration ?? 0,
        existing?.indexedRevisionSeq ?? 0,
        existing?.indexedRevisionToken ?? null,
        'rebuilding',
        now,
      );
    });

    await ledgerStore.runWriteTx((db) => {
      db.prepare(
        'INSERT OR IGNORE INTO branches (branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at) ' +
          'VALUES (?, ?, ?, ?, NULL, NULL, 0, ?)',
      ).run(branchId, characterId, partitionId, threadId, now);
      db.prepare('DELETE FROM chat_message_index WHERE branch_id = ?').run(branchId);
      db.prepare('DELETE FROM chat_search_fts WHERE branch_id = ?').run(branchId);
      db.prepare('DELETE FROM search_bigrams WHERE branch_id = ?').run(branchId);

      for (const { ref, messages } of shards) {
        for (let i = 0; i < messages.length; i++) {
          const ordinal = ref.start + i;
          const msg = messages[i];
          insertChatMessageIndexRow(db, branchId, head.generation, msg, ordinal, 'shard', ref.shardId);
          insertSearchDocument(db, branchId, 'chat', msg.mid, head.generation, ordinal, msg.text);
        }
      }

      const archivedEnd = partition.archive.at(-1)?.end ?? 0;
      for (let i = 0; i < partition.messages.length; i++) {
        const ordinal = archivedEnd + i;
        const msg = partition.messages[i];
        insertChatMessageIndexRow(db, branchId, head.generation, msg, ordinal, 'active', null);
        insertSearchDocument(db, branchId, 'chat', msg.mid, head.generation, ordinal, msg.text);
      }

      const expRows = db
        .prepare(
          'SELECT id, quote, occurred_at, host_generation FROM experiences WHERE branch_id = ? AND invalidated = 0',
        )
        .all(branchId);
      for (const exp of expRows) {
        const expId = String(exp.id);
        const quote = String(exp.quote);
        const occurredAt = Number(exp.occurred_at);
        const gen = exp.host_generation === null ? head.generation : Number(exp.host_generation);
        insertSearchDocument(db, branchId, 'experience', expId, gen, occurredAt, quote);
      }

      rebuildRecallSubstringIndex(db, branchId);
      upsertWatermarkInDb(
        db,
        branchId,
        head.generation,
        head.revisionSeq,
        head.revisionToken,
        'clean',
        new Date().toISOString(),
      );
    });
  }

  async function rebuildBranchIndex(branchId: string): Promise<void> {
    const { threadId } = parseBranchId(branchId);
    if (locks.isThreadHeldInContext(threadId)) {
      await rebuildLocked(branchId);
      return;
    }
    await locks.withFence({ threads: [threadId] }, () => rebuildLocked(branchId));
  }

  async function ensureBranchIndexed(branchId: string, hostHead: HostHead): Promise<void> {
    const db = await ledgerStore.ensureOpen();
    const current = readWatermarkRow(db, branchId);
    if (isWatermarkCleanForHead(current, hostHead)) {
      return;
    }

    const { threadId } = parseBranchId(branchId);
    const run = async (): Promise<void> => {
      const rechecked = readWatermarkRow(await ledgerStore.ensureOpen(), branchId);
      if (isWatermarkCleanForHead(rechecked, hostHead)) {
        return;
      }
      await rebuildLocked(branchId);
    };

    if (locks.isThreadHeldInContext(threadId)) {
      await run();
      return;
    }
    await locks.withFence({ threads: [threadId] }, run);
  }

  async function searchVisible(query: VisibleSearchQuery): Promise<SearchHit[]> {
    await ledgerStore.ensureOpen();
    const snapshot = ledgerStore.openReadSnapshot(query.branchId);
    try {
      return searchSnapshot(snapshot.db, query);
    } finally {
      snapshot.close();
    }
  }

  function searchSnapshot(db: DatabaseSync, query: VisibleSearchQuery): SearchHit[] {
    if (!db.prepare('SELECT 1 FROM branches WHERE branch_id = ? AND hidden = 0').get(query.branchId)) {
      return [];
    }
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const allowedKinds = new Set(query.docKinds ?? ['chat', 'experience']);
    const { ftsQuery, bigrams } = buildSearchTokens(query.query);
    if (!ftsQuery && bigrams.length === 0) return [];

    interface Candidate {
      docKind: 'chat' | 'experience';
      rawDocId: string;
      matchedFts: boolean;
      matchedBigram: boolean;
      bigramCount: number;
    }
    const candidates = new Map<string, Candidate>();

    if (ftsQuery) {
      const ftsRows = db
        .prepare(
          'SELECT doc_id, doc_kind FROM chat_search_fts WHERE branch_id = ? AND chat_search_fts MATCH ?',
        )
        .all(query.branchId, ftsQuery);
      for (const row of ftsRows) {
        const docKind = String(row.doc_kind) as 'chat' | 'experience';
        if (!allowedKinds.has(docKind)) continue;
        const rawDocId = String(row.doc_id).replace(/^(?:chat|exp):/, '');
        const key = `${docKind}:${rawDocId}`;
        const existing = candidates.get(key) ?? {
          docKind,
          rawDocId,
          matchedFts: false,
          matchedBigram: false,
          bigramCount: 0,
        };
        existing.matchedFts = true;
        candidates.set(key, existing);
      }
    }

    if (bigrams.length > 0) {
      const placeholders = bigrams.map(() => '?').join(', ');
      const bigramRows = db
        .prepare(
          `SELECT doc_kind, doc_id, count(DISTINCT gram) AS hits FROM search_bigrams ` +
            `WHERE branch_id = ? AND gram IN (${placeholders}) ` +
            `GROUP BY doc_kind, doc_id`,
        )
        .all(query.branchId, ...bigrams);
      for (const row of bigramRows) {
        const docKind = String(row.doc_kind) as 'chat' | 'experience';
        if (!allowedKinds.has(docKind)) continue;
        const hitCount = Number(row.hits);
        // Require all query bigrams when multiple bigrams are extracted for exactness.
        if (bigrams.length > 1 && hitCount < bigrams.length) continue;
        const rawDocId = String(row.doc_id);
        const key = `${docKind}:${rawDocId}`;
        const existing = candidates.get(key) ?? {
          docKind,
          rawDocId,
          matchedFts: false,
          matchedBigram: false,
          bigramCount: 0,
        };
        existing.matchedBigram = true;
        existing.bigramCount = hitCount;
        candidates.set(key, existing);
      }
    }

    const results: SearchHit[] = [];
    for (const candidate of candidates.values()) {
      if (candidate.docKind === 'chat') {
        const row =
          query.generation !== undefined
            ? db
                .prepare(
                  'SELECT c.generation, c.ordinal, f.body FROM chat_message_index c ' +
                    "LEFT JOIN chat_search_fts f ON f.branch_id = c.branch_id AND f.doc_kind = 'chat' AND f.doc_id = ('chat:' || c.mid) " +
                    'WHERE c.branch_id = ? AND c.generation = ? AND c.mid = ?',
                )
                .get(query.branchId, query.generation, candidate.rawDocId)
            : db
                .prepare(
                  'SELECT c.generation, c.ordinal, f.body FROM chat_message_index c ' +
                    "LEFT JOIN chat_search_fts f ON f.branch_id = c.branch_id AND f.doc_kind = 'chat' AND f.doc_id = ('chat:' || c.mid) " +
                    'WHERE c.branch_id = ? AND c.mid = ? ORDER BY c.generation DESC LIMIT 1',
                )
                .get(query.branchId, candidate.rawDocId);
        if (!row) continue;
        const ordinal = Number(row.ordinal);
        if (query.maxOccurredAt !== undefined && ordinal > query.maxOccurredAt) continue;
        const body = row.body === null || row.body === undefined ? '' : String(row.body);
        if (candidate.matchedBigram && !candidate.matchedFts && !containsQueryGrams(body, bigrams)) continue;
        results.push({
          docId: `chat:${candidate.rawDocId}`,
          rawDocId: candidate.rawDocId,
          branchId: query.branchId,
          docKind: 'chat',
          generation: Number(row.generation),
          occurredAt: ordinal,
          snippet: body,
          matchedBy: candidate.matchedFts && candidate.matchedBigram
            ? 'both'
            : candidate.matchedFts
              ? 'fts'
              : 'bigram',
          score: (candidate.matchedFts ? 2 : 0) + (candidate.matchedBigram ? 1 + candidate.bigramCount * 0.1 : 0),
        });
      } else {
        const row = db
          .prepare(
            'SELECT e.id, e.quote, e.occurred_at, e.known_at_user, e.known_at_cat, e.host_generation, e.invalidated ' +
              'FROM experiences e WHERE e.branch_id = ? AND e.id = ? AND e.invalidated = 0 ' +
              'AND (' +
                "(e.host_mid IS NULL AND (e.long_term_scope <> 'branch' " +
                  'OR COALESCE(e.host_generation, (SELECT synced_generation FROM branch_sync WHERE branch_id = e.branch_id), 1) ' +
                  ">= COALESCE((SELECT indexed_generation FROM index_sync_watermark WHERE branch_id = e.branch_id AND status = 'clean'), 1))) " +
                'OR EXISTS (SELECT 1 FROM chat_message_index m ' +
                  'JOIN index_sync_watermark w ON w.branch_id = m.branch_id AND w.indexed_generation = m.generation ' +
                  "WHERE m.branch_id = e.branch_id AND m.generation = e.host_generation AND m.mid = e.host_mid AND w.status = 'clean')" +
              ')',
          )
          .get(query.branchId, candidate.rawDocId);
        if (!row) continue;
        const occurredAt = Number(row.occurred_at);
        if (query.maxOccurredAt !== undefined && occurredAt > query.maxOccurredAt) continue;
        if (query.subject) {
          const knownAt = query.subject === 'user' ? row.known_at_user : row.known_at_cat;
          if (knownAt === null || (query.maxOccurredAt !== undefined && Number(knownAt) > query.maxOccurredAt)) continue;
        }
        const quote = String(row.quote);
        if (candidate.matchedBigram && !candidate.matchedFts && !containsQueryGrams(quote, bigrams)) continue;
        results.push({
          docId: `exp:${candidate.rawDocId}`,
          rawDocId: candidate.rawDocId,
          branchId: query.branchId,
          docKind: 'experience',
          generation: row.host_generation === null ? 0 : Number(row.host_generation),
          occurredAt,
          snippet: quote,
          matchedBy: candidate.matchedFts && candidate.matchedBigram
            ? 'both'
            : candidate.matchedFts
              ? 'fts'
              : 'bigram',
          score: (candidate.matchedFts ? 2 : 0) + (candidate.matchedBigram ? 1 + candidate.bigramCount * 0.1 : 0),
        });
      }
    }

    results.sort((a, b) => b.score - a.score || b.occurredAt - a.occurredAt);
    return results.slice(0, limit);
  }

  return {
    lookupMessageLocation,
    syncTurn,
    syncMutation,
    ensureBranchIndexed,
    rebuildBranchIndex,
    searchVisible,
  };
}
