// Bridges the mini window chrome, focus restoration, and BroadcastChannel desktop relay.
import { createDesktopRelay, isMiniMode, sameSelection } from './mini.js';

/** @typedef {import('./state.js').Character} Character */
/** @typedef {import('./mini.js').Selection} DesktopSelection */
/** @typedef {import('./mini.js').Reply} DesktopReply */
/** @typedef {{row: HTMLElement, text: HTMLParagraphElement, actions: HTMLDivElement}} Bubble */

/**
 * Extracts a valid desktop relay scope from an active character.
 * @param {Character|null} character
 * @returns {DesktopSelection|null}
 */
export function desktopScope(character) {
    if (!character?.threadId || !character.provider || !character.revision) return null;
    return { characterId: character.id, threadId: character.threadId, provider: character.provider, revision: character.revision };
}

/**
 * Creates the desktop sync and mini-mode controller.
 * @param {{
 *   message: HTMLTextAreaElement,
 *   transcript: HTMLElement,
 *   getCurrent: () => Character|null,
 *   getLastAssistantText: () => string|undefined,
 *   isStreaming: () => boolean,
 *   mutateTimeline: (mutate: () => void) => void,
 *   createDraftBubble: (character: Character) => Bubble,
 *   createThinkingIndicator: () => HTMLSpanElement,
 *   onPendingNavigation: () => void,
 * }} deps
 */
export function createDesktopSync(deps) {
    const miniMode = isMiniMode(location.search);
    /** @type {ReturnType<typeof createDesktopRelay>|null} */
    let desktop = null;
    /** @type {DesktopSelection|null} */
    let pendingDesktopNavigation = null;
    let miniFocusPending = false;
    /** @type {Bubble|null} */
    let miniRemoteDraft = null;

    function mountMini() {
        document.documentElement.dataset.writeMini = '';
        const tools = document.querySelector('.topbar-right');
        const open = document.createElement('button');
        open.className = 'btn btn-secondary mini-action';
        open.textContent = '打开主窗口';
        const hide = document.createElement('button');
        hide.className = 'btn btn-secondary mini-action mini-hide';
        hide.textContent = '隐藏';
        open.type = hide.type = 'button';
        hide.title = '隐藏 (Esc)';
        open.addEventListener('click', () => miniAction('open-main'));
        hide.addEventListener('click', () => miniAction('hide-mini'));
        tools?.append(open, hide);
        window.addEventListener('focus', focusMini);
        window.addEventListener('write-desktop:focus', focusMini);
    }

    function focusMini() {
        if (document.querySelector('dialog[open]')) return;
        miniFocusPending = deps.message.disabled;
        if (!miniFocusPending) deps.message.focus({ preventScroll: true });
    }

    function focusIfPending() {
        if (miniFocusPending && !deps.message.disabled && document.hasFocus()) focusMini();
    }

    /** @param {'hide-mini'|'open-main'} action */
    function miniAction(action) {
        if (!window.dispatchEvent(new CustomEvent('write-desktop:action', { detail: action, cancelable: true }))) return;
        const target = new URL(location.href);
        target.searchParams.delete('mode');
        target.searchParams.delete('mini');
        location.assign(target.href);
    }

    /** @param {string} text @param {boolean} streaming */
    function showMiniPeerDraft(text, streaming) {
        const character = deps.getCurrent();
        if (!streaming || deps.isStreaming() || !character) {
            if (miniRemoteDraft) deps.mutateTimeline(() => { miniRemoteDraft?.row.remove(); });
            miniRemoteDraft = null;
            return;
        }
        deps.mutateTimeline(() => {
            if (!miniRemoteDraft) {
                miniRemoteDraft = deps.createDraftBubble(character);
                deps.transcript.append(miniRemoteDraft.row);
            }
            if (text) {
                miniRemoteDraft.row.classList.remove('is-thinking');
                miniRemoteDraft.text.textContent = text;
            } else {
                miniRemoteDraft.row.classList.add('is-thinking');
                miniRemoteDraft.text.replaceChildren(deps.createThinkingIndicator());
            }
        });
    }

    /** @param {boolean} [announce] */
    function updateDesktopSelection(announce = true) {
        const current = deps.getCurrent();
        const scope = desktopScope(current);
        if (scope && desktop && current) {
            desktop.select(scope, deps.getLastAssistantText() ?? current.greeting, announce);
        }
    }

    /** @param {DesktopSelection} scope */
    function queueDesktopNavigation(scope) {
        const current = desktopScope(deps.getCurrent());
        if (sameSelection(current, scope) && current?.revision === scope.revision) return;
        pendingDesktopNavigation = scope;
        deps.onPendingNavigation();
    }

    function enableDesktopRelay() {
        if (desktop || (!miniMode && document.documentElement.dataset.writeDesktop !== 'main')) return;
        const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('write-desktop-v1') : null;
        desktop = createDesktopRelay(channel, {
            mode: miniMode ? 'mini' : 'main',
            display({ text, streaming }, shouldNotify, local) {
                if (miniMode) showMiniPeerDraft(text, streaming && !local);
                if (local) window.dispatchEvent(new CustomEvent('write-desktop:reply', {
                    detail: { characterName: deps.getCurrent()?.name ?? '', text, streaming, notify: shouldNotify },
                }));
            },
            select: queueDesktopNavigation,
            refresh: queueDesktopNavigation,
        });
        updateDesktopSelection(!miniMode);
        window.addEventListener('pagehide', event => { if (!event.persisted) desktop?.close(); });
    }

    /** @returns {DesktopSelection|null} */
    function takePendingNavigation() {
        const next = pendingDesktopNavigation;
        pendingDesktopNavigation = null;
        return next;
    }

    function clearPeerDraft() { miniRemoteDraft = null; }
    function synchronize() { desktop?.synchronize(); }
    function hasRelay() { return Boolean(desktop); }
    /** @param {DesktopReply} packet */
    function reply(packet) { desktop?.reply(packet); }

    return Object.freeze({
        miniMode,
        mountMini,
        focusMini,
        focusIfPending,
        miniAction,
        enableDesktopRelay,
        showMiniPeerDraft,
        clearPeerDraft,
        updateDesktopSelection,
        queueDesktopNavigation,
        takePendingNavigation,
        synchronize,
        hasRelay,
        reply,
    });
}
