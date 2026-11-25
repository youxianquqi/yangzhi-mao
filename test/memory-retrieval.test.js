import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeBranch, normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { visibleExperiences, buildGroups, retrieveDecisions } from '../plugins/memory-v1/retrieval.js';

const main = normalizeBranch({ branchId: 'main', parentBranchId: null, forkedAt: null });
const branch = normalizeBranch({ branchId: 'branch', parentBranchId: 'main', forkedAt: 4 });
const nested = normalizeBranch({ branchId: 'nested', parentBranchId: 'branch', forkedAt: 6 });
const sibling = normalizeBranch({ branchId: 'sibling', parentBranchId: 'main', forkedAt: 4 });
const branches = [main, branch, sibling, nested];

function record(id, occurredAt, options = {}) {
    return normalizeExperience({
        id, occurredAt, sourceId: id + ':source', subjects: ['user', 'cat'], visibility: 'shared', branchId: 'main',
        eventType: 'fact', quote: '发生了' + id, realTime: '2026-11-24T01:00:00Z',
        knownAtBySubject: { user: occurredAt, cat: occurredAt }, ...options,
    });
}

const promise = record('promise', 1, { eventType: 'commitment', quote: '我答应陪你过生日。' });
const cancel = record('cancel', 5, {
    quote: '说好的生日安排现在取消。', eventType: 'cancellation', changesStateOf: 'promise', targetStatus: 'cancelled',
    knownAtBySubject: { user: 5, cat: 7 },
});
const query = '生日承诺还有效吗？';

function look(experiences, time, branchId = 'main', subject = 'cat', text = query, metadata) {
    const visible = visibleExperiences(experiences, branches, { branchId, time, subject });
    const groups = buildGroups(visible);
    return { visible, groups, decisions: retrieveDecisions(text, visible, groups, metadata) };
}

test('回退至取消之前，或当事猫尚不知取消时，原承诺恢复有效', () => {
    const all = [promise, cancel];
    for (const [time, subject] of [[3, 'cat'], [5, 'cat']]) {
        const { groups, decisions } = look(all, time, 'main', subject);
        assert.deepEqual(groups[0].records.map(({ id }) => id), ['promise']);
        assert.equal(decisions[0].state, 'active');
        assert.doesNotMatch(groups[0].full, /说好的生日安排现在取消/);
    }
    for (const [time, subject] of [[5, 'user'], [7, 'cat']]) {
        const { groups, decisions } = look(all, time, 'main', subject);
        assert.deepEqual(groups[0].records.map(({ id }) => id), ['promise', 'cancel']);
        assert.equal(decisions[0].certainty, 'negative');
        assert.equal(decisions[0].state, 'cancelled');
        assert.deepEqual(groups[0].states.get('promise').sourceIds, ['promise:source', 'cancel:source']);
    }
});

test('仅继承各祖先分叉时已发生且相应主体已知的经历，兄弟线不可见', () => {
    const records = [
        promise, cancel, record('known-later', 3, { knownAtBySubject: { user: 3, cat: 5 } }),
        record('other-branch', 5, { branchId: 'sibling' }), record('possibly-foreknown', 8, { knownAtBySubject: { cat: 4 } }),
        record('branch-owned', 6, { branchId: 'branch' }), record('parent-owned-later', 7, { branchId: 'branch' }),
        record('branch-secret', 5, { branchId: 'branch', visibility: 'user' }),
        record('late-learning-in-branch', 2, { branchId: 'branch', knownAtBySubject: { cat: 5 } }),
    ];
    assert.deepEqual(look(records, 12, 'nested').visible.map(({ id }) => id), ['promise', 'branch-owned', 'late-learning-in-branch']);
    assert.deepEqual(look(records, 3, 'branch').visible.map(({ id }) => id), ['promise']);
    assert.deepEqual(look(records, 12, 'nested', 'user').visible.map(({ id }) => id), ['promise', 'known-later', 'branch-owned', 'branch-secret']);
    assert.deepEqual(look(records, 12, 'missing').visible, []);
});

test('明确更正可撤销后续事件的效力，同一剧情时点的冲突不按现实写入顺序选边', () => {
    const correction = record('restore', 8, { supersedes: 'cancel', eventType: 'correction', quote: '上次取消说错了。' });
    const contradictory = record('reported-fulfilled', 5, {
        changesStateOf: 'promise', targetStatus: 'fulfilled', quote: '承诺已经兑现。',
    });
    const restored = look([correction, promise, cancel], 8).decisions[0];
    assert.equal(restored.state, 'active');
    const conflicted = look([contradictory, cancel, promise], 7).decisions[0];
    assert.equal(conflicted.state, 'conflict');
    assert.equal(conflicted.certainty, 'conflict');
});

test('不可见关联使相应改动无法充分验证，且不渲染其原话或未经核验的摘要', () => {
    const privateCause = record('private-source', 4, { visibility: 'user', quote: '秘密行程' });
    const conditional = record('conditional-cancel', 5, {
        changesStateOf: 'promise', targetStatus: 'cancelled', relatedIds: ['private-source'], quote: '因为秘密行程而取消。',
    });
    const futureSummary = record('other', 1, { summary: '未来的秘密决胜事件。', quote: undefined });
    const all = [promise, privateCause, conditional, futureSummary];
    const cat = look(all, 9);
    assert.equal(cat.decisions[0].certainty, 'unknown');
    assert.deepEqual(cat.decisions[0].groupIds, []);
    assert.doesNotMatch(cat.groups.map(group => group.full).join('\n'), /秘密行程|秘密决胜事件|private-source/);
    const user = look(all, 9, 'main', 'user');
    assert.equal(user.decisions[0].state, 'cancelled');
    assert.match(user.groups.find(group => group.id === 'promise').summary, /已核对关联来源：private-source:source/);
});

test('只有具体结构化目标才可用带来源的短摘要，模糊或无法核实的匹配保持未知', () => {
    const other = record('other-promise', 2, { eventType: 'commitment', quote: '我答应送你一份生日礼物。' });
    const all = [promise, other, cancel];
    assert.equal(look(all, 7).decisions[0].certainty, 'unknown');
    const exact = look(all, 7, 'main', 'cat', query, { decisions: [{ id: 'claim', label: '生日承诺状态', kind: 'status', experienceId: 'promise' }] });
    assert.equal(exact.decisions[0].certainty, 'negative');
    assert.deepEqual(exact.decisions[0].summaryGroupIds, ['promise']);
    assert.match(exact.groups.find(group => group.id === 'promise').summary, /promise：已取消（来源：promise:source、cancel:source）/);
    assert.equal(look([promise, cancel], 7).decisions[0].summarySafe, false);
    assert.equal(look(all, 7, 'main', 'cat', '生日惊喜派对的承诺还有效吗？').decisions[0].certainty, 'unknown');
});
