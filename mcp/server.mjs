import { AppError, appError } from '../src/errors.js';
import { isObject } from '../src/validate.js';
import { createMcpTools } from './tools.js';

// Handshake revisions with newline-delimited, non-batched JSON-RPC messages.
const versions = ['2025-11-25', '2025-06-18'];
const frameLimit = 14 * 1024 * 1024; // 10 MiB PNG encoded as base64, plus the envelope.
const responseLimit = 8 * 1024 * 1024;
const maxPending = 4;
const maxRequestIds = 16_384;
const callTimeoutMs = 30_000;
const allowedMethods = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);
const envelopeFields = new Set(['jsonrpc', 'id', 'method', 'params']);
const publicErrors = /** @type {readonly import('../src/errors.js').ErrorCode[]} */
    (['INVALID_INPUT', 'CHARACTER_NOT_FOUND', 'THREAD_NOT_FOUND', 'ROUTE_NOT_FOUND', 'CHARACTER_BUSY', 'PAYLOAD_TOO_LARGE', 'STORAGE_ERROR']);

/** @param {unknown} id @returns {id is string|number} */
function validId(id) {
    return typeof id === 'string' ? id.length <= 128 : Number.isSafeInteger(id);
}

/** @param {Record<string,unknown>} params @param {readonly string[]} allowed */
function onlyParams(params, allowed) {
    return (params._meta === undefined || isObject(params._meta))
        && Object.keys(params).every(key => key === '_meta' || allowed.includes(key));
}

/** @param {unknown} value @param {number} max @returns {value is string} */
function text(value, max) { return typeof value === 'string' && value.length <= max && !!value.trim(); }

/** @param {string} name */
function clientSlug(name) {
    return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 48).replace(/^-+|-+$/g, '') || 'agent';
}

/** @param {unknown} cause */
function toolFailure(cause) {
    const code = (cause instanceof AppError && publicErrors.find(code => code === cause.code)) || 'INTERNAL_ERROR';
    const reason = code === 'ROUTE_NOT_FOUND' ? '记忆功能未启用；请检查功能插件设置和安全模式。' : appError(code).message;
    return { content: [{ type: 'text', text: reason }], structuredContent: { code }, isError: true };
}

/** @param {Awaited<ReturnType<typeof createMcpTools>>} tools */
function serve(tools) {
    const input = process.stdin;
    const output = process.stdout;
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const toolNames = new Set(tools.definitions.map(tool => tool.name));
    const usedIds = new Set();
    /** @type {Map<string|number,AbortController>} */
    const pending = new Map();
    /** @type {{id:string|number,name:string,args:Record<string,unknown>,cancel:AbortController}[]} */
    const queue = [];
    let lifecycle = 'new';
    let client = 'agent';
    let working = false;
    let closing = false;
    let blocked = false;
    /** @type {NodeBuffer|undefined} */
    let remainder;
    let frame = Buffer.allocUnsafe(1024);
    let size = 0;
    let overflow = false;

    function stop() {
        if (closing) return;
        closing = true;
        input.destroy();
        for (const operation of pending.values()) operation.abort();
        pending.clear();
        queue.length = 0;
        remainder = undefined;
        frame = Buffer.alloc(0);
        tools.close?.();
    }

    /** @param {string|number|null} id @param {{result:object}|{error:{code:number,message:string}}} payload */
    function send(id, payload) {
        if (closing) return;
        let line = JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n';
        if (Buffer.byteLength(line, 'utf8') > responseLimit) line = JSON.stringify({ jsonrpc: '2.0', id,
            error: { code: -32603, message: 'MCP response exceeds the size limit.' } }) + '\n';
        if (!output.write(line, 'utf8')) {
            blocked = true;
            input.pause();
        }
    }

    /** @param {string|number|null} id @param {number} code @param {string} message */
    function error(id, code, message) { send(id, { error: { code, message } }); }

    async function runQueue() {
        if (working || closing || blocked) return;
        working = true;
        try {
            while (!closing && !blocked && queue.length) {
                const { id, name, args, cancel } = queue.shift();
                const deadline = AbortSignal.timeout(callTimeoutMs);
                try {
                    if (cancel.signal.aborted) continue;
                    const signal = AbortSignal.any([cancel.signal, deadline]);
                    const result = await tools.call(name, args, { client, signal });
                    if (cancel.signal.aborted || closing) continue;
                    if (deadline.aborted) {
                        error(id, -32001, 'MCP tool timed out.');
                    } else {
                        const content = isObject(result) ? result : { value: result ?? null };
                        send(id, { result: { structuredContent: content, content: [{ type: 'text', text: JSON.stringify(content) }] } });
                    }
                } catch (cause) {
                    if (!cancel.signal.aborted && !closing) {
                        if (deadline.aborted) error(id, -32001, 'MCP tool timed out.');
                        else send(id, { result: toolFailure(cause) });
                    }
                } finally {
                    pending.delete(id);
                }
            }
        } finally {
            working = false;
        }
    }

    /** @param {unknown} message */
    function dispatch(message) {
        const id = isObject(message) && validId(message.id) ? message.id : null;
        if (!isObject(message) || message.jsonrpc !== '2.0' || !text(message.method, 128)
            || Object.keys(message).some(key => !envelopeFields.has(key)) || (Object.hasOwn(message, 'id') && id === null)) {
            return error(id, -32600, 'Invalid Request.');
        }
        const params = message.params === undefined ? {} : message.params;
        const { method } = message;
        if (id === null) {
            // Notifications do not receive a response, including malformed cancellation attempts.
            if (!isObject(params)) return;
            if (method === 'notifications/initialized' && lifecycle === 'initializing' && onlyParams(params, [])) lifecycle = 'ready';
            if (method === 'notifications/cancelled' && onlyParams(params, ['requestId', 'reason']) && validId(params.requestId)) {
                pending.get(params.requestId)?.abort();
            }
            return;
        }
        if (usedIds.has(id)) return error(null, -32600, 'Duplicate request ID.');
        if (usedIds.size >= maxRequestIds) return error(id, -32000, 'MCP session limit reached; reconnect.');
        usedIds.add(id);
        if (!allowedMethods.has(method)) return error(id, -32601, 'Method not found.');
        if (!isObject(params)) return error(id, -32602, 'Invalid params.');
        if (method === 'ping') {
            return onlyParams(params, []) ? send(id, { result: {} }) : error(id, -32602, 'Invalid params.');
        }
        if (method === 'initialize') {
            if (lifecycle !== 'new') return error(id, -32600, 'Already initialized.');
            const { protocolVersion, capabilities, clientInfo } = params;
            if (!onlyParams(params, ['protocolVersion', 'capabilities', 'clientInfo']) || !text(protocolVersion, 32)
                || !isObject(capabilities) || !isObject(clientInfo) || !text(clientInfo.name, 160) || !text(clientInfo.version, 160)) {
                return error(id, -32602, 'Invalid initialization params.');
            }
            client = clientSlug(clientInfo.name);
            lifecycle = 'initializing';
            return send(id, { result: { protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
                capabilities: { tools: {} }, serverInfo: { name: 'write-memory', version: '0.1.0' } } });
        }
        if (lifecycle !== 'ready') return error(id, -32002, 'MCP session is not initialized.');
        if (method === 'tools/list') {
            // This fixed tool catalog has no subsequent page and never issues cursors.
            return onlyParams(params, []) ? send(id, { result: { tools: tools.definitions } }) : error(id, -32602, 'Invalid params.');
        }
        const { name, arguments: args = {} } = params;
        if (!onlyParams(params, ['name', 'arguments']) || !text(name, 64) || !toolNames.has(name) || !isObject(args)) {
            return error(id, -32602, 'Invalid tool name or arguments.');
        }
        if (pending.size >= maxPending) return error(id, -32000, 'MCP tool queue is busy; retry.');
        const cancel = new AbortController();
        pending.set(id, cancel);
        queue.push({ id, name, args, cancel });
        void runQueue();
    }

    /** @param {NodeBuffer} chunk */
    function consume(chunk) {
        for (let start = 0; start < chunk.length && !closing; ) {
            if (blocked) { remainder = chunk.subarray(start); return; }
            const newline = chunk.indexOf(10, start);
            const end = newline < 0 ? chunk.length : newline;
            const next = size + end - start;
            if (!overflow) {
                if (next > frameLimit) overflow = true;
                else {
                    if (next > frame.length) {
                        const expanded = Buffer.allocUnsafe(Math.min(frameLimit, Math.max(next, frame.length * 2)));
                        frame.copy(expanded, 0, 0, size);
                        frame = expanded;
                    }
                    chunk.copy(frame, size, start, end);
                    size = next;
                }
            }
            if (newline < 0) return;
            if (overflow) error(null, -32600, 'MCP frame exceeds the size limit.');
            else {
                /** @type {unknown} */
                let parsed;
                try { parsed = JSON.parse(decoder.decode(frame.subarray(0, size))); }
                catch { error(null, -32700, 'Parse error.'); }
                if (parsed !== undefined) dispatch(parsed);
            }
            overflow = false;
            size = 0;
            if (frame.length > 64 * 1024) frame = Buffer.allocUnsafe(1024);
            start = end + 1;
        }
    }

    output.on('drain', () => {
        if (closing) return;
        blocked = false;
        const tail = remainder;
        remainder = undefined;
        if (tail) consume(tail);
        if (!blocked) input.resume();
        void runQueue();
    });
    output.on('error', stop);
    input.on('error', stop);
    input.on('end', stop);
    input.on('data', consume);
}

/** @param {unknown} error @returns {string} */
function safeErrorName(error) {
    if (!error || typeof error !== 'object') return 'UnknownError';
    try {
        const name = /** @type {{name?:unknown}} */ (error).name;
        return typeof name === 'string' && name.trim() ? name.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 64) : 'UnknownError';
    } catch {
        return 'UnknownError';
    }
}

/** @param {unknown} error @returns {string} */
function safeErrorCode(error) {
    if (!error || typeof error !== 'object') return '';
    try {
        const code = /** @type {{code?:unknown}} */ (error).code;
        return typeof code === 'string' && /^[A-Z0-9_:-]{1,64}$/i.test(code) ? code : '';
    } catch {
        return '';
    }
}

/** @param {string} text @returns {string} */
function sanitizeSummary(text) {
    let cleaned = text.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ');
    for (const secret of [process.env.DEEPSEEK_API_KEY, process.env.MINIMAX_API_KEY]) {
        if (secret && secret.length >= 4) cleaned = cleaned.replaceAll(secret, '[REDACTED]');
    }
    if (process.env.DATA_DIR && process.env.DATA_DIR.length > 1) {
        cleaned = cleaned.replaceAll(process.env.DATA_DIR, '[PATH]');
    }
    cleaned = cleaned
        .replace(/file:\/\/[^\s'")\]]+/gi, '[PATH]')
        .replace(/[A-Za-z]:[\\/][^\s'",;)\]]*/g, '[PATH]')
        .replace(/\\\\[^\s'",;)\]]+/g, '[PATH]')
        .replace(/(^|[\s'"(:=])\/[^\s'",;)\]]+/g, '$1[PATH]')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
        .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
        .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]*@)/g, '$1[REDACTED]@')
        .trim();
    return cleaned.length > 240 ? cleaned.slice(0, 237) + '...' : cleaned;
}

/** @param {unknown} cause @returns {string} */
function formatStartupDebug(cause) {
    const name = safeErrorName(cause);
    const code = safeErrorCode(cause);
    let message = '';
    let innerNote = '';
    if (cause && typeof cause === 'object') {
        try {
            const raw = /** @type {{message?:unknown,cause?:unknown}} */ (cause);
            if (typeof raw.message === 'string') message = raw.message;
            if (raw.cause !== undefined) {
                const innerName = safeErrorName(raw.cause);
                const innerCode = safeErrorCode(raw.cause);
                const innerMsg = typeof raw.cause === 'object' && raw.cause !== null && typeof (/** @type {{message?:unknown}} */ (raw.cause)).message === 'string'
                    ? (/** @type {{message:string}} */ (raw.cause)).message : '';
                innerNote = `${innerName}${innerCode ? ' ' + innerCode : ''}${innerMsg && innerMsg !== message ? ': ' + innerMsg : ''}`;
            }
        } catch { /* Never fail while formatting startup diagnostics. */ }
    } else if (typeof cause === 'string') {
        message = cause;
    }
    const summary = sanitizeSummary([message, innerNote ? `(${innerNote})` : ''].filter(Boolean).join(' '));
    return `[write-mcp-debug] error=${name}${code ? ' code=' + code : ''}${summary ? ' summary=' + JSON.stringify(summary) : ''}`;
}

try {
    serve(await createMcpTools());
} catch (cause) {
    console.error('无法启动 Write MCP。请检查 DATA_DIR 与本机文件权限。');
    if (process.env.WRITE_DEBUG === '1') console.error(formatStartupDebug(cause));
    process.exitCode = 1;
}
