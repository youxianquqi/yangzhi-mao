// A real settings/role/thread/plugin integration using a local, credential-free model mock.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../server.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

test('默认线保留旧角色笔记；两条线独立，DeepSeek / MiniMax 每次读取最新已保存线索', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-thread-clues-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'story-clues': { enabled: true } } }));
    const upstream = [];
    const { app, kernel } = await createRuntime({
        dataDir, env: {}, logger: { error() {} },
        modelFetch: async (_url, init) => {
            upstream.push(JSON.parse(init.body).messages[0].content);
            return new Response(frame(delta('已记下。')) + frame(delta(undefined, 'stop')) + frame('[DONE]'), { headers: contentType });
        },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        });
        await kernel.dispose();
        await rm(dataDir, { recursive: true, force: true });
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    async function api(path, method, data) {
        const res = await fetch(origin + '/api' + path, {
            method, ...(data ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {}),
        });
        assert.ok(res.ok, res.status + ' ' + path);
        return res.json();
    }
    const role = await api('/characters', 'POST', { name: '书房猫', description: '调查线索。' });
    const roles = '/characters/' + role.id;
    const legacyRoute = '/plugins/story-clues/notes/' + role.id;
    const thread = await api(roles + '/threads', 'POST', { name: '镜厅' });
    const threadRoute = '/plugins/story-clues/thread-notes/' + thread.id;
    const line = roles + '/threads/' + thread.id;
    const messages = line + '/messages';
    await api(legacyRoute, 'PUT', { clues: ['旧角色线索'], summary: '旧默认线' });
    assert.deepEqual(await api(threadRoute), { clues: [], summary: '' });
    assert.equal((await api(legacyRoute)).summary, '旧默认线');

    for (const preset of ['deepseek', 'minimax']) {
        await api('/settings/model', 'PUT', { preset, apiKey: 'fixture-not-a-token' });
        const initialNote = preset + ' 雨伞';
        const revisedNote = preset + ' 红灯';
        await api(threadRoute, 'PUT', { clues: ['镜厅线索'], summary: initialNote });
        const first = await api(messages, 'POST', { message: '第一轮' });
        assert.match(upstream.at(-1), new RegExp(initialNote));
        assert.doesNotMatch(upstream.at(-1), /旧角色线索/);
        await api(threadRoute, 'PUT', { clues: ['更新线索'], summary: revisedNote });
        const second = await api(messages, 'POST', { message: '第二轮' });
        assert.equal(first.sessionId, second.sessionId);
        assert.match(upstream.at(-1), new RegExp(revisedNote));
        assert.match(upstream.at(-1), /更新线索/);
        assert.doesNotMatch(upstream.at(-1), new RegExp(initialNote));
        await api(roles + '/threads/' + role.id + '/messages', 'POST', { message: '默认线对话' });
        assert.match(upstream.at(-1), /旧角色线索/);
        assert.doesNotMatch(upstream.at(-1), /更新线索/);
    }

    // Authored notes are independent of history edits and truncation.
    const savedNotes = await api(threadRoute);
    const { revision } = await api(line);
    const edited = await api(messages + '/0', 'PATCH', { text: '修改第一轮', revision });
    await api(messages + '/0?revision=' + edited.revision, 'DELETE');
    assert.deepEqual(await api(threadRoute), savedNotes);

    const removed = await fetch(origin + '/api' + line, { method: 'DELETE' });
    assert.equal(removed.status, 204);
    assert.deepEqual(await api(threadRoute), { clues: [], summary: '' });
    assert.equal((await api(legacyRoute)).summary, '旧默认线');
});

test('PUT thread-notes 校验剧情线存在性，拒绝向不存在的随机 UUID 写入孤立文件', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-orphan-clues-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'story-clues': { enabled: true } } }));
    const { app, kernel } = await createRuntime({
        dataDir, env: {}, logger: { error() {} },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
        });
        await kernel.dispose();
        await rm(dataDir, { recursive: true, force: true });
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const fakeThreadId = '00000000-0000-0000-0000-000000000000';
    const fakeRoute = origin + '/api/plugins/story-clues/thread-notes/' + fakeThreadId;

    const res = await fetch(fakeRoute, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clues: ['虚构线索'], summary: '幽灵剧情线' }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.code, 'THREAD_NOT_FOUND');

    // 确认未向存储目录落盘孤立文件
    const pluginStoreDir = join(dataDir, 'plugin-data', 'story-clues');
    const files = await readdir(pluginStoreDir).catch(() => []);
    assert.equal(files.includes('thread-' + fakeThreadId + '.json'), false);

    // 角色创建后若删除了默认剧情线，确认向该角色 ID 的 thread-notes 写入也会被拒绝 (404)
    const roleRes = await fetch(origin + '/api/characters', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '无默认线猫', description: '测试用' }),
    });
    assert.equal(roleRes.status, 201);
    const role = await roleRes.json();
    const extraThreadRes = await fetch(origin + '/api/characters/' + role.id + '/threads', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '保留剧情线' }),
    });
    assert.equal(extraThreadRes.status, 201);
    const extra = await extraThreadRes.json();
    const deletedDefaultRoute = origin + '/api/plugins/story-clues/thread-notes/' + role.id;
    const legacyRoute = origin + '/api/plugins/story-clues/notes/' + role.id;
    const extraRoute = origin + '/api/plugins/story-clues/thread-notes/' + extra.id;
    const notes = { clues: ['保留额外线索'], summary: '历史独立' };
    async function save(url) {
        const response = await fetch(url, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(notes),
        });
        assert.equal(response.status, 200);
    }
    await save(legacyRoute);
    await save(deletedDefaultRoute);
    await save(extraRoute);

    const deleteDefaultThread = await fetch(origin + '/api/characters/' + role.id + '/threads/' + role.id, {
        method: 'DELETE',
    });
    assert.equal(deleteDefaultThread.status, 204);

    const writeDeletedRes = await fetch(deletedDefaultRoute, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clues: ['已删默认线'], summary: '不应写入' }),
    });
    assert.equal(writeDeletedRes.status, 404);
    assert.equal((await writeDeletedRes.json()).code, 'THREAD_NOT_FOUND');
    assert.deepEqual(await (await fetch(deletedDefaultRoute)).json(), { clues: [], summary: '' });
    assert.deepEqual(await (await fetch(legacyRoute)).json(), notes);
    assert.deepEqual(await (await fetch(extraRoute)).json(), notes);

    const deletedRole = await fetch(origin + '/api/characters/' + role.id, { method: 'DELETE' });
    assert.equal(deletedRole.status, 204);
    assert.deepEqual(await (await fetch(extraRoute)).json(), { clues: [], summary: '' });
    const afterDelete = await readdir(pluginStoreDir);
    assert.equal(afterDelete.includes(role.id + '.json'), false);
});
