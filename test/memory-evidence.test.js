import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeBranch, normalizeExperience, validateBranches, validateExperienceLinks } from '../plugins/memory-v1/evidence.js';

/** @param {Record<string, unknown>} [fields] */
function row(fields = {}) {
    return {
        id: 'promise', sourceId: 'turn:1', subjects: ['user', 'cat'], visibility: 'shared', branchId: 'main',
        quote: '  我答应陪你过生日。\n', eventType: 'commitment', occurredAt: 1, knownAtBySubject: { user: 1 },
        realTime: '2026-11-24T01:02:03Z', relatedIds: [], ...fields,
    };
}

test('保留原话、原始来源与各主体分别获知的剧情坐标', () => {
    const raw = row({ occurredAt: 3, relatedIds: ['setup'], tags: ['birthday'] });
    const evidence = normalizeExperience(raw);
    raw.knownAtBySubject.user = 30;
    raw.relatedIds[0] = 'incorrect';
    raw.tags.push('extra');

    assert.equal(evidence.quote, '  我答应陪你过生日。\n');
    assert.equal(evidence.sourceId, 'turn:1');
    assert.equal(evidence.occurredAt, 3);
    assert.deepEqual(evidence.knownAtBySubject, { user: 1 });
    assert.equal(evidence.knownAtBySubject.cat, undefined);
    assert.equal(evidence.realTime, '2026-11-24T01:02:03.000Z');
    assert.deepEqual(evidence.relatedIds, ['setup']);
    assert.deepEqual(evidence.tags, ['birthday']);
    assert.throws(() => { evidence.knownAtBySubject.cat = 3; }, TypeError);
    assert.throws(() => { evidence.quote = '不应改写'; }, TypeError);
});

test('取消是独立经历，只能引用已在账本中的来源记录', () => {
    const original = normalizeExperience(row({ targetStatus: 'active' }));
    const cancellation = normalizeExperience(row({
        id: 'cancel', sourceId: 'turn:5', occurredAt: 5, knownAtBySubject: { user: 5, cat: 7 },
        quote: '生日安排取消了。', eventType: 'cancellation', changesStateOf: 'promise', targetStatus: 'cancelled',
    }));
    const prior = new Map([[original.id, original]]);
    assert.doesNotThrow(() => validateExperienceLinks(cancellation, prior));
    assert.equal(original.targetStatus, 'active');
    assert.equal(original.sourceId, 'turn:1');
    assert.deepEqual(cancellation.knownAtBySubject, { user: 5, cat: 7 });
    assert.throws(() => validateExperienceLinks(cancellation, new Map()), /experience link/);
    assert.throws(() => validateExperienceLinks(original, prior), /duplicate experience/);
    assert.throws(() => validateExperienceLinks(normalizeExperience(row({ id: 'self', supersedes: 'self' })), prior), /experience link/);
});

test('拒绝缺失的状态值、不安全标识及无效时间；不误认其他主体', () => {
    for (const fields of [
        { id: 'constructor' }, { id: 'ends-in-a-newline\n' }, { sourceId: '../escaped' }, { subjects: ['cat', 'cat'] },
        { occurredAt: -1 }, { knownAtBySubject: { cat: null } }, { knownAtBySubject: { observer: 1 } },
        { realTime: '2026-02-30T01:02:03Z' }, { realTime: '2026-11-24T01:02:03' },
        { changesStateOf: 'promise' }, { quote: '   ' },
    ]) assert.throws(() => normalizeExperience(row(fields)), TypeError);
});

test('剧情谱系支持独立根和无序分支，拒绝重复、孤儿、循环及根分叉时间', () => {
    const main = normalizeBranch({ branchId: 'main', parentBranchId: null, forkedAt: null });
    const independent = normalizeBranch({ branchId: 'independent', parentBranchId: null, forkedAt: null });
    const branch = normalizeBranch({ branchId: 'fork', parentBranchId: 'main', forkedAt: 0 });
    assert.doesNotThrow(() => validateBranches([branch, independent, main]));
    assert.throws(() => validateBranches([main, main]), /duplicate branchId/);
    assert.throws(() => validateBranches([branch]), /missing parentBranchId/);
    assert.throws(() => validateBranches([branch, normalizeBranch({ branchId: 'main', parentBranchId: 'fork', forkedAt: 1 })]), /branch cycle/);
    assert.throws(() => normalizeBranch({ branchId: 'invalid', parentBranchId: null, forkedAt: 1 }), /root forkedAt/);
    assert.throws(() => normalizeBranch({ branchId: 'invalid', parentBranchId: 'main', forkedAt: null }), /forkedAt/);
});
