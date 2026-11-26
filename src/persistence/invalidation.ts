import type { DatabaseSync } from 'node:sqlite';
import type { InvalidationReason } from './types.ts';

export function collectHardProofCascadeInvalidations(
  db: DatabaseSync,
  initialInvalidated: ReadonlyMap<string, InvalidationReason>,
): Map<string, InvalidationReason> {
  const invalidated = new Map(initialInvalidated);
  const queue = Array.from(invalidated.keys());
  if (queue.length === 0) return invalidated;

  const dependents = db.prepare(
    'SELECT DISTINCT e.from_exp_id FROM experience_edges e ' +
      'JOIN experiences child ON child.id = e.from_exp_id ' +
      "WHERE e.to_exp_id = ? AND e.edge_class = 'hard_proof' AND child.invalidated = 0",
  );
  const proofs = db.prepare(
    'SELECT e.witness_group, e.to_exp_id, parent.invalidated FROM experience_edges e ' +
      'JOIN experiences parent ON parent.id = e.to_exp_id ' +
      "WHERE e.from_exp_id = ? AND e.edge_class = 'hard_proof'",
  );

  for (let index = 0; index < queue.length; index++) {
    const parentId = queue[index];
    const reason = invalidated.get(parentId)!;
    for (const row of dependents.all(parentId)) {
      const childId = String(row.from_exp_id);
      if (invalidated.has(childId)) continue;

      const witnessGroups = new Map<number, boolean>();
      for (const proof of proofs.all(childId)) {
        const group = Number(proof.witness_group);
        const stillIntact = witnessGroups.get(group) ?? true;
        const parentActive = Number(proof.invalidated) === 0 && !invalidated.has(String(proof.to_exp_id));
        witnessGroups.set(group, stillIntact && parentActive);
      }
      if ([...witnessGroups.values()].some(Boolean)) continue;
      invalidated.set(childId, reason);
      queue.push(childId);
    }
  }
  return invalidated;
}

export function applyExperienceInvalidations(
  db: DatabaseSync,
  evidenceVersion: number,
  invalidated: ReadonlyMap<string, InvalidationReason>,
): string[] {
  if (invalidated.size === 0) return [];

  const getExperience = db.prepare('SELECT branch_id FROM experiences WHERE id = ? AND invalidated = 0');
  const invalidateExperience = db.prepare(
    'UPDATE experiences SET invalidated = 1, invalidated_version = ?, invalidated_reason = ? WHERE id = ?',
  );
  const getCards = db.prepare('SELECT DISTINCT branch_id FROM user_card_facts WHERE source_exp_id = ? AND invalidated = 0');
  const invalidateCards = db.prepare('UPDATE user_card_facts SET invalidated = 1 WHERE source_exp_id = ?');
  const clearRetentionProtection = db.prepare(
    'UPDATE retention_state SET protected = 0, protection_reason = NULL, activation = 0.0, updated_version = ? WHERE exp_id = ?',
  );
  const deleteFts = db.prepare("DELETE FROM chat_search_fts WHERE branch_id = ? AND doc_kind = 'experience' AND doc_id = ?");
  const deleteBigram = db.prepare("DELETE FROM search_bigrams WHERE branch_id = ? AND doc_kind = 'experience' AND doc_id = ?");

  const scopeKeys = new Set<string>();
  const experienceIds: string[] = [];
  for (const [id, reason] of invalidated) {
    const experience = getExperience.get(id);
    if (!experience) continue;
    const branchId = String(experience.branch_id);
    invalidateExperience.run(evidenceVersion, reason, id);
    for (const card of getCards.all(id)) scopeKeys.add(`card:${String(card.branch_id)}`);
    invalidateCards.run(id);
    clearRetentionProtection.run(evidenceVersion, id);
    deleteFts.run(branchId, `exp:${id}`);
    deleteBigram.run(branchId, id);
    scopeKeys.add(`branch:${branchId}`);
    scopeKeys.add(`exp:${id}`);
    experienceIds.push(id);
  }

  const bumpScope = db.prepare(
    'INSERT INTO scope_versions (scope_key, version, updated_version) VALUES (?, 1, ?) ' +
      'ON CONFLICT(scope_key) DO UPDATE SET version = scope_versions.version + 1, updated_version = excluded.updated_version ' +
      'WHERE scope_versions.updated_version <> excluded.updated_version',
  );
  for (const scopeKey of scopeKeys) bumpScope.run(scopeKey, evidenceVersion);
  return experienceIds;
}
