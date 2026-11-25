// Verifies managed effects and allowlisting without a CLI or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKernel } from '../src/kernel.js';
import { loadEnabledPlugins } from '../src/plugin-loader.js';

const sig = new AbortController().signal;
const codex = { id: 'codex', run: async () => ({ reply: 'codex', sessionId: 'local' }) };
const alternate = { id: 'alternate', run: async () => ({ reply: 'alternate', sessionId: 'remote' }) };
const event = {
    characterId: 'role-id', character: { name: '角色', description: '设定', greeting: '' },
    sessionId: null, message: '私人消息', signal: sig,
};
const afterTurn = {
    characterId: 'role-id', threadId: 'thread-id', sessionId: 'new', revisionId: 'revision-id',
    position: 2, regenerate: false, userText: '下一幕', assistantReply: '继续', timestamp: '2026-01-01T00:00:00.000Z',
};

test('初始化异常不发布任何效果；停用按逆序清理并恢复默认服务', async () => {
    const { kernel, events } = setup();
    const cleanups = [];
    const fields = manifest('sample-one', ['hooks', 'routes', 'provide:agent']);
    const failed = await kernel.register(fields, ctx => {
        ctx.provide('agent', alternate);
        ctx.on('beforePrompt', () => ({ text: 'not published' }));
        ctx.routes.register('GET', 'about', () => ({ active: true }));
        ctx.onDispose(() => { cleanups.push('rollback'); });
        throw new Error('private config token');
    });
    assert.equal(failed, false);
    assert.deepEqual(await kernel.collectContext(event), []);
    assert.deepEqual(await kernel.dispatchRoute('sample-one', 'about', 'GET', request()), { found: false });
    assert.equal(kernel.inject('agent'), codex);
    assert.deepEqual(cleanups, ['rollback']);
    assert.deepEqual(events, [{ event: 'plugin_failed', phase: 'initialize', code: 'APPLY_FAILED', pluginId: 'sample-one' }]);

    await kernel.register(fields, ctx => {
        ctx.provide('agent', alternate);
        ctx.onDispose(() => { cleanups.push('first'); });
        ctx.onDispose(() => { throw new Error('bad cleanup'); });
        return () => { cleanups.push('returned'); };
    });
    assert.equal(kernel.inject('agent'), alternate);
    assert.ok(await kernel.unregister('sample-one'));
    assert.deepEqual(cleanups, ['rollback', 'returned', 'first']);
    assert.equal(kernel.inject('agent'), codex);
    assert.equal(events.at(-1).code, 'CLEANUP_FAILED');
    assert.equal(await kernel.unregister('sample-one'), false);
});

test('钩子异常只能影响该钩子；输入为快照，贡献去引用并限制总体积', async () => {
    const { kernel, events } = setup();
    const contribution = { note: ['safe'] };
    await kernel.register(manifest('test-hooks', ['hooks']), ctx => {
        ctx.on('beforePrompt', input => { input.character.name = '污染'; });
        ctx.on('beforePrompt', () => 'x'.repeat(66 * 1024));
        ctx.on('beforePrompt', () => contribution);
        ctx.on('afterTurn', () => { throw new Error('secret'); });
    });
    const output = await kernel.collectContext(event);
    contribution.note.push('later');
    assert.deepEqual(output, [{ pluginId: 'test-hooks', data: { note: ['safe'] } }]);
    assert.equal(event.character.name, '角色');
    await kernel.emit('afterTurn', afterTurn);
    assert.deepEqual(events.map(e => [e.phase, e.code]), [
        ['beforePrompt', 'HOOK_FAILED'], ['beforePrompt', 'HOOK_FAILED'], ['afterTurn', 'HOOK_FAILED'],
    ]);
    assert.ok(events.every(e => Object.keys(e).length === 4));
});

test('完整 Prompt 接管竞争、深只读输入与停用回退', async () => {
    const { kernel, events } = setup();
    const input = {
        ...event, threadId: 'thread-id', provider: 'stateless', model: 'offline',
        position: 2, revisionId: 'revision-id', regenerate: false, options: { view: { turn: 2 } },
        history: [{ role: 'assistant', text: '上回' }], contributions: [{ pluginId: 'clue', data: { tags: ['门'] } }],
    };
    const prompt = text => ({ messages: [{ role: 'user', content: text }], outputTokens: 12 });
    const register = (id, build) => kernel.register({
        ...manifest(id, ['provide:prompt']), overrides: ['promptBuilder'],
    }, ctx => ctx.provide('promptBuilder', build));
    assert.equal(await kernel.preparePrompt(input), undefined);
    assert.equal(await register('first-prompt', turn => {
        assert.deepEqual(Object.keys(turn).sort(), Object.keys(input).sort());
        assert.throws(() => { turn.character.name = '污染'; }, TypeError);
        assert.throws(() => { turn.history[0].text = '污染'; }, TypeError);
        assert.throws(() => { turn.options.view.turn--; }, TypeError);
        assert.throws(() => { turn.contributions[0].data.tags.push('污染'); }, TypeError);
        return prompt(turn.message + turn.history[0].text + turn.contributions[0].data.tags[0]);
    }), true);
    assert.deepEqual((await kernel.preparePrompt(input)).prompt, prompt('私人消息上回门'));
    let builderSignal;
    assert.equal(await register('second-prompt', ({ signal }) => {
        builderSignal = signal;
        return prompt('接管');
    }), true);
    const client = new AbortController();
    const lifetime = new AbortController();
    const second = await kernel.preparePrompt({ ...input, signal: client.signal }, lifetime.signal);
    assert.deepEqual(second.prompt, prompt('接管'));
    client.abort();
    assert.equal(second.signal.aborted, true);
    assert.equal(builderSignal.aborted, false);
    lifetime.abort();
    assert.equal(builderSignal.aborted, true);
    assert.deepEqual(events, [{ event: 'plugin_conflict', phase: 'slot', code: 'SLOT_CONFLICT',
        slot: 'promptBuilder', pluginId: 'second-prompt', previousPluginId: 'first-prompt' }]);
    const active = await kernel.preparePrompt(input);
    await kernel.unregister('second-prompt');
    assert.equal(active.signal.aborted, true);
    assert.deepEqual((await kernel.preparePrompt(input)).prompt, prompt('私人消息上回门'));
    await kernel.unregister('first-prompt');
    assert.equal(await kernel.preparePrompt(input), undefined);
    let invalidSignal;
    await kernel.register(manifest('bad-prompt', ['provide:prompt']), ctx => {
        ctx.provide('promptBuilder', ({ signal }) => {
            invalidSignal = signal;
            return { messages: [], outputTokens: 1 };
        });
    });
    await assert.rejects(kernel.preparePrompt(input), { code: 'AGENT_PROTOCOL' });
    assert.equal(invalidSignal.aborted, true);
    assert.deepEqual(events.at(-1), { event: 'plugin_failed', phase: 'promptBuilder', code: 'BUILDER_FAILED', pluginId: 'bad-prompt' });
});

test('回合和剧情线变更观察者收到隔离的只读事实', async () => {
    const { kernel, events } = setup();
    const observed = [];
    const mutation = { kind: 'truncate', characterId: 'role-id', threadId: 'thread-id', index: 3 };
    assert.equal(await kernel.register(manifest('write-hooks', ['hooks']), ctx => {
        ctx.on('afterTurn', turn => { turn.revisionId = '污染'; });
        ctx.on('onThreadMutated', change => { delete change.index; });
    }), true);
    assert.equal(await kernel.register(manifest('read-hooks', ['hooks']), ctx => {
        ctx.on('afterTurn', turn => { observed.push(turn); });
        ctx.on('onThreadMutated', change => { observed.push(change); });
    }), true);
    await kernel.emit('afterTurn', afterTurn);
    await kernel.emit('onThreadMutated', mutation);
    assert.deepEqual(observed, [afterTurn, mutation]);
    assert.notEqual(observed[0], afterTurn);
    assert.notEqual(observed[1], mutation);
    assert.deepEqual(events.map(e => [e.phase, e.code]), [
        ['afterTurn', 'HOOK_FAILED'], ['onThreadMutated', 'HOOK_FAILED'],
    ]);
});

test('托管任务隔离失败、在激活后执行，卸载取消排队并等正在运行的任务退出', async () => {
    const { kernel, events } = setup();
    const history = [];
    let enter, finish, tasks;
    const entered = new Promise(resolve => { enter = resolve; });
    const held = new Promise(resolve => { finish = resolve; });
    assert.equal(await kernel.register(manifest('task-owner', ['tasks']), async ctx => {
        tasks = ctx.tasks;
        ctx.tasks.run(() => { throw new Error('不得泄露'); });
        ctx.tasks.run(async signal => {
            assert.equal(signal, ctx.signal);
            history.push('started');
            enter();
            await held;
            assert.equal(signal.aborted, true);
            history.push('finished');
        });
        ctx.tasks.run(() => { history.push('queued'); });
        ctx.onDispose(() => { history.push('disposed'); });
        await Promise.resolve();
        assert.deepEqual(history, []);
    }), true);
    await entered;
    assert.deepEqual(events, [{ event: 'plugin_failed', phase: 'task', code: 'TASK_FAILED', pluginId: 'task-owner' }]);
    const unloading = kernel.unregister('task-owner');
    let done = false;
    const disposing = kernel.dispose().then(() => { done = true; });
    assert.throws(() => tasks.run(() => {}), /Plugin removed/);
    await Promise.resolve();
    assert.equal(done, false);
    assert.deepEqual(history, ['started']);
    finish();
    assert.equal(await unloading, true);
    await disposing;
    assert.deepEqual(history, ['started', 'finished', 'disposed']);
});

test('catalog 与 migrate、storage、tasks 及 provide:prompt 的权限相互独立', async () => {
    const { kernel } = setup();
    const characterId = '11111111-1111-1111-1111-111111111111';
    const timelineId = '22222222-2222-2222-2222-222222222222';
    assert.equal(await kernel.register(manifest('migration-only', ['migrate']), ctx => {
        assert.throws(() => ctx.catalog.hasCharacter(characterId), /permission missing/);
        assert.throws(() => ctx.catalog.hasTimeline(timelineId), /permission missing/);
        assert.throws(() => ctx.tasks.run(() => {}), /permission missing/);
        assert.throws(() => ctx.provide('promptBuilder', () => ({})), /permission missing/);
    }), true);
    assert.equal(await kernel.register(manifest('catalog-only', ['catalog']), async ctx => {
        assert.throws(() => ctx.migration.readCharacterField(characterId, 'notes'), /permission missing/);
        assert.throws(() => ctx.storage.collection('catalog-only'), /permission missing/);
        assert.equal(await ctx.catalog.hasCharacter(characterId), true);
        assert.equal(await ctx.catalog.hasCharacter(timelineId), false);
        assert.equal(await ctx.catalog.hasTimeline(timelineId), true);
        assert.equal(await ctx.catalog.hasTimeline('invalid-id'), false);
    }), true);
});

test('只允许访问自己的命名空间；停用中止活动路由并隐藏所有效果', async () => {
    const { kernel, store, events } = setup();
    let observedAbort;
    let notify;
    const entered = new Promise(resolve => { notify = resolve; });
    const data = manifest('owner-plugin', ['routes', 'storage']);
    const ok = await kernel.register(data, async ctx => {
        assert.throws(() => ctx.storage.namespace('foreign'), /Foreign plugin namespace/);
        assert.throws(() => ctx.inject('storage'), /permission missing/);
        assert.throws(() => ctx.inject('agent'), /permission missing/);
        assert.throws(() => ctx.on('onDelta', () => {}), /permission missing/);
        const scope = ctx.storage.namespace(data.id);
        await scope.set('test-key', { info: true });
        assert.deepEqual(await scope.get('test-key'), { info: true });
        ctx.routes.register('GET', 'test', ({ signal }) => new Promise(resolve => {
            signal.addEventListener('abort', () => {
                observedAbort = true;
                resolve({});
            });
            notify();
        }));
    });
    assert.equal(ok, true);
    assert.deepEqual(store.get('owner-plugin').get('test-key'), { info: true });
    const running = kernel.dispatchRoute('owner-plugin', 'test', 'GET', request());
    await entered;
    await kernel.unregister('owner-plugin');
    assert.equal(observedAbort, true);
    assert.deepEqual(await running, { found: false });
    assert.deepEqual(await kernel.dispatchRoute('owner-plugin', 'test', 'GET', request()), { found: false });
    assert.deepEqual(events, []);
});

test('磁盘加载只执行白名单条目；坏插件可观测；浏览器只可读取指定资源', async t => {
    const root = await mkdtemp(join(tmpdir(), 'write-plugin-kernel-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dataDir = join(root, 'data');
    const pluginsDir = join(root, 'plugins');
    await mkdir(dataDir);
    await mkdir(pluginsDir);
    await addPlugin(pluginsDir, manifest('disabled-plugin', []), 'throw new Error("must never import");');
    await addPlugin(pluginsDir, manifest('broken-plugin', []), 'export function apply() { throw new Error("private info"); }');
    const plugin = manifest('sample-ui', ['ui', 'routes'], ['sidebar']);
    await addPlugin(pluginsDir, plugin, [
        'export function apply(ctx) {',
        'ctx.ui.registerSlot("sidebar", {tag:"sample-ui-panel",entry:"browser.js",style:"panel.css"});',
        'ctx.routes.register("GET","status",()=>({enabled:true}));',
        '}',
    ].join('\n'));
    const dir = join(pluginsDir, 'sample-ui');
    await writeFile(join(dir, 'browser.js'), 'export {};');
    await writeFile(join(dir, 'panel.css'), ':host { display: block; }');
    await writeFile(join(dir, 'secret.txt'), 'private config');
    const extra = join(root, 'outside');
    await mkdir(extra);
    await addPlugin(root, manifest('outside', []), 'throw new Error("outside");');
    await symlink(extra, join(pluginsDir, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    const allowlist = join(dataDir, 'plugins.json');
    await writeFile(allowlist, JSON.stringify({ plugins: {
        'disabled-plugin': { enabled: false }, 'broken-plugin': { enabled: true }, 'sample-ui': { enabled: true },
        'outside': { enabled: true }, '../invalid': { enabled: true },
    } }));
    const { kernel, log, events } = setup();
    await loadEnabledPlugins(kernel, { dataDir, pluginsDir, log });
    assert.equal(kernel.inject('agent'), codex);
    assert.deepEqual(kernel.getSlots(), [{
        pluginId: plugin.id, slot: 'sidebar', tag: 'sample-ui-panel',
        entry: '/plugin-assets/sample-ui/browser.js', style: '/plugin-assets/sample-ui/panel.css',
    }]);
    assert.equal(await readFile(await kernel.asset(plugin.id, 'browser.js'), 'utf8'), 'export {};');
    assert.equal(await kernel.asset(plugin.id, 'secret.txt'), undefined);
    assert.equal(await kernel.asset(plugin.id, 'index.mjs'), undefined);
    assert.equal(await kernel.asset(plugin.id, '../data/plugins.json'), undefined);
    assert.deepEqual(await kernel.dispatchRoute(plugin.id, 'status', 'GET', request()), { found: true, data: { enabled: true } });
    assert.deepEqual(events.map(e => [e.phase, e.code, e.pluginId]), [
        ['allowlist', 'INVALID_PLUGIN_SETTING', undefined], ['initialize', 'APPLY_FAILED', 'broken-plugin'],
        ['load', 'PLUGIN_LOAD_FAILED', 'outside'],
    ]);
    await kernel.dispose();
    assert.deepEqual(kernel.getSlots(), []);
    assert.equal(await kernel.asset(plugin.id, 'browser.js'), undefined);
    assert.deepEqual(await kernel.dispatchRoute(plugin.id, 'status', 'GET', request()), { found: false });
});

test('白名单缺省及非法格式不中断核心服务', async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-plugin-config-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const { kernel, log, events } = setup();
    await loadEnabledPlugins(kernel, { dataDir, pluginsDir: dataDir, log });
    assert.deepEqual(events, []);
    await writeFile(join(dataDir, 'plugins.json'), 'not json');
    await loadEnabledPlugins(kernel, { dataDir, pluginsDir: dataDir, log });
    assert.deepEqual(events, [{ event: 'plugin_failed', phase: 'allowlist', code: 'INVALID_ALLOWLIST' }]);
    assert.equal(kernel.inject('agent'), codex);
});

test('较慢的 delta 钩子不会积压任务，也不影响其他插件', async () => {
    const { kernel, events } = setup();
    const slow = [];
    const fast = [];
    let resume;
    const hold = new Promise(resolve => { resume = resolve; });
    await kernel.register(manifest('slow-hooks', ['hooks']), ctx => {
        ctx.on('onDelta', async ({ text }) => {
            slow.push(text);
            await hold;
        });
    });
    await kernel.register(manifest('fast-hooks', ['hooks']), ctx => {
        ctx.on('onDelta', ({ text }) => { fast.push(text); });
    });
    const first = kernel.emit('onDelta', { characterId: 'role-id', text: 'a' });
    await kernel.emit('onDelta', { characterId: 'role-id', text: 'b' });
    assert.deepEqual(slow, ['a']);
    assert.deepEqual(fast, ['a', 'b']);
    resume();
    await first;
    await kernel.emit('onDelta', { characterId: 'role-id', text: 'c' });
    assert.deepEqual(slow, ['a', 'c']);
    assert.deepEqual(fast, ['a', 'b', 'c']);
    assert.deepEqual(events, []);
});

function manifest(id, permissions, slots = []) {
    return { id, name: id, version: '1.0.0', entry: 'index.mjs', slots, permissions };
}

function request() {
    return { id: 'role-id', body: undefined, signal: sig };
}

function setup() {
    const events = [];
    const store = new Map();
    const storage = {
        characters: {}, readLegacyField: async () => undefined,
        hasCharacter: async id => id.startsWith('1111'),
        hasTimeline: async id => id.startsWith('2222'),
        namespace(id) {
            if (!store.has(id)) store.set(id, new Map());
            const records = store.get(id);
            return {
                get: async key => records.get(key),
                set: async (key, value) => { records.set(key, value); },
                delete: async key => { records.delete(key); },
            };
        },
    };
    const log = e => events.push(e);
    const kernel = createKernel({ storage, agent: codex, log });
    return { kernel, events, log, store };
}

async function addPlugin(root, plugin, text) {
    const directory = join(root, plugin.id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'plugin.json'), JSON.stringify(plugin));
    await writeFile(join(directory, plugin.entry), text);
}
