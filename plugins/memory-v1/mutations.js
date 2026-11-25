import { visibleExperiences } from './retrieval.js';
import { activeExperiences } from './store.js';
import { compareChronology, literalUserBatch } from './turn.js';

/** Appends the edited wording at the original story position and hides the replaced evidence.
 * @param {import('./store.js').MemoryState} state
 * @param {Readonly<import('../../src/kernel.js').ThreadMutationEvent>} event
 * @param {import('./evidence.js').Experience} affected
 * @param {import('./evidence.js').Branch} branch
 * @returns {import('./store.js').MemoryBatch|undefined}
 */
export function editBatch(state, event, affected, branch) {
    const { message, index, revisionId, timestamp } = event;
    if (!message || index === undefined || !revisionId || !timestamp || affected.quote === message.text) return;
    const user = message.role === 'user';
    const id = revisionId + (user ? ':user' : ':cat');
    const { branchId, subjects, visibility, occurredAt, knownAtBySubject } = affected;
    const base = { branchId, subjects, visibility, occurredAt, knownAtBySubject, realTime: timestamp };
    const tag = 'message-index:' + index;
    const raw = { ...base, id, sourceId: id, quote: message.text, eventType: affected.eventType, tags: [tag] };
    const invalidate = { branchId, index };
    if (!user) return { invalidate, experiences: [raw] };

    // Analyze the original story point, never a later correction that happened to reach disk first.
    const visible = visibleExperiences(activeExperiences(state), state.branches, { branchId: branch.branchId, time: occurredAt, subject: 'cat' })
        .filter(candidate => candidate.branchId !== branchId || compareChronology(candidate, affected) < 0);
    const literal = literalUserBatch(state.card, visible, message.text, id, base, tag);
    return { invalidate, experiences: [raw, ...literal.experiences], userMessages: literal.userMessages };
}
