import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addEmotion, createEmotions } from '../plugins/memory-v1/emotions.js';
import { bumpVersions, captureVersions, createVersions, versionsMatch } from '../plugins/memory-v1/versions.js';

test('a correction invalidates only tasks whose scoped versions changed', () => {
    const versions = createVersions();
    const factTask = captureVersions(versions, { facts: ['nickname'] });
    const cardTask = captureVersions(versions, { userCard: true });
    const diaryTask = captureVersions(versions, { experiences: ['diary-source'], branches: ['diary-branch'] });
    const otherFactTask = captureVersions(versions, { facts: ['boundary'] });

    const corrected = bumpVersions(versions, { userCard: true, facts: ['nickname', 'nickname'] });
    assert.equal(versionsMatch(corrected, factTask), false);
    assert.equal(versionsMatch(corrected, cardTask), false);
    assert.equal(versionsMatch(corrected, diaryTask), true);
    assert.equal(versionsMatch(corrected, otherFactTask), true);
    assert.equal(versionsMatch(versions, factTask), true);
    assert.equal(corrected.factVersions.nickname, 1);

    for (const scope of [{ experiences: ['diary-source'] }, { branches: ['diary-branch'] }]) {
        assert.equal(versionsMatch(bumpVersions(corrected, scope), diaryTask), false);
    }
});

test('scoped keys are data, including names inherited by plain JSON objects', () => {
    const initial = JSON.parse(JSON.stringify(createVersions()));
    const scope = { facts: ['__proto__', 'constructor'] };
    const snapshot = captureVersions(initial, scope);
    const changed = bumpVersions(initial, scope);
    assert.deepEqual(Object.entries(snapshot.factVersions), [['__proto__', 0], ['constructor', 0]]);
    assert.equal(Object.getPrototypeOf(changed.factVersions), null);
    assert.deepEqual(Object.entries(changed.factVersions), [['__proto__', 1], ['constructor', 1]]);
    assert.equal(versionsMatch(changed, snapshot), false);
    assert.equal(versionsMatch(initial, snapshot), true);
});

test('six-of-five selection maximizes intensity, confidence, relevance and union coverage', () => {
    const cases = [
        { id: 'rare', intensity: 0.125, confidence: 0.5, groups: ['rare', 'rare'] },
        { id: 'discard', intensity: 0.5, confidence: 0.25, groups: ['common'] },
        { id: 'shared', intensity: 0.5, confidence: 0.5, groups: ['common'] },
        { id: 'relevant', intensity: 0.125, confidence: 1, relevance: 0.25 },
        { id: 'certain', intensity: 0.5, confidence: 1 },
        { id: 'new', intensity: 0.75, confidence: 1 },
    ];
    const weights = { alpha: 1, beta: 1, gamma: 0.5, groupWeights: { rare: 1, common: 3 } };
    let table = createEmotions();
    table = addEmotion(table, { id: 'cat', subject: 'cat', category: '愉快', intensity: 1, confidence: 1 });
    const prior = table;
    for (const item of cases) table = addEmotion(table, { subject: 'user', category: '喜悦', ...item }, weights);
    const selected = table.user.喜悦.map(item => item.id);

    const value = items => items.reduce((sum, item) => sum + item.confidence * (item.intensity + (item.relevance ?? 0)), 0)
        + 0.5 * [...new Set(items.flatMap(item => item.groups ?? []))].reduce((sum, group) => sum + weights.groupWeights[group], 0);
    const best = Math.max(...cases.map((_, index) => value(cases.filter((_, other) => other !== index))));
    assert.equal(value(cases.filter(item => selected.includes(item.id))), best);
    assert.deepEqual(selected, ['rare', 'shared', 'relevant', 'certain', 'new']);
    assert.deepEqual(table.user.喜悦[0].groups, ['rare']);
    assert.equal(Object.keys(table.user).length, 6);
    assert.equal(Object.keys(table.cat).length, 6);
    assert.equal(table.cat.愉快[0].id, 'cat');
    assert.deepEqual(table.cat.委屈, []);
    assert.deepEqual(prior.user.喜悦, []);
});

test('ties have a stable oldest-first eviction and invalid emotion values are not installed', () => {
    const record = { subject: 'cat', category: '好奇', intensity: 0, confidence: 1, groups: ['constructor'] };
    let table = createEmotions();
    for (let i = 0; i < 6; i++) table = addEmotion(table, { ...record, id: String(i) });
    assert.deepEqual(table.cat.好奇.map(item => item.id), ['1', '2', '3', '4', '5']);
    assert.throws(() => addEmotion(table, { ...record, id: 'wrong-subject', category: '安心' }), TypeError);
    assert.throws(() => addEmotion(table, { ...record, id: 'bad', confidence: 1.01 }), TypeError);
    assert.throws(() => addEmotion(table, { ...record, id: 'bad', groups: Array(1) }), TypeError);
    assert.throws(() => addEmotion(table, { ...record, id: '5' }), TypeError);
    assert.throws(() => addEmotion(table, { ...record, id: 'new' }, { groupWeights: { constructor: -1 } }), TypeError);
});
