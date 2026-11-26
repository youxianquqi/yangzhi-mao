import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../persistence/atomic-json.ts';
import type {
  EffectiveExperienceState,
  Experience,
  RecallEmotionBucket,
  SubjectRole,
  VerifiedProposal,
} from './types.ts';

const MAX_EMOTIONS_PER_BUCKET = 5;
const EMOTION_TURN_TAU = 16;
const EMOTION_WALL_DAYS_TAU = 7;
const MS_PER_DAY = 86_400_000;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Persists validated proposal emotion buckets bound to the created experience.
 */
export function insertProposalEmotions(
  db: DatabaseSync,
  branchId: string,
  exp: Experience,
  proposal: VerifiedProposal,
  txVersion: number,
): void {
  if (!proposal.emotions?.length) return;
  const stmt = db.prepare(
    'INSERT INTO emotions ' +
      '(id, branch_id, subject, category, source_exp_id, intensity, confidence, occurred_at, wall_clock_ms, created_version) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  for (const emotion of proposal.emotions) {
    const emotionId = `emo:${sha256Hex(`${branchId}\0${exp.id}\0${emotion.category}`)}`;
    stmt.run(
      emotionId,
      branchId,
      exp.subject,
      emotion.category,
      exp.id,
      emotion.intensity,
      emotion.confidence,
      exp.occurredAt,
      exp.realTimeMs,
      txVersion,
    );
  }
}

interface EmotionRow {
  subject: SubjectRole;
  category: string;
  sourceExpId: string;
  intensity: number;
  confidence: number;
  occurredAt: number;
  wallClockMs: number;
  createdVersion: number;
}

/**
 * Aggregates visible, proof-verified, non-invalidated emotion records per (subject, category) bucket.
 */
export function loadVisibleEmotionSummary(
  db: DatabaseSync,
  branchIds: readonly string[],
  visibleIds: ReadonlySet<string>,
  proofs: ReadonlyMap<string, readonly string[]>,
  states: ReadonlyMap<string, EffectiveExperienceState>,
  referenceTurn: number,
  nowMs: number,
): RecallEmotionBucket[] {
  if (branchIds.length === 0 || visibleIds.size === 0) return [];
  const placeholders = branchIds.map(() => '?').join(', ');
  const rows = db
    .prepare(
      'SELECT em.subject, em.category, em.source_exp_id, em.intensity, em.confidence, ' +
        'em.occurred_at, em.wall_clock_ms, em.created_version ' +
        'FROM emotions em ' +
        'JOIN experiences e ON e.id = em.source_exp_id ' +
        `WHERE em.branch_id IN (${placeholders}) AND e.invalidated = 0`,
    )
    .all(...branchIds);

  const buckets = new Map<string, EmotionRow[]>();
  for (const row of rows) {
    const sourceExpId = String(row.source_exp_id);
    if (!visibleIds.has(sourceExpId) || !proofs.has(sourceExpId)) continue;
    const state = states.get(sourceExpId);
    if (
      !state ||
      state.status === 'unknown' ||
      state.status === 'conflict' ||
      state.status === 'corrected' ||
      state.status === 'superseded'
    ) {
      continue;
    }

    const entry: EmotionRow = {
      subject: String(row.subject) as SubjectRole,
      category: String(row.category),
      sourceExpId,
      intensity: Number(row.intensity),
      confidence: Number(row.confidence),
      occurredAt: Number(row.occurred_at),
      wallClockMs: Number(row.wall_clock_ms),
      createdVersion: Number(row.created_version),
    };
    const key = `${entry.subject}\0${entry.category}`;
    const list = buckets.get(key);
    if (list) list.push(entry);
    else buckets.set(key, [entry]);
  }

  const summary: RecallEmotionBucket[] = [];
  for (const entries of buckets.values()) {
    entries.sort((a, b) =>
      b.occurredAt - a.occurredAt ||
      b.wallClockMs - a.wallClockMs ||
      b.createdVersion - a.createdVersion ||
      a.sourceExpId.localeCompare(b.sourceExpId),
    );
    const recentEntries = entries.slice(0, MAX_EMOTIONS_PER_BUCKET);
    let weightSum = 0;
    let weightedIntensity = 0;
    let weightedConfidence = 0;
    let maxDecay = 0;

    for (const entry of recentEntries) {
      const turnDelta = Math.max(0, referenceTurn - entry.occurredAt);
      const daysElapsed = Math.max(0, nowMs - entry.wallClockMs) / MS_PER_DAY;
      const decay = Math.exp(-turnDelta / EMOTION_TURN_TAU) * Math.exp(-daysElapsed / EMOTION_WALL_DAYS_TAU);
      maxDecay = Math.max(maxDecay, decay);
      weightSum += decay;
      weightedIntensity += entry.intensity * decay;
      weightedConfidence += entry.confidence * decay;
    }

    const latest = recentEntries[0];
    const avgIntensity = weightSum > 0 ? weightedIntensity / weightSum : latest.intensity;
    const avgConfidence = weightSum > 0 ? weightedConfidence / weightSum : latest.confidence;

    summary.push({
      subject: latest.subject,
      category: latest.category,
      intensity: clampUnit(avgIntensity * maxDecay),
      confidence: clampUnit(avgConfidence),
      sourceExpId: latest.sourceExpId,
      occurredAt: latest.occurredAt,
      sampleCount: recentEntries.length,
    });
  }

  summary.sort((a, b) =>
    a.subject.localeCompare(b.subject) ||
    b.intensity - a.intensity ||
    a.category.localeCompare(b.category),
  );
  return summary;
}
