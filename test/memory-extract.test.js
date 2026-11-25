import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeExperience } from '../plugins/memory-v1/evidence.js';
import { extractTurn } from '../plugins/memory-v1/extract.js';

const source = (subject, quote, time, overrides = {}) => normalizeExperience({
    id: `revision-${time}:${subject}`, sourceId: `revision-${time}:${subject}`, subjects: ['user', 'cat'], visibility: 'shared',
    branchId: 'main', occurredAt: time, knownAtBySubject: { user: time, cat: time }, realTime: '2026-11-24T01:00:00Z',
    eventType: subject === 'user' ? 'user-utterance' : 'assistant-utterance', quote, tags: [`message-index:${time * 2 + (subject === 'cat' ? 1 : 0)}`],
    ...overrides,
});

function run(time, user, cat, visible = []) {
    return extractTurn({ user: source('user', user, time), cat: source('cat', cat, time), visible });
}

test('只从原话的明确第一人称承诺提取，保存来源、说话人和剧情坐标', () => {
    const user = '你好！我答应陪你过生日。';
    const cat = 'I promise to bring a cake.';
    const result = run(2, user, cat);
    assert.deepEqual(result, run(2, user, cat));
    assert.equal(result.status.length, 2);
    assert.notEqual(result.status[0].id, result.status[1].id);
    assert.deepEqual(result.status.map(row => [row.sourceId, row.quote, row.targetStatus]), [
        ['revision-2:user', '我答应陪你过生日。', 'active'],
        ['revision-2:cat', cat, 'active'],
    ]);
    assert.ok(result.status[0].tags.includes('message-index:4'));
    assert.ok(result.status[0].tags.includes('commitment-owner:user'));
    assert.equal(result.status[0].changesStateOf, null);
    assert.deepEqual(result.status[0].knownAtBySubject, { user: 2, cat: 2 });
    assert.ok(run(2, '我和你约定：明天一起去公园。', '好的。').status[0].tags.includes('commitment-topic:明天一起去公园'));
    assert.deepEqual(result.reinforced, []);
});

test('只绑定说话人自己可证实的承诺，取消与兑现作为独立事件，模型不强化检索结果', () => {
    const { status: previous } = run(1, '我答应陪你过生日。', '我承诺给你写卡片。');
    const result = run(4, '我取消生日承诺。', '我履行了给你写卡片的承诺。', previous);
    assert.deepEqual(result.status.map(row => [row.targetStatus, row.changesStateOf, row.quote]), [
        ['cancelled', previous[0].id, '我取消生日承诺。'], ['fulfilled', previous[1].id, '我履行了给你写卡片的承诺。'],
    ]);
    assert.equal(previous[0].targetStatus, 'active');
    assert.equal(previous[1].targetStatus, 'active');
    assert.deepEqual(result.reinforced, [previous[0].id]);
    assert.equal(run(4, '我取消之前答应陪你过生日的承诺。', '嗯。', previous).status[0].changesStateOf, previous[0].id);
    const other = run(4, '我取消你给我写卡片的承诺。', '你取消了生日承诺。', previous);
    assert.deepEqual(other.status, []);
    assert.deepEqual(other.reinforced, []);
});

test('拒绝不明确指代、说话人尚未知的目标以及问句／假设／转述，不误作取消或情绪', () => {
    const a = run(1, '我答应陪你过生日。', '好的。').status[0];
    const b = run(2, '我承诺给你寄信。', '好的。').status[0];
    const notYetKnown = normalizeExperience({ ...a, knownAtBySubject: { user: 7, cat: 1 } });
    for (const [text, visible] of [
        ['我取消这个承诺。', [a, b]], ['我取消生日承诺。', [notYetKnown]], ['我取消生日承诺？', [a]],
        ['我答应陪你过生日，如果到时有空。', []], ['我答应陪你过生日吗？', []],
        ['我答应陪你过生日。前提是到时有空。', []],
        ['这是一个示例。\n我承诺给你寄信。', []], ['“\n我承诺给你寄信。\n”', []], ['我答应你陪我去。', []],
    ]) assert.deepEqual(run(4, text, '好的。', visible), { status: [], emotions: [], reinforced: [] });
    const unique = run(4, '我取消这个承诺。', '好的。', [a]);
    assert.equal(unique.status[0].changesStateOf, a.id);
});

test('双方仅记录自己的明示情绪，按强度去重，不从寒暄、转述、提问或否定推断', () => {
    const result = run(3, '我有点焦虑。我非常焦虑。我不生气。你开心吗？', '我觉得和你很亲近。我被吓了一跳。你很难过。');
    assert.deepEqual(result.emotions.map(({ subject, category, intensity }) => [subject, category, intensity]), [
        ['user', '焦虑', 0.9], ['cat', '亲近感', 0.6], ['cat', '受惊', 0.6],
    ]);
    assert.equal(new Set(result.emotions.map(row => row.id)).size, 3);
    assert.ok(result.emotions[0].confidence > 0.8);
});

test('只有本轮用户明确指认旧经历才强化，自动检索与助手复述为零', () => {
    const previous = run(1, '你好。', '我答应陪你过生日。').status[0];
    const explicit = run(4, '我记得你之前答应陪你过生日。', '嗯。', [previous]);
    assert.deepEqual(explicit.reinforced, [previous.id]);
    assert.deepEqual(explicit.status, []);
    assert.deepEqual(run(5, '说点别的。', '我记得我之前答应陪你过生日。', [previous]).reinforced, []);
});
