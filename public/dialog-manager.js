// Coordinates modal lifecycle, busy-state cancel blocking, and focus restoration.

/** @typedef {{opener: HTMLElement|null, fallback: HTMLElement|null, skipRestore?: boolean}} DialogFocusEntry */

/**
 * Manages a fixed set of `<dialog>` elements with focus restoration and busy cancel protection.
 * @param {readonly HTMLDialogElement[]} modals
 * @param {() => boolean} isBusy
 */
export function createDialogManager(modals, isBusy) {
    /** @type {WeakMap<HTMLDialogElement, DialogFocusEntry>} */
    const returnFocus = new WeakMap();

    for (const modal of modals) {
        modal.addEventListener('cancel', event => { if (isBusy()) event.preventDefault(); });
        modal.addEventListener('close', () => {
            const info = returnFocus.get(modal);
            returnFocus.delete(modal);
            if (!info || info.skipRestore) return;
            restoreFocus(info.opener, info.fallback);
        });
    }

    /** @param {HTMLDialogElement} modal @param {HTMLElement|null} [fallback] @param {HTMLElement|null} [opener] */
    function open(modal, fallback = null, opener = activeOpener()) {
        returnFocus.set(modal, { opener, fallback, skipRestore: false });
        modal.showModal();
    }

    /** @param {HTMLDialogElement} modal @param {{skipRestore?: boolean}} [options] */
    function close(modal, options = {}) {
        if (options.skipRestore) {
            const info = returnFocus.get(modal);
            if (info) info.skipRestore = true;
        }
        modal.close();
    }

    /**
     * Replaces the recorded opener if it does not match `keepOpener`.
     * @param {HTMLDialogElement} modal
     * @param {HTMLElement} nextOpener
     * @param {HTMLElement|null} [keepOpener]
     */
    function setOpener(modal, nextOpener, keepOpener = null) {
        const info = returnFocus.get(modal);
        if (info && info.opener !== keepOpener) info.opener = nextOpener;
    }

    return Object.freeze({ open, close, setOpener });
}

/** @returns {HTMLElement|null} */
function activeOpener() {
    return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

/** @param {HTMLElement|null} target @param {HTMLElement|null} fallback */
function restoreFocus(target, fallback) {
    const candidate = target && target.isConnected && !target.closest('[hidden]')
        ? target
        : fallback && fallback.isConnected && !fallback.closest('[hidden]')
            ? fallback : null;
    candidate?.focus({ preventScroll: true });
}
