import { setTimeout as delay } from 'node:timers/promises';
import { createConsistencyCoordinator } from './coordinator.ts';
import { assertRegularOrMissing } from './atomic-json.ts';
import { appendDbOpLog } from './db-op-log.ts';
import { runIdleMaintenanceSlice } from './idle-maintenance.ts';
import { createIndexSyncService, parseBranchId } from './index-sync.ts';
import { createJsonChatStore } from './json-chat-store.ts';
import { createLockFence } from './locks.ts';
import { createSqliteLedgerStore } from './sqlite-ledger-store.ts';
import {
  type CreatePersistenceFacadeOptions,
  type IdleMaintenanceCursor,
  type IdleMaintenanceResult,
  type PersistenceFacade,
  type PublishMutationInput,
  type PublishMutationResult,
  type PublishTurnInput,
  type PublishTurnResult,
  type StoredMessage,
  PersistenceError,
  persistenceError,
} from './types.ts';

export * from './types.ts';
export { formatBranchId, parseBranchId, extractSearchBigrams } from './index-sync.ts';

export function createPersistenceFacade(options: CreatePersistenceFacadeOptions): PersistenceFacade {
  if (!options || typeof options.dataDir !== 'string' || !options.dataDir.trim()) {
    throw persistenceError('INVALID_INPUT', 'createPersistenceFacade requires a non-empty dataDir.');
  }

  const dataDir = options.dataDir;
  const locks = createLockFence(dataDir);
  const chatStore = createJsonChatStore(dataDir, locks, {
    activeWindowLimit: options.activeWindowLimit,
    shardSize: options.shardSize,
  });
  const ledgerStore = createSqliteLedgerStore(dataDir, chatStore);
  const indexSync = createIndexSyncService(chatStore, ledgerStore, locks);
  const coordinator = createConsistencyCoordinator(chatStore, ledgerStore, indexSync, locks, {
    maxReadRetries: options.maxReadRetries,
  });
  let idleWork: Promise<IdleMaintenanceResult> | undefined;
  let closing = false;

  async function maintainIdle(
    branchId: string,
    cursor: IdleMaintenanceCursor = { chat: 0, substring: 0, experience: 0 },
  ): Promise<IdleMaintenanceResult> {
    if (options.safeMode || process.env.SAFE_MODE === '1') return { status: 'safe_mode' };
    const startedAt = performance.now();
    let parsedCharacterId: string | undefined;
    let ok = false;
    let summary: Record<string, string | number | boolean> | undefined;
    let errorCode: string | undefined;
    try {
      if (closing) throw persistenceError('DATABASE_CLOSED', 'SQLite ledger store has been closed.');
      if (idleWork) {
        summary = { status: 'busy' };
        return { status: 'busy' };
      }
      const { characterId, threadId } = parseBranchId(branchId);
      parsedCharacterId = characterId;
      if (!Object.values(cursor).every((value) => value === null || (Number.isSafeInteger(value) && value >= 0))) {
        throw persistenceError('INVALID_INPUT', 'Invalid idle maintenance cursor.');
      }
      idleWork = (async () => {
        if (!(await assertRegularOrMissing(ledgerStore.dbPath))) return { status: 'uninitialized' };
        const { storeInstanceId } = await chatStore.readInstanceMeta();
        return runIdleMaintenanceSlice({
          dbPath: ledgerStore.dbPath, dataDir, characterId, threadId, branchId, storeInstanceId, cursor,
          before: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
        });
      })();
      const result = await idleWork;
      ok = result.status === 'ok';
      summary = {
        status: result.status,
        ...(result.status === 'ok' ? { checkpoint: result.checkpoint, removed: result.removed } : {}),
      };
      return result;
    } catch (error) {
      errorCode = error instanceof PersistenceError ? error.code : 'STORAGE_ERROR';
      throw error;
    } finally {
      idleWork = undefined;
      if (!closing) {
        await appendDbOpLog({
          dataDir,
          safeMode: options.safeMode,
          clientSource: 'persistence:facade',
          op: 'maintain_idle',
          mode: 'write',
          characterId: parsedCharacterId,
          branchId,
          durationMs: performance.now() - startedAt,
          ok,
          ...(summary ? { summary } : {}),
          ...(errorCode ? { errorCode } : {}),
        });
      }
    }
  }

  async function runInThreadFence<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    if (locks.isThreadHeldInContext(threadId)) {
      return fn();
    }
    return locks.withFence({ threads: [threadId] }, fn);
  }

  async function publishTurn(input: PublishTurnInput): Promise<PublishTurnResult> {
    return runInThreadFence(input.threadId, async () => {
      const committed = await chatStore.commitTurn(input);
      // Immediately synchronize derived location & search indexes before releasing thread lock.
      await indexSync.syncTurn(committed);
      return {
        head: committed.head,
        userMid: committed.userMessage.mid,
        assistantMid: committed.assistantMessage.mid,
      };
    });
  }

  async function publishMutation(input: PublishMutationInput): Promise<PublishMutationResult> {
    return runInThreadFence(input.threadId, async () => {
      const committed = await chatStore.commitMutation(input);
      const removedMids = await indexSync.syncMutation(committed);
      return {
        head: committed.head,
        removedMids,
        ...(committed.replacedMessage ? { replacedMid: committed.replacedMessage.mid } : {}),
      };
    });
  }

  async function readMessageByMid(
    branchId: string,
    generation: number,
    mid: string,
  ): Promise<StoredMessage | null> {
    const { characterId, partitionId, threadId } = parseBranchId(branchId);
    const readHead = () => chatStore.readHead(characterId, threadId, partitionId);
    const locate = async (): Promise<StoredMessage | null> => {
      const entry = await indexSync.lookupMessageLocation(branchId, generation, mid);
      if (!entry) return null;
      return chatStore.readMessageByLocation(
        characterId,
        threadId,
        partitionId,
        generation,
        entry.locationKind,
        entry.shardId,
        mid,
      );
    };

    const head = await readHead();
    if (head.generation !== generation) return null;
    // An edit or compaction can retire a shard after the location was sampled.
    try {
      const message = await locate();
      if (message) return message;
    } catch (cause) {
      if (!(cause instanceof PersistenceError) || cause.code !== 'STORAGE_ERROR') throw cause;
      const current = await readHead();
      if (current.revisionToken === head.revisionToken) throw cause;
    }

    const readStableLocation = () => runInThreadFence(threadId, async () => {
      const current = await readHead();
      if (current.generation !== generation) return null;
      await indexSync.ensureBranchIndexed(branchId, current);
      return locate();
    });
    for (let attempt = 0; ; attempt++) {
      try {
        return await readStableLocation();
      } catch (cause) {
        if (!(cause instanceof PersistenceError) || cause.code !== 'CHARACTER_BUSY' || attempt >= 3) throw cause;
        await delay(10 * (attempt + 1));
      }
    }
  }

  async function rotateInstanceId() {
    // Complete cold startup before taking auth, since initial instance creation
    // uses the same fence. A restore may intentionally rebind a mismatched ID.
    try {
      await ledgerStore.ensureOpen();
    } catch (cause) {
      if (!(cause instanceof PersistenceError) || cause.code !== 'STORE_INSTANCE_MISMATCH') throw cause;
    }
    return locks.withFence({ auth: true }, async () => {
      const rotated = await chatStore.rotateInstanceId();
      await ledgerStore.rebindStoreInstance(rotated.storeInstanceId);
      return rotated;
    });
  }

  return {
    dataDir,
    readInstanceMeta: () => chatStore.readInstanceMeta(),
    bumpAuthEpoch: () => chatStore.bumpAuthEpoch(),
    rotateInstanceId,
    withFence: (scope, fn) => locks.withFence(scope, fn),
    isThreadHeldInContext: (threadId) => locks.isThreadHeldInContext(threadId),
    chat: {
      readHead: (characterId, threadId, partitionId) =>
        chatStore.readHead(characterId, threadId, partitionId),
      readMessageByMid,
      readPage: (characterId, threadId, partitionId, before, limit) =>
        chatStore.readPage(characterId, threadId, partitionId, before, limit),
      publishTurn,
      publishMutation,
      createCharacter: (input) => chatStore.createCharacter(input),
      getCharacter: (characterId) => chatStore.getCharacter(characterId),
      listCharacters: () => chatStore.listCharacters(),
      createThread: (input) => chatStore.createThread(input),
      getThread: (characterId, threadId) => chatStore.getThread(characterId, threadId),
      listThreads: (characterId) => chatStore.listThreads(characterId),
      switchPartition: (characterId, threadId, partitionId) =>
        chatStore.switchPartition(characterId, threadId, partitionId),
    },
    memory: {
      openReadSnapshot: (branchId) => ledgerStore.openReadSnapshot(branchId),
      readEvidenceVersion: () => ledgerStore.readEvidenceVersion(),
      commitLedgerTx: (fn, meta) => ledgerStore.commitLedgerTx(fn, meta),
    },
    index: {
      searchVisible: (query) => indexSync.searchVisible(query),
      ensureBranchIndexed: (branchId, hostHead) => indexSync.ensureBranchIndexed(branchId, hostHead),
      rebuildBranchIndex: (branchId) => indexSync.rebuildBranchIndex(branchId),
    },
    coordinator,
    maintainIdle,
    close: () => {
      closing = true;
      const ledgerClose = ledgerStore.close();
      return idleWork ? Promise.all([ledgerClose, idleWork.catch(() => {})]).then(() => {}) : ledgerClose;
    },
  };
}
