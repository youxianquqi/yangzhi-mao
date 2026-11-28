import { randomBytes, randomUUID } from 'node:crypto';
import { lstat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  atomicWriteJson,
  ensurePrivateDir,
  isErrnoException,
  isTransientWindowsFsError,
  readJsonFile,
  retryOnTransientFsError,
  sha256Hex,
} from './atomic-json.ts';
import { persistenceError } from './types.ts';

export const SESSION_WATCH_REGISTRY_FILENAME = 'session-watch-registry.json';
export const HOST_DIGEST_CURSOR_FILENAME = 'host-digest-cursor.json';
export const SESSION_MATCH_TOKEN_PREFIX = 'wm_';
export const DEFAULT_REGISTRY_MAX_ENTRIES = 200;
export const DEFAULT_REGISTRY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_ARCHIVED_MISSING_CAP = 200;
export const DEFAULT_BASELINE_SKIPPED_CAP = 500;
export const DEFAULT_COLD_START_WINDOW_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TOKEN_CLOCK_TOLERANCE_MS = 60_000;

const TOKEN_BYTES = 16;
const TOKEN_EXACT_PATTERN = /^wm_[0-9a-f]{24,64}$/;
const TOKEN_SEARCH_PATTERN = /\bwm_[0-9a-f]{24,64}\b/g;
const LOCK_STALE_AGE_MS = 30_000;
const LOCK_TIMEOUT_MS = 3_000;
const CURRENT_HOST = hostname();

export interface SessionWatchRegistryEntry {
  token: string;
  characterId: string;
  threadId: string;
  partitionId: string;
  issuedAt: string;
  boundFilePath?: string;
}

export interface SessionWatchRegistry {
  schemaVersion: 1;
  entries: SessionWatchRegistryEntry[];
  updatedAt: string;
}

export type HostWatchStatus = 'pending' | 'confirmed' | 'ignored' | 'rejected';

export interface HostWatchEntry {
  filePath: string;
  host: string;
  characterId: string;
  threadId: string;
  partitionId?: string;
  matchedToken: string;
  status: HostWatchStatus;
  byteOffset: number;
  lastSize: number;
  lastMtimeMs: number;
  pendingSnippetHash: string;
  updatedAt: string;
  reason?: string;
}

export interface ArchivedMissingWatchEntry {
  filePath: string;
  host: string;
  characterId: string;
  threadId: string;
  matchedToken: string;
  previousStatus: HostWatchStatus;
  byteOffset: number;
  archivedAt: string;
  reason: 'file_missing';
}

export interface HostColdStartBaseline {
  establishedAt: string;
  cutoffMs: number;
  skippedCount: number;
  skippedFiles?: string[];
}

export interface HostWatchState {
  schemaVersion: 1;
  files: Record<string, HostWatchEntry>;
  archivedMissing?: ArchivedMissingWatchEntry[];
  baseline?: HostColdStartBaseline;
  updatedAt: string;
}

export interface IssueSessionWatchTokenOptions {
  dataDir: string;
  characterId: string;
  threadId: string;
  partitionId: string;
  safeMode?: boolean;
  nowMs?: number;
  maxEntries?: number;
  maxAgeMs?: number;
  signal?: AbortSignal;
}

export interface ReadRegistryOptions {
  nowMs?: number;
  maxAgeMs?: number;
}

export interface RegisterPendingWatchInput {
  filePath: string;
  host: string;
  characterId: string;
  threadId: string;
  partitionId?: string;
  matchedToken: string;
  byteOffset: number;
  lastSize: number;
  lastMtimeMs: number;
  pendingSnippetHash: string;
  nowMs?: number;
}

export interface ConfirmPendingWatchOptions {
  expectedToken?: string;
  expectedSnippetHash?: string;
  characterId?: string;
  threadId?: string;
  byteOffset?: number;
  lastSize?: number;
  lastMtimeMs?: number;
  nowMs?: number;
}

export type ConfirmPendingWatchResult =
  | { ok: true; entry: HostWatchEntry }
  | { ok: false; reason: 'not_found' | 'invalid_status' | 'attribution_mismatch' };

const inProcessQueues = new Map<string, Promise<unknown>>();

function serializeInProcess<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tracked = next.finally(() => {
    if (inProcessQueues.get(key) === tracked) {
      inProcessQueues.delete(key);
    }
  });
  inProcessQueues.set(key, tracked);
  return next;
}

interface AuxLockOwner {
  host: string;
  pid: number;
  token: string;
  acquiredAtMs: number;
}

function canReclaimAuxLock(owner: AuxLockOwner | undefined, nowMs: number): boolean {
  if (!owner) return false;
  if (owner.host === CURRENT_HOST && Number.isInteger(owner.pid) && owner.pid > 0) {
    try {
      process.kill(owner.pid, 0);
      return nowMs - owner.acquiredAtMs > LOCK_STALE_AGE_MS;
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ESRCH') return true;
    }
  }
  return nowMs - owner.acquiredAtMs > LOCK_STALE_AGE_MS;
}

async function withAuxFileLock<T>(
  dataDir: string,
  lockName: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const normalizedDataDir = resolve(dataDir);
  const queueKey = `${normalizedDataDir}:${lockName}`;
  return serializeInProcess(queueKey, async () => {
    signal?.throwIfAborted();
    const locksDir = join(normalizedDataDir, 'locks');
    await ensurePrivateDir(locksDir);
    const lockPath = join(locksDir, lockName);
    const owner: AuxLockOwner = {
      host: CURRENT_HOST,
      pid: process.pid,
      token: randomUUID(),
      acquiredAtMs: Date.now(),
    };
    const payload = JSON.stringify(owner);
    const deadline = Date.now() + LOCK_TIMEOUT_MS;

    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        await writeFile(lockPath, payload, { flag: 'wx', mode: 0o600, flush: true, signal });
        break;
      } catch (cause) {
        if (isErrnoException(cause) && cause.name === 'AbortError' && signal?.aborted) {
          throw persistenceError('STREAM_ABORTED', 'Operation aborted.', cause);
        }
        if (isErrnoException(cause) && cause.code === 'EEXIST') {
          const existing = await readJsonFile<AuxLockOwner>(lockPath, 4096).catch(() => undefined);
          if (canReclaimAuxLock(existing, Date.now())) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
          if (Date.now() >= deadline) {
            throw persistenceError('CHARACTER_BUSY', `Timed out waiting for lock ${lockName}.`);
          }
          await delay(Math.min(25, 4 * (attempt + 1)), undefined, signal ? { signal } : undefined);
          continue;
        }
        if (isTransientWindowsFsError(cause)) {
          if (Date.now() >= deadline) {
            throw persistenceError('CHARACTER_BUSY', `Transient lock contention on ${lockName}.`, cause);
          }
          await delay(10, undefined, signal ? { signal } : undefined);
          continue;
        }
        throw persistenceError('STORAGE_ERROR', `Failed to acquire lock ${lockName}.`, cause);
      }
    }

    try {
      return await fn();
    } finally {
      await retryOnTransientFsError(async () => {
        try {
          const stat = await lstat(lockPath);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            const current = await readJsonFile<AuxLockOwner>(lockPath, 4096).catch(() => undefined);
            if (!current || current.token === owner.token) {
              await unlink(lockPath);
            }
          }
        } catch (cause) {
          if (isErrnoException(cause) && cause.code === 'ENOENT') return;
          throw cause;
        }
      }).catch(() => {});
    }
  });
}

export function isSafeModeEnabled(explicitSafeMode?: boolean): boolean {
  return explicitSafeMode ?? process.env.SAFE_MODE === '1';
}

export function assertWritableInSafeMode(explicitSafeMode?: boolean): void {
  if (isSafeModeEnabled(explicitSafeMode)) {
    throw persistenceError('STORAGE_ERROR', 'Session watch writes are disabled in safe mode.');
  }
}

export function generateSessionMatchToken(): string {
  return `${SESSION_MATCH_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('hex')}`;
}

export function isValidSessionMatchToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_EXACT_PATTERN.test(token);
}

export function getSessionWatchRegistryPath(dataDir: string): string {
  return join(resolve(dataDir), SESSION_WATCH_REGISTRY_FILENAME);
}

export function getHostDigestCursorPath(
  dataDir: string,
  cursorFileName = HOST_DIGEST_CURSOR_FILENAME,
): string {
  const trimmed = cursorFileName.trim() || HOST_DIGEST_CURSOR_FILENAME;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw persistenceError('INVALID_INPUT', 'cursorFileName must be a plain filename within dataDir.');
  }
  return join(resolve(dataDir), trimmed);
}

function isValidRegistryEntry(raw: unknown): raw is SessionWatchRegistryEntry {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    isValidSessionMatchToken(obj.token) &&
    typeof obj.characterId === 'string' &&
    obj.characterId.length > 0 &&
    typeof obj.threadId === 'string' &&
    obj.threadId.length > 0 &&
    typeof obj.partitionId === 'string' &&
    obj.partitionId.length > 0 &&
    typeof obj.issuedAt === 'string' &&
    Number.isFinite(Date.parse(obj.issuedAt)) &&
    (obj.boundFilePath === undefined || (typeof obj.boundFilePath === 'string' && obj.boundFilePath.length > 0))
  );
}

export function pruneRegistryEntries(
  entries: readonly SessionWatchRegistryEntry[],
  options: { nowMs?: number; maxEntries?: number; maxAgeMs?: number } = {},
): SessionWatchRegistryEntry[] {
  const nowMs = options.nowMs ?? Date.now();
  const maxEntries = options.maxEntries ?? DEFAULT_REGISTRY_MAX_ENTRIES;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw persistenceError('INVALID_INPUT', 'maxEntries must be a positive safe integer.');
  }
  if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw persistenceError('INVALID_INPUT', 'maxAgeMs must be positive.');
  }

  const deduped = new Map<string, SessionWatchRegistryEntry>();
  for (const entry of entries) {
    if (!isValidRegistryEntry(entry)) continue;
    const issuedMs = Date.parse(entry.issuedAt);
    if (!Number.isFinite(issuedMs)) continue;
    if (nowMs - issuedMs > maxAgeMs) continue;
    deduped.set(entry.token, entry);
  }

  const active = Array.from(deduped.values()).sort((a, b) => Date.parse(a.issuedAt) - Date.parse(b.issuedAt));
  return active.length > maxEntries ? active.slice(active.length - maxEntries) : active;
}

/**
 * Reads and prunes expired entries from `<DATA_DIR>/session-watch-registry.json` without writing.
 */
export async function readSessionWatchRegistry(
  dataDir: string,
  options: ReadRegistryOptions = {},
): Promise<SessionWatchRegistry> {
  const nowMs = options.nowMs ?? Date.now();
  const registryPath = getSessionWatchRegistryPath(dataDir);
  const raw = await readJsonFile<unknown>(registryPath);
  if (raw === undefined) {
    return { schemaVersion: 1, entries: [], updatedAt: new Date(nowMs).toISOString() };
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { entries?: unknown }).entries)) {
    throw persistenceError('STORAGE_ERROR', 'Malformed session watch registry file.');
  }
  const obj = raw as { entries: unknown[]; updatedAt?: unknown };
  const valid = obj.entries.filter(isValidRegistryEntry);
  const entries = pruneRegistryEntries(valid, {
    nowMs,
    maxAgeMs: options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS,
    maxEntries: Math.max(DEFAULT_REGISTRY_MAX_ENTRIES, valid.length || 1),
  });
  return {
    schemaVersion: 1,
    entries,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date(nowMs).toISOString(),
  };
}

/**
 * Issues a new high-entropy `wm_<hex>` session match token and atomically records it
 * in `<DATA_DIR>/session-watch-registry.json` (mode `0o600`). Refuses writes when `SAFE_MODE=1`.
 */
export async function issueSessionWatchToken(
  options: IssueSessionWatchTokenOptions,
): Promise<SessionWatchRegistryEntry> {
  assertWritableInSafeMode(options.safeMode);
  if (!options.dataDir?.trim()) {
    throw persistenceError('INVALID_INPUT', 'dataDir is required.');
  }
  if (!options.characterId?.trim() || !options.threadId?.trim() || !options.partitionId?.trim()) {
    throw persistenceError('INVALID_INPUT', 'characterId, threadId, and partitionId are required.');
  }
  const maxEntries = options.maxEntries ?? DEFAULT_REGISTRY_MAX_ENTRIES;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const registryPath = getSessionWatchRegistryPath(options.dataDir);

  return withAuxFileLock(
    options.dataDir,
    'session-watch-registry.lock',
    async () => {
      assertWritableInSafeMode(options.safeMode);
      options.signal?.throwIfAborted();

      const existing = await readJsonFile<unknown>(registryPath);
      let existingEntries: SessionWatchRegistryEntry[] = [];
      if (existing !== undefined) {
        if (!existing || typeof existing !== 'object' || !Array.isArray((existing as { entries?: unknown }).entries)) {
          throw persistenceError('STORAGE_ERROR', 'Malformed session watch registry file.');
        }
        existingEntries = (existing as { entries: unknown[] }).entries.filter(isValidRegistryEntry);
      }

      const active = pruneRegistryEntries(existingEntries, { nowMs, maxEntries, maxAgeMs });
      const activeTokens = new Set(active.map((entry) => entry.token));
      let token = generateSessionMatchToken();
      while (activeTokens.has(token)) {
        token = generateSessionMatchToken();
      }

      const issuedAt = new Date(nowMs).toISOString();
      const created: SessionWatchRegistryEntry = {
        token,
        characterId: options.characterId,
        threadId: options.threadId,
        partitionId: options.partitionId,
        issuedAt,
      };

      const nextEntries = pruneRegistryEntries([...active, created], { nowMs, maxEntries, maxAgeMs });
      const updated: SessionWatchRegistry = {
        schemaVersion: 1,
        entries: nextEntries,
        updatedAt: issuedAt,
      };

      await atomicWriteJson(registryPath, updated, { signal: options.signal, pretty: true });
      return created;
    },
    options.signal,
  );
}

export function getUnboundRegistryEntries(
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[],
  options: ReadRegistryOptions = {},
): SessionWatchRegistryEntry[] {
  const entries = Array.isArray(registry) ? registry : (registry as SessionWatchRegistry).entries;
  const active = pruneRegistryEntries(entries, {
    nowMs: options.nowMs ?? Date.now(),
    maxAgeMs: options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS,
    maxEntries: Math.max(DEFAULT_REGISTRY_MAX_ENTRIES, entries.length || 1),
  });
  return active.filter((entry) => !entry.boundFilePath);
}

/**
 * Records `boundFilePath` on matched session watch tokens in `<DATA_DIR>/session-watch-registry.json`
 * so subsequent background runs know these tokens are already bound and do not scan directories.
 */
export async function bindSessionWatchTokens(
  dataDir: string,
  bindings: ReadonlyArray<{ token: string; filePath: string }>,
  options: { safeMode?: boolean; nowMs?: number; maxEntries?: number; maxAgeMs?: number; signal?: AbortSignal } = {},
): Promise<number> {
  assertWritableInSafeMode(options.safeMode);
  if (bindings.length === 0) return 0;

  const bindingMap = new Map<string, string>();
  for (const item of bindings) {
    if (isValidSessionMatchToken(item.token) && item.filePath.trim()) {
      bindingMap.set(item.token, resolve(item.filePath));
    }
  }
  if (bindingMap.size === 0) return 0;

  const nowMs = options.nowMs ?? Date.now();
  const maxEntries = options.maxEntries ?? DEFAULT_REGISTRY_MAX_ENTRIES;
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS;
  const registryPath = getSessionWatchRegistryPath(dataDir);

  return withAuxFileLock(
    dataDir,
    'session-watch-registry.lock',
    async () => {
      assertWritableInSafeMode(options.safeMode);
      options.signal?.throwIfAborted();

      const existing = await readJsonFile<unknown>(registryPath);
      if (existing === undefined) return 0;
      if (!existing || typeof existing !== 'object' || !Array.isArray((existing as { entries?: unknown }).entries)) {
        throw persistenceError('STORAGE_ERROR', 'Malformed session watch registry file.');
      }
      const valid = (existing as { entries: unknown[] }).entries.filter(isValidRegistryEntry);
      const active = pruneRegistryEntries(valid, { nowMs, maxEntries, maxAgeMs });

      let updatedCount = 0;
      const nextEntries = active.map((entry) => {
        const bound = bindingMap.get(entry.token);
        if (!bound || entry.boundFilePath === bound) return entry;
        updatedCount++;
        return { ...entry, boundFilePath: bound };
      });

      if (updatedCount > 0) {
        const updated: SessionWatchRegistry = {
          schemaVersion: 1,
          entries: nextEntries,
          updatedAt: new Date(nowMs).toISOString(),
        };
        await atomicWriteJson(registryPath, updated, { signal: options.signal, pretty: true });
      }
      return updatedCount;
    },
    options.signal,
  );
}

/**
 * Matches registered active session watch tokens appearing verbatim in log text.
 * Returns matched registry entries in order of appearance in `text` (deduplicated by token, keeping latest occurrence order).
 */
export function matchSessionWatchTokens(
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[],
  text: string,
  options: ReadRegistryOptions = {},
): SessionWatchRegistryEntry[] {
  const entries = Array.isArray(registry) ? registry : (registry as SessionWatchRegistry).entries;
  const active = pruneRegistryEntries(entries, {
    nowMs: options.nowMs ?? Date.now(),
    maxAgeMs: options.maxAgeMs ?? DEFAULT_REGISTRY_MAX_AGE_MS,
    maxEntries: Math.max(DEFAULT_REGISTRY_MAX_ENTRIES, entries.length || 1),
  });
  if (active.length === 0 || !text) return [];

  const byToken = new Map<string, SessionWatchRegistryEntry>();
  for (const entry of active) {
    byToken.set(entry.token, entry);
  }

  const matches: SessionWatchRegistryEntry[] = [];
  const seen = new Set<string>();
  TOKEN_SEARCH_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_SEARCH_PATTERN.exec(text)) !== null) {
    const found = byToken.get(match[0]);
    if (!found) continue;
    if (seen.has(found.token)) {
      const idx = matches.findIndex((item) => item.token === found.token);
      if (idx !== -1) matches.splice(idx, 1);
    }
    seen.add(found.token);
    matches.push(found);
  }
  return matches;
}

export function findLatestSessionWatchMatch(
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[],
  text: string,
  options: ReadRegistryOptions = {},
): SessionWatchRegistryEntry | null {
  const matches = matchSessionWatchTokens(registry, text, options);
  return matches.length > 0 ? matches[matches.length - 1] : null;
}

export function normalizeWatchPath(filePath: string): string {
  return resolve(filePath);
}

export function createEmptyHostWatchState(nowMs = Date.now()): HostWatchState {
  return {
    schemaVersion: 1,
    files: {},
    updatedAt: new Date(nowMs).toISOString(),
  };
}

function isValidWatchStatus(value: unknown): value is HostWatchStatus {
  return value === 'pending' || value === 'confirmed' || value === 'ignored' || value === 'rejected';
}

function isValidHostWatchEntry(raw: unknown): raw is HostWatchEntry {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.filePath === 'string' &&
    obj.filePath.length > 0 &&
    typeof obj.host === 'string' &&
    obj.host.length > 0 &&
    typeof obj.characterId === 'string' &&
    obj.characterId.length > 0 &&
    typeof obj.threadId === 'string' &&
    obj.threadId.length > 0 &&
    typeof obj.matchedToken === 'string' &&
    obj.matchedToken.length > 0 &&
    isValidWatchStatus(obj.status) &&
    typeof obj.byteOffset === 'number' &&
    Number.isSafeInteger(obj.byteOffset) &&
    obj.byteOffset >= 0 &&
    typeof obj.lastSize === 'number' &&
    Number.isSafeInteger(obj.lastSize) &&
    obj.lastSize >= 0 &&
    typeof obj.lastMtimeMs === 'number' &&
    Number.isFinite(obj.lastMtimeMs) &&
    typeof obj.pendingSnippetHash === 'string' &&
    typeof obj.updatedAt === 'string'
  );
}

function isValidArchivedMissingEntry(raw: unknown): raw is ArchivedMissingWatchEntry {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.filePath === 'string' &&
    typeof obj.host === 'string' &&
    typeof obj.characterId === 'string' &&
    typeof obj.threadId === 'string' &&
    typeof obj.matchedToken === 'string' &&
    isValidWatchStatus(obj.previousStatus) &&
    typeof obj.byteOffset === 'number' &&
    typeof obj.archivedAt === 'string' &&
    obj.reason === 'file_missing'
  );
}

function isValidColdStartBaseline(raw: unknown): raw is HostColdStartBaseline {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    typeof obj.establishedAt === 'string' &&
    typeof obj.cutoffMs === 'number' &&
    Number.isFinite(obj.cutoffMs) &&
    typeof obj.skippedCount === 'number' &&
    Number.isSafeInteger(obj.skippedCount) &&
    obj.skippedCount >= 0 &&
    (obj.skippedFiles === undefined ||
      (Array.isArray(obj.skippedFiles) && obj.skippedFiles.every((item) => typeof item === 'string')))
  );
}

export async function hostWatchStateExists(
  dataDir: string,
  cursorFileName = HOST_DIGEST_CURSOR_FILENAME,
): Promise<boolean> {
  const cursorPath = getHostDigestCursorPath(dataDir, cursorFileName);
  try {
    const stat = await retryOnTransientFsError(() => lstat(cursorPath));
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw persistenceError('STORAGE_ERROR', `Refusing symlink or non-regular cursor file: ${cursorPath}`);
    }
    return true;
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return false;
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to stat host digest cursor file: ${cursorPath}`, cause);
  }
}

/**
 * Reads `<DATA_DIR>/host-digest-cursor.json` (or custom `cursorFileName`), tolerating missing or legacy flat cursor objects.
 */
export async function readHostWatchState(
  dataDir: string,
  nowMs = Date.now(),
  cursorFileName = HOST_DIGEST_CURSOR_FILENAME,
): Promise<HostWatchState> {
  const cursorPath = getHostDigestCursorPath(dataDir, cursorFileName);
  const raw = await readJsonFile<unknown>(cursorPath);
  if (raw === undefined) {
    return createEmptyHostWatchState(nowMs);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw persistenceError('STORAGE_ERROR', 'Malformed host digest cursor file.');
  }
  const obj = raw as Record<string, unknown>;
  const files: Record<string, HostWatchEntry> = {};
  if (obj.files && typeof obj.files === 'object' && !Array.isArray(obj.files)) {
    for (const [key, entry] of Object.entries(obj.files as Record<string, unknown>)) {
      if (isValidHostWatchEntry(entry)) {
        const normalizedKey = normalizeWatchPath(entry.filePath || key);
        files[normalizedKey] = { ...entry, filePath: normalizedKey };
      }
    }
  }
  const archivedMissing = Array.isArray(obj.archivedMissing)
    ? obj.archivedMissing.filter(isValidArchivedMissingEntry).slice(-DEFAULT_ARCHIVED_MISSING_CAP)
    : undefined;
  const baseline = isValidColdStartBaseline(obj.baseline) ? obj.baseline : undefined;

  return {
    schemaVersion: 1,
    files,
    ...(archivedMissing && archivedMissing.length > 0 ? { archivedMissing } : {}),
    ...(baseline ? { baseline } : {}),
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date(nowMs).toISOString(),
  };
}

/**
 * Atomically saves `<DATA_DIR>/host-digest-cursor.json` (or custom `cursorFileName`) with `0o600` permissions.
 * Refuses writes when `SAFE_MODE=1`.
 */
export async function saveHostWatchState(
  dataDir: string,
  state: HostWatchState,
  options: { safeMode?: boolean; signal?: AbortSignal; nowMs?: number; cursorFileName?: string } = {},
): Promise<void> {
  assertWritableInSafeMode(options.safeMode);
  const cursorFileName = options.cursorFileName ?? HOST_DIGEST_CURSOR_FILENAME;
  const cursorPath = getHostDigestCursorPath(dataDir, cursorFileName);
  const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
  const payload: HostWatchState = {
    schemaVersion: 1,
    files: state.files,
    ...(state.archivedMissing && state.archivedMissing.length > 0
      ? { archivedMissing: state.archivedMissing.slice(-DEFAULT_ARCHIVED_MISSING_CAP) }
      : {}),
    ...(state.baseline
      ? {
          baseline: {
            ...state.baseline,
            ...(state.baseline.skippedFiles
              ? { skippedFiles: state.baseline.skippedFiles.slice(-DEFAULT_BASELINE_SKIPPED_CAP) }
              : {}),
          },
        }
      : {}),
    updatedAt: state.updatedAt || nowIso,
  };
  await withAuxFileLock(
    dataDir,
    `${cursorFileName}.lock`,
    async () => {
      assertWritableInSafeMode(options.safeMode);
      await atomicWriteJson(cursorPath, payload, { signal: options.signal, pretty: true });
    },
    options.signal,
  );
}

export function computeSnippetHash(snippet: string): string {
  return sha256Hex(snippet);
}

export function getWatchEntry(state: HostWatchState, filePath: string): HostWatchEntry | undefined {
  return state.files[normalizeWatchPath(filePath)];
}

/**
 * Stage 1 (`pending`): binds a newly discovered log file that matched an issued token
 * without permanently confirming it as a companion whitelist entry.
 */
export function registerPendingWatch(
  state: HostWatchState,
  input: RegisterPendingWatchInput,
): HostWatchEntry {
  const normalizedPath = normalizeWatchPath(input.filePath);
  const updatedAt = new Date(input.nowMs ?? Date.now()).toISOString();
  const entry: HostWatchEntry = {
    filePath: normalizedPath,
    host: input.host,
    characterId: input.characterId,
    threadId: input.threadId,
    ...(input.partitionId ? { partitionId: input.partitionId } : {}),
    matchedToken: input.matchedToken,
    status: 'pending',
    byteOffset: input.byteOffset,
    lastSize: input.lastSize,
    lastMtimeMs: input.lastMtimeMs,
    pendingSnippetHash: input.pendingSnippetHash,
    updatedAt,
  };
  state.files[normalizedPath] = entry;
  state.updatedAt = updatedAt;
  return entry;
}

/**
 * Stage 2 (`pending` -> `confirmed`): promotes a pending watch entry after new dialogue
 * content is verified as continuous companion conversation with consistent attribution.
 */
export function confirmPendingWatch(
  state: HostWatchState,
  filePath: string,
  options: ConfirmPendingWatchOptions = {},
): ConfirmPendingWatchResult {
  const normalizedPath = normalizeWatchPath(filePath);
  const existing = state.files[normalizedPath];
  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }
  if (existing.status !== 'pending' && existing.status !== 'confirmed') {
    return { ok: false, reason: 'invalid_status' };
  }
  if (options.expectedToken !== undefined && existing.matchedToken !== options.expectedToken) {
    return { ok: false, reason: 'attribution_mismatch' };
  }
  if (options.expectedSnippetHash !== undefined && existing.pendingSnippetHash !== options.expectedSnippetHash) {
    return { ok: false, reason: 'attribution_mismatch' };
  }
  if (options.characterId !== undefined && existing.characterId !== options.characterId) {
    return { ok: false, reason: 'attribution_mismatch' };
  }
  if (options.threadId !== undefined && existing.threadId !== options.threadId) {
    return { ok: false, reason: 'attribution_mismatch' };
  }

  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const next: HostWatchEntry = {
    ...existing,
    status: 'confirmed',
    byteOffset: options.byteOffset ?? existing.byteOffset,
    lastSize: options.lastSize ?? existing.lastSize,
    lastMtimeMs: options.lastMtimeMs ?? existing.lastMtimeMs,
    updatedAt,
  };
  delete next.reason;
  state.files[normalizedPath] = next;
  state.updatedAt = updatedAt;
  return { ok: true, entry: next };
}

/**
 * Downgrades a watch entry to `ignored` or `rejected` when comparison identifies
 * engineering/test noise so future scans skip it without wasting digest resources.
 */
export function rejectOrIgnoreWatch(
  state: HostWatchState,
  filePath: string,
  options: {
    status?: 'ignored' | 'rejected';
    reason?: string;
    byteOffset?: number;
    lastSize?: number;
    lastMtimeMs?: number;
    nowMs?: number;
  } = {},
): HostWatchEntry | undefined {
  const normalizedPath = normalizeWatchPath(filePath);
  const existing = state.files[normalizedPath];
  if (!existing) return undefined;

  const updatedAt = new Date(options.nowMs ?? Date.now()).toISOString();
  const next: HostWatchEntry = {
    ...existing,
    status: options.status ?? 'ignored',
    byteOffset: options.byteOffset ?? existing.byteOffset,
    lastSize: options.lastSize ?? existing.lastSize,
    lastMtimeMs: options.lastMtimeMs ?? existing.lastMtimeMs,
    updatedAt,
    ...(options.reason ? { reason: options.reason } : {}),
  };
  state.files[normalizedPath] = next;
  state.updatedAt = updatedAt;
  return next;
}

/**
 * Advances `byteOffset` normally after the current delta has been processed.
 */
export function advanceWatchCursor(
  state: HostWatchState,
  filePath: string,
  update: {
    byteOffset: number;
    lastSize: number;
    lastMtimeMs: number;
    pendingSnippetHash?: string;
    nowMs?: number;
  },
): HostWatchEntry | undefined {
  const normalizedPath = normalizeWatchPath(filePath);
  const existing = state.files[normalizedPath];
  if (!existing) return undefined;
  if (!Number.isSafeInteger(update.byteOffset) || update.byteOffset < 0) {
    throw persistenceError('INVALID_INPUT', 'byteOffset must be a non-negative safe integer.');
  }

  const updatedAt = new Date(update.nowMs ?? Date.now()).toISOString();
  const next: HostWatchEntry = {
    ...existing,
    byteOffset: update.byteOffset,
    lastSize: update.lastSize,
    lastMtimeMs: update.lastMtimeMs,
    ...(update.pendingSnippetHash !== undefined ? { pendingSnippetHash: update.pendingSnippetHash } : {}),
    updatedAt,
  };
  state.files[normalizedPath] = next;
  state.updatedAt = updatedAt;
  return next;
}

/**
 * Safely resets offset to 0 and downgrades status to `pending` when file truncation/recreation is detected.
 */
export function resetWatchEntryForTruncation(
  state: HostWatchState,
  filePath: string,
  update: {
    lastSize: number;
    lastMtimeMs: number;
    matchedToken?: string;
    characterId?: string;
    threadId?: string;
    partitionId?: string;
    pendingSnippetHash?: string;
    nowMs?: number;
  },
): HostWatchEntry | undefined {
  const normalizedPath = normalizeWatchPath(filePath);
  const existing = state.files[normalizedPath];
  if (!existing) return undefined;

  const updatedAt = new Date(update.nowMs ?? Date.now()).toISOString();
  const next: HostWatchEntry = {
    ...existing,
    characterId: update.characterId ?? existing.characterId,
    threadId: update.threadId ?? existing.threadId,
    ...(update.partitionId !== undefined
      ? { partitionId: update.partitionId }
      : existing.partitionId !== undefined
        ? { partitionId: existing.partitionId }
        : {}),
    matchedToken: update.matchedToken ?? existing.matchedToken,
    status: 'pending',
    byteOffset: 0,
    lastSize: update.lastSize,
    lastMtimeMs: update.lastMtimeMs,
    pendingSnippetHash: update.pendingSnippetHash ?? '',
    updatedAt,
    reason: 'truncated_revalidation_required',
  };
  state.files[normalizedPath] = next;
  state.updatedAt = updatedAt;
  return next;
}

/**
 * Archives and removes a deleted (`ENOENT`) file entry without failing the batch.
 */
export function archiveMissingWatchEntry(
  state: HostWatchState,
  filePath: string,
  nowMs = Date.now(),
): ArchivedMissingWatchEntry | undefined {
  const normalizedPath = normalizeWatchPath(filePath);
  const existing = state.files[normalizedPath];
  if (!existing) return undefined;

  delete state.files[normalizedPath];
  const archivedAt = new Date(nowMs).toISOString();
  const archived: ArchivedMissingWatchEntry = {
    filePath: existing.filePath,
    host: existing.host,
    characterId: existing.characterId,
    threadId: existing.threadId,
    matchedToken: existing.matchedToken,
    previousStatus: existing.status,
    byteOffset: existing.byteOffset,
    archivedAt,
    reason: 'file_missing',
  };
  const nextArchived = [...(state.archivedMissing ?? []), archived].slice(-DEFAULT_ARCHIVED_MISSING_CAP);
  state.archivedMissing = nextArchived;
  state.updatedAt = archivedAt;
  return archived;
}
