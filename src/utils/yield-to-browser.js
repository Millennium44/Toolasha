/**
 * Hand the browser a frame from inside a long async loop.
 *
 * Loops that only ever await already-resolved promises never leave the
 * microtask queue, so however many `await`s they contain they are still one
 * long task and the game's progress bars hitch through them. A macrotask
 * boundary is the difference. Callers use the clock pattern:
 *
 *     let sliceStart = performance.now();
 *     for (const item of items) {
 *         work(item);
 *         if (performance.now() - sliceStart > 12) {
 *             await yieldToBrowser();
 *             sliceStart = performance.now();
 *         }
 *     }
 *
 * `scheduler.yield()` resumes ahead of ordinary tasks, so a chain of them never lets a timer, a message event or
 * the game's websocket handler run: a pull's sliced chain starved all three for nearly a second while frames kept
 * painting. A real task boundary is forced once `BOUNDARY_INTERVAL_MS` of wall time has passed without one.
 */

/** Longest a chain of `scheduler.yield()` continuations may run before one real task boundary */
export const BOUNDARY_INTERVAL_MS = 40;

function now() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

/** When the last real task boundary (or the module's load) was */
let lastBoundaryAt = now();

/**
 * Settle on the next task through a message port, which has no 4 ms nesting clamp; a timer races it so a port
 * that never delivers costs a timer, not a hang. With no `MessageChannel`, the timer alone.
 * @returns {Promise<void>} Settles on the next task
 */
function realTaskBoundary() {
    return new Promise((resolve) => {
        let channel = null;
        let settled = false;
        let timer = null;
        const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (channel) {
                channel.port1.onmessage = null;
                channel.port1.close();
                channel.port2.close();
            }
            resolve();
        };
        timer = setTimeout(done, 0);
        if (typeof MessageChannel !== 'function') return;
        try {
            channel = new MessageChannel();
            channel.port1.onmessage = done;
            channel.port2.postMessage(null);
        } catch {
            // The timer still ends the wait
        }
    });
}

/**
 * Yield to the browser, taking a real task boundary at least every `BOUNDARY_INTERVAL_MS`.
 * @returns {Promise<void>} Settles on the next macrotask (or scheduler slot)
 */
export async function yieldToBrowser() {
    const hasScheduler = typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function';
    if (hasScheduler && now() - lastBoundaryAt < BOUNDARY_INTERVAL_MS) {
        await scheduler.yield();
        return;
    }
    await realTaskBoundary();
    lastBoundaryAt = now();
}
