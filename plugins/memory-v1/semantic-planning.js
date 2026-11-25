import { isObject } from '../../src/validate.js';
import { buildGroups } from './retrieval.js';
import { estimateTokens } from './tokens.js';

const deadlineMs = 4500;
const maxCandidates = 24;
const maxCandidateTokens = 2500;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const ambiguousCue = /算了|也许|大概|可能|不确定|？|\?|\b(?:maybe|perhaps|not sure|never mind)\b/iu;
const directChangeCue = /^(?:(?:我(?:明确)?(?:要)?取消|更正|纠正)\s*[:：，,]?\s*\S+|(?:i (?:am cancelling|cancel)|correction:)\s*\S+)/iu;
const historyCue = /历史|以前|过去|当时|时间线|分支|往事|\b(?:history|past|branch|timeline|earlier)\b/iu;
const reasoningCue = /来龙去脉|原因|因果|矛盾|冲突|梳理|比较|\b(?:cause|conflict|contradict(?:ion|ory)?|trace|compare)\b/iu;

/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {Readonly<{id:string,eventType:string,quote:string,occurredAt:number}>} Candidate */
/** @typedef {Readonly<{decisions:readonly Readonly<import('./retrieval.js').Decision>[]}>} PlanMetadata */
/** @typedef {(input:Readonly<{message:string,candidates:readonly Candidate[],signal:AbortSignal}>)=>unknown|Promise<unknown>} SemanticPlanner */

/** Routes work, never infers which fact is true or which change is authorized.
 * @param {{kind:'recall'|'extract',depth?:'quick'|'deep',requiresImmediate?:boolean,message?:string,targetCount?:number}} work
 * @returns {'quick'|'sync'|'background'|'deep'}
 */
export function routeSemanticWork({ kind, depth, requiresImmediate, message = '', targetCount }) {
    if (kind === 'recall') return depth ?? (historyCue.test(message) && reasoningCue.test(message) ? 'deep' : 'quick');
    return targetCount === 1 && !ambiguousCue.test(message) && (requiresImmediate || directChangeCue.test(message.trim()))
        ? 'sync' : 'background';
}

/** Semantic output only proposes which questions and records matter. It cannot prove any answer.
 * The caller supplies evidence already filtered by subject, branch and time.
 * @param {{message:string,visible:readonly Experience[],depth?:'quick'|'deep',signal?:AbortSignal}} input
 * @param {SemanticPlanner} [semanticPlanner]
 * @returns {Promise<{source:'model'|'fallback',mode:'quick'|'deep',metadata?:PlanMetadata}>}
 */
export async function planSemantics({ message, visible, depth, signal }, semanticPlanner) {
    signal?.throwIfAborted();
    /** @type {'quick'|'deep'} */
    const mode = routeSemanticWork({ kind: 'recall', depth, message }) === 'deep' ? 'deep' : 'quick';
    /** @type {{source:'fallback',mode:'quick'|'deep'}} */
    const fallback = { source: 'fallback', mode };
    if (mode === 'quick' || !semanticPlanner) return fallback;
    const candidates = plannerCandidates(message, visible);
    if (!candidates.length) return fallback;
    const timer = AbortSignal.timeout(deadlineMs);
    const scoped = signal ? AbortSignal.any([signal, timer]) : timer;
    /** @type {() => void} */
    let stop = () => {};
    try {
        const abandoned = new Promise((_, reject) => {
            const listener = () => reject(scoped.reason);
            scoped.addEventListener('abort', listener, { once: true });
            stop = () => scoped.removeEventListener('abort', listener);
        });
        const result = await Promise.race([abandoned, Promise.resolve().then(() => {
            scoped.throwIfAborted();
            return semanticPlanner(Object.freeze({ message, candidates, signal: scoped }));
        })]);
        scoped.throwIfAborted();
        const metadata = normalizeSemanticPlan(result, candidates);
        return metadata ? { source: 'model', mode, metadata } : fallback;
    } catch (error) {
        signal?.throwIfAborted();
        if (process.env.WRITE_DEBUG === '1') {
            const name = safeErrorName(error);
            if (name !== 'AbortError') console.warn(`[memory-v1] phase=semantic-planning fallback error=${name}`);
        }
        return fallback;
    } finally {
        stop();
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

/** Bound model-call input separately from the final MSC prompt. Unresolved dependency groups are not candidates.
 * @param {string} message @param {readonly Experience[]} visible @returns {readonly Candidate[]}
 */
export function plannerCandidates(message, visible) {
    const terms = [...new Set(message.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,96}/gu) ?? [])].slice(0, 12);
    const rows = buildGroups(visible).filter(group => group.complete).flatMap(group => group.records)
        .filter(record => record.quote).map(record => {
            const quote = record.quote.slice(0, 400);
            const folded = quote.normalize('NFKC').toLowerCase();
            return { score: terms.filter(term => folded.includes(term)).length,
                row: Object.freeze({ id: record.id, eventType: record.eventType, quote, occurredAt: record.occurredAt }) };
        }).sort((a, b) => b.score - a.score || b.row.occurredAt - a.row.occurredAt || a.row.id.localeCompare(b.row.id));
    /** @type {Candidate[]} */
    const result = [];
    let remaining = maxCandidateTokens;
    for (const { row } of rows) {
        const cost = estimateTokens(JSON.stringify(row)) + 1;
        if (cost > remaining) continue;
        remaining -= cost;
        result.push(row);
        if (result.length === maxCandidates) break;
    }
    return Object.freeze(result);
}

/** @param {unknown} value @param {readonly Candidate[]} candidates @returns {PlanMetadata|undefined} */
export function normalizeSemanticPlan(value, candidates) {
    if (!isObject(value) || Object.keys(value).some(key => key !== 'decisions')
        || !Array.isArray(value.decisions) || !value.decisions.length || value.decisions.length > 12) return;
    const allowed = new Set(candidates.map(candidate => candidate.id));
    const seen = new Set();
    /** @type {Readonly<import('./retrieval.js').Decision>[]} */
    const decisions = [];
    for (const decision of value.decisions) {
        if (!isObject(decision) || Object.keys(decision).some(key => !['id', 'label', 'kind', 'experienceId', 'requireRaw'].includes(key))) return;
        const { id, label, kind, experienceId, requireRaw } = decision;
        if (typeof id !== 'string' || !idPattern.test(id) || id.trim() !== id || seen.has(id)
            || typeof label !== 'string' || !label.trim() || label.length > 160 || typeof requireRaw !== 'boolean'
            || (kind !== 'status' && kind !== 'fact' && kind !== 'general')
            || (experienceId !== undefined && (typeof experienceId !== 'string' || !allowed.has(experienceId)))) return;
        seen.add(id);
        decisions.push(Object.freeze({ id, label, kind, terms: [], requireRaw,
            ...(typeof experienceId === 'string' ? { experienceId } : {}) }));
    }
    return Object.freeze({ decisions: Object.freeze(decisions) });
}
