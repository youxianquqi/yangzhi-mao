import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CreateCharacterOutputSchema,
  GetCharacterOutputSchema,
  GetRuntimeStatusOutputSchema,
  ImportCharacterCardOutputSchema,
  ManageThreadOutputSchema,
  ProposeMemoryOutputSchema,
  RecallContextOutputSchema,
} from '../src/mcp/schemas.ts';
import {
  cardArguments,
  handshakeFrames,
  requireToolError,
  requireToolResult,
  toolFrame,
  wireFrames,
  type RpcResponse,
} from './mcp/mcp-fixtures.ts';
import { headCas, proposal, within, withTempDirectory } from './regression-fixtures.ts';

const serverPath = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));

async function runToolResponse(root: string, name: string, args: object): Promise<RpcResponse> {
  const input = join(root, 'stdin.jsonl');
  const output = join(root, 'stdout.jsonl');
  const diagnostics = join(root, 'stderr.log');
  writeFileSync(input, wireFrames([...handshakeFrames, toolFrame(2, name, args)]));
  const files: [number, number, number] = [
    openSync(input, 'r'), openSync(output, 'w'), openSync(diagnostics, 'w'),
  ];
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, ['--experimental-strip-types', serverPath], {
      env: { ...process.env, DATA_DIR: join(root, 'data'), SAFE_MODE: '0' },
      shell: false,
      windowsHide: true,
      stdio: files,
    });
  } finally {
    for (const fd of files) closeSync(fd);
  }
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let code: number | null;
  try {
    code = await within(closed, `MCP child ${name}`, 10_000);
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await within(closed, 'terminated MCP child').catch(() => {});
    }
  }
  assert.equal(code, 0, readFileSync(diagnostics, 'utf8'));
  const frames = readFileSync(output, 'utf8').split('\n').filter((line) => line.trim())
    .map((line) => JSON.parse(line) as RpcResponse);
  assert.deepEqual(frames.map((frame) => frame.id).sort(), [1, 2], `All ${name} frames must be flushed before EOF exit`);
  assert.ok(frames.find((frame) => frame.id === 1)?.result);
  const result = frames.find((frame) => frame.id === 2);
  assert.ok(result);
  return result;
}

async function runTool(root: string, name: string, args: object) {
  return requireToolResult(await runToolResponse(root, name, args));
}

test('Stage 5 Agent eval imports, remembers, replays and resets through restarted stdio processes', async (t) => {
  const root = await withTempDirectory(t);
  const characterId = 'agent-cat';
  const imported = ImportCharacterCardOutputSchema.parse(await runTool(root, 'import_character_card', cardArguments(characterId)));
  assert.equal(imported.character.name, '铃铛');
  const remember = async (
    requestId: string,
    anchorText: string,
    longTermScope: 'branch' | 'character_independent',
    userCardFacts?: Array<{ factKey: string; value: unknown }>,
  ) =>
    ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
      characterId,
      requestId,
      anchorText,
      longTermScope,
      proposals: [{ ...proposal('record', anchorText), ...(userCardFacts ? { userCardFacts } : {}) }],
    }));
  const recall = async (query: string) => RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query }));

  const identityFacts = [{ factKey: 'name', value: '小雨' }];
  const identity = requireStableQuote(
    await remember('e2e-identity', '我叫小雨', 'character_independent', identityFacts),
  );
  const replay = await remember('e2e-identity', '我叫小雨', 'character_independent', identityFacts);
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceVersion, identity.evidenceVersion);
  assert.deepEqual(replay.experienceIds, identity.experienceIds);

  const scopedQuote = '我把围巾放回抽屉';
  const scoped = requireStableQuote(await remember('e2e-story', scopedQuote, 'branch'));
  const before = await recall('围巾');
  assert.equal(before.status, 'verified');
  assert.equal(before.sufficiency, 'sufficient_approx');
  assert.ok(before.evidence.some(({ experience }) => experience.id === scoped.experienceIds[0] && experience.quote === scopedQuote));

  const reset = ManageThreadOutputSchema.parse(await runTool(root, 'manage_thread', {
    characterId, action: 'reset', ...headCas(before.head),
  }));
  assert.equal(reset.generation, before.head.generation + 1);
  assert.ok(reset.invalidatedExperienceIds?.includes(scoped.experienceIds[0]));
  assert.ok(reset.preservedIndependentIds?.includes(identity.experienceIds[0]));

  const after = await recall('小雨');
  assert.equal(after.head.generation, reset.generation);
  assert.equal(after.roleCore.name, '铃铛');
  assert.ok(after.evidence.some(({ experience }) => experience.id === identity.experienceIds[0] && experience.quote === '我叫小雨'));
  assert.ok(after.userCardFacts.some((fact) => fact.factKey === 'name' && fact.value === '小雨'));
  const retired = await recall('围巾');
  assert.equal(retired.sufficiency, 'insufficient');
  assert.ok(!retired.evidence.some(({ experience }) => experience.id === scoped.experienceIds[0]));
});

test('Agent E2E create_character, recent recall, VERSION_CONFLICT self-heal, and restarted stdio reset', async (t) => {
  const root = await withTempDirectory(t);
  const characterId = 'direct-cat';

  const status = GetRuntimeStatusOutputSchema.parse(await runTool(root, 'get_runtime_status', {}));
  assert.ok(status.capabilities.includes('create_character'));

  const created = CreateCharacterOutputSchema.parse(await runTool(root, 'create_character', {
    characterId,
    name: '团子',
    description: '守在书架边的三花猫',
    greeting: '下午好，今天想聊什么？',
    structuredProfile: { identity: '三花猫', speechStyle: '轻快自然' },
  }));
  assert.equal(created.characterId, characterId);
  assert.equal(created.name, '团子');

  const independent = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
    characterId,
    requestId: 'agent-indep-1',
    anchorText: '我叫阿林，平时喝无糖乌龙茶',
    longTermScope: 'character_independent',
    proposals: [{
      ...proposal('record', '我叫阿林，平时喝无糖乌龙茶'),
      userCardFacts: [{ factKey: 'name', value: '阿林' }],
      emotions: [{ category: '放松', intensity: 0.7, confidence: 0.85 }],
    }],
  })));

  const branchRecord = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
    characterId,
    requestId: 'agent-record-1',
    anchorText: '今天把阳台花盆挪进了屋里',
    longTermScope: 'branch',
    proposals: [proposal('record', '今天把阳台花盆挪进了屋里')],
  })));

  const commitment = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
    characterId,
    requestId: 'agent-commit-1',
    anchorText: '我答应周末带你去花市挑多肉',
    longTermScope: 'branch',
    proposals: [{
      ...proposal('commitment', '我答应周末带你去花市挑多肉'),
      emotions: [{ category: '期待', intensity: 0.85, confidence: 0.9 }],
    }],
  })));

  const opening = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', {
    characterId,
    query: '',
  }));
  assert.equal(opening.status, 'verified');
  assert.equal(opening.sufficiency, 'sufficient_exact');
  const commitIdx = opening.evidence.findIndex(({ experience }) => experience.id === commitment.experienceIds[0]);
  const recordIdx = opening.evidence.findIndex(({ experience }) => experience.id === branchRecord.experienceIds[0]);
  assert.ok(commitIdx >= 0 && recordIdx > commitIdx);
  assert.ok(opening.evidence[commitIdx].matchedBy.includes('recent'));
  assert.ok(opening.evidence.some(({ experience }) => experience.id === independent.experienceIds[0]));
  assert.ok(opening.userCardFacts.some((fact) => fact.factKey === 'name' && fact.value === '阿林'));
  assert.ok(opening.emotionSummary?.some((bucket) => bucket.subject === 'user' && bucket.category === '期待'));
  assert.ok(opening.emotionSummary?.some((bucket) => bucket.subject === 'user' && bucket.category === '放松'));

  // Advance evidenceVersion before submitting with the stale version to trigger VERSION_CONFLICT.
  const concurrent = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
    characterId,
    requestId: 'agent-concurrent-1',
    anchorText: '我刚买了一把小园艺剪',
    longTermScope: 'branch',
    expectedEvidenceVersion: opening.evidenceVersion,
    proposals: [proposal('record', '我刚买了一把小园艺剪')],
  })));

  const conflictErr = requireToolError(await runToolResponse(root, 'propose_memory', {
    characterId,
    requestId: 'agent-stale-attempt',
    anchorText: '我答应周末顺便买袋营养土',
    longTermScope: 'branch',
    expectedEvidenceVersion: opening.evidenceVersion,
    proposals: [proposal('commitment', '我答应周末顺便买袋营养土')],
  }));
  assert.equal(conflictErr.code, 'VERSION_CONFLICT');
  assert.equal(conflictErr.retryable, true);
  assert.equal(conflictErr.evidenceVersion, concurrent.evidenceVersion);

  // Self-healing loop: refresh via recall_context, then retry with a new requestId and latest version.
  const refreshed = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', {
    characterId,
    query: '',
  }));
  assert.equal(refreshed.evidenceVersion, concurrent.evidenceVersion);
  const healed = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
    characterId,
    requestId: 'agent-healed-retry',
    anchorText: '我答应周末顺便买袋营养土',
    longTermScope: 'branch',
    expectedEvidenceVersion: refreshed.evidenceVersion,
    proposals: [proposal('commitment', '我答应周末顺便买袋营养土')],
  })));
  assert.ok(healed.evidenceVersion > refreshed.evidenceVersion);

  // Restarted stdio process verifies persisted character and executes branch reset.
  const persistedChar = GetCharacterOutputSchema.parse(await runTool(root, 'get_character', { characterId }));
  assert.equal(persistedChar.character.name, '团子');

  const reset = ManageThreadOutputSchema.parse(await runTool(root, 'manage_thread', {
    characterId,
    action: 'reset',
    ...headCas(refreshed.head),
  }));
  assert.equal(reset.generation, refreshed.head.generation + 1);
  assert.ok(reset.invalidatedExperienceIds?.includes(branchRecord.experienceIds[0]));
  assert.ok(reset.invalidatedExperienceIds?.includes(commitment.experienceIds[0]));
  assert.ok(reset.invalidatedExperienceIds?.includes(healed.experienceIds[0]));
  assert.ok(reset.preservedIndependentIds?.includes(independent.experienceIds[0]));

  const afterReset = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', {
    characterId,
    query: '',
  }));
  assert.equal(afterReset.head.generation, reset.generation);
  assert.equal(afterReset.sufficiency, 'sufficient_exact');
  assert.ok(afterReset.evidence.some(({ experience }) => experience.id === independent.experienceIds[0]));
  assert.ok(!afterReset.evidence.some(({ experience }) => experience.id === commitment.experienceIds[0]));
  assert.ok(!afterReset.evidence.some(({ experience }) => experience.id === branchRecord.experienceIds[0]));
  assert.ok(afterReset.userCardFacts.some((fact) => fact.factKey === 'name' && fact.value === '阿林'));
  assert.ok(!afterReset.emotionSummary?.some((bucket) => bucket.category === '期待'));
  assert.ok(afterReset.emotionSummary?.some((bucket) => bucket.category === '放松'));
});

test('Agent E2E clean opening, host-only turns, background proposal and reset across stdio restarts', async (t) => {
  const root = await withTempDirectory(t);
  const characterId = 'host-cat';
  const status = GetRuntimeStatusOutputSchema.parse(await runTool(root, 'get_runtime_status', {}));
  assert.equal(status.capabilities.length, 10);
  await runTool(root, 'create_character', {
    characterId, name: '糯米', description: '窗边晒太阳的布偶猫',
  });

  const opening = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query: '' }));
  assert.deepEqual(opening.evidence, []);

  const hostLog = join(root, 'host-chat.jsonl');
  const quote = '我每周五晚上都会去看电影';
  writeFileSync(hostLog, [
    { role: 'user', text: quote }, { role: 'assistant', text: '周五夜场很惬意呢。' },
    { role: 'user', text: '晚安啦' }, { role: 'assistant', text: '晚安，做个好梦。' },
  ].map((turn) => JSON.stringify(turn)).join('\n') + '\n');
  const afterChat = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query: '' }));
  assert.equal(afterChat.evidenceVersion, opening.evidenceVersion);
  assert.deepEqual(afterChat.evidence, []);

  // The independent task extracts an evidence-backed item from its own transcript source.
  const [first] = readFileSync(hostLog, 'utf8').trim().split('\n');
  const { text: original } = JSON.parse(first) as { text: string };
  const input = {
    characterId, requestId: 'host-session-message-1', anchorText: original,
    longTermScope: 'branch',
    expectedEvidenceVersion: afterChat.evidenceVersion,
    proposals: [proposal('record', '每周五晚上都会去看电影')],
  };
  const committed = requireStableQuote(ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', input)));
  const replay = ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', input));
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceVersion, committed.evidenceVersion);
  assert.deepEqual(replay.affectedSummary, committed.affectedSummary);

  const fresh = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query: '' }));
  assert.match(fresh.renderedContext, /每周五晚上都会去看电影/);
  assert.doesNotMatch(fresh.renderedContext, /晚安，做个好梦/);
  const reset = ManageThreadOutputSchema.parse(await runTool(root, 'manage_thread', {
    characterId, action: 'reset', ...headCas(fresh.head),
  }));
  assert.equal(reset.generation, fresh.head.generation + 1);
  const afterReset = RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query: '电影' }));
  assert.equal(afterReset.head.generation, reset.generation);
  assert.doesNotMatch(afterReset.renderedContext, /每周五晚上都会去看电影/);
});

function requireStableQuote<T extends { replay: boolean; experienceIds: string[] }>(result: T): T {
  assert.equal(result.replay, false);
  assert.equal(result.experienceIds.length, 1);
  return result;
}
