import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply as applyMemory } from '../plugins/memory-v1/index.js';
import { activeExperiences, createMemoryStore } from '../plugins/memory-v1/store.js';
import { branchFor, scopedCard } from '../plugins/memory-v1/turn.js';
import { createChatService } from '../src/chat.js';
import { createKernel } from '../src/kernel.js';
import { createPluginCollections } from '../src/plugin-collection.js';
import { createStorageService } from '../src/storage.js';

test('committed edits expose immutable replacement evidence and provider to an existing hook', async t => {
    const { chat, kernel, role } = await fixture(t);
    const turns = [];
    const mutations = [];
    const resets = [];
    assert.equal(await kernel.register({ id: 'observer', name: 'Observer', version: '1.0.0', entry: 'index.js',
        permissions: ['hooks'], slots: [] }, ctx => {
        ctx.on('afterTurn', event => { turns.push(event); });
        ctx.on('onThreadMutated', event => { mutations.push(event); });
        ctx.on('onSessionReset', event => { resets.push(event); });
    }), true);

    const sent = await chat.sendMessage(role.id, { message: 'original' });
    await assert.rejects(chat.editMessage(role.id, role.id, 0, { text: 'not committed', revision: 'wrong' }),
        { code: 'THREAD_CHANGED' });
    assert.deepEqual(mutations, []);
    const edited = await chat.editMessage(role.id, role.id, 0, { text: 'replacement', revision: sent.revision });
    await chat.truncateMessages(role.id, role.id, 1, edited.revision);
    await chat.resetSession(role.id);

    const [edit, truncate] = mutations;
    assert.deepEqual([turns[0].provider, edit.provider, truncate.provider, resets[0].provider], Array(4).fill('first'));
    assert.equal(edit.revisionId, edited.revision.split(':').at(-1));
    assert.equal(edit.timestamp, edited.updatedAt);
    assert.equal(edit.kind, 'edit');
    assert.deepEqual(edit.message, { role: 'user', text: 'replacement' });
    assert.ok(Object.isFrozen(edit.message));
    assert.ok(Object.isFrozen(edit));
    assert.deepEqual(Object.keys(edit).sort(), ['characterId', 'index', 'kind', 'threadId']);
});

test('memory replacements and removal preserve the immutable ledger and the other provider partition', async t => {
    const { chat, kernel, role, store } = await fixture(t);
    await registerMemory(kernel);
    const branch = provider => branchFor(role.id, provider, role.id);
    const raw = (state, provider) => activeExperiences(state).filter(row => row.branchId === branch(provider)
        && (row.eventType === 'user-utterance' || row.eventType === 'assistant-utterance'));
    const quotes = (state, provider) => raw(state, provider).map(row => row.quote).sort();

    const turn = await chat.sendMessage(role.id, { message: '我叫小雨。' });
    const original = raw(await store.read(), 'first');
    assert.deepEqual(quotes(await store.read(), 'first'), ['first:1', '我叫小雨。']);
    kernel.setDefaultAgent(adapter('first', async () => { throw new Error('regeneration failed'); }));
    await assert.rejects(chat.regenerate(role.id, role.id, { revision: turn.revision }), /regeneration failed/);
    assert.deepEqual(raw(await store.read(), 'first'), original);

    kernel.setDefaultAgent(adapter('first', async () => 'replacement reply'));
    await chat.regenerate(role.id, role.id, { revision: turn.revision });
    kernel.setDefaultAgent(adapter('second', async () => 'second reply'));
    await chat.sendMessage(role.id, { message: '另一端的独立经历。' });
    const second = raw(await store.read(), 'second');
    assert.equal(second.length, 2);
    kernel.setDefaultAgent(adapter('first', async () => 'after reset'));
    const { revision } = await chat.getCharacter(role.id);
    const edited = await chat.editMessage(role.id, role.id, 0, { text: '我现在叫小舟。', revision });
    const state = await store.read();
    assert.deepEqual(quotes(state, 'first'), ['replacement reply', '我现在叫小舟。']);
    assert.deepEqual(state.experiences.filter(row => original.some(old => old.id === row.id)), original);
    assert.deepEqual(raw(state, 'second'), second);

    await chat.truncateMessages(role.id, role.id, 1, edited.revision);
    assert.deepEqual(quotes(await store.read(), 'first'), ['我现在叫小舟。']);
    await chat.resetSession(role.id);
    assert.deepEqual(raw(await store.read(), 'first'), []);
    assert.deepEqual(raw(await store.read(), 'second'), second);
    await chat.sendMessage(role.id, { message: '清空后仍然可以聊天。' });
    assert.deepEqual(quotes(await store.read(), 'first'), ['after reset', '清空后仍然可以聊天。']);
});

test('editing an earlier literal fact preserves the chronological latest fact, and truncation reveals the replacement', async t => {
    const { chat, kernel, role, store } = await fixture(t);
    await registerMemory(kernel);
    await chat.sendMessage(role.id, { message: '我叫小雨。' });
    const latest = await chat.sendMessage(role.id, { message: '我现在叫小晴。' });
    const wording = '我叫小舟 。';
    const edited = await chat.editMessage(role.id, role.id, 0, { text: wording, revision: latest.revision });
    const stable = await chat.editMessage(role.id, role.id, 0, { text: wording, revision: edited.revision });
    const state = await store.read();
    const before = scopedCard(state.card, activeExperiences(state)).facts.name;
    assert.equal(before.value, '小晴');
    assert.deepEqual(before.history.map(row => row.value), ['小舟', '小晴']);
    const [raw, ...duplicates] = state.experiences.filter(row => row.eventType === 'user-utterance' && row.quote === wording);
    assert.ok(raw);
    assert.deepEqual(duplicates, []);
    assert.equal(state.experiences.find(row => row.sourceId === raw.id && row.eventType === 'fact').quote, wording);

    await chat.truncateMessages(role.id, role.id, 2, stable.revision);
    const truncated = await store.read();
    const after = scopedCard(truncated.card, activeExperiences(truncated)).facts.name;
    assert.deepEqual(after.history.map(row => row.value), ['小舟']);
    assert.equal(after.value, '小舟');
});

async function registerMemory(kernel) {
    assert.equal(await kernel.register({ id: 'memory-v1', name: 'Memory', version: '1.0.0', entry: 'index.js', slots: [],
        permissions: ['provide:prompt', 'hooks', 'storage', 'tasks'], overrides: ['promptBuilder'] }, applyMemory), true);
}

function adapter(id, reply) {
    return { id, stateless: true, promptTransport: { model: 'local' }, run: async input => ({
        sessionId: input.sessionId ?? 'session-' + id, reply: await reply(),
    }) };
}

async function fixture(t) {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-mutation-'));
    const collection = createPluginCollections(dataDir);
    const storage = await createStorageService(dataDir);
    let serial = 0;
    const kernel = createKernel({ storage, collection, agent: adapter('first', async () => 'first:' + ++serial) });
    const store = createMemoryStore({ dataDir });
    t.after(async () => { store.close?.(); await kernel.dispose(); await rm(dataDir, { recursive: true, force: true }); });
    const chat = await createChatService({ dataDir, kernel });
    const role = await chat.createCharacter({ name: '记忆猫', description: '检验编辑、重抽、截断与重置。' });
    return { chat, kernel, role, store };
}
