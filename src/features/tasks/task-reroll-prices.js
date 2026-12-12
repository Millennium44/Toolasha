/**
 * What a task reroll costs, in coins.
 *
 * The game charges `10000 * 2 ** Math.min(coinRerollCount, 5)` (its own client code): 10K, 20K, 40K,
 * 80K, 160K, 320K, then 320K for every reroll after. This is the one place the ladder lives, so the
 * badge, history, cap shield, auto-reroll rating and walk cannot disagree about it.
 * Cowbells run 1 * 2 ** min(count, 5) and are priced by their own callers.
 */

/** The first coin reroll */
export const COIN_REROLL_BASE = 10000;

/** Doublings stop after this many rerolls */
export const COIN_REROLL_MAX_DOUBLINGS = 5;

/**
 * The coin price of the next reroll on a task that has already paid for `count` of them.
 * @param {number} count - Coin rerolls already spent on the task
 * @returns {number}
 */
export function coinRerollPrice(count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    return COIN_REROLL_BASE * Math.pow(2, Math.min(n, COIN_REROLL_MAX_DOUBLINGS));
}

/**
 * Total coins spent on a task's first `count` coin rerolls: the sum of the ladder, not count times a price.
 * @param {number} count - Coin rerolls done
 * @returns {number}
 */
export function coinRerollSpent(count) {
    const n = Math.max(0, Math.floor(Number(count) || 0));
    let total = 0;
    for (let i = 0; i < n; i++) total += coinRerollPrice(i);
    return total;
}
