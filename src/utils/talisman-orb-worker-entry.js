/**
 * Talisman orb-cost worker
 *
 * Runs the orb-cost solves (`solveSteps`) off the page's thread, so building a Budget set no longer slices them
 * between the game's own work. Bundled into a string by rollup's worker plugin (`?worker`) and started from a Blob
 * by talisman-orb-worker.js.
 *
 * The solutions stay here: they hold closures and a state index that would cost the page a long clone to receive.
 * Each request is priced here through the same `costFromSolution` the in-page path uses, and only that small answer
 * goes back.
 *
 * Messages in:
 * - `{type: 'init', tables: {info, modifierDetailMap, weights}}`: the game's talisman tables; clears the cache
 * - `{type: 'cost', id, op, typeHrid, n, targets, talisman}`: one request, answered in order
 * - `{type: 'cancel', id}`: stop that request (queued or solving)
 *
 * Messages out: `{id, result}`, `{id, result: null, unsolvable: true}`, `{id, cancelled: true}` or `{id, error}`,
 * and `{id, progress: true}` after every slice of a solve (a heartbeat, not an answer).
 */

import { solveShape, renamed, costFromSolution } from './talisman-orb-costs.js';
import { buildProblem, packSolution, solveSteps } from './talisman-reroll-solver.js';

/** How long a solve runs before the worker reads its messages (a cancel) */
const SLICE_MS = 50;

/**
 * Let the worker read its message queue.
 * @returns {Promise<void>}
 */
function macrotaskYield() {
    if (typeof MessageChannel === 'undefined') return new Promise((resolve) => setTimeout(resolve, 0));
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}

/**
 * The worker's message handler, apart from the worker global so a test can drive it.
 * @param {Function} post - Sends one reply, with the buffers to hand over (`solve` only)
 * @param {Object} [options]
 * @param {Function} [options.now]
 * @param {Function} [options.yieldNow]
 * @returns {Function} Takes one message's data
 */
export function createOrbWorkerHandler(post, { now = () => Date.now(), yieldNow = macrotaskYield } = {}) {
    let tables = null;
    /** Solutions by `typeHrid|shape`; null for a shape with nothing to solve */
    const cache = new Map();
    const cancelled = new Set();
    let queue = Promise.resolve();

    /**
     * Run one solve to its end, reading messages between slices.
     * @param {number} id
     * @param {Object} problem
     * @returns {Promise<Object|null>} The solution; null when the request was cancelled
     */
    const run = async (id, problem) => {
        const runner = solveSteps(problem);
        let step = runner.next();
        let sliceStart = now();
        while (!step.done) {
            if (now() - sliceStart > SLICE_MS) {
                await yieldNow();
                if (cancelled.delete(id)) return null;
                // A heartbeat: the page reads silence as a worker the browser killed without an error
                post({ id, progress: true });
                sliceStart = now();
            }
            step = runner.next();
        }
        return step.value;
    };

    const serve = async (message) => {
        const { id, op, typeHrid, n, targets, talisman } = message;
        if (cancelled.delete(id)) return post({ id, cancelled: true });
        if (op === 'solve') {
            // The whole solution, for the reroll advisor: handed over, never kept here
            const solution = await run(id, message.problem);
            if (!solution) return post({ id, cancelled: true });
            cancelled.delete(id);
            const { packed, transfer } = packSolution(solution);
            return post({ id, result: packed }, transfer);
        }
        if (!tables) return post({ id, error: 'The orb worker has no talisman tables.' });
        const { key, sorted } = solveShape(n, targets, tables.modifierDetailMap);
        const fullKey = `${typeHrid}|${key}`;
        if (!cache.has(fullKey)) {
            const built = buildProblem({
                talismanTypeHrid: typeHrid,
                lineCount: n,
                targets: sorted,
                info: tables.info,
                modifierDetailMap: tables.modifierDetailMap,
                weights: tables.weights,
            });
            if (built.status !== 'ok') {
                cache.set(fullKey, null);
            } else {
                const solution = await run(id, built.problem);
                if (!solution) return post({ id, cancelled: true });
                cache.set(fullKey, solution);
            }
        }
        cancelled.delete(id);
        const solution = cache.get(fullKey);
        if (!solution) return post({ id, result: null, unsolvable: true });
        return post({ id, result: costFromSolution(op, renamed(solution, sorted), { talisman, targets }) });
    };

    // One request at a time, in arrival order. A failed request answers with its error and never stops the next one,
    // since serveAfter itself never rejects.
    const serveAfter = async (previous, message) => {
        await previous;
        try {
            await serve(message);
        } catch (error) {
            post({ id: message.id, error: String(error?.message || error) });
        }
    };

    return (message) => {
        if (message?.type === 'init') {
            tables = message.tables || null;
            cache.clear();
        } else if (message?.type === 'cancel') {
            cancelled.add(message.id);
        } else if (message?.type === 'cost') {
            queue = serveAfter(queue, message);
        }
    };
}

// In a worker (no window): answer the page
if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    const handle = createOrbWorkerHandler((reply, transfer = []) => self.postMessage(reply, transfer));
    self.onmessage = (event) => handle(event.data);
}
