import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, symlink } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { atomicWriteText, readJsonFile, readJsonFileSync } from '../../src/persistence/atomic-json.ts';
import { createPersistenceFacade, type VisibleSearchQuery } from '../../src/persistence/facade.ts';
import { createJsonChatStore } from '../../src/persistence/json-chat-store.ts';
import { createLockFence } from '../../src/persistence/locks.ts';
import { createSqliteLedgerStore } from '../../src/persistence/sqlite-ledger-store.ts';
import { deferred, headCas, openFixture, proposal, proposalInput, requireAccepted, within, withTempDirectory } from '../regression-fixtures.ts';

const require = createRequire(import.meta.url);
const fsPromises = require('node:fs/promises') as { lstat: typeof lstat; readFile: typeof readFile };

test('B2 a subsequent turn or edit repairs a skipped index publication', async (t) => {
  const { dir, facade, scope, branchId } = await openFixture(t);
  const hostLocks = createLockFence(dir);
  const host = createJsonChatStore(dir, hostLocks);
  const turn = { ...scope, assistantText: '知道了', collectionEligible: true };
  await facade.chat.publishTurn({ ...turn, userText: '开始' });

  const skippedTurn = await hostLocks.withFence({ threads: [scope.threadId] }, () =>
    host.commitTurn({ ...turn, userText: '玉兰' }));
  await facade.chat.publishTurn({ ...turn, userText: '继续' });
  const afterTurn = await facade.index.searchVisible({ branchId, query: '玉兰' });
  assert.deepEqual(afterTurn.map((hit) => hit.rawDocId), [skippedTurn.userMessage.mid]);

  const skippedEdit = await hostLocks.withFence({ threads: [scope.threadId] }, () =>
    host.commitTurn({ ...turn, userText: '松露' }));
  const edited = await facade.chat.publishMutation({
    ...scope, ...headCas(skippedEdit.head), kind: 'edit', ordinal: 0,
    text: '开场修订', collectionEligible: true,
  });
  const afterEdit = await facade.index.searchVisible({ branchId, query: '松露' });
  assert.deepEqual(afterEdit.map((hit) => hit.rawDocId), [skippedEdit.userMessage.mid]);
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    assert.equal(snapshot.readWatermark()?.indexedRevisionToken, edited.head.revisionToken);
  } finally {
    snapshot.close();
  }
});

test('B3 close prevents a suspended rebind from opening a database', async (t) => {
  const dir = await withTempDirectory(t);
  const ledger = createSqliteLedgerStore(dir, createJsonChatStore(dir, createLockFence(dir)));
  const entered = deferred<void>();
  const resume = deferred<void>();
  const originalLstat = fsPromises.lstat;
  const memoryDir = join(dir, 'memory');
  fsPromises.lstat = (async (path, opts) => {
    if (path === memoryDir) {
      entered.resolve();
      await resume.promise;
    }
    return originalLstat(path, opts);
  }) as typeof lstat;
  syncBuiltinESMExports();
  try {
    const rebind = ledger.rebindStoreInstance('fixture-next-instance');
    const rejected = assert.rejects(rebind, { code: 'DATABASE_CLOSED' });
    await within(entered.promise, 'rebind filesystem operation');
    const close = ledger.close();
    resume.resolve();
    await rejected;
    await close;
    assert.equal(ledger.getState(), 'closed');
    assert.equal(existsSync(join(memoryDir, 'memory.sqlite')), false);
  } finally {
    resume.resolve();
    fsPromises.lstat = originalLstat;
    syncBuiltinESMExports();
    await ledger.close();
  }
});

test('B4 missing branch sync fails closed on read and an explicit repair restores consistency', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t, { maxReadRetries: 0 });
  const quote = '我喜欢茉莉';
  const turn = await facade.chat.publishTurn({
    ...scope, userText: quote, assistantText: '记下了', collectionEligible: true,
  });
  const accepted = requireAccepted(await core.propose(proposalInput(scope, 'b4-root', quote, {
    source: 'desktop', hostMid: turn.userMid, hostGeneration: turn.head.generation, hostPosition: 0,
  })));
  await facade.memory.commitLedgerTx(({ db }) => {
    db.prepare('DELETE FROM branch_sync WHERE branch_id = ?').run(branchId);
  });
  const newer = await facade.chat.publishMutation({
    ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0,
  });
  const beforeRead = await facade.memory.readEvidenceVersion();
  const stale = await facade.coordinator.readBoth({ ...scope, subject: 'user' }, () => {
    assert.fail('Raw ledger evaluation must wait for the retired evidence to be reconciled.');
  });
  assert.equal(stale.status, 'degraded');
  assert.equal(await facade.memory.readEvidenceVersion(), beforeRead);
  await facade.coordinator.reconcileBranch(branchId);
  const read = await facade.coordinator.readBoth({ ...scope, subject: 'user' }, ({ snapshot, branchSync }) => ({
    live: snapshot.db.prepare('SELECT id FROM experiences WHERE id = ? AND invalidated = 0').get(accepted.anchorId),
    revision: branchSync?.syncedRevisionToken,
  }));
  assert.ok(read.status === 'verified');
  assert.equal(read.attempts, 1);
  assert.equal(read.value.live, undefined);
  assert.equal(read.value.revision, newer.head.revisionToken);
});

test('H1 nested thread acquisition respects the global ordering', async (t) => {
  const locks = createLockFence(await withTempDirectory(t));
  await locks.withFence({ threads: ['b'] }, async () => {
    await assert.rejects(
      () => locks.withFence({ threads: ['a'] }, async () => assert.fail('Entered an inverted fence')),
      { code: 'LOCK_ORDER_VIOLATION' },
    );
    await locks.withFence({ threads: ['c'] }, async () => {
      assert.equal(locks.isThreadHeldInContext('b'), true);
      assert.equal(locks.isThreadHeldInContext('c'), true);
    });
  });
});

test('H2 character creation needs both membership and thread fences', async (t) => {
  const { dir, facade } = await openFixture(t);
  const character = { id: 'new-cat', name: '新来的猫', description: '白猫' };
  await facade.withFence({ threads: [character.id] }, async () => {
    await assert.rejects(() => facade.chat.createCharacter(character), { code: 'LOCK_ORDER_VIOLATION' });
  });
  await facade.withFence({ membership: character.id }, async () => {
    const occupyingFence = createLockFence(dir);
    await occupyingFence.withFence({ threads: [character.id] }, async () => {
      await assert.rejects(() => facade.chat.createCharacter(character), { code: 'CHARACTER_BUSY' });
    });
    assert.equal((await facade.chat.createCharacter(character)).id, character.id);
  });
});

test('H3 search hides unknown and hidden evidence without a viewpoint cutoff', async (t) => {
  const { facade, core, scope, branchId } = await openFixture(t);
  const phrase = '个人书签';
  requireAccepted(await core.propose(proposalInput(scope, 'h3-private', phrase, { knownAtCat: null })));
  const query: VisibleSearchQuery = { branchId, query: phrase, docKinds: ['experience'] };
  assert.ok((await facade.index.searchVisible({ ...query, subject: 'user' })).length > 0);
  assert.deepEqual(await facade.index.searchVisible({ ...query, subject: 'cat' }), []);
  const snapshot = facade.memory.openReadSnapshot(branchId);
  try {
    assert.throws(() => snapshot.db.prepare('UPDATE branches SET hidden = 1 WHERE branch_id = ?').run(branchId), /readonly/i);
    await facade.memory.commitLedgerTx(({ db }) => {
      db.prepare('UPDATE branches SET hidden = 1 WHERE branch_id = ?').run(branchId);
    });
    assert.equal(snapshot.db.prepare('SELECT hidden FROM branches WHERE branch_id = ?').get(branchId)?.hidden, 0);
    assert.deepEqual(await facade.index.searchVisible({ ...query, subject: 'user' }), []);
  } finally {
    snapshot.close();
  }
});

test('H4 lock release retries transient owner reads and sync writes refuse symlinks', async (t) => {
  const dir = await withTempDirectory(t);
  const locks = createLockFence(dir);
  const release = await locks.acquireThread('book');
  const lockPath = join(dir, 'locks', 'thread.book.lock');
  const originalRead = fsPromises.readFile;
  let failures = 0;
  fsPromises.readFile = (async (
    path: Parameters<typeof readFile>[0],
    encoding?: Parameters<typeof readFile>[1],
  ) => {
    if (path === lockPath && failures < 2) {
      failures++;
      const error = new Error('Transient test fault') as NodeJS.ErrnoException;
      error.code = failures === 1 ? 'EBUSY' : 'EPERM';
      throw error;
    }
    return encoding === undefined ? originalRead(path) : originalRead(path, encoding);
  }) as typeof readFile;
  syncBuiltinESMExports();
  try {
    await release();
    assert.equal(failures, 2);
    assert.equal(await readJsonFile(lockPath), undefined);
    await locks.withFence({ threads: ['book'] }, async () => { });
  } finally {
    fsPromises.readFile = originalRead;
    syncBuiltinESMExports();
  }
  const target = join(dir, 'target');
  const alias = join(dir, 'alias');
  await mkdir(target, { recursive: true, mode: 0o700 });
  await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readJsonFileSync(alias), /Refusing symlink/);
  await assert.rejects(() => atomicWriteText(alias, 'fixture'), /Refusing symlink/);
  assert.equal((await lstat(alias)).isSymbolicLink(), true);
});

test('H5 cold snapshots do not initialize storage and refuse a linked database path', async (t) => {
  const dir = await withTempDirectory(t);
  const facade = createPersistenceFacade({ dataDir: dir });
  const other = createPersistenceFacade({ dataDir: dir });
  try {
    assert.throws(() => facade.memory.openReadSnapshot('cat:default:cat'), { code: 'STORAGE_ERROR' });
    assert.equal(existsSync(join(dir, 'instance.json')), false);
    const versions = await Promise.all([facade.memory.readEvidenceVersion(), other.memory.readEvidenceVersion()]);
    assert.deepEqual(versions, [0, 0]);
    const first = facade.memory.openReadSnapshot('cat:default:cat');
    const second = other.memory.openReadSnapshot('cat:default:cat');
    try {
      assert.equal(first.storeInstanceId, second.storeInstanceId);
    } finally {
      first.close();
      second.close();
    }
  } finally {
    await Promise.all([facade.close(), other.close()]);
  }
  const linkedDir = join(dir, 'linked');
  const linked = createPersistenceFacade({ dataDir: linkedDir });
  try {
    await mkdir(join(linkedDir, 'memory'), { recursive: true, mode: 0o700 });
    await symlink(join(dir, 'memory'), join(linkedDir, 'memory', 'memory.sqlite'),
      process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => linked.memory.openReadSnapshot('cat:default:cat'), /Refusing symlink/);
  } finally {
    await linked.close();
  }
});

test('index.searchVisible excludes experiences bound to edited, regenerated, truncated, or reset host messages before reconcile', async (t) => {
  for (const kind of ['edit', 'regenerate', 'truncate', 'reset'] as const) {
    const { facade, core, scope, branchId } = await openFixture(t);
    const quote = `旧渡口木船票根_${kind}`;
    const isRegenerate = kind === 'regenerate';
    const turn = await facade.chat.publishTurn({
      ...scope,
      userText: isRegenerate ? '今天去渡口散步' : quote,
      assistantText: isRegenerate ? quote : '记下了',
      collectionEligible: true,
    });
    requireAccepted(await core.propose(proposalInput(scope, `idx-${kind}`, quote, {
      source: 'desktop',
      subject: isRegenerate ? 'cat' : 'user',
      hostMid: isRegenerate ? turn.assistantMid : turn.userMid,
      hostGeneration: turn.head.generation,
      hostPosition: isRegenerate ? 1 : 0,
      proposals: [proposal('record', quote)],
    })));

    let indep: ReturnType<typeof requireAccepted> | undefined;
    if (kind === 'reset') {
      const indepQuote = '跨轮次保留的木船铜铃';
      indep = requireAccepted(await core.propose(proposalInput(scope, 'idx-reset-indep', indepQuote, {
        longTermScope: 'character_independent',
        proposals: [proposal('record', indepQuote)],
      })));
    }

    assert.ok((await facade.index.searchVisible({ branchId, query: '木船票根' })).length >= 1);

    if (kind === 'edit') {
      await facade.chat.publishMutation({
        ...scope, ...headCas(turn.head), kind: 'edit', ordinal: 0, text: '改写后的无关句子', collectionEligible: true,
      });
    } else if (kind === 'regenerate') {
      await facade.chat.publishMutation({
        ...scope, ...headCas(turn.head), kind: 'regenerate', assistantText: '重抽后的助手回复', collectionEligible: true,
      });
    } else if (kind === 'truncate') {
      await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'truncate', fromOrdinal: 0 });
    } else {
      await facade.chat.publishMutation({ ...scope, ...headCas(turn.head), kind: 'reset' });
    }

    const beforeReconcile = await facade.index.searchVisible({ branchId, query: '木船票根' });
    assert.deepEqual(beforeReconcile, [], `stale experience leaked in index.searchVisible before reconcile for ${kind}`);

    if (indep) {
      const indepHits = await facade.index.searchVisible({ branchId, query: '木船铜铃' });
      assert.deepEqual(
        new Set(indepHits.map((hit) => hit.rawDocId)),
        new Set([indep.anchorId, ...indep.experienceIds]),
      );
      assert.ok(indepHits.every((hit) => hit.docKind === 'experience'));
    }
  }
});
