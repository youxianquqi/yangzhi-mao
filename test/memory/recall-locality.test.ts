import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { recallContext } from '../../src/memory/recall.ts';
import { loadSnapshotLedgerPage } from '../../src/memory/recall-select.ts';
import { createPersistenceFacade } from '../../src/persistence/facade.ts';
import { findRecallSubstringCandidates } from '../../src/persistence/recall-substring-index.ts';
import { writeFixtureBranch, writeFixtureExperience } from '../recall-perf-fixture.ts';
import { headCas, openFixture } from '../regression-fixtures.ts';

test('paged opening and indexed history are field-for-field equal across lineage, subjects and time', async (t) => {
  const { facade, scope, branchId, dir } = await openFixture(t);
  await facade.chat.createThread({ characterId: 'cat', id: 'child', name: '分支' });
  await facade.chat.createThread({ characterId: 'cat', id: 'grandchild', name: '后续分支' });
  const turn = await facade.chat.publishTurn({ ...scope, userText: '聊天原文小雨来过', assistantText: '嗯', collectionEligible: true });
  await facade.memory.commitLedgerTx((tx) => {
    writeFixtureBranch(tx, 'cat');
    const child = writeFixtureBranch(tx, 'child', 100);
    const grandchild = writeFixtureBranch(tx, 'grandchild', 140, child);
    const edge = tx.db.prepare('INSERT INTO experience_edges VALUES (?, ?, ?, ?, ?, ?)');
    const link = (from: string, to: string, rel = 'provenance', group = 0) =>
      edge.run(from, to, rel === 'provenance' || rel === 'causal_parent' ? 'hard_proof' : 'effect', rel, group, tx.evidenceVersion);
    const mem = 'core' as const;
    writeFixtureExperience(tx, 'host', 1, '聊天原文小雨来过', {
      eventType: 'user_utterance', originKind: 'desktop_chat', longTermScope: 'branch',
      hostGeneration: turn.head.generation, hostMid: turn.userMid, hostPosition: 0,
    });
    link(writeFixtureExperience(tx, 'host-fact', 2, '小雨来过', { memory: mem }), 'host');
    writeFixtureExperience(tx, 'old', 3, '小雨约我去海边', { memory: mem, eventType: 'commitment', targetStatus: 'active' });
    link(writeFixtureExperience(tx, 'cancel', 112, '小雨取消海边的约定', {
      branchId: child, knownAtCat: null, eventType: 'cancel', targetStatus: 'cancelled',
    }), 'old', 'status_change');
    link(writeFixtureExperience(tx, 'fix', 130, '更正小雨并未取消海边的约定', {
      branchId: child, eventType: 'correction', knownAtCat: null,
    }), 'cancel', 'correction');
    link(writeFixtureExperience(tx, 'new', 145, '另约小雨改为去河边', {
      branchId: grandchild, eventType: 'supersession',
    }), 'fix', 'supersession');
    writeFixtureExperience(tx, 'raw', 4, '私密原话藏着银铃铛 ABC42', { eventType: 'user_utterance', memory: mem });
    link(writeFixtureExperience(tx, 'hidden', 5, '银铃铛，角色未被告知', { knownAtCat: null }), 'raw');
    writeFixtureExperience(tx, 'old-name', 7, '原先叫阿白', { memory: mem });
    writeFixtureExperience(tx, 'new-name', 9, '后来叫阿夜', { memory: 'archived_history' });
    tx.db.prepare("INSERT INTO emotions VALUES ('emotion', ?, 'user', '期待', 'old', 0.8, 0.9, 3, ?, ?)")
      .run(branchId, Number.MAX_SAFE_INTEGER, tx.evidenceVersion);
    for (const [id, val, at] of [['old-name', '阿白', 7], ['new-name', '阿夜', 9]] as const) {
      tx.db.prepare("INSERT INTO user_card_facts VALUES (?, ?, 'name', ?, ?, ?, 0)")
        .run(id, branchId, JSON.stringify(val), id, at);
    }
    writeFixtureExperience(tx, 'topic-only', 11, '记录与主题的换行无关', { topic: '星光灯塔' });
    writeFixtureExperience(tx, 'unicode', 12, '希腊 ΟΣ！全角ＨＯＭＥ，标记🧩🧩🧩', { topic: 'ＯΣ' });
    writeFixtureExperience(tx, 'late-on-parent', 1900, '父分支在分叉后不公开', { memory: mem });
    // Deterministic PRNG: two branches, sparse unknown/delayed observations, activity and L2 pressure.
    let state = 0x43aa9d01;
    for (let i = 0; i < 72; ++i) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const target = i % 3 === 0 ? grandchild : i % 3 === 1 ? child : branchId;
      const at = (target === grandchild ? 140 : target === child ? 100 : 14) + i;
      writeFixtureExperience(tx, `rand-${i}`, at, `这是第 ${i} 条小雨记录`, {
        branchId: target, knownAtCat: (state & 3) === 0 ? null : at + (state & 7),
        subject: state & 8 ? 'user' : 'cat', topic: `记录${i}`, memory: i < 60 ? mem : 'archived_history',
      });
    }
  });
  const fingerprint = () => {
    const db = new DatabaseSync(join(dir, 'memory', 'memory.sqlite'), { readOnly: true });
    try {
      return ['commits', 'experiences', 'retention_state', 'memory_items', 'receipts', 'recall_substring_dirty']
        .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    } finally {
      db.close();
    }
  };
  const before = fingerprint();
  const snap = facade.memory.openReadSnapshot(branchId);
  try {
    const page = loadSnapshotLedgerPage(snap.db, branchId, turn.head.generation, 'cat');
    assert.ok(page && page.embargoedAnchors.has('raw'));
    assert.equal(page.maxVisibleTurn, 1900);
    assert.ok(!page.visibleIds.has('topic-only'));
  } finally {
    snap.close();
  }
  const parentOpening = await recallContext(facade, { ...scope, subject: 'cat', query: '' });
  assert.equal(parentOpening.emotionSummary?.[0]?.sourceExpId, 'old');
  const childOpening = await recallContext(facade, { ...scope, threadId: 'grandchild', subject: 'user', query: '' });
  assert.ok(childOpening.l2Topics?.length);
  for (const threadId of ['cat', 'child', 'grandchild']) {
    for (const subject of ['cat', 'user'] as const) {
      for (const viewpoint of [undefined, 4, 100, 130, 152]) {
        for (const query of ['', '小雨', '雨', '42', 'C4', '星光灯塔', 'home', '🧩🧩🧩', 'ος', '"']) {
          const input = { ...scope, threadId, subject, viewpoint, query, tokenBudget: iBudget(query, viewpoint) };
          const fast = await recallContext(facade, input, 'auto');
          assert.equal(fast.status, 'verified');
          assert.deepEqual(fast, await recallContext(facade, input, 'full'), JSON.stringify(input));
        }
      }
    }
  }
  assert.deepEqual(fingerprint(), before);
  await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0 });
  for (const query of ['', '小雨']) {
    const input = { ...scope, subject: 'cat' as const, query };
    const out = await recallContext(facade, input);
    assert.deepEqual(out, await recallContext(facade, input, 'full'));
    assert.ok(out.evidence.every((item) => !['host', 'host-fact'].includes(item.experience.id)));
  }
});

function iBudget(query: string, viewpoint?: number): number {
  return query ? 420 : viewpoint === 130 ? 128 : 8192;
}

test('ambiguous ordering falls back; legacy-v1 migration is write-only, dirty IDs and rebuilt indexes retain exact topics', async (t) => {
  const fixture = await openFixture(t);
  const { scope, branchId, dir } = fixture;
  const input = { ...scope, subject: 'cat' as const, query: '星光灯塔' };
  await fixture.facade.memory.commitLedgerTx((tx) => {
    writeFixtureBranch(tx, 'cat');
    writeFixtureExperience(tx, 'toy', 10, '冷藏的草莓', { topic: '星光灯塔', memory: 'core' });
    writeFixtureExperience(tx, 'source1', 1, '我当时说过的那句');
    writeFixtureExperience(tx, 'source2', 2, '我后来原话再次提及');
    tx.db.exec(`INSERT INTO experience_edges VALUES
      ('toy', 'source1', 'hard_proof', 'causal_parent', 0, ${tx.evidenceVersion}),
      ('toy', 'source2', 'hard_proof', 'causal_parent', 1, ${tx.evidenceVersion});
      DROP TRIGGER recall_substring_insert;
      DROP TRIGGER recall_substring_update;
      DROP TRIGGER recall_substring_delete;
      DROP TABLE recall_substring_dirty;
      DROP TABLE recall_substring_fts;
      DELETE FROM store_meta WHERE key='recall_substring_schema';`);
  });
  await fixture.facade.close();
  const reopened = createPersistenceFacade({ dataDir: dir });
  const inspect = <T>(fn: (db: DatabaseSync) => T) => {
    const snapshot = reopened.memory.openReadSnapshot(branchId);
    try { return fn(snapshot.db); } finally { snapshot.close(); }
  };
  try {
    const before = await recallContext(reopened, input);
    assert.equal(before.evidence[0].experience.id, 'toy');
    assert.equal(inspect((db) => findRecallSubstringCandidates(db, [branchId], ['星光灯塔'])), undefined);
    assert.equal(inspect((db) => loadSnapshotLedgerPage(db, branchId, before.head!.generation, 'cat')), undefined);
    assert.deepEqual(await recallContext(reopened, { ...input, query: '' }), await recallContext(reopened, { ...input, query: '' }, 'full'));
    await reopened.memory.commitLedgerTx(({ db }) => {
      // Direct legacy SQL write is covered by the dirty journal even if the exact index writer was not invoked.
      db.exec("UPDATE experiences SET topic = '蔚蓝裂谷' WHERE id = 'toy'");
    });
    assert.ok(inspect((db) => findRecallSubstringCandidates(db, [branchId], ['蔚蓝裂谷']))?.has('toy'));
    const newer = { ...input, query: '蔚蓝裂谷' };
    assert.deepEqual(await recallContext(reopened, newer), await recallContext(reopened, newer, 'full'));
    await reopened.index.rebuildBranchIndex(branchId);
    assert.ok(inspect((db) => findRecallSubstringCandidates(db, [branchId], ['蔚蓝裂谷']))?.has('toy'));
    assert.equal(inspect((db) => db.prepare('SELECT count(*) AS n FROM recall_substring_dirty').get()?.n), 0);
    assert.deepEqual(await recallContext(reopened, newer), await recallContext(reopened, newer, 'full'));
  } finally {
    await reopened.close();
  }
});
