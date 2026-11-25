import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../server.js';
import { createModelSettings } from '../src/model-settings.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

const savedKey = 'fake-disk-key-5151';
const completion = () => new Response(frame(delta('喵。', 'stop')) + frame('[DONE]'), { headers: contentType });

test('another live HTTP runtime adopts disk settings before its next turn, never forwards an old key, and stops on revocation', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-settings-refresh-'));
    const teardown = [];
    t.after(async () => {
        await Promise.all(teardown.map(close => close()));
        await rm(dataDir, { recursive: true, force: true });
    });
    const sent = [];
    const logs = [];
    const options = { dataDir, env: {}, logger: { error: line => logs.push(line) }, modelFetch: async (url, init) => {
        sent.push({ endpoint: url.href, authorization: init.headers.get('Authorization'), redirect: init.redirect });
        return completion();
    } };
    const first = await serve(options, teardown);
    const second = await serve(options, teardown);
    const role = await second('/api/characters', 'POST', { name: '巡夜猫', description: '巡查小路' }).then(response => response.json());
    const messages = '/api/characters/' + role.id + '/messages';

    const set = body => first('/api/settings/model', 'PUT', body);
    const send = () => second(messages, 'POST', { message: '你好。' });
    assert.equal((await set({ preset: 'minimax', apiKey: savedKey })).status, 200);
    // No settings-page read in the second runtime to synchronize its cached default.
    const firstTurn = await send();
    assert.equal(firstTurn.status, 200);
    assert.equal((await firstTurn.json()).provider, 'minimax');
    assert.equal(sent[0].authorization, 'Bearer ' + savedKey);
    assert.equal(sent[0].redirect, 'error');

    assert.equal((await set({ preset: 'minimax', baseUrl: 'http://localhost:9876/v1' })).status, 200);
    assert.equal((await send()).status, 200);
    assert.deepEqual(sent[1], { endpoint: 'http://127.0.0.1:9876/v1/chat/completions', authorization: null, redirect: 'error' });
    assert.equal((await set({ preset: 'minimax', apiKey: null })).status, 200);
    assert.equal((await send()).status, 502);
    assert.equal(sent.length, 2);
    const publicView = await second('/api/settings').then(response => response.text());
    assert.equal(JSON.parse(publicView).model.apiKeyConfigured, false);
    assert.ok(!publicView.includes(savedKey));
    await writeFile(join(dataDir, 'secrets.json'), savedKey + ' broken JSON');
    const invalid = await send();
    assert.equal(invalid.status, 500);
    assert.ok(!(await invalid.text()).includes(savedKey));
    assert.ok(!JSON.stringify(logs).includes(savedKey));
    assert.equal(sent.length, 2);
});

test('a stale process probes the latest saved credential and does not resurrect it once deleted', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-settings-probe-refresh-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const calls = [];
    const fetcher = async (_url, init) => {
        calls.push(init.headers.get('Authorization'));
        return completion();
    };
    const writer = await createModelSettings(dataDir, { env: {}, fetcher });
    const reader = await createModelSettings(dataDir, { env: {}, fetcher });
    await writer.save({ preset: 'deepseek', apiKey: savedKey });
    assert.deepEqual(await reader.testConnection({}), { ok: true });
    assert.equal(calls[0], 'Bearer ' + savedKey);
    await rm(join(dataDir, 'secrets.json'));
    await assert.rejects(reader.testConnection({}), { code: 'INVALID_INPUT' });
    assert.equal(calls.length, 1);
    assert.equal(reader.describe().configured, false);
});

async function serve(options, teardown) {
    const { app, kernel } = await createRuntime(options);
    const server = app.listen(0, '127.0.0.1');
    teardown.push(async () => {
        await new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        });
        await kernel.dispose();
    });
    if (!server.listening) await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    return (path, method = 'GET', payload) => fetch(origin + path, { method, signal: AbortSignal.timeout(4000),
        ...(payload === undefined ? {} : { headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(payload) }),
    });
}
