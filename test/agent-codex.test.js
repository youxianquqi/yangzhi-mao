import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../plugins/agent-codex/index.js';

test('agent-codex: 注册全局 agent 槽位并使用默认设置', () => {
    let providedSlot;
    let providedService;
    let onDisposeCalled = false;

    const ctx = /** @type {any} */ ({
        provide(slot, service) {
            providedSlot = slot;
            providedService = service;
        },
        onDispose(fn) {
            onDisposeCalled = true;
        },
    });

    apply(ctx, {});
    assert.equal(providedSlot, 'agent');
    assert.equal(providedService?.id, 'codex');
    assert.equal(typeof providedService?.run, 'function');
    assert.equal(onDisposeCalled, true);
});

test('agent-codex: 拒绝非法配置类型与无效 timeoutMs', () => {
    const ctx = /** @type {any} */ ({ provide() {}, onDispose() {} });
    assert.throws(() => apply(ctx, 'invalid'), /配置必须是对象/);
    assert.throws(() => apply(ctx, { timeoutMs: 50 }), /timeoutMs 必须是 1000–600000 的整数/);
    assert.throws(() => apply(ctx, { timeoutMs: 1_000_000 }), /timeoutMs 必须是 1000–600000 的整数/);
});
