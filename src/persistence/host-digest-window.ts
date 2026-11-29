import { type FileHandle, lstat, open } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import {
  isErrnoException,
  retryOnTransientFsError,
  sha256Hex,
} from './atomic-json.ts';
import {
  archiveMissingWatchEntry,
  collectClaimedTokenFiles,
  computeSnippetHash,
  containsDigestSubagentSignature,
  findLatestSessionWatchMatch,
  getWatchEntry,
  normalizeWatchPath,
  registerPendingWatch,
  resetWatchEntryForTruncation,
  type ArchivedMissingWatchEntry,
  type HostWatchEntry,
  type HostWatchState,
  type SessionWatchRegistry,
  type SessionWatchRegistryEntry,
} from './session-watch.ts';
import { persistenceError } from './types.ts';

export const DEFAULT_OVERLAP_BYTES = 4096;
export const DEFAULT_LOOKBACK_BYTES = 8192;
export const DEFAULT_MAX_LOOKBACK_BYTES = 256 * 1024;
export const DEFAULT_MAX_DELTA_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_FILES_PER_RUN = 5;
const TOKEN_SCAN_CHUNK_BYTES = 64 * 1024;
const TOKEN_SCAN_TAIL_BYTES = 256;

export interface ReadSlidingWindowOptions {
  filePath: string;
  byteOffset: number;
  overlapBytes?: number;
  maxDeltaBytes?: number;
}

export type SlidingWindowReadResult =
  | {
      status: 'missing';
      filePath: string;
    }
  | {
      status: 'truncated';
      filePath: string;
      previousByteOffset: number;
      fileSize: number;
      mtimeMs: number;
      resetByteOffset: 0;
    }
  | {
      status: 'unchanged';
      filePath: string;
      byteOffset: number;
      fileSize: number;
      mtimeMs: number;
      windowStartOffset: number;
      overlapContext: string;
      deltaChunk: '';
      nextByteOffset: number;
      hasTrailingPartialLine: false;
      canExpandLookback: boolean;
    }
  | {
      status: 'ok';
      filePath: string;
      byteOffset: number;
      fileSize: number;
      mtimeMs: number;
      windowStartOffset: number;
      overlapContext: string;
      deltaChunk: string;
      nextByteOffset: number;
      hasTrailingPartialLine: boolean;
      canExpandLookback: boolean;
      deltaLineCount: number;
    };

export interface ExpandWindowLookbackOptions {
  filePath: string;
  windowStartOffset: number;
  lookbackBytes?: number;
  maxTotalLookbackBytes?: number;
  alreadyLookedBackBytes?: number;
}

export type ExpandLookbackResult =
  | {
      status: 'missing';
      filePath: string;
    }
  | {
      status: 'truncated';
      filePath: string;
      windowStartOffset: number;
      fileSize: number;
    }
  | {
      status: 'ok';
      filePath: string;
      previousWindowStartOffset: number;
      newWindowStartOffset: number;
      prependedContext: string;
      bytesAdded: number;
      reachedStart: boolean;
      reachedLimit: boolean;
    };

async function readExactRange(fh: FileHandle, position: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buffer, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

function countNewlineBytes(buf: Buffer): number {
  let count = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

async function statRegularFileOrMissing(filePath: string): Promise<{ size: number; mtimeMs: number } | null> {
  try {
    const stat = await retryOnTransientFsError(() => lstat(filePath));
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw persistenceError('STORAGE_ERROR', `Refusing symlink or non-regular file: ${filePath}`);
    }
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return null;
    if (cause instanceof Error && cause.name === 'PersistenceError') throw cause;
    throw persistenceError('STORAGE_ERROR', `Failed to stat host log file: ${filePath}`, cause);
  }
}

async function openRegularFileOrMissing(filePath: string): Promise<FileHandle | null> {
  const stat = await statRegularFileOrMissing(filePath);
  if (!stat) return null;
  try {
    return await retryOnTransientFsError(() => open(filePath, 'r'));
  } catch (cause) {
    if (isErrnoException(cause) && cause.code === 'ENOENT') return null;
    throw persistenceError('STORAGE_ERROR', `Failed to open host log file: ${filePath}`, cause);
  }
}

/**
 * Reads `[Math.max(0, byteOffset - overlapBytes), byteOffset)` aligned to a complete line
 * as `overlapContext`, and `[byteOffset, lastNewline]` as `deltaChunk`, safely handling
 * multi-byte UTF-8 characters, partial trailing JSONL lines, truncation, and `ENOENT`.
 */
export async function readSlidingWindow(
  options: ReadSlidingWindowOptions,
): Promise<SlidingWindowReadResult> {
  const { filePath, byteOffset } = options;
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0) {
    throw persistenceError('INVALID_INPUT', 'byteOffset must be a non-negative safe integer.');
  }
  const overlapBytes = options.overlapBytes ?? DEFAULT_OVERLAP_BYTES;
  const maxDeltaBytes = options.maxDeltaBytes ?? DEFAULT_MAX_DELTA_BYTES;
  if (!Number.isSafeInteger(overlapBytes) || overlapBytes < 0) {
    throw persistenceError('INVALID_INPUT', 'overlapBytes must be a non-negative safe integer.');
  }
  if (!Number.isSafeInteger(maxDeltaBytes) || maxDeltaBytes < 1) {
    throw persistenceError('INVALID_INPUT', 'maxDeltaBytes must be a positive safe integer.');
  }

  const fh = await openRegularFileOrMissing(filePath);
  if (!fh) {
    return { status: 'missing', filePath };
  }

  try {
    const stat = await fh.stat();
    if (stat.size < byteOffset) {
      return {
        status: 'truncated',
        filePath,
        previousByteOffset: byteOffset,
        fileSize: stat.size,
        mtimeMs: stat.mtimeMs,
        resetByteOffset: 0,
      };
    }

    if (stat.size === byteOffset) {
      return {
        status: 'unchanged',
        filePath,
        byteOffset,
        fileSize: stat.size,
        mtimeMs: stat.mtimeMs,
        windowStartOffset: byteOffset,
        overlapContext: '',
        deltaChunk: '',
        nextByteOffset: byteOffset,
        hasTrailingPartialLine: false,
        canExpandLookback: byteOffset > 0,
      };
    }

    const deltaLength = Math.min(stat.size - byteOffset, maxDeltaBytes);
    const deltaBuf = await readExactRange(fh, byteOffset, deltaLength);
    const lastNewline = deltaBuf.lastIndexOf(0x0a);

    let deltaChunk = '';
    let nextByteOffset = byteOffset;
    let deltaLineCount = 0;
    let hasTrailingPartialLine = false;

    if (lastNewline === -1) {
      hasTrailingPartialLine = deltaBuf.length > 0;
    } else {
      const completeLen = lastNewline + 1;
      const completeSlice = deltaBuf.subarray(0, completeLen);
      deltaChunk = completeSlice.toString('utf8');
      nextByteOffset = byteOffset + completeLen;
      deltaLineCount = countNewlineBytes(completeSlice);
      hasTrailingPartialLine = nextByteOffset < stat.size;
    }

    let windowStartOffset = byteOffset;
    let overlapContext = '';

    if (byteOffset > 0 && overlapBytes > 0) {
      const rawStart = Math.max(0, byteOffset - overlapBytes);
      const overlapBuf = await readExactRange(fh, rawStart, byteOffset - rawStart);
      if (rawStart === 0) {
        if (overlapBuf.length > 0 && overlapBuf[overlapBuf.length - 1] === 0x0a) {
          windowStartOffset = 0;
          overlapContext = overlapBuf.toString('utf8');
        } else {
          const lastOverlapNl = overlapBuf.lastIndexOf(0x0a);
          if (lastOverlapNl >= 0) {
            windowStartOffset = 0;
            overlapContext = overlapBuf.subarray(0, lastOverlapNl + 1).toString('utf8');
          }
        }
      } else {
        const firstNewline = overlapBuf.indexOf(0x0a);
        if (firstNewline !== -1 && firstNewline < overlapBuf.length - 1) {
          windowStartOffset = rawStart + firstNewline + 1;
          overlapContext = overlapBuf.subarray(firstNewline + 1).toString('utf8');
        }
      }
    }

    return {
      status: 'ok',
      filePath,
      byteOffset,
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
      windowStartOffset,
      overlapContext,
      deltaChunk,
      nextByteOffset,
      hasTrailingPartialLine,
      canExpandLookback: windowStartOffset > 0,
      deltaLineCount,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Pulls earlier complete lines before `windowStartOffset` in `lookbackBytes` increments,
 * aligning strictly to complete newline and UTF-8 codepoint boundaries until file byte `0` or cap.
 */
export async function expandWindowLookback(
  options: ExpandWindowLookbackOptions,
): Promise<ExpandLookbackResult> {
  const { filePath, windowStartOffset } = options;
  if (!Number.isSafeInteger(windowStartOffset) || windowStartOffset < 0) {
    throw persistenceError('INVALID_INPUT', 'windowStartOffset must be a non-negative safe integer.');
  }
  const lookbackBytes = options.lookbackBytes ?? DEFAULT_LOOKBACK_BYTES;
  const maxTotalLookbackBytes = options.maxTotalLookbackBytes ?? DEFAULT_MAX_LOOKBACK_BYTES;
  const alreadyLookedBackBytes = options.alreadyLookedBackBytes ?? 0;
  if (!Number.isSafeInteger(lookbackBytes) || lookbackBytes < 1) {
    throw persistenceError('INVALID_INPUT', 'lookbackBytes must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(maxTotalLookbackBytes) || maxTotalLookbackBytes < 0) {
    throw persistenceError('INVALID_INPUT', 'maxTotalLookbackBytes must be a non-negative safe integer.');
  }
  if (!Number.isSafeInteger(alreadyLookedBackBytes) || alreadyLookedBackBytes < 0) {
    throw persistenceError('INVALID_INPUT', 'alreadyLookedBackBytes must be a non-negative safe integer.');
  }

  if (windowStartOffset === 0) {
    return {
      status: 'ok',
      filePath,
      previousWindowStartOffset: 0,
      newWindowStartOffset: 0,
      prependedContext: '',
      bytesAdded: 0,
      reachedStart: true,
      reachedLimit: false,
    };
  }

  const remainingBudget = Math.max(0, maxTotalLookbackBytes - alreadyLookedBackBytes);
  if (remainingBudget === 0) {
    return {
      status: 'ok',
      filePath,
      previousWindowStartOffset: windowStartOffset,
      newWindowStartOffset: windowStartOffset,
      prependedContext: '',
      bytesAdded: 0,
      reachedStart: false,
      reachedLimit: true,
    };
  }

  const fh = await openRegularFileOrMissing(filePath);
  if (!fh) {
    return { status: 'missing', filePath };
  }

  try {
    const stat = await fh.stat();
    if (stat.size < windowStartOffset) {
      return {
        status: 'truncated',
        filePath,
        windowStartOffset,
        fileSize: stat.size,
      };
    }

    let step = Math.min(lookbackBytes, remainingBudget, windowStartOffset);
    while (true) {
      const candidateStart = Math.max(0, windowStartOffset - step);
      const buf = await readExactRange(fh, candidateStart, windowStartOffset - candidateStart);

      if (candidateStart === 0) {
        return {
          status: 'ok',
          filePath,
          previousWindowStartOffset: windowStartOffset,
          newWindowStartOffset: 0,
          prependedContext: buf.toString('utf8'),
          bytesAdded: windowStartOffset,
          reachedStart: true,
          reachedLimit: false,
        };
      }

      const firstNewline = buf.indexOf(0x0a);
      if (firstNewline !== -1 && firstNewline < buf.length - 1) {
        const newWindowStartOffset = candidateStart + firstNewline + 1;
        const prependedContext = buf.subarray(firstNewline + 1).toString('utf8');
        const bytesAdded = windowStartOffset - newWindowStartOffset;
        return {
          status: 'ok',
          filePath,
          previousWindowStartOffset: windowStartOffset,
          newWindowStartOffset,
          prependedContext,
          bytesAdded,
          reachedStart: false,
          reachedLimit: bytesAdded >= remainingBudget,
        };
      }

      if (step < remainingBudget && candidateStart > 0) {
        step = Math.min(remainingBudget, windowStartOffset, step + lookbackBytes);
        continue;
      }

      return {
        status: 'ok',
        filePath,
        previousWindowStartOffset: windowStartOffset,
        newWindowStartOffset: windowStartOffset,
        prependedContext: '',
        bytesAdded: 0,
        reachedStart: false,
        reachedLimit: true,
      };
    }
  } finally {
    await fh.close().catch(() => {});
  }
}

export interface FileTokenScanResult {
  status: 'missing' | 'digest_self' | 'ok';
  filePath: string;
  fileSize?: number;
  mtimeMs?: number;
  alignedEndOffset?: number;
  matchedEntry?: SessionWatchRegistryEntry | null;
  pendingSnippetHash?: string;
  tailSnippet?: string;
}

/**
 * Streams a host log file in bounded chunks to locate active registered `wm_<hex>` tokens
 * without loading entire large files into memory at once. Permanently skips digest subagent logs.
 */
export async function scanFileForRegistryTokens(
  filePath: string,
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[],
  options: {
    overlapBytes?: number;
    nowMs?: number;
    maxAgeMs?: number;
    claimedTokenFiles?: ReadonlyMap<string, string>;
  } = {},
): Promise<FileTokenScanResult> {
  const fh = await openRegularFileOrMissing(filePath);
  if (!fh) {
    return { status: 'missing', filePath };
  }

  const overlapBytes = options.overlapBytes ?? DEFAULT_OVERLAP_BYTES;

  try {
    const stat = await fh.stat();
    if (stat.size === 0) {
      return {
        status: 'ok',
        filePath,
        fileSize: 0,
        mtimeMs: stat.mtimeMs,
        alignedEndOffset: 0,
        matchedEntry: null,
        pendingSnippetHash: '',
        tailSnippet: '',
      };
    }

    let pos = 0;
    let lastNewlineOffset = -1;
    let carryText = '';
    let latestMatch: SessionWatchRegistryEntry | null = null;
    const decoder = new StringDecoder('utf8');

    while (pos < stat.size) {
      const len = Math.min(TOKEN_SCAN_CHUNK_BYTES, stat.size - pos);
      const chunk = await readExactRange(fh, pos, len);
      const nlIdx = chunk.lastIndexOf(0x0a);
      if (nlIdx !== -1) {
        lastNewlineOffset = pos + nlIdx + 1;
      }

      const decoded = pos + len >= stat.size ? decoder.write(chunk) + decoder.end() : decoder.write(chunk);
      const combined = carryText + decoded;
      if (containsDigestSubagentSignature(combined)) {
        return {
          status: 'digest_self',
          filePath,
          fileSize: stat.size,
          mtimeMs: stat.mtimeMs,
        };
      }
      const found = findLatestSessionWatchMatch(registry, combined, {
        nowMs: options.nowMs,
        maxAgeMs: options.maxAgeMs,
        targetFilePath: filePath,
        claimedTokenFiles: options.claimedTokenFiles,
      });
      if (found) {
        latestMatch = found;
      }

      carryText = combined.length > TOKEN_SCAN_TAIL_BYTES ? combined.slice(-TOKEN_SCAN_TAIL_BYTES) : combined;
      pos += len;
    }

    const alignedEndOffset = lastNewlineOffset > 0 ? lastNewlineOffset : 0;
    let tailSnippet = '';
    if (alignedEndOffset > 0 && latestMatch) {
      const snippetStart = Math.max(0, alignedEndOffset - overlapBytes);
      const rawSnippet = await readExactRange(fh, snippetStart, alignedEndOffset - snippetStart);
      if (snippetStart === 0) {
        tailSnippet = rawSnippet.toString('utf8');
      } else {
        const firstNl = rawSnippet.indexOf(0x0a);
        tailSnippet =
          firstNl !== -1 && firstNl < rawSnippet.length - 1
            ? rawSnippet.subarray(firstNl + 1).toString('utf8')
            : '';
      }
    }

    return {
      status: 'ok',
      filePath,
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
      alignedEndOffset,
      matchedEntry: alignedEndOffset > 0 ? latestMatch : null,
      pendingSnippetHash: latestMatch && tailSnippet ? computeSnippetHash(tailSnippet) : sha256Hex(''),
      tailSnippet,
    };
  } finally {
    await fh.close().catch(() => {});
  }
}

export type PollWatchedFileResult =
  | { action: 'skip_ignored'; filePath: string; entry: HostWatchEntry }
  | { action: 'skip_digest_self'; filePath: string }
  | { action: 'removed_missing'; filePath: string; archived: ArchivedMissingWatchEntry }
  | { action: 'missing'; filePath: string }
  | { action: 'unmatched'; filePath: string }
  | { action: 'discovered_pending'; filePath: string; entry: HostWatchEntry; initialSnippet: string }
  | { action: 'unchanged'; filePath: string; entry: HostWatchEntry; window: Extract<SlidingWindowReadResult, { status: 'unchanged' }> }
  | { action: 'partial_only'; filePath: string; entry: HostWatchEntry; window: Extract<SlidingWindowReadResult, { status: 'ok' }> }
  | { action: 'pending_ready'; filePath: string; entry: HostWatchEntry; window: Extract<SlidingWindowReadResult, { status: 'ok' }> }
  | { action: 'confirmed_ready'; filePath: string; entry: HostWatchEntry; window: Extract<SlidingWindowReadResult, { status: 'ok' }> }
  | { action: 'truncated_reset'; filePath: string; entry: HostWatchEntry; revalidated: boolean; alignedEndOffset: number };

export interface PollWatchedFileOptions {
  filePath: string;
  host: string;
  state: HostWatchState;
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[];
  overlapBytes?: number;
  maxDeltaBytes?: number;
  nowMs?: number;
  maxAgeMs?: number;
  claimedTokenFiles?: ReadonlyMap<string, string>;
}

/**
 * Evaluates a single candidate or tracked host log file through the two-stage state machine
 * and overlapping sliding window reader, handling truncation and `ENOENT` deletion safely.
 */
export async function pollWatchedFile(options: PollWatchedFileOptions): Promise<PollWatchedFileResult> {
  const normalizedPath = normalizeWatchPath(options.filePath);
  const existing = getWatchEntry(options.state, normalizedPath);
  const nowMs = options.nowMs ?? Date.now();

  if (existing && (existing.status === 'ignored' || existing.status === 'rejected')) {
    return { action: 'skip_ignored', filePath: normalizedPath, entry: existing };
  }

  if (!existing) {
    const scan = await scanFileForRegistryTokens(normalizedPath, options.registry, {
      overlapBytes: options.overlapBytes,
      nowMs,
      maxAgeMs: options.maxAgeMs,
      claimedTokenFiles: options.claimedTokenFiles,
    });
    if (scan.status === 'missing') {
      return { action: 'missing', filePath: normalizedPath };
    }
    if (scan.status === 'digest_self') {
      return { action: 'skip_digest_self', filePath: normalizedPath };
    }
    if (!scan.matchedEntry || !scan.alignedEndOffset) {
      return { action: 'unmatched', filePath: normalizedPath };
    }
    const pendingEntry = registerPendingWatch(options.state, {
      filePath: normalizedPath,
      host: options.host,
      characterId: scan.matchedEntry.characterId,
      threadId: scan.matchedEntry.threadId,
      partitionId: scan.matchedEntry.partitionId,
      matchedToken: scan.matchedEntry.token,
      byteOffset: scan.alignedEndOffset,
      lastSize: scan.fileSize ?? 0,
      lastMtimeMs: scan.mtimeMs ?? 0,
      pendingSnippetHash: scan.pendingSnippetHash ?? sha256Hex(''),
      nowMs,
    });
    return {
      action: 'discovered_pending',
      filePath: normalizedPath,
      entry: pendingEntry,
      initialSnippet: scan.tailSnippet ?? '',
    };
  }

  // Fast stat check before opening/reading tracked files when metadata and offset show zero change.
  const preStat = await statRegularFileOrMissing(normalizedPath);
  if (!preStat) {
    const archived = archiveMissingWatchEntry(options.state, normalizedPath, nowMs)!;
    return { action: 'removed_missing', filePath: normalizedPath, archived };
  }
  if (
    preStat.size === existing.lastSize &&
    preStat.mtimeMs === existing.lastMtimeMs &&
    existing.byteOffset >= preStat.size
  ) {
    return {
      action: 'unchanged',
      filePath: normalizedPath,
      entry: existing,
      window: {
        status: 'unchanged',
        filePath: normalizedPath,
        byteOffset: existing.byteOffset,
        fileSize: preStat.size,
        mtimeMs: preStat.mtimeMs,
        windowStartOffset: existing.byteOffset,
        overlapContext: '',
        deltaChunk: '',
        nextByteOffset: existing.byteOffset,
        hasTrailingPartialLine: false,
        canExpandLookback: existing.byteOffset > 0,
      },
    };
  }

  const window = await readSlidingWindow({
    filePath: normalizedPath,
    byteOffset: existing.byteOffset,
    overlapBytes: options.overlapBytes,
    maxDeltaBytes: options.maxDeltaBytes,
  });

  if (window.status === 'missing') {
    const archived = archiveMissingWatchEntry(options.state, normalizedPath, nowMs)!;
    return { action: 'removed_missing', filePath: normalizedPath, archived };
  }

  if (window.status === 'truncated') {
    const rescan = await scanFileForRegistryTokens(normalizedPath, options.registry, {
      overlapBytes: options.overlapBytes,
      nowMs,
      maxAgeMs: options.maxAgeMs,
      claimedTokenFiles: options.claimedTokenFiles,
    });
    if (rescan.status === 'missing') {
      const archived = archiveMissingWatchEntry(options.state, normalizedPath, nowMs)!;
      return { action: 'removed_missing', filePath: normalizedPath, archived };
    }
    if (rescan.status === 'digest_self') {
      delete options.state.files[normalizedPath];
      return { action: 'skip_digest_self', filePath: normalizedPath };
    }
    const revalidated = Boolean(rescan.matchedEntry && (rescan.alignedEndOffset ?? 0) > 0);
    const resetEntry = resetWatchEntryForTruncation(options.state, normalizedPath, {
      lastSize: rescan.fileSize ?? window.fileSize,
      lastMtimeMs: rescan.mtimeMs ?? window.mtimeMs,
      ...(rescan.matchedEntry
        ? {
            matchedToken: rescan.matchedEntry.token,
            characterId: rescan.matchedEntry.characterId,
            threadId: rescan.matchedEntry.threadId,
            partitionId: rescan.matchedEntry.partitionId,
          }
        : {}),
      pendingSnippetHash: rescan.pendingSnippetHash ?? '',
      nowMs,
    })!;
    return {
      action: 'truncated_reset',
      filePath: normalizedPath,
      entry: resetEntry,
      revalidated,
      alignedEndOffset: rescan.alignedEndOffset ?? 0,
    };
  }

  if (window.status === 'unchanged') {
    return { action: 'unchanged', filePath: normalizedPath, entry: existing, window };
  }

  if (window.deltaChunk.length === 0) {
    options.state.files[normalizedPath] = {
      ...existing,
      lastSize: window.fileSize,
      lastMtimeMs: window.mtimeMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    options.state.updatedAt = new Date(nowMs).toISOString();
    return { action: 'partial_only', filePath: normalizedPath, entry: options.state.files[normalizedPath], window };
  }

  if (existing.status === 'pending') {
    if (
      containsDigestSubagentSignature(window.deltaChunk) ||
      containsDigestSubagentSignature(window.overlapContext)
    ) {
      delete options.state.files[normalizedPath];
      return { action: 'skip_digest_self', filePath: normalizedPath };
    }
    return { action: 'pending_ready', filePath: normalizedPath, entry: existing, window };
  }

  return { action: 'confirmed_ready', filePath: normalizedPath, entry: existing, window };
}

export interface BatchScanError {
  filePath: string;
  message: string;
}

export interface PollHostWatchBatchOptions {
  host: string;
  hostByFile?: ReadonlyMap<string, string>;
  candidateFiles: readonly string[];
  state: HostWatchState;
  registry: SessionWatchRegistry | readonly SessionWatchRegistryEntry[];
  overlapBytes?: number;
  maxDeltaBytes?: number;
  maxFilesPerRun?: number;
  nowMs?: number;
  maxAgeMs?: number;
  onFileProcessed?: (outcome: PollWatchedFileResult) => Promise<void> | void;
}

export interface PollHostWatchBatchResult {
  results: PollWatchedFileResult[];
  errors: BatchScanError[];
  remainingCount: number;
}

/**
 * Polls tracked watch entries and candidate host log files without letting a deleted
 * or unreadable file abort the rest of the batch, capping active reads per run.
 */
export async function pollHostWatchBatch(
  options: PollHostWatchBatchOptions,
): Promise<PollHostWatchBatchResult> {
  const uniquePaths = new Set<string>();
  for (const key of Object.keys(options.state.files)) {
    uniquePaths.add(normalizeWatchPath(key));
  }
  for (const candidate of options.candidateFiles) {
    if (candidate.trim()) uniquePaths.add(normalizeWatchPath(candidate));
  }

  const maxFilesPerRun = options.maxFilesPerRun ?? Infinity;
  const results: PollWatchedFileResult[] = [];
  const errors: BatchScanError[] = [];
  const claimedTokenFiles = collectClaimedTokenFiles(options.registry, options.state);

  let activeProcessed = 0;
  let remainingCount = 0;

  for (const filePath of uniquePaths) {
    const existing = getWatchEntry(options.state, filePath);
    if (existing && (existing.status === 'ignored' || existing.status === 'rejected')) {
      results.push({ action: 'skip_ignored', filePath, entry: existing });
      continue;
    }

    if (existing) {
      try {
        const preStat = await statRegularFileOrMissing(filePath);
        if (
          preStat &&
          preStat.size === existing.lastSize &&
          preStat.mtimeMs === existing.lastMtimeMs &&
          existing.byteOffset >= preStat.size
        ) {
          results.push({
            action: 'unchanged',
            filePath,
            entry: existing,
            window: {
              status: 'unchanged',
              filePath,
              byteOffset: existing.byteOffset,
              fileSize: preStat.size,
              mtimeMs: preStat.mtimeMs,
              windowStartOffset: existing.byteOffset,
              overlapContext: '',
              deltaChunk: '',
              nextByteOffset: existing.byteOffset,
              hasTrailingPartialLine: false,
              canExpandLookback: existing.byteOffset > 0,
            },
          });
          continue;
        }
      } catch (cause) {
        errors.push({
          filePath,
          message: cause instanceof Error ? cause.message : String(cause),
        });
        continue;
      }
    }

    if (activeProcessed >= maxFilesPerRun) {
      remainingCount++;
      continue;
    }

    activeProcessed++;
    try {
      const outcome = await pollWatchedFile({
        filePath,
        host: existing?.host ?? options.hostByFile?.get(filePath) ?? options.host,
        state: options.state,
        registry: options.registry,
        overlapBytes: options.overlapBytes,
        maxDeltaBytes: options.maxDeltaBytes,
        nowMs: options.nowMs,
        maxAgeMs: options.maxAgeMs,
        claimedTokenFiles,
      });
      if (outcome.action === 'discovered_pending') {
        claimedTokenFiles.set(outcome.entry.matchedToken, outcome.filePath);
      } else if (outcome.action === 'truncated_reset' && outcome.revalidated) {
        claimedTokenFiles.set(outcome.entry.matchedToken, outcome.filePath);
      }
      results.push(outcome);
      await options.onFileProcessed?.(outcome);
    } catch (cause) {
      errors.push({
        filePath,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  return { results, errors, remainingCount };
}
