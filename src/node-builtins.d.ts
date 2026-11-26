/** Narrow Node.js 26 LTS / 22+ built-in module declarations for offline strict TypeScript checks. */
declare namespace NodeJS {
  interface ProcessEnv {
    [name: string]: string | undefined;
  }
  interface ErrnoException extends Error {
    code?: string;
  }
}

declare const process: {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: string[];
  readonly platform: string;
  readonly version: string;
  readonly versions: { readonly node: string };
  readonly pid: number;
  readonly execPath: string;
  readonly stdin: NodeReadableStream;
  readonly stdout: NodeWritableStream;
  readonly stderr: NodeWritableStream;
  exitCode?: number;
  cwd(): string;
  kill(pid: number, signal?: number | string): boolean;
  on(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  once(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
};

interface NodeReadableStream {
  readonly readableEnded?: boolean;
  readonly destroyed?: boolean;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  pause(): this;
  listenerCount(event: string): number;
}

interface NodeWritableStream {
  write(chunk: string | Uint8Array): boolean;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  listeners(event: string): Array<(...args: any[]) => void>;
}

interface Buffer extends Uint8Array {
  toString(encoding?: string): string;
  copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
  subarray(begin?: number, end?: number): Buffer;
  indexOf(value: string | number | Uint8Array, byteOffset?: number, encoding?: string): number;
}

type NodeBuffer = Buffer;

declare const Buffer: {
  alloc(bytes: number): Buffer;
  allocUnsafe(bytes: number): Buffer;
  from(text: string, encoding?: 'utf8' | 'base64' | 'hex'): Buffer;
  byteLength(text: string, encoding?: 'utf8'): number;
  concat(buffers: readonly Uint8Array[]): Buffer;
};

declare module 'node:crypto' {
  export function randomUUID(): string;
  export function createHash(algorithm: string): {
    update(value: string | Uint8Array): { digest(encoding: 'hex'): string };
  };
}

declare module 'node:os' {
  export function hostname(): string;
  export function tmpdir(): string;
}

declare module 'node:path' {
  export const delimiter: string;
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
  export function extname(path: string): string;
  export function isAbsolute(path: string): boolean;
}

declare module 'node:url' {
  export function fileURLToPath(url: URL | string): string;
  export function pathToFileURL(path: string): URL;
}

declare module 'node:module' {
  export function createRequire(url: string): (id: string) => unknown;
  export function syncBuiltinESMExports(): void;
}

declare module 'node:fs' {
  export const constants: Record<string, number>;
  export function openSync(path: string, flags: 'r' | 'w'): number;
  export function closeSync(fd: number): void;
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string | URL, encoding: 'utf8'): string;
  export function writeFileSync(
    path: string,
    data: string | Uint8Array,
    options?: { flag?: string; mode?: number; flush?: boolean },
  ): void;
  export function mkdirSync(
    path: string,
    options?: { recursive?: boolean; mode?: number },
  ): string | undefined;
  export function renameSync(oldPath: string, newPath: string): void;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function lstatSync(path: string): {
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  };
}

declare module 'node:fs/promises' {
  interface Metadata {
    size: number;
    mtimeMs: number;
    mode?: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }
  interface File {
    stat(): Promise<Metadata>;
    read(
      bytes: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number }>;
    sync(): Promise<void>;
    datasync(): Promise<void>;
    close(): Promise<void>;
  }
  export function mkdir(path: string, options: { recursive: true; mode: number }): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function open(path: string, flags: string | number): Promise<File>;
  export function lstat(path: string): Promise<Metadata>;
  export function stat(path: string): Promise<Metadata>;
  export function realpath(path: string): Promise<string>;
  export function readdir(path: string): Promise<string[]>;
  export function readFile(path: string, encoding: 'utf8'): Promise<string>;
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options: { flag: string; mode: number; flush?: boolean; signal?: AbortSignal },
  ): Promise<void>;
  export function rm(path: string, options: { recursive?: boolean; force: boolean }): Promise<void>;
  export function rename(from: string, to: string): Promise<void>;
  export function link(from: string, to: string): Promise<void>;
  export function unlink(path: string): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function utimes(path: string, atime: Date, mtime: Date): Promise<void>;
  export function symlink(target: string, path: string, type?: 'dir' | 'file' | 'junction'): Promise<void>;
  export function cp(src: string, dest: string, options?: { recursive?: boolean }): Promise<void>;
}

declare module 'node:sqlite' {
  export interface StatementSync {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Record<string, unknown>[];
  }
  export class DatabaseSync {
    readonly isOpen: boolean;
    constructor(location: string, options?: { readOnly?: boolean });
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    close(): void;
  }
}

declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined;
    run<R>(store: T, callback: () => R): R;
  }
}

declare module 'node:stream' {
  export class Readable {
    readonly readableEnded?: boolean;
    readonly destroyed?: boolean;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    pause(): this;
    listenerCount(event: string): number;
    pipe<T>(destination: T, options?: { end?: boolean }): T;
    unpipe(destination?: unknown): this;
  }
  export class PassThrough extends Readable {
    write(chunk: string | Uint8Array): boolean;
    end(chunk?: string | Uint8Array): this;
    destroy(): this;
    listeners(event: string): Array<(...args: any[]) => void>;
  }
  export class Writable {
    write(chunk: string | Uint8Array): boolean;
    on(event: string, listener: (...args: any[]) => void): this;
    once(event: string, listener: (...args: any[]) => void): this;
    off(event: string, listener: (...args: any[]) => void): this;
    listeners(event: string): Array<(...args: any[]) => void>;
  }
}

declare module 'node:zlib' {
  export function inflateSync(
    buf: Uint8Array,
    options?: { maxOutputLength?: number },
  ): NodeBuffer;
}

declare module 'node:child_process' {
  interface Readable {
    on(event: 'data', callback: (chunk: NodeBuffer) => void): void;
    destroy(): void;
  }
  export interface ChildProcess {
    readonly pid?: number;
    readonly exitCode: number | null;
    readonly signalCode: string | null;
    once(event: 'error', callback: (error: NodeJS.ErrnoException) => void): void;
    once(event: 'close', callback: (code: number | null, signal: string | null) => void): void;
    kill(signal: string): boolean;
    unref(): void;
  }
  export interface ChildProcessWithoutNullStreams extends ChildProcess {
    readonly stdout: Readable;
    readonly stderr: Readable;
  }
  interface SpawnOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell: false;
    windowsHide: true;
    detached?: boolean;
  }
  export function spawn(
    file: string,
    args: string[],
    options: SpawnOptions & {
      stdio: ['pipe', 'pipe', 'pipe'] | ['ignore', 'pipe', 'pipe'];
    },
  ): ChildProcessWithoutNullStreams;
  export function spawn(
    file: string,
    args: string[],
    options: SpawnOptions & { stdio: 'ignore' | 'inherit' | [number, number, number] },
  ): ChildProcess;
}

declare module 'node:timers/promises' {
  export function setTimeout<T = void>(
    delay?: number,
    value?: T,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
}

declare module 'node:test' {
  export interface TestContext {
    after(fn: () => void | Promise<void>): void;
  }
  export function test(name: string, fn: (t: TestContext) => void | Promise<void>): void;
  export function describe(name: string, fn: () => void): void;
  export function it(name: string, fn: (t: TestContext) => void | Promise<void>): void;
}

declare module 'node:assert/strict' {
  const assert: {
    ok(value: unknown, message?: string): asserts value;
    equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
    notEqual(actual: unknown, expected: unknown, message?: string): void;
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    match(value: string, regexp: RegExp, message?: string): void;
    throws(fn: () => unknown, error?: RegExp | Function | Record<string, unknown>, message?: string): void;
    rejects(
      fn: (() => Promise<unknown>) | Promise<unknown>,
      error?: RegExp | Function | Record<string, unknown>,
      message?: string,
    ): Promise<void>;
    doesNotThrow(fn: () => unknown, message?: string): void;
    doesNotReject(fn: (() => Promise<unknown>) | Promise<unknown>, message?: string): Promise<void>;
    fail(message?: string): never;
  };
  export default assert;
}
