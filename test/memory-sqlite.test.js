import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMemoryStore, activeExperiences } from '../plugins/memory-v1/store.js';
import { createSqliteMemoryStore } from '../plugins/memory-v1/sqlite-store.js';
import { captureVersions } from '../plugins/memory-v1/versions.js';
import { createPluginCollections } from '../src/plugin-collection.js';

const main = { branchId: 'main', parentBranchId: null, forkedAt: null };
const baseExp = {
    id: 'promise-1',
    sourceId: 'turn-1',
    branchId: 'main',
    subjects: ['user', 'cat'],
    visibility: 'shared',
    occurredAt: 1,
    knownAtBySubject: { user: 1, cat: 1 },
    realTime: '2026-11-24T08:00:00.000Z',
    eventType: 'commitment',
    quote: '我承诺明天一起看雪。',
    targetStatus: 'active',
    tags: ['message-index:0', 'commitment-owner:user'],
};

async function openSqliteFixture(t) {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-memory-sqlite-'));
    /** @type {Array<{close?:()=>void}>} */
    const stores = [];
    t.after(async () => {
        for (const s of stores) s.close?.();
        await rm(dataDir, { recursive: true, force: true });
    });
    const open = () => {
        const s = createMemoryStore({ dataDir });
        stores.push(s);
        return s;
    };
    return {
        dataDir,
        pluginDir: join(dataDir, 'plugin-data', 'memory-v1'),
        dbPath: join(dataDir, 'plugin-data', 'memory-v1', 'memory.sqlite'),
        open,
        store: open(),
    };
}

test('SQLite 后端初始化 PRAGMA、权限、增量读写、不变量校验与低版本 Node 中文提示', async t => {
    const { dataDir, pluginDir, dbPath, open, store } = await openSqliteFixture(t);

    // 1. 增量写入与读取
    const s1 = await store.applyCommitted({
        branches: [main],
        experiences: [baseExp],
        userMessages: [{ text: '我叫小橘。', sourceId: 'u1' }],
        branchRevision: { branchId: 'main', revisionId: 'rev-1' },
    });
    assert.equal(s1.evidenceVersion, 1);
    assert.equal(s1.experiences.length, 1);
    assert.equal(s1.experiences[0].source, 'desktop');
    assert.equal(s1.experiences[0].evidenceVersion, 1);
    assert.equal(s1.card.facts.name.value, '小橘');
    assert.deepEqual(s1.branchRevisions, { main: 'rev-1' });

    if (process.platform !== 'win32') {
        assert.equal((await stat(pluginDir)).mode & 0o777, 0o700);
        assert.equal((await stat(dbPath)).mode & 0o777, 0o600);
    }

    // 2. 验证 PRAGMA 与表/索引结构
    const inspect = new DatabaseSync(dbPath);
    try {
        assert.equal(inspect.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
        const indexList = inspect.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='experiences'").all();
        assert.ok(indexList.some(row => row.name === 'idx_experiences_branch_occurred'));
        const tables = new Set(inspect.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
        for (const name of ['branches', 'experiences', 'commits', 'meta']) assert.ok(tables.has(name), `missing table ${name}`);
    } finally {
        inspect.close();
    }

    // 3. 热缓存与新连接读取一致性
    assert.equal(await store.read(), s1);
    const reader = open();
    const cold = await reader.read();
    assert.deepEqual(cold, s1);
    assert.equal(Object.isFrozen(cold), true);

    // 4. evidence.js 不变量仍在新写入时校验：拒绝篡改不可变证据、未知分支、缺失链接与分支环
    await assert.rejects(store.applyCommitted({ experiences: [{ ...baseExp, quote: '被篡改' }] }), /immutable/);
    await assert.rejects(store.applyCommitted({
        experiences: [{ ...baseExp, id: 'bad-branch', branchId: 'missing-branch', sourceId: 's2', occurredAt: 2, knownAtBySubject: { user: 2 } }],
    }), /Unknown experience branch/);
    await assert.rejects(store.applyCommitted({
        experiences: [{ ...baseExp, id: 'bad-link', sourceId: 's2', occurredAt: 2, knownAtBySubject: { user: 2 }, relatedIds: ['nope'] }],
    }), /missing or self-referencing/);
    await assert.rejects(store.applyCommitted({
        branches: [
            { branchId: 'cyc-a', parentBranchId: 'cyc-b', forkedAt: 1 },
            { branchId: 'cyc-b', parentBranchId: 'cyc-a', forkedAt: 1 },
        ],
    }), /cycle/);

    // 5. AbortSignal 中止不落盘
    await assert.rejects(store.applyCommitted({
        experiences: [{ ...baseExp, id: 'aborted', sourceId: 's-abort', occurredAt: 2, knownAtBySubject: { user: 2 } }],
    }, AbortSignal.abort()), { code: 'STREAM_ABORTED' });
    assert.equal((await store.read()).experiences.length, 1);

    // 6. 低版本 Node 缺少 node:sqlite 时抛出清晰中文提示
    const unsupported = createSqliteMemoryStore(dataDir, {
        sqliteLoader: async () => { throw new Error('ERR_UNKNOWN_BUILTIN_MODULE'); },
    });
    await assert.rejects(unsupported.read(), err => err.code === 'STORAGE_ERROR' && /Node\.js >= 22\.13\.0/.test(err.message));
});

test('SQLite 支持分支失效、重抽、截断、hideBranches 及级联隐藏依赖行', async t => {
    const { open, store } = await openSqliteFixture(t);
    const child = { branchId: 'child', parentBranchId: 'main', forkedAt: 1 };
    const e1 = {
        ...baseExp,
        id: 'turn-1:user',
        sourceId: 'turn-1:user',
        eventType: 'user-utterance',
        quote: '我叫小雨。',
        targetStatus: null,
        tags: ['message-index:0'],
    };
    const e2 = {
        ...baseExp,
        id: 'turn-2:user',
        sourceId: 'turn-2:user',
        occurredAt: 2,
        knownAtBySubject: { user: 2, cat: 2 },
        eventType: 'user-utterance',
        quote: '我现在叫小雪。',
        targetStatus: null,
        tags: ['message-index:2'],
    };
    const e2Dep = {
        ...baseExp,
        id: 'turn-2:cat',
        sourceId: 'turn-2:cat',
        occurredAt: 3,
        knownAtBySubject: { user: 3, cat: 3 },
        eventType: 'assistant-utterance',
        quote: '好的小雪。',
        relatedIds: ['turn-2:user'],
        targetStatus: null,
        tags: ['message-index:2'],
    };
    const childExp = {
        ...baseExp,
        id: 'child-1',
        sourceId: 'child-1',
        branchId: 'child',
        occurredAt: 4,
        knownAtBySubject: { user: 4, cat: 4 },
        eventType: 'fact',
        quote: '子分支依赖',
        relatedIds: ['turn-1:user'],
        targetStatus: null,
        tags: ['message-index:0'],
    };

    await store.applyCommitted({
        branches: [main, child],
        experiences: [e1, e2, e2Dep, childExp],
        userMessages: [
            { text: '我叫小雨。', sourceId: 'turn-1:user' },
            { text: '我现在叫小雪。', sourceId: 'turn-2:user' },
        ],
        emotions: [
            { id: 'turn-2:cat:emotion:0', subject: 'cat', category: '愉快', intensity: 0.8, confidence: 1 },
        ],
        branchRevision: { branchId: 'main', revisionId: 'rev-main' },
    });

    // 1. 重抽/截断（fromIndex: 2）只使 index >= 2 的条目及其依赖失效，并裁剪 card/emotions
    const afterTruncate = await store.applyCommitted({
        invalidate: { branchId: 'main', fromIndex: 2 },
        branchRevision: { branchId: 'main', revisionId: 'rev-trunc' },
    });
    assert.deepEqual(activeExperiences(afterTruncate).map(r => r.id), ['turn-1:user', 'child-1']);
    assert.equal(afterTruncate.card.facts.name.value, '小雨');
    assert.deepEqual(afterTruncate.emotions.cat.愉快, []);
    assert.equal(afterTruncate.branchRevisions.main, 'rev-trunc');

    // 2. hideBranches 退役 main 并级联隐藏 child 中依赖 turn-1:user 的 child-1，同时清除 main 的 synced_revision_id
    await store.hideBranches(id => id === 'main');
    const afterHide = await open().read();
    assert.deepEqual(afterHide.retiredBranches, ['main']);
    assert.deepEqual(activeExperiences(afterHide), []);
    assert.equal(afterHide.branchRevisions.main, undefined);

    // 3. 禁止从已退役分支继续 fork
    await assert.rejects(store.applyCommitted({
        branches: [{ branchId: 'illegal-fork', parentBranchId: 'main', forkedAt: 1 }],
    }), /retired/);
});

test('一次性无损迁移：从旧 state.json 与更早 DATA_DIR/memory/ 导入并保留只读备份，绝不重复导入', async t => {
    // A. 从 collection/state.json + collection/config.json 迁移
    const dirA = await mkdtemp(join(tmpdir(), 'write-migrate-state-'));
    t.after(() => rm(dirA, { recursive: true, force: true }));

    const col = createPluginCollections(dirA)('memory-v1');
    const legacyStore = createMemoryStore(col);
    const child = { branchId: 'sub', parentBranchId: 'main', forkedAt: 1 };
    const exp2 = { ...baseExp, id: 'exp-2', sourceId: 'turn-2', branchId: 'sub', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 }, quote: '分支记忆' };
    await legacyStore.applyCommitted({
        branches: [main, child],
        experiences: [baseExp, exp2],
        userMessages: [{ text: '我叫小橘。', sourceId: 'turn-1' }],
        emotions: [{ id: 'turn-1:emotion:0', subject: 'cat', category: '好奇', intensity: 0.7, confidence: 0.9 }],
        taskId: 'task-1',
        branchRevision: { branchId: 'main', revisionId: 'rev-old' },
    });
    await legacyStore.propose([{
        action: 'cancel',
        targetId: baseExp.id,
        evidenceQuote: '我取消约定。',
        ambiguous: false,
        reason: '明确取消',
    }], {
        source: 'mcp:old-client',
        branchId: 'main',
        subject: 'user',
        anchorId: 'mcp-anchor-1',
        anchor: { text: '我取消约定。', time: 3, realTime: '2026-11-24T09:00:00.000Z' },
    });
    await legacyStore.hideBranches(id => id === 'sub');
    await col.set('config', { roleCoreChars: 650 });

    const expectedSnapshot = await legacyStore.read();
    const stateJsonPath = join(dirA, 'plugin-data', 'memory-v1', 'collection', 'state.json');
    const rawStateBefore = await readFile(stateJsonPath, 'utf8');

    const sqliteA = createMemoryStore({ dataDir: dirA });
    const sqliteA2 = createMemoryStore({ dataDir: dirA });
    try {
        const migrated = await sqliteA.read();
        assert.deepEqual(migrated, expectedSnapshot);
        assert.deepEqual(await sqliteA.readConfig(), { roleCoreChars: 650 });
        // 原 state.json 完整保留未被删除或修改
        assert.equal(await readFile(stateJsonPath, 'utf8'), rawStateBefore);

        // 验证 meta 迁移标记存在，且篡改/破坏原 state.json 后重启不会重复导入
        await writeFile(stateJsonPath, '{"corrupt":true}');
        const reopened = await sqliteA2.read();
        assert.deepEqual(reopened, expectedSnapshot);

        const db = new DatabaseSync(join(dirA, 'plugin-data', 'memory-v1', 'memory.sqlite'));
        try {
            const marker = JSON.parse(String(db.prepare("SELECT value_json FROM meta WHERE key = 'migrated_from'").get().value_json));
            assert.equal(marker.source, 'state.json');
        } finally {
            db.close();
        }
    } finally {
        sqliteA.close?.();
        sqliteA2.close?.();
    }

    // B. 从更早 DATA_DIR/memory/ legacy 文件迁移
    const dirB = await mkdtemp(join(tmpdir(), 'write-migrate-legacy-'));
    t.after(() => rm(dirB, { recursive: true, force: true }));
    const memDir = join(dirB, 'memory');
    await mkdir(memDir, { recursive: true });
    const journal = JSON.stringify({ 'branches.json': JSON.stringify([main]), 'experiences.jsonl': JSON.stringify(baseExp) + '\n' });
    await writeFile(join(memDir, '.pending.json'), journal);
    await writeFile(join(memDir, 'experiences.jsonl'), 'stale-unpublished');
    await writeFile(join(memDir, 'config.json'), JSON.stringify({ roleCoreChars: 333 }));

    const sqliteB = createMemoryStore({ dataDir: dirB });
    try {
        const migratedB = await sqliteB.read();
        assert.deepEqual(migratedB.branches, [main]);
        assert.equal(migratedB.experiences.length, 1);
        assert.equal(migratedB.experiences[0].id, baseExp.id);
        assert.deepEqual(await sqliteB.readConfig(), { roleCoreChars: 333 });
        assert.equal(await readFile(join(memDir, '.pending.json'), 'utf8'), journal);
    } finally {
        sqliteB.close?.();
    }
});

test('WAL 模式下双连接与跨进程并发读写、缓存失效及乐观锁冲突处理', async t => {
    const { dataDir, open, store: desktop } = await openSqliteFixture(t);
    const mcp = open();

    const init = await desktop.applyCommitted({
        branches: [main],
        experiences: [baseExp],
        userMessages: [{ text: '我叫小沙。', sourceId: 'u1' }],
    });
    // MCP 端通过 PRAGMA data_version 感知 Desktop 提交
    assert.equal((await mcp.read()).evidenceVersion, 1);

    // 1. 两个独立连接同时以 expectedEvidenceVersion = 1 竞争写入，仅一个成功，另一个因乐观锁返回 undefined
    const [w1, w2] = await Promise.all([
        desktop.applyCommitted({
            expectedEvidenceVersion: init.evidenceVersion,
            experiences: [{ ...baseExp, id: 'race-1', sourceId: 'race-s1', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 }, quote: '左边石阶。' }],
        }),
        mcp.applyCommitted({
            source: 'mcp:peer',
            expectedEvidenceVersion: init.evidenceVersion,
            experiences: [{ ...baseExp, id: 'race-2', sourceId: 'race-s2', occurredAt: 2, knownAtBySubject: { user: 2, cat: 2 }, quote: '右边木门。' }],
        }),
    ]);
    const winners = [w1, w2].filter(Boolean);
    assert.equal(winners.length, 1);
    assert.equal(winners[0].evidenceVersion, 2);

    // 过期的 expectedEvidenceVersion 在 propose 时确定性返回 stale
    const staleProposal = await mcp.propose(
        [{ action: 'record', targetId: null, evidenceQuote: '过期提议。', ambiguous: false, reason: '观察' }],
        {
            source: 'mcp:peer',
            branchId: 'main',
            subject: 'user',
            anchorId: 'stale-anchor',
            expectedEvidenceVersion: init.evidenceVersion,
            anchor: { text: '过期提议。', time: 3, realTime: '2026-11-24T10:00:00.000Z' },
        },
    );
    assert.deepEqual(staleProposal, { accepted: false, reason: 'stale', evidenceVersion: 2 });

    // 2. 独立 version snapshot（情绪 vs 事实）在乐观锁下可安全串行合并，过期事实被拒绝
    const latest = await desktop.read();
    const factSnap = captureVersions(latest.versions, { facts: ['name'] });
    const expSnap = captureVersions(latest.versions, { experiences: [baseExp.id], branches: ['main'] });
    await mcp.applyCommitted({ userMessages: [{ text: '我现在叫小舟。', sourceId: 'u2' }] });
    assert.equal(await desktop.applyCommitted({ expected: factSnap, userMessages: [{ text: '我叫旧名。', sourceId: 'u-stale' }] }), undefined);
    const merged = await desktop.applyCommitted({
        expected: expSnap,
        emotions: [{ id: 'affect-1', subject: 'cat', category: '好奇', intensity: 0.6, confidence: 1 }],
        taskId: 'affect-task',
    });
    assert.equal(merged.card.facts.name.value, '小舟');
    assert.equal(merged.emotions.cat.好奇[0].id, 'affect-1');

    // 3. 真实子进程并发写入（模拟 Desktop 与 MCP 两个 OS 进程）
    const storeUrl = pathToFileURL(join(fileURLToPath(new URL('..', import.meta.url)), 'plugins', 'memory-v1', 'store.js')).href;
    const workerScript = `
        import { createMemoryStore } from ${JSON.stringify(storeUrl)};
        const store = createMemoryStore({ dataDir: process.env.TEST_DATA_DIR });
        try {
            const cur = await store.read();
            for (let i = 0; i < 20; i++) {
                await store.applyCommitted({
                    source: 'mcp:child',
                    experiences: [{
                        id: 'child-proc-' + i,
                        sourceId: 'child-src-' + i,
                        branchId: 'main',
                        subjects: ['user', 'cat'],
                        visibility: 'shared',
                        occurredAt: 100 + i,
                        knownAtBySubject: { user: 100 + i, cat: 100 + i },
                        realTime: '2026-11-24T11:00:00.000Z',
                        eventType: 'observation',
                        quote: '子进程并发记录 #' + i,
                    }],
                });
            }
        } finally {
            store.close?.();
        }
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript], {
        env: { ...process.env, TEST_DATA_DIR: dataDir },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parentWrites = (async () => {
        for (let i = 0; i < 20; i++) {
            await desktop.applyCommitted({
                source: 'desktop',
                experiences: [{
                    id: 'parent-proc-' + i,
                    sourceId: 'parent-src-' + i,
                    branchId: 'main',
                    subjects: ['user', 'cat'],
                    visibility: 'shared',
                    occurredAt: 200 + i,
                    knownAtBySubject: { user: 200 + i, cat: 200 + i },
                    realTime: '2026-11-24T11:05:00.000Z',
                    eventType: 'observation',
                    quote: '主进程并发记录 #' + i,
                }],
            });
        }
    })();
    const [childExit] = await Promise.all([once(child, 'close'), parentWrites]);
    assert.equal(childExit[0], 0);

    const finalState = await mcp.read();
    for (let i = 0; i < 20; i++) {
        assert.ok(finalState.experiences.some(r => r.id === 'child-proc-' + i));
        assert.ok(finalState.experiences.some(r => r.id === 'parent-proc-' + i));
    }
    assert.deepEqual(finalState.commits.map(c => c.evidenceVersion), finalState.commits.map((_, idx) => idx + 1));
});

test('突破 16 MiB 规模压力测试：增量写入 2500 条大文本记录并验证耗时与完整性', { timeout: 30_000 }, async t => {
    const { dbPath, open, store } = await openSqliteFixture(t);
    await store.applyCommitted({ branches: [main] });

    const count = 2500;
    const chunk = '记忆压力测试内容-'.repeat(450); // ~3600 chars (~7.6 KB UTF-8 JSON per row -> ~19+ MiB total)
    const startWrite = performance.now();
    for (let i = 0; i < count; i++) {
        await store.applyCommitted({
            experiences: [{
                id: 'bulk-' + i,
                sourceId: 'bulk-src-' + i,
                branchId: 'main',
                subjects: ['user', 'cat'],
                visibility: 'shared',
                occurredAt: i + 1,
                knownAtBySubject: { user: i + 1, cat: i + 1 },
                realTime: '2026-11-24T12:00:00.000Z',
                eventType: 'observation',
                quote: `${i}:${chunk}`,
            }],
        });
    }
    const writeMs = performance.now() - startWrite;

    const coldReader = open();
    const startRead = performance.now();
    const loaded = await coldReader.read();
    const coldReadMs = performance.now() - startRead;

    const startWarm = performance.now();
    const warm = await coldReader.read();
    const warmReadMs = performance.now() - startWarm;

    const totalQuoteBytes = loaded.experiences.reduce((sum, row) => sum + Buffer.byteLength(row.quote ?? '', 'utf8'), 0);
    const dbStat = await stat(dbPath);
    t.diagnostic(`16MiB+ stress (${count} rows): quoteBytes=${(totalQuoteBytes / (1024 * 1024)).toFixed(2)} MiB, dbSize=${(dbStat.size / (1024 * 1024)).toFixed(2)} MiB, writeTotal=${writeMs.toFixed(1)}ms (${(writeMs / count).toFixed(3)}ms/tx), coldRead=${coldReadMs.toFixed(1)}ms, warmRead=${warmReadMs.toFixed(3)}ms`);

    assert.ok(totalQuoteBytes > 16 * 1024 * 1024, `Expected > 16 MiB, got ${totalQuoteBytes}`);
    assert.equal(loaded.experiences.length, count);
    assert.equal(loaded.evidenceVersion, count + 1);
    assert.equal(loaded.commits.length, count + 1);
    assert.equal(loaded.experiences[0].quote, `0:${chunk}`);
    assert.equal(loaded.experiences[count - 1].quote, `${count - 1}:${chunk}`);
    assert.equal(warm, loaded);
});
