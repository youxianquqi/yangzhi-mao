import { lstat, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeDiagnosticText } from '../mcp/errors.ts';
import { isErrnoException } from './atomic-json.ts';
import {
  DEFAULT_LOOKBACK_BYTES,
  DEFAULT_MAX_DELTA_BYTES,
  DEFAULT_MAX_FILES_PER_RUN,
  DEFAULT_MAX_LOOKBACK_BYTES,
  DEFAULT_OVERLAP_BYTES,
  expandWindowLookback,
  pollHostWatchBatch,
  type PollWatchedFileResult,
} from './host-digest-window.ts';
import {
  DEFAULT_BASELINE_SKIPPED_CAP,
  DEFAULT_COLD_START_WINDOW_MS,
  DEFAULT_TOKEN_CLOCK_TOLERANCE_MS,
  HOST_DIGEST_CURSOR_FILENAME,
  advanceWatchCursor,
  bindSessionWatchTokens,
  confirmPendingWatch,
  getUnboundRegistryEntries,
  hostWatchStateExists,
  matchSessionWatchTokens,
  readHostWatchState,
  readSessionWatchRegistry,
  rejectOrIgnoreWatch,
  saveHostWatchState,
} from './session-watch.ts';

const DEFAULT_LOG_EXTENSIONS = new Set(['.jsonl', '.log', '.json']);
const MAX_DISCOVERY_FILES = 500;
const MAX_DISCOVERY_WALK_ENTRIES = 5000;
const MAX_DISCOVERY_DEPTH = 6;

export interface CandidateLogFileStat {
  filePath: string;
  size: number;
  mtimeMs: number;
  birthtimeMs?: number;
  host?: string;
}

export interface CollectCandidateLogOptions {
  minMtimeMs?: number;
  maxWalkEntries?: number;
}

export async function collectCandidateLogFileStats(
  roots: readonly string[],
  maxFiles = MAX_DISCOVERY_FILES,
  options: CollectCandidateLogOptions = {},
): Promise<CandidateLogFileStat[]> {
  const results: CandidateLogFileStat[] = [];
  const maxWalkEntries = Math.max(maxFiles, options.maxWalkEntries ?? MAX_DISCOVERY_WALK_ENTRIES);
  let visited = 0;

  async function walk(target: string, depth: number): Promise<void> {
    if (visited >= maxWalkEntries || depth > MAX_DISCOVERY_DEPTH) return;
    let stat;
    try {
      stat = await lstat(target);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') return;
      return;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      visited++;
      const ext = extname(target).toLowerCase();
      if ((!ext || DEFAULT_LOG_EXTENSIONS.has(ext)) && (options.minMtimeMs === undefined || stat.mtimeMs >= options.minMtimeMs)) {
        results.push({
          filePath: resolve(target),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          birthtimeMs: stat.birthtimeMs,
        });
      }
      return;
    }
    if (!stat.isDirectory()) return;

    let entries;
    try {
      entries = await readdir(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= maxWalkEntries) break;
      if (entry.isSymbolicLink()) continue;
      await walk(join(target, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (visited >= maxWalkEntries) break;
    if (root.trim()) {
      await walk(resolve(root), 0);
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.length > maxFiles ? results.slice(0, maxFiles) : results;
}

export async function collectCandidateLogFiles(
  roots: readonly string[],
  maxFiles = MAX_DISCOVERY_FILES,
): Promise<string[]> {
  const stats = await collectCandidateLogFileStats(roots, maxFiles);
  return stats.map((item) => item.filePath);
}

export interface HostDigestSourceTarget {
  host: string;
  dir: string;
}

export interface HostDigestScanParams {
  dataDir: string;
  host?: string;
  files?: readonly string[];
  dirs?: readonly string[];
  sources?: readonly HostDigestSourceTarget[];
  cursorFileName?: string;
  overlapBytes?: number;
  maxDeltaBytes?: number;
  maxFilesPerRun?: number;
  nowMs?: number;
  safeMode?: boolean;
}

export async function runHostDigestScan(params: HostDigestScanParams) {
  const nowMs = params.nowMs ?? Date.now();
  const safeMode = params.safeMode ?? process.env.SAFE_MODE === '1';
  const cursorFileName = params.cursorFileName ?? HOST_DIGEST_CURSOR_FILENAME;
  const maxFilesPerRun = params.maxFilesPerRun ?? DEFAULT_MAX_FILES_PER_RUN;

  const cursorExists = await hostWatchStateExists(params.dataDir, cursorFileName);
  const [registry, state] = await Promise.all([
    readSessionWatchRegistry(params.dataDir, { nowMs }),
    readHostWatchState(params.dataDir, nowMs, cursorFileName),
  ]);
  const isColdStart =
    !cursorExists ||
    (!state.baseline &&
      Object.keys(state.files).length === 0 &&
      !state.lastDigestAt &&
      state.digestCooldownUntil !== undefined);
  const unboundTokens = getUnboundRegistryEntries(registry, { nowMs });

  let directoryScanned = false;
  let baselineSkippedCount = 0;
  const baselineSkippedFiles: string[] = [];
  const candidateFiles: string[] = [];

  const earliestUnboundMs =
    unboundTokens.length > 0
      ? Math.min(...unboundTokens.map((entry) => Date.parse(entry.issuedAt))) - DEFAULT_TOKEN_CLOCK_TOLERANCE_MS
      : undefined;
  const coldStartCutoffMs = nowMs - DEFAULT_COLD_START_WINDOW_MS;
  const effectiveCutoffMs = isColdStart
    ? earliestUnboundMs !== undefined
      ? Math.min(coldStartCutoffMs, earliestUnboundMs)
      : coldStartCutoffMs
    : earliestUnboundMs;

  const hostLabel = params.host?.trim() || 'host';
  const hostByFile = new Map<string, string>();
  const minDiscoveryMtimeMs = !isColdStart && effectiveCutoffMs !== undefined ? effectiveCutoffMs : undefined;

  // Zero full-directory scan: only inspect directories on cold start or when unbound tokens exist.
  if (isColdStart || unboundTokens.length > 0) {
    const discoveredStats: CandidateLogFileStat[] = [];
    if (params.sources && params.sources.length > 0) {
      directoryScanned = true;
      for (const source of params.sources) {
        if (!source.dir.trim()) continue;
        const sourceStats = await collectCandidateLogFileStats([source.dir], MAX_DISCOVERY_FILES, {
          minMtimeMs: minDiscoveryMtimeMs,
        });
        for (const item of sourceStats) {
          if (!hostByFile.has(item.filePath)) {
            hostByFile.set(item.filePath, source.host);
            discoveredStats.push({ ...item, host: source.host });
          }
        }
      }
    } else if (params.dirs && params.dirs.length > 0) {
      directoryScanned = true;
      discoveredStats.push(
        ...(await collectCandidateLogFileStats(params.dirs, MAX_DISCOVERY_FILES, {
          minMtimeMs: minDiscoveryMtimeMs,
        })),
      );
    }
    if (params.files && params.files.length > 0) {
      for (const file of params.files) {
        if (!file.trim()) continue;
        const resolved = resolve(file);
        if (discoveredStats.some((item) => item.filePath === resolved)) continue;
        try {
          const stat = await lstat(resolved);
          if (!stat.isSymbolicLink() && stat.isFile()) {
            discoveredStats.push({
              filePath: resolved,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              birthtimeMs: stat.birthtimeMs,
            });
          }
        } catch (cause) {
          if (!isErrnoException(cause) || cause.code !== 'ENOENT') throw cause;
        }
      }
    }

    const eligibleStats: CandidateLogFileStat[] = [];
    for (const item of discoveredStats) {
      if (state.files[item.filePath]) continue;
      if (effectiveCutoffMs !== undefined && item.mtimeMs < effectiveCutoffMs) {
        if (isColdStart) {
          baselineSkippedCount++;
          if (baselineSkippedFiles.length < DEFAULT_BASELINE_SKIPPED_CAP) {
            baselineSkippedFiles.push(item.filePath);
          }
        }
        continue;
      }
      if (unboundTokens.length > 0) {
        eligibleStats.push(item);
      }
    }
    // Lock earliest-created / earliest-modified source file first for 1-to-1 token binding.
    eligibleStats.sort((a, b) => {
      const aCreated = a.birthtimeMs && a.birthtimeMs > 0 ? a.birthtimeMs : a.mtimeMs;
      const bCreated = b.birthtimeMs && b.birthtimeMs > 0 ? b.birthtimeMs : b.mtimeMs;
      if (aCreated !== bCreated) return aCreated - bCreated;
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.filePath.localeCompare(b.filePath);
    });
    for (const item of eligibleStats) {
      candidateFiles.push(item.filePath);
    }
  } else if (params.files && params.files.length > 0) {
    // Tracked explicit files still get polled via `state.files`; only include explicit files already in `state.files`.
    for (const file of params.files) {
      const resolved = resolve(file);
      if (state.files[resolved]) {
        candidateFiles.push(resolved);
      }
    }
  }

  if (isColdStart) {
    state.baseline = {
      establishedAt: new Date(nowMs).toISOString(),
      cutoffMs: effectiveCutoffMs ?? coldStartCutoffMs,
      skippedCount: baselineSkippedCount,
      ...(baselineSkippedFiles.length > 0 ? { skippedFiles: baselineSkippedFiles } : {}),
    };
    state.updatedAt = new Date(nowMs).toISOString();
    if (!safeMode) {
      await saveHostWatchState(params.dataDir, state, { safeMode, nowMs, cursorFileName });
    }
  }

  const pendingBindings: Array<{ token: string; filePath: string }> = [];
  const claimedBindingTokens = new Set<string>(
    registry.entries.filter((entry) => Boolean(entry.boundFilePath)).map((entry) => entry.token),
  );
  for (const existingEntry of Object.values(state.files)) {
    claimedBindingTokens.add(existingEntry.matchedToken);
  }
  const batch = await pollHostWatchBatch({
    host: hostLabel,
    hostByFile,
    candidateFiles,
    state,
    registry,
    overlapBytes: params.overlapBytes ?? DEFAULT_OVERLAP_BYTES,
    maxDeltaBytes: params.maxDeltaBytes ?? DEFAULT_MAX_DELTA_BYTES,
    maxFilesPerRun,
    nowMs,
    onFileProcessed: async (outcome) => {
      if (outcome.action === 'discovered_pending') {
        if (!claimedBindingTokens.has(outcome.entry.matchedToken)) {
          claimedBindingTokens.add(outcome.entry.matchedToken);
          pendingBindings.push({ token: outcome.entry.matchedToken, filePath: outcome.filePath });
        }
      } else if (
        (outcome.action === 'pending_ready' || outcome.action === 'confirmed_ready') &&
        unboundTokens.length > 0
      ) {
        const extraMatches = matchSessionWatchTokens(unboundTokens, outcome.window.deltaChunk, {
          nowMs,
          targetFilePath: outcome.filePath,
        });
        for (const matched of extraMatches) {
          if (!claimedBindingTokens.has(matched.token)) {
            claimedBindingTokens.add(matched.token);
            pendingBindings.push({ token: matched.token, filePath: outcome.filePath });
          }
        }
      }

      if (
        !safeMode &&
        (outcome.action === 'discovered_pending' ||
          outcome.action === 'removed_missing' ||
          outcome.action === 'truncated_reset' ||
          outcome.action === 'partial_only')
      ) {
        await saveHostWatchState(params.dataDir, state, { safeMode, nowMs, cursorFileName });
      }
    },
  });

  if (!safeMode && pendingBindings.length > 0) {
    await bindSessionWatchTokens(params.dataDir, pendingBindings, { safeMode, nowMs });
  }

  const actionableCount = batch.results.filter(
    (r) => r.action === 'pending_ready' || r.action === 'confirmed_ready',
  ).length;
  const hasStateEvents = batch.results.some(
    (r) =>
      r.action === 'discovered_pending' ||
      r.action === 'truncated_reset' ||
      r.action === 'removed_missing',
  );

  return {
    status: actionableCount === 0 && !hasStateEvents && batch.remainingCount === 0 ? ('noop' as const) : ('ok' as const),
    coldStart: isColdStart,
    directoryScanned,
    baselineCutoffMs: effectiveCutoffMs ?? coldStartCutoffMs,
    baselineSkippedCount,
    actionableCount,
    remainingCount: batch.remainingCount,
    results: batch.results.map((item: PollWatchedFileResult) => item),
    errors: batch.errors,
  };
}

export interface HostDigestCommitParams {
  dataDir: string;
  filePath: string;
  decision: 'confirm' | 'ignore' | 'reject' | 'advance';
  nextOffset: number;
  fileSize: number;
  mtimeMs: number;
  cursorFileName?: string;
  reason?: string;
  expectedToken?: string;
  safeMode?: boolean;
}

export async function runHostDigestCommit(params: HostDigestCommitParams) {
  const cursorFileName = params.cursorFileName ?? HOST_DIGEST_CURSOR_FILENAME;
  const state = await readHostWatchState(params.dataDir, Date.now(), cursorFileName);
  let matchedToken: string | undefined;

  if (params.decision === 'confirm') {
    const res = confirmPendingWatch(state, params.filePath, {
      expectedToken: params.expectedToken,
      byteOffset: params.nextOffset,
      lastSize: params.fileSize,
      lastMtimeMs: params.mtimeMs,
    });
    if (!res.ok) {
      return { status: 'rejected' as const, reason: res.reason };
    }
    matchedToken = res.entry.matchedToken;
  } else if (params.decision === 'ignore' || params.decision === 'reject') {
    const entry = rejectOrIgnoreWatch(state, params.filePath, {
      status: params.decision === 'ignore' ? 'ignored' : 'rejected',
      reason: params.reason,
      byteOffset: params.nextOffset,
      lastSize: params.fileSize,
      lastMtimeMs: params.mtimeMs,
    });
    if (!entry) {
      return { status: 'not_found' as const };
    }
    matchedToken = entry.matchedToken;
  } else {
    const entry = advanceWatchCursor(state, params.filePath, {
      byteOffset: params.nextOffset,
      lastSize: params.fileSize,
      lastMtimeMs: params.mtimeMs,
    });
    if (!entry) {
      return { status: 'not_found' as const };
    }
    matchedToken = entry.matchedToken;
  }

  await saveHostWatchState(params.dataDir, state, { safeMode: params.safeMode, cursorFileName });
  if (matchedToken) {
    await bindSessionWatchTokens(
      params.dataDir,
      [{ token: matchedToken, filePath: params.filePath }],
      { safeMode: params.safeMode },
    );
  }
  return { status: 'ok' as const, filePath: resolve(params.filePath), decision: params.decision };
}

function parseCliArgs(argv: readonly string[]): { command: string; flags: Record<string, string[]> } {
  const [command = '', ...rest] = argv;
  const flags: Record<string, string[]> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      (flags[key] ??= []).push(val);
    } else {
      const key = arg.slice(2);
      const val = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : 'true';
      (flags[key] ??= []).push(val);
    }
  }
  return { command, flags };
}

function firstFlag(flags: Record<string, string[]>, key: string): string | undefined {
  return flags[key]?.[0];
}

function intFlag(flags: Record<string, string[]>, key: string): number | undefined {
  const raw = firstFlag(flags, key);
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid integer flag --${key}`);
  }
  return parsed;
}

async function runCli(argv: readonly string[]): Promise<number> {
  const { command, flags } = parseCliArgs(argv);
  if (command === 'scan') {
    const dataDir = firstFlag(flags, 'data-dir') ?? process.env.DATA_DIR ?? 'data';
    const host = firstFlag(flags, 'host') ?? 'host';
    const files = flags.file ?? [];
    const dirs = flags.dir ?? [];
    const output = await runHostDigestScan({
      dataDir: resolve(process.cwd(), dataDir),
      host,
      files,
      dirs,
      cursorFileName: firstFlag(flags, 'cursor-file'),
      overlapBytes: intFlag(flags, 'overlap-bytes'),
      maxDeltaBytes: intFlag(flags, 'max-delta-bytes'),
      maxFilesPerRun: intFlag(flags, 'max-files'),
    });
    process.stdout.write(JSON.stringify(output) + '\n');
    return 0;
  }

  if (command === 'lookback') {
    const filePath = firstFlag(flags, 'file');
    const windowStartOffset = intFlag(flags, 'window-start');
    if (!filePath || windowStartOffset === undefined) {
      throw new Error('lookback requires --file and --window-start');
    }
    const output = await expandWindowLookback({
      filePath: resolve(process.cwd(), filePath),
      windowStartOffset,
      lookbackBytes: intFlag(flags, 'lookback-bytes') ?? DEFAULT_LOOKBACK_BYTES,
      maxTotalLookbackBytes: intFlag(flags, 'max-lookback-bytes') ?? DEFAULT_MAX_LOOKBACK_BYTES,
      alreadyLookedBackBytes: intFlag(flags, 'already-looked-back') ?? 0,
    });
    process.stdout.write(JSON.stringify(output) + '\n');
    return 0;
  }

  if (command === 'commit') {
    const dataDir = firstFlag(flags, 'data-dir') ?? process.env.DATA_DIR ?? 'data';
    const filePath = firstFlag(flags, 'file');
    const decision = firstFlag(flags, 'decision') as HostDigestCommitParams['decision'] | undefined;
    const nextOffset = intFlag(flags, 'next-offset');
    const fileSize = intFlag(flags, 'size');
    const mtimeMs = Number(firstFlag(flags, 'mtime-ms') ?? 0);
    if (!filePath || !decision || nextOffset === undefined || fileSize === undefined || !Number.isFinite(mtimeMs)) {
      throw new Error('commit requires --file, --decision, --next-offset, --size, and --mtime-ms');
    }
    const output = await runHostDigestCommit({
      dataDir: resolve(process.cwd(), dataDir),
      filePath,
      decision,
      nextOffset,
      fileSize,
      mtimeMs,
      cursorFileName: firstFlag(flags, 'cursor-file'),
      reason: firstFlag(flags, 'reason'),
      expectedToken: firstFlag(flags, 'expected-token'),
    });
    process.stdout.write(JSON.stringify(output) + '\n');
    return 0;
  }

  throw new Error('Unknown command. Expected one of: scan, lookback, commit');
}

function isMainEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = sanitizeDiagnosticText(err instanceof Error ? err.message : String(err));
      process.stderr.write(JSON.stringify({ error: msg }) + '\n');
      process.exitCode = 1;
    });
}
