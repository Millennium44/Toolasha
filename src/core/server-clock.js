/**
 * Server clock: this device's clock offset, learned from stamps the game server sends.
 *
 * Synced records are merged by comparing the wall-clock stamps their writers put on a deletion or an add.
 * A device whose clock runs ahead stamps its deletions in the future, so another device's later re-add
 * loses the comparison. Stamping with {@link serverNow} instead puts every device on the server's clock.
 *
 * - `action_completed` carries `endCharacterAction.updatedAt` and `endCharacterSkills[].updatedAt`, ISO
 *   strings of the server's now. Nothing else is read: `availableTime` / `startTime` are future or past by
 *   design, and a `new_battle` replayed mid-wave carries an old `spawnTime`, which would read as a slow clock.
 * - The offset (client minus server) is the minimum of `receivedAt - stamp` over a recent window: every
 *   sample is the skew plus a non-negative trip, so the minimum converges to the skew plus the shortest trip.
 * - The estimate is per page and never stored. Two windows are kept, so a clock fixed mid-session recovers
 *   once the old minimum has aged out.
 * - A normal device keeps exact `Date.now()`: the correction applies only past {@link CORRECTION_THRESHOLD_MS}.
 */

import webSocketHook from './websocket.js';

/** An offset smaller than this is trip time and ordinary drift, not a wrong clock; `serverNow` leaves it alone */
export const CORRECTION_THRESHOLD_MS = 60 * 1000;

/** How long one minimum window lasts; an estimate is the lower of the current and the previous window */
export const WINDOW_MS = 10 * 60 * 1000;

let currentMin = Infinity;
let previousMin = Infinity;
let windowStartedAt = 0;

/**
 * Record one sample: a server stamp and the client time it arrived.
 * @param {number} stampMs - The server's time, epoch milliseconds
 * @param {number} [receivedAt] - The client's clock when the message arrived
 */
export function noteServerStamp(stampMs, receivedAt = Date.now()) {
    if (!Number.isFinite(stampMs) || !Number.isFinite(receivedAt)) return;
    if (windowStartedAt === 0) windowStartedAt = receivedAt;
    const elapsed = receivedAt - windowStartedAt;
    if (elapsed >= WINDOW_MS) {
        // A gap of two windows or more leaves nothing worth keeping
        previousMin = elapsed >= 2 * WINDOW_MS ? Infinity : currentMin;
        currentMin = Infinity;
        windowStartedAt = receivedAt;
    }
    const sample = receivedAt - stampMs;
    if (sample < currentMin) currentMin = sample;
}

/**
 * The server stamp a message carries, or null.
 * @param {string} type - Message type
 * @param {Object} data - The message
 * @returns {number|null} Epoch milliseconds
 */
function stampOf(type, data) {
    if (type !== 'action_completed') return null;
    const raw = data?.endCharacterAction?.updatedAt ?? data?.endCharacterSkills?.[0]?.updatedAt;
    if (typeof raw !== 'string') return null;
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
}

/**
 * Feed one game message in.
 * @param {string} type - `action_completed`; any other type is ignored
 * @param {Object} data - The message
 * @param {number} [receivedAt] - The client's clock when it arrived
 */
export function observeMessage(type, data, receivedAt = Date.now()) {
    const stamp = stampOf(type, data);
    if (stamp !== null) noteServerStamp(stamp, receivedAt);
}

/**
 * This device's clock minus the server's, in milliseconds.
 * @returns {number|null} Null until a stamp has been seen
 */
export function clockOffsetMs() {
    const offset = Math.min(currentMin, previousMin);
    return Number.isFinite(offset) ? offset : null;
}

/**
 * The server's clock as best known: `Date.now()` corrected by the learned offset when that is large.
 * @returns {number} Epoch milliseconds
 */
export function serverNow() {
    const now = Date.now();
    const offset = clockOffsetMs();
    return offset !== null && Math.abs(offset) > CORRECTION_THRESHOLD_MS ? now - offset : now;
}

/**
 * A stamp taken with {@link serverNow}, as this device's own clock reads that moment: for showing it, or placing it
 * in a local day. The inverse of the correction, so a record made a minute ago still reads a minute ago on a
 * device whose clock is wrong.
 * @param {number} serverMs - Epoch milliseconds on the server's clock
 * @returns {number} Epoch milliseconds on this device's clock
 */
export function localTimeOf(serverMs) {
    return serverMs + (Date.now() - serverNow());
}

/** Forget everything learned (tests, and nothing else) */
export function resetServerClock() {
    currentMin = Infinity;
    previousMin = Infinity;
    windowStartedAt = 0;
}

try {
    // At arrival: the reading is the moment the message came in, not when a login still loading lets it through
    webSocketHook.on('action_completed', (data) => observeMessage('action_completed', data), { atArrival: true });
} catch (error) {
    console.warn('[ServerClock] Could not subscribe; using the local clock:', error);
}
