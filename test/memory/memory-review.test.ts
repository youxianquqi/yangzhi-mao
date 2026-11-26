import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryCore, estimateTokens, resolveEffectiveStates, verifyProposals } from '../../src/memory/core.ts';
import type { Experience, ExperienceEdge, ProposeInput } from '../../src/memory/types.ts';
import { formatBranchId } from '../../src/persistence/facade.ts';
import { createLockFence } from '../../src/persistence/locks.ts';
import { headCas, openFixture, proposal, proposalInput, requireAccepted } from '../regression-fixtures.ts';

test('B6 an invisible prerequisite makes a dependent proof incomplete', async (t) => {
  const { core, scope } = await openFixture(t);
  const privateSource = requireAccepted(await core.propose(proposalInput(scope, 'b6-original', '只有我知道的便签', {
    knownAtCat: null,
  })));
  const quote = '藤架上挂着木牌';
  const dependent = requireAccepted(await core.propose(proposalInput(scope, 'b6-dependent', quote, {
    additionalEdges: [{ toExpId: privateSource.experienceIds[0], edgeClass: 'hard_proof', relationKind: 'provenance' }],
  })));
  const cat = await core.recall({ ...scope, subject: 'cat', query: '木牌' });
  assert.equal(cat.sufficiency, 'insufficient');
  assert.ok(!cat.evidence.some((item) => item.experience.id === dependent.experienceIds[0]));
  const user = await core.recall({ ...scope, subject: 'user', query: '木牌' });
  assert.equal(user.sufficiency, 'sufficient_exact');
  assert.ok(user.evidence.some((item) => item.experience.id === dependent.experienceIds[0]));
  assert.ok(user.evidence.some((item) => item.experience.id === privateSource.experienceIds[0]));
});

test('B7 proposal commits its host head and repairs stale evidence before writing', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t);
  const quote = '我答应周六取围巾';
  const turn = await facade.chat.publishTurn({
    ...scope, userText: quote, assistantText: '我记得', collectionEligible: true,
  });
  const old = requireAccepted(await core.propose(proposalInput(scope, 'b7-commitment', quote, {
    source: 'desktop', hostMid: turn.userMid, hostGeneration: turn.head.generation, hostPosition: 0,
    proposals: [proposal('commitment', quote)],
  })));
  const firstSnapshot = facade.memory.openReadSnapshot(branchId);
  try {
    assert.equal(firstSnapshot.readBranchSync()?.syncedRevisionToken, turn.head.revisionToken);
    assert.equal(firstSnapshot.readBranchSync()?.updatedVersion, old.evidenceVersion);
  } finally {
    firstSnapshot.close();
  }

  const truncated = await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0 });
  const followup = '我取消了周六取围巾的约定';
  const refused = await core.propose(proposalInput(scope, 'b7-followup', followup, {
    proposals: [proposal('cancel', followup, old.experienceIds[0])],
  }));
  assert.ok(!refused.accepted);
  assert.equal(refused.code, 'TARGET_NOT_FOUND');
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    assert.equal(snapshot.readBranchSync()?.syncedRevisionToken, truncated.head.revisionToken);
    assert.equal(snapshot.db.prepare('SELECT invalidated FROM experiences WHERE id = ?').get(old.experienceIds[0])?.invalidated, 1);
  } finally {
    snapshot.close();
  }
});

test('B8 historical recall uses global ordinals after archive compaction', async (t) => {
  const { facade, core, scope } = await openFixture(t, { activeWindowLimit: 2, shardSize: 2 });
  const base = { ...scope, assistantText: '收到', collectionEligible: true };
  await facade.chat.publishTurn({ ...base, userText: '早先的对话' });
  const later = await facade.chat.publishTurn({ ...base, userText: '后来放好雨伞' });
  const earlier = await core.recall({ ...scope, subject: 'user', query: '雨伞', viewpoint: 1 });
  assert.equal(earlier.status, 'verified');
  assert.deepEqual(earlier.recentMessages, []);
  assert.deepEqual(earlier.chatHits, []);
  const visible = await core.recall({ ...scope, subject: 'user', query: '雨伞', viewpoint: 3 });
  assert.deepEqual(visible.recentMessages.map((msg) => msg.mid), [later.userMid]);
  assert.deepEqual(visible.chatHits.map((hit) => [hit.mid, hit.ordinal]), [[later.userMid, 2]]);
});

test('B9 and H9 cross-branch invalidation retires dependent projections and preserves a separate proof', async (t) => {
  for (const path of ['mutate', 'reconcile'] as const) {
    const { facade, core, scope, branchId } = await openFixture(t);
    const parentQuote = '周六在温室等你';
    const turn = await facade.chat.publishTurn({
      ...scope, userText: parentQuote, assistantText: '明白', collectionEligible: true,
    });
    const original = requireAccepted(await core.propose(proposalInput(scope, 'b9-parent', parentQuote, {
      source: 'desktop', hostMid: turn.userMid, hostGeneration: turn.head.generation, hostPosition: 0,
    })));
    const independent = requireAccepted(await core.propose(proposalInput(scope, 'b9-other', '另一张备忘录')));
    const child = await facade.chat.createThread({ characterId: scope.characterId, id: 'child', name: '旁支' });
    const childScope = { ...scope, threadId: child.id };
    const childBranch = formatBranchId(childScope.characterId, childScope.partitionId, childScope.threadId);
    const proof = { toExpId: original.experienceIds[0], edgeClass: 'hard_proof', relationKind: 'provenance' } as const;
    const dependent = requireAccepted(await core.propose(proposalInput(childScope, 'b9-dependent', '我喜欢绘图', {
      parentBranchId: branchId, forkStoryTurn: 2, additionalEdges: [proof],
      longTermScope: 'character_independent',
      proposals: [{ ...proposal('record', '我喜欢绘图'), userCardFacts: [{ factKey: 'preference:绘图', value: true }] }],
    })));
    const alternate = requireAccepted(await core.propose(proposalInput(childScope, 'b9-alternate', '备用见证', {
      additionalEdges: [
        proof,
        { ...proof, toExpId: independent.experienceIds[0], witnessGroup: 1 },
      ],
    })));
    const dependentId = dependent.experienceIds[0];
    assert.ok(dependent.projectedFactKeys.includes('preference:绘图'));
    assert.ok((await facade.index.searchVisible({ branchId: childBranch, query: '绘图' }))
      .some((hit) => hit.rawDocId === dependentId));

    const truncated = await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0 });
    const invalidation = path === 'mutate'
      ? await core.mutate({ ...scope, kind: 'truncate', fromOrdinal: 0, removedMids: truncated.removedMids })
      : await facade.coordinator.reconcileBranch(branchId);
    assert.ok('invalidatedExperienceIds' in invalidation, JSON.stringify(invalidation));
    assert.ok(invalidation.invalidatedExperienceIds.includes(dependentId));
    assert.ok(!invalidation.invalidatedExperienceIds.includes(alternate.experienceIds[0]));

    const snapshot = facade.memory.openReadSnapshot(childBranch);
    try {
      const { db } = snapshot;
      assert.equal(db.prepare('SELECT invalidated FROM user_card_facts WHERE source_exp_id = ?').get(dependentId)?.invalidated, 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM chat_search_fts WHERE branch_id = ? AND doc_id = ?')
        .get(childBranch, `exp:${dependentId}`)?.n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM search_bigrams WHERE branch_id = ? AND doc_id = ?')
        .get(childBranch, dependentId)?.n, 0);
      for (const key of [`branch:${childBranch}`, `card:${childBranch}`, `exp:${dependentId}`]) {
        assert.equal(db.prepare('SELECT updated_version FROM scope_versions WHERE scope_key = ?')
          .get(key)?.updated_version, invalidation.evidenceVersion);
      }
    } finally {
      snapshot.close();
    }
  }
});

test('H6 recall charges shared originals once and excludes incomplete state closures', async (t) => {
  const { facade, core, scope } = await openFixture(t);
  const quote = '我答应周六把石榴和玻璃罐带去温室';
  const response = '我记下了';
  const turn = await facade.chat.publishTurn({
    ...scope, userText: quote, assistantText: response, collectionEligible: true,
  });
  const commitment = requireAccepted(await core.propose(proposalInput(scope, 'h6-commitment', quote, {
    source: 'desktop', hostMid: turn.userMid, hostGeneration: turn.head.generation, hostPosition: 0,
    proposals: [proposal('commitment', quote)],
  })));
  const recall = { ...scope, subject: 'user' as const, query: '石榴' };
  const initial = await core.recall(recall);
  assert.equal(initial.recentMessages.length, 2);
  assert.equal(initial.chatHits.length, 1);
  assert.equal(initial.evidence.length, 2);
  const evidenceLabels = initial.evidence.reduce((total, { experience: exp, effectiveStatus }) =>
    total + estimateTokens(`[${exp.occurredAt}|${exp.subject}|${exp.eventType}|${effectiveStatus}] `), 0);
  assert.equal(
    initial.totalEstimatedTokens,
    initial.roleCore.estimatedTokens + evidenceLabels + estimateTokens(quote) + estimateTokens(response) + 12,
  );

  const change = '我取消了周六把石榴和玻璃罐带去温室的决定，今天就许下这条新的明确约定';
  requireAccepted(await core.propose(proposalInput(scope, 'h6-cancel', change, {
    proposals: [proposal('cancel', change, commitment.experienceIds[0])],
  })));
  const full = await core.recall(recall);
  assert.equal(full.effectiveStates[commitment.experienceIds[0]].status, 'cancelled');
  const limited = await core.recall({ ...recall, tokenBudget: initial.totalEstimatedTokens });
  assert.equal(limited.sufficiency, 'insufficient');
  assert.ok(!limited.evidence.some((item) => item.experience.id === commitment.experienceIds[0]));
});

test('H7 ambiguous topic targets and tied corrections are conflicts', async (t) => {
  const { core, scope } = await openFixture(t);
  const quotes = ['我答应周一带蓝色围巾', '我答应周二带黄色围巾'];
  const one = requireAccepted(await core.propose(proposalInput(scope, 'h7-first', quotes[0], {
    proposals: [{ ...proposal('commitment', quotes[0]), topic: '围巾' }],
  })));
  requireAccepted(await core.propose(proposalInput(scope, 'h7-second', quotes[1], {
    proposals: [{ ...proposal('commitment', quotes[1]), topic: '围巾' }],
  })));
  const limit = '我取消周一带围巾的约定';
  const ambiguous = await core.propose(proposalInput(scope, 'h7-cancel', limit, {
    proposals: [proposal('cancel', limit, one.experienceIds[0])],
  }));
  assert.ok(!ambiguous.accepted);
  assert.equal(ambiguous.code, 'TARGET_CONFLICT');

  const target = one.experiences.find((experience) => experience.id === one.experienceIds[0]);
  assert.ok(target);
  const corrections: Experience[] = ['correction-a', 'correction-b'].map((id) => ({
    ...target, id, eventType: 'correction', targetStatus: null,
    occurredAt: target.occurredAt + 1, createdVersion: target.createdVersion + 1,
  }));
  const edges: ExperienceEdge[] = corrections.map((correction) => ({
    fromExpId: correction.id, toExpId: target.id, edgeClass: 'effect',
    relationKind: 'correction', witnessGroup: 0, createdVersion: correction.createdVersion,
  }));
  assert.equal(resolveEffectiveStates([target, ...corrections], edges).get(target.id)?.status, 'conflict');
});

test('H8 proposals fence parent and auth and bind canonical receipts to semantic input', async (t) => {
  const { dir, facade, core, scope, branchId } = await openFixture(t);
  const quote = '窗边可见柳树';
  const input = proposalInput(scope, 'h8-receipt', quote, { occurredAt: 1 });
  const original = requireAccepted(await core.propose(input));
  const ordered = proposal('record', quote);
  const reordered = {
    reason: ordered.reason, ambiguous: ordered.ambiguous, targetId: ordered.targetId,
    evidenceQuote: ordered.evidenceQuote, action: ordered.action,
  };
  const replay = requireAccepted(await core.propose({ ...input, proposals: [reordered] }));
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceVersion, original.evidenceVersion);
  const changed: Partial<ProposeInput>[] = [
    { occurredAt: 2 }, { knownAtCat: null }, { anchorId: 'another-anchor' },
    { additionalEdges: [{ toExpId: original.experienceIds[0], edgeClass: 'soft_link', relationKind: 'semantic_link' }] },
  ];
  for (const patch of changed) {
    const denied = await core.propose({ ...input, ...patch });
    assert.ok(!denied.accepted);
    assert.equal(denied.code, 'ID_CONFLICT');
  }

  const child = await facade.chat.createThread({ characterId: scope.characterId, id: 'child', name: '分支' });
  const childScope = { ...scope, threadId: child.id };
  const occupied = createLockFence(dir);
  await occupied.withFence({ threads: [scope.threadId] }, async () => {
    await assert.rejects(() => core.propose(proposalInput(childScope, 'h8-child', '分支记录', {
      parentBranchId: branchId, forkStoryTurn: 1,
    })), { code: 'CHARACTER_BUSY' });
  });

  const version = await facade.memory.readEvidenceVersion();
  const revokedCore = createMemoryCore({
    ...facade,
    withFence: async (fence, fn) => {
      if (fence.auth) await facade.bumpAuthEpoch();
      return facade.withFence(fence, fn);
    },
  });
  const denied = await revokedCore.propose(proposalInput(scope, 'h8-before-revoke', '稍后写入'));
  assert.ok(!denied.accepted);
  assert.equal(denied.code, 'AUTH_REVOKED');
  assert.equal(await facade.memory.readEvidenceVersion(), version);
});

test('H9 additional witnesses cannot reference a different character or create an unchecked effect', async (t) => {
  const { facade, core, scope } = await openFixture(t);
  const external = await facade.chat.createCharacter({ id: 'other-cat', name: '另一只猫', description: '黑猫' });
  const otherScope = { ...scope, characterId: external.id, threadId: external.id };
  const remote = requireAccepted(await core.propose(proposalInput(otherScope, 'h9-other', '独立记忆')));
  const local = requireAccepted(await core.propose(proposalInput(scope, 'h9-local', '本地记录')));
  const invalid = [
    { toExpId: remote.experienceIds[0], edgeClass: 'hard_proof', relationKind: 'provenance', code: 'SCOPE_VIOLATION' },
    { toExpId: local.experienceIds[0], edgeClass: 'effect', relationKind: 'correction', code: 'INVALID_INPUT' },
  ] as const;
  const version = await facade.memory.readEvidenceVersion();
  for (const [index, { code, ...edge }] of invalid.entries()) {
    const refused = await core.propose(proposalInput(scope, `h9-invalid-${index}`, '另一条本地记录', { additionalEdges: [edge] }));
    assert.ok(!refused.accepted);
    assert.equal(refused.code, code);
  }
  assert.equal(await facade.memory.readEvidenceVersion(), version);
});

test('H10 invalid branch proposals return a complete rejection without committing', async (t) => {
  const { facade, core, scope } = await openFixture(t);
  const version = await facade.memory.readEvidenceVersion();
  const outcome = await core.propose(proposalInput(scope, 'h10-fork', '手写记录', { forkStoryTurn: 1 }));
  assert.ok(outcome.accepted === false);
  assert.equal(outcome.code, 'SCOPE_VIOLATION');
  assert.equal(outcome.evidenceVersion, version);
  assert.equal(await facade.memory.readEvidenceVersion(), version);
});

test('H11 filler-prefixed dismissals and pronoun fragments cannot authorize changes', () => {
  for (const [anchorText, quote] of [
    ['嗯，那就算了。', '嗯，那就算了。'],
    ['我取消了周六取围巾的约定', '我'],
    ['Ｗｅｌｌ，ｆｏｒｇｅｔ ｉｔ。', 'Ｗｅｌｌ，ｆｏｒｇｅｔ ｉｔ。'],
  ]) {
    const result = verifyProposals([proposal('cancel', quote, 'prior-commitment')], {
      source: 'mcp:test', branchId: 'cat:default:cat', subject: 'user', anchorText,
    });
    assert.ok(!result.accepted);
    assert.equal(result.code, 'BARE_DISMISSAL');
  }
});

test('recent channel prioritizes active commitments, enforces closures/viewpoint, and respects budgets on empty queries', async (t) => {
  const { facade, core, scope } = await openFixture(t);
  const commitQuote = '我答应周日给窗台绿萝换盆';
  const commit = requireAccepted(await core.propose(proposalInput(scope, 'recent-commit', commitQuote, {
    occurredAt: 1,
    proposals: [proposal('commitment', commitQuote)],
  })));
  const cancelledQuote = '我答应明天去借旧杂志';
  const cancelled = requireAccepted(await core.propose(proposalInput(scope, 'recent-cancelled', cancelledQuote, {
    occurredAt: 2,
    proposals: [proposal('commitment', cancelledQuote)],
  })));
  const cancelAct = '我取消了明天去借旧杂志的计划';
  requireAccepted(await core.propose(proposalInput(scope, 'recent-cancel-act', cancelAct, {
    occurredAt: 3,
    proposals: [proposal('cancel', cancelAct, cancelled.experienceIds[0])],
  })));
  const newerRecordQuote = '今天把书桌抽屉擦干净了';
  const newerRecord = requireAccepted(await core.propose(proposalInput(scope, 'recent-record', newerRecordQuote, {
    occurredAt: 4,
  })));
  const hiddenFromCat = requireAccepted(await core.propose(proposalInput(scope, 'recent-secret', '我心里偷偷记着备用钥匙位置', {
    occurredAt: 5,
    knownAtCat: null,
  })));
  const turn = await facade.chat.publishTurn({
    ...scope, userText: commitQuote, assistantText: '好的', collectionEligible: true,
  });

  const userEmpty = await core.recall({ ...scope, subject: 'user', query: '' });
  assert.equal(userEmpty.status, 'verified');
  assert.equal(userEmpty.sufficiency, 'sufficient_exact');
  assert.equal(userEmpty.evidence[0].experience.id, commit.experienceIds[0]);
  assert.ok(userEmpty.evidence[0].matchedBy.includes('recent'));
  const commitIdx = userEmpty.evidence.findIndex((item) => item.experience.id === commit.experienceIds[0]);
  const newerIdx = userEmpty.evidence.findIndex((item) => item.experience.id === newerRecord.experienceIds[0]);
  assert.ok(commitIdx >= 0 && newerIdx > commitIdx, 'Active commitment should precede newer non-commitment records');
  assert.ok(userEmpty.evidence.some((item) => item.experience.id === hiddenFromCat.experienceIds[0]));

  const catEmpty = await core.recall({ ...scope, subject: 'cat', query: '' });
  assert.equal(catEmpty.status, 'verified');
  assert.ok(!catEmpty.evidence.some((item) => item.experience.id === hiddenFromCat.experienceIds[0]));

  const capped = await core.recall({ ...scope, subject: 'user', query: '', maxCandidates: 2 });
  assert.equal(capped.sufficiency, 'sufficient_approx');
  assert.equal(capped.evidence.length, 2);
  assert.equal(capped.evidence[0].experience.id, commit.experienceIds[0]);

  const earlierViewpoint = await core.recall({ ...scope, subject: 'user', query: '', viewpoint: 1 });
  assert.equal(earlierViewpoint.sufficiency, 'sufficient_exact');
  assert.ok(earlierViewpoint.evidence.some((item) => item.experience.id === commit.experienceIds[0]));
  assert.ok(!earlierViewpoint.evidence.some((item) => item.experience.id === newerRecord.experienceIds[0]));
  assert.ok(turn.userMid.length > 0);
});
