import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { link, lstat, rename, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ensurePrivateDir,
  isErrnoException,
  isTransientWindowsFsError,
  readJsonFile,
  retryOnTransientFsError,
} from './atomic-json.ts';
import { type FenceScope, persistenceError } from './types.ts';

const CURRENT_HOST = hostname();
const MAX_PID = 2 ** 31 - 1;
const MAX_OWNER_BYTES = 4096;
const SAFE_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const AUTH_DEFAULT_RETRY_MS = 500;

interface LockOwner {
  host: string;
  pid: number;
  token: string;
  acquiredAt: string;
}

interface ActiveFenceState {
  membershipKey: string | null;
  threadKeys: Set<string>;
  hasAuth: boolean;
}

interface FenceFrame extends ActiveFenceState {
  active: boolean;
  parent: FenceFrame | undefined;
}

export type ReleaseLock = () => Promise<void>;

export interface LockFence {
  acquireMembership(characterId: string): Promise<ReleaseLock>;
  acquireThread(threadId: string, retryMs?: number): Promise<ReleaseLock>;
  acquireAuth(retryMs?: number): Promise<ReleaseLock>;
  withFence<T>(scope: FenceScope, fn: () => Promise<T>): Promise<T>;
  isThreadHeldInContext(threadId: string): boolean;
  isMembershipHeldInContext(characterId: string): boolean;
  isAuthHeldInContext(): boolean;
}

function normalizeLockKey(raw: string, label: string): string {
  if (typeof raw !== 'string' || !SAFE_KEY_PATTERN.test(raw)) {
    throw persistenceError('INVALID_INPUT', `Invalid lock key for ${label}: ${String(raw)}`);
  }
  return raw.toLowerCase();
}

function normalizeAndSortThreads(threads: readonly string[] | undefined): string[] {
  if (!threads || threads.length === 0) return [];
  const unique = new Set<string>();
  for (const id of threads) {
    unique.add(normalizeLockKey(id, 'thread'));
  }
  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isValidOwner(value: unknown): value is LockOwner {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.host === 'string' &&
    record.host.length > 0 &&
    typeof record.token === 'string' &&
    record.token.length > 0 &&
    typeof record.pid === 'number' &&
    Number.isInteger(record.pid) &&
    record.pid >= 1 &&
    record.pid <= MAX_PID
  );
}

function canProveDead(owner: LockOwner | null | undefined): owner is LockOwner {
  if (!owner || owner.host !== CURRENT_HOST) return false;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (cause) {
    // Only ESRCH is proof of a dead local process; EPERM / host mismatch / PID reuse fail closed.
    return isErrnoException(cause) && cause.code === 'ESRCH';
  }
}

async function readOwner(lockPath: string): Promise<LockOwner | null> {
  const parsed = await readJsonFile<unknown>(lockPath, MAX_OWNER_BYTES);
  if (parsed === undefined) return null;
  if (!isValidOwner(parsed)) throw persistenceError('STORAGE_ERROR', 'Malformed lock owner.');
  return parsed;
}

async function unlinkAbsentOk(filePath: string): Promise<void> {
  await retryOnTransientFsError(async () => {
    try {
      await unlink(filePath);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') return;
      throw cause;
    }
  });
}

async function tryLink(candidatePath: string, targetPath: string): Promise<boolean> {
  try {
    await retryOnTransientFsError(() => link(candidatePath, targetPath));
    return true;
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'EEXIST') return false;
    throw cause;
  }
}

async function reclaimDeadLockFile(
  targetPath: string,
  expectedOwner: LockOwner,
  reaperToken: string,
): Promise<boolean> {
  const quarantinePath = `${targetPath}.dead.${reaperToken}`;
  try {
    await retryOnTransientFsError(() => rename(targetPath, quarantinePath));
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return false;
    throw cause;
  }

  const moved = await readOwner(quarantinePath);
  if (moved?.token !== expectedOwner.token || !canProveDead(moved)) {
    // Preserve unexpected data if a writer outside the lock protocol changed it.
    if (moved && (await tryLink(quarantinePath, targetPath))) {
      await unlinkAbsentOk(quarantinePath);
    }
    throw persistenceError('STORAGE_ERROR', 'Lock ownership changed during recovery.');
  }
  await unlinkAbsentOk(quarantinePath);
  return true;
}

async function acquireReapGuard(
  candidatePath: string,
  guardPath: string,
  reaperToken: string,
): Promise<boolean> {
  if (await tryLink(candidatePath, guardPath)) return true;
  const guardOwner = await readOwner(guardPath);
  if (guardOwner === null) return tryLink(candidatePath, guardPath);
  if (!canProveDead(guardOwner)) return false;

  // Serialize cleanup of this specific dead guard token so another contender cannot
  // rename a newly acquired live guard after we observed the stale owner.
  const cleanupGuardPath = `${guardPath}.${guardOwner.token}`;
  if (!(await tryLink(candidatePath, cleanupGuardPath))) return false;
  try {
    const currentGuard = await readOwner(guardPath);
    if (currentGuard) {
      if (currentGuard.token !== guardOwner.token || !canProveDead(currentGuard)) return false;
      if (!(await reclaimDeadLockFile(guardPath, guardOwner, reaperToken))) return false;
    }
  } finally {
    await unlinkAbsentOk(cleanupGuardPath);
  }

  return tryLink(candidatePath, guardPath);
}

async function claimWithRecovery(
  candidatePath: string,
  targetPath: string,
  reaperOwner: LockOwner,
): Promise<boolean> {
  if (await tryLink(candidatePath, targetPath)) return true;
  const observed = await readOwner(targetPath);
  if (observed === null) return tryLink(candidatePath, targetPath);
  if (!canProveDead(observed)) return false;

  const guardPath = `${targetPath}.reap`;
  if (!(await acquireReapGuard(candidatePath, guardPath, reaperOwner.token))) return false;

  try {
    const current = await readOwner(targetPath);
    if (current) {
      if (current.token !== observed.token || !canProveDead(current)) return false;
      if (!(await reclaimDeadLockFile(targetPath, observed, reaperOwner.token))) return false;
    }
  } finally {
    await unlinkAbsentOk(guardPath);
  }

  return tryLink(candidatePath, targetPath);
}

export function createLockFence(dataDir: string): LockFence {
  const locksDir = join(dataDir, 'locks');
  const contextStorage = new AsyncLocalStorage<FenceFrame>();

  function activeFenceState(): ActiveFenceState {
    const state: ActiveFenceState = { membershipKey: null, threadKeys: new Set(), hasAuth: false };
    for (let frame = contextStorage.getStore(); frame; frame = frame.parent) {
      if (!frame.active) continue;
      state.membershipKey ??= frame.membershipKey;
      for (const threadKey of frame.threadKeys) state.threadKeys.add(threadKey);
      state.hasAuth ||= frame.hasAuth;
    }
    return state;
  }

  async function acquireRaw(fileName: string, retryMs = 0): Promise<ReleaseLock> {
    await ensurePrivateDir(locksDir);
    const stat = await lstat(locksDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw persistenceError('STORAGE_ERROR', `Invalid locks directory: ${locksDir}`);
    }

    const owner: LockOwner = {
      host: CURRENT_HOST,
      pid: process.pid,
      token: randomUUID(),
      acquiredAt: new Date().toISOString(),
    };
    const lockPath = join(locksDir, fileName);
    const candidatePath = `${lockPath}.${owner.token}.tmp`;
    const deadline = Date.now() + Math.max(0, retryMs);

    let staged = false;
    try {
      await writeFile(candidatePath, JSON.stringify(owner), {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      staged = true;

      for (let attempt = 0; ; attempt++) {
        if (await claimWithRecovery(candidatePath, lockPath, owner)) break;
        if (Date.now() >= deadline) {
          throw persistenceError('CHARACTER_BUSY', `Lock busy: ${fileName}`);
        }
        const backoff = Math.min(25, 4 * (attempt + 1));
        await delay(backoff);
      }
    } catch (cause) {
      if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
      if (isTransientWindowsFsError(cause)) {
        throw persistenceError('CHARACTER_BUSY', `Transient lock contention on ${fileName}`, cause);
      }
      throw persistenceError('STORAGE_ERROR', `Failed to acquire lock ${fileName}`, cause);
    } finally {
      if (staged) {
        await unlinkAbsentOk(candidatePath).catch(() => {});
      }
    }

    let releasePromise: Promise<void> | undefined;
    return () => {
      releasePromise ??= (async () => {
        try {
          const current = await readOwner(lockPath);
          if (current?.token !== owner.token) {
            throw persistenceError('STORAGE_ERROR', `Lock ownership lost before release: ${fileName}`);
          }
          await unlinkAbsentOk(lockPath);
        } catch (cause) {
          if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
          throw persistenceError('STORAGE_ERROR', `Failed to release lock ${fileName}`, cause);
        }
      })();
      return releasePromise;
    };
  }

  async function acquireMembership(characterId: string): Promise<ReleaseLock> {
    const key = normalizeLockKey(characterId, 'membership');
    return acquireRaw(`membership.${key}.lock`, 0);
  }

  async function acquireThread(threadId: string, retryMs = 0): Promise<ReleaseLock> {
    const key = normalizeLockKey(threadId, 'thread');
    return acquireRaw(`thread.${key}.lock`, retryMs);
  }

  async function acquireAuth(retryMs = AUTH_DEFAULT_RETRY_MS): Promise<ReleaseLock> {
    return acquireRaw('auth.lock', retryMs);
  }

  async function withFenceSafeRelease<T>(scope: FenceScope, fn: () => Promise<T>): Promise<T> {
    const membershipKey = scope.membership !== undefined
      ? normalizeLockKey(scope.membership, 'membership')
      : null;
    const threadKeys = normalizeAndSortThreads(scope.threads);
    const wantAuth = scope.auth === true;

    const current = activeFenceState();
    {
      if (current.hasAuth && (membershipKey !== null || threadKeys.length > 0 || wantAuth)) {
        throw persistenceError(
          'LOCK_ORDER_VIOLATION',
          'Cannot acquire membership, thread, or auth lock while already holding auth lock.',
        );
      }
      if (current.threadKeys.size > 0 && membershipKey !== null) {
        throw persistenceError(
          'LOCK_ORDER_VIOLATION',
          'Lock order violation: cannot acquire membership lock after thread lock.',
        );
      }
      if (membershipKey !== null && current.membershipKey !== null) {
        throw persistenceError(
          'LOCK_ORDER_VIOLATION',
          `Cannot re-enter membership lock while holding ${current.membershipKey}.`,
        );
      }
      for (const tKey of threadKeys) {
        if (current.threadKeys.has(tKey)) {
          throw persistenceError(
            'LOCK_ORDER_VIOLATION',
            `Cannot re-enter already-held thread lock: ${tKey}.`,
          );
        }
      }
      if (threadKeys.length > 0 && [...current.threadKeys].some((held) => held > threadKeys[0])) {
        throw persistenceError('LOCK_ORDER_VIOLATION', 'Nested thread locks must follow the global sorted order.');
      }
    }

    const acquired: ReleaseLock[] = [];
    const nextState: FenceFrame = {
      active: true,
      parent: contextStorage.getStore(),
      membershipKey,
      threadKeys: new Set(threadKeys),
      hasAuth: wantAuth,
    };

    let primaryError: unknown;
    let hasPrimaryError = false;
    let result!: T;

    try {
      if (membershipKey !== null) {
        acquired.push(await acquireMembership(membershipKey));
      }
      for (const threadKey of threadKeys) {
        acquired.push(await acquireThread(threadKey, 0));
      }
      if (wantAuth) {
        acquired.push(await acquireAuth(scope.tryAuth ? 0 : AUTH_DEFAULT_RETRY_MS));
      }
      result = await contextStorage.run(nextState, fn);
    } catch (err) {
      primaryError = err;
      hasPrimaryError = true;
    } finally {
      nextState.active = false;
    }

    let releaseError: unknown;
    for (let i = acquired.length - 1; i >= 0; i--) {
      try {
        await acquired[i]();
      } catch (err) {
        releaseError ??= err;
      }
    }

    if (hasPrimaryError) throw primaryError;
    if (releaseError !== undefined) throw releaseError;
    return result;
  }

  return {
    acquireMembership,
    acquireThread,
    acquireAuth,
    withFence: withFenceSafeRelease,
    isThreadHeldInContext(threadId: string): boolean {
      const current = activeFenceState();
      try {
        return current.threadKeys.has(normalizeLockKey(threadId, 'thread'));
      } catch {
        return false;
      }
    },
    isMembershipHeldInContext(characterId: string): boolean {
      const current = activeFenceState();
      if (current.membershipKey === null) return false;
      try {
        return current.membershipKey === normalizeLockKey(characterId, 'membership');
      } catch {
        return false;
      }
    },
    isAuthHeldInContext(): boolean {
      return activeFenceState().hasAuth;
    },
  };
}
