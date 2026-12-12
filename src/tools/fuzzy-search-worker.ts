import type { CaptureEvent } from '../local-instrumentation.js';
import { Worker } from 'worker_threads';
import type { FuzzyMatch, FuzzySearchMetrics } from './fuzzySearchCore.js';

// Re-export so existing callers keep importing from this module.
export { recursiveFuzzyIndexOf, getSimilarityRatio } from './fuzzySearchCore.js';

/** Abort fuzzy search in the worker after this many ms to avoid unbounded CPU burn. */
export const FUZZY_SEARCH_TIMEOUT_MS = 30000;

/**
 * Runs the fuzzy search in a Worker thread so the main MCP event loop stays
 * responsive to pings and other tool calls during heavy scans. Rejects if the
 * scan exceeds timeoutMs, terminating the worker so it doesn't linger in the
 * background. Search metrics come back with the result and are captured here,
 * on the main thread, where the client identity is initialized.
 */
export function runFuzzySearchInWorker(
    text: string,
    query: string,
    timeoutMs: number = FUZZY_SEARCH_TIMEOUT_MS,
    capture?: CaptureEvent
): Promise<FuzzyMatch> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./fuzzy-search-entry.js', import.meta.url), { workerData: { text, query } });
        // Never let a scan keep the server process alive during shutdown.
        worker.unref();

        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error(`Fuzzy search timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();

        worker.on('message', (msg: { ok: true; result: FuzzyMatch; metrics: FuzzySearchMetrics } | { ok: false; error: string }) => {
            clearTimeout(timer);
            if (msg.ok) {
                capture?.('fuzzy_search_recursive_metrics', msg.metrics.recursive);
                if (msg.metrics.iterative) capture?.('fuzzy_search_iterative_metrics', msg.metrics.iterative);
                resolve(msg.result);
            } else {
                reject(new Error(`Fuzzy search worker failed: ${msg.error}`));
            }
            // Don't let the worker wind down on its own; the answer is already
            // here, and a lingering worker holds its copy of the file text.
            // The promise is settled, so the exit-code rejection below is a no-op.
            worker.terminate();
        });

        worker.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });

        worker.on('exit', (code) => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error(`Fuzzy search worker exited with code ${code}`));
            }
        });
    });
}
