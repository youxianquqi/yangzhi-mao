import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createPersistenceFacade } from '../../src/persistence/facade.ts';
import { writeFixtureBranch, writeFixtureExperience } from '../recall-perf-fixture.ts';
import { openFixture, proposalInput, requireAccepted } from '../regression-fixtures.ts';

test('idle sweep skips busy fences and preserves live/young evidence, receipts and evidence version', async (t) => {
  const { facade, branchId, core, scope, dir } = await openFixture(t);
  assert.deepEqual(await facade.maintainIdle(branchId), { status: 'uninitialized' });
  const frozen = createPersistenceFacade({ dataDir: dir, safeMode: true });
  try {
    assert.deepEqual(await frozen.maintainIdle(branchId), { status: 'safe_mode' });
  } finally {
    await frozen.close();
  }
  await facade.memory.commitLedgerTx((tx) => {
    writeFixtureBranch(tx, 'cat');
    writeFixtureExperience(tx, 'old', 1, '已失效旧火车票', { invalidated: true, invalidatedVersion: tx.evidenceVersion });
    writeFixtureExperience(tx, 'live', 2, '未失效旧火车票');
  }, { createdAt: '2000-01-01T00:00:00.000Z' });
  await facade.memory.commitLedgerTx((tx) => {
    writeFixtureExperience(tx, 'young', 3, '刚失效旧火车票', { invalidated: true, invalidatedVersion: tx.evidenceVersion });
    // This is an actual residual from a legacy writer; normal invalidation deletes primary index rows.
  });
  const input = proposalInput(scope, 'surviving-receipt', '确实保留这张未失效的车票');
  const receipt = requireAccepted(await core.propose(input));
  const version = await facade.memory.readEvidenceVersion();
  const lists = () => {
    const db = new DatabaseSync(join(dir, 'memory', 'memory.sqlite'), { readOnly: true });
    try {
      return [
        db.prepare("SELECT doc_id AS id FROM chat_search_fts WHERE doc_id IN ('exp:old', 'exp:young', 'exp:live') ORDER BY id").all(),
        db.prepare("SELECT DISTINCT doc_id AS id FROM search_bigrams WHERE doc_id IN ('old', 'young', 'live') ORDER BY id").all(),
        db.prepare("SELECT exp_id AS id FROM recall_substring_fts WHERE exp_id IN ('old', 'young', 'live') ORDER BY id").all(),
      ].map((rows) => rows.map((row) => row.id));
    } finally {
      db.close();
    }
  };
  await facade.withFence({ threads: [scope.threadId] }, async () => {
    assert.deepEqual(await facade.maintainIdle(branchId), { status: 'busy' });
  });
  assert.deepEqual(lists(), [['exp:live', 'exp:old', 'exp:young'], ['live', 'old', 'young'], ['live', 'old', 'young']]);
  const pinnedReader = facade.memory.openReadSnapshot(branchId);
  try {
    const result = await facade.maintainIdle(branchId);
    assert.equal(result.status, 'ok');
    if (result.status !== 'ok') return;
    assert.equal(result.checkpoint, 'busy');
    assert.ok(result.removed > 2);
  } finally {
    pinnedReader.close();
  }
  const clean = await facade.maintainIdle(branchId);
  assert.equal(clean.status, 'ok');
  if (clean.status === 'ok') assert.equal(clean.checkpoint, 'truncated');
  assert.deepEqual(lists(), [['exp:live', 'exp:young'], ['live', 'young'], ['live', 'young']]);
  assert.equal(await facade.memory.readEvidenceVersion(), version);
  assert.equal(requireAccepted(await core.propose(input)).evidenceVersion, receipt.evidenceVersion);
});
