import { CORRECTION_KINDS, IMPORTANCE_TIERS } from './types.ts';
import type {
  BranchLineageLimit,
  BranchRecord,
  EffectiveExperienceState,
  EffectiveStatus,
  EdgeClass,
  Experience,
  ExperienceEdge,
  ProposalAction,
  MemoryProposalPolicy,
  CorrectionKind,
  ProposalEmotion,
  ProposalUserCardFact,
  RelationKind,
  SubjectRole,
  VerifiedProposal,
  VerifyContext,
  VerifyRejectionCode,
  VerifyResult,
  VerifyState,
} from './types.ts';

const VALID_ACTIONS = new Set<ProposalAction>([
  'record',
  'commitment',
  'revise_commitment',
  'cancel',
  'fulfill',
  'correct',
  'link',
  'govern',
]);

const ALLOWED_FIELDS = new Set([
  'action',
  'targetId',
  'evidenceQuote',
  'ambiguous',
  'reason',
  'topic',
  'subject',
  'userCardFacts',
  'emotions',
  'memory',
  'correctionKind',
]);

const MAX_PROPOSALS_PER_BATCH = 24;
const MAX_CARD_FACTS_PER_PROPOSAL = 24;
const MAX_EMOTIONS_PER_PROPOSAL = 8;
const MAX_EMOTION_CATEGORY_CHARS = 32;
const EMOTION_CATEGORY_PATTERN = /^[\p{L}\p{N}_:-]{1,32}$/u;
const MAX_FACT_KEY_CHARS = 128;
const MAX_QUOTE_CHARS = 8192;
const MAX_REASON_CHARS = 512;
const MAX_TOPIC_CHARS = 72;

const SOURCE_PATTERN = /^(?:desktop|mcp:[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

// Bare dismissals lack an auditable target reference regardless of model confidence.
const BARE_DISMISSAL_PATTERN =
  /^(?:那就算了|那就这样吧|算了吧?|那算了|随便吧|随你吧|不用了|没关系了|never\s+mind|forget\s+it)$/iu;
const LEADING_FILLER_PATTERN =
  /^(?:(?:[嗯呃额唔啊哦噢喔欸诶哎唉呣])+[\s\p{P}~]*|(?:well|um|uh|oh)(?=[\s\p{P}~])[\s\p{P}~]+)/iu;
const BARE_PRONOUN_PATTERN = /^[我你您他她它牠祂其这這那谁誰啥]$/u;

export const VALID_EDGE_RELATIONS: Record<EdgeClass, ReadonlySet<RelationKind>> = {
  hard_proof: new Set(['provenance', 'causal_parent']),
  effect: new Set(['status_change', 'correction', 'supersession']),
  soft_link: new Set(['semantic_link']),
};

function normalizeAuthorizationQuote(quote: string): string {
  let text = quote.normalize('NFKC').replace(/^[\s\p{P}~]+|[\s\p{P}~]+$/gu, '');
  while (LEADING_FILLER_PATTERN.test(text)) text = text.replace(LEADING_FILLER_PATTERN, '');
  return text;
}

export function isStoryTurn(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isKnowledgeTurn(value: unknown, occurredAt: number): boolean {
  return value === undefined || value === null || (isStoryTurn(value) && value >= occurredAt);
}

const COMMITMENT_UPDATES = new Set<ProposalAction>(['revise_commitment', 'cancel', 'fulfill']);
const STATE_MUTATING_ACTIONS = new Set<ProposalAction>([...COMMITMENT_UPDATES, 'correct', 'govern']);
const BARE_DISMISSAL_BLOCKED_ACTIONS = new Set<ProposalAction>([
  'cancel',
  'fulfill',
  'correct',
  'commitment',
  'revise_commitment',
  'govern',
]);

function isMemoryPolicy(value: unknown): value is MemoryProposalPolicy {
  if (!isPlainRecord(value) || Object.keys(value).length === 0) return false;
  return Object.entries(value).every(([key, entry]) => {
    switch (key) {
      case 'importanceTier':
        return IMPORTANCE_TIERS.some((tier) => tier === entry);
      case 'snapshotPriority':
        return isStoryTurn(entry) && entry <= 100;
      case 'coverageLevel':
        return isStoryTurn(entry) && entry <= 2;
      case 'coverageKey':
        return typeof entry === 'string' && entry.trim() === entry && entry.length > 0 && entry.length <= 128;
      case 'pin':
      case 'suppressInSnapshot':
      case 'removeFromCore':
      case 'requestCore':
        return typeof entry === 'boolean';
      default:
        return false;
    }
  }) && !(value.removeFromCore && (value.requestCore || value.pin || value.importanceTier === 'pinned')) &&
    !(value.pin === false && value.importanceTier === 'pinned');
}

function reject(
  code: VerifyRejectionCode,
  reason: string,
  proposalIndex?: number,
): VerifyResult {
  return proposalIndex === undefined
    ? { accepted: false, code, reason }
    : { accepted: false, code, reason, proposalIndex };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    IDENTIFIER_PATTERN.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function isBoundedNonEmptyText(value: unknown, maxChars: number): value is string {
  return typeof value === 'string' && value.length <= maxChars && value.trim().length > 0;
}

function isJsonSerializableValue(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonSerializableValue(item, depth + 1));
  if (isPlainRecord(value)) {
    return Object.values(value).every((item) => isJsonSerializableValue(item, depth + 1));
  }
  return false;
}

function parseUserCardFacts(
  rawFacts: unknown,
  subject: SubjectRole,
  proposalIndex: number,
):
  | { ok: true; facts: ProposalUserCardFact[] | undefined }
  | { ok: false; rejection: VerifyResult } {
  if (rawFacts === undefined) {
    return { ok: true, facts: undefined };
  }
  if (!Array.isArray(rawFacts) || rawFacts.length > MAX_CARD_FACTS_PER_PROPOSAL) {
    return {
      ok: false,
      rejection: reject(
        'INVALID_INPUT',
        `Proposal userCardFacts must be an array of at most ${MAX_CARD_FACTS_PER_PROPOSAL} entries.`,
        proposalIndex,
      ),
    };
  }
  if (subject !== 'user' && rawFacts.length > 0) {
    return {
      ok: false,
      rejection: reject(
        'OWNERSHIP_MISMATCH',
        'userCardFacts can only be declared on "user" subject proposals.',
        proposalIndex,
      ),
    };
  }
  const facts: ProposalUserCardFact[] = [];
  for (const entry of rawFacts) {
    if (!isPlainRecord(entry)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'Each userCardFacts entry must be a plain object.', proposalIndex),
      };
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'factKey' && key !== 'value') {
        return {
          ok: false,
          rejection: reject('INVALID_INPUT', `Unexpected userCardFacts field: ${key}`, proposalIndex),
        };
      }
    }
    if (typeof entry.factKey !== 'string') {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'userCardFacts factKey must be a non-empty string.', proposalIndex),
      };
    }
    const factKey = entry.factKey.trim();
    if (factKey.length === 0 || factKey.length > MAX_FACT_KEY_CHARS || Object.hasOwn(Object.prototype, factKey)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'userCardFacts factKey is invalid or exceeds length limit.', proposalIndex),
      };
    }
    if (!('value' in entry) || entry.value === undefined || !isJsonSerializableValue(entry.value)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'userCardFacts value must be JSON-serializable (use null to clear).', proposalIndex),
      };
    }
    facts.push({ factKey, value: entry.value });
  }
  return { ok: true, facts };
}

function isUnitIntervalNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function parseProposalEmotions(
  rawEmotions: unknown,
  proposalIndex: number,
):
  | { ok: true; emotions: ProposalEmotion[] | undefined }
  | { ok: false; rejection: VerifyResult } {
  if (rawEmotions === undefined) {
    return { ok: true, emotions: undefined };
  }
  if (!Array.isArray(rawEmotions) || rawEmotions.length > MAX_EMOTIONS_PER_PROPOSAL) {
    return {
      ok: false,
      rejection: reject(
        'INVALID_INPUT',
        `Proposal emotions must be an array of at most ${MAX_EMOTIONS_PER_PROPOSAL} entries.`,
        proposalIndex,
      ),
    };
  }
  const emotions: ProposalEmotion[] = [];
  const seenCategories = new Set<string>();
  for (const entry of rawEmotions) {
    if (!isPlainRecord(entry)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'Each emotions entry must be a plain object.', proposalIndex),
      };
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'category' && key !== 'intensity' && key !== 'confidence') {
        return {
          ok: false,
          rejection: reject('INVALID_INPUT', `Unexpected emotions field: ${key}`, proposalIndex),
        };
      }
    }
    if (typeof entry.category !== 'string') {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'emotions category must be a non-empty string.', proposalIndex),
      };
    }
    const category = entry.category.trim();
    if (
      category.length === 0 ||
      category.length > MAX_EMOTION_CATEGORY_CHARS ||
      !EMOTION_CATEGORY_PATTERN.test(category) ||
      Object.hasOwn(Object.prototype, category)
    ) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'emotions category must be a valid short label.', proposalIndex),
      };
    }
    const normalizedKey = category.normalize('NFKC').toLowerCase();
    if (seenCategories.has(normalizedKey)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', `Duplicate emotions category "${category}" in proposal.`, proposalIndex),
      };
    }
    seenCategories.add(normalizedKey);
    if (!isUnitIntervalNumber(entry.intensity) || !isUnitIntervalNumber(entry.confidence)) {
      return {
        ok: false,
        rejection: reject('INVALID_INPUT', 'emotions intensity and confidence must be finite numbers in [0, 1].', proposalIndex),
      };
    }
    emotions.push({ category, intensity: entry.intensity, confidence: entry.confidence });
  }
  return { ok: true, emotions };
}

/**
 * Computes ancestor lineage turn bounds [from, to] for visibility filtering.
 */
export function buildBranchLineageLimits(
  branches: readonly BranchRecord[],
  targetBranchId: string,
  viewpointCutoff: number = Number.MAX_SAFE_INTEGER,
): Map<string, BranchLineageLimit> {
  const limits = new Map<string, BranchLineageLimit>();
  if (!Number.isFinite(viewpointCutoff) || viewpointCutoff < 0) {
    return limits;
  }

  const byId = new Map<string, BranchRecord>();
  for (const branch of branches) {
    byId.set(branch.branchId, branch);
  }
  const target = byId.get(targetBranchId);

  let cursor: string | null = targetBranchId;
  let cutoff = viewpointCutoff;
  const visited = new Set<string>();

  while (cursor !== null) {
    if (visited.has(cursor)) {
      return new Map();
    }
    visited.add(cursor);

    const branch = byId.get(cursor);
    if (branch && (branch.hidden || branch.characterId !== target?.characterId ||
        branch.partitionId !== target?.partitionId)) return new Map();
    if (!branch) {
      // Allow querying a brand-new root branch before its first persisted commit.
      if (cursor === targetBranchId && limits.size === 0) {
        limits.set(cursor, { branchId: cursor, from: 0, to: cutoff });
        break;
      }
      return new Map();
    }

    if (branch.parentBranchId !== null) {
      const forkTurn = branch.forkStoryTurn;
      if (forkTurn === null || !Number.isSafeInteger(forkTurn) || forkTurn < 0) {
        return new Map();
      }
      limits.set(cursor, { branchId: cursor, from: forkTurn, to: cutoff });
      cutoff = Math.min(cutoff, forkTurn);
    } else {
      limits.set(cursor, { branchId: cursor, from: 0, to: cutoff });
    }

    cursor = branch.parentBranchId;
  }

  return limits;
}

/**
 * Filters active experiences by branch lineage, fork_story_turn bounds, and subject knowledge time.
 */
export function filterVisibleExperiences(
  experiences: readonly Experience[],
  lineageLimits: ReadonlyMap<string, BranchLineageLimit>,
  subject: SubjectRole,
  activeGenerationByBranch?: ReadonlyMap<string, number>,
): Experience[] {
  if (lineageLimits.size === 0) return [];
  const visible: Experience[] = [];
  for (const exp of experiences) {
    if (exp.invalidated) continue;
    const limit = lineageLimits.get(exp.branchId);
    if (!limit) continue;
    if (!isStoryTurn(exp.occurredAt) || exp.occurredAt < limit.from || exp.occurredAt > limit.to) continue;

    const knownAt = subject === 'user' ? exp.knownAtUser : exp.knownAtCat;
    if (!isStoryTurn(knownAt) || knownAt < exp.occurredAt || knownAt > limit.to) continue;

    if (
      activeGenerationByBranch &&
      exp.longTermScope === 'branch' &&
      exp.hostGeneration !== null
    ) {
      const expectedGen = activeGenerationByBranch.get(exp.branchId);
      if (expectedGen !== undefined && exp.hostGeneration !== expectedGen) continue;
    }

    visible.push(exp);
  }
  return visible;
}

/**
 * Checks whether an experience has at least one complete hard_proof witness group
 * (or requires no hard_proof parent) within the visible experience set.
 */
export function hasCompleteHardProof(
  expId: string,
  visibleIds: ReadonlySet<string>,
  edges: readonly ExperienceEdge[],
): boolean {
  return collectCompleteHardProofs(visibleIds, edges).has(expId);
}

/** Project effects only after their targets and at least one witness group are visible. */
export function projectVisibleExperienceStates(
  visible: readonly Experience[],
  edges: readonly ExperienceEdge[],
) {
  const proofs = collectCompleteHardProofs(new Set(visible.map((exp) => exp.id)), edges, true);
  return {
    proofs,
    states: resolveEffectiveStates(visible.filter((exp) => proofs.has(exp.id)), edges),
  };
}

/** Select one complete, non-cyclic witness per provable experience. */
export function collectCompleteHardProofs(
  visibleIds: ReadonlySet<string>,
  edges: readonly ExperienceEdge[],
  requireEffectTargets = false,
): Map<string, readonly string[]> {
  interface Witness {
    childId: string;
    parents: Set<string>;
    remaining: number;
  }
  const proofs = new Map<string, Map<number, Witness>>();
  for (const edge of edges) {
    if (edge.edgeClass !== 'hard_proof' || !visibleIds.has(edge.fromExpId)) continue;
    let groups = proofs.get(edge.fromExpId);
    if (!groups) proofs.set(edge.fromExpId, groups = new Map());
    let witness = groups.get(edge.witnessGroup);
    if (!witness) {
      witness = { childId: edge.fromExpId, parents: new Set(), remaining: 0 };
      groups.set(edge.witnessGroup, witness);
    }
    witness.parents.add(edge.toExpId);
  }
  if (requireEffectTargets) {
    for (const edge of edges) {
      if (edge.edgeClass !== 'effect' || !visibleIds.has(edge.fromExpId)) continue;
      let groups = proofs.get(edge.fromExpId);
      if (!groups) {
        groups = new Map([[0, { childId: edge.fromExpId, parents: new Set(), remaining: 0 }]]);
        proofs.set(edge.fromExpId, groups);
      }
      for (const witness of groups.values()) witness.parents.add(edge.toExpId);
    }
  }
  const dependents = new Map<string, Witness[]>();
  const complete = new Map<string, readonly string[]>();
  const queue: string[] = [];
  for (const id of visibleIds) {
    const groups = proofs.get(id);
    if (!groups) {
      complete.set(id, []);
      queue.push(id);
      continue;
    }
    for (const witness of groups.values()) {
      if ([...witness.parents].some((parent) => !visibleIds.has(parent))) continue;
      witness.remaining = witness.parents.size;
      for (const parent of witness.parents) {
        let outgoing = dependents.get(parent);
        if (!outgoing) dependents.set(parent, outgoing = []);
        outgoing.push(witness);
      }
    }
  }
  for (let i = 0; i < queue.length; i++) {
    for (const witness of dependents.get(queue[i]) ?? []) {
      witness.remaining--;
      if (witness.remaining === 0 && !complete.has(witness.childId)) {
        complete.set(witness.childId, [...witness.parents]);
        queue.push(witness.childId);
      }
    }
  }
  return complete;
}

/**
 * Resolves effective experience states along visible typed `effect` edges
 * (`status_change`, `correction`, `supersession`), accounting for witness completeness.
 */
export function resolveEffectiveStates(
  visibleExperiences: readonly Experience[],
  visibleEdges: readonly ExperienceEdge[],
): Map<string, EffectiveExperienceState> {
  const byId = new Map<string, Experience>();
  const visibleIds = new Set<string>();
  for (const exp of visibleExperiences) {
    byId.set(exp.id, exp);
    visibleIds.add(exp.id);
  }

  // Determine which visible nodes have an intact hard_proof witness closure (transitively).
  const complete = collectCompleteHardProofs(visibleIds, visibleEdges);

  // Build effect graph: source(fromExpId) -> target(toExpId)
  const outgoingEffects = new Map<string, ExperienceEdge[]>();
  const incomingCount = new Map<string, number>();
  for (const exp of visibleExperiences) {
    outgoingEffects.set(exp.id, []);
    incomingCount.set(exp.id, 0);
  }

  for (const edge of visibleEdges) {
    if (edge.edgeClass !== 'effect') continue;
    if (!byId.has(edge.fromExpId) || !byId.has(edge.toExpId)) continue;
    outgoingEffects.get(edge.fromExpId)!.push(edge);
    incomingCount.set(edge.toExpId, (incomingCount.get(edge.toExpId) ?? 0) + 1);
  }

  // Evaluate leaves (nodes with no incoming effects) back toward originals.
  // Actually, a change node (cancel/correction) has outgoing effect edges TO target and
  // zero incoming effects unless it was itself corrected/cancelled!
  // So evaluate nodes with 0 incoming effects first, then propagate to targets.
  const incomingResolved = new Map<
    string,
    Array<{
      source: Experience;
      edge: ExperienceEdge;
      sourceState: EffectiveExperienceState;
    }>
  >();
  for (const exp of visibleExperiences) {
    incomingResolved.set(exp.id, []);
  }

  const ready: string[] = [];
  for (const exp of visibleExperiences) {
    if ((incomingCount.get(exp.id) ?? 0) === 0) {
      ready.push(exp.id);
    }
  }

  const states = new Map<string, EffectiveExperienceState>();
  for (let i = 0; i < ready.length; i++) {
    const id = ready[i];
    const exp = byId.get(id)!;
    const state = computeNodeState(
      exp,
      complete.has(id),
      incomingResolved.get(id)!,
    );
    states.set(id, state);

    for (const edge of outgoingEffects.get(id)!) {
      incomingResolved.get(edge.toExpId)!.push({
        source: exp,
        edge,
        sourceState: state,
      });
      const remaining = (incomingCount.get(edge.toExpId) ?? 0) - 1;
      incomingCount.set(edge.toExpId, remaining);
      if (remaining === 0) {
        ready.push(edge.toExpId);
      }
    }
  }

  // Cycle fallback
  for (const exp of visibleExperiences) {
    if (!states.has(exp.id)) {
      states.set(exp.id, {
        expId: exp.id,
        status: 'unknown',
        latestVersionExpId: exp.id,
        sourceExpIds: [exp.id],
      });
    }
  }

  return states;
}

function edgeOutcome(source: Experience, edge: ExperienceEdge): EffectiveStatus {
  if (edge.relationKind === 'correction') return 'corrected';
  if (edge.relationKind === 'supersession') return 'superseded';
  return source.targetStatus ?? 'active';
}

function computeNodeState(
  exp: Experience,
  complete: boolean,
  incoming: ReadonlyArray<{
    source: Experience;
    edge: ExperienceEdge;
    sourceState: EffectiveExperienceState;
  }>,
): EffectiveExperienceState {
  if (!complete) {
    return {
      expId: exp.id,
      status: 'unknown',
      latestVersionExpId: exp.id,
      sourceExpIds: [exp.id],
    };
  }

  const sourceIds = new Set<string>([exp.id]);
  let latestOccurredAt = -1;
  let latestVersion = -1;
  let latestExpId = exp.id;
  const latestOutcomes = new Set<EffectiveStatus>();
  const latestVersionIds = new Set<string>();
  let contingent = false;

  for (const { source, edge, sourceState } of incoming) {
    for (const sid of sourceState.sourceExpIds) {
      sourceIds.add(sid);
    }
    // If a modifying experience itself was cancelled or superseded, its effect does not apply.
    if (edge.relationKind !== 'supersession' && sourceState.latestVersionExpId !== source.id &&
        sourceState.status === 'superseded') {
      continue;
    }
    if (edge.relationKind !== 'supersession' && sourceState.status === 'cancelled' &&
        source.targetStatus !== 'cancelled') {
      continue;
    }

    const cmp =
      source.occurredAt - latestOccurredAt ||
      source.createdVersion - latestVersion;
    if (cmp < 0) continue;

    if (cmp > 0) {
      latestOccurredAt = source.occurredAt;
      latestVersion = source.createdVersion;
      latestExpId = exp.id;
      latestOutcomes.clear();
      latestVersionIds.clear();
      contingent = false;
    }

    if (sourceState.status === 'unknown' || sourceState.status === 'conflict') {
      contingent = true;
    } else {
      const outcome = edgeOutcome(source, edge);
      latestOutcomes.add(outcome);
      if (outcome === 'corrected' || outcome === 'superseded') {
        latestExpId = sourceState.latestVersionExpId;
        latestVersionIds.add(latestExpId);
      } else if (outcome === 'cancelled' || outcome === 'fulfilled') {
        latestExpId = source.id;
      }
    }
  }

  const baseStatus: EffectiveStatus = exp.targetStatus ?? 'active';
  const status: EffectiveStatus = contingent
    ? 'unknown'
    : latestOutcomes.size > 1 || latestVersionIds.size > 1
      ? 'conflict'
      : (latestOutcomes.values().next().value ?? baseStatus);

  return {
    expId: exp.id,
    status,
    latestVersionExpId: status === 'conflict' || status === 'unknown' ? exp.id : latestExpId,
    sourceExpIds: Array.from(sourceIds),
  };
}

/**
 * Pure deterministic proposal validator.
 * Checks verbatim contiguous quote containment in anchorText, ambiguous flag,
 * bare dismissal interception, subject ownership, target uniqueness, and ledger state.
 */
export function verifyProposals(
  rawProposals: unknown,
  context: VerifyContext,
  state?: VerifyState,
): VerifyResult {
  if (!isValidIdentifier(context.branchId)) {
    return reject('SCOPE_VIOLATION', 'Invalid branchId in proposal context.');
  }
  if (!SOURCE_PATTERN.test(context.source)) {
    return reject('SCOPE_VIOLATION', 'Invalid source actor in proposal context.');
  }
  if (context.subject !== 'user' && context.subject !== 'cat') {
    return reject('INVALID_INPUT', 'Subject must be "user" or "cat".');
  }
  if (context.source.startsWith('mcp:') && context.subject !== 'user') {
    return reject(
      'OWNERSHIP_MISMATCH',
      'External MCP proposals cannot act on behalf of the "cat" subject.',
    );
  }
  if (context.anchorText.trim().length === 0) {
    return reject('INVALID_INPUT', 'anchorText must be a non-empty string.');
  }
  if (context.anchor) {
    if (
      context.anchor.branchId !== context.branchId ||
      context.anchor.text !== context.anchorText ||
      context.anchor.subject !== context.subject
    ) {
      return reject('SCOPE_VIOLATION', 'VerifyAnchor does not match context scope or text.');
    }
    const { occurredAt, knownAtUser, knownAtCat } = context.anchor;
    if (!isStoryTurn(occurredAt) || !isKnowledgeTurn(knownAtUser, occurredAt) ||
        !isKnowledgeTurn(knownAtCat, occurredAt)) {
      return reject('INVALID_INPUT', 'Anchor occurredAt and knownAt values are inconsistent.');
    }
  }
  if (context.viewpoint !== undefined && !isStoryTurn(context.viewpoint)) {
    return reject('INVALID_INPUT', 'viewpoint must be a non-negative safe integer.');
  }
  if (context.additionalEdges !== undefined && !state) {
    return reject('INVALID_INPUT', 'additionalEdges require a verified ledger state.');
  }
  if (
    context.expectedEvidenceVersion !== undefined &&
    (!Number.isSafeInteger(context.expectedEvidenceVersion) ||
      context.expectedEvidenceVersion < 0)
  ) {
    return reject('INVALID_INPUT', 'expectedEvidenceVersion must be a non-negative integer.');
  }

  if (!Array.isArray(rawProposals) || (!context.allowEmpty && rawProposals.length === 0)) {
    return reject('INVALID_INPUT', 'proposals must be a non-empty array.');
  }
  if (rawProposals.length > MAX_PROPOSALS_PER_BATCH) {
    return reject(
      'INVALID_INPUT',
      `proposals batch exceeds maximum of ${MAX_PROPOSALS_PER_BATCH}.`,
    );
  }

  const parsed: VerifiedProposal[] = [];
  const mutatingTargets = new Set<string>();
  const batchKeys = new Set<string>();
  const anchorIsBareDismissal = BARE_DISMISSAL_PATTERN.test(normalizeAuthorizationQuote(context.anchorText));

  for (let i = 0; i < rawProposals.length; i++) {
    const raw = rawProposals[i];
    if (!isPlainRecord(raw)) {
      return reject('INVALID_INPUT', 'Each proposal must be a plain object.', i);
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_FIELDS.has(key)) {
        return reject('INVALID_INPUT', `Unexpected proposal field: ${key}`, i);
      }
    }

    const action = raw.action;
    if (typeof action !== 'string' || !VALID_ACTIONS.has(action as ProposalAction)) {
      return reject('INVALID_INPUT', `Invalid proposal action: ${String(action)}`, i);
    }
    const typedAction = action as ProposalAction;

    if (typeof raw.ambiguous !== 'boolean') {
      return reject('INVALID_INPUT', 'Proposal ambiguous field must be a boolean.', i);
    }
    if (raw.ambiguous === true) {
      return reject('AMBIGUOUS_PROPOSAL', 'Proposal marked as ambiguous cannot be admitted.', i);
    }

    if (!isBoundedNonEmptyText(raw.evidenceQuote, MAX_QUOTE_CHARS)) {
      return reject('INVALID_INPUT', 'Proposal evidenceQuote must be a non-empty string.', i);
    }
    const evidenceQuote = raw.evidenceQuote;

    if (!isBoundedNonEmptyText(raw.reason, MAX_REASON_CHARS)) {
      return reject('INVALID_INPUT', 'Proposal reason must be a non-empty string.', i);
    }
    const reason = raw.reason;

    let proposalSubject: SubjectRole = context.subject;
    if (raw.subject !== undefined) {
      if (raw.subject !== 'user' && raw.subject !== 'cat') {
        return reject('INVALID_INPUT', 'Invalid proposal subject.', i);
      }
      if (raw.subject !== context.subject) {
        return reject(
          'OWNERSHIP_MISMATCH',
          `Proposal subject "${raw.subject}" does not match context subject "${context.subject}".`,
          i,
        );
      }
      proposalSubject = raw.subject;
    }

    let topic: string | null = null;
    if (raw.topic !== undefined) {
      if (!isBoundedNonEmptyText(raw.topic, MAX_TOPIC_CHARS)) {
        return reject('INVALID_INPUT', 'Proposal topic must be a bounded non-empty string.', i);
      }
      if (!evidenceQuote.includes(raw.topic)) {
        return reject(
          'QUOTE_NOT_FOUND',
          'Proposal topic must appear verbatim inside evidenceQuote.',
          i,
        );
      }
      topic = raw.topic;
    }

    // Bare dismissal interception (e.g. "那就算了")
    if (BARE_DISMISSAL_BLOCKED_ACTIONS.has(typedAction)) {
      const normalizedQuote = normalizeAuthorizationQuote(evidenceQuote);
      if (BARE_DISMISSAL_PATTERN.test(normalizedQuote) || anchorIsBareDismissal ||
          (STATE_MUTATING_ACTIONS.has(typedAction) && BARE_PRONOUN_PATTERN.test(normalizedQuote))) {
        return reject(
          'BARE_DISMISSAL',
          `Bare dismissal "${evidenceQuote.trim()}" cannot authorize "${typedAction}".`,
          i,
        );
      }
    }

    // Contiguous verbatim quote containment in anchorText
    if (!context.anchorText.includes(evidenceQuote)) {
      return reject(
        'QUOTE_NOT_FOUND',
        'evidenceQuote must be a contiguous verbatim substring of anchorText.',
        i,
      );
    }

    // Target presence and uniqueness checks
    let targetId: string | null = null;
    if (typedAction === 'record' || typedAction === 'commitment') {
      if (raw.targetId !== null) {
        return reject(
          'INVALID_INPUT',
          `Proposal action "${typedAction}" requires targetId to be null.`,
          i,
        );
      }
    } else {
      if (!isValidIdentifier(raw.targetId)) {
        return reject(
          'TARGET_NOT_FOUND',
          `Proposal action "${typedAction}" requires a valid targetId.`,
          i,
        );
      }
      targetId = raw.targetId;
      if (STATE_MUTATING_ACTIONS.has(typedAction)) {
        if (mutatingTargets.has(targetId)) {
          return reject(
            'TARGET_CONFLICT',
            `Duplicate state-changing proposal for targetId "${targetId}" in the same batch.`,
            i,
          );
        }
        mutatingTargets.add(targetId);
      }
    }

    const parsedFacts = parseUserCardFacts(raw.userCardFacts, proposalSubject, i);
    if (!parsedFacts.ok) {
      return parsedFacts.rejection;
    }

    const parsedEmotions = parseProposalEmotions(raw.emotions, i);
    if (!parsedEmotions.ok) {
      return parsedEmotions.rejection;
    }

    const memory = raw.memory;
    if ((memory !== undefined && (!isMemoryPolicy(memory) || typedAction === 'link')) ||
        (typedAction === 'govern' && (proposalSubject !== 'user' || memory === undefined ||
          raw.userCardFacts !== undefined || raw.emotions !== undefined))) {
      return reject('INVALID_INPUT', 'Invalid memory policy or governance proposal.', i);
    }
    const correctionKind = raw.correctionKind as CorrectionKind | undefined;
    if (correctionKind !== undefined &&
        (typedAction !== 'correct' || !CORRECTION_KINDS.includes(correctionKind))) {
      return reject('INVALID_INPUT', 'correctionKind requires a valid correct proposal.', i);
    }

    const dedupeKey = `${typedAction}\0${targetId ?? ''}\0${evidenceQuote}`;
    if (batchKeys.has(dedupeKey)) {
      return reject('TARGET_CONFLICT', 'Duplicate proposal entry in the same batch.', i);
    }
    batchKeys.add(dedupeKey);

    parsed.push({
      action: typedAction,
      targetId,
      evidenceQuote,
      reason,
      topic,
      subject: proposalSubject,
      ...(parsedFacts.facts !== undefined ? { userCardFacts: parsedFacts.facts } : {}),
      ...(parsedEmotions.emotions !== undefined ? { emotions: parsedEmotions.emotions } : {}),
      ...(isMemoryPolicy(memory) ? { memory } : {}),
      ...(correctionKind !== undefined ? { correctionKind } : {}),
    });
  }

  // Stateful validation against branch lineage, ownership, effective status, and CAS version
  if (state) {
    if (state.branchId !== context.branchId) {
      return reject('SCOPE_VIOLATION', 'VerifyState branchId does not match context branchId.');
    }
    if (
      context.expectedEvidenceVersion !== undefined &&
      context.expectedEvidenceVersion !== state.evidenceVersion
    ) {
      return reject(
        'VERSION_CONFLICT',
        `Expected evidenceVersion ${context.expectedEvidenceVersion}, got ${state.evidenceVersion}.`,
      );
    }

    const lineageLimits = buildBranchLineageLimits(
      state.branches,
      context.branchId,
      context.viewpoint ?? Number.MAX_SAFE_INTEGER,
    );
    if (lineageLimits.size === 0) {
      return reject('SCOPE_VIOLATION', `Branch "${context.branchId}" is hidden or has invalid lineage.`);
    }

    const visible = filterVisibleExperiences(state.experiences, lineageLimits, context.subject);
    const visibleMap = new Map<string, Experience>();
    for (const exp of visible) {
      visibleMap.set(exp.id, exp);
    }
    const visibleEdges = state.edges.filter(
      (edge) => visibleMap.has(edge.fromExpId) &&
        (edge.edgeClass === 'hard_proof' || visibleMap.has(edge.toExpId)),
    );
    const effectiveStates = resolveEffectiveStates(visible, visibleEdges);

    const edgeKeys = new Set<string>();
    for (const extra of context.additionalEdges ?? []) {
      if (!isValidIdentifier(extra.toExpId) ||
          (extra.edgeClass !== 'hard_proof' && extra.edgeClass !== 'soft_link') ||
          !VALID_EDGE_RELATIONS[extra.edgeClass].has(extra.relationKind) ||
          (extra.witnessGroup !== undefined && !isStoryTurn(extra.witnessGroup)) ||
          (extra.edgeClass === 'soft_link' && (extra.witnessGroup ?? 0) !== 0)) {
        return reject('INVALID_INPUT', 'additionalEdges contain an invalid witness or relation.');
      }
      const targetState = effectiveStates.get(extra.toExpId);
      if (!targetState || targetState.status === 'unknown' || targetState.status === 'conflict') {
        return reject('SCOPE_VIOLATION', 'additionalEdges must target visible experiences with resolved proofs.');
      }
      const key = `${extra.toExpId}\0${extra.relationKind}`;
      if (edgeKeys.has(key) ||
          (extra.relationKind === 'provenance' && extra.toExpId === context.anchorId) ||
          (extra.relationKind === 'semantic_link' &&
            parsed.some((proposal) => proposal.action === 'link' && proposal.targetId === extra.toExpId))) {
        return reject('TARGET_CONFLICT', 'additionalEdges duplicate an existing proposal relation.');
      }
      edgeKeys.add(key);
    }

    for (let i = 0; i < parsed.length; i++) {
      const proposal = parsed[i];
      if (proposal.targetId === null) continue;

      const target = visibleMap.get(proposal.targetId);
      if (!target) {
        return reject(
          'TARGET_NOT_FOUND',
          `Target experience "${proposal.targetId}" does not exist or is not visible in scope.`,
          i,
        );
      }

      if (proposal.action === 'link') {
        continue;
      }

      // Subject ownership check for state-changing / correcting actions
      if (target.subject !== context.subject) {
        return reject(
          'OWNERSHIP_MISMATCH',
          `Subject "${context.subject}" cannot modify experience "${target.id}" owned by "${target.subject}".`,
          i,
        );
      }

      const currentState = effectiveStates.get(target.id);
      if (!currentState || currentState.status === 'unknown' || currentState.status === 'conflict') {
        return reject(
          'TARGET_INVALID_STATE',
          `Target experience "${target.id}" has unresolved or conflicting effective state.`,
          i,
        );
      }

      if (proposal.action === 'govern') continue;

      if (proposal.correctionKind === 'never_agreed' && target.eventType !== 'commitment') {
        return reject('TARGET_INVALID_STATE', 'never_agreed requires a commitment target.', i);
      }

      if (COMMITMENT_UPDATES.has(proposal.action)) {
        if (target.eventType !== 'commitment') {
          return reject(
            'TARGET_INVALID_STATE',
            `Action "${proposal.action}" can only target a commitment (got "${target.eventType}").`,
            i,
          );
        }
        if (currentState.status !== 'active') {
          return reject(
            'TARGET_INVALID_STATE',
            `Commitment "${target.id}" is already "${currentState.status}" and cannot be "${proposal.action}"ed.`,
            i,
          );
        }
      } else if (proposal.action === 'correct') {
        if (currentState.status !== 'active' && currentState.status !== 'cancelled' && currentState.status !== 'fulfilled') {
          return reject(
            'TARGET_INVALID_STATE',
            `Target "${target.id}" is in state "${currentState.status}" and cannot be corrected again directly.`,
            i,
          );
        }
      }

      const matchTopic = (target.topic ?? proposal.topic)?.normalize('NFKC').trim().toLowerCase();
      if (matchTopic && visible.some((candidate) =>
        candidate.id !== target.id &&
        candidate.subject === target.subject &&
        candidate.eventType === target.eventType &&
        candidate.topic?.normalize('NFKC').trim().toLowerCase() === matchTopic &&
        effectiveStates.get(candidate.id)?.status === 'active'
      )) {
        return reject('TARGET_CONFLICT', 'Multiple active targets share this topic in the visible scope.', i);
      }
    }
  }

  return { accepted: true, proposals: parsed };
}
