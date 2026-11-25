import { isObject } from '../../src/validate.js';

export const defaults = Object.freeze({ contextTokens: 8192, outputReserveRatio: 0.25, safetyMargin: 0.08, roleCoreChars: 500 });

/** Validates tuning values; explicit allowlist fields override the stored configuration. @param {unknown} value @param {Readonly<Record<string, unknown>>} [overrides] */
export function readMemoryConfig(value, overrides) {
    const saved = { ...object(value), ...overrides };
    const decay = object(saved.decay);
    const loss = object(saved.marginalLoss);
    const emotion = object(saved.emotions);
    const groups = object(emotion.groupWeights);
    /** @type {'wall_clock'|'story_turns'} */
    const clock = decay.clock === undefined || decay.clock === 'wall_clock' ? 'wall_clock' : decay.clock === 'story_turns' ? 'story_turns' : undefined;
    if (!clock) throw new TypeError('Invalid memory decay clock');
    return {
        contextTokens: bounded(saved?.contextTokens, defaults.contextTokens, 128, 2_000_000, true),
        outputTokens: saved?.outputTokens === undefined ? undefined : bounded(saved.outputTokens, 0, 1, 1_999_999, true),
        outputReserveRatio: bounded(saved?.outputReserveRatio, defaults.outputReserveRatio, 0.01, 0.9),
        safetyMargin: bounded(saved?.safetyMargin, defaults.safetyMargin, 0.08, 0.9),
        roleCoreChars: bounded(saved?.roleCoreChars, defaults.roleCoreChars, 1, 4_000, true),
        retention: { clock, halfLife: bounded(decay.halfLife, clock === 'wall_clock' ? 14 * 86_400_000 : 40, 0.001, 1e13),
            downgradeBelow: bounded(loss.downgradeBelow, 0.5, 0, 1), weights: {
                activation: bounded(loss.activation, 1, 0, 1e6), links: bounded(loss.links, 1, 0, 1e6),
                uniqueness: bounded(loss.uniqueness, 0.25, 0, 1e6),
            } },
        emotions: { alpha: bounded(emotion.alpha, 1, 0, 1e6), beta: bounded(emotion.beta, 1, 0, 1e6),
            gamma: bounded(emotion.gamma, 1, 0, 1e6),
            groupWeights: Object.fromEntries(Object.entries(groups).map(([key, value]) => [key, bounded(value, 0, 0, 1e6)])),
        },
    };
}

/** @param {unknown} value @returns {Record<string,unknown>} */
function object(value) {
    if (value === undefined) return {};
    if (!isObject(value)) throw new TypeError('Invalid memory configuration');
    return value;
}

/** @param {unknown} value @param {number} fallback @param {number} min @param {number} max @param {boolean} [integer] */
function bounded(value, fallback, min, max, integer = false) {
    if (value === undefined) return fallback;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value))) {
        throw new TypeError('Invalid memory configuration number');
    }
    return value;
}
