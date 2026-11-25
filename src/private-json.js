// Shared private filesystem primitives; a rename is the only publication point.
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { AppError, appError } from './errors.js';

const { O_RDONLY = 0, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = /** @type {{constants:Record<string,number>}} */ (/** @type {unknown} */ (fs)).constants;
const precise = { bigint: true };

/** @typedef {{dev:bigint,ino:bigint,size:bigint,mtimeNs:bigint,ctimeNs:bigint,isFile:()=>boolean}} FileMetadata */

/** @param {string} dir Creates a private directory without accepting a symlink at its leaf. */
export async function privateDirectory(dir) {
    try {
        let stat;
        try { stat = await lstat(dir); }
        catch (cause) {
            if (cause?.code !== 'ENOENT') throw cause;
            await mkdir(dir, { recursive: true, mode: 0o700 });
            stat = await lstat(dir);
        }
        if (!stat.isDirectory()) throw new Error('Not a local directory');
    } catch (cause) {
        throw appError('STORAGE_ERROR', { cause });
    }
}

/** @param {string} file @returns {Promise<FileMetadata|undefined>} Rejects symlinks and special files. */
export async function regularFile(file) {
    try {
        const stat = await Reflect.apply(lstat, undefined, [file, precise]);
        if (!stat.isFile()) throw appError('STORAGE_ERROR');
        return stat;
    } catch (cause) {
        if (cause?.code === 'ENOENT') return undefined;
        throw cause;
    }
}

/** @param {FileMetadata} stat @returns {string|undefined} No cache key without a usable file identity. */
export function fileVersion(stat) {
    if (!stat.ino || stat.mtimeNs === undefined || stat.ctimeNs === undefined) return undefined;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/**
 * Checks actual bytes read, even if the file changes after lstat. A version observer
 * is used only for cached projections, and is notified only of a stable open file.
 * @param {string} file @param {number} [maxBytes] @param {(version:string)=>void} [observe]
 */
export async function readUtf8(file, maxBytes = Infinity, observe) {
    if (maxBytes !== Infinity && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new RangeError('Invalid private file byte limit');
    // On Windows these flags are unavailable. Confirm the opened file against the path metadata before reading.
    const checkLeaf = !O_NOFOLLOW || !O_NONBLOCK;
    const before = checkLeaf ? await regularFile(file) : undefined;
    if (checkLeaf && !before) return undefined;
    let handle;
    try {
        handle = await Reflect.apply(open, undefined, [file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK]);
    } catch (cause) {
        if (cause?.code === 'ENOENT') return undefined;
        if (cause?.code === 'ELOOP') throw appError('STORAGE_ERROR', { cause });
        throw cause;
    }
    try {
        /** @returns {Promise<FileMetadata>} */
        const metadata = () => Reflect.apply(handle.stat, handle, [precise]);
        const stat = await metadata();
        if (!stat.isFile() || stat.size > maxBytes) throw appError('STORAGE_ERROR');
        if (before && (!before.ino || !sameFile(before, stat))) {
            // A legitimate atomic rename can win the lstat/open race; recheck before accepting that snapshot.
            const after = await regularFile(file);
            if (!after || !sameFile(after, stat)) throw appError('STORAGE_ERROR');
        }
        const version = observe && fileVersion(stat);
        const bytes = Buffer.alloc(Math.min(64 * 1024, Math.max(1024, Number(stat.size) + 1), maxBytes + 1));
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let offset = 0, text = '';
        for (;;) {
            const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, maxBytes + 1 - offset), offset);
            if (!bytesRead) break;
            offset += bytesRead;
            if (offset > maxBytes) throw appError('STORAGE_ERROR');
            text += decoder.decode(bytes.subarray(0, bytesRead), { stream: true });
        }
        text += decoder.decode();
        if (observe && version && fileVersion(await metadata()) === version) observe(version);
        return text;
    } finally {
        await handle.close();
    }
}

/** @param {FileMetadata} left @param {FileMetadata} right */
function sameFile(left, right) {
    return left.dev === right.dev && left.ino === right.ino && (left.ino !== 0n
        || (left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs));
}

/** Reports a stable version only after parsing valid JSON. @param {string} file @param {number} [maxBytes] @param {(version:string)=>void} [observe] */
export async function readJson(file, maxBytes, observe) {
    /** @type {string|undefined} */
    let version;
    const text = await readUtf8(file, maxBytes, observe && (key => { version = key; }));
    if (text === undefined) return undefined;
    const value = JSON.parse(text);
    if (version !== undefined) observe?.(version);
    return value;
}

/** @param {string} file @param {string} text @param {AbortSignal} [signal] */
export async function atomicJson(file, text, signal) {
    if (signal?.aborted) throw appError('STREAM_ABORTED');
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        await writeFile(temporary, text, { flag: 'wx', mode: 0o600, flush: true, signal });
        // Rename is the commit point. A later close cannot undo a committed write.
        if (signal?.aborted) throw appError('STREAM_ABORTED');
        await rename(temporary, file);
    } catch (cause) {
        if (cause instanceof AppError) throw cause;
        if (cause?.name === 'AbortError' && signal?.aborted) throw appError('STREAM_ABORTED');
        throw appError('STORAGE_ERROR', { cause });
    } finally {
        await rm(temporary, { force: true }).catch(() => {});
    }
}
