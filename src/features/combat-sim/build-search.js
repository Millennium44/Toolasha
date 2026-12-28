/**
 * Best build for one fight: the search itself, a stepwise climb on paired seeds.
 *
 * It starts from the best of a few whole builds (what is worn, and whatever the caller already knows how to find:
 * the best single change, today's budget plan) and takes one step at a time: screen every allowed change of the
 * current build briefly, measure the best few longer, try the two best on different slots together, and step only
 * when the new build beats the current one on seeds that took no part in choosing it; of two changes taken together,
 * the second also has to beat the first alone. It ends when a screen of every change finds no step, or when the
 * simulated hours run out. The build it reached is then compared once more, whole, against every build it could have
 * started from, on fresh seeds again.
 *
 * The unacceptable outcome is handing back a build as better that is worse; missing a better one is mild. So every
 * doubt ends the same way: what cannot be priced is not offered, what cannot be measured is not better, and what is
 * not proven better is not taken. Picking the best of many noisy figures inflates it, so a figure that helped choose
 * a build never helps to judge it, and no gain is ever summed or reported from here: the caller measures the build
 * it shows.
 *
 * What it cannot do: cross a valley. Two changes that each lose alone and only pay together are never found, because
 * a pair is only tried when both halves already look good alone.
 *
 * Pure: it knows nothing of items, fights or workers. `measure` and `costOf` are injected.
 *
 * @module build-search
 */

import { mean, pairedDiff, tQuantile } from './trigger-tuning.js';

/** `startedFrom` / `keptFrom` for the build as worn */
export const BASE_START = 'base';

/** `keptFrom` when the answer is a build the climb reached */
export const FROM_SEARCH = 'search';

/**
 * What a search may spend and how sure it has to be. Any of these can be passed in `limits`; one that is missing or
 * not a number takes the default.
 *
 * - `hours`: simulated hours in all, never exceeded. The closing comparison's hours are set aside before each step.
 * - `screenHours`: one seed for every allowed change of the current build.
 * - `checkHours`: per seed, two seeds, for the best `finalists` of a screen.
 * - `verdictHours`, `verdictSeeds`: per seed and seeds for anything that decides (a start, a step, the closing
 *   comparison). The default is 128 h a build.
 * - `minGain`: smallest gain worth a step, as a fraction of the current figure's size.
 * - `finalists`: changes measured longer after a screen.
 * - `tries`: finalists a round may put to the verdict, best first, before it counts as having found nothing.
 * - `shortlist`: after the first full screen, only this many of the changes that did best in it are screened, and
 *   every change again once those yield nothing.
 * - `seed`: first seed. The search uses `seed`, `seed + 1`, ... and never one twice, a few hundred at the very most;
 *   a caller that measures the answer again must do it on seeds outside that range.
 */
export const BUILD_SEARCH_LIMITS = Object.freeze({
    hours: 6000,
    screenHours: 4,
    checkHours: 16,
    verdictHours: 16,
    verdictSeeds: 8,
    minGain: 0.005,
    finalists: 5,
    tries: 3,
    shortlist: 90,
    seed: 1,
});

/**
 * One-sided chance that a verdict calls a build better that is not. Far stricter than the 2.5% used where one change
 * is judged once: a climb asks the question at every step, up to `tries` times.
 */
export const VERDICT_ALPHA = 0.001;

/** Seeds a finalist is checked on before the verdict */
const CHECK_SEEDS = 2;

/** Why a search ended before its climb did; thrown inside, never out of `searchBuild` */
class SearchEnd extends Error {
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}

function readLimits(limits) {
    const read = { ...BUILD_SEARCH_LIMITS };
    for (const key of Object.keys(read)) {
        const given = limits?.[key];
        if (typeof given === 'number' && given >= 0) read[key] = given;
    }
    // Two seeds are the fewest that carry an error at all
    read.verdictSeeds = Math.max(2, Math.floor(read.verdictSeeds));
    read.finalists = Math.max(1, Math.floor(read.finalists));
    read.tries = Math.max(1, Math.floor(read.tries));
    return read;
}

/**
 * Whether figures measured on the same seeds prove one build better than another: the mean paired difference clears
 * its own error at `VERDICT_ALPHA`, and is worth having. Judged in the objective's own unit, so a figure near zero or
 * below it (a build that loses coins) is judged like any other.
 * @param {Array<number>|null} candidate - One figure per seed, or null when a run failed
 * @param {Array<number>|null} reference - Figures on the same seeds, or null
 * @param {number} minGain - As a fraction of the reference's size
 * @returns {boolean} False whenever either could not be measured in full
 */
export function provenBetter(candidate, reference, minGain) {
    if (!candidate || !reference) return false;
    const diff = pairedDiff(candidate, reference);
    if (!(diff.mean > 0) || diff.mean < minGain * Math.abs(mean(reference))) return false;
    return diff.mean > tQuantile(1 - VERDICT_ALPHA, diff.n - 1) * diff.se;
}

/**
 * Runs `measure`, counting hours and handing out seeds.
 * @param {Function} measure
 * @param {number} firstSeed
 * @param {AbortSignal|null} signal
 */
function createMeter(measure, firstSeed, signal) {
    let seed = Math.floor(firstSeed);
    let onAbort;
    const aborted = new Promise((resolve) => {
        onAbort = resolve;
        signal?.addEventListener('abort', resolve, { once: true });
    });

    const one = async (build, hours, onSeed) => {
        try {
            const value = await measure(build, hours, onSeed);
            return Number.isFinite(value) ? value : null;
        } catch {
            return null;
        }
    };

    return {
        spent: 0,
        close: () => signal?.removeEventListener('abort', onAbort),
        /**
         * Figures of a reference and some other builds, all on the same new seeds.
         * @returns {Promise<Array<Array<number>|null>>} Reference first, one figure per seed; null for a build any of
         *   whose runs failed
         * @throws {SearchEnd} 'stopped', or 'unmeasured' when it is the reference that failed: nothing can be compared
         */
        async compare(reference, others, hours, seedCount) {
            if (signal?.aborted) throw new SearchEnd('stopped');
            const seeds = Array.from({ length: seedCount }, () => seed++ >>> 0);
            const builds = [reference, ...others];
            this.spent += builds.length * seedCount * hours;
            const runs = Promise.all(
                builds.map((build) => Promise.all(seeds.map((onSeed) => one(build, hours, onSeed))))
            );
            // A stop does not wait for runs that take no notice of the signal; and runs that do reject on it must
            // read as the stop, not as builds that cannot be measured
            const rows = await Promise.race([runs, aborted]);
            if (signal?.aborted) throw new SearchEnd('stopped');
            const read = rows.map((row) => (row.includes(null) ? null : row));
            if (!read[0]) throw new SearchEnd('unmeasured');
            return read;
        },
    };
}

/**
 * @typedef {Object} BuildMove
 * @property {string} name - What the change is, for `path`. Need not be unique
 * @property {string} key - The slot it fills. Two moves of one key are never tried together
 * @property {(build: Object) => (boolean|void)} apply - Changes the build it is given, in place. That build is always
 *   a private clone of the current one, which may already carry other moves, so `apply` must read what it replaces
 *   from the build and not from the start. Returns false when it changes nothing or does not fit; anything else means
 *   it was applied. A throw skips the move for that round. Going back to a worn piece happens only if the list holds a
 *   move that puts it back
 */

/**
 * @typedef {Object} BuildSearchResult
 * @property {Object} build - The answer, a clone. The build as worn unless another was proven better
 * @property {Array<string>} path - The steps from `startedFrom` to `build`, in order; two moves taken together read
 *   "a & b". Empty unless `keptFrom` is 'search', so it never names a change that is not in `build`
 * @property {string} startedFrom - Name of the start the climb began from: 'base', or a start proven better than it
 * @property {string} keptFrom - 'search' when `build` is one the climb reached; else the start that is returned, which
 *   is `startedFrom`, or 'base' when that start did not beat it a second time
 * @property {'settled'|'hours'|'stopped'|'no-moves'|'unmeasured'} stoppedBy - Why it ended, whatever was kept:
 *   - 'settled': every allowed change of the last build was screened, and none of the best was proven better
 *   - 'hours': `limits.hours` ran out first; a better build may be left
 *   - 'stopped': `signal` was aborted. The answer is the last build proven better than the one before it, back to the
 *     start. This is the only ending where the answer has not been through the closing comparison
 *   - 'no-moves': no change of the start is allowed at all (none given, none that changes anything, none priced within
 *     the budget). The starts were still compared
 *   - 'unmeasured': `measure` failed for the build being improved, or for every change of it, so nothing could be
 *     compared. A change that could never be measured, among others that could, is passed over and does not count
 * @property {number} simHours - Hours asked of `measure`, runs that failed or were cut off included
 */

/** Of a mode's hours, the most the changes tried after the climb may simulate, on top of the climb's own */
export const EXTRAS_SHARE = 0.15;

/** How the changes after the climb are measured: screen, then check the best, for a few steps */
const EXTRAS = Object.freeze({ screenHours: 4, checkHours: 16, finalists: 3, rounds: 3, shortlist: 12 });

/**
 * One more, small climb from a finished answer, over changes the climb above does not make.
 *
 * It picks a build and judges nothing: whoever calls it has to confirm what comes back against `start` before showing
 * it. Each round screens the changes of the build it stands on for `screenHours`, measures the best few longer and
 * steps to the best of those that still gains. Changes are screened best guess first; what does not fit the first
 * round is left out and counted, not screened shorter. Later rounds screen the best of the first round's screen.
 *
 * @param {Object} params - `measure`, `costOf`, `budget` and `signal` as in {@link searchBuild}
 * @param {Object} params.start - The build to improve. Never changed
 * @param {Array<BuildMove>} params.moves
 * @param {(build: Object) => number} [params.guess] - Higher is screened first
 * @param {Object} params.limits - `{hours, seed, minGain}`
 * @returns {Promise<{build: Object, path: string[], leftOut: number, simHours: number, stopped: boolean,
 *   measured: number, untried: ''|'none'|'cost'|'time'|'sims'}>} `build` is `start` when nothing gained. `measured`
 *   counts the changes simulated; at 0 `untried` says why. Never rejects because of `measure`, `costOf`, a move or a
 *   stop
 */
export async function searchExtras({
    start,
    moves,
    guess = () => 0,
    measure,
    costOf,
    budget = 0,
    limits,
    signal = null,
}) {
    const { screenHours, checkHours, finalists, rounds, shortlist } = EXTRAS;
    const { hours, seed, minGain = BUILD_SEARCH_LIMITS.minGain } = limits;
    const meter = createMeter(measure, seed, signal);
    const ceiling = budget > 0 ? budget : 0;
    const checkCost = (finalists + 1) * CHECK_SEEDS * checkHours;
    const laterCost = (shortlist + 1) * screenHours + checkCost;

    const seen = new Set([JSON.stringify(start)]);
    let current = start;
    const path = [];
    let leftOut = 0;
    let stopped = false;
    let measured = 0;
    let unaffordable = 0;
    let waiting = 0;
    let failedSims = false;

    const candidatesOf = (list) => {
        const found = new Map();
        for (const move of list) {
            const build = structuredClone(current);
            try {
                if (move.apply(build) === false) continue;
                const id = JSON.stringify(build);
                const cost = costOf(build);
                if (seen.has(id) || found.has(id)) continue;
                if (!(Number.isFinite(cost) && cost >= 0 && cost <= ceiling)) {
                    unaffordable++;
                    continue;
                }
                found.set(id, { build, id, move });
            } catch {
                continue;
            }
        }
        return [...found.values()];
    };

    let list = moves;
    try {
        for (let round = 0; round < rounds; round++) {
            let candidates = candidatesOf(list);
            const room = hours - meter.spent;
            if (round === 0) {
                const rankOf = (build) => {
                    try {
                        return guess(build) || 0;
                    } catch {
                        return 0;
                    }
                };
                const rank = new Map(candidates.map((c) => [c, rankOf(c.build)]));
                waiting = candidates.length;
                candidates = candidates.sort((a, b) => rank.get(b) - rank.get(a));
            }
            let fits = Math.floor((room - checkCost - (round === 0 ? laterCost : 0)) / screenHours) - 1;
            if (fits < 1 && round === 0) fits = Math.floor((room - checkCost) / screenHours) - 1;
            const tried = candidates.slice(0, Math.max(0, fits));
            if (round === 0) leftOut = candidates.length - tried.length;
            if (tried.length === 0) break;

            const [now, ...rows] = await meter.compare(
                current,
                tried.map((c) => c.build),
                screenHours,
                1
            );
            const screened = tried
                .map((c, i) => ({ ...c, gain: rows[i] ? rows[i][0] - now[0] : -Infinity }))
                .sort((a, b) => b.gain - a.gain);
            const ran = rows.filter(Boolean).length;
            measured += ran;
            if (!ran) failedSims = true;
            if (round === 0) list = screened.slice(0, shortlist).map((c) => c.move);
            const top = screened.filter((c) => c.gain > 0).slice(0, finalists);
            if (top.length === 0) break;

            const [before, ...checks] = await meter.compare(
                current,
                top.map((c) => c.build),
                checkHours,
                CHECK_SEEDS
            );
            const bar = minGain * Math.abs(mean(before));
            const [best] = top
                .map((c, i) => ({ ...c, gain: checks[i] ? mean(checks[i]) - mean(before) : -Infinity }))
                .filter((c) => c.gain > 0 && c.gain >= bar)
                .sort((a, b) => b.gain - a.gain);
            if (!best) break;
            current = best.build;
            seen.add(best.id);
            path.push(best.move.name);
        }
    } catch (error) {
        if (!(error instanceof SearchEnd)) throw error;
        stopped = error.reason === 'stopped';
        if (error.reason === 'unmeasured') failedSims = true;
    } finally {
        meter.close();
    }

    let untried = '';
    if (!measured) {
        if (failedSims) untried = 'sims';
        else if (waiting) untried = 'time';
        else untried = unaffordable ? 'cost' : 'none';
    }
    return { build: structuredClone(current), path, leftOut, simHours: meter.spent, stopped, measured, untried };
}

/**
 * Search for a build better than the ones already known.
 *
 * Except after a stop, a 'search' answer has beaten its predecessor at every step and then, whole, every start that
 * could be measured; and a start other than 'base' has beaten `base` twice. Each of those is on seeds nothing else
 * used. The same inputs and `limits.seed` give the same answer.
 *
 * `base`, `starts` and their builds are never changed. Builds are plain data (they are cloned with `structuredClone`
 * and told apart by their JSON).
 *
 * @param {Object} params
 * @param {Object} params.base - The build as worn. Always a start, never priced: it costs nothing to keep
 * @param {Array<{name: string, build: Object}>} [params.starts] - Other builds to start from, in any order. The names
 *   'base' and 'search' are taken: they mean the worn build and the climb in the result. One that is missing its build, repeats an earlier one or `base`, is unpriced or is over the budget is left out
 * @param {Array<BuildMove>} [params.moves]
 * @param {(build: Object, hours: number, seed: number) => Promise<number>} params.measure - The objective an hour,
 *   higher is better, over `hours` simulated hours on `seed`; the same seed must mean the same luck for two builds.
 *   A throw, a rejection or a figure that is not finite means that build could not be measured, and it is passed over.
 *   Called for a whole round at once, so it does its own queueing, and should drop what is queued when `signal` aborts.
 *   Must not change the build
 * @param {(build: Object) => number} params.costOf - Coins the whole build costs over what is worn and owned. Called
 *   with a whole build every time, never with a move, since a piece can be free once and dear twice. Must not change
 *   it. Anything but a finite number of 0 or more (null, NaN, Infinity, a throw) means some part has no price, and the
 *   build is not offered
 * @param {number} [params.budget] - Most a build may cost, Infinity for no ceiling. Missing or not a number is 0:
 *   only what costs nothing
 * @param {Object} [params.limits] - See `BUILD_SEARCH_LIMITS`
 * @param {AbortSignal|null} [params.signal]
 * @returns {Promise<BuildSearchResult>} Never rejects because of `measure`, `costOf`, a move or a stop
 */
export async function searchBuild({
    base,
    starts = [],
    moves = [],
    measure,
    costOf,
    budget = 0,
    limits = {},
    signal = null,
}) {
    const { hours, screenHours, checkHours, verdictHours, verdictSeeds, minGain, finalists, tries, shortlist, seed } =
        readLimits(limits);
    const ceiling = budget > 0 ? budget : 0;
    const verdictCost = verdictSeeds * verdictHours;
    const meter = createMeter(measure, seed, signal);

    const affordable = (build) => {
        try {
            const cost = costOf(build);
            return Number.isFinite(cost) && cost >= 0 && cost <= ceiling;
        } catch {
            return false;
        }
    };

    // Builds the climb has stood on or a verdict has turned down. Asking again until one passes is how luck gets in,
    // and never standing on one build twice is what makes the climb end whatever `measure` says
    const closed = new Set([JSON.stringify(base)]);

    const contenders = [{ name: BASE_START, build: base }];
    for (const [i, start] of (starts || []).entries()) {
        if (!start?.build) continue;
        const id = JSON.stringify(start.build);
        if (contenders.some((c) => JSON.stringify(c.build) === id) || !affordable(start.build)) continue;
        contenders.push({ name: start.name || `start ${i + 1}`, build: start.build });
    }

    let start = contenders[0];
    let kept = start;
    let current = base;
    let path = [];

    /** The build a move makes of another, or null when it changes nothing, cannot be afforded or was turned down */
    const derive = (from, move) => {
        const build = structuredClone(from);
        try {
            if (move.apply(build) === false) return null;
        } catch {
            return null;
        }
        const id = JSON.stringify(build);
        if (id === JSON.stringify(from) || closed.has(id) || !affordable(build)) return null;
        return { build, id, moves: [move] };
    };

    /** Every different build one move away */
    const candidatesOf = (list) => {
        const found = new Map();
        for (const move of list) {
            const candidate = derive(current, move);
            if (candidate && !found.has(candidate.id)) found.set(candidate.id, candidate);
        }
        return [...found.values()];
    };

    /** Compare the starts; begin from the best of those proven better than `base` */
    const chooseStart = async () => {
        if (contenders.length < 2) return;
        // With the two builds of the closing comparison a start needs before it is handed back
        if ((contenders.length + 2) * verdictCost > hours) throw new SearchEnd('hours');
        const others = contenders.slice(1);
        const [baseRow, ...rows] = await meter.compare(
            base,
            others.map((c) => c.build),
            verdictHours,
            verdictSeeds
        );
        let best = mean(baseRow);
        others.forEach((contender, i) => {
            // A start that cannot be simulated is no start, and must not hold up the closing comparison either
            if (!rows[i]) contenders.splice(contenders.indexOf(contender), 1);
            else if (provenBetter(rows[i], baseRow, minGain) && mean(rows[i]) > best) {
                best = mean(rows[i]);
                start = contender;
                kept = contender;
            }
        });
        current = start.build;
        closed.add(JSON.stringify(current));
    };

    // Hours the closing comparison needs, and those a round needs after its screen to reach one verdict
    const closingCost = () => (contenders.length + 1) * verdictCost;
    const followUpCost = (finalists + 1 + 3) * CHECK_SEEDS * checkHours + 3 * verdictCost;
    const room = () => hours - closingCost() - meter.spent;

    // Whether the hours left a change of this round unscreened, or a finalist unjudged
    let cutShort = false;

    /** The first of the round's best candidates proven better than the current build, or null */
    const findStep = async (screened) => {
        const top = screened
            .filter((c) => c.gain > 0)
            .sort((a, b) => b.gain - a.gain)
            .slice(0, finalists);
        if (top.length === 0) return null;

        const [now, ...rows] = await meter.compare(
            current,
            top.map((c) => c.build),
            checkHours,
            CHECK_SEEDS
        );
        const bar = minGain * Math.abs(mean(now));
        const queue = top
            .map((c, i) => ({ ...c, gain: rows[i] ? mean(rows[i]) - mean(now) : -Infinity }))
            .filter((c) => c.gain > 0 && c.gain >= bar)
            .sort((a, b) => b.gain - a.gain);
        if (queue.length === 0) return null;

        // The two best on different slots, together, when that measures better than the best alone
        const [first] = queue;
        const partner = queue.find((c) => c.moves[0].key !== first.moves[0].key);
        let both = partner ? derive(first.build, partner.moves[0]) : null;
        if (both) {
            const [, alone, together] = await meter.compare(
                current,
                [first.build, both.build],
                checkHours,
                CHECK_SEEDS
            );
            if (alone && together && mean(together) > mean(alone)) both.moves = [...first.moves, ...partner.moves];
            else both = null;
        }

        // Fresh seeds from here: everything above took part in choosing
        for (const candidate of queue.slice(0, tries)) {
            const pair = candidate === first ? both : null;
            const judged = pair ? [candidate.build, pair.build] : [candidate.build];
            if ((1 + judged.length) * verdictCost > room()) {
                cutShort = true;
                break;
            }
            const [before, after, afterBoth] = await meter.compare(current, judged, verdictHours, verdictSeeds);
            closed.add(candidate.id);
            if (!provenBetter(after, before, minGain)) continue;
            // The second change has to add to the first: beating the current build together would let a change that
            // does nothing ride along with a strong one
            if (pair && provenBetter(afterBoth, after, minGain)) return pair;
            if (pair) closed.add(pair.id);
            return candidate;
        }
        return null;
    };

    /** @returns {Promise<string>} Why the climb ended */
    const climb = async () => {
        let ranked = null;
        const everMeasured = new Set();
        let full = true;
        let list = moves || [];
        for (;;) {
            const candidates = candidatesOf(list);
            if (candidates.length === 0 && full) return ranked ? 'settled' : 'no-moves';

            const fits = Math.floor((room() - followUpCost) / screenHours) - 1;
            if (candidates.length > 0 && !(fits >= 1)) return 'hours';
            const tried = candidates.slice(0, fits);
            let step = null;
            let measured = 0;
            cutShort = tried.length < candidates.length;
            if (tried.length > 0) {
                const [now, ...rows] = await meter.compare(
                    current,
                    tried.map((c) => c.build),
                    screenHours,
                    1
                );
                const screened = tried
                    .map((c, i) => ({ ...c, gain: rows[i] ? rows[i][0] - now[0] : null }))
                    .filter((c) => c.gain !== null);
                measured = screened.length;
                screened.forEach((c) => everMeasured.add(c.moves[0]));
                if (full) ranked = [...screened].sort((a, b) => b.gain - a.gain).map((c) => c.moves[0]);
                step = await findStep(screened);
            }

            if (step) {
                current = step.build;
                path = [...path, step.moves.map((m) => m.name).join(' & ')];
                list = ranked.slice(0, shortlist);
                full = list.length === moves.length;
            } else if (!full) {
                // Those not just screened go first, in case the hours run out on the way
                const short = new Set(list);
                list = [...moves.filter((m) => !short.has(m)), ...list];
                full = true;
            } else if (cutShort) {
                return 'hours';
            } else {
                // After a step, what is left may be only changes that never could be simulated: those were passed over
                // all along. One that ran before and now does not means the sims themselves are failing
                const onlyBroken = path.length > 0 && !tried.some((c) => everMeasured.has(c.moves[0]));
                return measured > 0 || onlyBroken ? 'settled' : 'unmeasured';
            }
        }
    };

    /**
     * Judge what is about to be returned once more, whole, on seeds of its own: the build reached has to beat every
     * start, and a start has to beat `base` a second time. What does not gives way to the next safer build.
     */
    const close = async () => {
        const reached = JSON.stringify(current);
        const climbed = path.length > 0;
        // A climb that arrived at one of the other starts cannot beat it, and need not
        const rivals = contenders.slice(1).filter((c) => (climbed ? JSON.stringify(c.build) !== reached : c === start));
        const [baseRow, ...rows] = await meter.compare(
            base,
            [...rivals.map((c) => c.build), ...(climbed ? [current] : [])],
            verdictHours,
            verdictSeeds
        );
        if (climbed && [baseRow, ...rows.slice(0, -1)].every((row) => provenBetter(rows.at(-1), row, minGain))) return;
        path = [];
        kept =
            start !== contenders[0] && provenBetter(rows[rivals.indexOf(start)], baseRow, minGain)
                ? start
                : contenders[0];
        current = kept.build;
    };

    const orReason = async (stage) => {
        try {
            return await stage();
        } catch (error) {
            if (error instanceof SearchEnd) return error.reason;
            throw error;
        }
    };

    let stoppedBy;
    try {
        stoppedBy = signal?.aborted ? 'stopped' : (await orReason(chooseStart)) || (await orReason(climb));
        if (current !== base && stoppedBy !== 'stopped') {
            const failed = await orReason(close);
            if (failed === 'stopped') {
                stoppedBy = failed;
            } else if (failed) {
                path = [];
                kept = contenders[0];
                current = base;
            }
        }
    } finally {
        meter.close();
    }

    return {
        build: structuredClone(current),
        path,
        startedFrom: start.name,
        keptFrom: path.length > 0 ? FROM_SEARCH : kept.name,
        stoppedBy,
        simHours: meter.spent,
    };
}
