
/** Narrow Node 22 surface used by this project; keeps TypeScript the only development dependency. */
declare namespace NodeJS {
    interface ProcessEnv { [name: string]: string | undefined }
    interface ErrnoException extends Error { code?: string }
}
declare const process: {
    readonly env: NodeJS.ProcessEnv;
    readonly argv: string[];
    readonly platform: string;
    readonly version: string;
    readonly versions: { readonly node: string };
    readonly pid: number;
    readonly execPath: string;
    readonly stdin: {
        on(event: 'data', listener: (chunk: NodeBuffer) => void): unknown;
        on(event: 'end' | 'error', listener: () => void): unknown;
        destroy(): void;
        pause(): unknown;
        resume(): unknown;
    };
    readonly stdout: {
        on(event: 'drain' | 'error', listener: () => void): unknown;
        write(value: string, encoding: 'utf8'): boolean;
    };
    exitCode?: number;
    kill(pid: number, signal?: number | string): boolean;
    once(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
    off(event: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
};
interface NodeBuffer extends Uint8Array {
    toString(encoding?: string): string;
    copy(target: Uint8Array, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
    subarray(begin?: number, end?: number): NodeBuffer;
}
declare const Buffer: {
    alloc(bytes: number): NodeBuffer;
    allocUnsafe(bytes: number): NodeBuffer;
    from(text: string, encoding: 'base64'): NodeBuffer;
    byteLength(text: string, encoding?: 'utf8'): number;
    concat(buffers: readonly Uint8Array[]): NodeBuffer;
};
declare module 'node:crypto' {
  export function randomUUID(): string;
  export function createHash(algorithm: string): { update(value: string): { digest(encoding: 'hex'): string } };
}
declare module 'node:os' { export function hostname(): string }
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
declare module 'node:fs' { export function existsSync(path: string): boolean }
declare module 'node:fs/promises' {
    interface Metadata { size: number; isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }
    interface File {
        stat(): Promise<Metadata>;
        read(bytes: Uint8Array, offset: number, length: number, position: number): Promise<{bytesRead: number}>;
        close(): Promise<void>;
    }
    export function mkdir(path: string, options: {recursive: true, mode: number}): Promise<string | undefined>;
    export function open(path: string, flags: string): Promise<File>;
    export function lstat(path: string): Promise<Metadata>;
    export function realpath(path: string): Promise<string>;
    export function readdir(path: string): Promise<string[]>;
    export function readFile(path: string, encoding: 'utf8'): Promise<string>;
    export function writeFile(path: string, data: string, options: {flag: string, mode: number, flush?: boolean, signal?: AbortSignal}): Promise<void>;
    export function rm(path: string, options: {force: boolean}): Promise<void>;
    export function rename(from: string, to: string): Promise<void>;
    export function link(from: string, to: string): Promise<void>;
    export function unlink(path: string): Promise<void>;
    export function chmod(path: string, mode: number): Promise<void>;
}
declare module 'node:sqlite' {
    export interface StatementSync {
        run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
        get(...params: unknown[]): Record<string, unknown> | undefined;
        all(...params: unknown[]): Record<string, unknown>[];
    }
    export class DatabaseSync {
        readonly isOpen: boolean;
        constructor(location: string);
        exec(sql: string): void;
        prepare(sql: string): StatementSync;
        close(): void;
    }
}
declare module 'node:child_process' {
    interface Readable { on(event: 'data', callback: (chunk: NodeBuffer) => void): void; destroy(): void }
    export interface ChildProcessWithoutNullStreams {
        readonly pid?: number;
        readonly exitCode: number | null;
        readonly signalCode: string | null;
        readonly stdout: Readable;
        readonly stderr: Readable;
        readonly stdin: {
            on(event: 'error', callback: (error: Error) => void): void;
            end(payload: string, encoding: string): void;
            destroy(): void;
        };
        once(event: 'error', callback: (error: NodeJS.ErrnoException) => void): void;
        once(event: 'close', callback: (code: number | null, signal: string | null) => void): void;
        kill(signal: string): boolean;
        unref(): void;
    }
    export function spawn(file: string, args: string[], options: {
        cwd: string; shell: false; windowsHide: true; detached: boolean; stdio: ['pipe','pipe','pipe'];
    }): ChildProcessWithoutNullStreams;
    export function execFile(file: string, args: string[], options: {
        shell: false; windowsHide: true; timeout: number;
    }, fn: (error: NodeJS.ErrnoException | null) => void): void;
}
declare module 'node:timers/promises' {
    export function setTimeout<T = void>(delay?: number, value?: T, options?: {signal?: AbortSignal}): Promise<T>;
}
