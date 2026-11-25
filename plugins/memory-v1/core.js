// Both entry points use the same collection transaction, never a private in-memory ledger.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { appError } from '../../src/errors.js';
import { isObject, isProviderId, isUuid } from '../../src/validate.js';
import { readMemoryConfig } from './config.js';
import { extractTurn } from './extract.js';
import { editBatch } from './mutations.js';
import { prepareHistoryFallback, preparePrompt } from './prompt.js';
import { verifyProposals } from './proposal.js';
import { planRetention } from './retention.js';
import { buildGroups, visibleExperiences } from './retrieval.js';
import { planSemantics, routeSemanticWork } from './semantic-planning.js';
import { activeExperiences, createMemoryStore, dependsOn, messageIndexOf } from './store.js';
import { branchFor, resolveTurn, turnBatch } from './turn.js';
import { captureVersions } from './versions.js';

/** @typedef {import('../../src/kernel.js').PromptBuilderInput} Turn */
/** @typedef {import('../../src/kernel.js').AfterTurnEvent} Completed */
/** @typedef {import('./store.js').MemoryState} MemoryState */
/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {{characterId:string,threadId:string,provider:string}} Scope */
/** @typedef {{message:string, visible:readonly Experience[], signal:AbortSignal}} ExtractionInput */
/** @typedef {(input:ExtractionInput)=>Promise<unknown>} SemanticExtractor */
/** @typedef {Parameters<typeof planSemantics>[1]} SemanticPlanner */

/** @param {{dataDir?:string,collection?:import('../../src/plugin-collection.js').CollectionStore,store?:import('./store.js').MemoryStore,config?:Readonly<Record<string,unknown>>,semanticPlanner?:SemanticPlanner,semanticExtractor?:SemanticExtractor}} dependencies */
export function createMemoryCore({ dataDir, collection, store: externalStore, config, semanticPlanner, semanticExtractor }) {
    if (!externalStore && !collection && !dataDir) throw new TypeError('Memory Core requires a collection or data directory');
    const store = externalStore ?? (dataDir ? createMemoryStore({ dataDir }) : createMemoryStore(collection));

    /** @param {Turn} turn @param {boolean} [writing] */
    async function prepare(turn, writing = true) {
        const [state, saved] = await Promise.all([store.read(turn.signal), store.readConfig()]);
        const settings = readMemoryConfig(saved, config);
        const branchId = checkedScope(turn);
        const syncedRevision = state.branchRevisions?.[branchId];
        const desynced = Boolean(!turn.regenerate && turn.previousRevisionId && syncedRevision && turn.previousRevisionId !== syncedRevision);
        if (desynced) {
            if (process.env.WRITE_DEBUG === '1') {
                console.warn(`[memory-v1] phase=prepare branch=${branchId} desynced expected=${syncedRevision} actual=${turn.previousRevisionId}`);
            }
            const scene = resolveTurn(state, turn, activeExperiences(state));
            const extract = semanticExtractor ?? (turn.analyze && modelExtractor(turn.analyze));
            const lane = routeSemanticWork({ kind: 'extract', message: turn.message, targetCount: 0 });
            const result = prepareHistoryFallback(turn, settings, 1);
            return { ...result, turn, scene, settings, extract, lane, synchronous: undefined, semantics: /** @type {const} */ ('fallback'),
                evidenceVersion: state.evidenceVersion, evidence: [], desynced: true };
        }
        const active = activeExperiences(state);
        const rows = turn.regenerate ? beforePosition(active, branchId, turn.position) : active;
        const scene = resolveTurn(state, turn, rows);
        const cat = visibleExperiences(rows, scene.branches, { branchId, time: scene.time, subject: 'cat' });
        const user = visibleExperiences(rows, scene.branches, { branchId, time: scene.time, subject: 'user' });
        const eligible = user.filter(row => ['commitment', 'fact', 'correction'].includes(row.eventType));
        const named = eligible.filter(row => row.tags?.some(tag => tag.startsWith('commitment-topic:')
            && turn.message.toLowerCase().includes(tag.slice('commitment-topic:'.length))));
        const selection = named.length ? named : eligible;
        const extract = semanticExtractor ?? (turn.analyze && modelExtractor(turn.analyze));
        const lane = routeSemanticWork({ kind: 'extract', message: turn.message, targetCount: selection.length });
        const source = 'desktop';
        const anchorId = turn.revisionId + ':user';
        const proposalContext = { source, branchId, subject: /** @type {const} */ ('user'), anchorId, branch: scene.branch };
        let synchronous;
        /** @type {import('./retrieval.js').Decision[]} */
        const immediate = [];
        let visible = cat;
        if (writing && !scene.historical && !turn.regenerate && extract && lane === 'sync') {
            synchronous = await runExtractor(extract, { message: turn.message, visible: selection, signal: turn.signal });
            if (synchronous) {
                const check = verifyProposals(synchronous, state, { ...proposalContext, anchor: {
                    text: turn.message, time: scene.time, realTime: new Date().toISOString(), position: turn.position,
                } });
                if (check.accepted && !check.replay) {
                    // Reflect only rows whose POV permits use in the character's reply; nothing is persisted here.
                    visible = visibleExperiences([...rows, ...check.experiences], scene.branches, { branchId, time: scene.time, subject: 'cat' });
                    for (const id of check.ids.filter(id => visible.some(row => row.id === id))) {
                        immediate.push({ id: 'current-change-' + immediate.length, label: '本轮已核验变更', kind: 'general', terms: [], experienceId: id, requireRaw: true });
                    }
                } else synchronous = [];
            }
        }
        const depth = isObject(turn.options) && ['quick', 'deep'].includes(String(turn.options.depth))
            ? /** @type {'quick'|'deep'} */ (turn.options.depth) : scene.historical ? 'deep' : undefined;
        const planner = semanticPlanner ?? (turn.analyze && modelPlanner(turn.analyze));
        const semantics = await planSemantics({ message: turn.message, visible, depth, signal: turn.signal }, planner);
        const retention = planRetention(visible, scene.historical ? {} : state.retention.activation, settings.retention,
            { wallClock: Date.now(), storyTurn: scene.time });
        const metadata = immediate.length ? { decisions: [...immediate, ...(semantics.metadata?.decisions ?? [])].slice(0, 12) } : semantics.metadata;
        const result = preparePrompt(turn, visible, state.card, settings, 1, metadata, retention, scopedEmotion(state, visible));
        const picked = new Set(result.choice.selectedIds);
        const evidence = writing ? [] : buildGroups(visible).filter(group => picked.has('full:' + group.id) || picked.has('summary:' + group.id))
            .flatMap(group => group.records.map(({ id, eventType, occurredAt }) => ({ id, eventType, occurredAt }))).slice(0, 64);
        return { ...result, turn, scene, settings, extract, lane, synchronous, semantics: semantics.source, evidenceVersion: state.evidenceVersion, evidence, desynced: false };
    }

    /** @param {Awaited<ReturnType<typeof prepare>>|undefined} prepared @param {Completed} event */
    async function commitTurn(prepared, event) {
        if (prepared?.scene.historical || (!prepared && (!event.regenerate || !event.provider))) return;
        const provider = prepared?.turn.provider ?? event.provider;
        const branchId = branchFor(event.characterId, provider, event.threadId);
        return retry(async () => {
            const state = await store.read();
            if (state.experiences.some(row => row.id === event.revisionId + ':user')) return state;
            if (!prepared && !state.branches.some(branch => branch.branchId === branchId)) return;
            const active = activeExperiences(state);
            const rows = event.regenerate ? beforePosition(active, branchId, event.position) : active;
            // An MCP commit can move the branch head while the desktop generates a reply.
            const scene = resolveTurn(state, { ...prepared?.turn, characterId: event.characterId, threadId: event.threadId, provider }, rows);
            const visible = prepared?.desynced ? [] : visibleExperiences(rows, scene.branches, { branchId, time: scene.time, subject: 'cat' });
            const batch = turnBatch(state, scene, visible, { revisionId: event.revisionId, message: event.userText, position: event.position },
                event.assistantReply, event.timestamp);
            const invalidate = prepared?.desynced
                ? { branchId, fromIndex: 0 }
                : event.regenerate ? { branchId, fromIndex: event.position } : undefined;
            const saved = await store.applyCommitted({ ...batch, source: 'desktop', expectedEvidenceVersion: state.evidenceVersion,
                branchRevision: { branchId, revisionId: event.revisionId },
                ...(prepared?.synchronous?.length && { verified: { proposals: prepared.synchronous, context: {
                    source: 'desktop', branchId, subject: 'user', anchorId: event.revisionId + ':user',
                } } }),
                ...(invalidate ? { invalidate } : {}) });
            if (!saved) throw appError('CHARACTER_BUSY');
            return saved;
        });
    }

    /** @param {Awaited<ReturnType<typeof prepare>>} prepared @param {Completed} event @param {AbortSignal} signal */
    async function background(prepared, event, signal) {
        const committed = await store.read(signal);
        const active = activeExperiences(committed);
        const user = active.find(row => row.id === event.revisionId + ':user');
        const cat = active.find(row => row.id === event.revisionId + ':cat');
        if (!user || !cat) return;
        const branchId = user.branchId;
        /** @param {import('./evidence.js').Subject} subject */
        const pov = subject => visibleExperiences(active, committed.branches, { branchId, time: user.occurredAt, subject });
        const visible = pov('user');
        const fallback = extractTurn({ user, cat, visible: [...new Map([...visible, ...pov('cat')].map(row => [row.id, row])).values()] });
        const selected = prepared.synchronous !== undefined ? [] : prepared.extract && await runExtractor(prepared.extract,
            { message: user.quote, visible, signal });
        if (selected) {
            if (selected.length) await retry(() => store.propose(selected, {
                source: 'desktop', branchId, subject: 'user', anchorId: user.id, expectedEvidenceVersion: committed.evidenceVersion,
            }, signal), signal);
        }
        // The character response is not a user instruction. Only literal, self-attributed dialogue
        // enters its fallback path; the user planner cannot authorize a character-owned change.
        for (const [subject, anchor] of /** @type {const} */ ([['user', user], ['cat', cat]])) {
            if (subject === 'user' && selected) continue;
            const proposals = fallback.status.filter(row => row.sourceId === anchor.id).slice(0, 8).map(row => ({
                action: row.targetStatus === 'active' ? 'commitment' : row.targetStatus === 'cancelled' ? 'cancel' : 'fulfill',
                targetId: row.changesStateOf, evidenceQuote: row.quote, ambiguous: false, reason: 'literal-fallback', topic: literalTopic(row),
            }));
            if (proposals.length) await retry(() => store.propose(proposals, { source: 'desktop', branchId, subject, anchorId: anchor.id }, signal), signal);
        }
        const scope = { branches: [branchId], experiences: [user.id, cat.id, ...fallback.reinforced] };
        return retry(async () => {
            const latest = await store.read(signal);
            if (latest.invalidated.includes(user.id) || latest.invalidated.includes(cat.id)) return;
            const saved = await store.applyCommitted({ source: 'desktop', expected: captureVersions(latest.versions, scope),
                taskId: event.revisionId + ':maintenance', emotions: fallback.emotions, emotionConfig: prepared.settings.emotions,
                retention: { branchId, options: prepared.settings.retention, now: { wallClock: Date.parse(event.timestamp), storyTurn: user.occurredAt },
                    reinforced: [user.id, ...fallback.reinforced] },
            }, signal);
            if (!saved) return;
            const before = branchTone(latest, branchId);
            const after = branchTone(saved, branchId);
            if (before !== after) return { before, after };
        }, signal);
    }

    /** @param {Readonly<import('../../src/kernel.js').ThreadMutationEvent>} event */
    async function mutate(event) {
        const { kind, characterId, threadId, provider, index, message, revisionId, timestamp } = event;
        if (kind === 'delete-character' || kind === 'delete-thread') {
            return retry(() => store.hideBranches(id => id.startsWith(characterId + ':')
                && (kind === 'delete-character' || id.endsWith(':' + threadId))));
        }
        if (!provider || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) return;
        const branchId = branchFor(characterId, provider, threadId);
        const invalidate = kind === 'truncate' ? { branchId, fromIndex: index } : { branchId, index };
        const branchRevision = revisionId ? { branchId, revisionId } : undefined;
        if (kind === 'truncate' || !message || !revisionId || !timestamp) {
            return retry(() => store.applyCommitted({ invalidate, ...(branchRevision ? { branchRevision } : {}) }));
        }
        return retry(async () => {
            const state = await store.read();
            const branch = state.branches.find(candidate => candidate.branchId === branchId);
            const affected = activeExperiences(state).find(row => row.branchId === branchId && messageIndexOf(row) === index
                && row.eventType === (message.role === 'user' ? 'user-utterance' : 'assistant-utterance'));
            if (!branch || !affected) return store.applyCommitted({ invalidate, ...(branchRevision ? { branchRevision } : {}) });
            const batch = editBatch(state, event, affected, branch);
            if (!batch) return branchRevision ? store.applyCommitted({ branchRevision }) : undefined;
            const saved = await store.applyCommitted({ ...batch, ...(branchRevision ? { branchRevision } : {}), expectedEvidenceVersion: state.evidenceVersion });
            if (!saved) throw appError('CHARACTER_BUSY');
            return saved;
        });
    }

    return Object.freeze({ prepare, commitTurn, background, mutate,
        close() { if (!externalStore) store.close?.(); },
        /** @param {Scope} scope */
        reset: scope => {
            const branchId = checkedScope(scope);
            return retry(() => store.applyCommitted({ invalidate: { branchId, fromIndex: 0 }, branchRevision: { branchId } }));
        },
        /** @param {Scope & {character:Turn['character'],query:string,depth?:'quick'|'deep',viewpoint?:number}} input @param {AbortSignal} [signal] */
        async recall(input, signal = new AbortController().signal) {
            const { query, depth, viewpoint, character } = input;
            if (typeof query !== 'string' || !query.trim() || query.length > 8_000) throw appError('INVALID_INPUT');
            const result = await prepare({ ...input, character, message: query, sessionId: null, revisionId: randomUUID(),
                position: 0, regenerate: false, model: 'headless', signal, options: { depth, viewpoint }, history: [], contributions: [] }, false);
            return { messages: result.prompt.messages, estimatedTokens: result.estimated, outputTokens: result.prompt.outputTokens,
                structurallySufficient: result.choice.sufficient, semanticSource: result.semantics,
                evidenceVersion: result.evidenceVersion, evidence: result.evidence };
        },
        /** @param {Scope & {source:string, requestId:string, anchorText:string, expectedEvidenceVersion?:number, proposals:unknown}} input @param {AbortSignal} [signal] */
        async propose(input, signal) {
            const branchId = checkedScope(input);
            if (!isUuid(input.requestId) || !/^mcp:[a-z0-9-]{1,48}$/.test(input.source)
                || typeof input.anchorText !== 'string' || !input.anchorText.trim() || input.anchorText.length > 8_000) throw appError('INVALID_INPUT');
            return retry(async () => {
                const state = await store.read(signal);
                const anchorId = 'mcp:' + input.requestId.toLowerCase();
                const scene = resolveTurn(state, { ...input, options: undefined });
                const anchor = { text: input.anchorText, time: scene.time, realTime: new Date().toISOString() };
                const result = await store.propose(input.proposals, { source: input.source, branchId, subject: 'user', anchorId, anchor,
                    branch: scene.branch, expectedEvidenceVersion: input.expectedEvidenceVersion ?? state.evidenceVersion }, signal);
                if (result.accepted === false) {
                    if (result.reason === 'stale' && input.expectedEvidenceVersion === undefined) throw appError('CHARACTER_BUSY');
                    return result;
                }
                const { state: _state, ...publicResult } = result;
                return publicResult;
            }, signal);
        },
    });
}

/** @param {Scope} scope */
function checkedScope({ characterId, provider, threadId }) {
    if (!isUuid(characterId) || !isUuid(threadId) || !isProviderId(provider)) throw appError('INVALID_INPUT');
    return branchFor(characterId.toLowerCase(), provider, threadId.toLowerCase());
}

/** @template T @param {()=>Promise<T>} operation @param {AbortSignal} [signal] @returns {Promise<T>} */
async function retry(operation, signal) {
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try { return await operation(); }
        catch (error) {
            if (error?.code !== 'CHARACTER_BUSY' || attempt === 6) throw error;
            await delay(5 * 2 ** attempt, undefined, { signal });
        }
    }
}

/** @param {readonly Experience[]} active @param {string} branchId @param {number} position */
function beforePosition(active, branchId, position) {
    const hidden = new Set(active.filter(row => row.branchId === branchId && (messageIndexOf(row) ?? -1) >= position).map(row => row.id));
    for (const row of active) if (dependsOn(row, hidden)) hidden.add(row.id);
    return active.filter(row => !hidden.has(row.id));
}

/** @param {import('../../src/agents/adapter.js').AnalyzeSemantics} analyze @returns {SemanticPlanner} */
function modelPlanner(analyze) {
    return ({ message, candidates, signal }) => analyze('规划历史回忆中真正待判断的问题。输出 {"decisions":[{"id":"q1","label":"待判断问题","kind":"status|fact|general","experienceId":"候选ID（无证据可省略）","requireRaw":true}]}。证据冲突、否定、因果或字句有歧义必须保留原文；不得创造候选 ID。', { message, candidates }, signal);
}

/** @param {import('../../src/agents/adapter.js').AnalyzeSemantics} analyze @returns {SemanticExtractor} */
function modelExtractor(analyze) {
    return ({ message, visible, signal }) => analyze('仅为本轮用户字句提议记忆变更。输出 {"proposals":[{"action":"record|commitment|cancel|fulfill|correct|link","targetId":null,"evidenceQuote":"原话中连续的原文","ambiguous":false,"reason":"简述理由"}]}。只用给定候选 ID；不猜测取消对象，不替角色撤销承诺；无法判断应标记 ambiguous，不值得记忆则返回空数组。',
    { message, candidates: visible.slice(-16).map(({ id, quote, eventType }) => ({ id, quote: quote?.slice(0, 800), eventType })) }, signal);
}

/** @param {SemanticExtractor} extractor @param {ExtractionInput} input */
async function runExtractor(extractor, input) {
    const deadline = AbortSignal.timeout(3_600);
    const signal = AbortSignal.any([input.signal, deadline]);
    try {
        const result = await new Promise((resolve, reject) => {
            const cancel = () => { signal.removeEventListener('abort', cancel); reject(signal.reason); };
            signal.addEventListener('abort', cancel, { once: true });
            Promise.resolve().then(() => extractor({ ...input, signal })).then(resolve, reject)
                .finally(() => signal.removeEventListener('abort', cancel));
            if (signal.aborted) cancel();
        });
        return isObject(result) && Object.keys(result).every(key => key === 'proposals')
            && Array.isArray(result.proposals) && result.proposals.length <= 8 ? result.proposals : undefined;
    } catch (error) {
        input.signal.throwIfAborted();
        if (process.env.WRITE_DEBUG === '1') {
            const name = safeErrorName(error);
            if (name !== 'AbortError') console.warn(`[memory-v1] phase=extract fallback error=${name}`);
        }
        return undefined; // Explicit no-model/malformed/timeout fallback, never a semantic decision.
    }
}

/** @param {unknown} error @returns {string} */
function safeErrorName(error) {
    try {
        const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined;
        return typeof name === 'string' && name.trim() ? name.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 64) : 'UnknownError';
    } catch {
        return 'UnknownError';
    }
}

/** @param {Experience} row */
function literalTopic(row) {
    const topic = row.tags?.find(tag => tag.startsWith('commitment-topic:'))?.slice('commitment-topic:'.length);
    const start = topic && row.quote?.toLowerCase().indexOf(topic);
    return typeof start === 'number' && start >= 0 ? row.quote.slice(start, start + topic.length) : undefined;
}

/** @param {MemoryState} state @param {readonly Experience[]} visible */
function scopedEmotion(state, visible) {
    const times = new Map(visible.filter(row => row.eventType === 'assistant-utterance').map(row => [row.id, row.occurredAt]));
    const candidates = Object.values(state.emotions.cat).flat().flatMap(emotion => {
        const source = emotion.id.split(':emotion:')[0];
        return times.has(source) ? [{ ...emotion, time: times.get(source) }] : [];
    });
    return candidates.sort((a, b) => b.time - a.time || b.intensity * b.confidence - a.intensity * a.confidence)[0]?.category;
}

/** @param {MemoryState} state @param {string} branchId @returns {import('../../src/plugin-observations.js').Tone|null} */
function branchTone(state, branchId) {
    const rows = visibleExperiences(activeExperiences(state), state.branches, { branchId, time: Number.MAX_SAFE_INTEGER, subject: 'cat' });
    const category = scopedEmotion(state, rows);
    const publicTone = /** @type {const} */ ({ 愉快: 'cheerful', 亲近感: 'affectionate', 好奇: 'curious', 受惊: 'startled', 委屈: 'hurt', 烦躁: 'irritated' });
    return category && Object.hasOwn(publicTone, category) ? publicTone[category] : null;
}
