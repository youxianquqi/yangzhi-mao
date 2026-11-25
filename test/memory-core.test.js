import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRuntime } from '../server.js';
import { createPluginCollections } from '../src/plugin-collection.js';
import { createMemoryCore } from '../plugins/memory-v1/core.js';
import { createMemoryStore } from '../plugins/memory-v1/store.js';

test('an injected synchronous decision is previewed but written only in the completed raw turn transaction', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-semantic-core-'));
    let core;
    let store;
    t.after(async () => {
        core?.close?.();
        store?.close?.();
        await rm(dataDir, { recursive: true, force: true });
    });
    const characterId = randomUUID();
    const scope = { characterId, threadId: characterId, provider: 'deepseek' };
    let targetId;
    let decisions = 0;
    core = createMemoryCore({ dataDir, semanticExtractor: async ({ message }) => {
        decisions++;
        return { proposals: [{ action: 'cancel', targetId, evidenceQuote: message, ambiguous: false, reason: '明确取消' }] };
    } });
    const promise = '我承诺今天带鱼干';
    const seed = await core.propose({ ...scope, source: 'mcp:test', requestId: randomUUID(), anchorText: promise,
        proposals: [{ action: 'commitment', targetId: null, evidenceQuote: promise, ambiguous: false, reason: '明确承诺', topic: '带鱼干' }] });
    assert.equal(seed.accepted, true);
    [targetId] = seed.ids;
    const revisionId = randomUUID();
    const message = '我明确取消之前带鱼干的承诺。';
    const prepared = await core.prepare({ ...scope, character: { name: '猫', description: '会记得', greeting: '' }, signal: new AbortController().signal,
        message, revisionId, position: 0, model: 'configured-test-model', sessionId: null, regenerate: false, history: [], contributions: [] });
    assert.equal(prepared.lane, 'sync');
    assert.equal(decisions, 1);
    assert.match(prepared.prompt.messages.map(row => row.content).join('\n'), /本轮已核验变更/);
    store = createMemoryStore({ dataDir });
    const before = await store.read();
    assert.equal(before.experiences.some(row => row.eventType === 'cancellation'), false);
    const event = { ...scope, sessionId: 'reply', revisionId, position: 0, regenerate: false, userText: message,
        assistantReply: '好的。', timestamp: new Date().toISOString() };
    const after = await core.commitTurn(prepared, event);
    assert.equal(after.evidenceVersion, before.evidenceVersion + 1);
    assert.equal(after.experiences.find(row => row.eventType === 'cancellation')?.changesStateOf, targetId);
    assert.equal(after.experiences.find(row => row.eventType === 'cancellation')?.evidenceVersion, after.evidenceVersion);
    assert.equal((await core.commitTurn(prepared, event)).evidenceVersion, after.evidenceVersion);
});

test('branchRevisions 缺失的旧版 state.json 兼容读取；失同步时暂停召回旧证据并退回 turn.history，提交后恢复同步', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-desync-core-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const characterId = randomUUID();
    const scope = { characterId, threadId: characterId, provider: 'deepseek' };
    const collection = createPluginCollections(dataDir)('memory-v1');
    const core = createMemoryCore({ collection });

    // 先写入 1 轮正常记忆，再模拟移除 branchRevisions 以验证兼容旧版 state.json
    const rev1 = randomUUID();
    const turn1 = await core.prepare({
        ...scope, character: { name: '猫', description: '会记得', greeting: '' }, signal: new AbortController().signal,
        message: '我叫旧名字小雨。', revisionId: rev1, position: 0, model: 'test', sessionId: null, regenerate: false,
        history: [], contributions: [],
    });
    await core.commitTurn(turn1, {
        ...scope, sessionId: 's1', revisionId: rev1, position: 0, regenerate: false,
        userText: '我叫旧名字小雨。', assistantReply: '好的小雨。', timestamp: new Date().toISOString(),
    });
    const rawState = /** @type {Record<string, unknown>} */ (await collection.get('state'));
    delete rawState.branchRevisions;
    await collection.set('state', /** @type {import('../types/json.js').JsonValue} */ (rawState));
    const legacyStore = createMemoryStore(collection);
    const legacyRead = await legacyStore.read();
    assert.deepEqual(legacyRead.branchRevisions, {});

    // 正常提交一轮使 branchRevisions 记录 rev2
    const rev2 = randomUUID();
    const turn2 = await core.prepare({
        ...scope, character: { name: '猫', description: '会记得', greeting: '' }, signal: new AbortController().signal,
        message: '记住暗号：青瓷铃铛。', revisionId: rev2, position: 2, model: 'test', sessionId: 's1', regenerate: false,
        history: [], contributions: [],
    });
    assert.equal(turn2.desynced, false);
    await core.commitTurn(turn2, {
        ...scope, sessionId: 's1', revisionId: rev2, position: 2, regenerate: false,
        userText: '记住暗号：青瓷铃铛。', assistantReply: '记下了青瓷铃铛。', timestamp: new Date().toISOString(),
    });

    // 模拟停用期间发生编辑/截断导致 previousRevisionId 与 branchRevisions 不一致
    const warnings = [];
    const origWarn = console.warn;
    const prevDebug = process.env.WRITE_DEBUG;
    process.env.WRITE_DEBUG = '1';
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    t.after(() => {
        console.warn = origWarn;
        if (prevDebug === undefined) delete process.env.WRITE_DEBUG;
        else process.env.WRITE_DEBUG = prevDebug;
    });

    const rev3 = randomUUID();
    const editedHostRev = randomUUID();
    const desyncedTurn = await core.prepare({
        ...scope, character: { name: '猫', description: '会记得', greeting: '' }, signal: new AbortController().signal,
        message: '我现在叫什么？', revisionId: rev3, previousRevisionId: editedHostRev, position: 2, model: 'test',
        sessionId: null, regenerate: false,
        history: [{ role: 'user', text: '修改后的权威历史：我叫新名字小晴。' }, { role: 'assistant', text: '好的小晴。' }],
        contributions: [],
    });
    assert.equal(desyncedTurn.desynced, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /desynced/);
    const desyncedText = desyncedTurn.prompt.messages.map(m => m.content).join('\n');
    assert.doesNotMatch(desyncedText, /青瓷铃铛|旧名字小雨/);
    assert.match(desyncedText, /修改后的权威历史：我叫新名字小晴/);

    // 本轮正常提交后推进基线并失效冲突旧证据，下一轮恢复同步
    await core.commitTurn(desyncedTurn, {
        ...scope, sessionId: 's2', revisionId: rev3, position: 2, regenerate: false,
        userText: '我现在叫新名字小晴。', assistantReply: '明白，新名字是小晴。', timestamp: new Date().toISOString(),
    });
    const rev4 = randomUUID();
    const recoveredTurn = await core.prepare({
        ...scope, character: { name: '猫', description: '会记得', greeting: '' }, signal: new AbortController().signal,
        message: '刚才提到的暗号或名字是什么？', revisionId: rev4, previousRevisionId: rev3, position: 4, model: 'test',
        sessionId: 's2', regenerate: false, history: [], contributions: [],
    });
    assert.equal(recoveredTurn.desynced, false);
    const recoveredText = recoveredTurn.prompt.messages.map(m => m.content).join('\n');
    assert.doesNotMatch(recoveredText, /青瓷铃铛|旧名字小雨/);
    assert.match(recoveredText, /新名字是小晴|小晴/);
});

test('停用 memory-v1 期间编辑或截断历史后重新启用：首轮不召回过期旧证据，后续轮次恢复同步', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-desync-e2e-'));
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));

    const sentPrompts = [];
    let turnIndex = 0;
    const replies = ['初代记忆已存。', '按最新历史回复。', '后续恢复同步回复。'];
    const { app, kernel } = await createRuntime({
        dataDir,
        env: { DEEPSEEK_API_KEY: 'sk-desync-test-1234' },
        logger: { error() {} },
        modelFetch: async (_url, init) => {
            sentPrompts.push(JSON.parse(init.body).messages);
            const text = replies[turnIndex++] ?? '兜底回复。';
            const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
            return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
        },
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
        await kernel.dispose();
        await rm(dataDir, { recursive: true, force: true });
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const req = async (path, method = 'GET', body) => {
        const res = await fetch(origin + path, {
            method,
            headers: { Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(5000),
        });
        assert.ok(res.ok, `${method} ${path} -> ${res.status}`);
        return res.json();
    };

    const role = await req('/api/characters', 'POST', { name: '同步猫', description: '测试插件停用恢复同步', greeting: '' });
    const line = `/api/characters/${role.id}/threads/${role.id}`;

    // 1. 开启 memory-v1 聊 1 轮
    const turn1 = await req(line + '/messages', 'POST', { message: '我叫过期名字小雨。' });
    assert.equal(turn1.messages.at(-1).text, '初代记忆已存。');

    // 2. 停用 memory-v1 后截断历史
    await req('/api/settings/plugins/memory-v1', 'PUT', { enabled: false });
    assert.equal(kernel.isActive('memory-v1'), false);
    await req(`${line}/messages/0?revision=${encodeURIComponent(turn1.revision)}`, 'DELETE');

    // 3. 重新启用 memory-v1 继续聊天
    await req('/api/settings/plugins/memory-v1', 'PUT', { enabled: true });
    assert.equal(kernel.isActive('memory-v1'), true);
    await req(line + '/messages', 'POST', { message: '我叫新名字小晴。' });
    const promptAfterReenable = JSON.stringify(sentPrompts.at(-1));
    assert.doesNotMatch(promptAfterReenable, /过期名字小雨|初代记忆已存/);

    // 4. 后续轮次恢复正常记录与召回，且仍不会召回已被截断的旧证据
    await req(line + '/messages', 'POST', { message: '我叫什么名字？' });
    const nextPrompt = JSON.stringify(sentPrompts.at(-1));
    assert.doesNotMatch(nextPrompt, /过期名字小雨|初代记忆已存/);
    assert.match(nextPrompt, /新名字小晴/);
});
