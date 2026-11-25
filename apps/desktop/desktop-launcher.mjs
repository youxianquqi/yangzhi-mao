import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Desktop needs Node.js 22 or later');

// The supervisor attaches its OS process job/group before sending this handshake.
let input = '';
let started = false;
let closed = false;
let listening = false;

function shutdown() {
    closed = true;
    if (listening) process.emit('SIGTERM');
}

process.stdin.once('end', shutdown);
process.stdin.once('error', shutdown);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    if (started) return;
    input += chunk;
    if (!'start\n'.startsWith(input)) {
        process.stdin.pause();
        process.exitCode = 1;
    } else if (input === 'start\n') {
        started = true;
        void launch();
    }
});

async function launch() {
    try {
        const { start } = await import(pathToFileURL(resolve('server.js')).href);
        if (closed) return;
        await start(url => {
            listening = true;
            if (closed) shutdown();
            else process.stdout.write('WRITE_DESKTOP_READY ' + url + '\n');
        });
    } catch (error) {
        console.error('Write desktop backend failed:', error?.code ?? error?.name ?? 'unknown');
        process.stdin.pause();
        process.exitCode = 1;
    }
}
