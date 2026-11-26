import { GetRuntimeStatusInputSchema, GetRuntimeStatusOutputSchema } from '../schemas.ts';
import { type RegisterDomainToolsContext, resolveClientSource } from './shared.ts';

/**
 * Registers runtime status inspection tools.
 */
export function registerRuntimeTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, serverName, serverVersion, safeMode, executeTool } = ctx;

  server.registerTool(
    'get_runtime_status',
    {
      title: 'Get Runtime Status',
      description:
        'Check local storage storeInstanceId, authEpoch, safeMode write state, and active stdio MCP runtime readiness.',
      inputSchema: GetRuntimeStatusInputSchema,
      outputSchema: GetRuntimeStatusOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, reqCtx) =>
      executeTool(async () => {
        const [meta, characters] = await Promise.all([
          facade.readInstanceMeta(),
          facade.chat.listCharacters(),
        ]);
        return {
          status: 'ready' as const,
          protocol: 'mcp-stdio' as const,
          serverName,
          serverVersion,
          clientSource: resolveClientSource(server, reqCtx),
          storeInstanceId: meta.storeInstanceId,
          authEpoch: meta.authEpoch,
          safeMode,
          characterCount: characters.length,
          capabilities: [
            'get_runtime_status',
            'list_characters',
            'get_character',
            'recall_context',
            'create_character',
            'import_character_card',
            'propose_memory',
            'manage_thread',
            'append_turn',
            'get_pending_turns',
            'mark_turns_digested',
          ],
          updatedAt: meta.updatedAt,
        };
      }),
  );
}
