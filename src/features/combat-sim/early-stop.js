/**
 * Stopping options early (Combat Sim Upgrade analysis, `combatSim_stopClearLosers`).
 *
 * A candidate is first simulated for a short stretch against a baseline of the same length and seed, and stops there
 * when even its best case is no gain on any axis ({@link isClearLoser}). The unacceptable outcome is stopping a
 * candidate that could be a gain, or one the full run would put near the top; running one for the full hours only
 * costs time. So everything that cannot be read answers "run it".
 *
 * A search of {@link STAGED_MIN_FIGHTS} or more different fights runs in stages: every candidate gets the first short
 * stretch, then each stage adds another on a seed of its own, and a candidate's figure is all its stretches together,
 * so no hour is simulated twice. Between stages it may also stop once its place is settled out of the top of every
 * ranking ({@link isOutOfPlaces}). One that could still reach the top always runs the full hours.
 *
 * @module early-stop
 */

import { profitScale } from './trigger-tuning.js';

/** The short run is the run's hours over this */
export const EARLY_STOP_HOURS_DIVISOR = 16;
/** ...and never shorter than this many hours */
export const EARLY_STOP_MIN_HOURS = 6;
/** Runs shorter than this many hours are not split into a short run and a full one */
export const EARLY_STOP_FROM_HOURS = 48;
/** Standard errors a candidate's best case is taken at */
export const EARLY_STOP_SIGMAS = 3;

/** Different fights a search needs before it runs in stages: with fewer, the stages' own baseline costs more than they save */
export const STAGED_MIN_FIGHTS = 15;
/** Where the stages end, as shares of the run's hours; the first ends at the short run's hours */
const STAGE_ENDS = [1 / 4, 1 / 2, 1];
/** Different fights that must be ahead of a candidate on a ranking for it to be out of the top there */
export const OUT_OF_PLACES = 5;
/** Standard errors of the difference each of those must be ahead by */
export const OUT_OF_PLACES_SIGMAS = 2.5;
/** Standard errors a gain must clear zero by before its candidate may stop: its verdict is then settled too */
const SETTLED_GAIN_SIGMAS = 1.96;

/** Metrics that must have been read, finite, on both sides */
const READ_METRICS = [
    'dps',
    'xpPerHour',
    'profitPerHour',
    'revenuePerHour',
    'costPerHour',
    'encountersPerHour',
    'deathsPerHour',
];

/**
 * The short run's hours for a fixed-hours run, or null when the run is not split.
 * @param {Object} run
 * @param {boolean} run.enabled - The setting, as read for this run
 * @param {number} run.hours - The run's hours
 * @param {*} run.precision - A precision target; its runs do not have fixed hours
 * @param {boolean} run.paired - Whether the runs share a seed
 * @returns {number|null}
 */
export function earlyStopShortHours({ enabled, hours, precision, paired }) {
    if (!enabled || precision || !paired || !(hours >= EARLY_STOP_FROM_HOURS)) return null;
    return Math.max(EARLY_STOP_MIN_HOURS, hours / EARLY_STOP_HOURS_DIVISOR);
}

/**
 * Whether a candidate may be stopped at all, before anything is simulated. A combat level's time-to-level sims need
 * the full run, and one with no known price is never judged.
 * @param {Object} candidate - A costed candidate
 * @returns {boolean}
 */
export function canStopEarly(candidate) {
    return candidate?.type !== 'combat_level' && Number.isFinite(candidate?.cost);
}

/**
 * Whether a run's profit leaves something out or rests on an estimate: a drop, consumable or key nothing priced, or a
 * running cost priced on an estimate. A drop with no price counts as zero, so finding more of it never shows as a gain.
 * @param {Object|null|undefined} metrics - `computeMetrics` of the run
 * @returns {boolean}
 */
export function hasUncertainProfit(metrics) {
    return Boolean(metrics?.unpriced?.length || metrics?.unpricedCost?.length || metrics?.estimatedCost?.length);
}

/**
 * The hours each stage adds, in order; they sum to the run's hours.
 * @param {number} hours - The run's hours
 * @param {number} shortHours - From {@link earlyStopShortHours}
 * @returns {Array<number>}
 */
export function stageHours(hours, shortHours) {
    const ends = [shortHours, ...STAGE_ENDS.map((share) => share * hours)];
    return ends.map((end, i) => end - (i ? ends[i - 1] : 0));
}

/** A list of metrics records as one, each weighted by its hours: rates averaged, name lists joined */
function poolMetrics(records, weights) {
    const pooled = {};
    for (const key of new Set(records.flatMap((record) => Object.keys(record)))) {
        const values = records.map((record) => record[key]);
        const sample = values.find((value) => value != null);
        if (Array.isArray(sample)) {
            pooled[key] = [...new Set(values.flatMap((value) => value || []))];
        } else if (sample && typeof sample === 'object') {
            pooled[key] = poolMetrics(
                values.map((value) => value || {}),
                weights
            );
        } else {
            // A rate one stretch did not see at all is 0 there
            pooled[key] = values.reduce((sum, value, i) => sum + weights[i] * (value ?? 0), 0);
        }
    }
    return pooled;
}

/** The gold moving through a run per hour, which profit's error is a share of */
const goldScale = (metrics) =>
    profitScale({ profit: metrics.profitPerHour, revenue: metrics.revenuePerHour, cost: metrics.costPerHour });

/**
 * A candidate's stretches as one measurement. Each stretch was paired with a baseline of its own hours and seed, so
 * the stretches are independent and their errors add in quadrature, by hours. A metric counts as measured from the
 * time chunks only when every stretch measured it.
 * @param {Array<{hours: number, metrics: Object, base: Object, noise: Object, deaths: {baseline: number, upgraded: number}}>} parts
 * @returns {{hours: number, metrics: Object, base: Object, noise: Object, deaths: Object}}
 */
export function poolStretches(parts) {
    if (parts.length === 1) return parts[0];
    const hours = parts.reduce((sum, part) => sum + part.hours, 0);
    const weights = parts.map((part) => part.hours / hours);
    const pairedBy = {};
    const noise = { pairedBy };
    for (const key of ['dps', 'xp', 'profit', 'encounters', 'deaths']) {
        noise[key] = Math.hypot(...parts.map((part, i) => weights[i] * part.noise[key]));
        pairedBy[key] = parts.every((part) => part.noise.pairedBy?.[key] === true);
    }
    const deaths = {
        baseline: parts.reduce((sum, part) => sum + (Number(part.deaths.baseline) || 0), 0),
        upgraded: parts.reduce((sum, part) => sum + (Number(part.deaths.upgraded) || 0), 0),
    };
    // Rare deaths are judged on the counts, so their error is the counts' own, as for a single run
    if (!pairedBy.deaths && deaths.baseline + deaths.upgraded > 0) {
        noise.deaths = (Math.sqrt(deaths.baseline + deaths.upgraded) / (deaths.baseline || deaths.upgraded)) * 100;
    }
    const base = poolMetrics(
        parts.map((part) => part.base),
        weights
    );
    // Profit's error is a share of the gold in its own stretch: added up as gold
    noise.profit =
        Math.hypot(...parts.map((part, i) => weights[i] * part.noise.profit * goldScale(part.base))) / goldScale(base);
    return {
        hours,
        metrics: poolMetrics(
            parts.map((part) => part.metrics),
            weights
        ),
        base,
        noise,
        deaths,
    };
}

/** Rates a run's gain on is a share of, so another baseline moves the figure and not the share */
const SHARED_RATES = { dps: 'dps', xp: 'xpPerHour', encounters: 'encountersPerHour' };

/**
 * A measurement read against another baseline than the one it was paired with: the figures the paired runs differ by,
 * on `table`. Every reader then takes `metrics` against that one baseline, and rows paired with different baselines
 * (a stopped row's few hours, a finished one's all, a re-simmed one's more) compare on one scale.
 *
 * DPS, EXP and encounters keep the percentage they were measured at, error included. Profit keeps its gold per hour,
 * since its baseline can be anything down to a loss, and its error the gold it stands for. Deaths keep their
 * difference; counts never go below 0.
 * @param {Object} measured - From {@link poolStretches} or a single run
 * @param {Object} table - The baseline metrics to read it against
 * @returns {Object} A measurement whose `base` is `table`, and `paired` the baseline it was measured against
 */
export function onBaseline(measured, table) {
    const { metrics, base, noise } = measured;
    if (base === table) return measured;
    const moved = { ...metrics };
    const error = { ...noise };
    const shifted = (name) => {
        const value = table[name] + (metrics[name] - base[name]);
        return Number.isFinite(value) ? value : metrics[name];
    };
    for (const name of Object.values(SHARED_RATES)) {
        moved[name] =
            base[name] > 0 && table[name] > 0 ? table[name] * (metrics[name] / base[name]) : Math.max(0, shifted(name));
    }
    for (const name of ['profitPerHour', 'revenuePerHour', 'costPerHour']) moved[name] = shifted(name);
    error.profit = (noise.profit * goldScale(base)) / goldScale(table);
    moved.deathsPerHour = Math.max(0, shifted('deathsPerHour'));
    if (base.deathsPerHour > 0 && table.deathsPerHour > 0) {
        error.deaths = (noise.deaths * base.deathsPerHour) / table.deathsPerHour;
    }
    return { ...measured, metrics: moved, base: table, noise: error, paired: base };
}

/**
 * A row's gain and its error on each ranked metric, for {@link isOutOfPlaces}: percent for DPS, EXP and encounters,
 * gold per hour for profit.
 * @param {Object} row - Result row
 * @param {Object} base - Metrics of the baseline `row` is read against: the table's, so that what is judged here is
 *   what the table sorts by
 * @param {*} fight - Which fight it is: rows of one fight share their luck and count once
 * @returns {{fight: *, cost: number, gains: Object}|null} Null for a row the rankings leave out
 */
export function rankReading(row, base, fight) {
    if (!row || row.candidate?.type === 'combat_level' || row.candidate?.abilityOrder) return null;
    if (!Number.isFinite(row.cost)) return null;
    const read = (key) => ({ gain: Number(row.deltas?.[key]), error: Number(row.noise?.[key]) });
    const gains = { dps: read('dps'), xp: read('xp'), encounters: read('encounters') };
    // A profit gain with an unpriced cost in it is not ranked
    if (!row.costUnpriced?.length) {
        gains.profit = {
            gain: row.metrics.profitPerHour - base.profitPerHour,
            error: (Number(row.noise?.profit) / 100) * goldScale(base),
        };
    }
    return { fight, cost: row.cost, gains };
}

/**
 * Whether a candidate is settled out of the top {@link OUT_OF_PLACES} of every ranking a player can sort by: the raw
 * gain and the gain for its cost, on DPS, EXP, profit and encounters. On each, either it is no gain even at its best,
 * or it is a gain beyond its error and that many other fights are ahead of it by {@link OUT_OF_PLACES_SIGMAS} errors of
 * the difference. The errors are taken as independent; on a shared seed the real error of a difference is smaller.
 * @param {Object} mine - {@link rankReading} of the candidate
 * @param {Array<Object|null>} readings - Of every row measured so far
 * @returns {boolean}
 */
export function isOutOfPlaces(mine, readings) {
    if (!mine) return false;
    for (const [key, { gain, error }] of Object.entries(mine.gains)) {
        if (!Number.isFinite(gain) || !Number.isFinite(error)) return false;
        const best = gain + OUT_OF_PLACES_SIGMAS * error;
        if (best < 0 || (best === 0 && error === 0)) continue;
        // A free gain is ahead of every purchase
        if (mine.cost <= 0 || !(gain > SETTLED_GAIN_SIGMAS * error)) return false;
        for (const forCost of [false, true]) {
            const ahead = new Set();
            for (const other of readings) {
                const theirs = other?.gains[key];
                if (!theirs || other.fight === mine.fight || !(theirs.gain > 0) || !Number.isFinite(theirs.error))
                    continue;
                if (forCost && other.cost <= 0) {
                    if (theirs.gain > OUT_OF_PLACES_SIGMAS * theirs.error) ahead.add(other.fight);
                    continue;
                }
                const [a, b] = forCost ? [other.cost, mine.cost] : [1, 1];
                const gap = theirs.gain / a - gain / b;
                if (gap > OUT_OF_PLACES_SIGMAS * Math.hypot(theirs.error / a, error / b)) ahead.add(other.fight);
                if (ahead.size >= OUT_OF_PLACES) break;
            }
            if (ahead.size < OUT_OF_PLACES) return false;
        }
    }
    return true;
}

/**
 * Whether a run so far may be judged at all, whatever the verdict: every figure and error read and measured from the
 * time chunks, no price missing or estimated, a build that does not die, and no fewer deaths than its baseline.
 * @param {Object} input - As {@link isClearLoser} takes it
 * @returns {boolean}
 */
export function canJudge({ row, base, fullBaseline, playerHrid }) {
    if (!row || !canStopEarly(row.candidate) || !Number.isFinite(row.cost)) return false;
    // A cost that is unpriced or estimated, or a drop with no price, can hide a gain
    if (row.costUnpriced?.length || row.costEstimated?.length) return false;
    if (hasUncertainProfit(base?.metrics) || hasUncertainProfit(row.metrics)) return false;
    for (const key of READ_METRICS) {
        if (!Number.isFinite(row.metrics?.[key]) || !Number.isFinite(base?.metrics?.[key])) return false;
    }
    for (const key of ['dps', 'xp', 'profit', 'encounters']) {
        if (row.noise?.pairedBy?.[key] !== true || !Number.isFinite(row.noise?.[key])) return false;
        if (key !== 'profit' && !Number.isFinite(row.deltas?.[key])) return false;
    }
    // Only a build that does not die is judged: with deaths to reduce, a quick run is not trusted to rule one out
    if (!fullBaseline || Number(fullBaseline.deaths?.[playerHrid]) > 0) return false;
    // Fewer deaths than the quick baseline is a gain the row would show, whatever the full baseline saw
    return !(row.deltas?.deaths < 0);
}

/**
 * Whether a short run shows a candidate cannot be a gain on any axis.
 *
 * DPS, EXP and profit must each be a loss even at {@link EARLY_STOP_SIGMAS} errors in the candidate's favor, so a
 * candidate that has changed nothing on one of them is not stopped. Encounters must be no gain. Every error used has
 * to be measured from the runs' time chunks, not the assumed fallback. Deaths: nothing is judged unless the
 * full-length baseline has none, and a candidate with fewer than the quick baseline is kept.
 *
 * @param {Object} input
 * @param {Object} input.row - The candidate's row, measured against the short baseline
 * @param {Object} input.base - `{metrics, result}` of the short baseline
 * @param {Object} input.fullBaseline - The full-length baseline SimResult
 * @param {string} input.playerHrid - The analyzed player
 * @returns {boolean}
 */
export function isClearLoser({ row, base, fullBaseline, playerHrid }) {
    if (!canJudge({ row, base, fullBaseline, playerHrid })) return false;
    const best = (key) => row.deltas[key] + EARLY_STOP_SIGMAS * row.noise[key];
    if (!(best('dps') < 0) || !(best('xp') < 0) || !(best('encounters') <= 0)) return false;
    // Profit's error is a share of the gold moving through the fight, not of the net profit
    const gold = row.metrics.profitPerHour - base.metrics.profitPerHour;
    return gold + EARLY_STOP_SIGMAS * (row.noise.profit / 100) * goldScale(base.metrics) < 0;
}

/** A row's `stoppedEarly.reason`; none for a clear loser, as rows saved before the others existed carry none */
export const STOPPED_OUT_OF_PLACES = 'places';
export const STOPPED_BY_PLAYER = 'stop';

/**
 * The results header's line for the rows ruled out early, empty when none were.
 * @param {Array<Object>} rows - Result rows
 * @returns {string}
 */
export function stoppedEarlySummaryText(rows) {
    const stopped = (rows || []).filter((row) => row?.stoppedEarly);
    const say = (list, what) => {
        if (!list.length) return null;
        const hours = [...new Set(list.map((row) => row.stoppedEarly.hours))]
            .sort((a, b) => a - b)
            .map(formatShortHours);
        const span = hours.length > 1 ? `${hours[0]} to ${hours[hours.length - 1]}` : hours[0];
        return `${list.length} option${list.length === 1 ? ' was' : 's were'} ${what(span)}`;
    };
    const by = (reason) => stopped.filter((row) => row.stoppedEarly.reason === reason);
    const parts = [
        say(by(undefined), (h) => `ruled out after a ${h} h quick run`),
        say(by(STOPPED_OUT_OF_PLACES), (h) => `stopped at ${h} h, settled out of the top ${OUT_OF_PLACES}`),
        say(by(STOPPED_BY_PLAYER), (h) => `cut short by Stop at ${h} h`),
    ].filter(Boolean);
    if (!parts.length) return '';
    return `${parts.join('; ')}; ${stopped.length === 1 ? 'its' : 'their'} figures are that run's.`;
}

/**
 * Hours as the marks write them: at most two decimals.
 * @param {number} hours
 * @returns {string}
 */
export function formatShortHours(hours) {
    return String(Math.round((Number(hours) || 0) * 100) / 100);
}
