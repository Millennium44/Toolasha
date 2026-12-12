/**
 * The "skip beacons when a floor usually needs N shrouds or fewer" rule, pure.
 *
 * Next lights the way to the exit with beacons before it queues rooms. When the run ledger says a floor number
 * usually needs only a shroud or two, that costs beacons for nothing: Next can walk, let the rooms reveal as they
 * clear, and shroud only the room that blocks the route. This module decides, for one floor, whether Next skips
 * the beacons, and says why in the words the button's hover shows.
 *
 * Rules, in order (the first that applies wins):
 *  1. ledger setting off          -> beacons (not latched): the history cannot exist, say so
 *  1b. ledger on but not recording in this page -> beacons: reload
 *  2. history not read yet        -> beacons (not latched): treated as "no history", never as 0
 *  3. fewer than MIN_FLOORS_FOR_DECISION whole floors at this floor number -> beacons
 *  4. average rooms shrouded > N  -> beacons
 *  5. the live floor is unknown or not watched from its first room -> beacons; a floor that was joined part-way
 *     (partial) is latched, because its shroud count cannot be trusted for the rest of the floor
 *  6. this floor has already used more than N shrouds -> beacons, latched
 *  7. shrouds held < N - shrouds used on this floor -> beacons, latched (cannot cover what the history allows)
 *  8. otherwise skip.
 * "Latched" means the caller keeps the verdict for the floor of that run: once Next has gone back to beacons on a
 * floor it never skips again there, so the button cannot flip between presses.
 *
 * The floor number is used exactly, not grouped: floors 5+ share a grid size but not their rooms (a floor 18 room is
 * level ~370, a floor 5 one ~80), so floor 12's history is no evidence for floor 6.
 */

import { floorSummary, decisionSample, MIN_FLOORS_FOR_DECISION } from './labyrinth-run-ledger-math.js';

export const SKIP_BEACONS_MAX_DEFAULT = 2;

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * @param {Object} args
 * @param {number} args.max - N: shrouds a floor may use before Next goes back to beacons (0-10)
 * @param {number} args.floor - The floor in view
 * @param {Array<Object>|null} args.runs - Ledger records, or null when not read yet
 * @param {{shrouds: number, partial: boolean}|null} args.live - What the ledger has counted on this floor so far
 *   (null when it is not following this run)
 * @param {number|null} args.held - Shrouds held, null when unknown
 * @param {boolean} args.ledgerOn - Whether the run ledger setting is on
 * @param {boolean} [args.recording] - Whether the ledger is actually following messages in this page (a setting
 *   switched on mid-session needs a reload)
 * @param {boolean} [args.readFailed] - The history read failed (not the same as an empty history)
 * @returns {{mode: 'skip'|'beacons'|'pending', latch: boolean, code: string, text: string}}
 */
export function judgeSkip({ max, floor, runs, live, held, ledgerOn, recording = true, readFailed = false }) {
    const verdict = (mode, code, text, latch = false) => ({ mode, latch, code, text });
    if (!ledgerOn) {
        return verdict(
            'beacons',
            'ledger-off',
            'Not skipping beacons: it needs the run ledger, which is switched off. Turn on "record what each run ' +
                'leaves unspent" in settings and reload.'
        );
    }
    if (!recording) {
        return verdict(
            'beacons',
            'ledger-reload',
            'Not skipping beacons: the run ledger is switched on but not recording yet. Reload the page.'
        );
    }
    if (readFailed) {
        return verdict(
            'beacons',
            'unreadable',
            'Not skipping beacons: the run history could not be read. Pressing Next tries again.'
        );
    }
    if (!Array.isArray(runs)) {
        return verdict('pending', 'pending', 'Not skipping beacons yet: reading the run history for this floor.');
    }
    const summary = floorSummary(runs, floor, max);
    const sample = decisionSample(summary);
    if (!sample) {
        const have = summary?.floors ?? 0;
        return verdict(
            'beacons',
            'no-history',
            have
                ? `Not skipping beacons: only ${plural(have, 'whole floor')} recorded at floor ${floor}, ` +
                      `${MIN_FLOORS_FOR_DECISION} needed. Floors you watch from the first room to the way down count.`
                : `Not skipping beacons: no whole floors recorded at floor ${floor} yet, ${MIN_FLOORS_FOR_DECISION} ` +
                      'needed. Floors you watch from the first room to the way down count.'
        );
    }
    // A floor lit with beacons shows fewer shrouds than it needed, so a lit average over the limit already proves the
    // need is over it, whatever the beacon-free floors say
    const shownAverage = Math.max(sample.average, summary.shroudAverage);
    const average = shownAverage.toFixed(1);
    if (shownAverage > max) {
        return verdict(
            'beacons',
            'history-high',
            `Not skipping beacons: floor ${floor} usually takes ${average} shrouds (${plural(sample.floors, 'floor')}), ` +
                `more than your limit of ${max}.`
        );
    }
    if (!live) {
        return verdict('pending', 'pending', 'Not skipping beacons yet: waiting for the run ledger to see this floor.');
    }
    if (live.partial) {
        return verdict(
            'beacons',
            'unwatched',
            'Not skipping beacons: this floor was joined part-way, so the shrouds already used on it are unknown.',
            true
        );
    }
    if (live.shrouds > max) {
        return verdict(
            'beacons',
            'count',
            `Back to beacons: this floor has used ${plural(live.shrouds, 'shroud')}, more than your limit of ${max}.`,
            true
        );
    }
    if (!Number.isFinite(held)) {
        return verdict('pending', 'pending', 'Not skipping beacons yet: the shroud count is not readable.');
    }
    const allowance = max - live.shrouds;
    if (held < allowance) {
        return verdict(
            'beacons',
            'stock',
            `Back to beacons: ${plural(held, 'shroud')} held, fewer than the ${allowance} this floor may still need.`,
            true
        );
    }
    const lit = sample.lit ? `, ${sample.lit} of them lit with beacons so the figure may be low` : '';
    return verdict(
        'skip',
        'skip',
        `Skipping beacons: floor ${floor} usually takes ${average} shrouds (${plural(sample.floors, 'floor')}${lit}). ` +
            `Next walks and shrouds only when blocked, and goes back to beacons after ${max} ` +
            `shroud${max === 1 ? '' : 's'} on a floor or if shrouds run low.`
    );
}
