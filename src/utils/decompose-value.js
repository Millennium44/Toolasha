/**
 * What an item that is never, or not currently, sold is worth through alchemy: decompose it and sell what comes out.
 *
 * The base success rate with the under-level penalty, and the game's decompose fee; no catalyst or tea (those are
 * bought, and which are used is not knowable for a held item or a chest drop), and no bonus drops.
 */

import dataManager from '../core/data-manager.js';
import { getAlchemyCoinCost } from './alchemy-fees.js';
import { UNDER_LEVEL_PENALTY_NUMERATOR } from './ironcow-valuation.js';

/** Unmodified decompose success rate. */
export const DECOMPOSE_BASE_SUCCESS_RATE = 0.6;

/**
 * Current alchemy level (no tea), 1 when unknown.
 * @returns {number}
 */
export function baseAlchemyLevel() {
    const skills = dataManager.getSkills?.();
    return skills?.find?.((s) => s.skillHrid === '/skills/alchemy')?.level || 1;
}

/**
 * Expected coins from decomposing one of an item, never below 0.
 *
 * @param {Object|null|undefined} itemDetails - Entry from `itemDetailMap`
 * @param {(itemHrid: string) => number|null} netPriceOf - What one output brings after any sale tax
 * @param {number} [level] - Alchemy level; the current character's when omitted
 * @returns {{value: number, successRate: number, coinCost: number, outputs: Array}|null} Null when the item cannot
 *   be decomposed or any output has no price (never a 0 for a missing price). `coinCost` is per action
 */
export function decomposeUnitValue(itemDetails, netPriceOf, level = baseAlchemyLevel()) {
    const outputs = itemDetails?.alchemyDetail?.decomposeItems;
    if (!outputs?.length) return null;
    const bulk = itemDetails.alchemyDetail.bulkMultiplier || 1;

    let total = 0;
    for (const output of outputs) {
        const price = netPriceOf(output.itemHrid);
        if (!(price > 0)) return null;
        total += price * output.count * bulk;
    }

    const itemLevel = itemDetails.itemLevel || 1;
    const penalty = level < itemLevel ? (UNDER_LEVEL_PENALTY_NUMERATOR / itemLevel) * (level - itemLevel) : 0;
    const successRate = Math.min(1, Math.max(0, DECOMPOSE_BASE_SUCCESS_RATE * (1 + penalty)));
    const coinCost = getAlchemyCoinCost(itemDetails, 'decompose');
    return { value: Math.max(0, (total * successRate - coinCost) / bulk), successRate, coinCost, outputs };
}
