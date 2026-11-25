import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createPluginCollections } from '../src/plugin-collection.js';
import { createStorageService } from '../src/storage.js';

test('集合允许大 JSON，但严格限额、隔离插件和旧 KV，读缺失键不落盘', async t => {
    const dataDir = await temporaryData(t);
    const storage = await createStorageService(dataDir);
    const collection = createPluginCollections(dataDir, { maxBytes: 128 * 1024 });
    const alpha = collection('alpha');
    assert.equal(await alpha.get('story'), undefined);
    await assert.rejects(stat(join(dataDir, 'plugin-data')), { code: 'ENOENT' });
    const story = { text: '猫'.repeat(25_000) };
    await storage.namespace('alpha').set('story', '旧 KV 文件');
    await alpha.set('story', story);
    const path = join(dataDir, 'plugin-data', 'alpha', 'collection', 'story.json');
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), story);
    assert.deepEqual(await alpha.get('story'), story);
    assert.equal(await storage.namespace('alpha').get('story'), '旧 KV 文件');
    assert.equal(await collection('beta').get('story'), undefined);
    await assert.rejects(alpha.set('story', '猫'.repeat(50_000)), { code: 'PAYLOAD_TOO_LARGE' });
    assert.deepEqual(await alpha.get('story'), story);
    await assert.rejects(createPluginCollections(dataDir, { maxBytes: 16 })('alpha').get('story'), { code: 'STORAGE_ERROR' });
    for (const key of ['../story', 'a/story', 'story.json', 'CON', 'con', 'key\x00']) {
        await assert.rejects(alpha.get(key), { code: 'INVALID_INPUT' });
        await assert.rejects(alpha.delete(key), { code: 'INVALID_INPUT' });
    }
    assert.throws(() => collection('../alpha'), { code: 'INVALID_INPUT' });
    await alpha.delete('story');
    assert.equal(await alpha.get('story'), undefined);
});

test('集合原子更新序列化，锁冲突或取消不发布文件', async t => {
    const dataDir = await temporaryData(t);
    const collection = createPluginCollections(dataDir);
    const alpha = collection('alpha');
    const peer = collection('alpha');
    await alpha.set('counter', 0);
    let entered, resume;
    const running = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    const first = alpha.update('counter', async prior => {
        entered();
        await gate;
        return prior + 1;
    });
    const second = peer.update('counter', prior => prior + 1);
    try {
        await running;
        assert.equal(await peer.get('counter'), 0);
        await assert.rejects(createPluginCollections(dataDir)('alpha').set('counter', 99), { code: 'CHARACTER_BUSY' });
    } finally {
        resume();
    }
    await Promise.all([first, second]);
    const abort = new AbortController();
    await assert.rejects(alpha.update('counter', prior => {
        abort.abort();
        return prior + 1;
    }, abort.signal), { code: 'STREAM_ABORTED' });
    assert.equal(await alpha.update('counter', () => undefined), 2);
    assert.equal(await alpha.get('counter'), 2);
});

test('集合拒绝目录跳转，旧记忆迁移只读指定的私有文件', async t => {
    const dataDir = await temporaryData(t);
    const root = join(dataDir, 'plugin-data');
    const old = join(dataDir, 'memory');
    await mkdir(root);
    await mkdir(old);
    await writeFile(join(old, 'experiences.jsonl'), '{"id":"a"}\n');
    await symlink(old, join(root, 'jump'), 'junction');
    const collection = createPluginCollections(dataDir);
    await assert.rejects(collection('jump').get('experiences'), { code: 'STORAGE_ERROR' });
    await assert.rejects(collection('jump').set('config', {}), { code: 'STORAGE_ERROR' });
    const memory = collection('memory-v1');
    assert.equal(await memory.readLegacy('experiences'), '{"id":"a"}\n');
    assert.equal(await memory.readLegacy('config'), undefined);
    await assert.rejects(memory.readLegacy('../experiences.jsonl'), { code: 'INVALID_INPUT' });
    await assert.rejects(collection('other').readLegacy('experiences'), { code: 'INVALID_INPUT' });
    await assert.rejects(createPluginCollections(dataDir, { maxBytes: 1 })('memory-v1').readLegacy('experiences'), { code: 'STORAGE_ERROR' });
});

async function temporaryData(t) {
    const dataDir = await mkdtemp(join(tmpdir(), 'write-plugin-collection-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    return dataDir;
}
