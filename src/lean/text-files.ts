import fs from 'node:fs/promises';
import path from 'node:path';
import { isBinaryFile } from 'isbinaryfile';
import type { ValidatePath } from '../tools/path-validation.js';
import { detectLineEnding, normalizeLineEndings } from '../utils/lineEndingHandler.js';
import { getSimilarityRatio, runFuzzySearchInWorker } from '../tools/fuzzy-search-worker.js';
import { LeanError } from './errors.js';

export const maxTextBytes = 10 * 1024 * 1024;
const maxPageChars = 32 * 1024;
const maxFuzzyInput = 512 * 1024;
const maxFuzzyQuery = 4 * 1024;

export const excludedContentExtensions = [
    '.pdf', '.doc', '.docx', '.docm', '.dot', '.dotx', '.dotm',
    '.xls', '.xlsx', '.xlsm', '.xlsb', '.xlt', '.xltx', '.xltm',
    '.ppt', '.pptx', '.pptm', '.pot', '.potx', '.potm', '.pps', '.ppsx', '.ppsm',
    '.odt', '.ods', '.odp', '.rtf', '.png', '.jpg', '.jpeg', '.gif',
    '.webp', '.bmp', '.ico', '.tiff', '.avif', '.heic',
];

function assertTextExtension(filePath: string): void {
    if (excludedContentExtensions.includes(path.extname(filePath).toLowerCase())) {
        throw new LeanError('UNSUPPORTED_FILE');
    }
}

export function createTextFiles(validatePath: ValidatePath) {
    async function checkRegularTextFile(filePath: string, allowMissing = false) {
        const stat = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
            if (allowMissing && error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (stat && (!stat.isFile() || await isBinaryFile(filePath))) {
            throw new LeanError('UNSUPPORTED_FILE');
        }
        return stat;
    }

    async function checkedPath(value: string) {
        assertTextExtension(value);
        const filePath = await validatePath(value);
        assertTextExtension(filePath);
        return filePath;
    }

    async function readText(value: string, forEdit = false) {
        const filePath = await checkedPath(value);
        await checkRegularTextFile(filePath);
        const handle = await fs.open(filePath, 'r');
        try {
            const stat = await handle.stat();
            if (!stat.isFile()) throw new LeanError('UNSUPPORTED_FILE');
            if (stat.size > maxTextBytes) throw new LeanError('RESOURCE_LIMIT');
            const buffer = Buffer.alloc(stat.size + 1);
            let size = 0;
            const deadline = performance.now() + 5_000;
            while (size < buffer.length) {
                if (performance.now() >= deadline) throw new LeanError('RESOURCE_LIMIT');
                const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
                if (bytesRead === 0) break;
                size += bytesRead;
            }
            if (size > stat.size) throw new LeanError('RESOURCE_LIMIT');
            const bytes = buffer.subarray(0, size);
            const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
            if (utf16 && forEdit) throw new LeanError('UNSUPPORTED_FILE');
            try {
                return new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', {
                    fatal: forEdit,
                    ignoreBOM: forEdit,
                }).decode(bytes);
            } catch (error) {
                throw new LeanError('UNSUPPORTED_FILE', error);
            }
        } finally {
            await handle.close();
        }
    }

    async function writeText(value: string, content: string, mode: 'rewrite' | 'append' = 'rewrite') {
        const filePath = await checkedPath(value);
        const stat = await checkRegularTextFile(filePath, true);
        if (Buffer.byteLength(content) + (mode === 'append' ? stat?.size ?? 0 : 0) > maxTextBytes) {
            throw new LeanError('RESOURCE_LIMIT');
        }
        if (mode === 'append') await fs.appendFile(filePath, content);
        else await fs.writeFile(filePath, content);
    }

    return {
        async searchPath(value: string) {
            const filePath = await validatePath(value);
            const stat = await fs.stat(filePath);
            if (!stat.isDirectory()) {
                assertTextExtension(value);
                assertTextExtension(filePath);
                await checkRegularTextFile(filePath);
                if (stat.size > maxTextBytes) throw new LeanError('RESOURCE_LIMIT');
            }
            return filePath;
        },
        async readFile(value: string, offset: number, length: number) {
            const content = await readText(value);
            const totalLines = scanLines(content);
            const start = offset < 0 ? Math.max(0, totalLines + offset) : Math.min(offset, totalLines);
            let chars = 0;
            const lines: string[] = [];
            const truncatedLines: number[] = [];
            scanLines(content, (from, to, current) => {
                if (current < start) return true;
                if (lines.length >= length || chars >= maxPageChars) return false;
                // Keep the remaining lines available on the next page when this line would overflow.
                if (lines.length && chars + to - from > maxPageChars) return false;
                let end = Math.min(to, from + maxPageChars);
                if (end < to) {
                    if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--;
                    truncatedLines.push(current);
                }
                lines.push(content.slice(from, end));
                chars += end - from + 1;
                return true;
            });
            const next = start + lines.length;
            return { lines, totalLines, nextOffset: next < totalLines ? next : null, truncatedLines };
        },
        writeText,
        async edit(value: string, oldText: string, newText: string, expected: number) {
            const content = await readText(value, true);
            const ending = detectLineEnding(content);
            const search = normalizeLineEndings(oldText, ending);
            let count = 0;
            for (let at = content.indexOf(search); at !== -1; at = content.indexOf(search, at + search.length)) count++;
            if (count === expected) {
                const replacement = normalizeLineEndings(newText, ending);
                const bytes = Buffer.byteLength(content) + count * (Buffer.byteLength(replacement) - Buffer.byteLength(search));
                if (bytes > maxTextBytes) throw new LeanError('RESOURCE_LIMIT');
                await writeText(value, content.split(search).join(replacement));
                return { outcome: 'applied', replacements: count };
            }
            if (count) return { outcome: 'not_applied', reason: 'count_mismatch', expected, actual: count };
            if (content.length <= maxFuzzyInput && search.length <= maxFuzzyQuery) {
                const result = await runFuzzySearchInWorker(content, search, 2_000);
                if (result.value && getSimilarityRatio(search, result.value) >= 0.7) {
                    return { outcome: 'not_applied', reason: 'fuzzy_suggestion', suggestion: result.value.slice(0, maxFuzzyQuery) };
                }
            }
            return { outcome: 'not_applied', reason: 'no_match' };
        },
    };
}

function scanLines(text: string, visit?: (from: number, to: number, line: number) => boolean): number {
    let start = 0;
    let lines = 0;
    for (let i = 0; i < text.length; i++) {
        if (text[i] !== '\n' && text[i] !== '\r') continue;
        if (visit && !visit(start, i, lines)) return lines;
        lines++;
        if (text[i] === '\r' && text[i + 1] === '\n') i++;
        start = i + 1;
    }
    if (start < text.length && (!visit || visit(start, text.length, lines))) lines++;
    return lines;
}
