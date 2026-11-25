// Opt-in Codex CLI Agent registration. Unload cancels any turn still using this adapter.
import { isObject } from '../../src/validate.js';
import { extname, isAbsolute } from 'node:path';
import { createCodexAdapter } from '../../src/agents/codex.js';
import { DEFAULT_CODEX_TIMEOUT_MS } from '../../src/config.js';

const minimumTimeoutMs = 1000;
const maximumTimeoutMs = 600_000;

/** @typedef {import('../../src/kernel.js').PluginContext} PluginContext */

/**
 * @param {PluginContext} ctx
 * @param {unknown} config
 * @returns {void}
 */
export function apply(ctx, config) {
    if (!isObject(config)) throw new Error('Codex 插件配置必须是对象。');
    const bin = executable(config.bin ?? process.env.CODEX_BIN?.trim());
    const timeoutMs = timeout(config.timeoutMs ?? (process.env.CODEX_TIMEOUT_MS?.trim() || undefined));
    const lifetime = new AbortController();
    ctx.onDispose(() => lifetime.abort());
    ctx.provide('agent', { id: 'codex', run: createCodexAdapter({ bin, timeoutMs }) });
}

/** @param {unknown} bin @returns {string|undefined} */
function executable(bin) {
    if (bin === undefined || bin === '') return undefined;
    if (typeof bin !== 'string' || !isAbsolute(bin) || (process.platform === 'win32' && extname(bin).toLowerCase() !== '.exe')) {
        throw new Error('CODEX_BIN 或 bin 必须是可执行文件的绝对路径（Windows 下使用 .exe）。');
    }
    return bin;
}

/** @param {unknown} value @returns {number} */
function timeout(value) {
    if (value === undefined) return DEFAULT_CODEX_TIMEOUT_MS;
    const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < minimumTimeoutMs || parsed > maximumTimeoutMs) {
        throw new Error('CODEX_TIMEOUT_MS 或 timeoutMs 必须是 1000–600000 的整数。');
    }
    return parsed;
}
