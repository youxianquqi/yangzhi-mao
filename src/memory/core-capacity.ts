import type { DatabaseSync } from 'node:sqlite';
import { loadActiveStateForBranch } from './anchor.ts';
import { mapExperienceRow, TxAbortOutcome } from './receipts.ts';
import { computeEffectiveActivation } from './retention.ts';
import type {
  AffectedMemorySummary, CoreStatus, CorrectionKind, EffectiveExperienceState, Experience,
  ImportanceTier, ProposeResult, SubjectRole, VerifiedProposal,
} from './types.ts';
import { buildBranchLineageLimits, filterVisibleExperiences, projectVisibleExperienceStates } from './verify.ts';

const USER = 'local';
const ADMISSION_THRESHOLD = 0.5;
const REPLACEMENT_DELTA = 0.2;
const ACTIVATION_WEIGHT = 0.05;
const TIER_WEIGHT: Record<ImportanceTier, number> = {
  normal: 1, commitment: 2, relationship_turn: 3, boundary: 4, pinned: 5,
};

interface MemoryItem {
  memoryId: string;
  rootExpId: string;
  coreStatus: CoreStatus;
  importanceTier: ImportanceTier;
  pinned: boolean;
  suppressInSnapshot: boolean;
  snapshotPriority: number;
  coverageKey: string | null;
  coverageLevel: number;
}

interface VisibleMemory extends MemoryItem {
  correctionKind?: CorrectionKind;
}

type CapacityResult = Pick<AffectedMemorySummary, 'capacityStatus' | 'replacedMemoryId'>;

function mapMemory(row: Record<string, unknown>): MemoryItem {
  return {
    memoryId: String(row.memory_id),
    rootExpId: String(row.root_exp_id),
    coreStatus: row.core_status as CoreStatus,
    importanceTier: row.importance_tier as ImportanceTier,
    pinned: row.pinned === 1,
    suppressInSnapshot: row.suppress_in_snapshot === 1,
    snapshotPriority: Number(row.snapshot_priority),
    coverageKey: row.coverage_key === null ? null : String(row.coverage_key),
    coverageLevel: Number(row.coverage_level),
  };
}

export function loadMemoryItemsForBranches(db: DatabaseSync, branchIds: string[]): Map<string, VisibleMemory> {
  if (!branchIds.length) return new Map();
  const placeholders = branchIds.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT i.*, v.exp_id, v.correction_kind FROM memory_item_experiences v
    JOIN memory_items i ON i.memory_id = v.memory_id
    JOIN experiences e ON e.id = v.exp_id
    WHERE e.branch_id IN (${placeholders}) AND e.invalidated = 0
  `).all(...branchIds);
  return mapVisibleMemories(rows);
}

export function loadMemoryItemsForExperiences(db: DatabaseSync, ids: ReadonlySet<string>): Map<string, VisibleMemory> {
  if (!ids.size) return new Map();
  return mapVisibleMemories(db.prepare(`
    SELECT i.*, v.exp_id, v.correction_kind FROM json_each(?) ids
    CROSS JOIN memory_item_experiences v ON v.exp_id = ids.value
    CROSS JOIN memory_items i ON i.memory_id = v.memory_id
  `).all(JSON.stringify([...ids])));
}

function mapVisibleMemories(rows: Record<string, unknown>[]): Map<string, VisibleMemory> {
  return new Map(rows.map((row) => [String(row.exp_id), {
    ...mapMemory(row),
    ...(row.correction_kind ? { correctionKind: row.correction_kind as CorrectionKind } : {}),
  }]));
}

export function isCoreMemory(status: CoreStatus): boolean {
  return status === 'core' || status === 'protected_core';
}

export function memoryForExperience(db: DatabaseSync, expId: string): MemoryItem | undefined {
  const row = db.prepare(`
    SELECT i.* FROM memory_item_experiences v JOIN memory_items i ON i.memory_id = v.memory_id
    WHERE v.exp_id = ?
  `).get(expId);
  return row && mapMemory(row);
}

function resolvedStates(db: DatabaseSync, branchId: string, subject: SubjectRole) {
  const ledger = loadActiveStateForBranch(db, branchId);
  const limits = buildBranchLineageLimits(ledger.branches, branchId);
  const generations = new Map(
    db.prepare('SELECT branch_id, synced_generation FROM branch_sync').all()
      .map((row) => [String(row.branch_id), Number(row.synced_generation)]),
  );
  const visible = filterVisibleExperiences(ledger.experiences, limits, subject, generations);
  return projectVisibleExperienceStates(visible, ledger.edges).states;
}

export function createCapacityTransaction(db: DatabaseSync, version: number, nowMs: number) {
  const setStatus = db.prepare('UPDATE memory_items SET core_status = ?, updated_version = ? WHERE memory_id = ?');
  const coreItems = () => db.prepare(
    "SELECT * FROM memory_items WHERE user_id = ? AND core_status IN ('core', 'protected_core') ORDER BY memory_id",
  ).all(USER).map(mapMemory);
  const capacity = () => Number(db.prepare('SELECT capacity_k FROM user_memory_config WHERE user_id = ?').get(USER)?.capacity_k);
  const root = (item: MemoryItem) => mapExperienceRow(db.prepare('SELECT * FROM experiences WHERE id = ?').get(item.rootExpId)!);
  const statesByView = new Map<string, Map<string, EffectiveExperienceState>>();
  const turnsByBranch = new Map<string, number>();

  function activeImportantCommitment(item: MemoryItem, original: Experience): boolean {
    if (original.eventType !== 'commitment' || item.importanceTier === 'normal') return false;
    const commitments = db.prepare(`
      SELECT e.id FROM memory_item_experiences v JOIN experiences e ON e.id = v.exp_id
      WHERE v.memory_id = ? AND e.event_type = 'commitment' AND e.invalidated = 0
    `).all(item.memoryId);
    const branches = db.prepare(`
      WITH RECURSIVE descendants(branch_id) AS (
        SELECT branch_id FROM branches WHERE branch_id = ? AND hidden = 0
        UNION
        SELECT b.branch_id FROM branches b JOIN descendants d ON b.parent_branch_id = d.branch_id WHERE b.hidden = 0
      ) SELECT branch_id FROM descendants
    `).all(original.branchId);
    return branches.some((row) => {
      const branchId = String(row.branch_id);
      const key = `${original.subject}\0${branchId}`;
      let states = statesByView.get(key);
      if (!states) {
        states = resolvedStates(db, branchId, original.subject);
        statesByView.set(key, states);
      }
      return commitments.some((exp) => states.get(String(exp.id))?.status === 'active');
    });
  }

  function desiredCoreStatus(item: MemoryItem, original: Experience): CoreStatus {
    return item.pinned || activeImportantCommitment(item, original) ? 'protected_core' : 'core';
  }

  function refresh() {
    for (const item of coreItems()) {
      const original = root(item);
      const visibleBranch = db.prepare('SELECT 1 FROM branches WHERE branch_id = ? AND hidden = 0').get(original.branchId);
      const next = original.invalidated || !visibleBranch ? 'archived_history' : desiredCoreStatus(item, original);
      if (next !== item.coreStatus) setStatus.run(next, version, item.memoryId);
    }
  }

  type Valuation = { item: MemoryItem; group: string; coverage: number; activation: number };
  function value(item: MemoryItem): Valuation {
    const original = root(item);
    let turn = turnsByBranch.get(original.branchId);
    if (turn === undefined) {
      turn = Number(db.prepare('SELECT max(occurred_at) AS turn FROM experiences WHERE branch_id = ? AND invalidated = 0')
        .get(original.branchId)?.turn ?? original.occurredAt);
      turnsByBranch.set(original.branchId, turn);
    }
    const row = db.prepare('SELECT activation, last_reinforced_at FROM retention_state WHERE exp_id = ?').get(original.id);
    const retention = row && {
      expId: original.id, branchId: original.branchId, protected: false,
      protectionReason: null, updatedVersion: version,
      activation: Number(row.activation), lastReinforcedAt: Number(row.last_reinforced_at),
    };
    return {
      item,
      group: item.coverageKey === null ? 'id:' + item.memoryId
        : JSON.stringify([original.branchId, original.subject, item.coverageKey]),
      coverage: TIER_WEIGHT[item.pinned ? 'pinned' : item.importanceTier] * item.coverageLevel / 2,
      activation: ACTIVATION_WEIGHT * computeEffectiveActivation(original, retention, turn, nowMs),
    };
  }

  // Keep the strongest coverage of each AI-specified concern. Omitting the key makes
  // an item independent. Each exchange touches at most the entrant and victim groups.
  function groups(items: Valuation[]): Map<string, Valuation[]> {
    const result = new Map<string, Valuation[]>();
    for (const entry of items) {
      const key = entry.group;
      const group = result.get(key) ?? [];
      group.push(entry);
      result.set(key, group);
    }
    for (const group of result.values()) group.sort((a, b) => b.coverage - a.coverage);
    return result;
  }

  function nextVictim(items: Valuation[], entrant?: Valuation): { victim: Valuation; gain: number } | undefined {
    const byGroup = groups(items);
    const entrantKey = entrant?.group;
    let best: { victim: Valuation; gain: number } | undefined;
    for (const victim of items) {
      if (victim.item.coreStatus === 'protected_core') continue;
      const key = victim.group;
      const [first, second] = byGroup.get(key)!;
      const remaining = first === victim ? (second?.coverage ?? 0) : first.coverage;
      const removal = first.coverage - remaining + victim.activation;
      const prior = entrantKey === key ? remaining : (byGroup.get(entrantKey ?? '')?.[0]?.coverage ?? 0);
      const addition = entrant ? Math.max(0, entrant.coverage - prior) + entrant.activation : 0;
      const gain = addition - removal;
      if (!best || gain > best.gain) best = { victim, gain };
    }
    return best;
  }

  function compete(item: MemoryItem, required: boolean): CapacityResult {
    if (isCoreMemory(item.coreStatus)) return {};
    const original = root(item);
    if (original.invalidated) return {};
    const desired = desiredCoreStatus(item, original);
    const entrant = value(item);
    const items = coreItems().map(value);
    const prior = groups(items).get(entrant.group)?.[0]?.coverage ?? 0;
    const marginal = Math.max(0, entrant.coverage - prior) + entrant.activation;
    if (!required && desired !== 'protected_core' && marginal < ADMISSION_THRESHOLD) return {};
    if (items.length < capacity()) {
      setStatus.run(desired, version, item.memoryId);
      return {};
    }
    const best = nextVictim(items, entrant);
    if (best && (desired === 'protected_core' || best.gain > REPLACEMENT_DELTA)) {
      setStatus.run('archived_history', version, best.victim.item.memoryId);
      setStatus.run(desired, version, item.memoryId);
      return { replacedMemoryId: best.victim.item.memoryId };
    }
    setStatus.run('archived_history', version, item.memoryId);
    return best ? {} : { capacityStatus: 'full_all_protected' };
  }

  function configure(k: number, currentVersion: number): void {
    refresh();
    const items = coreItems().map(value);
    if (items.filter(({ item }) => item.coreStatus === 'protected_core').length > k) {
      throw new TxAbortOutcome({
        accepted: false, code: 'TARGET_INVALID_STATE',
        reason: 'capacityK is below the current protected core count.', evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
    while (items.length > k) {
      const { victim } = nextVictim(items)!;
      setStatus.run('archived_history', version, victim.item.memoryId);
      items.splice(items.indexOf(victim), 1);
    }
    db.prepare('UPDATE user_memory_config SET capacity_k = ?, updated_version = ? WHERE user_id = ?').run(k, version, USER);
  }

  function apply(exp: Experience, proposal: VerifiedProposal, target: Experience | undefined, currentVersion: number): CapacityResult {
    if (proposal.action === 'link') return {};
    const targetItem = target && memoryForExperience(db, target.id);
    if (proposal.action === 'govern' && !targetItem) {
      throw new TxAbortOutcome({
        accepted: false, code: 'TARGET_NOT_FOUND',
        reason: 'Governance requires an experience in a stable memory item.', evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }

    const original = targetItem ? root(targetItem) : (target ?? exp);
    const memoryId = targetItem?.memoryId ?? `mem:${original.id}`;
    const policy = proposal.memory;
    const defaultTier = original.eventType === 'commitment' ? 'commitment' : 'normal';
    const tier = policy?.importanceTier ?? targetItem?.importanceTier ?? defaultTier;
    const importance = policy?.pin === false && tier === 'pinned' ? defaultTier : tier;
    const pinned = policy?.pin ?? (tier === 'pinned' || targetItem?.pinned === true);
    const suppress = policy?.suppressInSnapshot ?? targetItem?.suppressInSnapshot ?? false;
    const priority = policy?.snapshotPriority ?? targetItem?.snapshotPriority ?? 0;
    const coverageKey = policy?.coverageKey ?? targetItem?.coverageKey ?? null;
    const coverage = policy?.coverageLevel ?? targetItem?.coverageLevel ?? 2;
    if (targetItem) {
      db.prepare(`
        UPDATE memory_items SET importance_tier = ?, pinned = ?, suppress_in_snapshot = ?, snapshot_priority = ?,
          coverage_key = ?, coverage_level = ?, updated_version = ? WHERE memory_id = ?
      `).run(importance, Number(pinned), Number(suppress), priority, coverageKey, coverage, version, memoryId);
    } else {
      db.prepare(`
        INSERT INTO memory_items (memory_id, user_id, root_exp_id, core_status, importance_tier, pinned,
          suppress_in_snapshot, snapshot_priority, coverage_key, coverage_level, updated_version)
        VALUES (?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?)
      `).run(memoryId, USER, original.id, importance, Number(pinned), Number(suppress), priority, coverageKey, coverage, version);
    }
    const associate = db.prepare('INSERT INTO memory_item_experiences (exp_id, memory_id, correction_kind) VALUES (?, ?, ?)');
    if (!targetItem && original.id !== exp.id) associate.run(original.id, memoryId, null);
    if (proposal.action !== 'govern') associate.run(exp.id, memoryId, proposal.correctionKind ?? null);

    statesByView.clear();
    turnsByBranch.clear();
    if (policy?.removeFromCore) {
      setStatus.run('archived_history', version, memoryId);
      return {};
    }
    refresh();
    const current = memoryForExperience(db, original.id)!;
    const required = policy?.pin === true || policy?.requestCore === true || policy?.importanceTier === 'pinned';
    if (proposal.action === 'govern' && !required) return {};
    // A terminal state update is historical evidence for its existing matter.
    if (targetItem && (proposal.action === 'cancel' || proposal.action === 'fulfill' ||
      (proposal.action === 'correct' && proposal.correctionKind === 'never_agreed')) && !required) return {};
    return compete(current, required);
  }

  return { apply, configure, refresh };
}
