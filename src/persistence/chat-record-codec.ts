import { randomUUID } from 'node:crypto';
import {
  type ArchiveShardRef,
  type CharacterRecord,
  type HostHead,
  type PartitionSession,
  type StoreInstanceMeta,
  type StoredMessage,
  type ThreadRecord,
  persistenceError,
} from './types.ts';

export const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
export const PARTITION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function normalizeId(raw: string, label: string): string {
  if (!ID_PATTERN.test(raw)) {
    throw persistenceError('INVALID_INPUT', `Invalid ${label}: ${String(raw)}`);
  }
  return raw.toLowerCase();
}

export function normalizePartitionId(raw: string): string {
  if (typeof raw !== 'string' || !PARTITION_PATTERN.test(raw)) {
    throw persistenceError('INVALID_INPUT', `Invalid partitionId: ${String(raw)}`);
  }
  return raw.toLowerCase();
}

export function findPartition(record: ThreadRecord, key: string): PartitionSession | undefined {
  const matches = Object.keys(record.partitions).filter((storedKey) => storedKey.toLowerCase() === key);
  if (matches.length > 1) {
    throw persistenceError('STORAGE_ERROR', `Ambiguous legacy partition identifier: ${key}`);
  }
  return matches.length === 1 ? record.partitions[matches[0]] : undefined;
}

export function isValidStoredMessage(value: unknown): value is StoredMessage {
  if (!value || typeof value !== 'object') return false;
  const msg = value as Record<string, unknown>;
  return (
    typeof msg.mid === 'string' &&
    msg.mid.length > 0 &&
    (msg.role === 'user' || msg.role === 'assistant') &&
    typeof msg.text === 'string' &&
    typeof msg.createdAt === 'string' &&
    typeof msg.authEpoch === 'number' &&
    Number.isSafeInteger(msg.authEpoch) &&
    typeof msg.collectionEligible === 'boolean'
  );
}

export function isValidArchiveRef(value: unknown): value is ArchiveShardRef {
  if (!value || typeof value !== 'object') return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.shardId === 'string' &&
    ID_PATTERN.test(ref.shardId) &&
    typeof ref.start === 'number' &&
    Number.isSafeInteger(ref.start) &&
    ref.start >= 0 &&
    typeof ref.end === 'number' &&
    Number.isSafeInteger(ref.end) &&
    ref.end > ref.start &&
    typeof ref.contentSha256 === 'string' &&
    ref.contentSha256.length === 64
  );
}

export function isValidPartitionSession(value: unknown, expectedKey: string): value is PartitionSession {
  if (!value || typeof value !== 'object') return false;
  const part = value as Record<string, unknown>;
  if (
    part.partitionId !== expectedKey ||
    typeof part.generation !== 'number' ||
    !Number.isSafeInteger(part.generation) ||
    part.generation < 1 ||
    typeof part.revisionSeq !== 'number' ||
    !Number.isSafeInteger(part.revisionSeq) ||
    part.revisionSeq < 1 ||
    typeof part.revisionToken !== 'string' ||
    part.revisionToken.length === 0 ||
    !(part.sessionId === null || typeof part.sessionId === 'string') ||
    !Array.isArray(part.messages) ||
    !part.messages.every(isValidStoredMessage) ||
    !Array.isArray(part.archive) ||
    !part.archive.every(isValidArchiveRef)
  ) {
    return false;
  }
  let expectedStart = 0;
  for (const ref of part.archive) {
    if (ref.start !== expectedStart) return false;
    expectedStart = ref.end;
  }
  return true;
}

export function isValidThreadRecord(value: unknown, expectedId: string): value is ThreadRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (
    rec.schemaVersion !== 1 ||
    rec.id !== expectedId ||
    typeof rec.characterId !== 'string' ||
    !ID_PATTERN.test(rec.characterId) ||
    typeof rec.name !== 'string' ||
    typeof rec.createdAt !== 'string' ||
    typeof rec.updatedAt !== 'string' ||
    typeof rec.activePartitionId !== 'string' ||
    !rec.partitions ||
    typeof rec.partitions !== 'object' ||
    Array.isArray(rec.partitions)
  ) {
    return false;
  }
  const partitions = rec.partitions as Record<string, unknown>;
  for (const [key, session] of Object.entries(partitions)) {
    if (!isValidPartitionSession(session, key)) return false;
  }
  return true;
}

export function isValidCharacterRecord(value: unknown, expectedId: string): value is CharacterRecord {
  if (!isValidThreadRecord(value, expectedId)) return false;
  const rec = value as unknown as Record<string, unknown>;
  return (
    rec.characterId === expectedId &&
    typeof rec.description === 'string' &&
    typeof rec.greeting === 'string'
  );
}

export function isValidInstanceMeta(value: unknown): value is StoreInstanceMeta {
  if (!value || typeof value !== 'object') return false;
  const meta = value as Record<string, unknown>;
  return (
    meta.schemaVersion === 1 &&
    typeof meta.storeInstanceId === 'string' &&
    meta.storeInstanceId.length > 0 &&
    typeof meta.authEpoch === 'number' &&
    Number.isSafeInteger(meta.authEpoch) &&
    meta.authEpoch >= 0 &&
    typeof meta.updatedAt === 'string'
  );
}

export function createEmptyPartition(partitionId: string): PartitionSession {
  return {
    partitionId,
    generation: 1,
    revisionSeq: 1,
    revisionToken: randomUUID(),
    sessionId: null,
    messages: [],
    archive: [],
  };
}

export function mintUniqueMid(usedMids: Set<string>): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = randomUUID();
    if (!usedMids.has(candidate)) {
      usedMids.add(candidate);
      return candidate;
    }
  }
  throw persistenceError('STORAGE_ERROR', 'Failed to mint unique message identity mid.');
}

export function buildHead(
  meta: StoreInstanceMeta,
  characterId: string,
  threadId: string,
  partition: PartitionSession,
): HostHead {
  return {
    storeInstanceId: meta.storeInstanceId,
    characterId,
    threadId,
    partitionId: normalizePartitionId(partition.partitionId),
    generation: partition.generation,
    revisionSeq: partition.revisionSeq,
    revisionToken: partition.revisionToken,
    authEpoch: meta.authEpoch,
  };
}
