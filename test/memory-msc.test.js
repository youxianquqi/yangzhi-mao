import assert from 'node:assert/strict';
import { test } from 'node:test';
import { solveMSC } from '../plugins/memory-v1/msc.js';
import { estimateTokens, reservedOutputTokens, tokenBudget, tokenKey, updateTokenFactor } from '../plugins/memory-v1/tokens.js';

test('shared evidence is charged once and remains reachable by the lower bound', () => {
    const result = solveMSC({
        items: [{ id: 'first-only', cost: 3 }, { id: 'second-only', cost: 3 }, { id: 'shared', cost: 5 }],
        decisions: [
            { id: 'first', alternatives: [['first-only'], ['shared']] },
            { id: 'second', alternatives: [['second-only'], ['shared']] },
        ],
        budget: 5,
    });
    assert.deepEqual(result, { selectedIds: ['shared'], uncovered: [], cost: 5, sufficient: true, exact: true });
});

test('equal-cost complete evidence prefers the greater correction gain, not an unsupported old statement', () => {
    const result = solveMSC({
        items: [
            { id: 'cancelled-summary', cost: 5, correctionGain: 1 },
            { id: 'old-promise', cost: 2 }, { id: 'cancellation', cost: 3, correctionGain: 1.5 },
        ],
        decisions: [{ id: 'promise-status', alternatives: [['cancelled-summary'], ['old-promise', 'cancellation']] }],
        budget: 5,
    });
    assert.deepEqual(result, { selectedIds: ['old-promise', 'cancellation'], uncovered: [], cost: 5, sufficient: true, exact: true });
});

test('unaffordable or unknown decisions are named; partial context uses only complete witnesses', () => {
    const result = solveMSC({
        items: [{ id: 'old-promise', cost: 2 }, { id: 'cancellation', cost: 3 }, { id: 'food', cost: 3 }],
        decisions: [
            { id: 'promise-status', alternatives: [['old-promise', 'cancellation']] },
            { id: 'food', alternatives: [['food']] },
            { id: 'unrecorded-address', alternatives: [] },
        ],
        budget: 4,
    });
    assert.deepEqual(result, {
        selectedIds: ['food'], uncovered: ['promise-status', 'unrecorded-address'], cost: 3, sufficient: false, exact: true,
    });
});

test('combinatorial cutoff does not claim exactness or sufficiency', () => {
    const decisions = Array.from({ length: 18 }, (_, index) => ({ id: String(index), alternatives: [[`a${index}`], [`b${index}`]] }));
    const items = decisions.flatMap(decision => decision.alternatives.flat().map(id => ({ id, cost: 1 })));
    const result = solveMSC({ items, decisions, budget: 18 });
    assert.equal(result.exact, false);
    assert.equal(result.sufficient, false);
    assert.ok(result.cost <= 18);
});

test('token budgeting keeps output and the 8% safety allowance separate from calibration', () => {
    assert.equal(estimateTokens('abcd efgh猫かな한😀!'), 10);
    assert.equal(estimateTokens(''), 0);
    assert.equal(reservedOutputTokens({ contextTokens: 1000 }), 250);
    assert.equal(tokenBudget({ contextTokens: 1000 }), 670);
    assert.equal(tokenBudget({ contextTokens: 1000, outputTokens: 100 }, 2), 410);
    assert.equal(tokenBudget({ contextTokens: 1000, outputTokens: 930 }), 0);
});

test('EMA observations only affect their exact provider/model identity and ignore missing usage', () => {
    const key1 = tokenKey('a:b', 'c');
    const key2 = tokenKey('a', 'b:c');
    const key3 = tokenKey('a:b', 'new');
    const factors = new Map([[key1, updateTokenFactor(undefined, 200, 400, { alpha: 0.25 })]]);
    assert.notEqual(key1, key2);
    assert.equal(factors.get(key1), 1.25);
    assert.equal(factors.get(key2), undefined);
    assert.equal(factors.get(key3), undefined);
    assert.equal(updateTokenFactor(1.25, 200, undefined), 1.25);
    assert.equal(updateTokenFactor(1, 100, 5000, { alpha: 1, maxFactor: 2 }), 2);
});
