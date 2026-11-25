// Smoke test for generated portable archive without depending on third-party tools.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const prefix = 'write-smoke-test-';
const isWindows = process.platform === 'win32';

/**
 * @param {string} archivePath
 * @returns {Promise<void>}
 */
export async function smokeTestPortable(archivePath) {
    if (typeof archivePath !== 'string' || !archivePath.trim()) throw new Error('请指定便携包路径。');
    const archive = resolve(archivePath);
    const scratch = resolve(tmpdir());
    const tempDir = await mkdtemp(join(scratch, prefix));
    try {
        console.log('解压便携包进行冒烟验证：' + archive);
        if (isWindows) {
            execFileSync('tar.exe', ['-xf', archive, '-C', tempDir], { stdio: 'inherit', windowsHide: true });
        } else {
            execFileSync('tar', ['-xzf', archive, '-C', tempDir], { stdio: 'inherit' });
        }

        const entries = await readdir(tempDir);
        const appDirName = entries.find(name => !name.startsWith('.'));
        if (!appDirName) throw new Error('解压产物为空。');
        const appDir = join(tempDir, appDirName);

        const nodeBinary = isWindows ? join(appDir, 'runtime', 'node.exe') : join(appDir, 'runtime', 'bin', 'node');
        const stat = await lstat(nodeBinary);
        if (!stat.isFile()) throw new Error('缺少内置 Node 运行时：' + nodeBinary);

        const port = await getFreePort();
        const dataDir = join(tempDir, 'smoke-data');
        await mkdir(dataDir, { recursive: true });

        // Do not accidentally test a system preload or fetch a missing bundled dependency.
        const { NODE_OPTIONS, NODE_PATH, NODE_CHANNEL_FD, ...env } = process.env;
        const launchEnv = { ...env, PORT: String(port), DATA_DIR: dataDir, WRITE_NO_BROWSER: '1', npm_config_offline: 'true' };
        checkMcp(nodeBinary, appDir, launchEnv);

        console.log('使用内置运行时启动服务：' + nodeBinary + ' (port ' + port + ')');
        const child = spawn(nodeBinary, ['scripts/start-local.mjs', '--no-browser', '--safe-mode'], {
            cwd: appDir, env: launchEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false, detached: !isWindows, windowsHide: true,
        });

        let spawnError;
        let closed = false;
        const close = new Promise(resolve => child.once('close', () => { closed = true; resolve(true); }));
        child.on('error', error => { spawnError ??= error; });
        const running = () => child.exitCode === null && child.signalCode === null;
        let output = '';
        let stdout = '';
        let bound = false;
        const address = 'http://127.0.0.1:' + port;
        const readyLine = 'Write 已启动：' + address;
        const record = d => { output = (output + d).slice(-8192); };
        child.stdout?.setEncoding('utf8').on('data', d => {
            record(d);
            stdout = (stdout + d).slice(-8192);
            bound ||= stdout.split(/\r?\n/).includes(readyLine);
        });
        child.stderr?.setEncoding('utf8').on('data', record);

        try {
            const healthUrl = address + '/api/health';
            let ready = false;
            for (let attempt = 0; attempt < 40; attempt++) {
                if (spawnError) throw spawnError;
                if (!running() || closed) throw new Error('便携版服务提前退出。\n' + output);
                await Promise.race([close, delay(250)]);
                if (!bound || !running()) continue;
                try {
                    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
                    if (res.status === 200) {
                        const json = await res.json();
                        if (running() && json?.status === 'ok') {
                            ready = true;
                            console.log('冒烟测试成功：GET /api/health 返回 200 ok (agent: ' + json.agent + ')');
                            break;
                        }
                    }
                } catch {}
            }
            if (!ready) {
                throw new Error('便携版启动超时，未能访问 /api/health。\n服务输出：\n' + output);
            }
        } finally {
            await stopTree(child, close, running);
        }
    } finally {
        if (dirname(tempDir) !== scratch || !basename(tempDir).startsWith(prefix)) throw new Error('测试临时目录不在预期位置。');
        await rm(tempDir, { recursive: true, force: true, maxRetries: 5 });
    }
}

/** Checks that the archive actually contains an invocable dependency-free MCP, not a dangling npm script.
 * @param {string} node @param {string} cwd @param {NodeJS.ProcessEnv} env
 */
function checkMcp(node, cwd, env) {
    const request = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'portable-smoke', version: '1' },
    } };
    const output = execFileSync(node, ['mcp/server.mjs'], { cwd, env, input: JSON.stringify(request) + '\n',
        encoding: 'utf8', timeout: 5_000, windowsHide: true });
    const reply = JSON.parse(output);
    if (reply?.jsonrpc !== '2.0' || reply.id !== request.id || !reply.result?.capabilities?.tools) {
        throw new Error('便携包内置 MCP 未能完成握手。');
    }
}

/** Wait for the spawned process and any descendant-held stdio before removing the extracted runtime.
 * @param {import('node:child_process').ChildProcess} child @param {Promise<boolean>} close @param {()=>boolean} running
 */
async function stopTree(child, close, running) {
    const pid = child.pid;
    if (!pid) return; // Spawn never succeeded.
    let treeFailure = false;
    if (isWindows && running()) {
        const root = process.env.SystemRoot || process.env.WINDIR;
        if (!root || !isAbsolute(root)) treeFailure = true;
        else {
            // Kill the tree while its root is alive, and avoid a PATH shim for a system executable.
            const killed = await new Promise(resolve => execFile(join(root, 'System32', 'taskkill.exe'),
                ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, timeout: 5_000 }, error => resolve(!error)));
            treeFailure = !killed && running();
        }
        if (treeFailure && running()) child.kill('SIGKILL');
    } else if (!isWindows) {
        signalGroup(pid, 'SIGTERM');
        await Promise.race([close, delay(500)]);
        signalGroup(pid, 'SIGKILL');
    }
    if (!await Promise.race([close, delay(5_000, false, { ref: false })]) || treeFailure) {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        throw new Error('无法确认便携包冒烟进程树已完全退出。');
    }
}

/** @param {number} pid @param {NodeJS.Signals} signal */
function signalGroup(pid, signal) {
    try { process.kill(-pid, signal); }
    catch (error) { if (error?.code !== 'ESRCH') throw error; }
}

async function getFreePort() {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    await new Promise(r => server.close(r));
    return port;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const archive = process.argv[2];
    if (!archive) {
        console.error('用法：node scripts/smoke-portable.mjs <便携包路径>');
        process.exit(1);
    }
    try {
        await smokeTestPortable(archive);
    } catch (err) {
        console.error('便携版冒烟测试失败：' + (err instanceof Error ? err.message : String(err)));
        process.exit(1);
    }
}
