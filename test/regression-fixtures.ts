import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { createMemoryCore } from '../src/memory/core.ts';
import type { Proposal, ProposeInput, ProposeResult } from '../src/memory/types.ts';
import {
  createPersistenceFacade,
  formatBranchId,
  type CreatePersistenceFacadeOptions,
  type HostHead,
  type PersistenceFacade,
} from '../src/persistence/facade.ts';

export async function withTempDirectory(t: TestContext, beforeRemove?: () => void | Promise<void>) {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, 'write-regression-'));
  t.after(async () => {
    try {
      await beforeRemove?.();
    } finally {
      assert.equal(dirname(resolve(dir)), root);
      assert.match(basename(dir), /^write-regression-[A-Za-z0-9]+$/);
      await rm(dir, { recursive: true, force: true });
    }
  });
  return dir;
}

export async function openFixture(
  t: TestContext,
  options: Omit<CreatePersistenceFacadeOptions, 'dataDir'> = {},
) {
  let facade: PersistenceFacade | undefined;
  const dir = join(await withTempDirectory(t, () => facade?.close()), 'data');
  facade = createPersistenceFacade({ ...options, dataDir: dir });
  const core = createMemoryCore(facade);
  const character = await facade.chat.createCharacter({ id: 'cat', name: '小雨', description: '橘猫' });
  const scope = { characterId: character.id, threadId: character.id, partitionId: 'default' };
  const branchId = formatBranchId(scope.characterId, scope.partitionId, scope.threadId);
  return { dir, facade, core, scope, branchId };
}

export function proposal(action: Proposal['action'], quote: string, targetId: string | null = null): Proposal {
  return { action, evidenceQuote: quote, targetId, ambiguous: false, reason: '用户明确说明' };
}

export function proposalInput(
  scope: Pick<ProposeInput, 'characterId' | 'threadId' | 'partitionId'>,
  requestId: string,
  quote: string,
  overrides: Partial<ProposeInput> = {},
): ProposeInput {
  return {
    ...scope,
    source: 'mcp:test',
    requestId,
    subject: 'user',
    anchorText: quote,
    proposals: [proposal('record', quote)],
    ...overrides,
  };
}

export function requireAccepted(result: ProposeResult) {
  assert.ok(result.accepted, JSON.stringify(result));
  return result;
}

export function headCas(head: HostHead) {
  return {
    expectedGeneration: head.generation,
    expectedRevisionSeq: head.revisionSeq,
    expectedRevisionToken: head.revisionToken,
  };
}

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

export async function within<T>(operation: Promise<T>, label: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
