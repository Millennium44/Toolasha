/**
 * Preloaded in every test worker on Windows by vitest.config.js: a short timer fires on time.
 *
 * Node sleeps between events on the system clock, which on Windows ticks every 15.6 ms, so `setTimeout(fn, 0)`
 * really waits about 15 ms there against 1 ms on Linux and CI. Suites that let work settle with a loop of zero
 * timers spent most of their time in it. While a short timer is due, the loop is kept turning with `setImmediate`
 * instead of sleeping. Nothing else changes: the same timers fire, in the same order, never early.
 */
import { performance } from 'node:perf_hooks';

// Longer waits lose little to one clock tick, and turning the loop for them would waste a core
const SHORT_MS = 20;
const nativeSetTimeout = globalThis.setTimeout;
const nextTurn = globalThis.setImmediate;
// Taken now: tests spy on `performance.now` and count its calls
const now = performance.now.bind(performance);
let awakeUntil = 0;
let turning = false;

function turn() {
    if (now() < awakeUntil) nextTurn(turn);
    else turning = false;
}

function setTimeout(callback, delay, ...args) {
    const timer = nativeSetTimeout(callback, delay, ...args);
    const wait = Number(delay) || 0;
    if (wait <= SHORT_MS) {
        awakeUntil = Math.max(awakeUntil, now() + Math.max(wait, 1) + 1);
        if (!turning) {
            turning = true;
            nextTurn(turn);
        }
    }
    return timer;
}

// util.promisify(setTimeout) reads a symbol off the function
Object.defineProperties(setTimeout, Object.getOwnPropertyDescriptors(nativeSetTimeout));
globalThis.setTimeout = setTimeout;
