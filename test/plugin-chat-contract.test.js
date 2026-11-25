import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createChatService } from '../src/chat.js';
import { createKernel } from '../src/kernel.js';
import { createStorageService } from '../src/storage.js';

test('chat publishes immutable turn and mutation events only after their commits', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-chat-hooks-'));
    const storage = await createStorageService(dataDir);
    const kernel = createKernel({ storage, agent: { id: 'fake', run: async ({ message }) => {
        if (message === 'fail') throw new Error('model failed');
        return { sessionId: 'session', reply: 'reply to ' + message };
    } } });
    t.after(async () => { await kernel.dispose(); await rm(dataDir, { recursive: true, force: true }); });
    const chat = await createChatService({ dataDir, kernel });
    const role = await chat.createCharacter({ name: '角色', description: '测试角色' });
    const primary = role.id;
    const extra = (await chat.createThread(role.id, { name: '额外剧情线' })).id;
    const remaining = (await chat.createThread(role.id, { name: '待删除的剧情线' })).id;
    const turns = [];
    const mutations = [];
    const watcher = { id: 'watcher', name: 'Watcher', version: '0.1.0', entry: 'index.js', slots: [], permissions: ['hooks'] };
    assert.equal(await kernel.register(watcher, ctx => {
        ctx.on('afterTurn', async event => {
            turns.push({ event, snapshot: await storage.threads.get(event.characterId, event.threadId) });
        });
        ctx.on('onThreadMutated', async event => {
            const exists = await storage.hasTimeline(event.threadId);
            const messages = exists ? (await storage.threads.get(event.characterId, event.threadId)).messages : undefined;
            mutations.push({ event, exists, messages });
        });
    }), true);

    const sent = await chat.sendThreadMessage(role.id, extra, { message: 'first' });
    await assert.rejects(chat.sendThreadMessage(role.id, extra, { message: 'fail' }), /model failed/);
    const regenerated = await chat.regenerate(role.id, extra, { revision: sent.revision });
    assert.equal(turns.length, 2);
    for (const [i, record] of [sent, regenerated].entries()) {
        const { event, snapshot } = turns[i];
        assert.ok(Object.isFrozen(event));
        assert.deepEqual(event, {
            characterId: role.id, threadId: extra, sessionId: 'session', revisionId: record.revision.split(':').at(-1), position: 0,
            regenerate: i === 1, userText: 'first', assistantReply: 'reply to first', timestamp: record.updatedAt,
        });
        assert.equal(snapshot.revisionId, event.revisionId);
        assert.equal(snapshot.messages.at(-1).text, event.assistantReply);
    }

    const edited = await chat.editMessage(role.id, extra, 0, { text: 'changed', revision: regenerated.revision });
    await chat.truncateMessages(role.id, extra, 1, edited.revision);
    await chat.deleteThread(role.id, extra);
    await chat.deleteCharacter(role.id);
    assert.equal(mutations.length, 5);
    assert.ok(mutations.every(({ event }) => Object.isFrozen(event)));
    assert.deepEqual(mutations.slice(0, 3).map(({ event, exists, messages }) => [event, exists, messages?.map(row => row.text)]), [
        [{ kind: 'edit', characterId: role.id, threadId: extra, index: 0 }, true, ['changed', 'reply to first']],
        [{ kind: 'truncate', characterId: role.id, threadId: extra, index: 1 }, true, ['changed']],
        [{ kind: 'delete-thread', characterId: role.id, threadId: extra }, false, undefined],
    ]);
    assert.deepEqual(mutations.slice(3).map(({ event, exists }) => [event, exists])
        .sort(([a], [b]) => a.threadId.localeCompare(b.threadId)), [primary, remaining].sort()
        .map(threadId => [{ kind: 'delete-character', characterId: role.id, threadId }, false]));
});

test('a disconnect after the write does not lose the prepared revision in afterTurn', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-chat-disconnect-'));
    const storage = await createStorageService(dataDir);
    const disconnect = new AbortController();
    const save = storage.characters.save;
    storage.characters.save = async (...args) => {
        const saved = await save(...args);
        if (saved.messages.length) disconnect.abort();
        return saved;
    };
    const kernel = createKernel({ storage, agent: { id: 'fake', stateless: true, promptTransport: { model: 'local' }, run: async () => ({
        sessionId: 'session', reply: 'reply',
    }) } });
    t.after(async () => { await kernel.dispose(); await rm(dataDir, { recursive: true, force: true }); });
    const chat = await createChatService({ dataDir, kernel });
    const prepared = new Set();
    const committed = [];
    const plugin = { id: 'builder', name: 'Builder', version: '0.1.0', entry: 'index.js', slots: [],
        permissions: ['provide:prompt', 'hooks'] };
    assert.equal(await kernel.register(plugin, ctx => {
        ctx.provide('promptBuilder', turn => {
            prepared.add(turn.revisionId);
            turn.signal.addEventListener('abort', () => prepared.delete(turn.revisionId), { once: true });
            return { messages: [{ role: 'user', content: turn.message }], outputTokens: 20 };
        });
        ctx.on('afterTurn', ({ revisionId }) => { if (prepared.has(revisionId)) committed.push(revisionId); });
    }), true);
    const role = await chat.createCharacter({ name: '角色', description: '测试角色' });
    const turn = await chat.sendMessage(role.id, { message: 'hello' }, disconnect.signal);
    assert.equal(disconnect.signal.aborted, true);
    assert.deepEqual(committed, [(await storage.characters.get(role.id)).revisionId]);
    assert.equal(turn.messages.at(-1).text, 'reply');
    assert.equal(prepared.size, 0);
});
