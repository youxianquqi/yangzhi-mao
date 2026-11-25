import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults } from '../plugins/memory-v1/config.js';
import { normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { preparePrompt } from '../plugins/memory-v1/prompt.js';
import { planSemantics, routeSemanticWork } from '../plugins/memory-v1/semantic-planning.js';
import { createUserCard } from '../plugins/memory-v1/user-card.js';

const turn = { character: { name: '小猫', description: '', greeting: '' }, message: '那次安排究竟还有效吗？' };

function evidence(id, time, options) {
    return normalizeExperience({ id, sourceId: id + ':source', subjects: ['user', 'cat'], visibility: 'shared', branchId: 'main',
        occurredAt: time, knownAtBySubject: { user: time, cat: time }, realTime: '2026-11-24T00:00:00Z', ...options });
}

const promise = evidence('promise', 1, { eventType: 'promise', quote: '我们约好一起吃生日蛋糕。' + '长'.repeat(640) });
const cancel = evidence('cancel', 2, { eventType: 'cancellation', changesStateOf: promise.id,
    targetStatus: 'cancelled', quote: '生日蛋糕的约定明确取消。' + '新'.repeat(640) });
const decision = { id: 'd1', label: '那次安排', kind: 'status', experienceId: promise.id, requireRaw: true };

test('semantic requireRaw demands the whole visible commitment/cancellation closure, never its cheaper summary', async () => {
    const visible = [promise, cancel];
    const input = { message: turn.message, visible, depth: 'deep' };
    const metadata = (await planSemantics(input, () => ({ decisions: [decision] }))).metadata;
    assert.equal(metadata.decisions[0].requireRaw, true);
    const roomy = preparePrompt(turn, visible, createUserCard(), defaults, 1, metadata);
    assert.equal(roomy.choice.sufficient, true);
    assert.ok(roomy.prompt.messages[2].content.includes(promise.quote));
    assert.ok(roomy.prompt.messages[2].content.includes(cancel.quote));
    const tight = { ...defaults, contextTokens: 550 };
    const rawOnly = preparePrompt(turn, visible, createUserCard(), tight, 1, metadata);
    assert.equal(rawOnly.choice.sufficient, false);
    assert.deepEqual(rawOnly.choice.uncovered, ['d1']);
    assert.deepEqual(rawOnly.choice.selectedIds, []);
    assert.match(rawOnly.prompt.messages[1].content, /证据不足/);
    const compact = (await planSemantics(input, () => ({ decisions: [{ ...decision, requireRaw: false }] }))).metadata;
    const summary = preparePrompt(turn, visible, createUserCard(), tight, 1, compact);
    assert.equal(summary.choice.sufficient, true);
    assert.deepEqual(summary.choice.selectedIds, ['summary:promise']);
});

test('planner never sees unresolved dependencies; guesses about inaccessible evidence or malformed output trigger fallback', async () => {
    const orphan = evidence('orphan', 2, { eventType: 'fact', relatedIds: ['inaccessible'], quote: '不应传给语义模型。' });
    const input = { message: turn.message, visible: [promise, orphan], depth: 'deep' };
    const result = await planSemantics(input, ({ candidates }) => {
        assert.deepEqual(candidates.map(row => row.id), [promise.id]);
        assert.ok(Object.isFrozen(candidates));
        assert.ok(Object.isFrozen(candidates[0]));
        return { decisions: [{ ...decision, experienceId: 'inaccessible' }] };
    });
    assert.deepEqual(result, { source: 'fallback', mode: 'deep' });
    assert.deepEqual(await planSemantics(input, () => ({ decisions: [{ ...decision, certainty: 'confirmed' }] })), result);
    assert.deepEqual(await planSemantics(input, () => { throw Error('provider unavailable'); }), result);
    const controller = new AbortController();
    const aborted = planSemantics({ ...input, signal: controller.signal }, () => new Promise(() => {}));
    controller.abort(new Error('caller aborted'));
    await assert.rejects(aborted, /caller aborted/);
});

test('semantic routing leaves ordinary recall quick, queues ambiguous extraction, and runs deep on demand', async () => {
    assert.equal(routeSemanticWork({ kind: 'extract', message: '我明确取消生日蛋糕的约定。', targetCount: 1 }), 'sync');
    assert.equal(routeSemanticWork({ kind: 'extract', message: '那就算了', targetCount: 1, requiresImmediate: true }), 'background');
    assert.equal(routeSemanticWork({ kind: 'extract', message: '我明确取消生日蛋糕的约定。', targetCount: 2 }), 'background');
    assert.equal(routeSemanticWork({ kind: 'extract', message: '今天很开心。', targetCount: 1 }), 'background');
    assert.equal(routeSemanticWork({ kind: 'recall', message: '梳理过去两次安排的矛盾。' }), 'deep');
    assert.equal(routeSemanticWork({ kind: 'recall', depth: 'quick', message: '梳理过去两次安排的矛盾。' }), 'quick');
    let calls = 0;
    const planner = () => { calls++; return { decisions: [decision] }; };
    const input = { message: turn.message, visible: [promise, cancel] };
    assert.deepEqual(await planSemantics(input, planner), { source: 'fallback', mode: 'quick' });
    assert.equal(calls, 0);
    const deep = await planSemantics({ ...input, depth: 'deep' }, planner);
    assert.equal(deep.source, 'model');
    assert.equal(deep.mode, 'deep');
    assert.equal(calls, 1);
});
