import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diagnose } from '../src/kernel.js';
import { createMemoryCore } from '../plugins/memory-v1/core.js';
import { normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { planSemantics } from '../plugins/memory-v1/semantic-planning.js';

const root = fileURLToPath(new URL('..', import.meta.url));

function withEnv(t, key, value) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
    });
}

function captureStderr(t) {
    const chunks = [];
    const original = process.stderr.write;
    process.stderr.write = function (chunk, encoding, callback) {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        if (typeof encoding === 'function') encoding();
        else if (typeof callback === 'function') callback();
        return true;
    };
    t.after(() => { process.stderr.write = original; });
    return chunks;
}

function captureWarn(t) {
    const warnings = [];
    const original = console.warn;
    console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
    t.after(() => { console.warn = original; });
    return warnings;
}

function runMcpStartup(env) {
    return new Promise((resolve, reject) => {
        execFile(process.execPath, [join(root, 'mcp', 'server.mjs')], {
            cwd: root,
            windowsHide: true,
            env,
            timeout: 8000,
        }, (error, stdout, stderr) => {
            if (!error) return resolve({ code: 0, stdout, stderr });
            if (typeof error.code === 'number') return resolve({ code: error.code, stdout, stderr });
            reject(error);
        });
    });
}

test('kernel diagnose(): default mode suppresses stderr; WRITE_DEBUG=1 logs sanitized message and first frame without altering log(detail)', t => {
    const secret = 'sk-kernel-secret-9999';
    const token = 'Bearer secret-bearer-token-1234';
    const events = [];
    const stderr = captureStderr(t);

    withEnv(t, 'WRITE_DEBUG', undefined);
    diagnose(detail => events.push(detail), 'beforePrompt', 'HOOK_FAILED', 'sample-plugin', new TypeError(`fail ${token} ${secret}`));
    assert.equal(stderr.length, 0);
    assert.deepEqual(events[0], { event: 'plugin_failed', phase: 'beforePrompt', code: 'HOOK_FAILED', pluginId: 'sample-plugin' });
    assert.deepEqual(Object.keys(events[0]), ['event', 'phase', 'code', 'pluginId']);
    assert.equal(events[0].errorName, 'TypeError');

    withEnv(t, 'WRITE_DEBUG', '1');
    const longBody = 'x'.repeat(300);
    const err = new Error(`boom ${token} ${secret} token=secret_val\nnext-line ${longBody}`);
    diagnose(detail => events.push(detail), 'route', 'HANDLER_FAILED', 'sample-plugin', err);
    assert.deepEqual(events[1], { event: 'plugin_failed', phase: 'route', code: 'HANDLER_FAILED', pluginId: 'sample-plugin' });
    assert.deepEqual(Object.keys(events[1]), ['event', 'phase', 'code', 'pluginId']);
    assert.equal(events[1].errorName, 'Error');
    assert.equal(stderr.length, 1);
    const line = stderr[0];
    assert.match(line, /plugin=sample-plugin/);
    assert.match(line, /phase=route/);
    assert.match(line, /code=HANDLER_FAILED/);
    assert.doesNotMatch(line, new RegExp(secret));
    assert.doesNotMatch(line, /secret-bearer-token-1234|secret_val/);
    assert.match(line, /Bearer \[REDACTED\]/);
    assert.match(line, /frame="at /);
    const msgMatch = line.match(/message=("(?:\\.|[^"\\])*")/);
    assert.ok(msgMatch);
    const loggedMessage = JSON.parse(msgMatch[1]);
    assert.ok(loggedMessage.length <= 240);
    assert.ok(loggedMessage.endsWith('...'));

    // Hostile throwing proxy must not break diagnose() or log(detail)
    const proxyErr = new Proxy({}, {
        get() { throw new Error('trap'); },
        getPrototypeOf() { throw new Error('trap'); },
    });
    diagnose(detail => events.push(detail), 'task', 'TASK_FAILED', 'proxy-plugin', proxyErr);
    assert.equal(events[2].errorName, 'UnknownError');
    assert.equal(stderr.length, 2);
});

test('mcp/server.mjs startup catch: default mode emits Chinese message only; WRITE_DEBUG=1 adds safe error name and summary without paths or keys', async t => {
    const tempDir = await mkdtemp(join(tmpdir(), 'write-mcp-startup-'));
    t.after(() => rm(tempDir, { recursive: true, force: true }));
    const fileAsDataDir = join(tempDir, 'not-a-directory');
    await writeFile(fileAsDataDir, 'occupied');
    const secret = 'sk-mcp-startup-secret-8888';

    const baseEnv = {
        ...process.env,
        DATA_DIR: fileAsDataDir,
        WRITE_AGENT: '',
        DEEPSEEK_API_KEY: secret,
        MINIMAX_API_KEY: '',
    };
    delete baseEnv.WRITE_DEBUG;

    const defaultRun = await runMcpStartup(baseEnv);
    assert.equal(defaultRun.code, 1);
    assert.equal(defaultRun.stderr.trim(), '无法启动 Write MCP。请检查 DATA_DIR 与本机文件权限。');
    assert.ok(!defaultRun.stderr.includes(fileAsDataDir));
    assert.ok(!defaultRun.stderr.includes(secret));

    const debugRun = await runMcpStartup({ ...baseEnv, WRITE_DEBUG: '1' });
    assert.equal(debugRun.code, 1);
    assert.match(debugRun.stderr, /无法启动 Write MCP。请检查 DATA_DIR 与本机文件权限。/);
    assert.match(debugRun.stderr, /\[write-mcp-debug\] error=AppError/);
    assert.match(debugRun.stderr, /summary=/);
    assert.ok(!debugRun.stderr.includes(fileAsDataDir));
    assert.ok(!debugRun.stderr.includes(tempDir));
    assert.ok(!debugRun.stderr.includes(secret));
});

test('memory-v1 runExtractor & planSemantics: warn only on non-AbortError fallback when WRITE_DEBUG=1', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-debug-'));
    const cores = [];
    t.after(async () => {
        for (const c of cores) c.close?.();
        await rm(dataDir, { recursive: true, force: true });
    });

    const characterId = randomUUID();
    const scope = { characterId, threadId: characterId, provider: 'deepseek' };
    const promiseText = '我承诺今天带鱼干';
    let targetId;

    const seedCore = createMemoryCore({ dataDir });
    cores.push(seedCore);
    const seed = await seedCore.propose({
        ...scope,
        source: 'mcp:test',
        requestId: randomUUID(),
        anchorText: promiseText,
        proposals: [{ action: 'commitment', targetId: null, evidenceQuote: promiseText, ambiguous: false, reason: '承诺', topic: '带鱼干' }],
    });
    [targetId] = seed.ids;
    assert.ok(targetId);

    const evidence = normalizeExperience({
        id: 'promise-1',
        sourceId: 'promise-1:source',
        subjects: ['user', 'cat'],
        visibility: 'shared',
        branchId: 'main',
        occurredAt: 1,
        knownAtBySubject: { user: 1, cat: 1 },
        realTime: '2026-11-24T00:00:00Z',
        eventType: 'promise',
        quote: '我们约好一起吃生日蛋糕。',
    });

    const warnings = captureWarn(t);
    const prepareTurn = (core, signal = new AbortController().signal) => core.prepare({
        ...scope,
        character: { name: '猫', description: '会记得', greeting: '' },
        signal,
        message: '我明确取消之前带鱼干的承诺。',
        revisionId: randomUUID(),
        position: 0,
        model: 'configured-test-model',
        sessionId: null,
        regenerate: false,
        history: [],
        contributions: [],
    });

    // Default mode: no console.warn on extractor or planner failure
    withEnv(t, 'WRITE_DEBUG', undefined);
    const failingExtractCore = createMemoryCore({
        dataDir,
        semanticExtractor: async () => { throw new TypeError('extractor-secret-msg'); },
    });
    cores.push(failingExtractCore);
    const defaultPrepared = await prepareTurn(failingExtractCore);
    assert.equal(defaultPrepared.synchronous, undefined);
    const defaultPlan = await planSemantics(
        { message: '梳理历史原因', visible: [evidence], depth: 'deep' },
        () => { throw new RangeError('planner-secret-msg'); },
    );
    assert.deepEqual(defaultPlan, { source: 'fallback', mode: 'deep' });
    assert.equal(warnings.length, 0);

    // WRITE_DEBUG=1: logs concise phase + error?.name for non-AbortError, preserves fallback
    withEnv(t, 'WRITE_DEBUG', '1');
    const debugPrepared = await prepareTurn(failingExtractCore);
    assert.equal(debugPrepared.synchronous, undefined);
    const debugPlan = await planSemantics(
        { message: '梳理历史原因', visible: [evidence], depth: 'deep' },
        () => { throw new RangeError('planner-secret-msg'); },
    );
    assert.deepEqual(debugPlan, { source: 'fallback', mode: 'deep' });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /extract/);
    assert.match(warnings[0], /TypeError/);
    assert.doesNotMatch(warnings[0], /extractor-secret-msg/);
    assert.match(warnings[1], /semantic-planning/);
    assert.match(warnings[1], /RangeError/);
    assert.doesNotMatch(warnings[1], /planner-secret-msg/);

    // WRITE_DEBUG=1 + AbortError or caller abort: must NOT warn
    const abortExtractCore = createMemoryCore({
        dataDir,
        semanticExtractor: async () => { throw new DOMException('aborted', 'AbortError'); },
    });
    cores.push(abortExtractCore);
    const abortPrepared = await prepareTurn(abortExtractCore);
    assert.equal(abortPrepared.synchronous, undefined);
    const abortPlan = await planSemantics(
        { message: '梳理历史原因', visible: [evidence], depth: 'deep' },
        () => { throw new DOMException('aborted', 'AbortError'); },
    );
    assert.deepEqual(abortPlan, { source: 'fallback', mode: 'deep' });
    const callerController = new AbortController();
    const callerAborted = planSemantics(
        { message: '梳理历史原因', visible: [evidence], depth: 'deep', signal: callerController.signal },
        () => new Promise(() => {}),
    );
    callerController.abort(new Error('caller cancelled'));
    await assert.rejects(callerAborted, /caller cancelled/);
    assert.equal(warnings.length, 2);
});
