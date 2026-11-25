import { isObject } from '../../src/validate.js';

const categories = /** @type {const} */ ({
    user: ['喜悦', '安心', '期待', '失落', '焦虑', '愤怒'],
    cat: ['愉快', '亲近感', '好奇', '受惊', '委屈', '烦躁'],
});
const capacity = 5;

/** @typedef {keyof typeof categories} EmotionSubject */
/** @typedef {(typeof categories)[EmotionSubject][number]} EmotionCategory */
/** @typedef {{id:string, subject:EmotionSubject, category:EmotionCategory, intensity:number, confidence:number, relevance?:number, groups?:string[]}} EmotionRecord */
/** @typedef {{[S in EmotionSubject]: Record<(typeof categories)[S][number], EmotionRecord[]>}} Emotions */
/** @typedef {{alpha?:number, beta?:number, gamma?:number, groupWeights?:Record<string,number>}} EmotionWeights */

/** @returns {Emotions} Independent fixed categories for each subject. */
export function createEmotions() {
    return {
        user: { 喜悦: [], 安心: [], 期待: [], 失落: [], 焦虑: [], 愤怒: [] },
        cat: { 愉快: [], 亲近感: [], 好奇: [], 受惊: [], 委屈: [], 烦躁: [] },
    };
}

/** Inserts a candidate immutably; an equivalent loss evicts the oldest candidate.
 * @param {Emotions} table @param {EmotionRecord} record @param {EmotionWeights} [weights] @returns {Emotions}
 */
export function addEmotion(table, record, weights = {}) {
    const next = normalizeRecord(record);
    const { subject, category } = next;
    const bucket = /** @type {Partial<Record<EmotionCategory, EmotionRecord[]>>} */ (table[subject])[category];
    if (!Array.isArray(bucket) || bucket.length > capacity || bucket.some(item => item.id === next.id)) {
        throw new TypeError('Invalid or duplicate emotion candidate');
    }
    const { alpha = 1, beta = 1, gamma = 1, groupWeights = {} } = weights;
    if (![alpha, beta, gamma].every(nonnegative) || !isObject(groupWeights)) {
        throw new TypeError('Invalid emotion weights');
    }
    const candidates = [...bucket, next];
    if (candidates.length > capacity) {
        // Every weight is nonnegative, so one removal suffices. Only groups
        // with a single owner disappear; count them once across the bucket.
        /** @type {Map<string, {owners:number, weight:number}>} */
        const groups = new Map();
        const entries = candidates.map(item => {
            const candidate = normalizeRecord(item);
            if (candidate.subject !== subject || candidate.category !== category) throw new TypeError('Invalid emotion bucket');
            for (const group of candidate.groups) {
                const entry = groups.get(group);
                if (entry) entry.owners++;
                else {
                    const weight = Object.hasOwn(groupWeights, group) ? groupWeights[group] : 0;
                    if (!nonnegative(weight)) throw new TypeError('Invalid emotion group weight');
                    groups.set(group, { owners: 1, weight });
                }
            }
            return candidate;
        });
        let selected = 0;
        let leastLoss = Infinity;
        for (let index = 0; index < entries.length; index++) {
            const { confidence, intensity, relevance, groups: ownedGroups } = entries[index];
            let loss = confidence * (alpha * intensity + beta * relevance);
            for (const group of ownedGroups) {
                const entry = groups.get(group);
                if (entry.owners === 1) loss += gamma * entry.weight;
            }
            if (!Number.isFinite(loss)) throw new RangeError('Emotion value exceeds numeric range');
            if (loss < leastLoss) {
                leastLoss = loss;
                selected = index;
            }
        }
        candidates.splice(selected, 1);
    }
    return { ...table, [subject]: { ...table[subject], [category]: candidates } };
}

/**
 * Removes emotion records belonging to invalidated experiences or source turns.
 * @param {Emotions} table @param {ReadonlySet<string>} removedIds @param {ReadonlySet<string>} removedSources
 * @returns {Emotions}
 */
export function pruneEmotions(table, removedIds, removedSources) {
    if (!removedIds.size && !removedSources.size) return table;
    let changed = false;
    /** @param {Record<string, EmotionRecord[]>} subjectTable */
    const pruneSubject = subjectTable => {
        /** @type {Record<string, EmotionRecord[]>} */
        const buckets = {};
        for (const [category, records] of Object.entries(subjectTable)) {
            const filtered = records.filter(record => !removedIds.has(record.id) && !hasRemovedSource(record.id, removedSources));
            if (filtered.length !== records.length) changed = true;
            buckets[category] = filtered;
        }
        return buckets;
    };
    const next = /** @type {Emotions} */ ({ user: pruneSubject(table.user), cat: pruneSubject(table.cat) });
    return changed ? next : table;
}

/** @param {string} recordId @param {ReadonlySet<string>} removedSources */
function hasRemovedSource(recordId, removedSources) {
    for (const sourceId of removedSources) {
        if (recordId.startsWith(sourceId + ':emotion:')) return true;
    }
    return false;
}

/** @param {EmotionRecord} record */
function normalizeRecord(record) {
    if (!record || typeof record !== 'object') throw new TypeError('Invalid emotion record');
    const { id, subject, category, intensity, confidence, relevance = 0, groups = [] } = record;
    const allowed = /** @type {readonly string[]} */ (categories[subject]);
    if (typeof id !== 'string' || !id || !Object.hasOwn(categories, subject) || !allowed.includes(category)
        || ![intensity, confidence, relevance].every(value => nonnegative(value) && value <= 1)
        || !Array.isArray(groups) || !Array.from(groups).every(group => typeof group === 'string' && group.length > 0)) {
        throw new TypeError('Invalid emotion record');
    }
    return { ...record, relevance, groups: [...new Set(groups)] };
}

/** @param {number} value */
function nonnegative(value) {
    return Number.isFinite(value) && value >= 0;
}
