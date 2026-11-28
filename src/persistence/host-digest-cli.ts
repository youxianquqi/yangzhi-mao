import { lstat, readdir } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sanitizeDiagnosticText } from '../mcp/errors.ts';
import { isErrnoException } from './atomic-json.ts';
import {
  DEFAULT_LOOKBACK_BYTES,
  DEFAULT_MAX_DELTA_BYTES,
  DEFAULT_MAX_LOOKBACK_BYTES,
  DEFAULT_OVERLAP_BYTES,
  expandWindowLookback,
  pollHostWatchBatch,
  type PollWatchedFileResult,
} from './host-digest-window.ts';
import {
  advanceWatchCursor,
  confirmPendingWatch,
  readHostWatchState,
  readSessionWatchRegistry,
  rejectOrIgnoreWatch,
  saveHostWatchState,
} from './session-watch.ts';

const DEFAULT_LOG_EXTENSIONS = new Set(['.jsonl', '.log', '.json']);
const MAX_DISCOVERY_FILES = 500;
const MAX_DISCOVERY_DEPTH = 6;

export async function collectCandidateLogFiles(
  roots: readonly string[],
  maxFiles = MAX_DISCOVERY_FILES,
): Promise<string[]> {
  const results: string[] = [];

  async function walk(target: string, depth: number): Promise<void> {
    if (results.length >= maxFiles || depth > MAX_DISCOVERY_DEPTH) return;
    let stat;
    try {
      stat = await lstat(target);
    } catch (cause) {
      if (isErrnoException(cause) && cause.code === 'ENOENT') return;
      throw cause;
    }
    if (stat.isSymbolicLink()) return;
    if (stat.isFile()) {
      const ext = extname(target).toLowerCase();
      if (!ext || DEFAULT_LOG_EXTENSIONS.has(ext)) {
        results.push(resolve(target));
      }
      return;
    }
    if (!stat.isDirectory()) return;

    const entries = await readdir(target, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      await walk(join(target, entry.name), depth + 1);
    }
  }

  for (const root of roots) {
    if (results.length >= maxFiles) break;
    if (root.trim()) {
      await walk(resolve(root), 0);
    }
  }
  return results;
}

export interface HostDigestScanParams {
  dataDir: string;
  host: string;
  files?: readonly string[];
  dirs?: readonly string[];
  overlapBytes?: number;
  maxDeltaBytes?: number;
  safeMode?: boolean;
}

export async function runHostDigestScan(params: HostDigestScanParams) {
  const candidateFiles = [
    ...(params.files ?? []),
    ...(params.dirs && params.dirs.length > 0 ? await collectCandidateLogFiles(params.dirs) : []),
  ];
  const [registry, state] = await Promise.all([
    readSessionWatchRegistry(params.dataDir),
    readHostWatchState(params.dataDir),
  ]);
  const batch = await pollHostWatchBatch({
    host: params.host,
    candidateFiles,
    state,
    registry,
    overlapBytes: params.overlapBytes ?? DEFAULT_OVERLAP_BYTES,
    maxDeltaBytes: params.maxDeltaBytes ?? DEFAULT_MAX_DELTA_BYTES,
  });

  const stateChanged = batch.results.some(
    (item) =>
      item.action === 'discovered_pending' ||
      item.action === 'removed_missing' ||
      item.action === 'truncated_reset',
  );
  if (stateChanged && !(params.safeMode ?? process.env.SAFE_MODE === '1')) {
    await saveHostWatchState(params.dataDir, state, { safeMode: params.safeMode });
  }

  return {
    status: 'ok' as const,
    actionableCount: batch.results.filter(
      (r) => r.action === 'pending_ready' || r.action === 'confirmed_ready',
    ).length,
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
  reason?: string;
  expectedToken?: string;
  safeMode?: boolean;
}

export async function runHostDigestCommit(params: HostDigestCommitParams) {
  const state = await readHostWatchState(params.dataDir);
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
  } else {
    const entry = advanceWatchCursor(state, params.filePath, {
      byteOffset: params.nextOffset,
      lastSize: params.fileSize,
      lastMtimeMs: params.mtimeMs,
    });
    if (!entry) {
      return { status: 'not_found' as const };
    }
  }

  await saveHostWatchState(params.dataDir, state, { safeMode: params.safeMode });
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
      overlapBytes: intFlag(flags, 'overlap-bytes'),
      maxDeltaBytes: intFlag(flags, 'max-delta-bytes'),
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
