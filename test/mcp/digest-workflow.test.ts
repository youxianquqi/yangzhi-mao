import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AppendTurnOutputSchema,
  GetPendingTurnsInputSchema,
  GetPendingTurnsOutputSchema,
  ManageThreadOutputSchema,
  MarkTurnsDigestedOutputSchema,
  ProposeMemoryOutputSchema,
  RecallContextOutputSchema,
} from '../../src/mcp/schemas.ts';
import { headCas, openFixture, proposal } from '../regression-fixtures.ts';
import { requireToolError, requireToolResult, startFixtureClient } from './mcp-fixtures.ts';

test('async turn append, batch digest with hostMid and activeCommitments, and small-talk cursor advancement', async (t) => {
  const { facade, core, scope } = await openFixture(t, { activeWindowLimit: 2, shardSize: 2 });
  const client = startFixtureClient({ facade, memoryCore: core, safeMode: false });

  try {
    await client.connect();

    assert.equal(
      GetPendingTurnsInputSchema.safeParse({ threadId: 'cat' }).success,
      false,
      'threadId without characterId must fail validation',
    );

    // 1. Seed an active commitment first so get_pending_turns returns it for subagent context.
    const seeded = ProposeMemoryOutputSchema.parse(requireToolResult(await client.call('propose_memory', {
      ...scope,
      requestId: 'seed-commit-1',
      anchorText: '我答应周末去买猫抓板',
      proposals: [proposal('commitment', '我答应周末去买猫抓板')],
    })));
    assert.equal(seeded.experienceIds.length, 1);

    // Initially no chat turns are pending.
    const emptySummary = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(emptySummary.hasPending, false);
    assert.equal(emptySummary.pendingCount, 0);
    assert.deepEqual(emptySummary.branches, []);

    // 2. Foreground appends two turns (4 messages -> triggers archive sharding with activeWindowLimit=2).
    const turn1 = AppendTurnOutputSchema.parse(requireToolResult(await client.call('append_turn', {
      ...scope,
      userText: '我今天刚买了新的猫抓板带回家了',
      assistantText: '太棒啦，我可以马上试试吗？',
    })));
    assert.ok(turn1.userMid);
    assert.ok(turn1.assistantMid);

    const turn2 = AppendTurnOutputSchema.parse(requireToolResult(await client.call('append_turn', {
      ...scope,
      ...headCas(turn1.head),
      userText: '顺便说一下，我平时喝冰美式，不太喝甜饮料',
      assistantText: '记在心里啦，以后给你端冰美式。',
    })));

    // 3. Lightweight summaryOnly inspection sees 4 pending messages.
    const summary = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(summary.hasPending, true);
    assert.equal(summary.pendingCount, 4);
    assert.equal(summary.branches.length, 1);
    assert.equal(summary.branches[0].latestOrdinal, 3);
    assert.equal(summary.branches[0].latestMid, turn2.assistantMid);
    assert.equal(summary.messages, undefined);

    // 4. Subagent pulls first batch with limit=2 across archive shards.
    const batch1 = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: false, limit: 2 })),
    );
    assert.equal(batch1.hasPending, true);
    assert.equal(batch1.pendingCount, 4);
    assert.equal(batch1.hasMore, true);
    assert.equal(batch1.messages?.length, 2);
    assert.equal(batch1.messages?.[0].ordinal, 0);
    assert.equal(batch1.messages?.[0].mid, turn1.userMid);
    assert.equal(batch1.messages?.[0].text, '我今天刚买了新的猫抓板带回家了');
    assert.equal(batch1.messages?.[1].ordinal, 1);
    assert.equal(batch1.activeCommitments?.length, 1);
    assert.equal(batch1.activeCommitments?.[0].id, seeded.experienceIds[0]);

    // Subagent fulfills active commitment anchored to turn1.userMid, then advances cursor for batch 1.
    const fulfilled = ProposeMemoryOutputSchema.parse(requireToolResult(await client.call('propose_memory', {
      ...scope,
      requestId: 'digest-batch-1',
      anchorText: batch1.messages![0].text,
      hostMid: batch1.messages![0].mid,
      hostGeneration: batch1.head!.generation,
      hostPosition: batch1.messages![0].ordinal,
      expectedEvidenceVersion: batch1.evidenceVersion,
      proposals: [{
        ...proposal('fulfill', '刚买了新的猫抓板', batch1.activeCommitments![0].id),
        emotions: [{ category: '开心', intensity: 0.8, confidence: 0.9 }],
      }],
    })));
    assert.equal(fulfilled.accepted, true);

    const marked1 = MarkTurnsDigestedOutputSchema.parse(requireToolResult(await client.call('mark_turns_digested', {
      ...scope,
      generation: batch1.head!.generation,
      lastOrdinal: batch1.messages![1].ordinal,
      lastMid: batch1.messages![1].mid,
    })));
    assert.equal(marked1.updated, true);

    // 5. Subagent pulls remaining batch 2 (messages 2..3), extracts preference, advances cursor.
    const batch2 = GetPendingTurnsOutputSchema.parse(requireToolResult(await client.call('get_pending_turns', {
      summaryOnly: false,
      ...scope,
      limit: 10,
    })));
    assert.equal(batch2.hasPending, true);
    assert.equal(batch2.pendingCount, 2);
    assert.equal(batch2.hasMore, false);
    assert.equal(batch2.messages?.length, 2);
    assert.equal(batch2.messages?.[0].ordinal, 2);
    assert.equal(batch2.messages?.[0].mid, turn2.userMid);
    assert.equal(batch2.activeCommitments?.length, 0);

    const pref = ProposeMemoryOutputSchema.parse(requireToolResult(await client.call('propose_memory', {
      ...scope,
      requestId: 'digest-batch-2',
      anchorText: batch2.messages![0].text,
      longTermScope: 'character_independent',
      expectedEvidenceVersion: batch2.evidenceVersion,
      proposals: [{
        ...proposal('record', '平时喝冰美式，不太喝甜饮料'),
        userCardFacts: [{ factKey: 'preference:drink', value: '冰美式' }],
      }],
    })));
    assert.equal(pref.projectedFactKeys.includes('preference:drink'), true);

    const marked2 = MarkTurnsDigestedOutputSchema.parse(requireToolResult(await client.call('mark_turns_digested', {
      ...scope,
      generation: batch2.head!.generation,
      lastOrdinal: batch2.messages![1].ordinal,
      lastMid: batch2.messages![1].mid,
    })));
    assert.equal(marked2.updated, true);

    // 6. After digestion, summaryOnly returns hasPending: false, pendingCount: 0.
    const afterDigest = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(afterDigest.hasPending, false);
    assert.equal(afterDigest.pendingCount, 0);
    assert.deepEqual(afterDigest.branches, []);

    // Idempotent / non-regressing mark_turns_digested returns updated: false.
    const regressAttempt = MarkTurnsDigestedOutputSchema.parse(
      requireToolResult(await client.call('mark_turns_digested', {
        ...scope,
        generation: batch2.head!.generation,
        lastOrdinal: 1,
        lastMid: batch1.messages![1].mid,
      })),
    );
    assert.equal(regressAttempt.updated, false);
    assert.equal(regressAttempt.lastOrdinal, 3);

    // 7. Small-talk-only turn: append_turn -> get_pending_turns -> NO propose_memory -> mark_turns_digested.
    const smallTalk = AppendTurnOutputSchema.parse(requireToolResult(await client.call('append_turn', {
      ...scope,
      userText: '早安呀',
      assistantText: '早安，今天天气不错！',
    })));
    const stSummary = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(stSummary.hasPending, true);
    assert.equal(stSummary.pendingCount, 2);

    const stDetail = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: false, ...scope })),
    );
    assert.equal(stDetail.messages?.length, 2);
    assert.equal(stDetail.messages?.[0].ordinal, 4);
    assert.equal(stDetail.messages?.[1].ordinal, 5);
    assert.equal(stDetail.messages?.[1].mid, smallTalk.assistantMid);

    // Only advance cursor without calling propose_memory.
    const stMarked = MarkTurnsDigestedOutputSchema.parse(requireToolResult(await client.call('mark_turns_digested', {
      ...scope,
      generation: stDetail.head!.generation,
      lastOrdinal: stDetail.messages![1].ordinal,
      lastMid: stDetail.messages![1].mid,
    })));
    assert.equal(stMarked.updated, true);

    const stAfter = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(stAfter.hasPending, false);
    assert.equal(stAfter.pendingCount, 0);

    // 8. Reset generation: cursor resets cleanly, no old-generation leak, new generation starts at ordinal 0.
    const reset = ManageThreadOutputSchema.parse(requireToolResult(await client.call('manage_thread', {
      ...scope,
      action: 'reset',
      ...headCas(smallTalk.head),
    })));
    assert.equal(reset.generation, smallTalk.head.generation + 1);

    const afterResetSummary = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: true })),
    );
    assert.equal(afterResetSummary.hasPending, false);
    assert.equal(afterResetSummary.pendingCount, 0);

    // Stale generation mark_turns_digested is rejected with THREAD_CHANGED.
    const staleMark = requireToolError(await client.call('mark_turns_digested', {
      ...scope,
      generation: smallTalk.head.generation,
      lastOrdinal: 5,
      lastMid: smallTalk.assistantMid,
    }));
    assert.equal(staleMark.code, 'THREAD_CHANGED');
    assert.equal(staleMark.field, 'generation');

    const gen2Turn = AppendTurnOutputSchema.parse(requireToolResult(await client.call('append_turn', {
      ...scope,
      userText: '新剧情第一句，我还是喝冰美式',
      assistantText: '新篇章开始啦。',
    })));
    assert.equal(gen2Turn.head.generation, reset.generation);

    const gen2Pending = GetPendingTurnsOutputSchema.parse(
      requireToolResult(await client.call('get_pending_turns', { summaryOnly: false, ...scope })),
    );
    assert.equal(gen2Pending.hasPending, true);
    assert.equal(gen2Pending.pendingCount, 2);
    assert.equal(gen2Pending.head?.generation, reset.generation);
    assert.equal(gen2Pending.messages?.length, 2);
    assert.equal(gen2Pending.messages?.[0].ordinal, 0);
    assert.equal(gen2Pending.messages?.[0].mid, gen2Turn.userMid);
    assert.equal(gen2Pending.messages?.[1].ordinal, 1);
    assert.equal(gen2Pending.messages?.[1].mid, gen2Turn.assistantMid);

    // Character-independent userCardFacts survived reset, while branch-scoped hostMid-anchored fulfillment retired.
    const recalled = RecallContextOutputSchema.parse(requireToolResult(await client.call('recall_context', {
      ...scope,
      query: '冰美式',
    })));
    assert.ok(recalled.userCardFacts.some((f) => f.factKey === 'preference:drink' && f.value === '冰美式'));
  } finally {
    await client.shutdown();
  }
});
