import { randomUUID } from 'node:crypto';
import { atomicWriteJson, unlinkWithRetry } from './atomic-json.ts';
import { buildHead, mintUniqueMid } from './chat-record-codec.ts';
import type { CommittedMutationPayload } from './json-chat-store.ts';
import {
  type ArchiveShardRef,
  type CharacterRecord,
  type EditMutationInput,
  type PartitionSession,
  type RegenerateMutationInput,
  type ResetMutationInput,
  type StoreInstanceMeta,
  type StoredMessage,
  type ThreadRecord,
  type TruncateMutationInput,
  persistenceError,
} from './types.ts';

export type AppliedMutation = Omit<CommittedMutationPayload, 'previousHead'>;

export interface ChatMutationDeps {
  activeWindowLimit: number;
  shardSize: number;
  archiveShardPath(characterId: string, threadId: string, partitionId: string, shardId: string): string;
  readVerifiedShard(
    characterId: string,
    threadId: string,
    partitionId: string,
    ref: ArchiveShardRef,
  ): Promise<StoredMessage[]>;
  stageShardFile(
    characterId: string,
    threadId: string,
    partitionId: string,
    shardId: string,
    messages: StoredMessage[],
    signal?: AbortSignal,
  ): Promise<{ filePath: string; contentSha256: string }>;
}

export function assertExpectedCas(
  partition: PartitionSession,
  expected: {
    expectedGeneration?: number;
    expectedRevisionSeq?: number;
    expectedRevisionToken?: string;
  },
  requireRevision: boolean,
): void {
  if (expected.expectedGeneration !== undefined && expected.expectedGeneration !== partition.generation) {
    throw persistenceError('THREAD_CHANGED', 'Partition generation mismatch.');
  }
  if (requireRevision) {
    if (
      expected.expectedRevisionSeq !== partition.revisionSeq ||
      expected.expectedRevisionToken !== partition.revisionToken
    ) {
      throw persistenceError('THREAD_CHANGED', 'Partition revision mismatch.');
    }
  } else {
    if (
      expected.expectedRevisionSeq !== undefined &&
      expected.expectedRevisionSeq !== partition.revisionSeq
    ) {
      throw persistenceError('THREAD_CHANGED', 'Partition revisionSeq mismatch.');
    }
    if (
      expected.expectedRevisionToken !== undefined &&
      expected.expectedRevisionToken !== partition.revisionToken
    ) {
      throw persistenceError('THREAD_CHANGED', 'Partition revisionToken mismatch.');
    }
  }
}

export async function applyEditMutation(
  deps: ChatMutationDeps,
  input: EditMutationInput,
  meta: StoreInstanceMeta,
  recordPath: string,
  record: CharacterRecord | ThreadRecord,
  partition: PartitionSession,
  charKey: string,
  threadKey: string,
  partKey: string,
  archivedEnd: number,
  total: number,
  now: string,
): Promise<AppliedMutation> {
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 0 || input.ordinal >= total) {
    throw persistenceError('MESSAGE_NOT_FOUND', `Message ordinal out of bounds: ${input.ordinal}`);
  }

  const authEpoch = input.authEpoch ?? meta.authEpoch;
  const usedMids = new Set(partition.messages.map((m) => m.mid));

  if (input.ordinal >= archivedEnd) {
    const idx = input.ordinal - archivedEnd;
    const current = partition.messages[idx];
    if (current.text === input.text) {
      // Explicit no-op preserves original mid without replacement
      return {
        head: buildHead(meta, charKey, threadKey, partition),
        kind: 'edit',
        removedMids: [],
      };
    }
    const nextMsg: StoredMessage = {
      mid: mintUniqueMid(usedMids),
      role: current.role,
      text: input.text,
      createdAt: now,
      authEpoch,
      collectionEligible: input.collectionEligible,
    };
    partition.messages[idx] = nextMsg;
    partition.sessionId = input.sessionId !== undefined ? input.sessionId : null;
    partition.revisionSeq += 1;
    partition.revisionToken = randomUUID();
    record.updatedAt = now;
    await atomicWriteJson(recordPath, record, { pretty: true, signal: input.signal });
    return {
      head: buildHead(meta, charKey, threadKey, partition),
      kind: 'edit',
      removedMids: [current.mid],
      replacedMessage: nextMsg,
      replacedOrdinal: input.ordinal,
      replacedLocationKind: 'active',
      replacedShardId: null,
    };
  }

  const shardIdx = partition.archive.findIndex(
    (ref) => input.ordinal >= ref.start && input.ordinal < ref.end,
  );
  if (shardIdx < 0) {
    throw persistenceError('MESSAGE_NOT_FOUND', `Archive shard not found for ordinal: ${input.ordinal}`);
  }
  const oldRef = partition.archive[shardIdx];
  const shardMessages = await deps.readVerifiedShard(charKey, threadKey, partKey, oldRef);
  const offset = input.ordinal - oldRef.start;
  const current = shardMessages[offset];
  if (current.text === input.text) {
    return {
      head: buildHead(meta, charKey, threadKey, partition),
      kind: 'edit',
      removedMids: [],
    };
  }

  for (const msg of shardMessages) usedMids.add(msg.mid);
  const nextMsg: StoredMessage = {
    mid: mintUniqueMid(usedMids),
    role: current.role,
    text: input.text,
    createdAt: now,
    authEpoch,
    collectionEligible: input.collectionEligible,
  };
  const nextShardMessages = shardMessages.map((msg, idx) => (idx === offset ? nextMsg : msg));
  const newShardId = randomUUID();
  const staged = await deps.stageShardFile(
    charKey,
    threadKey,
    partKey,
    newShardId,
    nextShardMessages,
    input.signal,
  );

  try {
    partition.archive[shardIdx] = {
      shardId: newShardId,
      start: oldRef.start,
      end: oldRef.end,
      contentSha256: staged.contentSha256,
    };
    partition.sessionId = input.sessionId !== undefined ? input.sessionId : null;
    partition.revisionSeq += 1;
    partition.revisionToken = randomUUID();
    record.updatedAt = now;
    await atomicWriteJson(recordPath, record, { pretty: true, signal: input.signal });
  } catch (error) {
    await unlinkWithRetry(staged.filePath).catch(() => {});
    throw error;
  }

  await unlinkWithRetry(deps.archiveShardPath(charKey, threadKey, partKey, oldRef.shardId)).catch(() => {});

  return {
    head: buildHead(meta, charKey, threadKey, partition),
    kind: 'edit',
    removedMids: [current.mid],
    replacedMessage: nextMsg,
    replacedOrdinal: input.ordinal,
    replacedLocationKind: 'shard',
    replacedOldShardId: oldRef.shardId,
    replacedShardId: newShardId,
  };
}

export async function applyRegenerateMutation(
  input: RegenerateMutationInput,
  meta: StoreInstanceMeta,
  recordPath: string,
  record: CharacterRecord | ThreadRecord,
  partition: PartitionSession,
  charKey: string,
  threadKey: string,
  total: number,
  now: string,
): Promise<AppliedMutation> {
  if (total < 2 || partition.messages.length < 2) {
    throw persistenceError(
      'REGENERATE_UNAVAILABLE',
      'Cannot regenerate without an active user/assistant turn.',
    );
  }
  const lastIdx = partition.messages.length - 1;
  const prevMsg = partition.messages[lastIdx - 1];
  const lastMsg = partition.messages[lastIdx];
  if (prevMsg.role !== 'user' || lastMsg.role !== 'assistant') {
    throw persistenceError(
      'REGENERATE_UNAVAILABLE',
      'Last turn must be a user prompt followed by an assistant reply.',
    );
  }

  const usedMids = new Set(partition.messages.map((m) => m.mid));
  const authEpoch = input.authEpoch ?? meta.authEpoch;
  const nextAssistant: StoredMessage = {
    mid: mintUniqueMid(usedMids),
    role: 'assistant',
    text: input.assistantText,
    createdAt: now,
    authEpoch,
    collectionEligible: input.collectionEligible,
  };

  // Preserve last user message mid strictly; replace only assistant message mid.
  partition.messages[lastIdx] = nextAssistant;
  partition.sessionId = input.sessionId !== undefined ? input.sessionId : null;
  partition.revisionSeq += 1;
  partition.revisionToken = randomUUID();
  record.updatedAt = now;
  await atomicWriteJson(recordPath, record, { pretty: true, signal: input.signal });

  return {
    head: buildHead(meta, charKey, threadKey, partition),
    kind: 'regenerate',
    removedMids: [lastMsg.mid],
    replacedMessage: nextAssistant,
    replacedOrdinal: total - 1,
    replacedLocationKind: 'active',
    replacedShardId: null,
  };
}

export async function applyTruncateMutation(
  deps: ChatMutationDeps,
  input: TruncateMutationInput,
  meta: StoreInstanceMeta,
  recordPath: string,
  record: CharacterRecord | ThreadRecord,
  partition: PartitionSession,
  charKey: string,
  threadKey: string,
  partKey: string,
  archivedEnd: number,
  total: number,
  now: string,
): Promise<AppliedMutation> {
  if (!Number.isSafeInteger(input.fromOrdinal) || input.fromOrdinal < 0 || input.fromOrdinal > total) {
    throw persistenceError('MESSAGE_NOT_FOUND', `Truncate ordinal out of bounds: ${input.fromOrdinal}`);
  }

  const removedMids: string[] = [];
  const obsoleteShardPaths: string[] = [];
  const relocatedActiveMessages: Array<{ mid: string; ordinal: number }> = [];

  if (input.fromOrdinal >= archivedEnd) {
    const cutIdx = input.fromOrdinal - archivedEnd;
    const removed = partition.messages.slice(cutIdx);
    for (const msg of removed) removedMids.push(msg.mid);
    partition.messages = partition.messages.slice(0, cutIdx);
  } else {
    // Truncation reaches into archived shards.
    // Keep whole shards strictly ending at or before keepTailStart, and promote remaining prefix into active messages.
    const keepTailLimit = Math.max(0, deps.activeWindowLimit - deps.shardSize);
    const minActiveStart = Math.max(0, input.fromOrdinal - keepTailLimit);
    const keptArchive: ArchiveShardRef[] = [];
    const promotedActive: StoredMessage[] = [];

    for (const ref of partition.archive) {
      if (ref.end <= minActiveStart) {
        keptArchive.push(ref);
        continue;
      }
      const shardMessages = await deps.readVerifiedShard(charKey, threadKey, partKey, ref);
      obsoleteShardPaths.push(deps.archiveShardPath(charKey, threadKey, partKey, ref.shardId));
      for (let i = 0; i < shardMessages.length; i++) {
        const absOrdinal = ref.start + i;
        if (absOrdinal < input.fromOrdinal) {
          promotedActive.push(shardMessages[i]);
          relocatedActiveMessages.push({ mid: shardMessages[i].mid, ordinal: absOrdinal });
        } else {
          removedMids.push(shardMessages[i].mid);
        }
      }
    }
    for (const msg of partition.messages) {
      removedMids.push(msg.mid);
    }
    partition.archive = keptArchive;
    partition.messages = promotedActive;
  }

  partition.sessionId = input.sessionId !== undefined ? input.sessionId : null;
  partition.revisionSeq += 1;
  partition.revisionToken = randomUUID();
  record.updatedAt = now;
  await atomicWriteJson(recordPath, record, { pretty: true, signal: input.signal });
  await Promise.allSettled(obsoleteShardPaths.map((path) => unlinkWithRetry(path)));

  return {
    head: buildHead(meta, charKey, threadKey, partition),
    kind: 'truncate',
    removedMids,
    truncateFromOrdinal: input.fromOrdinal,
    relocatedActiveMessages,
  };
}

export async function applyResetMutation(
  deps: ChatMutationDeps,
  input: ResetMutationInput,
  meta: StoreInstanceMeta,
  recordPath: string,
  record: CharacterRecord | ThreadRecord,
  partition: PartitionSession,
  charKey: string,
  threadKey: string,
  partKey: string,
  now: string,
): Promise<AppliedMutation> {
  const removedMids: string[] = [];
  const obsoleteShardPaths: string[] = [];

  for (const ref of partition.archive) {
    try {
      const shardMessages = await deps.readVerifiedShard(charKey, threadKey, partKey, ref);
      for (const msg of shardMessages) removedMids.push(msg.mid);
    } catch {
      // Reset still succeeds if an old shard was already gone, though healthy shards yield all mids.
    }
    obsoleteShardPaths.push(deps.archiveShardPath(charKey, threadKey, partKey, ref.shardId));
  }
  for (const msg of partition.messages) {
    removedMids.push(msg.mid);
  }

  partition.generation += 1;
  partition.revisionSeq += 1;
  partition.revisionToken = randomUUID();
  partition.sessionId = null;
  partition.messages = [];
  partition.archive = [];
  record.updatedAt = now;

  await atomicWriteJson(recordPath, record, { pretty: true, signal: input.signal });
  await Promise.allSettled(obsoleteShardPaths.map((path) => unlinkWithRetry(path)));

  return {
    head: buildHead(meta, charKey, threadKey, partition),
    kind: 'reset',
    removedMids,
  };
}
