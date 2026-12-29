/**
 * Enhancing History figures
 *
 * Plain records built from the Enhancement Tracker's stored sessions, read only. Every luck figure comes from
 * the predictions stored with the run when it was made, never from today's gear. Fewer attempts is lucky.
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
import { costVsExpected, hasUnpricedInput } from './enhancement-profit.js';
import { attemptTailProbability, formatTailPercent } from './attempt-percentile.js';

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

/** A reading this close to the middle of the spread is neither lucky nor unlucky */
const TYPICAL_LOW = 0.4;
const TYPICAL_HIGH = 0.6;

/**
 * A number of attempts read against a stored spread.
 * @param {{mean: number, variance: number, min: number}} spread
 * @param {number} attempts
 * @returns {{word: 'lucky'|'unlucky'|'typical', sentence: string}|null}
 */
export function percentileLuck(spread, attempts) {
    const prediction = {
        expectedAttemptsExact: spread.mean,
        attemptsVariance: spread.variance,
        minAttempts: spread.min,
    };
    const asMany = attemptTailProbability(prediction, attempts);
    const more = attemptTailProbability(prediction, attempts + 1);
    if (asMany === null || more === null) return null;
    const middle = (asMany + more) / 2;
    if (middle >= TYPICAL_HIGH) {
        return { word: 'lucky', sentence: `Lucky: ${formatTailPercent(more)} of runs take longer` };
    }
    if (middle <= TYPICAL_LOW) {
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
    const ratio = (note) => ({
        text: formatFactor(factor),
        word: null,
        title: `${attemptsAgainst(attempts, forecast.expected)}. ${note}`,
    });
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
        duration: getSessionDuration(session),
        totalAttempts: attempts,
        gap: getGapAttempts(session),
        protections: getProtectionUsage(session).count,
        mirrors: getMirrorUsage(session).count,
        cost: session.totalCost || 0,
        unpriced: hasUnpricedInput(session),
        expected: forecast.expected,
        spread: counted ? forecast.spread : null,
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
        const spread = counted.every((run) => run.spread)
            ? {
                  mean: sum(counted, (run) => run.spread.mean),
                  variance: sum(counted, (run) => run.spread.variance),
                  min: sum(counted, (run) => run.spread.min),
              }
            : null;
        const reading = spread && percentileLuck(spread, attempts);
        const figures = `${attemptsAgainst(attempts, expected)} (${formatFactor(factor)}).`;
        luck = reading
            ? { text: reading.word, word: reading.word, title: `${reading.sentence}. ${figures}` }
            : {
                  text: formatFactor(factor),
                  word: null,
                  title: `${figures} Some runs stored no spread of outcomes, so only the ratio is shown.`,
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
