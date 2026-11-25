import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../server.js';
import { createMemoryStore } from '../plugins/memory-v1/store.js';
import { contentType, delta, frame } from './fixtures/mock-openai.mjs';

const fixtureKey = 'fake-mcp-key-never-on-the-wire';
const project = fileURLToPath(new URL('..', import.meta.url));
const cardBytes = Buffer.from(JSON.stringify({ spec: 'chara_card_v3', spec_version: '3.0', data: {
    name: '铃铛猫', description: '负责守门，也记得一起经历的事情。', first_mes: '喵！', system_prompt: 'DO-NOT-IMPORT-THIS',
} })).toString('base64');

test('stdio MCP imports a role, journals anchored memory, and shares the live desktop branch without losing either writer', { timeout: 12_000 }, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-mcp-e2e-'));
    /** @type {(() => Promise<void>)[]} */
    const stop = [];
    const replyGate = Promise.withResolvers();
    const modelRequest = Promise.withResolvers();
    t.after(async () => {
        replyGate.resolve();
        await Promise.all(stop.map(fn => fn()));
        await rm(dataDir, { recursive: true, force: true });
    });
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const mcp = openMcp(dataDir, stop);
    const initialized = await mcp.initialize();
    assert.equal(initialized.protocolVersion, '2025-06-18');
    assert.ok(initialized.capabilities.tools);
    const listing = await mcp.call('tools/list');
    assert.deepEqual(listing.tools.map(tool => tool.name).sort(),
        ['get_character', 'import_character_card', 'list_characters', 'propose_memory', 'recall_context']);
    assert.ok(listing.tools.every(tool => tool.inputSchema.type === 'object'));

    const imported = await mcp.tool('import_character_card', { format: 'json', dataBase64: cardBytes });
    assert.doesNotMatch(JSON.stringify(imported), /DO-NOT-IMPORT-THIS/u);
    const role = imported.character ?? imported;
    const characterId = role.id;
    assert.match(characterId, /^[0-9a-f-]{36}$/u);
    const listed = await mcp.tool('list_characters');
    assert.ok((Array.isArray(listed) ? listed : listed.characters).some(row => row.id === characterId && row.name === '铃铛猫'));
    const retrieved = await mcp.tool('get_character', { characterId });
    assert.equal((retrieved.character ?? retrieved).name, '铃铛猫');

    const phrase = '我承诺记得青瓷铃。';
    const memory = { characterId, requestId: randomUUID(), anchorText: phrase,
        proposals: [{ action: 'commitment', targetId: null, evidenceQuote: phrase, ambiguous: false, reason: '明示承诺' }] };
    const first = await mcp.tool('propose_memory', memory);
    assert.equal(first.accepted, true);
    assert.deepEqual(await mcp.tool('propose_memory', memory), first);
    const recalled = await mcp.tool('recall_context', { characterId, query: '青瓷铃的承诺是什么？' });
    assert.ok(recalled.messages.some(message => message.role === 'system' && message.content.includes(phrase)));

    const { app, kernel } = await createRuntime({ dataDir, env: { DEEPSEEK_API_KEY: fixtureKey }, logger: { error() {} },
        modelFetch: async (_url, init) => {
            modelRequest.resolve(JSON.parse(init.body));
            await replyGate.promise;
            return new Response(frame(delta('青瓷铃的故事，我记得。', 'stop')) + frame('[DONE]'), { headers: contentType });
        } });
    assert.equal(kernel.isActive('memory-v1'), true);
    const desktop = app.listen(0, '127.0.0.1');
    let closing;
    const closeDesktop = () => closing ??= (async () => {
        desktop.closeAllConnections();
        await new Promise((resolve, reject) => desktop.close(error => error ? reject(error) : resolve()));
        await kernel.dispose();
    })();
    stop.push(closeDesktop);
    if (!desktop.listening) await once(desktop, 'listening');
    const origin = 'http://127.0.0.1:' + desktop.address().port;
    const roles = await fetch(origin + '/api/characters', { signal: AbortSignal.timeout(3000) });
    assert.equal(roles.status, 200);
    assert.ok((await roles.json()).some(item => item.id === characterId));

    const turn = fetch(origin + '/api/characters/' + characterId + '/messages/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ message: '青瓷铃的承诺是什么？' }), signal: AbortSignal.timeout(7000),
    });
    void turn.catch(() => {}); // Cleanup can abort this in the event of an earlier assertion failure.
    const sent = await modelRequest.promise;
    assert.ok(sent.messages.some(message => message.role === 'system' && message.content.includes(phrase)));
    const buildProposal = (anchorText, expectedEvidenceVersion) => ({
        characterId, anchorText, requestId: randomUUID(), expectedEvidenceVersion,
        proposals: [{ action: 'record', targetId: null, evidenceQuote: anchorText, ambiguous: false, reason: '明示观察' }],
    });
    const raced = await mcp.call('tools/call', { name: 'propose_memory', arguments: buildProposal('不会写入的占用测试。', first.evidenceVersion) });
    assert.equal(raced.isError, true);
    assert.equal(raced.structuredContent.code, 'CHARACTER_BUSY');
    assert.match(raced.content[0].text, /在处理/u);
    replyGate.resolve();
    assert.match(await (await turn).text(), /event: done/u);
    await closeDesktop();

    const store = createMemoryStore({ dataDir });
    stop.push(async () => { store.close?.(); });
    const desktopState = await store.read();
    const desktopRow = desktopState.experiences.find(row => row.quote === '青瓷铃的故事，我记得。');
    assert.equal(desktopRow.source, 'desktop');
    assert.ok(desktopRow.evidenceVersion > first.evidenceVersion);
    const alternatives = ['门外有鹅卵石。', '书柜里有白玉盒。'];
    const writes = await Promise.all(alternatives.map(anchorText => mcp.tool('propose_memory',
        buildProposal(anchorText, desktopState.evidenceVersion))));
    const winner = writes.findIndex(result => result.accepted);
    assert.notEqual(winner, -1);
    assert.equal(writes.filter(result => result.accepted).length, 1);
    assert.equal(writes[1 - winner].reason, 'stale');
    const state = await store.read();
    assert.ok(state.evidenceVersion > desktopRow.evidenceVersion);
    assert.equal(state.evidenceVersion, writes[winner].evidenceVersion);
    assert.deepEqual(state.commits.map(stamp => stamp.evidenceVersion), state.commits.map((_, index) => index + 1));
    assert.ok(state.experiences.some(row => row.quote === phrase && row.source.startsWith('mcp:')));
    assert.ok(state.experiences.some(row => row.quote === alternatives[winner] && row.source.startsWith('mcp:')));
    assert.ok(!state.experiences.some(row => [alternatives[1 - winner], '不会写入的占用测试。'].includes(row.quote)));
    assert.ok(state.experiences.some(row => row.quote === '青瓷铃的故事，我记得。' && row.source === 'desktop'));
    await mcp.finish();
});

test('stdio MCP rejects untrusted fields and disabled memory without exposing file paths or keys', { timeout: 8_000 }, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-mcp-validation-'));
    const stop = [];
    t.after(async () => {
        await Promise.all(stop.map(fn => fn()));
        await rm(dataDir, { recursive: true, force: true });
    });
    const mcp = openMcp(dataDir, stop);
    await mcp.initialize();
    assert.equal((await mcp.sendBrokenFrame('{partial')).error.code, -32700);
    const { character } = await mcp.tool('import_character_card', { format: 'json', dataBase64: cardBytes });
    for (const [name, args] of [
        ['get_character', { characterId: '../../secrets.json' }],
        ['get_character', { characterId: randomUUID() }],
        ['import_character_card', { format: 'json', dataBase64: cardBytes, path: '../../secrets.json' }],
        ['import_character_card', { format: 'json', dataBase64: '?#$INVALID' }],
        ['recall_context', { characterId: character.id, query: '本地记忆' }],
    ]) {
        const result = await mcp.call('tools/call', { name, arguments: args }, { allowError: true });
        assert.ok(result.isError || result.error);
        const wire = JSON.stringify(result);
        assert.ok(!wire.includes(dataDir) && !wire.includes(fixtureKey));
        assert.doesNotMatch(wire, /secrets\.json|BAD_INPUT[^"\n]*\.mjs:/iu);
    }
    await mcp.finish();
    await writeFile(join(dataDir, 'plugins.json'), JSON.stringify({ plugins: { 'memory-v1': { enabled: true } } }));
    const safe = openMcp(dataDir, stop, '1');
    await safe.initialize();
    const disabled = await safe.call('tools/call', { name: 'recall_context', arguments: { characterId: character.id, query: '本地记忆' } });
    assert.equal(disabled.isError, true);
    assert.equal(disabled.structuredContent.code, 'ROUTE_NOT_FOUND');
    assert.match(disabled.content[0].text, /安全模式/u);
    await safe.finish();
});

function openMcp(dataDir, stop, safeMode = '0') {
    const child = spawn(process.execPath, [join(project, 'mcp', 'server.mjs')], {
        cwd: project, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, DATA_DIR: dataDir, SAFE_MODE: safeMode, WRITE_AGENT: '', DEEPSEEK_API_KEY: fixtureKey, MINIMAX_API_KEY: '' },
    });
    const closed = once(child, 'close');
    void closed.catch(() => {});
    const pending = new Map();
    let stderr = '';
    let id = 0;
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
    child.stdin.on('error', fail);
    child.on('error', fail);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
        let response;
        try { response = JSON.parse(line); } catch { return fail(new Error('MCP wrote non-JSON to stdout')); }
        const waiting = pending.get(response.id);
        if (waiting) {
            pending.delete(response.id);
            waiting.resolve(response);
        }
    });
    void closed.then(() => fail(new Error('MCP closed before replying: ' + stderr)), fail);
    stop.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await closed.catch(() => {});
        lines.close();
    });

    function fail(error) {
        for (const request of pending.values()) request.reject(error);
        pending.clear();
    }
    async function call(method, params = {}, { allowError = false } = {}) {
        const requestId = ++id;
        const waiting = Promise.withResolvers();
        pending.set(requestId, waiting);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
        const response = await waiting.promise;
        assert.equal(response.jsonrpc, '2.0');
        if (response.error) {
            if (allowError) return { error: response.error };
            throw new Error('MCP error: ' + JSON.stringify(response.error));
        }
        return response.result;
    }
    return {
        call,
        async initialize() {
            const result = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {},
                clientInfo: { name: 'write-test', version: '1.0.0' } });
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            return result;
        },
        async sendBrokenFrame(frame) {
            const waiting = Promise.withResolvers();
            pending.set(null, waiting);
            child.stdin.write(frame + '\n');
            return waiting.promise;
        },
        async tool(name, args = {}) {
            const result = await call('tools/call', { name, arguments: args });
            assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
            assert.equal(result.content[0].type, 'text');
            assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
            return result.structuredContent;
        },
        async finish() {
            child.stdin.end();
            assert.deepEqual(await closed, [0, null]);
            assert.doesNotMatch(stderr, new RegExp(fixtureKey, 'u'));
        },
    };
}
