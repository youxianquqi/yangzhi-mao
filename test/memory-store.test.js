import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { activeExperiences, createMemoryStore } from '../plugins/memory-v1/store.js';
import { isUserCardReady } from '../plugins/memory-v1/user-card.js';
import { captureVersions } from '../plugins/memory-v1/versions.js';
import { createPluginCollections } from '../src/plugin-collection.js';

const main = { branchId: 'main', parentBranchId: null, forkedAt: null };
const original = {
    id: 'promise', sourceId: 'turn-1', branchId: 'main', subjects: ['user', 'cat'], visibility: 'shared',
    occurredAt: 1, knownAtBySubject: { user: 1, cat: 1 }, realTime: '2026-11-24T08:00:00.000Z',
    eventType: 'promise', quote: '我会来。',
};

test('the atomic snapshot preserves immutable evidence and counts committed user sentences once', async t => {
    const { collection, path, store } = await memory(t);
    await store.applyCommitted({ branches: [main], experiences: [original], userMessages: [{ text: '你好。', sourceId: 'u1' }] });
    const prior = await collection.get('state');
    assert.equal(isUserCardReady(prior.card), false);
    const revised = { ...original, id: 'cancel', sourceId: 'turn-2', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 },
        eventType: 'cancellation', changesStateOf: original.id, targetStatus: 'cancelled', quote: '我来不了了。' };
    await createMemoryStore(collection).applyCommitted({ experiences: [revised], userMessages: [{ text: '早安！在吗？', sourceId: 'u2' }] });
    const complete = await readFile(path('state.json'), 'utf8');
    const persisted = JSON.parse(complete);
    assert.deepEqual(persisted.experiences.slice(0, 1), prior.experiences);
    assert.deepEqual(persisted.experiences.map(row => row.id), ['promise', 'cancel']);
    assert.equal(isUserCardReady(persisted.card), true);
    await assert.rejects(store.applyCommitted({ experiences: [{ ...original, quote: 'rewritten' }] }), /immutable/);
    await store.applyCommitted({ experiences: [revised], userMessages: [{ text: '早安！在吗？', sourceId: 'u2' }] });
    const state = await store.read();
    assert.equal(state.card.sentenceCount, 3);
    assert.equal(state.versions.experienceVersions.promise, 2);
    assert.equal(await readFile(path('state.json'), 'utf8'), complete);
    if (process.platform !== 'win32') {
        assert.equal((await stat(path())).mode & 0o777, 0o700);
        assert.equal((await stat(path('state.json'))).mode & 0o777, 0o600);
    }
    assert.equal((await readdir(path())).some(name => name.endsWith('.tmp')), false);
});

test('an aborted batch publishes nothing and the first new commit imports the old journal without changing it', async t => {
    const { path, legacy, store } = await memory(t);
    await assert.rejects(store.applyCommitted({ branches: [main] }, AbortSignal.abort()), { code: 'STREAM_ABORTED' });
    await assert.rejects(stat(path()), { code: 'ENOENT' });
    await mkdir(legacy());
    const journal = JSON.stringify({ 'branches.json': JSON.stringify([main]), 'experiences.jsonl': JSON.stringify(original) + '\n' });
    await writeFile(legacy('.pending.json'), journal);
    await writeFile(legacy('experiences.jsonl'), 'unpublished projection');
    await writeFile(legacy('config.json'), JSON.stringify({ roleCoreChars: 301 }));
    assert.deepEqual((await store.read()).branches, [main]);
    assert.deepEqual(await store.readConfig(), { roleCoreChars: 301 });
    await assert.rejects(stat(path('state.json')), { code: 'ENOENT' });
    await store.applyCommitted({ userMessages: [{ text: '你好。', sourceId: 'migration' }] });
    assert.equal((await store.read()).experiences[0].id, original.id);
    assert.equal(await readFile(legacy('.pending.json'), 'utf8'), journal);
    await writeFile(legacy('.pending.json'), 'now ignored');
    assert.deepEqual((await store.read()).branches, [main]);
});

test('the store rejects stale fact writes under the mutex without losing independent affect work', async t => {
    const { store } = await memory(t);
    const initial = await store.applyCommitted({ branches: [main], experiences: [original],
        userMessages: [{ text: '我叫小沙。', sourceId: 'intro' }] });
    const readsName = captureVersions(initial.versions, { facts: ['name'] });
    const readsExperience = captureVersions(initial.versions, { experiences: [original.id], branches: ['main'] });
    await store.applyCommitted({ userMessages: [{ text: '我现在叫小舟。', sourceId: 'correction' }] });
    assert.equal(await store.applyCommitted({ expected: readsName,
        userMessages: [{ text: '我叫旧名字。', sourceId: 'stale' }] }), undefined);
    const emotional = await store.applyCommitted({ expected: readsExperience,
        emotions: [{ id: 'affect', subject: 'cat', category: '好奇', intensity: 0.5, confidence: 1 }], taskId: 'independent-affect' });
    assert.equal(emotional.card.facts.name.value, '小舟');
    assert.deepEqual(emotional.emotions.cat.好奇.map(record => record.id), ['affect']);
});

test('deleting a branch hides dependent evidence and invalidates in-flight extraction, not other evidence', async t => {
    const { store } = await memory(t);
    const sibling = { ...main, branchId: 'sibling' };
    const dependent = { ...original, id: 'dependent', branchId: 'sibling', relatedIds: [original.id] };
    const independent = { ...dependent, id: 'independent', relatedIds: [] };
    const before = await store.applyCommitted({ branches: [main, sibling], experiences: [original, dependent, independent] });
    await store.hideBranches(id => id === 'main');
    const after = await store.read();
    assert.deepEqual(after.experiences, before.experiences);
    assert.deepEqual(activeExperiences(after).map(row => row.id), ['independent']);
    const expected = captureVersions(before.versions, { experiences: ['dependent'] });
    assert.equal(await store.applyCommitted({ expected, taskId: 'stale' }), undefined);
});

async function memory(t) {
    const data = await mkdtemp(join(tmpdir(), 'write-memory-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    const collection = createPluginCollections(data)('memory-v1');
    return { collection, path: (...parts) => join(data, 'plugin-data', 'memory-v1', 'collection', ...parts),
        legacy: (...parts) => join(data, 'memory', ...parts), store: createMemoryStore(collection) };
}

test('连续 read() 命中版本热缓存并跳过重复全量读取；外部修改 state.json 后立即失效', async t => {
    const { collection, path } = await memory(t);
    const writer = createMemoryStore(collection);
    await writer.applyCommitted({ branches: [main], experiences: [original], userMessages: [{ text: '我叫小橘。', sourceId: 'u1' }] });

    let statCalls = 0;
    let readVersionedCalls = 0;
    const instrumented = {
        ...collection,
        async statVersion(key) {
            statCalls++;
            return collection.statVersion(key);
        },
        async readVersioned(key) {
            readVersionedCalls++;
            return collection.readVersioned(key);
        },
    };
    const reader = createMemoryStore(instrumented);

    const first = await reader.read();
    assert.equal(readVersionedCalls, 1);
    assert.equal(Object.isFrozen(first), true);

    const second = await reader.read();
    const third = await reader.read();
    assert.equal(second, first);
    assert.equal(third, first);
    assert.equal(statCalls, 2);
    assert.equal(readVersionedCalls, 1);

    // 模拟外部进程（如 MCP）直接修改磁盘 state.json
    const disk = JSON.parse(await readFile(path('state.json'), 'utf8'));
    disk.card.facts.name = { value: '外部更新猫', confidence: 1, updatedAt: 99, sourceId: 'mcp:1' };
    await writeFile(path('state.json'), JSON.stringify(disk));

    const refreshed = await reader.read();
    assert.notEqual(refreshed, first);
    assert.equal(refreshed.card.facts.name.value, '外部更新猫');
    assert.equal(readVersionedCalls, 2);

    const fourth = await reader.read();
    assert.equal(fourth, refreshed);
    assert.equal(readVersionedCalls, 2);
});

test('写入抛错或中止后不会污染热缓存，且锁内写前感知外部并发修改', async t => {
    const { collection, store } = await memory(t);
    await store.applyCommitted({ branches: [main], experiences: [original], userMessages: [{ text: '你好。', sourceId: 'u1' }] });
    const baseline = await store.read();
    assert.equal(baseline.experiences.length, 1);

    // 1. 写入抛错（不可变证据冲突）与 AbortSignal 中止后，缓存不产生脏读
    await assert.rejects(store.applyCommitted({ experiences: [{ ...original, quote: '篡改' }] }), /immutable/);
    assert.equal((await store.read()).experiences[0].quote, original.quote);

    await assert.rejects(store.applyCommitted({
        experiences: [{ ...original, id: 'aborted-exp', sourceId: 'turn-abort', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 } }],
    }, AbortSignal.abort()), { code: 'STREAM_ABORTED' });
    const afterAbort = await store.read();
    assert.deepEqual(afterAbort.experiences.map(row => row.id), ['promise']);

    // 2. 外部 writer 并发写入后，原 store 写入必须以磁盘最新状态为基础合并而非覆盖外部提交
    const externalStore = createMemoryStore(collection);
    const externalExp = { ...original, id: 'external', sourceId: 'turn-ext', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 } };
    await externalStore.applyCommitted({ experiences: [externalExp], userMessages: [{ text: '外部写入。', sourceId: 'u-ext' }] });

    const localExp = { ...original, id: 'local', sourceId: 'turn-loc', occurredAt: 3, knownAtBySubject: { user: 3, cat: 3 } };
    const merged = await store.applyCommitted({ experiences: [localExp] });
    assert.deepEqual(merged.experiences.map(row => row.id), ['promise', 'external', 'local']);
    assert.equal((await store.read()).experiences.length, 3);
});
