import type {
  BranchRecord,
  DegradedReason,
  EdgeClass,
  ExperienceEventType,
  HostHead,
  InvalidationReason,
  LongTermScope,
  OriginKind,
  RelationKind,
  StoredMessage,
  StructuredProfile,
  SubjectRole,
  TargetStatus,
} from '../persistence/types.ts';

export type {
  BranchRecord,
  DegradedReason,
  EdgeClass,
  ExperienceEventType,
  HostHead,
  InvalidationReason,
  LongTermScope,
  OriginKind,
  RelationKind,
  StoredMessage,
  StructuredProfile,
  SubjectRole,
  TargetStatus,
};

export interface Experience {
  id: string;
  branchId: string;
  originKind: OriginKind;
  sourceActor: string;
  subject: SubjectRole;
  eventType: ExperienceEventType;
  quote: string;
  topic: string | null;
  targetStatus: TargetStatus | null;
  hostGeneration: number | null;
  hostMid: string | null;
  hostPosition: number | null;
  occurredAt: number;
  knownAtUser: number | null;
  knownAtCat: number | null;
  realTimeMs: number;
  authEpoch: number;
  longTermScope: LongTermScope;
  createdVersion: number;
  invalidated: boolean;
  invalidatedVersion: number | null;
  invalidatedReason: InvalidationReason | null;
}

export interface ExperienceEdge {
  fromExpId: string;
  toExpId: string;
  edgeClass: EdgeClass;
  relationKind: RelationKind;
  witnessGroup: number;
  createdVersion: number;
}

export type ProposalAction =
  | 'record' | 'commitment' | 'revise_commitment' | 'cancel' | 'fulfill' | 'correct' | 'link' | 'govern';

export const IMPORTANCE_TIERS = ['pinned', 'boundary', 'relationship_turn', 'commitment', 'normal'] as const;
export type ImportanceTier = (typeof IMPORTANCE_TIERS)[number];
export const CORE_STATUSES = ['candidate', 'core', 'protected_core', 'archived_history'] as const;
export type CoreStatus = (typeof CORE_STATUSES)[number];
export const CORRECTION_KINDS = ['never_agreed', 'fact'] as const;
export type CorrectionKind = (typeof CORRECTION_KINDS)[number];

export interface MemoryProposalPolicy {
  importanceTier?: ImportanceTier;
  snapshotPriority?: number;
  coverageKey?: string;
  coverageLevel?: number;
  pin?: boolean;
  suppressInSnapshot?: boolean;
  removeFromCore?: boolean;
  requestCore?: boolean;
}

export interface ProposalUserCardFact {
  factKey: string;
  value: unknown;
}

export interface ProposalEmotion {
  category: string;
  intensity: number;
  confidence: number;
}

export interface Proposal {
  action: ProposalAction;
  targetId: string | null;
  evidenceQuote: string;
  ambiguous: boolean;
  reason: string;
  topic?: string;
  subject?: SubjectRole;
  userCardFacts?: readonly ProposalUserCardFact[];
  emotions?: readonly ProposalEmotion[];
  memory?: MemoryProposalPolicy;
  correctionKind?: CorrectionKind;
}

export interface VerifiedProposal {
  action: ProposalAction;
  targetId: string | null;
  evidenceQuote: string;
  reason: string;
  topic: string | null;
  subject: SubjectRole;
  userCardFacts?: readonly ProposalUserCardFact[];
  emotions?: readonly ProposalEmotion[];
  memory?: MemoryProposalPolicy;
  correctionKind?: CorrectionKind;
}

export type VerifyRejectionCode =
  | 'INVALID_INPUT'
  | 'AMBIGUOUS_PROPOSAL'
  | 'BARE_DISMISSAL'
  | 'QUOTE_NOT_FOUND'
  | 'OWNERSHIP_MISMATCH'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_CONFLICT'
  | 'TARGET_INVALID_STATE'
  | 'SCOPE_VIOLATION'
  | 'VERSION_CONFLICT';

export type VerifyResult =
  | {
      accepted: true;
      proposals: VerifiedProposal[];
    }
  | {
      accepted: false;
      code: VerifyRejectionCode;
      reason: string;
      proposalIndex?: number;
    };

export interface VerifyAnchor {
  id: string;
  branchId: string;
  text: string;
  subject: SubjectRole;
  occurredAt: number;
  knownAtUser?: number | null;
  knownAtCat?: number | null;
  realTimeMs?: number;
  hostGeneration?: number | null;
  hostMid?: string | null;
  hostPosition?: number | null;
}

export interface VerifyState {
  branchId: string;
  branches: readonly BranchRecord[];
  experiences: readonly Experience[];
  edges: readonly ExperienceEdge[];
  evidenceVersion: number;
}

export interface VerifyContext {
  source: string;
  branchId: string;
  subject: SubjectRole;
  anchorText: string;
  anchorId?: string;
  anchor?: VerifyAnchor;
  expectedEvidenceVersion?: number;
  viewpoint?: number;
  additionalEdges?: readonly AdditionalWitnessEdge[];
  allowEmpty?: boolean;
}

export interface BranchLineageLimit {
  branchId: string;
  from: number;
  to: number;
}

export type EffectiveStatus =
  | TargetStatus
  | 'corrected'
  | 'superseded'
  | 'conflict'
  | 'unknown';

export interface EffectiveExperienceState {
  expId: string;
  status: EffectiveStatus;
  latestVersionExpId: string;
  sourceExpIds: string[];
}

export type SufficiencyState = 'sufficient_exact' | 'sufficient_approx' | 'insufficient';

export interface RecallQuery {
  characterId: string;
  threadId: string;
  partitionId: string;
  subject: SubjectRole;
  query: string;
  viewpoint?: number;
  tokenBudget?: number;
  recentMessageLimit?: number;
  maxCandidates?: number;
  roleCoreChars?: number;
  provider?: string;
  model?: string;
  expectedAuthEpoch?: number;
  signal?: AbortSignal;
}

export type RecallMatchOrigin = 'fts' | 'bigram' | 'substring' | 'state_edge' | 'recent';

export interface RecallEvidenceItem {
  experience: Experience;
  effectiveStatus: EffectiveStatus;
  matchedBy: RecallMatchOrigin[];
  score: number;
  estimatedTokens: number;
  memoryId?: string;
  coreStatus?: CoreStatus;
  correctionKind?: CorrectionKind;
}

export interface RecallChatHit {
  mid: string;
  branchId: string;
  generation: number;
  ordinal: number;
  role: 'user' | 'assistant';
  text: string;
  matchedBy: ('fts' | 'bigram' | 'substring')[];
}

export interface RecallUserCardFact {
  factKey: string;
  value: unknown;
  sourceExpId: string;
  occurredAt: number;
}

export interface RecallEmotionBucket {
  subject: SubjectRole;
  category: string;
  intensity: number;
  confidence: number;
  sourceExpId: string;
  occurredAt: number;
  sampleCount: number;
}

export interface RetentionStateRecord {
  expId: string;
  branchId: string;
  activation: number;
  protected: boolean;
  protectionReason: string | null;
  lastReinforcedAt: number;
  updatedVersion: number;
}

export interface AssembledRoleCore {
  characterId: string;
  name: string;
  description: string;
  greeting: string;
  structuredProfile?: StructuredProfile;
  renderedText: string;
  estimatedTokens: number;
}

export interface RecallResult {
  status: 'verified' | 'degraded';
  degradedReason?: DegradedReason;
  sufficiency: SufficiencyState;
  missingRequiredMemoryIds?: string[];
  l2Topics?: string[];
  branchId: string;
  subject: SubjectRole;
  viewpoint: number;
  evidenceVersion: number;
  head: HostHead;
  roleCore: AssembledRoleCore;
  recentMessages: StoredMessage[];
  evidence: RecallEvidenceItem[];
  chatHits: RecallChatHit[];
  userCardFacts: RecallUserCardFact[];
  emotionSummary?: RecallEmotionBucket[];
  effectiveStates: Record<string, EffectiveExperienceState>;
  renderedContext: string;
  totalEstimatedTokens: number;
  tokenBudget: number;
}

export type ProposeRejectionCode =
  | VerifyRejectionCode
  | 'ID_CONFLICT'
  | 'AUTH_REVOKED';

export interface AdditionalWitnessEdge {
  toExpId: string;
  edgeClass: EdgeClass;
  relationKind: RelationKind;
  witnessGroup?: number;
}

export interface ProposeInput {
  characterId: string;
  threadId: string;
  partitionId: string;
  source: string;
  requestId: string;
  sourceMessage?: { host: string; sessionId: string; messageId: string };
  subject: SubjectRole;
  anchorText: string;
  proposals: readonly Proposal[] | unknown;
  capacityK?: number;
  expectedEvidenceVersion?: number;
  anchorId?: string;
  originKind?: OriginKind;
  hostGeneration?: number | null;
  hostMid?: string | null;
  hostPosition?: number | null;
  occurredAt?: number;
  knownAtUser?: number | null;
  knownAtCat?: number | null;
  longTermScope?: LongTermScope;
  realTimeMs?: number;
  authorized?: boolean;
  signal?: AbortSignal;
  parentBranchId?: string | null;
  forkStoryTurn?: number | null;
  additionalEdges?: readonly AdditionalWitnessEdge[];
  skipFence?: boolean;
}

export interface AffectedMemorySummary {
  experienceId: string;
  effectiveStatus: EffectiveStatus;
  latestVersionExpId: string;
  explanation: string;
  memoryId?: string;
  coreStatus?: CoreStatus;
  correctionKind?: CorrectionKind;
  capacityStatus?: 'full_all_protected';
  replacedMemoryId?: string;
}

export type ProposeResult =
  | {
      accepted: true;
      replay: boolean;
      evidenceVersion: number;
      branchId: string;
      anchorId: string;
      experienceIds: string[];
      experiences: Experience[];
      edges: ExperienceEdge[];
      projectedFactKeys: string[];
      affectedSummary: AffectedMemorySummary[];
      capacityK?: number;
      capacityStatus?: 'full_all_protected';
    }
  | {
      accepted: false;
      code: ProposeRejectionCode;
      reason: string;
      evidenceVersion: number;
      currentEvidenceVersion?: number;
      proposalIndex?: number;
    };

export interface MutationReplacementInput {
  mid: string;
  role: 'user' | 'assistant';
  text: string;
  ordinal: number;
  hostGeneration: number;
  authEpoch: number;
  collectionEligible: boolean;
  occurredAt?: number;
  createdAt?: string;
}

export interface MutateMemoryInput {
  kind: 'edit' | 'truncate' | 'regenerate';
  characterId: string;
  threadId: string;
  partitionId: string;
  source?: string;
  hostGeneration?: number;
  ordinal?: number;
  fromOrdinal?: number;
  removedMids?: readonly string[];
  replacement?: MutationReplacementInput;
  expectedEvidenceVersion?: number;
  skipFence?: boolean;
}

export type MutateMemoryResult =
  | {
      applied: true;
      branchId: string;
      evidenceVersion: number;
      invalidatedExperienceIds: string[];
      preservedIndependentIds: string[];
      replacementExpId?: string;
    }
  | {
      applied: false;
      code: 'VERSION_CONFLICT' | 'INVALID_INPUT';
      reason: string;
      evidenceVersion: number;
      currentEvidenceVersion: number;
    };

export interface ResetMemoryInput {
  characterId: string;
  threadId: string;
  partitionId: string;
  source?: string;
  newGeneration?: number;
  expectedEvidenceVersion?: number;
  skipFence?: boolean;
}

export type ResetMemoryResult =
  | {
      applied: true;
      branchId: string;
      evidenceVersion: number;
      invalidatedExperienceIds: string[];
      preservedIndependentIds: string[];
    }
  | {
      applied: false;
      code: 'VERSION_CONFLICT' | 'INVALID_INPUT';
      reason: string;
      evidenceVersion: number;
      currentEvidenceVersion: number;
    };

export interface ReinforceMemoryInput {
  characterId: string;
  threadId: string;
  partitionId: string;
  expIds: readonly string[];
  source?: string;
  boost?: number;
  realTimeMs?: number;
  protected?: boolean;
  protectionReason?: string | null;
  expectedEvidenceVersion?: number;
  skipFence?: boolean;
}

export type ReinforceMemoryResult =
  | {
      applied: true;
      branchId: string;
      evidenceVersion: number;
      reinforcedIds: string[];
    }
  | {
      applied: false;
      code: 'VERSION_CONFLICT' | 'INVALID_INPUT' | 'TARGET_NOT_FOUND';
      reason: string;
      evidenceVersion: number;
      currentEvidenceVersion: number;
    };

export interface RecordTokenCalibrationInput {
  provider: string;
  model: string;
  estimatedTokens: number;
  actualTokens: number;
  now?: string;
}

export interface TokenCalibrationRecord {
  provider: string;
  model: string;
  factor: number;
  sampleCount: number;
  updatedAt: string;
}

export interface MemoryCore {
  propose(input: ProposeInput): Promise<ProposeResult>;
  recall(query: RecallQuery): Promise<RecallResult>;
  mutate(input: MutateMemoryInput): Promise<MutateMemoryResult>;
  reset(input: ResetMemoryInput): Promise<ResetMemoryResult>;
  reinforce(input: ReinforceMemoryInput): Promise<ReinforceMemoryResult>;
  recordTokenCalibration(input: RecordTokenCalibrationInput): Promise<TokenCalibrationRecord>;
}
