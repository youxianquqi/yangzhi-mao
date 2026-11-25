(() => {
    const invoke = (name, args) => window.__TAURI_INTERNALS__?.invoke(name, args);
    const action = (name) => invoke('desktop_action', { action: name })?.catch(() => {});
    const pill = document.getElementById('pill');
    if (pill) {
        let pointer = null;
        let dragged = false;
        pill.addEventListener('pointerdown', (event) => {
            if (event.button !== 0) return;
            const button = event.target.closest('button[data-action]');
            if (!button) return;
            dragged = false;
            pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, button };
            button.setPointerCapture(event.pointerId);
        });
        pill.addEventListener('pointermove', (event) => {
            if (!pointer || event.pointerId !== pointer.id || Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 5) return;
            pointer.button.releasePointerCapture(event.pointerId);
            pointer = null;
            dragged = true;
            action('drag-pill');
        });
        pill.addEventListener('lostpointercapture', () => { pointer = null; });
        pill.addEventListener('click', (event) => {
            const button = event.target.closest('button[data-action]');
            if (button && (!dragged || event.detail === 0)) action(button.dataset.action);
            dragged = false;
        });
        pill.addEventListener('contextmenu', (event) => event.preventDefault());
        invoke('desktop_snapshot')?.then((state) => {
            if (!state.shortcutAvailable) pill.title += ' · Alt+Space 被占用，仍可点击这里或使用托盘';
        }).catch(() => {});
        return;
    }

    const reply = document.getElementById('reply');
    const character = document.getElementById('character');
    const streaming = document.getElementById('streaming');
    let busy = false;
    async function refresh() {
        if (busy || document.hidden) return;
        busy = true;
        try {
            const update = (await invoke('desktop_snapshot'))?.reply;
            if (!update) return;
            if (character.textContent !== update.characterName) character.textContent = update.characterName || '最近回复';
            const text = update.text || '收到角色的回复后，会在这里显示。';
            if (reply.textContent !== text) reply.textContent = text;
            streaming.hidden = !update.streaming;
        } catch { /* Degraded native preview does not interrupt chat. */ }
        finally { busy = false; }
    }
    document.getElementById('open-mini').addEventListener('click', () => action('open-mini'));
    document.getElementById('mute').addEventListener('click', () => action('mute-bubble'));
    let pointer = false;
    function activity() { action(pointer || document.hasFocus() ? 'bubble-active' : 'bubble-idle'); }
    window.addEventListener('pointerenter', () => { pointer = true; activity(); });
    window.addEventListener('pointerleave', () => { pointer = false; activity(); });
    window.addEventListener('focus', activity);
    window.addEventListener('blur', activity);
    document.addEventListener('visibilitychange', refresh);
    setInterval(refresh, 280);
    void refresh();
})();
