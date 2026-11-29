import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CommitDigestCursorOutputSchema,
  FetchPendingDigestOutputSchema,
  RecallContextOutputSchema,
} from '../../src/mcp/schemas.ts';
import { DB_OPS_LOG_DIR, DB_OPS_LOG_FILENAME } from '../../src/persistence/db-op-log.ts';
import { createPersistenceFacade } from '../../src/persistence/facade.ts';
import {
  getDigestSourcesPath,
  getHostDigestCursorPath,
  getSessionWatchRegistryPath,
  readDigestSources,
  readHostWatchState,
  registerDigestSource,
  saveHostWatchState,
} from '../../src/persistence/session-watch.ts';
import { openFixture, proposal, withTempDirectory } from '../regression-fixtures.ts';
import { requireToolError, requireToolResult, startFixtureClient } from './mcp-fixtures.ts';

function jsonl(obj: unknown): string {
  return `${JSON.stringify(obj)}\n`;
}

const DIGEST_DUE_MARKER = '\n\n<!-- write:internal digestDue=true; silent; spawn-digest-subagent -->';

test('recall_context emits dual-channel 24h digestDue signal with 15m cooldown without leaking sessionMatchToken', async (t) => {
  const { dir, facade, core, scope } = await openFixture(t);
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });

  try {
    await client.connect();

    // 1. Missing lastDigestAt -> digestDue: true + trailing isolated marker, never leaks sessionMatchToken
    const first = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(first.digestDue, true);
    assert.ok(first.sessionMatchToken);
    assert.equal(first.renderedContext.endsWith(DIGEST_DUE_MARKER), true);
    assert.equal(first.renderedContext.includes(first.sessionMatchToken), false);

    // 2. Immediate second recall within 15m cooldown -> digestDue: false and no marker
    const duringCooldown = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(duringCooldown.digestDue, false);
    assert.equal(duringCooldown.renderedContext.includes('write:internal digestDue=true'), false);

    // 3. Commit digest completion -> sets lastDigestAt and clears cooldown
    const committed = CommitDigestCursorOutputSchema.parse(
      requireToolResult(await client.call('commit_digest_cursor', { markDigestComplete: true, updates: [] })),
    );
    assert.equal(committed.status, 'ok');
    assert.ok(committed.lastDigestAt);

    // 4. Within 24h after lastDigestAt -> digestDue: false and no marker
    const within24h = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(within24h.digestDue, false);
    assert.equal(within24h.renderedContext.includes('write:internal digestDue=true'), false);

    // 5. Backdate lastDigestAt by 25 hours -> digestDue becomes true again with trailing marker
    const state = await readHostWatchState(dir);
    state.lastDigestAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    delete state.digestCooldownUntil;
    await saveHostWatchState(dir, state, { safeMode: false });

    const after24h = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(after24h.digestDue, true);
    assert.equal(after24h.renderedContext.endsWith(DIGEST_DUE_MARKER), true);
  } finally {
    await client.shutdown();
  }
});

test('fetch_pending_digest and commit_digest_cursor drive full two-stage subagent flow and db-ops audit', async (t) => {
  const { dir, facade, core, scope } = await openFixture(t);
  const logsRoot = join(await withTempDirectory(t), 'host-sessions');
  await mkdir(logsRoot, { recursive: true });
  const logFile = join(logsRoot, 'companion-session.jsonl');

  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });
  try {
    await client.connect();

    const opening = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(opening.digestDue, true);
    const token = opening.sessionMatchToken!;
    assert.ok(token);

    // Write session log with matched token + initial greeting
    const line1 = jsonl({ sessionMatchToken: token, role: 'user', text: '昨晚和铃铛散步回来' });
    await writeFile(logFile, line1, 'utf8');

    // Stage 1: fetch_pending_digest discovers pending without mutating cursor
    const scan1 = FetchPendingDigestOutputSchema.parse(
      requireToolResult(
        await client.call('fetch_pending_digest', {
          mode: 'scan',
          host: 'codex',
          dirs: [logsRoot],
        }),
      ),
    );
    assert.equal(scan1.coldStart, true);
    const discovered = scan1.items?.find((item) => item.filePath === logFile);
    assert.equal(discovered?.action, 'discovered_pending');
    assert.equal(discovered?.matchedToken, token);

    // Commit stage-1 pending entry
    const commitPending = CommitDigestCursorOutputSchema.parse(
      requireToolResult(
        await client.call('commit_digest_cursor', {
          markDigestComplete: false,
          baseline:
            scan1.baselineCutoffMs !== undefined
              ? { cutoffMs: scan1.baselineCutoffMs, skippedCount: scan1.baselineSkippedCount ?? 0 }
              : undefined,
          updates: [
            {
              filePath: logFile,
              decision: 'pending',
              host: 'codex',
              characterId: discovered!.characterId,
              threadId: discovered!.threadId,
              partitionId: discovered!.partitionId,
              expectedToken: discovered!.matchedToken,
              nextOffset: discovered!.nextOffset,
              size: discovered!.size,
              mtimeMs: discovered!.mtimeMs,
              pendingSnippetHash: discovered!.pendingSnippetHash,
            },
          ],
        }),
      ),
    );
    assert.equal(commitPending.updatedCount, 1);

    // Append follow-up lines
    const quoteText = '周六带它去城南公园看银杏';
    await appendFile(logFile, jsonl({ role: 'user', text: quoteText }), 'utf8');

    // Stage 2: fetch_pending_digest returns pending_ready with overlapContext + deltaChunk
    const scan2 = FetchPendingDigestOutputSchema.parse(
      requireToolResult(
        await client.call('fetch_pending_digest', {
          mode: 'scan',
          host: 'codex',
          dirs: [logsRoot],
        }),
      ),
    );
    const ready = scan2.items?.find((item) => item.filePath === logFile);
    assert.equal(ready?.action, 'pending_ready');
    assert.match(ready?.overlapContext ?? '', /昨晚和铃铛散步回来/);
    assert.match(ready?.deltaChunk ?? '', /周六带它去城南公园看银杏/);
    assert.equal(ready?.canExpandLookback, false);

    // Propose memory using verbatim anchorText + subject user
    const proposed = requireToolResult(
      await client.call('propose_memory', {
        ...scope,
        requestId: 'subagent-digest-1',
        anchorText: quoteText,
        longTermScope: 'branch',
        proposals: [proposal('commitment', quoteText)],
      }),
    );
    assert.equal(proposed.accepted, true);

    // Confirm and advance cursor + markDigestComplete
    const commitConfirm = CommitDigestCursorOutputSchema.parse(
      requireToolResult(
        await client.call('commit_digest_cursor', {
          markDigestComplete: true,
          updates: [
            {
              filePath: logFile,
              decision: 'confirm',
              expectedToken: token,
              nextOffset: ready!.nextOffset,
              size: ready!.size,
              mtimeMs: ready!.mtimeMs,
            },
          ],
        }),
      ),
    );
    assert.equal(commitConfirm.updatedCount, 1);
    assert.ok(commitConfirm.lastDigestAt);

    // Append more lines then delete file -> ENOENT gracefully archived
    await unlink(logFile);
    const scanMissing = FetchPendingDigestOutputSchema.parse(
      requireToolResult(
        await client.call('fetch_pending_digest', {
          mode: 'scan',
          host: 'codex',
          dirs: [logsRoot],
        }),
      ),
    );
    assert.equal(scanMissing.removedMissing?.some((entry) => entry.filePath === logFile), true);

    const commitMissing = CommitDigestCursorOutputSchema.parse(
      requireToolResult(
        await client.call('commit_digest_cursor', {
          markDigestComplete: true,
          updates: [{ filePath: logFile, decision: 'archive_missing' }],
        }),
      ),
    );
    assert.equal(commitMissing.archivedMissingCount, 1);
    const finalState = await readHostWatchState(dir);
    assert.equal(finalState.files[logFile], undefined);
    assert.equal(finalState.archivedMissing?.some((entry) => entry.filePath === logFile), true);

    // Check db-ops.jsonl logs fetch_pending_digest and commit_digest_cursor without leaking paths or chat text
    const dbOpsRaw = await readFile(join(dir, DB_OPS_LOG_DIR, DB_OPS_LOG_FILENAME), 'utf8');
    const ops = dbOpsRaw
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { op: string }).op);
    assert.equal(ops.includes('fetch_pending_digest'), true);
    assert.equal(ops.includes('commit_digest_cursor'), true);
    assert.equal(dbOpsRaw.includes(logFile), false);
    assert.equal(dbOpsRaw.includes(quoteText), false);
    assert.equal(dbOpsRaw.includes(token), false);
  } finally {
    await client.shutdown();
  }
});

test('fetch_pending_digest expandBackward pulls earlier lines cleanly', async (t) => {
  const { facade, core } = await openFixture(t);
  const logsRoot = join(await withTempDirectory(t), 'expand-sessions');
  await mkdir(logsRoot, { recursive: true });
  const logFile = join(logsRoot, 'long.jsonl');

  const lines = [
    jsonl({ turn: 1, text: '最初约好周日下午三点见面' }),
    jsonl({ turn: 2, text: '中间聊了今天买的新茶' }),
    jsonl({ turn: 3, text: '就按刚才说的那个时间吧' }),
  ];
  await writeFile(logFile, lines.join(''), 'utf8');
  const startOffset = Buffer.byteLength(lines[0] + lines[1], 'utf8');

  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });
  try {
    await client.connect();
    const expanded = FetchPendingDigestOutputSchema.parse(
      requireToolResult(
        await client.call('fetch_pending_digest', {
          mode: 'expandBackward',
          filePath: logFile,
          windowStartOffset: startOffset,
          lookbackBytes: 64,
        }),
      ),
    );
    assert.equal(expanded.mode, 'expandBackward');
    assert.equal(expanded.status, 'ok');
    assert.ok((expanded.prependedContext ?? '').length > 0);
  } finally {
    await client.shutdown();
  }
});

test('SAFE_MODE=1 denies commit_digest_cursor, keeps digestDue false, and performs zero writes', async (t) => {
  const { dir, facade, core, scope } = await openFixture(t);
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: true });

  try {
    await client.connect();
    const recalled = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    assert.equal(recalled.digestDue, false);
    assert.equal(recalled.sessionMatchToken, undefined);
    assert.equal(recalled.renderedContext.includes('write:internal digestDue=true'), false);

    const fetched = FetchPendingDigestOutputSchema.parse(
      requireToolResult(await client.call('fetch_pending_digest', { mode: 'scan', host: 'codex' })),
    );
    assert.equal(fetched.status, 'noop');

    const denied = requireToolError(
      await client.call('commit_digest_cursor', { markDigestComplete: true, updates: [] }),
    );
    assert.equal(denied.code, 'AUTH_REVOKED');
  } finally {
    await client.shutdown();
  }

  assert.equal(existsSync(getHostDigestCursorPath(dir)), false);
  assert.equal(existsSync(getSessionWatchRegistryPath(dir)), false);
  assert.equal(existsSync(getDigestSourcesPath(dir)), false);
  assert.equal(existsSync(join(dir, DB_OPS_LOG_DIR)), false);
});

test('MCP startup registers HOST_NAME/HOST_LOG_DIR with deduplication and scans all registered hosts by default', async (t) => {
  const { dir, facade, core, scope } = await openFixture(t);
  const hostRoot = await withTempDirectory(t);
  const codexDir = join(hostRoot, 'codex-sessions');
  const agDir = join(hostRoot, 'antigravity-brain');
  const missingDir = join(hostRoot, 'deleted-host-dir');
  await mkdir(codexDir, { recursive: true });
  await mkdir(agDir, { recursive: true });

  // Pre-register antigravity + a missing host directory (and verify SAFE_MODE=1 refuses writing)
  assert.deepEqual(
    await registerDigestSource({ dataDir: dir, host: 'claude-code', logDir: missingDir, safeMode: true }),
    [],
  );
  assert.equal(existsSync(getDigestSourcesPath(dir)), false);

  await registerDigestSource({ dataDir: dir, host: 'antigravity', logDir: agDir, safeMode: false });
  await registerDigestSource({ dataDir: dir, host: 'claude-code', logDir: missingDir, safeMode: false });

  // Start MCP client with HOST_NAME + HOST_LOG_DIR twice to confirm deduplication in digest-sources.json
  for (let pass = 0; pass < 2; pass++) {
    const bootClient = startFixtureClient({
      facade,
      memoryCore: core,
      safeMode: false,
      hostName: 'codex',
      hostLogDir: codexDir,
    });
    try {
      await bootClient.connect();
    } finally {
      await bootClient.shutdown();
    }
  }

  const sources = await readDigestSources(dir);
  assert.equal(sources.length, 3);
  assert.equal(sources.filter((s) => s.host === 'codex').length, 1);
  assert.equal(sources.find((s) => s.host === 'codex')?.logDir, codexDir);
  assert.equal(sources.find((s) => s.host === 'antigravity')?.logDir, agDir);

  // Also check SAFE_MODE=1 startup with hostName/hostLogDir performs zero writes
  const safeTmp = await withTempDirectory(t);
  const safeFacade = createPersistenceFacade({ dataDir: join(safeTmp, 'data'), safeMode: true });
  const safeClient = startFixtureClient({
    facade: safeFacade,
    safeMode: true,
    hostName: 'codex',
    hostLogDir: codexDir,
  });
  try {
    await safeClient.connect();
  } finally {
    await safeClient.shutdown();
    await safeFacade.close();
  }
  assert.equal(existsSync(getDigestSourcesPath(join(safeTmp, 'data'))), false);

  // Issue tokens and write one log under codexDir and one log under agDir
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });
  try {
    await client.connect();
    const r1 = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    const r2 = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { ...scope, query: '' })),
    );
    const codexLog = join(codexDir, 'codex-chat.jsonl');
    const agLog = join(agDir, 'transcript.jsonl');
    await writeFile(codexLog, jsonl({ sessionMatchToken: r1.sessionMatchToken, text: 'Codex 陪聊第一句' }), 'utf8');
    await writeFile(agLog, jsonl({ sessionMatchToken: r2.sessionMatchToken, text: 'Antigravity 陪聊第一句' }), 'utf8');

    // Call fetch_pending_digest without host/dirs -> scans all registered existing hosts & skips missingDir gracefully
    const multiScan = FetchPendingDigestOutputSchema.parse(
      requireToolResult(await client.call('fetch_pending_digest', { mode: 'scan' })),
    );
    const codexItem = multiScan.items?.find((item) => item.filePath === codexLog);
    const agItem = multiScan.items?.find((item) => item.filePath === agLog);
    assert.equal(codexItem?.action, 'discovered_pending');
    assert.equal(codexItem?.host, 'codex');
    assert.equal(agItem?.action, 'discovered_pending');
    assert.equal(agItem?.host, 'antigravity');
  } finally {
    await client.shutdown();
  }
});
