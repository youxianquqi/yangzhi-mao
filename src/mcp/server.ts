import { resolve } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from '@modelcontextprotocol/server/stdio';
import { createMemoryCore } from '../memory/core.ts';
import type { MemoryCore } from '../memory/types.ts';
import { createPersistenceFacade } from '../persistence/facade.ts';
import { registerDigestSource } from '../persistence/session-watch.ts';
import type { PersistenceFacade } from '../persistence/types.ts';
import { sanitizeDiagnosticText } from './errors.ts';
import { createInFlightTracker, registerWriteTools, type InFlightTracker } from './tools.ts';

const SERVER_NAME = 'write-agent-chat';
const SERVER_VERSION = '0.1.0';
const DEFAULT_DRAIN_TIMEOUT_MS = 5000;

export interface CreateWriteMcpServerOptions {
  facade: PersistenceFacade;
  memoryCore?: MemoryCore;
  dataDir?: string;
  tracker?: InFlightTracker;
  safeMode?: boolean;
  shutdownSignal?: AbortSignal;
  serverName?: string;
  serverVersion?: string;
  ensureDigestSourcesReady?: () => Promise<void>;
}

export interface StartStdioMcpServerOptions {
  dataDir?: string;
  facade?: PersistenceFacade;
  memoryCore?: MemoryCore;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
  safeMode?: boolean;
  drainTimeoutMs?: number;
  registerSignals?: boolean;
  hostName?: string;
  hostLogDir?: string;
}

export interface RunningStdioMcpServer {
  facade: PersistenceFacade;
  memoryCore: MemoryCore;
  handle: StdioServerHandle;
  shutdown(reason?: string): Promise<void>;
}

/**
 * Instantiates a fresh McpServer with all Write tools registered (compatible with both 2025 and 2026-07-28 MCP clients).
 */
export function createWriteMcpServer(options: CreateWriteMcpServerOptions): McpServer {
  const serverName = options.serverName ?? SERVER_NAME;
  const serverVersion = options.serverVersion ?? SERVER_VERSION;
  const memoryCore = options.memoryCore ?? createMemoryCore(options.facade);
  const safeMode = options.safeMode ?? process.env.SAFE_MODE === '1';

  const server = new McpServer(
    { name: serverName, version: serverVersion },
    { capabilities: { tools: { listChanged: false } } },
  );

  registerWriteTools({
    server,
    facade: options.facade,
    memoryCore,
    serverName,
    serverVersion,
    safeMode,
    dataDir: options.dataDir ?? options.facade.dataDir,
    tracker: options.tracker,
    shutdownSignal: options.shutdownSignal,
    ensureDigestSourcesReady: options.ensureDigestSourcesReady,
  });

  return server;
}

function resolveDataDirFromEnvOrArgs(explicitDataDir?: string): string {
  if (explicitDataDir && explicitDataDir.trim()) {
    return resolve(process.cwd(), explicitDataDir.trim());
  }
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--data-dir' && argv[i + 1]) {
      return resolve(process.cwd(), argv[i + 1].trim());
    }
    if (argv[i].startsWith('--data-dir=')) {
      const value = argv[i].slice('--data-dir='.length).trim();
      if (value) return resolve(process.cwd(), value);
    }
  }
  const envDir = process.env.DATA_DIR?.trim();
  return resolve(process.cwd(), envDir || 'data');
}

type StdioMessage = Parameters<StdioServerTransport['send']>[0];

class DrainingStdioTransport extends StdioServerTransport {
  private readonly responses = createInFlightTracker();
  private readonly pending = new Map<string | number, () => void>();
  private readonly shutdownSignal: AbortSignal;

  constructor(stdin: Readable, stdout: Writable, shutdownSignal: AbortSignal) {
    super(stdin, stdout);
    this.shutdownSignal = shutdownSignal;
  }

  override async start(): Promise<void> {
    const dispatch = this.onmessage;
    this.onmessage = (message) => {
      if ('method' in message && 'id' in message && !this.pending.has(message.id)) {
        const id = message.id;
        void this.responses.track(() => new Promise<void>((resolve) => {
          this.pending.set(id, resolve);
        }));
      } else if ('method' in message && message.method === 'notifications/cancelled') {
        const id = message.params?.requestId;
        if (typeof id === 'string' || typeof id === 'number') this.finishResponse(id);
      }
      dispatch?.(message);
    };
    await super.start();
  }

  override async send(message: StdioMessage): Promise<void> {
    try {
      this.shutdownSignal.throwIfAborted();
      await super.send(message);
    } finally {
      if ('id' in message && !('method' in message)) this.finishResponse(message.id);
    }
  }

  drainResponses(timeoutMs: number): Promise<boolean> {
    return this.responses.drain(timeoutMs);
  }

  override async close(): Promise<void> {
    for (const id of this.pending.keys()) this.finishResponse(id);
    await super.close();
  }

  private finishResponse(id: string | number | null | undefined): void {
    if (id === null || id === undefined) return;
    this.pending.get(id)?.();
    this.pending.delete(id);
  }
}

/**
 * Starts the local stdio MCP server with sanitized stderr diagnostics, in-flight draining, and clean SQLite shutdown.
 */
export function startStdioMcpServer(
  options: StartStdioMcpServerOptions = {},
): RunningStdioMcpServer {
  const dataDir = options.facade?.dataDir ?? resolveDataDirFromEnvOrArgs(options.dataDir);
  const ownsFacade = options.facade === undefined;
  const safeMode = options.safeMode ?? process.env.SAFE_MODE === '1';
  const facade = options.facade ?? createPersistenceFacade({ dataDir, safeMode });
  const memoryCore = options.memoryCore ?? createMemoryCore(facade);
  const tracker = createInFlightTracker();
  const shutdownController = new AbortController();

  const stdin = options.stdin ?? (process.stdin as unknown as Readable);
  const stdout = options.stdout ?? (process.stdout as unknown as Writable);
  const stderr = options.stderr ?? (process.stderr as unknown as Writable);
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const registerSignals = options.registerSignals ?? true;

  function logDiagnostic(level: 'info' | 'warn' | 'error', message: string): void {
    const safeLine = `[write-mcp] ${level}: ${sanitizeDiagnosticText(message)}\n`;
    try {
      stderr.write(safeLine);
    } catch {
      // Never throw from diagnostic stderr logging.
    }
  }

  const hostName = (options.hostName ?? process.env.HOST_NAME)?.trim();
  const hostLogDir = (options.hostLogDir ?? process.env.HOST_LOG_DIR)?.trim();
  const digestRegistrationPromise =
    !safeMode && hostName && hostLogDir
      ? registerDigestSource({
          dataDir,
          host: hostName,
          logDir: hostLogDir,
          safeMode,
          signal: shutdownController.signal,
        }).then(
          () => undefined,
          () => {
            logDiagnostic('warn', 'Failed to register digest source from environment.');
          },
        )
      : undefined;

  let shutdownPromise: Promise<void> | null = null;
  let inputEndTimer: ReturnType<typeof setTimeout> | undefined;

  // Keep the SDK's input open while already received requests send their responses.
  const input = new PassThrough();
  const transport = new DrainingStdioTransport(input, stdout, shutdownController.signal);

  function onInputEnd(): void {
    if (shutdownPromise || inputEndTimer !== undefined) return;
    inputEndTimer = setTimeout(() => {
      inputEndTimer = undefined;
      void beginShutdown('stdin-end', true);
    }, 0);
  }

  function onInputError(): void {
    logDiagnostic('error', 'MCP input stream error.');
    onInputEnd();
  }

  const stdio = serveStdio(
    () =>
      createWriteMcpServer({
        facade,
        memoryCore,
        dataDir,
        tracker,
        safeMode,
        shutdownSignal: shutdownController.signal,
        ensureDigestSourcesReady: digestRegistrationPromise
          ? () => digestRegistrationPromise
          : undefined,
      }),
    {
      legacy: 'serve',
      transport,
      onerror: () => logDiagnostic('error', 'MCP transport error.'),
    },
  );

  const closeTransport = transport.onclose;
  transport.onclose = () => {
    closeTransport?.();
    void beginShutdown('transport-closed');
  };

  const onSigInt = () => {
    void beginShutdown('SIGINT');
  };
  const onSigTerm = () => {
    void beginShutdown('SIGTERM');
  };

  function detachListeners(): void {
    if (inputEndTimer !== undefined) clearTimeout(inputEndTimer);
    stdin.off('end', onInputEnd);
    stdin.off('close', onInputEnd);
    stdin.off('error', onInputError);
    stdin.unpipe(input);
    if (registerSignals) {
      process.off('SIGINT', onSigInt);
      process.off('SIGTERM', onSigTerm);
    }
  }

  function beginShutdown(reason = 'shutdown', inputEnded = false): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      detachListeners();
      if (!inputEnded) tracker.beginShutdown();
      logDiagnostic('info', `draining in-flight requests (${reason})`);

      // EOF drains wire-level requests, including frames still queued in the SDK.
      // Explicit shutdown also waits for work whose client already cancelled it.
      const [responsesDrained, toolsDrained] = await Promise.all([
        transport.drainResponses(drainTimeoutMs),
        tracker.drain(drainTimeoutMs),
      ]);
      tracker.beginShutdown();
      if (!responsesDrained || !toolsDrained || tracker.activeCount() > 0) {
        shutdownController.abort();
        logDiagnostic('warn', 'in-flight drain timeout elapsed before closing storage');
      }

      try {
        await stdio.close();
      } catch {
        logDiagnostic('warn', 'Error closing stdio handle.');
      } finally {
        input.destroy();
      }

      if (digestRegistrationPromise) {
        await digestRegistrationPromise;
      }

      if (ownsFacade) {
        try {
          await facade.close();
        } catch {
          logDiagnostic('error', 'Error closing persistence facade.');
        }
      }
    })();
    return shutdownPromise;
  }

  stdin.once('end', onInputEnd);
  stdin.once('close', onInputEnd);
  stdin.on('error', onInputError);
  if (stdin.readableEnded || stdin.destroyed) onInputEnd();
  else stdin.pipe(input, { end: false });

  if (registerSignals) {
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  }

  return {
    facade,
    memoryCore,
    handle: { close: () => beginShutdown() },
    shutdown: beginShutdown,
  };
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
  startStdioMcpServer();
}
