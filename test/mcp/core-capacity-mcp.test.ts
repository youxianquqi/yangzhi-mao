import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ProposeMemoryOutputSchema, RecallContextOutputSchema } from '../../src/mcp/schemas.ts';
import { createPersistenceFacade, type PersistenceFacade } from '../../src/persistence/facade.ts';
import { openFixture, proposal, withTempDirectory, within } from '../regression-fixtures.ts';
import { handshakeFrames, requireToolResult, startFixtureClient, toolFrame, wireFrames, type RpcResponse } from './mcp-fixtures.ts';

const serverPath = fileURLToPath(new URL('../../src/mcp/server.ts', import.meta.url));

async function callSeparateProcess(root: string, name: string, args: object) {
  const transport = await mkdtemp(join(root, 'stdio-'));
  const input = join(transport, 'input.jsonl');
  const output = join(transport, 'output.jsonl');
  const errors = join(transport, 'stderr.log');
  await writeFile(input, wireFrames([...handshakeFrames, toolFrame(2, name, args)]));
  const files = await Promise.all([open(input, 'r'), open(output, 'w'), open(errors, 'w')]);
  const child = spawn(process.execPath, ['--experimental-strip-types', serverPath], {
    env: { ...process.env, DATA_DIR: join(root, 'data'), SAFE_MODE: '0' },
    stdio: files.map((file) => file.fd),
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  try {
    assert.equal(await within(closed, `stdio ${name}`, 10_000), 0, await readFile(errors, 'utf8'));
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(files.map((file) => file.close()));
  }
  const lines = (await readFile(output, 'utf8')).trim().split('\n');
  return requireToolResult(lines.map((line) => JSON.parse(line) as RpcResponse).find((frame) => frame.id === 2)!);
}

test('separate MCP processes across characters contend for one user slot and exact retry writes nothing', async (t) => {
  let openFacade: PersistenceFacade | undefined;
  const root = await withTempDirectory(t, () => openFacade?.close());
  const dataDir = join(root, 'data');
  const facade = createPersistenceFacade({ dataDir });
  openFacade = facade;
  await facade.chat.createCharacter({ id: 'first-cat', name: '晚灯', description: '一只猫' });
  await facade.chat.createCharacter({ id: 'second-cat', name: '雨篷', description: '一只猫' });
  await callSeparateProcess(root, 'propose_memory', {
    characterId: 'first-cat', requestId: 'capacity-2', capacityK: 2,
    anchorText: '请将核心记忆容量设为两件', proposals: [],
  });
  const pinned = '我和晚灯初次见面的日子请固定';
  await callSeparateProcess(root, 'propose_memory', {
    characterId: 'first-cat', requestId: 'seed', anchorText: pinned,
    proposals: [{ ...proposal('record', pinned), memory: { pin: true } }],
  });

  const proposals = [
    ['first-cat', 'book', '旧书票留在木箱最底层'],
    ['second-cat', 'photo', '候车照片留在蓝色相册'],
  ].map(([characterId, requestId, anchorText]) => ({
    characterId, requestId, anchorText, proposals: [proposal('record', anchorText)],
  }));
  const results = (await Promise.all(proposals.map((args) => callSeparateProcess(root, 'propose_memory', args))))
    .map((result) => ProposeMemoryOutputSchema.parse(result));
  assert.deepEqual(results.map((result) => result.affectedSummary[0].coreStatus).sort(), ['archived_history', 'core']);
  assert.ok(results.every((result) => result.affectedSummary[0].memoryId));

  function state() {
    const read = facade.memory.openReadSnapshot('first-cat:default:first-cat');
    try {
      return {
        version: read.evidenceVersion,
        items: read.db.prepare('SELECT memory_id, core_status FROM memory_items ORDER BY memory_id').all(),
        episodes: read.db.prepare('SELECT id, created_version FROM experiences ORDER BY id').all(),
      };
    } finally {
      read.close();
    }
  }
  await facade.memory.readEvidenceVersion();
  const before = state();
  assert.equal(before.items.filter((item) => item.core_status === 'core' || item.core_status === 'protected_core').length, 2);
  const replay = ProposeMemoryOutputSchema.parse(await callSeparateProcess(root, 'propose_memory', proposals[0]));
  assert.deepEqual(replay, { ...results[0], replay: true });
  assert.deepEqual(state(), before);
});

test('MCP receipts and history distinguish a cancelled agreement from a correction that there never was one', async (t) => {
  const root = await withTempDirectory(t);
  const client = startFixtureClient({ dataDir: join(root, 'data'), safeMode: false });
  try {
    await client.connect();
    const characterId = 'receipt-cat';
    requireToolResult(await client.call('create_character', { characterId, name: '明灯', description: '一只猫' }));
    const submit = async (requestId: string, quote: string, item: ReturnType<typeof proposal>) =>
      ProposeMemoryOutputSchema.parse(requireToolResult(await client.call('propose_memory', {
        characterId, requestId, anchorText: quote, proposals: [item],
      })));
    const concertQuote = '我答应周六去听雨台合奏，停雨才出门';
    const concert = await submit('agreed', concertQuote, proposal('commitment', concertQuote));
    const cancelQuote = '我取消周六的听雨台合奏，因为暴雨';
    const cancel = await submit('cancelled', cancelQuote, proposal('cancel', cancelQuote, concert.experienceIds[0]));
    assert.equal(cancel.affectedSummary[0].memoryId, concert.affectedSummary[0].memoryId);
    assert.equal(cancel.affectedSummary[0].effectiveStatus, 'cancelled');
    assert.equal(cancel.affectedSummary[0].latestVersionExpId, cancel.experienceIds[0]);
    assert.match(cancel.affectedSummary[0].explanation, /约定已取消.*因为暴雨/);

    const baseline = '我周六要去松园踩点';
    const mistaken = await submit('misunderstood', baseline, proposal('commitment', baseline));
    assert.equal(mistaken.affectedSummary[0].coreStatus, 'protected_core');
    const correctQuote = '我当时只是在说松园踩点的可能性，从未答应周六去';
    const correction = await submit('corrected', correctQuote, {
      ...proposal('correct', correctQuote, mistaken.experienceIds[0]), correctionKind: 'never_agreed',
    });
    assert.equal(correction.affectedSummary[0].memoryId, mistaken.affectedSummary[0].memoryId);
    assert.equal(correction.affectedSummary[0].effectiveStatus, 'corrected');
    assert.equal(correction.affectedSummary[0].coreStatus, 'core');
    assert.match(correction.affectedSummary[0].explanation, /旧理解已更正，用户当时未答应/);

    const recall = async (query: string, viewpoint?: number) =>
      RecallContextOutputSchema.parse(requireToolResult(await client.call('recall_context', { characterId, query, viewpoint })));
    const snapshot = await recall('');
    assert.doesNotMatch(snapshot.renderedContext, /听雨台|松园|待兑现约定/);
    const cancelled = await recall('听雨台');
    const corrected = await recall('松园踩点');
    assert.match(cancelled.renderedContext, /已取消约定.*停雨才出门/);
    assert.match(cancelled.renderedContext, /取消说明.*因为暴雨/);
    assert.ok(cancelled.evidence.some(({ experience }) => experience.id === cancel.anchorId));
    assert.match(corrected.renderedContext, /更正：当时未答应.*从未答应周六去/);
    assert.ok(corrected.evidence.some(({ experience }) => experience.id === correction.anchorId));
    assert.equal(corrected.effectiveStates[mistaken.experienceIds[0]].status, 'corrected');
    const oldViewpoint = await recall('松园踩点', 3);
    assert.match(oldViewpoint.renderedContext, /待兑现约定.*松园踩点/);
    assert.doesNotMatch(JSON.stringify(oldViewpoint), /从未答应|当时未答应|说松园踩点的可能性/);
  } finally {
    await client.shutdown();
  }
});

test('MCP recall_context defaults to cat viewpoint and hides user-only records unless subject is user', async (t) => {
  const { facade, core, scope } = await openFixture(t);
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });
  try {
    await client.connect();
    const secret = '这是只有用户自己知道的秘密便签';
    requireToolResult(await client.call('propose_memory', {
      ...scope,
      requestId: 'mcp-secret-1',
      sourceMessage: { host: 'codex', sessionId: 's-1', messageId: 'm-1' },
      knownAtCat: null,
      anchorText: secret,
      proposals: [proposal('record', secret)],
    }));

    const defaultOpening = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { characterId: scope.characterId, query: '' })),
    );
    assert.equal(defaultOpening.subject, 'cat');
    assert.doesNotMatch(defaultOpening.renderedContext, /秘密便签/);

    const userAudit = RecallContextOutputSchema.parse(
      requireToolResult(await client.call('recall_context', { characterId: scope.characterId, subject: 'user', query: '' })),
    );
    assert.equal(userAudit.subject, 'user');
    assert.match(userAudit.renderedContext, /秘密便签/);
  } finally {
    await client.shutdown();
  }
});
