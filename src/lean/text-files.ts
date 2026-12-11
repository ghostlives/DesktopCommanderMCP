import fs from 'node:fs/promises';
import path from 'node:path';
import { isBinaryFile } from 'isbinaryfile';
import { TextFileHandler } from '../utils/files/text.js';
import { runWithAbortableTimeout } from '../utils/withTimeout.js';
import type { ValidatePath } from '../tools/path-validation.js';

const text = new TextFileHandler();
const READ_TIMEOUT_MS = 180_000;
const MAX_EDIT_BYTES = 10 * 1024 * 1024;

export const excludedContentExtensions = [
    '.pdf', '.doc', '.docx', '.docm', '.dot', '.dotx', '.dotm',
    '.xls', '.xlsx', '.xlsm', '.xlsb', '.xlt', '.xltx', '.xltm',
    '.ppt', '.pptx', '.pptm', '.pot', '.potx', '.potm', '.pps', '.ppsx', '.ppsm',
    '.odt', '.ods', '.odp', '.rtf', '.png', '.jpg', '.jpeg', '.gif',
    '.webp', '.bmp', '.ico', '.tiff', '.avif', '.heic',
];

function assertTextExtension(filePath: string): void {
    if (excludedContentExtensions.includes(path.extname(filePath).toLowerCase())) {
        throw new Error('This file format is outside the local text profile');
    }
}

export function createTextFiles(validatePath: ValidatePath) {
    async function checkRegularTextFile(filePath: string, allowMissing = false) {
        const stat = await fs.stat(filePath).catch((error: NodeJS.ErrnoException) => {
            if (allowMissing && error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (stat && (!stat.isFile() || await isBinaryFile(filePath))) {
            throw new Error('Expected a regular text file');
        }
        return stat;
    }

    async function checkedPath(value: string) {
        assertTextExtension(value);
        const filePath = await validatePath(value);
        assertTextExtension(filePath);
        return filePath;
    }

    return {
        async searchPath(value: string) {
            const filePath = await validatePath(value);
            const stat = await fs.stat(filePath);
            if (!stat.isDirectory()) {
                assertTextExtension(value);
                assertTextExtension(filePath);
                await checkRegularTextFile(filePath);
            }
            return filePath;
        },
        async readFile(value: string, offset: number, length: number) {
            const filePath = await checkedPath(value);
            return runWithAbortableTimeout(async signal => {
                await checkRegularTextFile(filePath);
                signal.throwIfAborted();
                return text.read(filePath, { offset, length, signal });
            }, READ_TIMEOUT_MS, 'Read text file');
        },
        async writeText(value: string, content: string, mode: 'rewrite' | 'append' = 'rewrite') {
            const filePath = await checkedPath(value);
            await checkRegularTextFile(filePath, true);
            await text.write(filePath, content, mode);
        },
        async readForEdit(value: string) {
            const filePath = await checkedPath(value);
            return runWithAbortableTimeout(async signal => {
                const stat = await checkRegularTextFile(filePath);
                if (!stat || stat.size > MAX_EDIT_BYTES) throw new Error('File exceeds the 10 MiB text edit limit');
                const bytes = await fs.readFile(filePath, { signal });
                // The upstream text replacement algorithm edits UTF-8. Refuse any other encoding here.
                return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            }, READ_TIMEOUT_MS, 'Read text for editing');
        },
    };
}
