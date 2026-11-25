// Deliberately body-free projections for optional performance/presentation plugins.
import { isObject, isUuid } from './validate.js';

/** @typedef {'cheerful'|'affectionate'|'curious'|'startled'|'hurt'|'irritated'} Tone */
/** @typedef {{
 * onMemoryRetrieved: {characterId:string,threadId:string,retrieval:Readonly<{selectedCount:number,structurallySufficient:boolean,semanticSource:'model'|'fallback'}>},
 * onEmotionChanged: {characterId:string,threadId:string,emotion:Readonly<{before:Tone|null,after:Tone|null}>},
 * onReplyGenerated: {characterId:string,threadId:string,reply:Readonly<{revisionId:string,characters:number}>},
 * onCharacterStateChanged: {characterId:string,state:Readonly<{kind:'created'|'updated'|'deleted'}>}
 * }} PluginObservations */
/** @typedef {<K extends 'onMemoryRetrieved'|'onEmotionChanged'>(event:K,data:PluginObservations[K])=>Promise<void>} PublishMemoryObservation */

export const observationEvents = /** @type {const} */ (['onMemoryRetrieved', 'onEmotionChanged', 'onReplyGenerated', 'onCharacterStateChanged']);
const tones = new Set(['cheerful', 'affectionate', 'curious', 'startled', 'hurt', 'irritated', null]);

/** Whitelists every field and freezes a fresh two-level snapshot; never forwards bodies, extra keys, or handles.
 * @param {string} event @param {unknown} value
 */
export function observationSnapshot(event, value) {
    if (!isObject(value) || !isUuid(value.characterId)) return;
    const { characterId } = value;
    if (event === 'onCharacterStateChanged') {
        const kind = isObject(value.state) && value.state.kind;
        if (kind === 'created' || kind === 'updated' || kind === 'deleted') return Object.freeze({ characterId, state: Object.freeze({ kind }) });
        return;
    }
    if (!isUuid(value.threadId)) return;
    const ids = { characterId, threadId: value.threadId };
    if (event === 'onMemoryRetrieved' && isObject(value.retrieval)) {
        const { selectedCount, structurallySufficient, semanticSource } = value.retrieval;
        if (count(selectedCount) && typeof structurallySufficient === 'boolean' && (semanticSource === 'model' || semanticSource === 'fallback')) {
            return Object.freeze({ ...ids, retrieval: Object.freeze({ selectedCount, structurallySufficient, semanticSource }) });
        }
    }
    if (event === 'onEmotionChanged' && isObject(value.emotion)) {
        const { before, after } = value.emotion;
        if (tones.has(/** @type {Tone|null} */ (before)) && tones.has(/** @type {Tone|null} */ (after)) && before !== after) {
            return Object.freeze({ ...ids, emotion: Object.freeze({ before, after }) });
        }
    }
    if (event === 'onReplyGenerated' && isObject(value.reply)) {
        const { revisionId, characters } = value.reply;
        if (isUuid(revisionId) && count(characters)) return Object.freeze({ ...ids, reply: Object.freeze({ revisionId, characters }) });
    }
}

/** @param {unknown} value @returns {value is number} */
function count(value) { return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0; }
