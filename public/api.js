// Same-origin HTTP client with structured error classification for UI recovery actions.
import { withRequestId } from './stream.js';

/** @typedef {'refresh'|'settings'|'retry'|'none'} RecoveryAction */

export class ApiError extends Error {
    /**
     * @param {string} message
     * @param {{status?:number, code?:string|null, requestId?:string|null}} [meta]
     */
    constructor(message, { status = 0, code = null, requestId = null } = {}) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
        this.requestId = requestId;
    }
}

/**
 * Calls a same-origin /api endpoint and throws a structured ApiError on failure.
 * @param {string} path
 * @param {{method?: string, data?: unknown, signal?: AbortSignal}} [options]
 * @returns {Promise<unknown>}
 */
export async function api(path, { method = 'GET', data, signal } = {}) {
    let response;
    try {
        const options = data === undefined ? {} : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
        };
        response = await fetch('/api' + path, { method, ...options, ...(signal ? { signal } : {}) });
    } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw error;
        throw new ApiError('无法连接本地服务，请确认它仍在运行。', { code: 'NETWORK_ERROR' });
    }
    if (response.status === 204) return null;
    const result = await response.json().catch(() => null);
    if (response.ok && result !== null) return result;
    const detail = typeof result?.error === 'string' && result.error ? result.error : '本地服务没有返回有效响应。';
    const code = typeof result?.code === 'string' ? result.code : null;
    const requestId = response.status >= 500
        ? (typeof result?.requestId === 'string' ? result.requestId : response.headers.get('X-Request-Id'))
        : null;
    throw new ApiError(withRequestId(detail, requestId), { status: response.status, code, requestId });
}

/** @param {unknown} error @returns {boolean} */
export function isAbortError(error) {
    return error instanceof Error && error.name === 'AbortError';
}

/**
 * Maps known backend error states to a one-click UI recovery action.
 * @param {unknown} error
 * @returns {RecoveryAction}
 */
export function classifyRecoveryAction(error) {
    if (error instanceof ApiError) {
        if (error.code === 'THREAD_CHANGED') return 'refresh';
        if (error.status === 401 || error.status === 403 || error.code === 'AGENT_UNAVAILABLE') return 'settings';
        if (error.status === 502 || error.status === 504
            || error.code === 'AGENT_PROTOCOL' || error.code === 'AGENT_INCOMPLETE'
            || error.code === 'AGENT_FAILED' || error.code === 'NETWORK_ERROR') return 'retry';
    }
    const text = error instanceof Error ? error.message : '';
    if (text.includes('API Key') || text.includes('密钥') || text.includes('模型拒绝')) return 'settings';
    if (text.includes('剧情线已改变') || text.includes('会话版本')) return 'refresh';
    if (text.includes('连接失败') || text.includes('意外中断') || text.includes('未收到保存确认')
        || text.includes('请检查网络后重试') || text.includes('无法连接本地服务')) return 'retry';
    return 'none';
}
