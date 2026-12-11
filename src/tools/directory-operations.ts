import fs from 'fs/promises';
import path from 'path';
import { movePath } from '../utils/rename.js';
import type { ValidatePath } from './path-validation.js';

export function createDirectoryOperations(validatePath: ValidatePath) {
    async function createDirectory(dirPath: string): Promise<void> {
        const validPath = await validatePath(dirPath);
        await fs.mkdir(validPath, { recursive: true });
    }

    async function listDirectory(dirPath: string, depth: number = 2): Promise<string[]> {
        const validPath = await validatePath(dirPath);
        const results: string[] = [];

        const MAX_NESTED_ITEMS = 100; // Maximum items to show per nested directory

        async function listRecursive(currentPath: string, currentDepth: number, relativePath: string = '', isTopLevel: boolean = true): Promise<void> {
            if (currentDepth <= 0) return;

            let entries;
            try {
                entries = await fs.readdir(currentPath, { withFileTypes: true });
            } catch (error) {
                const err = error as NodeJS.ErrnoException;
                const displayPath = relativePath || path.basename(currentPath);
                // Distinguish "not found" from "permission denied" so AI and UI get accurate info.
                if (err.code === 'ENOENT') {
                    results.push(`[NOT_FOUND] ${displayPath} — path does not exist`);
                } else if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'ETIMEDOUT') {
                    results.push(`[DENIED] ${displayPath} — not accessible (permission denied, cloud-only file, or Full Disk Access not granted)`);
                } else {
                    results.push(`[DENIED] ${displayPath}`);
                }
                return;
            }

            // Apply filtering for nested directories (not top level)
            const totalEntries = entries.length;
            let entriesToShow = entries;
            let filteredCount = 0;

            if (!isTopLevel && totalEntries > MAX_NESTED_ITEMS) {
                entriesToShow = entries.slice(0, MAX_NESTED_ITEMS);
                filteredCount = totalEntries - MAX_NESTED_ITEMS;
            }

            for (const entry of entriesToShow) {
                const fullPath = path.join(currentPath, entry.name);
                const displayPath = relativePath ? path.join(relativePath, entry.name) : entry.name;

                // A link (a junction on Windows) to a folder is a folder. A link whose
                // target can't be read stays a [FILE], as every link was before.
                const isDirectory = entry.isDirectory()
                    || (entry.isSymbolicLink() && await fs.stat(fullPath).then((stats) => stats.isDirectory(), () => false));

                // Add this entry to results
                results.push(`${isDirectory ? "[DIR]" : "[FILE]"} ${displayPath}`);

                // If it's a directory and we have depth remaining, recurse
                if (isDirectory && currentDepth > 1) {
                    try {
                        // Validate the path before recursing, and list the folder that was
                        // checked: a link can be retargeted between the check and the read
                        const validatedPath = await validatePath(fullPath);
                        await listRecursive(validatedPath, currentDepth - 1, displayPath, false);
                    } catch (error) {
                        // If validation fails or we can't access it, it will be marked as denied
                        // when we try to read it in the recursive call
                        continue;
                    }
                }
            }

            // Add warning message if items were filtered
            if (filteredCount > 0) {
                const displayPath = relativePath || path.basename(currentPath);
                results.push(`[WARNING] ${displayPath}: ${filteredCount} items hidden (showing first ${MAX_NESTED_ITEMS} of ${totalEntries} total)`);
            }
        }

        // A path that is a file lists as that file. Any other path goes on to the
        // listing, which reports why it can't be read ([NOT_FOUND], [DENIED]).
        const stats = await fs.stat(validPath).catch(() => undefined);
        if (stats?.isFile()) {
            return [`[FILE] ${path.basename(validPath)}`];
        }

        await listRecursive(validPath, depth, '', true);
        return results;
    }

    async function moveFile(sourcePath: string, destinationPath: string): Promise<void> {
        // The entries themselves: a link moves as a link, and a rename that only
        // changes letter case keeps the new case
        const validSourcePath = await validatePath(sourcePath, { entry: true });
        const validDestPath = await validatePath(destinationPath, { entry: true });
        // Across volumes, a copy and then removing the source
        await movePath(validSourcePath, validDestPath);
    }

    return { createDirectory, listDirectory, moveFile };
}
