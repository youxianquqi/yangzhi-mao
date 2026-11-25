// Coordinates local processes mutating the same role, independently of store and Agent I/O.
// Lock owners are immutable; an elapsed timeout never permits replacing a live owner.
import { randomUUID } from 'node:crypto';
import { link, lstat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { AppError, appError } from './errors.js';
import { privateDirectory, readJson } from './private-json.js';
import { isUuid } from './validate.js';

const host = hostname();
const privateFile = { flag: 'wx', mode: 0o600 };
const maxPid = 2 ** 31 - 1;
const maxOwnerBytes = 4096;
const unknownOwnerMessage = '无法确认角色锁可安全恢复。请停止所有 Write 实例后检查锁文件。';

/** @typedef {{ host: string, pid: number, token: string }} LockOwner */
/** @typedef {() => Promise<void>} ReleaseLock */
/** @typedef {{ acquire: (id: string) => Promise<ReleaseLock> }} CharacterLock */

/**
 * Opens a per-role mutex namespace on a local filesystem supporting hard links.
 * @param {string} dataDir Same absolute data directory for every cooperating process.
 * @returns {Promise<CharacterLock>} Exclusive lock acquisition with an idempotent release callback.
 */
export async function createCharacterLock(dataDir) {
    const directory = join(dataDir, 'locks');
    await privateDirectory(directory);
    return { acquire: id => acquire(directory, id) };
}

async function acquire(directory, id) {
    if (!isUuid(id)) throw appError('CHARACTER_NOT_FOUND');
    /** @type {LockOwner} */
    const owner = { host, pid: process.pid, token: randomUUID() };
    const lock = join(directory, id.toLowerCase() + '.lock');
    const candidate = lock + '.' + owner.token + '.tmp';
    let staged = false;
    try {
        if (!(await lstat(directory)).isDirectory()) throw appError('STORAGE_ERROR');
        await writeFile(candidate, JSON.stringify(owner), { ...privateFile, flush: true });
        staged = true;
        // Unlike an exclusive open followed by a write, a link never publishes half-written ownership.
        if (!await tryLink(candidate, lock)) await recoverAndClaim(candidate, lock, owner);
    } catch (cause) {
        if (cause instanceof AppError) throw cause;
        throw appError('STORAGE_ERROR', { cause });
    } finally {
        if (staged) await unlink(candidate).catch(() => {});
    }

    let releasing;
    return () => releasing ??= release(lock, owner);
}

/**
 * Reclaims a confirmed-dead primary lock behind an owner-stamped `.reap` guard.
 * @param {string} candidate
 * @param {string} lock
 * @param {LockOwner} reaperOwner
 */
async function recoverAndClaim(candidate, lock, reaperOwner) {
    const observed = await readOwner(lock);
    if (observed === null && await tryLink(candidate, lock)) return;
    if (!canProveDead(observed)) throw busy(observed);

    const guard = lock + '.reap';
    await claimGuard(candidate, guard);

    try {
        const owner = await readOwner(lock);
        if (owner === null && await tryLink(candidate, lock)) return;
        if (!canProveDead(owner)) throw busy(owner);
        // An owner could release, be replaced, and exit while being checked. Confirm both the guard
        // and target lock token after proving death; normal writers never unlink others' locks.
        if ((await readOwner(guard))?.token !== reaperOwner.token) throw busy(undefined);
        if ((await readOwner(lock))?.token !== owner.token) throw busy(owner);
        await unlinkAbsentOk(lock);
        if (!await tryLink(candidate, lock)) throw appError('CHARACTER_BUSY');
    } finally {
        // Only remove the guard while this process still owns it; if a reaper died, the next
        // confirmed-dead check replaces the stale `.reap` safely without timeout overrides.
        if ((await readOwner(guard).catch(() => undefined))?.token === reaperOwner.token) {
            await unlink(guard).catch(() => {});
        }
    }
}

async function claimGuard(candidate, guard) {
    if (await tryLink(candidate, guard)) return;
    const reaper = await readOwner(guard);
    if (reaper === null) {
        if (await tryLink(candidate, guard)) return;
        throw busy(undefined);
    }
    if (!canProveDead(reaper)) throw busy(reaper);
    // Confirm the guard token right before removing a dead reaper so a concurrent replacement is not evicted.
    if ((await readOwner(guard))?.token !== reaper.token) throw busy(reaper);
    await unlinkAbsentOk(guard);
    if (!await tryLink(candidate, guard)) throw busy(undefined);
}

async function unlinkAbsentOk(path) {
    try {
        await unlink(path);
    } catch (cause) {
        if (cause?.code !== 'ENOENT') throw cause;
    }
}

async function tryLink(candidate, lock) {
    try {
        await link(candidate, lock);
        return true;
    } catch (cause) {
        if (cause.code !== 'EEXIST') throw cause;
        return false;
    }
}

/** Missing, uncertain, and confirmed-readable metadata must remain distinguishable. */
async function readOwner(lock) {
    try {
        const owner = await readJson(lock, maxOwnerBytes);
        if (owner === undefined) return null;
        if (typeof owner?.host !== 'string' || !isUuid(owner.token)
            || !Number.isInteger(owner.pid) || owner.pid < 1 || owner.pid > maxPid) return undefined;
        return owner;
    } catch (cause) {
        if (cause instanceof SyntaxError || cause instanceof TypeError || cause?.code === 'STORAGE_ERROR') return undefined;
        throw cause;
    }
}

function canProveDead(owner) {
    if (owner?.host !== host) return false;
    try {
        process.kill(owner.pid, 0);
        return false;
    } catch (cause) {
        // ESRCH is proof; EPERM, host mismatch and PID reuse must all fail closed.
        return cause.code === 'ESRCH';
    }
}

function busy(owner) {
    return owner === undefined || (owner && owner.host !== host)
        ? appError('CHARACTER_BUSY', { message: unknownOwnerMessage })
        : appError('CHARACTER_BUSY');
}

async function release(lock, owner) {
    try {
        if ((await readOwner(lock))?.token !== owner.token) throw new Error('Character lock ownership changed');
        await unlink(lock);
    } catch (cause) {
        throw appError('STORAGE_ERROR', { cause });
    }
}
