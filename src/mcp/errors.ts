import type { CallToolResult } from '@modelcontextprotocol/server';
import { ZodError } from 'zod';
import type { ProposeRejectionCode } from '../memory/types.ts';
import { PersistenceError, type PersistenceErrorCode } from '../persistence/types.ts';

export type McpErrorCode =
  | PersistenceErrorCode
  | ProposeRejectionCode
  | 'CHARACTER_EXISTS'
  | 'CARD_PARSE_ERROR'
  | 'SERVER_SHUTTING_DOWN'
  | 'ABORTED'
  | 'INTERNAL_ERROR';

export interface McpStructuredError {
  code: McpErrorCode;
  message: string;
  retryable: boolean;
  field?: string;
  proposalIndex?: number;
  evidenceVersion?: number;
}

export interface McpErrorPayload {
  error: McpStructuredError;
}

export interface McpToolErrorOptions {
  retryable?: boolean;
  field?: string;
  proposalIndex?: number;
  evidenceVersion?: number;
  cause?: unknown;
}

/**
 * Typed tool-layer error carrying sanitized, agent-recoverable metadata.
 */
export class McpToolError extends Error {
  readonly code: McpErrorCode;
  readonly retryable: boolean;
  readonly field?: string;
  readonly proposalIndex?: number;
  readonly evidenceVersion?: number;

  constructor(code: McpErrorCode, message: string, options: McpToolErrorOptions = {}) {
    super(sanitizeDiagnosticText(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'McpToolError';
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.field !== undefined) this.field = options.field;
    if (options.proposalIndex !== undefined) this.proposalIndex = options.proposalIndex;
    if (options.evidenceVersion !== undefined) this.evidenceVersion = options.evidenceVersion;
  }
}

const MAX_DIAGNOSTIC_CHARS = 500;
const WINDOWS_PATH_PATTERN = /(?:[A-Za-z]:[\\/]|\\\\)[^\r\n"'`<>|]*/g;
const FILE_URI_PATTERN = /\bfile:\/\/[^\r\n"'`<>|]*/gi;
const UNIX_PATH_PATTERN = /(^|[\s"'`(:=])\/(?:Users|home|var|tmp|etc|opt|mnt|srv|root|data|private)\/[^\r\n"'`)]*/g;
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]+/gi;
const API_KEY_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,})/g;
const SECRET_KV_PATTERN = /\b(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|secret|token|password|authorization)["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:Bearer|Basic)[ \t]+[^\s,;}"']+|[^\s,;}"']+)/gi;
const STACK_LINE_PATTERN = /\r?\n\s*at\s+.*$/gs;

/**
 * Strips OS paths, file URIs, stack traces, and secret-like tokens from diagnostic text.
 */
export function sanitizeDiagnosticText(raw: string): string {
  let cleaned = raw
    .replace(STACK_LINE_PATTERN, '')
    .replace(SECRET_KV_PATTERN, '$1=[redacted]')
    .replace(AUTH_SCHEME_PATTERN, '$1 [redacted]')
    .replace(API_KEY_PATTERN, '[redacted-key]')
    .replace(FILE_URI_PATTERN, '[redacted-uri]')
    .replace(WINDOWS_PATH_PATTERN, '[redacted-path]')
    .replace(UNIX_PATH_PATTERN, '$1[redacted-path]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (cleaned.length === 0) {
    cleaned = 'Operation failed.';
  }
  if (cleaned.length > MAX_DIAGNOSTIC_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_DIAGNOSTIC_CHARS - 3)}...`;
  }
  return cleaned;
}

function inferInvalidInputField(message: string): string | undefined {
  if (/\bcharacterId\b/i.test(message)) return 'characterId';
  if (/\bthreadId\b/i.test(message)) return 'threadId';
  if (/\bpartitionId\b/i.test(message)) return 'partitionId';
  if (/\bexpectedEvidenceVersion\b/i.test(message)) return 'expectedEvidenceVersion';
  if (/\brequestId\b/i.test(message)) return 'requestId';
  const sourceMsgField = message.match(/\bsourceMessage(?:\.(?:host|sessionId|messageId))?\b/)?.[0];
  if (sourceMsgField) return sourceMsgField;
  if (/\banchorText\b/i.test(message)) return 'anchorText';
  if (/\bevidenceQuote\b/i.test(message)) return 'evidenceQuote';
  if (/\btargetId\b/i.test(message)) return 'targetId';
  if (/\bproposals\b/i.test(message)) return 'proposals';
  if (/\bdataBase64\b/i.test(message)) return 'dataBase64';
  if (/\bname\b/i.test(message)) return 'name';
  if (/\bdescription\b/i.test(message)) return 'description';
  return undefined;
}

function mapPersistenceError(error: PersistenceError): McpStructuredError {
  switch (error.code) {
    case 'CHARACTER_BUSY':
      return {
        code: 'CHARACTER_BUSY',
        message: 'Target character or thread lock is busy; retry shortly.',
        retryable: true,
      };
    case 'THREAD_CHANGED':
      return {
        code: 'THREAD_CHANGED',
        message: 'Thread partition changed concurrently; refresh thread state and retry.',
        retryable: true,
      };
    case 'CHARACTER_NOT_FOUND':
      return {
        code: 'CHARACTER_NOT_FOUND',
        message: 'Character not found.',
        retryable: false,
        field: 'characterId',
      };
    case 'THREAD_NOT_FOUND':
      return {
        code: 'THREAD_NOT_FOUND',
        message: 'Thread not found.',
        retryable: false,
        field: 'threadId',
      };
    case 'PARTITION_NOT_FOUND':
      return {
        code: 'PARTITION_NOT_FOUND',
        message: 'Partition not found.',
        retryable: false,
        field: 'partitionId',
      };
    case 'MESSAGE_NOT_FOUND':
      return {
        code: 'MESSAGE_NOT_FOUND',
        message: 'Message not found.',
        retryable: false,
      };
    case 'REGENERATE_UNAVAILABLE':
      return {
        code: 'REGENERATE_UNAVAILABLE',
        message: 'Regenerate is unavailable for the current thread state.',
        retryable: false,
      };
    case 'STORE_INSTANCE_MISMATCH':
      return {
        code: 'STORE_INSTANCE_MISMATCH',
        message: 'Store instance changed; refresh runtime status and retry.',
        retryable: true,
      };
    case 'DATABASE_CLOSED':
      return {
        code: 'DATABASE_CLOSED',
        message: 'Storage ledger is closed.',
        retryable: false,
      };
    case 'STREAM_ABORTED':
      return {
        code: 'ABORTED',
        message: 'Operation was aborted.',
        retryable: true,
      };
    case 'INVALID_INPUT': {
      const safeMessage = sanitizeDiagnosticText(error.message);
      const field = inferInvalidInputField(safeMessage);
      return {
        code: 'INVALID_INPUT',
        message: safeMessage,
        retryable: false,
        ...(field ? { field } : {}),
      };
    }
    case 'LOCK_ORDER_VIOLATION':
    case 'STORAGE_ERROR':
    default:
      return {
        code: 'STORAGE_ERROR',
        message: 'Local persistence operation failed.',
        retryable: false,
      };
  }
}

/**
 * Maps any thrown error or domain rejection into a sanitized, structured MCP error object.
 */
export function toStructuredError(error: unknown): McpStructuredError {
  if (error instanceof McpToolError) {
    return {
      code: error.code,
      message: sanitizeDiagnosticText(error.message),
      retryable: error.retryable,
      ...(error.field !== undefined ? { field: error.field } : {}),
      ...(error.proposalIndex !== undefined ? { proposalIndex: error.proposalIndex } : {}),
      ...(error.evidenceVersion !== undefined ? { evidenceVersion: error.evidenceVersion } : {}),
    };
  }

  if (error instanceof PersistenceError) {
    return mapPersistenceError(error);
  }

  if (error instanceof ZodError) {
    const first = error.issues[0];
    const extraKey = first && 'keys' in first && Array.isArray(first.keys) && typeof first.keys[0] === 'string'
      ? first.keys[0]
      : undefined;
    const field = first?.path && first.path.length > 0 ? first.path.join('.') : extraKey;
    const msg = first ? sanitizeDiagnosticText(first.message) : 'Invalid input parameters.';
    return {
      code: 'INVALID_INPUT',
      message: msg,
      retryable: false,
      ...(field ? { field } : {}),
    };
  }

  if (error instanceof Error && error.name === 'AbortError') {
    return {
      code: 'ABORTED',
      message: 'Request was aborted.',
      retryable: true,
    };
  }

  return {
    code: 'INTERNAL_ERROR',
    message: 'Internal MCP tool error.',
    retryable: false,
  };
}

/**
 * Formats an error as a sanitized MCP CallToolResult (`isError: true`).
 */
export function toMcpToolErrorResult(error: unknown): CallToolResult {
  const structured = toStructuredError(error);
  const payload: McpErrorPayload = { error: structured };
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload as unknown as Record<string, unknown>,
  };
}
