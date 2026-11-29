import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  appendDbOpLog,
  DB_OPS_LOG_BACKUP_FILENAME,
  DB_OPS_LOG_DIR,
  DB_OPS_LOG_FILENAME,
  MAX_DB_OPS_LOG_BYTES,
} from '../../src/persistence/db-op-log.ts';
import { createPersistenceFacade } from '../../src/persistence/facade.ts';
import {
  cardArguments,
  requireToolError,
  requireToolResult,
  startFixtureClient,
} from '../mcp/mcp-fixtures.ts';
import { writeFixtureBranch, writeFixtureExperience } from '../recall-perf-fixture.ts';
import { headCas, openFixture, proposal } from '../regression-fixtures.ts';

test('db-ops logger records sanitized read/write metadata across MCP tools and maintainIdle', async (t) => {
  const { dir, facade, core, scope, branchId } = await openFixture(t);
  const logPath = join(dir, DB_OPS_LOG_DIR, DB_OPS_LOG_FILENAME);

  const secretQuote = '今天在秘密咖啡馆聊了关于绝密钥匙sk-live-secret999的约定';
  const secretQuery = '绝密钥匙';
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });

  let historyEvidenceCount = 0;
  try {
    await client.connect();

    const snap = requireToolResult(await client.call('recall_context', { ...scope, query: '' }));
    assert.equal(snap.status, 'verified');

    const proposed = requireToolResult(
      await client.call('propose_memory', {
        ...scope,
        requestId: 'db-op-log-propose-1',
        anchorText: secretQuote,
        proposals: [proposal('record', secretQuote)],
      }),
    );
    assert.equal(proposed.accepted, true);

    const conflictErr = requireToolError(
      await client.call('propose_memory', {
        ...scope,
        requestId: 'db-op-log-propose-conflict',
        expectedEvidenceVersion: 0,
        anchorText: '今天下雨了',
        proposals: [proposal('record', '今天下雨了')],
      }),
    );
    assert.equal(conflictErr.code, 'VERSION_CONFLICT');

    const history = requireToolResult(
      await client.call('recall_context', { ...scope, subject: 'user', query: secretQuery }),
    );
    assert.equal(history.status, 'verified');
    historyEvidenceCount = Array.isArray(history.evidence) ? history.evidence.length : 0;
    assert.ok(historyEvidenceCount >= 1);

    requireToolResult(
      await client.call('create_character', {
        characterId: 'log-test-cat',
        name: '保密小猫名字',
        description: '保密角色描述文本',
      }),
    );
    requireToolResult(await client.call('import_character_card', cardArguments('log-import-cat')));

    const head = await facade.chat.readHead(scope.characterId, scope.threadId, scope.partitionId);
    requireToolResult(
      await client.call('manage_thread', {
        ...scope,
        action: 'reset',
        ...headCas(head),
      }),
    );
  } finally {
    await client.shutdown();
  }

  await facade.memory.commitLedgerTx((tx) => {
    writeFixtureBranch(tx, 'cat');
    writeFixtureExperience(tx, 'old-exp', 1, '已失效的旧秘密原文', {
      invalidated: true,
      invalidatedVersion: tx.evidenceVersion,
    });
  }, { createdAt: '2000-01-01T00:00:00.000Z' });
  const idleRes = await facade.maintainIdle(branchId);
  assert.equal(idleRes.status, 'ok');

  assert.equal(existsSync(logPath), true);
  const rawLog = await readFile(logPath, 'utf8');
  const lines = rawLog.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

  const ops = lines.map((entry) => entry.op);
  assert.deepEqual(ops, [
    'recall_snapshot',
    'propose_memory',
    'propose_memory',
    'recall_history',
    'create_character',
    'import_card',
    'manage_thread',
    'maintain_idle',
  ]);

  assert.equal(lines[0].mode, 'read');
  assert.equal(lines[0].ok, true);
  assert.equal(lines[0].clientSource, 'mcp:write-fixture');
  assert.equal(lines[0].characterId, scope.characterId);
  assert.equal(lines[0].branchId, branchId);
  assert.equal(typeof lines[0].ts, 'string');
  assert.equal(typeof lines[0].pid, 'number');
  assert.equal(typeof lines[0].durationMs, 'number');
  assert.equal((lines[0].summary as Record<string, unknown>).l2TopicCount, 0);

  assert.equal(lines[1].mode, 'write');
  assert.equal(lines[1].ok, true);
  assert.equal((lines[1].summary as Record<string, unknown>).accepted, true);
  assert.equal((lines[1].summary as Record<string, unknown>).experienceCount, 1);

  assert.equal(lines[2].ok, false);
  assert.equal(lines[2].errorCode, 'VERSION_CONFLICT');
  assert.equal((lines[2].summary as Record<string, unknown>).accepted, false);

  assert.equal(lines[3].op, 'recall_history');
  assert.equal(lines[3].mode, 'read');
  assert.equal((lines[3].summary as Record<string, unknown>).evidenceCount, historyEvidenceCount);

  assert.equal(lines[4].op, 'create_character');
  assert.equal(lines[4].characterId, 'log-test-cat');

  assert.equal(lines[5].op, 'import_card');
  assert.equal(lines[5].characterId, 'log-import-cat');

  assert.equal(lines[6].op, 'manage_thread');
  assert.equal((lines[6].summary as Record<string, unknown>).action, 'reset');

  assert.equal(lines[7].op, 'maintain_idle');
  assert.equal(lines[7].clientSource, 'persistence:facade');
  assert.equal(lines[7].ok, true);

  // Strictly forbid leaking chat quotes, queries, profile strings, tokens, or local dataDir paths.
  for (const forbidden of [
    secretQuote,
    secretQuery,
    'sk-live-secret999',
    '秘密咖啡馆',
    '保密小猫名字',
    '保密角色描述文本',
    '铃铛',
    '下午好',
    'wm_',
    dir,
  ]) {
    assert.equal(rawLog.includes(forbidden), false, `Log unexpectedly contained: ${forbidden}`);
  }
});

test('db-ops logger rotates to db-ops.jsonl.1 once exceeding 2 MB', async (t) => {
  const { dir } = await openFixture(t);
  const logDir = join(dir, DB_OPS_LOG_DIR);
  const logPath = join(logDir, DB_OPS_LOG_FILENAME);
  const backupPath = join(logDir, DB_OPS_LOG_BACKUP_FILENAME);

  await mkdir(logDir, { recursive: true });
  const oversized = `${'x'.repeat(MAX_DB_OPS_LOG_BYTES + 128)}\n`;
  await writeFile(logPath, oversized, 'utf8');

  await appendDbOpLog({
    dataDir: dir,
    clientSource: 'mcp:rotate-test',
    op: 'recall_snapshot',
    mode: 'read',
    characterId: 'cat',
    durationMs: 3,
    ok: true,
    summary: { evidenceCount: 2, l2TopicCount: 0 },
  });

  assert.equal(existsSync(backupPath), true);
  assert.equal((await stat(backupPath)).size, Buffer.byteLength(oversized, 'utf8'));

  const currentLog = await readFile(logPath, 'utf8');
  const currentLines = currentLog.trim().split('\n');
  assert.equal(currentLines.length, 1);
  assert.equal(JSON.parse(currentLines[0]).op, 'recall_snapshot');

  // Second rotation overwrites the single .1 backup cleanly.
  await writeFile(logPath, oversized, 'utf8');
  await appendDbOpLog({
    dataDir: dir,
    clientSource: 'mcp:rotate-test',
    op: 'propose_memory',
    mode: 'write',
    characterId: 'cat',
    durationMs: 5,
    ok: true,
    summary: { accepted: true, replay: false, experienceCount: 1 },
  });

  const rotatedAgain = await readFile(logPath, 'utf8');
  assert.equal(JSON.parse(rotatedAgain.trim()).op, 'propose_memory');
});

test('db-ops logger writes nothing and creates no directory when SAFE_MODE=1 or safeMode is true', async (t) => {
  const { dir, facade, core, scope, branchId } = await openFixture(t);
  const logDir = join(dir, DB_OPS_LOG_DIR);

  const client = startFixtureClient({ facade, memoryCore: core, safeMode: true });
  try {
    await client.connect();
    requireToolResult(await client.call('recall_context', { ...scope, query: '' }));
  } finally {
    await client.shutdown();
  }
  assert.equal(existsSync(logDir), false);

  const prevSafeMode = process.env.SAFE_MODE;
  process.env.SAFE_MODE = '1';
  try {
    await appendDbOpLog({
      dataDir: dir,
      clientSource: 'mcp:safe-env',
      op: 'recall_snapshot',
      mode: 'read',
      durationMs: 1,
      ok: true,
    });
    const safeFacade = createPersistenceFacade({ dataDir: dir });
    try {
      assert.deepEqual(await safeFacade.maintainIdle(branchId), { status: 'safe_mode' });
    } finally {
      await safeFacade.close();
    }
  } finally {
    if (prevSafeMode === undefined) delete process.env.SAFE_MODE;
    else process.env.SAFE_MODE = prevSafeMode;
  }

  assert.equal(existsSync(logDir), false);
});

test('db-ops logger degrades silently on I/O failure without breaking MCP or persistence flows', async (t) => {
  const { dir, facade, core, scope, branchId } = await openFixture(t);
  // Block <DATA_DIR>/logs by placing a regular file at that path.
  await writeFile(join(dir, DB_OPS_LOG_DIR), 'blocked-by-regular-file', 'utf8');

  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });
  try {
    await client.connect();
    const recalled = requireToolResult(await client.call('recall_context', { ...scope, query: '' }));
    assert.equal(recalled.status, 'verified');

    const proposed = requireToolResult(
      await client.call('propose_memory', {
        ...scope,
        requestId: 'blocked-log-still-succeeds',
        anchorText: '今天在窗台晒太阳',
        proposals: [proposal('record', '今天在窗台晒太阳')],
      }),
    );
    assert.equal(proposed.accepted, true);
  } finally {
    await client.shutdown();
  }

  const idleRes = await facade.maintainIdle(branchId);
  assert.equal(idleRes.status, 'ok');
});
