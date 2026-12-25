/**
 * How much of a run's profit is luck, read from the action's own drop tables
 *
 * The calibration verdict compares pooled totals against an allowance, and the allowance needs the spread of a
 * run's take: every drop the action can roll, what one is worth, and how often it comes. An action whose tables
 * are not in the game data (combat) or hold something nothing prices has no figure, which is not the same as none.
 *
 * The panel and the badges ask again for every run on every redraw, so one action's figure is worked out once and
 * kept until a price can have moved.
 */

import marketAPI from '../api/marketplace.js';
import dataManager from '../core/data-manager.js';
import { expectedValueCalculator } from './bundle-bridge.js';
import { pricingStamp } from './enhancement-input-pricing.js';
import { getItemPrice } from './market-data.js';

const COIN_HRID = '/items/coin';

/** Room for bonuses up to about half again on drop rates and quantities */
const BOOSTED_VARIANCE = 1.25;
const BOOSTED_VALUE = 1.25;

/**
 * What one of an item is worth, taking the higher of the market and its opened value: a wider spread only
 * makes the verdict more careful.
 * @param {string} itemHrid
 * @returns {number|null} Null when nothing prices it
 */
function unitValue(itemHrid) {
    if (itemHrid === COIN_HRID) return 1;
    const figures = [
        getItemPrice(itemHrid, { mode: 'ask', side: 'sell' }),
        expectedValueCalculator()?.calculateExpectedValue?.(itemHrid)?.expectedValue,
    ].filter((value) => Number.isFinite(value) && value > 0);
    return figures.length ? Math.max(...figures) : null;
}

/**
 * Changes whenever a figure from {@link unitValue} may have: the market's prices (custom ones included), the
 * pricing settings and value map, and the chest values being dropped or refilled.
 * @returns {string}
 */
function priceStamp() {
    const chests = expectedValueCalculator();
    return `${marketAPI.priceVersion}|${pricingStamp()}|${chests?.generation}|${chests?.completions}`;
}

/** actionHrid → the figure for one action, all worked out under `stamp` */
const memo = { stamp: null, byAction: new Map() };

/**
 * The spread of one action's take, in coins. Each drop is taken to roll independently, which counts a
 * guaranteed output as if it could miss and so leaves room for the game's other rolls (efficiency, gourmet).
 * @param {Object} action - Action details
 * @returns {{variance: number, maxValue: number}|null} Null when the drops cannot be read or priced
 */
function noiseOfAction(action) {
    const drops = [
        ...(action.dropTable || []),
        ...(action.essenceDropTable || []),
        ...(action.rareDropTable || []),
        ...(action.outputItems || []).map((out) => ({
            itemHrid: out.itemHrid,
            dropRate: 1,
            minCount: out.count,
            maxCount: out.count,
        })),
    ];
    if (!drops.length) return null;

    let variance = 0;
    let maxValue = 0;
    for (const drop of drops) {
        const value = unitValue(drop.itemHrid);
        if (value === null) return null;
        const rate = Math.min(1, Number(drop.dropRate) || 0);
        const max = Number(drop.maxCount) || 0;
        const min = Number(drop.minCount) || 0;
        // E[c²] of a whole number drawn evenly from min to max
        const square = ((min + max) / 2) ** 2 + ((max - min + 1) ** 2 - 1) / 12;
        variance += rate * square * value * value;
        maxValue = Math.max(maxValue, max * value);
    }
    // Rare Find and gathering quantity are not in the tables and widen the real spread
    return { variance: variance * BOOSTED_VARIANCE, maxValue: maxValue * BOOSTED_VALUE };
}

/**
 * The spread of one run's take, in coins.
 * @param {Object} record - A calibration pair (`actionHrid`, `actionCount`)
 * @returns {{variance: number, maxValue: number}|null} Null when the action's drops cannot be read or priced
 */
export function noiseOfRecord(record) {
    const action = dataManager.getActionDetails?.(record?.actionHrid);
    const count = Number(record?.actionCount);
    if (!action || !(count > 0)) return null;

    const stamp = priceStamp();
    if (memo.stamp !== stamp) {
        memo.stamp = stamp;
        memo.byAction.clear();
    }
    let kept = memo.byAction.get(record.actionHrid);
    // A game patch hands out new action details
    if (kept?.action !== action) {
        kept = { action, noise: noiseOfAction(action) };
        memo.byAction.set(record.actionHrid, kept);
    }
    return kept.noise && { variance: kept.noise.variance * count, maxValue: kept.noise.maxValue };
}
