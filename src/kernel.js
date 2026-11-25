// Owns typed plugin effects; only successful scopes publish hooks, routes, UI and services.
// Disposing a scope unpublishes it before cancelling work or calling user cleanups.
import { AppError, appError } from './errors.js';
import { bounded, buildPluginContext, clean, createRouteResult, diagnose, freezeSnapshot,
    hookSignals, normalizePrompt, notificationWork, serialize, startTasks } from './kernel-utils.js';
import { defaultUiSlots, isDefaultUiSlot, overrideSlots, parsePluginManifest,
    validService, verifiedPluginFile } from './plugin-manifest.js';
import { observationEvents, observationSnapshot } from './plugin-observations.js';

export { bounded, diagnose } from './kernel-utils.js';
export { parsePluginManifest, verifiedPluginFile } from './plugin-manifest.js';
export { isPluginId } from './validate.js';

const maxContextBytes = 64 * 1024;
const maxRouteBytes = 64 * 1024;
const maxScopes = 32;
const initializationTimeoutMs = 10_000;
const hookTimeoutMs = 2_000;
const promptTimeoutMs = 10_000;
const routeTimeoutMs = 10_000;

/** @typedef {import('../types/json.js').JsonValue} JsonValue */
/** @typedef {ReturnType<typeof createKernel>} Kernel */
/** @typedef {import('./plugin-manifest.js').SlotName} SlotName */
/** @typedef {import('./plugin-manifest.js').DefaultUiSlot} DefaultUiSlot */
/** @typedef {import('./plugin-manifest.js').OverrideSlot} OverrideSlot */
/** @typedef {import('./plugin-manifest.js').PluginManifest} PluginManifest */
/** @typedef {import('./plugin-manifest.js').SlotDescriptor} SlotDescriptor */
/** @typedef {import('./plugin-collection.js').CollectionStore} CollectionStore */
/** @typedef {import('./agents/adapter.js').AgentService} AgentService */
/** @typedef {import('./agents/adapter.js').PreparedPrompt} PreparedPrompt */
/** @typedef {import('./kernel-utils.js').PluginDiagnostic} PluginDiagnostic */
/** @typedef {import('./kernel-utils.js').PluginLog} PluginLog */
/** @typedef {import('./kernel-utils.js').Services} Services */
/** @typedef {import('./kernel-utils.js').ServiceFallbacks} ServiceFallbacks */
/** @typedef {import('./kernel-utils.js').RouteMethod} RouteMethod */
/** @typedef {import('./kernel-utils.js').SessionEvent} SessionEvent */
/** @typedef {import('./kernel-utils.js').HookContext} HookContext */
/** @typedef {import('./kernel-utils.js').AfterTurnEvent} AfterTurnEvent */
/** @typedef {import('./kernel-utils.js').ThreadMutationEvent} ThreadMutationEvent */
/** @typedef {import('./kernel-utils.js').PluginEvents} PluginEvents */
/** @typedef {import('./kernel-utils.js').PromptBuilderInput} PromptBuilderInput */
/** @typedef {import('./kernel-utils.js').PromptBuilder} PromptBuilder */
/** @typedef {import('./kernel-utils.js').PluginRequest} PluginRequest */
/** @typedef {import('./kernel-utils.js').RouteHandler} RouteHandler */
/** @typedef {import('./kernel-utils.js').Cleanup} Cleanup */
/** @typedef {import('./kernel-utils.js').PluginTask} PluginTask */
/** @typedef {import('./kernel-utils.js').PluginContext} PluginContext */
/** @typedef {import('./kernel-utils.js').Scope} Scope */
/** @typedef {{slot:DefaultUiSlot,pluginId:string,action:'override'|'hide'}} DefaultUiClaim */
/** @typedef {SlotDescriptor & {pluginId:string,slot:SlotName}} PublicSlot */
/** @typedef {{pluginId:string,data:JsonValue}} PromptContribution */
/** @typedef {(ctx:PluginContext, config:Readonly<Record<string,unknown>>) => void|Cleanup|Promise<void|Cleanup>} ApplyPlugin */
/** @typedef {{found:false}|{found:true,data:JsonValue}} RouteResult */

/**
 * Creates a local context registry around default services; plugins never become
 * visible before apply completes. Last enabled service override wins.
 * @param {Pick<Services,'storage'|'agent'> & {collection?:(pluginId:string)=>CollectionStore,log?:PluginLog}} options
 */
export function createKernel({ storage, agent, collection, log = () => {} }) {
    /** @type {ServiceFallbacks} */
    const defaults = { storage, agent };
    /** @type {Map<string, Scope>} */
    const scopes = new Map();
    /** @type {Map<string,Promise<boolean>>} */
    const closing = new Map();
    /** @type {Map<keyof PluginEvents, number>} */
    const hookCounts = new Map();

    /** @param {keyof PluginEvents} event @param {number} delta */
    function adjustHookCount(event, delta) {
        const next = (hookCounts.get(event) ?? 0) + delta;
        if (next > 0) hookCounts.set(event, next);
        else hookCounts.delete(event);
    }

    /**
     * @param {PluginManifest} manifest
     * @param {ApplyPlugin} apply
     * @param {Readonly<Record<string,unknown>>} [config]
     * @param {string} [root] Canonical plugin directory, assigned by the allowlist loader.
     * @returns {Promise<boolean>} False after any rejected initialization.
     */
    async function register(manifest, apply, config = {}, root) {
        const safe = parsePluginManifest(manifest);
        if (!safe || typeof apply !== 'function' || scopes.has(safe.id) || closing.has(safe.id) || scopes.size + closing.size >= maxScopes) {
            diagnose(log, 'initialize', 'INVALID_REGISTRATION', safe?.id);
            return false;
        }
        /** @type {Scope} */
        const scope = {
            manifest: safe, root, active: false, controller: new AbortController(),
            services: {}, hooks: new Map(), pendingNotifications: new Set(), pendingTasks: [], routes: new Map(), ui: new Map(), cleanups: [],
        };
        scopes.set(safe.id, scope);
        try {
            await bounded(async () => {
                const cleanup = await apply(buildPluginContext(scope, inject, tag =>
                    [...scopes.values()].some(other => other !== scope && other.ui.has(tag)), collection, log,
                    (event, data) => provider('promptBuilder') === scope
                        ? emit(/** @type {'onMemoryRetrieved'|'onEmotionChanged'} */ (event), data) : Promise.resolve(),
                    event => adjustHookCount(event, 1),
                ), config);
                if (cleanup !== undefined && typeof cleanup !== 'function') throw new TypeError('Invalid cleanup');
                if (typeof cleanup === 'function') {
                    if (scope.controller.signal.aborted) await clean(cleanup, log, safe.id);
                    else scope.cleanups.push(cleanup);
                }
            }, [scope.controller.signal], initializationTimeoutMs);
            if (root) {
                for (const { descriptor } of scope.ui.values()) {
                    await verifiedPluginFile(root, descriptor.entry);
                    if (descriptor.style) await verifiedPluginFile(root, descriptor.style);
                }
            }
            if (scope.controller.signal.aborted) return false;
            for (const slot of safe.overrides ?? []) {
                if (isDefaultUiSlot(slot)) {
                    if (![...scope.ui.values()].some(item => item.slot === slot)) throw new Error('Missing declared UI replacement');
                } else if (scope.services[slot] === undefined) {
                    throw new Error('Missing declared service replacement');
                }
            }
            scope.active = true;
            for (const [event, handlers] of scope.hooks) {
                if (handlers.length) adjustHookCount(event, handlers.length);
            }
            for (const slot of overrideSlots) {
                const owners = [...scopes.values()].filter(candidate => candidate.active && claims(candidate, slot));
                if (owners.length < 2 || !owners.includes(scope)) continue;
                const [previous, winner] = owners.slice(-2);
                try {
                    log({ event: 'plugin_conflict', phase: 'slot', code: 'SLOT_CONFLICT',
                        slot, pluginId: winner.manifest.id, previousPluginId: previous.manifest.id });
                } catch { /* Logging is not an app dependency. */ }
            }
            startTasks(scope, log);
            return true;
        } catch (error) {
            diagnose(log, 'initialize', 'APPLY_FAILED', safe.id, error);
            if (scopes.get(safe.id) === scope) await unregister(safe.id);
            return false;
        }
    }

    /** @param {string} id @returns {Promise<boolean>} */
    async function unregister(id) {
        const scope = scopes.get(id);
        if (!scope) return closing.get(id) ?? false;
        scopes.delete(id);
        if (scope.active) {
            scope.active = false;
            for (const [event, handlers] of scope.hooks) {
                if (handlers.length) adjustHookCount(event, -handlers.length);
            }
        }
        // Publish the drain before abort callbacks can request another teardown.
        const drained = Promise.resolve().then(async () => {
            await scope.taskDrain;
            for (const cleanup of scope.cleanups.splice(0).reverse()) await clean(cleanup, log, id);
            return true;
        }).finally(() => closing.delete(id));
        closing.set(id, drained);
        scope.pendingTasks.length = 0;
        scope.controller.abort();
        return drained;
    }

    /** @returns {Promise<void>} */
    async function dispose() {
        await Promise.all([...closing.values(), ...[...scopes.keys()].reverse().map(unregister)]);
    }

    /** @param {keyof Services} name @returns {Scope|undefined} */
    function provider(name) {
        return [...scopes.values()].reverse().find(scope => scope.active && scope.services[name] !== undefined);
    }

    /** @template {keyof Services} K @param {K} name @returns {ServiceFallbacks[K]} */
    function inject(name) {
        const override = /** @type {Services[K]|undefined} */ (provider(name)?.services[name]);
        return override ?? defaults[name];
    }

    /**
     * No provider leaves the adapter's builder in charge; a failing provider must
     * not leak untreated history by silently changing an in-flight turn.
     * @param {Omit<PromptBuilderInput,'signal'|'analyze'> & {signal?:AbortSignal}} input
     * @param {AbortSignal} [finished] Host turn lifetime; stays active through post-commit observation even after disconnect.
     * @param {import('./agents/adapter.js').AnalyzeSemantics} [analyze] Pinned to the transport selected for this turn.
     * @returns {Promise<{prompt:PreparedPrompt,signal:AbortSignal}|undefined>}
     */
    async function preparePrompt({ signal: caller, ...input }, finished, analyze) {
        const scope = provider('promptBuilder');
        const build = scope?.services.promptBuilder;
        if (!build) return undefined;
        const signal = AbortSignal.any(finished ? [...hookSignals(scope, caller), finished] : hookSignals(scope, caller));
        const preparation = new AbortController();
        const interrupt = () => preparation.abort(caller?.reason);
        if (finished && caller) {
            if (caller.aborted) interrupt();
            else caller.addEventListener('abort', interrupt, { once: true });
        }
        try {
            const snapshot = freezeSnapshot(structuredClone(input));
            const prompt = await bounded(async operation => normalizePrompt(await build(
                Object.freeze({ ...snapshot, signal: operation, ...(analyze && { analyze }) }),
            )), [...hookSignals(scope, finished ?? caller), preparation.signal], promptTimeoutMs);
            if (signal.aborted) throw appError('STREAM_ABORTED');
            return { prompt, signal };
        } catch (error) {
            preparation.abort();
            if (signal.aborted) throw appError('STREAM_ABORTED');
            if (error instanceof AppError && error.status >= 400 && error.status < 500) throw error;
            diagnose(log, 'promptBuilder', 'BUILDER_FAILED', scope.manifest.id, error);
            throw appError('AGENT_PROTOCOL');
        } finally {
            // Keep the prepared revision available to afterTurn when a disconnect races the atomic rename.
            if (finished) caller?.removeEventListener('abort', interrupt);
        }
    }

    /** Replaces the host fallback for future requests, independently of plugin scopes. @param {AgentService} next */
    function setDefaultAgent(next) {
        if (!validService('agent', next)) throw new TypeError('Invalid default Agent service');
        defaults.agent = next;
    }

    /** @param {string} id */
    function isActive(id) {
        return scopes.get(id)?.active === true;
    }

    /** @param {HookContext} payload @returns {Promise<PromptContribution[]>} */
    async function collectContext(payload) {
        if (!hookCounts.get('beforePrompt')) return [];
        const outcomes = await Promise.all([...scopes.values()].filter(scope => scope.active).flatMap(scope =>
            (scope.hooks.get('beforePrompt') ?? []).map(async handler => {
                try {
                    const data = await bounded(signal => handler(/** @type {never} */ (Object.freeze({
                        ...payload, character: Object.freeze({ ...payload.character }), signal,
                    }))), hookSignals(scope, payload.signal), hookTimeoutMs);
                    if (data === undefined || data === null || !scope.active || payload.signal?.aborted) return undefined;
                    return { scope, value: serialize(data, maxContextBytes) };
                } catch (error) {
                    if (scope.active && !payload.signal?.aborted) diagnose(log, 'beforePrompt', 'HOOK_FAILED', scope.manifest.id, error);
                    return undefined;
                }
            })));
        /** @type {PromptContribution[]} */
        const contributions = [];
        if (payload.signal?.aborted) return contributions;
        let remaining = maxContextBytes;
        for (const outcome of outcomes) {
            if (!outcome?.scope.active || outcome.value.bytes > remaining) continue;
            remaining -= outcome.value.bytes;
            contributions.push({ pluginId: outcome.scope.manifest.id, data: outcome.value.data });
        }
        return contributions;
    }

    /**
     * @template {Exclude<keyof PluginEvents,'beforePrompt'>} K
     * @param {K} event @param {PluginEvents[K]} payload @returns {Promise<void>}
     */
    function emit(event, payload) {
        // O(1) guard skips snapshot cloning, Object.freeze, and Promise allocation on unsubscribed hot paths like onDelta.
        if (!hookCounts.get(event)) return Promise.resolve();
        return dispatchEvent(event, payload);
    }

    /**
     * @template {Exclude<keyof PluginEvents,'beforePrompt'>} K
     * @param {K} event @param {PluginEvents[K]} payload @returns {Promise<void>}
     */
    async function dispatchEvent(event, payload) {
        const observation = observationEvents.some(name => name === event);
        const snapshot = observation ? observationSnapshot(event, payload) : { ...payload };
        if (!snapshot) return;
        if (event === 'onThreadMutated' || event === 'onSessionReset' || event === 'afterTurn') {
            for (const key of ['provider', 'revisionId', 'timestamp', 'message']) {
                const desc = Object.getOwnPropertyDescriptor(payload, key);
                if (desc && !desc.enumerable) Object.defineProperty(snapshot, key, { value: freezeSnapshot(structuredClone(desc.value)) });
            }
        }
        Object.freeze(snapshot);
        const transient = observation || event === 'onDelta';
        /** @type {Promise<void>[]} */
        const deliveries = [];
        for (const scope of scopes.values()) {
            if (!scope.active) continue;
            const handlers = scope.hooks.get(event);
            if (!handlers?.length) continue;
            for (const handler of handlers) {
                deliveries.push((async () => {
                    // Optional observers and deltas must never build a backlog behind the chat stream.
                    if (transient && scope.pendingNotifications.has(handler)) return;
                    if (transient) scope.pendingNotifications.add(handler);
                    let started = false;
                    try {
                        await bounded(() => {
                            started = true;
                            const invoke = () => handler(/** @type {never} */ (snapshot));
                            return transient ? notificationWork(scope, handler, invoke) : invoke();
                        }, hookSignals(scope), hookTimeoutMs);
                    } catch (error) {
                        if (scope.active) diagnose(log, event, 'HOOK_FAILED', scope.manifest.id, error);
                    } finally {
                        if (transient && !started) scope.pendingNotifications.delete(handler);
                    }
                })());
            }
        }
        await Promise.all(deliveries);
    }

    /** @returns {DefaultUiClaim[]} */
    function getDefaultUi() {
        const active = [...scopes.values()].reverse().filter(scope => scope.active);
        return defaultUiSlots.flatMap(slot => {
            const owner = active.find(scope => claims(scope, slot));
            if (!owner) return [];
            return [{ slot, pluginId: owner.manifest.id, action: owner.manifest.hides?.includes(slot) ? 'hide' : 'override' }];
        });
    }

    /** @returns {PublicSlot[]} */
    function getSlots() {
        const replacements = new Map(getDefaultUi().filter(claim => claim.action === 'override')
            .map(claim => [claim.slot, claim.pluginId]));
        return [...scopes].flatMap(([pluginId, scope]) => !scope.active || !scope.root ? [] : [...scope.ui.values()]
            .filter(({ slot }) => !isDefaultUiSlot(slot) || replacements.get(slot) === pluginId)
            .map(({ slot, descriptor }) => {
                const prefix = '/plugin-assets/' + pluginId + '/';
                return {
                    pluginId, slot, tag: descriptor.tag, entry: prefix + descriptor.entry,
                    ...(descriptor.style ? { style: prefix + descriptor.style } : {}),
                };
            }));
    }

    /** @param {string} pluginId @param {string} filename @returns {Promise<string|undefined>} */
    async function asset(pluginId, filename) {
        const scope = scopes.get(pluginId);
        if (!scope?.active || !scope.root || ![...scope.ui.values()].some(({ descriptor }) =>
            descriptor.entry === filename || descriptor.style === filename)) return undefined;
        try {
            const path = await verifiedPluginFile(scope.root, filename);
            return scope.active ? path : undefined;
        } catch (error) {
            if (scope.active && error?.code !== 'ENOENT') diagnose(log, 'asset', 'ASSET_FAILED', pluginId, error);
            return undefined;
        }
    }

    /**
     * @param {string} pluginId @param {string} resource @param {string} method
     * @param {PluginRequest} request @returns {Promise<RouteResult>}
     */
    async function dispatchRoute(pluginId, resource, method, request) {
        const scope = scopes.get(pluginId);
        const handler = scope?.active && scope.routes.get(method + ':' + resource);
        if (!scope || !handler) return { found: false };
        try {
            const out = await bounded(signal => handler({ ...request, signal }), hookSignals(scope, request.signal), routeTimeoutMs);
            return scope.active ? createRouteResult(out, maxRouteBytes) : { found: false };
        } catch (error) {
            if (request.signal.aborted) throw appError('STREAM_ABORTED');
            if (!scope.active) return { found: false };
            if (error instanceof AppError && error.status >= 400 && error.status < 500) throw error;
            diagnose(log, 'route', 'HANDLER_FAILED', pluginId, error);
            throw appError('INTERNAL_ERROR');
        }
    }

    return { register, unregister, dispose, inject, preparePrompt, setDefaultAgent, isActive, collectContext, emit, getDefaultUi, getSlots, asset, dispatchRoute };
}

/** @param {Scope} scope @param {OverrideSlot} slot */
function claims(scope, slot) {
    if (!isDefaultUiSlot(slot)) return scope.services[slot] !== undefined;
    return scope.manifest.hides?.includes(slot) || (scope.root && scope.manifest.overrides?.includes(slot));
}
