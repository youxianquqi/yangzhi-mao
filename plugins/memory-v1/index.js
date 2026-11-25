import { createMemoryCore } from './core.js';

/** Adapts host-owned lifetimes and hooks to the same Memory Core used by stdio.
 * @param {import('../../src/kernel.js').PluginContext} ctx @param {Readonly<Record<string,unknown>>} config
 */
export function apply(ctx, config) {
    const collection = ctx.storage.collection('memory-v1');
    const dataDir = collection.memoryDataDir?.();
    const core = createMemoryCore({ ...(dataDir ? { dataDir } : { collection }), config });
    /** @type {Map<string,{prepared:Awaited<ReturnType<typeof core.prepare>>,discard:()=>void}>} */
    const pending = new Map();

    ctx.provide('promptBuilder', async turn => {
        const prepared = await core.prepare(turn);
        turn.signal.throwIfAborted();
        // Track historical renders too, so afterTurn can distinguish one from a missing builder.
        const discard = () => { pending.delete(turn.revisionId); };
        pending.set(turn.revisionId, { prepared, discard });
        turn.signal.addEventListener('abort', discard, { once: true });
        void ctx.reportMemory('onMemoryRetrieved', { characterId: turn.characterId, threadId: turn.threadId, retrieval: {
            selectedCount: prepared.choice.selectedIds.length, structurallySufficient: prepared.choice.sufficient, semanticSource: prepared.semantics,
        } });
        return prepared.prompt;
    });

    ctx.on('afterTurn', async event => {
        const slot = pending.get(event.revisionId);
        const prepared = slot?.prepared;
        slot?.prepared.turn.signal.removeEventListener('abort', slot.discard);
        pending.delete(event.revisionId);
        const committed = await core.commitTurn(prepared, event);
        if (committed && prepared) ctx.tasks.run(async signal => {
            const emotion = await core.background(prepared, event, signal);
            if (emotion && !signal.aborted) void ctx.reportMemory('onEmotionChanged', { characterId: event.characterId, threadId: event.threadId, emotion });
        });
    });

    ctx.on('onThreadMutated', async event => { await core.mutate(event); });
    ctx.on('onSessionReset', async ({ characterId, threadId, provider }) => {
        if (threadId && provider) await core.reset({ characterId, threadId, provider });
    });
    ctx.onDispose(() => {
        for (const { prepared, discard } of pending.values()) prepared.turn.signal.removeEventListener('abort', discard);
        pending.clear();
        core.close();
    });
}
