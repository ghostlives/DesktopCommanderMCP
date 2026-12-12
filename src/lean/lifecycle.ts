import { LeanError } from './errors.js';

export async function awaitCleanup<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            task,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new LeanError('TERMINATION_FAILED')), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
