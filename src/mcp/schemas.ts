import { z } from 'zod';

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
      .default('user')
      .describe('Knowledge viewpoint subject ("user" or "cat", default "user").'),
    query: z
      .string()
      .max(2000)
      .optional()
      .default('')
      .describe('Search keywords for FTS/bigram/substring recall; empty string returns opening/recent active memories.'),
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
      .describe('Optional recall assembly token budget (128-32768, default 2048).'),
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
      .describe('Max evidence nodes to select into closure output (1-200, default 48).'),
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
    }),
  ),
  chatHits: z.array(
    z.object({
      mid: z.string(),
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
  totalEstimatedTokens: z.number().int(),
  tokenBudget: z.number().int(),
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
      .enum(['record', 'commitment', 'cancel', 'fulfill', 'correct', 'link'])
      .describe(
        'Proposal action: "record" (fact/preference/boundary, targetId=null), "commitment" (explicit promise, targetId=null), "fulfill"/"cancel" (active commitment targetId), "correct" (active experience targetId), or "link" (visible targetId).',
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
      .min(1)
      .max(24)
      .describe('Non-empty list of 1-24 verified proposal items anchored in anchorText.'),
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
      .describe('Optional stable host message mid (from get_pending_turns/recall_context) anchoring anchorText to a chat turn.'),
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
  .strict();

export const ProposeMemoryOutputSchema = z.object({
  accepted: z.literal(true),
  replay: z.boolean(),
  source: z.string(),
  branchId: z.string(),
  evidenceVersion: z.number().int(),
  anchorId: z.string(),
  experienceIds: z.array(z.string()),
  projectedFactKeys: z.array(z.string()),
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
// 9. append_turn
// ----------------------------------------------------------------------------

export const AppendTurnInputSchema = z
  .object({
    characterId: IdentifierSchema.describe('Target characterId.'),
    threadId: IdentifierSchema.optional().describe('Target threadId; defaults to characterId.'),
    partitionId: PartitionIdSchema.optional().describe('Target partitionId; defaults to activePartitionId.'),
    userText: z
      .string()
      .min(1)
      .max(32768)
      .describe('Verbatim user message text to append atomically without memory extraction.'),
    assistantText: z
      .string()
      .min(1)
      .max(32768)
      .describe('Verbatim assistant reply text to append atomically without memory extraction.'),
    expectedGeneration: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional CAS generation from get_character/recall_context/append_turn.'),
    expectedRevisionSeq: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional CAS revisionSeq from get_character/recall_context/append_turn.'),
    expectedRevisionToken: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe('Optional CAS revisionToken from get_character/recall_context/append_turn.'),
  })
  .strict();

export const AppendTurnOutputSchema = z.object({
  head: BranchHeadOutputSchema,
  userMid: z.string(),
  assistantMid: z.string(),
});

// ----------------------------------------------------------------------------
// 10. get_pending_turns
// ----------------------------------------------------------------------------

export const GetPendingTurnsInputSchema = z
  .object({
    summaryOnly: z
      .boolean()
      .optional()
      .default(false)
      .describe('When true, return only minimal pending counts and branch pointers (default false).'),
    characterId: IdentifierSchema.optional().describe('Optional characterId filter; omit to inspect all characters.'),
    threadId: IdentifierSchema.optional().describe('Optional threadId filter (requires characterId).'),
    partitionId: PartitionIdSchema.optional().describe('Optional partitionId filter (requires characterId).'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(40)
      .describe('Max undigested messages to return when summaryOnly is false (1-100, default 40).'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if ((val.threadId !== undefined || val.partitionId !== undefined) && val.characterId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['characterId'],
        message: 'characterId is required when threadId or partitionId is specified.',
      });
    }
  });

const PendingBranchSummarySchema = z.object({
  characterId: z.string(),
  threadId: z.string(),
  partitionId: z.string(),
  pendingCount: z.number().int(),
  latestOrdinal: z.number().int(),
  latestMid: z.string(),
});

const PendingMessageOutputSchema = z.object({
  mid: z.string(),
  ordinal: z.number().int(),
  role: z.enum(['user', 'assistant']),
  text: z.string(),
  createdAt: z.string(),
});

const ActiveCommitmentSummarySchema = z.object({
  id: z.string(),
  subject: SubjectRoleSchema,
  quote: z.string(),
  topic: z.string().nullable(),
  occurredAt: z.number().int(),
});

export const GetPendingTurnsOutputSchema = z.object({
  hasPending: z.boolean(),
  pendingCount: z.number().int(),
  branches: z.array(PendingBranchSummarySchema),
  branchId: z.string().optional(),
  characterId: z.string().optional(),
  threadId: z.string().optional(),
  partitionId: z.string().optional(),
  evidenceVersion: z.number().int().optional(),
  head: BranchHeadOutputSchema.optional(),
  hasMore: z.boolean().optional(),
  messages: z.array(PendingMessageOutputSchema).optional(),
  activeCommitments: z.array(ActiveCommitmentSummarySchema).optional(),
});

// ----------------------------------------------------------------------------
// 11. mark_turns_digested
// ----------------------------------------------------------------------------

export const MarkTurnsDigestedInputSchema = z
  .object({
    characterId: IdentifierSchema.describe('Target characterId.'),
    threadId: IdentifierSchema.optional().describe('Target threadId; defaults to characterId.'),
    partitionId: PartitionIdSchema.optional().describe('Target partitionId; defaults to activePartitionId.'),
    generation: z.number().int().min(1).describe('Partition generation matching the digested messages.'),
    lastOrdinal: z.number().int().min(0).describe('Zero-based ordinal of the last digested message in this batch.'),
    lastMid: z.string().min(1).max(128).describe('Stable mid of the last digested message in this batch.'),
  })
  .strict();

export const MarkTurnsDigestedOutputSchema = z.object({
  branchId: z.string(),
  characterId: z.string(),
  threadId: z.string(),
  partitionId: z.string(),
  generation: z.number().int(),
  lastOrdinal: z.number().int(),
  lastMid: z.string(),
  updated: z.boolean(),
  evidenceVersion: z.number().int(),
});
