import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  atomicWriteJson,
  atomicWriteText,
  ensurePrivateDir,
  isErrnoException,
  readJsonFile,
  readJsonFileSync,
  readUtf8File,
  sha256Hex,
  unlinkWithRetry,
} from './atomic-json.ts';
import {
  applyEditMutation,
  applyRegenerateMutation,
  applyResetMutation,
  applyTruncateMutation,
  assertExpectedCas,
  type AppliedMutation,
  type ChatMutationDeps,
} from './chat-mutations.ts';
import {
  ID_PATTERN,
  buildHead,
  createEmptyPartition,
  findPartition,
  isValidCharacterRecord,
  isValidInstanceMeta,
  isValidStoredMessage,
  isValidThreadRecord,
  mintUniqueMid,
  normalizeId,
  normalizePartitionId,
} from './chat-record-codec.ts';
import type { LockFence } from './locks.ts';
import {
  type ArchiveShardRef,
  type CharacterRecord,
  type CreateCharacterInput,
  type CreateThreadInput,
  type HostHead,
  type MessagePage,
  type PartitionSession,
  type PublishMutationInput,
  type PublishTurnInput,
  type StoreInstanceMeta,
  type StoredMessage,
  type ThreadRecord,
  persistenceError,
} from './types.ts';

export { normalizePartitionId };

const DEFAULT_ACTIVE_WINDOW = 200;
const DEFAULT_SHARD_SIZE = 64;
const DEFAULT_PAGE_LIMIT = 60;
const MAX_PAGE_LIMIT = 100;
const DEFAULT_PARTITION_ID = 'default';

export interface StagedShardInfo {
  shardId: string;
  start: number;
  end: number;
  messages: StoredMessage[];
}

export interface CommittedTurnPayload {
  previousHead: HostHead;
  head: HostHead;
  userMessage: StoredMessage;
  userOrdinal: number;
  assistantMessage: StoredMessage;
  assistantOrdinal: number;
  newlyArchivedShards: StagedShardInfo[];
}

export interface CommittedMutationPayload {
  previousHead: HostHead;
  head: HostHead;
  kind: PublishMutationInput['kind'];
  removedMids: string[];
  replacedMessage?: StoredMessage;
  replacedOrdinal?: number;
  replacedLocationKind?: 'active' | 'shard';
  replacedOldShardId?: string | null;
  replacedShardId?: string | null;
  truncateFromOrdinal?: number;
  /** Surviving messages whose active/shard location changed during truncate. */
  relocatedActiveMessages?: Array<{ mid: string; ordinal: number }>;
}

export interface PartitionTimelineSnapshot {
  meta: StoreInstanceMeta;
  head: HostHead;
  partition: PartitionSession;
  shards: Array<{ ref: ArchiveShardRef; messages: StoredMessage[] }>;
}

export interface JsonChatStore {
  readInstanceMeta(): Promise<StoreInstanceMeta>;
  readInstanceMetaSync(): StoreInstanceMeta;
  bumpAuthEpoch(): Promise<StoreInstanceMeta>;
  rotateInstanceId(): Promise<StoreInstanceMeta>;
  createCharacter(input: CreateCharacterInput): Promise<CharacterRecord>;
  getCharacter(characterId: string): Promise<CharacterRecord | null>;
  listCharacters(): Promise<CharacterRecord[]>;
  createThread(input: CreateThreadInput): Promise<ThreadRecord>;
  getThread(characterId: string, threadId: string): Promise<ThreadRecord | null>;
  listThreads(characterId: string): Promise<ThreadRecord[]>;
  switchPartition(characterId: string, threadId: string, partitionId: string): Promise<HostHead>;
  readHead(characterId: string, threadId: string, partitionId: string): Promise<HostHead>;
  readActiveWindow(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<{ head: HostHead; messages: StoredMessage[] }>;
  readPartitionTimeline(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<PartitionTimelineSnapshot>;
  readMessageByLocation(
    characterId: string,
    threadId: string,
    partitionId: string,
    generation: number,
    locationKind: 'active' | 'shard',
    shardId: string | null,
    mid: string,
  ): Promise<StoredMessage | null>;
  readPage(
    characterId: string,
    threadId: string,
    partitionId: string,
    before?: number,
    limit?: number,
  ): Promise<MessagePage>;
  commitTurn(input: PublishTurnInput): Promise<CommittedTurnPayload>;
  commitMutation(input: PublishMutationInput): Promise<CommittedMutationPayload>;
}

export function createJsonChatStore(
  dataDir: string,
  locks: LockFence,
  options: { activeWindowLimit?: number; shardSize?: number } = {},
): JsonChatStore {
  const activeWindowLimit = options.activeWindowLimit ?? DEFAULT_ACTIVE_WINDOW;
  const shardSize = options.shardSize ?? DEFAULT_SHARD_SIZE;
  if (!Number.isInteger(activeWindowLimit) || activeWindowLimit < 2) {
    throw persistenceError('INVALID_INPUT', 'activeWindowLimit must be an integer >= 2.');
  }
  if (!Number.isInteger(shardSize) || shardSize < 1) {
    throw persistenceError('INVALID_INPUT', 'shardSize must be an integer >= 1.');
  }

  const instancePath = join(dataDir, 'instance.json');
  const charactersDir = join(dataDir, 'characters');
  const threadsBaseDir = join(dataDir, 'threads');
  const archivesBaseDir = join(dataDir, 'archives');

  function characterPath(characterId: string): string {
    return join(charactersDir, `${characterId}.json`);
  }

  function threadPath(characterId: string, threadId: string): string {
    return join(threadsBaseDir, characterId, `${threadId}.json`);
  }

  function archiveDir(characterId: string, threadId: string, partitionId: string): string {
    return join(archivesBaseDir, characterId, threadId, partitionId);
  }

  function archiveShardPath(
    characterId: string,
    threadId: string,
    partitionId: string,
    shardId: string,
  ): string {
    return join(archiveDir(characterId, threadId, partitionId), `${shardId}.json`);
  }

  async function runUnderAuthIfNeeded<T>(fn: () => Promise<T>): Promise<T> {
    if (locks.isAuthHeldInContext()) {
      return fn();
    }
    return locks.withFence({ auth: true }, fn);
  }

  async function readInstanceMeta(): Promise<StoreInstanceMeta> {
    const existing = await readJsonFile<unknown>(instancePath);
    if (existing !== undefined) {
      if (!isValidInstanceMeta(existing)) {
        throw persistenceError('STORAGE_ERROR', 'Corrupted instance.json metadata.');
      }
      return existing;
    }

    return runUnderAuthIfNeeded(async () => {
      const rechecked = await readJsonFile<unknown>(instancePath);
      if (rechecked !== undefined) {
        if (!isValidInstanceMeta(rechecked)) {
          throw persistenceError('STORAGE_ERROR', 'Corrupted instance.json metadata.');
        }
        return rechecked;
      }
      const created: StoreInstanceMeta = {
        schemaVersion: 1,
        storeInstanceId: randomUUID(),
        authEpoch: 1,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(instancePath, created, { pretty: true });
      return created;
    });
  }

  function readInstanceMetaSync(): StoreInstanceMeta {
    const existing = readJsonFileSync<unknown>(instancePath);
    if (existing !== undefined) {
      if (!isValidInstanceMeta(existing)) {
        throw persistenceError('STORAGE_ERROR', 'Corrupted instance.json metadata.');
      }
      return existing;
    }
    throw persistenceError('STORAGE_ERROR', 'Initialize the store asynchronously before opening a snapshot.');
  }

  async function bumpAuthEpoch(): Promise<StoreInstanceMeta> {
    return runUnderAuthIfNeeded(async () => {
      const existing = await readJsonFile<unknown>(instancePath);
      const base: StoreInstanceMeta = existing !== undefined
        ? (() => {
            if (!isValidInstanceMeta(existing)) {
              throw persistenceError('STORAGE_ERROR', 'Corrupted instance.json metadata.');
            }
            return existing;
          })()
        : {
            schemaVersion: 1,
            storeInstanceId: randomUUID(),
            authEpoch: 0,
            updatedAt: new Date().toISOString(),
          };
      const updated: StoreInstanceMeta = {
        schemaVersion: 1,
        storeInstanceId: base.storeInstanceId,
        authEpoch: base.authEpoch + 1,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(instancePath, updated, { pretty: true });
      return updated;
    });
  }

  async function rotateInstanceId(): Promise<StoreInstanceMeta> {
    return runUnderAuthIfNeeded(async () => {
      const existing = await readJsonFile<unknown>(instancePath);
      const authEpoch = existing !== undefined
        ? (() => {
            if (!isValidInstanceMeta(existing)) {
              throw persistenceError('STORAGE_ERROR', 'Corrupted instance.json metadata.');
            }
            return existing.authEpoch;
          })()
        : 1;
      const rotated: StoreInstanceMeta = {
        schemaVersion: 1,
        storeInstanceId: randomUUID(),
        authEpoch,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteJson(instancePath, rotated, { pretty: true });
      return rotated;
    });
  }

  async function loadTargetRecord(
    characterId: string,
    threadId: string,
  ): Promise<{ isCharacter: boolean; filePath: string; record: CharacterRecord | ThreadRecord }> {
    const charKey = normalizeId(characterId, 'characterId');
    const threadKey = normalizeId(threadId, 'threadId');

    if (charKey === threadKey) {
      const path = characterPath(charKey);
      const parsed = await readJsonFile<unknown>(path);
      if (parsed === undefined) {
        throw persistenceError('CHARACTER_NOT_FOUND', `Character not found: ${charKey}`);
      }
      if (!isValidCharacterRecord(parsed, charKey) || parsed.defaultThreadDeleted) {
        if (isValidCharacterRecord(parsed, charKey) && parsed.defaultThreadDeleted) {
          throw persistenceError('THREAD_NOT_FOUND', `Default thread deleted for character: ${charKey}`);
        }
        throw persistenceError('STORAGE_ERROR', `Invalid character record: ${path}`);
      }
      return { isCharacter: true, filePath: path, record: parsed };
    }

    const path = threadPath(charKey, threadKey);
    const parsed = await readJsonFile<unknown>(path);
    if (parsed === undefined) {
      throw persistenceError('THREAD_NOT_FOUND', `Thread not found: ${charKey}/${threadKey}`);
    }
    if (!isValidThreadRecord(parsed, threadKey) || parsed.characterId !== charKey) {
      throw persistenceError('STORAGE_ERROR', `Invalid thread record: ${path}`);
    }
    return { isCharacter: false, filePath: path, record: parsed };
  }

  async function loadPartitionScope(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<{
    charKey: string;
    threadKey: string;
    partKey: string;
    meta: StoreInstanceMeta;
    filePath: string;
    record: CharacterRecord | ThreadRecord;
    partition: PartitionSession;
  }> {
    const charKey = normalizeId(characterId, 'characterId');
    const threadKey = normalizeId(threadId, 'threadId');
    const partKey = normalizePartitionId(partitionId);
    const meta = await readInstanceMeta();
    const loaded = await loadTargetRecord(charKey, threadKey);
    const partition = findPartition(loaded.record, partKey);
    if (!partition) {
      throw persistenceError('PARTITION_NOT_FOUND', `Partition not found: ${charKey}:${partKey}:${threadKey}`);
    }
    return { charKey, threadKey, partKey, meta, filePath: loaded.filePath, record: loaded.record, partition };
  }

  async function readVerifiedShard(
    characterId: string,
    threadId: string,
    partitionId: string,
    ref: ArchiveShardRef,
  ): Promise<StoredMessage[]> {
    const filePath = archiveShardPath(characterId, threadId, partitionId, ref.shardId);
    const raw = await readUtf8File(filePath);
    if (raw === undefined) {
      throw persistenceError('STORAGE_ERROR', `Missing archive shard: ${ref.shardId}`);
    }
    if (sha256Hex(raw) !== ref.contentSha256) {
      throw persistenceError('STORAGE_ERROR', `Archive shard SHA-256 mismatch: ${ref.shardId}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw persistenceError('STORAGE_ERROR', `Corrupted JSON in archive shard: ${ref.shardId}`, cause);
    }
    const expectedCount = ref.end - ref.start;
    if (!Array.isArray(parsed) || parsed.length !== expectedCount || !parsed.every(isValidStoredMessage)) {
      throw persistenceError('STORAGE_ERROR', `Invalid archive shard payload: ${ref.shardId}`);
    }
    return parsed;
  }

  async function stageShardFile(
    characterId: string,
    threadId: string,
    partitionId: string,
    shardId: string,
    messages: StoredMessage[],
    signal?: AbortSignal,
  ): Promise<{ filePath: string; contentSha256: string }> {
    const dir = archiveDir(characterId, threadId, partitionId);
    await ensurePrivateDir(dir);
    const filePath = join(dir, `${shardId}.json`);
    const serialized = JSON.stringify(messages) + '\n';
    const contentSha256 = sha256Hex(serialized);
    await atomicWriteText(filePath, serialized, { signal });
    return { filePath, contentSha256 };
  }

  const mutationDeps: ChatMutationDeps = {
    activeWindowLimit,
    shardSize,
    archiveShardPath,
    readVerifiedShard,
    stageShardFile,
  };

  async function createCharacter(input: CreateCharacterInput): Promise<CharacterRecord> {
    const id = input.id !== undefined ? normalizeId(input.id, 'characterId') : randomUUID();
    const partitionId = normalizePartitionId(input.activePartitionId ?? DEFAULT_PARTITION_ID);
    const name = input.name.trim();
    const description = input.description.trim();
    if (!name || !description) {
      throw persistenceError('INVALID_INPUT', 'Character name and description must not be empty.');
    }
    const now = input.now ?? new Date().toISOString();
    await ensurePrivateDir(charactersDir);

    const record: CharacterRecord = {
      schemaVersion: 1,
      id,
      characterId: id,
      name,
      description,
      greeting: (input.greeting ?? '').trim(),
      ...(input.structuredProfile ? { structuredProfile: structuredClone(input.structuredProfile) } : {}),
      createdAt: now,
      updatedAt: now,
      activePartitionId: partitionId,
      partitions: {
        [partitionId]: createEmptyPartition(partitionId),
      },
    };

    const run = async (): Promise<CharacterRecord> => {
      const existing = await readJsonFile<unknown>(characterPath(id));
      if (existing !== undefined) {
        throw persistenceError('INVALID_INPUT', `Character already exists: ${id}`);
      }
      await atomicWriteJson(characterPath(id), record, { pretty: true, signal: input.signal });
      return structuredClone(record);
    };

    const membershipHeld = locks.isMembershipHeldInContext(id);
    const threadHeld = locks.isThreadHeldInContext(id);
    if (membershipHeld && threadHeld) {
      return run();
    }
    if (threadHeld) {
      throw persistenceError('LOCK_ORDER_VIOLATION', 'Acquire character membership before its thread lock.');
    }
    if (membershipHeld) {
      return locks.withFence({ threads: [id] }, run);
    }
    return locks.withFence({ membership: id, threads: [id] }, run);
  }

  async function getCharacter(characterId: string): Promise<CharacterRecord | null> {
    const charKey = normalizeId(characterId, 'characterId');
    const parsed = await readJsonFile<unknown>(characterPath(charKey));
    if (parsed === undefined) return null;
    if (!isValidCharacterRecord(parsed, charKey)) {
      throw persistenceError('STORAGE_ERROR', `Invalid character record: ${charKey}`);
    }
    return parsed;
  }

  async function listCharacters(): Promise<CharacterRecord[]> {
    let entries: string[];
    try {
      entries = await readdir(charactersDir);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') return [];
      throw persistenceError('STORAGE_ERROR', 'Failed to list characters directory.', cause);
    }
    const out: CharacterRecord[] = [];
    for (const fileName of entries) {
      if (!fileName.endsWith('.json')) continue;
      const id = fileName.slice(0, -5);
      if (!ID_PATTERN.test(id)) continue;
      const rec = await getCharacter(id);
      if (rec) out.push(rec);
    }
    return out;
  }

  async function createThread(input: CreateThreadInput): Promise<ThreadRecord> {
    const charKey = normalizeId(input.characterId, 'characterId');
    const threadId = input.id !== undefined ? normalizeId(input.id, 'threadId') : randomUUID();
    if (threadId === charKey) {
      throw persistenceError('INVALID_INPUT', 'Extra threadId must differ from characterId.');
    }
    const partitionId = normalizePartitionId(input.activePartitionId ?? DEFAULT_PARTITION_ID);
    const name = input.name.trim();
    if (!name) {
      throw persistenceError('INVALID_INPUT', 'Thread name must not be empty.');
    }
    const now = input.now ?? new Date().toISOString();

    const run = async (): Promise<ThreadRecord> => {
      const character = await getCharacter(charKey);
      if (!character) {
        throw persistenceError('CHARACTER_NOT_FOUND', `Character not found: ${charKey}`);
      }
      const dir = join(threadsBaseDir, charKey);
      await ensurePrivateDir(dir);
      const path = threadPath(charKey, threadId);
      if ((await readJsonFile<unknown>(path)) !== undefined) {
        throw persistenceError('INVALID_INPUT', `Thread already exists: ${threadId}`);
      }
      const record: ThreadRecord = {
        schemaVersion: 1,
        id: threadId,
        characterId: charKey,
        name,
        createdAt: now,
        updatedAt: now,
        activePartitionId: partitionId,
        partitions: {
          [partitionId]: createEmptyPartition(partitionId),
        },
      };
      await atomicWriteJson(path, record, { pretty: true, signal: input.signal });
      return structuredClone(record);
    };

    if (locks.isMembershipHeldInContext(charKey)) {
      return run();
    }
    return locks.withFence({ membership: charKey }, run);
  }

  async function getThread(characterId: string, threadId: string): Promise<ThreadRecord | null> {
    const charKey = normalizeId(characterId, 'characterId');
    const threadKey = normalizeId(threadId, 'threadId');
    if (charKey === threadKey) {
      const char = await getCharacter(charKey);
      if (!char || char.defaultThreadDeleted) return null;
      return char;
    }
    const parsed = await readJsonFile<unknown>(threadPath(charKey, threadKey));
    if (parsed === undefined) return null;
    if (!isValidThreadRecord(parsed, threadKey) || parsed.characterId !== charKey) {
      throw persistenceError('STORAGE_ERROR', `Invalid thread record: ${charKey}/${threadKey}`);
    }
    return parsed;
  }

  async function listThreads(characterId: string): Promise<ThreadRecord[]> {
    const charKey = normalizeId(characterId, 'characterId');
    const character = await getCharacter(charKey);
    if (!character) {
      throw persistenceError('CHARACTER_NOT_FOUND', `Character not found: ${charKey}`);
    }
    const out: ThreadRecord[] = character.defaultThreadDeleted ? [] : [character];
    const dir = join(threadsBaseDir, charKey);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') return out;
      throw persistenceError('STORAGE_ERROR', 'Failed to list threads directory.', cause);
    }
    for (const fileName of entries) {
      if (!fileName.endsWith('.json')) continue;
      const id = fileName.slice(0, -5);
      if (!ID_PATTERN.test(id) || id.toLowerCase() === charKey) continue;
      const rec = await getThread(charKey, id);
      if (rec) out.push(rec);
    }
    return out;
  }

  async function switchPartition(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<HostHead> {
    const charKey = normalizeId(characterId, 'characterId');
    const threadKey = normalizeId(threadId, 'threadId');
    const partKey = normalizePartitionId(partitionId);

    const run = async (): Promise<HostHead> => {
      const meta = await readInstanceMeta();
      const loaded = await loadTargetRecord(charKey, threadKey);
      const record = structuredClone(loaded.record);
      const existing = findPartition(record, partKey);
      const partition = existing ?? createEmptyPartition(partKey);
      if (!existing) record.partitions[partKey] = partition;
      if (!existing || record.activePartitionId !== partition.partitionId) {
        record.activePartitionId = partition.partitionId;
        record.updatedAt = new Date().toISOString();
        await atomicWriteJson(loaded.filePath, record, { pretty: true });
      }
      return buildHead(meta, charKey, threadKey, partition);
    };

    if (locks.isThreadHeldInContext(threadKey)) {
      return run();
    }
    return locks.withFence({ threads: [threadKey] }, run);
  }

  async function readHead(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<HostHead> {
    const scope = await loadPartitionScope(characterId, threadId, partitionId);
    return buildHead(scope.meta, scope.charKey, scope.threadKey, scope.partition);
  }

  async function readActiveWindow(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<{ head: HostHead; messages: StoredMessage[] }> {
    const scope = await loadPartitionScope(characterId, threadId, partitionId);
    return {
      head: buildHead(scope.meta, scope.charKey, scope.threadKey, scope.partition),
      messages: scope.partition.messages,
    };
  }

  async function readPartitionTimeline(
    characterId: string,
    threadId: string,
    partitionId: string,
  ): Promise<PartitionTimelineSnapshot> {
    const scope = await loadPartitionScope(characterId, threadId, partitionId);
    const shards: Array<{ ref: ArchiveShardRef; messages: StoredMessage[] }> = [];
    for (const ref of scope.partition.archive) {
      const messages = await readVerifiedShard(
        scope.charKey,
        scope.threadKey,
        scope.partition.partitionId,
        ref,
      );
      shards.push({ ref, messages });
    }
    return {
      meta: scope.meta,
      head: buildHead(scope.meta, scope.charKey, scope.threadKey, scope.partition),
      partition: scope.partition,
      shards,
    };
  }

  async function readMessageByLocation(
    characterId: string,
    threadId: string,
    partitionId: string,
    generation: number,
    locationKind: 'active' | 'shard',
    shardId: string | null,
    mid: string,
  ): Promise<StoredMessage | null> {
    const charKey = normalizeId(characterId, 'characterId');
    const threadKey = normalizeId(threadId, 'threadId');
    const partKey = normalizePartitionId(partitionId);
    const { record } = await loadTargetRecord(charKey, threadKey);
    const partition = findPartition(record, partKey);
    if (!partition || partition.generation !== generation) return null;

    if (locationKind === 'active') {
      return partition.messages.find((m) => m.mid === mid) ?? null;
    }
    if (!shardId) return null;
    const ref = partition.archive.find((item) => item.shardId === shardId);
    if (!ref) return null;
    const shardMessages = await readVerifiedShard(charKey, threadKey, partition.partitionId, ref);
    return shardMessages.find((m) => m.mid === mid) ?? null;
  }

  async function readPage(
    characterId: string,
    threadId: string,
    partitionId: string,
    before?: number,
    limit = DEFAULT_PAGE_LIMIT,
  ): Promise<MessagePage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
      throw persistenceError('INVALID_INPUT', `Page limit must be 1..${MAX_PAGE_LIMIT}.`);
    }
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) {
      throw persistenceError('INVALID_INPUT', 'Page before cursor must be a non-negative integer.');
    }

    const scope = await loadPartitionScope(characterId, threadId, partitionId);
    const archivedEnd = scope.partition.archive.at(-1)?.end ?? 0;
    const total = archivedEnd + scope.partition.messages.length;
    const end = Math.min(total, before ?? total);
    const start = Math.max(0, end - limit);

    const messages: StoredMessage[] = [];
    if (start < archivedEnd) {
      for (const ref of scope.partition.archive) {
        if (ref.end <= start) continue;
        if (ref.start >= end) break;
        const shardMessages = await readVerifiedShard(
          scope.charKey,
          scope.threadKey,
          scope.partition.partitionId,
          ref,
        );
        const sliceStart = Math.max(0, start - ref.start);
        const sliceEnd = Math.min(shardMessages.length, end - ref.start);
        messages.push(...shardMessages.slice(sliceStart, sliceEnd));
      }
    }
    if (end > archivedEnd) {
      const activeStart = Math.max(0, start - archivedEnd);
      const activeEnd = end - archivedEnd;
      messages.push(...scope.partition.messages.slice(activeStart, activeEnd));
    }

    return {
      messages,
      start,
      total,
      generation: scope.partition.generation,
      revisionSeq: scope.partition.revisionSeq,
      revisionToken: scope.partition.revisionToken,
    };
  }

  async function commitTurn(input: PublishTurnInput): Promise<CommittedTurnPayload> {
    const scope = await loadPartitionScope(input.characterId, input.threadId, input.partitionId);
    const record = structuredClone(scope.record);
    const partition = findPartition(record, scope.partKey)!;

    assertExpectedCas(partition, input, false);
    const previousHead = buildHead(scope.meta, scope.charKey, scope.threadKey, partition);

    const usedMids = new Set(partition.messages.map((m) => m.mid));
    const now = input.now ?? new Date().toISOString();
    const authEpoch = input.authEpoch ?? scope.meta.authEpoch;

    const archivedEnd = partition.archive.at(-1)?.end ?? 0;
    const baseOrdinal = archivedEnd + partition.messages.length;

    const userMessage: StoredMessage = {
      mid: mintUniqueMid(usedMids),
      role: 'user',
      text: input.userText,
      createdAt: now,
      authEpoch,
      collectionEligible: input.collectionEligible,
    };
    const assistantMessage: StoredMessage = {
      mid: mintUniqueMid(usedMids),
      role: 'assistant',
      text: input.assistantText,
      createdAt: now,
      authEpoch,
      collectionEligible: input.collectionEligible,
    };

    const combinedActive = [...partition.messages, userMessage, assistantMessage];
    const stagedFiles: string[] = [];
    const newlyArchivedShards: StagedShardInfo[] = [];
    const nextArchive = [...partition.archive];

    let offset = 0;
    let nextStart = archivedEnd;
    try {
      while (combinedActive.length - offset > activeWindowLimit) {
        const chunkLen = Math.min(shardSize, combinedActive.length - offset - activeWindowLimit);
        const chunk = combinedActive.slice(offset, offset + chunkLen);
        const shardId = randomUUID();
        const { filePath, contentSha256 } = await stageShardFile(
          scope.charKey,
          scope.threadKey,
          partition.partitionId,
          shardId,
          chunk,
          input.signal,
        );
        stagedFiles.push(filePath);
        const start = nextStart;
        const end = start + chunk.length;
        nextArchive.push({ shardId, start, end, contentSha256 });
        newlyArchivedShards.push({ shardId, start, end, messages: chunk });
        nextStart = end;
        offset += chunk.length;
      }

      partition.messages = combinedActive.slice(offset);
      partition.archive = nextArchive;
      if (input.sessionId !== undefined) {
        partition.sessionId = input.sessionId;
      }
      partition.revisionSeq += 1;
      partition.revisionToken = randomUUID();
      record.updatedAt = now;

      await atomicWriteJson(scope.filePath, record, { pretty: true, signal: input.signal });
    } catch (error) {
      await Promise.allSettled(stagedFiles.map((path) => unlinkWithRetry(path)));
      throw error;
    }

    return {
      previousHead,
      head: buildHead(scope.meta, scope.charKey, scope.threadKey, partition),
      userMessage,
      userOrdinal: baseOrdinal,
      assistantMessage,
      assistantOrdinal: baseOrdinal + 1,
      newlyArchivedShards,
    };
  }

  async function commitMutation(input: PublishMutationInput): Promise<CommittedMutationPayload> {
    const scope = await loadPartitionScope(input.characterId, input.threadId, input.partitionId);
    const record = structuredClone(scope.record);
    const partition = findPartition(record, scope.partKey)!;

    assertExpectedCas(partition, input, true);
    const previousHead = buildHead(scope.meta, scope.charKey, scope.threadKey, partition);
    const addPreviousHead = async (applied: Promise<AppliedMutation>): Promise<CommittedMutationPayload> => ({
      ...await applied,
      previousHead,
    });

    const now = input.now ?? new Date().toISOString();
    const archivedEnd = partition.archive.at(-1)?.end ?? 0;
    const total = archivedEnd + partition.messages.length;

    if (input.kind === 'edit') {
      return addPreviousHead(applyEditMutation(
        mutationDeps,
        input,
        scope.meta,
        scope.filePath,
        record,
        partition,
        scope.charKey,
        scope.threadKey,
        partition.partitionId,
        archivedEnd,
        total,
        now,
      ));
    }

    if (input.kind === 'regenerate') {
      return addPreviousHead(applyRegenerateMutation(
        input,
        scope.meta,
        scope.filePath,
        record,
        partition,
        scope.charKey,
        scope.threadKey,
        total,
        now,
      ));
    }

    if (input.kind === 'truncate') {
      return addPreviousHead(applyTruncateMutation(
        mutationDeps,
        input,
        scope.meta,
        scope.filePath,
        record,
        partition,
        scope.charKey,
        scope.threadKey,
        partition.partitionId,
        archivedEnd,
        total,
        now,
      ));
    }

    return addPreviousHead(applyResetMutation(
      mutationDeps,
      input,
      scope.meta,
      scope.filePath,
      record,
      partition,
      scope.charKey,
      scope.threadKey,
      partition.partitionId,
      now,
    ));
  }

  return {
    readInstanceMeta,
    readInstanceMetaSync,
    bumpAuthEpoch,
    rotateInstanceId,
    createCharacter,
    getCharacter,
    listCharacters,
    createThread,
    getThread,
    listThreads,
    switchPartition,
    readHead,
    readActiveWindow,
    readPartitionTimeline,
    readMessageByLocation,
    readPage,
    commitTurn,
    commitMutation,
  };
}
