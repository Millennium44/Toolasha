/**
 * How a stored dungeon run ended.
 *
 * A clear carries no `result` at all — every run stored before failed and
 * canceled attempts could be recorded is a clear, and reads as one without a
 * migration. A recorded failure carries `result: 'fail'` (the party or solo
 * player died) and a voluntary withdrawal `result: 'cancel'`.
 *
 * Pure and import-free so either bundle can use it.
 */

/** A run the party lost: wiped, or a solo player died. */
export const RUN_RESULT_FAIL = 'fail';

/** A run the party walked away from: fled or canceled. Not a failure. */
export const RUN_RESULT_CANCEL = 'cancel';

/**
 * The shortest failed or canceled attempt worth recording. A ready-check that
 * falls through posts "Key counts" and then "Battle ended" a second later;
 * that is a start that never happened, not an attempt that cost time.
 */
export const MIN_RECORDED_ATTEMPT_MS = 10_000;

/**
 * Whether a stored run is a clear: no result (every legacy record) or an
 * explicit 'clear'. Anything else, including a value no version writes, is not.
 * @param {Object} run - Stored run
 * @returns {boolean} True for a clear
 */
export function isClearRun(run) {
    const result = run?.result;
    return result === undefined || result === null || result === 'clear';
}

/**
 * How long a stored run took. A record of no length is not a run anybody timed: an older version saved one when a
 * chat line was in the log twice. It stays in the history, but sets no fastest or average figure.
 * @param {Object} run - Stored run, with `duration` or the older `totalTime`
 * @returns {number|null} Milliseconds above zero, or null when the record has no length
 */
export function runLengthMs(run) {
    const ms = Number(run?.duration || run?.totalTime);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Whether a stored run is a failed attempt.
 * @param {Object} run - Stored run
 * @returns {boolean} True for a fail
 */
export function isFailedRun(run) {
    return run?.result === RUN_RESULT_FAIL;
}

/**
 * Whether a stored run is a canceled attempt.
 * @param {Object} run - Stored run
 * @returns {boolean} True for a cancel
 */
export function isCanceledRun(run) {
    return run?.result === RUN_RESULT_CANCEL;
}

/**
 * Whether a `result` value is one a stored run may carry.
 * @param {*} result - The value
 * @returns {boolean} True for absent, 'clear', 'fail' or 'cancel'
 */
export function isKnownRunResult(result) {
    return (
        result === undefined ||
        result === null ||
        result === 'clear' ||
        result === RUN_RESULT_FAIL ||
        result === RUN_RESULT_CANCEL
    );
}

/**
 * Failure figures over a set of stored runs.
 *
 * The fail rate is fails over clears plus fails: a cancel is a choice, not a
 * failure, and counts on neither side. The time per clear is every attempt's
 * time, cancels included because walking away still cost the time spent,
 * divided by the clears it bought (one with no length is no time and no clear here). The clear-only figures (average, fastest,
 * slowest) are computed elsewhere from clears alone and are never touched by
 * this.
 *
 * @param {Array<Object>} runs - Stored runs, clears and attempts mixed
 * @returns {{clears: number, fails: number, cancels: number, failRate: number|null,
 *   timePerClearMs: number}} `failRate` is null with no clears or fails;
 *   `timePerClearMs` is 0 with no timed clears
 */
export function summarizeAttempts(runs) {
    let clears = 0;
    let fails = 0;
    let cancels = 0;
    let totalMs = 0;
    let timedClears = 0;
    for (const run of runs || []) {
        const ms = runLengthMs(run) ?? 0;
        if (isClearRun(run)) {
            clears++;
            if (ms > 0) timedClears++;
        } else if (isFailedRun(run)) fails++;
        else if (isCanceledRun(run)) cancels++;
        else continue;
        totalMs += ms;
    }
    const outcomes = clears + fails;
    return {
        clears,
        fails,
        cancels,
        failRate: outcomes > 0 ? fails / outcomes : null,
        timePerClearMs: timedClears > 0 ? Math.floor(totalMs / timedClears) : 0,
    };
}

/**
 * The runs of a dungeon that speak for one tier.
 *
 * A run recorded with no tier could be any tier, so it counts only when nothing
 * in the dungeon's history has a tier at all. With tiered runs present, a tier with
 * none of its own gets no runs, rather than ones that may be another tier's: no
 * figure is better than a T2 run judged against T0 clears. With no tier asked for,
 * every run of the dungeon counts.
 *
 * @param {Array<Object>} runs - Stored runs
 * @param {Object} match - Which runs count
 * @param {string} match.dungeonName - The dungeon
 * @param {number|null} [match.tier] - The tier, where known
 * @returns {Array<Object>} Matching runs, in the order they arrived
 */
export function runsForDungeonTier(runs, { dungeonName, tier = null } = {}) {
    const ofDungeon = (runs || []).filter((run) => run && run.dungeonName === dungeonName);
    if (tier === null || tier === undefined) return ofDungeon;
    const tiered = ofDungeon.filter((run) => run.tier !== null && run.tier !== undefined);
    return tiered.length ? tiered.filter((run) => run.tier === tier) : ofDungeon;
}
