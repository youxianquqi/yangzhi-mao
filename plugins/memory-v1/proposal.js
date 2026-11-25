import { createHash } from 'node:crypto';
import { isObject } from '../../src/validate.js';
import { isEvidenceSource, normalizeBranch, normalizeExperience } from './evidence.js';
import { buildGroups, visibleExperiences } from './retrieval.js';

/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Branch} Branch */
/** @typedef {import('./evidence.js').Subject} Subject */
/** @typedef {'record'|'commitment'|'cancel'|'fulfill'|'correct'|'link'} ProposalAction */
/** @typedef {{action: ProposalAction, targetId: string|null, evidenceQuote: string, ambiguous: boolean, reason: string, topic?: string}} Proposal */
/** @typedef {{source: string, branchId: string, subject: Subject, anchorId: string, expectedEvidenceVersion?: number,
 * branch?: Branch, anchor?: {text: string, time: number, realTime: string, position?: number}}} ProposalContext */
/** @typedef {'invalid'|'ambiguous'|'stale'|'anchor'|'target'|'scope'} ProposalRejection */
/** @typedef {{accepted: false, reason: ProposalRejection}|{accepted: true, ids: string[], experiences: Experience[], branch?: Branch, replay: boolean}} VerifiedProposals */
/** @typedef {Pick<import('./store.js').MemoryState,'experiences'|'branches'|'invalidated'|'retiredBranches'|'evidenceVersion'>} VerifyState */

const actions = /** @type {const} */ (['record', 'commitment', 'cancel', 'fulfill', 'correct', 'link']);
const fields = new Set(['action', 'targetId', 'evidenceQuote', 'ambiguous', 'reason', 'topic']);
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}(?![\s\S])/;
const ownerTag = 'commitment-owner:';
// A bare dismissal supplies no auditable reference, regardless of the model's confidence.
const bareDismissal = /^(?:那就算了|算了|never\s+mind)[\s。！？…,.!?]*$/iu;

/** Verify model/Agent suggestions against the exact anchor and a trusted scope, without doing I/O.
 * The store runs this again under the cross-process mutex; previews never authorize persistence.
 * @param {unknown} proposals @param {VerifyState} state @param {ProposalContext} context @returns {VerifiedProposals}
 */
export function verifyProposals(proposals, state, context) {
    const { subject, branchId, anchorId, source, expectedEvidenceVersion } = context;
    const batch = readProposals(proposals);
    if (!batch || !validId(branchId) || !validId(anchorId) || !isEvidenceSource(source)
        || (subject !== 'user' && subject !== 'cat') || (source.startsWith('mcp:') && subject !== 'user')
        || (expectedEvidenceVersion !== undefined && !storyTime(expectedEvidenceVersion))) return rejected('invalid');
    if (batch.some(proposal => proposal.ambiguous
        || (proposal.action === 'cancel' && bareDismissal.test(proposal.evidenceQuote.trim())))) return rejected('ambiguous');
    if (state.retiredBranches.includes(branchId)) return rejected('scope');

    const hidden = new Set(state.invalidated);
    const active = state.experiences.filter(row => !hidden.has(row.id));
    const knownBranch = state.branches.find(branch => branch.branchId === branchId);
    let branch = knownBranch;
    if (branch && context.branch && (branch.parentBranchId !== context.branch.parentBranchId
        || branch.forkedAt !== context.branch.forkedAt || branch.branchId !== context.branch.branchId)) return rejected('scope');
    if (!branch && context.anchor) {
        try { branch = normalizeBranch(context.branch ?? { branchId, parentBranchId: null, forkedAt: null }); }
        catch { return rejected('scope'); }
        if (branch.branchId !== branchId) return rejected('scope');
        if (branch.parentBranchId !== null) {
            const parent = state.branches.find(row => row.branchId === branch.parentBranchId);
            if (!parent || state.retiredBranches.includes(parent.branchId)
                || branch.forkedAt < (parent.forkedAt ?? 0)
                || branch.forkedAt > branchHead(active, parent)) return rejected('scope');
        }
    }
    if (!branch) return rejected('scope');
    const lineage = knownBranch ? state.branches : [...state.branches, branch];
    const head = branchHead(active, branch);
    const eventType = subject === 'user' ? 'user-utterance' : 'assistant-utterance';
    const persisted = state.experiences.find(row => row.id === anchorId);
    let anchor = persisted;
    if (persisted && (hidden.has(anchorId) || persisted.eventType !== eventType || persisted.branchId !== branchId
        || (context.anchor && context.anchor.text !== persisted.quote)
        || (persisted.source !== source && (persisted.source !== undefined || source.startsWith('mcp:'))))) return rejected('anchor');
    if (!anchor && context.anchor) {
        const { text, time, realTime, position } = context.anchor;
        if (!storyTime(time) || time <= head || (position !== undefined && !storyTime(position))) return rejected('scope');
        try {
            anchor = normalizeExperience({ id: anchorId, sourceId: anchorId, branchId, subjects: ['user', 'cat'],
                visibility: 'shared', quote: text, occurredAt: time, knownAtBySubject: { user: time, cat: time }, realTime, eventType,
                ...(position === undefined ? {} : { tags: ['message-index:' + position] }) });
        } catch { return rejected('anchor'); }
    }
    if (!anchor?.quote || !anchor.subjects.includes(subject) || anchor.sourceId !== anchor.id
        || batch.some(item => !anchor.quote.includes(item.evidenceQuote))) return rejected('anchor');
    if (bareDismissal.test(anchor.quote.trim()) && batch.some(item => item.action === 'cancel')) return rejected('ambiguous');
    const visible = visibleExperiences(persisted ? active : [...active, anchor], lineage, {
        branchId, time: anchor.occurredAt, subject,
    });
    if (!visible.some(row => row.id === anchorId)) return rejected('scope');

    const ids = batch.map(item => proposalId(anchor, subject, item));
    if (new Set(ids).size !== ids.length) return rejected('invalid');
    const existing = new Map(state.experiences.map(row => [row.id, row]));
    if (ids.some(id => hidden.has(id) || (existing.has(id) && existing.get(id).source !== source))) return rejected('stale');
    if (ids.every(id => existing.has(id))) return { accepted: true, ids, experiences: [], replay: true };
    if (persisted && source.startsWith('mcp:')) return rejected('anchor'); // An admitted request ID cannot be expanded later.
    if (expectedEvidenceVersion !== undefined && expectedEvidenceVersion !== state.evidenceVersion) return rejected('stale');

    const byId = new Map(visible.map(row => [row.id, row]));
    const partner = subject === 'user' ? 'cat' : 'user';
    const targets = batch.some(proposal => proposal.targetId !== null);
    const partnerVisible = new Set((targets ? visibleExperiences(active, lineage, {
        branchId, time: anchor.occurredAt, subject: partner,
    }) : []).map(row => row.id));
    const previous = targets ? visible.filter(row => row.occurredAt < anchor.occurredAt) : [];
    const status = completeStates(previous);
    // A late background result cannot undo a newer decision made after its anchor.
    const currentStatus = !targets || !persisted ? status : completeStates(head === anchor.occurredAt ? visible
        : visibleExperiences(active, lineage, { branchId, time: head, subject }));
    /** @type {Experience[]} */
    const experiences = persisted ? [] : [anchor];
    const updatedTargets = new Set();
    for (const [i, proposal] of batch.entries()) {
        if (existing.has(ids[i])) continue;
        const { action, targetId, evidenceQuote, topic } = proposal;
        const target = targetId === null ? undefined : byId.get(targetId);
        if (targetId !== null && (!target || !status.has(target.id) || !target.subjects.includes(subject))) return rejected('target');
        const directed = action === 'cancel' || action === 'fulfill' || action === 'correct';
        if (directed) {
            if (!target || !owns(target, subject, byId) || updatedTargets.has(target.id)) return rejected('target');
            if (((action === 'cancel' || action === 'fulfill') && (target.eventType !== 'commitment'
                && target.eventType !== 'agreement' && target.eventType !== 'promise')) || status.get(target.id)?.status !== 'active'
                || currentStatus.get(target.id)?.status !== 'active') {
                return rejected('target');
            }
            updatedTargets.add(target.id);
        }
        const targetStatus = action === 'commitment' ? 'active' : action === 'cancel' ? 'cancelled' : action === 'fulfill' ? 'fulfilled' : null;
        const recordType = action === 'cancel' ? 'cancellation' : action === 'fulfill' ? 'fulfillment'
            : action === 'correct' ? 'correction' : action;
        const visibility = target?.visibility && target.visibility !== 'shared' ? target.visibility : anchor.visibility;
        /** @type {Partial<Record<Subject, number>>} */
        const knownAtBySubject = {};
        for (const reader of /** @type {const} */ (['user', 'cat'])) {
            if ((visibility === 'shared' || visibility === reader) && anchor.knownAtBySubject[reader] !== undefined
                && (!target || reader === subject || partnerVisible.has(target.id))) {
                knownAtBySubject[reader] = anchor.knownAtBySubject[reader];
            }
        }
        const tags = [...(anchor.tags?.filter(tag => tag.startsWith('message-index:')) ?? []).slice(0, 1), ownerTag + subject];
        if (topic !== undefined) tags.push('commitment-topic:' + topic.normalize('NFKC').trim().toLowerCase().slice(0, 72));
        experiences.push(normalizeExperience({ id: ids[i], sourceId: anchor.sourceId, branchId, subjects: anchor.subjects,
            visibility, occurredAt: anchor.occurredAt, knownAtBySubject, realTime: anchor.realTime,
            quote: evidenceQuote, eventType: recordType, tags, targetStatus,
            changesStateOf: action === 'cancel' || action === 'fulfill' ? target.id : null,
            supersedes: action === 'correct' ? target.id : null,
            relatedIds: target ? [anchor.id, target.id] : [anchor.id] }));
    }
    return { accepted: true, ids, experiences, ...(knownBranch ? {} : { branch }), replay: false };
}

/** @param {readonly Experience[]} rows @param {Branch} branch */
function branchHead(rows, branch) {
    return rows.reduce((head, row) => row.branchId === branch.branchId ? Math.max(head, row.occurredAt) : head, branch.forkedAt ?? 0);
}

/** @param {readonly Experience[]} rows */
function completeStates(rows) {
    return new Map(buildGroups(rows).filter(group => group.complete).flatMap(group => [...group.states]));
}

/** @param {Experience} target @param {Subject} subject @param {ReadonlyMap<string, Experience>} visible */
function owns(target, subject, visible) {
    const explicit = target.tags?.find(tag => tag.startsWith(ownerTag));
    if (explicit) return explicit === ownerTag + subject;
    const source = visible.get(target.sourceId) ?? target;
    return source.eventType === (subject === 'user' ? 'user-utterance' : 'assistant-utterance');
}

/** @param {Experience} anchor @param {Subject} subject @param {Proposal} proposal */
function proposalId(anchor, subject, { action, targetId, evidenceQuote }) {
    return 'proposal:' + createHash('sha256').update(JSON.stringify([anchor.branchId, anchor.id, subject, action, targetId, evidenceQuote])).digest('hex');
}

/** @param {unknown} values @returns {Proposal[]|undefined} */
function readProposals(values) {
    if (!Array.isArray(values) || !values.length || values.length > 24) return;
    /** @type {Proposal[]} */
    const proposals = [];
    for (const value of values) {
        if (!isObject(value) || Object.keys(value).some(key => !fields.has(key))) return;
        const { targetId, evidenceQuote, ambiguous, reason, topic } = value;
        const action = actions.find(action => action === value.action);
        if (!action || (action === 'record' || action === 'commitment' ? targetId !== null : !validId(targetId))
            || !boundedText(evidenceQuote, 8192) || !boundedText(reason, 512) || typeof ambiguous !== 'boolean'
            || (topic !== undefined && (!boundedText(topic, 72) || !evidenceQuote.includes(topic)))) return;
        proposals.push({ action, targetId: /** @type {string|null} */ (targetId), evidenceQuote, ambiguous, reason,
            ...(typeof topic === 'string' ? { topic } : {}) });
    }
    return proposals;
}

/** @param {ProposalRejection} reason @returns {VerifiedProposals} */
function rejected(reason) { return { accepted: false, reason }; }

/** @param {unknown} value @returns {value is string} */
function validId(value) {
    return typeof value === 'string' && identifier.test(value) && !Object.hasOwn(Object.prototype, value);
}

/** @param {unknown} value @param {number} max @returns {value is string} */
function boundedText(value, max) { return typeof value === 'string' && value.length <= max && value.trim().length > 0; }

/** @param {unknown} value @returns {value is number} */
function storyTime(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
