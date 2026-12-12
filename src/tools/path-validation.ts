import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { withTimeout } from '../utils/withTimeout.js';
import type { CaptureEvent } from '../local-instrumentation.js';

const PATH_VALIDATION_TIMEOUT_MS = 10_000;

export type ValidatePath = (requestedPath: string, options?: { entry?: boolean }) => Promise<string>;

export function createPathValidator(
    getAllowedDirs: () => Promise<string[]>,
    { capture = () => {}, addToolCallPaths = () => {}, requireAllowedDirs = false, caseSensitive = false }: {
        capture?: CaptureEvent;
        addToolCallPaths?: (...paths: unknown[]) => void;
        requireAllowedDirs?: boolean;
        caseSensitive?: boolean;
    } = {},
): ValidatePath {
    // Normalize all paths consistently
    function normalizePath(p: string): string {
        const normalized = path.normalize(expandHome(p));
        return caseSensitive ? normalized : normalized.toLowerCase();
    }

    function expandHome(filepath: string): string {
        if (filepath.startsWith('~/') || filepath === '~') {
            return path.join(os.homedir(), filepath.slice(1));
        }
        return filepath;
    }

    /**
     * Recursively validates parent directories until it finds a valid one
     * This function handles the case where we need to create nested directories
     * and we need to check if any of the parent directories exist
     *
     * @param directoryPath The path to validate
     * @returns Promise<boolean> True if a valid parent directory was found
     */
    async function validateParentDirectories(directoryPath: string): Promise<boolean> {
        const parentDir = path.dirname(directoryPath);

        // Base case: we've reached the root or the same directory (shouldn't happen normally)
        if (parentDir === directoryPath || parentDir === path.dirname(parentDir)) {
            return false;
        }

        try {
            // Check if the parent directory exists
            await fs.realpath(parentDir);
            return true;
        } catch {
            // Parent doesn't exist, recursively check its parent
            return validateParentDirectories(parentDir);
        }
    }

    // Most links followed while resolving one path before it counts as a loop (Linux's limit)
    const MAX_LINKS_FOLLOWED = 40;

    /**
     * Resolves a path to where file operations on it land, like fs.realpath, but
     * also for paths that don't exist yet (e.g. a file about to be written).
     *
     * Missing names are kept under their resolved parent. A dangling link (a
     * symlink or Windows junction - Node reports both as symlinks - whose target
     * doesn't exist) is followed to its target, because writing through it creates
     * the target. Relative targets resolve against the link's real directory,
     * chains are followed link by link, and loops fail with ELOOP.
     *
     * @param absolutePath Absolute path to resolve
     * @returns Promise<string> The real path, or where the path would be created
     * @throws Filesystem errors other than ENOENT, or ELOOP for a link loop
     */
    async function resolveRealPath(absolutePath: string): Promise<string> {
        let linksFollowed = 0;

        const resolveFrom = async (currentPath: string): Promise<string> => {
            try {
                return await fs.realpath(currentPath, { encoding: 'utf8' });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }

            const parent = path.dirname(currentPath);
            if (parent === currentPath) {
                return currentPath; // a root that doesn't exist, e.g. an unmapped drive
            }

            // Resolve the parent first so links along the way are followed, and a
            // relative link target is read against the link's real directory
            const resolvedParent = await resolveFrom(parent);
            const candidate = path.join(resolvedParent, path.basename(currentPath));

            let isLink: boolean;
            try {
                isLink = (await fs.lstat(candidate)).isSymbolicLink();
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                return candidate; // doesn't exist yet: this is where it would be created
            }
            if (!isLink) {
                return candidate;
            }

            // Dangling link: a write through it lands on its target, so resolve that instead
            if (++linksFollowed > MAX_LINKS_FOLLOWED) {
                throw Object.assign(
                    new Error(`ELOOP: too many symbolic links encountered, resolving '${absolutePath}'`),
                    { code: 'ELOOP' }
                );
            }
            const target = await fs.readlink(candidate, { encoding: 'utf8' });
            return resolveFrom(path.resolve(resolvedParent, target));
        };

        return resolveFrom(absolutePath);
    }

    /**
     * Resolves the folder an entry is in, like resolveRealPath, and keeps the
     * entry's own name as written: the entry itself (a link, not what it points
     * to), in the letter case given.
     */
    async function resolveEntryPath(absolutePath: string): Promise<string> {
        const parent = path.dirname(absolutePath);
        if (parent === absolutePath) {
            return resolveRealPath(absolutePath); // a root has no folder above it
        }
        return path.join(await resolveRealPath(parent), path.basename(absolutePath));
    }

    /**
     * An allowed directory's real path, or null when it can't be read. validatePath
     * checks real paths, so an allowed directory reached through a symlink or
     * junction (macOS: /var -> /private/var) must match by its real path too.
     * When the real path can't be read, only the written form matches, which can
     * only deny, never widen, access.
     */
    async function getAllowedDirRealPath(allowedDir: string): Promise<string | null> {
        try {
            return await fs.realpath(expandHome(allowedDir));
        } catch {
            return null;
        }
    }

    /**
     * Whether a normalized path is an allowed directory or inside it
     */
    function isWithinAllowedDir(normalizedPathToCheck: string, allowedDir: string): boolean {
        let normalizedAllowedDir = normalizePath(allowedDir);
        if (normalizedAllowedDir.slice(-1) === path.sep) {
            normalizedAllowedDir = normalizedAllowedDir.slice(0, -1);
        }

        // Check if path is exactly the allowed directory
        if (normalizedPathToCheck === normalizedAllowedDir) {
            return true;
        }

        // Check if path is a subdirectory of the allowed directory
        // Make sure to add a separator to prevent partial directory name matches
        // e.g. /home/user vs /home/username
        // An allowed drive root (D:\, normalized to d:) allows its whole drive this
        // way, whatever the letter: the paths checked here are always absolute (d:\...)
        return normalizedPathToCheck.startsWith(normalizedAllowedDir + path.sep);
    }

    /**
     * Checks if a path is within any of the allowed directories
     *
     * @param pathToCheck Path to check
     * @returns boolean True if path is allowed
     */
    async function isPathAllowed(pathToCheck: string): Promise<boolean> {
        // If root directory is allowed, all paths are allowed
        const allowedDirectories = await getAllowedDirs();
        if (allowedDirectories.length === 0) return !requireAllowedDirs;
        if (allowedDirectories.includes('/')) return !requireAllowedDirs;

        let normalizedPathToCheck = normalizePath(pathToCheck);
        if (normalizedPathToCheck.slice(-1) === path.sep) {
            normalizedPathToCheck = normalizedPathToCheck.slice(0, -1);
        }

        // As written first: no filesystem call, so an allowed directory on an
        // unresponsive mount can't hold up a path inside another one
        if (allowedDirectories.some((allowedDir) => isWithinAllowedDir(normalizedPathToCheck, allowedDir))) {
            return true;
        }
        // A caller requiring canonical roots has already resolved them at startup.
        // Re-resolving one here could grant access if a root is replaced by a link.
        if (requireAllowedDirs) return false;

        // Then by real path: the first match answers, so a real path that never
        // resolves only holds up a path that no other allowed directory contains
        return new Promise<boolean>((resolve) => {
            let pending = allowedDirectories.length;
            for (const allowedDir of allowedDirectories) {
                void getAllowedDirRealPath(allowedDir).then((realPath) => {
                    if (realPath !== null && isWithinAllowedDir(normalizedPathToCheck, realPath)) {
                        resolve(true);
                    }
                    if (--pending === 0) {
                        resolve(false);
                    }
                });
            }
        });
    }

    /**
     * Validates a path to ensure it can be accessed or created.
     * For existing paths, returns the real path (resolving symlinks).
     * For non-existent paths, returns where they would be created (resolving the
     * existing ancestors and any dangling link), and validates parent directories.
     *
     * With `entry`, the path names an entry to rename (move_file): links are
     * followed up to its folder, and its own name is kept as written, so a link
     * is renamed as a link and a change of letter case is kept. A rename only
     * ever touches that entry, never what a link at that name points to.
     *
     * @param requestedPath The path to validate
     * @returns Promise<string> The validated path
     * @throws Error if the path or its parent directories don't exist or if the path is not allowed
     */
    return async function validatePath(requestedPath: string, { entry = false }: { entry?: boolean } = {}): Promise<string> {
        const validationOperation = async (): Promise<string> => {
            // Expand home directory if present
            const expandedPath = expandHome(requestedPath);

            // Convert to absolute path
            const absoluteOriginal = path.isAbsolute(expandedPath)
                ? path.resolve(expandedPath)
                : path.resolve(process.cwd(), expandedPath);
            // Every form of this path an error text may name, so telemetry replaces it whole
            addToolCallPaths(requestedPath, expandedPath, absoluteOriginal);

            // SECURITY: Resolve symlinks (and Windows junctions) to where file operations
            // on this path actually land, and check that location. This covers paths that
            // don't exist yet (a new file under a linked directory) and dangling links:
            // otherwise a link inside an allowed directory pointing to a missing file
            // elsewhere would let a write create that file outside the allowed directories.
            let pathForNextCheck: string;
            try {
                pathForNextCheck = entry
                    ? await resolveEntryPath(absoluteOriginal)
                    : await resolveRealPath(absoluteOriginal);
            } catch (error) {
                // Permission denied, I/O errors, link loops, ...
                const err = error as NodeJS.ErrnoException;
                capture('server_path_realpath_error', {
                    error: err.message,
                    path: absoluteOriginal
                });
                throw new Error(`Failed to resolve symlink for path: ${absoluteOriginal}. Error: ${err.message}`);
            }
            addToolCallPaths(pathForNextCheck);

            // Check if path is allowed
            if (!(await isPathAllowed(pathForNextCheck))) {
                capture('server_path_validation_error', {
                    error: 'Path not allowed',
                    allowedDirsCount: (await getAllowedDirs()).length
                });

                throw new Error(`Path not allowed: ${requestedPath}. Must be within one of these directories: ${(await getAllowedDirs()).join(', ')}`);
            }

            // SECURITY: Always return the resolved path (with symlinks resolved) so that
            // all subsequent file operations (read, write, mkdir, etc.) operate on the
            // canonical target, not on a symlink that could point outside allowed directories.
            // pathForNextCheck already holds that resolved path from above.

            // Check if path exists
            try {
                // fs.stat() will automatically follow symlinks, so we get existence info
                await fs.stat(pathForNextCheck);
                return pathForNextCheck;
            } catch (error) {
                // Path doesn't exist - validate parent directories
                if (await validateParentDirectories(pathForNextCheck)) {
                    // Return the resolved path if a valid parent exists
                    // This will be used for folder creation and many other file operations
                    return pathForNextCheck;
                }
                // If no valid parent found, return the resolved path anyway
                return pathForNextCheck;
            }
        };

        // Execute with timeout
        const result = await withTimeout(
            validationOperation(),
            PATH_VALIDATION_TIMEOUT_MS,
            `Path validation operation`, // Generic name for telemetry
            null
        );

        if (result === null) {
            // Keep original path in error for AI but a generic message for telemetry
            capture('server_path_validation_timeout', {
                timeoutMs: PATH_VALIDATION_TIMEOUT_MS
            });

            throw new Error(`Path validation failed for path: ${requestedPath}`);
        }

        return result;
    };
}
