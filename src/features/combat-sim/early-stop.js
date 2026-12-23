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
    const scale = profitScale({
        profit: base.metrics.profitPerHour,
        revenue: base.metrics.revenuePerHour,
        cost: base.metrics.costPerHour,
    });
    const gold = row.metrics.profitPerHour - base.metrics.profitPerHour;
    if (!(gold + EARLY_STOP_SIGMAS * (row.noise.profit / 100) * scale < 0)) return false;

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
