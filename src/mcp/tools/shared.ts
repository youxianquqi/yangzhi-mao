import { randomUUID } from 'node:crypto';
import {
  CLIENT_INFO_META_KEY,
  type CallToolResult,
  type McpServer,
  type ServerContext,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import type { z } from 'zod';
import type {
  CharacterRecord,
  PersistenceFacade,
  StructuredProfile,
  ThreadRecord,
} from '../../persistence/types.ts';
import type { MemoryCore } from '../../memory/types.ts';
import {
  appendDbOpLog,
  type DbOpMode,
  type DbOpName,
  type DbOpSummary,
} from '../../persistence/db-op-log.ts';
import { McpToolError, toMcpToolErrorResult, toStructuredError } from '../errors.ts';

export interface InFlightTracker {
  isShuttingDown(): boolean;
  activeCount(): number;
  beginShutdown(): void;
  track<T>(fn: () => Promise<T>): Promise<T>;
  drain(timeoutMs?: number): Promise<boolean>;
}

/**
 * Tracks active tool invocations so shutdown can reject new calls and drain in-flight work.
 */
export function createInFlightTracker(): InFlightTracker {
  let shuttingDown = false;
  let active = 0;
  let drainWaiters: Array<() => void> = [];

  function notifyIfDrained(): void {
    if (active === 0 && drainWaiters.length > 0) {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  return {
    isShuttingDown: () => shuttingDown,
    activeCount: () => active,
    beginShutdown(): void {
      shuttingDown = true;
    },
    async track<T>(fn: () => Promise<T>): Promise<T> {
      if (shuttingDown) {
        throw new McpToolError('SERVER_SHUTTING_DOWN', 'MCP server is shutting down.', {
          retryable: false,
        });
      }
      active++;
      try {
        return await fn();
      } finally {
        active--;
        notifyIfDrained();
      }
    },
    async drain(timeoutMs = 5000): Promise<boolean> {
      if (active === 0) return true;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const onDrained = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(true);
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          drainWaiters = drainWaiters.filter((w) => w !== onDrained);
          resolve(false);
        }, Math.max(0, timeoutMs));
        drainWaiters.push(onDrained);
      });
    },
  };
}

export interface RegisterToolsContext {
  server: McpServer;
  facade: PersistenceFacade;
  memoryCore: MemoryCore;
  serverName: string;
  serverVersion: string;
  safeMode: boolean;
  dataDir?: string;
  tracker?: InFlightTracker;
  shutdownSignal?: AbortSignal;
  ensureDigestSourcesReady?: () => Promise<void>;
}

export interface ToolAuditContext {
  op: DbOpName;
  mode: DbOpMode;
  clientSource: string;
  characterId?: string;
  branchId?: string;
  summary?: DbOpSummary;
}

export type ToolExecutor = <T extends Record<string, unknown>>(
  fn: (signal: AbortSignal | undefined) => Promise<T>,
  requestSignal?: AbortSignal,
  audit?: ToolAuditContext,
) => Promise<CallToolResult>;

export interface RegisterDomainToolsContext extends RegisterToolsContext {
  executeTool: ToolExecutor;
}

function toolSuccess<T extends Record<string, unknown>>(payload: T): CallToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
  };
}

/**
 * Creates a shared execution wrapper handling abort signals, shutdown tracking, sanitized errors, and op logging.
 */
export function createToolExecutor(
  tracker?: InFlightTracker,
  shutdownSignal?: AbortSignal,
  logOptions?: { dataDir?: string; safeMode?: boolean },
): ToolExecutor {
  async function logToolOp(
    audit: ToolAuditContext | undefined,
    startedAt: number,
    ok: boolean,
    errorCode?: string,
  ): Promise<void> {
    if (!audit || !logOptions?.dataDir || shutdownSignal?.aborted) return;
    await appendDbOpLog({
      dataDir: logOptions.dataDir,
      safeMode: logOptions.safeMode,
      clientSource: audit.clientSource,
      op: audit.op,
      mode: audit.mode,
      characterId: audit.characterId,
      branchId: audit.branchId,
      durationMs: performance.now() - startedAt,
      ok,
      ...(audit.summary ? { summary: audit.summary } : {}),
      ...(errorCode ? { errorCode } : {}),
    });
  }

  return async function executeTool<T extends Record<string, unknown>>(
    fn: (signal: AbortSignal | undefined) => Promise<T>,
    requestSignal?: AbortSignal,
    audit?: ToolAuditContext,
  ): Promise<CallToolResult> {
    const startedAt = performance.now();
    try {
      const signal =
        requestSignal && shutdownSignal
          ? AbortSignal.any([requestSignal, shutdownSignal])
          : requestSignal ?? shutdownSignal;
      const execute = () => {
        signal?.throwIfAborted();
        return fn(signal);
      };
      const payload = tracker ? await tracker.track(execute) : await execute();
      await logToolOp(audit, startedAt, true);
      return toolSuccess(payload);
    } catch (error) {
      const structured = toStructuredError(error);
      await logToolOp(audit, startedAt, false, structured.code);
      return toMcpToolErrorResult(error);
    }
  };
}

export function requireWriteAuthorization(safeMode: boolean): void {
  if (safeMode) {
    throw new McpToolError('AUTH_REVOKED', 'Writes are disabled in safe mode.', {
      retryable: false,
    });
  }
}

function sanitizeClientSlug(rawName: unknown): string {
  if (typeof rawName !== 'string') return 'client';
  const normalized = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 64);
  return /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(normalized) ? normalized : 'client';
}

export function resolveClientSource(server: McpServer, ctx: ServerContext): string {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const envelopeClient = envelope?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
  const legacyClient = server.server.getClientVersion();
  const rawName = envelopeClient?.name ?? legacyClient?.name;
  return `mcp:${sanitizeClientSlug(rawName)}`;
}

export function toCharacterSummary(char: CharacterRecord) {
  return {
    characterId: char.characterId,
    name: char.name,
    description: char.description,
    greeting: char.greeting,
    ...(char.structuredProfile ? { structuredProfile: char.structuredProfile } : {}),
    activePartitionId: char.activePartitionId,
    defaultThreadDeleted: Boolean(char.defaultThreadDeleted),
    createdAt: char.createdAt,
    updatedAt: char.updatedAt,
  };
}

export function toThreadSummary(thread: ThreadRecord) {
  return {
    threadId: thread.id,
    characterId: thread.characterId,
    name: thread.name,
    activePartitionId: thread.activePartitionId,
    partitions: Object.values(thread.partitions).map((part) => ({
      partitionId: part.partitionId,
      generation: part.generation,
      revisionSeq: part.revisionSeq,
      revisionToken: part.revisionToken,
      activeMessageCount: part.messages.length,
      archiveShardCount: part.archive.length,
    })),
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
  };
}

/**
 * Resolves normalized character, thread, and partition scope identifiers for read/write tools.
 */
export async function resolveThreadScope(
  facade: PersistenceFacade,
  rawCharacterId: string,
  rawThreadId?: string,
  rawPartitionId?: string,
): Promise<{
  character: CharacterRecord;
  thread: ThreadRecord;
  characterId: string;
  threadId: string;
  partitionId: string;
}> {
  const characterId = rawCharacterId.toLowerCase();
  const threadId = (rawThreadId ?? characterId).toLowerCase();

  const character = await facade.chat.getCharacter(characterId);
  if (!character) {
    throw new McpToolError('CHARACTER_NOT_FOUND', 'Character not found.', {
      field: 'characterId',
    });
  }

  if (threadId === characterId && character.defaultThreadDeleted) {
    throw new McpToolError('THREAD_NOT_FOUND', 'Default thread was deleted for this character.', {
      field: 'threadId',
    });
  }

  const thread =
    threadId === characterId ? character : await facade.chat.getThread(characterId, threadId);
  if (!thread) {
    throw new McpToolError('THREAD_NOT_FOUND', 'Thread not found.', {
      field: 'threadId',
    });
  }

  const partitionId = (rawPartitionId ?? thread.activePartitionId).toLowerCase();
  const matches = Object.keys(thread.partitions).filter((key) => key.toLowerCase() === partitionId);
  if (matches.length === 0) {
    throw new McpToolError('PARTITION_NOT_FOUND', 'Partition not found.', {
      field: 'partitionId',
    });
  }
  if (matches.length > 1) {
    throw new McpToolError('STORAGE_ERROR', 'Stored partition identifiers differ only by case.', {
      field: 'partitionId',
    });
  }

  return { character, thread, characterId, threadId, partitionId };
}

/**
 * Registers a tool while preserving full Zod JSON Schema exposure in `tools/list`
 * and routing `tools/call` input validation errors through `toMcpToolErrorResult`.
 */
export function registerValidatedTool<
  InputSchema extends z.ZodType,
  OutputSchema extends z.ZodType,
>(
  server: McpServer,
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: InputSchema;
    outputSchema: OutputSchema;
    annotations?: ToolAnnotations;
  },
  cb: (args: z.infer<InputSchema>, ctx: ServerContext) => Promise<CallToolResult>,
): void {
  const schema = config.inputSchema;
  const std = schema['~standard'];
  const deferredInputSchema = {
    '~standard': {
      version: std.version,
      vendor: std.vendor,
      jsonSchema: std.jsonSchema,
      validate: (value: unknown) => ({ value }),
    },
  } as unknown as InputSchema;

  server.registerTool(
    name,
    { ...config, inputSchema: deferredInputSchema } as never,
    (async (rawArgs: unknown, reqCtx: ServerContext) => {
      const parsed = schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return toMcpToolErrorResult(parsed.error);
      }
      return cb(parsed.data, reqCtx);
    }) as never,
  );
}

/**
 * Creates a character under membership + default thread cross-process fences.
 */
export async function createCharacterFenced(
  facade: PersistenceFacade,
  input: {
    characterId?: string;
    name: string;
    description: string;
    greeting?: string;
    structuredProfile?: StructuredProfile;
    activePartitionId?: string;
    signal?: AbortSignal;
  },
): Promise<CharacterRecord> {
  const targetId = (input.characterId ?? randomUUID()).toLowerCase();
  return facade.withFence(
    { membership: targetId, threads: [targetId] },
    async () => {
      const existing = await facade.chat.getCharacter(targetId);
      if (existing) {
        throw new McpToolError('CHARACTER_EXISTS', 'Character ID already exists.', {
          field: 'characterId',
        });
      }
      input.signal?.throwIfAborted();
      return facade.chat.createCharacter({
        id: targetId,
        name: input.name,
        description: input.description,
        ...(input.greeting !== undefined ? { greeting: input.greeting } : {}),
        signal: input.signal,
        ...(input.activePartitionId ? { activePartitionId: input.activePartitionId } : {}),
        ...(input.structuredProfile ? { structuredProfile: input.structuredProfile } : {}),
      });
    },
  );
}
