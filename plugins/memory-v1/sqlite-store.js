// SQLite-backed memory ledger using Node 22+ built-in node:sqlite (DatabaseSync) in WAL mode.
import { chmod, lstat, realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { AppError, appError } from '../../src/errors.js';
import { privateDirectory, readJson, readUtf8 } from '../../src/private-json.js';
import { isObject } from '../../src/validate.js';
import { createEmotions } from './emotions.js';
import { buildLegacyStateFromFiles, freezeMemoryState, legacyFiles, parse, planApplyCommitted, planHideBranches, planPropose, record, validateStateRecord } from './ledger.js';
import { createUserCard } from './user-card.js';
import { createVersions } from './versions.js';

const collectionMaxBytes = 64 * 1024 * 1024;
const configMaxBytes = 64 * 1024;
const schemaVersion = '1';

const ddlSql = `
CREATE TABLE IF NOT EXISTS branches (
    branch_id TEXT PRIMARY KEY,
    parent_branch_id TEXT,
    forked_at INTEGER,
    retired INTEGER NOT NULL DEFAULT 0,
    synced_revision_id TEXT
);

CREATE TABLE IF NOT EXISTS experiences (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    branch_id TEXT NOT NULL REFERENCES branches(branch_id),
    event_type TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    real_time TEXT NOT NULL,
    visibility TEXT NOT NULL,
    target_status TEXT,
    changes_state_of TEXT,
    supersedes TEXT,
    source TEXT,
    evidence_version INTEGER,
    invalidated INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experiences_branch_occurred
    ON experiences (branch_id, occurred_at);

CREATE TABLE IF NOT EXISTS commits (
    evidence_version INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
`;

/** @typedef {import('node:sqlite').DatabaseSync} DatabaseSync */
/** @typedef {{new(location: string): DatabaseSync}} DatabaseSyncConstructor */
/** @typedef {{DatabaseSync: DatabaseSyncConstructor}} SqliteModule */
/** @typedef {import('node:sqlite').StatementSync} StatementSync */
/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Branch} Branch */
/** @typedef {import('./ledger.js').MemoryState} MemoryState */
/** @typedef {import('./ledger.js').MemoryBatch} MemoryBatch */
/** @typedef {import('./ledger.js').ProposalContext} ProposalContext */
/** @typedef {import('./ledger.js').ProposalResult} ProposalResult */
/** @typedef {import('./ledger.js').CommitStamp} CommitStamp */

/** @type {Promise<SqliteModule>|undefined} */
let sqliteModulePromise;

/** Lazily loads Node's built-in node:sqlite module with a clear version hint when unavailable.
 * @param {()=>Promise<unknown>} [loader]
 * @returns {Promise<SqliteModule>}
 */
export async function loadSqliteModule(loader) {
    if (loader) {
        try {
            return assertSqliteModule(await loader());
        } catch (cause) {
            if (cause instanceof AppError) throw cause;
            throw unsupportedSqliteError(cause);
        }
    }
    sqliteModulePromise ??= import('node:sqlite').then(assertSqliteModule).catch(cause => {
        sqliteModulePromise = undefined;
        if (cause instanceof AppError) throw cause;
        throw unsupportedSqliteError(cause);
    });
    return sqliteModulePromise;
}

/** @param {unknown} mod @returns {SqliteModule} */
function assertSqliteModule(mod) {
    if (!mod || typeof mod !== 'object' || typeof (/** @type {{DatabaseSync?:unknown}} */ (mod)).DatabaseSync !== 'function') {
        throw unsupportedSqliteError(new Error('node:sqlite DatabaseSync unavailable'));
    }
    return /** @type {SqliteModule} */ (mod);
}

/** @param {unknown} cause */
function unsupportedSqliteError(cause) {
    const version = process.versions?.node ?? process.version ?? 'unknown';
    return appError('STORAGE_ERROR', {
        cause,
        message: `当前 Node.js 版本（${version}）不支持原生 node:sqlite，请升级到 Node.js >= 22.13.0。`,
    });
}

/** Creates a SQLite-backed memory store sharing the same contract as createMemoryStore.
 * @param {string} dataDir
 * @param {{sqliteLoader?:()=>Promise<unknown>}} [options]
 */
export function createSqliteMemoryStore(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('Memory SQLite store requires dataDir');
    const root = resolve(dataDir);
    const pluginDataDir = join(root, 'plugin-data');
    const pluginDir = join(pluginDataDir, 'memory-v1');
    const dbPath = join(pluginDir, 'memory.sqlite');
    const collectionDir = join(pluginDir, 'collection');
    const legacyDir = join(root, 'memory');

    /** @type {DatabaseSync|undefined} */
    let db;
    /** @type {Promise<DatabaseSync>|undefined} */
    let opening;
    let localVersion = 0;
    /** @type {{dataVersion:number, localVersion:number, state:MemoryState, byId:ReadonlyMap<string,Experience>, branchIds:ReadonlySet<string>}|undefined} */
    let cached;

    /** @type {{
     * dataVersion: StatementSync,
     * hasMetaTable: StatementSync,
     * getMeta: StatementSync,
     * allMeta: StatementSync,
     * setMeta: StatementSync,
     * allBranches: StatementSync,
     * allExperiences: StatementSync,
     * allCommits: StatementSync,
     * insertBranch: StatementSync,
     * updateBranchRevision: StatementSync,
     * retireBranch: StatementSync,
     * insertExperience: StatementSync,
     * invalidateExperience: StatementSync,
     * insertCommit: StatementSync,
     * insertCommitExplicit: StatementSync,
     * }|undefined} */
    let stmts;

    function clearCache() {
        cached = undefined;
        localVersion++;
    }

    function prepareStatements(/** @type {DatabaseSync} */ conn) {
        return {
            dataVersion: conn.prepare('PRAGMA data_version'),
            hasMetaTable: conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'"),
            getMeta: conn.prepare('SELECT value_json FROM meta WHERE key = ?'),
            allMeta: conn.prepare('SELECT key, value_json FROM meta'),
            setMeta: conn.prepare('INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json'),
            allBranches: conn.prepare('SELECT branch_id, parent_branch_id, forked_at, retired, synced_revision_id FROM branches ORDER BY rowid ASC'),
            allExperiences: conn.prepare(
                'SELECT id, source_id, branch_id, event_type, occurred_at, real_time, visibility, target_status, '
                + 'changes_state_of, supersedes, source, evidence_version, invalidated, payload_json FROM experiences ORDER BY rowid ASC',
            ),
            allCommits: conn.prepare('SELECT evidence_version, source FROM commits ORDER BY evidence_version ASC'),
            insertBranch: conn.prepare('INSERT INTO branches (branch_id, parent_branch_id, forked_at, retired, synced_revision_id) VALUES (?, ?, ?, ?, ?)'),
            updateBranchRevision: conn.prepare('UPDATE branches SET synced_revision_id = ? WHERE branch_id = ?'),
            retireBranch: conn.prepare('UPDATE branches SET retired = 1, synced_revision_id = NULL WHERE branch_id = ?'),
            insertExperience: conn.prepare(
                'INSERT INTO experiences (id, source_id, branch_id, event_type, occurred_at, real_time, visibility, '
                + 'target_status, changes_state_of, supersedes, source, evidence_version, invalidated, payload_json) '
                + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            ),
            invalidateExperience: conn.prepare('UPDATE experiences SET invalidated = 1 WHERE id = ?'),
            insertCommit: conn.prepare('INSERT INTO commits (source, created_at) VALUES (?, ?)'),
            insertCommitExplicit: conn.prepare('INSERT INTO commits (evidence_version, source, created_at) VALUES (?, ?, ?)'),
        };
    }

    /** @returns {Promise<DatabaseSync>} */
    async function ensureDb() {
        if (db?.isOpen && stmts) return db;
        if (opening) return opening;
        opening = openAndMigrate().finally(() => {
            opening = undefined;
        });
        return opening;
    }

    /** @returns {Promise<DatabaseSync>} */
    async function openAndMigrate() {
        const { DatabaseSync } = await loadSqliteModule(options.sqliteLoader);
        await ensureSafeDirectoryTree(root, pluginDataDir, pluginDir);
        await assertRegularOrMissing(dbPath);

        const conn = new DatabaseSync(dbPath);
        try {
            conn.exec('PRAGMA busy_timeout = 5000;');
            conn.exec('PRAGMA journal_mode = WAL;');
            conn.exec('PRAGMA synchronous = NORMAL;');
            conn.exec('PRAGMA foreign_keys = ON;');
            if (process.platform !== 'win32') await chmod(dbPath, 0o600);

            const hasMeta = Boolean(conn.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get());
            const migrated = hasMeta && Boolean(conn.prepare("SELECT 1 AS ok FROM meta WHERE key = 'migrated_from'").get());
            if (!hasMeta || !migrated) {
                const migration = await readPendingMigration(root, collectionDir, legacyDir);
                withImmediateTx(conn, () => {
                    conn.exec(ddlSql);
                    const checkMigrated = conn.prepare("SELECT 1 AS ok FROM meta WHERE key = 'migrated_from'").get();
                    if (checkMigrated) return;
                    const setMeta = conn.prepare('INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json');
                    if (migration.seed) {
                        importStateIntoDb(conn, setMeta, migration.seed, migration.config);
                    } else {
                        setMeta.run('card', JSON.stringify(createUserCard()));
                        setMeta.run('emotions', JSON.stringify(createEmotions()));
                        setMeta.run('versions', JSON.stringify(createVersions()));
                        setMeta.run('receipts', JSON.stringify([]));
                        setMeta.run('retention', JSON.stringify({ activation: {}, byBranch: {} }));
                        if (migration.config !== undefined) setMeta.run('config', JSON.stringify(migration.config));
                    }
                    setMeta.run('schema_version', JSON.stringify(schemaVersion));
                    setMeta.run('migrated_from', JSON.stringify({ source: migration.source, migratedAt: new Date().toISOString() }));
                });
            }
            stmts = prepareStatements(conn);
            db = conn;
            if (process.platform !== 'win32') {
                await chmod(dbPath, 0o600).catch(() => {});
                await chmod(dbPath + '-wal', 0o600).catch(() => {});
                await chmod(dbPath + '-shm', 0o600).catch(() => {});
            }
            return conn;
        } catch (error) {
            try { if (conn.isOpen) conn.close(); } catch { /* ignore */ }
            throw normalizeSqliteError(error);
        }
    }

    /** @returns {number} */
    function readDataVersion() {
        const row = stmts.dataVersion.get();
        return Number(row?.data_version ?? 0);
    }

    function loadSnapshot() {
        const branchRows = stmts.allBranches.all();
        const expRows = stmts.allExperiences.all();
        const commitRows = stmts.allCommits.all();
        const metaRows = stmts.allMeta.all();

        /** @type {Record<string, unknown>} */
        const meta = {};
        for (const row of metaRows) meta[String(row.key)] = JSON.parse(String(row.value_json));

        /** @type {Branch[]} */
        const branches = [];
        /** @type {Set<string>} */
        const branchIds = new Set();
        /** @type {string[]} */
        const retiredBranches = [];
        /** @type {Record<string, string>} */
        const branchRevisions = isObject(meta.unattached_branch_revisions)
            ? { .../** @type {Record<string, string>} */ (meta.unattached_branch_revisions) }
            : {};

        for (const row of branchRows) {
            const branchId = String(row.branch_id);
            const branch = Object.freeze({
                branchId,
                parentBranchId: row.parent_branch_id === null ? null : String(row.parent_branch_id),
                forkedAt: row.forked_at === null ? null : Number(row.forked_at),
            });
            branches.push(branch);
            branchIds.add(branchId);
            if (Number(row.retired) === 1) retiredBranches.push(branchId);
            if (typeof row.synced_revision_id === 'string' && row.synced_revision_id) {
                branchRevisions[branchId] = row.synced_revision_id;
            }
        }

        /** @type {Experience[]} */
        const experiences = [];
        /** @type {Map<string, Experience>} */
        const byId = new Map();
        /** @type {string[]} */
        const invalidated = [];
        for (const row of expRows) {
            const experience = reconstructExperience(row);
            experiences.push(experience);
            byId.set(experience.id, experience);
            if (Number(row.invalidated) === 1) invalidated.push(experience.id);
        }

        /** @type {CommitStamp[]} */
        const commits = commitRows.map(row => ({
            source: String(row.source),
            evidenceVersion: Number(row.evidence_version),
        }));

        const rawVersions = /** @type {MemoryState['versions']|undefined} */ (meta.versions);
        const versions = rawVersions ? {
            userCardVersion: rawVersions.userCardVersion,
            factVersions: Object.assign(Object.create(null), rawVersions.factVersions),
            experienceVersions: Object.assign(Object.create(null), rawVersions.experienceVersions),
            branchVersion: Object.assign(Object.create(null), rawVersions.branchVersion),
        } : createVersions();

        const state = freezeMemoryState({
            experiences,
            branches,
            card: /** @type {MemoryState['card']} */ (meta.card ?? createUserCard()),
            emotions: /** @type {MemoryState['emotions']} */ (meta.emotions ?? createEmotions()),
            versions,
            receipts: /** @type {string[]} */ (meta.receipts ?? []),
            retention: /** @type {MemoryState['retention']} */ (meta.retention ?? { activation: {}, byBranch: {} }),
            invalidated,
            retiredBranches,
            branchRevisions,
            evidenceVersion: commits.length,
            commits,
        });
        return { state, byId, branchIds };
    }

    function resolveCurrent() {
        const dataVersion = readDataVersion();
        if (cached && cached.localVersion === localVersion && cached.dataVersion === dataVersion) {
            return { state: cached.state, byId: cached.byId, branchIds: cached.branchIds, dataVersion };
        }
        const loaded = loadSnapshot();
        cached = { dataVersion, localVersion, ...loaded };
        return { ...loaded, dataVersion };
    }

    /** @param {MemoryState} state @param {Set<import('./ledger.js').MetaProjectionKey>} keys */
    function writeChangedMeta(state, keys) {
        for (const key of keys) {
            stmts.setMeta.run(key, JSON.stringify(state[key]));
        }
    }

    /** @param {Experience} experience @param {boolean} invalidated */
    function insertExperienceRow(experience, invalidated) {
        const payload = {
            subjects: experience.subjects,
            knownAtBySubject: experience.knownAtBySubject,
            relatedIds: experience.relatedIds,
            ...(experience.quote === undefined ? {} : { quote: experience.quote }),
            ...(experience.summary === undefined ? {} : { summary: experience.summary }),
            ...(experience.tags === undefined ? {} : { tags: experience.tags }),
        };
        stmts.insertExperience.run(
            experience.id,
            experience.sourceId,
            experience.branchId,
            experience.eventType,
            experience.occurredAt,
            experience.realTime,
            experience.visibility,
            experience.targetStatus,
            experience.changesStateOf,
            experience.supersedes,
            experience.source ?? null,
            experience.evidenceVersion ?? null,
            invalidated ? 1 : 0,
            JSON.stringify(payload),
        );
    }

    /** @returns {Record<string, string>} */
    function readUnattachedRevisions() {
        const row = stmts.getMeta.get('unattached_branch_revisions');
        return row ? JSON.parse(String(row.value_json)) : {};
    }

    /** @param {Record<string, string>} map */
    function writeUnattachedRevisions(map) {
        stmts.setMeta.run('unattached_branch_revisions', JSON.stringify(map));
    }

    return {
        /** @param {AbortSignal} [signal] @returns {Promise<MemoryState>} */
        async read(signal) {
            signal?.throwIfAborted();
            await ensureDb();
            signal?.throwIfAborted();
            return resolveCurrent().state;
        },

        /** Reads optional tuning independently of evidence publication. */
        async readConfig() {
            await ensureDb();
            const row = stmts.getMeta.get('config');
            if (row) return JSON.parse(String(row.value_json));
            return await readFallbackConfig(root, collectionDir, legacyDir);
        },

        /** Applies an already committed batch incrementally inside BEGIN IMMEDIATE.
         * @param {MemoryBatch} batch @param {AbortSignal} [signal]
         */
        async applyCommitted(batch, signal) {
            checkSignal(signal);
            const conn = await ensureDb();
            checkSignal(signal);
            /** @type {MemoryState|undefined} */
            let result;
            try {
                withImmediateTx(conn, () => {
                    const current = resolveCurrent();
                    const plan = planApplyCommitted(current, batch);
                    if (plan.status === 'stale') return;
                    if (plan.status === 'replay' || plan.status === 'noop') {
                        result = plan.state;
                        return;
                    }
                    const commitRow = stmts.insertCommit.run(plan.stamp.source, new Date().toISOString());
                    if (Number(commitRow.lastInsertRowid) !== plan.stamp.evidenceVersion) {
                        throw new Error('Commit sequence mismatch');
                    }
                    let unattached = plan.newBranches.length || plan.updatedBranchRevision ? readUnattachedRevisions() : undefined;
                    let unattachedDirty = false;
                    for (const branch of plan.newBranches) {
                        const pendingRev = unattached && Object.hasOwn(unattached, branch.branchId) ? unattached[branch.branchId] : null;
                        if (pendingRev !== null && unattached) {
                            delete unattached[branch.branchId];
                            unattachedDirty = true;
                        }
                        stmts.insertBranch.run(branch.branchId, branch.parentBranchId, branch.forkedAt, 0, pendingRev);
                    }
                    for (const id of plan.newlyInvalidatedIds) stmts.invalidateExperience.run(id);
                    for (const item of plan.newExperiences) insertExperienceRow(item.experience, item.invalidated);
                    if (plan.updatedBranchRevision) {
                        const { branchId, revisionId } = plan.updatedBranchRevision;
                        if (plan.branchIds.has(branchId)) {
                            stmts.updateBranchRevision.run(revisionId ?? null, branchId);
                        } else if (unattached) {
                            if (revisionId) unattached[branchId] = revisionId;
                            else delete unattached[branchId];
                            unattachedDirty = true;
                        }
                    }
                    if (unattachedDirty && unattached) writeUnattachedRevisions(unattached);
                    writeChangedMeta(plan.state, plan.changedMetaKeys);
                    localVersion++;
                    cached = {
                        dataVersion: readDataVersion(),
                        localVersion,
                        state: plan.state,
                        byId: plan.byId,
                        branchIds: plan.branchIds,
                    };
                    result = plan.state;
                });
                return result;
            } catch (error) {
                clearCache();
                throw normalizeSqliteError(error);
            }
        },

        /** Validates and appends proposals inside BEGIN IMMEDIATE; declined or replayed proposals perform no writes.
         * @param {unknown} proposals @param {ProposalContext} context @param {AbortSignal} [signal] @returns {Promise<ProposalResult>}
         */
        async propose(proposals, context, signal) {
            checkSignal(signal);
            const conn = await ensureDb();
            checkSignal(signal);
            /** @type {ProposalResult} */
            let outcome;
            try {
                withImmediateTx(conn, () => {
                    const current = resolveCurrent();
                    const plan = planPropose(current, proposals, context);
                    if (plan.status === 'rejected' || plan.status === 'replay') {
                        outcome = plan.outcome;
                        return;
                    }
                    const commitRow = stmts.insertCommit.run(plan.stamp.source, new Date().toISOString());
                    if (Number(commitRow.lastInsertRowid) !== plan.stamp.evidenceVersion) {
                        throw new Error('Commit sequence mismatch');
                    }
                    if (plan.newBranch) {
                        const unattached = readUnattachedRevisions();
                        const pendingRev = Object.hasOwn(unattached, plan.newBranch.branchId) ? unattached[plan.newBranch.branchId] : null;
                        if (pendingRev !== null) {
                            delete unattached[plan.newBranch.branchId];
                            writeUnattachedRevisions(unattached);
                        }
                        stmts.insertBranch.run(plan.newBranch.branchId, plan.newBranch.parentBranchId, plan.newBranch.forkedAt, 0, pendingRev);
                    }
                    for (const row of plan.newExperiences) insertExperienceRow(row, false);
                    writeChangedMeta(plan.state, plan.changedMetaKeys);
                    localVersion++;
                    cached = {
                        dataVersion: readDataVersion(),
                        localVersion,
                        state: plan.state,
                        byId: plan.byId,
                        branchIds: plan.branchIds,
                    };
                    outcome = plan.outcome;
                });
                return outcome;
            } catch (error) {
                clearCache();
                throw normalizeSqliteError(error);
            }
        },

        /** Retires deleted branches and hides dependent rows incrementally inside BEGIN IMMEDIATE.
         * @param {(branchId:string)=>boolean} matches @param {string} [source]
         */
        async hideBranches(matches, source = 'desktop') {
            const conn = await ensureDb();
            try {
                withImmediateTx(conn, () => {
                    const current = resolveCurrent();
                    const plan = planHideBranches(current, matches, source);
                    if (plan.status === 'noop') return;
                    const commitRow = stmts.insertCommit.run(plan.stamp.source, new Date().toISOString());
                    if (Number(commitRow.lastInsertRowid) !== plan.stamp.evidenceVersion) {
                        throw new Error('Commit sequence mismatch');
                    }
                    for (const branchId of plan.retiredBranchIds) stmts.retireBranch.run(branchId);
                    for (const id of plan.newlyInvalidatedIds) stmts.invalidateExperience.run(id);
                    if (plan.clearedBranchRevisionIds.length) {
                        const unattached = readUnattachedRevisions();
                        let dirty = false;
                        for (const id of plan.clearedBranchRevisionIds) {
                            if (Object.hasOwn(unattached, id)) {
                                delete unattached[id];
                                dirty = true;
                            }
                        }
                        if (dirty) writeUnattachedRevisions(unattached);
                    }
                    writeChangedMeta(plan.state, plan.changedMetaKeys);
                    localVersion++;
                    cached = {
                        dataVersion: readDataVersion(),
                        localVersion,
                        state: plan.state,
                        byId: plan.byId,
                        branchIds: plan.branchIds,
                    };
                });
            } catch (error) {
                clearCache();
                throw normalizeSqliteError(error);
            }
        },

        /** Closes the underlying DatabaseSync connection cleanly so WAL files checkpoint and locks release. */
        close() {
            opening = undefined;
            stmts = undefined;
            cached = undefined;
            if (db) {
                try { if (db.isOpen) db.close(); } finally { db = undefined; }
            }
        },
    };
}

/** Reconstructs a frozen Experience from a persisted SQLite row without re-running O(N) graph checks.
 * @param {Record<string, unknown>} row @returns {Experience}
 */
function reconstructExperience(row) {
    const extra = JSON.parse(String(row.payload_json));
    return Object.freeze({
        id: String(row.id),
        sourceId: String(row.source_id),
        subjects: Object.freeze(extra.subjects),
        visibility: /** @type {Experience['visibility']} */ (row.visibility),
        branchId: String(row.branch_id),
        ...(extra.quote === undefined ? {} : { quote: extra.quote }),
        ...(extra.summary === undefined ? {} : { summary: extra.summary }),
        occurredAt: Number(row.occurred_at),
        knownAtBySubject: Object.freeze(extra.knownAtBySubject),
        realTime: String(row.real_time),
        eventType: String(row.event_type),
        relatedIds: Object.freeze(extra.relatedIds),
        changesStateOf: row.changes_state_of === null ? null : String(row.changes_state_of),
        supersedes: row.supersedes === null ? null : String(row.supersedes),
        targetStatus: /** @type {Experience['targetStatus']} */ (row.target_status === null ? null : String(row.target_status)),
        ...(extra.tags === undefined ? {} : { tags: Object.freeze(extra.tags) }),
        ...(row.source === null || row.evidence_version === null ? {} : {
            source: String(row.source),
            evidenceVersion: Number(row.evidence_version),
        }),
    });
}

/** @param {DatabaseSync} conn @param {()=>void} fn */
function withImmediateTx(conn, fn) {
    conn.exec('BEGIN IMMEDIATE');
    try {
        fn();
        conn.exec('COMMIT');
    } catch (error) {
        try { if (conn.isOpen) conn.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
    }
}

/** @param {DatabaseSync} conn @param {StatementSync} setMeta @param {MemoryState} seed @param {unknown} config */
function importStateIntoDb(conn, setMeta, seed, config) {
    const retiredSet = new Set(seed.retiredBranches);
    const invalidatedSet = new Set(seed.invalidated);
    const branchRevisions = seed.branchRevisions ?? {};
    const insertBranch = conn.prepare('INSERT INTO branches (branch_id, parent_branch_id, forked_at, retired, synced_revision_id) VALUES (?, ?, ?, ?, ?)');
    const attached = new Set();
    for (const branch of seed.branches) {
        attached.add(branch.branchId);
        insertBranch.run(
            branch.branchId,
            branch.parentBranchId,
            branch.forkedAt,
            retiredSet.has(branch.branchId) ? 1 : 0,
            Object.hasOwn(branchRevisions, branch.branchId) ? branchRevisions[branch.branchId] : null,
        );
    }
    const unattached = Object.fromEntries(Object.entries(branchRevisions).filter(([id]) => !attached.has(id)));
    if (Object.keys(unattached).length) setMeta.run('unattached_branch_revisions', JSON.stringify(unattached));

    const now = new Date().toISOString();
    const insertCommit = conn.prepare('INSERT INTO commits (evidence_version, source, created_at) VALUES (?, ?, ?)');
    for (const stamp of seed.commits) {
        insertCommit.run(stamp.evidenceVersion, stamp.source, now);
    }

    const insertExp = conn.prepare(
        'INSERT INTO experiences (id, source_id, branch_id, event_type, occurred_at, real_time, visibility, '
        + 'target_status, changes_state_of, supersedes, source, evidence_version, invalidated, payload_json) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const exp of seed.experiences) {
        const payload = {
            subjects: exp.subjects,
            knownAtBySubject: exp.knownAtBySubject,
            relatedIds: exp.relatedIds,
            ...(exp.quote === undefined ? {} : { quote: exp.quote }),
            ...(exp.summary === undefined ? {} : { summary: exp.summary }),
            ...(exp.tags === undefined ? {} : { tags: exp.tags }),
        };
        insertExp.run(
            exp.id,
            exp.sourceId,
            exp.branchId,
            exp.eventType,
            exp.occurredAt,
            exp.realTime,
            exp.visibility,
            exp.targetStatus,
            exp.changesStateOf,
            exp.supersedes,
            exp.source ?? null,
            exp.evidenceVersion ?? null,
            invalidatedSet.has(exp.id) ? 1 : 0,
            JSON.stringify(payload),
        );
    }

    setMeta.run('card', JSON.stringify(seed.card));
    setMeta.run('emotions', JSON.stringify(seed.emotions));
    setMeta.run('versions', JSON.stringify(seed.versions));
    setMeta.run('receipts', JSON.stringify(seed.receipts));
    setMeta.run('retention', JSON.stringify(seed.retention));
    if (config !== undefined) setMeta.run('config', JSON.stringify(config));
}

/** @param {string} root @param {string} collectionDir @param {string} legacyDir */
async function readPendingMigration(root, collectionDir, legacyDir) {
    const config = await readFallbackConfig(root, collectionDir, legacyDir);
    const safeCollection = await safeSubdirectory(root, collectionDir);
    if (safeCollection) {
        const saved = await readJson(join(safeCollection, 'state.json'), collectionMaxBytes);
        if (saved !== undefined) {
            return { source: 'state.json', seed: validateStateRecord(record(saved)).state, config };
        }
    }
    const safeLegacy = await safeSubdirectory(root, legacyDir);
    if (safeLegacy) {
        const keys = ['pending', ...Object.keys(legacyFiles)];
        /** @type {Record<string, string|undefined>} */
        const entries = {};
        let foundAny = false;
        for (const key of keys) {
            const filename = key === 'pending' ? '.pending.json' : legacyFiles[/** @type {keyof typeof legacyFiles} */ (key)];
            const max = key === 'pending' ? Math.min(collectionMaxBytes, 2 * 16 * 1024 * 1024) : collectionMaxBytes;
            const text = await readUtf8(join(safeLegacy, filename), max);
            if (text !== undefined) foundAny = true;
            entries[key] = text;
        }
        if (foundAny) {
            return { source: 'legacy', seed: validateStateRecord(buildLegacyStateFromFiles(entries)).state, config };
        }
    }
    return { source: 'none', seed: undefined, config };
}

/** @param {string} root @param {string} collectionDir @param {string} legacyDir */
async function readFallbackConfig(root, collectionDir, legacyDir) {
    const safeCollection = await safeSubdirectory(root, collectionDir);
    if (safeCollection) {
        const value = await readJson(join(safeCollection, 'config.json'), configMaxBytes);
        if (value !== undefined) return value;
    }
    const safeLegacy = await safeSubdirectory(root, legacyDir);
    if (safeLegacy) {
        return parse(await readUtf8(join(safeLegacy, 'config.json'), configMaxBytes));
    }
    return undefined;
}

/** @param {string} root @param {string} pluginDataDir @param {string} pluginDir */
async function ensureSafeDirectoryTree(root, pluginDataDir, pluginDir) {
    await privateDirectory(root);
    const realRoot = await realpath(root);
    await privateDirectory(pluginDataDir);
    await privateDirectory(pluginDir);
    for (const dir of [pluginDataDir, pluginDir]) {
        const meta = await lstat(dir);
        if (!meta.isDirectory() || meta.isSymbolicLink()) throw appError('STORAGE_ERROR');
    }
    if (relative(realRoot, await realpath(pluginDir)) !== join('plugin-data', 'memory-v1')) {
        throw appError('STORAGE_ERROR');
    }
    if (process.platform !== 'win32') {
        await chmod(pluginDataDir, 0o700);
        await chmod(pluginDir, 0o700);
    }
}

/** @param {string} root @param {string} target @returns {Promise<string|undefined>} */
async function safeSubdirectory(root, target) {
    try {
        const realRoot = await realpath(root);
        const rel = relative(root, target);
        for (let cur = target; cur !== root; cur = dirname(cur)) {
            if (!cur || dirname(cur) === cur) throw appError('STORAGE_ERROR');
            const meta = await lstat(cur);
            if (!meta.isDirectory() || meta.isSymbolicLink()) throw appError('STORAGE_ERROR');
        }
        const canonical = await realpath(target);
        if (relative(realRoot, canonical) !== rel) throw appError('STORAGE_ERROR');
        return canonical;
    } catch (cause) {
        if (cause?.code === 'ENOENT') return undefined;
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {string} filePath */
async function assertRegularOrMissing(filePath) {
    try {
        const meta = await lstat(filePath);
        if (!meta.isFile() || meta.isSymbolicLink()) throw appError('STORAGE_ERROR');
    } catch (cause) {
        if (cause?.code === 'ENOENT') return;
        throw cause instanceof AppError ? cause : appError('STORAGE_ERROR', { cause });
    }
}

/** @param {unknown} error */
function normalizeSqliteError(error) {
    if (error instanceof AppError) return error;
    if (error && typeof error === 'object') {
        const err = /** @type {{code?:unknown, errcode?:unknown, message?:unknown}} */ (error);
        if (err.errcode === 5 || (err.code === 'ERR_SQLITE_ERROR' && typeof err.message === 'string' && /SQLITE_BUSY|database is locked/i.test(err.message))) {
            return appError('CHARACTER_BUSY', { cause: error });
        }
    }
    return error;
}

/** @param {AbortSignal} [signal] */
function checkSignal(signal) {
    if (signal?.aborted) throw appError('STREAM_ABORTED');
}
