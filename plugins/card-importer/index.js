/** @param {import('../../src/kernel.js').PluginContext} ctx @param {Readonly<Record<string,unknown>>} _config */
export function apply(ctx, _config) {
    ctx.ui.registerSlot('toolbar', { tag: 'card-importer-panel', entry: 'card.js', style: 'card.css' });
}
