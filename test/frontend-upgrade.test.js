// Offline unit checks for upgraded frontend API error recovery and starter role constraints.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, classifyRecoveryAction } from '../public/api.js';
import { STARTER_ROLES } from '../public/starter-roles.js';
import { LIMITS } from '../src/config.js';

test('classifyRecoveryAction maps structured ApiError and message hints to UI actions', () => {
    assert.equal(classifyRecoveryAction(new ApiError('conflict', { status: 409, code: 'THREAD_CHANGED' })), 'refresh');
    assert.equal(classifyRecoveryAction(new ApiError('unauthorized', { status: 401 })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('forbidden', { status: 403 })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('unavailable', { status: 503, code: 'AGENT_UNAVAILABLE' })), 'settings');
    assert.equal(classifyRecoveryAction(new ApiError('not found', { status: 404, code: 'CHARACTER_NOT_FOUND' })), 'none');

    assert.equal(classifyRecoveryAction(new Error('请先配置 API Key')), 'settings');
    assert.equal(classifyRecoveryAction(new Error('缺少密钥')), 'settings');
    assert.equal(classifyRecoveryAction(new Error('模型拒绝了请求')), 'settings');
    assert.equal(classifyRecoveryAction(new Error('剧情线已改变，请刷新')), 'refresh');
    assert.equal(classifyRecoveryAction(new Error('会话版本已过期')), 'refresh');
    assert.equal(classifyRecoveryAction(new Error('网络异常')), 'none');
    assert.equal(classifyRecoveryAction('non-error'), 'none');
});

test('STARTER_ROLES conform to backend character field length limits', () => {
    assert.ok(STARTER_ROLES.length >= 2);
    const ids = new Set();
    for (const role of STARTER_ROLES) {
        assert.ok(role.id && !ids.has(role.id), 'duplicate or empty starter id');
        ids.add(role.id);
        assert.ok(role.name.trim().length > 0 && role.name.length <= LIMITS.nameLength);
        assert.ok(role.description.trim().length > 0 && role.description.length <= LIMITS.descriptionLength);
        assert.ok(role.greeting.length <= LIMITS.greetingLength);
        assert.ok(role.badge.trim().length > 0 && role.summary.trim().length > 0);
    }
});
