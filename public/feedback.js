// Safe plain-text feedback helpers: floating toasts, actionable status errors, and clipboard copy.
import { classifyRecoveryAction } from './api.js';

/**
 * Displays a transient toast notification using plain textContent only.
 * @param {HTMLElement} stack
 * @param {string} text
 * @param {'info'|'success'|'error'} [kind]
 */
export function showToast(stack, text, kind = 'info') {
    if (!text) return;
    const item = document.createElement('div');
    item.className = 'toast' + (kind === 'info' ? '' : ' is-' + kind);
    item.textContent = text;
    stack.append(item);
    while (stack.children.length > 3) stack.firstElementChild?.remove();
    window.setTimeout(() => { item.remove(); }, 2600);
}

/**
 * Updates a status bar with plain text and an optional one-click recovery button.
 * @param {HTMLElement} target
 * @param {unknown} errorOrText
 * @param {{error?: boolean, onRefresh?: () => void, onOpenSettings?: () => void, onRetry?: () => void}} [options]
 */
export function renderStatus(target, errorOrText = '', options = {}) {
    const isError = Boolean(options.error || errorOrText instanceof Error);
    const text = errorOrText instanceof Error ? errorOrText.message : String(errorOrText ?? '');
    target.replaceChildren();
    target.classList.toggle('error', isError && Boolean(text));
    if (!text) return;

    const span = document.createElement('span');
    span.textContent = text;
    target.append(span);

    if (!isError) return;
    const action = classifyRecoveryAction(errorOrText);
    if (action === 'refresh' && options.onRefresh) {
        target.append(inlineAction('刷新同步', options.onRefresh));
    } else if (action === 'settings' && options.onOpenSettings) {
        target.append(inlineAction('打开模型设置', options.onOpenSettings));
    } else if (action === 'retry' && options.onRetry) {
        target.append(inlineAction('重试', options.onRetry));
    }
}

/**
 * Copies text to the clipboard with a safe textarea fallback.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyTextSafe(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch { /* Fall back to execCommand below. */ }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
}

/** @param {string} label @param {() => void} onClick */
function inlineAction(label, onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'status-action-btn';
    button.textContent = label;
    button.addEventListener('click', onClick);
    return button;
}
