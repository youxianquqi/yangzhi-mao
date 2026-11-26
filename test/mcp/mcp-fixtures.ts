import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { startStdioMcpServer, type StartStdioMcpServerOptions } from '../../src/mcp/server.ts';
import type { McpStructuredError } from '../../src/mcp/errors.ts';
import { within } from '../regression-fixtures.ts';

interface ToolResponse {
  isError?: boolean;
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}

export interface RpcResponse {
  id?: number;
  result?: ToolResponse;
  error?: { code: number; message: string };
}

export const handshakeFrames = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'write-fixture', version: '1.0.0' } },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
];

export function toolFrame(id: number, name: string, args: object = {}) {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
}

export function wireFrames(frames: readonly object[]): string {
  return frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n';
}

export function requireToolResult(response: RpcResponse): Record<string, unknown> {
  assert.ok(response.result, JSON.stringify(response));
  assert.ok(!response.result.isError, JSON.stringify(response));
  const value = response.result.structuredContent ?? JSON.parse(response.result.content?.[0]?.text ?? 'null');
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), JSON.stringify(response));
  return value as Record<string, unknown>;
}

export function requireToolError(response: RpcResponse): McpStructuredError {
  assert.ok(response.result?.isError, JSON.stringify(response));
  const value = response.result.structuredContent ?? JSON.parse(response.result.content?.[0]?.text ?? 'null');
  assert.ok(value?.error && typeof value.error.code === 'string', JSON.stringify(response));
  return value.error as McpStructuredError;
}

export function cardArguments(characterId: string) {
  const card = { name: '铃铛', description: '一只在书桌旁休息的猫', greeting: '下午好' };
  return { characterId, format: 'json', dataBase64: Buffer.from(JSON.stringify(card)).toString('base64') };
}

export function startFixtureClient(options: StartStdioMcpServerOptions) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const replies = new Map<number, RpcResponse>();
  let remainder = '';
  let diagnostics = '';
  let nextId = 2;
  stdout.on('data', (chunk: NodeBuffer) => {
    const lines = (remainder + chunk.toString('utf8')).split('\n');
    remainder = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const response = JSON.parse(line) as RpcResponse;
      if (response.id !== undefined) replies.set(response.id, response);
    }
  });
  stderr.on('data', (chunk: NodeBuffer) => { diagnostics += chunk.toString('utf8'); });
  const server = startStdioMcpServer({ ...options, stdin, stdout, stderr, registerSignals: false });
  async function responseFor(id: number) {
    const deadline = Date.now() + 5000;
    while (!replies.has(id) && Date.now() < deadline) await delay(10);
    const response = replies.get(id);
    assert.ok(response, `Missing MCP response ${id}. ${diagnostics}`);
    return response;
  }
  return {
    stdin,
    server,
    responseFor,
    async connect() {
      stdin.write(wireFrames(handshakeFrames));
      assert.ok((await responseFor(1)).result);
    },
    call(name: string, args: object = {}) {
      const id = nextId++;
      stdin.write(wireFrames([toolFrame(id, name, args)]));
      return responseFor(id);
    },
    async shutdown() {
      await within(server.shutdown(), 'MCP shutdown');
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
    },
  };
}
