/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {{wallClock:number,storyTurn:number}} ActivationClock */
/** @typedef {{value:number,at:ActivationClock}} Activation */
/** @typedef {'user'|'search'|'summary'|'diary'|'system'} ActivationOrigin */
/** @typedef {{clock?:'wall_clock'|'story_turns',halfLife?:number}} DecayOptions */
/** @typedef {DecayOptions & {weights?:{activation?:number,links?:number,uniqueness?:number},downgradeBelow?:number}} RetentionOptions */
/** @typedef {{preferred:'full'|'summary',score:number,protectedBy:string[]}} RetentionEntry */
/** @typedef {{representativeId:string,ids:string[],sourceIds:string[]}} PatternGroup */

const commitments = new Set(['commitment', 'promise', 'agreement']);
const corrections = new Set(['correction', 'cancellation', 'cancel', 'cancelled', 'retraction']);
const defaultWeights = Object.freeze({ activation: 0.55, links: 0.25, uniqueness: 0.2 });

/** Reads exponential decay without updating the checkpoint. The half-life uses milliseconds or story turns.
 * @param {Activation|undefined} previous @param {ActivationClock} now @param {DecayOptions} [options]
 */
export function activationAt(previous, now, { clock = 'wall_clock', halfLife = clock === 'wall_clock' ? 7 * 86_400_000 : 20 } = {}) {
    const coordinate = clock === 'wall_clock' ? 'wallClock' : clock === 'story_turns' ? 'storyTurn' : undefined;
    if (!coordinate || !Number.isFinite(halfLife) || halfLife <= 0) throw new TypeError('Invalid memory decay');
    assertClock(now);
    if (previous === undefined) return 0;
    assertClock(previous.at);
    if (!nonnegative(previous.value)) throw new TypeError('Invalid memory activation');
    const delta = Math.max(0, now[coordinate] - previous.at[coordinate]);
    return 2 ** (-delta / halfLife) * previous.value;
}

/**
 * Advances the checkpoint; only a user's action contributes new activation. Both timestamps are monotone.
 * @param {Activation|undefined} previous @param {{origin:ActivationOrigin,now:ActivationClock,boost?:number}} event
 * @param {DecayOptions} [options] @returns {Activation}
 */
export function advanceActivation(previous, { origin, now, boost = 0 }, options) {
    if (!['user', 'search', 'summary', 'diary', 'system'].includes(origin) || (origin === 'user' && !nonnegative(boost))) {
        throw new TypeError('Invalid memory activation origin');
    }
    const value = activationAt(previous, now, options) + (origin === 'user' ? boost : 0);
    if (!Number.isFinite(value)) throw new TypeError('Invalid memory activation value');
    return { value, at: { wallClock: Math.max(now.wallClock, previous?.at.wallClock ?? 0),
        storyTurn: Math.max(now.storyTurn, previous?.at.storyTurn ?? 0) } };
}

/**
 * Plans soft representations for an already scoped evidence set. Scores approximate local replacement loss;
 * this never rewrites the ledger, grants visibility, or supplies proof that an unmet dependency can be omitted.
 * @param {readonly Experience[]} experiences @param {Readonly<Record<string,Activation>>} activations
 * @param {RetentionOptions|undefined} options @param {ActivationClock} now
 * @returns {{entries:Record<string,RetentionEntry>,groups:PatternGroup[]}}
 */
export function planRetention(experiences, activations, options, now) {
    const { downgradeBelow = 0.3, weights = {}, ...decay } = options ?? {};
    const { activation = defaultWeights.activation, links = defaultWeights.links, uniqueness = defaultWeights.uniqueness } = weights;
    const totalWeight = activation + links + uniqueness;
    if (![activation, links, uniqueness, totalWeight, downgradeBelow].every(nonnegative) || downgradeBelow > 1) {
        throw new TypeError('Invalid memory retention settings');
    }
    activationAt(undefined, now, decay);
    const byId = new Map(experiences.map(record => [record.id, record]));
    if (byId.size !== experiences.length) throw new TypeError('Duplicate memory retention record');
    /** @type {Map<string, Experience[]>} */
    const patterns = new Map();
    /** @type {Map<string,string[]>} */
    const dependencies = new Map();
    const incoming = new Map();
    for (const record of experiences) {
        const key = patternKey(record);
        if (!patterns.has(key)) patterns.set(key, []);
        patterns.get(key).push(record);
        const ids = [...new Set([record.sourceId, record.changesStateOf, record.supersedes, ...record.relatedIds])]
            .filter(id => id !== null && id !== record.id && byId.has(id));
        dependencies.set(record.id, ids);
        for (const id of ids) incoming.set(id, (incoming.get(id) ?? 0) + 1);
    }

    /** @type {Record<string,RetentionEntry>} */
    const entries = Object.create(null);
    for (const family of patterns.values()) {
        for (const record of family) {
            const protectedBy = protection(record, family);
            const value = activationAt(Object.hasOwn(activations, record.id) ? activations[record.id] : undefined, now, decay);
            const linked = Math.min(1, (dependencies.get(record.id).length + (incoming.get(record.id) ?? 0)) / 3);
            const score = totalWeight === 0 ? 0
                : activation / totalWeight * (value / (1 + value)) + links / totalWeight * linked + uniqueness / totalWeight / family.length;
            entries[record.id] = { preferred: 'full', score, protectedBy };
        }
    }
    // Protect provenance and every in-scope dependency of a protected record, even if it is routine by itself.
    const pending = experiences.filter(row => entries[row.id].protectedBy.length).map(row => row.id);
    const visited = new Set();
    while (pending.length) {
        const id = pending.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        for (const dependency of dependencies.get(id)) {
            if (!entries[dependency].protectedBy.includes('linked-source')) entries[dependency].protectedBy.push('linked-source');
            pending.push(dependency);
        }
    }

    /** @type {PatternGroup[]} */
    const groups = [];
    for (const family of patterns.values()) {
        // Retain at least one full representation and never mark an earlier eligible row as redundant to a later one.
        const sorted = [...family].sort(compareRecord);
        const representative = sorted[0];
        if (sorted.length > 1) groups.push({ representativeId: representative.id,
            ids: sorted.map(row => row.id), sourceIds: [...new Set(sorted.map(row => row.sourceId))] });
        for (const record of sorted) {
            const entry = entries[record.id];
            const substitute = sorted.length > 1 && record.id !== representative.id && covers(representative, record);
            const maySummarize = sorted.length === 1 ? Boolean(record.summary && record.quote) : substitute;
            if (maySummarize && !entry.protectedBy.length && entry.score < downgradeBelow) entry.preferred = 'summary';
        }
    }
    return { entries, groups };
}

/** @param {Experience} record @param {Experience[]} family */
function protection(record, family) {
    const reason = [];
    const type = record.eventType.toLowerCase();
    // A commitment closed on one branch can still be open at another viewpoint. Never downgrade its original.
    if (commitments.has(type)) reason.push('commitment');
    if (type === 'boundary' || record.tags?.some(tag => tag.startsWith('boundary:'))) reason.push('boundary');
    if (corrections.has(type) || record.supersedes !== null || record.changesStateOf !== null
        || record.targetStatus === 'cancelled' || record.targetStatus === 'superseded') reason.push('state-change');
    if (type === 'state-summary' && (record.sourceId !== record.id || record.relatedIds.length)) reason.push('state-summary');
    const fact = type === 'fact' || record.tags?.some(tag => tag === 'name' || tag.startsWith('fact:') || tag.startsWith('preference:'));
    if (fact && !family.some(other => compareRecord(other, record) < 0 && covers(other, record))) reason.push('only-fact-source');
    return reason;
}

/** @param {Experience} record */
function patternKey(record) {
    // Only exact content in the same branch/audience and with the same dependencies is considered interchangeable.
    return JSON.stringify([record.branchId, record.visibility, [...record.subjects].sort(), record.eventType,
        record.quote, record.summary, Object.keys(record.knownAtBySubject).sort(),
        record.changesStateOf, record.supersedes, record.targetStatus, [...record.relatedIds].sort(),
        (record.tags ?? []).filter(tag => !tag.startsWith('message-index:')).sort()]);
}

/** @param {Experience} alternative @param {Experience} record */
function covers(alternative, record) {
    return alternative.occurredAt <= record.occurredAt && /** @type {const} */ (['user', 'cat']).every(subject => {
        const knownAt = record.knownAtBySubject[subject];
        const alternativeKnownAt = alternative.knownAtBySubject[subject];
        return knownAt === undefined || (alternativeKnownAt !== undefined && alternativeKnownAt <= knownAt);
    });
}

/** @param {Experience} a @param {Experience} b */
function compareRecord(a, b) {
    return a.occurredAt - b.occurredAt || a.realTime.localeCompare(b.realTime) || a.id.localeCompare(b.id);
}

/** @param {ActivationClock} clock */
function assertClock(clock) {
    if (!Number.isSafeInteger(clock?.wallClock) || clock.wallClock < 0 || !Number.isSafeInteger(clock?.storyTurn) || clock.storyTurn < 0) {
        throw new TypeError('Invalid memory activation clock');
    }
}

/** @param {unknown} value @returns {value is number} */
function nonnegative(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0; }
