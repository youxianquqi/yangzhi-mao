import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bumpVersions, captureVersions, createVersions, versionsMatch } from '../plugins/memory-v1/versions.js';
import { createKernel } from '../src/kernel.js';

test('the host runs queued memory jobs FIFO and rejects work beyond capacity', async t => {
    const queue = await setup(t);
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: release, resolve } = Promise.withResolvers();
    const { promise: finished, resolve: markFinished } = Promise.withResolvers();
    const order = [];
    assert.equal(queue.run(async () => {
        order.push('one-start');
        markStarted();
        await release;
        order.push('one-end');
    }), true);
    await started;
    try {
        for (let i = 0; i < 31; i++) assert.equal(queue.run(() => { order.push(i); }), true);
        assert.equal(queue.run(() => { markFinished(); }), true);
        assert.equal(queue.run(() => assert.fail('queue exceeded capacity')), false);
    } finally {
        resolve();
    }
    await finished;
    assert.deepEqual(order, ['one-start', 'one-end', ...Array.from({ length: 31 }, (_, i) => i)]);
});

test('scope changes during hosted extraction reject stale writes but leave unrelated jobs valid', async t => {
    const queue = await setup(t);
    let versions = createVersions();
    const { promise: started, resolve: markStarted } = Promise.withResolvers();
    const { promise: release, resolve } = Promise.withResolvers();
    const { promise: finished, resolve: markFinished } = Promise.withResolvers();
    const writes = [];
    const enqueueScoped = (snapshot, compute) => queue.run(async signal => {
        const value = await compute();
        if (!signal.aborted && versionsMatch(versions, snapshot)) writes.push(value);
    });
    enqueueScoped(captureVersions(versions, { facts: ['nickname'] }), async () => {
        markStarted();
        await release;
        return 'stale nickname';
    });
    enqueueScoped(captureVersions(versions, { experiences: ['cat-found-a-toy'], branches: ['kitchen'] }), () => 'toy emotion');
    enqueueScoped(captureVersions(versions, { experiences: ['saw-rain'], branches: ['outside'] }), () => 'rain diary');
    queue.run(() => markFinished());
    await started;
    versions = bumpVersions(versions, { userCard: true, facts: ['nickname'] });
    resolve();
    await finished;
    assert.deepEqual(writes, ['toy emotion', 'rain diary']);
});

async function setup(t) {
    const kernel = createKernel({ agent: { id: 'test', run: async () => ({ reply: 'test', sessionId: 'test' }) }, storage: {} });
    t.after(() => kernel.dispose());
    let tasks;
    assert.equal(await kernel.register({ id: 'memory-task-test', name: 'Memory Task Test', version: '1.0.0', entry: 'index.js',
        slots: [], permissions: ['tasks'] }, ctx => { tasks = ctx.tasks; }), true);
    return tasks;
}
