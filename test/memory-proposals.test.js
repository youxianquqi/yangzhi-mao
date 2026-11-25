import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPluginCollections } from '../src/plugin-collection.js';
import { createMemoryStore, activeExperiences } from '../plugins/memory-v1/store.js';
import { verifyProposals } from '../plugins/memory-v1/proposal.js';
import { buildGroups, visibleExperiences } from '../plugins/memory-v1/retrieval.js';

const stamp = '2026-11-24T08:00:00.000Z';
const main = { branchId: 'main', parentBranchId: null, forkedAt: null };
const explicit = '我取消陪你去书店的承诺。';
function evidence(id, branchId, occurredAt, options = {}) {
    return { id, sourceId: id, branchId, occurredAt, visibility: 'shared', subjects: ['user', 'cat'], realTime: stamp,
        knownAtBySubject: { user: occurredAt, cat: occurredAt }, eventType: 'commitment', quote: '我承诺陪你去书店。',
        tags: ['commitment-owner:user'], targetStatus: 'active', ...options };
}
function input(anchorId, text, time = 2, branchId = 'main') {
    return { source: 'mcp:test', branchId, subject: 'user', anchorId, anchor: { text, time, realTime: stamp } };
}
function cancel(targetId, evidenceQuote = explicit, ambiguous = false) {
    return { action: 'cancel', targetId, evidenceQuote, ambiguous, reason: '明确说明撤销指定承诺' };
}

test('bare dismissal and mismatched quotes are rejected without changing bytes; explicit cancellation appends and retries are idempotent', async t => {
    const { store, collection } = await fixture(t);
    await store.applyCommitted({ branches: [main], experiences: [evidence('promise', 'main', 1)] });
    const original = await collection.get('state');
    for (const [text, quote, ambiguous, reason] of [
        ['那就算了。', '那就算了。', true, 'ambiguous'],
        ['那就算了。', '那就算了。', false, 'ambiguous'],
        ['请继续。', explicit, false, 'anchor'],
    ]) {
        const result = await store.propose([cancel('promise', quote, ambiguous)], input('agent-turn', text));
        assert.deepEqual(result, { accepted: false, reason, evidenceVersion: 1 });
        assert.deepEqual(await collection.get('state'), original);
    }
    const context = { ...input('agent-turn', explicit), expectedEvidenceVersion: 1 };
    assert.equal(verifyProposals([cancel('promise')], await store.read(), context).accepted, true);
    assert.deepEqual(await collection.get('state'), original);
    const accepted = await store.propose([cancel('promise')], context);
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.evidenceVersion, 2);
    const committed = await store.read();
    assert.deepEqual(committed.experiences[0], original.experiences[0]);
    assert.deepEqual(committed.experiences.slice(1).map(row => [row.source, row.evidenceVersion]), [['mcp:test', 2], ['mcp:test', 2]]);
    assert.equal(committed.experiences.at(-1).quote, explicit);
    assert.equal(buildGroups(committed.experiences)[0].states.get('promise').status, 'cancelled');
    assert.equal((await store.propose([cancel('promise')], context)).evidenceVersion, 2);
    assert.deepEqual(await store.read(), committed);
    assert.equal((await store.propose([cancel('promise')], input('other-turn', explicit, 3))).reason, 'target');
});

test('subject ownership, POV and branch/time cutoffs are not writable from model metadata', async t => {
    const { store } = await fixture(t);
    const sibling = { ...main, branchId: 'sibling' };
    const child = { branchId: 'child', parentBranchId: 'main', forkedAt: 1 };
    await store.applyCommitted({ branches: [main, sibling, child], experiences: [
        evidence('allowed', 'main', 1),
        evidence('future', 'main', 2),
        evidence('private-cat', 'main', 1, { visibility: 'cat' }),
        evidence('not-owner', 'main', 1, { tags: ['commitment-owner:cat'] }),
        evidence('sibling-target', 'sibling', 1),
    ] });
    for (const target of ['future', 'private-cat', 'not-owner', 'sibling-target', 'missing']) {
        assert.deepEqual(await store.propose([cancel(target)], input('child-turn', explicit, 2, 'child')),
            { accepted: false, reason: 'target', evidenceVersion: 1 });
    }
    assert.equal((await store.propose([cancel('allowed')], { ...input('child-turn', explicit, 2, 'child'), subject: 'cat' })).reason, 'invalid');
    assert.equal((await store.propose([cancel('allowed')], input('child-turn', explicit, 2, 'child'))).accepted, true);
    const current = await store.read();
    for (const [branchId, expected] of [['main', 'active'], ['child', 'cancelled']]) {
        const visible = visibleExperiences(activeExperiences(current), current.branches, { branchId, time: 4, subject: 'user' });
        assert.equal(buildGroups(visible).find(group => group.states.has('allowed')).states.get('allowed').status, expected);
    }
    await store.hideBranches(id => id === 'child');
    assert.equal((await store.propose([cancel('allowed')], input('new-turn', explicit, 3, 'child'))).reason, 'scope');
});

test('previews do not authorize stale commits, and desktop verified rows share the raw turn transaction', async t => {
    const { store } = await fixture(t);
    const first = await store.applyCommitted({ branches: [main], experiences: [evidence('promise', 'main', 1)] });
    const context = { ...input('desktop-turn', explicit), source: 'desktop', expectedEvidenceVersion: first.evidenceVersion };
    const proposal = [cancel('promise')];
    const preview = verifyProposals(proposal, first, context);
    assert.equal(preview.accepted, true);
    const raw = evidence(context.anchorId, 'main', 2, { eventType: 'user-utterance', quote: explicit, tags: [], targetStatus: null });
    const oneCommit = await store.applyCommitted({ experiences: [raw], verified: { proposals: proposal, context } });
    assert.equal(oneCommit.evidenceVersion, 2);
    assert.equal(oneCommit.experiences.find(row => row.id === preview.ids[0]).evidenceVersion, 2);
    assert.equal(oneCommit.experiences.find(row => row.id === context.anchorId).evidenceVersion, 2);
    const append = { action: 'record', targetId: null, evidenceQuote: '到了。', ambiguous: false, reason: '明确经历' };
    assert.equal((await store.propose([append], { ...input('stale', '到了。', 3), expectedEvidenceVersion: 1 })).reason, 'stale');
    assert.equal(await store.applyCommitted({ experiences: [raw], expectedEvidenceVersion: 1 }), undefined);
    assert.deepEqual((await store.read()).commits, [{ source: 'desktop', evidenceVersion: 1 }, { source: 'desktop', evidenceVersion: 2 }]);
});

async function fixture(t) {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-proposals-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const collection = createPluginCollections(dataDir)('memory-v1');
    return { collection, store: createMemoryStore(collection) };
}
