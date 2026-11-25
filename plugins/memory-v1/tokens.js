const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Estimates tokens reproducibly from character classes, not provider vocabulary.
 * @param {string} text @returns {number}
 */
export function estimateTokens(text) {
    let count = 0;
    let run = 0;
    let asciiClass = 0;
    for (const character of text) {
        const code = character.codePointAt(0);
        const letter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
        const digit = code >= 48 && code <= 57;
        const nextClass = letter || digit ? 1 : code === 32 || code === 9 ? 2 : 0;
        if (asciiClass !== nextClass || !nextClass) {
            count += Math.ceil(run / 4);
            run = 0;
        }
        asciiClass = nextClass;
        if (nextClass) run++;
        else count += code < 128 || cjk.test(character) ? 1 : 2;
    }
    return count + Math.ceil(run / 4);
}

/** @typedef {{contextTokens:number,outputTokens?:number,outputReserveRatio?:number,safetyMargin?:number}} TokenBudget */

/** @param {TokenBudget} config @returns {number} Output allowance independent of the input estimate. */
export function reservedOutputTokens({ contextTokens, outputTokens, outputReserveRatio = 0.25 }) {
    if (!positiveInteger(contextTokens) || (outputTokens !== undefined && !positiveInteger(outputTokens))
        || !Number.isFinite(outputReserveRatio) || outputReserveRatio <= 0 || outputReserveRatio >= 1) {
        throw new TypeError('Invalid memory output reservation');
    }
    return outputTokens ?? Math.ceil(contextTokens * outputReserveRatio);
}

/** Raw estimate allowance after independent output and safety reserves.
 * @param {TokenBudget} config @param {number} [factor] @returns {number}
 */
export function tokenBudget(config, factor = 1) {
    const { contextTokens, safetyMargin = 0.08 } = config;
    const output = reservedOutputTokens(config);
    if (!Number.isFinite(safetyMargin) || safetyMargin < 0 || safetyMargin >= 1 || !Number.isFinite(factor) || factor <= 0) {
        throw new TypeError('Invalid memory token budget configuration');
    }
    const headroom = Math.ceil(contextTokens * safetyMargin);
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(Math.max(0, contextTokens - output - headroom) / factor));
}

/** @param {string} provider @param {string} model @returns {string} Collision-free provider/model identity. */
export function tokenKey(provider, model) {
    if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim()) {
        throw new TypeError('Invalid provider or model identity');
    }
    return JSON.stringify([provider, model]);
}

/** Applies a bounded EMA observation; missing or malformed usage never trains it.
 * @param {number|undefined} previous @param {number} estimated @param {number|undefined} actual
 * @param {{alpha?:number,minFactor?:number,maxFactor?:number}} [options] @returns {number}
 */
export function updateTokenFactor(previous, estimated, actual, { alpha = 0.2, minFactor = 0.5, maxFactor = 4 } = {}) {
    if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 1 || !Number.isFinite(minFactor) || minFactor <= 0
        || !Number.isFinite(maxFactor) || maxFactor < minFactor) throw new TypeError('Invalid memory token EMA configuration');
    const start = Number.isFinite(previous) && previous > 0 ? previous : 1;
    if (!positiveInteger(estimated) || !positiveInteger(actual)) return start;
    const clamp = value => Math.max(minFactor, Math.min(maxFactor, value));
    return clamp((1 - alpha) * clamp(start) + alpha * clamp(actual / estimated));
}

/** @param {number|undefined} value */
function positiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0;
}
