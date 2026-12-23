/**
 * The page's side of the talisman orb-cost worker (talisman-orb-worker-entry.js).
 *
 * `createOrbCostWorker()` returns the `remote` an `OrbCostSolver` solves in, or null where a worker cannot run (no
 * Worker, no Blob URLs, no bundled script: the solver then solves in the page, sliced, as before). The worker starts on
 * the first request and keeps its solutions for as long as the solver lives, as the in-page cache did: a run that
 * simulates for minutes between two orb costs must not find its solves gone (they would solve again and count again
 * toward the solve limit). It is let go on `dispose()` (the ranking view's next ranking or detach), or on a failure,
 * when the solver is told (`onReset`) so it forgets the shapes the worker held. `idleMs` reaps it earlier (tests).
 *
 * A request settles with the worker's reply: `{result}`, `{result: null, unsolvable: true}`, `{cancelled: true}`
 * (the stop test turned true while it ran, or the remote was disposed) or `{error}` (the worker could not start or
 * failed: the solver then solves in the page).
 */

// The ?worker suffix is handled by rollup's workerBundlePlugin at build time
import WORKER_SCRIPT from './talisman-orb-worker-entry.js?worker';

/** How often a running request reads its stop test */
const POLL_MS = 50;

/**
 * Silence from the worker, with a request open, before it is presumed dead (killed for memory with no `error`
 * event). Measured against silence, not elapsed time: the worker posts a heartbeat after every 50 ms slice of a
 * solve, so a long solve is never cut short; 30 s is several hundred missed heartbeats, and covers a worker the
 * browser throttles hard in a background tab.
 */
const SILENCE_MS = 30 * 1000;

/**
 * Whether a worker can run here.
 * @param {*} script - The bundled worker source
 * @param {*} WorkerClass
 * @returns {boolean}
 */
function workerSupported(script, WorkerClass) {
    return (
        typeof script === 'string' &&
        script.length > 0 &&
        typeof WorkerClass === 'function' &&
        typeof Blob === 'function' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
    );
}

/**
 * A worker to solve orb costs in, or null where none can run.
 * @param {Object} [options] - For tests
 * @param {string} [options.script]
 * @param {Function} [options.WorkerClass]
 * @param {number|null} [options.idleMs] - Let an unused worker go after this long; null (the default) keeps it
 * @param {number} [options.pollMs]
 * @param {number} [options.silenceMs] - Silence with a request open before the worker is presumed dead
 * @returns {{init: Function, request: Function, dispose: Function, onReset: Function|null}|null}
 */
export function createOrbCostWorker({
    script = WORKER_SCRIPT,
    WorkerClass = globalThis.Worker,
    idleMs = null,
    pollMs = POLL_MS,
    silenceMs = SILENCE_MS,
} = {}) {
    if (!workerSupported(script, WorkerClass)) return null;

    let worker = null;
    let url = null;
    let tables = null;
    let nextId = 0;
    let idleTimer = null;
    let watchdog = null;
    /** id → {resolve, poll} */
    const pending = new Map();

    const remote = { onReset: null, init, request, dispose };

    /** Restart the silence count while a request is open; stop it when none is */
    function armWatchdog() {
        clearTimeout(watchdog);
        watchdog = null;
        if (!worker || pending.size === 0) return;
        watchdog = setTimeout(() => {
            watchdog = null;
            if (pending.size > 0) fail('The orb worker stopped answering.');
        }, silenceMs);
    }

    function stopWorker() {
        clearTimeout(idleTimer);
        idleTimer = null;
        clearTimeout(watchdog);
        watchdog = null;
        if (worker) {
            worker.onmessage = null;
            worker.onerror = null;
            worker.onmessageerror = null;
            try {
                worker.terminate();
            } catch {
                // Already gone
            }
        }
        worker = null;
        if (url) URL.revokeObjectURL(url);
        url = null;
    }

    function settle(id, reply) {
        const entry = pending.get(id);
        if (!entry) return;
        pending.delete(id);
        clearInterval(entry.poll);
        entry.resolve(reply);
        armWatchdog();
        armIdle();
    }

    function armIdle() {
        clearTimeout(idleTimer);
        idleTimer = null;
        if (!(idleMs > 0) || !worker || pending.size > 0) return;
        idleTimer = setTimeout(() => {
            if (!worker || pending.size > 0) return;
            stopWorker();
            remote.onReset?.();
        }, idleMs);
    }

    /** The worker failed: every waiting request gets the error, and the solver is told its cache is gone */
    function fail(error) {
        stopWorker();
        for (const id of [...pending.keys()]) settle(id, { id, error });
        remote.onReset?.();
    }

    function start() {
        url = URL.createObjectURL(new Blob([script], { type: 'application/javascript' }));
        worker = new WorkerClass(url);
        worker.onmessage = (event) => {
            const reply = event?.data;
            // Any message, a heartbeat included, shows the worker alive
            armWatchdog();
            if (reply && reply.id !== undefined && !reply.progress) settle(reply.id, reply);
        };
        worker.onerror = (event) => {
            event?.preventDefault?.();
            fail(event?.message || 'The orb worker failed.');
        };
        worker.onmessageerror = () => fail('A message from the orb worker could not be read.');
        worker.postMessage({ type: 'init', tables });
    }

    /**
     * The game's talisman tables. A worker already running is handed them and drops what it had solved.
     * @param {Object} next - `{info, modifierDetailMap, weights}`
     */
    function init(next) {
        tables = next;
        if (worker) {
            worker.postMessage({ type: 'init', tables });
            remote.onReset?.();
        }
    }

    /**
     * One request, settled with the worker's reply.
     * @param {Object} message - `{op: 'fresh'|'owned', typeHrid, n, targets, talisman}`, or `{op: 'solve', problem}` for
     *   a whole solution (`unpackSolution` reads its result; it needs no tables)
     * @param {Function} [isStopped] - Read every `pollMs` while the request is open; true cancels it
     * @returns {Promise<Object>}
     */
    function request(message, isStopped) {
        return new Promise((resolve) => {
            try {
                if (!worker) start();
            } catch (error) {
                stopWorker();
                resolve({ error: String(error?.message || error) });
                return;
            }
            clearTimeout(idleTimer);
            idleTimer = null;
            const id = ++nextId;
            const poll = setInterval(() => {
                if (!isStopped?.()) return;
                worker?.postMessage({ type: 'cancel', id });
                settle(id, { id, cancelled: true });
            }, pollMs);
            pending.set(id, { resolve, poll });
            armWatchdog();
            try {
                worker.postMessage({ type: 'cost', id, ...message });
            } catch (error) {
                fail(String(error?.message || error));
            }
        });
    }

    /** Let the worker go; open requests settle as cancelled */
    function dispose() {
        const waiting = [...pending.keys()];
        for (const id of waiting) settle(id, { id, cancelled: true });
        stopWorker();
    }

    return remote;
}
