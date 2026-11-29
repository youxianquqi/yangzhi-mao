import { appendFile, chmod, lstat, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertRegularOrMissing,
  ensurePrivateDir,
  isErrnoException,
  retryOnTransientFsError,
} from './atomic-json.ts';

export const DB_OPS_LOG_DIR = 'logs';
export const DB_OPS_LOG_FILENAME = 'db-ops.jsonl';
export const DB_OPS_LOG_BACKUP_FILENAME = 'db-ops.jsonl.1';
export const MAX_DB_OPS_LOG_BYTES = 2 * 1024 * 1024;

export type DbOpMode = 'read' | 'write';

export type DbOpName =
  | 'get_runtime_status'
  | 'list_characters'
  | 'get_character'
  | 'recall_snapshot'
  | 'recall_history'
  | 'propose_memory'
  | 'create_character'
  | 'import_card'
  | 'manage_thread'
  | 'maintain_idle'
  | 'fetch_pending_digest'
  | 'commit_digest_cursor';

export type DbOpSummaryValue = string | number | boolean;
export type DbOpSummary = Record<string, DbOpSummaryValue>;

export interface DbOpLogInput {
  dataDir: string;
  safeMode?: boolean;
  clientSource: string;
  op: DbOpName;
  mode: DbOpMode;
  characterId?: string;
  branchId?: string;
  durationMs: number;
  ok: boolean;
  summary?: DbOpSummary;
  errorCode?: string;
  maxBytes?: number;
}

export interface DbOpLogEntry {
  ts: string;
  pid: number;
  clientSource: string;
  op: DbOpName;
  mode: DbOpMode;
  characterId?: string;
  branchId?: string;
  durationMs: number;
  ok: boolean;
  summary?: DbOpSummary;
  errorCode?: string;
}

const SAFE_CLIENT_SOURCE_PATTERN = /^[a-z0-9:._-]{1,80}$/i;
const SAFE_CHARACTER_ID_PATTERN = /^[a-z0-9._-]{1,64}$/i;
const SAFE_BRANCH_ID_PATTERN = /^[a-z0-9._:-]{1,196}$/i;
const SAFE_ERROR_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/;
const SAFE_SUMMARY_KEY_PATTERN = /^[a-zA-Z0-9_]{1,40}$/;
const SAFE_SUMMARY_STR_PATTERN = /^[a-z0-9_:-]{1,64}$/i;

const writeQueues = new Map<string, Promise<void>>();

function sanitizeClientSource(raw: string): string {
  const trimmed = raw.trim();
  if (SAFE_CLIENT_SOURCE_PATTERN.test(trimmed)) return trimmed;
  const cleaned = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9:._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 80);
  return SAFE_CLIENT_SOURCE_PATTERN.test(cleaned) ? cleaned : 'unknown';
}

function sanitizeSummary(raw?: DbOpSummary): DbOpSummary | undefined {
  if (!raw) return undefined;
  const out: DbOpSummary = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!SAFE_SUMMARY_KEY_PATTERN.test(key)) continue;
    if (typeof value === 'boolean') {
      out[key] = value;
      count++;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      count++;
    } else if (typeof value === 'string' && SAFE_SUMMARY_STR_PATTERN.test(value)) {
      out[key] = value;
      count++;
    }
    if (count >= 12) break;
  }
  return count > 0 ? out : undefined;
}

function buildSanitizedEntry(input: DbOpLogInput): DbOpLogEntry {
  const safeCharacterId =
    typeof input.characterId === 'string' && SAFE_CHARACTER_ID_PATTERN.test(input.characterId)
      ? input.characterId.toLowerCase()
      : undefined;
  const safeBranchId =
    typeof input.branchId === 'string' && SAFE_BRANCH_ID_PATTERN.test(input.branchId)
      ? input.branchId
      : undefined;
  const safeErrorCode =
    typeof input.errorCode === 'string' && SAFE_ERROR_CODE_PATTERN.test(input.errorCode)
      ? input.errorCode
      : undefined;
  const safeSummary = sanitizeSummary(input.summary);

  return {
    ts: new Date().toISOString(),
    pid: process.pid,
    clientSource: sanitizeClientSource(input.clientSource),
    op: input.op,
    mode: input.mode,
    ...(safeCharacterId !== undefined ? { characterId: safeCharacterId } : {}),
    ...(safeBranchId !== undefined ? { branchId: safeBranchId } : {}),
    durationMs: Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0)),
    ok: Boolean(input.ok),
    ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
    ...(safeErrorCode !== undefined ? { errorCode: safeErrorCode } : {}),
  };
}

async function rotateIfNeeded(
  logPath: string,
  backupPath: string,
  nextLineBytes: number,
  maxBytes: number,
): Promise<boolean> {
  const exists = await assertRegularOrMissing(logPath);
  if (!exists) return false;

  const stat = await retryOnTransientFsError(() => lstat(logPath));
  if (stat.size <= 0 || (stat.size < maxBytes && stat.size + nextLineBytes <= maxBytes)) {
    return true;
  }

  await assertRegularOrMissing(backupPath);
  try {
    await retryOnTransientFsError(() => rename(logPath, backupPath));
  } catch (error) {
    if (!isErrnoException(error) || (error.code !== 'EEXIST' && error.code !== 'EPERM')) {
      throw error;
    }
    await rm(backupPath, { force: true });
    await retryOnTransientFsError(() => rename(logPath, backupPath));
  }
  return false;
}

/**
 * Appends a strictly sanitized metadata line to `<DATA_DIR>/logs/db-ops.jsonl`.
 * Silently degrades on I/O errors and performs zero filesystem writes in safe mode.
 */
export async function appendDbOpLog(input: DbOpLogInput): Promise<void> {
  if (input.safeMode || process.env.SAFE_MODE === '1') return;
  if (typeof input.dataDir !== 'string' || !input.dataDir.trim()) return;

  const logDir = join(input.dataDir, DB_OPS_LOG_DIR);
  const logPath = join(logDir, DB_OPS_LOG_FILENAME);
  const backupPath = join(logDir, DB_OPS_LOG_BACKUP_FILENAME);
  const maxBytes =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? input.maxBytes
      : MAX_DB_OPS_LOG_BYTES;

  const previous = writeQueues.get(logPath) ?? Promise.resolve();
  const next = previous.then(async () => {
    try {
      const entry = buildSanitizedEntry(input);
      const line = `${JSON.stringify(entry)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');

      await ensurePrivateDir(logDir);
      const existed = await rotateIfNeeded(logPath, backupPath, lineBytes, maxBytes);
      await retryOnTransientFsError(() =>
        appendFile(logPath, line, { encoding: 'utf8', mode: 0o600 }),
      );
      if (!existed && process.platform !== 'win32') {
        await chmod(logPath, 0o600).catch(() => {});
      }
    } catch {
      // Never block or fail caller DB/MCP operations due to diagnostic log I/O errors.
    }
  });

  writeQueues.set(logPath, next);
  try {
    await next;
  } finally {
    if (writeQueues.get(logPath) === next) {
      writeQueues.delete(logPath);
    }
  }
}
