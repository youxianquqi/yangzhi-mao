import { appError } from '../../src/errors.js';
import { isObject, isUuid } from '../../src/validate.js';
import { normalizeBranch } from './evidence.js';
import { activeExperiences, messageIndexOf } from './store.js';
import { applyUserMessage } from './user-card.js';

/** @typedef {import('./store.js').MemoryState} MemoryState */
/** @typedef {import('../../src/kernel.js').PromptBuilderInput} TurnInput */
/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {Pick<Experience,'branchId'|'subjects'|'visibility'|'occurredAt'|'knownAtBySubject'|'realTime'>} Provenance */

/** Resolves the host-owned thread/provider scope; callers cannot name an unrelated branch. @param {MemoryState} state @param {Pick<TurnInput,'characterId'|'threadId'|'provider'|'options'>} turn @param {readonly Experience[]} [rows] */
export function resolveTurn(state, turn, rows = activeExperiences(state)) {
    const branchId = branchFor(turn.characterId, turn.provider, turn.threadId);
    const options = turn.options === undefined ? {} : asOptions(turn.options);
    const existing = state.branches.find(branch => branch.branchId === branchId);
    let branch = existing ?? normalizeBranch({ branchId, parentBranchId: null, forkedAt: null });
    if (options.forkFrom !== undefined || options.forkedAt !== undefined) {
        if (!isUuid(options.forkFrom)
            || !storyTime(options.forkedAt)) throw invalid('分叉需要同一角色下的父剧情线和有效剧情时点。');
        const parentBranchId = branchFor(turn.characterId, turn.provider, options.forkFrom.toLowerCase());
        const parent = state.branches.find(row => row.branchId === parentBranchId);
        if (!parent || parentBranchId === branchId || state.retiredBranches.includes(parentBranchId) || options.forkedAt < (parent.forkedAt ?? 0)
            || options.forkedAt > branchHead(rows, parent)) throw invalid('父剧情线或分叉时点不可用。');
        if (existing && (existing.parentBranchId !== parentBranchId || existing.forkedAt !== options.forkedAt)) throw invalid('已有剧情线不可重设谱系。');
        branch = normalizeBranch({ branchId, parentBranchId, forkedAt: options.forkedAt });
    }
    const head = branchHead(rows, branch);
    const time = options.viewpoint === undefined ? head + 1 : options.viewpoint;
    if (!storyTime(time)) throw invalid('视点必须是非负剧情轮次。');
    return { branch, branches: existing ? state.branches : [...state.branches, branch], time,
        historical: options.viewpoint !== undefined && time <= head };
}

/** @param {string} characterId @param {string} provider @param {string} threadId */
export function branchFor(characterId, provider, threadId) {
    return `${characterId}:${provider}:${threadId}`;
}

/** @param {readonly Experience[]} experiences @param {import('./evidence.js').Branch} branch */
function branchHead(experiences, branch) {
    return experiences.reduce((head, row) => row.branchId === branch.branchId ? Math.max(head, row.occurredAt) : head, branch.forkedAt ?? 0);
}

/** Derives the immutable evidence batch from an actually completed user/assistant pair. @param {MemoryState} state @param {ReturnType<typeof resolveTurn>} scene @param {readonly Experience[]} visible @param {Pick<TurnInput,'revisionId'|'position'|'message'>} turn @param {string} reply @param {string} realTime */
export function turnBatch(state, scene, visible, turn, reply, realTime) {
    const userId = turn.revisionId + ':user';
    const assistantId = turn.revisionId + ':cat';
    /** @type {import('./evidence.js').Subject[]} */
    const subjects = ['user', 'cat'];
    /** @type {Provenance} */
    const base = { branchId: scene.branch.branchId, subjects, visibility: 'shared', occurredAt: scene.time,
        knownAtBySubject: { user: scene.time, cat: scene.time }, realTime };
    const tag = 'message-index:' + turn.position;
    /** @type {unknown[]} */
    const experiences = [
        { ...base, id: userId, sourceId: userId, quote: turn.message, eventType: 'user-utterance', tags: [tag] },
        { ...base, id: assistantId, sourceId: assistantId, quote: reply, eventType: 'assistant-utterance', tags: ['message-index:' + (turn.position + 1)] },
    ];
    const literal = literalUserBatch(state.card, visible, turn.message, userId, base, tag);
    return { branches: [scene.branch], experiences: [...experiences, ...literal.experiences], userMessages: literal.userMessages };
}

/** Projects explicit user facts against the visible timeline, never against the globally last-written value.
 * @param {MemoryState['card']} card @param {readonly Experience[]} visible @param {string} text @param {string} sourceId
 * @param {Provenance} base @param {string} tag
 */
export function literalUserBatch(card, visible, text, sourceId, base, tag) {
    const prior = scopedCard(card, visible);
    const projected = applyUserMessage(prior, text, sourceId);
    /** @type {unknown[]} */
    const experiences = [];
    for (const [i, field] of projected.changedFields.entries()) {
        // A fact's source must be visible on this branch; do not join a conflicting sibling history.
        const previous = visible.reduce((latest, row) => row.tags?.includes(field)
            && ['fact', 'correction', 'boundary'].includes(row.eventType)
            && (!latest || compareChronology(latest, row) <= 0) ? row : latest, /** @type {Experience|undefined} */ (undefined));
        const observation = projected.card.facts[field].history.at(-1);
        if (!observation) continue;
        experiences.push({ ...base, id: `${sourceId}:fact:${i}`, sourceId,
            quote: observation.sentence, eventType: previous ? 'correction' : field.startsWith('boundary:') ? 'boundary' : 'fact',
            tags: [field, tag], ...(previous ? { supersedes: previous.id } : {}), relatedIds: [sourceId] });
    }
    return { experiences, userMessages: [{ text, sourceId, prior }] };
}

/** Returns only factual observations with a visible provenance, never current unscoped facts or impressions. @param {MemoryState['card']} card @param {readonly Experience[]} visible */
export function scopedCard(card, visible) {
    /** @type {Map<string,Experience>} */
    const sources = new Map();
    for (const row of visible) if (row.id === row.sourceId || !sources.has(row.sourceId)) sources.set(row.sourceId, row);
    /** @type {MemoryState['card']['facts']} */
    const facts = {};
    for (const [key, fact] of Object.entries(card.facts)) {
        // The immutable ledger appends edits at commit time, not at their original story position.
        const history = fact.history.filter(item => sources.has(item.sourceId))
            .sort((a, b) => compareChronology(sources.get(a.sourceId), sources.get(b.sourceId)));
        const current = history.at(-1);
        if (current) facts[key] = { value: current.value, history };
    }
    return { ...card, facts, impressions: {} };
}

/** Order observations by story chronology, not by their ledger append order. @param {Experience} a @param {Experience} b */
export function compareChronology(a, b) {
    const time = a.occurredAt - b.occurredAt;
    if (time) return time;
    if (a.branchId !== b.branchId) return a.branchId < b.branchId ? -1 : 1;
    return (messageIndexOf(a) ?? Number.MAX_SAFE_INTEGER) - (messageIndexOf(b) ?? Number.MAX_SAFE_INTEGER);
}

/** @param {unknown} value @returns {value is number} */
function storyTime(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }

/** @param {unknown} value @returns {Record<string,unknown>} */
function asOptions(value) {
    if (!isObject(value) || Object.keys(value).some(key => !['viewpoint', 'forkFrom', 'forkedAt', 'depth'].includes(key))
        || (value.depth !== undefined && value.depth !== 'quick' && value.depth !== 'deep')) {
        throw invalid('记忆选项只接受 viewpoint、forkFrom、forkedAt 和 quick/deep depth。');
    }
    return value;
}

/** @param {string} message */
function invalid(message) { return appError('INVALID_INPUT', { message }); }
