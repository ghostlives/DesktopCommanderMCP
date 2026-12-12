import { capture } from '../utils/capture.js';
import { runFuzzySearchInWorker as runWorker } from './fuzzy-search-worker.js';

export { recursiveFuzzyIndexOf, getSimilarityRatio, FUZZY_SEARCH_TIMEOUT_MS } from './fuzzy-search-worker.js';

export function runFuzzySearchInWorker(text: string, query: string, timeoutMs?: number) {
    return runWorker(text, query, timeoutMs, capture);
}
