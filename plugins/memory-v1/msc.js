const maxItems = 128;
const maxDecisions = 32;
const maxAlternatives = 512;
const maxWork = 300_000;

/** @typedef {{id:string,cost:number,correctionGain?:number}} EvidenceItem */
/** @typedef {{id:string,alternatives:string[][]}} Decision */
/** @typedef {{mask:bigint,indexes:number[]}} Alternative */
/** @typedef {{id:string,alternatives:Alternative[]}} ParsedDecision */
/** @typedef {{mask:bigint,cost:number,gain:number}} Selection */
/** @typedef {{selectedIds:string[],uncovered:string[],cost:number,sufficient:boolean,exact:boolean}} MSCResult */

/** Finds an exact optimum only among the supplied complete evidence alternatives.
 * @param {{items:EvidenceItem[],decisions:Decision[],budget:number}} input @returns {MSCResult}
 */
export function solveMSC({ items, decisions, budget }) {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new TypeError('Invalid memory token budget');
    if (items.length > maxItems || decisions.length > maxDecisions
        || decisions.reduce((sum, decision) => sum + decision.alternatives.length, 0) > maxAlternatives
        || decisions.some(decision => decision.alternatives.some(alternative => alternative.length > maxItems))) {
        return { selectedIds: [], uncovered: decisions.map(({ id }) => id), cost: 0, sufficient: false, exact: false };
    }
    /** @type {Map<string, number>} */
    const indexById = new Map();
    const candidates = items.map(({ id, cost, correctionGain: gain = 0 }, index) => {
        if (typeof id !== 'string' || !id || indexById.has(id) || !Number.isSafeInteger(cost) || cost < 0
            || !Number.isFinite(gain) || gain < 0) throw new TypeError('Invalid memory evidence item');
        indexById.set(id, index);
        return { id, cost, gain, mask: 1n << BigInt(index) };
    });
    if (!Number.isFinite(candidates.reduce((sum, item) => sum + item.gain, 0))) throw new TypeError('Invalid memory correction gain');
    const decisionIds = new Set();
    const parsed = decisions.map(({ id, alternatives }) => {
        if (typeof id !== 'string' || !id || decisionIds.has(id)) throw new TypeError('Invalid memory decision');
        decisionIds.add(id);
        /** @type {Map<bigint, number[]>} */
        const unique = new Map();
        for (const alternative of alternatives) {
            const indexes = [...new Set(alternative)].map(item => {
                const index = indexById.get(item);
                if (index === undefined) throw new TypeError('Unknown memory evidence item');
                return index;
            }).sort((a, b) => a - b);
            unique.set(indexes.reduce((mask, index) => mask | candidates[index].mask, 0n), indexes);
        }
        return { id, alternatives: [...unique].map(([mask, indexes]) => ({ mask, indexes })) };
    });
    // Positive-gain free items can only improve a selection, even on an exact tie.
    const empty = candidates.reduce((state, item) => item.cost === 0 && item.gain > 0
        ? { mask: state.mask | item.mask, cost: 0, gain: state.gain + item.gain } : state,
    /** @type {Selection} */ ({ mask: 0n, cost: 0, gain: 0 }));
    const visited = new Set();
    let work = 0;
    let exhausted = false;
    /** @type {Selection|undefined} */
    let best;

    /** @param {Selection} state @param {Alternative} alternative @returns {Selection} */
    function include(state, alternative) {
        let { cost, gain } = state;
        for (const index of alternative.indexes) {
            const item = candidates[index];
            if (state.mask & item.mask) continue;
            cost += item.cost;
            gain += item.gain;
        }
        return { mask: state.mask | alternative.mask, cost, gain };
    }

    /** @param {Selection} state */
    function search(state) {
        if (exhausted || visited.has(state.mask) || state.cost > (best?.cost ?? budget)) return;
        visited.add(state.mask);
        const limit = best?.cost ?? budget;
        let lowerBound = state.cost;
        /** @type {Selection[]|undefined} */
        let branch;
        for (const decision of parsed) {
            /** @type {Selection[]} */
            const options = [];
            let minimum = Infinity;
            let satisfied = false;
            for (const alternative of decision.alternatives) {
                if (++work > maxWork) { exhausted = true; return; }
                if ((state.mask & alternative.mask) === alternative.mask) { satisfied = true; break; }
                work += alternative.indexes.length;
                if (work > maxWork) { exhausted = true; return; }
                const option = include(state, alternative);
                if (option.cost <= limit) options.push(option);
                minimum = Math.min(minimum, option.cost);
            }
            if (satisfied) continue;
            // max_d min_P C(P \ S), not a sum: different decisions can reuse an item.
            lowerBound = Math.max(lowerBound, minimum);
            if (lowerBound > limit) return;
            if (!branch || options.length < branch.length) branch = options;
        }
        if (!branch) {
            if (!best || compare(state, best) < 0) best = state;
            return;
        }
        for (const option of branch.sort(compare)) search(option);
    }

    search(empty);
    // A budget failure has no sufficient answer. Retain complete affordable
    // witnesses only, never truncate the evidence in an alternative.
    const selection = best ?? parsed.reduce((state, decision) => {
        if (covered(decision, state)) return state;
        const options = decision.alternatives.map(alternative => include(state, alternative));
        return options.sort(compare).find(option => option.cost <= budget) ?? state;
    }, empty);
    return {
        selectedIds: candidates.filter(item => selection.mask & item.mask).map(item => item.id),
        uncovered: parsed.filter(decision => !covered(decision, selection)).map(decision => decision.id),
        cost: selection.cost,
        sufficient: !!best && !exhausted,
        exact: !exhausted,
    };
}

/** @param {ParsedDecision} decision @param {Selection} state */
function covered(decision, state) {
    return decision.alternatives.some(({ mask }) => (state.mask & mask) === mask);
}

/** @param {Selection} left @param {Selection} right */
function compare(left, right) {
    return left.cost - right.cost || right.gain - left.gain || (left.mask < right.mask ? -1 : left.mask > right.mask ? 1 : 0);
}
