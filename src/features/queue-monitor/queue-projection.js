/**
 * Queue projection - how much of a snapshot's counted time is still ahead, and when the queue ends.
 */

import { timeReadable } from '../../utils/formatters.js';

const HOUR_MS = 3_600_000;

/**
 * How much longer a run past its estimate can last, in words.
 * @param {number} longestLeft - Seconds left if luck stays against it, Infinity when nothing bounds the run
 * @returns {string} e.g. `up to 5h 20m 00s more`
 */
export function longestLeftText(longestLeft) {
    return Number.isFinite(longestLeft) ? `up to ${timeReadable(longestLeft)} more` : 'no upper limit';
}

/**
 * When the game stops a character that went offline, by the offline hour cap the snapshot was taken with
 * (`offlineHourCap`, the game's `characterInfo.offlineHourCap` in hours). Counted from the later of the
 * snapshot's own timestamp and `seenAt` (this device's last look at the unchanged queue): an unchanged queue is
 * rewritten only hourly, so the timestamp alone can trail the moment the character left by up to an hour, and a
 * tab still playing the character keeps the look moving, so the cap never ends a character played here.
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {number} [seenAt] - Epoch ms of this device's last look at the queue (0 when never)
 * @returns {number|null} Epoch ms, or null when the snapshot carries no cap (an older build's record)
 */
export function offlineCapEnd(snapshot, seenAt = 0) {
    const cap = Number(snapshot?.offlineHourCap);
    const timestamp = Number(snapshot?.timestamp);
    if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(timestamp)) return null;
    const seen = Number(seenAt);
    return Math.max(timestamp, Number.isFinite(seen) ? seen : 0) + cap * HOUR_MS;
}

/**
 * How many times its average an enhancing row is given before it is taken to be over. Attempt counts are spread
 * about exponentially, so about 95% of runs from a fresh item end inside three averages (a run started one level
 * short of its target has a longer tail, about 90%).
 */
const LIKELY_END_AVERAGES = 3;

/**
 * How long one timed row may take. An enhancing row stores its average time and, in `longestSeconds`, how long it
 * runs if luck is against it (null: no bound); every other row takes what it is estimated at.
 * @param {Object} row - A snapshot row
 * @returns {{likely: number, longest: number}} Seconds: `likely` is the earlier of the longest run and three
 *   averages, when the row is taken to be over; `longest` is when it surely is (Infinity: never surely)
 */
export function rowEndBounds(row) {
    const estimated = Number(row?.estimatedSeconds) || 0;
    if (row?.longestSeconds !== null && !Number.isFinite(row?.longestSeconds)) {
        return { likely: estimated, longest: estimated };
    }
    const longest = row.longestSeconds === null ? Infinity : Math.max(estimated, row.longestSeconds);
    return { likely: Math.min(longest, estimated * LIKELY_END_AVERAGES), longest };
}

/**
 * The snapshot's counted time with each enhancing row stretched to one of its `rowEndBounds`.
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {'likely'|'longest'} bound
 * @returns {number} Seconds, Infinity when asking for the longest of a queue with an unbounded row
 */
export function queueSeconds(snapshot, bound) {
    let seconds = Number(snapshot?.totalQueueSeconds) || 0;
    for (const row of Array.isArray(snapshot?.actions) ? snapshot.actions : []) {
        if (row?.isInfinite) break;
        seconds += rowEndBounds(row)[bound] - (Number(row?.estimatedSeconds) || 0);
    }
    return seconds;
}

/**
 * When a switched-away character's queue is projected to stop: its counted time run out, or the offline hour
 * cap if that comes first. The one definition every reader of the end shares (the idle alert's claim key, the
 * briefing, the re-dated empty reading), so one idle spell has one date. Null when no end can be said: an
 * endless action, untimed counted work, or no timestamp. An enhancing row can run past its average, so it is
 * counted to its likely end (`rowEndBounds`): the queue has then probably, not surely, run out. An empty reading
 * (an empty `actions` list) ended at its own timestamp.
 * The cap is applied only when `capTrusted` (see `offlineCapTrusted` in queue-cap-trust.js): without queue
 * snapshot sync a character played on another device would read as stopped at the cap while it runs.
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {number} [seenAt] - Epoch ms of this device's last look at the queue (0 when never)
 * @param {boolean} [capTrusted] - Whether the offline cap may be applied (false: uncapped)
 * @returns {{end: number, offlineCap: boolean}|null} `offlineCap` is true when the cap, not the work, ends it
 */
export function projectedQueueEnd(snapshot, seenAt = 0, capTrusted = false) {
    if (!snapshot || snapshot.hasInfiniteAction || snapshot.hasUnknownAction) return null;
    if (!snapshot.timestamp) return null;
    if (Array.isArray(snapshot.actions) && snapshot.actions.length === 0) {
        return { end: snapshot.timestamp, offlineCap: false };
    }
    const workEnd = snapshot.timestamp + queueSeconds(snapshot, 'likely') * 1000;
    const capEnd = capTrusted ? offlineCapEnd(snapshot, seenAt) : null;
    if (capEnd !== null && capEnd < workEnd) return { end: capEnd, offlineCap: true };
    return { end: workEnd, offlineCap: false };
}

/**
 * Counted queue time still ahead of a snapshot, `elapsedSeconds` after it was taken.
 *
 * When every row is timed the figure is the total burned down by wall-clock time. When a row has no
 * estimate (a counted fight, an action with no rate) the known timed work is only a floor: the untimed row
 * runs for an unknown time and the work behind it cannot be dated, so the figure is `max(0, known - elapsed)`
 * and `isLowerBound` is true. A lower bound of zero means "nothing known is left", never "finished".
 * `totalQueueSeconds` already leaves untimed work out and stops at the first endless action.
 *
 * A fully timed, finite queue that outlasts the offline hour cap counts down to the cap instead (see
 * `projectedQueueEnd`), and then carries `offlineStopSeconds`: how long after the snapshot the cap stops it.
 * Queues with an endless or untimed row are left as they are.
 *
 * `pastEstimate` is true when the estimate has run out but an enhancing row is likely still going: zero seconds
 * left is then not an end. `longestLeft` goes with it: the most seconds the queue can still take, to the end of its
 * longest run or to the offline cap, whichever is first (Infinity: no bound). `probablyFinished` is true past the likely end of a row that could still be going.
 *
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {number} elapsedSeconds - Seconds since the snapshot was taken
 * @param {number} [seenAt] - Epoch ms of this device's last look at the queue (0 when never)
 * @param {boolean} [capTrusted] - Whether the offline cap may be applied (false: uncapped)
 * @returns {{seconds: number, isLowerBound: boolean, offlineStopSeconds?: number, pastEstimate?: boolean,
 *   longestLeft?: number, probablyFinished?: boolean}} Counted seconds left (never
 *   negative), whether untimed work means the real time left is at least that long, and, only when the offline
 *   cap ends the queue, the seconds after the snapshot at which it does
 */
export function queueTimeLeft(snapshot, elapsedSeconds, seenAt = 0, capTrusted = false) {
    const total = Math.max(0, Number(snapshot?.totalQueueSeconds) || 0);
    const elapsed = Math.max(0, Number(elapsedSeconds) || 0);
    const actions = Array.isArray(snapshot?.actions) ? snapshot.actions : [];

    let untimedRow = false;
    for (const action of actions) {
        if (action.isInfinite) break;
        if (action.estimatedSeconds === null || action.estimatedSeconds === undefined) {
            untimedRow = true;
            break;
        }
    }

    const isLowerBound = untimedRow || Boolean(snapshot?.hasUnknownAction);
    if (!isLowerBound && !snapshot?.hasInfiniteAction) {
        const projected = projectedQueueEnd(snapshot, seenAt, capTrusted);
        if (projected?.offlineCap) {
            const offlineStopSeconds = Math.max(0, (projected.end - snapshot.timestamp) / 1000);
            // A cap that only an unlucky enhancing run would reach says nothing until it is reached
            if (offlineStopSeconds < total || elapsed >= offlineStopSeconds) {
                return { seconds: Math.max(0, offlineStopSeconds - elapsed), isLowerBound, offlineStopSeconds };
            }
        }
        if (total > 0 && elapsed >= total) {
            const longest = queueSeconds(snapshot, 'longest');
            if (elapsed < queueSeconds(snapshot, 'likely')) {
                // Not from the projected end, which is the likely one
                const capEnd = capTrusted ? offlineCapEnd(snapshot, seenAt) : null;
                const stop = capEnd === null ? longest : Math.min(longest, (capEnd - snapshot.timestamp) / 1000);
                return { seconds: 0, isLowerBound, pastEstimate: true, longestLeft: stop - elapsed };
            }
            if (elapsed < longest) {
                return { seconds: 0, isLowerBound, probablyFinished: true };
            }
        }
    }
    return { seconds: Math.max(0, total - elapsed), isLowerBound };
}

/**
 * Seconds of counted queue time still ahead (see `queueTimeLeft`); callers that must not treat a lower
 * bound as exact use `queueTimeLeft` and read `isLowerBound`.
 *
 * @param {Object} snapshot - From queue-snapshot.js
 * @param {number} elapsedSeconds - Seconds since the snapshot was taken
 * @returns {number} Remaining counted seconds (never negative)
 */
export function remainingQueueSeconds(snapshot, elapsedSeconds) {
    return queueTimeLeft(snapshot, elapsedSeconds).seconds;
}
