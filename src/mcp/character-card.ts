import { inflateSync } from 'node:zlib';
import type { StructuredProfile } from '../persistence/types.ts';
import { McpToolError } from './errors.ts';
import { StructuredProfileInputSchema } from './schemas.ts';

const MAX_CARD_DECODED_BYTES = 4 * 1024 * 1024;
const MAX_PNG_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_PNG_CHUNKS = 4096;
const MAX_PNG_CARD_CHUNKS = 64;
const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ParsedCardImport {
  sourceFormat: 'png' | 'json';
  cardSpec: 'chara_card_v3' | 'chara_card_v2' | 'chara_card_v1' | 'native';
  name: string;
  description: string;
  greeting: string;
  structuredProfile?: StructuredProfile;
}

function decodeStrictBase64(rawBase64: string, field = 'dataBase64'): Buffer {
  const compact = rawBase64.replace(/\s+/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    throw new McpToolError('CARD_PARSE_ERROR', 'Invalid Base64 character card payload.', {
      field,
    });
  }
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0;
  const estimatedBytes = (compact.length * 3) / 4 - padding;
  if (estimatedBytes <= 0 || estimatedBytes > MAX_CARD_DECODED_BYTES) {
    throw new McpToolError(
      'CARD_PARSE_ERROR',
      `Character card payload must be between 1 byte and ${MAX_CARD_DECODED_BYTES} bytes.`,
      { field },
    );
  }
  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_CARD_DECODED_BYTES) {
    throw new McpToolError('CARD_PARSE_ERROR', 'Decoded character card payload exceeds size limit.', {
      field,
    });
  }
  return bytes;
}

function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function inflatePngCardText(compressed: Buffer, remainingBytes: number): Buffer {
  if (remainingBytes <= 0) {
    throw new McpToolError('CARD_PARSE_ERROR', 'PNG card metadata exceeds its cumulative decompression limit.', {
      field: 'dataBase64',
    });
  }
  try {
    return inflateSync(compressed, { maxOutputLength: Math.min(MAX_PNG_CHUNK_BYTES, remainingBytes) });
  } catch {
    throw new McpToolError('CARD_PARSE_ERROR', 'PNG card metadata is invalid or exceeds its decompression limit.', {
      field: 'dataBase64',
    });
  }
}

function decodePngTextChunk(
  chunkType: string,
  data: Buffer,
  remainingInflatedBytes: number,
  cardChunkCount: number,
): { keyword: 'chara' | 'ccv3'; text: Buffer; inflatedBytes: number } | null {
  const firstNull = data.indexOf(0);
  if (firstNull <= 0) return null;
  const keyword = data.subarray(0, firstNull).toString('latin1').toLowerCase();
  if (keyword !== 'chara' && keyword !== 'ccv3') return null;
  if (cardChunkCount >= MAX_PNG_CARD_CHUNKS) {
    throw new McpToolError('CARD_PARSE_ERROR', 'PNG card metadata chunk count exceeds safety limit.', {
      field: 'dataBase64',
    });
  }

  if (chunkType === 'tEXt') {
    return { keyword, text: data.subarray(firstNull + 1), inflatedBytes: 0 };
  }

  if (chunkType === 'zTXt') {
    if (firstNull + 2 > data.length) return null;
    const compressionMethod = data[firstNull + 1];
    if (compressionMethod !== 0) {
      throw new McpToolError('CARD_PARSE_ERROR', 'Unsupported PNG zTXt compression method.', {
        field: 'dataBase64',
      });
    }
    const text = inflatePngCardText(data.subarray(firstNull + 2), remainingInflatedBytes);
    return { keyword, text, inflatedBytes: text.length };
  }

  if (chunkType === 'iTXt') {
    if (firstNull + 3 > data.length) return null;
    const compressionFlag = data[firstNull + 1];
    const compressionMethod = data[firstNull + 2];
    const langEnd = data.indexOf(0, firstNull + 3);
    if (langEnd < 0) return null;
    const transEnd = data.indexOf(0, langEnd + 1);
    if (transEnd < 0) return null;
    const payload = data.subarray(transEnd + 1);
    if (compressionFlag === 0) {
      return { keyword, text: payload, inflatedBytes: 0 };
    }
    if (compressionFlag === 1 && compressionMethod === 0) {
      const text = inflatePngCardText(payload, remainingInflatedBytes);
      return { keyword, text, inflatedBytes: text.length };
    }
    throw new McpToolError('CARD_PARSE_ERROR', 'Unsupported PNG iTXt compression flags.', {
      field: 'dataBase64',
    });
  }

  return null;
}

function extractCardJsonTextFromPng(bytes: Buffer): string {
  let offset = PNG_SIGNATURE.length;
  let chunkCount = 0;
  let cardChunkCount = 0;
  let remainingInflatedBytes = MAX_CARD_DECODED_BYTES;
  let sawIhdr = false;
  let charaText: Buffer | undefined;
  let ccv3Text: Buffer | undefined;

  while (offset + 12 <= bytes.length) {
    if (++chunkCount > MAX_PNG_CHUNKS) {
      throw new McpToolError('CARD_PARSE_ERROR', 'PNG chunk count exceeds safety limit.', {
        field: 'dataBase64',
      });
    }
    const length = readUint32BE(bytes, offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    if (!/^[A-Za-z]{4}$/.test(type)) {
      throw new McpToolError('CARD_PARSE_ERROR', 'Invalid PNG chunk header.', {
        field: 'dataBase64',
      });
    }
    if (length > MAX_PNG_CHUNK_BYTES || offset + 12 + length > bytes.length) {
      throw new McpToolError('CARD_PARSE_ERROR', 'PNG chunk length out of bounds.', {
        field: 'dataBase64',
      });
    }
    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        throw new McpToolError('CARD_PARSE_ERROR', 'PNG must start with a valid IHDR chunk.', {
          field: 'dataBase64',
        });
      }
      sawIhdr = true;
    }

    const chunkData = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const parsed = decodePngTextChunk(type, chunkData, remainingInflatedBytes, cardChunkCount);
      if (parsed) {
        cardChunkCount++;
        remainingInflatedBytes -= parsed.inflatedBytes;
        if (parsed.keyword === 'ccv3') ccv3Text = parsed.text;
        else charaText = parsed.text;
      }
    }

    offset += 12 + length;
    if (type === 'IEND') break;
  }

  const rawText = (ccv3Text ?? charaText)?.toString('utf8').trim();
  if (!rawText) {
    throw new McpToolError(
      'CARD_PARSE_ERROR',
      'PNG does not contain character card metadata (chara or ccv3 chunk).',
      { field: 'dataBase64' },
    );
  }

  if (rawText.startsWith('{')) {
    return rawText;
  }
  const decodedJson = decodeStrictBase64(rawText, 'dataBase64');
  return decodedJson.toString('utf8');
}

function safeJsonParseObject(jsonText: string): Record<string, unknown> {
  const cleanText = jsonText.charCodeAt(0) === 0xfeff ? jsonText.slice(1) : jsonText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanText, (key, value) => {
      if (UNSAFE_OBJECT_KEYS.has(key)) return undefined;
      return value;
    });
  } catch {
    throw new McpToolError('CARD_PARSE_ERROR', 'Character card metadata is not valid JSON.', {
      field: 'dataBase64',
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new McpToolError('CARD_PARSE_ERROR', 'Character card JSON root must be an object.', {
      field: 'dataBase64',
    });
  }
  return parsed as Record<string, unknown>;
}

function pickBoundedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function buildStructuredProfileFromCard(
  source: Record<string, unknown>,
): StructuredProfile | undefined {
  const explicit =
    source.structuredProfile &&
    typeof source.structuredProfile === 'object' &&
    !Array.isArray(source.structuredProfile)
      ? (source.structuredProfile as Record<string, unknown>)
      : undefined;

  const profile: StructuredProfile = {};
  const identity = pickBoundedString(explicit?.identity, 4000);
  const personality = pickBoundedString(explicit?.personality ?? source.personality, 4000);
  const speechStyle = pickBoundedString(explicit?.speechStyle ?? source.mes_example, 4000);
  const relationships = pickBoundedString(explicit?.relationships, 4000);
  const currentState = pickBoundedString(explicit?.currentState ?? source.scenario, 4000);

  if (identity) profile.identity = identity;
  if (personality) profile.personality = personality;
  if (speechStyle) profile.speechStyle = speechStyle;
  if (relationships) profile.relationships = relationships;
  if (currentState) profile.currentState = currentState;

  return Object.keys(profile).length > 0 ? StructuredProfileInputSchema.parse(profile) : undefined;
}

/**
 * Parses PNG (tEXt/zTXt/iTXt chara/ccv3) or JSON character cards purely in memory.
 */
export function parseCharacterCardFromBase64(
  dataBase64: string,
  format: 'auto' | 'png' | 'json' = 'auto',
): ParsedCardImport {
  const bytes = decodeStrictBase64(dataBase64, 'dataBase64');
  const pngDetected = isPngBytes(bytes);

  if (format === 'png' && !pngDetected) {
    throw new McpToolError('CARD_PARSE_ERROR', 'Expected PNG bytes but signature does not match.', {
      field: 'dataBase64',
    });
  }

  const sourceFormat: 'png' | 'json' =
    format === 'png' || (format === 'auto' && pngDetected) ? 'png' : 'json';
  const jsonText =
    sourceFormat === 'png' ? extractCardJsonTextFromPng(bytes) : bytes.toString('utf8');
  const root = safeJsonParseObject(jsonText);

  const rawSpec = typeof root.spec === 'string' ? root.spec : undefined;
  const hasV2Data =
    root.data !== undefined &&
    root.data !== null &&
    typeof root.data === 'object' &&
    !Array.isArray(root.data);
  const payload = hasV2Data ? (root.data as Record<string, unknown>) : root;

  const cardSpec: ParsedCardImport['cardSpec'] =
    rawSpec === 'chara_card_v3'
      ? 'chara_card_v3'
      : rawSpec === 'chara_card_v2' || hasV2Data
        ? 'chara_card_v2'
        : typeof payload.first_mes === 'string' ||
            typeof payload.personality === 'string' ||
            typeof payload.scenario === 'string'
          ? 'chara_card_v1'
          : 'native';

  const name = pickBoundedString(payload.name, 200);
  if (!name) {
    throw new McpToolError('CARD_PARSE_ERROR', 'Character card is missing a non-empty name.', {
      field: 'name',
    });
  }

  const description =
    pickBoundedString(payload.description, 16000) ??
    pickBoundedString(payload.personality, 16000) ??
    pickBoundedString(payload.scenario, 16000);
  if (!description) {
    throw new McpToolError(
      'CARD_PARSE_ERROR',
      'Character card is missing a non-empty description.',
      { field: 'description' },
    );
  }

  const greeting = pickBoundedString(payload.first_mes ?? payload.greeting, 8000) ?? '';
  const structuredProfile = buildStructuredProfileFromCard(payload);

  return {
    sourceFormat,
    cardSpec,
    name,
    description,
    greeting,
    ...(structuredProfile ? { structuredProfile } : {}),
  };
}
