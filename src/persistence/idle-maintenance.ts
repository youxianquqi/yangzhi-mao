import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { assertRegularOrMissing } from './atomic-json.ts';
import { createLockFence } from './locks.ts';
import type { IdleMaintenanceCursor, IdleMaintenanceResult } from './types.ts';
import { PersistenceError, persistenceError } from './types.ts';

interface Slice {
  dbPath: string;
  dataDir: string;
  characterId: string;
  threadId: string;
  branchId: string;
  storeInstanceId: string;
  before: string;
  cursor: IdleMaintenanceCursor;
}

const PAGE = 128;

function isBusy(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  return typeof code === 'number' && (code & 255) === 5; // SQLITE_BUSY and extended codes
}

function sweep(input: Slice): IdleMaintenanceResult {
  const db = new DatabaseSync(input.dbPath, { timeout: 0 });
  try {
    db.exec('PRAGMA busy_timeout = 0');
    if (db.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get()?.value !== input.storeInstanceId) {
      throw persistenceError('STORE_INSTANCE_MISMATCH', 'Store changed before idle maintenance.');
    }
    db.exec('BEGIN IMMEDIATE');
    let removed = 0;
    const next = { ...input.cursor };
    try {
      const expired = db.prepare(`
        SELECT 1 FROM experiences e JOIN commits c ON c.evidence_version = e.invalidated_version
        WHERE e.branch_id = ? AND e.id = ? AND e.invalidated = 1 AND c.created_at < ?
      `);
      for (const [key, table, columns] of [
        ['chat', 'chat_search_fts', 'doc_kind, doc_id AS id'],
        ['substring', 'recall_substring_fts', "'experience' AS doc_kind, exp_id AS id"],
      ] as const) {
        const after = next[key];
        if (after === null) continue;
        if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(table)) {
          next[key] = null;
          continue;
        }
        // Seek by FTS rowid, then filter the bounded page, not the whole FTS table.
        const rows = db.prepare(`SELECT rowid, branch_id, ${columns} FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`)
          .all(after);
        const remove = db.prepare(`DELETE FROM ${table} WHERE rowid = ?`);
        for (const row of rows) {
          if (row.doc_kind !== 'experience' || row.branch_id !== input.branchId) continue;
          const id = String(row.id);
          if (key === 'chat' && !id.startsWith('exp:')) continue;
          if (expired.get(input.branchId, key === 'chat' ? id.slice(4) : id, input.before)) {
            removed += Number(remove.run(row.rowid).changes);
          }
        }
        next[key] = rows.length < PAGE ? null : Number(rows.at(-1)!.rowid);
      }
      if (next.experience !== null) {
        const rows = db.prepare(`SELECT rowid, id, branch_id, invalidated FROM experiences
          WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`).all(next.experience);
        const remove = db.prepare("DELETE FROM search_bigrams WHERE branch_id = ? AND doc_kind = 'experience' AND doc_id = ?");
        const clearDirty = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'recall_substring_dirty'").get()
          ? db.prepare('DELETE FROM recall_substring_dirty WHERE exp_id = ?') : undefined;
        for (const row of rows) {
          if (row.branch_id === input.branchId && row.invalidated === 1 && expired.get(input.branchId, row.id, input.before)) {
            removed += Number(remove.run(input.branchId, row.id).changes);
            removed += Number(clearDirty?.run(row.id).changes ?? 0);
          }
        }
        next.experience = rows.length < PAGE ? null : Number(rows.at(-1)!.rowid);
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }

    // The 0x10000 flag considers all tables on this fresh maintenance connection.
    try {
      if (Object.values(next).every((value) => value === null)) db.exec('PRAGMA optimize=0x10002');
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    let checkpoint: 'busy' | 'truncated' = 'busy';
    try {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (row?.busy === 0) checkpoint = 'truncated';
    } catch (error) {
      if (!isBusy(error)) throw error;
    }
    return {
      status: 'ok', checkpoint, removed,
      ...(Object.values(next).some((value) => value !== null) ? { next } : {}),
    };
  } catch (error) {
    if (isBusy(error)) return { status: 'busy' };
    throw error;
  } finally {
    db.close();
  }
}

async function runLocked(input: Slice): Promise<IdleMaintenanceResult> {
  if (process.env.SAFE_MODE === '1') return { status: 'safe_mode' };
  if (!(await assertRegularOrMissing(input.dbPath))) return { status: 'uninitialized' };
  try {
    return await createLockFence(input.dataDir).withFence(
      { membership: input.characterId, threads: [input.threadId], auth: true, tryAuth: true },
      async () => {
        if (!(await assertRegularOrMissing(input.dbPath))) return { status: 'uninitialized' };
        return sweep(input);
      },
    );
  } catch (error) {
    if (error instanceof PersistenceError && error.code === 'CHARACTER_BUSY') return { status: 'busy' };
    throw error;
  }
}

if (!isMainThread && parentPort && workerData?.kind === 'write-idle-maintenance') {
  parentPort.postMessage(await runLocked(workerData.input as Slice));
}

export async function runIdleMaintenanceSlice(input: Slice): Promise<IdleMaintenanceResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      // Do not inherit --test/inspector flags from the foreground host.
      execArgv: ['--experimental-strip-types'],
      workerData: { kind: 'write-idle-maintenance', input },
    });
    let result: IdleMaintenanceResult | undefined;
    worker.once('message', (value: IdleMaintenanceResult) => { result = value; });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code === 0 && result) resolve(result);
      else reject(persistenceError('STORAGE_ERROR', 'Idle maintenance worker exited unexpectedly.'));
    });
  });
}
