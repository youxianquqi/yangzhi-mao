// Pure memory ledger state transitions, validation, invalidation, and legacy overlay helpers.
import { isObject } from '../../src/validate.js';
import { addEmotion, createEmotions, pruneEmotions } from './emotions.js';
import { isEvidenceSource, normalizeBranch, normalizeExperience, validateBranches, validateExperienceLinks } from './evidence.js';
import { verifyProposals } from './proposal.js';
import { advanceActivation, planRetention } from './retention.js';
import { visibleExperiences } from './retrieval.js';
import { applyTendency, applyUserMessage, createUserCard, pruneUserCard } from './user-card.js';
import { bumpVersions, createVersions, versionsMatch } from './versions.js';

export const legacyFiles = Object.freeze({
    experiences: 'experiences.jsonl', branches: 'branches.json', user_card: 'user_card.json', 'pending-card': 'pending-card.json',
    emotions: 'emotions.json', versions: 'versions.json', 'task-receipts': 'task-receipts.json', retention: 'retention.json',
});

/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Branch} Branch */
/** @typedef {ReturnType<typeof createUserCard>} UserCard */
/** @typedef {ReturnType<typeof createVersions>} Versions */
/** @typedef {{activation:Record<string,import('./retention.js').Activation>, byBranch:Record<string,ReturnType<typeof planRetention>>}} Retention */
/** @typedef {{source: string, evidenceVersion: number}} CommitStamp */
/** @typedef {{experiences: Experience[], branches: Branch[], card: UserCard, emotions: ReturnType<typeof createEmotions>, versions: Versions, receipts:string[], retention:Retention, invalidated:string[], retiredBranches:string[],
 * branchRevisions?:Record<string,string>, evidenceVersion:number, commits:CommitStamp[]}} MemoryState */
/** @typedef {{branchId:string, fromIndex?:number, index?:number}} InvalidationTarget */
/** @typedef {{experiences?:unknown[], branches?:unknown[], userMessages?:{text:string,sourceId:string,prior?:UserCard}[], emotions?:Parameters<typeof addEmotion>[1][],
 * emotionConfig?:Parameters<typeof addEmotion>[2], tendencies?:{key:string,value:number,confidence:number}[], taskId?:string,
 * expected?:import('./versions.js').VersionSnapshot, retention?:{branchId:string, now:{wallClock:number,storyTurn:number},
 * reinforced:string[], options:import('./retention.js').RetentionOptions}, invalidate?:InvalidationTarget,
 * branchRevision?:{branchId:string, revisionId?:string},
 * source?:string, expectedEvidenceVersion?:number, verified?:{proposals:unknown,context:ProposalContext}}} MemoryBatch */
/** @typedef {import('./proposal.js').ProposalContext} ProposalContext */
/** @typedef {{accepted: false, reason: import('./proposal.js').ProposalRejection,evidenceVersion:number}|
 * {accepted:true, ids:string[],evidenceVersion:number,state:MemoryState}} ProposalResult */
/** @typedef {'card'|'emotions'|'versions'|'receipts'|'retention'} MetaProjectionKey */

/** Validates a full JSON state snapshot and builds frozen MemoryState + lookup maps.
 * @param {Record<string,unknown>} raw
 */
export function validateStateRecord(raw) {
    if (!Array.isArray(raw.experiences)) throw new Error('Invalid memory ledger');
    /** @type {Experience[]} */
    const experiences = [];
    /** @type {Map<string, Experience>} */
    const byId = new Map();
    for (const row of raw.experiences) {
        const experience = normalizeExperience(row);
        if (byId.has(experience.id)) throw new Error('Duplicate experience in ledger');
        validateExperienceLinks(experience, byId);
        experiences.push(experience);
        byId.set(experience.id, experience);
    }
    if (!Array.isArray(raw.branches)) throw new Error('Invalid branch ledger');
    const lineage = raw.branches.map(normalizeBranch);
    validateBranches(lineage);
    const branchIds = new Set(lineage.map(branch => branch.branchId));
    if (experiences.some(exp => !branchIds.has(exp.branchId))) throw new Error('Unknown experience branch');
    const invalidated = raw.invalidated ?? [];
    if (!Array.isArray(invalidated) || invalidated.some(id => !byId.has(id))) throw new Error('Invalid memory invalidations');
    const retiredBranches = raw.retiredBranches ?? [];
    if (!Array.isArray(retiredBranches) || retiredBranches.some(id => !branchIds.has(id))) throw new Error('Invalid retired branches');
    const branchRevisions = raw.branchRevisions === undefined ? {} : validBranchRevisions(raw.branchRevisions);
    const commits = raw.commits ?? [];
    if (!Array.isArray(commits) || commits.some((stamp, index) => !isObject(stamp) || !isEvidenceSource(stamp.source)
        || stamp.evidenceVersion !== index + 1)) throw new Error('Invalid evidence commits');
    const evidenceVersion = raw.evidenceVersion ?? 0;
    if (evidenceVersion !== commits.length || experiences.some(row => row.evidenceVersion !== undefined
        && commits[row.evidenceVersion - 1]?.source !== row.source)) throw new Error('Invalid evidence version');
    const rawVersions = /** @type {Versions|undefined} */ (raw.versions);
    const versions = rawVersions ? {
        userCardVersion: rawVersions.userCardVersion,
        factVersions: Object.assign(Object.create(null), rawVersions.factVersions),
        experienceVersions: Object.assign(Object.create(null), rawVersions.experienceVersions),
        branchVersion: Object.assign(Object.create(null), rawVersions.branchVersion),
    } : createVersions();
    const state = freezeMemoryState({
        experiences,
        branches: lineage,
        card: /** @type {UserCard} */ (raw.card ?? createUserCard()),
        emotions: /** @type {ReturnType<typeof createEmotions>} */ (raw.emotions ?? createEmotions()),
        versions,
        receipts: /** @type {string[]} */ (raw.receipts ?? []),
        retention: /** @type {Retention} */ (raw.retention ?? { activation: {}, byBranch: {} }),
        invalidated: /** @type {string[]} */ (invalidated),
        retiredBranches: /** @type {string[]} */ (retiredBranches),
        branchRevisions,
        evidenceVersion,
        commits: /** @type {CommitStamp[]} */ (commits),
    });
    return { state, byId, branchIds };
}

/** @param {MemoryState} raw @returns {MemoryState} */
export function freezeMemoryState(raw) {
    return /** @type {MemoryState} */ (/** @type {unknown} */ (Object.freeze({
        ...raw,
        experiences: Object.freeze(raw.experiences),
        branches: Object.freeze(raw.branches),
        receipts: Object.freeze(raw.receipts),
        invalidated: Object.freeze(raw.invalidated),
        retiredBranches: Object.freeze(raw.retiredBranches),
        branchRevisions: Object.freeze(raw.branchRevisions ?? {}),
        commits: Object.freeze(raw.commits),
    })));
}

/** Plans an atomic applyCommitted state transition and delta set without performing I/O.
 * @param {{state:MemoryState, byId:ReadonlyMap<string,Experience>, branchIds:ReadonlySet<string>}} current
 * @param {MemoryBatch} batch
 */
export function planApplyCommitted(current, batch) {
    const { state } = current;
    if (batch.expectedEvidenceVersion !== undefined && batch.expectedEvidenceVersion !== state.evidenceVersion) {
        return /** @type {const} */ ({ status: 'stale' });
    }
    if (batch.expected && !versionsMatch(state.versions, batch.expected)) {
        return /** @type {const} */ ({ status: 'stale' });
    }
    if (batch.taskId && state.receipts.includes(batch.taskId)) {
        return /** @type {const} */ ({ status: 'replay', state });
    }

    const byId = new Map(current.byId);
    const branchIds = new Set(current.branchIds);
    const invalidation = batch.invalidate
        ? invalidateWhere(state, row => matchesTarget(row, batch.invalidate), [batch.invalidate.branchId])
        : {
            state, changed: /** @type {string[]} */ ([]), changedFacts: /** @type {string[]} */ ([]),
            changedBranches: /** @type {string[]} */ ([]), cardChanged: false,
        };
    const base = invalidation.state;
    /** @type {Set<string>} */
    const changedBranches = new Set(invalidation.changedBranches);
    /** @type {Set<string>} */
    const changedExperiences = new Set(invalidation.changed);
    /** @type {Set<string>} */
    const changedFacts = new Set(invalidation.changedFacts);
    const branches = new Map(base.branches.map(branch => [branch.branchId, branch]));
    const retired = new Set(base.retiredBranches);
    const hidden = new Set(base.invalidated);
    /** @type {Branch[]} */
    const newBranches = [];
    for (const candidate of batch.branches ?? []) {
        const branch = normalizeBranch(candidate);
        const prior = branches.get(branch.branchId);
        if (prior && JSON.stringify(prior) !== JSON.stringify(branch)) throw new Error('Cannot change branch lineage');
        if (prior) continue;
        if (retired.has(branch.parentBranchId)) throw new Error('Cannot fork a retired branch');
        branches.set(branch.branchId, branch);
        branchIds.add(branch.branchId);
        changedBranches.add(branch.branchId);
        newBranches.push(branch);
    }
    const lineage = [...branches.values()];
    if (changedBranches.size) validateBranches(lineage);

    const stamp = nextCommit(state, batch.source ?? 'desktop');
    /** @type {{experience:Experience, invalidated:boolean}[]} */
    const newExperiences = [];
    /** @param {unknown} candidate */
    function append(candidate) {
        const experience = normalizeExperience(candidate);
        const prior = byId.get(experience.id);
        if (prior && !sameExperience(prior, experience)) throw new Error('Cannot overwrite immutable experience');
        if (prior) return;
        if (!branchIds.has(experience.branchId)) throw new Error('Unknown experience branch');
        validateExperienceLinks(experience, byId);
        const stamped = normalizeExperience({ ...experience, ...stamp });
        byId.set(experience.id, stamped);
        const rowInvalidated = retired.has(experience.branchId) || dependsOn(experience, hidden);
        if (rowInvalidated) hidden.add(experience.id);
        newExperiences.push({ experience: stamped, invalidated: rowInvalidated });
        changedExperiences.add(experience.id);
        for (const id of [experience.changesStateOf, experience.supersedes, ...experience.relatedIds]) {
            if (id) changedExperiences.add(id);
        }
    }
    for (const candidate of batch.experiences ?? []) append(candidate);
    if (batch.verified?.context.source === stamp.source && changedExperiences.has(batch.verified.context.anchorId)) {
        const { proposals, context } = batch.verified;
        const view = { ...base, branches: lineage, experiences: [...byId.values()], invalidated: [...hidden] };
        const verified = verifyProposals(proposals, view, context);
        if (verified.accepted && !verified.replay) for (const row of verified.experiences) append(row);
    }

    let card = base.card;
    for (const { text: original, sourceId, prior } of batch.userMessages ?? []) {
        const result = applyUserMessage(card, original, sourceId, prior);
        card = result.card;
        for (const field of result.changedFields) changedFacts.add(field);
    }
    for (const { key, value, confidence } of batch.tendencies ?? []) card = applyTendency(card, key, value, confidence);
    let emotions = base.emotions;
    for (const emotion of batch.emotions ?? []) emotions = addEmotion(emotions, emotion, batch.emotionConfig);

    const versions = bumpVersions(base.versions, {
        userCard: card !== base.card || invalidation.cardChanged,
        facts: [...changedFacts], experiences: [...changedExperiences], branches: [...changedBranches],
    });
    const receipts = batch.taskId ? [...base.receipts, batch.taskId] : base.receipts;
    let retention = base.retention;
    const experiences = [...byId.values()];
    const invalidated = [...hidden];
    if (batch.retention) {
        const { branchId, now, reinforced, options } = batch.retention;
        const activation = { ...retention.activation };
        const rows = visibleExperiences(activeExperiences({ experiences, invalidated }), lineage, { branchId, time: now.storyTurn, subject: 'cat' });
        const visible = new Set(rows.map(row => row.id));
        for (const id of new Set(reinforced)) {
            if (visible.has(id)) activation[id] = advanceActivation(activation[id], { origin: 'user', now, boost: 1 }, options);
        }
        retention = { activation, byBranch: { ...retention.byBranch, [branchId]: planRetention(rows, activation, options, now) } };
    }
    let branchRevisions = base.branchRevisions ?? {};
    /** @type {{branchId:string, revisionId?:string}|undefined} */
    let updatedBranchRevision;
    if (batch.branchRevision) {
        const { branchId, revisionId } = batch.branchRevision;
        if (revisionId) {
            if (branchRevisions[branchId] !== revisionId) {
                branchRevisions = { ...branchRevisions, [branchId]: revisionId };
                updatedBranchRevision = { branchId, revisionId };
            }
        } else if (Object.hasOwn(branchRevisions, branchId)) {
            const { [branchId]: _cleared, ...rest } = branchRevisions;
            branchRevisions = rest;
            updatedBranchRevision = { branchId };
        }
    }

    const changed = Boolean(changedBranches.size || changedExperiences.size || card !== state.card || emotions !== state.emotions
        || receipts !== state.receipts || retention !== state.retention || branchRevisions !== base.branchRevisions);
    if (!changed) return /** @type {const} */ ({ status: 'noop', state });

    /** @type {Set<MetaProjectionKey>} */
    const changedMetaKeys = new Set(['versions']);
    if (card !== state.card) changedMetaKeys.add('card');
    if (emotions !== state.emotions) changedMetaKeys.add('emotions');
    if (receipts !== state.receipts) changedMetaKeys.add('receipts');
    if (retention !== state.retention) changedMetaKeys.add('retention');

    const result = freezeMemoryState(withCommit({
        ...base, experiences, branches: lineage, card, emotions, versions, receipts, retention, invalidated, branchRevisions,
    }, stamp));
    return /** @type {const} */ ({
        status: 'commit',
        state: result,
        byId,
        branchIds,
        stamp,
        newBranches,
        newExperiences,
        newlyInvalidatedIds: invalidation.changed,
        updatedBranchRevision,
        changedMetaKeys,
    });
}

/** Plans an atomic proposal verification and append transition without performing I/O.
 * @param {{state:MemoryState, byId:ReadonlyMap<string,Experience>, branchIds:ReadonlySet<string>}} current
 * @param {unknown} proposals @param {ProposalContext} context
 */
export function planPropose(current, proposals, context) {
    const { state } = current;
    const result = verifyProposals(proposals, state, context);
    if (result.accepted === false) {
        return /** @type {const} */ ({
            status: 'rejected',
            outcome: /** @type {ProposalResult} */ ({ accepted: false, reason: result.reason, evidenceVersion: state.evidenceVersion }),
        });
    }
    if (result.replay) {
        return /** @type {const} */ ({
            status: 'replay',
            outcome: /** @type {ProposalResult} */ ({ accepted: true, ids: result.ids, evidenceVersion: state.evidenceVersion, state }),
        });
    }
    const byId = new Map(current.byId);
    const branchIds = new Set(current.branchIds);
    const stamp = nextCommit(state, context.source);
    const branches = result.branch ? [...state.branches, result.branch] : state.branches;
    if (result.branch) {
        validateBranches(branches);
        branchIds.add(result.branch.branchId);
    }
    const changedIds = new Set();
    /** @type {Experience[]} */
    const newExperiences = [];
    for (const row of result.experiences) {
        validateExperienceLinks(row, byId);
        const stamped = normalizeExperience({ ...row, ...stamp });
        byId.set(row.id, stamped);
        newExperiences.push(stamped);
        for (const id of [row.id, row.supersedes, row.changesStateOf, ...row.relatedIds]) {
            if (id !== null) changedIds.add(id);
        }
    }
    const versions = bumpVersions(state.versions, { experiences: [...changedIds], branches: [context.branchId] });
    let retention = state.retention;
    /** @type {Set<MetaProjectionKey>} */
    const changedMetaKeys = new Set(['versions']);
    if (Object.hasOwn(retention.byBranch, context.branchId)) {
        const { [context.branchId]: _invalidated, ...byBranch } = retention.byBranch;
        retention = { ...retention, byBranch };
        changedMetaKeys.add('retention');
    }
    const next = freezeMemoryState(withCommit({ ...state, branches, versions, retention, experiences: [...byId.values()] }, stamp));
    return /** @type {const} */ ({
        status: 'commit',
        state: next,
        outcome: /** @type {ProposalResult} */ ({ accepted: true, ids: result.ids, evidenceVersion: next.evidenceVersion, state: next }),
        byId,
        branchIds,
        stamp,
        newBranch: result.branch,
        newExperiences,
        changedMetaKeys,
    });
}

/** Plans retiring matching branches and hiding dependent rows without performing I/O.
 * @param {{state:MemoryState, byId:ReadonlyMap<string,Experience>, branchIds:ReadonlySet<string>}} current
 * @param {(branchId:string)=>boolean} matches @param {string} [source]
 */
export function planHideBranches(current, matches, source = 'desktop') {
    const { state } = current;
    const retired = new Set(state.retiredBranches);
    const branches = state.branches.map(branch => branch.branchId).filter(id => !retired.has(id) && matches(id));
    if (!branches.length) return /** @type {const} */ ({ status: 'noop' });
    const affected = new Set(branches);
    const { state: next, changed, changedFacts, changedBranches, cardChanged } = invalidateWhere(
        state, row => affected.has(row.branchId), branches,
    );
    const clearedBranchRevisionIds = Object.keys(state.branchRevisions ?? {}).filter(id => affected.has(id));
    const branchRevisions = Object.fromEntries(
        Object.entries(state.branchRevisions ?? {}).filter(([id]) => !affected.has(id)),
    );
    const stamp = nextCommit(state, source);
    /** @type {Set<MetaProjectionKey>} */
    const changedMetaKeys = new Set(['versions']);
    if (next.card !== state.card) changedMetaKeys.add('card');
    if (next.emotions !== state.emotions) changedMetaKeys.add('emotions');
    if (next.retention !== state.retention) changedMetaKeys.add('retention');

    const result = freezeMemoryState(withCommit({
        ...next,
        retiredBranches: [...retired, ...branches],
        branchRevisions,
        versions: bumpVersions(state.versions, {
            branches: [...new Set([...branches, ...changedBranches])],
            experiences: changed,
            userCard: cardChanged,
            facts: changedFacts,
        }),
    }, stamp));
    return /** @type {const} */ ({
        status: 'commit',
        state: result,
        byId: current.byId,
        branchIds: current.branchIds,
        stamp,
        retiredBranchIds: branches,
        newlyInvalidatedIds: changed,
        clearedBranchRevisionIds,
        changedMetaKeys,
    });
}

/** @param {MemoryState} state @param {string} source @returns {CommitStamp} */
export function nextCommit(state, source) {
    if (!isEvidenceSource(source)) throw new Error('Invalid evidence source');
    return { source, evidenceVersion: state.evidenceVersion + 1 };
}

/** @param {MemoryState} state @param {CommitStamp} stamp @returns {MemoryState} */
export function withCommit(state, stamp) {
    return { ...state, evidenceVersion: stamp.evidenceVersion, commits: [...state.commits, stamp] };
}

/** Caller metadata is never authoritative on replay. @param {Experience} first @param {Experience} second */
export function sameExperience(first, second) {
    const { source: _source, evidenceVersion: _version, ...before } = first;
    const { source: _nextSource, evidenceVersion: _nextVersion, ...after } = second;
    return JSON.stringify(before) === JSON.stringify(after);
}

/** @param {Pick<MemoryState,'experiences'|'invalidated'>} state */
export function activeExperiences(state) {
    const hidden = new Set(state.invalidated);
    return state.experiences.filter(row => !hidden.has(row.id));
}

/** @param {Experience} row @returns {number|undefined} */
export function messageIndexOf(row) {
    const tag = row.tags?.find(entry => entry.startsWith('message-index:'));
    if (!tag) return undefined;
    const value = Number(tag.slice('message-index:'.length));
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** @param {Experience} row @param {ReadonlySet<string>} hidden */
export function dependsOn(row, hidden) {
    return [row.sourceId, row.changesStateOf, row.supersedes, ...row.relatedIds].some(id => hidden.has(id));
}

/** @param {Experience} row @param {InvalidationTarget} target */
function matchesTarget(row, target) {
    if (row.branchId !== target.branchId) return false;
    const index = messageIndexOf(row);
    if (index === undefined) return false;
    if (target.fromIndex !== undefined && index >= target.fromIndex) return true;
    return target.index !== undefined && index === target.index;
}

/** @param {MemoryState} state @param {(row:Experience)=>boolean} match @param {string[]} targetBranches */
function invalidateWhere(state, match, targetBranches) {
    const hidden = new Set(state.invalidated);
    /** @type {Experience[]} */
    const newlyInvalidated = [];
    for (const row of state.experiences) {
        if (hidden.has(row.id) || !(match(row) || dependsOn(row, hidden))) continue;
        hidden.add(row.id);
        newlyInvalidated.push(row);
    }
    const activeSources = new Set();
    for (const row of state.experiences) {
        if (!hidden.has(row.id)) activeSources.add(row.sourceId);
    }
    /** @type {Set<string>} */
    const removedIds = new Set();
    /** @type {Set<string>} */
    const removedSources = new Set();
    /** @type {Map<string, string>} */
    const removedTexts = new Map();
    /** @type {Set<string>} */
    const changedBranches = new Set();
    for (const row of newlyInvalidated) {
        removedIds.add(row.id);
        changedBranches.add(row.branchId);
        if (!activeSources.has(row.sourceId)) {
            removedSources.add(row.sourceId);
            if (row.eventType === 'user-utterance' && typeof row.quote === 'string') {
                removedTexts.set(row.sourceId, row.quote);
            }
        }
    }
    const { card, changedFields } = pruneUserCard(state.card, removedSources, removedTexts);
    const emotions = pruneEmotions(state.emotions, removedIds, removedSources);
    let retention = state.retention;
    const activation = { ...retention.activation };
    let activationChanged = false;
    for (const id of removedIds) {
        if (Object.hasOwn(activation, id)) {
            delete activation[id];
            activationChanged = true;
        }
    }
    const byBranch = { ...retention.byBranch };
    let branchPlanChanged = false;
    for (const branchId of [...targetBranches, ...changedBranches]) {
        if (Object.hasOwn(byBranch, branchId)) {
            delete byBranch[branchId];
            branchPlanChanged = true;
        }
    }
    if (activationChanged || branchPlanChanged) retention = { activation, byBranch };
    if (newlyInvalidated.length) {
        for (const branchId of targetBranches) changedBranches.add(branchId);
    }
    const next = newlyInvalidated.length || card !== state.card || emotions !== state.emotions || retention !== state.retention
        ? { ...state, card, emotions, retention, invalidated: [...hidden] }
        : state;
    return {
        state: next,
        changed: [...removedIds],
        changedFacts: changedFields,
        changedBranches: [...changedBranches],
        cardChanged: card !== state.card,
    };
}

/** @param {Record<string, string|undefined>} entries @returns {Record<string,unknown>} */
export function buildLegacyStateFromFiles(entries) {
    const journal = parse(entries.pending);
    if (journal !== undefined) {
        const knownLegacyNames = /** @type {readonly string[]} */ (Object.values(legacyFiles));
        for (const [name, data] of Object.entries(record(journal))) {
            if (!knownLegacyNames.includes(name) || (typeof data !== 'string' && !(name === 'pending-card.json' && data === null))) {
                throw new Error('Invalid memory journal entry');
            }
        }
    }
    /** @type {Record<string,string|undefined>} */
    const resolved = {};
    for (const [key, name] of Object.entries(legacyFiles)) {
        resolved[key] = journal && Object.hasOwn(journal, name) ? journal[name] ?? undefined : entries[key];
    }
    return {
        experiences: (resolved.experiences ?? '').split('\n').filter(line => line.trim()).map(line => JSON.parse(line)),
        branches: parse(resolved.branches) ?? [],
        card: parse(resolved.user_card) ?? parse(resolved['pending-card']),
        emotions: parse(resolved.emotions),
        versions: parse(resolved.versions),
        receipts: parse(resolved['task-receipts']),
        retention: parse(resolved.retention),
        invalidated: [],
        retiredBranches: [],
    };
}

/** @param {unknown} value @returns {Record<string,string>} */
export function validBranchRevisions(value) {
    if (!isObject(value)) throw new Error('Invalid branch revisions');
    /** @type {Record<string,string>} */
    const out = {};
    for (const [key, rev] of Object.entries(value)) {
        if (typeof rev !== 'string' || !rev) throw new Error('Invalid branch revision');
        out[key] = rev;
    }
    return out;
}

/** @param {unknown} value @returns {Record<string,unknown>} */
export function record(value) {
    if (!isObject(value)) throw new Error('Invalid memory state');
    return value;
}

/** @param {string|undefined} text */
export function parse(text) { return text === undefined ? undefined : JSON.parse(text); }
