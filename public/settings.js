// Same-origin settings panel with Model / Plugins tabs and friendly built-in plugin descriptions.
// Secrets are write-only input; the read view carries masked metadata only.

/** @typedef {'deepseek'|'minimax'} PresetId */
/** @typedef {'model'|'plugins'} SettingsTab */
/** @typedef {{id:PresetId,name:string,baseUrl:string,model:string}} Preset */
/** @typedef {{preset:PresetId,baseUrl:string,model:string,apiKeyConfigured:boolean,apiKeyLast4:string|null,apiKeySource:'environment'|'saved'|null,configured:boolean,presets:Preset[]}} ModelView */
/** @typedef {{id:string,name:string,version:string|null,enabled:boolean,active:boolean,toggleable:boolean,builtIn?:boolean,overrides:string[],hides:string[],state:'active'|'disabled'|'safe-mode'|'failed'}} PluginView */
/** @typedef {{safeMode:boolean,model:ModelView,plugins:PluginView[],activeAgent:string,modelAvailable:boolean}} SettingsView */
/** @typedef {{preset:string,baseUrl:string,model:string,apiKey?:string|null}} ModelFields */
/** @typedef {(path:string, options?:{method?:string,data?:unknown}) => Promise<unknown>} Api */

const slotLabels = new Map([
    ['agent', '后端模型服务'], ['storage', '后端存档服务'], ['promptBuilder', '后端提示词构建'],
    ['character-sidebar', '默认角色侧栏'], ['thread-selector', '默认剧情线选择器'], ['main-view', '默认聊天记录视图'],
]);
const pluginDescriptions = new Map([
    ['memory-v1', '双主体经历记忆、情绪记录与动态上下文拼装（适合长线陪伴与推理）。'],
    ['story-clues', '右侧「剧情线索本」侧栏，记录阶段摘要与关键线索并注入对话。'],
    ['persona-guard', '注入你的玩家身份人设，并附加防 AI 抢台词与减少复读提示。'],
    ['card-importer', '在顶栏提供「导入角色卡」入口，支持 SillyTavern V2/V3 的 PNG 与 JSON 卡。'],
    ['agent-openai-compat', '通过 plugins.json 接入任意 OpenAI 兼容接口（如 Ollama 或第三方中转）。'],
    ['agent-codex', '切换到本机已登录的 Codex CLI 作为对话后端。'],
    ['agent-antigravity', '切换到本机已登录的 Antigravity CLI 作为对话后端。'],
]);
const states = {
    active: '运行中', disabled: '已停用', 'safe-mode': '安全模式：未加载', failed: '启用失败：未加载',
};

/**
 * @param {Api} api
 * @param {(settings:SettingsView,previous:SettingsView|null,refreshPlugins:boolean,onboardingCompleted?:boolean) => void} onChange
 * @param {(text:string, kind?:'info'|'success'|'error') => void} [notify]
 */
export function createSettingsPanel(api, onChange, notify = () => {}) {
    const dialog = /** @type {HTMLDialogElement} */ (node('settings-dialog'));
    const preset = /** @type {HTMLSelectElement} */ (node('model-preset'));
    const baseUrl = /** @type {HTMLInputElement} */ (node('model-base-url'));
    const model = /** @type {HTMLInputElement} */ (node('model-name'));
    const apiKey = /** @type {HTMLInputElement} */ (node('model-api-key'));
    const clearKey = /** @type {HTMLInputElement} */ (node('model-forget-key'));
    const form = /** @type {HTMLFormElement} */ (node('model-form'));
    const fieldset = /** @type {HTMLFieldSetElement} */ (node('model-fields'));
    const plugins = node('settings-plugins');
    const feedback = node('settings-feedback');
    const retry = /** @type {HTMLButtonElement} */ (node('retry-settings'));
    const tabModel = /** @type {HTMLButtonElement} */ (node('tab-model'));
    const tabPlugins = /** @type {HTMLButtonElement} */ (node('tab-plugins'));
    const panelModel = node('panel-model');
    const panelPlugins = node('panel-plugins');
    /** @type {SettingsView|null} */
    let current = null;
    let busy = false;
    /** @type {SettingsTab} */
    let activeTab = 'model';
    /** @type {HTMLElement|null} */
    let opener = null;
    let openedFromOnboarding = false;
    let suppressCloseRestore = false;

    node('open-settings').addEventListener('click', () => open('model'));
    node('close-settings').addEventListener('click', () => dialog.close());
    tabModel.addEventListener('click', () => selectTab('model'));
    tabPlugins.addEventListener('click', () => selectTab('plugins'));
    /** @param {KeyboardEvent} event */
    function handleTabKeys(event) {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const nextTab = activeTab === 'model' ? 'plugins' : 'model';
        selectTab(nextTab);
        (nextTab === 'model' ? tabModel : tabPlugins).focus();
    }
    tabModel.addEventListener('keydown', handleTabKeys);
    tabPlugins.addEventListener('keydown', handleTabKeys);
    dialog.addEventListener('close', () => {
        apiKey.value = '';
        clearKey.checked = false;
        apiKey.disabled = false;
        openedFromOnboarding = false;
        const target = opener;
        opener = null;
        if (suppressCloseRestore) {
            suppressCloseRestore = false;
            return;
        }
        const fallback = node('open-settings');
        const next = target && target.isConnected && !target.closest('[hidden]') ? target : fallback;
        next.focus({ preventScroll: true });
    });
    retry.addEventListener('click', () => void refresh());
    preset.addEventListener('change', () => {
        const selected = current?.model.presets.find(item => item.id === preset.value);
        if (!selected) return;
        baseUrl.value = selected.id === current?.model.preset ? current.model.baseUrl : selected.baseUrl;
        model.value = selected.id === current?.model.preset ? current.model.model : selected.model;
        apiKey.value = '';
        clearKey.checked = false;
        apiKey.disabled = false;
        showKeyStatus();
    });
    clearKey.addEventListener('change', () => {
        if (clearKey.checked) apiKey.value = '';
        apiKey.disabled = clearKey.checked;
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        void operate(async () => {
            const fromOnboarding = openedFromOnboarding;
            const next = /** @type {SettingsView} */ (await api('/settings/model', { method: 'PUT', data: fields() }));
            const completedOnboarding = Boolean(fromOnboarding && next.modelAvailable);
            if (completedOnboarding && dialog.open) {
                suppressCloseRestore = true;
                openedFromOnboarding = false;
                dialog.close();
            }
            apply(next, false, true, completedOnboarding);
            status('模型设置已保存。');
            notify('模型设置已保存', 'success');
        });
    });
    node('test-model').addEventListener('click', () => {
        if (!form.reportValidity()) return;
        void operate(async () => {
            const result = /** @type {{ok?:boolean}|null} */ (await api('/settings/model/test', { method: 'POST', data: fields() }));
            if (!result?.ok) throw new Error('模型服务未确认连接成功。');
            status('连接成功。此次测试不会保存设置。');
            notify('连接测试通过', 'success');
        });
    });

    /** @param {SettingsTab} tab */
    function selectTab(tab) {
        activeTab = tab;
        const isModel = tab === 'model';
        tabModel.setAttribute('aria-selected', String(isModel));
        tabPlugins.setAttribute('aria-selected', String(!isModel));
        tabModel.tabIndex = isModel ? 0 : -1;
        tabPlugins.tabIndex = isModel ? -1 : 0;
        tabModel.classList.toggle('is-active', isModel);
        tabPlugins.classList.toggle('is-active', !isModel);
        panelModel.hidden = !isModel;
        panelPlugins.hidden = isModel;
    }

    /** @param {SettingsTab} [tab] @param {{fromOnboarding?:boolean}} [options] */
    function open(tab = 'model', options = {}) {
        if (!dialog.open) {
            opener = document.activeElement instanceof HTMLElement ? document.activeElement : node('open-settings');
            openedFromOnboarding = Boolean(options.fromOnboarding);
        } else if (options.fromOnboarding) {
            openedFromOnboarding = true;
        }
        selectTab(tab);
        if (!dialog.open) dialog.showModal();
        void refresh();
    }

    async function read() {
        return /** @type {SettingsView} */ (await api('/settings'));
    }

    async function refresh() {
        retry.hidden = true;
        await operate(async () => {
            try { apply(await read(), true, true); }
            catch (error) { retry.hidden = false; throw error; }
        });
    }

    /** @returns {ModelFields} */
    function fields() {
        /** @type {ModelFields} */
        const data = { preset: preset.value, baseUrl: baseUrl.value.trim(), model: model.value.trim() };
        if (clearKey.checked) data.apiKey = null;
        else if (apiKey.value.trim()) data.apiKey = apiKey.value.trim();
        return data;
    }

    /** @param {SettingsView} next @param {boolean} refreshPlugins @param {boolean} updateFields @param {boolean} [onboardingCompleted] */
    function apply(next, refreshPlugins, updateFields, onboardingCompleted = false) {
        const previous = current;
        current = next;
        node('settings-safe-mode').hidden = !next.safeMode;
        node('active-model').textContent = next.activeAgent ? '当前生效模型服务：' + next.activeAgent : '';
        if (updateFields) {
            preset.replaceChildren(...next.model.presets.map(item => {
                const option = document.createElement('option');
                option.value = item.id;
                option.textContent = item.name;
                return option;
            }));
            preset.value = next.model.preset;
            baseUrl.value = next.model.baseUrl;
            model.value = next.model.model;
            apiKey.value = '';
            clearKey.checked = false;
            apiKey.disabled = false;
            showKeyStatus();
        }
        plugins.replaceChildren(...next.plugins.map(pluginItem));
        if (!next.plugins.length) plugins.textContent = '没有可配置的插件。';
        const enabledCount = next.plugins.filter(item => item.active).length;
        node('tab-plugins-count').textContent = String(enabledCount);
        onChange(next, previous, refreshPlugins, onboardingCompleted);
    }

    function showKeyStatus() {
        const saved = current?.model;
        const samePreset = saved?.preset === preset.value;
        node('model-key-status').textContent = samePreset && saved?.apiKeyConfigured
            ? '已配置' + (saved.apiKeyLast4 ? '，尾号 …' + saved.apiKeyLast4 : '') + (saved.apiKeySource === 'environment' ? '（环境变量优先）' : '')
            : '此处不显示原密钥；如未配置，请输入获取的 API Key。';
        node('model-forget-label').hidden = !samePreset || saved?.apiKeySource !== 'saved';
    }

    /** @param {PluginView} plugin */
    function pluginItem(plugin) {
        const item = document.createElement('li');
        item.className = 'plugin-card' + (plugin.active ? ' is-active' : '');
        const details = document.createElement('div');
        details.className = 'plugin-card-info';

        const header = document.createElement('div');
        header.className = 'plugin-card-head';
        const name = document.createElement('strong');
        name.textContent = plugin.name;
        const pill = document.createElement('span');
        pill.className = 'plugin-state-pill state-' + plugin.state;
        pill.textContent = states[plugin.state];
        header.append(name, pill);

        const desc = document.createElement('p');
        desc.className = 'plugin-card-desc';
        desc.textContent = pluginDescriptions.get(plugin.id) ?? ('插件标识：' + plugin.id);
        details.append(header, desc);

        const claims = [
            plugin.overrides.length ? '接管：' + plugin.overrides.map(slotLabel).join('、') : '',
            plugin.hides.length ? '隐藏：' + plugin.hides.map(slotLabel).join('、') : '',
        ].filter(Boolean);
        if (claims.length) {
            const declarations = document.createElement('p');
            declarations.className = 'feedback plugin-card-claims';
            declarations.textContent = claims.join('；');
            details.append(declarations);
        }
        item.append(details);

        if (plugin.toggleable) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = plugin.enabled ? 'btn btn-secondary' : 'btn btn-primary';
            button.textContent = plugin.enabled ? '停用' : '启用';
            button.setAttribute('aria-label', button.textContent + ' ' + plugin.name);
            button.addEventListener('click', () => void operate(async () => {
                const next = /** @type {SettingsView} */ (await api('/settings/plugins/' + encodeURIComponent(plugin.id), {
                    method: 'PUT', data: { enabled: !plugin.enabled },
                }));
                apply(next, true, false);
                const updated = next.plugins.find(row => row.id === plugin.id);
                if (updated?.state === 'failed') {
                    status('启用已保存，但插件没有成功加载。', true);
                    notify(plugin.name + ' 加载失败', 'error');
                } else if (updated?.state === 'safe-mode') {
                    status('启用已保存；退出安全模式并重启后才会加载。');
                } else {
                    const msg = updated?.active ? plugin.name + ' 已启用' : plugin.name + ' 已停用';
                    status(msg + '。');
                    notify(msg, 'success');
                }
                const index = next.plugins.findIndex(row => row.id === plugin.id);
                return plugins.children[index]?.querySelector('button') ?? null;
            }));
            item.append(button);
        } else {
            const note = document.createElement('span');
            note.className = 'feedback';
            note.textContent = '文件配置';
            item.append(note);
        }
        return item;
    }

    /** @param {() => Promise<HTMLElement|null|void>} task */
    async function operate(task) {
        if (busy) return;
        busy = true;
        syncBusy();
        status('处理中…');
        let focusAfter;
        try {
            focusAfter = await task();
            if (feedback.textContent === '处理中…') status('');
        } catch (error) {
            status(error instanceof Error ? error.message : '设置请求失败。', true);
        } finally {
            busy = false;
            syncBusy();
            if (focusAfter instanceof HTMLElement && focusAfter.isConnected) focusAfter.focus();
        }
    }

    function syncBusy() {
        fieldset.disabled = busy || !current;
        for (const button of plugins.querySelectorAll('button')) button.disabled = busy;
        retry.disabled = busy;
    }

    /** @param {string} text @param {boolean} [error] */
    function status(text, error = false) {
        feedback.textContent = text;
        feedback.classList.toggle('error', error);
    }

    selectTab(activeTab);
    return { open, read };
}

/** @param {string} slot */
function slotLabel(slot) {
    return slotLabels.get(slot) ?? slot;
}

/** @param {string} id */
function node(id) {
    const result = document.getElementById(id);
    if (!result) throw new Error('Missing settings element: ' + id);
    return result;
}
