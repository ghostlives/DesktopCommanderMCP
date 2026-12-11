import { spawn } from 'node:child_process';
import { TerminalSessions } from '../terminal-sessions.js';
import { processEnvironment } from './process-environment.js';
import type { LaunchPolicy } from './policy.js';

export function createProcesses(policy: LaunchPolicy) {
    const sessions = new TerminalSessions(undefined, 1024 * 1024, 16);
    const lifetimes = new Map<number, NodeJS.Timeout>();
    let closing = false;

    async function stop(pid: number) {
        const outcome = await sessions.forceTerminate(pid);
        if (outcome === 'failed') throw new Error('Could not terminate the managed process tree');
        return outcome;
    }

    return {
        async start(name: string, waitMs: number) {
            const recipe = policy.commands.get(name);
            if (!recipe) throw new Error('Unknown launcher-configured command');
            if (closing || lifetimes.size >= 4) throw new Error('Cannot start another process');
            const child = spawn(recipe.executable, recipe.args, {
                cwd: policy.root,
                env: processEnvironment(),
                shell: false,
                windowsHide: true,
            });
            const result = sessions.startSession(name, child, waitMs);
            child.stdin.on('error', () => {});
            child.stdin.end();
            const pid = child.pid;
            if (pid !== undefined) {
                const timer = setTimeout(() => {
                    void stop(pid).catch(error => console.error(error.message));
                }, recipe.lifetimeMs);
                timer.unref();
                lifetimes.set(pid, timer);
                child.once('close', () => {
                    clearTimeout(timer);
                    lifetimes.delete(pid);
                });
            }
            const started = await result;
            if (started.pid === -1) throw new Error(started.output);
            return { pid: started.pid, isBlocked: started.isBlocked };
        },
        read(pid: number, offset: number, length: number) {
            const page = sessions.readOutputPaginated(pid, offset, length);
            if (!page) throw new Error('Unknown managed process session');
            return page;
        },
        list() {
            return sessions.listActiveSessions();
        },
        stop,
        async dispose() {
            closing = true;
            await Promise.all([...lifetimes.keys()].map(pid => stop(pid).catch(error => console.error(error.message))));
        },
    };
}
