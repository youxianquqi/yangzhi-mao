import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../persistence/atomic-json.ts';
import {
  extractSearchBigrams,
  formatBranchId,
  parseBranchId,
} from '../persistence/facade.ts';
import {
  applyExperienceInvalidations,
  collectHardProofCascadeInvalidations as collectCascade,
} from '../persistence/invalidation.ts';
import type {
  BranchRecord,
  EdgeClass,
  Experience,
  ExperienceEdge,
  ExperienceEventType,
  InvalidationReason,
  LongTermScope,
  MutateMemoryInput,
  MutateMemoryResult,
  OriginKind,
  ProposeInput,
  ProposeResult,
  RecallUserCardFact,
  RelationKind,
  ResetMemoryInput,
  ResetMemoryResult,
  SubjectRole,
  TargetStatus,
  VerifiedProposal,
} from './types.ts';
import { persistenceError, type HostHead, type PersistenceFacade } from '../persistence/types.ts';
import {
  buildBranchLineageLimits,
  filterVisibleExperiences,
  isKnowledgeTurn,
  isStoryTurn,
  resolveEffectiveStates,
  VALID_EDGE_RELATIONS,
  verifyProposals,
} from './verify.ts';

class TxAbortOutcome extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('TxAbortOutcome');
    this.outcome = outcome;
  }
}

export function collectHardProofCascadeInvalidations(
  db: DatabaseSync,
  _branchId: string,
  initialInvalidated: Map<string, InvalidationReason>,
): Map<string, InvalidationReason> {
  return collectCascade(db, initialInvalidated);
}

const SENTENCE_SEPARATORS =
  /([。！？!?…]+|\.{2,}|\.(?=\s|$)|(?<![a-z\d])\.(?![a-z\d])|[\r\n]+)/iu;
const GREETING_CLAUSE = /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|早安|晚安|其实)$/u;
const CORRECTION_CLAUSE =
  /^(?:不对|更正(?:一下)?|纠正一下|我(?:现在)?改(?:口|主意)?了|你(?:上次|之前)?记错了)$/u;
const DISPUTED_NAME_CLAUSE =
  /^(?:你(?:上次|之前)?(?:把)?我(?:的)?(?:名字|称呼)记错了|你(?:上次|之前)?记错了?我(?:的)?(?:名字|称呼)|我(?:的)?(?:名字|称呼)(?:记错了|不对))$/u;

export function mapExperienceRow(row: Record<string, unknown>): Experience {
  return {
    id: String(row.id),
    branchId: String(row.branch_id),
    originKind: String(row.origin_kind) as OriginKind,
    sourceActor: String(row.source_actor),
    subject: String(row.subject) as SubjectRole,
    eventType: String(row.event_type) as ExperienceEventType,
    quote: String(row.quote),
    topic: row.topic === null ? null : String(row.topic),
    targetStatus: row.target_status === null ? null : (String(row.target_status) as TargetStatus),
    hostGeneration: row.host_generation === null ? null : Number(row.host_generation),
    hostMid: row.host_mid === null ? null : String(row.host_mid),
    hostPosition: row.host_position === null ? null : Number(row.host_position),
    occurredAt: Number(row.occurred_at),
    knownAtUser: row.known_at_user === null ? null : Number(row.known_at_user),
    knownAtCat: row.known_at_cat === null ? null : Number(row.known_at_cat),
    realTimeMs: Number(row.real_time_ms),
    authEpoch: Number(row.auth_epoch),
    longTermScope: String(row.long_term_scope) as LongTermScope,
    createdVersion: Number(row.created_version),
    invalidated: Number(row.invalidated) === 1,
    invalidatedVersion: row.invalidated_version === null ? null : Number(row.invalidated_version),
    invalidatedReason:
      row.invalidated_reason === null ? null : (String(row.invalidated_reason) as InvalidationReason),
  };
}

export function mapEdgeRow(row: Record<string, unknown>): ExperienceEdge {
  return {
    fromExpId: String(row.from_exp_id),
    toExpId: String(row.to_exp_id),
    edgeClass: String(row.edge_class) as EdgeClass,
    relationKind: String(row.relation_kind) as RelationKind,
    witnessGroup: Number(row.witness_group),
    createdVersion: Number(row.created_version),
  };
}

export function mapBranchRow(row: Record<string, unknown>): BranchRecord {
  return {
    branchId: String(row.branch_id),
    characterId: String(row.character_id),
    partitionId: String(row.partition_id),
    threadId: String(row.thread_id),
    parentBranchId: row.parent_branch_id === null ? null : String(row.parent_branch_id),
    forkStoryTurn: row.fork_story_turn === null ? null : Number(row.fork_story_turn),
    hidden: Number(row.hidden) === 1,
    createdAt: String(row.created_at),
  };
}

function readCurrentVersionBeforeTx(db: DatabaseSync, txVersion: number): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(evidence_version), 0) AS v FROM commits WHERE evidence_version < ?')
    .get(txVersion);
  return Number(row?.v ?? 0);
}

function ensureBranchRecord(
  db: DatabaseSync,
  branchId: string,
  parentBranchId: string | null | undefined,
  forkStoryTurn: number | null | undefined,
  nowIso: string,
): string | null {
  const existing = db
    .prepare('SELECT branch_id, parent_branch_id, fork_story_turn, hidden FROM branches WHERE branch_id = ?')
    .get(branchId);

  if (existing?.hidden === 1) return 'Branch is hidden.';
  const { characterId, partitionId, threadId } = parseBranchId(branchId);
  const resolvedParent = parentBranchId === undefined ? existing?.parent_branch_id ?? null : parentBranchId;
  if (resolvedParent !== null && typeof resolvedParent !== 'string') return 'Invalid parent branch.';
  if (resolvedParent === null && forkStoryTurn != null) return 'forkStoryTurn requires a parent branch.';
  const resolvedFork = resolvedParent === null
    ? null
    : forkStoryTurn ?? Number(existing?.fork_story_turn ?? 0);

  if (existing && existing.parent_branch_id === resolvedParent && existing.fork_story_turn === resolvedFork) return null;
  if (existing && (existing.parent_branch_id !== null ||
      db.prepare('SELECT 1 FROM experiences WHERE branch_id = ? LIMIT 1').get(branchId) ||
      db.prepare('SELECT 1 FROM branches WHERE parent_branch_id = ? LIMIT 1').get(branchId))) {
    return 'Existing branch lineage cannot be changed.';
  }

  if (resolvedParent !== null) {
    const parentRow = db
      .prepare('SELECT character_id, partition_id, fork_story_turn, hidden FROM branches WHERE branch_id = ?')
      .get(resolvedParent);
    if (resolvedParent === branchId || !parentRow || parentRow.hidden === 1 ||
        parentRow.character_id !== characterId || parentRow.partition_id !== partitionId) {
      return 'Parent branch does not exist, is hidden, or belongs to a different scope.';
    }
    const parentFork = parentRow.fork_story_turn === null ? 0 : Number(parentRow.fork_story_turn);
    if (!isStoryTurn(resolvedFork) || resolvedFork < parentFork) return 'Invalid forkStoryTurn relative to parent branch.';
  }

  if (existing) {
    db.prepare('UPDATE branches SET parent_branch_id = ?, fork_story_turn = ? WHERE branch_id = ?')
      .run(resolvedParent, resolvedFork, branchId);
  } else {
    db.prepare(
      'INSERT INTO branches ' +
        '(branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, 0, ?)',
    ).run(branchId, characterId, partitionId, threadId, resolvedParent, resolvedFork, nowIso);
  }
  return null;
}

function loadActiveStateForBranch(
  db: DatabaseSync,
  branchId: string,
): {
  branches: BranchRecord[];
  experiences: Experience[];
  edges: ExperienceEdge[];
  lineageBranchIds: string[];
} {
  const branchRows = db
    .prepare(
      'SELECT branch_id, character_id, partition_id, thread_id, parent_branch_id, fork_story_turn, hidden, created_at ' +
        'FROM branches WHERE hidden = 0',
    )
    .all();
  const branches = branchRows.map((row) => mapBranchRow(row as Record<string, unknown>));
  const byId = new Map(branches.map((b) => [b.branchId, b]));

  const lineageBranchIds: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = branchId;
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    lineageBranchIds.push(cursor);
    cursor = byId.get(cursor)?.parentBranchId ?? null;
  }

  const placeholders = lineageBranchIds.map(() => '?').join(', ');
  const expRows = db
    .prepare(
      `SELECT id, branch_id, origin_kind, source_actor, subject, event_type, quote, topic, target_status, ` +
        `host_generation, host_mid, host_position, occurred_at, known_at_user, known_at_cat, real_time_ms, ` +
        `auth_epoch, long_term_scope, created_version, invalidated, invalidated_version, invalidated_reason ` +
        `FROM experiences WHERE branch_id IN (${placeholders}) AND invalidated = 0`,
    )
    .all(...lineageBranchIds);
  const experiences = expRows.map((row) => mapExperienceRow(row as Record<string, unknown>));

  const edgeRows = db
    .prepare(
      `SELECT e.from_exp_id, e.to_exp_id, e.edge_class, e.relation_kind, e.witness_group, e.created_version ` +
        `FROM experience_edges e ` +
        `JOIN experiences src ON src.id = e.from_exp_id ` +
        `WHERE src.branch_id IN (${placeholders}) AND src.invalidated = 0`,
    )
    .all(...lineageBranchIds);
  const edges = edgeRows.map((row) => mapEdgeRow(row as Record<string, unknown>));

  return { branches, experiences, edges, lineageBranchIds };
}

function insertExperienceRow(db: DatabaseSync, exp: Experience): void {
  db.prepare(
    'INSERT INTO experiences ' +
      '(id, branch_id, origin_kind, source_actor, subject, event_type, quote, topic, target_status, ' +
      'host_generation, host_mid, host_position, occurred_at, known_at_user, known_at_cat, real_time_ms, ' +
      'auth_epoch, long_term_scope, created_version, invalidated, invalidated_version, invalidated_reason) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    exp.id,
    exp.branchId,
    exp.originKind,
    exp.sourceActor,
    exp.subject,
    exp.eventType,
    exp.quote,
    exp.topic,
    exp.targetStatus,
    exp.hostGeneration,
    exp.hostMid,
    exp.hostPosition,
    exp.occurredAt,
    exp.knownAtUser,
    exp.knownAtCat,
    exp.realTimeMs,
    exp.authEpoch,
    exp.longTermScope,
    exp.createdVersion,
    exp.invalidated ? 1 : 0,
    exp.invalidatedVersion,
    exp.invalidatedReason,
  );

  // Keep experience search indexes synchronized inside the same ledger transaction.
  const ftsDocId = `exp:${exp.id}`;
  const generation = exp.hostGeneration ?? 0;
  db.prepare(
    'INSERT INTO chat_search_fts (doc_id, branch_id, doc_kind, generation, occurred_at, body) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ftsDocId, exp.branchId, 'experience', generation, exp.occurredAt, exp.quote.normalize('NFKC'));

  const insertGram = db.prepare(
    'INSERT OR IGNORE INTO search_bigrams (branch_id, gram, doc_kind, doc_id, generation, occurred_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  for (const gram of extractSearchBigrams(exp.quote)) {
    insertGram.run(exp.branchId, gram, 'experience', exp.id, generation, exp.occurredAt);
  }
}

function insertEdgeRow(db: DatabaseSync, edge: ExperienceEdge): void {
  if (edge.fromExpId === edge.toExpId) {
    throw new Error(`Self-referencing edge rejected: ${edge.fromExpId}`);
  }
  const allowedRelations = VALID_EDGE_RELATIONS[edge.edgeClass];
  if (!allowedRelations || !allowedRelations.has(edge.relationKind)) {
    throw new Error(`Invalid (edgeClass, relationKind) pair: (${edge.edgeClass}, ${edge.relationKind})`);
  }
  db.prepare(
    'INSERT OR IGNORE INTO experience_edges ' +
      '(from_exp_id, to_exp_id, edge_class, relation_kind, witness_group, created_version) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    edge.fromExpId,
    edge.toExpId,
    edge.edgeClass,
    edge.relationKind,
    edge.witnessGroup,
    edge.createdVersion,
  );
}

function bumpScopeVersion(db: DatabaseSync, scopeKey: string, txVersion: number): void {
  db.prepare(
    'INSERT INTO scope_versions (scope_key, version, updated_version) VALUES (?, 1, ?) ' +
      'ON CONFLICT(scope_key) DO UPDATE SET version = scope_versions.version + 1, updated_version = excluded.updated_version ' +
      'WHERE scope_versions.updated_version <> excluded.updated_version',
  ).run(scopeKey, txVersion);
}

function writeBranchSync(db: DatabaseSync, branchId: string, head: HostHead, version: number): void {
  const currentInstance = db.prepare("SELECT value FROM store_meta WHERE key = 'store_instance_id'").get();
  if (currentInstance?.value !== head.storeInstanceId) {
    throw persistenceError('STORE_INSTANCE_MISMATCH', 'The ledger instance changed before the memory transaction.');
  }
  db.prepare(
    'INSERT INTO branch_sync ' +
      '(branch_id, synced_generation, synced_revision_seq, synced_revision_token, last_auth_epoch, updated_version) ' +
      'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(branch_id) DO UPDATE SET ' +
      'synced_generation = excluded.synced_generation, synced_revision_seq = excluded.synced_revision_seq, ' +
      'synced_revision_token = excluded.synced_revision_token, last_auth_epoch = excluded.last_auth_epoch, ' +
      'updated_version = excluded.updated_version',
  ).run(branchId, head.generation, head.revisionSeq, head.revisionToken, head.authEpoch, version);
}

function collectRetiredHostSources(
  db: DatabaseSync,
  branchId: string,
  head: HostHead,
  invalidated: Map<string, InvalidationReason>,
): void {
  const retired = db.prepare(
    'SELECT e.id, e.host_generation, e.host_mid FROM experiences e ' +
      'LEFT JOIN branch_sync s ON s.branch_id = e.branch_id ' +
      'LEFT JOIN chat_message_index m ON m.branch_id = e.branch_id AND m.generation = ? AND m.mid = e.host_mid ' +
      'WHERE e.branch_id = ? AND e.invalidated = 0 AND (' +
      "(e.host_mid IS NOT NULL AND (e.host_generation IS NOT ? OR m.mid IS NULL)) OR " +
      "(e.host_mid IS NULL AND e.long_term_scope = 'branch' AND COALESCE(e.host_generation, s.synced_generation, 1) < ?))",
  ).all(head.generation, branchId, head.generation, head.generation);
  for (const row of retired) {
    const id = String(row.id);
    if (!invalidated.has(id)) {
      invalidated.set(id, row.host_mid === null || row.host_generation !== head.generation ? 'reset' : 'truncate');
    }
  }
}

// ============================================================================
// User Card Facts Extraction & Synchronous Projection
// ============================================================================

function unquote(value: string): string {
  const trimmed = value.trim();
  const quoted = /^(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|'([^']+)')$/u.exec(trimmed);
  return (quoted?.slice(1).find((part) => part !== undefined) ?? trimmed).trim();
}

function normalizeFactTerm(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function buildTopicKey(kind: 'boundary' | 'preference', rawValue: string): string | null {
  const term = normalizeFactTerm(unquote(rawValue.trim().replace(/了$/u, '')));
  if (
    !/[\p{L}\p{N}]/u.test(term) ||
    term.length > 80 ||
    /(?:如果|假如|的话|是不是|可以吗|好吗|对吗|[“”「」『』"])/u.test(term)
  ) {
    return null;
  }
  return `${kind}:${term}`;
}

function extractFactFromClause(
  clause: string,
  knownFacts: Map<string, unknown>,
  correcting: boolean,
): { factKey: string; value: unknown } | null {
  if (DISPUTED_NAME_CLAUSE.test(clause) && typeof knownFacts.get('name') === 'string') {
    return { factKey: 'name', value: null };
  }
  const deniedName = /^我(?:其实|现在)?不叫(.+)$/u.exec(clause);
  if (
    deniedName &&
    typeof knownFacts.get('name') === 'string' &&
    normalizeFactTerm(unquote(deniedName[1])) === normalizeFactTerm(String(knownFacts.get('name')))
  ) {
    return { factKey: 'name', value: null };
  }

  const nameMatch =
    /^(?:我(?:现在|其实|改)?叫(?![了过着])|我的(?:名字|称呼)是|请叫我|你(?:可以|就)叫我)(.+)$/u.exec(
      clause,
    ) ?? (correcting ? /^叫我(.+)$/u.exec(clause) : null);
  if (nameMatch) {
    const candidate = unquote(nameMatch[1].replace(/(?:就(?:好|行)|吧)$/u, ''));
    if (
      /^[\p{L}\p{N}][\p{L}\p{N} _·-]{0,23}$/u.test(candidate) &&
      !/^(?:你|他|她|大家)(?:去|来|过来|回|别|先|不要|起床|帮|拿)/u.test(candidate) &&
      !/(?:是不是|可以吗|好吗|对吗)$/u.test(candidate)
    ) {
      return { factKey: 'name', value: candidate };
    }
  }

  const prefMatch = /^我(?:其实|现在)?(不再喜欢|不喜欢|讨厌|更喜欢|喜欢)(.+)$/u.exec(clause);
  if (prefMatch) {
    const key = buildTopicKey('preference', prefMatch[2]);
    if (key) {
      return { factKey: key, value: prefMatch[1] === '喜欢' || prefMatch[1] === '更喜欢' };
    }
  }

  const boundaryMatch =
    /^(?:我的边界是(?:请)?不要|请不要|我(?:现在)?不再接受|我(?:现在)?不(?:接受|允许|想被))(.+)$/u.exec(
      clause,
    );
  if (boundaryMatch) {
    const key = buildTopicKey('boundary', boundaryMatch[1]);
    if (key) {
      return { factKey: key, value: true };
    }
  }

  const allowedMatch = /^我现在(?:可以接受|接受|允许)(.+)$/u.exec(clause);
  if (allowedMatch) {
    const key = buildTopicKey('boundary', allowedMatch[1]);
    if (key && knownFacts.get(key) === true) {
      return { factKey: key, value: false };
    }
  }

  return null;
}

export function loadVisibleUserCardFacts(
  db: DatabaseSync,
  limits: ReturnType<typeof buildBranchLineageLimits>,
  states: ReturnType<typeof resolveEffectiveStates>,
): RecallUserCardFact[] {
  const branchIds = [...limits.keys()];
  if (branchIds.length === 0) return [];
  const placeholders = branchIds.map(() => '?').join(', ');
  const lineageRank = new Map(branchIds.map((id, i) => [id, i]));
  const rows = db
    .prepare(
      'SELECT branch_id, fact_key, value_json, source_exp_id, occurred_at FROM user_card_facts ' +
        `WHERE branch_id IN (${placeholders}) AND invalidated = 0 ORDER BY occurred_at ASC, rowid ASC`,
    )
    .all(...branchIds);
  rows.sort((a, b) => lineageRank.get(String(b.branch_id))! - lineageRank.get(String(a.branch_id))!);
  const map = new Map<string, RecallUserCardFact>();
  for (const row of rows) {
    const limit = limits.get(String(row.branch_id))!;
    const occurredAt = Number(row.occurred_at);
    const sourceExpId = String(row.source_exp_id);
    if (occurredAt < limit.from || occurredAt > limit.to || states.get(sourceExpId)?.status !== 'active') continue;
    try {
      const factKey = String(row.fact_key);
      const value = JSON.parse(String(row.value_json)) as unknown;
      if (value === null) map.delete(factKey);
      else map.set(factKey, { factKey, value, sourceExpId, occurredAt });
    } catch {
      // ignore corrupt json
    }
  }
  return [...map.values()];
}

function loadLatestUserCardFactValues(
  db: DatabaseSync,
  branchId: string,
  state: ReturnType<typeof loadActiveStateForBranch>,
  viewpoint: number,
): Map<string, unknown> {
  const limits = buildBranchLineageLimits(state.branches, branchId, viewpoint);
  const visible = filterVisibleExperiences(state.experiences, limits, 'user');
  const states = resolveEffectiveStates(visible, state.edges);
  return new Map(loadVisibleUserCardFacts(db, limits, states).map((fact) => [fact.factKey, fact.value]));
}

function extractUserCardFacts(
  quote: string,
  topic: string | null,
  action: VerifiedProposal['action'],
  knownFacts: Map<string, unknown>,
): Array<{ factKey: string; value: unknown }> {
  const extracted: Array<{ factKey: string; value: unknown }> = [];
  const parts = quote.split(SENTENCE_SEPARATORS);

  for (let i = 0; i < parts.length; i += 2) {
    const sentence = parts[i].trim();
    if (!/[\p{L}\p{N}\p{S}]/u.test(sentence)) continue;
    const delimiter = parts[i + 1] ?? '';
    if (/[?？]/u.test(delimiter)) continue;

    let correcting = false;
    for (const rawClause of sentence.split(/[,，;；:：]/u)) {
      const clause = rawClause.trim();
      if (!clause || GREETING_CLAUSE.test(clause)) continue;
      if (CORRECTION_CLAUSE.test(clause)) {
        correcting = true;
        continue;
      }
      const match = extractFactFromClause(clause, knownFacts, correcting);
      if (!match) break;
      knownFacts.set(match.factKey, match.value);
      extracted.push(match);
    }
  }

  if (extracted.length === 0 && topic && (action === 'record' || action === 'correct')) {
    const normTopic = normalizeFactTerm(topic);
    if (normTopic) {
      const factKey = `topic:${normTopic}`;
      knownFacts.set(factKey, quote);
      extracted.push({ factKey, value: quote });
    }
  }

  return extracted;
}

function projectUserCardFacts(
  db: DatabaseSync,
  branchId: string,
  exp: Experience,
  proposal: VerifiedProposal,
  knownFacts: Map<string, unknown>,
): string[] {
  if (exp.subject !== 'user') return [];
  if (proposal.action !== 'record' && proposal.action !== 'correct') return [];

  const facts = extractUserCardFacts(exp.quote, proposal.topic, proposal.action, knownFacts);
  if (facts.length === 0) return [];

  const stmt = db.prepare(
    'INSERT INTO user_card_facts (id, branch_id, fact_key, value_json, source_exp_id, occurred_at, invalidated) ' +
      'VALUES (?, ?, ?, ?, ?, ?, 0)',
  );
  const keys: string[] = [];
  for (let i = 0; i < facts.length; i++) {
    const { factKey, value } = facts[i];
    const factId = `card:${sha256Hex(`${branchId}\0${exp.id}\0${factKey}\0${i}`)}`;
    stmt.run(factId, branchId, factKey, JSON.stringify(value), exp.id, exp.occurredAt);
    keys.push(factKey);
  }
  return keys;
}

function listPreservedIndependentIds(db: DatabaseSync, branchId: string): string[] {
  const rows = db
    .prepare(
      "SELECT id FROM experiences WHERE branch_id = ? AND invalidated = 0 AND origin_kind = 'mcp_independent'",
    )
    .all(branchId);
  return rows.map((row) => String(row.id));
}

// ============================================================================
// Public Ledger Operations
// ============================================================================

export async function commitProposals(
  facade: PersistenceFacade,
  input: ProposeInput,
  head: HostHead,
): Promise<ProposeResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const currentAuthEpoch = head.authEpoch;
  const requestPayload = {
    branchId,
    subject: input.subject,
    anchorText: input.anchorText,
    proposals: input.proposals,
    expectedEvidenceVersion: input.expectedEvidenceVersion,
    anchorId: input.anchorId,
    originKind: input.originKind,
    hostGeneration: input.hostGeneration ?? null,
    hostMid: input.hostMid ?? null,
    hostPosition: input.hostPosition ?? null,
    occurredAt: input.occurredAt,
    knownAtUser: input.knownAtUser,
    knownAtCat: input.knownAtCat,
    longTermScope: input.longTermScope ?? null,
    realTimeMs: input.realTimeMs,
    parentBranchId: input.parentBranchId,
    forkStoryTurn: input.forkStoryTurn,
    additionalEdges: input.additionalEdges,
  };
  function sortObjectKeys(_key: string, value: unknown): unknown {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new TypeError('Request numbers must be finite.');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  }
  let inputSha256: string;
  try {
    inputSha256 = sha256Hex(JSON.stringify(requestPayload, sortObjectKeys));
  } catch {
    return {
      accepted: false,
      code: 'INVALID_INPUT',
      reason: 'Request contents must be JSON serializable.',
      evidenceVersion: await facade.memory.readEvidenceVersion(),
    };
  }
  const nowIso = new Date().toISOString();

  try {
    const result = await facade.memory.commitLedgerTx(
      (tx) => {
        input.signal?.throwIfAborted();
        const currentVersion = readCurrentVersionBeforeTx(tx.db, tx.evidenceVersion);
        if (input.authorized === false) {
          throw new TxAbortOutcome({
            accepted: false,
            code: 'AUTH_REVOKED',
            reason: 'Caller authorization is revoked.',
            evidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }

        // 1. Check receipts(source, request_id) for idempotent replay or ID_CONFLICT
        const existingReceipt = tx.db
          .prepare(
            'SELECT input_sha256, auth_epoch, evidence_version, result_json ' +
              'FROM receipts WHERE source = ? AND request_id = ?',
          )
          .get(input.source, input.requestId);

        if (existingReceipt) {
          if (Number(existingReceipt.auth_epoch) !== currentAuthEpoch) {
            throw new TxAbortOutcome({
              accepted: false,
              code: 'AUTH_REVOKED',
              reason: 'Authorization has changed since the original receipt.',
              evidenceVersion: currentVersion,
            } satisfies ProposeResult);
          }
          if (String(existingReceipt.input_sha256) !== inputSha256) {
            throw new TxAbortOutcome({
              accepted: false,
              code: 'ID_CONFLICT',
              reason: `Request ID "${input.requestId}" already committed with different input content.`,
              evidenceVersion: currentVersion,
            } satisfies ProposeResult);
          }

          const stored = JSON.parse(String(existingReceipt.result_json)) as Extract<
            ProposeResult,
            { accepted: true }
          >;
          throw new TxAbortOutcome({
            ...stored,
            replay: true,
          } satisfies ProposeResult);
        }

        // 3. Explicit expectedEvidenceVersion CAS check
        if (
          input.expectedEvidenceVersion !== undefined &&
          input.expectedEvidenceVersion !== currentVersion
        ) {
          throw new TxAbortOutcome({
            accepted: false,
            code: 'VERSION_CONFLICT',
            reason: `Expected evidenceVersion ${input.expectedEvidenceVersion}, current is ${currentVersion}.`,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }

        // 4. Ensure branch exists & load current ledger state
        const branchError = ensureBranchRecord(
          tx.db,
          branchId,
          input.parentBranchId,
          input.forkStoryTurn,
          nowIso,
        );
        if (branchError) {
          throw new TxAbortOutcome({
            accepted: false,
            code: 'SCOPE_VIOLATION',
            reason: branchError,
            evidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }
        const state = loadActiveStateForBranch(tx.db, branchId);

        // 6. Determine anchor & story turn coordinates
        const maxTurnRow = tx.db
          .prepare('SELECT COALESCE(MAX(occurred_at), 0) AS max_turn FROM experiences WHERE branch_id = ?')
          .get(branchId);
        const branchRow = tx.db
          .prepare('SELECT fork_story_turn FROM branches WHERE branch_id = ?')
          .get(branchId);
        const forkTurn =
          branchRow && branchRow.fork_story_turn !== null ? Number(branchRow.fork_story_turn) : 0;
        const maxTurn = Math.max(forkTurn, Number(maxTurnRow?.max_turn ?? 0));
        const defaultOriginKind: OriginKind =
          input.originKind ??
          (input.hostMid ? 'desktop_chat' : input.source.startsWith('mcp:') ? 'mcp_independent' : 'derived');
        const defaultScope: LongTermScope =
          input.longTermScope ??
          (defaultOriginKind === 'mcp_independent' ? 'character_independent' : 'branch');

        const anchorId = input.anchorId ??
          `${defaultOriginKind === 'mcp_independent' ? 'mcp' : 'anchor'}:${sha256Hex(
            `${branchId}\0${input.source}\0${input.requestId}`,
          )}`;
        const anchorRow = tx.db.prepare('SELECT * FROM experiences WHERE id = ?').get(anchorId);
        const existingAnchor = anchorRow ? mapExperienceRow(anchorRow) : undefined;
        const occurredAt = input.occurredAt ?? existingAnchor?.occurredAt ?? maxTurn + 1;
        const realTimeMs = input.realTimeMs ?? existingAnchor?.realTimeMs ?? Date.now();
        const hostGeneration = input.hostMid != null || defaultScope === 'branch'
          ? input.hostGeneration ?? head.generation
          : input.hostGeneration ?? null;
        if (!isStoryTurn(occurredAt) || occurredAt < forkTurn || !isStoryTurn(realTimeMs) ||
            !isKnowledgeTurn(input.knownAtUser, occurredAt) || !isKnowledgeTurn(input.knownAtCat, occurredAt) ||
            (hostGeneration !== null && hostGeneration !== head.generation) ||
            (input.hostPosition != null && !isStoryTurn(input.hostPosition)) ||
            typeof anchorId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(anchorId)) {
          throw new TxAbortOutcome({
            accepted: false,
            code: 'INVALID_INPUT',
            reason: 'Anchor ID, occurredAt, knownAt, or host coordinates are invalid.',
            evidenceVersion: currentVersion,
          } satisfies ProposeResult);
        }

        const defaultKnownUser =
          input.knownAtUser !== undefined
            ? input.knownAtUser
            : occurredAt;
        const defaultKnownCat =
          input.knownAtCat !== undefined
            ? input.knownAtCat
            : occurredAt;

        const createdExperiences: Experience[] = [];
        const createdEdges: ExperienceEdge[] = [];

        let anchorExp: Experience;
        if (existingAnchor) {
          const matchesHost = existingAnchor.hostMid === (input.hostMid ?? null) &&
            (existingAnchor.hostGeneration === hostGeneration ||
              (existingAnchor.hostGeneration === null && input.hostGeneration == null && input.hostMid == null));
          if (existingAnchor.invalidated || existingAnchor.branchId !== branchId ||
              existingAnchor.authEpoch !== currentAuthEpoch ||
              existingAnchor.eventType !== (input.subject === 'user' ? 'user_utterance' : 'assistant_utterance') ||
              existingAnchor.quote !== input.anchorText || existingAnchor.subject !== input.subject || !matchesHost ||
              existingAnchor.occurredAt !== occurredAt ||
              (input.hostPosition != null && existingAnchor.hostPosition !== input.hostPosition) ||
              (input.originKind !== undefined && existingAnchor.originKind !== defaultOriginKind) ||
              (input.longTermScope !== undefined && existingAnchor.longTermScope !== defaultScope) ||
              (input.realTimeMs !== undefined && existingAnchor.realTimeMs !== realTimeMs) ||
              (input.knownAtUser !== undefined && existingAnchor.knownAtUser !== input.knownAtUser) ||
              (input.knownAtCat !== undefined && existingAnchor.knownAtCat !== input.knownAtCat)) {
            throw new TxAbortOutcome({
              accepted: false,
              code: 'SCOPE_VIOLATION',
              reason: 'Anchor ID belongs to an incompatible, retired, or inaccessible original.',
              evidenceVersion: currentVersion,
            } satisfies ProposeResult);
          }
          anchorExp = existingAnchor;
        } else {
          anchorExp = {
            id: anchorId,
            branchId,
            originKind: defaultOriginKind,
            sourceActor: input.source,
            subject: input.subject,
            eventType: input.subject === 'user' ? 'user_utterance' : 'assistant_utterance',
            quote: input.anchorText,
            topic: null,
            targetStatus: null,
            hostGeneration,
            hostMid: input.hostMid ?? null,
            hostPosition: input.hostPosition ?? null,
            occurredAt,
            knownAtUser: defaultKnownUser,
            knownAtCat: defaultKnownCat,
            realTimeMs,
            authEpoch: currentAuthEpoch,
            longTermScope: defaultScope,
            createdVersion: tx.evidenceVersion,
            invalidated: false,
            invalidatedVersion: null,
            invalidatedReason: null,
          };
        }

        // Run deterministic proposal verification under BEGIN IMMEDIATE.
        const verification = verifyProposals(
          input.proposals,
          {
            source: input.source,
            branchId,
            subject: input.subject,
            anchorText: input.anchorText,
            anchorId,
            anchor: {
              id: anchorId,
              branchId,
              text: anchorExp.quote,
              subject: anchorExp.subject,
              occurredAt: anchorExp.occurredAt,
              knownAtUser: anchorExp.knownAtUser,
              knownAtCat: anchorExp.knownAtCat,
            },
            viewpoint: anchorExp.occurredAt,
            additionalEdges: input.additionalEdges,
            expectedEvidenceVersion: input.expectedEvidenceVersion,
          },
          {
            branchId,
            branches: state.branches,
            experiences: state.experiences,
            edges: state.edges,
            evidenceVersion: currentVersion,
          },
        );

        if (!verification.accepted) {
          throw new TxAbortOutcome({
            accepted: false,
            code: verification.code,
            reason: verification.reason,
            evidenceVersion: currentVersion,
            ...(verification.code === 'VERSION_CONFLICT'
              ? { currentEvidenceVersion: currentVersion }
              : {}),
            ...(verification.proposalIndex !== undefined
              ? { proposalIndex: verification.proposalIndex }
              : {}),
          } satisfies ProposeResult);
        }

        if (!existingAnchor) {
          insertExperienceRow(tx.db, anchorExp);
          createdExperiences.push(anchorExp);
        }
        // 7. Insert proposed experiences, typed edges, and user_card_facts projections
        const visibleMap = new Map(state.experiences.map((e) => [e.id, e]));
        const knownFacts = loadLatestUserCardFactValues(tx.db, branchId, state, anchorExp.occurredAt);
        const projectedFactKeys = new Set<string>();
        const experienceIds: string[] = [];

        for (const proposal of verification.proposals) {
          const expId = `exp:${sha256Hex(
            JSON.stringify([
              branchId,
              anchorExp.id,
              proposal.subject,
              proposal.action,
              proposal.targetId,
              proposal.evidenceQuote,
            ]),
          )}`;
          const targetExp = proposal.targetId ? visibleMap.get(proposal.targetId) : undefined;

          const eventType: ExperienceEventType =
            proposal.action === 'record'
              ? 'fact'
              : proposal.action === 'commitment'
                ? 'commitment'
                : proposal.action === 'cancel'
                  ? 'cancel'
                  : proposal.action === 'fulfill'
                    ? 'fulfill'
                    : proposal.action === 'correct'
                      ? 'correction'
                      : 'link_note';

          const targetStatus: TargetStatus | null =
            proposal.action === 'commitment'
              ? 'active'
              : proposal.action === 'cancel'
                ? 'cancelled'
                : proposal.action === 'fulfill'
                  ? 'fulfilled'
                  : null;

          // Respect partner knowledge boundaries on derived target updates.
          const propKnownUser =
            proposal.subject === 'user'
              ? anchorExp.knownAtUser
              : targetExp && targetExp.knownAtUser === null
                ? null
                : anchorExp.knownAtUser;
          const propKnownCat =
            proposal.subject === 'cat'
              ? anchorExp.knownAtCat
              : targetExp && targetExp.knownAtCat === null
                ? null
                : anchorExp.knownAtCat;

          const expOriginKind: OriginKind =
            anchorExp.originKind === 'mcp_independent' &&
            (proposal.action === 'record' || proposal.action === 'commitment')
              ? 'mcp_independent'
              : anchorExp.originKind === 'mcp_independent' && proposal.targetId === null
                ? 'mcp_independent'
                : anchorExp.originKind === 'desktop_chat'
                  ? 'derived'
                  : anchorExp.originKind;

          const expScope: LongTermScope =
            input.longTermScope ??
            (expOriginKind === 'mcp_independent' ? 'character_independent' : 'branch');

          const newExp: Experience = {
            id: expId,
            branchId,
            originKind: expOriginKind,
            sourceActor: input.source,
            subject: proposal.subject,
            eventType,
            quote: proposal.evidenceQuote,
            topic: proposal.topic,
            targetStatus,
            hostGeneration: anchorExp.hostMid !== null || expScope === 'branch'
              ? anchorExp.hostGeneration ?? head.generation
              : null,
            hostMid: anchorExp.hostMid,
            hostPosition: anchorExp.hostPosition,
            occurredAt: anchorExp.occurredAt,
            knownAtUser: propKnownUser,
            knownAtCat: propKnownCat,
            realTimeMs,
            authEpoch: currentAuthEpoch,
            longTermScope: expScope,
            createdVersion: tx.evidenceVersion,
            invalidated: false,
            invalidatedVersion: null,
            invalidatedReason: null,
          };

          const prior = visibleMap.get(expId);
          if (prior) {
            const priorEdges = state.edges.filter((edge) => edge.fromExpId === expId);
            if (prior.topic !== newExp.topic || prior.longTermScope !== newExp.longTermScope ||
                prior.originKind !== newExp.originKind || prior.authEpoch !== currentAuthEpoch ||
                priorEdges.length !== (1 + Number(proposal.targetId !== null) + (input.additionalEdges?.length ?? 0)) ||
                !input.additionalEdges?.every((extra) => priorEdges.some((edge) =>
                  edge.toExpId === extra.toExpId && edge.edgeClass === extra.edgeClass &&
                  edge.relationKind === extra.relationKind && edge.witnessGroup === (extra.witnessGroup ?? 0)
                )) && (input.additionalEdges?.length ?? 0) > 0) {
              throw new TxAbortOutcome({
                accepted: false,
                code: 'ID_CONFLICT',
                reason: 'This original already has an incompatible derived experience.',
                evidenceVersion: currentVersion,
              } satisfies ProposeResult);
            }
            experienceIds.push(prior.id);
            continue;
          }
          if (tx.db.prepare('SELECT 1 FROM experiences WHERE id = ?').get(expId)) {
            throw new TxAbortOutcome({
              accepted: false,
              code: 'ID_CONFLICT',
              reason: 'This derived experience was retired and cannot be republished.',
              evidenceVersion: currentVersion,
            } satisfies ProposeResult);
          }
          insertExperienceRow(tx.db, newExp);
          createdExperiences.push(newExp);
          experienceIds.push(newExp.id);

          // Provenance hard_proof edge to anchor
          const provenanceEdge: ExperienceEdge = {
            fromExpId: newExp.id,
            toExpId: anchorExp.id,
            edgeClass: 'hard_proof',
            relationKind: 'provenance',
            witnessGroup: 0,
            createdVersion: tx.evidenceVersion,
          };
          insertEdgeRow(tx.db, provenanceEdge);
          createdEdges.push(provenanceEdge);

          // Additional typed edge to target
          if (proposal.targetId !== null) {
            const targetEdge: ExperienceEdge =
              proposal.action === 'cancel' || proposal.action === 'fulfill'
                ? {
                    fromExpId: newExp.id,
                    toExpId: proposal.targetId,
                    edgeClass: 'effect',
                    relationKind: 'status_change',
                    witnessGroup: 0,
                    createdVersion: tx.evidenceVersion,
                  }
                : proposal.action === 'correct'
                  ? {
                      fromExpId: newExp.id,
                      toExpId: proposal.targetId,
                      edgeClass: 'effect',
                      relationKind: 'correction',
                      witnessGroup: 0,
                      createdVersion: tx.evidenceVersion,
                    }
                  : {
                      fromExpId: newExp.id,
                      toExpId: proposal.targetId,
                      edgeClass: 'soft_link',
                      relationKind: 'semantic_link',
                      witnessGroup: 0,
                      createdVersion: tx.evidenceVersion,
                    };
            insertEdgeRow(tx.db, targetEdge);
            createdEdges.push(targetEdge);
          }

          if (input.additionalEdges) {
            for (const extra of input.additionalEdges) {
              const extraEdge: ExperienceEdge = {
                fromExpId: newExp.id,
                toExpId: extra.toExpId,
                edgeClass: extra.edgeClass,
                relationKind: extra.relationKind,
                witnessGroup: extra.witnessGroup ?? 0,
                createdVersion: tx.evidenceVersion,
              };
              insertEdgeRow(tx.db, extraEdge);
              createdEdges.push(extraEdge);
            }
          }

          // Synchronous user_card_facts projection (strictly user subject only)
          const projected = projectUserCardFacts(tx.db, branchId, newExp, proposal, knownFacts);
          for (const key of projected) {
            projectedFactKeys.add(key);
          }
        }

        // 8. Update scope_versions & persist idempotent receipt
        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
        writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);
        if (projectedFactKeys.size > 0) {
          bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
        }

        const acceptedResult: Extract<ProposeResult, { accepted: true }> = {
          accepted: true,
          replay: false,
          evidenceVersion: tx.evidenceVersion,
          branchId,
          anchorId: anchorExp.id,
          experienceIds,
          experiences: createdExperiences,
          edges: createdEdges,
          projectedFactKeys: Array.from(projectedFactKeys),
        };

        tx.db
          .prepare(
            'INSERT INTO receipts (source, request_id, branch_id, input_sha256, auth_epoch, evidence_version, result_json, created_at) ' +
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            input.source,
            input.requestId,
            branchId,
            inputSha256,
            currentAuthEpoch,
            tx.evidenceVersion,
            JSON.stringify(acceptedResult),
            nowIso,
          );

        input.signal?.throwIfAborted();
        return acceptedResult;
      },
      {
        source: input.source,
        branchId,
        opKind: 'propose',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as ProposeResult;
    }
    throw err;
  }
}

export async function applyMemoryMutation(
  facade: PersistenceFacade,
  input: MutateMemoryInput,
  head: HostHead,
): Promise<MutateMemoryResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const source = input.source ?? 'desktop';
  const nowIso = new Date().toISOString();

  try {
    const result = await facade.memory.commitLedgerTx(
      (tx) => {
        const currentVersion = readCurrentVersionBeforeTx(tx.db, tx.evidenceVersion);
        if (
          input.expectedEvidenceVersion !== undefined &&
          input.expectedEvidenceVersion !== currentVersion
        ) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'VERSION_CONFLICT',
            reason: `Expected evidenceVersion ${input.expectedEvidenceVersion}, current is ${currentVersion}.`,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies MutateMemoryResult);
        }

        const branchError = ensureBranchRecord(tx.db, branchId, undefined, undefined, nowIso);
        if (branchError) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'INVALID_INPUT',
            reason: branchError,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies MutateMemoryResult);
        }

        const activeRows = tx.db
          .prepare(
            'SELECT id, origin_kind, host_generation, host_mid, host_position ' +
              'FROM experiences WHERE branch_id = ? AND invalidated = 0',
          )
          .all(branchId);

        const removedMidSet = new Set(input.removedMids ?? []);
        const directInvalidated = new Map<string, InvalidationReason>();
        const reason: InvalidationReason = input.kind;

        for (const row of activeRows) {
          const id = String(row.id);
          const originKind = String(row.origin_kind) as OriginKind;
          const hostMid = row.host_mid === null ? null : String(row.host_mid);
          const hostGen = row.host_generation === null ? null : Number(row.host_generation);
          const hostPos = row.host_position === null ? null : Number(row.host_position);

          // Independent MCP long-term facts are never invalidated directly by chat edit/truncate/regenerate.
          if (originKind === 'mcp_independent' && hostMid === null) {
            continue;
          }

          if (hostMid !== null && removedMidSet.has(hostMid)) {
            directInvalidated.set(id, reason);
            continue;
          }

          if (input.kind === 'edit' || input.kind === 'regenerate') {
            if (
              input.ordinal !== undefined &&
              hostPos === input.ordinal &&
              (input.hostGeneration === undefined || hostGen === input.hostGeneration)
            ) {
              directInvalidated.set(id, reason);
            }
          } else if (input.kind === 'truncate') {
            if (
              input.fromOrdinal !== undefined &&
              hostPos !== null &&
              hostPos >= input.fromOrdinal &&
              (input.hostGeneration === undefined || hostGen === input.hostGeneration)
            ) {
              directInvalidated.set(id, reason);
            }
          }
        }

        collectRetiredHostSources(tx.db, branchId, head, directInvalidated);
        const allInvalidated = collectCascade(tx.db, directInvalidated);
        const invalidatedExperienceIds = applyExperienceInvalidations(tx.db, tx.evidenceVersion, allInvalidated);

        let replacementExpId: string | undefined;
        if (input.replacement && input.replacement.collectionEligible) {
          const rep = input.replacement;
          const subject: SubjectRole = rep.role === 'user' ? 'user' : 'cat';
          replacementExpId = `${rep.mid}:${subject}`;
          const maxTurn = Number(
            tx.db
              .prepare('SELECT COALESCE(MAX(occurred_at), 0) AS max_turn FROM experiences WHERE branch_id = ?')
              .get(branchId)?.max_turn ?? 0,
          );
          const occurredAt = rep.occurredAt ?? maxTurn + 1;
          if (!isStoryTurn(occurredAt)) {
            throw new TxAbortOutcome({
              applied: false,
              code: 'INVALID_INPUT',
              reason: 'Replacement occurredAt must be a non-negative safe integer.',
              evidenceVersion: currentVersion,
              currentEvidenceVersion: currentVersion,
            } satisfies MutateMemoryResult);
          }
          const repExp: Experience = {
            id: replacementExpId,
            branchId,
            originKind: 'desktop_chat',
            sourceActor: source,
            subject,
            eventType: rep.role === 'user' ? 'user_utterance' : 'assistant_utterance',
            quote: rep.text,
            topic: null,
            targetStatus: null,
            hostGeneration: rep.hostGeneration,
            hostMid: rep.mid,
            hostPosition: rep.ordinal,
            occurredAt,
            knownAtUser: occurredAt,
            knownAtCat: occurredAt,
            realTimeMs: rep.createdAt ? Date.parse(rep.createdAt) || Date.now() : Date.now(),
            authEpoch: rep.authEpoch,
            longTermScope: 'branch',
            createdVersion: tx.evidenceVersion,
            invalidated: false,
            invalidatedVersion: null,
            invalidatedReason: null,
          };
          const priorRow = tx.db.prepare('SELECT * FROM experiences WHERE id = ?').get(repExp.id);
          if (!priorRow) insertExperienceRow(tx.db, repExp);
          else {
            const prior = mapExperienceRow(priorRow);
            if (prior.invalidated || prior.branchId !== branchId || prior.hostGeneration !== rep.hostGeneration ||
                prior.hostMid !== rep.mid || prior.quote !== rep.text || prior.subject !== subject) {
              throw new TxAbortOutcome({
                applied: false,
                code: 'INVALID_INPUT',
                reason: 'Replacement already exists with incompatible or retired evidence.',
                evidenceVersion: currentVersion,
                currentEvidenceVersion: currentVersion,
              } satisfies MutateMemoryResult);
            }
          }
        }

        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
        bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
        writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);

        return {
          applied: true,
          branchId,
          evidenceVersion: tx.evidenceVersion,
          invalidatedExperienceIds,
          preservedIndependentIds: listPreservedIndependentIds(tx.db, branchId),
          ...(replacementExpId ? { replacementExpId } : {}),
        } satisfies MutateMemoryResult;
      },
      {
        source,
        branchId,
        opKind: 'mutate',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as MutateMemoryResult;
    }
    throw err;
  }
}

export async function applyMemoryReset(
  facade: PersistenceFacade,
  input: ResetMemoryInput,
  head: HostHead,
): Promise<ResetMemoryResult> {
  const branchId = formatBranchId(input.characterId, input.partitionId, input.threadId);
  const source = input.source ?? 'desktop';
  const nowIso = new Date().toISOString();

  try {
    const result = await facade.memory.commitLedgerTx(
      (tx) => {
        const currentVersion = readCurrentVersionBeforeTx(tx.db, tx.evidenceVersion);
        if (
          input.expectedEvidenceVersion !== undefined &&
          input.expectedEvidenceVersion !== currentVersion
        ) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'VERSION_CONFLICT',
            reason: `Expected evidenceVersion ${input.expectedEvidenceVersion}, current is ${currentVersion}.`,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ResetMemoryResult);
        }

        const branchError = ensureBranchRecord(tx.db, branchId, undefined, undefined, nowIso);
        if (branchError) {
          throw new TxAbortOutcome({
            applied: false,
            code: 'INVALID_INPUT',
            reason: branchError,
            evidenceVersion: currentVersion,
            currentEvidenceVersion: currentVersion,
          } satisfies ResetMemoryResult);
        }

        const activeRows = tx.db
          .prepare(
            'SELECT id, origin_kind, host_generation, host_mid, long_term_scope ' +
              'FROM experiences WHERE branch_id = ? AND invalidated = 0',
          )
          .all(branchId);

        const directInvalidated = new Map<string, InvalidationReason>();
        for (const row of activeRows) {
          const id = String(row.id);
          const originKind = String(row.origin_kind) as OriginKind;
          const scope = String(row.long_term_scope) as LongTermScope;
          const hostGen = row.host_generation === null ? null : Number(row.host_generation);

          if (scope === 'character_independent' && row.host_mid === null) {
            continue;
          }
          if (
            input.newGeneration !== undefined &&
            hostGen !== null &&
            hostGen >= input.newGeneration
          ) {
            continue;
          }
          directInvalidated.set(id, 'reset');
        }

        collectRetiredHostSources(tx.db, branchId, head, directInvalidated);
        const allInvalidated = collectCascade(tx.db, directInvalidated);
        const invalidatedExperienceIds = applyExperienceInvalidations(tx.db, tx.evidenceVersion, allInvalidated);

        bumpScopeVersion(tx.db, `branch:${branchId}`, tx.evidenceVersion);
        bumpScopeVersion(tx.db, `card:${branchId}`, tx.evidenceVersion);
        writeBranchSync(tx.db, branchId, head, tx.evidenceVersion);

        return {
          applied: true,
          branchId,
          evidenceVersion: tx.evidenceVersion,
          invalidatedExperienceIds,
          preservedIndependentIds: listPreservedIndependentIds(tx.db, branchId),
        } satisfies ResetMemoryResult;
      },
      {
        source,
        branchId,
        opKind: 'mutate',
        createdAt: nowIso,
      },
    );

    return result.value;
  } catch (err) {
    if (err instanceof TxAbortOutcome) {
      return err.outcome as ResetMemoryResult;
    }
    throw err;
  }
}
