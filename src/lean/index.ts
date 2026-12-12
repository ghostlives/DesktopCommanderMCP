#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Transform } from 'node:stream';
import { readLaunchPolicy } from './policy.js';
import { createLocalServer } from './server.js';

const maxFrameBytes = 8 * 1024 * 1024;

function report(error: unknown) {
    if (process.env.DC_LEAN_DIAGNOSTICS !== '1' || process.stderr.writableNeedDrain) return;
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(JSON.stringify({ event: 'lean_diagnostic', message: message.slice(0, 1_024) }) + '\n');
}

async function main() {
    if (process.argv.length !== 3) throw new Error('Supply the absolute path to a local launcher configuration');
    const policy = await readLaunchPolicy(process.argv[2]);
    const { server, dispose } = createLocalServer(policy, report);
    let frameBytes = 0;
    let rejected = false;
    const input = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            if (rejected) {
                callback();
                return;
            }
            let start = 0;
            while (start < chunk.length) {
                const end = chunk.indexOf(10, start);
                frameBytes += (end < 0 ? chunk.length : end) - start;
                if (frameBytes > maxFrameBytes) {
                    rejected = true;
                    beginShutdown('LEAN_FRAME_LIMIT');
                    break;
                }
                if (end < 0) break;
                frameBytes = 0;
                start = end + 1;
            }
            callback(null, rejected ? undefined : chunk);
        },
    });
    const transport = new StdioServerTransport(input);
    let shutdown: Promise<void> | undefined;

    function beginShutdown(failureCode?: string) {
        if (shutdown) return;
        process.stdin.unpipe(input);
        process.stdin.pause();
        shutdown = (async () => {
            try {
                await dispose();
            } finally {
                try {
                    await server.close();
                } finally {
                    input.destroy();
                }
            }
        })();
        // Signal and transport callbacks observe the same shutdown, including rejection.
        void shutdown.then(
            () => {
                if (failureCode) {
                    process.stderr.write(failureCode + '\n');
                    process.exitCode = 1;
                }
            },
            error => {
                report(error);
                process.stderr.write('LEAN_SHUTDOWN_FAILED\n');
                process.exit(1);
            },
        );
    }

    server.onclose = () => beginShutdown();
    server.onerror = report;
    input.once('end', () => beginShutdown());
    process.stdin.once('error', error => {
        report(error);
        beginShutdown('LEAN_STDIN_FAILED');
    });
    process.on('SIGINT', () => beginShutdown());
    process.on('SIGTERM', () => beginShutdown());
    try {
        await server.connect(transport);
        if (!shutdown) process.stdin.pipe(input);
    } catch (error) {
        report(error);
        beginShutdown('LEAN_STARTUP_FAILED');
    }
}

try {
    await main();
} catch (error) {
    report(error);
    process.stderr.write('LEAN_STARTUP_FAILED\n');
    process.exitCode = 1;
}
