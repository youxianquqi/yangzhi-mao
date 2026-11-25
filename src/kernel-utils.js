// Pure kernel utilities, bounded execution, snapshot freezing, JSON limits, diagnostics, and plugin context builders.
import { AppError } from './errors.js';
import { isDefaultUiSlot, isDescriptor, servicePermission, serviceSlots, validService } from './plugin-manifest.js';
import { observationEvents } from './plugin-observations.js';
import { isObject, isPluginId, isUuid } from './validate.js';

export const routeMethods = /** @type {const} */ (['GET', 'POST', 'PUT', 'DELETE']);
export const hookEvents = /** @type {const} */ (['beforePrompt', 'onDelta', 'afterTurn', 'onThreadMutated', 'onSessionReset', ...observationEvents]);
const maxEffectsPerKind = 32;
const maxPendingTasks = 32;
const hookTimeoutMs = 2_000;
const debugMaxMessageLength = 240;
const builtinErrorNames = new Set([
    'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError',
]);

/** @typedef {import('../types/json.js').JsonValue} JsonValue */
/** @typedef {import('../types/json.js').ReadonlyJson} ReadonlyJson */
/** @typedef {import('./plugin-manifest.js').Permission} Permission */
/** @typedef {import('./plugin-manifest.js').SlotName} SlotName */
/** @typedef {import('./plugin-manifest.js').DefaultUiSlot} DefaultUiSlot */
/** @typedef {import('./plugin-manifest.js').OverrideSlot} OverrideSlot */
/** @typedef {import('./plugin-manifest.js').PluginManifest} PluginManifest */
/** @typedef {import('./plugin-manifest.js').SlotDescriptor} SlotDescriptor */
/** @typedef {import('./storage.js').StorageService} StorageService */
/** @typedef {import('./storage.js').NamespaceStore} NamespaceStore */
/** @typedef {import('./plugin-collection.js').CollectionStore} CollectionStore */
/** @typedef {import('./agents/adapter.js').AgentService} AgentService */
/** @typedef {import('./agents/adapter.js').PreparedPrompt} PreparedPrompt */
/** @typedef {{event:'plugin_failed',phase:string,code:string,pluginId?:string,errorName?:string} | {event:'plugin_conflict',phase:'slot',code:'SLOT_CONFLICT',slot:OverrideSlot,pluginId:string,previousPluginId:string}} PluginDiagnostic */
/** @typedef {(entry: PluginDiagnostic) => void} PluginLog */
/** @typedef {{agent: AgentService, storage: StorageService, promptBuilder:PromptBuilder}} Services */
/** @typedef {Pick<Services,'agent'|'storage'> & {promptBuilder?:PromptBuilder}} ServiceFallbacks */
/** @typedef {typeof routeMethods[number]} RouteMethod */
/** @typedef {{characterId:string,threadId?:string,sessionId:string|null,readonly provider?:string}} SessionEvent */
/** @typedef {SessionEvent & {character:Readonly<import('./agents/adapter.js').CharacterProfile>,message:string,stateless?:boolean,signal?:AbortSignal}} HookContext */
/**
 * A durably committed turn; position is the absolute zero-based user message index.
 * @typedef {{characterId:string,threadId:string,sessionId:string,revisionId:string,position:number,regenerate:boolean,userText:string,assistantReply:string,timestamp:string,readonly provider?:string}} AfterTurnEvent
 */
/**
 * A committed timeline edit/deletion; index, when present, is an absolute zero-based message index.
 * @typedef {{kind:'edit'|'truncate'|'delete-thread'|'delete-character',characterId:string,threadId:string,index?:number,readonly provider?:string,readonly revisionId?:string,readonly timestamp?:string,readonly message?:Readonly<import('./storage.js').Message>}} ThreadMutationEvent
 */
/** @typedef {{beforePrompt:HookContext,onDelta:{characterId:string,threadId?:string,text:string},afterTurn:AfterTurnEvent,onThreadMutated:ThreadMutationEvent,onSessionReset:SessionEvent} & import('./plugin-observations.js').PluginObservations} PluginEvents */
/**
 * A detached snapshot for exact stateless prompt transports. History is the retained prefix
 * available to the adapter, and does not include the new/replaced turn.
 * @typedef {Readonly<{
 *   characterId:string,threadId:string,character:HookContext['character'],message:string,sessionId:string|null,
 *   provider:string,model:string,position:number,revisionId:string,previousRevisionId?:string,options?:ReadonlyJson,regenerate:boolean,
 *   signal:AbortSignal,history:readonly Readonly<import('./storage.js').Message>[],
 *   contributions:readonly Readonly<{pluginId:string,data:ReadonlyJson}>[], analyze?:import('./agents/adapter.js').AnalyzeSemantics
 * }>} PromptBuilderInput
 */
/** @typedef {(turn:PromptBuilderInput)=>PreparedPrompt|Promise<PreparedPrompt>} PromptBuilder */
/** @typedef {{id:string,body:unknown,signal:AbortSignal}} PluginRequest */
/** @typedef {(request: PluginRequest) => unknown|Promise<unknown>} RouteHandler */
/** @typedef {() => void | Promise<void>} Cleanup */
/** @typedef {(signal:AbortSignal) => void|Promise<void>} PluginTask */
/**
 * @typedef {object} PluginContext
 * @property {AbortSignal} signal Aborted when the plugin scope is removed.
 * @property {<K extends keyof Services>(name:K, impl:Services[K]) => void} provide Replaces a service during initialization with the corresponding provide permission.
 * @property {<K extends keyof Services>(name:K) => ServiceFallbacks[K]} inject Resolves the current service; only promptBuilder may have no implementation.
 * @property {<K extends keyof PluginEvents>(event:K, handler:(data:Readonly<PluginEvents[K]>) => K extends 'beforePrompt' ? JsonValue|void|Promise<JsonValue|void> : void|Promise<void>) => void} on
 * @property {import('./plugin-observations.js').PublishMemoryObservation} reportMemory Only the active prompt provider may publish body-free memory observations.
 * @property {{namespace:(pluginId:string)=>NamespaceStore,collection:(pluginId:string)=>CollectionStore}} storage Own-plugin JSON only; collections are host-owned and writes follow the scope signal.
 * @property {{readCharacterField:(id:string, field:string)=>Promise<unknown>}} migration Read-only access to legacy fields, not active history.
 * @property {{hasCharacter:(id:string)=>Promise<boolean>,hasTimeline:(id:string)=>Promise<boolean>}} catalog Existence only; requires catalog permission.
 * @property {{run:(task:PluginTask)=>boolean}} tasks Enqueues bounded FIFO work with the scope signal; false when full. Unload cancels queued work and awaits the running task.
 * @property {{registerSlot:(slot:SlotName, descriptor:SlotDescriptor)=>void}} ui
 * @property {{register:(method:RouteMethod, resource:string, handler:RouteHandler)=>void}} routes
 * @property {(fn:Cleanup) => void} onDispose
 */
/**
 * @typedef {object} Scope
 * @property {PluginManifest} manifest
 * @property {string|undefined} root
 * @property {AbortController} controller
 * @property {boolean} active
 * @property {Partial<Services>} services
 * @property {Map<keyof PluginEvents, Array<(data:never) => unknown>>} hooks
 * @property {Set<(data:never) => unknown>} pendingNotifications
 * @property {PluginTask[]} pendingTasks
 * @property {Promise<void>} [taskDrain]
 * @property {Map<string,RouteHandler>} routes
 * @property {Map<string,{slot:SlotName,descriptor:SlotDescriptor}>} ui
 * @property {Cleanup[]} cleanups
 */

/** @param {PluginLog} log @param {string} phase @param {string} code @param {string} [pluginId] @param {unknown} [error] */
export function diagnose(log, phase, code, pluginId, error) {
    try {
        /** @type {PluginDiagnostic} */
        const detail = { event: 'plugin_failed', phase, code, ...(pluginId ? { pluginId } : {}) };
        // Keep the enumerable callback fields compatible; the server projects this safe extension explicitly.
        if (arguments.length > 4) Object.defineProperty(detail, 'errorName', { value: diagnosticErrorName(error) });
        log(detail);
        if (process.env.WRITE_DEBUG === '1') writeDebugDiagnostic(phase, code, pluginId, error);
    } catch { /* Logging is not an app dependency. */ }
}

/** @param {string} phase @param {string} code @param {string|undefined} pluginId @param {unknown} error */
function writeDebugDiagnostic(phase, code, pluginId, error) {
    try {
        const errorName = diagnosticErrorName(error);
        const message = sanitizeDebugText(readErrorProperty(error, 'message'));
        const frame = sanitizeDebugText(firstStackFrame(readErrorProperty(error, 'stack')));
        const line = `[write-debug] plugin=${pluginId ?? 'none'} phase=${phase} code=${code} error=${errorName} message=${JSON.stringify(message)}${frame ? ` frame=${JSON.stringify(frame)}` : ''}`;
        console.error(line);
    } catch { /* Debug logging must never interfere with plugin isolation. */ }
}

/** @param {unknown} error @param {'message'|'stack'} key @returns {string} */
function readErrorProperty(error, key) {
    if (typeof error === 'string') return key === 'message' ? error : '';
    if (!error || typeof error !== 'object') return '';
    try {
        const value = /** @type {Record<string, unknown>} */ (error)[key];
        return typeof value === 'string' ? value : '';
    } catch {
        return '';
    }
}

/** @param {string} stack @returns {string} */
function firstStackFrame(stack) {
    if (!stack) return '';
    const frame = stack.split(/\r?\n/).find(line => /^\s*at\s+/.test(line));
    return frame ? frame.trim() : '';
}

/** @param {string} text @returns {string} */
function sanitizeDebugText(text) {
    if (!text) return '';
    const cleaned = text
        .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
        .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
        .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]*@)/g, '$1[REDACTED]@')
        .trim();
    return cleaned.length > debugMaxMessageLength ? cleaned.slice(0, debugMaxMessageLength - 3) + '...' : cleaned;
}

/**
 * Resolves a safe diagnostic error name without touching untrusted own properties or failing on proxies.
 * @param {unknown} error
 * @returns {string}
 */
export function diagnosticErrorName(error) {
    if (!error || typeof error !== 'object') return 'UnknownError';
    try {
        if (error instanceof AppError) return 'AppError';
        if (error instanceof DOMException) {
            const name = error.name;
            return name === 'AbortError' || name === 'DataCloneError' || name === 'TimeoutError' ? name : 'DOMException';
        }
        if (error instanceof Error) {
            const protoName = Object.getPrototypeOf(error)?.name;
            return typeof protoName === 'string' && builtinErrorNames.has(protoName) ? protoName : 'Error';
        }
    } catch { /* Even a thrown proxy must not affect isolation or expose private properties. */ }
    return 'UnknownError';
}

/**
 * Runs a plugin task under combined abort signals and a timeout ceiling.
 * @template T
 * @param {(signal:AbortSignal) => T|Promise<T>} task
 * @param {AbortSignal[]} signals
 * @param {number} ms
 * @returns {Promise<T>}
 */
export async function bounded(task, signals, ms) {
    const timer = new AbortController();
    const signal = AbortSignal.any([...signals, timer.signal]);
    if (signal.aborted) throw signal.reason;
    const timeout = setTimeout(() => timer.abort(), ms);
    let detach = () => {};
    try {
        /** @type {Promise<T>} */
        const interrupted = new Promise((_, reject) => {
            const stop = () => reject(signal.reason);
            signal.addEventListener('abort', stop, { once: true });
            detach = () => signal.removeEventListener('abort', stop);
        });
        /** @type {Promise<T>} */
        let execution;
        try { execution = Promise.resolve(task(signal)); }
        catch (error) { execution = Promise.reject(error); }
        return await Promise.race([interrupted, execution]);
    } finally {
        clearTimeout(timeout);
        detach();
    }
}

/** @param {unknown} data @param {number} maximum @returns {{text:string,bytes:number}} */
function stringifyLimited(data, maximum) {
    const text = JSON.stringify(data);
    if (typeof text !== 'string') throw new TypeError('Not JSON');
    const bytes = Buffer.byteLength(text);
    if (bytes > maximum) throw new RangeError('Plugin JSON data exceeds limit');
    return { text, bytes };
}

/**
 * Serializes and byte-limits plugin JSON data into a detached value.
 * @param {unknown} data
 * @param {number} maximum
 * @returns {{data:JsonValue,bytes:number}}
 */
export function serialize(data, maximum) {
    const { text, bytes } = stringifyLimited(data, maximum);
    return { data: JSON.parse(text), bytes };
}

/**
 * Serializes and byte-limits route output once; exposes lazy parsed `data` for
 * direct callers while carrying non-enumerable `json` text for HTTP transport.
 * @param {unknown} value
 * @param {number} maximum
 * @returns {{found:true,data:JsonValue}}
 */
export function createRouteResult(value, maximum) {
    const { text } = stringifyLimited(value ?? null, maximum);
    const result = {
        found: /** @type {const} */ (true),
        get data() {
            const parsed = JSON.parse(text);
            Object.defineProperty(this, 'data', { value: parsed, enumerable: true, configurable: true, writable: true });
            return parsed;
        },
    };
    Object.defineProperty(result, 'json', { value: text });
    return result;
}

/**
 * Recursively freezes an isolated snapshot tree in place.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function freezeSnapshot(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
        Object.freeze(value);
        for (const item of Object.values(value)) freezeSnapshot(item);
    }
    return value;
}

/**
 * Validates and normalizes a promptBuilder output into a fresh PreparedPrompt.
 * @param {unknown} value
 * @returns {PreparedPrompt}
 */
export function normalizePrompt(value) {
    if (!isObject(value)) throw new TypeError('Invalid prepared prompt');
    const { messages, outputTokens } = value;
    if (typeof outputTokens !== 'number' || !Number.isSafeInteger(outputTokens) || outputTokens < 1
        || !Array.isArray(messages) || !messages.length) throw new TypeError('Invalid prepared prompt');
    const normalized = Array.from(messages, /** @returns {import('./agents/adapter.js').PromptMessage} */ entry => {
        const { role, content } = isObject(entry) ? entry : {};
        if ((role !== 'system' && role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
            throw new TypeError('Invalid prepared message');
        }
        return { role, content };
    });
    if (!normalized.length) throw new TypeError('Invalid prepared prompt');
    return { messages: normalized, outputTokens };
}

/**
 * Builds the frozen per-plugin `ctx` facade scoped to a single registration.
 * @param {Scope} scope
 * @param {<K extends keyof Services>(name:K)=>ServiceFallbacks[K]} inject
 * @param {(tag:string)=>boolean} tagInUse
 * @param {((pluginId:string)=>CollectionStore)|undefined} collection
 * @param {PluginLog} log
 * @param {import('./plugin-observations.js').PublishMemoryObservation} publishMemory
 * @param {(event:keyof PluginEvents)=>void} onActiveHook
 * @returns {PluginContext}
 */
export function buildPluginContext(scope, inject, tagInUse, collection, log, publishMemory, onActiveHook) {
    const { manifest, controller, services, hooks, ui, routes, cleanups } = scope;
    const { signal } = controller;
    /** @param {Permission} [permission] */
    function ensure(permission) {
        if (signal.aborted) throw new Error('Plugin removed');
        if (permission && !manifest.permissions.includes(permission)) throw new Error('Plugin permission missing');
    }
    return Object.freeze(/** @type {PluginContext} */ ({
        signal,
        provide(name, impl) {
            if (!serviceSlots.includes(name)) throw new Error('Unknown service');
            ensure(servicePermission(name));
            if (scope.active || !validService(name, impl) || services[name] !== undefined) throw new Error('Invalid or duplicate service');
            Object.assign(services, { [name]: impl });
        },
        inject(name) {
            if (!serviceSlots.includes(name)) throw new Error('Unknown service');
            ensure(servicePermission(name));
            return services[name] ?? inject(name);
        },
        on(event, handler) {
            ensure('hooks');
            if (!hookEvents.includes(event) || typeof handler !== 'function') throw new Error('Invalid hook');
            const handlers = hooks.get(event) ?? [];
            if (handlers.length >= maxEffectsPerKind) throw new Error('Too many hooks');
            handlers.push(handler);
            hooks.set(event, handlers);
            if (scope.active) onActiveHook(event);
        },
        reportMemory(event, data) {
            ensure('provide:prompt');
            if (event !== 'onMemoryRetrieved' && event !== 'onEmotionChanged') throw new TypeError('Invalid memory observation');
            return publishMemory(event, data);
        },
        storage: Object.freeze({
            collection(pluginId) {
                ensure('storage');
                if (pluginId !== manifest.id) throw new Error('Foreign plugin collection');
                if (!collection) throw new Error('Plugin collections unavailable');
                return wrapCollection(collection(pluginId), signal, ensure);
            },
            namespace(pluginId) {
                ensure('storage');
                if (pluginId !== manifest.id) throw new Error('Foreign plugin namespace');
                return wrapNamespace(() => inject('storage').namespace(pluginId), signal, ensure);
            },
        }),
        migration: Object.freeze({
            readCharacterField: (id, field) => (ensure('migrate'), inject('storage').readLegacyField(id, field)),
        }),
        catalog: Object.freeze({
            hasCharacter: id => (ensure('catalog'), lookupCharacter(inject('storage'), id)),
            hasTimeline: id => (ensure('catalog'), lookupTimeline(inject('storage'), id)),
        }),
        tasks: Object.freeze({
            run(task) {
                ensure('tasks');
                if (typeof task !== 'function') throw new TypeError('Invalid plugin task');
                if (scope.pendingTasks.length >= maxPendingTasks) return false;
                scope.pendingTasks.push(task);
                startTasks(scope, log);
                return true;
            },
        }),
        ui: Object.freeze({
            registerSlot(slot, descriptor) {
                ensure('ui');
                if (scope.active || !manifest.slots.includes(slot) || !isDescriptor(descriptor, manifest.id)
                    || descriptor.entry === manifest.entry || tagInUse(descriptor.tag) || ui.has(descriptor.tag) || ui.size >= maxEffectsPerKind) throw new Error('Invalid or duplicate UI slot');
                ui.set(descriptor.tag, { slot, descriptor: { ...descriptor } });
            },
        }),
        routes: Object.freeze({
            register(method, resource, handler) {
                ensure('routes');
                const key = method + ':' + resource;
                if (!routeMethods.includes(method) || !isPluginId(resource) || typeof handler !== 'function'
                    || routes.has(key) || routes.size >= maxEffectsPerKind) throw new Error('Invalid or duplicate plugin route');
                routes.set(key, handler);
            },
        }),
        onDispose(fn) {
            ensure();
            if (typeof fn !== 'function' || cleanups.length >= maxEffectsPerKind) throw new Error('Invalid or excess cleanup');
            cleanups.push(fn);
        },
    }));
}

/** @param {Scope} scope @param {PluginLog} log */
export function startTasks(scope, log) {
    if (!scope.active || scope.taskDrain || !scope.pendingTasks.length) return;
    const signal = scope.controller.signal;
    // A scope owns one bounded FIFO; unrelated scopes never wait on its tasks.
    scope.taskDrain = Promise.resolve().then(async () => {
        try {
            while (!signal.aborted && scope.pendingTasks.length) {
                const task = scope.pendingTasks.shift();
                try { await task(signal); }
                catch (error) {
                    if (!signal.aborted) diagnose(log, 'task', 'TASK_FAILED', scope.manifest.id, error);
                }
            }
        } finally {
            scope.taskDrain = undefined;
        }
    });
}

/** @param {Scope} scope @param {(data:never)=>unknown} handler @param {()=>unknown} invoke */
export function notificationWork(scope, handler, invoke) {
    let pending = false;
    try {
        const value = invoke();
        if (value && typeof value === 'object' && 'then' in value) {
            const work = Promise.resolve(value).finally(() => scope.pendingNotifications.delete(handler));
            pending = true;
            return work;
        }
        return value;
    } finally {
        if (!pending) scope.pendingNotifications.delete(handler);
    }
}

/** @param {Scope} scope @param {AbortSignal} [signal] @returns {AbortSignal[]} */
export function hookSignals(scope, signal) {
    return signal ? [scope.controller.signal, signal] : [scope.controller.signal];
}

/** @param {Cleanup} cleanup @param {PluginLog} log @param {string} id */
export async function clean(cleanup, log, id) {
    try { await bounded(cleanup, [], hookTimeoutMs); } catch (error) { diagnose(log, 'dispose', 'CLEANUP_FAILED', id, error); }
}

/** @param {StorageService} store @param {string} id @returns {Promise<boolean>} */
async function lookupCharacter(store, id) {
    if (!isUuid(id)) return false;
    const key = id.toLowerCase();
    try {
        return store.hasCharacter ? await store.hasCharacter(key) : !!await store.characters.get(key);
    } catch (error) {
        if (error instanceof AppError && error.code === 'CHARACTER_NOT_FOUND') return false;
        throw error;
    }
}

/** @param {StorageService} store @param {string} id @returns {Promise<boolean>} */
async function lookupTimeline(store, id) {
    if (!isUuid(id)) return false;
    const key = id.toLowerCase();
    if (store.hasTimeline) return store.hasTimeline(key);
    try {
        const role = await store.characters.get(key);
        if (role && !role.defaultThreadDeleted) return true;
    } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'CHARACTER_NOT_FOUND') throw error;
    }
    if (!store.threads) return false;
    if (store.threads.exists) return store.threads.exists(key);
    for (const role of await store.characters.list()) {
        if ((await store.threads.list(role.id)).some(thread => thread.id === key)) return true;
    }
    return false;
}

/**
 * Wraps a plugin collection with scope lifetime and permission checks.
 * @param {CollectionStore} store @param {AbortSignal} signal @param {(permission?:Permission)=>void} ensure
 * @returns {CollectionStore}
 */
function wrapCollection(store, signal, ensure) {
    /** @param {AbortSignal} [operation] */
    const lifetime = operation => {
        ensure('storage');
        return operation ? AbortSignal.any([signal, operation]) : signal;
    };
    const { statVersion, readVersioned, memoryDataDir } = store;
    return Object.freeze(/** @type {CollectionStore} */ ({
        get(key) { ensure('storage'); return store.get(key); },
        ...(statVersion ? { /** @param {string} key */ statVersion(key) { ensure('storage'); return statVersion.call(store, key); } } : {}),
        ...(readVersioned ? { /** @param {string} key */ readVersioned(key) { ensure('storage'); return readVersioned.call(store, key); } } : {}),
        set: (key, value, operation) => store.set(key, value, lifetime(operation)),
        delete: (key, operation) => store.delete(key, lifetime(operation)),
        update: (key, transform, operation) => store.update(key, transform, lifetime(operation)),
        readLegacy(key) { ensure('storage'); return store.readLegacy(key); },
        ...(memoryDataDir ? { memoryDataDir() { ensure('storage'); return memoryDataDir.call(store); } } : {}),
    }));
}

/**
 * Wraps a plugin KV namespace with scope lifetime and permission checks.
 * @param {()=>NamespaceStore} access @param {AbortSignal} signal @param {(permission?:Permission)=>void} ensure
 * @returns {NamespaceStore}
 */
function wrapNamespace(access, signal, ensure) {
    /** @returns {NamespaceStore} */
    const open = () => { ensure('storage'); return access(); };
    return Object.freeze({
        get: key => open().get(key),
        set: (key, value, operation) => open().set(key, value, operation ? AbortSignal.any([signal, operation]) : signal),
        delete: key => open().delete(key),
    });
}
