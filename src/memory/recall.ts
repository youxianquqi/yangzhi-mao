import type { DatabaseSync } from 'node:sqlite';
import { formatBranchId } from '../persistence/facade.ts';
import { extractQuerySearchTerms } from '../persistence/search-tokens.ts';
import type {
  CharacterRecord,
  PersistenceFacade,
  StoredMessage,
} from '../persistence/types.ts';
import { persistenceError } from '../persistence/types.ts';
import { readTokenCalibrationFactor } from './calibration.ts';
import { loadVisibleEmotionSummary } from './emotions.ts';
import { loadVisibleUserCardFacts, mapBranchRow, mapEdgeRow, mapExperienceRow } from './ledger-ops.ts';
import { computeEffectiveActivation, loadVisibleRetentionStates } from './retention.ts';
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
  RecallQuery,
  RecallResult,
  RecallUserCardFact,
  SubjectRole,
  SufficiencyState,
} from './types.ts';
import {
  buildBranchLineageLimits,
  filterVisibleExperiences,
  collectCompleteHardProofs,
  resolveEffectiveStates,
} from './verify.ts';

const DEFAULT_TOKEN_BUDGET = 2048;
const DEFAULT_RECENT_MESSAGES = 12;
const DEFAULT_MAX_CANDIDATES = 48;
const DEFAULT_ROLE_CORE_CHARS = 800;

const CJK_CHAR_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export function estimateTokens(text: string): number {
  let count = 0;
  let run = 0;
  let asciiClass = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    const isDigit = code >= 48 && code <= 57;
    const nextClass = isLetter || isDigit ? 1 : code === 32 || code === 9 ? 2 : 0;
    if (asciiClass !== nextClass || nextClass === 0) {
      count += Math.ceil(run / 4);
      run = 0;
    }
    asciiClass = nextClass;
    if (nextClass !== 0) {
      run++;
    } else {
      count += code < 128 || CJK_CHAR_PATTERN.test(ch) ? 1 : 2;
    }
  }
  return count + Math.ceil(run / 4);
}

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

function assembleRoleCore(
  character: CharacterRecord,
  maxChars: number,
): { roleCore: AssembledRoleCore; truncated: boolean } {
  const profile = character.structuredProfile;
  const sections: string[] = [`名称：${character.name}`];

  if (profile) {
    if (profile.identity) sections.push(`身份：${profile.identity}`);
    if (profile.personality) sections.push(`性格：${profile.personality}`);
    if (profile.speechStyle) sections.push(`说话风格：${profile.speechStyle}`);
    if (profile.relationships) sections.push(`关系：${profile.relationships}`);
    if (profile.currentState) sections.push(`当前状态：${profile.currentState}`);
  }
  if (character.description) {
    sections.push(`设定：${character.description}`);
  }
  if (character.greeting) {
    sections.push(`初始问候：${character.greeting}`);
  }

  const fullText = sections.join('\n');
  const chars = Array.from(fullText);
  const renderedText =
    chars.length > maxChars ? chars.slice(0, Math.max(0, maxChars)).join('') : fullText;

  return {
    roleCore: {
      characterId: character.characterId,
      name: character.name,
      description: character.description,
      greeting: character.greeting,
      ...(profile ? { structuredProfile: profile } : {}),
      renderedText,
      estimatedTokens: estimateTokens(renderedText),
    },
    truncated: chars.length > maxChars,
  };
}

interface SearchMatches {
  expHits: Map<string, { origins: Set<RecallMatchOrigin>; score: number }>;
  chatHits: Map<string, { origins: Set<'fts' | 'bigram' | 'substring'>; score: number }>;
}

function runSnapshotSearch(
  db: DatabaseSync,
  lineageBranchIds: readonly string[],
  visibleExps: readonly Experience[],
  activeMessages: readonly StoredMessage[],
  rawQuery: string,
): SearchMatches {
  const expHits = new Map<string, { origins: Set<RecallMatchOrigin>; score: number }>();
  const chatHits = new Map<string, { origins: Set<'fts' | 'bigram' | 'substring'>; score: number }>();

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
    mid: string,
    origin: 'fts' | 'bigram' | 'substring',
    weight: number,
  ) => {
    let entry = chatHits.get(mid);
    if (!entry) {
      entry = { origins: new Set(), score: 0 };
      chatHits.set(mid, entry);
    }
    if (!entry.origins.has(origin)) {
      entry.origins.add(origin);
      entry.score += weight;
    }
  };

  // 1. FTS5 trigram recall (>= 3-char runs)
  if (ftsPhrases.length > 0) {
    const ftsStmt = db.prepare(
      `SELECT doc_id, doc_kind FROM chat_search_fts ` +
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
            recordChatHit(rawId, 'fts', 3);
          }
        }
      } catch (error) {
        if (!isFtsSyntaxError(error)) {
          throw error;
        }
        // Malformed FTS5 query syntax falls back cleanly to bigrams & substring.
      }
    }
  }

  // 2. Bigram recall (specifically covering 1-2 character Chinese names & short tokens)
  if (bigrams.length > 0) {
    const gramPlaceholders = bigrams.map(() => '?').join(', ');
    const bigramRows = db
      .prepare(
        `SELECT doc_kind, doc_id, count(DISTINCT gram) AS hits FROM search_bigrams ` +
          `WHERE branch_id IN (${branchPlaceholders}) AND gram IN (${gramPlaceholders}) ` +
          `GROUP BY doc_kind, doc_id`,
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
        recordChatHit(rawId, 'bigram', weight);
      }
    }
  }

  // 3. Exact substring verification & fallback over visible experiences and active messages
  for (const exp of visibleExps) {
    const foldedQuote = exp.quote.normalize('NFKC').toLowerCase();
    const foldedTopic = exp.topic ? exp.topic.normalize('NFKC').toLowerCase() : '';
    let matchedCount = 0;
    for (const sub of substrings) {
      if (foldedQuote.includes(sub) || foldedTopic.includes(sub)) {
        matchedCount++;
      }
    }
    if (matchedCount > 0) {
      const exactBonus = foldedQuote.includes(trimmed.toLowerCase()) ? 4 : matchedCount;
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
      const exactBonus = foldedText.includes(trimmed.toLowerCase()) ? 4 : matchedCount;
      recordChatHit(msg.mid, 'substring', exactBonus);
    }
  }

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

export interface ActiveCommitmentSummary {
  id: string;
  subject: SubjectRole;
  quote: string;
  topic: string | null;
  occurredAt: number;
}

interface VisibleLedgerState {
  lineageLimits: Map<string, BranchLineageLimit>;
  lineageBranchIds: string[];
  visibleExps: Experience[];
  visibleMap: Map<string, Experience>;
  visibleIds: Set<string>;
  visibleEdges: ExperienceEdge[];
  proofs: Map<string, readonly string[]>;
  stateMap: Map<string, EffectiveExperienceState>;
}

function loadVisibleLedgerState(
  db: DatabaseSync,
  branchId: string,
  headGeneration: number,
  subject: SubjectRole,
  viewpointCutoff: number = Number.MAX_SAFE_INTEGER,
): VisibleLedgerState | null {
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
      `SELECT id, branch_id, origin_kind, source_actor, subject, event_type, quote, topic, target_status, ` +
        `host_generation, host_mid, host_position, occurred_at, known_at_user, known_at_cat, real_time_ms, ` +
        `auth_epoch, long_term_scope, created_version, invalidated, invalidated_version, invalidated_reason ` +
        `FROM experiences ` +
        `WHERE invalidated = 0 AND ${knownColumn} IS NOT NULL AND ${knownColumn} >= occurred_at ` +
        `AND (${branchVisibilityClauses})`,
    )
    .all(...branchVisibilityParams);
  const allExps = expRows.map((row) => mapExperienceRow(row as Record<string, unknown>));

  const activeGenerationByBranch = new Map<string, number>(
    db.prepare(`SELECT branch_id, synced_generation FROM branch_sync WHERE branch_id IN (${placeholders})`)
      .all(...lineageBranchIds)
      .map((row) => [String(row.branch_id), Number(row.synced_generation)]),
  );
  activeGenerationByBranch.set(branchId, headGeneration);
  const visibleExps = filterVisibleExperiences(allExps, lineageLimits, subject, activeGenerationByBranch);
  const visibleMap = new Map(visibleExps.map((exp) => [exp.id, exp]));
  const visibleIds = new Set(visibleMap.keys());

  const edgeRows = db
    .prepare(
      `SELECT e.from_exp_id, e.to_exp_id, e.edge_class, e.relation_kind, e.witness_group, e.created_version ` +
        `FROM experience_edges e ` +
        `JOIN experiences src ON src.id = e.from_exp_id ` +
        `WHERE src.branch_id IN (${placeholders}) AND src.invalidated = 0`,
    )
    .all(...lineageBranchIds);
  const visibleEdges = edgeRows
    .map((row) => mapEdgeRow(row))
    .filter((edge) => visibleIds.has(edge.fromExpId) &&
      (edge.edgeClass === 'hard_proof' || visibleIds.has(edge.toExpId)));
  const proofs = collectCompleteHardProofs(visibleIds, visibleEdges);
  const stateMap = resolveEffectiveStates(visibleExps, visibleEdges);

  return {
    lineageLimits,
    lineageBranchIds,
    visibleExps,
    visibleMap,
    visibleIds,
    visibleEdges,
    proofs,
    stateMap,
  };
}

/**
 * Loads currently active commitments visible on a branch snapshot under read_both().
 */
export function loadActiveCommitments(
  db: DatabaseSync,
  branchId: string,
  headGeneration: number,
  subject: SubjectRole = 'user',
): ActiveCommitmentSummary[] {
  const state = loadVisibleLedgerState(db, branchId, headGeneration, subject);
  if (!state) return [];
  return state.visibleExps
    .filter(
      (exp) =>
        exp.eventType === 'commitment' &&
        state.stateMap.get(exp.id)?.status === 'active' &&
        state.proofs.has(exp.id),
    )
    .sort((a, b) => a.occurredAt - b.occurredAt || a.id.localeCompare(b.id))
    .map((exp) => ({
      id: exp.id,
      subject: exp.subject,
      quote: exp.quote,
      topic: exp.topic,
      occurredAt: exp.occurredAt,
    }));
}

export async function recallContext(
  facade: PersistenceFacade,
  query: RecallQuery,
): Promise<RecallResult> {
  query.signal?.throwIfAborted();
  const character = await facade.chat.getCharacter(query.characterId);
  query.signal?.throwIfAborted();
  if (!character) {
    throw persistenceError('CHARACTER_NOT_FOUND', 'Character not found.');
  }

  const tokenBudget = query.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  const recentLimit = query.recentMessageLimit ?? DEFAULT_RECENT_MESSAGES;
  const maxCandidates = query.maxCandidates ?? DEFAULT_MAX_CANDIDATES;
  const roleCoreChars = query.roleCoreChars ?? DEFAULT_ROLE_CORE_CHARS;

  const { roleCore, truncated: roleCoreTruncated } = assembleRoleCore(character, roleCoreChars);

  const branchId = formatBranchId(query.characterId, query.partitionId, query.threadId);
  const queryTerms = extractQuerySearchTerms(query.query);

  const readResult = await facade.coordinator.readBoth(
    {
      characterId: query.characterId,
      threadId: query.threadId,
      partitionId: query.partitionId,
      subject: query.subject,
      viewpoint: query.viewpoint,
      expectedAuthEpoch: query.expectedAuthEpoch,
      ...(query.signal ? { isAuthorized: () => !query.signal!.aborted } : {}),
    },
    (ctx) => {
      query.signal?.throwIfAborted();
      const db = ctx.snapshot.db;
      const calibrationFactor = readTokenCalibrationFactor(db, query.provider, query.model);
      const countTokens = (text: string): number =>
        calibrationFactor === 1 ? estimateTokens(text) : Math.ceil(estimateTokens(text) * calibrationFactor);
      const calibratedRoleCore: AssembledRoleCore =
        calibrationFactor === 1
          ? roleCore
          : {
              ...roleCore,
              estimatedTokens: Math.ceil(roleCore.estimatedTokens * calibrationFactor),
            };

      const visibleState = loadVisibleLedgerState(
        db,
        ctx.branchId,
        ctx.head.generation,
        ctx.subject,
        ctx.viewpoint ?? Number.MAX_SAFE_INTEGER,
      );

      if (!visibleState) {
        return {
          viewpoint: query.viewpoint ?? 0,
          roleCore: calibratedRoleCore,
          recentMessages: [] as StoredMessage[],
          evidence: [] as RecallEvidenceItem[],
          chatHits: [] as RecallChatHit[],
          userCardFacts: [] as RecallUserCardFact[],
          emotionSummary: [] as RecallEmotionBucket[],
          effectiveStates: {} as Record<string, EffectiveExperienceState>,
          sufficiency: 'insufficient' as SufficiencyState,
          totalEstimatedTokens: calibratedRoleCore.estimatedTokens,
        };
      }

      const {
        lineageLimits,
        lineageBranchIds,
        visibleExps,
        visibleMap,
        visibleIds,
        visibleEdges,
        proofs,
        stateMap,
      } = visibleState;
      const effects = new Map<string, string[]>();
      const sourceAnchorById = new Map<string, string>();
      for (const edge of visibleEdges) {
        if (edge.edgeClass === 'effect') {
          const targets = effects.get(edge.fromExpId) ?? [];
          targets.push(edge.toExpId);
          effects.set(edge.fromExpId, targets);
        }
        if (edge.edgeClass === 'hard_proof' && edge.relationKind === 'provenance' &&
            edge.witnessGroup === 0 && visibleIds.has(edge.toExpId)) {
          sourceAnchorById.set(edge.fromExpId, edge.toExpId);
        }
      }
      const evidenceIdentity = (exp: Experience): string => {
        if (exp.hostMid !== null && exp.hostGeneration !== null) {
          return chatQuoteIdentity(exp.branchId, exp.hostGeneration, exp.hostMid);
        }
        return sourceAnchorById.get(exp.id) ?? exp.id;
      };

      const idxRows = db
        .prepare('SELECT mid, ordinal FROM chat_message_index WHERE branch_id = ? AND generation = ?')
        .all(ctx.branchId, ctx.head.generation);
      const ordinals = new Map(idxRows.map((row) => [String(row.mid), Number(row.ordinal)]));
      const activeMessages = ctx.activeMessages.filter((msg) => {
        const ordinal = ordinals.get(msg.mid);
        return ordinal !== undefined && (ctx.viewpoint === undefined || ordinal + 1 <= ctx.viewpoint);
      });
      const activeByMid = new Map(activeMessages.map((msg) => [msg.mid, msg]));
      const { expHits, chatHits: rawChatHits } = runSnapshotSearch(
        db, lineageBranchIds, visibleExps, activeMessages, query.query,
      );

      const matchedCardFacts = loadVisibleUserCardFacts(db, lineageLimits, stateMap).filter((fact) => {
        if (!queryTerms.trimmed) return true;
        const foldedKey = fact.factKey.normalize('NFKC').toLowerCase();
        const foldedVal = JSON.stringify(fact.value).normalize('NFKC').toLowerCase();
        return queryTerms.substrings.some((sub) => foldedKey.includes(sub) || foldedVal.includes(sub));
      });

      const maxVisibleTurn = visibleExps.reduce(
        (max, exp) => Math.max(max, exp.occurredAt),
        0,
      );
      const referenceTurn = ctx.viewpoint ?? maxVisibleTurn;
      const nowMs = Date.now();
      const retentionMap = loadVisibleRetentionStates(db, lineageBranchIds);
      const retentionScoreOf = (exp: Experience): number => {
        const retention = retentionMap.get(exp.id);
        const activation = computeEffectiveActivation(exp, retention, referenceTurn, nowMs);
        const protectedBonus = retention?.protected ? 0.5 : 0;
        return activation + protectedBonus;
      };
      const seedRankScore = (id: string): number => {
        const base = expHits.get(id)?.score ?? 0;
        const exp = visibleMap.get(id);
        return exp ? base + retentionScoreOf(exp) : base;
      };
      const seedIds = [...new Set([...expHits.keys(), ...matchedCardFacts.map((fact) => fact.sourceExpId)])]
        .sort((a, b) => seedRankScore(b) - seedRankScore(a));

      let usedTokens = calibratedRoleCore.estimatedTokens;
      let quoteCoverage = new Map<string, string[]>();
      const selectedEvidence: RecallEvidenceItem[] = [];
      const selectedIds = new Set<string>();
      let missingRequired = false;
      let droppedOptional = false;

      const trySelectClosure = (
        seedId: string,
        seedOrigin: RecallMatchOrigin | null,
        fallbackScore: number,
        onSkip: () => void,
      ): void => {
        if (selectedIds.has(seedId)) return;
        const closure = collectClosureIds(seedId, proofs, effects, stateMap);
        if (closure === null) {
          onSkip();
          return;
        }
        const added = closure.filter((id) => !selectedIds.has(id));
        if (selectedIds.size + added.length > maxCandidates) {
          onSkip();
          return;
        }
        const pendingCoverage = new Map(quoteCoverage);
        let addedTokens = 0;
        const items = added.map((id): RecallEvidenceItem => {
          const experience = visibleMap.get(id)!;
          const effectiveStatus = stateMap.get(id)!.status;
          const hit = expHits.get(id);
          const matchedBy: RecallMatchOrigin[] = hit
            ? [...hit.origins]
            : id === seedId && seedOrigin !== null
              ? [seedOrigin]
              : ['state_edge'];
          const metadata = `[${experience.occurredAt}|${experience.subject}|${experience.eventType}|${effectiveStatus}] `;
          const estimatedTokens = countTokens(metadata) +
            chargeQuote(pendingCoverage, evidenceIdentity(experience), experience.quote, countTokens);
          addedTokens += estimatedTokens;
          return {
            experience,
            effectiveStatus,
            matchedBy,
            score: hit?.score ?? fallbackScore,
            estimatedTokens,
          };
        });
        if (usedTokens + addedTokens > tokenBudget) {
          onSkip();
          return;
        }
        quoteCoverage = pendingCoverage;
        usedTokens += addedTokens;
        for (const item of items) {
          selectedIds.add(item.experience.id);
          selectedEvidence.push(item);
        }
      };

      for (const seedId of seedIds) {
        trySelectClosure(seedId, null, 0.5, () => {
          missingRequired = true;
        });
      }
      const queryEvidenceCount = selectedEvidence.length;

      const retainedRecent: StoredMessage[] = [];
      const recentSlice = recentLimit > 0 ? activeMessages.slice(-recentLimit) : [];
      for (let i = recentSlice.length - 1; i >= 0; i--) {
        const msg = recentSlice[i];
        const pendingCoverage = new Map(quoteCoverage);
        const cost = chargeQuote(
          pendingCoverage,
          chatQuoteIdentity(ctx.branchId, ctx.head.generation, msg.mid),
          msg.text,
          countTokens,
        ) + 4;
        if (usedTokens + cost > tokenBudget) break;
        usedTokens += cost;
        quoteCoverage = pendingCoverage;
        retainedRecent.unshift(msg);
      }

      const chatHits: RecallChatHit[] = [];
      for (const [mid, hit] of rawChatHits) {
        const message = activeByMid.get(mid);
        if (!message) continue;
        const pendingCoverage = new Map(quoteCoverage);
        const cost = chargeQuote(
          pendingCoverage,
          chatQuoteIdentity(ctx.branchId, ctx.head.generation, mid),
          message.text,
          countTokens,
        ) + 4;
        if (usedTokens + cost > tokenBudget) {
          droppedOptional = true;
          continue;
        }
        usedTokens += cost;
        quoteCoverage = pendingCoverage;
        chatHits.push({
          mid,
          generation: ctx.head.generation,
          ordinal: ordinals.get(mid)!,
          role: message.role,
          text: message.text,
          matchedBy: [...hit.origins],
        });
      }
      chatHits.sort((a, b) => b.ordinal - a.ordinal);

      // Supplement remaining budget (or empty opening queries) with active commitments then retention-ranked active experiences.
      if ((!queryTerms.trimmed || usedTokens < tokenBudget) && selectedIds.size < maxCandidates) {
        const isUtterance = (exp: Experience) =>
          exp.eventType === 'user_utterance' || exp.eventType === 'assistant_utterance';
        const recentCandidates = visibleExps
          .filter((exp) => !selectedIds.has(exp.id) && stateMap.get(exp.id)?.status === 'active')
          .sort((a, b) => {
            const aCommit = a.eventType === 'commitment' ? 1 : 0;
            const bCommit = b.eventType === 'commitment' ? 1 : 0;
            if (bCommit !== aCommit) return bCommit - aCommit;
            const scoreDiff = retentionScoreOf(b) - retentionScoreOf(a);
            if (Math.abs(scoreDiff) > 1e-9) return scoreDiff;
            if (b.occurredAt !== a.occurredAt) return b.occurredAt - a.occurredAt;
            if (b.createdVersion !== a.createdVersion) return b.createdVersion - a.createdVersion;
            const utteranceDiff = Number(isUtterance(a)) - Number(isUtterance(b));
            if (utteranceDiff !== 0) return utteranceDiff;
            return a.id.localeCompare(b.id);
          });

        for (const candidate of recentCandidates) {
          if (selectedIds.has(candidate.id)) continue;
          if (selectedIds.size >= maxCandidates) {
            if (!queryTerms.trimmed) droppedOptional = true;
            break;
          }
          trySelectClosure(
            candidate.id,
            'recent',
            candidate.eventType === 'commitment' ? 1.0 : 0.5,
            () => {
              if (!queryTerms.trimmed) droppedOptional = true;
            },
          );
        }
      }

      const cardFacts = matchedCardFacts.filter((fact) => selectedIds.has(fact.sourceExpId));
      const emotionSummary = loadVisibleEmotionSummary(
        db,
        lineageBranchIds,
        visibleIds,
        proofs,
        stateMap,
        referenceTurn,
        nowMs,
      );
      const effectiveStatesRecord: Record<string, EffectiveExperienceState> = Object.fromEntries(
        [...selectedIds].map((id) => [id, stateMap.get(id)!]),
      );
      const sufficientData = queryTerms.trimmed
        ? queryEvidenceCount > 0 || chatHits.length > 0 || cardFacts.length > 0
        : selectedEvidence.length > 0 || chatHits.length > 0 || cardFacts.length > 0;
      const sufficiency: SufficiencyState = missingRequired || !sufficientData
        ? 'insufficient'
        : droppedOptional || roleCoreTruncated
          ? 'sufficient_approx'
          : 'sufficient_exact';

      return {
        viewpoint: query.viewpoint ?? maxVisibleTurn,
        roleCore: calibratedRoleCore,
        recentMessages: retainedRecent,
        evidence: selectedEvidence,
        chatHits,
        userCardFacts: cardFacts,
        emotionSummary,
        effectiveStates: effectiveStatesRecord,
        sufficiency,
        totalEstimatedTokens: usedTokens,
      };
    },
  );

  query.signal?.throwIfAborted();
  if (readResult.status === 'degraded') {
    return {
      status: 'degraded',
      degradedReason: readResult.reason,
      sufficiency: 'insufficient',
      branchId,
      subject: query.subject,
      viewpoint: query.viewpoint ?? 0,
      evidenceVersion: 0,
      head: readResult.head,
      roleCore,
      recentMessages: [],
      evidence: [],
      chatHits: [],
      userCardFacts: [],
      emotionSummary: [],
      effectiveStates: {},
      totalEstimatedTokens: roleCore.estimatedTokens,
      tokenBudget,
    };
  }

  return {
    status: 'verified',
    sufficiency: readResult.value.sufficiency,
    branchId: readResult.branchId,
    subject: query.subject,
    viewpoint: readResult.value.viewpoint,
    evidenceVersion: readResult.evidenceVersion,
    head: readResult.head,
    roleCore: readResult.value.roleCore,
    recentMessages: readResult.value.recentMessages,
    evidence: readResult.value.evidence,
    chatHits: readResult.value.chatHits,
    userCardFacts: readResult.value.userCardFacts,
    emotionSummary: readResult.value.emotionSummary,
    effectiveStates: readResult.value.effectiveStates,
    totalEstimatedTokens: readResult.value.totalEstimatedTokens,
    tokenBudget,
  };
}
