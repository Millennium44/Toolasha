/**
 * Labyrinth rush-floor verdict
 *
 * "Could the rush floor come down?" is a question three shipped measurements
 * already answer between them, and none of them answers alone:
 *
 * - **How close the losses are.** `nearMissRemainder` in
 *   `labyrinth-replay-check.js` gives the median share of the monster still
 *   standing when a fight ended badly. Losing at 3% means one more cleared
 *   floor's worth of gear flips the room; losing at 60% means the room is not
 *   close and nothing about supplies will make it close.
 * - **Whether the supplies would stretch.** `burnSummary` in
 *   `labyrinth-run-ledger.js` gives what the trusted runs actually spent, and
 *   the torch capacity says what there was to spend. Rushing fewer floors means
 *   entering more rooms, which means burning more torches, so headroom is the
 *   budget the change has to fit inside.
 * - **Whether the near-miss figure is still about this character.** Each recorded
 *   fight carries the build fingerprint (`labyrinth-fingerprint.js`: loadouts,
 *   worn gear, combat levels, abilities, house rooms). A median measured on last
 *   month's build describes last month's character, so only fights stamped with
 *   the current fingerprint are judged. Older fights stay in the recorder.
 *
 * The Consumables panel already draws the first two as separate readings a few
 * lines apart, and leaves the reader to combine them. This is the combination,
 * as one sentence:
 *
 *     losses end at 8.0% median (n=14) and runs return 210 torches spare —
 *     lowering the rush floor is supported
 *
 *     losses aren't close — they end at 47% median (n=14), and supply headroom
 *     won't help
 *
 * ## Refusals, and why each one is a refusal rather than a hedge
 *
 * The house style is that a verdict below its minimum is not issued at all, and
 * all three inputs carry a minimum:
 *
 * - **Below the near-miss minimum.** A median of two remainders is a number,
 *   not a reading. `nearMissRemainder` already declines to produce text below
 *   `MIN_LAB_FIGHTS`, and this declines to produce a verdict.
 * - **With no current build to compare against.** Until loadout snapshots land
 *   there is no fingerprint, so no fight can be called current. The line says so.
 *   Fights from other builds are never a refusal of their own: a single combat
 *   level-up would silence the line until the whole pool had turned over. They
 *   are left out, and when what remains is too few (or nothing) the line says how
 *   many losses on the current build are needed.
 * - **Under {@link MIN_TRUSTED_RUNS} trusted runs of supply data.** A run first
 *   seen mid-way reports a floor rather than a measurement — `observedUse` sets
 *   this out at length — so the runs that count are few, and three is the point
 *   below which an average is a single run with extra steps.
 *
 * Nothing here decides anything for the player: it says whether the two
 * readings point the same way, and the player moves the setting.
 */

import { nearMissRemainder, MIN_LAB_FIGHTS } from './labyrinth-replay-check.js';
import { leftOutCounts, splitByRules, leftOutText } from './labyrinth-rules.js';
import { burnSummary } from './labyrinth-run-ledger-math.js';

/**
 * Trusted runs a supply reading needs before an average means anything.
 *
 * Three, not one, and not the ledger's thirty. `burnSummary` already excludes
 * untrusted runs, so this is a floor on genuine measurements — and two of them
 * is a range, not a distribution.
 */
export const MIN_TRUSTED_RUNS = 3;

/**
 * At or under this median remainder, the losses count as close.
 *
 * Fifteen percent of the monster left standing is roughly "one more tier and
 * this room flips". Above it the fights are being lost, not nearly won, and the
 * supply side of the question stops mattering — which is why the "not close"
 * branch does not quote the headroom at all.
 */
export const CLOSE_MEDIAN = 0.15;

/**
 * A remainder as the near-miss reading itself prints one: tenths near the
 * bottom, where 3% and 8% are different decisions, whole percents further out.
 * @param {number} fraction - 0..1
 * @returns {string} e.g. `8.0%`, `47%`
 */
function remainderPercent(fraction) {
    const pct = fraction * 100;
    return `${pct >= 9.95 ? String(Math.round(pct)) : pct.toFixed(1)}%`;
}

/**
 * The one line the rush-floor decision gets.
 *
 * @param {Object} input - Everything the verdict reads
 * @param {Array<Object>} input.attempts - Recorded fights, for the near-miss median
 * @param {Array<Object>} input.runs - Ledger runs, for the supply burn
 * @param {number} input.torchCap - The character's torch capacity
 * @param {string|null} [input.currentFingerprint] - The build in use now, when known
 * @param {boolean} [input.snapshotsReady] - Whether loadout snapshots have landed;
 *   false means there is no current fingerprint worth comparing against
 * @param {Object} [input.rules] - `labyrinthRulesNow()`: losses from before a patch do not say how close today's
 *   fights are. The panel always passes it
 * @param {Object} [options] - Rules, all injectable for tests
 * @param {number} [options.minLosses] - Usable losses a median needs
 * @param {number} [options.minRuns] - Trusted runs a supply average needs
 * @param {number} [options.closeMedian] - At or under this, the losses are close
 * @returns {{verdict: 'supported'|'not-close'|'no-headroom'|'refused',
 *   reason: string|null, text: string, nearMiss: Object, burn: Object|null,
 *   headroom: number|null, otherRules: string}} `otherRules` says how many fights the rules left out, or is empty
 */
export function rushFloorVerdict(
    { attempts, runs, torchCap, currentFingerprint = null, snapshotsReady = false, rules } = {},
    { minLosses = MIN_LAB_FIGHTS, minRuns = MIN_TRUSTED_RUNS, closeMedian = CLOSE_MEDIAN } = {}
) {
    const sourceAttempts = Array.isArray(attempts) ? attempts : [];
    const buildKnown = Boolean(snapshotsReady && currentFingerprint);
    // Only fights stamped with the current fingerprint can describe today's near misses
    const byRules = rules
        ? splitByRules(sourceAttempts, rules)
        : { current: sourceAttempts, older: [], earlierVersion: [], unknown: [] };
    const current = buildKnown
        ? byRules.current.filter((attempt) => String(attempt?.fingerprint || '') === String(currentFingerprint))
        : [];
    const otherBuilds = byRules.current.length - current.length;
    const otherRules = leftOutText(leftOutCounts(byRules), rules);
    const nearMiss = nearMissRemainder(current, minLosses);
    const burn = burnSummary(runs, 'torch');
    const cap = Number(torchCap) || 0;
    const headroom = burn && cap > 0 ? cap - burn.average : null;

    const refuse = (reason, text) => ({ verdict: 'refused', reason, text, nearMiss, burn, headroom, otherRules });

    if (sourceAttempts.length && !buildKnown) {
        return refuse(
            'build-unknown',
            'the current build could not be checked against these fights — wait for loadout snapshots to load ' +
                'before judging the rush floor'
        );
    }

    if (nearMiss.median === null) {
        const setAside =
            (otherBuilds
                ? ` (${otherBuilds} fight${otherBuilds === 1 ? '' : 's'} from other builds ` +
                  `${otherBuilds === 1 ? 'is' : 'are'} kept but not counted)`
                : '') + (otherRules ? ` (${otherRules})` : '');
        if (!current.length) {
            return refuse(
                'no-build-fights',
                `no fights recorded on your current build yet — ${minLosses} measured losses are needed ` +
                    `before the rush floor can be judged${setAside}`
            );
        }
        return refuse(
            'too-few-losses',
            `only ${nearMiss.n} measured loss${nearMiss.n === 1 ? '' : 'es'} on your current build, of the ` +
                `${minLosses} a median needs${setAside}`
        );
    }

    if (!burn || burn.runs < minRuns) {
        const have = burn?.runs || 0;
        return refuse(
            'too-few-runs',
            `only ${have} trusted run${have === 1 ? '' : 's'} of torch spend, of the ${minRuns} an average needs — ` +
                'a run joined mid-way reports a floor rather than a measurement, so it does not count'
        );
    }

    const median = remainderPercent(nearMiss.median);

    if (nearMiss.median > closeMedian) {
        return {
            verdict: 'not-close',
            reason: null,
            text: `losses aren't close — they end at ${median} median (n=${nearMiss.n}), and supply headroom won't help`,
            nearMiss,
            burn,
            headroom,
            otherRules,
        };
    }

    if (headroom === null || headroom <= 0) {
        return {
            verdict: 'no-headroom',
            reason: null,
            text:
                `losses end at ${median} median (n=${nearMiss.n}), but runs return no torches spare ` +
                `(${Math.round(burn.average)} spent of ${cap || '—'} over ${burn.runs} runs) — lowering the rush ` +
                'floor would need supplies it does not have',
            nearMiss,
            burn,
            headroom,
            otherRules,
        };
    }

    return {
        verdict: 'supported',
        reason: null,
        text:
            `losses end at ${median} median (n=${nearMiss.n}) and runs return ${Math.round(headroom)} torches ` +
            'spare — lowering the rush floor is supported',
        nearMiss,
        burn,
        headroom,
        otherRules,
    };
}

export default { MIN_TRUSTED_RUNS, CLOSE_MEDIAN, rushFloorVerdict };
