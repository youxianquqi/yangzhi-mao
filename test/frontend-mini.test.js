import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDesktopRelay, isMiniMode } from '../public/mini.js';

const characterId = 'f0000000-0000-4000-8000-000000000001';
const threadId = 'f0000000-0000-4000-8000-000000000002';
const otherThread = 'f0000000-0000-4000-8000-000000000003';
const turnId = 'f0000000-0000-4000-8000-000000000004';
const scope = { characterId, threadId, provider: 'deepseek', revision: `${threadId}:deepseek:legacy` };

test('只有显式的 mode=mini 启用迷你视图，普通 URL 保持原有布局', () => {
    assert.equal(isMiniMode(''), false);
    assert.equal(isMiniMode('?view=mini&mode=full'), false);
    assert.equal(isMiniMode('?mode=MINI'), false);
    assert.equal(isMiniMode('?mode=mini'), true);
    assert.equal(isMiniMode('?extra=1&mode=mini'), true);
});

function relayPair() {
    const listeners = new Map();
    return Object.fromEntries(['main', 'mini'].map(mode => {
        const channel = { addEventListener: (_type, fn) => listeners.set(mode, fn), close: () => listeners.delete(mode),
            postMessage(data) { for (const [peer, fn] of listeners) if (peer !== mode) fn({ data: structuredClone(data) }); } };
        const displays = [], selections = [], refreshes = [];
        const relay = createDesktopRelay(channel, { mode, display: (reply, notify, local) => displays.push({ ...reply, notify, local }),
            select: incoming => selections.push(incoming), refresh: incoming => refreshes.push(incoming) });
        return [mode, { relay, displays, selections, refreshes }];
    }));
}

test('迷你窗口打开时获取角色与剧情线，流式取消恢复已保存文本', () => {
    const { main, mini } = relayPair();
    main.relay.select(scope, '已保存');
    main.relay.reply({ stage: 'draft', scope, text: '<img src=x>', turnId });
    mini.relay.synchronize();
    assert.deepEqual(mini.selections.at(-1), scope);
    mini.relay.select(scope, '已保存', false);
    assert.deepEqual(mini.displays.at(-1), { text: '<img src=x>', streaming: true, notify: false, local: false });
    main.relay.reply({ stage: 'cancel', scope, text: '', turnId });
    assert.deepEqual(mini.displays.at(-1), { text: '已保存', streaming: false, notify: false, local: false });
    assert.deepEqual(mini.refreshes, []);
});

test('迷你提交只通知一次；失配的剧情线不会显示回复', () => {
    const { main, mini } = relayPair();
    main.relay.select(scope, '之前的回复');
    mini.relay.select(scope, '之前的回复', false);
    mini.relay.reply({ stage: 'commit', scope: { ...scope, revision: 'saved' }, text: '新回复', turnId });
    assert.deepEqual(mini.displays.at(-1), { text: '新回复', streaming: false, notify: true, local: true });
    assert.deepEqual(main.displays.at(-1), { text: '新回复', streaming: false, notify: false, local: false });
    assert.equal(main.refreshes.at(-1).revision, 'saved');
    const other = { ...scope, threadId: otherThread };
    main.relay.select(other, '另一条线');
    mini.relay.reply({ stage: 'draft', scope, text: '这不是当前剧情线', turnId });
    assert.equal(main.displays.at(-1).text, '另一条线');
});
