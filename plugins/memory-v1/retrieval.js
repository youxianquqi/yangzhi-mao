// Resolve viewpoint and explicit evidence links before inspecting text for relevance.
import { isObject as object } from '../../src/validate.js';

/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Branch} Branch */
/** @typedef {import('./evidence.js').Subject} Subject */
/** @typedef {import('./evidence.js').TargetStatus} TargetStatus */
/** @typedef {{branchId:string,time:number,subject:Subject}} Viewpoint */
/** @typedef {{status:TargetStatus|'conflict'|'unknown',sourceIds:string[]}} RecordState */
/** @typedef {{id:string,time:number,text:string}} EvidenceLine */
/** @typedef {{id:string,records:Experience[],state?:RecordState,states:ReadonlyMap<string,RecordState>,summary:string,full:string,lines:EvidenceLine[],correctionGain:number,complete:boolean}} EvidenceGroup */
/** @typedef {'status'|'fact'|'general'} DecisionKind */
/** @typedef {{id:string,label:string,kind:DecisionKind,terms:string[],experienceId?:string,requireRaw?:boolean}} Decision */
/** @typedef {Decision & {certainty:'confirmed'|'negative'|'conflict'|'unknown',groupIds:string[],summarySafe:boolean,summaryGroupIds:string[],state?:RecordState['status']}} RetrievedDecision */

const commitments = new Set(['commitment', 'promise', 'agreement']);
const statusWords = /承诺|答应|约定|取消|更正|兑现|履行|有效|还会|仍会|始终|\b(?:promis(?:e|ed|es)|commitment|agreement|cancel(?:led|ed)?|fulfill(?:ed)?|corrected|valid|status)\b/iu;
const factWords = /称呼|边界|偏好|喜不喜欢|名字|\b(?:name|prefer(?:ence)?|boundary|fact)\b/iu;
const querySyntax = /承诺|答应|约定|取消|更正|兑现|履行|有效|还会|仍会|现在|以前|还|是否|是不是|什么|那个|这个|过吗|了吗|了么|呢|吗|么|的|\b(?:promis(?:e|ed|es)|commitment|agreement|cancel(?:led|ed)?|fulfill(?:ed)?|corrected|valid|status|my|your|the|is|has|still|what|about|it|a|was|did|you|we)\b/giu;
const safeId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}(?![\s\S])/;

/** Return only records known and already occurred at the applicable subject and ancestor cutoff.
 * @param {readonly Experience[]} experiences @param {readonly Branch[]} branches @param {Viewpoint} viewpoint
 * @returns {Experience[]}
 */
export function visibleExperiences(experiences, branches, { branchId, time, subject }) {
    if ((subject !== 'user' && subject !== 'cat') || !Number.isSafeInteger(time) || time < 0) return [];
    const byId = new Map(branches.map(branch => [branch.branchId, branch]));
    if (byId.size !== branches.length) return [];
    /** @type {Map<string, {from:number,to:number}>} */
    const limits = new Map();
    let cutoff = time;
    /** @type {string|null} */
    let cursor = branchId;
    while (cursor !== null) {
        const branch = byId.get(cursor);
        if (!branch || limits.has(cursor)) return [];
        if (branch.parentBranchId !== null) {
            if (!Number.isSafeInteger(branch.forkedAt) || branch.forkedAt === null || branch.forkedAt < 0) return [];
            limits.set(cursor, { from: branch.forkedAt, to: cutoff });
            cutoff = Math.min(cutoff, branch.forkedAt);
        } else limits.set(cursor, { from: 0, to: cutoff });
        cursor = branch.parentBranchId;
    }

    return experiences.filter(exp => {
        const limit = limits.get(exp.branchId);
        const known = exp.knownAtBySubject[subject];
        return limit !== undefined && (exp.visibility === 'shared' || exp.visibility === subject)
            && Number.isSafeInteger(known) && known >= limit.from && known <= limit.to && exp.occurredAt <= limit.to;
    });
}

/** Connected components contain both sides of every visible dependency, including later corrections.
 * Unresolved links suppress dependent text and prevent status claims in an incomplete component.
 * @param {readonly Experience[]} visible @returns {EvidenceGroup[]}
 */
export function buildGroups(visible) {
    const byId = new Map(visible.map(exp => [exp.id, exp]));
    /** @type {Map<string, Set<string>>} */
    const neighbors = new Map(visible.map(exp => [exp.id, new Set()]));
    /** @type {Map<string, string[]>} */
    const dependents = new Map(visible.map(exp => [exp.id, []]));
    const incomplete = new Set();
    /** @type {string[]} */
    const blocked = [];
    for (const exp of visible) {
        for (const id of links(exp)) {
            if (!byId.has(id)) {
                if (!incomplete.has(exp.id)) blocked.push(exp.id);
                incomplete.add(exp.id);
                continue;
            }
            neighbors.get(exp.id).add(id);
            neighbors.get(id).add(exp.id);
            dependents.get(id).push(exp.id);
        }
    }
    for (let i = 0; i < blocked.length; i++) {
        for (const id of dependents.get(blocked[i])) {
            if (incomplete.has(id)) continue;
            incomplete.add(id);
            blocked.push(id);
        }
    }

    const seen = new Set();
    /** @type {EvidenceGroup[]} */
    const groups = [];
    for (const { id } of visible) {
        if (seen.has(id)) continue;
        const members = [id];
        seen.add(id);
        for (let i = 0; i < members.length; i++) {
            for (const other of neighbors.get(members[i])) {
                if (seen.has(other)) continue;
                seen.add(other);
                members.push(other);
            }
        }
        const records = members.filter(key => !incomplete.has(key)).map(key => byId.get(key)).sort(compareRecords);
        if (records.length === 0) continue;
        const complete = records.length === members.length;
        const states = complete ? resolveStates(records) : new Map(records.map(record => [record.id, unknownState()]));
        const cited = new Set();
        const summaryLines = records.flatMap(record => {
            const state = states.get(record.id);
            if (!isStatusTarget(record, states) || state.status === 'unknown') return [];
            for (const source of state.sourceIds) cited.add(source);
            return [record.id + '：' + stateText(state.status) + '（来源：' + state.sourceIds.join('、') + '）'];
        });
        if (summaryLines.length) {
            const other = [...new Set(records.map(record => record.sourceId))].filter(id => !cited.has(id));
            if (other.length) summaryLines.push('已核对关联来源：' + other.join('、'));
        }
        const summary = summaryLines.join('\n');
        const lines = records.map(record => {
            const quote = record.quote === undefined ? '（无可核对原话，不引用未经逐条核验的摘要）' : '原话 ' + JSON.stringify(record.quote);
            return { id: record.id, time: record.occurredAt,
                text: '剧情时点 ' + record.occurredAt + ' [' + record.id + '；来源 ' + record.sourceId + '] ' + quote };
        });
        if (summary) lines.push({ id: records.at(-1).id + ':视点状态', time: records.at(-1).occurredAt, text: '视点状态：\n' + summary });
        const full = lines.map(line => line.text).join('\n');
        const correctionGain = records.filter(record => record.supersedes !== null
            || (record.changesStateOf !== null && record.targetStatus === 'cancelled')).length;
        groups.push({ id: records[0].id, records, state: states.get(records[0].id), states, summary, full, lines, correctionGain, complete });
    }
    return groups.sort((a, b) => compareRecords(a.records[0], b.records[0]));
}

/** Prefer a complete validated task description; otherwise classify without a model call.
 * @param {string} query @param {unknown} [metadata] @returns {Decision[]}
 */
export function findDecisions(query, metadata) {
    const supplied = metadataDecisions(metadata);
    if (supplied.length) return supplied;
    const kind = statusWords.test(query) ? 'status' : factWords.test(query) ? 'fact' : 'general';
    return [{ id: 'query', label: query.trim().slice(0, 160) || '当前问题', kind, terms: topicTerms(query) }];
}

/** Exact target IDs permit a structured summary; natural queries additionally need corroborating original text.
 * @param {string} query @param {readonly Experience[]} visible @param {readonly EvidenceGroup[]} groups
 * @param {unknown} [metadata] @returns {RetrievedDecision[]}
 */
export function retrieveDecisions(query, visible, groups, metadata) {
    const byId = new Map(visible.map(record => [record.id, record]));
    return findDecisions(query, metadata).map(decision => {
        /** @type {RetrievedDecision} */
        const unknown = { ...decision, certainty: 'unknown', groupIds: [], summarySafe: false, summaryGroupIds: [] };
        if (decision.kind !== 'status') {
            // A semantic candidate establishes only which closure is relevant, not what it proves.
            const candidate = decision.experienceId;
            const group = candidate && byId.has(candidate) && groups.find(item => item.complete && item.records.some(row => row.id === candidate));
            return group ? { ...unknown, groupIds: [group.id], requireRaw: true } : unknown;
        }
        /** @type {{group:EvidenceGroup,record:Experience}[]} */
        const matches = [];
        for (const group of groups) {
            for (const record of group.records) {
                if (!byId.has(record.id) || !isStatusTarget(record, group.states)) continue;
                // Never match an unverified stored summary, even if the row itself was visible.
                if (decision.experienceId !== undefined ? decision.experienceId === record.id : matchesTopic(record, decision.terms)) {
                    matches.push({ group, record });
                }
            }
        }
        if (matches.length !== 1) return unknown;
        const { group, record } = matches[0];
        const state = group.states.get(record.id)?.status;
        if (!group.complete || !state || state === 'unknown') return unknown;
        const certainty = state === 'conflict' ? 'conflict'
            : state === 'cancelled' || state === 'superseded' ? 'negative' : 'confirmed';
        const requireRaw = decision.requireRaw === true || state === 'conflict';
        const summarySafe = !requireRaw && decision.experienceId !== undefined && group.summary !== '';
        return { ...decision, state, certainty, groupIds: [group.id], requireRaw, summarySafe, summaryGroupIds: summarySafe ? [group.id] : [] };
    });
}

/** Evaluate explicit change effects from target-independent leaves back to originals.
 * Superseding or cancelling a change removes its effect; equally timed unsuperseded disagreements remain conflicts.
 * @param {readonly Experience[]} records @returns {Map<string, RecordState>}
 */
function resolveStates(records) {
    const pending = new Map(records.map(record => [record.id, 0]));
    const byId = new Map(records.map(record => [record.id, record]));
    const effects = new Map(records.map(record => [record.id, outcomeLinks(record)]));
    /** @type {Map<string,{source:Experience,outcome:TargetStatus,state:RecordState}[]>} */
    const incoming = new Map(records.map(record => [record.id, []]));
    for (const changes of effects.values()) {
        for (const id of changes.keys()) pending.set(id, pending.get(id) + 1);
    }
    const ready = records.filter(record => pending.get(record.id) === 0).map(record => record.id);
    /** @type {Map<string, RecordState>} */
    const states = new Map();
    for (let i = 0; i < ready.length; i++) {
        const id = ready[i];
        const record = byId.get(id);
        const state = decideState(record, incoming.get(id));
        states.set(id, state);
        for (const [target, outcome] of effects.get(id)) {
            incoming.get(target).push({ source: record, outcome, state });
            pending.set(target, pending.get(target) - 1);
            if (pending.get(target) === 0) ready.push(target);
        }
    }
    for (const record of records) if (!states.has(record.id)) states.set(record.id, unknownState());
    return states;
}

/** @param {Experience} record @param {{source:Experience,outcome:TargetStatus,state:RecordState}[]} incoming @returns {RecordState} */
function decideState(record, incoming) {
    let latest = -1;
    /** @type {Set<TargetStatus>} */
    const outcomes = new Set();
    const sources = new Set();
    let contingent = false;
    for (const { source, outcome, state } of incoming) {
        for (const id of state.sourceIds) sources.add(id);
        if (state.status === 'cancelled' || state.status === 'superseded' || source.occurredAt < latest) continue;
        if (source.occurredAt > latest) {
            latest = source.occurredAt;
            outcomes.clear();
            contingent = false;
        }
        if (state.status === 'unknown' || state.status === 'conflict') contingent = true;
        else outcomes.add(outcome);
    }
    const fallback = record.changesStateOf === null && record.supersedes === null ? record.targetStatus ?? 'active' : 'active';
    const status = contingent ? 'unknown' : outcomes.size > 1 ? 'conflict' : [...outcomes][0] ?? fallback;
    return { status, sourceIds: [record.sourceId, ...[...sources].sort().filter(id => id !== record.sourceId)] };
}

/** @param {Experience} record */
function links(record) {
    return new Set([...record.relatedIds, ...outcomeLinks(record).keys()]);
}

/** @param {Experience} record @returns {Map<string,TargetStatus>} */
function outcomeLinks(record) {
    /** @type {Map<string,TargetStatus>} */
    const result = new Map();
    if (record.supersedes !== null) result.set(record.supersedes, 'superseded');
    if (record.changesStateOf !== null && record.targetStatus !== null) result.set(record.changesStateOf, record.targetStatus);
    return result;
}

/** @param {Experience} record @param {ReadonlyMap<string, RecordState>} states */
function isStatusTarget(record, states) {
    return commitments.has(record.eventType.toLowerCase()) || (record.changesStateOf === null && record.supersedes === null
        && (record.targetStatus !== null || (states.get(record.id)?.sourceIds.length ?? 0) > 1));
}

/** @returns {RecordState} */
function unknownState() { return { status: 'unknown', sourceIds: [] }; }

/** @param {RecordState['status']} status */
function stateText(status) {
    return { active: '有效', cancelled: '已取消', superseded: '已被更正替代', fulfilled: '已兑现', conflict: '可见证据冲突', unknown: '未知' }[status];
}

/** @param {Experience} first @param {Experience} second */
function compareRecords(first, second) {
    return first.occurredAt - second.occurredAt || (first.id < second.id ? -1 : first.id > second.id ? 1 : 0);
}

/** @param {string} query */
function topicTerms(query) {
    const terms = folded(query).replace(querySyntax, ' ').match(/[\p{L}\p{N}]+/gu) ?? [];
    return [...new Set(terms.filter(term => term.length >= 2))].slice(0, 12);
}

/** @param {Experience} record @param {readonly string[]} terms */
function matchesTopic(record, terms) {
    if (!record.quote || !terms.length) return false;
    const quote = folded(record.quote);
    const words = new Set(quote.match(/[a-z0-9]+/g));
    return terms.every(term => /^[a-z0-9]+$/.test(term) ? words.has(term) : quote.includes(term));
}

/** @param {string} text */
function folded(text) { return text.normalize('NFKC').toLowerCase(); }

/** @param {unknown} metadata @returns {Decision[]} */
function metadataDecisions(metadata) {
    if (!object(metadata) || !Array.isArray(metadata.decisions) || !metadata.decisions.length || metadata.decisions.length > 12) return [];
    /** @type {Decision[]} */
    const result = [];
    const seen = new Set();
    for (const value of metadata.decisions) {
        if (!object(value)) return [];
        const { id, label, kind, terms = [], experienceId, requireRaw } = value;
        if (typeof id !== 'string' || !safeId.test(id) || seen.has(id) || typeof label !== 'string' || !label.trim() || label.length > 160
            || (kind !== 'status' && kind !== 'fact' && kind !== 'general') || !Array.isArray(terms) || terms.length > 12
            || terms.some(term => typeof term !== 'string' || !term.trim() || term.length > 96)
            || (experienceId !== undefined && (typeof experienceId !== 'string' || !safeId.test(experienceId)))
            || (requireRaw !== undefined && typeof requireRaw !== 'boolean')) return [];
        result.push({ id, label, kind, terms: terms.map(term => folded(term.trim())),
            ...(typeof experienceId === 'string' ? { experienceId } : {}), ...(typeof requireRaw === 'boolean' ? { requireRaw } : {}) });
        seen.add(id);
    }
    return result;
}

