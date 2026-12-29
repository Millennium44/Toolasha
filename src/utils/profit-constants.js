/**
 * Profit Calculation Constants
 * Shared constants used across profit calculators
 */

/**
 * Marketplace tax rate: 4% since the September 2026 market patch (it was 5% from
 * the 8/13/2026 update and 2% before that). This is the single source of truth;
 * read it here rather than hardcoding a percentage.
 */
export const MARKET_TAX = 0.04;

/**
 * Warning shown next to a profit figure computed with the sell-tax exclusion
 * (`profitCalc_excludeSellTax`) on, so it is not read as what a sale would earn.
 */
export const SELL_TAX_EXCLUDED_WARNING = '⚠ Sell tax excluded — assumes you keep this output, not an actual sale price';

/** Tooltip for the compact ⚠ marker on tile Profit/hr lines under the sell-tax exclusion. */
export const SELL_TAX_EXCLUDED_TOOLTIP =
    'Sell tax excluded — assumes you keep this output, not an actual sale price. Toggle it off on the skill page if you plan to sell it.';

/**
 * Bag of 10 Cowbells item HRID (subject to 18% market tax)
 */
export const COWBELL_BAG_HRID = '/items/bag_of_10_cowbells';

/**
 * Bag of 10 Cowbells market tax rate (18%)
 */
export const COWBELL_BAG_TAX = 0.18;

/**
 * What the seller keeps of ONE unit listed at `price`, floored to whole coins the way the game pays it
 * (measured: the seller gets qty * floor(price * 0.96), so a unit at 6 nets 5, not 5.76). The rate is applied
 * in whole basis points with integer arithmetic, so a product that is exactly a whole number (25 -> 24,
 * 1,000,000,000 -> 960,000,000) never floors one coin too low from floating-point error. Only a real
 * single listing price belongs here; an average, an expected value, a total, a synthetic value or a rate
 * goes through {@link calculateValueAfterTax}.
 *
 * @param {number} price - One unit's listing price
 * @param {number} taxRate - Tax rate (e.g., 0.04), applied as given (no Iron Cow waiver)
 * @returns {number} Whole coins the seller receives for the unit
 */
export function floorPriceAfterTax(price, taxRate = MARKET_TAX) {
    const keep = 1 - taxRate;
    if (!(price > 0)) return price * keep;
    const keepBp = Math.round(keep * 10000);
    if (Number.isInteger(price) && Math.abs(keepBp - keep * 10000) < 1e-6) {
        const scaled = price * keepBp;
        if (Number.isSafeInteger(scaled)) return (scaled - (scaled % 10000)) / 10000;
    }
    const exact = price * keep;
    return Math.floor(exact + exact * 1e-12);
}

/**
 * Base drink consumption rate per hour (before Drink Concentration)
 */
export const DRINKS_PER_HOUR_BASE = 12;

/**
 * Seconds per hour (for rate conversions)
 */
export const SECONDS_PER_HOUR = 3600;

/**
 * Minimum action time in seconds (game-enforced cap)
 */
export const MIN_ACTION_TIME_SECONDS = 3;

/**
 * Hours per day (for daily profit calculations)
 */
export const HOURS_PER_DAY = 24;

/**
 * Gathering skill action types
 * Skills that gather raw materials from the world
 */
export const GATHERING_TYPES = ['/action_types/foraging', '/action_types/woodcutting', '/action_types/milking'];

/**
 * Production skill action types
 * Skills that craft items from materials
 */
export const PRODUCTION_TYPES = [
    '/action_types/brewing',
    '/action_types/cooking',
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
];

/**
 * All non-combat skill action types
 */
export const ALL_SKILL_TYPES = [...GATHERING_TYPES, ...PRODUCTION_TYPES];

/**
 * A sale at the asking price counts only when buy offers reach this percentage of it: the rule the craft and
 * alchemy "beats selling" figures share for players who sell by listing.
 */
export const MIN_BUYER_PERCENT = 70;

export default {
    MARKET_TAX,
    MIN_BUYER_PERCENT,
    COWBELL_BAG_HRID,
    COWBELL_BAG_TAX,
    floorPriceAfterTax,
    DRINKS_PER_HOUR_BASE,
    SECONDS_PER_HOUR,
    MIN_ACTION_TIME_SECONDS,
    HOURS_PER_DAY,
    GATHERING_TYPES,
    PRODUCTION_TYPES,
    ALL_SKILL_TYPES,
};
