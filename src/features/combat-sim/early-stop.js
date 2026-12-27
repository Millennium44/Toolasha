/**
 * Stopping clear losers early (Combat Sim Upgrade analysis, `combatSim_stopClearLosers`).
 *
 * A candidate is first simulated for a short stretch against a baseline of the same length and seed, and stops there
 * when even its best case is no gain on any axis. The unacceptable outcome is stopping a candidate that could be a
 * gain; running a loser for the full hours only costs time. So everything that cannot be read answers "run it".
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
    if (!row || !canStopEarly(row.candidate) || !Number.isFinite(row.cost)) return false;
    // A cost that is unpriced or estimated, or a drop with no price, can hide a gain
    if (row.costUnpriced?.length || row.costEstimated?.length) return false;
    if (hasUncertainProfit(base?.metrics) || hasUncertainProfit(row.metrics)) return false;
    for (const key of READ_METRICS) {
        if (!Number.isFinite(row.metrics?.[key]) || !Number.isFinite(base?.metrics?.[key])) return false;
    }

    const measured = (key) => row.noise?.pairedBy?.[key] === true && Number.isFinite(row.noise?.[key]);
    for (const key of ['dps', 'xp', 'encounters']) {
        if (!measured(key) || !Number.isFinite(row.deltas?.[key])) return false;
    }
    if (!measured('profit')) return false;

    const best = (key) => row.deltas[key] + EARLY_STOP_SIGMAS * row.noise[key];
    if (!(best('dps') < 0) || !(best('xp') < 0) || !(best('encounters') <= 0)) return false;

    // Profit's error is a share of the gold moving through the fight, not of the net profit
    const gold = row.metrics.profitPerHour - base.metrics.profitPerHour;
    if (!(gold + EARLY_STOP_SIGMAS * (row.noise.profit / 100) * goldScale(base.metrics) < 0)) return false;

    // Only a build that does not die is judged: with deaths to reduce, a quick run is not trusted to rule one out
    if (!fullBaseline || Number(fullBaseline.deaths?.[playerHrid]) > 0) return false;
    // Fewer deaths than the quick baseline is a gain the row would show, whatever the full baseline saw
    return !(row.deltas?.deaths < 0);
}

/**
 * The results header's line for the rows ruled out early, empty when none were.
 * @param {Array<Object>} rows - Result rows
 * @returns {string}
 */
export function stoppedEarlySummaryText(rows) {
    const stopped = (rows || []).filter((row) => row?.stoppedEarly);
    if (!stopped.length) return '';
    const hours = formatShortHours(stopped[0].stoppedEarly.hours);
    return stopped.length === 1
        ? `1 option was ruled out after a ${hours} h quick run; its figures are that run's.`
        : `${stopped.length} options were ruled out after a ${hours} h quick run; their figures are that run's.`;
}

/**
 * Hours as the marks write them: at most two decimals.
 * @param {number} hours
 * @returns {string}
 */
export function formatShortHours(hours) {
    return String(Math.round((Number(hours) || 0) * 100) / 100);
}
