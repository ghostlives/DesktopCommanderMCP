import { workerData, parentPort } from 'worker_threads';
import { runFuzzySearch } from './fuzzySearchCore.js';

try {
    parentPort!.postMessage({ ok: true, ...runFuzzySearch(workerData.text, workerData.query) });
} catch (error) {
    parentPort!.postMessage({ ok: false, error: String(error instanceof Error ? error.stack : error) });
}
