import { z } from 'zod';

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export const IdentifierSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,127}$/i, 'Must be 1-128 characters matching [a-z0-9][a-z0-9._-]*')
  .refine((id) => !WINDOWS_DEVICE_NAME.test(id), 'Identifier is a reserved Windows device name.');

export const PartitionIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/i, 'Must be 1-64 characters matching [a-z0-9][a-z0-9._-]*')
  .refine((id) => !WINDOWS_DEVICE_NAME.test(id), 'Partition ID is a reserved Windows device name.');

export const RequestIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'Must be 1-128 characters matching [A-Za-z0-9][A-Za-z0-9._:-]*');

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
    identity: z.string().max(4000).optional(),
    personality: z.string().max(4000).optional(),
    speechStyle: z.string().max(4000).optional(),
    relationships: z.string().max(4000).optional(),
    currentState: z.string().max(4000).optional(),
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
    characterId: IdentifierSchema,
    includeThreads: z.boolean().optional().default(true),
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
    characterId: IdentifierSchema,
    threadId: IdentifierSchema.optional(),
    partitionId: PartitionIdSchema.optional(),
    subject: SubjectRoleSchema.optional().default('user'),
    query: z.string().max(2000).optional().default(''),
    viewpoint: z.number().int().min(0).optional(),
    tokenBudget: z.number().int().min(128).max(32768).optional(),
    recentMessageLimit: z.number().int().min(0).max(100).optional(),
    maxCandidates: z.number().int().min(1).max(200).optional(),
    roleCoreChars: z.number().int().min(64).max(8000).optional(),
    provider: z.string().trim().min(1).max(64).optional(),
    model: z.string().trim().min(1).max(128).optional(),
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
  head: z.object({
    storeInstanceId: z.string(),
    characterId: z.string(),
    threadId: z.string(),
    partitionId: z.string(),
    generation: z.number().int(),
    revisionSeq: z.number().int(),
    revisionToken: z.string(),
    authEpoch: z.number().int(),
  }),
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
    characterId: IdentifierSchema.optional(),
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(16000),
    greeting: z.string().trim().max(8000).optional(),
    structuredProfile: StructuredProfileInputSchema.optional(),
    activePartitionId: PartitionIdSchema.optional(),
  })
  .strict();

export const CreateCharacterOutputSchema = CharacterSummarySchema;

// ----------------------------------------------------------------------------
// 6. import_character_card
// ----------------------------------------------------------------------------

export const ImportCharacterCardInputSchema = z
  .object({
    dataBase64: z.string().min(1).max(8 * 1024 * 1024),
    format: z.enum(['auto', 'png', 'json']).optional().default('auto'),
    characterId: IdentifierSchema.optional(),
    activePartitionId: PartitionIdSchema.optional(),
  })
  .strict();

export const ImportCharacterCardOutputSchema = z.object({
  imported: z.literal(true),
  sourceFormat: z.enum(['png', 'json']),
  cardSpec: z.enum(['chara_card_v3', 'chara_card_v2', 'chara_card_v1', 'native']),
  character: CharacterSummarySchema,
});

// ----------------------------------------------------------------------------
// 6. propose_memory
// ----------------------------------------------------------------------------

export const UserCardFactInputSchema = z
  .object({
    factKey: z.string().trim().min(1).max(128),
    value: z.unknown().refine((val) => val !== undefined, 'value is required (use null to clear).'),
  })
  .strict();

export const EmotionInputSchema = z
  .object({
    category: z
      .string()
      .trim()
      .regex(/^[\p{L}\p{N}_:-]{1,32}$/u, 'Emotion category must be 1-32 word/tag characters.'),
    intensity: z.number().finite().min(0).max(1),
    confidence: z.number().finite().min(0).max(1),
  })
  .strict();

export const ProposalItemInputSchema = z
  .object({
    action: z.enum(['record', 'commitment', 'cancel', 'fulfill', 'correct', 'link']),
    targetId: z.string().min(1).max(256).nullable(),
    evidenceQuote: z.string().min(1).max(8192),
    ambiguous: z.boolean(),
    reason: z.string().min(1).max(512),
    topic: z.string().min(1).max(72).optional(),
    subject: z.literal('user').optional(),
    userCardFacts: z.array(UserCardFactInputSchema).max(24).optional(),
    emotions: z.array(EmotionInputSchema).max(8).optional(),
  })
  .strict();

export const ProposeMemoryInputSchema = z
  .object({
    characterId: IdentifierSchema,
    threadId: IdentifierSchema.optional(),
    partitionId: PartitionIdSchema.optional(),
    requestId: RequestIdSchema,
    subject: z.literal('user').optional().default('user'),
    anchorText: z.string().min(1).max(16384),
    proposals: z.array(ProposalItemInputSchema).min(1).max(24),
    expectedEvidenceVersion: z.number().int().min(0).optional(),
    occurredAt: z.number().int().min(0).optional(),
    knownAtUser: z.number().int().min(0).nullable().optional(),
    knownAtCat: z.number().int().min(0).nullable().optional(),
    longTermScope: z.enum(['branch', 'character_independent']).optional(),
    parentBranchId: z.string().min(1).max(256).nullable().optional(),
    forkStoryTurn: z.number().int().min(0).nullable().optional(),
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
// 7. manage_thread
// ----------------------------------------------------------------------------

export const ManageThreadInputSchema = z
  .object({
    action: z.enum(['create', 'reset']),
    characterId: IdentifierSchema,
    threadId: IdentifierSchema.optional(),
    partitionId: PartitionIdSchema.optional(),
    name: z.string().trim().min(1).max(80).optional(),
    expectedGeneration: z.number().int().min(1).optional(),
    expectedRevisionSeq: z.number().int().min(1).optional(),
    expectedRevisionToken: z.string().min(1).max(128).optional(),
    // Accepted for older clients. Reset concurrency is governed by the branch head.
    expectedEvidenceVersion: z.number().int().min(0).optional(),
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
