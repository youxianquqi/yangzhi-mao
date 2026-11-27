import { parseCharacterCardFromBase64 } from '../character-card.ts';
import { McpToolError } from '../errors.ts';
import {
  CreateCharacterInputSchema,
  CreateCharacterOutputSchema,
  GetCharacterInputSchema,
  GetCharacterOutputSchema,
  ImportCharacterCardInputSchema,
  ImportCharacterCardOutputSchema,
  ListCharactersInputSchema,
  ListCharactersOutputSchema,
} from '../schemas.ts';
import {
  createCharacterFenced,
  type RegisterDomainToolsContext,
  registerValidatedTool,
  requireWriteAuthorization,
  toCharacterSummary,
  toThreadSummary,
} from './shared.ts';

/**
 * Registers character discovery, inspection, creation, and Base64 card import tools.
 */
export function registerCharacterTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, safeMode, executeTool } = ctx;

  registerValidatedTool(
    server,
    'list_characters',
    {
      title: 'List Characters',
      description:
        'List all locally stored characters with profile summaries and activePartitionId to discover available characterIds.',
      inputSchema: ListCharactersInputSchema,
      outputSchema: ListCharactersOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () =>
      executeTool(async () => {
        const characters = await facade.chat.listCharacters();
        characters.sort((a, b) => a.characterId.localeCompare(b.characterId));
        return {
          characters: characters.map(toCharacterSummary),
        };
      }),
  );

  registerValidatedTool(
    server,
    'get_character',
    {
      title: 'Get Character',
      description:
        'Fetch one character profile and its threads/partitions (threadId, generation, revisionSeq, revisionToken) needed for recall or thread CAS.',
      inputSchema: GetCharacterInputSchema,
      outputSchema: GetCharacterOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) =>
      executeTool(async () => {
        const charId = args.characterId.toLowerCase();
        const character = await facade.chat.getCharacter(charId);
        if (!character) {
          throw new McpToolError('CHARACTER_NOT_FOUND', 'Character not found.', {
            field: 'characterId',
          });
        }
        const threads =
          args.includeThreads === false ? [] : await facade.chat.listThreads(charId);
        threads.sort((a, b) => a.id.localeCompare(b.id));
        return {
          character: toCharacterSummary(character),
          threads: threads.map(toThreadSummary),
        };
      }),
  );

  registerValidatedTool(
    server,
    'create_character',
    {
      title: 'Create Character',
      description:
        'Create a new character directly from structured text fields under cross-process fence without Base64 card encoding.',
      inputSchema: CreateCharacterInputSchema,
      outputSchema: CreateCharacterOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const created = await createCharacterFenced(facade, {
          characterId: args.characterId,
          name: args.name,
          description: args.description,
          greeting: args.greeting,
          structuredProfile: args.structuredProfile,
          activePartitionId: args.activePartitionId,
          signal,
        });
        return toCharacterSummary(created);
      }, reqCtx.mcpReq.signal),
  );

  registerValidatedTool(
    server,
    'import_character_card',
    {
      title: 'Import Character Card',
      description:
        'Import a character card strictly from in-memory Base64 bytes (PNG tEXt/zTXt/iTXt chara/ccv3 or JSON v1/v2/v3/native). Never pass local file paths.',
      inputSchema: ImportCharacterCardInputSchema,
      outputSchema: ImportCharacterCardOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) =>
      executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const parsed = parseCharacterCardFromBase64(args.dataBase64, args.format);
        const created = await createCharacterFenced(facade, {
          characterId: args.characterId,
          name: parsed.name,
          description: parsed.description,
          greeting: parsed.greeting,
          structuredProfile: parsed.structuredProfile,
          activePartitionId: args.activePartitionId,
          signal,
        });

        return {
          imported: true as const,
          sourceFormat: parsed.sourceFormat,
          cardSpec: parsed.cardSpec,
          character: toCharacterSummary(created),
        };
      }, reqCtx.mcpReq.signal),
  );
}
