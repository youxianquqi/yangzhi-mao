import type { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../persistence/atomic-json.ts';
import { indexRecallSubstring } from '../persistence/recall-substring-index.ts';
import { extractSearchBigrams } from '../persistence/facade.ts';
import type { HostHead } from '../persistence/types.ts';
import { mapBranchRow, mapEdgeRow, mapExperienceRow, TxAbortOutcome } from './receipts.ts';
import type {
  BranchRecord,
  EdgeClass,
  Experience,
  ExperienceEdge,
  ExperienceEventType,
  LongTermScope,
  OriginKind,
  ProposeInput,
  ProposeResult,
  RelationKind,
  TargetStatus,
  VerifiedProposal,
} from './types.ts';
import { isKnowledgeTurn, isStoryTurn, VALID_EDGE_RELATIONS, verifyProposals } from './verify.ts';

const PROPOSAL_EVENT_TYPES: Record<VerifiedProposal['action'], ExperienceEventType> = {
  record: 'fact',
  commitment: 'commitment',
  revise_commitment: 'commitment',
  cancel: 'cancel',
  fulfill: 'fulfill',
  correct: 'correction',
  link: 'link_note',
  govern: 'link_note',
};

const PROPOSAL_TARGET_STATUSES: Partial<Record<VerifiedProposal['action'], TargetStatus>> = {
  commitment: 'active',
  revise_commitment: 'active',
  cancel: 'cancelled',
  fulfill: 'fulfilled',
};

export interface BranchLedgerState {
  branches: BranchRecord[];
  experiences: Experience[];
  edges: ExperienceEdge[];
  lineageBranchIds: string[];
}

export function loadActiveStateForBranch(
  db: DatabaseSync,
  branchId: string,
): BranchLedgerState {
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

export function insertExperienceRow(db: DatabaseSync, exp: Experience): void {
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
  indexRecallSubstring(db, exp.id, exp.branchId, exp.quote, exp.topic);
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

export function resolveOrCreateAnchor(
  db: DatabaseSync,
  branchId: string,
  input: ProposeInput,
  head: HostHead,
  txVersion: number,
  currentVersion: number,
  currentAuthEpoch: number,
): { anchorExp: Experience; isNewAnchor: boolean; realTimeMs: number } {
  const maxTurnRow = db
    .prepare('SELECT COALESCE(MAX(occurred_at), 0) AS max_turn FROM experiences WHERE branch_id = ?')
    .get(branchId);
  const branchRow = db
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

  const message = input.sourceMessage;
  if (message !== undefined) {
    if (input.anchorId !== undefined) {
      throw new TxAbortOutcome({
        accepted: false, code: 'INVALID_INPUT', reason: 'sourceMessage cannot be combined with anchorId.',
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
    const invalidPart = (['host', 'sessionId', 'messageId'] as const).find((key) => {
      const val = message?.[key];
      return typeof val !== 'string' || val.length === 0 || val.length > 256 || val.trim() !== val;
    });
    if (!message || invalidPart) {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'INVALID_INPUT',
        reason: invalidPart ? `Invalid sourceMessage.${invalidPart} coordinate.` : 'Invalid sourceMessage coordinates.',
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
  }
  const hostGeneration = input.hostMid != null || defaultScope === 'branch'
    ? input.hostGeneration ?? head.generation
    : input.hostGeneration ?? null;
  // An operation may be retried under a new request ID. Its original host message stays the same.
  const messageAnchor = message && 'hostmsg:' + sha256Hex(JSON.stringify([
    branchId, currentAuthEpoch, message.host, message.sessionId, message.messageId,
  ]));
  const hostMidAnchor = !messageAnchor && input.anchorId === undefined && input.hostMid != null
    ? 'hostmid:' + sha256Hex(JSON.stringify([
        branchId, currentAuthEpoch, hostGeneration, input.hostMid, input.subject,
      ]))
    : undefined;
  const canonicalMessageAnchor = Boolean(messageAnchor || hostMidAnchor);
  const anchorId = messageAnchor ?? hostMidAnchor ?? input.anchorId ??
    `${defaultOriginKind === 'mcp_independent' ? 'mcp' : 'anchor'}:${sha256Hex(
      `${branchId}\0${input.source}\0${input.requestId}`,
    )}`;
  const anchorRow = db.prepare('SELECT * FROM experiences WHERE id = ?').get(anchorId);
  const existingAnchor = anchorRow ? mapExperienceRow(anchorRow) : undefined;
  const occurredAt = canonicalMessageAnchor && existingAnchor
    ? existingAnchor.occurredAt
    : (input.occurredAt ?? existingAnchor?.occurredAt ?? maxTurn + 1);
  const realTimeMs = canonicalMessageAnchor && existingAnchor
    ? existingAnchor.realTimeMs
    : (input.realTimeMs ?? existingAnchor?.realTimeMs ?? Date.now());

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

  if (existingAnchor) {
    const matchesHost = existingAnchor.hostMid === (input.hostMid ?? null) &&
      (existingAnchor.hostGeneration === hostGeneration ||
        (existingAnchor.hostGeneration === null && input.hostGeneration == null && input.hostMid == null));
    const strictMetaMismatch = !canonicalMessageAnchor && (
      existingAnchor.occurredAt !== occurredAt ||
      (input.originKind !== undefined && existingAnchor.originKind !== defaultOriginKind) ||
      (input.longTermScope !== undefined && existingAnchor.longTermScope !== defaultScope) ||
      (input.realTimeMs !== undefined && existingAnchor.realTimeMs !== realTimeMs) ||
      (input.knownAtUser !== undefined && existingAnchor.knownAtUser !== input.knownAtUser) ||
      (input.knownAtCat !== undefined && existingAnchor.knownAtCat !== input.knownAtCat)
    );
    if (existingAnchor.invalidated || existingAnchor.branchId !== branchId ||
        existingAnchor.authEpoch !== currentAuthEpoch ||
        existingAnchor.eventType !== (input.subject === 'user' ? 'user_utterance' : 'assistant_utterance') ||
        existingAnchor.quote !== input.anchorText || existingAnchor.subject !== input.subject || !matchesHost ||
        (input.hostPosition != null && existingAnchor.hostPosition !== input.hostPosition) ||
        strictMetaMismatch) {
      throw new TxAbortOutcome({
        accepted: false,
        code: 'SCOPE_VIOLATION',
        reason: 'Anchor ID belongs to an incompatible, retired, or inaccessible original.',
        evidenceVersion: currentVersion,
      } satisfies ProposeResult);
    }
    return { anchorExp: existingAnchor, isNewAnchor: false, realTimeMs };
  }

  return {
    isNewAnchor: true,
    realTimeMs,
    anchorExp: {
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
      knownAtUser: input.knownAtUser !== undefined ? input.knownAtUser : occurredAt,
      knownAtCat: input.knownAtCat !== undefined ? input.knownAtCat : occurredAt,
      realTimeMs,
      authEpoch: currentAuthEpoch,
      longTermScope: defaultScope,
      createdVersion: txVersion,
      invalidated: false,
      invalidatedVersion: null,
      invalidatedReason: null,
    },
  };
}

export function verifyProposalBatch(
  input: ProposeInput,
  branchId: string,
  anchorExp: Experience,
  state: BranchLedgerState,
  currentVersion: number,
): VerifiedProposal[] {
  const verification = verifyProposals(
    input.proposals,
    {
      source: input.source,
      branchId,
      subject: input.subject,
      anchorText: input.anchorText,
      anchorId: anchorExp.id,
      anchor: {
        id: anchorExp.id,
        branchId,
        text: anchorExp.quote,
        subject: anchorExp.subject,
        occurredAt: anchorExp.occurredAt,
        knownAtUser: anchorExp.knownAtUser,
        knownAtCat: anchorExp.knownAtCat,
      },
      viewpoint: anchorExp.occurredAt,
      additionalEdges: input.additionalEdges,
      allowEmpty: input.capacityK !== undefined,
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

  return verification.proposals;
}

export function buildProposedExperience(
  branchId: string,
  input: ProposeInput,
  head: HostHead,
  anchorExp: Experience,
  proposal: VerifiedProposal,
  targetExp: Experience | undefined,
  txVersion: number,
  currentAuthEpoch: number,
  realTimeMs: number,
): Experience {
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
    (proposal.action === 'record' || proposal.action === 'commitment' || proposal.targetId === null)
      ? 'mcp_independent'
      : anchorExp.originKind === 'desktop_chat'
        ? 'derived'
        : anchorExp.originKind;

  const expScope: LongTermScope =
    input.longTermScope ??
    (expOriginKind === 'mcp_independent' ? 'character_independent' : 'branch');

  return {
    id: expId,
    branchId,
    originKind: expOriginKind,
    sourceActor: input.source,
    subject: proposal.subject,
    eventType: PROPOSAL_EVENT_TYPES[proposal.action],
    quote: proposal.evidenceQuote,
    topic: proposal.topic,
    targetStatus: PROPOSAL_TARGET_STATUSES[proposal.action] ?? null,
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
    createdVersion: txVersion,
    invalidated: false,
    invalidatedVersion: null,
    invalidatedReason: null,
  };
}

export function canReusePriorExperience(
  prior: Experience,
  newExp: Experience,
  stateEdges: readonly ExperienceEdge[],
  proposal: VerifiedProposal,
  additionalEdges: ProposeInput['additionalEdges'],
  currentAuthEpoch: number,
): boolean {
  const priorEdges = stateEdges.filter((edge) => edge.fromExpId === newExp.id);
  const expectedEdgeCount = 1 + Number(proposal.targetId !== null) + (additionalEdges?.length ?? 0);
  if (
    prior.longTermScope !== newExp.longTermScope ||
    prior.originKind !== newExp.originKind ||
    prior.authEpoch !== currentAuthEpoch ||
    priorEdges.length !== expectedEdgeCount
  ) {
    return false;
  }
  if (!additionalEdges?.length) return true;
  return additionalEdges.every((extra) =>
    priorEdges.some(
      (edge) =>
        edge.toExpId === extra.toExpId &&
        edge.edgeClass === extra.edgeClass &&
        edge.relationKind === extra.relationKind &&
        edge.witnessGroup === (extra.witnessGroup ?? 0),
    ),
  );
}


export type ReusableAnchorVariantResult =
  | { kind: 'none' }
  | { kind: 'unique'; experience: Experience }
  | { kind: 'ambiguous'; candidates: Experience[] };

/**
 * Reuses a unique existing derived experience under the same canonical anchor when
 * foreground/background extract a shorter or longer verbatim span of the same matter.
 * When multiple existing candidates match by containment under the same anchor, flags ambiguity
 * instead of silently creating a duplicate core item.
 */
export function findReusableAnchorVariant(
  anchorId: string,
  newExp: Experience,
  visibleExperiences: readonly Experience[],
  stateEdges: readonly ExperienceEdge[],
  proposal: VerifiedProposal,
  additionalEdges: ProposeInput['additionalEdges'],
  currentAuthEpoch: number,
): ReusableAnchorVariantResult {
  if (proposal.action === 'link' || proposal.action === 'govern') return { kind: 'none' };
  const expectedEdgeCount = 1 + Number(proposal.targetId !== null) + (additionalEdges?.length ?? 0);
  const candidates = visibleExperiences.filter((exp) => {
    if (exp.invalidated || exp.id === newExp.id) return false;
    if (
      exp.branchId !== newExp.branchId ||
      exp.subject !== newExp.subject ||
      exp.eventType !== newExp.eventType ||
      exp.longTermScope !== newExp.longTermScope ||
      exp.originKind !== newExp.originKind ||
      exp.authEpoch !== currentAuthEpoch
    ) {
      return false;
    }
    if (!exp.quote.includes(newExp.quote) && !newExp.quote.includes(exp.quote)) {
      return false;
    }
    const edges = stateEdges.filter((edge) => edge.fromExpId === exp.id);
    if (edges.length !== expectedEdgeCount) return false;
    const hasAnchor = edges.some(
      (edge) =>
        edge.toExpId === anchorId &&
        edge.edgeClass === 'hard_proof' &&
        edge.relationKind === 'provenance',
    );
    if (!hasAnchor) return false;
    if (proposal.targetId !== null) {
      const hasTarget = edges.some((edge) => edge.toExpId === proposal.targetId);
      if (!hasTarget) return false;
    }
    if (additionalEdges?.length) {
      const extraMatch = additionalEdges.every((extra) =>
        edges.some(
          (edge) =>
            edge.toExpId === extra.toExpId &&
            edge.edgeClass === extra.edgeClass &&
            edge.relationKind === extra.relationKind &&
            edge.witnessGroup === (extra.witnessGroup ?? 0),
        ),
      );
      if (!extraMatch) return false;
    }
    return true;
  });
  if (candidates.length === 1) return { kind: 'unique', experience: candidates[0] };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  return { kind: 'none' };
}

export function insertProposalEdges(
  db: DatabaseSync,
  newExpId: string,
  anchorId: string,
  proposal: VerifiedProposal,
  additionalEdges: ProposeInput['additionalEdges'],
  txVersion: number,
): ExperienceEdge[] {
  const edges: ExperienceEdge[] = [
    {
      fromExpId: newExpId,
      toExpId: anchorId,
      edgeClass: 'hard_proof',
      relationKind: 'provenance',
      witnessGroup: 0,
      createdVersion: txVersion,
    },
  ];

  if (proposal.targetId !== null) {
    const targetEdgeMeta: { edgeClass: EdgeClass; relationKind: RelationKind } =
      proposal.action === 'cancel' || proposal.action === 'fulfill'
        ? { edgeClass: 'effect', relationKind: 'status_change' }
        : proposal.action === 'correct'
          ? { edgeClass: 'effect', relationKind: 'correction' }
          : proposal.action === 'revise_commitment'
            ? { edgeClass: 'effect', relationKind: 'supersession' }
            : { edgeClass: 'soft_link', relationKind: 'semantic_link' };
    edges.push({
      fromExpId: newExpId,
      toExpId: proposal.targetId,
      ...targetEdgeMeta,
      witnessGroup: 0,
      createdVersion: txVersion,
    });
  }

  for (const extra of additionalEdges ?? []) {
    edges.push({
      fromExpId: newExpId,
      toExpId: extra.toExpId,
      edgeClass: extra.edgeClass,
      relationKind: extra.relationKind,
      witnessGroup: extra.witnessGroup ?? 0,
      createdVersion: txVersion,
    });
  }

  for (const edge of edges) {
    insertEdgeRow(db, edge);
  }
  return edges;
}
