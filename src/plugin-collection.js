// The host owns all paths; collections are separate from the small legacy KV namespace.
import { lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { createCharacterLock } from './character-lock.js';
import { AppError, appError } from './errors.js';
import { atomicJson, fileVersion, privateDirectory, readJson, readUtf8, regularFile } from './private-json.js';
import { isProviderId } from './validate.js';

const keyPattern = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const deviceName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const collectionLockId = '00000000-0000-0000-0000-000000000001';
const defaultMaxBytes = 16 * 1024 * 1024;
const hardMaxBytes = 64 * 1024 * 1024;
// Compatibility only: never accept arbitrary paths or write the retired layout.
const legacyMemoryFiles = Object.freeze({
    experiences: 'experiences.jsonl', pending: '.pending.json', config: 'config.json',
    branches: 'branches.json', user_card: 'user_card.json', 'pending-card': 'pending-card.json',
    emotions: 'emotions.json', versions: 'versions.json', 'task-receipts': 'task-receipts.json', retention: 'retention.json',
});

/** @typedef {import('../types/json.js').JsonValue} JsonValue */
/** @typedef {(current: unknown) => JsonValue|undefined|Promise<JsonValue|undefined>} CollectionUpdate */
/**
 * A per-plugin collection of atomically replaced JSON files. Missing keys read as undefined.
 * @typedef {object} CollectionStore
 * @property {(key:string) => Promise<unknown>} get
 * @property {(key:string) => Promise<string|undefined>} [statVersion]
 * @property {(key:string) => Promise<{value:unknown,version:string|undefined}>} [readVersioned]
 * @property {(key:string, value:JsonValue, signal?:AbortSignal) => Promise<void>} set
 * @property {(key:string, signal?:AbortSignal) => Promise<void>} delete
 * @property {(key:string, transform:CollectionUpdate, signal?:AbortSignal) => Promise<unknown>} update Serialized with other writes; return undefined to leave the file untouched. Do not nest writes within the same collection.
 * @property {(key:string) => Promise<string|undefined>} readLegacy Readonly compatibility bridge limited to known built-in legacy keys.
 * @property {() => string} [memoryDataDir] Scoped data directory resolver for the built-in memory-v1 SQLite backend.
 */

/**
 * Creates host-owned JSON collections, independently of the replaceable conversation storage.
 * @param {string} dataDir Host data directory.
 * @param {{maxBytes?:number}} [options] Host-selected per-file bound, up to 64 MiB.
 * @returns {(pluginId:string) => CollectionStore}
 */
export function createPluginCollections(dataDir, { maxBytes = defaultMaxBytes } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > hardMaxBytes) throw new RangeError('Invalid collection size limit');
    const root = resolve(dataDir);
    const base = join(root, 'plugin-data');
    /** @type {Map<string,Promise<void>>} */
    const tails = new Map();
    /** @type {Map<string,ReturnType<typeof createCharacterLock>>} */
    const locks = new Map();

    return pluginId => {
        if (!isProviderId(pluginId) || deviceName.test(pluginId)) throw appError('INVALID_INPUT');
        const directory = join(base, pluginId, 'collection');

        /** @param {string} key */
        function filename(key) {
            if (typeof key !== 'string' || !keyPattern.test(key) || /[\r\n]/.test(key) || deviceName.test(key)) throw appError('INVALID_INPUT');
            return key + '.json';
        }

        /** @template T @param {string} key @param {(file:string)=>Promise<T>} write @param {AbortSignal} [signal] */
        async function mutate(key, write, signal) {
            const name = filename(key);
            checkSignal(signal);
            const result = (tails.get(directory) ?? Promise.resolve()).then(async () => {
                checkSignal(signal);
                let real = await checkedDirectory(root, directory);
                if (!real) {
                    await privateDirectory(directory);
                    real = await checkedDirectory(root, directory);
                    if (!real) throw appError('STORAGE_ERROR');
                    locks.delete(real);
                }
                let lock = locks.get(real);
                if (!lock) {
                    lock = createCharacterLock(real).catch(cause => { locks.delete(real); throw cause; });
                    locks.set(real, lock);
                }
                const release = await (await lock).acquire(collectionLockId);
                try {
                    checkSignal(signal);
                    return await write(join(real, name));
                } finally {
                    await release();
                }
            });
            const tail = result.then(() => {}, () => {});
            tails.set(directory, tail);
            void tail.then(() => {
                if (tails.get(directory) === tail) tails.delete(directory);
            });
            return result;
        }

        /** @param {string} file @returns {Promise<unknown>} */
        async function read(file) {
            try {
                return await readJson(file, maxBytes);
            } catch (cause) {
                throw storageError(cause);
            }
        }

        /** @param {string} file @param {JsonValue} value @param {AbortSignal} [signal] */
        async function write(file, value, signal) {
            let text;
            try { text = JSON.stringify(value); } catch { throw appError('INVALID_INPUT'); }
            if (text === undefined) throw appError('INVALID_INPUT');
            if (Buffer.byteLength(text) > maxBytes) throw appError('PAYLOAD_TOO_LARGE');
            await atomicJson(file, text, signal);
        }

        return Object.freeze(/** @type {CollectionStore} */ ({
            async get(key) {
                const name = filename(key);
                const real = await checkedDirectory(root, directory);
                return real && read(join(real, name));
            },
            async statVersion(key) {
                const name = filename(key);
                const real = await checkedDirectory(root, directory);
                if (!real) return undefined;
                try {
                    const stat = await regularFile(join(real, name));
                    return stat && fileVersion(stat);
                } catch (cause) {
                    throw storageError(cause);
                }
            },
            async readVersioned(key) {
                const name = filename(key);
                const real = await checkedDirectory(root, directory);
                if (!real) return { value: undefined, version: undefined };
                /** @type {string|undefined} */
                let version;
                try {
                    const value = await readJson(join(real, name), maxBytes, tag => { version = tag; });
                    return { value, version };
                } catch (cause) {
                    throw storageError(cause);
                }
            },
            set: (key, value, signal) => mutate(key, async file => {
                await assertTarget(file);
                await write(file, value, signal);
            }, signal),
            delete: (key, signal) => mutate(key, async file => {
                await assertTarget(file);
                checkSignal(signal);
                try { await unlink(file); }
                catch (cause) { if (cause?.code !== 'ENOENT') throw storageError(cause); }
            }, signal),
            update: (key, transform, signal) => mutate(key, async file => {
                const prior = await read(file);
                checkSignal(signal);
                const value = await transform(prior);
                checkSignal(signal);
                if (value === undefined) return prior;
                // A callback can await indefinitely. Recheck the parent without re-reading or re-statting the record.
                try { await assertCanonical(dirname(file)); }
                catch (cause) { throw storageError(cause); }
                await write(file, value, signal);
                return value;
            }, signal),
            async readLegacy(key) {
                if (pluginId !== 'memory-v1' || typeof key !== 'string' || !Object.hasOwn(legacyMemoryFiles, key)) throw appError('INVALID_INPUT');
                const old = await checkedDirectory(root, join(root, 'memory'));
                if (!old) return undefined;
                const max = key === 'config' ? 64 * 1024 : key === 'pending' ? Math.min(hardMaxBytes, 2 * maxBytes) : maxBytes;
                try { return await readUtf8(join(old, legacyMemoryFiles[key]), max); }
                catch (cause) { throw storageError(cause); }
            },
            ...(pluginId === 'memory-v1' ? { memoryDataDir: () => root } : {}),
        }));
    };
}

/** Verify the whole relative path at once; walk ancestors only when it is missing. @param {string} root @param {string} path */
async function checkedDirectory(root, path) {
    try {
        const base = await realpath(root);
        const wanted = join(base, relative(root, path));
        for (let current = wanted; current !== base; current = dirname(current)) {
            try {
                await assertCanonical(current);
                return current === wanted ? wanted : undefined;
            } catch (cause) {
                if (cause?.code !== 'ENOENT') throw cause;
                try {
                    await lstat(current);
                    throw appError('STORAGE_ERROR'); // A dangling link is not an absent directory.
                } catch (missing) { if (missing?.code !== 'ENOENT') throw missing; }
            }
        }
    } catch (cause) {
        if (cause?.code === 'ENOENT') return undefined;
        throw storageError(cause);
    }
}

/** @param {string} path */
async function assertCanonical(path) {
    if (relative(path, await realpath(path))) throw appError('STORAGE_ERROR');
}

/** @param {string} file */
async function assertTarget(file) {
    try { await regularFile(file); }
    catch (cause) { throw storageError(cause); }
}

/** @param {unknown} cause */
function storageError(cause) {
    return cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
}

/** @param {AbortSignal} [signal] */
function checkSignal(signal) {
    if (signal?.aborted) throw appError('STREAM_ABORTED');
}
