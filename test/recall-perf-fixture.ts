import { insertExperienceRow } from '../src/memory/anchor.ts';
import type { Experience } from '../src/memory/types.ts';
import type { MemoryWriteTx, PersistenceFacade } from '../src/persistence/types.ts';

export const PERF_SCOPE = { characterId: 'cat', partitionId: 'default', threadId: 'cat' };
export const PERF_BRANCH = 'cat:default:cat';

export function writeFixtureBranch(tx: MemoryWriteTx, thread: string, fork: number | null = null, parent = PERF_BRANCH): string {
  const branchId = `cat:default:${thread}`;
  tx.db.prepare('INSERT OR IGNORE INTO branches VALUES (?, ?, ?, ?, ?, ?, 0, ?)').run(
    branchId, 'cat', 'default', thread, fork === null ? null : parent, fork, '2025-01-01T00:00:00.000Z',
  );
  return branchId;
}

export function writeFixtureExperience(
  tx: MemoryWriteTx,
  id: string,
  turn: number,
  quote: string,
  options: Partial<Experience> & { memory?: 'core' | 'protected_core' | 'archived_history' } = {},
): string {
  const { memory, ...overrides } = options;
  insertExperienceRow(tx.db, {
    id, branchId: PERF_BRANCH, originKind: 'mcp_independent', sourceActor: 'mcp:fixture', subject: 'user',
    eventType: 'fact', quote, topic: null, targetStatus: null,
    hostMid: null, hostPosition: null, hostGeneration: null, occurredAt: turn, knownAtUser: turn, knownAtCat: turn,
    realTimeMs: 1_735_689_600_000, authEpoch: 1, longTermScope: 'character_independent',
    createdVersion: tx.evidenceVersion, invalidated: false, invalidatedVersion: null, invalidatedReason: null,
    ...overrides,
  });
  if (memory) {
    tx.db.prepare(`INSERT INTO memory_items(memory_id, user_id, root_exp_id, core_status, importance_tier, updated_version)
      VALUES (?, 'local', ?, ?, 'normal', ?)`).run(`mem:${id}`, id, memory, tx.evidenceVersion);
    tx.db.prepare('INSERT INTO memory_item_experiences(exp_id, memory_id) VALUES (?, ?)').run(id, `mem:${id}`);
  }
  return id;
}

export async function seedRecallBenchmark(facade: PersistenceFacade, size: number): Promise<void> {
  await facade.chat.createCharacter({ id: 'cat', name: '小雨', description: '一只橘猫，记得用户明确要求记住的事。' });
  await facade.memory.commitLedgerTx((tx) => {
    writeFixtureBranch(tx, 'cat');
    const edge = tx.db.prepare("INSERT INTO experience_edges VALUES (?, ?, 'hard_proof', 'provenance', 0, ?)");
    const retention = tx.db.prepare('INSERT INTO retention_state(exp_id, branch_id, last_reinforced_at, updated_version) VALUES (?, ?, ?, ?)');
    for (let i = 0; i < size; ++i) {
      const isSource = i % 4 === 0;
      const id = `e${i}`;
      const topic = i % 40 === 3 ? '小雨' : i === 211 ? '琥珀罗盘' : `话题${i}`;
      const quote = `${topic}：第${i}则记录。` + '纸质手帐里留有当时的原文，说明进门后把物品放回窗边的木盒里。'.repeat(4);
      writeFixtureExperience(tx, id, i + 1, quote, {
        eventType: isSource ? 'user_utterance' : 'fact',
        topic,
        ...(!isSource ? { memory: i >= size - 134 && i < size - 1 ? 'core' : 'archived_history' } : {}),
      });
      if (!isSource) {
        edge.run(id, `e${i - (i % 4)}`, tx.evidenceVersion);
        retention.run(id, PERF_BRANCH, 1_735_689_600_000, tx.evidenceVersion);
      }
    }
    const core = tx.db.prepare("SELECT count(*) n FROM memory_items WHERE core_status='core'").get()?.n;
    if (core !== 100) throw new Error(`Expected 100 core items, got ${core}`);
  });
}
