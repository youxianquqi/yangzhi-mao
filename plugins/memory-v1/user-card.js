/** @typedef {string|boolean|null} FactValue */
/** @typedef {{sourceId:string, sentence:string, value:FactValue}} FactObservation */
/** @typedef {{value:FactValue, history:FactObservation[]}} Fact */
/** @typedef {{baseline:number, kappa:number, weightedSum:number, weight:number, score:number}} Tendency */
/** @typedef {{sentenceCount:number, sourceIds:string[], facts:Record<string,Fact>, impressions:Record<string,Tendency>}} UserCard */

// Capture the delimiter to avoid taking a question as a self-disclosure.
const separators = /([。！？!?…]+|\.{2,}|\.(?=\s|$)|(?<![a-z\d])\.(?![a-z\d])|[\r\n]+)/iu;
const greeting = /^(?:你好|您好|嗨|哈喽|早上好|下午好|晚上好|早安|晚安|其实)$/u;
const correction = /^(?:不对|更正(?:一下)?|纠正一下|我(?:现在)?改(?:口|主意)?了|你(?:上次|之前)?记错了)$/u;
const disputedName = /^(?:你(?:上次|之前)?(?:把)?我(?:的)?(?:名字|称呼)记错了|你(?:上次|之前)?记错了?我(?:的)?(?:名字|称呼)|我(?:的)?(?:名字|称呼)(?:记错了|不对))$/u;

/** Creates an unpublished card, including evidence needed before the third user sentence. @returns {UserCard} */
export function createUserCard() {
    return { sentenceCount: 0, sourceIds: [], facts: {}, impressions: {} };
}

/** @param {UserCard} card @returns {boolean} Whether the initial user card may be published. */
export function isUserCardReady(card) {
    return card.sentenceCount >= 3;
}

/**
 * Applies the original user utterance only, once per committed source. Changes keep their original provenance.
 * @param {UserCard} card @param {string} text @param {string} sourceId
 * @param {UserCard} [prior] Optional branch-and-time view against which qualified statements are read.
 * @returns {{card:UserCard, changedFields:string[]}}
 */
export function applyUserMessage(card, text, sourceId, prior = card) {
    if (typeof sourceId !== 'string' || !sourceId.trim() || typeof text !== 'string') throw new TypeError('User text and a source ID are required');
    if (card.sourceIds.includes(sourceId)) return { card, changedFields: [] };
    const sentences = userSentences(text);
    const facts = { ...prior.facts };
    /** @type {Set<string>} */
    const changes = new Set();
    for (const { original, delimiter, quote } of sentences) {
        if (/[?？]/u.test(delimiter)) continue;
        recordFacts(original, quote, sourceId, facts, changes);
    }
    const persistedFacts = prior === card ? facts : { ...card.facts };
    if (prior !== card) {
        for (const key of changes) {
            const { history, value } = facts[key];
            persistedFacts[key] = { value, history: [...(card.facts[key]?.history ?? []), ...history.filter(row => row.sourceId === sourceId)] };
        }
    }
    return {
        card: { ...card, sentenceCount: card.sentenceCount + sentences.length, sourceIds: [...card.sourceIds, sourceId], facts: persistedFacts },
        changedFields: [...changes],
    };
}

/**
 * Removes invalidated user utterances from the projected user card.
 * @param {UserCard} card @param {ReadonlySet<string>} removedSources @param {ReadonlyMap<string,string>} removedTexts
 * @returns {{card:UserCard, changedFields:string[]}}
 */
export function pruneUserCard(card, removedSources, removedTexts) {
    if (!removedSources.size) return { card, changedFields: [] };
    const sourceIds = card.sourceIds.filter(id => !removedSources.has(id));
    let removedSentences = 0;
    for (const id of card.sourceIds) {
        if (!removedSources.has(id)) continue;
        const text = removedTexts.get(id);
        if (typeof text === 'string') removedSentences += userSentences(text).length;
    }
    const sentenceCount = Math.max(0, card.sentenceCount - removedSentences);
    /** @type {UserCard['facts']} */
    const facts = {};
    /** @type {string[]} */
    const changedFields = [];
    for (const [key, fact] of Object.entries(card.facts)) {
        const history = fact.history.filter(item => !removedSources.has(item.sourceId));
        const current = history.at(-1);
        if (history.length !== fact.history.length) changedFields.push(key);
        if (current) facts[key] = { value: current.value, history };
    }
    if (sourceIds.length === card.sourceIds.length && sentenceCount === card.sentenceCount && !changedFields.length) {
        return { card, changedFields: [] };
    }
    return { card: { ...card, sentenceCount, sourceIds, facts }, changedFields };
}

/** @param {string} text @returns {{original:string,delimiter:string,quote:string}[]} */
function userSentences(text) {
    const parts = text.split(separators);
    /** @type {{original:string,delimiter:string,quote:string}[]} */
    const out = [];
    for (let i = 0; i < parts.length; i += 2) {
        const original = parts[i].trim();
        if (!/[\p{L}\p{N}\p{S}]/u.test(original)) continue;
        const delimiter = parts[i + 1] ?? '';
        out.push({ original, delimiter, quote: (parts[i] + delimiter).trim() });
    }
    return out;
}

/**
 * Updates an impression, never an explicit fact. The initial prior remains fixed for that tendency.
 * @param {UserCard} card @param {string} key @param {number} value @param {number} confidence
 * @param {{baseline:number,kappa:number}} [prior] @returns {UserCard}
 */
export function applyTendency(card, key, value, confidence, prior = { baseline: 0, kappa: 1 }) {
    const previous = Object.hasOwn(card.impressions, key) ? card.impressions[key] : undefined;
    const { baseline, kappa } = previous ?? prior;
    if (!key.trim() || !Number.isFinite(value) || !Number.isFinite(confidence) || confidence < 0 || confidence > 1
        || !Number.isFinite(baseline) || !Number.isFinite(kappa) || kappa <= 0) throw new TypeError('Invalid tendency or prior');
    if (confidence === 0) return card;
    const weightedSum = (previous?.weightedSum ?? 0) + confidence * value;
    const weight = (previous?.weight ?? 0) + confidence;
    const score = (kappa * baseline + weightedSum) / (kappa + weight);
    if (!Number.isFinite(score)) throw new TypeError('Invalid tendency score');
    return { ...card, impressions: { ...card.impressions, [key]: { baseline, kappa, weightedSum, weight, score } } };
}

/** @param {string} text @param {string} sentence @param {string} sourceId @param {UserCard['facts']} facts @param {Set<string>} changes */
function recordFacts(text, sentence, sourceId, facts, changes) {
    let correcting = false;
    for (const clause of text.split(/[,，;；:：]/u)) {
        const part = clause.trim();
        if (!part || greeting.test(part)) continue;
        if (correction.test(part)) { correcting = true; continue; }
        const field = readFact(part, facts, correcting);
        // An unsupported preface might qualify everything after it (e.g. a hypothetical or quotation).
        if (field === undefined) break;
        const { key, value } = field;
        facts[key] = { value, history: [...(facts[key]?.history ?? []), { sourceId, sentence, value }] };
        changes.add(key);
    }
}

/** @param {string} text @param {UserCard['facts']} facts @param {boolean} correcting @returns {{key:string,value:FactValue}|undefined} */
function readFact(text, facts, correcting) {
    if (disputedName.test(text) && typeof facts.name?.value === 'string') return { key: 'name', value: null };
    const denied = /^我(?:其实|现在)?不叫(.+)$/u.exec(text);
    if (denied && typeof facts.name?.value === 'string' && normalize(unquote(denied[1])) === normalize(facts.name.value)) {
        return { key: 'name', value: null };
    }
    const name = /^(?:我(?:现在|其实)?叫(?![了过着])|我的(?:名字|称呼)是|请叫我|你(?:可以|就)叫我)(.+)$/u.exec(text)
        ?? (correcting ? /^叫我(.+)$/u.exec(text) : null);
    if (name) {
        const value = unquote(name[1].replace(/(?:就(?:好|行)|吧)$/u, ''));
        if (/^[\p{L}\p{N}][\p{L}\p{N} _·-]{0,23}$/u.test(value) && !/^(?:你|他|她|大家)(?:去|来|过来|回|别|先|不要|起床|帮|拿)/u.test(value)
            && !/(?:是不是|可以吗|好吗|对吗)$/u.test(value)) return { key: 'name', value };
    }
    const preference = /^我(?:其实|现在)?(不再喜欢|不喜欢|讨厌|更喜欢|喜欢)(.+)$/u.exec(text);
    if (preference) {
        const key = topicKey('preference', preference[2]);
        if (key) return { key, value: ['喜欢', '更喜欢'].includes(preference[1]) };
    }
    const boundary = /^(?:我的边界是(?:请)?不要|请不要|我(?:现在)?不再接受|我(?:现在)?不(?:接受|允许|想被))(.+)$/u.exec(text);
    if (boundary) {
        const key = topicKey('boundary', boundary[1]);
        if (key) return { key, value: true };
    }
    const allowed = /^我现在(?:可以接受|接受|允许)(.+)$/u.exec(text);
    if (allowed) {
        const key = topicKey('boundary', allowed[1]);
        if (key && facts[key]?.value === true) return { key, value: false };
    }
}

/** @param {string} value */
function unquote(value) {
    const trimmed = value.trim();
    const quoted = /^(?:“([^”]+)”|「([^」]+)」|『([^』]+)』|"([^"]+)"|'([^']+)')$/u.exec(trimmed);
    return (quoted?.slice(1).find(part => part !== undefined) ?? trimmed).trim();
}

/** @param {string} value */
function normalize(value) {
    return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** @param {'boundary'|'preference'} kind @param {string} value */
function topicKey(kind, value) {
    const term = normalize(unquote(value.trim().replace(/了$/u, '')));
    if (!/[\p{L}\p{N}]/u.test(term) || term.length > 80 || /(?:如果|假如|的话|是不是|可以吗|好吗|对吗|[“”「」『』"])/u.test(term)) return undefined;
    return kind + ':' + term;
}
