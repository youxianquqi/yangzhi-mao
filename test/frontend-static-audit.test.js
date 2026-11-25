// Static security scan, DOM ID integrity audit, and pure frontend module boundary tests.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ApiError, api, classifyRecoveryAction, isAbortError } from '../public/api.js';
import { bindGettingStarted, createOnboarding } from '../public/guide.js';
import { createDesktopRelay, isMiniMode } from '../public/mini.js';
import { STARTER_ROLES } from '../public/starter-roles.js';
import { readChatStream, requestThreadTurn } from '../public/stream.js';
import { LIMITS } from '../src/config.js';

const root = fileURLToPath(new URL('../', import.meta.url));

async function collectFiles(dir, exts) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...await collectFiles(full, exts));
        else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) files.push(full);
    }
    return files;
}

test('前端安全静态扫描：public/ 与 plugins/ 零 innerHTML / outerHTML / insertAdjacentHTML / eval / document.write', async () => {
    const publicFiles = await collectFiles(join(root, 'public'), ['.js', '.mjs', '.html']);
    const pluginFiles = await collectFiles(join(root, 'plugins'), ['.js', '.mjs', '.html']);
    const dangerous = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval)\b|\bnew\s+Function\b/;

    for (const file of [...publicFiles, ...pluginFiles]) {
        const content = await readFile(file, 'utf8');
        const match = content.match(dangerous);
        assert.equal(match, null, `Unsafe DOM/eval API "${match?.[0]}" found in ${file}`);
    }
});

test('DOM ID 静态完整性扫描：public/*.js 引用的全部 DOM ID 在 public/index.html 中 100% 存在', async () => {
    const html = await readFile(join(root, 'public', 'index.html'), 'utf8');
    const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
    assert.ok(htmlIds.size > 20);

    const jsFiles = await collectFiles(join(root, 'public'), ['.js', '.mjs']);
    const referenced = new Set();

    for (const file of jsFiles) {
        const source = await readFile(file, 'utf8');
        // 1. $('id') / control('id', ...) / node('id') / document.getElementById('id')
        for (const m of source.matchAll(/(?:\$|control|node|document\.getElementById)\(\s*['"]([^'"]+)['"]/g)) {
            referenced.add(m[1]);
        }
        // 2. querySelector('#id')
        for (const m of source.matchAll(/querySelector(?:All)?\(\s*['"]#([a-zA-Z0-9_-]+)['"]/g)) {
            referenced.add(m[1]);
        }
        // 3. buttonIds = [ ... ]
        const buttonIdsBlock = source.match(/const\s+buttonIds\s*=\s*\[([\s\S]*?)\];/);
        if (buttonIdsBlock) {
            for (const m of buttonIdsBlock[1].matchAll(/['"]([^'"]+)['"]/g)) referenced.add(m[1]);
        }
        // 4. for (const id of ['...', '...']) $(id)
        for (const m of source.matchAll(/for\s*\(\s*const\s+id\s+of\s*\[([^\]]+)\]\s*\)\s*\$\(id\)/g)) {
            for (const item of m[1].matchAll(/['"]([^'"]+)['"]/g)) referenced.add(item[1]);
        }
    }

    assert.ok(referenced.size > 30);
    const missing = [...referenced].filter(id => !htmlIds.has(id));
    assert.deepEqual(missing, [], `Missing DOM IDs in public/index.html: ${missing.join(', ')}`);
});

test('public/api.js：ApiError、5xx requestId 附加与 409/401/403/500 恢复动作分类', async t => {
    const err = new ApiError('msg', { status: 409, code: 'THREAD_CHANGED', requestId: null });
    assert.equal(err.name, 'ApiError');
    assert.equal(err.status, 409);
    assert.equal(err.code, 'THREAD_CHANGED');
    assert.equal(classifyRecoveryAction(err), 'refresh');
    assert.equal(classifyRecoveryAction(new ApiError('x', { status: 401 })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('x', { status: 403 })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('x', { status: 502, code: 'AGENT_UNAVAILABLE' })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('server error', { status: 500, code: 'INTERNAL_ERROR', requestId: 'r1' })), 'none');
    assert.equal(classifyRecoveryAction(new Error('请先填写 API Key')), 'settings');
    assert.equal(classifyRecoveryAction(new Error('剧情线已改变')), 'refresh');
    assert.equal(isAbortError(new DOMException('aborted', 'AbortError')), true);
    assert.equal(isAbortError(new Error('other')), false);

    // 204 返回 null；4xx 不附加 requestId，5xx 附加 requestId；网络故障返回 NETWORK_ERROR
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
    assert.equal(await api('/characters/1', { method: 'DELETE' }), null);

    fetchMock.mock.mockImplementation(async () => new Response(
        JSON.stringify({ error: '记录冲突', code: 'THREAD_CHANGED', requestId: 'ignored-4xx' }),
        { status: 409, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'hdr-409' } },
    ));
    await assert.rejects(api('/characters/1'), caught => {
        assert.equal(caught.status, 409);
        assert.equal(caught.code, 'THREAD_CHANGED');
        assert.equal(caught.requestId, null);
        assert.equal(classifyRecoveryAction(caught), 'refresh');
        return true;
    });

    fetchMock.mock.mockImplementation(async () => new Response('<html>bad gateway</html>', {
        status: 502, headers: { 'X-Request-Id': 'hdr-502' },
    }));
    await assert.rejects(api('/characters'), caught => {
        assert.equal(caught.status, 502);
        assert.equal(caught.requestId, 'hdr-502');
        assert.match(caught.message, /hdr-502/);
        return true;
    });

    fetchMock.mock.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    await assert.rejects(api('/characters'), { code: 'NETWORK_ERROR' });
});

test('public/starter-roles.js：字段长度严格不超过后端 LIMITS 且 ID 唯一非空', () => {
    assert.ok(STARTER_ROLES.length >= 2);
    const ids = new Set();
    for (const role of STARTER_ROLES) {
        assert.ok(role.id && !ids.has(role.id));
        ids.add(role.id);
        assert.ok(role.name.trim().length > 0 && role.name.trim().length <= LIMITS.nameLength);
        assert.ok(role.description.trim().length > 0 && role.description.trim().length <= LIMITS.descriptionLength);
        assert.ok(role.greeting.trim().length <= LIMITS.greetingLength);
        assert.ok(role.badge.trim().length > 0);
        assert.ok(role.summary.trim().length > 0);
    }
});

test('public/guide.js：bindGettingStarted 状态机、跳过持久化与对话框焦点回归', t => {
    const store = new Map();
    const nodes = new Map();
    const makeNode = id => {
        const listeners = new Map();
        const el = {
            id, hidden: false, open: false, isConnected: true, focused: 0,
            addEventListener: (type, fn) => {
                const list = listeners.get(type) ?? [];
                list.push(fn);
                listeners.set(type, list);
            },
            dispatch(type) { for (const fn of listeners.get(type) ?? []) fn({}); },
            showModal() { this.open = true; },
            close() { this.open = false; this.dispatch('close'); },
            focus() { this.focused++; doc.activeElement = this; },
            closest: () => null,
        };
        nodes.set(id, el);
        return el;
    };
    class FakeElement {}
    for (const id of ['model-welcome', 'help-dialog', 'welcome-settings', 'skip-welcome', 'open-help', 'close-help', 'help-settings', 'help-plugins', 'open-settings']) {
        Object.setPrototypeOf(makeNode(id), FakeElement.prototype);
    }
    const doc = { activeElement: nodes.get('open-help'), getElementById: id => nodes.get(id) ?? null };
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const origHtmlEl = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
    Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
    Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: FakeElement });
    t.after(() => {
        if (origDoc) Object.defineProperty(globalThis, 'document', origDoc); else delete globalThis.document;
        if (origHtmlEl) Object.defineProperty(globalThis, 'HTMLElement', origHtmlEl); else delete globalThis.HTMLElement;
    });

    const opened = [];
    const guide = bindGettingStarted((tab, opts) => opened.push({ tab, opts }),
        k => store.get(k) ?? null, (k, v) => store.set(k, v));

    guide.update(undefined);
    assert.equal(nodes.get('model-welcome').hidden, true);
    guide.update(false);
    assert.equal(nodes.get('model-welcome').hidden, false);

    nodes.get('welcome-settings').dispatch('click');
    assert.deepEqual(opened.at(-1), { tab: 'model', opts: { fromOnboarding: true } });

    nodes.get('open-help').dispatch('click');
    assert.equal(nodes.get('help-dialog').open, true);
    nodes.get('close-help').dispatch('click');
    assert.equal(nodes.get('help-dialog').open, false);
    assert.equal(nodes.get('open-help').focused, 1);

    // 从帮助页跳往插件设置时不触发 help close 焦点回抢
    nodes.get('open-help').dispatch('click');
    nodes.get('help-plugins').dispatch('click');
    assert.deepEqual(opened.at(-1), { tab: 'plugins', opts: undefined });
    assert.equal(nodes.get('open-help').focused, 1);

    // 点击跳过后永久隐藏并将焦点移到设置入口
    nodes.get('skip-welcome').dispatch('click');
    assert.equal(nodes.get('model-welcome').hidden, true);
    assert.equal(nodes.get('open-settings').focused, 1);
    assert.equal(createOnboarding(k => store.get(k) ?? null, (k, v) => store.set(k, v)).showFor(false), false);
});

test('public/mini.js：悬浮窗畸形包忽略、跨线程暂存态、关闭后静默', () => {
    const scopeA = {
        characterId: 'f0000000-0000-4000-8000-000000000001',
        threadId: 'f0000000-0000-4000-8000-000000000002',
        provider: 'deepseek',
        revision: 'rev-a',
    };
    const scopeB = { ...scopeA, threadId: 'f0000000-0000-4000-8000-000000000003' };
    const turnId = 'f0000000-0000-4000-8000-000000000009';
    assert.equal(isMiniMode('?a=1&mode=mini'), true);

    let listener;
    const posted = [];
    let closed = false;
    const displays = [];
    const relay = createDesktopRelay({
        addEventListener: (_t, fn) => { listener = fn; },
        postMessage: pkt => posted.push(pkt),
        close: () => { closed = true; },
    }, {
        mode: 'mini',
        display: (p, notify, local) => displays.push({ ...p, notify, local }),
        select: () => {},
        refresh: () => {},
    });

    // 畸形消息与超限文本被安全忽略
    for (const bad of [null, 123, { kind: 'reply', scope: { characterId: '../x' } }, { kind: 'reply', scope: scopeA, stage: 'draft', turnId, text: 'a'.repeat(32_001) }]) {
        listener({ data: bad });
    }
    assert.equal(displays.length, 0);

    // 收到另一条线的 draft 后切换到该线时立刻恢复该线进行中的草稿
    relay.select(scopeA, '线A文本', false);
    listener({ data: { kind: 'reply', scope: scopeB, stage: 'draft', turnId, text: '线B流式中' } });
    relay.select(scopeB, '线B旧文本', false);
    assert.deepEqual(displays.at(-1), { text: '线B流式中', streaming: true, notify: false, local: false });

    // close 后不再发送或处理 select/reply
    relay.close();
    assert.equal(closed, true);
    const sentBefore = posted.length;
    relay.select(scopeA, 'x', true);
    relay.reply({ stage: 'draft', scope: scopeB, turnId, text: 'ignored' });
    assert.equal(posted.length, sentBefore);
});

test('public/stream.js：跨 chunk \\r\\n 切分、超限预览拒绝与非 SSE Content-Type 拒绝', async t => {
    const turn = {
        sessionId: 's1', updatedAt: '2026-01-01T00:00:00Z', provider: 'deepseek',
        threadId: 't1', revision: 'rev-1', total: 2,
        messages: [{ role: 'user', text: '问' }, { role: 'assistant', text: '答' }],
    };
    // 故意在 \r 与 \n 之间切分 chunk
    const chunks = [
        'event: delta\r',
        '\ndata: {"text":"猫"}\r',
        '\n\r',
        '\nevent: done\r',
        `\ndata: ${JSON.stringify(turn)}\r`,
        '\n\r\n',
    ];
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
            controller.close();
        },
    });
    const deltas = [];
    const res = await readChatStream(stream, d => deltas.push(d), { threadId: 't1', mode: 'pair' });
    assert.deepEqual(deltas, ['猫']);
    assert.deepEqual(res, turn);

    // 超过 maxPreviewChars (64 KiB) 拒绝
    const huge = 'event: delta\ndata: ' + JSON.stringify({ text: 'a'.repeat(65 * 1024) }) + '\n\n';
    await assert.rejects(readChatStream(new ReadableStream({
        start(c) { c.enqueue(new TextEncoder().encode(huge)); c.close(); },
    }), () => {}), /无效的回复流/);

    // 非 text/event-stream Content-Type 拒绝
    t.mock.method(globalThis, 'fetch', async () => new Response('ok', {
        status: 200, headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'bad-ct' },
    }));
    await assert.rejects(requestThreadTurn('/api/characters/c/threads/t1/messages/stream', {
        message: 'hi', revision: 'r0',
    }, { threadId: 't1', mode: 'pair', signal: new AbortController().signal, onDelta: () => {} }), /无效的回复流.*bad-ct/);
});
