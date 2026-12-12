import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { TerminalSessions } from '../terminal-sessions.js';
import { terminateProcessTree } from '../utils/process-tree.js';
import { LeanError } from './errors.js';
import { awaitCleanup } from './lifecycle.js';
import { processEnvironment } from './process-environment.js';
import type { LaunchPolicy } from './policy.js';

const maxChildren = 4;
const closeMs = 2_000;
const cleanupMs = 30_000;

interface ManagedChild {
    child: ChildProcessWithoutNullStreams;
    closed: Promise<void>;
    termination?: Promise<void>;
}

export function createProcesses(
    policy: LaunchPolicy,
    report: (error: unknown) => void,
    spawnChild: typeof spawn = spawn,
    terminate = terminateProcessTree,
) {
    const sessions = new TerminalSessions(undefined, 32 * 1024, 16, 16 * 1024, report);
    const children = new Set<ManagedChild>();
    let closing = false;
    let shutdown: Promise<void> | undefined;
    let cleanupFailed = false;

    function stopChild(entry: ManagedChild) {
        if (entry.termination) return entry.termination;
        entry.termination = (async () => {
            try {
                const ended = await awaitCleanup(terminate(entry.child, { report, environment: processEnvironment() }), cleanupMs);
                if (!ended) throw new LeanError('TERMINATION_FAILED');
                await awaitCleanup(entry.closed, closeMs);
            } catch (error) {
                cleanupFailed = true;
                entry.termination = undefined;
                throw new LeanError('TERMINATION_FAILED', error);
            }
        })();
        return entry.termination;
    }

    return {
        async start(name: string, waitMs: number) {
            if (closing) throw new LeanError('SHUTTING_DOWN');
            const recipe = policy.commands.get(name);
            if (!recipe) throw new LeanError('COMMAND_NOT_FOUND');
            if (children.size >= maxChildren) throw new LeanError('RESOURCE_LIMIT');
            let child: ChildProcessWithoutNullStreams;
            try {
                child = spawnChild(recipe.executable, recipe.args, {
                    cwd: policy.root, env: processEnvironment(), shell: false, windowsHide: true,
                });
            } catch (error) {
                throw new LeanError('PROCESS_START_FAILED', error);
            }
            let markClosed!: () => void;
            const entry: ManagedChild = { child, closed: new Promise<void>(resolve => { markClosed = resolve; }) };
            children.add(entry);
            const timer = setTimeout(() => { void stopChild(entry).catch(report); }, recipe.lifetimeMs);
            timer.unref();
            child.once('close', () => {
                clearTimeout(timer);
                children.delete(entry);
                markClosed();
            });

            const spawned = new Promise<void>((resolve, reject) => {
                child.once('spawn', resolve);
                child.once('error', error => reject(new LeanError('PROCESS_START_FAILED', error)));
            });
            const result = sessions.startSession(name, child, waitMs);
            const pipeFailed = (error: Error) => {
                report(error);
                void stopChild(entry).catch(report);
            };
            child.stdout.on('error', pipeFailed);
            child.stderr.on('error', pipeFailed);
            child.stdin.on('error', () => {});
            child.stdin.end();
            await spawned;
            const started = await result;
            if (closing) throw new LeanError('SHUTTING_DOWN');
            if (started.pid === -1) throw new LeanError('PROCESS_START_FAILED');
            return { pid: started.pid, isBlocked: started.isBlocked };
        },
        read(pid: number, offset: number, length: number) {
            const page = sessions.readOutputPaginated(pid, offset, length);
            if (!page) throw new LeanError('PROCESS_NOT_FOUND');
            return page;
        },
        list() {
            return sessions.listActiveSessions();
        },
        async stop(pid: number) {
            const entry = [...children].find(item => item.child.pid === pid);
            if (!entry) throw new LeanError('PROCESS_NOT_FOUND');
            await stopChild(entry);
            return { outcome: 'terminated' };
        },
        dispose() {
            if (shutdown) return shutdown;
            closing = true;
            shutdown = Promise.allSettled([...children].map(stopChild)).then(outcomes => {
                if (cleanupFailed || outcomes.some(outcome => outcome.status === 'rejected')) {
                    throw new LeanError('TERMINATION_FAILED');
                }
            });
            return shutdown;
        },
    };
}
