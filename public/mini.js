/** @typedef {{characterId:string,threadId:string,provider:string,revision:string}} Selection */
/** @typedef {{stage:'draft'|'commit'|'cancel',scope:Selection,turnId:string,text:string}} Reply */
/** @typedef {{text:string,streaming:boolean}} Preview */
const id = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/** Desktop chrome is opt-in; ordinary browser routes keep their existing layout. @param {string} search */
export function isMiniMode(search) {
    const params = new URLSearchParams(search);
    return params.get('mode') === 'mini' || params.get('mini') === '1';
}

/** @param {unknown} value @returns {value is Selection} */
function isSelection(value) {
    if (!value || typeof value !== 'object') return false;
    const { characterId, threadId, provider, revision } = /** @type {Record<string,unknown>} */ (value);
    return [characterId, threadId].every(key => typeof key === 'string' && id.test(key))
        && typeof revision === 'string' && revision.length > 0 && revision.length <= 160
        && typeof provider === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(provider);
}

/** @param {Selection|null|undefined} a @param {Selection|null|undefined} b */
export function sameSelection(a, b) {
    return Boolean(a && b && a.characterId === b.characterId && a.threadId === b.threadId && a.provider === b.provider);
}

/**
 * Mirrors transient replies; the HTTP API remains authoritative for writes and transcript reloads.
 * @param {Pick<BroadcastChannel,'postMessage'|'addEventListener'|'close'>|null} channel
 * @param {{mode:'main'|'mini',display:(preview:Preview,notify:boolean,local:boolean)=>void,
 * select:(scope:Selection)=>void, refresh:(scope:Selection)=>void}} callbacks
 */
export function createDesktopRelay(channel, callbacks) {
    /** @type {Selection|null} */
    let selected = null;
    let committed = '';
    /** @type {Reply|null} */
    let draft = null;
    /** @type {Reply|null} */
    let pending = null;
    let open = true;
    /** @param {unknown} packet */
    const send = packet => { if (open) channel?.postMessage(packet); };

    /** @param {boolean} [notify] @param {boolean} [local] */
    function show(notify = false, local = false) {
        callbacks.display({ text: draft?.text ?? committed, streaming: Boolean(draft) }, notify, local);
    }

    /** @param {Reply} reply @param {boolean} [local] */
    function apply(reply, local = false) {
        if (!sameSelection(selected, reply.scope)) {
            if (!local) pending = reply.stage === 'draft' ? reply : null;
            return;
        }
        if (reply.stage === 'draft') draft = reply;
        else {
            if (reply.stage === 'commit') {
                committed = reply.text;
                selected = reply.scope;
            }
            if (draft?.turnId === reply.turnId) draft = null;
        }
        show(local && reply.stage === 'commit', local);
        if (!local && reply.stage === 'commit') callbacks.refresh(reply.scope);
    }

    channel?.addEventListener('message', event => {
        const packet = /** @type {MessageEvent} */ (event).data;
        if (!packet || typeof packet !== 'object') return;
        if (packet.kind === 'hello' && callbacks.mode === 'main' && selected) {
            send({ kind: 'selection', scope: selected });
            if (draft) send({ kind: 'reply', ...draft });
        } else if (packet.kind === 'selection' && isSelection(packet.scope)) callbacks.select(packet.scope);
        else if (packet.kind === 'reply' && isSelection(packet.scope) && typeof packet.turnId === 'string' && id.test(packet.turnId)
            && ['draft', 'commit', 'cancel'].includes(packet.stage) && typeof packet.text === 'string' && packet.text.length <= 32_000) {
            apply(packet);
        }
    });

    return {
        /** @param {Selection} scope @param {string} lastReply @param {boolean} [announce] */
        select(scope, lastReply, announce = true) {
            if (!open || !isSelection(scope)) return;
            if (!sameSelection(selected, scope)) draft = sameSelection(scope, pending?.scope) ? pending : null;
            pending = null;
            selected = scope;
            committed = lastReply;
            show(false, announce);
            if (announce) send({ kind: 'selection', scope });
        },
        /** @param {Reply} reply */
        reply(reply) {
            if (!open) return;
            apply(reply, true);
            send({ kind: 'reply', ...reply });
        },
        synchronize() { if (callbacks.mode === 'mini') send({ kind: 'hello' }); },
        close() { if (open) { open = false; channel?.close(); } },
    };
}
