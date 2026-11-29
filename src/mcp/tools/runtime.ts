import { GetRuntimeStatusInputSchema, GetRuntimeStatusOutputSchema } from '../schemas.ts';
import {
  type RegisterDomainToolsContext,
  type ToolAuditContext,
  registerValidatedTool,
  resolveClientSource,
} from './shared.ts';

/**
 * Registers runtime status inspection tools.
 */
export function registerRuntimeTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, serverName, serverVersion, safeMode, executeTool } = ctx;

  registerValidatedTool(
    server,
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
    async (_args, reqCtx) => {
      const clientSource = resolveClientSource(server, reqCtx);
      const audit: ToolAuditContext = {
        op: 'get_runtime_status',
        mode: 'read',
        clientSource,
      };
      return executeTool(async () => {
        const [meta, characters] = await Promise.all([
          facade.readInstanceMeta(),
          facade.chat.listCharacters(),
        ]);
        audit.summary = { characterCount: characters.length, safeMode };
        return {
          status: 'ready' as const,
          protocol: 'mcp-stdio' as const,
          serverName,
          serverVersion,
          clientSource,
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
            'fetch_pending_digest',
            'commit_digest_cursor',
          ],
          updatedAt: meta.updatedAt,
        };
      }, undefined, audit);
    },
  );
}
