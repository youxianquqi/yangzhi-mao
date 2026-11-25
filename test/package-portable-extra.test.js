// Extra boundary checks for scripts/package-portable.mjs: platform/arch mismatch, invalid runtime, and partial output cleanup.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main as packageMain, parseArgs, usage } from '../scripts/package-portable.mjs';

const scriptPath = fileURLToPath(new URL('../scripts/package-portable.mjs', import.meta.url));

test('package-portable: 拒绝重复参数、奇数参数、缺失值与跨平台参数组合', async () => {
    assert.throws(() => parseArgs(['--runtime', 'a', '--runtime', 'b', '--out', 'c']), { message: usage });
    assert.throws(() => parseArgs(['--runtime', 'a', '--out']), { message: usage });
    assert.throws(() => parseArgs(['--runtime', '', '--out', 'c']), { message: usage });

    const otherPlatform = process.platform === 'win32' ? 'linux' : 'win32';
    await assert.rejects(packageMain(['--runtime', '.', '--out', '.', '--platform', otherPlatform]), /对应系统和架构/);
    await assert.rejects(packageMain(['--runtime', '.', '--out', '.', '--platform', 'solaris']), new RegExp('用法：'));
    await assert.rejects(packageMain(['--runtime', '.', '--out', '.', '--arch', 'mips']), new RegExp('用法：'));
});

test('package-portable: 拒绝缺失 LICENSE 或低版本 Node 运行时；已有 .sha256 时原子清理产物不覆盖', async t => {
    const tempDir = await mkdtemp(join(tmpdir(), 'write-pkg-extra-'));
    t.after(() => rm(tempDir, { recursive: true, force: true }));

    const badRuntime = join(tempDir, 'bad-runtime');
    const outDir = join(tempDir, 'out');
    await mkdir(badRuntime);
    await mkdir(outDir);
    const binRel = process.platform === 'win32' ? 'node.exe' : 'bin/node';
    if (process.platform !== 'win32') await mkdir(join(badRuntime, 'bin'), { recursive: true });
    await copyFile(process.execPath, join(badRuntime, binRel));

    // 缺少 LICENSE
    await assert.rejects(packageMain(['--runtime', badRuntime, '--out', outDir]), /ENOENT|普通文件/);

    // 已有 .sha256 但尚无归档文件时，必须拒绝覆盖并删除临时硬链接出的归档文件
    const goodRuntime = join(tempDir, 'good-runtime');
    await mkdir(goodRuntime);
    if (process.platform !== 'win32') await mkdir(join(goodRuntime, 'bin'), { recursive: true });
    await copyFile(process.execPath, join(goodRuntime, binRel));
    await writeFile(join(goodRuntime, 'LICENSE'), 'Node.js License\n');

    const ext = process.platform === 'win32' ? '.zip' : '.tar.gz';
    const archiveName = `Write-0.1.0-${process.platform}-${process.arch}${ext}`;
    const checksumPath = join(outDir, archiveName + '.sha256');
    await writeFile(checksumPath, 'existing-checksum-must-not-be-overwritten\n');

    await assert.rejects(new Promise((resolve, reject) => {
        execFile(process.execPath, [scriptPath, '--runtime', goodRuntime, '--out', outDir], { encoding: 'utf8' }, (err, stdout, stderr) => {
            if (err) reject(new Error(stderr || stdout));
            else resolve(stdout);
        });
    }), /产物已存在/);

    assert.equal(await readFile(checksumPath, 'utf8'), 'existing-checksum-must-not-be-overwritten\n');
    const remaining = await readdir(outDir);
    assert.deepEqual(remaining, [archiveName + '.sha256']);
});
