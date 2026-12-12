import fs from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../utils/rename.js';
import type { ValidatePath } from '../tools/path-validation.js';

export const directoryLimits = { entries: 512, bytes: 64 * 1024, timeMs: 2_000 };

export function createDirectories(validatePath: ValidatePath) {
    return {
        async create(value: string) {
            await fs.mkdir(await validatePath(value), { recursive: true });
        },
        async move(source: string, destination: string) {
            const from = await validatePath(source, { entry: true });
            const to = await validatePath(destination, { entry: true });
            // Keep a move within the native rename boundary, without recursive copy.
            await renameWithRetry(from, to);
        },
        async list(value: string, depth: number) {
            const root = await validatePath(value);
            const deadline = performance.now() + directoryLimits.timeMs;
            const entries: Array<{ name: string; kind: 'directory' | 'link' | 'file' }> = [];
            let bytes = 0;
            let truncated = false;

            async function walk(directory: string, prefix: string, remaining: number) {
                const handle = await fs.opendir(directory, { bufferSize: 16 });
                try {
                    while (!truncated) {
                        if (performance.now() >= deadline) {
                            truncated = true;
                            break;
                        }
                        const entry = await handle.read();
                        if (!entry) break;
                        const name = prefix + entry.name;
                        const kind = entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : 'file';
                        const row = { name, kind } as const;
                        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
                        if (entries.length >= directoryLimits.entries || bytes > directoryLimits.bytes) {
                            truncated = true;
                            break;
                        }
                        entries.push(row);
                        if (kind === 'directory' && remaining > 1) {
                            const child = await validatePath(path.join(directory, entry.name));
                            if (performance.now() >= deadline) truncated = true;
                            else await walk(child, name + '/', remaining - 1);
                        }
                    }
                } finally {
                    await handle.close();
                }
            }

            if ((await fs.stat(root)).isFile()) entries.push({ name: path.basename(root), kind: 'file' });
            else await walk(root, '', depth);
            return { entries, truncated };
        },
    };
}
