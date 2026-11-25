// Only literal first-person statements become evidence; the original turn remains the source.
import { normalizeExperience } from './evidence.js';
import { buildGroups } from './retrieval.js';

/** @typedef {import('./evidence.js').Experience} Experience */
/** @typedef {import('./evidence.js').Subject} Subject */
/** @typedef {import('./emotions.js').EmotionRecord} EmotionRecord */
/** @typedef {{status:Experience[],emotions:EmotionRecord[],reinforced:string[]}} Extraction */
/** @typedef {'cancelled'|'fulfilled'} Outcome */

const ownerTag = 'commitment-owner:';
const topicTag = 'commitment-topic:';
const framing = /[“”「」『』《》`"]|(?<!\p{L})['‘’]|['‘’](?!\p{L})|(?:^|\n)\s*(?:>|[*_#-]|\d+\.)|例子|示例|台词|假设|假装|开玩笑|复述|转述|替我说|\b(?:example|imagine|pretend|just kidding|hypothetically|quote the|repeat after)\b/iu;
const conditional = /[？?]|如果|假如|要是|除非|万一|只要|倘若|前提是|条件是|可能|也许|或许|不一定|是不是|能不能|吗[。！!]?\s*$|么[。！!]?\s*$|\b(?:if|unless|might|could|would|maybe|perhaps|not sure|whether|provided that|subject to)\b/iu;
const followingQualifier = /(?:^|[。.!！；;\r\n])\s*(?:前提是|条件是|但要是|除非|如果|只要|\b(?:provided that|subject to|unless|if)\b)/iu;
const chinesePromise = /^我(?:明确|郑重)?(?:答应|承诺|保证)(?:你[，,]?\s*(?=我?(?:会|要)))?(?:我)?(?:会|要)?\s*(.{2,160})$/u;
const chineseAgreement = /^我(?:和|跟)你(?:明确|郑重)?约定(?:[：:]\s*)?(.{2,160})$/u;
const englishPromise = /^i promise(?: you)?(?: that)? (?:i will |i['’]ll |to )(.{2,160})$/iu;
const chineseChange = /^我(?:已经|现在|正式|决定)?(取消|撤回|收回|兑现|履行|完成)(?:了)?\s*(.{1,160})$/u;
const englishChange = /^i(?: have| now| hereby)? (cancel(?:led|ed)?|withdraw|retract|fulfill(?:ed)?|kept) (.{1,160})$/iu;
const namedChinese = /^(.*?)(?:的)?(?:承诺|约定|保证)(?:了)?$/u;
const namedEnglish = /^(?:my |the )?promise to (.{2,160})$/iu;
const directReference = /^(?:(?:我(?:之前|曾经|上次)?(?:的|作出的)?)?(?:之前|上次|刚才|上一条|那个|这条|这个|那条|原来)?(?:的)?(?:承诺|约定)(?:了)?|(?:my|this|that|the previous|my previous) (?:promise|agreement))$/iu;
const userRecall = /^(?:我(?:还)?记得|我想起)(你|我)(?:之前|上次|曾经|刚才)(?:答应|承诺|保证)(?:会|要)?(.{2,160})$/u;
const englishRecall = /^i remember (you|i) (?:previously )?promised to (.{2,160})$/iu;

const emotionWords = /** @type {const} */ ({
    user: [
        ['喜悦', ['开心', '高兴', '喜悦', '快乐', 'happy', 'overjoyed']], ['安心', ['安心', '放心', '踏实', 'relieved', 'reassured']],
        ['期待', ['期待', '盼望', 'excited']], ['失落', ['失落', '难过', '沮丧', 'sad', 'disappointed']],
        ['焦虑', ['焦虑', '不安', '紧张', 'anxious', 'nervous']], ['愤怒', ['生气', '愤怒', '火大', 'angry', 'furious']],
    ],
    cat: [
        ['愉快', ['开心', '高兴', '愉快', 'happy', 'pleased']], ['亲近感', ['和你很亲近', '跟你很亲近', '对你很亲近', '和你亲近', 'close to you']],
        ['好奇', ['好奇', 'curious']], ['受惊', ['受惊', '吓了一跳', '被吓了一跳', 'startled']],
        ['委屈', ['委屈', 'hurt']], ['烦躁', ['烦躁', '烦闷', 'irritated', 'annoyed']],
    ],
});
const chineseMood = /^我(?:现在|今天|此刻)?(?:感觉|感到|觉得)?\s*(有点|有一点|稍微|挺|很|非常|特别|十分|太|真的很)?\s*(.{1,24}?)\s*(?:了|极了|透了)?$/u;
const englishMood = /^i(?: am|['’]m| feel) (?:(a bit|a little|slightly|very|really|extremely) )?(.{1,24})$/iu;

/** Extract from a successfully completed pair and a previously filtered evidence snapshot.
 * @param {{user:Experience,cat:Experience,visible:readonly Experience[]}} input @returns {Extraction}
 */
export function extractTurn({ user, cat, visible }) {
    /** @type {Experience[]} */
    const status = [];
    /** @type {Map<string,EmotionRecord>} */
    const emotions = new Map();
    const reinforced = new Set();
    for (const subject of /** @type {const} */ (['user', 'cat'])) {
        const source = subject === 'user' ? user : cat;
        if (!source.quote || source.eventType !== (subject === 'user' ? 'user-utterance' : 'assistant-utterance') || framing.test(source.quote)) continue;
        const qualified = followingQualifier.test(source.quote);
        /** @type {ReturnType<typeof candidates>|undefined} */
        let prior;
        const dedup = new Set();
        for (const [index, sentence] of statements(source.quote).entries()) {
            const text = sentence.replace(/[。！.!；;]+$/u, '').trim();
            if (conditional.test(sentence)) continue;
            const mood = readEmotion(text, subject, source.id);
            if (mood && (!emotions.has(mood.id) || emotions.get(mood.id).intensity < mood.intensity)) emotions.set(mood.id, mood);

            const change = qualified ? undefined : parseChange(text);
            if (change !== undefined) {
                prior ??= candidates(visible, source, subject);
                const target = selectTarget(prior, subject, change.topic);
                if (!target || target.state !== 'active' || dedup.has(target.record.id)) continue;
                if (source.id.length > 230) continue; // Chat sources have bounded UUID-derived IDs.
                dedup.add(target.record.id);
                status.push(derivative(source, sentence, index, subject, target.topic, change.outcome, target.record.id));
                if (subject === 'user') reinforced.add(target.record.id);
                continue;
            }

            const promised = qualified ? null : chinesePromise.exec(text) ?? chineseAgreement.exec(text) ?? englishPromise.exec(text);
            const topic = promised && normalizeTopic(promised[1]);
            if (topic && validAction(topic) && !/^[你他她它]/u.test(topic) && !dedup.has(topic) && source.id.length <= 230) {
                dedup.add(topic);
                status.push(derivative(source, sentence, index, subject, topic, 'active', null));
            }

            // Assistant wording can echo the generated prompt: never count it as retrieval reinforcement.
            if (subject === 'user') {
                const recall = userRecall.exec(text) ?? englishRecall.exec(text);
                if (!recall) continue;
                const recalledTopic = normalizeTopic(recall[2]);
                if (!validAction(recalledTopic)) continue;
                prior ??= candidates(visible, source, subject);
                const owner = recall[1] === '你' || recall[1].toLowerCase() === 'you' ? 'cat' : 'user';
                const target = selectTarget(prior, owner, recalledTopic);
                if (target && target.state !== 'unknown' && target.state !== 'conflict') reinforced.add(target.record.id);
            }
        }
    }
    return { status, emotions: [...emotions.values()], reinforced: [...reinforced] };
}

/** @param {string} text @returns {string[]} */
function statements(text) {
    // No source rewriting: only select exact substrings. Bound the number of promoted facts per turn.
    return (text.match(/[^。！？!?；;\r\n.]+[。！？!?；;.]*|[。！？!?；;.]+/gu) ?? [])
        .map(sentence => sentence.trim()).filter(Boolean).slice(0, 24);
}

/** @param {string} text @returns {{outcome:Outcome,topic:string|null}|undefined} */
function parseChange(text) {
    const change = chineseChange.exec(text) ?? englishChange.exec(text);
    if (!change) return;
    const [, verb, reference] = change;
    const outcome = /取消|撤回|收回|cancel|withdraw|retract/iu.test(verb) ? 'cancelled' : 'fulfilled';
    if (directReference.test(reference.trim())) return { outcome, topic: null };
    const named = namedChinese.exec(reference.trim()) ?? namedEnglish.exec(reference.trim());
    if (!named) return;
    const topic = normalizeTopic(named[1].replace(/^(?:(?:我)?(?:之前|上次|曾经|刚才)?(?:答应|承诺|保证)(?:会|要)?|之前|上次|曾经|刚才)\s*/u, ''));
    if (validAction(topic) && !/^(?:你|他|她|它|your\b|their\b|his\b|her\b)/iu.test(topic)) return { outcome, topic };
}

/** @param {readonly Experience[]} visible @param {Experience} source @param {Subject} reader */
function candidates(visible, source, reader) {
    const time = source.occurredAt;
    const eligible = visible.filter(record => (record.visibility === 'shared' || record.visibility === reader)
        && record.occurredAt < time && record.knownAtBySubject[reader] <= time);
    const states = new Map(buildGroups(eligible).filter(group => group.complete).flatMap(group => [...group.states]));
    return eligible.flatMap(record => {
        if (record.eventType !== 'commitment') return [];
        const owner = record.tags?.find(tag => tag.startsWith(ownerTag))?.slice(ownerTag.length);
        const topic = record.tags?.find(tag => tag.startsWith(topicTag))?.slice(topicTag.length);
        const state = states.get(record.id)?.status ?? 'unknown';
        return (owner !== 'user' && owner !== 'cat') || !topic ? [] : [{ record, owner, topic, state }];
    });
}

/** @param {ReturnType<typeof candidates>} prior @param {Subject} subject @param {string|null} topic */
function selectTarget(prior, subject, topic) {
    const owned = prior.filter(candidate => candidate.owner === subject);
    if (topic === null) return owned.length === 1 ? owned[0] : undefined;
    const exact = owned.filter(candidate => candidate.topic === topic);
    if (exact.length) return exact.length === 1 ? exact[0] : undefined;
    // A uniquely named literal action can be shortened to a specific topic, but never fuzzily matched.
    const shortened = owned.filter(candidate => containsTopic(candidate.topic, topic));
    return shortened.length === 1 ? shortened[0] : undefined;
}

/** @param {string} candidate @param {string} topic */
function containsTopic(candidate, topic) {
    if (/[\p{Script=Han}]/u.test(topic)) return candidate.includes(topic);
    return (' ' + candidate + ' ').includes(' ' + topic + ' ');
}

/** @param {string} text */
function normalizeTopic(text) { return text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' '); }

/** @param {string} topic */
function validAction(topic) {
    return topic.length >= (/[\p{Script=Han}]/u.test(topic) ? 2 : 4) && topic.length <= 72
        && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} '\u2019-]*$/u.test(topic)
        && !/^(?:不|没|无法|不会|不能|别|not\b|never\b|nothing\b)/iu.test(topic)
        && !/^(?:这个|那个|这件事|那件事|其他|that|this|something|anything|everything)$/iu.test(topic);
}

/** @param {Experience} source @param {string} quote @param {number} index @param {Subject} subject @param {string} topic
 * @param {'active'|Outcome} status @param {string|null} target @returns {Experience}
 */
function derivative(source, quote, index, subject, topic, status, target) {
    const tags = [...(source.tags?.filter(tag => tag.startsWith('message-index:')) ?? []).slice(0, 1), ownerTag + subject, topicTag + topic];
    const { sourceId, subjects, visibility, branchId, occurredAt, knownAtBySubject, realTime } = source;
    return normalizeExperience({
        id: source.id + ':status:' + index, sourceId, subjects, visibility, branchId, occurredAt, knownAtBySubject, realTime, quote, tags,
        eventType: status === 'active' ? 'commitment' : status === 'cancelled' ? 'cancellation' : 'fulfillment',
        targetStatus: status, changesStateOf: target,
    });
}

/** @param {string} text @param {Subject} subject @param {string} sourceId @returns {EmotionRecord|undefined} */
function readEmotion(text, subject, sourceId) {
    const mood = chineseMood.exec(text) ?? englishMood.exec(text);
    if (!mood) return;
    const adjective = normalizeTopic(mood[2]);
    const modifier = mood[1] ?? '';
    for (const [index, [category, words]] of emotionWords[subject].entries()) {
        if (!words.some(word => word === adjective)) continue;
        const intensity = /有点|有一点|稍微|bit|little|slightly/iu.test(modifier) ? 0.4
            : /非常|特别|十分|太|really|extremely/iu.test(modifier) ? 0.9 : /很|very|挺/iu.test(modifier) ? 0.75 : 0.6;
        return { id: sourceId + ':emotion:' + index, subject, category, intensity, confidence: 0.95,
            groups: intensity >= 0.9 ? ['self-report', 'high-intensity'] : ['self-report'] };
    }
}
