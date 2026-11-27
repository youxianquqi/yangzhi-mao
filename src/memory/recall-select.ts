import type { DatabaseSync } from 'node:sqlite';
import { findRecallSubstringCandidates } from '../persistence/recall-substring-index.ts';
import { extractQuerySearchTerms } from '../persistence/search-tokens.ts';
import type { StoredMessage } from '../persistence/types.ts';
import { isCoreMemory, loadMemoryItemsForBranches, loadMemoryItemsForExperiences } from './core-capacity.ts';
import { loadVisibleEmotionSummary } from './emotions.ts';
import { loadVisibleUserCardFacts, mapBranchRow, mapEdgeRow, mapExperienceRow } from './ledger-ops.ts';
import {
  DATA_BOUNDARY_HEADER,
  estimateTokens,
  formatEmotionStrength,
  renderCardFactLine,
  renderEvidenceLine,
  renderMessageLine,
  renderRecallContext,
} from './recall-render.ts';
import { computeEffectiveActivation, loadRetentionStatesForExperiences, loadVisibleRetentionStates } from './retention.ts';
import type {
  AssembledRoleCore,
  BranchLineageLimit,
  EffectiveExperienceState,
  Experience,
  ExperienceEdge,
  RecallChatHit,
  RecallEmotionBucket,
  RecallEvidenceItem,
  RecallMatchOrigin,
  RecallUserCardFact,
  SubjectRole,
  SufficiencyState,
} from './types.ts';
import {
  buildBranchLineageLimits,
  filterVisibleExperiences,
  projectVisibleExperienceStates,
} from './verify.ts';

/**
 * Default L1 hot-cache item cap for opening snapshots when the caller omits maxCandidates.
 * L0 mandatory items (name, boundary, active commitments) are always admitted before L1;
 * remaining core items beyond L1 are surfaced via the compact L2 topic directory.
 */
export const DEFAULT_SNAPSHOT_L1_ITEMS = 25;

function isFtsSyntaxError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const sqliteErr = error as Error & { errcode?: unknown };
  // Only fall back on SQLite query syntax errors (SQLITE_ERROR = 1);
  // database/I/O errors such as SQLITE_BUSY or SQLITE_CORRUPT must propagate.
  if (sqliteErr.errcode !== undefined && sqliteErr.errcode !== 1) {
    return false;
  }
  return /^(?:fts5:\s*(?:syntax|parse)\s+error|unterminated string|unknown special query|no such column)/i.test(
    error.message,
  );
}

interface SearchMatches {
  expHits: Map<string, { origins: Set<RecallMatchOrigin>; score: number }>;
  chatHits: Map<string, { branchId: string; mid: string; origins: Set<'fts' | 'bigram' | 'substring'>; score: number }>;
}

export type RecallTiming = (stage: 'ledgerRead' | 'projection' | 'exactSubstring' | 'selection' | 'render', ms: number) => void;

function runSnapshotSearch(
  db: DatabaseSync,
  lineageBranchIds: readonly string[],
  visibleExps: readonly Experience[],
  activeMessages: readonly StoredMessage[],
  rawQuery: string,
  activeBranchId: string,
  useSubstringIndex: boolean,
  timing?: RecallTiming,
): SearchMatches {
  const expHits = new Map<string, { origins: Set<RecallMatchOrigin>; score: number }>();
  const chatHits: SearchMatches['chatHits'] = new Map();

  const { trimmed, ftsPhrases, bigrams, substrings } = extractQuerySearchTerms(rawQuery);
  if (!trimmed) {
    return { expHits, chatHits };
  }

  const branchPlaceholders = lineageBranchIds.map(() => '?').join(', ');
  const visibleExpIds = new Set(visibleExps.map((e) => e.id));

  const recordExpHit = (expId: string, origin: RecallMatchOrigin, weight: number) => {
    if (!visibleExpIds.has(expId)) return;
    let entry = expHits.get(expId);
    if (!entry) {
      entry = { origins: new Set(), score: 0 };
      expHits.set(expId, entry);
    }
    if (!entry.origins.has(origin)) {
      entry.origins.add(origin);
      entry.score += weight;
    }
  };

  const recordChatHit = (
    branchId: string,
    mid: string,
    origin: 'fts' | 'bigram' | 'substring',
    weight: number,
  ) => {
    const key = JSON.stringify([branchId, mid]);
    let entry = chatHits.get(key);
    if (!entry) {
      entry = { branchId, mid, origins: new Set(), score: 0 };
      chatHits.set(key, entry);
    }
    if (!entry.origins.has(origin)) {
      entry.origins.add(origin);
      entry.score += weight;
    }
  };

  // 1. FTS5 trigram recall (>= 3-char runs)
  if (ftsPhrases.length > 0) {
    const ftsStmt = db.prepare(
      `SELECT branch_id, doc_id, doc_kind FROM chat_search_fts ` +
        `WHERE branch_id IN (${branchPlaceholders}) AND chat_search_fts MATCH ?`,
    );
    for (const phrase of ftsPhrases) {
      try {
        const ftsRows = ftsStmt.all(...lineageBranchIds, phrase);
        for (const row of ftsRows) {
          const docKind = String(row.doc_kind);
          const rawId = String(row.doc_id).replace(/^(?:chat|exp):/, '');
          if (docKind === 'experience') {
            recordExpHit(rawId, 'fts', 3);
          } else if (docKind === 'chat') {
            recordChatHit(String(row.branch_id), rawId, 'fts', 3);
          }
        }
      } catch (error) {
        if (!isFtsSyntaxError(error)) {
          throw error;
        }
        useSubstringIndex = false;
      }
    }
  }

  // 2. Bigram recall (covering 1-2 character Chinese names & short tokens)
  if (bigrams.length > 0) {
    const gramPlaceholders = bigrams.map(() => '?').join(', ');
    const bigramRows = db
      .prepare(
        `SELECT branch_id, doc_kind, doc_id, count(DISTINCT gram) AS hits FROM search_bigrams ` +
          `WHERE branch_id IN (${branchPlaceholders}) AND gram IN (${gramPlaceholders}) ` +
          `GROUP BY branch_id, doc_kind, doc_id`,
      )
      .all(...lineageBranchIds, ...bigrams);

    for (const row of bigramRows) {
      const docKind = String(row.doc_kind);
      const rawId = String(row.doc_id);
      const hits = Number(row.hits);
      const weight = 1 + hits * 0.5;
      if (docKind === 'experience') {
        recordExpHit(rawId, 'bigram', weight);
      } else if (docKind === 'chat') {
        recordChatHit(String(row.branch_id), rawId, 'bigram', weight);
      }
    }
  }

  // 3. Verify exact substrings on a complete candidate superset. Keep ledger
  // iteration order because score ties and insertion order reach the renderer.
  const substringStart = timing && performance.now();
  let substringCandidates: Set<string> | undefined;
  if (useSubstringIndex) {
    try {
      substringCandidates = findRecallSubstringCandidates(db, lineageBranchIds, substrings);
    } catch (error) {
      if (!isFtsSyntaxError(error)) throw error;
    }
  }
  const foldedQuery = trimmed.toLowerCase();
  for (const exp of visibleExps) {
    if (substringCandidates && !substringCandidates.has(exp.id)) continue;
    const foldedQuote = exp.quote.normalize('NFKC').toLowerCase();
    const foldedTopic = exp.topic ? exp.topic.normalize('NFKC').toLowerCase() : '';
    let matchedCount = 0;
    for (const sub of substrings) {
      if (foldedQuote.includes(sub) || foldedTopic.includes(sub)) {
        matchedCount++;
      }
    }
    if (matchedCount > 0) {
      const exactBonus = foldedQuote.includes(foldedQuery) ? 4 : matchedCount;
      recordExpHit(exp.id, 'substring', exactBonus);
    }
  }

  for (const msg of activeMessages) {
    const foldedText = msg.text.normalize('NFKC').toLowerCase();
    let matchedCount = 0;
    for (const sub of substrings) {
      if (foldedText.includes(sub)) {
        matchedCount++;
      }
    }
    if (matchedCount > 0) {
      const exactBonus = foldedText.includes(foldedQuery) ? 4 : matchedCount;
      recordChatHit(activeBranchId, msg.mid, 'substring', exactBonus);
    }
  }

  if (substringStart !== undefined) timing?.('exactSubstring', performance.now() - substringStart);
  return { expHits, chatHits };
}

function collectClosureIds(
  seedId: string,
  proofs: ReadonlyMap<string, readonly string[]>,
  effects: ReadonlyMap<string, readonly string[]>,
  states: ReadonlyMap<string, EffectiveExperienceState>,
): string[] | null {
  const closure = new Set([seedId]);
  const queue = [seedId];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    const proof = proofs.get(id);
    const state = states.get(id);
    if (!proof || !state || state.status === 'unknown' || state.status === 'conflict') return null;
    for (const needed of [...proof, ...state.sourceExpIds, ...(effects.get(id) ?? [])]) {
      if (closure.has(needed)) continue;
      closure.add(needed);
      queue.push(needed);
    }
  }
  return queue;
}

function chargeQuote(
  coverage: Map<string, string[]>,
  identity: string,
  quote: string,
  countTokens: (text: string) => number = estimateTokens,
): number {
  const prior = coverage.get(identity) ?? [];
  if (prior.some((text) => text.includes(quote))) return 0;
  const retained = prior.filter((text) => !quote.includes(text));
  coverage.set(identity, [...retained, quote]);
  const replacedCost = prior.reduce((total, text) => total + (quote.includes(text) ? countTokens(text) : 0), 0);
  return Math.max(0, countTokens(quote) - replacedCost);
}

function chatQuoteIdentity(branchId: string, generation: number, mid: string): string {
  return JSON.stringify([branchId, generation, mid]);
}

export interface VisibleLedgerState {
  lineageLimits: Map<string, BranchLineageLimit>;
  lineageBranchIds: string[];
  visibleExps: Experience[];
  visibleMap: Map<string, Experience>;
  visibleIds: Set<string>;
  visibleEdges: ExperienceEdge[];
  proofs: Map<string, readonly string[]>;
  stateMap: Map<string, EffectiveExperienceState>;
  embargoedAnchors: Set<string>;
  maxVisibleTurn?: number;
}

const EXPERIENCE_COLUMNS = `id, branch_id, origin_kind, source_actor, subject, event_type, quote, topic, target_status,
  host_generation, host_mid, host_position, occurred_at, known_at_user, known_at_cat, real_time_ms,
  auth_epoch, long_term_scope, created_version, invalidated, invalidated_version, invalidated_reason`;

function activeExperienceCondition(known: 'known_at_user' | 'known_at_cat'): string {
  return `invalidated = 0 AND ${known} IS NOT NULL AND ${known} >= occurred_at
    AND (host_mid IS NULL OR EXISTS (SELECT 1 FROM chat_message_index m
      JOIN index_sync_watermark w ON w.branch_id = m.branch_id AND w.indexed_generation = m.generation
      WHERE m.branch_id = experiences.branch_id AND m.generation = experiences.host_generation
        AND m.mid = experiences.host_mid AND w.status = 'clean'))`;
}

function projectLedger(
  lineageLimits: Map<string, BranchLineageLimit>,
  visibleExps: Experience[],
  lineageEdges: ExperienceEdge[],
): VisibleLedgerState {
  const visibleMap = new Map(visibleExps.map((exp) => [exp.id, exp]));
  const visibleIds = new Set(visibleMap.keys());
  const visibleEdges = lineageEdges.filter((edge) => visibleIds.has(edge.fromExpId));
  const { proofs, states: stateMap } = projectVisibleExperienceStates(visibleExps, visibleEdges);
  const embargoedAnchors = new Set(
    lineageEdges
      .filter(
        (edge) =>
          edge.edgeClass === 'hard_proof' &&
          edge.relationKind === 'provenance' &&
          !proofs.has(edge.fromExpId) &&
          visibleIds.has(edge.toExpId) &&
          ['user_utterance', 'assistant_utterance'].includes(visibleMap.get(edge.toExpId)!.eventType),
      )
      .map((edge) => edge.toExpId),
  );
  return {
    lineageLimits, lineageBranchIds: [...lineageLimits.keys()], visibleExps, visibleMap, visibleIds,
    visibleEdges, proofs, stateMap, embargoedAnchors,
  };
}

const MAX_SNAPSHOT_CLOSURE = 4096;

/** A bounded read-only page of the opening graph. Undefined means use the full ledger. */
export function loadSnapshotLedgerPage(
  db: DatabaseSync,
  branchId: string,
  headGeneration: number,
  subject: SubjectRole,
  viewpointCutoff: number = Number.MAX_SAFE_INTEGER,
  timing?: RecallTiming,
): VisibleLedgerState | null | undefined {
  const readStart = timing && performance.now();
  const branches = db.prepare(`
    WITH RECURSIVE ancestors(id) AS (
      VALUES (?) UNION SELECT b.parent_branch_id FROM ancestors a JOIN branches b ON b.branch_id = a.id
      WHERE b.parent_branch_id IS NOT NULL
    )
    SELECT b.* FROM ancestors a JOIN branches b ON b.branch_id = a.id
  `).all(branchId).map(mapBranchRow);
  const limits = buildBranchLineageLimits(branches, branchId, viewpointCutoff);
  if (limits.size === 0) return null;
  // One parameter set serves both the closure and its visibility predicates.
  const known = subject === 'user' ? 'known_at_user' : 'known_at_cat';
  const scope = [...limits.values()].flatMap((l) => [l.branchId, l.from, l.to]);
  const rows = db.prepare(`
    WITH RECURSIVE
      scope(branch_id, lo, hi) AS (VALUES ${[...limits].map(() => '(?, ?, ?)').join(', ')}),
      visible AS NOT MATERIALIZED (
        SELECT experiences.* FROM experiences
        JOIN scope s ON s.branch_id = experiences.branch_id
        LEFT JOIN index_sync_watermark g ON g.branch_id = s.branch_id AND g.status = 'clean'
        WHERE ${activeExperienceCondition(known)}
          AND occurred_at BETWEEN s.lo AND s.hi AND ${known} <= s.hi
          AND (long_term_scope <> 'branch' OR host_generation IS NULL OR
            coalesce(CASE WHEN s.branch_id = ? THEN ? ELSE g.indexed_generation END, host_generation) = host_generation)
      ),
      seeds(id) AS (
        SELECT v.id FROM memory_items i
        CROSS JOIN memory_item_experiences m ON m.memory_id = i.memory_id
        CROSS JOIN visible v ON v.id = m.exp_id
        WHERE i.user_id = 'local' AND i.core_status IN ('core', 'protected_core') AND i.suppress_in_snapshot = 0
        UNION
        SELECT v.id FROM scope s CROSS JOIN user_card_facts f ON f.branch_id = s.branch_id
        CROSS JOIN visible v ON v.id = f.source_exp_id
        WHERE f.invalidated = 0 AND f.occurred_at BETWEEN s.lo AND s.hi
      ),
      needed(id) AS (
        SELECT id FROM seeds
        UNION
        SELECT v.id FROM needed n
        CROSS JOIN experience_edges e ON e.from_exp_id = n.id AND e.edge_class IN ('hard_proof', 'effect')
        CROSS JOIN visible v ON v.id = e.to_exp_id
        UNION
        SELECT v.id FROM needed n
        CROSS JOIN experience_edges e ON e.to_exp_id = n.id AND
          (e.edge_class = 'effect' OR (e.edge_class = 'hard_proof' AND e.relation_kind = 'provenance'))
        CROSS JOIN visible v ON v.id = e.from_exp_id
        LIMIT ${MAX_SNAPSHOT_CLOSURE + 1}
      )
    SELECT experiences.* FROM needed n CROSS JOIN experiences ON experiences.id = n.id
  `).all(...scope, branchId, headGeneration);
  if (rows.length > MAX_SNAPSHOT_CLOSURE) return undefined;
  const visibleExps = rows.map(mapExperienceRow);
  const ids = new Set(visibleExps.map((exp) => exp.id));
  const edgeRows = db.prepare(`
    SELECT e.*, 0 AS duplicate FROM json_each(?) n CROSS JOIN experience_edges e ON e.from_exp_id = n.value
    WHERE e.edge_class IN ('hard_proof', 'effect')
    UNION ALL
    SELECT e.*, 1 AS duplicate FROM json_each(?) n
    CROSS JOIN experience_edges e ON e.to_exp_id = n.value AND e.edge_class = 'hard_proof' AND e.relation_kind = 'provenance'
    CROSS JOIN experiences src ON src.id = e.from_exp_id
    WHERE src.invalidated = 0 AND src.branch_id IN (${[...limits].map(() => '?').join(', ')})
  `).all(
    JSON.stringify([...ids]),
    JSON.stringify(visibleExps.filter((exp) => exp.eventType === 'user_utterance' || exp.eventType === 'assistant_utterance')
      .map((exp) => exp.id)),
    ...limits.keys(),
  );
  const hardSources = new Set<string>();
  const effectSources = new Set<string>();
  const effectTargets = new Set<string>();
  const edges: ExperienceEdge[] = [];
  for (const row of edgeRows) {
    const edge = mapEdgeRow(row);
    const sourceVisible = ids.has(edge.fromExpId);
    // Reverse provenance is appended only for invisible sources; visible ones are already in the first arm.
    if (sourceVisible && row.duplicate === 1) continue;
    if (sourceVisible) {
      // The v1 projection exposes witness/source list order, inherited from SQL iteration.
      // Chains are order-independent; defer joins/alternate witnesses to the unmodified baseline.
      const sources = edge.edgeClass === 'hard_proof' ? hardSources : effectSources;
      if (sources.has(edge.fromExpId)) return undefined;
      sources.add(edge.fromExpId);
      if (edge.edgeClass === 'effect' && ids.has(edge.toExpId)) {
        if (effectTargets.has(edge.toExpId)) return undefined;
        effectTargets.add(edge.toExpId);
      }
    }
    edges.push(edge);
  }

  // Archived/background rows can set the public viewpoint and drive emotion decay even when
  // they have no edge into the core page. Seek the last visible row in each lineage interval.
  const lastVisible = db.prepare(`
    SELECT occurred_at FROM experiences WHERE branch_id = ? AND occurred_at BETWEEN ? AND ?
      AND ${activeExperienceCondition(known)} AND ${known} <= ?
      AND (long_term_scope <> 'branch' OR host_generation IS NULL OR coalesce(?, host_generation) = host_generation)
    ORDER BY occurred_at DESC LIMIT 1
  `);
  const indexedGeneration = db.prepare("SELECT indexed_generation FROM index_sync_watermark WHERE branch_id = ? AND status = 'clean'");
  let maxVisibleTurn = 0;
  for (const l of limits.values()) {
    const gen = l.branchId === branchId ? headGeneration : indexedGeneration.get(l.branchId)?.indexed_generation;
    const row = lastVisible.get(l.branchId, l.from, l.to, l.to, gen ?? null);
    maxVisibleTurn = Math.max(maxVisibleTurn, Number(row?.occurred_at ?? 0));
  }
  if (readStart !== undefined) timing?.('ledgerRead', performance.now() - readStart);
  const graphStart = timing && performance.now();
  const page = projectLedger(limits, visibleExps, edges);
  if (graphStart !== undefined) timing?.('projection', performance.now() - graphStart);
  return { ...page, maxVisibleTurn };
}

export function loadVisibleLedgerState(
  db: DatabaseSync,
  branchId: string,
  headGeneration: number,
  subject: SubjectRole,
  viewpointCutoff: number = Number.MAX_SAFE_INTEGER,
  timing?: RecallTiming,
): VisibleLedgerState | null {
  const readStart = timing && performance.now();
  const branchRows = db
    .prepare(
      'SELECT branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at ' +
        'FROM branches',
    )
    .all();
  const branches = branchRows.map((row) => mapBranchRow(row as Record<string, unknown>));

  const lineageLimits = buildBranchLineageLimits(branches, branchId, viewpointCutoff);
  const lineageBranchIds = Array.from(lineageLimits.keys());
  if (lineageBranchIds.length === 0) {
    return null;
  }

  const placeholders = lineageBranchIds.map(() => '?').join(', ');
  const knownColumn = subject === 'user' ? 'known_at_user' : 'known_at_cat';
  const branchLimits = Array.from(lineageLimits.values());
  const branchVisibilityClauses = branchLimits
    .map(() => `(branch_id = ? AND occurred_at >= ? AND occurred_at <= ? AND ${knownColumn} <= ?)`)
    .join(' OR ');
  const branchVisibilityParams = branchLimits.flatMap((limit) => [
    limit.branchId,
    limit.from,
    limit.to,
    limit.to,
  ]);
  const expRows = db
    .prepare(
      `SELECT ${EXPERIENCE_COLUMNS} ` +
        `FROM experiences ` +
        `WHERE ${activeExperienceCondition(knownColumn)} ` +
        `AND (${branchVisibilityClauses})`,
    )
    .all(...branchVisibilityParams);
  const allExps = expRows.map((row) => mapExperienceRow(row as Record<string, unknown>));

  const activeGenerationByBranch = new Map<string, number>(
    db
      .prepare(
        `SELECT branch_id, indexed_generation FROM index_sync_watermark WHERE branch_id IN (${placeholders}) AND status = 'clean'`,
      )
      .all(...lineageBranchIds)
      .map((row) => [String(row.branch_id), Number(row.indexed_generation)]),
  );
  activeGenerationByBranch.set(branchId, headGeneration);
  const visibleExps = filterVisibleExperiences(allExps, lineageLimits, subject, activeGenerationByBranch);

  const edgeRows = db
    .prepare(
      `SELECT e.from_exp_id, e.to_exp_id, e.edge_class, e.relation_kind, e.witness_group, e.created_version ` +
        `FROM experience_edges e ` +
        `JOIN experiences src ON src.id = e.from_exp_id ` +
        `WHERE src.branch_id IN (${placeholders}) AND src.invalidated = 0`,
    )
    .all(...lineageBranchIds);
  if (readStart !== undefined) timing?.('ledgerRead', performance.now() - readStart);
  const graphStart = timing && performance.now();
  const state = projectLedger(lineageLimits, visibleExps, edgeRows.map(mapEdgeRow));
  if (graphStart !== undefined) timing?.('projection', performance.now() - graphStart);
  return state;
}

/**
 * Tracks rendered token budget incrementally in O(1) per added line, avoiding O(N^2)
 * full-document re-rendering while staying conservative relative to renderRecallContext.
 */
function createRenderBudgetTracker(
  tokenBudget: number,
  snapshot: boolean,
  countTokens: (text: string) => number,
) {
  const noteOverhead = snapshot
    ? countTokens('\n\n【记忆提示】当前快照缺少必备事项。')
    : Math.max(
        countTokens('\n\n【记忆检索提示】未查到相关过往记录，请勿编造。'),
        countTokens('\n\n【查史提示】仅对原文直接支持的细节作答，其余保留未知。'),
      );
  let usedTokens = countTokens(DATA_BOUNDARY_HEADER) + noteOverhead;
  const activeSections = new Set<string>();
  const newlineCost = countTokens('\n');

  const sectionOverhead = (title: string): number =>
    activeSections.has(title) ? newlineCost : countTokens(`\n\n【${title}】\n`);

  const tryAddLines = (title: string, lines: readonly string[], reserve = 0): boolean => {
    if (lines.length === 0) return true;
    let delta = sectionOverhead(title);
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) delta += newlineCost;
      delta += countTokens(lines[i]);
    }
    if (usedTokens + reserve + delta > tokenBudget) return false;
    usedTokens += delta;
    activeSections.add(title);
    return true;
  };

  const commitLines = (title: string, lines: readonly string[]): void => {
    if (lines.length === 0) return;
    let delta = sectionOverhead(title);
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) delta += newlineCost;
      delta += countTokens(lines[i]);
    }
    usedTokens += delta;
    activeSections.add(title);
  };

  let emotionSectionTokens = 0;
  const emotionBuckets: RecallEmotionBucket[] = [];
  const tryAddEmotion = (bucket: RecallEmotionBucket, reserve = 0): boolean => {
    const nextBuckets = [...emotionBuckets, bucket];
    const lines: string[] = [];
    for (const [subject, label] of [
      ['user', '用户'],
      ['cat', '角色'],
    ] as const) {
      const group = nextBuckets.filter((item) => item.subject === subject);
      if (group.length === 0) continue;
      const summary = group
        .map((item) => `${item.category}（${formatEmotionStrength(item.intensity)}）`)
        .join('、');
      lines.push(`- ${label}：${summary}`);
    }
    const nextTokens = countTokens(`\n\n【近期情绪余温】\n${lines.join('\n')}`);
    const delta = nextTokens - emotionSectionTokens;
    if (usedTokens + reserve + delta > tokenBudget) return false;
    usedTokens += delta;
    emotionSectionTokens = nextTokens;
    emotionBuckets.push(bucket);
    return true;
  };

  return {
    tryAddLines,
    commitLines,
    tryAddEmotion,
    sectionTokens: () => usedTokens - noteOverhead,
  };
}

function buildEdgeMaps(visibleEdges: readonly ExperienceEdge[], visibleIds: ReadonlySet<string>) {
  const effects = new Map<string, string[]>();
  const sourceAnchorById = new Map<string, string>();
  for (const edge of visibleEdges) {
    if (edge.edgeClass === 'effect') {
      const targets = effects.get(edge.fromExpId) ?? [];
      targets.push(edge.toExpId);
      effects.set(edge.fromExpId, targets);
    }
    if (
      edge.edgeClass === 'hard_proof' &&
      edge.relationKind === 'provenance' &&
      edge.witnessGroup === 0 &&
      visibleIds.has(edge.toExpId)
    ) {
      sourceAnchorById.set(edge.fromExpId, edge.toExpId);
    }
  }
  return { effects, sourceAnchorById };
}

export interface RequiredSnapshotMemory {
  memoryId: string;
  expId: string;
  requiresNameFact: boolean;
}

export function computeMissingRequiredMemoryIds(
  required: readonly RequiredSnapshotMemory[],
  evidence: readonly RecallEvidenceItem[],
  userCardFacts: readonly RecallUserCardFact[],
): string[] {
  if (required.length === 0) return [];
  const deliveredExpIds = new Set(evidence.map((item) => item.experience.id));
  const deliveredNameExpIds = new Set(
    userCardFacts.filter((f) => f.factKey === 'name').map((f) => f.sourceExpId),
  );
  const missing = new Set<string>();
  for (const req of required) {
    if (!deliveredExpIds.has(req.expId) || (req.requiresNameFact && !deliveredNameExpIds.has(req.expId))) {
      missing.add(req.memoryId);
    }
  }
  return [...missing];
}

export interface RecallSelectionResult {
  viewpoint: number;
  recentMessages: StoredMessage[];
  evidence: RecallEvidenceItem[];
  chatHits: RecallChatHit[];
  userCardFacts: RecallUserCardFact[];
  emotionSummary: RecallEmotionBucket[];
  l2Topics: string[];
  effectiveStates: Record<string, EffectiveExperienceState>;
  requiredMemories: RequiredSnapshotMemory[];
  missingRequiredMemoryIds: string[];
  sufficiency: SufficiencyState;
}

export interface SelectRecallParams {
  db: DatabaseSync;
  branchId: string;
  headGeneration: number;
  viewpoint?: number;
  rawQuery: string;
  tokenBudget: number;
  recentLimit: number;
  maxCandidates: number;
  explicitMaxCandidates?: number;
  roleCore: AssembledRoleCore;
  roleCoreTruncated: boolean;
  activeMessages: readonly StoredMessage[];
  visibleState: VisibleLedgerState;
  countTokens: (text: string) => number;
  useLocalHistory?: boolean;
  timing?: RecallTiming;
}

/**
 * Multi-level opening/daily snapshot selection (L0 -> L1 -> L2):
 * - Tier 1 (L0): user name/addressing, roleCore floor, hard boundaries.
 * - Tier 2 (L0): active commitments, pinned/protected core items.
 * - Tier 3 (L1): high-priority core background up to L1 cap (default 25 items unless maxCandidates is set).
 * - Tier 4 (L2/Elastic): recent emotions & compact L2 topic directory for deferred core items.
 */
export function selectSnapshotRecall(params: SelectRecallParams): RecallSelectionResult {
  const {
    db,
    viewpoint,
    tokenBudget,
    maxCandidates,
    explicitMaxCandidates,
    roleCore,
    roleCoreTruncated,
    visibleState,
    countTokens,
  } = params;
  const { lineageLimits, lineageBranchIds, visibleExps, visibleMap, visibleIds, visibleEdges, proofs, stateMap, embargoedAnchors } =
    visibleState;
  const memories = visibleState.maxVisibleTurn === undefined
    ? loadMemoryItemsForBranches(db, lineageBranchIds)
    : loadMemoryItemsForExperiences(db, visibleIds);
  const isSnapshotItem = (id: string): boolean => {
    const item = memories.get(id);
    return item !== undefined && isCoreMemory(item.coreStatus) && !item.suppressInSnapshot;
  };
  const { effects, sourceAnchorById } = buildEdgeMaps(visibleEdges, visibleIds);
  const evidenceIdentity = (exp: Experience): string =>
    exp.hostMid !== null && exp.hostGeneration !== null
      ? chatQuoteIdentity(exp.branchId, exp.hostGeneration, exp.hostMid)
      : (sourceAnchorById.get(exp.id) ?? exp.id);

  const matchedCardFacts = loadVisibleUserCardFacts(db, lineageLimits, stateMap).filter((fact) =>
    isSnapshotItem(fact.sourceExpId),
  );
  const nameFactsByExp = new Map<string, RecallUserCardFact[]>();
  for (const fact of matchedCardFacts) {
    if (fact.factKey !== 'name') continue;
    const list = nameFactsByExp.get(fact.sourceExpId) ?? [];
    list.push(fact);
    nameFactsByExp.set(fact.sourceExpId, list);
  }

  // Tier priority rank: name (4) > boundary (3) > active commitment (2) > pinned/protected (1) > normal/L1 (0)
  const snapshotTierRank = (exp: Experience): number => {
    if (nameFactsByExp.has(exp.id)) return 4;
    const mem = memories.get(exp.id);
    if (mem?.importanceTier === 'boundary') return 3;
    if (exp.eventType === 'commitment') return 2;
    if (mem?.pinned || mem?.coreStatus === 'protected_core') return 1;
    return 0;
  };
  const isMandatorySeed = (exp: Experience): boolean => snapshotTierRank(exp) >= 2;

  const snapshotSeeds = visibleExps
    .filter(
      (exp) =>
        isSnapshotItem(exp.id) &&
        stateMap.get(exp.id)?.status === 'active' &&
        memories.get(exp.id)?.correctionKind !== 'never_agreed',
    )
    .sort(
      (a, b) =>
        snapshotTierRank(b) - snapshotTierRank(a) ||
        memories.get(b.id)!.snapshotPriority - memories.get(a.id)!.snapshotPriority ||
        b.occurredAt - a.occurredAt ||
        b.createdVersion - a.createdVersion ||
        a.id.localeCompare(b.id),
    );

  const emptyRoleCore: AssembledRoleCore = { ...roleCore, renderedText: '', estimatedTokens: 0 };
  const roleCoreReserve = roleCore.renderedText.trim()
    ? countTokens(`\n\n【角色设定】\n${roleCore.renderedText.trim()}`)
    : 0;
  const budget = createRenderBudgetTracker(tokenBudget, true, countTokens);
  let quoteCoverage = new Map<string, string[]>();
  const selectedEvidence: RecallEvidenceItem[] = [];
  const selectedIds = new Set<string>();
  const cardFacts: RecallUserCardFact[] = [];
  const addedFactIds = new Set<string>();
  const emotionSummary: RecallEmotionBucket[] = [];
  const deferredForL2: Experience[] = [];
  let droppedOptional = false;
  let hasMissingMandatory = false;
  let expandedCoreCount = 0;

  // Exact full-render verification used as a precision check under real sufficiency status
  // near tight token boundaries (including insufficient note overhead when mandatory items are missing).
  const fitsExact = (
    evidence: RecallEvidenceItem[],
    facts: RecallUserCardFact[],
    emotions: RecallEmotionBucket[] = emotionSummary,
    l2Topics: string[] = [],
    role: AssembledRoleCore = emptyRoleCore,
  ): boolean => {
    const sufficientData = evidence.length > 0 || facts.length > 0;
    const sufficiency: SufficiencyState =
      hasMissingMandatory || !sufficientData
        ? 'insufficient'
        : droppedOptional || roleCoreTruncated
          ? 'sufficient_approx'
          : 'sufficient_exact';
    const rendered = renderRecallContext({
      status: 'verified',
      snapshot: true,
      roleCore: role,
      evidence,
      recentMessages: [] as StoredMessage[],
      chatHits: [] as RecallChatHit[],
      userCardFacts: facts,
      emotionSummary: emotions,
      l2Topics,
      sufficiency,
    });
    return countTokens(rendered) <= tokenBudget;
  };

  const l1ItemLimit = explicitMaxCandidates === undefined ? DEFAULT_SNAPSHOT_L1_ITEMS : Number.POSITIVE_INFINITY;

  for (const seed of snapshotSeeds) {
    const seedId = seed.id;
    if (selectedIds.has(seedId)) continue;
    const mandatory = isMandatorySeed(seed);
    if (!mandatory && expandedCoreCount >= l1ItemLimit) {
      deferredForL2.push(seed);
      droppedOptional = true;
      continue;
    }

    const closure = collectClosureIds(seedId, proofs, effects, stateMap);
    if (closure === null || closure.some((id) => memories.has(id) && !isSnapshotItem(id))) {
      if (mandatory) hasMissingMandatory = true;
      else droppedOptional = true;
      continue;
    }
    const added = closure.filter((id) => !selectedIds.has(id));
    if (selectedIds.size + added.length > maxCandidates) {
      if (mandatory) {
        hasMissingMandatory = true;
      } else {
        deferredForL2.push(seed);
        droppedOptional = true;
      }
      continue;
    }

    const pendingCoverage = new Map(quoteCoverage);
    const items = added.map((id): RecallEvidenceItem => {
      const original = visibleMap.get(id)!;
      const experience =
        !memories.has(id) || embargoedAnchors.has(id) ? { ...original, quote: '', topic: null } : original;
      const memory = memories.get(id);
      const effectiveStatus = stateMap.get(id)!.status;
      const metadata = `[${experience.occurredAt}|${experience.subject}|${experience.eventType}|${effectiveStatus}] `;
      const estimatedTokens =
        countTokens(metadata) + chargeQuote(pendingCoverage, evidenceIdentity(experience), experience.quote, countTokens);
      return {
        experience,
        effectiveStatus,
        matchedBy: id === seedId ? ['recent'] : ['state_edge'],
        score: 0.5,
        estimatedTokens,
        ...(memory ? { memoryId: memory.memoryId, coreStatus: memory.coreStatus } : {}),
        ...(memory?.correctionKind ? { correctionKind: memory.correctionKind } : {}),
      };
    });
    const renderedLines = items
      .filter(
        ({ experience, effectiveStatus, correctionKind, memoryId }) =>
          Boolean(experience.quote) &&
          memoryId !== undefined &&
          effectiveStatus === 'active' &&
          correctionKind !== 'never_agreed',
      )
      .map((item) => renderEvidenceLine(item));

    // Tier 1 name facts are bundled together with their source experience so name never gets orphaned.
    const bundledNameFacts = (nameFactsByExp.get(seedId) ?? []).filter(
      (f) => !addedFactIds.has(`${f.factKey}\0${f.sourceExpId}`),
    );
    const bundledFactLines = bundledNameFacts.map((f) => renderCardFactLine(f));

    // Tier 3/4 optional items reserve roleCore budget so they never squeeze roleCore to empty.
    const reserve = mandatory ? 0 : roleCoreReserve;
    let admitted = false;
    if (budget.tryAddLines('相关记忆与约定', renderedLines, reserve)) {
      if (bundledFactLines.length === 0 || budget.tryAddLines('已知用户信息', bundledFactLines, reserve)) {
        admitted = true;
      } else if (mandatory && fitsExact([...selectedEvidence, ...items], [...cardFacts, ...bundledNameFacts])) {
        budget.commitLines('已知用户信息', bundledFactLines);
        admitted = true;
      }
    } else if (mandatory && fitsExact([...selectedEvidence, ...items], [...cardFacts, ...bundledNameFacts])) {
      budget.commitLines('相关记忆与约定', renderedLines);
      budget.commitLines('已知用户信息', bundledFactLines);
      admitted = true;
    }

    if (!admitted) {
      if (mandatory) {
        hasMissingMandatory = true;
      } else {
        deferredForL2.push(seed);
        droppedOptional = true;
      }
      continue;
    }

    quoteCoverage = pendingCoverage;
    for (const item of items) {
      selectedIds.add(item.experience.id);
      selectedEvidence.push(item);
    }
    for (const fact of bundledNameFacts) {
      cardFacts.push(fact);
      addedFactIds.add(`${fact.factKey}\0${fact.sourceExpId}`);
    }
    expandedCoreCount++;
  }

  // Remaining matched user card facts (name facts first, then optional preferences).
  const remainingFacts = matchedCardFacts
    .filter((f) => selectedIds.has(f.sourceExpId) && !addedFactIds.has(`${f.factKey}\0${f.sourceExpId}`))
    .sort((a, b) => Number(b.factKey === 'name') - Number(a.factKey === 'name'));
  for (const fact of remainingFacts) {
    const isName = fact.factKey === 'name';
    const line = [renderCardFactLine(fact)];
    const reserve = isName ? 0 : roleCoreReserve;
    if (budget.tryAddLines('已知用户信息', line, reserve)) {
      cardFacts.push(fact);
      addedFactIds.add(`${fact.factKey}\0${fact.sourceExpId}`);
    } else if (isName && fitsExact(selectedEvidence, [...cardFacts, fact])) {
      budget.commitLines('已知用户信息', line);
      cardFacts.push(fact);
      addedFactIds.add(`${fact.factKey}\0${fact.sourceExpId}`);
    } else if (isName) {
      hasMissingMandatory = true;
    } else {
      droppedOptional = true;
    }
  }

  // Tier 4: Recent emotion summary (optional, respects roleCore reserve).
  const maxVisibleTurn = visibleState.maxVisibleTurn ?? visibleExps.reduce((max, exp) => Math.max(max, exp.occurredAt), 0);
  const referenceTurn = viewpoint ?? maxVisibleTurn;
  const nowMs = Date.now();
  const emotionIds = new Set([...selectedIds].filter((id) => isSnapshotItem(id)));
  for (const bucket of loadVisibleEmotionSummary(
    db,
    lineageBranchIds,
    emotionIds,
    proofs,
    stateMap,
    referenceTurn,
    nowMs,
  )) {
    if (budget.tryAddEmotion(bucket, roleCoreReserve)) emotionSummary.push(bucket);
    else droppedOptional = true;
  }

  const requiredMemories: RequiredSnapshotMemory[] = [];
  for (const seed of snapshotSeeds) {
    if (!isMandatorySeed(seed)) continue;
    const mem = memories.get(seed.id);
    if (!mem) continue;
    requiredMemories.push({
      memoryId: mem.memoryId,
      expId: seed.id,
      requiresNameFact: nameFactsByExp.has(seed.id),
    });
  }
  const missingRequiredMemoryIds = computeMissingRequiredMemoryIds(
    requiredMemories,
    selectedEvidence,
    cardFacts,
  );
  const missingRequired = missingRequiredMemoryIds.length > 0;
  const sufficientData = selectedEvidence.length > 0 || cardFacts.length > 0;

  // Tier 4 (L2 Page Table): compact topic directory for core items deferred beyond L1.
  // Must reserve roleCore budget and accumulate topic tokens in O(1), with at most 1 full check at the boundary.
  const l2Topics: string[] = [];
  if (deferredForL2.length > 0) {
    const coveredTopics = new Set(
      selectedEvidence
        .map(({ experience }) => experience.topic?.trim())
        .filter((topic): topic is string => Boolean(topic)),
    );
    const seenTopics = new Set<string>();
    const candidateTopics: string[] = [];
    for (const exp of deferredForL2) {
      const topic = exp.topic?.trim();
      if (!topic || coveredTopics.has(topic) || seenTopics.has(topic)) continue;
      seenTopics.add(topic);
      candidateTopics.push(topic);
    }
    if (candidateTopics.length > 0) {
      const actualNoteTokens = !sufficientData
        ? countTokens('\n\n【记忆检索提示】未查到相关过往记录，请勿编造。')
        : missingRequired
          ? countTokens('\n\n【记忆提示】当前快照缺少必备事项。')
          : 0;
      const baseDraftTokens = budget.sectionTokens() + actualNoteTokens + roleCoreReserve;
      const l2HeaderTokens = countTokens('\n\n【其他已记话题（聊到时可查史）】\n');
      let l2Tokens = 0;
      const built: string[] = [];
      for (let i = 0; i < candidateTopics.length; i++) {
        const topic = candidateTopics[i];
        const delta = i === 0 ? l2HeaderTokens + countTokens(topic) : countTokens(`、${topic}`);
        if (baseDraftTokens + l2Tokens + delta <= tokenBudget) {
          l2Tokens += delta;
          built.push(topic);
        } else {
          const next = [...built, topic];
          if (fitsExact(selectedEvidence, cardFacts, emotionSummary, next, roleCore)) {
            built.push(topic);
          }
          break;
        }
      }
      l2Topics.push(...built);
    }
  }

  const effectiveStates: Record<string, EffectiveExperienceState> = Object.fromEntries(
    [...selectedIds].map((id) => [id, stateMap.get(id)!]),
  );
  const sufficiency: SufficiencyState =
    missingRequired || !sufficientData
      ? 'insufficient'
      : droppedOptional || roleCoreTruncated
        ? 'sufficient_approx'
        : 'sufficient_exact';

  return {
    viewpoint: viewpoint ?? maxVisibleTurn,
    recentMessages: [],
    evidence: selectedEvidence,
    chatHits: [],
    userCardFacts: cardFacts,
    emotionSummary,
    l2Topics,
    effectiveStates,
    requiredMemories,
    missingRequiredMemoryIds,
    sufficiency,
  };
}

/**
 * Targeted history lookup (L3 cold storage + L1/L2): searches all visible experiences and
 * archived/active chat via FTS5, Chinese bigrams, and substrings, assembling complete closures.
 */
export function selectHistoryRecall(params: SelectRecallParams): RecallSelectionResult {
  const {
    db,
    branchId,
    headGeneration,
    viewpoint,
    rawQuery,
    tokenBudget,
    recentLimit,
    maxCandidates,
    activeMessages: rawActiveMessages,
    visibleState,
    countTokens,
  } = params;
  const { lineageLimits, lineageBranchIds, visibleExps, visibleMap, visibleIds, visibleEdges, proofs, stateMap, embargoedAnchors } =
    visibleState;
  const local = params.useLocalHistory ?? true;
  const memories = local ? undefined : loadMemoryItemsForBranches(db, lineageBranchIds);
  const { effects, sourceAnchorById } = buildEdgeMaps(visibleEdges, visibleIds);
  const evidenceIdentity = (exp: Experience): string =>
    exp.hostMid !== null && exp.hostGeneration !== null
      ? chatQuoteIdentity(exp.branchId, exp.hostGeneration, exp.hostMid)
      : (sourceAnchorById.get(exp.id) ?? exp.id);

  const idxRows = db
    .prepare('SELECT mid, ordinal FROM chat_message_index WHERE branch_id = ? AND generation = ?')
    .all(branchId, headGeneration);
  const ordinals = new Map(idxRows.map((row) => [String(row.mid), Number(row.ordinal)]));
  const embargoedMids = new Set(
    [...embargoedAnchors].flatMap((id) => {
      const exp = visibleMap.get(id)!;
      return exp.hostMid === null ? [] : [exp.hostMid];
    }),
  );
  const activeMessages = rawActiveMessages.filter((msg) => {
    const ordinal = ordinals.get(msg.mid);
    return !embargoedMids.has(msg.mid) && ordinal !== undefined && (viewpoint === undefined || ordinal + 1 <= viewpoint);
  });
  const activeByMid = new Map(activeMessages.map((msg) => [msg.mid, msg]));
  const queryTerms = extractQuerySearchTerms(rawQuery);
  const { expHits, chatHits: rawChatHits } = runSnapshotSearch(
    db,
    lineageBranchIds,
    visibleExps.filter((exp) => proofs.has(exp.id) && !embargoedAnchors.has(exp.id)),
    activeMessages,
    rawQuery,
    branchId,
    local,
    params.timing,
  );

  const matchedCardFacts = loadVisibleUserCardFacts(db, lineageLimits, stateMap).filter((fact) => {
    const foldedKey = fact.factKey.normalize('NFKC').toLowerCase();
    const foldedVal = JSON.stringify(fact.value).normalize('NFKC').toLowerCase();
    return queryTerms.substrings.some((sub) => foldedKey.includes(sub) || foldedVal.includes(sub));
  });

  const maxVisibleTurn = visibleExps.reduce((max, exp) => Math.max(max, exp.occurredAt), 0);
  const referenceTurn = viewpoint ?? maxVisibleTurn;
  const nowMs = Date.now();
  const seedIds = [...new Set([...expHits.keys(), ...matchedCardFacts.map((fact) => fact.sourceExpId)])];
  const retentionMap = local
    ? loadRetentionStatesForExperiences(db, lineageBranchIds, seedIds)
    : loadVisibleRetentionStates(db, lineageBranchIds);
  const seedRankScore = (id: string): number => {
    const base = expHits.get(id)?.score ?? 0;
    const exp = visibleMap.get(id);
    if (!exp) return base;
    const retention = retentionMap.get(exp.id);
    return base + computeEffectiveActivation(exp, retention, referenceTurn, nowMs) + (retention?.protected ? 0.5 : 0);
  };
  if (local) {
    const ranks = new Map(seedIds.map((id) => [id, seedRankScore(id)]));
    seedIds.sort((a, b) => ranks.get(b)! - ranks.get(a)!);
  } else {
    seedIds.sort((a, b) => seedRankScore(b) - seedRankScore(a));
  }

  const budget = createRenderBudgetTracker(tokenBudget, false, countTokens);
  let quoteCoverage = new Map<string, string[]>();
  const selectedEvidence: RecallEvidenceItem[] = [];
  const selectedIds = new Set<string>();
  const renderedEvidenceQuotes = new Set<string>();
  const derivedEvidenceQuotes = new Set<string>();
  let missingRequired = false;

  for (const seedId of seedIds) {
    if (selectedIds.has(seedId)) continue;
    const closure = collectClosureIds(seedId, proofs, effects, stateMap);
    if (closure === null) {
      missingRequired = true;
      continue;
    }
    const added = closure.filter((id) => !selectedIds.has(id));
    if (selectedIds.size + added.length > maxCandidates) {
      missingRequired = true;
      continue;
    }
    const closureMemories = memories ?? loadMemoryItemsForExperiences(db, new Set(added));
    const pendingCoverage = new Map(quoteCoverage);
    const items = added.map((id): RecallEvidenceItem => {
      const original = visibleMap.get(id)!;
      const experience = embargoedAnchors.has(id) ? { ...original, quote: '', topic: null } : original;
      const memory = closureMemories.get(id);
      const effectiveStatus = stateMap.get(id)!.status;
      const hit = expHits.get(id);
      const matchedBy: RecallMatchOrigin[] = hit ? [...hit.origins] : ['state_edge'];
      const metadata = `[${experience.occurredAt}|${experience.subject}|${experience.eventType}|${effectiveStatus}] `;
      const estimatedTokens =
        countTokens(metadata) + chargeQuote(pendingCoverage, evidenceIdentity(experience), experience.quote, countTokens);
      return {
        experience,
        effectiveStatus,
        matchedBy,
        score: hit?.score ?? 0.5,
        estimatedTokens,
        ...(memory ? { memoryId: memory.memoryId, coreStatus: memory.coreStatus } : {}),
        ...(memory?.correctionKind ? { correctionKind: memory.correctionKind } : {}),
      };
    });
    const nextDerived = new Set(derivedEvidenceQuotes);
    for (const { experience } of items) {
      if (experience.eventType !== 'user_utterance' && experience.eventType !== 'assistant_utterance') {
        nextDerived.add(experience.quote);
      }
    }
    const renderedLines = items
      .filter(({ experience }) => {
        if (!experience.quote) return false;
        if (experience.eventType !== 'user_utterance' && experience.eventType !== 'assistant_utterance') {
          return true;
        }
        return !nextDerived.has(experience.quote);
      })
      .map((item) => renderEvidenceLine(item));
    if (!budget.tryAddLines('相关记忆与约定', renderedLines)) {
      missingRequired = true;
      continue;
    }
    quoteCoverage = pendingCoverage;
    for (const q of nextDerived) derivedEvidenceQuotes.add(q);
    for (const item of items) {
      selectedIds.add(item.experience.id);
      selectedEvidence.push(item);
      if (item.experience.quote) renderedEvidenceQuotes.add(item.experience.quote);
    }
  }

  const chatHits: RecallChatHit[] = [];
  const historicalMessage =
    rawChatHits.size > 0
      ? db.prepare(`
          SELECT i.ordinal, i.role, i.generation, f.body FROM chat_message_index i
          JOIN chat_search_fts f ON f.branch_id = i.branch_id AND f.generation = i.generation AND f.doc_id = 'chat:' || i.mid
          WHERE i.branch_id = ? AND i.generation = ? AND i.mid = ? AND i.ordinal + 1 BETWEEN ? AND ?
        `)
      : undefined;
  const generations = new Map(
    rawChatHits.size === 0
      ? []
      : db
          .prepare("SELECT branch_id, indexed_generation FROM index_sync_watermark WHERE status = 'clean'")
          .all()
          .map((row) => [String(row.branch_id), Number(row.indexed_generation)]),
  );
  generations.set(branchId, headGeneration);
  for (const hit of [...rawChatHits.values()].sort((a, b) => b.score - a.score)) {
    if (embargoedMids.has(hit.mid)) continue;
    const limit = lineageLimits.get(hit.branchId)!;
    const generation = generations.get(hit.branchId);
    if (generation === undefined) continue;
    const active = hit.branchId === branchId ? activeByMid.get(hit.mid) : undefined;
    const archived = active
      ? undefined
      : historicalMessage?.get(hit.branchId, generation, hit.mid, limit.from, limit.to);
    if (!active && !archived) continue;
    const ordinal = active ? ordinals.get(hit.mid)! : Number(archived!.ordinal);
    const role = active?.role ?? (archived!.role as RecallChatHit['role']);
    const messageText = active?.text ?? String(archived!.body);
    const candidate: RecallChatHit = {
      mid: hit.mid,
      branchId: hit.branchId,
      generation,
      ordinal,
      role,
      text: messageText,
      matchedBy: [...hit.origins],
    };
    if (chatHits.length >= maxCandidates) {
      break;
    }
    const line = renderedEvidenceQuotes.has(messageText) ? [] : [renderMessageLine(candidate)];
    if (budget.tryAddLines('历史对话命中', line)) {
      chatHits.push(candidate);
    }
  }
  chatHits.sort((a, b) => b.ordinal - a.ordinal);

  const retainedRecent: StoredMessage[] = [];
  const recentHits = new Set(chatHits.filter((hit) => hit.branchId === branchId).map((hit) => hit.mid));
  for (const msg of recentLimit > 0 ? activeMessages.slice(-recentLimit) : []) {
    if (!recentHits.has(msg.mid)) continue;
    const line = renderedEvidenceQuotes.has(msg.text) ? [] : [renderMessageLine(msg)];
    if (budget.tryAddLines('最近对话', line)) retainedRecent.push(msg);
  }

  const cardFacts: RecallUserCardFact[] = [];
  for (const fact of matchedCardFacts.filter((f) => selectedIds.has(f.sourceExpId))) {
    if (budget.tryAddLines('已知用户信息', [renderCardFactLine(fact)])) cardFacts.push(fact);
  }

  const emotionSummary: RecallEmotionBucket[] = [];
  for (const bucket of loadVisibleEmotionSummary(
    db,
    lineageBranchIds,
    selectedIds,
    proofs,
    stateMap,
    referenceTurn,
    nowMs,
  )) {
    if (budget.tryAddEmotion(bucket)) emotionSummary.push(bucket);
  }

  const effectiveStates: Record<string, EffectiveExperienceState> = Object.fromEntries(
    [...selectedIds].map((id) => [id, stateMap.get(id)!]),
  );
  const sufficientData = selectedEvidence.length > 0 || chatHits.length > 0 || cardFacts.length > 0;
  // Targeted history lookup can attest retrieval completeness, never semantic answerability.
  const sufficiency: SufficiencyState = missingRequired || !sufficientData ? 'insufficient' : 'sufficient_approx';

  return {
    viewpoint: viewpoint ?? maxVisibleTurn,
    recentMessages: retainedRecent,
    evidence: selectedEvidence,
    chatHits,
    userCardFacts: cardFacts,
    emotionSummary,
    l2Topics: [],
    effectiveStates,
    requiredMemories: [],
    missingRequiredMemoryIds: [],
    sufficiency,
  };
}
