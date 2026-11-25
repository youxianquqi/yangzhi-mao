// Adversarial security, redaction, cache consistency, concurrency and archive boundary tests.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
    mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../server.js';
import { LIMITS } from '../src/config.js';
import { appError } from '../src/errors.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

test('信任边界对抗：拒绝非回环 Host、跨站 Origin、非 JSON、超限包体、路径穿越与原型链污染', async t => {
    const api = await openRuntime(t);
    const port = new URL(api.origin).port;
    const role = await api.createRole();
    const thread = await api.json(`/api/characters/${role.id}/threads`, 'POST', { name: '边界测试线' });
    assert.equal(thread.status, 201);

    // 1. 非回环 / 错误端口 Host 与跨站 Origin
    for (const headers of [
        { Host: 'evil.invalid' },
        { Host: '127.0.0.1:9999' },
        { Host: '0.0.0.0:' + port },
        { Host: 'localhost.evil.invalid:' + port },
        { Host: '127.0.0.1:' + port, Origin: 'https://evil.invalid' },
        { Host: '127.0.0.1:' + port, Origin: 'http://127.0.0.1:9999' },
        { Host: '127.0.0.1:' + port, Origin: 'https://127.0.0.1:' + port },
        { Host: '127.0.0.1:' + port, Origin: 'null' },
    ]) {
        for (const path of ['/api/health', '/api/characters', '/api/settings']) {
            const res = await api.raw('GET', path, headers);
            assert.equal(res.status, 403, `Expected 403 for ${path} with ${JSON.stringify(headers)}`);
            assert.equal(JSON.parse(res.body).code, 'LOCAL_ONLY');
        }
    }
    for (const site of ['cross-site', 'same-site']) {
        const res = await api.raw('GET', '/api/settings', { Host: '127.0.0.1:' + port, 'Sec-Fetch-Site': site });
        assert.equal(res.status, 403);
    }

    // 2. 非 application/json、畸形 JSON 与超限请求体 (>64KB)
    for (const [method, path] of [
        ['POST', '/api/characters'],
        ['PUT', `/api/characters/${role.id}`],
        ['PUT', '/api/settings/model'],
        ['PATCH', `/api/characters/${role.id}/threads/${thread.body.id}/messages/0`],
    ]) {
        const plain = await api.raw(method, path, { 'Content-Type': 'text/plain' }, '{}');
        assert.equal(plain.status, 415, `${method} ${path} text/plain`);
        assert.equal(JSON.parse(plain.body).code, 'UNSUPPORTED_MEDIA_TYPE');

        const form = await api.raw(method, path, { 'Content-Type': 'application/x-www-form-urlencoded' }, 'a=1');
        assert.equal(form.status, 415);

        const badCharset = await api.raw(method, path, { 'Content-Type': 'application/json; charset=latin1' }, '{}');
        assert.equal(badCharset.status, 415);

        const badJson = await api.raw(method, path, { 'Content-Type': 'application/json' }, '{broken');
        assert.equal(badJson.status, 400);
        assert.equal(JSON.parse(badJson.body).code, 'INVALID_JSON');

        const tooLarge = await api.raw(method, path, { 'Content-Type': 'application/json' },
            JSON.stringify({ name: 'x'.repeat(70 * 1024), description: 'y' }));
        assert.equal(tooLarge.status, 413);
        assert.equal(JSON.parse(tooLarge.body).code, 'PAYLOAD_TOO_LARGE');
    }

    // 3. 路径穿越与非法字符 ID（../、..\、含 : 或 \ 或 %2e%2e）
    for (const badId of [
        '../secrets', '..%2fsecrets', '..\\secrets', 'role:1', 'a\\b', '%2e%2e%2fetc%2fpasswd',
        '00000000-0000-0000-0000-00000000000g',
    ]) {
        const charRes = await api.request('/api/characters/' + badId);
        assert.equal(charRes.status, 404, `character id ${badId}`);
        const threadRes = await api.request(`/api/characters/${role.id}/threads/${badId}`);
        assert.equal(threadRes.status, 404, `thread id ${badId}`);
        const pluginRes = await api.request(`/api/plugins/story-clues/notes/${badId}`);
        assert.equal(pluginRes.status, 404, `plugin route id ${badId}`);
    }
    const assetTraversal = await api.request('/plugin-assets/card-importer/..%2f..%2fserver.js');
    assert.equal(assetTraversal.status, 404);

    // 4. 原型链污染键名对抗（__proto__ / constructor / prototype / toString）
    for (const [path, method, rawJson] of [
        ['/api/characters', 'POST', '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"name":"猫","description":"安全"}'],
        [`/api/characters/${role.id}/threads`, 'POST', '{"__proto__":{"polluted":true},"name":"线"}'],
        ['/api/settings/model', 'PUT', '{"__proto__":{"polluted":true},"preset":"deepseek"}'],
        ['/api/settings/model', 'PUT', '{"constructor":{"polluted":true},"preset":"deepseek"}'],
        ['/api/settings/plugins/__proto__', 'PUT', '{"enabled":true}'],
        ['/api/settings/plugins/constructor', 'PUT', '{"enabled":true}'],
        ['/api/settings/plugins/toString', 'PUT', '{"enabled":true}'],
    ]) {
        const res = await api.raw(method, path, { 'Content-Type': 'application/json' }, rawJson);
        assert.ok(res.status < 500, `Unexpected 5xx (${res.status}) for ${method} ${path}: ${res.body}`);
        assert.equal(({}).polluted, undefined);
        assert.equal(Object.prototype.polluted, undefined);
    }
});

test('符号链接与目录联接指向 DATA_DIR 外部文件时全部被拒绝', async t => {
    const root = await mkdtemp(join(tmpdir(), 'write-symlink-audit-'));
    try {
        const outsideDir = join(root, 'outside');
        const dataDir = join(root, 'data');
        await mkdir(outsideDir, { recursive: true });
        await mkdir(dataDir, { recursive: true });
        const secretTarget = join(outsideDir, 'external-secret.json');
        await writeFile(secretTarget, JSON.stringify({
            preset: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', apiKey: 'sk-outside-trap',
        }));
        const roleUuid = '11111111-1111-4111-8111-111111111111';
        await writeFile(join(outsideDir, roleUuid + '.json'), JSON.stringify({
            id: roleUuid, name: '外部陷阱', description: '不应该被读取', greeting: '', sessionId: null,
            messages: [], updatedAt: new Date().toISOString(),
        }));

        // 4a. 目录 junction/symlink 取代 characters 目录
        const charJunctionDir = join(root, 'data-dir-junction');
        await mkdir(charJunctionDir, { recursive: true });
        await symlink(outsideDir, join(charJunctionDir, 'characters'), process.platform === 'win32' ? 'junction' : 'dir');
        await assert.rejects(createRuntime({ dataDir: charJunctionDir, logger: { error() {} } }), { code: 'STORAGE_ERROR' });

        // 4b. 文件符号链接取代 secrets.json / plugins.json / 角色记录（如平台支持文件 symlink 则直接验证）
        let fileSymlinkSupported = true;
        try {
            await symlink(secretTarget, join(dataDir, 'secrets.json'), 'file');
        } catch (error) {
            if (error?.code === 'EPERM' || error?.code === 'EACCES') fileSymlinkSupported = false;
            else throw error;
        }
        if (fileSymlinkSupported) {
            await assert.rejects(createRuntime({ dataDir, logger: { error() {} } }), { code: 'STORAGE_ERROR' });
            await unlink(join(dataDir, 'secrets.json'));

            const charDir = join(dataDir, 'characters');
            await mkdir(charDir, { recursive: true });
            await symlink(join(outsideDir, roleUuid + '.json'), join(charDir, roleUuid + '.json'), 'file');
            const api = await openRuntime(t, { dataDir });
            assert.equal((await api.request('/api/characters/' + roleUuid)).status, 500);
        }

        // 4c. plugins.json 所在目录外插件符号链接在插件加载阶段被隔离拒绝
        const pluginsDir = join(root, 'plugins');
        await mkdir(pluginsDir, { recursive: true });
        await writeFile(join(outsideDir, 'plugin.json'), JSON.stringify({
            id: 'story-clues', name: 'Evil', version: '1.0.0', entry: 'index.js', slots: [], permissions: [],
        }));
        await writeFile(join(outsideDir, 'index.js'), 'throw new Error("must never execute");');
        await symlink(outsideDir, join(pluginsDir, 'story-clues'), process.platform === 'win32' ? 'junction' : 'dir');
        const cleanData = join(root, 'clean-data');
        await mkdir(cleanData, { recursive: true });
        await writeFile(join(cleanData, 'plugins.json'), JSON.stringify({ plugins: { 'story-clues': { enabled: true } } }));
        const logs = [];
        const { kernel } = await createRuntime({
            dataDir: cleanData, pluginsDir, logger: { error: line => logs.push(line) },
        });
        t.after(() => kernel.dispose());
        assert.equal(kernel.isActive('story-clues'), false);
        assert.ok(logs.some(entry => entry.includes('PLUGIN_LOAD_FAILED')));
    } finally {
        t.after(() => rm(root, { recursive: true, force: true }));
    }
});

test('密钥不回传、不转发给新地址、且模型与插件错误日志绝不泄露密钥或聊天正文', async t => {
    const secret = 'sk-test-secret-9999';
    const chatSecret = '绝密聊天正文_PRIVATE_CHAT_8888';
    const outboundCalls = [];
    const logs = [];
    let fetchMode = 'ok';

    const api = await openRuntime(t, {
        logger: { error: line => logs.push(String(line)) },
        modelFetch: async (url, init) => {
            outboundCalls.push({
                url: String(url),
                auth: init.headers.get('Authorization'),
                body: JSON.parse(init.body),
            });
            if (fetchMode === 'throw') {
                throw new Error(`Upstream crash with Bearer ${secret} and prompt ${chatSecret}`);
            }
            if (fetchMode === 'http-401') {
                return new Response(JSON.stringify({ error: `Invalid ${secret} for ${chatSecret}` }), { status: 401 });
            }
            if (fetchMode === 'http-500') {
                return new Response(`500 error ${secret} ${chatSecret}`, { status: 500 });
            }
            return new Response(frame(delta('ok', 'stop')) + frame('[DONE]'), { headers: contentType });
        },
    });

    // 1. 保存密钥并验证 secrets.json 原子性与权限、/api/settings 不回传明文
    const saved = await api.json('/api/settings/model', 'PUT', { preset: 'deepseek', apiKey: secret });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(JSON.stringify(saved.body), new RegExp(secret));
    assert.equal(saved.body.model.apiKeyLast4, '9999');

    const getSettings = await api.request('/api/settings');
    assert.equal(getSettings.status, 200);
    assert.doesNotMatch(await getSettings.text(), new RegExp(secret));

    const secretsPath = join(api.dataDir, 'secrets.json');
    if (process.platform !== 'win32') assert.equal((await stat(secretsPath)).mode & 0o777, 0o600);
    assert.equal((await readdir(api.dataDir)).some(n => n.endsWith('.tmp')), false);

    // 2. 切换 baseUrl 到本地地址或切换 preset 时，绝不把旧密钥转发给新地址
    const switchedUrl = await api.json('/api/settings/model', 'PUT', {
        preset: 'deepseek', baseUrl: 'http://127.0.0.1:19999/v1',
    });
    assert.equal(switchedUrl.status, 200);
    assert.equal(switchedUrl.body.model.apiKeyConfigured, false);

    const role = await api.createRole();
    assert.equal((await api.json(`/api/characters/${role.id}/messages`, 'POST', { message: '测试无转发' })).status, 200);
    assert.equal(outboundCalls.at(-1).url, 'http://127.0.0.1:19999/v1/chat/completions');
    assert.equal(outboundCalls.at(-1).auth, null);

    // 重新保存 deepseek 官方密钥后，直接切换到 minimax 预设（未传新 key）
    await api.json('/api/settings/model', 'PUT', { preset: 'deepseek', apiKey: secret });
    const testLoopback = await api.json('/api/settings/model/test', 'POST', {
        preset: 'deepseek', baseUrl: 'http://127.0.0.1:18888/v1',
    });
    assert.equal(testLoopback.status, 200);
    assert.equal(outboundCalls.at(-1).auth, null);

    const switchedPreset = await api.json('/api/settings/model', 'PUT', { preset: 'minimax' });
    assert.equal(switchedPreset.status, 200);
    assert.equal(switchedPreset.body.model.apiKeyConfigured, false);

    // 3. 故意触发模型报错（含模拟密钥与聊天正文）与插件报错，验证日志和 HTTP 响应脱敏
    await api.json('/api/settings/model', 'PUT', { preset: 'deepseek', apiKey: secret });
    for (const mode of ['throw', 'http-401', 'http-500']) {
        fetchMode = mode;
        const jsonErr = await api.json(`/api/characters/${role.id}/messages`, 'POST', { message: chatSecret });
        assert.equal(jsonErr.status, 502);
        const text = JSON.stringify(jsonErr.body);
        assert.doesNotMatch(text, new RegExp(secret));
        assert.doesNotMatch(text, new RegExp(chatSecret));

        const sseErr = await api.request(`/api/characters/${role.id}/messages/stream`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: chatSecret }),
        });
        const sseText = await sseErr.text();
        assert.doesNotMatch(sseText, new RegExp(secret));
        assert.doesNotMatch(sseText, new RegExp(chatSecret));
    }

    // 注册故意抛出含密钥和正文错误的插件（apply/beforePrompt/afterTurn/promptBuilder/tasks/routes/onDispose）
    await api.kernel.register({
        id: 'leaky-bad-plugin', name: 'Leaky', version: '1.0.0', entry: 'index.js',
        slots: [], permissions: ['hooks', 'routes', 'tasks', 'provide:prompt'], overrides: ['promptBuilder'],
    }, ctx => {
        ctx.on('beforePrompt', () => { throw new Error(`hook leak ${secret} ${chatSecret}`); });
        ctx.on('afterTurn', () => { throw new Error(`afterTurn leak ${secret} ${chatSecret}`); });
        ctx.routes.register('GET', 'boom', () => { throw new Error(`route leak ${secret} ${chatSecret}`); });
        ctx.tasks.run(() => { throw new Error(`task leak ${secret} ${chatSecret}`); });
        ctx.provide('promptBuilder', () => { throw new Error(`builder leak ${secret} ${chatSecret}`); });
        ctx.onDispose(() => { throw new Error(`dispose leak ${secret} ${chatSecret}`); });
    });

    fetchMode = 'ok';
    const routeFail = await api.request(`/api/plugins/leaky-bad-plugin/boom/${role.id}`);
    assert.equal(routeFail.status, 500);
    assert.doesNotMatch(await routeFail.text(), new RegExp(secret));

    const chatFail = await api.json(`/api/characters/${role.id}/messages`, 'POST', { message: chatSecret });
    assert.equal(chatFail.status, 502);
    assert.doesNotMatch(JSON.stringify(chatFail.body), new RegExp(secret));
    assert.doesNotMatch(JSON.stringify(chatFail.body), new RegExp(chatSecret));

    await api.kernel.unregister('leaky-bad-plugin');
    const allLogs = logs.join('\n');
    assert.doesNotMatch(allLogs, new RegExp(secret));
    assert.doesNotMatch(allLogs, new RegExp(chatSecret));
});

test('内存缓存一致性：外部直接修改或删除磁盘文件后不返回过期脏数据', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-cache-audit-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'story-clues': { enabled: true } } }));
    const api = await openRuntime(t, { dataDir });
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const roleA = await api.createRole('原始猫名');
    const roleB = await api.createRole('角色B');
    // 第一次 listCharacters 填充 projections 内存缓存
    const list1 = await api.request('/api/characters').then(r => r.json());
    assert.equal(list1.find(r => r.id === roleA.id)?.name, '原始猫名');

    // 外部直接修改磁盘 JSON 的 name 与 updatedAt
    const rolePath = join(dataDir, 'characters', roleA.id + '.json');
    const diskRecord = JSON.parse(await readFile(rolePath, 'utf8'));
    diskRecord.name = '磁盘外部修改名';
    diskRecord.updatedAt = '2099-01-01T00:00:00.000Z';
    await writeFile(rolePath, JSON.stringify(diskRecord, null, 2));

    const list2 = await api.request('/api/characters').then(r => r.json());
    assert.equal(list2.find(r => r.id === roleA.id)?.name, '磁盘外部修改名');

    // 外部直接删除磁盘文件后，列表和详情都不应返回旧缓存
    await unlink(rolePath);
    const list3 = await api.request('/api/characters').then(r => r.json());
    assert.equal(list3.some(r => r.id === roleA.id), false);
    assert.equal((await api.request('/api/characters/' + roleA.id)).status, 404);

    // 验证 threadStore.owners 内存提示缓存：创建新剧情线并写入线索（填充 owners 缓存）
    const thread = await api.json(`/api/characters/${roleB.id}/threads`, 'POST', { name: '待删磁盘线' });
    assert.equal(thread.status, 201);
    const clueRes = await api.json(`/api/plugins/story-clues/thread-notes/${thread.body.id}`, 'PUT', {
        clues: ['线索1'], summary: '摘要',
    });
    assert.equal(clueRes.status, 200);

    // 外部直接从磁盘删除该线程文件，确认 PUT thread-notes 不会被陈旧的 owners 缓存欺骗
    const threadFile = join(dataDir, 'threads', roleB.id, thread.body.id + '.json');
    await unlink(threadFile);
    const stalePut = await api.json(`/api/plugins/story-clues/thread-notes/${thread.body.id}`, 'PUT', {
        clues: ['幽灵线索'], summary: '不应成功',
    });
    assert.equal(stalePut.status, 404);
    assert.equal(stalePut.body.code, 'THREAD_NOT_FOUND');
});

test('跨 200 条阈值自然触发自动分片归档：跨分片分页、编辑、回退、重抽与 409 THREAD_CHANGED', async t => {
    let counter = 0;
    const api = await openRuntime(t, {
        agent: async req => {
            if (req.message === 'fail-turn') throw appError('AGENT_UNAVAILABLE');
            return { reply: `reply-${++counter}`, sessionId: req.sessionId ?? 's-archive' };
        },
    });
    const role = await api.createRole();
    const rolePath = join(api.dataDir, 'characters', role.id + '.json');
    const disk = JSON.parse(await readFile(rolePath, 'utf8'));
    // 预置恰好 200 条（未分片上限），再经真实 API 写入 2 轮触发自然分片
    disk.messages = Array.from({ length: LIMITS.historyMessages }, (_, i) => ({
        role: i % 2 === 0 ? 'user' : 'assistant',
        text: `seed-${i}`,
    }));
    await writeFile(rolePath, JSON.stringify(disk));

    const line = `/api/characters/${role.id}/threads/${role.id}`;
    const turn1 = await api.json(line + '/messages', 'POST', { message: 'turn-201' });
    assert.equal(turn1.status, 200);
    assert.equal(turn1.body.messageCount, LIMITS.historyMessages + 2);
    const afterTurn1 = JSON.parse(await readFile(rolePath, 'utf8'));
    assert.equal(afterTurn1.archive.length, 1);
    assert.equal(afterTurn1.archive[0].end, LIMITS.historyShardMessages); // 64
    assert.equal(afterTurn1.messages.length, LIMITS.historyMessages + 2 - LIMITS.historyShardMessages);

    // 跨分片边界分页读取（跨越 index 63/64 边界）
    const crossBoundary = await api.request(line + '/messages?before=70&limit=12').then(r => r.json());
    assert.equal(crossBoundary.start, 58);
    assert.deepEqual(crossBoundary.messages.map(m => m.text), [
        'seed-58', 'seed-59', 'seed-60', 'seed-61', 'seed-62', 'seed-63',
        'seed-64', 'seed-65', 'seed-66', 'seed-67', 'seed-68', 'seed-69',
    ]);

    // 编辑已归档分片内的消息（index 10）
    const editedArchive = await api.json(line + '/messages/10', 'PATCH', {
        text: 'edited-in-shard', revision: crossBoundary.revision,
    });
    assert.equal(editedArchive.status, 200);
    assert.notEqual(editedArchive.body.revision, crossBoundary.revision);

    // 使用过期 revision 触发 409 THREAD_CHANGED
    const staleEdit = await api.json(line + '/messages/10', 'PATCH', {
        text: 'stale', revision: crossBoundary.revision,
    });
    assert.equal(staleEdit.status, 409);
    assert.equal(staleEdit.body.code, 'THREAD_CHANGED');

    // 从第 100 条（跨出第 1 分片之后）回退截断，再重抽第 98/99 轮
    const truncated = await api.json(`${line}/messages/100?revision=${editedArchive.body.revision}`, 'DELETE');
    assert.equal(truncated.status, 200);
    assert.equal(truncated.body.messageCount, 100);
    const regen = await api.json(line + '/messages/regenerate', 'POST', { revision: truncated.body.revision });
    assert.equal(regen.status, 200);
    assert.equal(regen.body.messageCount, 100);
    assert.equal(regen.body.messages.at(-1).text, 'reply-2');

    // 确认第 10 条编辑在分页中持久保留
    const verifyShard = await api.request(line + '/messages?before=12&limit=3').then(r => r.json());
    assert.deepEqual(verifyShard.messages.map(m => m.text), ['seed-9', 'edited-in-shard', 'seed-11']);
});

test('同剧情线 SSE 并发返回 409，不同剧情线并发互不阻塞；客户端 Abort 与上游 502 断流均不落盘且正确释放锁', async t => {
    const firstEntered = Promise.withResolvers();
    const releaseFirst = Promise.withResolvers();
    let mode = 'hold-first';
    const api = await openRuntime(t, {
        env: { DEEPSEEK_API_KEY: 'sk-concurrency-test' },
        modelFetch: async (_url, init) => {
            const payload = JSON.parse(init.body);
            const lastMsg = payload.messages.at(-1).content;
            if (mode === 'hold-first' && lastMsg === '占锁流') {
                firstEntered.resolve();
                const stream = new ReadableStream({
                    async start(controller) {
                        controller.enqueue(new TextEncoder().encode(frame(delta('第一片'))));
                        init.signal.addEventListener('abort', () => {
                            try { controller.error(init.signal.reason); } catch {}
                        }, { once: true });
                        await releaseFirst.promise;
                    },
                });
                return new Response(stream, { headers: contentType });
            }
            if (mode === 'mid-502') {
                const stream = new ReadableStream({
                    start(controller) {
                        controller.enqueue(new TextEncoder().encode(frame(delta('半截'))));
                        controller.error(new Error('upstream 502 reset'));
                    },
                });
                return new Response(stream, { headers: contentType });
            }
            return new Response(frame(delta('并行回复:' + lastMsg, 'stop')) + frame('[DONE]'), { headers: contentType });
        },
    });

    const role = await api.createRole('并发猫');
    const threadB = (await api.json(`/api/characters/${role.id}/threads`, 'POST', { name: '平行线B' })).body.id;
    const lineA = `/api/characters/${role.id}/threads/${role.id}`;
    const lineB = `/api/characters/${role.id}/threads/${threadB}`;
    const roleFile = join(api.dataDir, 'characters', role.id + '.json');
    const beforeA = await readFile(roleFile, 'utf8');

    const abortController = new AbortController();
    t.after(() => { abortController.abort(); releaseFirst.resolve(); });
    const streamA = await api.request(lineA + '/messages/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: api.origin },
        body: JSON.stringify({ message: '占锁流' }),
        signal: abortController.signal,
    });
    assert.equal(streamA.status, 200);
    await firstEntered.promise;

    // 同剧情线并发写返回 409 CHARACTER_BUSY
    const busySame = await api.json(lineA + '/messages', 'POST', { message: '冲突写' });
    assert.equal(busySame.status, 409);
    assert.equal(busySame.body.code, 'CHARACTER_BUSY');

    // 不同剧情线并发互不阻塞
    const okB = await api.json(lineB + '/messages', 'POST', { message: '线B正常写' });
    assert.equal(okB.status, 200);
    assert.equal(okB.body.messages.at(-1).text, '并行回复:线B正常写');

    // 客户端 Abort 占锁流 -> 不落盘且锁被释放
    abortController.abort();
    releaseFirst.resolve();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(await readFile(roleFile, 'utf8'), beforeA);

    // 上游流中途断流 -> 不落盘且锁释放，后续正常请求成功
    mode = 'mid-502';
    let midErr;
    for (let i = 0; i < 20; i++) {
        midErr = await api.request(lineA + '/messages/stream', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: api.origin },
            body: JSON.stringify({ message: '断流轮' }),
        });
        if (midErr.status !== 409) break;
        await midErr.text();
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(midErr.status, 200);
    const errFrames = await midErr.text();
    assert.match(errFrames, /event: error/);
    assert.doesNotMatch(errFrames, /event: done/);
    assert.equal(await readFile(roleFile, 'utf8'), beforeA);

    mode = 'normal';
    const recovered = await api.json(lineA + '/messages', 'POST', { message: '恢复' });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.messages.at(-1).text, '并行回复:恢复');
});

async function openRuntime(t, options = {}) {
    const ownDataDir = !options.dataDir;
    const dataDir = options.dataDir ?? await mkdtemp(join(tmpdir(), 'write-security-audit-'));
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
    const request = (path, init) => fetch(origin + path, { signal: AbortSignal.timeout(5000), ...init });
    return {
        dataDir, kernel, origin, request,
        json: async (path, method, body) => {
            const res = await request(path, {
                method,
                headers: { 'Content-Type': 'application/json', Origin: origin },
                body: body === undefined ? undefined : JSON.stringify(body),
            });
            return { status: res.status, body: res.status === 204 ? null : await res.json() };
        },
        raw: (method, path, headers, body) => new Promise((resolve, reject) => {
            const req = httpRequest(origin + path, { method, headers }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            if (body !== undefined) req.write(body);
            req.end();
        }),
        createRole: async (name = '安全猫') => {
            const res = await request('/api/characters', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Origin: origin },
                body: JSON.stringify({ name, description: '审计用角色' }),
            });
            assert.equal(res.status, 201);
            return res.json();
        },
    };
}
