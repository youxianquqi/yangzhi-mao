import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../server.js';
import { createMemoryStore } from '../plugins/memory-v1/store.js';
import { defaults } from '../plugins/memory-v1/config.js';
import { preparePrompt } from '../plugins/memory-v1/prompt.js';
import { normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { createUserCard } from '../plugins/memory-v1/user-card.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

test('over-budget necessary evidence is labeled for the exact judgment without cutting the quote short', () => {
    const base = { branchId: 'branch', visibility: 'shared', subjects: ['cat'], knownAtBySubject: { cat: 1 },
        occurredAt: 1, realTime: '2026-11-24T00:00:00.000Z' };
    const rows = [normalizeExperience({ ...base, id: 'a', sourceId: 'one', eventType: 'promise', quote: '生日' + '长'.repeat(1500) }),
        normalizeExperience({ ...base, id: 'b', sourceId: 'two', eventType: 'cancellation', quote: '取消' + '新'.repeat(1500),
            changesStateOf: 'a', targetStatus: 'cancelled' })];
    const turn = { character: { name: '小猫', description: '', greeting: '' }, message: '生日承诺取消了吗？' };
    const { prompt, choice } = preparePrompt(turn, rows, createUserCard(), { ...defaults, contextTokens: 440 });
    assert.equal(choice.sufficient, false);
    assert.deepEqual(choice.uncovered, ['query']);
    assert.match(prompt.messages[1].content, /生日承诺取消了吗？.*证据不足.*未覆盖/u);
    assert.doesNotMatch(prompt.messages[2].content, /长长|新新/u);
    assert.equal(prompt.messages.at(-1).content, turn.message);
});

test('an enabled memory plugin controls the wire prompt and excludes future corrections at a historical view', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-prompt-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const requests = [];
    let interrupted = false;
    const runtime = await createRuntime({ dataDir, logger: { error() {} }, env: { DEEPSEEK_API_KEY: 'local-test-placeholder' }, modelFetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        const answer = interrupted ? frame(delta('未完成。')) : frame(delta('收到。', 'stop')) + frame('[DONE]');
        return new Response(answer, { headers: contentType });
    } });
    const server = runtime.app.listen(0, '127.0.0.1');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await runtime.kernel.dispose();
        await rm(dataDir, { recursive: true, force: true });
    });
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const post = async (path, value) => {
        const response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: url }, body: JSON.stringify(value) });
        return { status: response.status, body: await response.json() };
    };
    assert.equal(runtime.kernel.isActive('memory-v1'), true);
    const role = (await post('/api/characters', { name: '小猫', description: '会聊天', greeting: '' })).body;
    const path = '/api/characters/' + role.id + '/messages';
    assert.equal((await post(path, { message: '我叫小雨。' })).status, 200);
    assert.equal((await post(path, { message: '我现在叫小雪。' })).status, 200);
    assert.equal((await post(path, { message: '我的名字是什么？', memory: { viewpoint: 1 } })).status, 200);
    const final = requests.at(-1);
    assert.deepEqual(final.messages.map(message => message.role), ['system', 'system', 'system', 'user']);
    assert.match(final.messages[1].content, /小雨/u);
    assert.doesNotMatch(JSON.stringify(final.messages), /小雪/u);
    assert.equal(final.messages[3].content, '我的名字是什么？');
    assert.ok(final.max_tokens > 0);
    interrupted = true;
    assert.equal((await post(path, { message: '我现在叫小风。' })).status, 502);
    const store = createMemoryStore({ dataDir });
    try {
        const state = await store.read();
        assert.deepEqual(state.experiences.filter(row => row.eventType === 'user-utterance').map(row => row.quote),
            ['我叫小雨。', '我现在叫小雪。']);
        const deletion = await fetch(url + '/api/characters/' + role.id, { method: 'DELETE', headers: { origin: url } });
        assert.equal(deletion.status, 204);
        const deleted = await store.read();
        assert.deepEqual(deleted.retiredBranches, state.branches.map(branch => branch.branchId));
        assert.deepEqual(deleted.invalidated, deleted.experiences.map(row => row.id));
    } finally {
        store.close?.();
    }
});
