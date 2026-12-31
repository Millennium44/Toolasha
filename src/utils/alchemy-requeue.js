/**
 * What alchemy rows are expected to hand back, and which items are worth queueing again for it (the alchemy queue
 * walk's "Queue again what comes back"). Pure: the caller supplies stacks, rows and rates, the rates being the
 * profit calculator's own success chance and bulk count. Stacks are expected values, so fractions are kept.
 */

import { netInputPerAttempt } from './transmute-self-return.js';

/**
 * The smallest expected stack worth another row. An extra row costs a queue slot and a press, and an expected figure
 * below this is as likely as not to be a copy or two, or nothing.
 */
export const REQUEUE_MIN_EXPECTED = 5;

/**
 * Mean copies per success of a drop table entry.
 * @param {Object} drop
 * @returns {number}
 */
export function meanCount(drop) {
    const min = Number(drop?.minCount);
    const max = Number(drop?.maxCount);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) return (min + max) / 2;
    const count = Number(drop?.count);
    return Number.isFinite(count) && count > 0 ? count : 1;
}

/**
 * The items one success of an action hands back, on average. Coinify returns coins only. Essence and rare finds are
 * left out.
 * @param {'coinify'|'decompose'|'transmute'} action
 * @param {Object} details - The input item's game details
 * @param {number} bulk - Copies one attempt uses
 * @returns {Array<{hrid: string, perSuccess: number}>}
 */
export function alchemyReturns(action, details, bulk) {
    const alchemy = details?.alchemyDetail;
    if (action === 'transmute') {
        return (alchemy?.transmuteDropTable || []).map((drop) => ({
            hrid: drop.itemHrid,
            perSuccess: (Number(drop.dropRate) || 0) * meanCount(drop) * bulk,
        }));
    }
    if (action === 'decompose') {
        return (alchemy?.decomposeItems || []).map((output) => ({
            hrid: output.itemHrid,
            perSuccess: (Number(output.count) || 0) * bulk,
        }));
    }
    return [];
}

/**
 * Run one queue row on the expected stacks. A row with no limit runs until its stack is gone, self-returns included.
 * With no rate the input counts as used up and nothing as returned.
 * @param {Map<string, number>} stock - Changed in place
 * @param {{input: string, rate: {successRate: number, bulk: number, returns: Array}|null, limit?: number}} row
 */
export function playRow(stock, { input, rate, limit }) {
    const held = stock.get(input) || 0;
    if (!rate) {
        stock.set(input, 0);
        return;
    }
    if (!(held >= rate.bulk)) return;
    const self = rate.returns.filter((out) => out.hrid === input).reduce((sum, out) => sum + out.perSuccess, 0);
    const { perAttempt } = netInputPerAttempt(rate.bulk, rate.successRate, self);
    const all = held / perAttempt;
    const attempts = limit >= 0 ? Math.min(limit, all) : all;
    stock.set(input, attempts < all ? held - attempts * perAttempt : 0);
    for (const { hrid, perSuccess } of rate.returns) {
        if (hrid === input) continue;
        stock.set(hrid, (stock.get(hrid) || 0) + attempts * rate.successRate * perSuccess);
    }
}

/**
 * The rows to add after the planned ones: each time the candidate with the biggest expected stack, until every
 * stack is small or the slots are used.
 * @param {Object} input
 * @param {Map<string, number>} input.stock - Expected stacks after the planned rows; changed in place
 * @param {string[]} input.candidates - Items that may take another row (held now), in tie-break order
 * @param {(hrid: string) => Object|null} input.rateOf - As `playRow`'s rate; null: the item gets no row
 * @param {number} input.slots - Rows that still fit
 * @returns {Array<{hrid: string, expected: number}>}
 */
export function planExtraRows({ stock, candidates, rateOf, slots }) {
    const rows = [];
    const unknown = new Set();
    while (rows.length < slots) {
        let best = null;
        for (const hrid of candidates) {
            const expected = stock.get(hrid) || 0;
            if (unknown.has(hrid) || expected < REQUEUE_MIN_EXPECTED || expected <= (best?.expected ?? 0)) continue;
            best = { hrid, expected };
        }
        if (!best) break;
        const rate = rateOf(best.hrid);
        if (!rate || best.expected < rate.bulk) {
            unknown.add(best.hrid);
            continue;
        }
        playRow(stock, { input: best.hrid, rate });
        rows.push(best);
    }
    return rows;
}

/**
 * A count to say after "about": whole below 100, then to ten, then to a hundred.
 * @param {number} count
 * @returns {number}
 */
export function roundAbout(count) {
    const step = count >= 1000 ? 100 : count >= 100 ? 10 : 1;
    return Math.round(count / step) * step;
}
