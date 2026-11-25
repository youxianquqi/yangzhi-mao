(() => {
    if (window.top !== window || location.origin !== '__WRITE_ORIGIN__') return;
    const mode = '__WRITE_WINDOW__';
    function mark() {
        if (!document.documentElement) return false;
        document.documentElement.dataset.writeDesktop = mode;
        return true;
    }
    if (!mark()) {
        const observer = new MutationObserver(() => { if (mark()) observer.disconnect(); });
        observer.observe(document, { childList: true });
        document.addEventListener('DOMContentLoaded', () => { mark(); observer.disconnect(); }, { once: true });
    }
    function invoke(name, options) {
        window.__TAURI_INTERNALS__?.invoke(name, options).catch(() => {});
    }
    window.addEventListener('write-desktop:reply', ({ detail }) => {
        if (!detail || typeof detail.characterName !== 'string' || typeof detail.text !== 'string'
            || typeof detail.streaming !== 'boolean' || typeof detail.notify !== 'boolean') return;
        const { characterName, text, streaming, notify } = detail;
        invoke('desktop_reply', { reply: { characterName, text, streaming, notify } });
    });
    if (mode === 'mini') {
        window.addEventListener('write-desktop:action', (event) => {
            if (event.detail !== 'hide-mini' && event.detail !== 'open-main') return;
            event.preventDefault();
            invoke('desktop_action', { action: event.detail });
        });
        document.addEventListener('DOMContentLoaded', () => {
            if (document.hasFocus()) document.getElementById('message')?.focus({ preventScroll: true });
        }, { once: true });
    }
})();
