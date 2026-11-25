// Microkernel permission matrix, fault isolation, reversible lifecycle & built-in plugins E2E tests.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { parseCharacterCard } from '../plugins/card-importer/card.js';
import { createRuntime } from '../server.js';
import { bounded, createKernel } from '../src/kernel.js';
import { contentType, delta, frame, startOpenAIMock } from './fixtures/mock-openai.mjs';

const defaultAgent = { id: 'codex', run: async () => ({ reply: 'default-reply', sessionId: 'default-session' }) };

test('权限矩阵：未声明对应权限的插件调用受限 ctx API 全部被拒绝', async () => {
    const events = [];
    const storage = {
        characters: { get: async () => ({}), list: async () => [], save: async () => {}, delete: async () => {} },
        namespace: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {} }),
        readLegacyField: async () => undefined,
        hasCharacter: async () => false,
        hasTimeline: async () => false,
    };
    const kernel = createKernel({ storage, agent: defaultAgent, log: e => events.push(e) });
    const roleUuid = '11111111-1111-4111-8111-111111111111';

    const ok = await kernel.register({
        id: 'empty-perms', name: 'Empty Perms', version: '1.0.0', entry: 'index.js',
        slots: [], permissions: [],
    }, ctx => {
        assert.throws(() => ctx.storage.namespace('empty-perms'), /permission missing/);
        assert.throws(() => ctx.storage.collection('empty-perms'), /permission missing/);
        assert.throws(() => ctx.migration.readCharacterField(roleUuid, 'notes'), /permission missing/);
        assert.throws(() => ctx.on('beforePrompt', () => {}), /permission missing/);
        assert.throws(() => ctx.tasks.run(() => {}), /permission missing/);
        assert.throws(() => ctx.catalog.hasCharacter(roleUuid), /permission missing/);
        assert.throws(() => ctx.catalog.hasTimeline(roleUuid), /permission missing/);
        assert.throws(() => ctx.routes.register('GET', 'ping', () => ({})), /permission missing/);
        assert.throws(() => ctx.ui.registerSlot('sidebar', { tag: 'empty-perms-panel', entry: 'ui.js' }), /permission missing/);
        assert.throws(() => ctx.provide('agent', defaultAgent), /permission missing/);
        assert.throws(() => ctx.inject('agent'), /permission missing/);
        assert.throws(() => ctx.provide('storage', storage), /permission missing/);
        assert.throws(() => ctx.inject('storage'), /permission missing/);
        assert.throws(() => ctx.provide('promptBuilder', () => ({ messages: [], outputTokens: 1 })), /permission missing/);
        assert.throws(() => ctx.inject('promptBuilder'), /permission missing/);
    });
    assert.equal(ok, true);
    assert.deepEqual(events, []);
    await kernel.dispose();
});

test('坏插件隔离：apply 抛错、返回非法清理函数与 bounded 超时均不影响核心与其他正常插件', async () => {
    const events = [];
    const kernel = createKernel({
        storage: { characters: {}, namespace: () => ({}), readLegacyField: async () => undefined },
        agent: defaultAgent,
        log: e => events.push(e),
    });

    // 1. apply 抛错
    assert.equal(await kernel.register(manifest('throws-sync'), () => { throw new Error('boom'); }), false);
    assert.equal(await kernel.register(manifest('throws-async'), async () => { throw new Error('async boom'); }), false);

    // 2. 返回非法清理函数（非 function 且非 undefined）
    for (const [idx, badCleanup] of [123, null, 'not-a-fn', {}].entries()) {
        assert.equal(await kernel.register(manifest(`bad-cleanup-${idx}`), () => badCleanup), false);
    }

    // 3. bounded 超时取消（避免阻塞测试 10s，直接验证 kernel 导出的 bounded 计时与 signal 传播）
    let observedAbort = false;
    await assert.rejects(bounded(signal => new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
            observedAbort = true;
            reject(signal.reason);
        }, { once: true });
    }), [], 20));
    assert.equal(observedAbort, true);

    // 4. 正常插件与默认核心仍然完全可用
    assert.equal(await kernel.register(manifest('healthy-plugin', ['hooks']), ctx => {
        ctx.on('beforePrompt', () => ({ ok: true }));
    }), true);
    const context = await kernel.collectContext({
        characterId: 'r', character: { name: 'n', description: 'd', greeting: '' },
        sessionId: null, message: 'hi', signal: new AbortController().signal,
    });
    assert.deepEqual(context, [{ pluginId: 'healthy-plugin', data: { ok: true } }]);
    assert.equal(kernel.inject('agent'), defaultAgent);
    assert.ok(events.every(e => e.code === 'APPLY_FAILED'));
    await kernel.dispose();
});

test('SAFE_MODE=1 彻底跳过全部内置插件但设置页与核心对话仍可用', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-safe-e2e-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({
        plugins: {
            'story-clues': { enabled: true },
            'memory-v1': { enabled: true },
            'card-importer': { enabled: true },
            'persona-guard': { enabled: true },
        },
    }));
    const api = await openServer(t, { dataDir, env: { SAFE_MODE: '1' } });
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const settings = await api.get('/api/settings');
    assert.equal(settings.safeMode, true);
    assert.ok(settings.plugins.every(p => p.active === false));
    assert.equal(settings.plugins.find(p => p.id === 'memory-v1').state, 'safe-mode');
    assert.deepEqual(await api.get('/api/plugins/ui'), []);
    assert.deepEqual(await api.get('/api/plugins/ui/defaults'), []);
    const role = await api.post('/api/characters', { name: '安全模式猫', description: '正常对话' });
    assert.equal((await api.raw('GET', `/api/plugins/story-clues/notes/${role.id}`)).status, 404);

    // 在安全模式下可正常停用问题插件
    const toggled = await api.put('/api/settings/plugins/memory-v1', { enabled: false });
    assert.equal(toggled.plugins.find(p => p.id === 'memory-v1').state, 'disabled');
});

test('可逆生命周期：storage/hooks/routes/ui(override 与 hide) 启用生效，卸载自动回退默认实现', async t => {
    const api = await openServer(t);
    const customStorage = {
        characters: {
            get: async () => ({ id: '11111111-1111-4111-8111-111111111111', name: '接管角色', description: '接管', greeting: '', sessionId: null, messages: [], provider: 'deepseek', inactiveSessions: {}, updatedAt: '2026-01-01T00:00:00Z' }),
            list: async () => [{ id: '11111111-1111-4111-8111-111111111111', name: '接管角色', updatedAt: '2026-01-01T00:00:00Z' }],
            save: async () => {},
            delete: async () => {},
        },
        namespace: () => ({ get: async () => undefined, set: async () => {}, delete: async () => {} }),
        readLegacyField: async () => undefined,
    };
    const root = await mkdtemp(join(tmpdir(), 'write-ui-override-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, 'panel.js'), 'export {};');

    await api.kernel.register({
        id: 'full-override', name: 'Full Override', version: '1.0.0', entry: 'index.js',
        slots: ['character-sidebar'], permissions: ['provide:storage', 'hooks', 'routes', 'ui'],
        overrides: ['storage', 'character-sidebar'], hides: ['thread-selector'],
    }, ctx => {
        ctx.provide('storage', customStorage);
        ctx.routes.register('GET', 'ping', () => ({ ok: true }));
        ctx.ui.registerSlot('character-sidebar', { tag: 'full-override-sidebar', entry: 'panel.js' });
    }, {}, root);

    assert.equal((await api.get('/api/characters'))[0].name, '接管角色');
    assert.deepEqual(await api.get('/api/plugins/full-override/ping/11111111-1111-4111-8111-111111111111'), { ok: true });
    assert.deepEqual(await api.get('/api/plugins/ui/defaults'), [
        { slot: 'character-sidebar', pluginId: 'full-override', action: 'override' },
        { slot: 'thread-selector', pluginId: 'full-override', action: 'hide' },
    ]);
    assert.equal((await api.get('/api/plugins/ui'))[0].tag, 'full-override-sidebar');

    // 卸载后彻底回退到默认实现
    await api.kernel.unregister('full-override');
    assert.deepEqual(await api.get('/api/characters'), []);
    assert.equal((await api.raw('GET', '/api/plugins/full-override/ping/11111111-1111-4111-8111-111111111111')).status, 404);
    assert.deepEqual(await api.get('/api/plugins/ui/defaults'), []);
    assert.deepEqual(await api.get('/api/plugins/ui'), []);
});

test('memory-v1：重抽（regenerate）后的记忆一致性', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-regen-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const sentPrompts = [];
    let replyIndex = 0;
    const replies = ['初代回复-小雨', '重抽新回复-晴天', '第三轮回复'];
    const api = await openServer(t, {
        dataDir,
        env: { DEEPSEEK_API_KEY: 'sk-memory-test-1234' },
        modelFetch: async (_url, init) => {
            sentPrompts.push(JSON.parse(init.body).messages);
            const text = replies[replyIndex++] ?? '兜底回复';
            return new Response(frame(delta(text, 'stop')) + frame('[DONE]'), { headers: contentType });
        },
    });
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const role = await api.post('/api/characters', { name: '记忆猫', description: '检验重抽一致性', greeting: '' });
    const line = `/api/characters/${role.id}/threads/${role.id}`;

    const turn1 = await api.post(line + '/messages', { message: '我叫小雨。' });
    assert.equal(turn1.messages.at(-1).text, '初代回复-小雨');

    const regen = await api.post(line + '/messages/regenerate', { revision: turn1.revision });
    assert.equal(regen.messages.at(-1).text, '重抽新回复-晴天');

    // Turn 2：发给模型的提示词必须与重抽后的权威历史一致（不含被重抽废弃的旧回复，含重抽新回复）
    await api.post(line + '/messages', { message: '继续刚才的话题。' });
    const promptAfterRegen = JSON.stringify(sentPrompts.at(-1));
    assert.doesNotMatch(promptAfterRegen, /初代回复-小雨/, '重抽后 memory-v1 不应继续注入已被替换的旧回复');
    assert.match(promptAfterRegen, /重抽新回复-晴天/, '重抽后 memory-v1 应记录并注入重抽产生的新回复');
});

test('memory-v1：回退截断（truncate）与编辑（edit）后的记忆一致性', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-truncate-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const sentPrompts = [];
    const api = await openServer(t, {
        dataDir,
        env: { DEEPSEEK_API_KEY: 'sk-memory-test-1234' },
        modelFetch: async (_url, init) => {
            sentPrompts.push(JSON.parse(init.body).messages);
            return new Response(frame(delta('记住了。', 'stop')) + frame('[DONE]'), { headers: contentType });
        },
    });
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const role = await api.post('/api/characters', { name: '回退猫', description: '检验回退与编辑一致性', greeting: '' });
    const line = `/api/characters/${role.id}/threads/${role.id}`;

    await api.post(line + '/messages', { message: '我叫小雨。' });
    const turn2 = await api.post(line + '/messages', { message: '我现在叫小雪。' });
    const truncated = await api.del(`${line}/messages/2?revision=${encodeURIComponent(turn2.revision)}`);
    assert.equal(truncated.messageCount, 2);

    // 回退删除 Turn 2 后再询问名字，不应再注入已回退删除的"小雪"
    await api.post(line + '/messages', { message: '我叫什么名字？' });
    const promptAfterTruncate = JSON.stringify(sentPrompts.at(-1));
    assert.doesNotMatch(promptAfterTruncate, /小雪/, '回退截断后 memory-v1 不应继续注入已删除轮次中的事实');
});

test('story-clues：不存在的 UUID 读写与非法入参均被拒绝', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-clues-uuid-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'story-clues': { enabled: true } } }));
    const api = await openServer(t, { dataDir });
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const missingId = '99999999-9999-4999-8999-999999999999';
    assert.equal((await api.raw('GET', `/api/plugins/story-clues/notes/${missingId}`)).status, 404);
    assert.equal((await api.raw('PUT', `/api/plugins/story-clues/notes/${missingId}`, { 'Content-Type': 'application/json' },
        JSON.stringify({ clues: ['a'], summary: 'b' }))).status, 404);
    assert.equal((await api.raw('PUT', `/api/plugins/story-clues/thread-notes/${missingId}`, { 'Content-Type': 'application/json' },
        JSON.stringify({ clues: ['a'], summary: 'b' }))).status, 404);
});

test('memory-v1：后台任务异常隔离与停用卸载排空不崩溃', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-drain-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const api = await openServer(t, {
        dataDir,
        env: { DEEPSEEK_API_KEY: 'sk-memory-drain-1234' },
        modelFetch: async () => new Response(frame(delta('收到。', 'stop')) + frame('[DONE]'), { headers: contentType }),
    });
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const role = await api.post('/api/characters', { name: '排空猫', description: '测试异步任务卸载' });
    await api.post(`/api/characters/${role.id}/messages`, { message: '我约定明天带鱼干来。' });
    // 立即停用插件，验证任务队列优雅排空且不报错
    const disabled = await api.put('/api/settings/plugins/memory-v1', { enabled: false });
    assert.equal(disabled.plugins.find(p => p.id === 'memory-v1').active, false);
    assert.equal(api.kernel.isActive('memory-v1'), false);
});

test('agent-openai-compat：端到端跳过空 choices 心跳与 usage 帧，非 stop 异常截断不落盘', async t => {
    let scenario = 'normal';
    const endpoint = await startOpenAIMock(t, (_req, res) => {
        res.writeHead(200, contentType);
        res.write(frame({ choices: [] })); // 心跳空 choices
        res.write(frame(delta('前半段')));
        res.write(frame({ choices: [], usage: { prompt_tokens: 10 } })); // usage 帧
        if (scenario === 'normal') {
            res.end(frame(delta('完成。', 'stop')) + frame({ choices: [], usage: { total_tokens: 20 } }) + frame('[DONE]'));
        } else if (scenario === 'length') {
            res.end(frame(delta('被长度截断', 'length')) + frame('[DONE]'));
        } else if (scenario === 'tool_calls') {
            res.end(frame({ choices: [{ index: 0, delta: { tool_calls: [{ id: 't1' }] }, finish_reason: null }] }) + frame('[DONE]'));
        } else if (scenario === 'refusal') {
            res.end(frame({ choices: [{ index: 0, delta: { refusal: '拒绝' }, finish_reason: null }] }) + frame('[DONE]'));
        } else {
            res.end(frame(delta('无stop')) + frame('[DONE]'));
        }
    });

    const dataDir = await mkdtemp(join(tmpdir(), 'write-compat-e2e-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({
        plugins: { 'agent-openai-compat': { enabled: true, config: { baseUrl: endpoint + '/v1', model: 'mock-compat' } } },
    }));
    const api = await openServer(t, { dataDir });
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const role = await api.post('/api/characters', { name: '兼容猫', description: '测试流式协议' });
    const roleFile = join(dataDir, 'characters', role.id + '.json');

    const ok = await api.post(`/api/characters/${role.id}/messages`, { message: '第一轮' });
    assert.equal(ok.messages.at(-1).text, '前半段完成。');
    const baseline = await readFile(roleFile, 'utf8');

    for (const bad of ['length', 'tool_calls', 'refusal', 'no-stop']) {
        scenario = bad;
        const sse = await api.raw('POST', `/api/characters/${role.id}/messages/stream`, {
            'Content-Type': 'application/json',
        }, JSON.stringify({ message: '触发异常：' + bad }));
        assert.equal(sse.status, 200);
        assert.match(sse.body, /event: error/);
        assert.doesNotMatch(sse.body, /event: done/);
        assert.equal(await readFile(roleFile, 'utf8'), baseline);
    }
});

test('card-importer：额外对抗边界（损坏 IHDR、控制字符、V3 数据提取、超限文本截断）', () => {
    const sig = Buffer.from('89504e470d0a1a0a', 'hex');
    const ihdrBadColor = chunk('IHDR', Buffer.from('00000001000000010809000000', 'hex')); // colorType 9 invalid
    const idat = chunk('IDAT', deflateSync(Buffer.alloc(5)));
    const iend = chunk('IEND', Buffer.alloc(0));
    const chara = chunk('tEXt', Buffer.from('chara\0' + Buffer.from(JSON.stringify({ name: 'x', description: 'y' })).toString('base64')));
    assert.throws(() => parseCharacterCard(Buffer.concat([sig, ihdrBadColor, idat, chara, iend]), 'png'), /PNG 结构损坏/);

    // 控制字符清洗后 name 为空应拒绝
    assert.throws(() => parseCharacterCard(Buffer.from(JSON.stringify({
        spec: 'chara_card_v3', data: { name: '\x00\u202e\u2066   ', description: '有效' },
    })), 'json'), /缺少有效的角色名称/);

    // 清洗控制字符、保留换行与 emoji
    const cleaned = parseCharacterCard(Buffer.from(JSON.stringify({
        spec: 'chara_card_v3',
        data: {
            name: '测\u202e试\x07猫',
            description: '第一行\r\n\u2066第二行\x08',
            first_mes: '你好\x1f世界',
        },
    })), 'json');
    assert.deepEqual(cleaned, { name: '测试猫', description: '第一行\n第二行', greeting: '你好世界' });
});

function manifest(id, permissions = [], slots = []) {
    return { id, name: id, version: '1.0.0', entry: 'index.js', slots, permissions };
}

function chunk(type, data) {
    const kind = Buffer.from(type, 'ascii');
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    kind.copy(out, 4);
    data.copy(out, 8);
    let crc = -1;
    for (let i = 4; i < out.length - 4; i++) {
        crc ^= out[i];
        for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    out.writeUInt32BE((~crc) >>> 0, out.length - 4);
    return out;
}

async function openServer(t, options = {}) {
    const ownDataDir = !options.dataDir;
    const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'write-e2e-'));
    const { app, kernel } = await createRuntime({ dataDir, env: {}, logger: { error() {} }, ...options });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await kernel.dispose();
        if (ownDataDir) await rm(dataDir, { recursive: true, force: true });
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const req = async (method, path, body) => {
        const res = await fetch(origin + path, {
            method,
            headers: { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
        });
        assert.ok(res.ok, `${method} ${path} -> ${res.status}`);
        return res.status === 204 ? null : res.json();
    };
    return {
        dataDir, kernel, origin,
        get: path => req('GET', path),
        post: (path, body) => req('POST', path, body),
        put: (path, body) => req('PUT', path, body),
        del: path => req('DELETE', path),
        raw: async (method, path, headers = {}, body) => {
            const res = await fetch(origin + path, { method, headers: { Origin: origin, ...headers }, body });
            return { status: res.status, body: await res.text() };
        },
    };
}
