import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ImportCharacterCardOutputSchema,
  ManageThreadOutputSchema,
  ProposeMemoryOutputSchema,
  RecallContextOutputSchema,
} from '../src/mcp/schemas.ts';
import { cardArguments, handshakeFrames, requireToolResult, toolFrame, wireFrames, type RpcResponse } from './mcp/mcp-fixtures.ts';
import { headCas, proposal, within, withTempDirectory } from './regression-fixtures.ts';

const serverPath = fileURLToPath(new URL('../src/mcp/server.ts', import.meta.url));

async function runTool(root: string, name: string, args: object) {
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
  return requireToolResult(result);
}

test('Stage 5 Agent eval imports, remembers, replays and resets through restarted stdio processes', async (t) => {
  const root = await withTempDirectory(t);
  const characterId = 'agent-cat';
  const imported = ImportCharacterCardOutputSchema.parse(await runTool(root, 'import_character_card', cardArguments(characterId)));
  assert.equal(imported.character.name, '铃铛');
  const remember = async (requestId: string, anchorText: string, longTermScope: 'branch' | 'character_independent') =>
    ProposeMemoryOutputSchema.parse(await runTool(root, 'propose_memory', {
      characterId, requestId, anchorText, longTermScope, proposals: [proposal('record', anchorText)],
    }));
  const recall = async (query: string) => RecallContextOutputSchema.parse(await runTool(root, 'recall_context', { characterId, query }));

  const identity = requireStableQuote(await remember('e2e-identity', '我叫小雨', 'character_independent'));
  const replay = await remember('e2e-identity', '我叫小雨', 'character_independent');
  assert.equal(replay.replay, true);
  assert.equal(replay.evidenceVersion, identity.evidenceVersion);
  assert.deepEqual(replay.experienceIds, identity.experienceIds);

  const scopedQuote = '我把围巾放回抽屉';
  const scoped = requireStableQuote(await remember('e2e-story', scopedQuote, 'branch'));
  const before = await recall('围巾');
  assert.equal(before.status, 'verified');
  assert.equal(before.sufficiency, 'sufficient_exact');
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

function requireStableQuote<T extends { replay: boolean; experienceIds: string[] }>(result: T): T {
  assert.equal(result.replay, false);
  assert.equal(result.experienceIds.length, 1);
  return result;
}
