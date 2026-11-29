import { z } from 'zod';
import { CORE_STATUSES, CORRECTION_KINDS, IMPORTANCE_TIERS } from '../memory/types.ts';

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export const IdentifierSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i, 'Must be 1-128 characters matching [a-z0-9][a-z0-9._-]*')
  .refine((id) => !WINDOWS_DEVICE_NAME.test(id), 'Identifier is a reserved Windows device name.')
  .describe('Lowercase-normalized identifier (1-128 chars [a-z0-9][a-z0-9._-]*; reserved Windows device names disallowed).');

export const PartitionIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'Must be 1-64 characters matching [a-z0-9][a-z0-9._-]*')
  .refine((id) => !WINDOWS_DEVICE_NAME.test(id), 'Partition ID is a reserved Windows device name.')
  .describe('Lowercase-normalized partition identifier (1-64 chars [a-z0-9][a-z0-9._-]*).');

export const RequestIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'Must be 1-128 characters matching [A-Za-z0-9][A-Za-z0-9._:-]*')
  .describe('Unique idempotency key per proposal (1-128 chars [A-Za-z0-9._:-]). Reuse only for exact payload retries; mint a new ID after edits or VERSION_CONFLICT.');

export const SubjectRoleSchema = z.enum(['user', 'cat']);

export const StructuredProfileOutputSchema = z.object({
  identity: z.string().optional(),
  personality: z.string().optional(),
  speechStyle: z.string().optional(),
  relationships: z.string().optional(),
  currentState: z.string().optional(),
});

export const StructuredProfileInputSchema = StructuredProfileOutputSchema
  .extend({
    identity: z.string().max(4000).optional().describe('Character identity/role background (max 4000 chars).'),
    personality: z.string().max(4000).optional().describe('Personality traits and temperament (max 4000 chars).'),
    speechStyle: z.string().max(4000).optional().describe('Speaking tone, habits, and verbal quirks (max 4000 chars).'),
    relationships: z.string().max(4000).optional().describe('Relationship framing with the user or others (max 4000 chars).'),
    currentState: z.string().max(4000).optional().describe('Current situational state or mood baseline (max 4000 chars).'),
  })
  .strict();

export const CharacterSummarySchema = z.object({
  characterId: z.string(),
  name: z.string(),
  description: z.string(),
  greeting: z.string(),
  structuredProfile: StructuredProfileOutputSchema.optional(),
  activePartitionId: z.string(),
  defaultThreadDeleted: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const PartitionSummarySchema = z.object({
  partitionId: z.string(),
  generation: z.number().int(),
  revisionSeq: z.number().int(),
  revisionToken: z.string(),
  activeMessageCount: z.number().int(),
  archiveShardCount: z.number().int(),
});

const ThreadSummarySchema = z.object({
  threadId: z.string(),
  characterId: z.string(),
  name: z.string(),
  activePartitionId: z.string(),
  partitions: z.array(PartitionSummarySchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ----------------------------------------------------------------------------
// 1. get_runtime_status
// ----------------------------------------------------------------------------

export const GetRuntimeStatusInputSchema = z.object({}).strict();

export const GetRuntimeStatusOutputSchema = z.object({
  status: z.literal('ready'),
  protocol: z.literal('mcp-stdio'),
  serverName: z.string(),
  serverVersion: z.string(),
  clientSource: z.string(),
  storeInstanceId: z.string(),
  authEpoch: z.number().int(),
  safeMode: z.boolean(),
  characterCount: z.number().int(),
  capabilities: z.array(z.string()),
  updatedAt: z.string(),
});

// ----------------------------------------------------------------------------
// 2. list_characters
// ----------------------------------------------------------------------------

export const ListCharactersInputSchema = z.object({}).strict();

export const ListCharactersOutputSchema = z.object({
  characters: z.array(CharacterSummarySchema),
});

// ----------------------------------------------------------------------------
// 3. get_character
// ----------------------------------------------------------------------------

export const GetCharacterInputSchema = z
  .object({
    characterId: IdentifierSchema.describe('Target characterId to inspect.'),
    includeThreads: z
      .boolean()
      .optional()
      .default(true)
      .describe('Whether to include thread and partition CAS metadata (default true).'),
  })
  .strict();

export const GetCharacterOutputSchema = z.object({
  character: CharacterSummarySchema,
  threads: z.array(ThreadSummarySchema),
});

// ----------------------------------------------------------------------------
// 4. recall_context
// ----------------------------------------------------------------------------

export const RecallContextInputSchema = z
  .object({
    characterId: IdentifierSchema.describe('Target characterId.'),
    threadId: IdentifierSchema.optional().describe('Target threadId; defaults to characterId (the default thread).'),
    partitionId: PartitionIdSchema.optional().describe('Target partitionId; defaults to the thread activePartitionId.'),
    subject: SubjectRoleSchema.optional()
      .default('cat')
      .describe('Knowledge viewpoint subject ("cat" or "user", default "cat" for safe companion recall; background digest should pass "user").'),
    query: z
      .string()
      .max(2000)
      .optional()
      .default('')
      .describe('Empty for an opening/daily core snapshot. Supply keywords for explicit FTS/bigram/substring history search, including archived items.'),
    viewpoint: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional non-negative integer story-turn cutoff to inspect past knowledge without future spoilers.'),
    tokenBudget: z
      .number()
      .int()
      .min(128)
      .max(32768)
      .optional()
      .describe('Optional recall assembly token budget (128-32768, default 8192 for empty query or 2048 for history search).'),
    recentMessageLimit: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe('Max recent active chat messages to include (0-100, default 12).'),
    maxCandidates: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .describe('Max evidence nodes in closure output (1-200, default 200 for empty query or 48 for history search).'),
    roleCoreChars: z
      .number()
      .int()
      .min(64)
      .max(8000)
      .optional()
      .describe('Max characters for rendered roleCore text (64-8000, default 800).'),
    provider: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('Optional model provider key used to look up token calibration factor.'),
    model: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Optional model identifier used with provider for token calibration lookup.'),
  })
  .strict();

const StoredMessageOutputSchema = z.object({
  mid: z.string(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  createdAt: z.string(),
  authEpoch: z.number().int(),
  collectionEligible: z.boolean(),
});

const ExperienceOutputSchema = z.object({
  id: z.string(),
  branchId: z.string(),
  originKind: z.enum(['desktop_chat', 'mcp_independent', 'derived']),
  sourceActor: z.string(),
  subject: SubjectRoleSchema,
  eventType: z.enum([
    'user_utterance',
    'assistant_utterance',
    'fact',
    'commitment',
    'cancel',
    'fulfill',
    'correction',
    'supersession',
    'link_note',
  ]),
  quote: z.string(),
  topic: z.string().nullable(),
  targetStatus: z.enum(['active', 'cancelled', 'fulfilled']).nullable(),
  hostGeneration: z.number().int().nullable(),
  hostMid: z.string().nullable(),
  hostPosition: z.number().int().nullable(),
  occurredAt: z.number().int(),
  knownAtUser: z.number().int().nullable(),
  knownAtCat: z.number().int().nullable(),
  realTimeMs: z.number(),
  authEpoch: z.number().int(),
  longTermScope: z.enum(['branch', 'character_independent']),
  createdVersion: z.number().int(),
  invalidated: z.boolean(),
  invalidatedVersion: z.number().int().nullable(),
  invalidatedReason: z.enum(['edit', 'truncate', 'regenerate', 'reset', 'auth_revoked']).nullable(),
});

const EffectiveStateOutputSchema = z.object({
  expId: z.string(),
  status: z.enum(['active', 'cancelled', 'fulfilled', 'corrected', 'superseded', 'conflict', 'unknown']),
  latestVersionExpId: z.string(),
  sourceExpIds: z.array(z.string()),
});

export const BranchHeadOutputSchema = z.object({
  storeInstanceId: z.string(),
  characterId: z.string(),
  threadId: z.string(),
  partitionId: z.string(),
  generation: z.number().int(),
  revisionSeq: z.number().int(),
  revisionToken: z.string(),
  authEpoch: z.number().int(),
});

export const RecallContextOutputSchema = z.object({
  status: z.enum(['verified', 'degraded']),
  degradedReason: z
    .enum(['head_unstable', 'store_instance_mismatch', 'branch_sync_stale', 'auth_revoked'])
    .optional(),
  sufficiency: z.enum(['sufficient_exact', 'sufficient_approx', 'insufficient']),
  missingRequiredMemoryIds: z.array(z.string()).optional(),
  l2Topics: z.array(z.string()).optional(),
  branchId: z.string(),
  subject: SubjectRoleSchema,
  viewpoint: z.number().int(),
  evidenceVersion: z.number().int(),
  head: BranchHeadOutputSchema,
  roleCore: z.object({
    characterId: z.string(),
    name: z.string(),
    description: z.string(),
    greeting: z.string(),
    structuredProfile: StructuredProfileOutputSchema.optional(),
    renderedText: z.string(),
    estimatedTokens: z.number().int(),
  }),
  recentMessages: z.array(StoredMessageOutputSchema),
  evidence: z.array(
    z.object({
      experience: ExperienceOutputSchema,
      effectiveStatus: z.enum([
        'active',
        'cancelled',
        'fulfilled',
        'corrected',
        'superseded',
        'conflict',
        'unknown',
      ]),
      matchedBy: z.array(z.enum(['fts', 'bigram', 'substring', 'state_edge', 'recent'])),
      score: z.number(),
      estimatedTokens: z.number().int(),
      memoryId: z.string().optional(),
      coreStatus: z.enum(CORE_STATUSES).optional(),
      correctionKind: z.enum(CORRECTION_KINDS).optional(),
    }),
  ),
  chatHits: z.array(
    z.object({
      mid: z.string(),
      branchId: z.string(),
      generation: z.number().int(),
      ordinal: z.number().int(),
      role: z.enum(['user', 'assistant']),
      text: z.string(),
      matchedBy: z.array(z.enum(['fts', 'bigram', 'substring'])),
    }),
  ),
  userCardFacts: z.array(
    z.object({
      factKey: z.string(),
      value: z.unknown(),
      sourceExpId: z.string(),
      occurredAt: z.number().int(),
    }),
  ),
  emotionSummary: z
    .array(
      z.object({
        subject: SubjectRoleSchema,
        category: z.string(),
        intensity: z.number(),
        confidence: z.number(),
        sourceExpId: z.string(),
        occurredAt: z.number().int(),
        sampleCount: z.number().int(),
      }),
    )
    .optional(),
  effectiveStates: z.record(z.string(), EffectiveStateOutputSchema),
  renderedContext: z.string(),
  totalEstimatedTokens: z.number().int(),
  tokenBudget: z.number().int(),
  sessionMatchToken: z
    .string()
    .optional()
    .describe('Code-issued session watch token for background log matching; never echo into renderedContext or companion replies.'),
  digestDue: z
    .boolean()
    .optional()
    .describe('Code-computed 24h background digest due flag (also echoed as a silent HTML comment at the end of renderedContext when true); never mention in companion replies.'),
});

// ----------------------------------------------------------------------------
// 5. create_character
// ----------------------------------------------------------------------------

export const CreateCharacterInputSchema = z
  .object({
    characterId: IdentifierSchema.optional().describe('Optional custom characterId; auto-generated UUID if omitted.'),
    name: z.string().trim().min(1).max(200).describe('Display name of the character (1-200 chars).'),
    description: z.string().trim().min(1).max(16000).describe('Core character setting and persona description (1-16000 chars).'),
    greeting: z.string().trim().max(8000).optional().describe('Optional opening greeting line (max 8000 chars).'),
    structuredProfile: StructuredProfileInputSchema.optional().describe('Optional structured persona fields (identity, personality, speechStyle, relationships, currentState).'),
    activePartitionId: PartitionIdSchema.optional().describe('Optional initial partitionId (defaults to "default").'),
  })
  .strict();

export const CreateCharacterOutputSchema = CharacterSummarySchema;

// ----------------------------------------------------------------------------
// 6. import_character_card
// ----------------------------------------------------------------------------

export const ImportCharacterCardInputSchema = z
  .object({
    dataBase64: z
      .string()
      .min(1)
      .max(8 * 1024 * 1024)
      .describe('Base64-encoded PNG or JSON character card bytes (max 8MB chars). Never pass a local file path.'),
    format: z
      .enum(['auto', 'png', 'json'])
      .optional()
      .default('auto')
      .describe('Card byte format hint ("auto", "png", or "json"; default "auto").'),
    characterId: IdentifierSchema.optional().describe('Optional custom characterId; auto-generated if omitted.'),
    activePartitionId: PartitionIdSchema.optional().describe('Optional initial partitionId (defaults to "default").'),
  })
  .strict();

export const ImportCharacterCardOutputSchema = z.object({
  imported: z.literal(true),
  sourceFormat: z.enum(['png', 'json']),
  cardSpec: z.enum(['chara_card_v3', 'chara_card_v2', 'chara_card_v1', 'native']),
  character: CharacterSummarySchema,
});

// ----------------------------------------------------------------------------
// 7. propose_memory
// ----------------------------------------------------------------------------

export const UserCardFactInputSchema = z
  .object({
    factKey: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe('Structured user profile key such as "name", "preference:<topic>", or "boundary:<topic>".'),
    value: z
      .unknown()
      .refine((val) => val !== undefined, 'value is required (use null to clear).')
      .describe('JSON-serializable fact value; pass null to clear an existing factKey.'),
  })
  .strict();

export const EmotionInputSchema = z
  .object({
    category: z
      .string()
      .trim()
      .regex(/^[\p{L}\p{N}_:-]{1,32}$/u, 'Emotion category must be 1-32 word/tag characters.')
      .describe('Short emotion tag (1-32 word/tag characters without spaces, e.g. "开心", "期待", "疲惫").'),
    intensity: z.number().finite().min(0).max(1).describe('Emotion intensity in [0, 1].'),
    confidence: z.number().finite().min(0).max(1).describe('Model confidence in [0, 1].'),
  })
  .strict();

export const ProposalItemInputSchema = z
  .object({
    action: z
      .enum(['record', 'commitment', 'revise_commitment', 'cancel', 'fulfill', 'correct', 'link', 'govern'])
      .describe(
        'Use record/commitment for a new item, revise_commitment/cancel/fulfill for an active promise, correct for a wrong interpretation, and govern for explicit memory policy changes on a visible item.',
      ),
    targetId: z
      .string()
      .min(1)
      .max(256)
      .nullable()
      .describe('Target active experience ID for fulfill/cancel/correct/link; must be null for record/commitment.'),
    evidenceQuote: z
      .string()
      .min(1)
      .max(8192)
      .describe('Contiguous verbatim substring of anchorText; paraphrasing or punctuation edits fail validation.'),
    ambiguous: z
      .boolean()
      .describe('Must be false to commit. If the referent is ambiguous, ask the user to clarify instead of submitting true.'),
    reason: z.string().min(1).max(512).describe('Concise rationale for recording or updating this experience.'),
    topic: z
      .string()
      .min(1)
      .max(72)
      .optional()
      .describe('Optional short topic tag (max 72 chars); when provided, must be a contiguous verbatim substring of evidenceQuote.'),
    subject: z.literal('user').optional().describe('Fixed to "user" for external MCP callers.'),
    correctionKind: z.enum(CORRECTION_KINDS).optional()
      .describe('Optional correction subtype. Use never_agreed only for an evidenced clarification that the user never agreed.'),
    memory: z.object({
      importanceTier: z.enum(IMPORTANCE_TIERS).optional(),
      snapshotPriority: z.number().int().min(0).max(100).optional(),
      coverageKey: z.string().trim().min(1).max(128).optional(),
      coverageLevel: z.number().int().min(0).max(2).optional(),
      pin: z.boolean().optional(),
      suppressInSnapshot: z.boolean().optional(),
      removeFromCore: z.boolean().optional(),
      requestCore: z.boolean().optional(),
    }).strict().optional().describe('Evidence-backed importance and snapshot policy. Use govern for explicit user pin, unpin, archive or suppression requests.'),
    userCardFacts: z
      .array(UserCardFactInputSchema)
      .max(24)
      .optional()
      .describe('Optional explicit user card updates/clears anchored to this proposal (max 24); cascades on source invalidation.'),
    emotions: z
      .array(EmotionInputSchema)
      .max(8)
      .optional()
      .describe('Optional explicit emotion buckets anchored to this proposal (max 8); cascades on source invalidation.'),
  })
  .strict();

export const ProposeMemoryInputSchema = z
  .object({
    characterId: IdentifierSchema.describe('Target characterId.'),
    threadId: IdentifierSchema.optional().describe('Target threadId; defaults to characterId.'),
    partitionId: PartitionIdSchema.optional().describe('Target partitionId; defaults to activePartitionId.'),
    requestId: RequestIdSchema,
    sourceMessage: z.object({
      host: z.string().trim().min(1).max(256),
      sessionId: z.string().trim().min(1).max(256),
      messageId: z.string().trim().min(1).max(256),
    }).strict().optional().describe('Stable host, session and message coordinates shared by foreground and digest. Never derive from message text.'),
    subject: z
      .literal('user')
      .optional()
      .default('user')
      .describe('Proposal subject role; fixed to "user" for external MCP callers.'),
    anchorText: z
      .string()
      .min(1)
      .max(16384)
      .describe('Full verbatim user utterance anchoring every evidenceQuote in this batch.'),
    proposals: z
      .array(ProposalItemInputSchema)
      .max(24)
      .describe('1-24 evidence-backed proposals. An empty list requires capacityK.'),
    capacityK: z.number().int().min(1).optional()
      .describe('Explicit user-requested capacity for this local user across all characters. Supply the verbatim user request in anchorText.'),
    expectedEvidenceVersion: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Latest evidenceVersion from recall_context or prior commit for optimistic CAS concurrency.'),
    occurredAt: z.number().int().min(0).optional().describe('Optional non-negative story turn number.'),
    knownAtUser: z.number().int().min(0).nullable().optional().describe('Optional story turn when user knows this (>= occurredAt, or null if hidden).'),
    knownAtCat: z.number().int().min(0).nullable().optional().describe('Optional story turn when character knows this (>= occurredAt, or null if secret from character).'),
    longTermScope: z
      .enum(['branch', 'character_independent'])
      .optional()
      .describe('Retention scope: "branch" (retired on thread reset) or "character_independent" (survives thread reset).'),
    hostMid: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Optional stable mid in the local JSON chat store, for example from recall_context chatHits. Omit for standalone host transcript evidence.'),
    hostGeneration: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional host partition generation when hostMid is supplied.'),
    hostPosition: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional zero-based message ordinal when hostMid is supplied.'),
    parentBranchId: z.string().min(1).max(256).nullable().optional().describe('Optional parent branchId (<characterId>:<partitionId>:<threadId>) when forking lineage.'),
    forkStoryTurn: z.number().int().min(0).nullable().optional().describe('Optional non-negative fork cutoff turn on parentBranchId.'),
  })
  .strict()
  .refine((input) => input.proposals.length > 0 || input.capacityK !== undefined, {
    path: ['proposals'], message: 'An empty list requires capacityK.',
  });

export const ProposeMemoryOutputSchema = z.object({
  accepted: z.literal(true),
  replay: z.boolean(),
  source: z.string(),
  branchId: z.string(),
  evidenceVersion: z.number().int(),
  anchorId: z.string(),
  experienceIds: z.array(z.string()),
  projectedFactKeys: z.array(z.string()),
  affectedSummary: z.array(z.object({
    experienceId: z.string(),
    memoryId: z.string().optional(),
    coreStatus: z.enum(CORE_STATUSES).optional(),
    correctionKind: z.enum(CORRECTION_KINDS).optional(),
    capacityStatus: z.literal('full_all_protected').optional(),
    replacedMemoryId: z.string().optional(),
    effectiveStatus: z.enum(['active', 'cancelled', 'fulfilled', 'corrected', 'superseded', 'conflict', 'unknown']),
    latestVersionExpId: z.string(),
    explanation: z.string(),
  })),
  capacityK: z.number().int().optional(),
  capacityStatus: z.literal('full_all_protected').optional(),
});

// ----------------------------------------------------------------------------
// 8. manage_thread
// ----------------------------------------------------------------------------

export const ManageThreadInputSchema = z
  .object({
    action: z
      .enum(['create', 'reset'])
      .describe('"create" opens a new extra thread; "reset" increments partition generation and invalidates branch-scoped derived memories (confirm with user first).'),
    characterId: IdentifierSchema.describe('Target characterId.'),
    threadId: IdentifierSchema.optional().describe('For "create": optional new ID differing from characterId. For "reset": target threadId (defaults to characterId).'),
    partitionId: PartitionIdSchema.optional().describe('Target partitionId; defaults to activePartitionId.'),
    name: z.string().trim().min(1).max(80).optional().describe('Required display name when action is "create" (1-80 chars).'),
    expectedGeneration: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Recommended CAS generation from get_character/recall_context when action is "reset".'),
    expectedRevisionSeq: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Recommended CAS revisionSeq from get_character/recall_context when action is "reset".'),
    expectedRevisionToken: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Recommended CAS revisionToken from get_character/recall_context when action is "reset".'),
    // Accepted for older clients. Reset concurrency is governed by the branch head.
    expectedEvidenceVersion: z.number().int().min(0).optional().describe('Legacy optional field; reset concurrency is governed by the branch head.'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === 'create' && !val.name) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: 'name is required when action is "create".',
      });
    }
  });

export const ManageThreadOutputSchema = z.object({
  action: z.enum(['create', 'reset']),
  characterId: z.string(),
  threadId: z.string(),
  partitionId: z.string(),
  name: z.string().optional(),
  branchId: z.string(),
  generation: z.number().int(),
  revisionSeq: z.number().int(),
  revisionToken: z.string(),
  evidenceVersion: z.number().int().optional(),
  invalidatedExperienceIds: z.array(z.string()).optional(),
  preservedIndependentIds: z.array(z.string()).optional(),
  createdAt: z.string().optional(),
});

// ----------------------------------------------------------------------------
// 9. fetch_pending_digest
// ----------------------------------------------------------------------------

export const FetchPendingDigestInputSchema = z
  .object({
    mode: z
      .enum(['scan', 'expandBackward'])
      .optional()
      .default('scan')
      .describe('"scan" polls tracked windows and unbound token matches (max 5 files); "expandBackward" pulls earlier complete lines from windowStartOffset.'),
    host: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('Optional single host filter (e.g. "codex", "antigravity", "claude-code"). Omit with dirs/files to scan all hosts registered in digest-sources.json.'),
    dirs: z.array(z.string().trim().min(1).max(1024)).max(16).optional().describe('Host chat log directories to discover new sessions only when unbound tokens exist.'),
    files: z.array(z.string().trim().min(1).max(1024)).max(32).optional().describe('Explicit log file paths to inspect.'),
    cursorFileName: z.string().trim().min(1).max(128).optional().describe('Optional cursor filename within DATA_DIR (default host-digest-cursor.json).'),
    overlapBytes: z.number().int().min(0).max(65536).optional().describe('Overlap context byte size before byteOffset (default 4096).'),
    maxDeltaBytes: z.number().int().min(1).max(16 * 1024 * 1024).optional().describe('Max delta bytes read per file per scan.'),
    maxFilesPerRun: z.number().int().min(1).max(20).optional().default(5).describe('Max active files evaluated per scan (default 5).'),
    filePath: z.string().trim().min(1).max(1024).optional().describe('Required target log filePath when mode is "expandBackward".'),
    windowStartOffset: z.number().int().min(0).optional().describe('Required current windowStartOffset when mode is "expandBackward".'),
    lookbackBytes: z.number().int().min(1).max(256 * 1024).optional().describe('Bytes to look back per step (default 8192).'),
    maxTotalLookbackBytes: z.number().int().min(0).max(1024 * 1024).optional().describe('Total lookback budget cap.'),
    alreadyLookedBackBytes: z.number().int().min(0).optional().describe('Bytes already pulled in prior expandBackward calls.'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.mode === 'expandBackward') {
      if (!val.filePath) {
        ctx.addIssue({ code: 'custom', path: ['filePath'], message: 'filePath is required when mode is "expandBackward".' });
      }
      if (val.windowStartOffset === undefined) {
        ctx.addIssue({ code: 'custom', path: ['windowStartOffset'], message: 'windowStartOffset is required when mode is "expandBackward".' });
      }
    }
  });

const DigestWindowItemOutputSchema = z.object({
  action: z.enum([
    'discovered_pending',
    'pending_ready',
    'confirmed_ready',
    'truncated_reset',
    'partial_only',
    'unchanged',
    'skip_ignored',
  ]),
  filePath: z.string(),
  host: z.string().optional(),
  characterId: z.string().optional(),
  threadId: z.string().optional(),
  partitionId: z.string().optional(),
  matchedToken: z.string().optional(),
  byteOffset: z.number().int().optional(),
  nextOffset: z.number().int().optional(),
  size: z.number().int().optional(),
  mtimeMs: z.number().optional(),
  pendingSnippetHash: z.string().optional(),
  initialSnippet: z.string().optional(),
  windowStartOffset: z.number().int().optional(),
  overlapContext: z.string().optional(),
  deltaChunk: z.string().optional(),
  hasTrailingPartialLine: z.boolean().optional(),
  canExpandLookback: z.boolean().optional(),
  deltaLineCount: z.number().int().optional(),
});

export const FetchPendingDigestOutputSchema = z.object({
  mode: z.enum(['scan', 'expandBackward']),
  status: z.enum(['noop', 'ok', 'missing', 'truncated']),
  coldStart: z.boolean().optional(),
  directoryScanned: z.boolean().optional(),
  baselineCutoffMs: z.number().optional(),
  baselineSkippedCount: z.number().int().optional(),
  actionableCount: z.number().int().optional(),
  remainingCount: z.number().int().optional(),
  items: z.array(DigestWindowItemOutputSchema).optional(),
  removedMissing: z
    .array(
      z.object({
        filePath: z.string(),
        characterId: z.string(),
        threadId: z.string(),
        matchedToken: z.string(),
      }),
    )
    .optional(),
  errors: z.array(z.object({ filePath: z.string(), message: z.string() })).optional(),
  filePath: z.string().optional(),
  previousWindowStartOffset: z.number().int().optional(),
  newWindowStartOffset: z.number().int().optional(),
  prependedContext: z.string().optional(),
  bytesAdded: z.number().int().optional(),
  reachedStart: z.boolean().optional(),
  reachedLimit: z.boolean().optional(),
  fileSize: z.number().int().optional(),
});

// ----------------------------------------------------------------------------
// 10. commit_digest_cursor
// ----------------------------------------------------------------------------

const DigestCursorFileUpdateSchema = z
  .object({
    filePath: z.string().trim().min(1).max(1024),
    decision: z.enum([
      'pending',
      'confirm',
      'advance',
      'ignore',
      'reject',
      'archive_missing',
      'reset_truncated',
    ]),
    nextOffset: z.number().int().min(0).optional(),
    size: z.number().int().min(0).optional(),
    mtimeMs: z.number().finite().min(0).optional(),
    host: z.string().trim().min(1).max(64).optional(),
    characterId: IdentifierSchema.optional(),
    threadId: IdentifierSchema.optional(),
    partitionId: PartitionIdSchema.optional(),
    expectedToken: z.string().trim().min(1).max(128).optional(),
    pendingSnippetHash: z.string().max(128).optional(),
    reason: z.string().trim().max(256).optional(),
  })
  .strict();

export const CommitDigestCursorInputSchema = z
  .object({
    cursorFileName: z.string().trim().min(1).max(128).optional(),
    markDigestComplete: z
      .boolean()
      .optional()
      .default(true)
      .describe('Records lastDigestAt and clears re-entrancy cooldown (default true).'),
    baseline: z
      .object({
        cutoffMs: z.number().finite(),
        skippedCount: z.number().int().min(0),
      })
      .strict()
      .optional(),
    updates: z.array(DigestCursorFileUpdateSchema).max(64).optional().default([]),
  })
  .strict();

export const CommitDigestCursorOutputSchema = z.object({
  status: z.literal('ok'),
  lastDigestAt: z.string().optional(),
  updatedCount: z.number().int(),
  archivedMissingCount: z.number().int(),
  results: z.array(
    z.object({
      filePath: z.string(),
      decision: z.string(),
      status: z.string(),
      reason: z.string().optional(),
    }),
  ),
});
