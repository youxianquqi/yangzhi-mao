// JSON collection adapter + backend dispatcher for memory-v1.
import { isObject } from '../../src/validate.js';
import {
    activeExperiences, buildLegacyStateFromFiles, dependsOn, legacyFiles, messageIndexOf,
    parse, planApplyCommitted, planHideBranches, planPropose, record, validateStateRecord,
} from './ledger.js';
import { createSqliteMemoryStore } from './sqlite-store.js';

export { activeExperiences, dependsOn, messageIndexOf };

const stateKey = 'state';

/** @typedef {ReturnType<import('../../src/kernel.js').PluginContext['storage']['collection']>} Collection */
/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Branch} Branch */
/** @typedef {import('./ledger.js').UserCard} UserCard */
/** @typedef {import('./ledger.js').Versions} Versions */
/** @typedef {import('./ledger.js').Retention} Retention */
/** @typedef {import('./ledger.js').CommitStamp} CommitStamp */
/** @typedef {import('./ledger.js').MemoryState} MemoryState */
/** @typedef {import('./ledger.js').InvalidationTarget} InvalidationTarget */
/** @typedef {import('./ledger.js').MemoryBatch} MemoryBatch */
/** @typedef {import('./ledger.js').ProposalContext} ProposalContext */
/** @typedef {import('./ledger.js').ProposalResult} ProposalResult */
/** @typedef {{
 *   read: (signal?: AbortSignal) => Promise<MemoryState>,
 *   readConfig: () => Promise<unknown>,
 *   applyCommitted: (batch: MemoryBatch, signal?: AbortSignal) => Promise<MemoryState|undefined>,
 *   propose: (proposals: unknown, context: ProposalContext, signal?: AbortSignal) => Promise<ProposalResult>,
 *   hideBranches: (matches: (branchId: string) => boolean, source?: string) => Promise<void>,
 *   close?: () => void,
 * }} MemoryStore */

/** Creates a SQLite-backed store when given `{ dataDir }`, or keeps the JSON collection adapter for mock/legacy collections.
 * @param {Collection | {dataDir:string, sqliteLoader?:()=>Promise<unknown>}} target @returns {MemoryStore}
 */
export function createMemoryStore(target) {
    if (isObject(target) && typeof (/** @type {{dataDir?:unknown}} */ (target)).dataDir === 'string') {
        const opts = /** @type {{dataDir:string, sqliteLoader?:()=>Promise<unknown>}} */ (target);
        return createSqliteMemoryStore(opts.dataDir, { sqliteLoader: opts.sqliteLoader });
    }
    const collection = /** @type {Collection} */ (target);
    /** @type {{version:string,state:MemoryState,byId:Map<string,Experience>,branchIds:Set<string>}|undefined} */
    let cached;
    let cacheEpoch = 0;

    function clearCache() {
        cached = undefined;
        cacheEpoch++;
    }

    /** @param {unknown} saved */
    async function load(saved) {
        const raw = saved === undefined ? await readLegacy(collection) : record(saved);
        return validateStateRecord(raw);
    }

    /** @param {unknown} saved */
    async function resolveForWrite(saved) {
        const entry = cached;
        if (saved !== undefined && entry && collection.statVersion) {
            const version = await collection.statVersion(stateKey);
            if (version !== undefined && version === entry.version) {
                return {
                    state: entry.state,
                    byId: new Map(entry.byId),
                    branchIds: new Set(entry.branchIds),
                    fromCache: true,
                };
            }
        }
        clearCache();
        return { ...await load(saved), fromCache: false };
    }

    /**
     * @param {(ctx: {state:MemoryState,byId:Map<string,Experience>,branchIds:Set<string>}) => Promise<import('../../src/storage.js').JsonValue|undefined>} transform
     * @param {AbortSignal} [signal]
     */
    async function updateState(transform, signal) {
        let wrote = false;
        let hitCache = false;
        try {
            await collection.update(stateKey, async saved => {
                const ctx = await resolveForWrite(saved);
                hitCache = ctx.fromCache;
                const next = await transform(ctx);
                wrote = next !== undefined;
                return next;
            }, signal);
            if (wrote || !hitCache) clearCache();
        } catch (error) {
            clearCache();
            throw error;
        }
    }

    return {
        /** @param {AbortSignal} [signal] @returns {Promise<MemoryState>} */
        async read(signal) {
            signal?.throwIfAborted();
            const entry = cached;
            if (entry && collection.statVersion) {
                const version = await collection.statVersion(stateKey);
                signal?.throwIfAborted();
                if (version !== undefined && version === entry.version) return entry.state;
                if (cached === entry) clearCache();
            }
            const epoch = cacheEpoch;
            /** @type {unknown} */
            let saved;
            /** @type {string|undefined} */
            let version;
            if (collection.readVersioned) {
                ({ value: saved, version } = await collection.readVersioned(stateKey));
            } else {
                saved = await collection.get(stateKey);
            }
            signal?.throwIfAborted();
            const loaded = await load(saved);
            signal?.throwIfAborted();
            if (saved !== undefined && version !== undefined && cacheEpoch === epoch) {
                cached = { version, ...loaded };
            }
            return loaded.state;
        },

        /** Reads optional tuning independently of evidence publication. */
        async readConfig() {
            const value = await collection.get('config');
            return value === undefined ? parse(await collection.readLegacy('config')) : value;
        },

        /** Applies an already committed batch. Replaying exact entries is safe. @param {MemoryBatch} batch @param {AbortSignal} [signal] */
        async applyCommitted(batch, signal) {
            /** @type {MemoryState|undefined} */
            let result;
            await updateState(async ctx => {
                const plan = planApplyCommitted(ctx, batch);
                if (plan.status === 'stale') return undefined;
                if (plan.status === 'replay' || plan.status === 'noop') {
                    result = plan.state;
                    return undefined;
                }
                result = plan.state;
                return serialize(plan.state);
            }, signal);
            return result;
        },

        /** Validate and append in the same locked transaction; a declined or replayed proposal changes no bytes.
         * @param {unknown} proposals @param {ProposalContext} context @param {AbortSignal} [signal] @returns {Promise<ProposalResult>}
         */
        async propose(proposals, context, signal) {
            /** @type {ProposalResult} */
            let outcome;
            await updateState(async ctx => {
                const plan = planPropose(ctx, proposals, context);
                outcome = plan.outcome;
                if (plan.status !== 'commit') return undefined;
                return serialize(plan.state);
            }, signal);
            return outcome;
        },

        /** Hides deleted thread evidence and its dependent rows without rewriting the ledger.
         * @param {(branchId:string)=>boolean} matches @param {string} [source]
         */
        async hideBranches(matches, source = 'desktop') {
            await updateState(async ctx => {
                const plan = planHideBranches(ctx, matches, source);
                return plan.status === 'commit' ? serialize(plan.state) : undefined;
            });
        },
    };
}

/** @param {Collection} collection @returns {Promise<Record<string,unknown>>} */
async function readLegacy(collection) {
    const entries = Object.fromEntries(await Promise.all(['pending', ...Object.keys(legacyFiles)].map(async key =>
        [key, await collection.readLegacy(key)])));
    return buildLegacyStateFromFiles(entries);
}

/** @param {MemoryState} state @returns {import('../../src/storage.js').JsonValue} */
function serialize(state) {
    return {
        ...state, experiences: state.experiences.map(row => ({
            ...row, subjects: [...row.subjects],
            relatedIds: [...row.relatedIds], ...(row.tags ? { tags: [...row.tags] } : { tags: undefined }),
        })),
    };
}
