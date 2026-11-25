import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTendency, applyUserMessage, createUserCard, isUserCardReady } from '../plugins/memory-v1/user-card.js';

test('三句建卡从提交的用户原话计数，问候计入且重复来源不重算', () => {
    const first = applyUserMessage(createUserCard(), '你好！', 'turn-1').card;
    assert.equal(first.sentenceCount, 1);
    assert.equal(isUserCardReady(first), false);
    assert.equal(applyUserMessage(first, '你好！', 'turn-1').card, first);
    const second = applyUserMessage(first, '你好，今天怎么样？', 'turn-2').card;
    assert.equal(second.sentenceCount, 2);
    assert.equal(isUserCardReady(second), false);
    const third = applyUserMessage(second, '谢谢。', 'turn-3').card;
    assert.equal(isUserCardReady(third), true);
    assert.deepEqual(third.facts, {});
    assert.deepEqual(third.impressions, {});
    assert.equal(applyUserMessage(createUserCard(), '你好！版本 1.2 可用。晚安！', 'message').card.sentenceCount, 3);
});

test('明确自述与纠正同步生效，保留历史且未知纠错不编造字段', () => {
    const { card: before, changedFields } = applyUserMessage(createUserCard(), '你好，我叫阿林。我喜欢红茶。我不接受谈收入。', 'original');
    assert.deepEqual(changedFields, ['name', 'preference:红茶', 'boundary:谈收入']);
    assert.equal(before.facts.name.value, '阿林');
    const { card: after } = applyUserMessage(before, '你上次记错了，叫我阿宁。我现在不喜欢红茶了。我现在允许谈收入。', 'correction');
    assert.equal(after.facts.name.value, '阿宁');
    assert.equal(after.facts['preference:红茶'].value, false);
    assert.equal(after.facts['boundary:谈收入'].value, false);
    assert.deepEqual(after.facts.name.history.map(({ sourceId, value }) => [sourceId, value]), [['original', '阿林'], ['correction', '阿宁']]);
    assert.equal(before.facts.name.history.length, 1);
    assert.equal(applyUserMessage(after, '我的名字记错了。', 'dispute').card.facts.name.value, null);
    const { card: unknown, changedFields: noEdits } = applyUserMessage(after, '你上次记错了。我叫团团？我叫了一杯茶。假如下雨，我喜欢红色。', 'unknown');
    assert.deepEqual(noEdits, []);
    assert.deepEqual(unknown.facts, after.facts);
});

test('倾向加权保留初始先验、置信度和事实分离', () => {
    const given = applyUserMessage(createUserCard(), '我喜欢独处。', 'self-report').card;
    const prior = { baseline: 0.5, kappa: 2 };
    const first = applyTendency(given, 'preference:独处', 0, 0.5, prior);
    const after = applyTendency(first, 'preference:独处', 1, 0.25);
    assert.equal(after.impressions['preference:独处'].score, (2 * 0.5 + 0.5 * 0 + 0.25 * 1) / (2 + 0.5 + 0.25));
    assert.equal(after.facts['preference:独处'].value, true);
    assert.equal(first.impressions['preference:独处'].weight, 0.5);
    assert.equal(applyTendency(after, 'preference:独处', 0, 0), after);
});
