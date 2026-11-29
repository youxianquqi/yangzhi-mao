import { runHostDigestScan } from '../../persistence/host-digest-cli.ts';
import { expandWindowLookback, type PollWatchedFileResult } from '../../persistence/host-digest-window.ts';
import {
  commitDigestCursorBatch,
  resolveExistingDigestSources,
} from '../../persistence/session-watch.ts';
import { sanitizeDiagnosticText, McpToolError } from '../errors.ts';
import {
  CommitDigestCursorInputSchema,
  CommitDigestCursorOutputSchema,
  FetchPendingDigestInputSchema,
  FetchPendingDigestOutputSchema,
} from '../schemas.ts';
import {
  type RegisterDomainToolsContext,
  type ToolAuditContext,
  registerValidatedTool,
  requireWriteAuthorization,
  resolveClientSource,
} from './shared.ts';

function toDigestItem(result: PollWatchedFileResult) {
  switch (result.action) {
    case 'discovered_pending':
      return {
        action: result.action,
        filePath: result.filePath,
        host: result.entry.host,
        characterId: result.entry.characterId,
        threadId: result.entry.threadId,
        ...(result.entry.partitionId ? { partitionId: result.entry.partitionId } : {}),
        matchedToken: result.entry.matchedToken,
        nextOffset: result.entry.byteOffset,
        size: result.entry.lastSize,
        mtimeMs: result.entry.lastMtimeMs,
        pendingSnippetHash: result.entry.pendingSnippetHash,
        initialSnippet: result.initialSnippet,
      };
    case 'pending_ready':
    case 'confirmed_ready':
    case 'partial_only':
      return {
        action: result.action,
        filePath: result.filePath,
        host: result.entry.host,
        characterId: result.entry.characterId,
        threadId: result.entry.threadId,
        ...(result.entry.partitionId ? { partitionId: result.entry.partitionId } : {}),
        matchedToken: result.entry.matchedToken,
        byteOffset: result.window.byteOffset,
        nextOffset: result.window.nextByteOffset,
        size: result.window.fileSize,
        mtimeMs: result.window.mtimeMs,
        windowStartOffset: result.window.windowStartOffset,
        overlapContext: result.window.overlapContext,
        deltaChunk: result.window.deltaChunk,
        hasTrailingPartialLine: result.window.hasTrailingPartialLine,
        canExpandLookback: result.window.canExpandLookback,
        deltaLineCount: result.window.deltaLineCount,
      };
    case 'truncated_reset':
      return {
        action: result.action,
        filePath: result.filePath,
        host: result.entry.host,
        characterId: result.entry.characterId,
        threadId: result.entry.threadId,
        ...(result.entry.partitionId ? { partitionId: result.entry.partitionId } : {}),
        matchedToken: result.entry.matchedToken,
        nextOffset: result.alignedEndOffset,
        size: result.entry.lastSize,
        mtimeMs: result.entry.lastMtimeMs,
        pendingSnippetHash: result.entry.pendingSnippetHash,
      };
    case 'unchanged':
      return {
        action: result.action,
        filePath: result.filePath,
        host: result.entry.host,
        characterId: result.entry.characterId,
        threadId: result.entry.threadId,
        byteOffset: result.window.byteOffset,
        nextOffset: result.window.nextByteOffset,
        size: result.window.fileSize,
        mtimeMs: result.window.mtimeMs,
      };
    case 'skip_ignored':
      return {
        action: result.action,
        filePath: result.filePath,
        host: result.entry.host,
        characterId: result.entry.characterId,
        threadId: result.entry.threadId,
      };
    default:
      return null;
  }
}

/**
 * Registers background subagent digest inspection and cursor commit tools.
 */
export function registerDigestTools(ctx: RegisterDomainToolsContext): void {
  const { server, facade, safeMode, dataDir, executeTool, ensureDigestSourcesReady } = ctx;
  const resolvedDataDir = dataDir ?? facade.dataDir;
  function requireDataDir(): string {
    if (!resolvedDataDir) {
      throw new McpToolError('STORAGE_ERROR', 'Storage dataDir is unavailable.');
    }
    return resolvedDataDir;
  }

  registerValidatedTool(
    server,
    'fetch_pending_digest',
    {
      title: 'Fetch Pending Digest',
      description:
        'Read-only scan of tracked companion watch windows (and narrow unbound-token discovery) or expandBackward lookback for incomplete events. Capped at 5 files per scan.',
      inputSchema: FetchPendingDigestInputSchema,
      outputSchema: FetchPendingDigestOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) => {
      const audit: ToolAuditContext = {
        op: 'fetch_pending_digest',
        mode: 'read',
        clientSource: resolveClientSource(server, reqCtx),
      };
      return executeTool(async (signal) => {
        signal?.throwIfAborted();
        if (args.mode === 'expandBackward') {
          const expanded = await expandWindowLookback({
            filePath: args.filePath!,
            windowStartOffset: args.windowStartOffset!,
            lookbackBytes: args.lookbackBytes,
            maxTotalLookbackBytes: args.maxTotalLookbackBytes,
            alreadyLookedBackBytes: args.alreadyLookedBackBytes,
          });
          audit.summary = {
            mode: 'expandBackward',
            status: expanded.status,
            ...(expanded.status === 'ok'
              ? { bytesAdded: expanded.bytesAdded, reachedStart: expanded.reachedStart }
              : {}),
          };
          return {
            mode: 'expandBackward' as const,
            ...expanded,
          };
        }

        const targetDataDir = requireDataDir();
        await ensureDigestSourcesReady?.();

        const hasExplicitTargets = (args.dirs?.length ?? 0) > 0 || (args.files?.length ?? 0) > 0;
        const registeredSources = hasExplicitTargets
          ? undefined
          : await resolveExistingDigestSources(targetDataDir, args.host);

        const scan = await runHostDigestScan({
          dataDir: targetDataDir,
          host: args.host ?? 'host',
          dirs: args.dirs ?? [],
          files: args.files ?? [],
          ...(registeredSources ? { sources: registeredSources } : {}),
          cursorFileName: args.cursorFileName,
          overlapBytes: args.overlapBytes,
          maxDeltaBytes: args.maxDeltaBytes,
          maxFilesPerRun: args.maxFilesPerRun,
          safeMode: true,
        });

        const items = scan.results
          .map(toDigestItem)
          .filter((item): item is NonNullable<typeof item> => item !== null);
        const removedMissing = scan.results
          .filter((item): item is Extract<PollWatchedFileResult, { action: 'removed_missing' }> => item.action === 'removed_missing')
          .map((item) => ({
            filePath: item.filePath,
            characterId: item.archived.characterId,
            threadId: item.archived.threadId,
            matchedToken: item.archived.matchedToken,
          }));

        audit.summary = {
          mode: 'scan',
          status: scan.status,
          coldStart: scan.coldStart,
          itemCount: items.length,
          removedMissingCount: removedMissing.length,
          remainingCount: scan.remainingCount,
        };

        return {
          mode: 'scan' as const,
          status: scan.status,
          coldStart: scan.coldStart,
          directoryScanned: scan.directoryScanned,
          baselineCutoffMs: scan.baselineCutoffMs,
          baselineSkippedCount: scan.baselineSkippedCount,
          actionableCount: scan.actionableCount,
          remainingCount: scan.remainingCount,
          items,
          removedMissing,
          errors: scan.errors.map((err) => ({
            filePath: err.filePath,
            message: sanitizeDiagnosticText(err.message),
          })),
        };
      }, reqCtx.mcpReq.signal, audit);
    },
  );

  registerValidatedTool(
    server,
    'commit_digest_cursor',
    {
      title: 'Commit Digest Cursor',
      description:
        'Atomically update host-digest-cursor.json (lastDigestAt, byteOffsets, pending->confirmed/ignored, missing file cleanup) and bind matched tokens. Denied in SAFE_MODE=1.',
      inputSchema: CommitDigestCursorInputSchema,
      outputSchema: CommitDigestCursorOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, reqCtx) => {
      const audit: ToolAuditContext = {
        op: 'commit_digest_cursor',
        mode: 'write',
        clientSource: resolveClientSource(server, reqCtx),
      };
      return executeTool(async (signal) => {
        requireWriteAuthorization(safeMode);
        const committed = await commitDigestCursorBatch({
          dataDir: requireDataDir(),
          cursorFileName: args.cursorFileName,
          updates: args.updates,
          baseline: args.baseline,
          markDigestComplete: args.markDigestComplete,
          safeMode,
          signal,
        });
        audit.summary = {
          updatedCount: committed.updatedCount,
          archivedMissingCount: committed.archivedMissingCount,
          markDigestComplete: args.markDigestComplete,
        };
        return committed as unknown as Record<string, unknown>;
      }, reqCtx.mcpReq.signal, audit);
    },
  );
}
