import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { activationAt, advanceActivation, planRetention } from '../plugins/memory-v1/retention.js';

const story = { clock: 'story_turns', halfLife: 2 };
const clock = (wallClock, storyTurn) => ({ wallClock, storyTurn });
const inexpensive = { downgradeBelow: 1, weights: { activation: 0, links: 0, uniqueness: 0 } };

/** @param {string} id @param {Record<string,unknown>} [overrides] */
function record(id, overrides = {}) {
    return normalizeExperience({ id, sourceId: id, quote: id, summary: id + '摘要', branchId: 'root',
        eventType: 'episode', subjects: ['user', 'cat'], visibility: 'shared', realTime: '2026-11-24T04:00:00.000Z',
        occurredAt: 1, knownAtBySubject: { user: 1, cat: 1 }, ...overrides });
}

test('指数半衰可按现实时间或剧情轮次；检索、摘要与日记不能自我强化', () => {
    const original = advanceActivation(undefined, { origin: 'user', now: clock(1000, 1), boost: 8 }, story);
    assert.equal(activationAt(original, clock(1001, 3), story), 4);
    assert.equal(activationAt(original, clock(1100, 500), { clock: 'wall_clock', halfLife: 100 }), 4);
    let state = original;
    for (const [i, origin] of ['search', 'summary', 'diary', 'system'].entries()) {
        state = advanceActivation(state, { origin, now: clock(1002 + i, 3 + i * 2), boost: 1000 }, story);
        assert.equal(state.value, 8 / 2 ** (i + 1));
    }
    const rewind = advanceActivation(state, { origin: 'search', now: clock(1050, 2), boost: 42 }, story);
    assert.equal(rewind.at.storyTurn, state.at.storyTurn);
    assert.equal(rewind.value, state.value);
    const reinforced = advanceActivation(rewind, { origin: 'user', now: clock(1055, 11), boost: 3 }, story);
    assert.equal(reinforced.value, 3.25);
});

test('低价值评分不能降级承诺、取消、更正、边界、唯一事实和依赖的原始证据', () => {
    const ledger = [record('raw'), record('promise', { eventType: 'commitment' }),
        record('cancel', { changesStateOf: 'promise', targetStatus: 'cancelled' }), record('boundary', { eventType: 'boundary' }),
        record('fact', { eventType: 'fact', tags: ['preference:茶'], sourceId: 'raw' }),
        record('fix', { supersedes: 'fact' }), record('ordinary')];
    const plan = planRetention(ledger, {}, inexpensive, clock(1000, 5));
    for (const id of ['raw', 'promise', 'cancel', 'boundary', 'fact', 'fix']) assert.equal(plan.entries[id].preferred, 'full', id);
    assert.ok(plan.entries.raw.protectedBy.includes('linked-source'));
    assert.ok(plan.entries.fact.protectedBy.includes('only-fact-source'));
    assert.ok(plan.entries.cancel.protectedBy.includes('state-change'));
    assert.equal(plan.entries.ordinary.preferred, 'summary');
    assert.equal(ledger.at(-1).quote, 'ordinary');
});

test('重复模式保留一个可用原文和全部来源，不跨分支或用迟获知记录代替先获知记录', () => {
    const same = { quote: '窗台上发现一张纸条。', summary: '发现纸条。' };
    const early = record('first', { ...same, knownAtBySubject: { user: 1, cat: 4 }, tags: ['message-index:0'] });
    const knownEarlierByCat = record('also-early', { ...same, occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 } });
    const repeat = record('repeat', { ...same, occurredAt: 5, knownAtBySubject: { user: 5, cat: 5 }, tags: ['message-index:10'] });
    const sibling = record('sibling', { ...same, branchId: 'other' });
    const plan = planRetention([repeat, sibling, knownEarlierByCat, early], {}, inexpensive, clock(1000, 6));
    assert.deepEqual(plan.groups, [{ representativeId: 'first', ids: ['first', 'also-early', 'repeat'],
        sourceIds: ['first', 'also-early', 'repeat'] }]);
    assert.equal(plan.entries.first.preferred, 'full');
    assert.equal(plan.entries['also-early'].preferred, 'full');
    assert.equal(plan.entries.repeat.preferred, 'summary');
});
