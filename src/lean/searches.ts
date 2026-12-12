import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
    LocalSearchManager, filePatternAlternatives, pathBelow, ripgrepGlobMatcher,
    type SearchSessionOptions,
} from '../local-search-manager.js';
import { LeanError } from './errors.js';
import { awaitCleanup } from './lifecycle.js';
import { processEnvironment } from './process-environment.js';
import { excludedContentExtensions, maxTextBytes } from './text-files.js';

export const searchLimits = {
    active: 4, retained: 8, recordBytes: 16 * 1024, retainedBytes: 256 * 1024,
    streamBytes: 16 * 1024 * 1024, pageBytes: 64 * 1024, rows: 2_000, closeMs: 2_000,
};

type Outcome = 'completed' | 'partial' | 'truncated' | 'max_results' | 'timed_out' | 'stopped' | 'failed';
type Row = { file: string; line?: number; match?: string; context?: true };
type Session = {
    id: string;
    rows: Row[];
    bytes: number;
    matches: number;
    complete: boolean;
    skippedRecords: number;
    outcome?: Outcome;
    stop(outcome: Outcome): void;
    drained: Promise<void>;
};

// Charge admission before path validation. Stop never frees a slot until the child closes.
export function createSearches(
    executable: string,
    workspace: string,
    resolvePath: (options: SearchSessionOptions) => Promise<string>,
    report: (error: unknown) => void,
    spawnChild: typeof spawn = spawn,
) {
    let nextId = 0;
    let active = 0;
    let closing = false;
    let shutdown: Promise<void> | undefined;
    const sessions = new Map<string, Session>();
    const starts = new Set<Promise<unknown>>();
    let cleanupFailed = false;

    function view(session: Session) {
        return {
            sessionId: session.id, isComplete: session.complete, outcome: session.outcome ?? 'running',
            totalMatches: session.matches, totalResults: session.rows.length, skippedRecords: session.skippedRecords,
        };
    }

    function find(id: string) {
        const session = sessions.get(id);
        if (!session) throw new LeanError('SEARCH_NOT_FOUND');
        return session;
    }

    async function launch(options: SearchSessionOptions) {
        const rootPath = await resolvePath(options);
        const rootIsDirectory = (await fs.stat(rootPath)).isDirectory();
        const filters = options.searchType === 'files'
            ? filePatternAlternatives(options.filePattern).filter(pattern => !pattern.startsWith('!'))
            : [];
        // Positive filename filters run in JS. Bound wildcard backtracking and path length.
        if (filters.length > 8 || filters.some(glob => !/^(?:\*\*\/)?[^*{}]{0,128}(?:\*[^*{}]{0,128})?$/.test(glob))) {
            throw new LeanError('INVALID_ARGUMENTS');
        }
        const matchers = filters.map(glob => ripgrepGlobMatcher(glob, options.ignoreCase !== false));
        const args = LocalSearchManager.buildRipgrepArgs({ ...options, rootPath }, excludedContentExtensions);
        args.unshift('--threads', '1', '--no-mmap', '--no-ignore-parent', '--no-ignore-global', '--max-filesize', String(maxTextBytes));
        if (options.searchType === 'files') args.unshift('--null');
        if (closing) throw new LeanError('SHUTTING_DOWN');
        if (sessions.size >= searchLimits.retained) {
            for (const [id, session] of sessions) {
                if (session.complete) {
                    sessions.delete(id);
                    break;
                }
            }
        }

        let child;
        try {
            child = spawnChild(executable, args, {
                cwd: rootIsDirectory ? rootPath : workspace, env: processEnvironment(),
                stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false,
            });
        } catch (error) {
            throw new LeanError('SEARCH_START_FAILED', error);
        }
        return track(child, options, rootPath, matchers).catch(error => {
            throw new TrackedSearchError(error);
        });
    }

    function track(
        child: ReturnType<typeof spawn>, options: SearchSessionOptions, rootPath: string,
        matchers: Array<(file: string) => boolean>,
    ) {
        let finish!: () => void;
        let confirmStart!: () => void;
        let rejectStart!: (error: LeanError) => void;
        const started = new Promise<void>((resolve, reject) => {
            confirmStart = resolve;
            rejectStart = reject;
        });
        const id = `search_${++nextId}`;
        const session: Session = {
            id, rows: [], bytes: 0, matches: 0, complete: false, skippedRecords: 0, stop,
            drained: new Promise<void>(resolve => { finish = resolve; }),
        };
        sessions.set(id, session);
        let spawned = false;
        let stderr = false;
        let partial = false;
        let failed = false;
        let streamed = 0;
        let used = 0;
        let dropping = false;
        let trailing: { file: string; line: number } | undefined;
        const maxResults = options.maxResults ?? 1_000;
        const delimiter = options.searchType === 'files' ? 0 : 10;
        const record = Buffer.alloc(searchLimits.recordBytes);
        const deadline = setTimeout(() => stop('timed_out'), options.timeout ?? 15_000);

        function stop(outcome: Outcome) {
            if (session.complete || session.outcome) return;
            session.outcome = outcome;
            clearTimeout(deadline);
            try {
                if (child.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.kill('SIGKILL')) {
                    throw new LeanError('TERMINATION_FAILED');
                }
            } catch (error) {
                cleanupFailed = true;
                session.outcome = 'failed';
                report(error);
            }
        }

        function collect(line: string) {
            let file = line;
            let lineNumber: number | undefined;
            let match: string | undefined;
            let context: true | undefined;
            if (options.searchType === 'content') {
                const event = JSON.parse(line);
                if (event.type !== 'match' && event.type !== 'context') {
                    if (trailing && event.type === 'end') stop('max_results');
                    return;
                }
                file = event.data?.path?.text;
                lineNumber = event.data?.line_number;
                if (typeof lineNumber !== 'number' || !Number.isSafeInteger(lineNumber) || lineNumber < 1) {
                    partial = true;
                    return;
                }
                const value = event.data?.submatches?.[0]?.match?.text ?? event.data?.lines?.text;
                if (typeof value === 'string') match = value.slice(0, 256);
                if (event.type === 'context') context = true;
            }
            if (typeof file !== 'string' || file.length > 1_024) {
                partial = true;
                return;
            }
            const absolute = path.resolve(rootPath, file);
            const relative = path.relative(workspace, absolute);
            if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) {
                partial = true;
                return;
            }
            if (matchers.length && !matchers.some(matches => matches(pathBelow(rootPath, absolute)))) return;
            if (trailing) {
                if (relative !== trailing.file || lineNumber === undefined || lineNumber > trailing.line) {
                    stop('max_results');
                    return;
                }
                context = true;
            }
            const row = { file: relative, line: lineNumber, match, context };
            const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
            if (session.bytes + bytes > searchLimits.retainedBytes || session.rows.length >= searchLimits.rows) {
                stop('truncated');
                return;
            }
            session.rows.push(row);
            session.bytes += bytes;
            if (trailing && lineNumber === trailing.line) {
                stop('max_results');
            } else if (!context && ++session.matches === maxResults) {
                if (lineNumber !== undefined && options.contextLines) {
                    trailing = { file: relative, line: lineNumber + options.contextLines };
                } else {
                    stop('max_results');
                }
            }
        }

        function output(chunk: Buffer) {
            if (session.outcome) return;
            streamed += chunk.length;
            if (streamed > searchLimits.streamBytes) {
                stop('truncated');
                return;
            }
            for (let start = 0; start < chunk.length && !session.outcome;) {
                const boundary = chunk.indexOf(delimiter, start);
                const end = boundary < 0 ? chunk.length : boundary;
                if (!dropping) {
                    if (used + end - start > record.length) {
                        partial = dropping = true;
                        session.skippedRecords++;
                    } else {
                        chunk.copy(record, used, start, end);
                        used += end - start;
                    }
                }
                if (boundary < 0) break;
                if (!dropping && used) {
                    try {
                        collect(record.toString('utf8', 0, used));
                    } catch {
                        partial = true;
                    }
                }
                dropping = false;
                used = 0;
                start = boundary + 1;
            }
        }

        child.stdout?.on('data', output);
        child.stderr?.on('data', (chunk: Buffer) => {
            stderr = true;
            if (!session.outcome && (streamed += chunk.length) > searchLimits.streamBytes) stop('truncated');
        });
        const pipeFailed = (error: Error) => {
            report(error);
            stop('failed');
        };
        child.stdout?.on('error', pipeFailed);
        child.stderr?.on('error', pipeFailed);
        child.once('spawn', () => {
            spawned = true;
            confirmStart();
        });
        child.on('error', error => {
            failed = true;
            if (!spawned) rejectStart(new LeanError('SEARCH_START_FAILED', error));
            else report(error);
        });
        child.once('close', (code, signal) => {
            clearTimeout(deadline);
            active--;
            if (!spawned) {
                sessions.delete(id);
                rejectStart(new LeanError('SEARCH_START_FAILED'));
            }
            session.complete = true;
            session.outcome ??= failed || signal || (code !== 0 && code !== 1)
                ? (session.rows.length ? 'partial' : 'failed')
                : (partial || used || stderr ? 'partial' : trailing ? 'max_results' : 'completed');
            finish();
        });
        return started.then(() => {
            if (closing) throw new LeanError('SHUTTING_DOWN');
            return view(session);
        });
    }

    return {
        start(options: SearchSessionOptions) {
            if (closing) throw new LeanError('SHUTTING_DOWN');
            if (active >= searchLimits.active) throw new LeanError('RESOURCE_LIMIT');
            active++;
            // Once tracked, the close event owns the slot even when startup rejects.
            const starting = launch(options).catch(error => {
                if (!(error instanceof TrackedSearchError)) active--;
                throw error instanceof TrackedSearchError ? error.cause : error;
            });
            starts.add(starting);
            const done = () => { starts.delete(starting); };
            void starting.then(done, done);
            return starting;
        },
        read(id: string, offset: number, length: number) {
            const session = find(id);
            const start = offset < 0 ? Math.max(0, session.rows.length + offset) : offset;
            const rows: Row[] = [];
            let bytes = 0;
            for (let i = start; i < session.rows.length && rows.length < length; i++) {
                const row = session.rows[i];
                bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
                if (bytes > searchLimits.pageBytes) break;
                rows.push(row);
            }
            const next = start + rows.length;
            return {
                ...view(session), rows, nextOffset: next < session.rows.length || !session.complete ? next : null,
            };
        },
        stop(id: string) {
            const session = find(id);
            session.stop('stopped');
            if (session.outcome === 'failed' && !session.complete) throw new LeanError('TERMINATION_FAILED');
            return view(session);
        },
        list() {
            return [...sessions.values()].map(view);
        },
        dispose() {
            if (shutdown) return shutdown;
            closing = true;
            for (const session of sessions.values()) session.stop('stopped');
            const pending = [...starts, ...[...sessions.values()].map(session => session.drained)];
            shutdown = awaitCleanup(Promise.allSettled(pending), searchLimits.closeMs)
                .then(() => {
                    sessions.clear();
                    if (cleanupFailed) throw new LeanError('TERMINATION_FAILED');
                });
            return shutdown;
        },
    };
}

// The tracked child's close event releases admission after spawn (including asynchronous failure).
class TrackedSearchError {
    constructor(readonly cause: unknown) {}
}
