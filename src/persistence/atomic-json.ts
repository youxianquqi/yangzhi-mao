import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { persistenceError } from './types.ts';

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 10;
const MIN_ORPHAN_AGE_MS = 60_000;
const ATOMIC_TEMP_PATTERN = /\.(\d+)\.[a-z0-9-]+\.tmp$/i;
const syncRetrySignal = new Int32Array(new SharedArrayBuffer(4));

export function sha256Hex(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

export function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error;
}

export function isTransientWindowsFsError(error: unknown): boolean {
  if (!isErrnoException(error)) return false;
  return error.code === 'EPERM' || error.code === 'EBUSY';
}

export async function retryOnTransientFsError<T>(
  operation: () => Promise<T>,
  options: { maxRetries?: number; baseDelayMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;

  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) {
      throw persistenceError('STREAM_ABORTED', 'Operation aborted.');
    }
    try {
      return await operation();
    } catch (error) {
      if (!isTransientWindowsFsError(error) || attempt >= maxRetries) {
        throw error;
      }
      const waitMs = baseDelayMs * (2 ** attempt);
      await delay(waitMs, undefined, options.signal ? { signal: options.signal } : undefined);
    }
  }
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  try {
    let stat;
    try {
      stat = await lstat(dir);
    } catch (cause) {
      if (!isErrnoException(cause) || cause.code !== 'ENOENT') throw cause;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') {
        await chmod(dir, 0o700).catch(() => {});
      }
      stat = await lstat(dir);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw persistenceError('STORAGE_ERROR', `Refusing non-directory or symlink path: ${dir}`);
    }
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to ensure private directory: ${dir}`, cause);
  }
}

export function ensurePrivateDirSync(dir: string): void {
  try {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw persistenceError('STORAGE_ERROR', `Refusing non-directory or symlink path: ${dir}`);
    }
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to ensure private directory: ${dir}`, cause);
  }
}

export async function assertRegularOrMissing(filePath: string): Promise<boolean> {
  try {
    const stat = await retryOnTransientFsError(() => lstat(filePath));
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw persistenceError('STORAGE_ERROR', `Refusing symlink or non-regular file: ${filePath}`);
    }
    return true;
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return false;
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to stat file: ${filePath}`, cause);
  }
}

function retryOnTransientFsErrorSync<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return operation();
    } catch (cause) {
      if (!isTransientWindowsFsError(cause) || attempt >= DEFAULT_MAX_RETRIES) throw cause;
      Atomics.wait(syncRetrySignal, 0, 0, DEFAULT_BASE_DELAY_MS * (2 ** attempt));
    }
  }
}

export function assertRegularOrMissingSync(filePath: string): boolean {
  try {
    const stat = retryOnTransientFsErrorSync(() => lstatSync(filePath));
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw persistenceError('STORAGE_ERROR', `Refusing symlink or non-regular file: ${filePath}`);
    }
    return true;
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return false;
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to stat file: ${filePath}`, cause);
  }
}

export async function readUtf8File(filePath: string, maxBytes = Infinity): Promise<string | undefined> {
  try {
    return await retryOnTransientFsError(async () => {
      const stat = await lstat(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw persistenceError('STORAGE_ERROR', `Refusing symlink or non-regular file: ${filePath}`);
      }
      if (stat.size > maxBytes) {
        throw persistenceError('STORAGE_ERROR', `File exceeds byte limit (${stat.size} > ${maxBytes}): ${filePath}`);
      }
      const text = await readFile(filePath, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw persistenceError('STORAGE_ERROR', `File exceeds byte limit: ${filePath}`);
      }
      return text;
    });
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return undefined;
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to read file: ${filePath}`, cause);
  }
}

export async function readJsonFile<T = unknown>(filePath: string, maxBytes = Infinity): Promise<T | undefined> {
  const text = await readUtf8File(filePath, maxBytes);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw persistenceError('STORAGE_ERROR', `Invalid JSON in file: ${filePath}`, cause);
  }
}

export function readJsonFileSync<T = unknown>(filePath: string): T | undefined {
  if (!assertRegularOrMissingSync(filePath)) return undefined;
  try {
    return JSON.parse(retryOnTransientFsErrorSync(() => readFileSync(filePath, 'utf8'))) as T;
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return undefined;
    throw persistenceError('STORAGE_ERROR', `Invalid JSON in file: ${filePath}`, cause);
  }
}

export async function atomicWriteText(
  filePath: string,
  content: string,
  options: { signal?: AbortSignal; maxRetries?: number; baseDelayMs?: number } = {},
): Promise<void> {
  if (options.signal?.aborted) {
    throw persistenceError('STREAM_ABORTED', 'Write aborted before staging.');
  }

  const parent = dirname(filePath);
  await ensurePrivateDir(parent);
  await assertRegularOrMissing(filePath);

  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, content, {
      flag: 'wx',
      mode: 0o600,
      flush: true,
      signal: options.signal,
    });
    if (process.platform !== 'win32') {
      await chmod(tempPath, 0o600).catch(() => {});
    }
    if (options.signal?.aborted) {
      throw persistenceError('STREAM_ABORTED', 'Write aborted before commit rename.');
    }
    await retryOnTransientFsError(() => rename(tempPath, filePath), options);
  } catch (cause) {
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    if (isErrnoException(cause) && cause.name === 'AbortError' && options.signal?.aborted) {
      throw persistenceError('STREAM_ABORTED', 'Write aborted.', cause);
    }
    throw persistenceError('STORAGE_ERROR', `Atomic write failed for ${filePath}`, cause);
  } finally {
    await retryOnTransientFsError(() => rm(tempPath, { force: true })).catch(() => {});
  }
}

export function atomicWriteTextSync(filePath: string, content: string): void {
  const parent = dirname(filePath);
  ensurePrivateDirSync(parent);
  assertRegularOrMissingSync(filePath);
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { flag: 'wx', mode: 0o600, flush: true });
    retryOnTransientFsErrorSync(() => renameSync(tempPath, filePath));
  } catch (cause) {
    throw persistenceError('STORAGE_ERROR', `Sync atomic write failed for ${filePath}`, cause);
  } finally {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file
    }
  }
}

export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options: { signal?: AbortSignal; pretty?: boolean; maxRetries?: number; baseDelayMs?: number } = {},
): Promise<void> {
  const serialized = options.pretty
    ? JSON.stringify(data, null, 2) + '\n'
    : JSON.stringify(data) + '\n';
  await atomicWriteText(filePath, serialized, options);
}

export async function unlinkWithRetry(filePath: string): Promise<void> {
  try {
    await retryOnTransientFsError(async () => {
      try {
        await unlink(filePath);
      } catch (cause) {
        if (isErrnoException(cause) && cause.code === 'ENOENT') return;
        throw cause;
      }
    });
  } catch (cause) {
    throw persistenceError('STORAGE_ERROR', `Failed to remove file: ${filePath}`, cause);
  }
}

export async function cleanupOrphanTempFiles(dir: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return 0;
    throw persistenceError('STORAGE_ERROR', `Failed to list directory for temp cleanup: ${dir}`, cause);
  }

  let removed = 0;
  for (const name of entries) {
    const match = ATOMIC_TEMP_PATTERN.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid < 1 || pid > 2 ** 31 - 1) continue;
    try {
      process.kill(pid, 0);
      continue;
    } catch (cause) {
      if (!isErrnoException(cause) || cause.code !== 'ESRCH') continue;
    }
    const candidate = join(dir, name);
    try {
      const stat = await lstat(candidate);
      if (stat.isFile() && Date.now() - stat.mtimeMs >= MIN_ORPHAN_AGE_MS) {
        await unlinkWithRetry(candidate);
        removed++;
      }
    } catch {
      // Ignore concurrent deletion or locked active temp files
    }
  }
  return removed;
}
