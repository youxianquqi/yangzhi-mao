import { parseCharacterCardFromBase64, type ParsedCardImport } from './character-card.ts';
import { registerCharacterTools } from './tools/character.ts';
import { registerDigestTools } from './tools/digest.ts';
import { registerMemoryTools } from './tools/memory.ts';
import { registerRuntimeTools } from './tools/runtime.ts';
import {
  createInFlightTracker,
  createToolExecutor,
  type InFlightTracker,
  type RegisterToolsContext,
} from './tools/shared.ts';
import { registerThreadTools } from './tools/thread.ts';

export { parseCharacterCardFromBase64, type ParsedCardImport };
export { createInFlightTracker, type InFlightTracker, type RegisterToolsContext };

/**
 * Registers all read-only and fenced-write MCP tools on the provided McpServer instance.
 */
export function registerWriteTools(ctx: RegisterToolsContext): void {
  const executeTool = createToolExecutor(ctx.tracker, ctx.shutdownSignal, {
    dataDir: ctx.dataDir ?? ctx.facade.dataDir,
    safeMode: ctx.safeMode,
  });
  const domainCtx = { ...ctx, executeTool };

  registerRuntimeTools(domainCtx);
  registerCharacterTools(domainCtx);
  registerMemoryTools(domainCtx);
  registerThreadTools(domainCtx);
  registerDigestTools(domainCtx);
}
