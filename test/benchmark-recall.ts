// Run with: node --experimental-strip-types test/benchmark-recall.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { recallContext } from '../src/memory/recall.ts';
import type { RecallTiming } from '../src/memory/recall-select.ts';
import { createPersistenceFacade } from '../src/persistence/facade.ts';
import { PERF_SCOPE, seedRecallBenchmark } from './recall-perf-fixture.ts';

const rounds = 60;
const warmups = 10;
type Variant = 'full' | 'auto';
type Samples = Record<string, number[]>;
function percentile(values: number[], p: number): number {
  return Number([...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1].toFixed(3));
}

const root = resolve(tmpdir());
for (const size of [1000, 10000]) {
  const dir = await mkdtemp(join(root, 'write-recall-bench-'));
  const facade = createPersistenceFacade({ dataDir: dir });
  try {
    await seedRecallBenchmark(facade, size);
    for (const query of ['', '琥珀罗盘', '小雨', '42']) {
      const input = { ...PERF_SCOPE, subject: 'cat' as const, query, maxCandidates: query ? 48 : undefined };
      assert.deepEqual(await recallContext(facade, input, 'auto'), await recallContext(facade, input, 'full'));
      const byVariant: Record<Variant, Samples> = { full: {}, auto: {} };
      for (let i = -warmups; i < rounds; ++i) {
        const variants: Variant[] = i % 2 ? ['auto', 'full'] : ['full', 'auto'];
        for (const variant of variants) {
          const phases: Record<string, number> = {};
          const mark: RecallTiming = (stage, ms) => { phases[stage] = ms; };
          const start = performance.now();
          await recallContext(facade, input, variant, mark);
          phases.total = performance.now() - start;
          if (i < 0) continue;
          phases.selection -= (phases.exactSubstring ?? 0);
          phases.ioAndOther = phases.total - phases.ledgerRead - phases.projection - phases.selection -
            (phases.exactSubstring ?? 0) - phases.render;
          for (const [stage, ms] of Object.entries(phases)) (byVariant[variant][stage] ??= []).push(ms);
        }
      }
      for (const [variant, stages] of Object.entries(byVariant)) {
        console.log(JSON.stringify({
          size, query: query || 'opening', variant,
          ms: Object.fromEntries(Object.entries(stages).map(([stage, values]) => [stage, [percentile(values, 0.5), percentile(values, 0.95)]])),
        }));
      }
    }
  } finally {
    await facade.close();
    assert.equal(dirname(resolve(dir)), root);
    assert.match(basename(dir), /^write-recall-bench-[A-Za-z0-9]+$/);
    await rm(dir, { recursive: true, force: true });
  }
}
