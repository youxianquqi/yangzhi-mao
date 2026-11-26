import type { DatabaseSync } from 'node:sqlite';
import { persistenceError, type PersistenceFacade } from '../persistence/types.ts';
import type { RecordTokenCalibrationInput, TokenCalibrationRecord } from './types.ts';

const MIN_CALIBRATION_FACTOR = 0.11;
const MAX_CALIBRATION_FACTOR = 9.99;
const MIN_EMA_ALPHA = 0.1;

function clampCalibrationFactor(raw: number): number {
  return Math.min(MAX_CALIBRATION_FACTOR, Math.max(MIN_CALIBRATION_FACTOR, raw));
}

/**
 * Reads the persisted token calibration multiplier for (provider, model), defaulting to 1.0.
 */
export function readTokenCalibrationFactor(
  db: DatabaseSync,
  provider?: string,
  model?: string,
): number {
  const cleanProvider = provider?.trim();
  const cleanModel = model?.trim();
  if (!cleanProvider || !cleanModel) return 1.0;

  const row = db
    .prepare('SELECT factor FROM token_calibration WHERE provider = ? AND model = ?')
    .get(cleanProvider, cleanModel);
  if (!row) return 1.0;
  const factor = Number(row.factor);
  return Number.isFinite(factor) && factor > 0.1 && factor < 10.0 ? factor : 1.0;
}

/**
 * Smoothly updates (provider, model) token calibration factor inside a SQLite write transaction.
 */
export async function recordTokenCalibrationTx(
  facade: PersistenceFacade,
  input: RecordTokenCalibrationInput,
): Promise<TokenCalibrationRecord> {
  const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (
    !provider ||
    provider.length > 64 ||
    !model ||
    model.length > 128 ||
    typeof input.estimatedTokens !== 'number' ||
    !Number.isFinite(input.estimatedTokens) ||
    input.estimatedTokens <= 0 ||
    typeof input.actualTokens !== 'number' ||
    !Number.isFinite(input.actualTokens) ||
    input.actualTokens <= 0
  ) {
    throw persistenceError(
      'INVALID_INPUT',
      'recordTokenCalibration requires non-empty provider/model and positive finite estimatedTokens/actualTokens.',
    );
  }

  const observedFactor = clampCalibrationFactor(input.actualTokens / input.estimatedTokens);
  const nowIso = input.now ?? new Date().toISOString();

  const res = await facade.memory.commitLedgerTx(
    (tx) => {
      const existing = tx.db
        .prepare('SELECT factor, sample_count FROM token_calibration WHERE provider = ? AND model = ?')
        .get(provider, model);

      const prevCount = existing ? Number(existing.sample_count) : 0;
      const prevFactor = existing ? Number(existing.factor) : 1.0;
      const nextCount = prevCount + 1;
      const nextFactor = prevCount === 0
        ? observedFactor
        : clampCalibrationFactor(
            prevFactor * (1 - Math.max(MIN_EMA_ALPHA, 1 / nextCount)) +
              observedFactor * Math.max(MIN_EMA_ALPHA, 1 / nextCount),
          );

      tx.db
        .prepare(
          'INSERT INTO token_calibration (provider, model, factor, sample_count, updated_at) ' +
            'VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT(provider, model) DO UPDATE SET ' +
            'factor = excluded.factor, sample_count = excluded.sample_count, updated_at = excluded.updated_at',
        )
        .run(provider, model, nextFactor, nextCount, nowIso);

      return {
        provider,
        model,
        factor: nextFactor,
        sampleCount: nextCount,
        updatedAt: nowIso,
      } satisfies TokenCalibrationRecord;
    },
    {
      source: 'system:calibration',
      branchId: null,
      opKind: 'maintenance',
      createdAt: nowIso,
    },
  );

  return res.value;
}
