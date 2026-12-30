/**
 * Enhancing History figures
 *
 * Plain records built from the Enhancement Tracker's stored sessions, read only. Every luck figure comes from
 * the predictions stored with the run when it was made, never from today's gear. Lucky and unlucky go by how many
 * runs take longer, not by the average, which a few very long runs pull up.
 */

import {
    SessionState,
    canResumeSession,
    finishedRunBlocker,
    furthestLevel,
    getCurrentLegCounters,
    getGapAttempts,
    getMirrorUsage,
    getProtectionUsage,
    getSessionDuration,
    hasPredictionLegs,
    lastActivityTime,
    mergedExpectation,
    planSessionMerge,
    standingLevel,
} from './enhancement-session.js';
import { costVsExpected, hasUnpricedInput, valueVsCost } from './enhancement-profit.js';
import { attemptTailProbability, formatTailPercent } from './attempt-percentile.js';
import { savedSalePrices } from './enhancement-sale-prices.js';
import { timeReadable } from '../../utils/formatters.js';

/** Why a run is left out of the attempts-against-expected sums, as the hover lists it */
export const LEFT_OUT_REASONS = {
    running: 'still running',
    stopped: 'stopped before the target',
    noAttempts: 'with no attempt scored',
    gap: 'with attempts missed while the page was closed',
    mirror: "using Philosopher's Mirrors",
    typedStats: 'forecast from typed-in stats',
    noForecast: 'with no forecast of the whole run',
};

/** The middle half of the spread is neither lucky nor unlucky */
const TYPICAL_SHARE = 0.25;
/** The same for a spread nothing stored says: only what lies further out is called one or the other */
const ASSUMED_SHARE = 0.15;
/** Variance over mean squared a run of one or two levels can reach, where a longer climb is nearer 1 */
const ASSUMED_WIDEST = 4;

/** Why a run's profit cannot be said, as the hover of a sum lists it */
export const PROFIT_LEFT_OUT = {
    noPrice: 'whose piece has no price to sell at',
    unpriced: 'with an input that had no price',
    gap: 'with attempts missed while the page was closed, so what they cost is not known',
};

/** Seconds one attempt takes with no speed at all, for a run stored without its own time per attempt */
const BASE_ATTEMPT_SECONDS = 12;
/** A run may take this much longer than its attempts do, for speed lost on the way and short stops */
const TIME_FACTOR = 3;
const TIME_SLACK_SECONDS = 600;

/**
 * A number of attempts read against a spread.
 * @param {{mean: number, variance: number, min: number}} spread
 * @param {number} attempts
 * @param {number} [share] - How much of the runs at either end is lucky or unlucky
 * @returns {{word: 'lucky'|'unlucky'|'typical', sentence: string}|null}
 */
export function percentileLuck(spread, attempts, share = TYPICAL_SHARE) {
    const prediction = {
        expectedAttemptsExact: spread.mean,
        attemptsVariance: spread.variance,
        minAttempts: spread.min,
    };
    const asMany = attemptTailProbability(prediction, attempts);
    const more = attemptTailProbability(prediction, attempts + 1);
    if (asMany === null || more === null) return null;
    const middle = (asMany + more) / 2;
    if (middle >= 1 - share) {
        return { word: 'lucky', sentence: `Lucky: ${formatTailPercent(more)} of runs take longer` };
    }
    if (middle <= share) {
        return { word: 'unlucky', sentence: `Unlucky: ${formatTailPercent(asMany)} of runs take this many or more` };
    }
    return { word: 'typical', sentence: `Typical: ${formatTailPercent(more)} of runs take longer` };
}

/**
 * The expected attempts of a whole run, from what was stored with it.
 * @param {Object} session
 * @returns {{expected: number|null, spread: Object|null, typedStats: boolean, why: string}} `spread` only for a
 *   run made under one forecast; `why` says why there is no spread or no expectation
 */
function forecastOf(session) {
    const typedStats =
        Boolean(session.predictions?.benchEdited) ||
        (session.legPredictions || []).some((leg) => leg?.predictions?.benchEdited);
    const none = (why) => ({ expected: null, spread: null, typedStats, why });
    const merged = session.mergedFrom?.length > 0;

    if (hasPredictionLegs(session)) {
        const expected = mergedExpectation(session)?.expected?.expectedAttempts;
        if (!(expected > 0)) return none('Not every stretch of this run has a stored forecast.');
        const why = merged
            ? 'Merged from several runs, so there is no single spread to read it against.'
            : 'Made under several forecasts, so there is no single spread to read it against.';
        return { expected, spread: null, typedStats, why };
    }
    const predictions = session.predictions;
    const expected = predictions?.expectedAttemptsExact ?? predictions?.expectedAttempts;
    if (!(expected > 0)) {
        return none(merged ? 'A merged run had no forecast.' : 'No forecast was stored with this run.');
    }
    if (getCurrentLegCounters(session).attempts !== (session.totalAttempts || 0)) {
        return none('The stored forecast covers only the last stretch of this run.');
    }
    if (merged) {
        return { expected, spread: null, typedStats, why: 'Merged from several runs, so there is no single spread.' };
    }
    const variance = predictions.attemptsVariance;
    const min = predictions.minAttempts;
    const spread = Number.isFinite(variance) && Number.isFinite(min) ? { mean: expected, variance, min } : null;
    return { expected, spread, typedStats, why: spread ? '' : 'Recorded before the spread of outcomes was stored.' };
}

/**
 * A spread for a run that has only an expectation: made under several forecasts, or before the spread was stored. How
 * wide it is for its size is known roughly, so it holds three variances: `variance` at the widest its own forecasts
 * stored (without any, its average squared), and the ends a reading must hold at too. A narrow spread is the hard one
 * for "unlucky", since a wide one puts most runs well under its average; a wide one is the hard one for "lucky".
 * @param {Object} session
 * @param {number} expected
 * @returns {{mean: number, variance: number, narrow: number, wide: number, min: number, share: number, told: boolean}}
 */
function roughSpread(session, expected) {
    const forecasts = [...(session.legPredictions || []).map((leg) => leg?.predictions), session.predictions];
    const widths = forecasts.filter(Boolean).map((predictions) => {
        const mean = predictions.expectedAttemptsExact ?? predictions.expectedAttempts;
        return mean > 0 && Number.isFinite(predictions.attemptsVariance)
            ? predictions.attemptsVariance / (mean * mean)
            : null;
    });
    const told = widths.length > 0 && widths.every((width) => width !== null);
    const width = Math.max(...widths, told ? 0 : 1);
    const square = expected * expected;
    return {
        mean: expected,
        variance: width * square,
        narrow: Math.min(1, width) * square,
        wide: Math.max(width, told ? 0 : ASSUMED_WIDEST) * square,
        min: 0,
        share: told ? TYPICAL_SHARE : ASSUMED_SHARE,
        told,
    };
}

/**
 * The color a bare ratio gets, and what its hover says of it. No percentage: a rough spread has none to give.
 * @param {Array<Object>} spreads - Of the runs summed, from {@link roughSpread} or stored with the run
 * @param {number} attempts
 * @returns {{word: 'lucky'|'unlucky'|null, note: string}}
 */
function readRatio(spreads, attempts) {
    const pool = (read) => spreads.reduce((total, spread) => total + read(spread), 0);
    const [mean, min] = [pool((one) => one.mean), pool((one) => one.min)];
    const share = Math.min(...spreads.map((one) => one.share ?? TYPICAL_SHARE));
    const wordAt = (key) =>
        percentileLuck({ mean, min, variance: pool((one) => one[key] ?? one.variance) }, attempts, share)?.word;
    const word = wordAt('variance');
    if (word !== wordAt(word === 'unlucky' ? 'narrow' : 'wide')) return { word: null, note: '' };
    if (word !== 'lucky' && word !== 'unlucky') return { word: null, note: '' };
    const basis = spreads.some((one) => one.told === false)
        ? 'no forecast of how far results spread was saved to compare with, so only a count this far out is colored'
        : 'read against the spread its forecasts stored';
    return { word, note: ` Far ${word === 'lucky' ? 'fewer' : 'more'} than expected: ${basis}.` };
}

/**
 * Time spent enhancing, unless the attempts cannot have taken it: a session left open counts the time between attempts
 * far apart, and until it was closed. Told by the attempts it holds, so a run most of which went unrecorded (page
 * closed, before missed attempts were counted) has no time either.
 * @param {Object} session
 * @returns {{duration: number|null, durationNote: string}} Seconds, or null and why
 */
function enhancingTime(session) {
    const duration = getSessionDuration(session);
    const secondsOf = (predictions) =>
        predictions?.perActionTime > 0 ? predictions.perActionTime : BASE_ATTEMPT_SECONDS;
    const missed = getGapAttempts(session);
    let left = (session.totalAttempts || 0) + missed;
    let seconds = 0;
    for (const leg of session.legPredictions || []) {
        const attempts = Math.min(left, leg?.attempts || 0);
        seconds += attempts * secondsOf(leg?.predictions);
        left -= attempts;
    }
    seconds += left * secondsOf(session.predictions);
    if (duration <= seconds * TIME_FACTOR + TIME_SLACK_SECONDS) return { duration, durationNote: '' };
    return {
        duration: null,
        durationNote:
            `This run was open for ${timeReadable(duration)}, but its ${counted((session.totalAttempts || 0) + missed, 'attempt')} ` +
            `would take about ${timeReadable(seconds)}, so most of that was not spent enhancing.`,
    };
}

/**
 * What a run's piece is worth against what it cost, as the tracker's "Worth it" line has it, for a piece at any level.
 * @param {Object} run - From {@link buildRun}
 * @param {(hrid: string, level: number) => ({price: number|null, estimated?: boolean}|null)} getPrices
 * @returns {Object} {@link valueVsCost}'s parts with `net` (null when it cannot be said), and `leftOut`: why it is in
 *   no sum, a key of {@link PROFIT_LEFT_OUT}, or null. With attempts missed `net` is at most what it says
 */
export function readProfit(run, getPrices) {
    const worth = valueVsCost(run.session, getPrices, undefined, { level: run.level || 0, anyLevel: true });
    if (!worth) return { net: null, leftOut: 'unpriced' };
    if (worth.net === null) return { ...worth, leftOut: 'noPrice' };
    return { ...worth, leftOut: worth.gapAttempts > 0 ? 'gap' : null };
}

/**
 * Profit over a set of runs. A run picked up where another stopped starts from the piece that one ended with, so the
 * two add up to the whole climb.
 * @param {Array<Object>} runs
 * @param {(run: Object) => Object} read - A run's {@link readProfit}
 * @returns {{net: number|null, runs: number, counted: number, leftOut: Object<string, number>, value: number,
 *   given: number, spent: number}} `value` and `given` after tax; the parts are of the counted runs, like `net`
 */
export function sumProfit(runs, read) {
    const sum = { net: null, runs: runs.length, counted: 0, leftOut: {}, value: 0, given: 0, spent: 0 };
    for (const run of runs) {
        const profit = read(run);
        if (profit.leftOut) {
            sum.leftOut[profit.leftOut] = (sum.leftOut[profit.leftOut] || 0) + 1;
            continue;
        }
        sum.counted += 1;
        sum.net = (sum.net ?? 0) + profit.net;
        sum.value += profit.netN || 0;
        sum.given += profit.net0 || 0;
        sum.spent += profit.spent;
    }
    return sum;
}

/**
 * A count with its noun, singular for one.
 * @param {number} value
 * @param {string} noun
 * @returns {string} `1 attempt`, `13,197 attempts`
 */
export function counted(value, noun) {
    const whole = Math.round(value);
    return `${whole.toLocaleString('en-US')} ${noun}${whole === 1 ? '' : 's'}`;
}

/** @returns {string} `4 attempts where 3 were expected` */
export function attemptsAgainst(attempts, expected) {
    const whole = Math.round(expected);
    return `${counted(attempts, 'attempt')} where ${whole.toLocaleString('en-US')} ${whole === 1 ? 'was' : 'were'} expected`;
}

/** `0.82x`, with more places for a tiny figure */
export function formatFactor(factor) {
    return `${factor.toFixed(factor < 0.01 ? 3 : 2)}x`;
}

/**
 * One run as the window shows it.
 * @param {Object} session - A stored session; not changed
 * @returns {Object}
 */
export function buildRun(session) {
    const attempts = session.totalAttempts || 0;
    const blocker = finishedRunBlocker(session);
    const forecast = forecastOf(session);
    const ended = blocker === 'running' ? 'running' : blocker === 'stopped' ? 'stopped' : 'reached';

    let leftOut = blocker;
    if (!leftOut && forecast.typedStats) leftOut = 'typedStats';
    if (!leftOut && forecast.expected === null) leftOut = 'noForecast';
    const counted = leftOut === null;

    const factor = forecast.expected ? attempts / forecast.expected : null;
    const rough = counted && !forecast.spread ? roughSpread(session, forecast.expected) : null;
    const ratio = (why) => {
        const { word, note } = readRatio([rough], attempts);
        return {
            text: formatFactor(factor),
            word,
            title: `${attemptsAgainst(attempts, forecast.expected)}. ${why}${note}`,
        };
    };
    const nothing = (note) => ({ text: '—', word: null, title: note });
    let luck;
    if (blocker === 'running') {
        luck = { text: 'running', word: null, title: 'Still running: no luck reading until it ends.' };
    } else if (blocker === 'stopped') {
        luck = nothing('Stopped before the target, so its luck cannot be judged.');
    } else if (blocker === 'noAttempts') {
        luck = nothing('No attempt was scored.');
    } else if (blocker === 'gap') {
        luck = nothing('Attempts were missed while the page was closed, so the count is short.');
    } else if (blocker === 'mirror') {
        luck = nothing("Philosopher's Mirrors were used, which the forecast does not cover.");
    } else if (factor === null || attempts <= 0) {
        luck = nothing(forecast.why || 'No attempt was scored.');
    } else if (forecast.typedStats) {
        luck = nothing('The forecast used typed-in stats, so its luck cannot be judged.');
    } else {
        const reading = forecast.spread && percentileLuck(forecast.spread, attempts);
        luck = reading
            ? {
                  text: reading.sentence,
                  word: reading.word,
                  title: `${attemptsAgainst(attempts, forecast.expected)} (${formatFactor(factor)}).`,
              }
            : ratio(forecast.why);
    }

    // The tracker's own cost comparison, only for runs that count
    let cost = null;
    if (counted) {
        cost = hasPredictionLegs(session)
            ? costVsExpected(session, null, mergedExpectation(session).expected)
            : costVsExpected(session, getCurrentLegCounters(session));
    }

    return {
        id: session.id,
        inputItemHrid: session.itemHrid,
        itemName: session.itemName,
        startTime: session.startTime || 0,
        lastTime: lastActivityTime(session),
        startLevel: session.startLevel || 0,
        targetLevel: session.targetLevel,
        level: standingLevel(session),
        best: Math.max(furthestLevel(session), standingLevel(session) || 0, session.startLevel || 0),
        ended,
        ...enhancingTime(session),
        xp: session.totalXP || 0,
        totalAttempts: attempts,
        gap: getGapAttempts(session),
        protections: getProtectionUsage(session).count,
        mirrors: getMirrorUsage(session).count,
        cost: session.totalCost || 0,
        unpriced: hasUnpricedInput(session),
        expected: forecast.expected,
        spread: counted ? forecast.spread : null,
        rough,
        saved: savedSalePrices(session),
        expectedCost: cost?.expectedCost ?? null,
        comparedCost: cost?.actualCost ?? null,
        counted,
        leftOut,
        luck,
        session,
    };
}

/**
 * Sums over a set of runs. Attempts and expectation come from the same runs: the counted ones.
 * @param {Array<Object>} runs - From {@link buildRun}
 * @returns {Object} `luck` is a percentile only when every counted run stored its spread, else the ratio
 */
export function summarizeRuns(runs) {
    const counted = runs.filter((run) => run.counted);
    const leftOut = {};
    for (const run of runs) if (run.leftOut) leftOut[run.leftOut] = (leftOut[run.leftOut] || 0) + 1;
    const sum = (list, read) => list.reduce((total, item) => total + read(item), 0);
    const attempts = sum(counted, (run) => run.totalAttempts);
    const expected = sum(counted, (run) => run.expected);
    const priced = counted.filter((run) => run.expectedCost !== null);

    let luck = { text: '—', word: null, title: 'No finished run with a forecast yet.' };
    if (counted.length > 0 && expected > 0) {
        const factor = attempts / expected;
        const spreads = counted.map((run) => run.spread || run.rough);
        const spread = {
            mean: sum(spreads, (one) => one.mean),
            variance: sum(spreads, (one) => one.variance),
            min: sum(spreads, (one) => one.min),
        };
        const reading = counted.every((run) => run.spread) ? percentileLuck(spread, attempts) : null;
        const figures = `${attemptsAgainst(attempts, expected)} (${formatFactor(factor)}).`;
        const ratio = readRatio(spreads, attempts);
        luck = reading
            ? { text: reading.word, word: reading.word, title: `${reading.sentence}. ${figures}` }
            : {
                  text: formatFactor(factor),
                  word: ratio.word,
                  title: `${figures} Some runs have no single spread of outcomes, so only the ratio is shown.${ratio.note}`,
              };
    }

    return {
        runs: runs.length,
        running: runs.filter((run) => run.ended === 'running').length,
        counted: counted.length,
        attempts,
        expected,
        leftOut,
        luck,
        cost: sum(runs, (run) => run.cost),
        xp: sum(runs, (run) => run.xp),
        gap: sum(runs, (run) => run.gap),
        unpriced: runs.some((run) => run.unpriced),
        pricedRuns: priced.length,
        expectedCost: sum(priced, (run) => run.expectedCost),
        comparedCost: sum(priced, (run) => run.comparedCost),
    };
}

/**
 * Which runs counted and why the others did not, for a hover.
 * @param {Object} summary - From {@link summarizeRuns}
 * @returns {string}
 */
export function describeCounted(summary) {
    const lines = [`${summary.counted} of ${summary.runs} runs count.`];
    for (const [reason, count] of Object.entries(summary.leftOut)) {
        lines.push(`Left out: ${count} ${LEFT_OUT_REASONS[reason]}.`);
    }
    if (summary.leftOut.stopped) lines.push('A run given up while unlucky does not show in the figure.');
    return lines.join('\n');
}

/**
 * Chains of one item's runs that look like one run split by other actions: each pair is what auto-resume
 * would have continued, and the tracker's merge accepts.
 * @param {Array<Object>} sessions - One item's sessions
 * @param {Object} [options] - For {@link canResumeSession}
 * @returns {Array<string[]>} Session ids per chain of two or more, latest chain first
 */
export function findSplitRuns(sessions, options) {
    const ordered = [...sessions].sort((a, b) => lastActivityTime(a) - lastActivityTime(b));
    const follows = (older, newer) =>
        canResumeSession(
            older,
            {
                itemHrid: newer.itemHrid,
                startLevel: newer.startLevel,
                targetLevel: newer.targetLevel,
                protectFrom: newer.protectFrom || 0,
                protectionItemHrid: newer.lastAttempt?.protectionItemHrid ?? newer.protectionItemHrid,
            },
            options
        ) && planSessionMerge([older, newer]).ok;

    const chains = [];
    let chain = [];
    for (const session of ordered) {
        if (chain.length > 0 && !follows(chain[chain.length - 1], session)) {
            chains.push(chain);
            chain = [];
        }
        chain.push(session);
    }
    chains.push(chain);
    return chains
        .filter((entry) => entry.length > 1)
        .map((entry) => entry.map((session) => session.id))
        .reverse();
}

/**
 * One line per item, its runs newest first.
 * @param {Array<Object>} runs - From {@link buildRun}
 * @param {Object} [options] - For {@link findSplitRuns}
 * @returns {Array<Object>}
 */
export function groupRunsByItem(runs, options) {
    const groups = new Map();
    for (const run of runs) {
        const group = groups.get(run.inputItemHrid);
        if (group) group.push(run);
        else groups.set(run.inputItemHrid, [run]);
    }
    return Array.from(groups, ([hrid, list]) => ({
        inputItemHrid: hrid,
        runs: [...list].sort((a, b) => b.startTime - a.startTime),
        attempts: list.reduce((total, run) => total + run.totalAttempts, 0),
        best: Math.max(...list.map((run) => run.best)),
        lastTime: Math.max(...list.map((run) => run.lastTime)),
        summary: summarizeRuns(list),
        // Only sessions with every merge field: a stored record from before attempts were timed stays out
        splits: findSplitRuns(
            list.map((run) => run.session).filter((session) => session.state !== SessionState.ARCHIVED),
            options
        ),
    }));
}
