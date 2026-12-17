/**
 * Retransmuting arithmetic: a transmute whose drop table contains its own input hands copies
 * back, so a stack lasts for more attempts than stack ÷ bulk.
 */

/**
 * Input copies one transmute attempt uses up once its expected self-return is netted off.
 *
 * `bulk` copies go in per attempt; a successful attempt (chance `successRate`) hands back
 * `selfShare` copies of the input on average, so the net draw is `bulk − successRate × selfShare`.
 *
 * @param {number} bulk - Copies consumed per attempt (the item's bulk multiplier)
 * @param {number} successRate - Chance an attempt succeeds, 0..1
 * @param {number} selfShare - Expected copies of the input returned per successful attempt
 * @returns {{perAttempt: number, isEstimated: boolean}} Net copies per attempt, and whether it rests on a
 *   self-return. A return that covers a whole attempt would never run dry, so the bulk count is
 *   then the only honest figure and the result is exact.
 */
export function netInputPerAttempt(bulk, successRate, selfShare) {
    const returned = successRate * selfShare;
    if (!(returned > 0) || !(bulk > 0) || returned >= bulk) return { perAttempt: bulk, isEstimated: false };
    return { perAttempt: bulk - returned, isEstimated: true };
}

/**
 * Attempts a stack pays for when the transmute returns some of its own input: held ÷ (bulk − p × s).
 *
 * @param {number} held - Copies of the input held
 * @param {number} bulk - Copies consumed per attempt
 * @param {number} successRate - Chance an attempt succeeds, 0..1
 * @param {number} selfShare - Expected copies of the input returned per successful attempt
 * @returns {number} Whole attempts (fractional stock is floored)
 */
export function attemptsFromStack(held, bulk, successRate, selfShare) {
    const { perAttempt } = netInputPerAttempt(bulk, successRate, selfShare);
    if (!(held > 0) || !(perAttempt > 0)) return 0;
    return Math.floor(held / perAttempt);
}
