import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMemoryCore } from '../../src/memory/core.ts';
import { createPersistenceFacade } from '../../src/persistence/facade.ts';
import type { PersistenceFacade } from '../../src/persistence/types.ts';
import { headCas, openFixture, proposal, proposalInput, requireAccepted } from '../regression-fixtures.ts';

function readLedger(facade: PersistenceFacade, branchId: string) {
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    const items = snapshot.db.prepare(
      'SELECT memory_id, core_status, suppress_in_snapshot, updated_version FROM memory_items ORDER BY memory_id',
    ).all();
    return {
      version: snapshot.evidenceVersion,
      items,
      coreCount: items.filter((item) => ['core', 'protected_core'].includes(String(item.core_status))).length,
      experiences: snapshot.db.prepare('SELECT id FROM experiences ORDER BY id').all(),
      links: snapshot.db.prepare('SELECT * FROM memory_item_experiences ORDER BY exp_id').all(),
      activation: snapshot.db.prepare(
        'SELECT exp_id, activation, last_reinforced_at, updated_version FROM retention_state ORDER BY exp_id',
      ).all(),
    };
  } finally {
    snapshot.close();
  }
}

test('K-1, K and K+1 use a single conditional replacement and amendments share one stable memory', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t);
  const state = () => readLedger(facade, branchId);
  const submit = async (id: string, quote: string, p = proposal('record', quote)) =>
    requireAccepted(await core.propose(proposalInput(scope, id, quote, { proposals: [p] })));
  requireAccepted(await core.propose(proposalInput(scope, 'k3', '把核心容量设置成三件', { capacityK: 3, proposals: [] })));
  const oldQuote = '红树林手记仅在雨季开放，带旧纸票可以入场';
  const low = await submit('low', oldQuote, {
    ...proposal('record', oldQuote), memory: { coverageLevel: 1, coverageKey: '红树林手记开放条件' },
  });
  await submit('ordinary', '从东站换乘时我想走无障碍入口');
  assert.equal(state().coreCount, 2);
  const originalQuote = '我答应周六去芦苇湖，停雨才出门';
  const agreement = await submit('commit', originalQuote, proposal('commitment', originalQuote));
  assert.equal(state().coreCount, 3);
  assert.equal(agreement.affectedSummary[0].coreStatus, 'protected_core');

  const boundaryQuote = '遇到争执时请等我先开口';
  const replacement = await submit('boundary', boundaryQuote, {
    ...proposal('record', boundaryQuote), memory: { importanceTier: 'boundary' },
  });
  assert.equal(state().coreCount, 3);
  assert.equal(replacement.affectedSummary[0].replacedMemoryId, low.affectedSummary[0].memoryId);
  assert.equal(state().items.find((item) => item.memory_id === low.affectedSummary[0].memoryId)?.core_status,
    'archived_history');

  const revisedQuote = '芦苇湖改到周日，停雨才出门';
  const revision = await submit('revise', revisedQuote, proposal('revise_commitment', revisedQuote, agreement.experienceIds[0]));
  assert.equal(revision.affectedSummary[0].memoryId, agreement.affectedSummary[0].memoryId);
  assert.equal(revision.affectedSummary[0].effectiveStatus, 'active');
  assert.equal(revision.affectedSummary[0].latestVersionExpId, revision.experienceIds[0]);
  const fulfilledQuote = '周日已经按条件去了芦苇湖';
  const fulfilled = await submit('fulfill', fulfilledQuote, proposal('fulfill', fulfilledQuote, revision.experienceIds[0]));
  assert.equal(fulfilled.affectedSummary[0].memoryId, agreement.affectedSummary[0].memoryId);
  assert.equal(fulfilled.affectedSummary[0].coreStatus, 'core');
  assert.equal(state().coreCount, 3);
  assert.equal(state().links.filter((link) => link.memory_id === agreement.affectedSummary[0].memoryId).length, 3);

  const before = state();
  const history = await core.recall({ ...scope, subject: 'user', query: '红树' });
  assert.equal(history.tokenBudget, 2048);
  assert.match(history.renderedContext, /仅在雨季开放，带旧纸票可以入场/);
  assert.ok(history.evidence.some((item) => item.memoryId === low.affectedSummary[0].memoryId &&
    item.coreStatus === 'archived_history' && item.matchedBy.includes('bigram')));
  assert.ok(history.evidence.some((item) => item.experience.id === low.anchorId));
  for (let i = 0; i < 2; i++) {
    const snapshot = await core.recall({ ...scope, subject: 'user', query: '' });
    assert.equal(snapshot.tokenBudget, 8192);
    assert.doesNotMatch(snapshot.renderedContext, /红树林手记|芦苇湖|周六/);
    await facade.coordinator.readBoth({ ...scope, subject: 'user' }, ({ evidenceVersion }) => evidenceVersion);
  }
  assert.deepEqual(state(), before);
});

test('K+1 protected request is archived with a durable receipt; user can unpin, remove, and admit it later', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t);
  const state = () => readLedger(facade, branchId);
  requireAccepted(await core.propose(proposalInput(scope, 'k2', '核心容量设置成两件', { capacityK: 2, proposals: [] })));
  const fixed = '请永久记住我收养小雨的第一天';
  const first = requireAccepted(await core.propose(proposalInput(scope, 'first', fixed, {
    proposals: [{ ...proposal('record', fixed), memory: { pin: true } }],
  })));
  const promise = '我答应明天带小雨回诊';
  requireAccepted(await core.propose(proposalInput(scope, 'promise', promise, {
    proposals: [proposal('commitment', promise)],
  })));
  const next = '请固定我和小雨搬家的那个灯笼夜';
  const input = proposalInput(scope, 'last', next, {
    proposals: [{ ...proposal('record', next), memory: { importanceTier: 'pinned' } }],
  });
  const saved = requireAccepted(await core.propose(input));
  const summary = saved.affectedSummary[0];
  assert.equal(saved.capacityStatus, 'full_all_protected');
  assert.equal(summary.capacityStatus, 'full_all_protected');
  assert.equal(summary.coreStatus, 'archived_history');
  assert.match(summary.explanation, /已记录到历史库，因核心名额已满且全受保护尚未入核/);
  const before = state();
  assert.equal(before.coreCount, 2);
  assert.ok(before.experiences.some((experience) => experience.id === saved.anchorId));
  const retry = requireAccepted(await core.propose(input));
  assert.deepEqual(retry, { ...saved, replay: true });
  assert.deepEqual(state(), before);
  const shrink = await core.propose(proposalInput(scope, 'shrink', '把容量缩到一件', { capacityK: 1, proposals: [] }));
  assert.equal(shrink.accepted, false);
  assert.deepEqual(state(), before);

  const removal = '取消固定收养那天，并把它移出核心';
  requireAccepted(await core.propose(proposalInput(scope, 'remove', removal, {
    proposals: [{ ...proposal('govern', removal, first.experienceIds[0]), memory: { pin: false, removeFromCore: true } }],
  })));
  assert.equal(state().coreCount, 1);
  const admit = '请再试着将灯笼夜置入核心';
  const promoted = requireAccepted(await core.propose(proposalInput(scope, 'admit', admit, {
    proposals: [{ ...proposal('govern', admit, saved.experienceIds[0]), memory: { requestCore: true } }],
  })));
  assert.equal(promoted.affectedSummary[0].memoryId, summary.memoryId);
  assert.equal(promoted.affectedSummary[0].coreStatus, 'protected_core');
  assert.equal(state().coreCount, 2);
});

test('fork inheritance and historical viewpoint omit unlearned facts and source hints in a mixed summary', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t);
  const past = '木窗旁留着我们约定的青瓷杯';
  const inherited = requireAccepted(await core.propose(proposalInput(scope, 'past', past, { occurredAt: 1 })));
  const fact = '星塔地下通道已经坍塌';
  const later = requireAccepted(await core.propose(proposalInput(scope, 'future', fact, {
    occurredAt: 2, knownAtCat: 6,
  })));
  const hint = '青瓷杯还在，但星塔下的路很快不能走了';
  const summary = requireAccepted(await core.propose(proposalInput(scope, 'summary', hint, {
    occurredAt: 3,
    additionalEdges: [{ toExpId: later.experienceIds[0], edgeClass: 'hard_proof', relationKind: 'causal_parent' }],
  })));
  await facade.chat.createThread({ characterId: scope.characterId, id: 'fork', name: '分支' });
  const child = { ...scope, threadId: 'fork' };
  await core.propose(proposalInput(child, 'fork', '我们把青瓷杯换到方桌上', { parentBranchId: branchId, forkStoryTurn: 4, occurredAt: 5 }));

  const live = await core.recall({ ...scope, subject: 'cat', query: '星塔', viewpoint: 6 });
  assert.match(live.renderedContext, /地下通道已经坍塌/);
  assert.match(live.renderedContext, /很快不能走了/);
  for (const history of [
    await core.recall({ ...scope, subject: 'cat', query: '青瓷杯 星塔', viewpoint: 4 }),
    await core.recall({ ...child, subject: 'cat', query: '青瓷杯 星塔' }),
    await core.recall({ ...child, subject: 'cat', query: '' }),
  ]) {
    const contents = JSON.stringify(history);
    assert.match(history.renderedContext, /木窗旁留着我们约定的青瓷杯/);
    assert.doesNotMatch(contents, /星塔|地下通道|快不能走/);
    assert.ok(!history.evidence.some(({ experience }) => [later.experienceIds[0], summary.experienceIds[0], summary.anchorId].includes(experience.id)));
    assert.ok(history.evidence.some(({ memoryId }) => memoryId === inherited.affectedSummary[0].memoryId));
  }
});

test('shared originals cannot leak suppressed items, and each subject and emotion has at most five active samples', async (t) => {
  const { core, scope } = await openFixture(t);
  const kept = '心慌时请给我留一点安静';
  const hidden = '潮汐病房的往事请别主动提起';
  const recorded = requireAccepted(await core.propose(proposalInput(scope, 'two-facts', `${kept}。${hidden}。`, {
    proposals: [
      { ...proposal('record', kept), memory: { importanceTier: 'boundary' } },
      { ...proposal('record', hidden), memory: { suppressInSnapshot: true, snapshotPriority: 100 },
        userCardFacts: [{ factKey: 'event', value: '潮汐病房' }] },
    ],
  })));
  const starting = await core.recall({ ...scope, subject: 'user', query: '' });
  assert.match(starting.renderedContext, /留一点安静/);
  assert.doesNotMatch(JSON.stringify(starting), /潮汐病房/);
  assert.match((await core.recall({ ...scope, subject: 'user', query: '潮汐病房' })).renderedContext, /潮汐病房/);
  const lift = '可以在合适时主动提起潮汐病房';
  requireAccepted(await core.propose(proposalInput(scope, 'lift-suppression', lift, {
    proposals: [{ ...proposal('govern', lift, recorded.experienceIds[1]), memory: { suppressInSnapshot: false } }],
  })));
  assert.match((await core.recall({ ...scope, subject: 'user', query: '' })).renderedContext, /潮汐病房/);

  for (const subject of ['user', 'cat'] as const) {
    for (let turn = 2; turn < 8; turn++) {
      const quote = `雨声让我又安心了一次（${subject} ${turn}）`;
      requireAccepted(await core.propose(proposalInput(scope, `emo-${subject}-${turn}`, quote, {
        source: 'desktop', subject, occurredAt: turn,
        proposals: [{ ...proposal('record', quote), emotions: [{ category: '安心', intensity: 0.5, confidence: 0.8 }] }],
      })));
    }
  }
  const withEmotions = await core.recall({ ...scope, subject: 'cat', query: '' });
  assert.deepEqual(withEmotions.emotionSummary?.map(({ subject, sampleCount }) => [subject, sampleCount]), [['cat', 5], ['user', 5]]);
});

test('additive migration reopens legacy schema and preserves old ledger history and replay', async (t) => {
  const { dir, facade, core, scope, branchId } = await openFixture(t);
  const quote = '我答应给白松修钟表，只换掉断齿';
  const input = proposalInput(scope, 'old-receipt', quote, { proposals: [proposal('commitment', quote)] });
  const written = requireAccepted(await core.propose(input));
  const version = await facade.memory.readEvidenceVersion();
  await facade.close();
  const raw = new DatabaseSync(join(dir, 'memory', 'memory.sqlite'));
  try {
    raw.exec(`
      DROP TABLE memory_item_experiences;
      DROP TABLE memory_items;
      DROP TABLE user_memory_config;
      DELETE FROM store_meta WHERE key = 'core_memory_schema';
      UPDATE receipts SET result_json = json_remove(result_json, '$.affectedSummary');
    `);
  } finally {
    raw.close();
  }
  for (let i = 0; i < 2; i++) {
    const reopened = createPersistenceFacade({ dataDir: dir });
    try {
      assert.equal(await reopened.memory.readEvidenceVersion(), version);
      const state = readLedger(reopened, branchId);
      assert.equal(state.coreCount, 1);
      assert.equal(state.items[0].memory_id, written.affectedSummary[0].memoryId);
      const memory = createMemoryCore(reopened);
      const replay = requireAccepted(await memory.propose(input));
      assert.equal(replay.replay, true);
      assert.equal(replay.evidenceVersion, version);
      assert.match(replay.affectedSummary[0].explanation, /白松修钟表/);
      assert.match((await memory.recall({ ...scope, subject: 'user', query: '' })).renderedContext, /只换掉断齿/);
    } finally {
      await reopened.close();
    }
  }
});

test('history finds archived chat shards and respects the contemporaneous message cutoff', async (t) => {
  const { core, facade, scope } = await openFixture(t, { activeWindowLimit: 2, shardSize: 2 });
  const old = await facade.chat.publishTurn({
    ...scope, userText: '宝石埋在白砂盆底', assistantText: '我听见了', collectionEligible: true,
  });
  await facade.chat.publishTurn({
    ...scope, userText: '把宝石移到了青铜匣', assistantText: '嗯', collectionEligible: true,
  });
  const older = await core.recall({ ...scope, subject: 'cat', query: '宝石', viewpoint: 1 });
  assert.equal(older.chatHits[0].mid, old.userMid);
  assert.match(older.renderedContext, /宝石埋在白砂盆底/);
  assert.doesNotMatch(JSON.stringify(older), /青铜匣/);
});

test('stale host recall projects retired evidence without writing the ledger or core qualification', async (t) => {
  const { core, facade, scope, branchId } = await openFixture(t);
  const quote = '琥珀吊坠留在蓝玻璃盒里';
  const turn = await facade.chat.publishTurn({
    ...scope, userText: quote, assistantText: '记下了', collectionEligible: true,
  });
  requireAccepted(await core.propose(proposalInput(scope, 'retire-on-read', quote, {
    source: 'desktop', hostMid: turn.userMid, hostGeneration: turn.head.generation, hostPosition: 0,
  })));
  await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0 });
  const before = readLedger(facade, branchId);
  const history = await core.recall({ ...scope, subject: 'user', query: '琥珀吊坠' });
  assert.equal(history.status, 'verified');
  const after = readLedger(facade, branchId);
  assert.doesNotMatch(JSON.stringify(history), /蓝玻璃盒/);
  assert.deepEqual(after, before);
});
