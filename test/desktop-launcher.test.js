import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('the desktop launcher starts only after handoff, serves the shared directory in safe mode, and exits on EOF', { timeout: 10_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'write-desktop-test-'));
    const data = join(home, 'shared');
    const socket = createServer().listen(0, '127.0.0.1');
    await once(socket, 'listening');
    const origin = `http://127.0.0.1:${socket.address().port}`;
    await new Promise(resolve => socket.close(resolve));
    const root = fileURLToPath(new URL('..', import.meta.url));
    const launcher = join(root, 'apps', 'desktop', 'desktop-launcher.mjs');
    const child = spawn(process.execPath, [launcher], {
        cwd: root, env: { ...process.env, PORT: new URL(origin).port, DATA_DIR: data, SAFE_MODE: '1' },
        windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const closed = once(child, 'close');
    // Also attach a rejection handler immediately for spawn failures.
    void closed.catch(() => {});
    t.after(async () => { if (child.exitCode === null) child.kill(); await closed.catch(() => {}); await rm(home, { recursive: true, force: true }); });
    await assert.rejects(stat(data), { code: 'ENOENT' });
    const readline = createInterface({ input: child.stdout });
    const ready = (async () => {
        for await (const line of readline) if (line === 'WRITE_DESKTOP_READY ' + origin) return true;
        return false;
    })();
    child.stdin.write('start\n');
    assert.equal(await ready, true);
    const health = await fetch(origin + '/api/health');
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    const settings = await fetch(origin + '/api/settings');
    assert.equal((await settings.json()).safeMode, true);
    assert.equal((await stat(data)).isDirectory(), true);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
});
