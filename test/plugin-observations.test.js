import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../plugins/memory-v1/index.js';
import { createChatService } from '../src/chat.js';
import { createKernel } from '../src/kernel.js';
import { createPluginCollections } from '../src/plugin-collection.js';
import { createStorageService } from '../src/storage.js';

test('playback observers receive frozen body-free snapshots; a bad subscriber cannot block the turn or another subscriber', { timeout: 4000 }, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-observer-'));
    const log = [];
    const reply = '我很开心。';
    const kernel = createKernel({ storage: await createStorageService(dataDir), collection: createPluginCollections(dataDir),
        agent: { id: 'observed', stateless: true, promptTransport: { model: 'local-fixture' }, run: async () => ({ reply, sessionId: 'fixture' }) },
        log: item => log.push(item) });
    t.after(async () => { await kernel.dispose(); await rm(dataDir, { recursive: true, force: true }); });
    const memory = JSON.parse(await readFile(new URL('../plugins/memory-v1/plugin.json', import.meta.url), 'utf8'));
    assert.equal(await kernel.register(memory, apply), true);
    const observer = id => ({ id, name: id, version: '1.0.0', entry: 'index.js', slots: [], permissions: ['hooks'] });
    const diagnosticText = 'subscriber-private-throw';
    assert.equal(await kernel.register(observer('bad-observer'), ctx => {
        ctx.on('onReplyGenerated', () => { throw new TypeError(diagnosticText); });
        assert.throws(() => ctx.reportMemory('onMemoryRetrieved', {}), /permission/i);
        assert.throws(() => ctx.storage.collection('memory-v1'), /permission/i);
    }), true);
    const { promise, resolve } = Promise.withResolvers();
    const observed = new Map();
    assert.equal(await kernel.register(observer('good-observer'), ctx => {
        for (const event of ['onMemoryRetrieved', 'onEmotionChanged', 'onReplyGenerated', 'onCharacterStateChanged']) {
            ctx.on(event, payload => {
                observed.set(event, payload);
                if (observed.size === 4) resolve();
            });
        }
    }), true);
    const chat = await createChatService({ dataDir, kernel });
    const role = await chat.createCharacter({ name: '此名不可传给订阅者', description: 'private profile' });
    const result = await chat.sendMessage(role.id, { message: 'private dialogue' });
    assert.equal(result.messages.at(-1).text, reply);
    await promise;
    for (const payload of observed.values()) {
        assert.ok(Object.isFrozen(payload));
        const nested = Object.values(payload).find(value => value && typeof value === 'object');
        assert.ok(Object.isFrozen(nested));
        assert.throws(() => { nested.unexpected = true; }, TypeError);
        assert.doesNotMatch(JSON.stringify(payload), /private|此名|我很开心/u);
    }
    assert.deepEqual(observed.get('onEmotionChanged').emotion, { before: null, after: 'cheerful' });
    assert.equal(observed.get('onReplyGenerated').reply.characters, [...reply].length);
    const diagnostic = log.find(item => item.pluginId === 'bad-observer' && item.phase === 'onReplyGenerated');
    assert.equal(diagnostic?.errorName, 'TypeError');
    assert.doesNotMatch(JSON.stringify(diagnostic), /subscriber-private-throw/);
});
