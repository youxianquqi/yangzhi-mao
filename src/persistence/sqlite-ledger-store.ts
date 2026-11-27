import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertRegularOrMissing,
  assertRegularOrMissingSync,
  ensurePrivateDir,
  ensurePrivateDirSync,
} from './atomic-json.ts';
import type { JsonChatStore } from './json-chat-store.ts';
import { rebuildRecallSubstringIndex, recallSubstringIndexReady } from './recall-substring-index.ts';
import {
  type BranchSyncRecord,
  type CommitLedgerResult,
  type CommitLedgerTxMeta,
  type IndexSyncStatus,
  type IndexSyncWatermark,
  type MemoryReadSnapshot,
  type MemoryWriteTx,
  PersistenceError,
  persistenceError,
} from './types.ts';

const SCHEMA_VERSION = 1;
const SCHEMA_SQL = readFileSync(new URL('./schema-v1.sql', import.meta.url), 'utf8');
const CORE_EXTENSION = SCHEMA_SQL.slice(SCHEMA_SQL.indexOf('-- Core memory extension'));

type LifecycleState = 'idle' | 'initializing' | 'open' | 'closing' | 'closed';

function safeRollback(conn: DatabaseSync): void {
  if (!conn.isOpen) return;
  try {
    conn.exec('ROLLBACK');
  } catch {
    // Expected during unwind when SQLite already auto-aborted or no transaction is active.
  }
}

function safeClose(conn: DatabaseSync | null | undefined): void {
  if (!conn || !conn.isOpen) return;
  try {
    conn.close();
  } catch {
    // Best-effort connection cleanup during shutdown or error unwind.
  }
}

export interface SqliteLedgerStore {
  readonly dbPath: string;
  ensureOpen(): Promise<DatabaseSync>;
  readEvidenceVersion(): Promise<number>;
  openReadSnapshot(branchId: string): MemoryReadSnapshot;
  commitLedgerTx<T>(
    fn: (tx: MemoryWriteTx) => T,
    meta?: CommitLedgerTxMeta,
  ): Promise<CommitLedgerResult<T>>;
  runWriteTx<T>(fn: (db: DatabaseSync) => T): Promise<T>;
  rebindStoreInstance(newStoreInstanceId: string): Promise<void>;
  getState(): LifecycleState;
  close(): Promise<void>;
}

function configureConnectionPragmas(conn: DatabaseSync): number {
  conn.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  const currentVersion = Number(conn.prepare('PRAGMA user_version').get()?.user_version ?? 0);
  if (currentVersion !== 0 && currentVersion !== SCHEMA_VERSION) {
    throw persistenceError('STORAGE_ERROR', `Unsupported SQLite schema version: ${currentVersion}`);
  }
  conn.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
  return currentVersion;
}

function initializeFreshSchema(txDb: DatabaseSync, storeInstanceId: string): void {
  const objectCount = Number(
    txDb.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()?.count ?? 0,
  );
  if (objectCount !== 0) {
    throw persistenceError('STORAGE_ERROR', 'Refusing to initialize a non-empty unversioned database.');
  }
  txDb.exec(SCHEMA_SQL);
  const insertMeta = txDb.prepare('INSERT INTO store_meta (key, value) VALUES (?, ?)');
  insertMeta.run('store_instance_id', storeInstanceId);
  insertMeta.run('schema_version', String(SCHEMA_VERSION));
  insertMeta.run('created_at', new Date().toISOString());
  insertMeta.run('core_memory_schema', '1');
  txDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

function migrateCoreMemory(db: DatabaseSync): void {
  const installed = "SELECT 1 FROM store_meta WHERE key = 'core_memory_schema'";
  if (db.prepare(installed).get()) return;
  executeSyncTransaction(db, 'BEGIN IMMEDIATE', (txDb) => {
    if (txDb.prepare(installed).get()) return;
    txDb.exec(CORE_EXTENSION);
    // Use only typed ledger structure when importing older experiences. Semantic
    // importance and coverage can be supplied by later evidence-backed proposals.
    txDb.exec(`
      WITH roots AS (
        SELECT e.id, e.created_version, e.event_type,
          e.invalidated = 0 AND b.hidden = 0 AS eligible,
          e.event_type = 'commitment' AND NOT EXISTS (
            SELECT 1 FROM experience_edges edge JOIN experiences src ON src.id = edge.from_exp_id
            WHERE edge.to_exp_id = e.id AND edge.edge_class = 'effect'
              AND src.invalidated = 0 AND src.branch_id = e.branch_id
          ) AS protected
        FROM experiences e JOIN branches b ON b.branch_id = e.branch_id
        WHERE (e.event_type IN ('fact', 'commitment', 'cancel', 'fulfill', 'correction', 'supersession')
          OR EXISTS (SELECT 1 FROM experience_edges WHERE to_exp_id = e.id AND edge_class = 'effect'))
          AND NOT EXISTS (SELECT 1 FROM experience_edges WHERE from_exp_id = e.id AND edge_class = 'effect')
      ), ranked AS (
        SELECT *, row_number() OVER (ORDER BY eligible DESC, protected DESC, created_version DESC, id) AS rank
        FROM roots
      )
      INSERT INTO memory_items (memory_id, user_id, root_exp_id, core_status, importance_tier, updated_version)
      SELECT 'mem:' || id, 'local', id,
        CASE WHEN eligible = 0 OR rank > (SELECT capacity_k FROM user_memory_config WHERE user_id = 'local')
             THEN 'archived_history' WHEN protected THEN 'protected_core' ELSE 'core' END,
        CASE WHEN event_type = 'commitment' THEN 'commitment' ELSE 'normal' END, created_version
      FROM ranked;

      WITH RECURSIVE versions(exp_id, memory_id) AS (
        SELECT root_exp_id, memory_id FROM memory_items
        UNION
        SELECT edge.from_exp_id, versions.memory_id FROM versions
        JOIN experience_edges edge ON edge.to_exp_id = versions.exp_id AND edge.edge_class = 'effect'
      )
      INSERT INTO memory_item_experiences (exp_id, memory_id)
      SELECT exp_id, coalesce(
        (SELECT memory_id FROM memory_items WHERE root_exp_id = versions.exp_id), min(memory_id)
      ) FROM versions GROUP BY exp_id;

      INSERT INTO store_meta (key, value) VALUES ('core_memory_schema', '1');
    `);
  });
}

function initializeDatabaseConnection(
  dbPath: string,
  storeInstanceId: string,
): DatabaseSync {
  const conn = new DatabaseSync(dbPath);
  try {
    const currentVersion = configureConnectionPragmas(conn);
    if (currentVersion === 0) {
      const objectCount = Number(
        conn.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()?.count ?? 0,
      );
      if (objectCount !== 0) {
        throw persistenceError('STORAGE_ERROR', 'Refusing to initialize a non-empty unversioned database.');
      }
      executeSyncTransaction(conn, 'BEGIN IMMEDIATE', (txDb) => {
        const lockedVersion = Number(txDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
        if (lockedVersion === 0) {
          initializeFreshSchema(txDb, storeInstanceId);
        } else {
          const existingId = txDb.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get()?.value;
          if (lockedVersion !== SCHEMA_VERSION || existingId !== storeInstanceId) {
            throw persistenceError(
              'STORE_INSTANCE_MISMATCH',
              'Database initialized concurrently with a different schema or store instance.',
            );
          }
        }
      });
    } else {
      const existingId = conn.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get()?.value;
      if (existingId !== storeInstanceId) {
        throw persistenceError(
          'STORE_INSTANCE_MISMATCH',
          `Database store_instance_id (${String(existingId)}) does not match instance.json (${storeInstanceId}).`,
        );
      }
    }

    migrateCoreMemory(conn);
    return conn;
  } catch (error) {
    safeClose(conn);
    throw error;
  }
}

export function readBranchSyncFromDb(db: DatabaseSync, branchId: string): BranchSyncRecord | null {
  const row = db
    .prepare(
      'SELECT branch_id, synced_generation, synced_revision_seq, synced_revision_token, ' +
        'last_auth_epoch, processed_cursor_json, updated_version FROM branch_sync WHERE branch_id = ?',
    )
    .get(branchId);
  if (!row) return null;
  return {
    branchId: String(row.branch_id),
    syncedGeneration: Number(row.synced_generation),
    syncedRevisionSeq: Number(row.synced_revision_seq),
    syncedRevisionToken: row.synced_revision_token === null ? null : String(row.synced_revision_token),
    lastAuthEpoch: Number(row.last_auth_epoch),
    processedCursorJson: String(row.processed_cursor_json),
    updatedVersion: Number(row.updated_version),
  };
}

export function readWatermarkFromDb(db: DatabaseSync, branchId: string): IndexSyncWatermark | null {
  const row = db
    .prepare(
      'SELECT branch_id, indexed_generation, indexed_revision_seq, indexed_revision_token, ' +
        'status, updated_at FROM index_sync_watermark WHERE branch_id = ?',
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

function executeSyncTransaction<T>(
  db: DatabaseSync,
  beginSql: 'BEGIN DEFERRED' | 'BEGIN IMMEDIATE',
  callback: (conn: DatabaseSync) => T,
): T {
  db.exec(beginSql);
  try {
    const result = callback(db);
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      'then' in result
    ) {
      throw persistenceError('INVALID_INPUT', 'SQLite transaction callback must be synchronous.');
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    safeRollback(db);
    throw error;
  }
}

export function createSqliteLedgerStore(
  dataDir: string,
  chatStore: JsonChatStore,
): SqliteLedgerStore {
  const memoryDir = join(dataDir, 'memory');
  const dbPath = join(memoryDir, 'memory.sqlite');

  let state: LifecycleState = 'idle';
  let closeRequested = false;
  let db: DatabaseSync | null = null;
  let initPromise: Promise<DatabaseSync> | null = null;
  let closePromise: Promise<void> | null = null;
  let writeQueue: Promise<void> = Promise.resolve();
  const activeSnapshots = new Set<DatabaseSync>();

  function isClosedOrClosing(): boolean {
    return closeRequested || state === 'closing' || state === 'closed';
  }

  function assertOpenAllowed(): void {
    if (isClosedOrClosing()) {
      throw persistenceError('DATABASE_CLOSED', 'SQLite ledger store has been closed.');
    }
  }

  async function ensureOpen(): Promise<DatabaseSync> {
    assertOpenAllowed();
    if (state === 'open' && db?.isOpen) {
      return db;
    }
    if (initPromise) {
      const conn = await initPromise;
      if (isClosedOrClosing() || !conn.isOpen) {
        throw persistenceError('DATABASE_CLOSED', 'SQLite ledger store closed during initialization.');
      }
      return conn;
    }

    state = 'initializing';
    initPromise = (async () => {
      await ensurePrivateDir(memoryDir);
      assertOpenAllowed();
      await assertRegularOrMissing(dbPath);
      assertOpenAllowed();
      const meta = await chatStore.readInstanceMeta();
      assertOpenAllowed();
      const conn = initializeDatabaseConnection(dbPath, meta.storeInstanceId);
      if (closeRequested) {
        safeClose(conn);
        throw persistenceError('DATABASE_CLOSED', 'SQLite ledger store closed during initialization.');
      }
      db = conn;
      state = 'open';
      return conn;
    })();

    try {
      const conn = await initPromise;
      assertOpenAllowed();
      return conn;
    } catch (error) {
      if (state === 'initializing') {
        state = closeRequested ? 'closed' : 'idle';
      }
      throw error;
    } finally {
      initPromise = null;
    }
  }

  function ensureOpenSync(): DatabaseSync {
    assertOpenAllowed();
    if (state === 'open' && db?.isOpen) {
      return db;
    }
    if (state === 'initializing') {
      throw persistenceError(
        'STORAGE_ERROR',
        'SQLite ledger store is currently initializing asynchronously.',
      );
    }

    if (!assertRegularOrMissingSync(dbPath)) {
      throw persistenceError('STORAGE_ERROR', 'Initialize the SQLite ledger asynchronously before opening a snapshot.');
    }
    ensurePrivateDirSync(memoryDir);
    const meta = chatStore.readInstanceMetaSync();
    const conn = initializeDatabaseConnection(dbPath, meta.storeInstanceId);
    db = conn;
    state = 'open';
    return conn;
  }

  function openReadSnapshot(branchId: string): MemoryReadSnapshot {
    // Ensure primary DB is initialized first so schema & WAL exist before opening reader snapshot.
    ensureOpenSync();
    if (!assertRegularOrMissingSync(dbPath)) {
      throw persistenceError('STORAGE_ERROR', 'SQLite ledger file disappeared before opening the snapshot.');
    }
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    let snapshotClosed = false;
    try {
      reader.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      reader.exec('BEGIN DEFERRED');
      // First actual read locks the WAL snapshot watermark v for this transaction.
      const versionRow = reader.prepare('SELECT COALESCE(MAX(evidence_version), 0) AS v FROM commits').get();
      const metaRow = reader.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get();
      const evidenceVersion = Number(versionRow?.v ?? 0);
      const storeInstanceId = String(metaRow?.value ?? '');
      activeSnapshots.add(reader);

      return {
        branchId,
        evidenceVersion,
        storeInstanceId,
        db: reader,
        readBranchSync(): BranchSyncRecord | null {
          if (snapshotClosed || !reader.isOpen) {
            throw persistenceError('DATABASE_CLOSED', 'Read snapshot is already closed.');
          }
          return readBranchSyncFromDb(reader, branchId);
        },
        readWatermark(): IndexSyncWatermark | null {
          if (snapshotClosed || !reader.isOpen) {
            throw persistenceError('DATABASE_CLOSED', 'Read snapshot is already closed.');
          }
          return readWatermarkFromDb(reader, branchId);
        },
        close(): void {
          if (snapshotClosed) return;
          snapshotClosed = true;
          activeSnapshots.delete(reader);
          safeRollback(reader);
          safeClose(reader);
        },
      };
    } catch (error) {
      activeSnapshots.delete(reader);
      safeClose(reader);
      throw error;
    }
  }

  async function readEvidenceVersion(): Promise<number> {
    const conn = await ensureOpen();
    assertOpenAllowed();
    return Number(conn.prepare('SELECT COALESCE(MAX(evidence_version), 0) AS v FROM commits').get()?.v ?? 0);
  }

  function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    if (closeRequested || state === 'closing' || state === 'closed') {
      return Promise.reject(persistenceError('DATABASE_CLOSED', 'SQLite ledger store has been closed.'));
    }
    const run = writeQueue.then(task, task);
    writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function runWriteTx<T>(fn: (conn: DatabaseSync) => T): Promise<T> {
    return enqueueWrite(async () => {
      const conn = await ensureOpen();
      assertOpenAllowed();
      return executeSyncTransaction(conn, 'BEGIN IMMEDIATE', (txDb) => {
        // Optional derived schema is installed only by an explicit write, never by recall.
        if (process.env.SAFE_MODE !== '1' && !recallSubstringIndexReady(txDb)) rebuildRecallSubstringIndex(txDb);
        return fn(txDb);
      });
    });
  }

  async function commitLedgerTx<T>(
    fn: (tx: MemoryWriteTx) => T,
    meta: CommitLedgerTxMeta = {},
  ): Promise<CommitLedgerResult<T>> {
    return runWriteTx((conn) => {
      const source = meta.source ?? 'system:repair';
      const branchId = meta.branchId ?? null;
      const opKind = meta.opKind ?? 'mutate';
      const createdAt = meta.createdAt ?? new Date().toISOString();

      const insertResult = conn
        .prepare('INSERT INTO commits (source, branch_id, op_kind, created_at) VALUES (?, ?, ?, ?)')
        .run(source, branchId, opKind, createdAt);
      const evidenceVersion = Number(insertResult.lastInsertRowid);

      const value = fn({
        evidenceVersion,
        db: conn,
        source,
        branchId,
        opKind,
      });

      if (
        value !== null &&
        (typeof value === 'object' || typeof value === 'function') &&
        'then' in value
      ) {
        throw persistenceError('INVALID_INPUT', 'commitLedgerTx callback must be synchronous.');
      }

      return { evidenceVersion, value };
    });
  }

  async function rebindStoreInstance(newStoreInstanceId: string): Promise<void> {
    return enqueueWrite(async () => {
      assertOpenAllowed();
      await ensurePrivateDir(memoryDir);
      assertOpenAllowed();
      await assertRegularOrMissing(dbPath);
      assertOpenAllowed();
      if (initPromise) {
        try {
          await initPromise;
        } catch (error) {
          assertOpenAllowed();
          // During rotation a concurrent opener can see the new host marker
          // before this queued writer has rebound the database.
          if (!(error instanceof PersistenceError) || error.code !== 'STORE_INSTANCE_MISMATCH') throw error;
        }
        assertOpenAllowed();
      }

      const conn = db?.isOpen ? db : new DatabaseSync(dbPath);
      const shouldAdopt = db !== conn;
      try {
        configureConnectionPragmas(conn);
        assertOpenAllowed();
        executeSyncTransaction(conn, 'BEGIN IMMEDIATE', (txDb) => {
          const userVersion = Number(txDb.prepare('PRAGMA user_version').get()?.user_version ?? 0);
          if (userVersion === 0) {
            initializeFreshSchema(txDb, newStoreInstanceId);
          } else if (userVersion === SCHEMA_VERSION) {
            txDb
              .prepare(
                "INSERT INTO store_meta (key, value) VALUES ('store_instance_id', ?) " +
                  'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
              )
              .run(newStoreInstanceId);
            txDb
              .prepare("UPDATE index_sync_watermark SET status = 'stale', updated_at = ?")
              .run(new Date().toISOString());
          } else {
            throw persistenceError('STORAGE_ERROR', `Unsupported SQLite schema version: ${userVersion}`);
          }
        });
        if (shouldAdopt) {
          db = conn;
          state = 'open';
        }
      } catch (error) {
        if (shouldAdopt) {
          safeClose(conn);
        }
        throw error;
      }
    });
  }

  async function close(): Promise<void> {
    if (state === 'closed') return;
    if (closePromise) return closePromise;

    closeRequested = true;
    state = 'closing';
    closePromise = (async () => {
      try {
        if (initPromise) {
          await initPromise.catch(() => {});
        }
        await writeQueue.catch(() => {});
      } finally {
        for (const snapshotConn of Array.from(activeSnapshots)) {
          activeSnapshots.delete(snapshotConn);
          safeRollback(snapshotConn);
          safeClose(snapshotConn);
        }
        safeClose(db);
        db = null;
        state = 'closed';
      }
    })();

    return closePromise;
  }

  return {
    dbPath,
    ensureOpen,
    readEvidenceVersion,
    openReadSnapshot,
    commitLedgerTx,
    runWriteTx,
    rebindStoreInstance,
    getState: () => state,
    close,
  };
}
