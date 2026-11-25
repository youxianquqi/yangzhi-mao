// Owns JSON record validation, forward-compatible fields and atomic replacement.
// The original role file keeps its default thread; extra threads have independent commit points.
import { lstat, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_PROVIDER, LIMITS } from './config.js';
import { AppError, appError } from './errors.js';
import { createArchiveStore, isStoredMessage, removeFiles, validRefs } from './history-archive.js';
import { atomicJson, fileVersion, privateDirectory, readJson, regularFile } from './private-json.js';
import { isObject, isProviderId, isUuid } from './validate.js';

const namespaceKeyPattern = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const recordExtension = '.json';
const profileFields = ['name', 'description', 'greeting', 'updatedAt'];
const coreFields = new Set(['id', 'provider', 'inactiveSessions', 'messages', 'archive', 'sessionId', 'revisionId', 'defaultThreadDeleted', ...profileFields]);
const namespaceFileLimit = 64 * 1024;
const ownerHintLimit = 4096;

/** @typedef {{role: 'user'|'assistant', text: string}} Message */
/** @typedef {import('./history-archive.js').ArchiveRef} ArchiveRef */
/** @typedef {import('./history-archive.js').ArchiveChanges} ArchiveChanges */
/** @typedef {import('./history-archive.js').ArchiveReader} ArchiveReader */
/** @typedef {{sessionId: string|null, messages: Message[], archive?: ArchiveRef[]}} AgentSession */
/** @typedef {AgentSession & {id: string, provider: string, inactiveSessions: Record<string, AgentSession>, revisionId?: string}} Conversation */
/** @typedef {Conversation & {name: string, description: string, greeting: string, updatedAt: string, defaultThreadDeleted?: boolean}} CharacterRecord */
/** @typedef {Conversation & {name: string, createdAt: string, updatedAt: string}} ThreadRecord */
/** @typedef {{get: (roleId:string, threadId:string) => Promise<ThreadRecord>, list: (roleId:string) => Promise<ThreadRecord[]>, save: (roleId:string, thread:ThreadRecord, signal?:AbortSignal, changes?:ArchiveChanges) => Promise<ThreadRecord|void>, delete: (roleId:string, threadId:string) => Promise<void>, exists?: (threadId:string) => Promise<boolean>}} ThreadStore */
/** @typedef {{get: (id: string) => Promise<CharacterRecord>, list: () => Promise<CharacterRecord[]>, save: (record: CharacterRecord, signal?: AbortSignal, changes?:ArchiveChanges) => Promise<CharacterRecord|void>, delete: (id: string) => Promise<void>}} CharacterStore */
/** @typedef {Pick<CharacterRecord, 'id'|'name'|'updatedAt'>} CharacterSummary */
/** @typedef {CharacterSummary & {defaultThreadDeleted?:boolean}} CharacterProjection */
/** @typedef {Map<string,{version:string,record:CharacterProjection}>} CharacterProjections */
/** @typedef {import('../types/json.js').JsonValue} JsonValue */
/** @typedef {{get: (key:string) => Promise<unknown>, set: (key:string,value:JsonValue,signal?:AbortSignal) => Promise<void>, delete: (key:string) => Promise<void>}} NamespaceStore */
/** @typedef {{characters: CharacterStore, threads?: ThreadStore, archive?: ArchiveReader, namespace: (pluginId: string) => NamespaceStore, readLegacyField: (id: string, field: string) => Promise<unknown>, hasCharacter?: (id: string) => Promise<boolean>, hasTimeline?: (id: string) => Promise<boolean>}} StorageService */

/** @type {WeakMap<CharacterStore,{original:CharacterStore['list'],run:()=>Promise<CharacterSummary[]>}>} */
const summaryLists = new WeakMap();

export { isProviderId } from './validate.js';

/** @param {unknown} id @returns {string} Canonical UUID for filenames and locks. */
export function normalizeCharacterId(id) {
    if (!isUuid(id)) throw appError('CHARACTER_NOT_FOUND');
    return id.toLowerCase();
}

/** @param {unknown} id @returns {string} Canonical thread UUID; unrelated role/thread combinations are rejected by storage. */
export function normalizeThreadId(id) {
    if (!isUuid(id)) throw appError('THREAD_NOT_FOUND');
    return id.toLowerCase();
}

/** Uses the default store's private projection only while its original list method remains active.
 * @param {CharacterStore} characters @returns {Promise<CharacterSummary[]>}
 */
export async function listCharacterSummaries(characters) {
    const fast = summaryLists.get(characters);
    if (fast && fast.original === characters.list) return fast.run();
    return (await characters.list()).map(characterSummary);
}

/** @param {string} dataDir @returns {Promise<StorageService>} */
export async function createStorageService(dataDir) {
    const directory = join(dataDir, 'characters');
    await privateDirectory(directory);
    const archive = createArchiveStore(dataDir);
    const threadStore = createThreadStore(dataDir, directory, archive);
    /** @type {CharacterProjections} */
    const projections = new Map();
    /** @type {CharacterStore} */
    const characters = {
        get: id => readRecord(directory, id),
        list: async () => Promise.all((await recordIds(directory)).map(id => readRecord(directory, id, true))),
        save: async (record, signal, changes) => {
            const id = normalizeCharacterId(record.id);
            if (!isRecord(record, id) || !await directoryExists(directory)) throw appError('STORAGE_ERROR');
            const saved = await archive.commit(id, id, recordPath(directory, id), record, signal, changes);
            projections.delete(id);
            return saved;
        },
        delete: async id => {
            const key = normalizeCharacterId(id);
            const previous = await readRecord(directory, key);
            const obsolete = await archive.obsoleteShards(key, key, previous);
            await deleteJson(recordPath(directory, key), true);
            projections.delete(key);
            await removeFiles(obsolete);
        },
    };
    summaryLists.set(characters, { original: characters.list, async run() {
        const ids = await recordIds(directory);
        const listed = new Set(ids.map(id => id.toLowerCase()));
        for (const id of projections.keys()) if (!listed.has(id)) projections.delete(id);
        return (await Promise.all(ids.map(id => readProjection(directory, id, projections, true)))).map(characterSummary);
    } });
    return {
        archive: { read: archive.read },
        characters,
        threads: threadStore,
        namespace: pluginId => createNamespace(dataDir, pluginId),
        readLegacyField: async (id, field) => {
            if (typeof field !== 'string' || !/^[a-z][a-zA-Z0-9_-]{0,48}$/.test(field) || coreFields.has(field)) {
                throw appError('INVALID_INPUT');
            }
            const record = await readRecord(directory, id);
            return Object.hasOwn(record, field) ? record[field] : undefined;
        },
        hasCharacter: async id => {
            try {
                await readProjection(directory, id, projections);
                return true;
            } catch (cause) {
                if (cause?.code === 'CHARACTER_NOT_FOUND') return false;
                throw cause;
            }
        },
        hasTimeline: async id => {
            if (!isUuid(id)) return false;
            // A missing or unreadable default-role record must not hide a valid extra thread.
            const role = await readProjection(directory, id, projections).catch(() => undefined);
            return role && !role.defaultThreadDeleted ? true : threadStore.exists(id);
        },
    };
}

function isRecord(record, id) {
    return record?.id === id && profileFields.every(key => typeof record[key] === 'string')
        && isConversation(record)
        && (record.defaultThreadDeleted === undefined || typeof record.defaultThreadDeleted === 'boolean');
}

function isConversation(record) {
    const provider = record?.provider === undefined ? DEFAULT_PROVIDER : record.provider;
    return isProviderId(provider) && isSession(record)
        && (record.inactiveSessions === undefined || isInactiveSessions(record.inactiveSessions, provider))
        && (record.revisionId === undefined || isUuid(record.revisionId));
}

function isSession(data) {
    return (data?.sessionId === null || (typeof data?.sessionId === 'string' && data.sessionId.trim() !== ''))
        && Array.isArray(data.messages)
        && data.messages.every(isStoredMessage) && (data.archive === undefined || validRefs(data.archive));
}

function isInactiveSessions(sessions, provider) {
    return isObject(sessions)
        && Object.entries(sessions).every(([id, session]) => isProviderId(id) && id !== provider && isSession(session));
}

function recordPath(directory, id) {
    return join(directory, id + recordExtension);
}

/** @param {string} directory @param {string} id @param {boolean} [checkedDirectory] @param {(version:string)=>void} [observe] */
async function readRecord(directory, id, checkedDirectory = false, observe) {
    const key = normalizeCharacterId(id);
    try {
        if (!checkedDirectory && !await directoryExists(directory)) throw appError('CHARACTER_NOT_FOUND');
        const record = await readJson(recordPath(directory, key), undefined, observe);
        if (record === undefined) throw appError('CHARACTER_NOT_FOUND');
        if (!isRecord(record, key)) throw appError('STORAGE_ERROR');
        // Unrecognized archival fields are retained but never exposed by the role HTTP response.
        return { ...record, provider: record.provider ?? DEFAULT_PROVIDER, inactiveSessions: record.inactiveSessions ?? {} };
    } catch (cause) {
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {string} directory */
async function recordIds(directory) {
    try {
        if (!await directoryExists(directory)) throw appError('STORAGE_ERROR');
        const files = await readdir(directory);
        return files.filter(name => name.endsWith(recordExtension))
            .map(name => name.slice(0, -recordExtension.length)).filter(isUuid);
    } catch (cause) {
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {CharacterSummary} record @returns {CharacterSummary} */
function characterSummary({ id, name, updatedAt }) { return { id, name, updatedAt }; }

/** The index caches a projection of a validated file, never a source of truth. A path must still
 * be a regular file with the same stable version, including on metadata-only reads.
 * @param {string} directory @param {string} id @param {CharacterProjections} projections
 * @param {boolean} [checkedDirectory] @returns {Promise<CharacterProjection>}
 */
async function readProjection(directory, id, projections, checkedDirectory = false) {
    const key = normalizeCharacterId(id);
    try {
        if (!checkedDirectory && !await directoryExists(directory)) throw appError('CHARACTER_NOT_FOUND');
        const cached = projections.get(key);
        if (cached) {
            const stat = await regularFile(recordPath(directory, key));
            if (!stat) throw appError('CHARACTER_NOT_FOUND');
            if (fileVersion(stat) === cached.version) return cached.record;
            projections.delete(key);
        }
        let version;
        const record = await readRecord(directory, key, true, value => { version = value; });
        const projection = { ...characterSummary(record), defaultThreadDeleted: record.defaultThreadDeleted };
        if (version) projections.set(key, { version, record: projection });
        return projection;
    } catch (cause) {
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {string} directory */
async function directoryExists(directory) {
    try {
        if (!(await lstat(directory)).isDirectory()) throw appError('STORAGE_ERROR');
        return true;
    } catch (cause) {
        if (cause?.code === 'ENOENT') return false;
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {string} dataDir @param {string} rolesDirectory @param {ReturnType<typeof createArchiveStore>} archive @returns {ThreadStore} */
function createThreadStore(dataDir, rolesDirectory, archive) {
    const base = join(dataDir, 'threads');
    /** @type {Map<string,string>} */
    const owners = new Map();

    /** @param {string} threadId @param {string} roleId */
    function rememberOwner(threadId, roleId) {
        if (!owners.has(threadId) && owners.size >= ownerHintLimit) owners.delete(owners.keys().next().value);
        owners.set(threadId, roleId);
    }

    /** @param {string} roleId @param {boolean} [create] */
    async function directoryFor(roleId, create = false) {
        const directory = join(base, normalizeCharacterId(roleId));
        if (create) {
            await privateDirectory(base);
            await privateDirectory(directory);
            return directory;
        }
        return await directoryExists(base) && await directoryExists(directory) ? directory : undefined;
    }

    /** @param {string} directory @param {string} key @returns {Promise<ThreadRecord|undefined>} */
    async function get(directory, key) {
        try {
            const thread = await readJson(recordPath(directory, key));
            if (thread === undefined) return undefined;
            if (!isThread(thread, key)) throw appError('STORAGE_ERROR');
            return { ...thread, provider: thread.provider ?? DEFAULT_PROVIDER, inactiveSessions: thread.inactiveSessions ?? {} };
        } catch (cause) {
            throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
        }
    }

    return {
        get: async (roleId, threadId) => {
            const key = extraThreadId(roleId, threadId);
            const directory = await directoryFor(roleId);
            const record = directory && await get(directory, key);
            if (!record) throw appError('THREAD_NOT_FOUND');
            rememberOwner(key, normalizeCharacterId(roleId));
            return record;
        },
        list: async roleId => {
            const directory = await directoryFor(roleId);
            if (!directory) return [];
            try {
                const files = await readdir(directory);
                const ids = files.filter(name => name.endsWith(recordExtension))
                    .map(name => name.slice(0, -recordExtension.length))
                    .filter(id => isUuid(id) && id !== roleId);
                // A thread may be deleted between readdir and read by another process.
                const threads = (await Promise.all(ids.map(id => get(directory, id)))).filter(Boolean);
                const owner = normalizeCharacterId(roleId);
                for (const thread of threads) rememberOwner(thread.id, owner);
                return threads;
            } catch (cause) {
                if (cause?.code === 'ENOENT') return [];
                throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
            }
        },
        save: async (roleId, record, signal, changes) => {
            const key = extraThreadId(roleId, record.id);
            if (!isThread(record, key)) throw appError('STORAGE_ERROR');
            const directory = await directoryFor(roleId, true);
            const owner = normalizeCharacterId(roleId);
            const saved = await archive.commit(owner, key, recordPath(directory, key), record, signal, changes);
            rememberOwner(key, owner);
            return saved;
        },
        delete: async (roleId, threadId) => {
            const key = extraThreadId(roleId, threadId);
            const directory = await directoryFor(roleId);
            if (!directory) throw appError('THREAD_NOT_FOUND');
            const previous = await get(directory, key);
            const obsolete = await archive.obsoleteShards(normalizeCharacterId(roleId), key, previous);
            await deleteJson(recordPath(directory, key), true, 'THREAD_NOT_FOUND');
            owners.delete(key);
            await removeFiles(obsolete);
        },
        exists: async threadId => {
            if (!isUuid(threadId)) return false;
            const key = threadId.toLowerCase();

            /** @param {string} roleId */
            async function isPresent(roleId) {
                if (key === roleId.toLowerCase()) return false;
                const directory = join(base, roleId);
                try {
                    return await directoryExists(directory) && Boolean(await regularFile(recordPath(directory, key)))
                        && Boolean(await regularFile(recordPath(rolesDirectory, roleId)));
                } catch { return false; }
            }

            try {
                if (!await directoryExists(base) || !await directoryExists(rolesDirectory)) return false;
                const hint = owners.get(key);
                if (hint && await isPresent(hint)) return true;
                owners.delete(key);
                // A hint can be invalidated by an external move; misses never skip this scan.
                for (const roleId of await readdir(base)) {
                    if (!isUuid(roleId) || !await isPresent(roleId)) continue;
                    rememberOwner(key, roleId);
                    return true;
                }
                return false;
            } catch {
                return false;
            }
        },
    };
}

function extraThreadId(roleId, threadId) {
    const key = normalizeThreadId(threadId);
    if (key === normalizeCharacterId(roleId)) throw appError('THREAD_NOT_FOUND');
    return key;
}

function isThread(record, key) {
    return record?.id === key && typeof record.name === 'string' && record.name.trim()
        && record.name.length <= LIMITS.threadNameLength && typeof record.createdAt === 'string'
        && typeof record.updatedAt === 'string' && isConversation(record);
}

/** @returns {NamespaceStore} */
function createNamespace(dataDir, pluginId) {
    if (!isProviderId(pluginId)) throw appError('INVALID_INPUT');
    const base = join(dataDir, 'plugin-data');
    const directory = join(base, pluginId);
    async function filepath(key) {
        if (typeof key !== 'string' || !namespaceKeyPattern.test(key)) throw appError('INVALID_INPUT');
        await privateDirectory(base);
        await privateDirectory(directory);
        return join(directory, key + recordExtension);
    }
    return {
        get: async key => {
            const file = await filepath(key);
            try { return await readJson(file, namespaceFileLimit); }
            catch (cause) { throw appError('STORAGE_ERROR', { cause }); }
        },
        set: async (key, value, signal) => {
            const file = await filepath(key);
            let json;
            try { json = JSON.stringify(value); } catch { throw appError('INVALID_INPUT'); }
            if (json === undefined) throw appError('INVALID_INPUT');
            if (new TextEncoder().encode(json).length > namespaceFileLimit) throw appError('PAYLOAD_TOO_LARGE');
            await atomicJson(file, json, signal);
        },
        delete: async key => deleteJson(await filepath(key), false),
    };
}

async function deleteJson(file, mustExist, missingCode = /** @type {'CHARACTER_NOT_FOUND'|'THREAD_NOT_FOUND'} */ ('CHARACTER_NOT_FOUND')) {
    try { await unlink(file); }
    catch (cause) {
        if (cause?.code === 'ENOENT') {
            if (mustExist) throw appError(missingCode);
            return;
        }
        throw appError('STORAGE_ERROR', { cause });
    }
}
