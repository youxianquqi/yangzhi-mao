import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runHostDigestCommit, runHostDigestScan } from '../../src/persistence/host-digest-cli.ts';
import {
  expandWindowLookback,
  pollHostWatchBatch,
  pollWatchedFile,
  readSlidingWindow,
} from '../../src/persistence/host-digest-window.ts';
import {
  advanceWatchCursor,
  bindSessionWatchTokens,
  commitDigestCursorBatch,
  confirmPendingWatch,
  createEmptyHostWatchState,
  getHostDigestCursorPath,
  getSessionWatchRegistryPath,
  getWatchEntry,
  issueSessionWatchToken,
  matchSessionWatchTokens,
  readHostWatchState,
  readSessionWatchRegistry,
  rejectOrIgnoreWatch,
  saveHostWatchState,
} from '../../src/persistence/session-watch.ts';
import { withTempDirectory } from '../regression-fixtures.ts';

function jsonlLine(payload: Record<string, unknown>): string {
  return JSON.stringify(payload) + '\n';
}

test('session watch registry issues high-entropy wm_<hex> tokens, enforces caps/expiry, 0o600, and refuses SAFE_MODE=1', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');

  // SAFE_MODE=1 explicit and env-based refusal before any write
  await assert.rejects(
    issueSessionWatchToken({
      dataDir,
      characterId: 'cat',
      threadId: 'cat',
      partitionId: 'default',
      safeMode: true,
    }),
    /safe mode/i,
  );
  assert.equal(existsSync(getSessionWatchRegistryPath(dataDir)), false);

  const prevSafeMode = process.env.SAFE_MODE;
  process.env.SAFE_MODE = '1';
  try {
    await assert.rejects(
      issueSessionWatchToken({
        dataDir,
        characterId: 'cat',
        threadId: 'cat',
        partitionId: 'default',
      }),
      /safe mode/i,
    );
    await assert.rejects(
      saveHostWatchState(dataDir, createEmptyHostWatchState()),
      /safe mode/i,
    );
    assert.equal(existsSync(getSessionWatchRegistryPath(dataDir)), false);
    assert.equal(existsSync(getHostDigestCursorPath(dataDir)), false);
  } finally {
    if (prevSafeMode === undefined) delete process.env.SAFE_MODE;
    else process.env.SAFE_MODE = prevSafeMode;
  }

  // Concurrent issuance does not lose tokens and enforces maxEntries + maxAgeMs
  const t0 = Date.UTC(2026, 10, 1, 10, 0, 0);
  const batch = await Promise.all([
    issueSessionWatchToken({
      dataDir,
      characterId: 'cat-a',
      threadId: 'cat-a',
      partitionId: 'default',
      safeMode: false,
      nowMs: t0,
      maxEntries: 5,
    }),
    issueSessionWatchToken({
      dataDir,
      characterId: 'cat-b',
      threadId: 'cat-b',
      partitionId: 'default',
      safeMode: false,
      nowMs: t0 + 1000,
      maxEntries: 5,
    }),
    issueSessionWatchToken({
      dataDir,
      characterId: 'cat-c',
      threadId: 'cat-c',
      partitionId: 'default',
      safeMode: false,
      nowMs: t0 + 2000,
      maxEntries: 5,
    }),
  ]);
  for (const item of batch) {
    assert.match(item.token, /^wm_[0-9a-f]{32}$/);
  }
  assert.equal(new Set(batch.map((b) => b.token)).size, 3);

  const registryFile = await stat(getSessionWatchRegistryPath(dataDir));
  if (process.platform !== 'win32') {
    assert.equal(registryFile.mode & 0o777, 0o600);
  }

  // Issue 2 more with maxEntries=2 and later timestamp -> oldest entries evicted
  const newer = await issueSessionWatchToken({
    dataDir,
    characterId: 'cat-d',
    threadId: 'cat-d',
    partitionId: 'default',
    safeMode: false,
    nowMs: t0 + 10_000,
    maxEntries: 2,
    maxAgeMs: 60_000,
  });
  const registry = await readSessionWatchRegistry(dataDir, { nowMs: t0 + 10_000, maxAgeMs: 60_000 });
  assert.equal(registry.entries.length, 2);
  assert.equal(registry.entries.some((e) => e.token === newer.token), true);
  assert.equal(registry.entries.some((e) => e.token === batch[0].token), false);

  // Expiry check: after maxAgeMs passes, tokens no longer match
  const activeMatches = matchSessionWatchTokens(registry, `result ${newer.token}`, {
    nowMs: t0 + 20_000,
    maxAgeMs: 60_000,
  });
  assert.equal(activeMatches.length, 1);
  const expiredMatches = matchSessionWatchTokens(registry, `result ${newer.token}`, {
    nowMs: t0 + 100_000,
    maxAgeMs: 60_000,
  });
  assert.equal(expiredMatches.length, 0);
});

test('two-stage confirmation state machine: pending -> confirmed and ignored/rejected skips noise', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });
  const companionLog = join(logsDir, 'companion.jsonl');
  const devLog = join(logsDir, 'dev-coding.jsonl');
  const noiseWithTokenLog = join(logsDir, 'test-noise.jsonl');

  const companionToken = await issueSessionWatchToken({
    dataDir,
    characterId: 'lingdang',
    threadId: 'lingdang',
    partitionId: 'story',
    safeMode: false,
  });
  const noiseToken = await issueSessionWatchToken({
    dataDir,
    characterId: 'lingdang',
    threadId: 'lingdang',
    partitionId: 'story',
    safeMode: false,
  });

  // Dev coding log mentions sessionMatchToken in prose/code, but has NO registered wm_<hex> token.
  await writeFile(
    companionLog,
    jsonlLine({ role: 'tool', result: { sessionMatchToken: companionToken.token, status: 'verified' } }) +
      jsonlLine({ role: 'user', text: '铃铛下午好呀，我今天买了一袋新猫粮' }),
    { encoding: 'utf8' },
  );
  await writeFile(
    devLog,
    jsonlLine({ role: 'user', text: '帮我重构 src/mcp/tools/memory.ts 里的 sessionMatchToken 校验' }),
    { encoding: 'utf8' },
  );
  await writeFile(
    noiseWithTokenLog,
    jsonlLine({ role: 'tool', result: { sessionMatchToken: noiseToken.token } }) +
      jsonlLine({ role: 'user', text: '跑一下 npm test 看看 MCP 返回格式' }),
    { encoding: 'utf8' },
  );
  // Ensure directory exists (writeFile with nonexistent parent wouldn't work; let's create dir first? Wait!)
  // Wait: writeFile fails if logsDir doesn't exist! Let's check below — we should mkdir logsDir first.
  const state = await readHostWatchState(dataDir);
  const registry = await readSessionWatchRegistry(dataDir);

  const firstPoll = await pollHostWatchBatch({
    host: 'codex',
    candidateFiles: [companionLog, devLog, noiseWithTokenLog],
    state,
    registry,
  });
  assert.equal(firstPoll.errors.length, 0);

  const companionDiscovered = firstPoll.results.find((r) => r.filePath === companionLog);
  assert.equal(companionDiscovered?.action, 'discovered_pending');
  assert.equal(getWatchEntry(state, companionLog)?.status, 'pending');
  assert.equal(getWatchEntry(state, companionLog)?.characterId, 'lingdang');
  assert.equal(getWatchEntry(state, companionLog)?.matchedToken, companionToken.token);
  assert.ok((getWatchEntry(state, companionLog)?.pendingSnippetHash ?? '').length === 64);

  assert.equal(firstPoll.results.find((r) => r.filePath === devLog)?.action, 'unmatched');
  assert.equal(getWatchEntry(state, devLog), undefined);

  assert.equal(firstPoll.results.find((r) => r.filePath === noiseWithTokenLog)?.action, 'discovered_pending');

  // Stage 2: new lines arrive in both pending files
  await appendFile(companionLog, jsonlLine({ role: 'user', text: '周六上午我带你去晒太阳好不好？' }), 'utf8');
  await appendFile(noiseWithTokenLog, jsonlLine({ role: 'user', text: 'TypeScript 报错已修，继续执行 npm run check' }), 'utf8');

  const secondPoll = await pollHostWatchBatch({
    host: 'codex',
    candidateFiles: [companionLog, devLog, noiseWithTokenLog],
    state,
    registry,
  });

  const companionReady = secondPoll.results.find((r) => r.filePath === companionLog);
  assert.equal(companionReady?.action, 'pending_ready');
  if (companionReady?.action === 'pending_ready') {
    assert.match(companionReady.window.overlapContext, /买了一袋新猫粮/);
    assert.match(companionReady.window.deltaChunk, /周六上午我带你去晒太阳/);

    // Attribution mismatch refuses confirmation
    const mismatch = confirmPendingWatch(state, companionLog, {
      expectedToken: 'wm_00000000000000000000000000000000',
    });
    assert.deepEqual(mismatch, { ok: false, reason: 'attribution_mismatch' });
    assert.equal(getWatchEntry(state, companionLog)?.status, 'pending');

    // Valid attribution promotes pending -> confirmed and advances byteOffset
    const confirmed = confirmPendingWatch(state, companionLog, {
      expectedToken: companionToken.token,
      characterId: 'lingdang',
      threadId: 'lingdang',
      byteOffset: companionReady.window.nextByteOffset,
      lastSize: companionReady.window.fileSize,
      lastMtimeMs: companionReady.window.mtimeMs,
    });
    assert.equal(confirmed.ok, true);
    assert.equal(getWatchEntry(state, companionLog)?.status, 'confirmed');
    assert.equal(getWatchEntry(state, companionLog)?.byteOffset, companionReady.window.nextByteOffset);
  }

  // Downgrade engineering/test noise to ignored
  const noiseReady = secondPoll.results.find((r) => r.filePath === noiseWithTokenLog);
  assert.equal(noiseReady?.action, 'pending_ready');
  if (noiseReady?.action === 'pending_ready') {
    rejectOrIgnoreWatch(state, noiseWithTokenLog, {
      status: 'ignored',
      reason: 'engineering_test_noise',
      byteOffset: noiseReady.window.nextByteOffset,
      lastSize: noiseReady.window.fileSize,
      lastMtimeMs: noiseReady.window.mtimeMs,
    });
  }

  // Subsequent writes to ignored file are skipped without consuming resources
  await appendFile(noiseWithTokenLog, jsonlLine({ role: 'user', text: '再加一行工程日志' }), 'utf8');
  await appendFile(companionLog, jsonlLine({ role: 'user', text: '记得带小鱼干' }), 'utf8');

  const thirdPoll = await pollHostWatchBatch({
    host: 'codex',
    candidateFiles: [companionLog, noiseWithTokenLog],
    state,
    registry,
  });
  assert.equal(thirdPoll.results.find((r) => r.filePath === noiseWithTokenLog)?.action, 'skip_ignored');
  const confirmedReady = thirdPoll.results.find((r) => r.filePath === companionLog);
  assert.equal(confirmedReady?.action, 'confirmed_ready');

  await saveHostWatchState(dataDir, state, { safeMode: false });
  const reloaded = await readHostWatchState(dataDir);
  assert.equal(getWatchEntry(reloaded, companionLog)?.status, 'confirmed');
  assert.equal(getWatchEntry(reloaded, noiseWithTokenLog)?.status, 'ignored');
});

test('sliding window aligns overlapContext and deltaChunk on newline + multi-byte UTF-8 boundaries and advances cursor normally', async (t) => {
  const root = await withTempDirectory(t);
  const logPath = join(root, 'utf8-session.jsonl');

  const line1 = jsonlLine({ idx: 1, text: '🐱小雨喜欢坐在窗台晒太阳，看着院子里的银杏叶慢慢飘落' });
  const line2 = jsonlLine({ idx: 2, text: '约定周六去老街书店买猫薄荷' });
  const line1Bytes = Buffer.byteLength(line1, 'utf8');
  const line2Bytes = Buffer.byteLength(line2, 'utf8');
  const byteOffset = line1Bytes + line2Bytes;

  await writeFile(logPath, line1 + line2, 'utf8');

  // Append a half-line ending inside a 3-byte UTF-8 character ('猫' = E7 8C AB)
  const partialPrefix = Buffer.from('{"idx":3,"text":"正在写', 'utf8');
  const catBytes = Buffer.from('猫', 'utf8');
  assert.equal(catBytes.length, 3);
  await appendFile(logPath, Buffer.concat([partialPrefix, catBytes.subarray(0, 2)]));

  const partialOnly = await readSlidingWindow({
    filePath: logPath,
    byteOffset,
    overlapBytes: line2Bytes + 10, // intentionally lands inside multi-byte UTF-8 of line1
  });
  assert.equal(partialOnly.status, 'ok');
  if (partialOnly.status === 'ok') {
    assert.equal(partialOnly.deltaChunk, '');
    assert.equal(partialOnly.nextByteOffset, byteOffset);
    assert.equal(partialOnly.hasTrailingPartialLine, true);
    assert.equal(partialOnly.overlapContext, line2);
    assert.equal(partialOnly.windowStartOffset, line1Bytes);
    assert.ok(!partialOnly.overlapContext.includes('\uFFFD'));
  }

  // Finish line 3 and add a trailing incomplete line 4
  const line3Rest = Buffer.concat([catBytes.subarray(2), Buffer.from('薄荷清单"}\n{"idx":4,"text":"半截', 'utf8')]);
  await appendFile(logPath, line3Rest);

  const completed = await readSlidingWindow({
    filePath: logPath,
    byteOffset,
    overlapBytes: line2Bytes + 15, // still lands mid-UTF-8 of line1
  });
  assert.equal(completed.status, 'ok');
  if (completed.status === 'ok') {
    assert.equal(completed.windowStartOffset, line1Bytes);
    assert.equal(completed.overlapContext, line2);
    assert.ok(!completed.overlapContext.includes('\uFFFD'));
    assert.ok(!completed.deltaChunk.includes('\uFFFD'));
    assert.equal(completed.hasTrailingPartialLine, true);
    assert.equal(completed.deltaLineCount, 1);

    const parsedDelta = JSON.parse(completed.deltaChunk.trim()) as { idx: number; text: string };
    assert.deepEqual(parsedDelta, { idx: 3, text: '正在写猫薄荷清单' });

    const expectedNext = byteOffset + Buffer.byteLength(jsonlLine(parsedDelta), 'utf8');
    assert.equal(completed.nextByteOffset, expectedNext);

    // Normal cursor advancement (never held back)
    const state = createEmptyHostWatchState();
    state.files[logPath] = {
      filePath: logPath,
      host: 'claude-code',
      characterId: 'cat',
      threadId: 'cat',
      matchedToken: 'wm_0123456789abcdef0123456789abcdef',
      status: 'confirmed',
      byteOffset,
      lastSize: byteOffset,
      lastMtimeMs: 1,
      pendingSnippetHash: 'abc',
      updatedAt: new Date().toISOString(),
    };
    advanceWatchCursor(state, logPath, {
      byteOffset: completed.nextByteOffset,
      lastSize: completed.fileSize,
      lastMtimeMs: completed.mtimeMs,
    });
    assert.equal(getWatchEntry(state, logPath)?.byteOffset, expectedNext);
  }
});

test('expandWindowLookback pulls complete earlier lines up to file start 0 and respects caps', async (t) => {
  const root = await withTempDirectory(t);
  const logPath = join(root, 'lookback.jsonl');

  const lines = [
    jsonlLine({ turn: 1, text: '最初的约定：周日下午三点在城南咖啡馆见面' }),
    jsonlLine({ turn: 2, text: '中间聊起今天天气不错，窗外有一只橘猫' }),
    jsonlLine({ turn: 3, text: '接着说最近买了新茶叶和手冲壶' }),
    jsonlLine({ turn: 4, text: '紧邻游标的背景：还是老地方对吧？' }),
    jsonlLine({ turn: 5, text: '好，就按刚才说的那个时间吧' }),
  ];
  await writeFile(logPath, lines.join(''), 'utf8');

  const turn5Bytes = Buffer.byteLength(lines[4], 'utf8');
  const totalBytes = Buffer.byteLength(lines.join(''), 'utf8');
  const cursorOffset = totalBytes - turn5Bytes;
  const turn4Bytes = Buffer.byteLength(lines[3], 'utf8');

  // Initial window with small overlap only gets turn 4 + delta turn 5
  const initial = await readSlidingWindow({
    filePath: logPath,
    byteOffset: cursorOffset,
    overlapBytes: turn4Bytes + 12,
  });
  assert.equal(initial.status, 'ok');
  if (initial.status !== 'ok') return;
  assert.equal(initial.overlapContext, lines[3]);
  assert.equal(initial.deltaChunk, lines[4]);
  assert.equal(initial.canExpandLookback, true);

  // Expand lookback step-by-step until file start 0
  const collectedPrefix: string[] = [];
  let currentStart = initial.windowStartOffset;
  let totalLookedBack = 0;

  const step1 = await expandWindowLookback({
    filePath: logPath,
    windowStartOffset: currentStart,
    lookbackBytes: Buffer.byteLength(lines[2], 'utf8') + 10,
    alreadyLookedBackBytes: totalLookedBack,
  });
  assert.equal(step1.status, 'ok');
  if (step1.status !== 'ok') return;
  assert.equal(step1.reachedStart, false);
  assert.ok(step1.newWindowStartOffset < currentStart);
  assert.ok(!step1.prependedContext.includes('\uFFFD'));
  collectedPrefix.unshift(step1.prependedContext);
  totalLookedBack += step1.bytesAdded;
  currentStart = step1.newWindowStartOffset;

  // Continue expanding until reachedStart === true
  while (currentStart > 0) {
    const nextStep = await expandWindowLookback({
      filePath: logPath,
      windowStartOffset: currentStart,
      lookbackBytes: 64,
      alreadyLookedBackBytes: totalLookedBack,
    });
    assert.equal(nextStep.status, 'ok');
    if (nextStep.status !== 'ok') break;
    assert.ok(nextStep.newWindowStartOffset < currentStart);
    assert.ok(!nextStep.prependedContext.includes('\uFFFD'));
    collectedPrefix.unshift(nextStep.prependedContext);
    totalLookedBack += nextStep.bytesAdded;
    currentStart = nextStep.newWindowStartOffset;
    if (nextStep.reachedStart) break;
  }

  assert.equal(currentStart, 0);
  const fullReconstructed = collectedPrefix.join('') + initial.overlapContext + initial.deltaChunk;
  assert.equal(fullReconstructed, lines.join(''));

  // Calling lookback at byte 0 is a clean no-op at start boundary
  const atZero = await expandWindowLookback({
    filePath: logPath,
    windowStartOffset: 0,
    lookbackBytes: 64,
  });
  assert.deepEqual(atZero, {
    status: 'ok',
    filePath: logPath,
    previousWindowStartOffset: 0,
    newWindowStartOffset: 0,
    prependedContext: '',
    bytesAdded: 0,
    reachedStart: true,
    reachedLimit: false,
  });

  // Cap boundary: maxTotalLookbackBytes stops expansion cleanly
  const capped = await expandWindowLookback({
    filePath: logPath,
    windowStartOffset: initial.windowStartOffset,
    lookbackBytes: 128,
    maxTotalLookbackBytes: 200,
    alreadyLookedBackBytes: 200,
  });
  assert.equal(capped.status, 'ok');
  if (capped.status === 'ok') {
    assert.equal(capped.reachedLimit, true);
    assert.equal(capped.bytesAdded, 0);
  }
});

test('file truncation resets byteOffset safely and ENOENT deletion is gracefully archived without failing batch', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });

  const truncatedLog = join(logsDir, 'truncated.jsonl');
  const deletedLog = join(logsDir, 'deleted.jsonl');
  const healthyLog = join(logsDir, 'healthy.jsonl');

  const tok1 = await issueSessionWatchToken({
    dataDir,
    characterId: 'cat',
    threadId: 'cat',
    partitionId: 'default',
    safeMode: false,
  });
  const tok2 = await issueSessionWatchToken({
    dataDir,
    characterId: 'cat',
    threadId: 'cat',
    partitionId: 'default',
    safeMode: false,
  });
  const tok3 = await issueSessionWatchToken({
    dataDir,
    characterId: 'cat',
    threadId: 'cat',
    partitionId: 'default',
    safeMode: false,
  });

  await writeFile(
    truncatedLog,
    jsonlLine({ sessionMatchToken: tok1.token }) +
      jsonlLine({ role: 'user', text: '第一段很长很长的原始聊天记录'.repeat(5) }),
    'utf8',
  );
  await writeFile(
    deletedLog,
    jsonlLine({ sessionMatchToken: tok2.token }) + jsonlLine({ role: 'user', text: '待删除文件对话' }),
    'utf8',
  );
  await writeFile(
    healthyLog,
    jsonlLine({ sessionMatchToken: tok3.token }) + jsonlLine({ role: 'user', text: '健康会话开场' }),
    'utf8',
  );

  const state = await readHostWatchState(dataDir);
  const registry = await readSessionWatchRegistry(dataDir);
  await pollHostWatchBatch({
    host: 'antigravity',
    candidateFiles: [truncatedLog, deletedLog, healthyLog],
    state,
    registry,
  });

  // Promote all 3 to confirmed
  for (const [file, tok] of [
    [truncatedLog, tok1.token],
    [deletedLog, tok2.token],
    [healthyLog, tok3.token],
  ] as const) {
    assert.equal(confirmPendingWatch(state, file, { expectedToken: tok }).ok, true);
  }
  const previousOffset = getWatchEntry(state, truncatedLog)!.byteOffset;
  assert.ok(previousOffset > 50);

  // 1) Truncate and recreate truncatedLog smaller than previousOffset, with valid token
  await truncate(truncatedLog, 0);
  await writeFile(
    truncatedLog,
    jsonlLine({ sessionMatchToken: tok1.token }) + jsonlLine({ role: 'user', text: '重建后的新聊天' }),
    'utf8',
  );
  assert.ok((await stat(truncatedLog)).size < previousOffset);

  // 2) Delete deletedLog (ENOENT)
  await unlink(deletedLog);

  // 3) Append new delta to healthyLog
  await appendFile(healthyLog, jsonlLine({ role: 'user', text: '明天一起吃鱼干吧' }), 'utf8');

  const batch = await pollHostWatchBatch({
    host: 'antigravity',
    candidateFiles: [truncatedLog, healthyLog],
    state,
    registry,
  });
  assert.equal(batch.errors.length, 0);

  // Truncated file reset to offset 0 and downgraded to pending for revalidation
  const truncOutcome = batch.results.find((r) => r.filePath === truncatedLog);
  assert.equal(truncOutcome?.action, 'truncated_reset');
  if (truncOutcome?.action === 'truncated_reset') {
    assert.equal(truncOutcome.revalidated, true);
    assert.equal(getWatchEntry(state, truncatedLog)?.byteOffset, 0);
    assert.equal(getWatchEntry(state, truncatedLog)?.status, 'pending');
  }

  // Next poll reads truncatedLog cleanly from 0 as pending_ready
  const afterReset = await pollWatchedFile({
    filePath: truncatedLog,
    host: 'antigravity',
    state,
    registry,
  });
  assert.equal(afterReset.action, 'pending_ready');
  if (afterReset.action === 'pending_ready') {
    assert.match(afterReset.window.deltaChunk, /重建后的新聊天/);
  }

  // Deleted file was gracefully archived and removed from active watch map without interrupting healthyLog
  const delOutcome = batch.results.find((r) => r.filePath === deletedLog);
  assert.equal(delOutcome?.action, 'removed_missing');
  assert.equal(getWatchEntry(state, deletedLog), undefined);
  assert.equal(state.archivedMissing?.some((a) => a.filePath === deletedLog), true);

  const healthyOutcome = batch.results.find((r) => r.filePath === healthyLog);
  assert.equal(healthyOutcome?.action, 'confirmed_ready');
  if (healthyOutcome?.action === 'confirmed_ready') {
    assert.match(healthyOutcome.window.deltaChunk, /明天一起吃鱼干吧/);
  }
});

test('host digest CLI scan and commit helpers drive full lifecycle safely', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });
  const logFile = join(logsDir, 'session.jsonl');

  const tok = await issueSessionWatchToken({
    dataDir,
    characterId: 'mochi',
    threadId: 'mochi',
    partitionId: 'default',
    safeMode: false,
  });

  await writeFile(
    logFile,
    jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: '晚上好糯米' }),
    'utf8',
  );

  const scan1 = await runHostDigestScan({ dataDir, host: 'codex', dirs: [logsDir], safeMode: false });
  assert.equal(scan1.errors.length, 0);
  assert.equal(scan1.results[0]?.action, 'discovered_pending');

  await appendFile(logFile, jsonlLine({ role: 'user', text: '周末记得去打疫苗' }), 'utf8');
  const scan2 = await runHostDigestScan({ dataDir, host: 'codex', dirs: [logsDir], safeMode: false });
  assert.equal(scan2.actionableCount, 1);
  const ready = scan2.results[0];
  assert.equal(ready?.action, 'pending_ready');
  if (ready?.action === 'pending_ready') {
    const committed = await runHostDigestCommit({
      dataDir,
      filePath: logFile,
      decision: 'confirm',
      nextOffset: ready.window.nextByteOffset,
      fileSize: ready.window.fileSize,
      mtimeMs: ready.window.mtimeMs,
      expectedToken: tok.token,
      safeMode: false,
    });
    assert.equal(committed.status, 'ok');
  }

  const scan3 = await runHostDigestScan({ dataDir, host: 'codex', dirs: [logsDir], safeMode: false });
  assert.equal(scan3.actionableCount, 0);
  assert.equal(scan3.results[0]?.action, 'unchanged');
});

test('zero directory scan when no unbound tokens exist, narrow mtime window discovery, and boundFilePath tracking', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });

  const oldUntracked = join(logsDir, 'old-history.jsonl');
  const recentMatched = join(logsDir, 'recent-chat.jsonl');

  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  // Seed initial cursor so we are in steady state (not cold start)
  await saveHostWatchState(dataDir, createEmptyHostWatchState(now - 60_000), { safeMode: false, nowMs: now - 60_000 });

  // Put an old untracked file (mtime 3 hours before token) and a recent file
  const { utimes } = await import('node:fs/promises');
  await writeFile(oldUntracked, jsonlLine({ role: 'user', text: '陈年编程日志' }), 'utf8');
  await utimes(oldUntracked, new Date(now - 3 * 3600_000), new Date(now - 3 * 3600_000));

  // Steady-state scan with NO unbound tokens: must NOT scan directory, returns noop
  const steadyNoop = await runHostDigestScan({
    dataDir,
    host: 'antigravity',
    dirs: [logsDir],
    nowMs: now,
    safeMode: false,
  });
  assert.equal(steadyNoop.status, 'noop');
  assert.equal(steadyNoop.coldStart, false);
  assert.equal(steadyNoop.directoryScanned, false);

  // Issue a new unbound token at `now`
  const tok = await issueSessionWatchToken({
    dataDir,
    characterId: 'lingdang',
    threadId: 'lingdang',
    partitionId: 'default',
    safeMode: false,
    nowMs: now,
  });

  // Even if oldUntracked somehow contained the token text, its mtime is outside [issuedAt - 60_000, ...]
  await writeFile(oldUntracked, jsonlLine({ sessionMatchToken: tok.token, role: 'user', text: '旧文件伪造' }), 'utf8');
  await utimes(oldUntracked, new Date(now - 120_000), new Date(now - 120_000));

  await writeFile(
    recentMatched,
    jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: '今天给铃铛买了个新铃铛' }),
    'utf8',
  );
  await utimes(recentMatched, new Date(now - 10_000), new Date(now - 10_000));

  // Scan WITH unbound token: narrowly scans mtime >= issuedAt - 60_000, skips oldUntracked, binds recentMatched
  const discovery = await runHostDigestScan({
    dataDir,
    host: 'antigravity',
    dirs: [logsDir],
    nowMs: now,
    safeMode: false,
  });
  assert.equal(discovery.directoryScanned, true);
  assert.equal(discovery.results.some((r) => r.filePath === oldUntracked), false);
  const discovered = discovery.results.find((r) => r.filePath === recentMatched);
  assert.equal(discovered?.action, 'discovered_pending');

  // Verify boundFilePath was recorded in session-watch-registry.json
  const updatedRegistry = await readSessionWatchRegistry(dataDir, { nowMs: now });
  assert.equal(updatedRegistry.entries[0]?.boundFilePath, recentMatched);

  // Subsequent scan with NO new tokens and NO file changes: zero directory scan, immediate noop
  const afterBound = await runHostDigestScan({
    dataDir,
    host: 'antigravity',
    dirs: [logsDir],
    nowMs: now + 5_000,
    safeMode: false,
  });
  assert.equal(afterBound.directoryScanned, false);
  assert.equal(afterBound.status, 'noop');
  assert.equal(afterBound.results[0]?.action, 'unchanged');
});

test('cold-start 24h baseline persists immediately, caps batch at 5 files, supports custom cursor file, and honors SAFE_MODE=1', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });
  const { utimes } = await import('node:fs/promises');

  const now = Date.UTC(2026, 10, 28, 15, 0, 0);
  const customCursor = 'host-digest-cursor-codex.json';

  // Create 2 ancient files (>24h ago) and 7 recent files (<24h ago)
  const ancientFiles: string[] = [];
  for (let i = 0; i < 2; i++) {
    const p = join(logsDir, `ancient-${i}.jsonl`);
    await writeFile(p, jsonlLine({ role: 'user', text: `很早的工程记录 ${i}` }), 'utf8');
    await utimes(p, new Date(now - 48 * 3600_000), new Date(now - 48 * 3600_000));
    ancientFiles.push(p);
  }

  // SAFE_MODE=1 cold start must not write cursor file
  const safeCold = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    cursorFileName: customCursor,
    nowMs: now,
    safeMode: true,
  });
  assert.equal(safeCold.coldStart, true);
  assert.equal(existsSync(getHostDigestCursorPath(dataDir, customCursor)), false);

  // Issue 7 tokens and create 7 recent session files (all within last hour)
  const recentFiles: string[] = [];
  for (let i = 0; i < 7; i++) {
    const tok = await issueSessionWatchToken({
      dataDir,
      characterId: 'cat',
      threadId: 'cat',
      partitionId: 'default',
      safeMode: false,
      nowMs: now - 1000 * (i + 1),
    });
    const p = join(logsDir, `recent-${i}.jsonl`);
    await writeFile(
      p,
      jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: `第 ${i} 段陪聊` }),
      'utf8',
    );
    await utimes(p, new Date(now - 1000 * (i + 1)), new Date(now - 1000 * (i + 1)));
    recentFiles.push(p);
  }

  // Run 1 (cold start): skips 2 ancient files into baseline, processes max 5 files, reports remainingCount = 2
  const run1 = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    cursorFileName: customCursor,
    nowMs: now,
    safeMode: false,
  });
  assert.equal(run1.coldStart, true);
  assert.equal(run1.baselineSkippedCount, 2);
  assert.equal(run1.results.length, 5);
  assert.equal(run1.remainingCount, 2);
  assert.equal(existsSync(getHostDigestCursorPath(dataDir, customCursor)), true);

  const persistedAfterRun1 = await readHostWatchState(dataDir, now, customCursor);
  assert.equal(Object.keys(persistedAfterRun1.files).length, 5);
  assert.equal(persistedAfterRun1.baseline?.skippedCount, 2);
  for (const ancient of ancientFiles) {
    assert.equal(getWatchEntry(persistedAfterRun1, ancient), undefined);
  }

  // Run 2: not cold start; processes the remaining 2 files, remainingCount = 0
  const run2 = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    cursorFileName: customCursor,
    nowMs: now + 5_000,
    safeMode: false,
  });
  assert.equal(run2.coldStart, false);
  assert.equal(run2.remainingCount, 0);
  const persistedAfterRun2 = await readHostWatchState(dataDir, now + 5_000, customCursor);
  assert.equal(Object.keys(persistedAfterRun2.files).length, 7);

  // Run 3: all 7 bound & unchanged -> zero directory scan, immediate noop
  const run3 = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    cursorFileName: customCursor,
    nowMs: now + 10_000,
    safeMode: false,
  });
  assert.equal(run3.directoryScanned, false);
  assert.equal(run3.status, 'noop');
});

test('digest subagent logs inheriting the same sessionMatchToken are permanently excluded from watching', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });
  const { utimes } = await import('node:fs/promises');

  const now = Date.UTC(2026, 10, 29, 15, 5, 0);
  const tok = await issueSessionWatchToken({
    dataDir,
    characterId: 'lingdang',
    threadId: 'lingdang',
    partitionId: 'default',
    safeMode: false,
    nowMs: now - 30_000,
  });

  const mainSession = join(logsDir, 'main-session.jsonl');
  const subagentFetch = join(logsDir, 'subagent-fetch.jsonl');
  const subagentCommit = join(logsDir, 'subagent-commit.jsonl');
  const subagentSkill = join(logsDir, 'subagent-skill.jsonl');

  await writeFile(
    mainSession,
    jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: '今天给铃铛买了个新玩具' }),
    'utf8',
  );
  await utimes(mainSession, new Date(now - 20_000), new Date(now - 20_000));

  // Subagent logs created AFTER main session, inheriting the exact same token alongside digest markers
  await writeFile(
    subagentFetch,
    jsonlLine({ role: 'tool', name: 'fetch_pending_digest', result: { matchedToken: tok.token } }),
    'utf8',
  );
  await utimes(subagentFetch, new Date(now - 5_000), new Date(now - 5_000));

  await writeFile(
    subagentCommit,
    jsonlLine({ role: 'tool', name: 'commit_digest_cursor', args: { expectedToken: tok.token } }),
    'utf8',
  );
  await utimes(subagentCommit, new Date(now - 3_000), new Date(now - 3_000));

  await writeFile(
    subagentSkill,
    jsonlLine({ role: 'system', text: '遵循 write-memory-digest 技能' }) + jsonlLine({ token: tok.token }),
    'utf8',
  );
  await utimes(subagentSkill, new Date(now - 1_000), new Date(now - 1_000));

  const scan = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    nowMs: now,
    safeMode: false,
  });

  const discovered = scan.results.filter((r) => r.action === 'discovered_pending');
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]?.filePath, mainSession);
  for (const subPath of [subagentFetch, subagentCommit, subagentSkill]) {
    assert.equal(scan.results.find((r) => r.filePath === subPath)?.action, 'skip_digest_self');
  }

  const persisted = await readHostWatchState(dataDir, now);
  assert.deepEqual(Object.keys(persisted.files), [mainSession]);
  const registry = await readSessionWatchRegistry(dataDir, { nowMs: now });
  assert.equal(registry.entries[0]?.boundFilePath, mainSession);
});

test('single sessionMatchToken enforces strict 1-to-1 binding and never binds a second ordinary file', async (t) => {
  const root = await withTempDirectory(t);
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  await mkdir(logsDir, { recursive: true });
  const { utimes } = await import('node:fs/promises');

  const now = Date.UTC(2026, 10, 29, 15, 10, 0);
  const tok = await issueSessionWatchToken({
    dataDir,
    characterId: 'cat',
    threadId: 'cat',
    partitionId: 'default',
    safeMode: false,
    nowMs: now - 30_000,
  });

  const earlierFile = join(logsDir, 'earlier-main.jsonl');
  const duplicateLaterFile = join(logsDir, 'later-copy.jsonl');

  await writeFile(
    earlierFile,
    jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: '最早的源会话内容' }),
    'utf8',
  );
  await utimes(earlierFile, new Date(now - 20_000), new Date(now - 20_000));

  // Second ordinary file contains the same token with a newer timestamp and NO digest markers
  await writeFile(
    duplicateLaterFile,
    jsonlLine({ sessionMatchToken: tok.token }) + jsonlLine({ role: 'user', text: '另一个普通文件也出现了同令牌' }),
    'utf8',
  );
  await utimes(duplicateLaterFile, new Date(now - 5_000), new Date(now - 5_000));

  const scan1 = await runHostDigestScan({
    dataDir,
    host: 'codex',
    dirs: [logsDir],
    nowMs: now,
    safeMode: false,
  });

  const discovered = scan1.results.filter((r) => r.action === 'discovered_pending');
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]?.filePath, earlierFile);
  assert.equal(scan1.results.find((r) => r.filePath === duplicateLaterFile)?.action, 'unmatched');

  const registryAfterScan = await readSessionWatchRegistry(dataDir, { nowMs: now });
  assert.equal(registryAfterScan.entries[0]?.boundFilePath, earlierFile);

  // Attempting to rebind the same token to duplicateLaterFile is ignored
  const reboundCount = await bindSessionWatchTokens(
    dataDir,
    [{ token: tok.token, filePath: duplicateLaterFile }],
    { safeMode: false, nowMs: now },
  );
  assert.equal(reboundCount, 0);
  const registryAfterRebindAttempt = await readSessionWatchRegistry(dataDir, { nowMs: now });
  assert.equal(registryAfterRebindAttempt.entries[0]?.boundFilePath, earlierFile);

  // Attempting to register duplicateLaterFile via commitDigestCursorBatch is rejected as token_already_bound
  const commitDup = await commitDigestCursorBatch({
    dataDir,
    nowMs: now,
    safeMode: false,
    updates: [
      {
        filePath: duplicateLaterFile,
        decision: 'pending',
        host: 'codex',
        characterId: 'cat',
        threadId: 'cat',
        expectedToken: tok.token,
      },
    ],
  });
  assert.equal(commitDup.results[0]?.status, 'rejected');
  assert.equal(commitDup.results[0]?.reason, 'token_already_bound');

  const persisted = await readHostWatchState(dataDir, now);
  assert.deepEqual(Object.keys(persisted.files), [earlierFile]);
});
