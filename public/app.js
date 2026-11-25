// Links the native chat shell to the same-origin HTTP API and generic plugin mounts.
// Rendering never interprets server or user text as markup.
import { api, isAbortError } from './api.js';
import { createDesktopSync, desktopScope } from './desktop-sync.js';
import { createDialogManager } from './dialog-manager.js';
import { bindToolbarCharacterCreated, discoverExtensions, hasExtensions, updateDefaultModule, updateMessageActions, updateSidebar, updateToolbar } from './extensions.js';
import { copyTextSafe, renderStatus, showToast } from './feedback.js';
import { bindGettingStarted } from './guide.js';
import { sameSelection } from './mini.js';
import { createSettingsPanel } from './settings.js';
import { STARTER_ROLES } from './starter-roles.js';
import { activateCharacter, createChatState, isNearChatEnd } from './state.js';
import { requestThreadTurn, withRequestId } from './stream.js';
import { applyThreadCommit, pageSize, prependPage, readMessagePage } from './thread-state.js';

/** @typedef {import('./state.js').Character} Character */
/** @typedef {import('./state.js').CharacterSummary} CharacterSummary */
/** @typedef {import('./state.js').CommittedTurn} CommittedTurn */
/** @typedef {import('./thread-state.js').ThreadSummary} ThreadSummary */
/** @typedef {import('./thread-state.js').MessagePage} MessagePage */
/** @typedef {import('./state.js').Message} Message */
/** @typedef {import('./desktop-sync.js').DesktopSelection} DesktopSelection */
/** @typedef {{row: HTMLElement, text: HTMLParagraphElement, actions: HTMLDivElement}} Bubble */
/** @typedef {{user: Bubble|null, assistant: Bubble, output: string, previous: HTMLElement|null}} PendingTurn */

const list = $('characters');
const transcript = $('transcript');
const scroller = $('chat-scroll');
const jumpLatest = control('jump-latest', HTMLButtonElement);
const stopReplyButton = control('stop', HTMLButtonElement);
const message = control('message', HTMLTextAreaElement);
const dialog = control('character-dialog', HTMLDialogElement);
const resetDialog = control('reset-dialog', HTMLDialogElement);
const profileForm = control('profile-form', HTMLFormElement);
const sendForm = control('send-form', HTMLFormElement);
const search = control('character-search', HTMLInputElement);
const extensionPanel = $('extension-sidebar');
const toolbar = $('plugin-toolbar');
const defaultSidebar = $('default-character-sidebar');
const replacementSidebar = $('plugin-character-sidebar');
const replacementThreadSelector = $('plugin-thread-selector');
const threadPicker = control('thread-select', HTMLSelectElement);
const threadDialog = control('thread-dialog', HTMLDialogElement);
const messageDialog = control('message-dialog', HTMLDialogElement);
const removeDialog = control('remove-dialog', HTMLDialogElement);
const threadName = control('thread-name', HTMLInputElement);
const editText = control('edit-text', HTMLTextAreaElement);
const olderControls = $('older-controls');
const toastStack = $('toast-stack');
const deleteCharacterBtn = control('delete-character', HTMLButtonElement);
const buttonIds = [
    'save', 'cancel', 'close-profile', 'delete-character', 'confirm-reset', 'cancel-reset', 'close-reset',
    'cancel-thread', 'save-thread', 'cancel-message', 'save-message', 'cancel-remove', 'confirm-remove',
];
const editLimits = Object.freeze({ user: 8000, assistant: 32_000 });
const charactersPath = '/characters';
const selectedCharacterKey = 'write.character';
const themeKey = 'write.theme';
const draftsStorageKey = 'write.drafts.v1';
const mobile = matchMedia('(max-width: 780px)');
const desktopExtensions = matchMedia('(min-width: 1081px)');
const avatarTones = ['', 'tone-violet', 'tone-mint', 'tone-pink'];
const desktopDraftInterval = 50;

const drafts = loadDrafts();
const chatState = {
    model: createChatState(),
    /** @type {ThreadSummary[]} */
    threads: [],
    /** @type {MessagePage|null} */
    page: null,
    /** @type {{controller: AbortController, requestId: string|null}|null} */
    activeStream: null,
};
const navState = {
    seq: 0,
    /** @type {AbortController|null} */
    controller: null,
    /** @type {string|null} */
    pendingAgent: null,
    /** @type {string|null} */
    pendingCharacter: null,
};
const uiState = {
    busy: false,
    drawerOpen: false,
    extensionsOpen: desktopExtensions.matches,
    settingsUpdated: false,
};
const editState = {
    /** @type {string|null} */
    characterId: null,
    /** @type {{index: number, revision: string}|null} */
    message: null,
    /** @type {(() => Promise<void>)|null} */
    confirmOperation: null,
};
const dialogs = createDialogManager(
    [dialog, resetDialog, threadDialog, messageDialog, removeDialog],
    () => uiState.busy,
);
const desktopSync = createDesktopSync({
    message,
    transcript,
    getCurrent: () => chatState.model.current,
    getLastAssistantText: () => chatState.page?.messages.findLast(item => item.role === 'assistant')?.text,
    isStreaming: () => Boolean(chatState.activeStream),
    mutateTimeline,
    createDraftBubble: character => bubble(character, 'assistant', '', true),
    createThinkingIndicator: thinkingIndicator,
    onPendingNavigation: applyPendingNavigation,
});
const miniMode = desktopSync.miniMode;
if (miniMode) desktopSync.mountMini();

/** @param {string} text @param {'info'|'success'|'error'} [kind] */
const notify = (text, kind = 'info') => showToast(toastStack, text, kind);

setTheme(readPreference(themeKey) === 'dark');
bindEvents();
desktopSync.enableDesktopRelay();
document.addEventListener('DOMContentLoaded', desktopSync.enableDesktopRelay, { once: true });
const settingsPanel = createSettingsPanel(api, (settings, _previous, reloadExtensions, onboardingCompleted) => {
    uiState.settingsUpdated = true;
    gettingStarted.update(settings.modelAvailable);
    if (reloadExtensions && !miniMode) void discoverExtensions(refreshExtensions);
    navState.pendingAgent = settings.activeAgent;
    applyPendingNavigation();
    if (onboardingCompleted && !chatState.model.characters.length) focusStarterShowcase();
}, notify);
const gettingStarted = bindGettingStarted(settingsPanel.open, readPreference, writePreference);
renderPage();
void runNavigation(initialize).then(() => {
    if (miniMode && document.hasFocus()) desktopSync.focusMini();
    desktopSync.synchronize();
});
void settingsPanel.read().then(settings => {
    if (!uiState.settingsUpdated) gettingStarted.update(settings.modelAvailable);
}).catch(() => { /* Settings can be retried from the toolbar. */ });
if (!miniMode) void discoverExtensions(refreshExtensions).catch(() => {
    console.warn({ event: 'plugin_ui_registry_failed' });
});

/** @param {number} seq @param {AbortSignal} signal */
async function initialize(seq, signal) {
    const characters = /** @type {CharacterSummary[]} */ (await api(charactersPath, { signal }));
    if (isStaleNavigation(seq, signal)) return;
    chatState.model = createChatState(characters);
    const first = characters.find(character => character.id === readPreference(selectedCharacterKey)) ?? characters[0];
    if (first) await selectCharacter(first.id, false, !miniMode, seq, signal);
    else renderPage();
}

function bindEvents() {
    $('create').addEventListener('click', () => openProfile(null));
    $('edit').addEventListener('click', () => openProfile(chatState.model.current));
    $('agent-name').addEventListener('click', () => settingsPanel.open('model'));
    deleteCharacterBtn.addEventListener('click', confirmCharacterDeletion);
    for (const id of ['cancel', 'close-profile']) $(id).addEventListener('click', () => dialogs.close(dialog));
    for (const id of ['cancel-reset', 'close-reset']) $(id).addEventListener('click', () => dialogs.close(resetDialog));
    profileForm.addEventListener('input', updateProfileCounters);
    profileForm.addEventListener('submit', submitProfile);
    bindThreadControls();
    $('reset').addEventListener('click', () => {
        setStatus($('reset-error'));
        dialogs.open(resetDialog, $('reset'));
    });
    $('reset-form').addEventListener('submit', resetSession);
    search.addEventListener('input', () => { renderList(); controls(); });
    $('theme-toggle').addEventListener('click', () => {
        const dark = document.documentElement.dataset.theme !== 'dark';
        setTheme(dark);
        notify(dark ? '已切换至星夜深蓝主题' : '已切换至晴空浅蓝主题');
    });
    $('mobile-menu').addEventListener('click', () => setDrawer(!uiState.drawerOpen));
    bindToolbarCharacterCreated(toolbar, id => {
        navState.pendingCharacter = id;
        applyPendingNavigation();
    });
    replacementSidebar.addEventListener('write-select-character', event => {
        if (!(event instanceof CustomEvent) || !chatState.model.characters.some(item => item.id === event.detail)) return;
        void runNavigation((seq, signal) => selectCharacter(event.detail, false, true, seq, signal));
    });
    replacementThreadSelector.addEventListener('write-select-thread', event => {
        const id = chatState.model.current?.id;
        if (!id || !(event instanceof CustomEvent) || !chatState.threads.some(item => item.id === event.detail)) return;
        void runNavigation((seq, signal) => selectThread(id, event.detail, chatState.threads, false, true, seq, signal));
    });
    $('drawer-backdrop').addEventListener('click', () => setDrawer(false, true));
    mobile.addEventListener('change', () => setDrawer(false));
    desktopExtensions.addEventListener('change', () => { uiState.extensionsOpen = desktopExtensions.matches; updatePanels(); });
    $('toggle-extensions').addEventListener('click', () => {
        uiState.extensionsOpen = !uiState.extensionsOpen;
        if (uiState.extensionsOpen && uiState.drawerOpen) setDrawer(false, false);
        else updatePanels();
    });
    document.addEventListener('keydown', handleGlobalKeys);
    message.addEventListener('input', () => {
        autoGrowComposer();
        if (rememberDraft()) renderList();
        composerControls();
    });
    message.addEventListener('keydown', composerKeys);
    sendForm.addEventListener('submit', sendMessage);
    stopReplyButton.addEventListener('click', stopReply);
    scroller.addEventListener('scroll', updateTimelineJump, { passive: true });
    jumpLatest.addEventListener('click', () => { scroller.focus({ preventScroll: true }); scrollToLatest(); });
    const observer = new ResizeObserver(updateTimelineJump);
    observer.observe(scroller);
    observer.observe(transcript);
}

function bindThreadControls() {
    threadPicker.addEventListener('change', () => {
        const id = chatState.model.current?.id;
        const threadId = threadPicker.value;
        if (id && threadId) void runNavigation((seq, signal) => selectThread(id, threadId, chatState.threads, false, true, seq, signal));
    });
    $('thread-create').addEventListener('click', () => {
        threadName.value = '';
        setStatus($('thread-error'));
        dialogs.open(threadDialog, $('thread-create'));
        threadName.focus();
    });
    $('thread-form').addEventListener('submit', submitThread);
    $('thread-delete').addEventListener('click', confirmThreadDeletion);
    $('older').addEventListener('click', () => { void work(loadEarlier); });
    $('message-form').addEventListener('submit', submitMessageEdit);
    $('remove-form').addEventListener('submit', runRemoval);
    $('cancel-thread').addEventListener('click', () => dialogs.close(threadDialog));
    $('cancel-message').addEventListener('click', () => dialogs.close(messageDialog));
    $('cancel-remove').addEventListener('click', () => dialogs.close(removeDialog));
}

/** @param {string} id @returns {HTMLElement} */
function $(id) {
    const node = document.getElementById(id);
    if (!node) throw new Error('Missing chat shell element: ' + id);
    return node;
}

/** @template {HTMLElement} T @param {string} id @param {new (...args: never[]) => T} type @returns {T} */
function control(id, type) {
    const node = $(id);
    if (!(node instanceof type)) throw new Error('Incorrect chat shell element type: ' + id);
    return node;
}

/** @param {string} id */
function characterPath(id) {
    return charactersPath + '/' + encodeURIComponent(id);
}

/** @param {HTMLElement} target @param {unknown} [errorOrText] @param {boolean} [isError] */
function setStatus(target, errorOrText = '', isError = false) {
    renderStatus(target, errorOrText, {
        error: isError,
        onRefresh: () => {
            const current = chatState.model.current;
            if (current?.threadId) void work(() => selectThread(current.id, current.threadId));
        },
        onOpenSettings: () => settingsPanel.open('model'),
        onRetry: target === $('status')
            ? () => {
                if (!control('send', HTMLButtonElement).disabled) {
                    sendForm.requestSubmit();
                    return;
                }
                const current = chatState.model.current;
                const lastIndex = chatState.page && chatState.page.messages.length ? chatState.page.start + chatState.page.messages.length - 1 : -1;
                if (current && !uiState.busy && lastIndex >= 0 && canRegenerate(lastIndex)) {
                    void work(() => sendStreamingTurn(current, null));
                }
            }
            : undefined,
    });
}

function autoGrowComposer() {
    message.style.height = 'auto';
    message.style.height = Math.min(message.scrollHeight, 160) + 'px';
}

function controls() {
    const current = chatState.model.current;
    control('create', HTMLButtonElement).disabled = uiState.busy;
    control('edit', HTMLButtonElement).disabled = uiState.busy || !current;
    control('reset', HTMLButtonElement).disabled = uiState.busy || !(current?.sessionId || chatState.page?.total);
    threadPicker.disabled = uiState.busy || !current;
    threadPicker.value = current?.threadId ?? '';
    control('thread-create', HTMLButtonElement).disabled = uiState.busy || !current;
    control('thread-delete', HTMLButtonElement).disabled = uiState.busy || chatState.threads.length < 2;
    control('older', HTMLButtonElement).disabled = uiState.busy || !chatState.page?.start;
    updateMessageControls();
    composerControls();
    for (const id of buttonIds) control(id, HTMLButtonElement).disabled = uiState.busy;
    for (const button of list.querySelectorAll('button')) button.disabled = uiState.busy;
    for (const button of transcript.querySelectorAll('button.starter-action')) {
        if (button instanceof HTMLButtonElement) button.disabled = uiState.busy;
    }
}

function composerControls() {
    const current = chatState.model.current;
    const send = control('send', HTMLButtonElement);
    send.hidden = Boolean(chatState.activeStream);
    send.disabled = uiState.busy || !current || !message.value.trim();
    stopReplyButton.hidden = !chatState.activeStream;
    stopReplyButton.disabled = !chatState.activeStream || chatState.activeStream.controller.signal.aborted;
    message.disabled = uiState.busy || !current;
    $('message-count').textContent = message.value.length + ' / ' + message.maxLength;
    desktopSync.focusIfPending();
}

function beginNavigation() {
    const seq = ++navState.seq;
    navState.controller?.abort();
    const controller = new AbortController();
    navState.controller = controller;
    return { seq, signal: controller.signal };
}

/** @param {number} seq @param {AbortSignal} signal */
function isStaleNavigation(seq, signal) {
    return seq !== navState.seq || signal.aborted;
}

/** @param {(seq: number, signal: AbortSignal) => Promise<void>} task @param {HTMLElement} [target] */
async function runNavigation(task, target = $('status')) {
    if (uiState.busy) return;
    const { seq, signal } = beginNavigation();
    setStatus(target);
    try {
        await task(seq, signal);
    } catch (error) {
        if (isAbortError(error) || isStaleNavigation(seq, signal)) return;
        setStatus(target, error instanceof Error ? error : '本地服务出错。', true);
    } finally {
        if (seq === navState.seq) navState.controller = null;
    }
}

/** @param {() => void|Promise<void>} task @param {HTMLElement} [target] */
async function work(task, target = $('status')) {
    if (uiState.busy) return;
    ++navState.seq;
    navState.controller?.abort();
    navState.controller = null;
    uiState.busy = true;
    setStatus(target);
    controls();
    try {
        await task();
    } catch (error) {
        setStatus(target, error instanceof Error ? error : '本地服务出错。', true);
    } finally {
        uiState.busy = false;
        controls();
        applyPendingNavigation();
    }
}

function applyPendingNavigation() {
    if (uiState.busy) return;
    const created = navState.pendingCharacter;
    if (created) {
        navState.pendingCharacter = null;
        void work(() => selectCreatedCharacter(created));
        return;
    }
    const navigation = desktopSync.takePendingNavigation();
    if (navigation) {
        const current = desktopScope(chatState.model.current);
        if (!sameSelection(current, navigation) || current?.revision !== navigation.revision) {
            void runNavigation(async (seq, signal) => {
                const available = /** @type {ThreadSummary[]} */ (await api(threadsPath(navigation.characterId), { signal }));
                if (isStaleNavigation(seq, signal)) return;
                if (available.some(thread => thread.id === navigation.threadId)) {
                    await selectThread(navigation.characterId, navigation.threadId, available, false, false, seq, signal);
                }
            }).then(() => { if (miniMode && document.hasFocus()) desktopSync.focusMini(); });
            return;
        }
    }
    if (!navState.pendingAgent) return;
    const current = chatState.model.current;
    const agent = navState.pendingAgent;
    navState.pendingAgent = null;
    if (current && current.provider !== agent) {
        void runNavigation((seq, signal) => selectCharacter(current.id, false, true, seq, signal));
    }
}

/** @param {string} id */
async function selectCreatedCharacter(id) {
    const { seq, signal } = beginNavigation();
    const characters = /** @type {CharacterSummary[]} */ (await api(charactersPath, { signal }));
    if (isStaleNavigation(seq, signal)) return;
    chatState.model = { ...chatState.model, characters };
    if (characters.some(item => item.id === id)) {
        search.value = '';
        await selectCharacter(id, true, true, seq, signal);
    } else renderList();
}

function renderPage() {
    renderList();
    renderThreadPicker();
    renderChat();
    renderExtensionModules();
    controls();
}

function renderList() {
    const query = search.value.trim().toLowerCase();
    const matches = chatState.model.characters.filter(({ name }) => name.toLowerCase().includes(query));
    list.replaceChildren();
    if (!matches.length) list.append(element('p', 'empty-hint', query ? '找不到匹配的角色' : '还没有角色，先选一位或新建吧。'));
    for (const character of matches) list.append(contact(character));
}

/** @param {CharacterSummary} character */
function contact({ id, name }) {
    const selected = chatState.model.current?.id === id;
    const button = element('button', 'character-item' + (selected ? ' is-selected' : ''));
    button.type = 'button';
    button.setAttribute('aria-pressed', String(selected));
    const picture = element('span', 'avatar-wrap');
    picture.append(avatar(name, id), element('span', 'avatar-online-dot'));
    const meta = element('span', 'character-meta');
    const row = element('span', 'character-row');
    row.append(element('span', 'character-name', name));
    if (hasCharacterDraft(id)) row.append(element('span', 'character-tag character-draft-tag', '草稿'));
    meta.append(row);
    if (selected) meta.append(element('span', 'character-preview', '当前对话'));
    button.append(picture, meta);
    button.addEventListener('click', () => {
        if (selected) setDrawer(false, false);
        else void runNavigation((seq, signal) => selectCharacter(id, false, true, seq, signal));
    });
    return button;
}

function renderThreadPicker() {
    threadPicker.replaceChildren();
    for (const { id, name } of chatState.threads) {
        const option = element('option', '', name);
        option.value = id;
        threadPicker.append(option);
    }
}

function renderChat() {
    const current = chatState.model.current;
    renderChatHeader();
    transcript.replaceChildren();
    desktopSync.clearPeerDraft();
    if (!current || !chatState.page) {
        transcript.append(chatState.model.characters.length ? element('p', 'empty-hint', '选择一个角色，开始对话。') : starterShowcase());
        updateTimelineJump();
        return;
    }
    transcript.append(messageRows(current, chatState.page));
    scrollToLatest();
}

function starterShowcase() {
    const wrap = element('section', 'starter-showcase');
    wrap.append(
        element('h2', 'starter-heading', '快速开始你的第一场对话'),
        element('p', 'starter-sub', '一键领养一位示例角色立刻体验，或点击右上角「新建角色」定制专属人设。'),
    );
    const grid = element('div', 'starter-grid');
    for (const role of STARTER_ROLES) {
        const card = element('article', 'starter-card');
        card.append(
            element('span', 'panel-title-badge', role.badge),
            element('h3', 'starter-title', role.name),
            element('p', 'starter-summary', role.summary),
        );
        const btn = element('button', 'btn btn-primary starter-action', '一键创建并开聊');
        btn.type = 'button';
        btn.addEventListener('click', () => void work(async () => {
            const created = /** @type {Character} */ (await api(charactersPath, {
                method: 'POST',
                data: { name: role.name, description: role.description, greeting: role.greeting },
            }));
            await selectCreatedCharacter(created.id);
            notify('已创建角色「' + created.name + '」', 'success');
            if (!message.disabled && !mobile.matches) message.focus({ preventScroll: true });
        }));
        card.append(btn);
        grid.append(card);
    }
    const customBtn = element('button', 'btn btn-secondary starter-action', '＋ 自定义新建角色');
    customBtn.type = 'button';
    customBtn.addEventListener('click', () => openProfile(null));
    wrap.append(grid, customBtn);
    return wrap;
}

/** @param {Character} character @param {MessagePage} part */
function messageRows(character, part) {
    const rows = document.createDocumentFragment();
    if (part.start === 0 && character.greeting) rows.append(bubble(character, 'assistant', character.greeting).row);
    for (const [offset, item] of part.messages.entries()) {
        const index = part.start + offset;
        const view = bubble(character, item.role, item.text);
        showCommitted(view, character, item, index);
        rows.append(view.row);
    }
    return rows;
}

function renderChatHeader() {
    const current = chatState.model.current;
    $('title').textContent = current?.name ?? '角色对话';
    $('agent-name').hidden = !current?.provider;
    $('agent-name').textContent = current?.provider ? current.provider + ' ▾' : '';
    $('subtitle').textContent = !current ? '请选择角色' : current.sessionId ? 'SESSION // 已连接' : 'SESSION // 新会话';
    $('turn-count').textContent = (chatState.page?.total ?? 0) + ' 条记录';
    $('header-avatar').className = avatarClasses(current?.id);
    $('header-avatar').textContent = initial(current?.name);
    $('conversation-tools').hidden = !current;
    $('dossier-description').textContent = current?.description ?? '';
    const remaining = chatState.page?.start ?? 0;
    olderControls.hidden = !remaining;
    if (remaining) control('older', HTMLButtonElement).textContent = '加载更早记录 · 还有 ' + remaining + ' 条';
}

function renderExtensionModules() {
    if (miniMode) return;
    const id = chatState.model.current?.id ?? null;
    const thread = chatState.model.current?.threadId ?? null;
    updateDefaultModule('character-sidebar', defaultSidebar, replacementSidebar, id, thread);
    updateDefaultModule('thread-selector', $('default-thread-selector'), replacementThreadSelector, id, thread);
    updateDefaultModule('main-view', $('default-main-view'), $('plugin-main-view'), id, thread);
    updateToolbar(toolbar, id, thread);
    updateSidebar(extensionPanel, id, thread);
    updatePanels();
}

function refreshExtensions() {
    const current = chatState.model.current;
    renderExtensionModules();
    if (!current || !chatState.page) return;
    mutateTimeline(() => {
        for (const container of transcript.querySelectorAll('div[data-message-index]')) {
            const node = /** @type {HTMLDivElement} */ (container);
            const index = Number(node.dataset.messageIndex);
            const item = chatState.page?.messages[index - chatState.page.start];
            if (item) attachActions(node, current, item, index);
        }
    });
}

/** @param {HTMLDivElement} container @param {Character} character @param {Message} item @param {number} index */
function attachActions(container, character, item, index) {
    container.dataset.messageIndex = String(index);
    updateMessageActions(container, character.id, { role: item.role, text: item.text, index }, character.threadId ?? null);
}

/** @param {Bubble} view @param {Character} character @param {Message} item @param {number} index */
function showCommitted(view, character, item, index) {
    view.text.textContent = item.text;
    view.row.classList.remove('is-pending', 'is-thinking');
    view.row.dataset.messageOrdinal = String(index);
    attachActions(view.actions, character, item, index);
    const tools = element('div', 'message-tools');
    let copyTimer = 0;
    const copyButton = actionButton('复制', '复制第 ' + (index + 1) + ' 条消息', async () => {
        const ok = await copyTextSafe(item.text);
        notify(ok ? '已复制到剪贴板' : '复制失败，请手动选中复制', ok ? 'success' : 'error');
        if (!ok) return;
        copyButton.textContent = '已复制';
        window.clearTimeout(copyTimer);
        copyTimer = window.setTimeout(() => { copyButton.textContent = '复制'; }, 1500);
    });
    tools.append(copyButton);
    tools.append(actionButton('编辑', '编辑第 ' + (index + 1) + ' 条消息', () => openMessageEdit(index)));
    tools.append(actionButton('回退', '从第 ' + (index + 1) + ' 条消息回退', () => confirmTruncation(index)));
    if (item.role === 'assistant') {
        const regenerate = actionButton('重抽', '重新生成最后回复', () => {
            if (canRegenerate(index)) void work(() => sendStreamingTurn(character, null));
        });
        regenerate.dataset.regenerate = String(index);
        regenerate.hidden = !canRegenerate(index);
        tools.append(regenerate);
    }
    view.actions.before(tools);
}

/** @param {string} text @param {string} accessibleName @param {() => void|Promise<void>} run */
function actionButton(text, accessibleName, run) {
    const button = element('button', 'message-action-button', text);
    button.type = 'button';
    button.dataset.messageAction = '';
    button.setAttribute('aria-label', accessibleName);
    button.addEventListener('click', () => { void run(); });
    return button;
}

function updateMessageControls() {
    for (const button of transcript.querySelectorAll('button[data-message-action]')) {
        if (!(button instanceof HTMLButtonElement)) continue;
        button.disabled = uiState.busy;
        if (button.dataset.regenerate !== undefined) button.hidden = !canRegenerate(Number(button.dataset.regenerate));
    }
}

/** @param {number} index */
function canRegenerate(index) {
    return chatState.page?.total === index + 1
        && chatState.page.messages.at(-1)?.role === 'assistant' && chatState.page.messages.at(-2)?.role === 'user';
}

function scrollToLatest() {
    scroller.scrollTop = scroller.scrollHeight;
    updateTimelineJump();
}

function updateTimelineJump() {
    jumpLatest.hidden = !chatState.model.current || isNearChatEnd(scroller);
}

/** @param {() => void} mutate */
function mutateTimeline(mutate) {
    const followTail = isNearChatEnd(scroller);
    mutate();
    if (followTail) scrollToLatest();
    else updateTimelineJump();
}

/** @param {Character} character @param {Message['role']} role @param {string} text @param {boolean} [isPending] @returns {Bubble} */
function bubble(character, role, text, isPending = false) {
    const user = role === 'user';
    const row = element('article', 'message-row ' + (user ? 'is-user' : 'is-assistant') + (isPending ? ' is-pending' : ''));
    const label = user ? '你' : character.name;
    const content = element('div', 'message-content');
    const body = element('p', 'message-bubble', text);
    const actions = element('div', 'message-actions');
    content.append(element('div', 'message-sender', label), body, actions);
    row.append(avatar(label, user ? '' : character.id), content);
    return { row, text: body, actions };
}

function updatePanels() {
    const enabled = Boolean(chatState.model.current && hasExtensions('sidebar'));
    const visible = enabled && uiState.extensionsOpen;
    const toggle = $('toggle-extensions');
    extensionPanel.hidden = !visible;
    toggle.hidden = !enabled;
    toggle.classList.toggle('is-active', visible);
    toggle.setAttribute('aria-expanded', String(visible));
    const sidebar = $('sidebar');
    sidebar.hidden = defaultSidebar.hidden && replacementSidebar.hidden;
    if (sidebar.hidden) uiState.drawerOpen = false;
    $('mobile-menu').hidden = sidebar.hidden;
    sidebar.classList.toggle('is-mobile-open', uiState.drawerOpen);
    sidebar.inert = mobile.matches && !uiState.drawerOpen;
    $('drawer-backdrop').classList.toggle('is-open', uiState.drawerOpen);
    $('mobile-menu').setAttribute('aria-expanded', String(uiState.drawerOpen));
}

/** @param {boolean} open @param {boolean} [restore] */
function setDrawer(open, restore = false) {
    uiState.drawerOpen = open && mobile.matches;
    if (uiState.drawerOpen && !desktopExtensions.matches) uiState.extensionsOpen = false;
    updatePanels();
    if (uiState.drawerOpen) (defaultSidebar.hidden ? replacementSidebar : search).focus();
    else if (restore && mobile.matches) $('mobile-menu').focus();
}

/** @param {KeyboardEvent} event */
function handleGlobalKeys(event) {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        if (miniMode || document.querySelector('dialog[open]') || defaultSidebar.hidden) return;
        event.preventDefault();
        if (mobile.matches && !uiState.drawerOpen) setDrawer(true);
        search.focus({ preventScroll: true });
        search.select();
        return;
    }
    if (event.key === 'Escape') closeOnEscape(event);
}

/** @param {KeyboardEvent} event */
function closeOnEscape(event) {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (miniMode && 'writeDesktop' in document.documentElement.dataset && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        desktopSync.miniAction('hide-mini');
        return;
    }
    if (document.activeElement === search && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        if (search.value) {
            search.value = '';
            renderList();
            controls();
        }
        if (uiState.drawerOpen) setDrawer(false, true);
        else if (!message.disabled) message.focus({ preventScroll: true });
        else search.blur();
        return;
    }
    if (uiState.drawerOpen) setDrawer(false, true);
    else if (uiState.extensionsOpen && !extensionPanel.hidden && !desktopExtensions.matches) {
        uiState.extensionsOpen = false;
        updatePanels();
        $('toggle-extensions').focus();
    }
}

/** @param {string} id */
function threadsPath(id) { return characterPath(id) + '/threads'; }

/** @param {string} id @param {string} threadId */
function threadPath(id, threadId) { return threadsPath(id) + '/' + encodeURIComponent(threadId); }

/** @param {string} id @param {string} threadId @param {number} [before] */
function historyPath(id, threadId, before) {
    return threadPath(id, threadId) + '/messages?limit=' + pageSize + (before === undefined ? '' : '&before=' + before);
}

/**
 * @param {string} id
 * @param {boolean} [moveToTop]
 * @param {boolean} [announceDesktop]
 * @param {number} [seq]
 * @param {AbortSignal} [signal]
 */
async function selectCharacter(id, moveToTop = false, announceDesktop = true, seq = navState.seq, signal) {
    const available = /** @type {ThreadSummary[]} */ (await api(threadsPath(id), { signal }));
    if (seq !== navState.seq || signal?.aborted) return;
    const threadId = preferredThread(id, available);
    if (!threadId) throw new Error('这个角色没有可用的剧情线。');
    await selectThread(id, threadId, available, moveToTop, announceDesktop, seq, signal);
}

/** @param {string} id @param {ThreadSummary[]} available */
function preferredThread(id, available) {
    const preferred = readPreference('write.thread.' + id);
    return available.find(thread => thread.id === preferred)?.id ?? available[0]?.id;
}

/**
 * @param {string} id
 * @param {string} threadId
 * @param {ThreadSummary[]} [available]
 * @param {boolean} [moveToTop]
 * @param {boolean} [announceDesktop]
 * @param {number} [seq]
 * @param {AbortSignal} [signal]
 */
async function selectThread(id, threadId, available = chatState.threads, moveToTop = false, announceDesktop = true, seq = navState.seq, signal) {
    const { character, latest } = await readThread(id, threadId, signal);
    if (seq !== navState.seq || signal?.aborted) return;
    rememberDraft();
    if (chatState.model.current?.id !== id) control('dossier', HTMLDetailsElement).open = false;
    chatState.threads = available;
    chatState.page = latest;
    chatState.model = activateCharacter(chatState.model, character, moveToTop);
    message.value = drafts.get(draftKey(id, threadId)) ?? '';
    autoGrowComposer();
    writePreference(selectedCharacterKey, id);
    writePreference('write.thread.' + id, threadId);
    renderPage();
    if (uiState.drawerOpen) setDrawer(false, false);
    desktopSync.updateDesktopSelection(announceDesktop);
}

/** @param {string} id @param {string} threadId @param {AbortSignal} [signal] */
async function readThread(id, threadId, signal) {
    for (let attempt = 0; attempt < 2; ++attempt) {
        const [meta, slice] = await Promise.all([
            api(threadPath(id, threadId), { signal }),
            api(historyPath(id, threadId), { signal }),
        ]);
        const character = /** @type {Character} */ (meta);
        const latest = readMessagePage(slice);
        if (character?.id === id && character.threadId === threadId
            && character.revision === latest.revision && latest.start + latest.messages.length === latest.total) return { character, latest };
    }
    throw new Error('剧情线已改变。请重新选择或刷新。');
}

/** @param {string} id @param {string} threadId */
function draftKey(id, threadId) { return id + ':' + threadId; }

/** @returns {Map<string, string>} */
function loadDrafts() {
    /** @type {Map<string, string>} */
    const map = new Map();
    try {
        const raw = sessionStorage.getItem(draftsStorageKey);
        if (!raw) return map;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
        for (const [key, value] of Object.entries(parsed)) {
            if (typeof value === 'string' && value.trim()) map.set(key, value);
        }
    } catch { /* sessionStorage is optional. */ }
    return map;
}

function persistDrafts() {
    try {
        if (drafts.size) sessionStorage.setItem(draftsStorageKey, JSON.stringify(Object.fromEntries(drafts)));
        else sessionStorage.removeItem(draftsStorageKey);
    } catch { /* sessionStorage is optional. */ }
}

/** @param {string} id */
function hasCharacterDraft(id) {
    const prefix = id + ':';
    for (const key of drafts.keys()) {
        if (key.startsWith(prefix)) return true;
    }
    return false;
}

/** @returns {boolean} True when draft presence changed for the active character/thread. */
function rememberDraft() {
    const current = chatState.model.current;
    if (!current?.threadId) return false;
    const key = draftKey(current.id, current.threadId);
    const had = drafts.has(key);
    if (message.value.trim()) drafts.set(key, message.value);
    else drafts.delete(key);
    const has = drafts.has(key);
    if (had !== has || has) persistDrafts();
    return had !== has;
}

async function loadEarlier() {
    const current = chatState.model.current;
    const before = chatState.page;
    if (!current?.threadId || !before?.start) return;
    const expectedSeq = navState.seq;
    const olderButton = control('older', HTMLButtonElement);
    olderButton.disabled = true;
    olderButton.textContent = '正在加载更早记录…';
    try {
        const earlier = readMessagePage(await api(historyPath(current.id, current.threadId, before.start)));
        if (expectedSeq !== navState.seq || chatState.model.current?.id !== current.id || chatState.model.current?.threadId !== current.threadId) return;
        const joined = prependPage(before, earlier);
        if (!joined) {
            await selectThread(current.id, current.threadId);
            notify('剧情线已在别处更新，已自动刷新');
            return;
        }
        const firstExisting = transcript.firstElementChild;
        const beforeTop = firstExisting instanceof HTMLElement ? firstExisting.getBoundingClientRect().top : 0;
        const fallbackAnchor = scroller.scrollTop - scroller.scrollHeight;
        chatState.page = joined;
        transcript.prepend(messageRows(current, earlier));
        renderChatHeader();
        if (firstExisting instanceof HTMLElement && firstExisting.isConnected) {
            scroller.scrollTop += firstExisting.getBoundingClientRect().top - beforeTop;
        } else {
            scroller.scrollTop = scroller.scrollHeight + fallbackAnchor;
        }
        updateTimelineJump();
    } finally {
        renderChatHeader();
    }
}

/** @param {SubmitEvent} event */
function submitThread(event) {
    event.preventDefault();
    const current = chatState.model.current;
    if (!current) return;
    void work(async () => {
        const created = /** @type {ThreadSummary} */ (await api(threadsPath(current.id), {
            method: 'POST', data: { name: threadName.value },
        }));
        await selectThread(current.id, created.id, [...chatState.threads, created]);
        dialogs.close(threadDialog);
        setDrawer(false, false);
        notify('已新建剧情线「' + created.name + '」', 'success');
    }, $('thread-error'));
}

function confirmThreadDeletion() {
    const current = chatState.model.current;
    const threadId = current?.threadId;
    if (!current || !threadId || chatState.threads.length < 2) return;
    const name = chatState.threads.find(thread => thread.id === threadId)?.name ?? '当前剧情线';
    openRemoval('删除剧情线？', '将删除「' + name + '」及其聊天记录，不影响其他剧情线。', async () => {
        await api(threadPath(current.id, threadId), { method: 'DELETE' });
        const available = /** @type {ThreadSummary[]} */ (await api(threadsPath(current.id)));
        const next = preferredThread(current.id, available);
        if (!next) throw new Error('没有可用的剧情线，请刷新核对。');
        if (drafts.delete(draftKey(current.id, threadId))) persistDrafts();
        await selectThread(current.id, next, available);
        notify('已删除剧情线', 'success');
    }, $('thread-delete'));
}

function confirmCharacterDeletion() {
    const id = editState.characterId;
    if (!id || uiState.busy) return;
    const targetName = chatState.model.characters.find(c => c.id === id)?.name ?? '该角色';
    dialogs.close(dialog, { skipRestore: true });
    openRemoval('删除角色？', '将永久删除「' + targetName + '」及其全部剧情线与聊天记录，此操作不可撤销。', async () => {
        await api(characterPath(id), { method: 'DELETE' });
        let changed = false;
        for (const key of [...drafts.keys()]) {
            if (key.startsWith(id + ':') && drafts.delete(key)) changed = true;
        }
        if (changed) persistDrafts();
        const characters = /** @type {CharacterSummary[]} */ (await api(charactersPath));
        chatState.model = createChatState(characters);
        chatState.threads = [];
        chatState.page = null;
        if (characters[0]) await selectCharacter(characters[0].id, false, !miniMode);
        else renderPage();
        notify('已删除角色「' + targetName + '」', 'success');
    }, $('create'), $('edit'));
}

/** @param {number} index */
function openMessageEdit(index) {
    const item = chatState.page?.messages[index - chatState.page.start];
    if (uiState.busy || !chatState.page || !item) return;
    editState.message = { index, revision: chatState.page.revision };
    editText.maxLength = editLimits[item.role];
    editText.value = item.text;
    setStatus($('message-error'));
    dialogs.open(messageDialog, message);
    editText.focus();
}

/** @param {SubmitEvent} event */
function submitMessageEdit(event) {
    event.preventDefault();
    const current = chatState.model.current;
    const editing = editState.message;
    if (!current?.threadId || !editing) return;
    void work(async () => {
        await api(threadPath(current.id, current.threadId) + '/messages/' + editing.index, {
            method: 'PATCH', data: { text: editText.value, revision: editing.revision },
        });
        await selectThread(current.id, current.threadId);
        const refreshedEdit = transcript.querySelector(
            '[data-message-ordinal="' + editing.index + '"] .message-action-button[aria-label^="编辑"]',
        );
        if (refreshedEdit instanceof HTMLElement) dialogs.setOpener(messageDialog, refreshedEdit, message);
        dialogs.close(messageDialog);
        notify('消息已编辑', 'success');
    }, $('message-error'));
}

/** @param {number} index */
function confirmTruncation(index) {
    const current = chatState.model.current;
    const threadId = current?.threadId;
    if (uiState.busy || !current || !threadId || !chatState.page) return;
    const { revision } = chatState.page;
    openRemoval('回退剧情？', '将删除第 ' + (index + 1) + ' 条消息以及之后的记录。', async () => {
        await api(threadPath(current.id, threadId) + '/messages/' + index
            + '?revision=' + encodeURIComponent(revision), { method: 'DELETE' });
        await selectThread(current.id, threadId);
        notify('剧情已回退', 'success');
    }, message);
}

/**
 * @param {string} title
 * @param {string} detail
 * @param {() => Promise<void>} run
 * @param {HTMLElement|null} [fallback]
 * @param {HTMLElement|null} [opener]
 */
function openRemoval(title, detail, run, fallback = null, opener = document.activeElement instanceof HTMLElement ? document.activeElement : null) {
    $('remove-title').textContent = title;
    $('remove-detail').textContent = detail;
    setStatus($('remove-error'));
    editState.confirmOperation = run;
    dialogs.open(removeDialog, fallback, opener);
    $('cancel-remove').focus();
}

/** @param {SubmitEvent} event */
function runRemoval(event) {
    event.preventDefault();
    const run = editState.confirmOperation;
    if (!run) return;
    void work(async () => {
        await run();
        dialogs.close(removeDialog);
        editState.confirmOperation = null;
    }, $('remove-error'));
}

function updateProfileCounters() {
    /** @type {Array<[string, string, number]>} */
    const map = [
        ['name', 'profile-name-count', 50],
        ['description', 'profile-desc-count', 4000],
        ['greeting', 'profile-greeting-count', 1000],
    ];
    for (const [fieldName, counterId, limit] of map) {
        const field = profileForm.elements.namedItem(fieldName);
        if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
            $(counterId).textContent = field.value.length + ' / ' + limit;
        }
    }
}

/** @param {Character|null} character */
function openProfile(character) {
    editState.characterId = character?.id ?? null;
    $('dialog-title').textContent = editState.characterId ? '编辑角色' : '新建角色';
    deleteCharacterBtn.hidden = !editState.characterId;
    /** @type {Array<'name'|'description'|'greeting'>} */
    const fields = ['name', 'description', 'greeting'];
    for (const name of fields) {
        const field = profileForm.elements.namedItem(name);
        if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.value = character?.[name] ?? '';
    }
    updateProfileCounters();
    setStatus($('dialog-error'));
    dialogs.open(dialog, editState.characterId ? $('edit') : $('create'));
}

/** @param {SubmitEvent} event */
function submitProfile(event) {
    event.preventDefault();
    const id = editState.characterId;
    const data = Object.fromEntries(new FormData(profileForm));
    void work(async () => {
        const profile = /** @type {Character} */ (await api(id ? characterPath(id) : charactersPath, {
            method: id ? 'PUT' : 'POST', data,
        }));
        if (id && chatState.model.current?.threadId) await selectThread(id, chatState.model.current.threadId, chatState.threads, true);
        else await selectCharacter(profile.id, true);
        dialogs.close(dialog);
        setDrawer(false, false);
        notify(id ? '角色人设已更新' : '已创建角色「' + profile.name + '」', 'success');
    }, $('dialog-error'));
}

/** @param {Event} event */
function resetSession(event) {
    event.preventDefault();
    const current = chatState.model.current;
    if (!current?.threadId) return;
    void work(async () => {
        await api(threadPath(current.id, current.threadId) + '/session', { method: 'DELETE' });
        await selectThread(current.id, current.threadId, chatState.threads, true);
        dialogs.close(resetDialog);
        notify('已开始新会话', 'success');
    }, $('reset-error'));
}

/** @param {KeyboardEvent} event */
function composerKeys(event) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowUp' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
        && !uiState.busy && !message.value && chatState.page) {
        for (let i = chatState.page.messages.length - 1; i >= 0; --i) {
            if (chatState.page.messages[i].role === 'user') {
                event.preventDefault();
                openMessageEdit(chatState.page.start + i);
                return;
            }
        }
        return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (!control('send', HTMLButtonElement).disabled) sendForm.requestSubmit();
}

/** @param {SubmitEvent} event */
function sendMessage(event) {
    event.preventDefault();
    const character = chatState.model.current;
    const text = message.value.trim();
    if (!character || !text || uiState.busy) return;
    void work(() => sendStreamingTurn(character, text)).then(() => {
        if ([document.body, stopReplyButton, $('send')].some(node => node === document.activeElement)) {
            message.focus({ preventScroll: true });
        }
    });
}

/** @param {Character} character @param {string|null} text Null regenerates the last reply. */
async function sendStreamingTurn(character, text) {
    const current = chatState.page;
    const threadId = character.threadId;
    if (!current || !threadId) return;
    const regenerate = text === null;
    const request = { controller: new AbortController(), requestId: /** @type {string|null} */ (null) };
    const scope = desktopSync.hasRelay() ? desktopScope(character) : null;
    const turnId = scope ? crypto.randomUUID() : '';
    let draftTimer = 0;
    /** @param {import('./mini.js').Reply['stage']} stage @param {string} [replyText] @param {DesktopSelection|null} [target] */
    function share(stage, replyText = '', target = scope) {
        if (target && turnId) desktopSync.reply({ stage, scope: target, text: replyText, turnId });
    }
    const view = appendPendingTurn(character, text);
    const route = '/api' + threadPath(character.id, threadId) + '/messages' + (regenerate ? '/regenerate' : '') + '/stream';
    chatState.activeStream = request;
    controls();
    setStatus($('status'), regenerate ? '正在重新生成回复…' : '等待回复…');
    share('draft');
    let rendered = false;
    try {
        const turn = await requestThreadTurn(route, {
            revision: current.revision, ...(text === null ? {} : { message: text }),
        }, {
            threadId,
            mode: regenerate ? 'regenerate' : 'pair',
            signal: request.controller.signal,
            onRequestId: id => { request.requestId = id; },
            onDelta: delta => {
                if (request.controller.signal.aborted) return;
                appendDelta(view, delta);
                if (turnId && !draftTimer) draftTimer = setTimeout(() => {
                    draftTimer = 0;
                    if (!request.controller.signal.aborted) share('draft', view.output);
                }, desktopDraftInterval);
            },
        });
        chatState.activeStream = null;
        controls();
        const next = applyThreadCommit(current, turn, regenerate);
        if (!regenerate) {
            message.value = '';
            autoGrowComposer();
            if (drafts.delete(draftKey(character.id, threadId))) persistDrafts();
        }
        if (!next || turn.provider !== character.provider) {
            await selectThread(character.id, threadId, chatState.threads, true);
        } else {
            chatState.page = next;
            const updated = { ...character, sessionId: turn.sessionId, revision: next.revision, updatedAt: turn.updatedAt };
            chatState.model = activateCharacter(chatState.model, updated, true);
            finishPendingTurn(view, updated, turn, regenerate ? current.total - 1 : current.total);
            renderList();
            renderChatHeader();
        }
        rendered = true;
        clearTimeout(draftTimer);
        share('commit', turn.messages.at(-1)?.text ?? '', desktopScope(chatState.model.current));
        setStatus($('status'), '');
    } catch (error) {
        if (!request.controller.signal.aborted) throw error;
        setStatus($('status'), withRequestId(regenerate ? '已停止重抽，保留原回复。' : '已停止本轮，输入已保留。', request.requestId));
    } finally {
        chatState.activeStream = null;
        clearTimeout(draftTimer);
        if (!rendered) share('cancel');
        if (!rendered) mutateTimeline(() => {
            view.user?.row.remove();
            view.assistant.row.remove();
            if (view.previous) view.previous.hidden = false;
        });
    }
}

/** @param {Character} character @param {string|null} text @returns {PendingTurn} */
function appendPendingTurn(character, text) {
    const user = text === null ? null : bubble(character, 'user', text, true);
    const assistant = bubble(character, 'assistant', '', true);
    assistant.row.classList.add('is-thinking');
    assistant.text.replaceChildren(thinkingIndicator());
    const index = (chatState.page?.total ?? 0) - 1;
    const previous = text === null
        ? /** @type {HTMLElement|null} */ (transcript.querySelector('[data-message-ordinal="' + index + '"]')) : null;
    mutateTimeline(() => {
        if (previous) previous.hidden = true;
        if (user) transcript.append(user.row);
        transcript.append(assistant.row);
    });
    return { user, assistant, previous, output: '' };
}

/** @returns {HTMLSpanElement} */
function thinkingIndicator() {
    const dots = element('span', 'thinking-dots');
    dots.setAttribute('aria-label', '正在思考回复');
    for (let i = 0; i < 3; ++i) dots.append(element('span', 'thinking-dot'));
    return dots;
}

/** @param {PendingTurn} view @param {string} delta */
function appendDelta(view, delta) {
    if (!delta) return;
    if (!view.output) {
        setStatus($('status'), '正在接收回复…');
        view.assistant.row.classList.remove('is-thinking');
    }
    view.output += delta;
    mutateTimeline(() => { view.assistant.text.textContent = view.output; });
}

/** @param {PendingTurn} view @param {Character} character @param {CommittedTurn} turn @param {number} index */
function finishPendingTurn(view, character, turn, index) {
    mutateTimeline(() => {
        view.previous?.remove();
        const bubbles = view.user ? [view.user, view.assistant] : [view.assistant];
        for (const [offset, row] of bubbles.entries()) showCommitted(row, character, turn.messages[offset], index + offset);
    });
}

function stopReply() {
    if (!chatState.activeStream || chatState.activeStream.controller.signal.aborted) return;
    chatState.activeStream.controller.abort();
    setStatus($('status'), '正在停止回复…');
    controls();
}

function focusStarterShowcase() {
    const starterButton = transcript.querySelector('.starter-action');
    if (starterButton instanceof HTMLElement) {
        starterButton.scrollIntoView({ block: 'nearest' });
        starterButton.focus({ preventScroll: true });
    }
}

/** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} className @param {string} [text] @returns {HTMLElementTagNameMap[T]} */
function element(tag, className, text) {
    const node = document.createElement(tag);
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

/** @param {string} [name] */
function initial(name) { return name ? Array.from(name)[0] : '猫'; }

/** @param {string} [id] */
function avatarClasses(id = '') {
    const index = (id.charCodeAt(0) || 0) % avatarTones.length;
    return ('avatar ' + avatarTones[index]).trimEnd();
}

/** @param {string} name @param {string} id */
function avatar(name, id) {
    const node = element('span', avatarClasses(id), initial(name));
    node.setAttribute('aria-hidden', 'true');
    return node;
}

/** @param {boolean} dark */
function setTheme(dark) {
    const theme = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = theme;
    $('theme-toggle').setAttribute('aria-pressed', String(dark));
    $('theme-toggle').textContent = dark ? '☀' : '☾';
    writePreference(themeKey, theme);
}

/** @param {string} key */
function readPreference(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}

/** @param {string} key @param {string} value */
function writePreference(key, value) {
    try { localStorage.setItem(key, value); } catch { /* Ephemeral preferences. */ }
}
