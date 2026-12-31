/**
 * Pro sell rate
 *
 * What a pro enhancer (the "Pro rates" kit) would make per hour building a piece and selling it at a given
 * price, so a player can tell whether the price they are quoting or bidding is one a pro would work for.
 *
 * The cost and the time are the caller's: the Pro enhancement path's Total and Time for the tooltip line, the
 * Profit/h column's route for the buy form. Nothing here re-runs either. The seller tax is applied to the one unit the way the game pays it (a whole-coin
 * floor per unit, `floorPriceAfterTax`), and an Iron Cow character, which has no market to pay it on, is
 * taxed 0 like the minimum-sell line.
 */

import config from '../../core/config.js';
import { getItemPrices, getPricingMode } from '../../utils/market-data.js';
import { formatKMB3Digits, formatWithSeparator } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { parseItemCount } from '../../utils/number-parser.js';
import { MARKET_TAX, floorPriceAfterTax } from '../../utils/profit-constants.js';

/** The settings that change the Pro bench or its rate, so whatever shows a Pro figure has to redraw on them */
export const PRO_BENCH_SETTING_KEYS = Object.freeze([
    'enhanceSim_proCustom',
    'enhanceSim_proTalismans',
    'enhanceSim_proConservation',
    'enhanceSim_proHourlyRate',
    // The fields a pro setup is typed in
    'enhanceSim_enhancingLevel',
    'enhanceSim_houseLevel',
    'enhanceSim_achievement',
    'enhanceSim_tea',
    'enhanceSim_blessedTea',
    'enhanceSim_communityBuff',
    'enhanceSim_gear_enhancer',
    'enhanceSim_gear_gloves',
    'enhanceSim_gear_top',
    'enhanceSim_gear_bottoms',
    'enhanceSim_gear_neck',
    'enhanceSim_gear_ring',
    'enhanceSim_gear_earring',
    'enhanceSim_gear_cape',
    'enhanceSim_gear_guzzling',
    'enhanceSim_gear_charm',
]);

/** The player's target hourly rate setting, the bar the buy-form verdict compares against. */
const RATE_SETTING = 'itemTooltip_enhancingHourlyRate';

/** What the pro wants per hour, the bar on Pro figures when set */
const PRO_RATE_SETTING = 'enhanceSim_proHourlyRate';

/**
 * @returns {number} The seller tax rate that applies to this character
 */
export function sellerTaxRate() {
    return isIronCowCharacter() ? 0 : MARKET_TAX;
}

/**
 * What a pro nets per hour for one unit sold at `price`.
 * @param {{cost: number, seconds: number, price: number, taxRate?: number}} input - cost is the path's total, seconds its time
 * @returns {{net: number, profit: number, perHour: number}|null} null when any input is not a positive finite figure
 */
export function proSellFigures({ cost, seconds, price, taxRate = sellerTaxRate() }) {
    if (!(cost > 0) || !(seconds > 0) || !(price > 0)) return null;
    if (![cost, seconds, price].every(Number.isFinite)) return null;
    const net = floorPriceAfterTax(price, taxRate);
    const profit = net - cost;
    return { net, profit, perHour: profit / (seconds / 3600) };
}

/** Above this the one-coin search below cannot be trusted to move: half the largest exact whole number */
const MAX_SEARCHED_PRICE = Number.MAX_SAFE_INTEGER / 2;

/**
 * The lowest whole-coin price whose after-tax take covers `cost`: cost / (1 - tax), searched so the
 * per-unit floor is respected.
 * @param {number} cost - The path's total
 * @param {number} [taxRate] - Seller tax rate
 * @returns {number|null} null when the cost is not a positive finite figure
 */
export function breakEvenBid(cost, taxRate = sellerTaxRate()) {
    if (!(cost > 0) || !Number.isFinite(cost)) return null;
    const need = Math.ceil(cost);
    if (!(taxRate > 0)) return need;
    let price = Math.ceil(need / (1 - taxRate));
    // Past the whole numbers a double can tell apart, `price - 1` is `price` again and the search never ends.
    // The estimate is as exact as a figure that size gets
    if (price > MAX_SEARCHED_PRICE) return price;
    while (price > 1 && floorPriceAfterTax(price - 1, taxRate) >= need) price--;
    while (floorPriceAfterTax(price, taxRate) < need) price++;
    return price;
}

/**
 * @returns {number} The player's target hourly rate in coins, 0 when none is set
 */
export function targetHourlyRate() {
    return parseItemCount(config.getSettingValue(RATE_SETTING, ''), 0);
}

/**
 * @returns {number} What a pro wants per hour, in coins; 0 when the player has set none
 */
export function proHourlyRate() {
    return parseItemCount(config.getSettingValue(PRO_RATE_SETTING, ''), 0);
}

/**
 * The lowest whole-coin price at which a seller earns `rate` an hour on one route, the seller tax paid.
 * @param {number} cost - The route's total
 * @param {number} seconds - The route's time
 * @param {number} rate - Coins per hour
 * @param {number} [taxRate] - Seller tax rate
 * @returns {number|null} null when any input is not a positive finite figure
 */
export function priceAtRate(cost, seconds, rate, taxRate = sellerTaxRate()) {
    if (!(cost > 0) || !(seconds > 0) || !(rate > 0)) return null;
    return breakEvenBid(cost + rate * (seconds / 3600), taxRate);
}

/**
 * Judge a pro's hourly figure.
 * @param {number} perHour - Net coins per hour
 * @param {number} [rate] - The player's target rate, 0 for none
 * @returns {{kind: 'unlikely'|'low'|'good', text: string}} The verdict; `low` only exists when a rate is set
 */
export function proSellVerdict(perHour, rate = targetHourlyRate()) {
    if (!(perHour > 0)) return { kind: 'unlikely', text: 'unlikely a pro sells to you at this price' };
    if (rate > 0 && perHour < rate) {
        return {
            kind: 'low',
            text: `pros earn ${formatKMB3Digits(perHour)}/hr here, under your ${formatKMB3Digits(rate)}/hr rate`,
        };
    }
    return { kind: 'good', text: `pros earn ${formatKMB3Digits(perHour)}/hr making this for you` };
}

/**
 * @param {number} seconds - Path time
 * @returns {string} "~37 min" style text
 */
export function durationText(seconds) {
    if (seconds < 60) return `~${Math.round(seconds)} sec`;
    if (seconds < 3600) return `~${Math.round(seconds / 60)} min`;
    if (seconds < 86400) return `~${(seconds / 3600).toFixed(1)} hr`;
    return `~${(seconds / 86400).toFixed(1)} days`;
}

/**
 * The item's current market price on the side the player's profit mode sells at.
 * @param {string} itemHrid - Item HRID
 * @param {number} level - Enhancement level
 * @returns {{price: number, side: 'ask'|'bid'}|{price: null, side: 'ask'|'bid'}} price null when no real order stands there
 */
export function currentSellSidePrice(itemHrid, level) {
    const side = getPricingMode('profit', 'sell') === 'bid' ? 'bid' : 'ask';
    const prices = getItemPrices(itemHrid, level);
    const price = prices?.[side];
    const estimated = side === 'ask' ? prices?.askEstimated : prices?.bidEstimated;
    if (!(price > 0) || estimated) return { price: null, side };
    return { price, side };
}

/**
 * The tooltip line under the Pro path's Time: what a pro makes selling at the item's market price.
 * @param {Object} input - The section's own figures
 * @param {string} input.itemHrid - Item HRID
 * @param {number} input.level - Target level
 * @param {number} input.totalAsk - Path total at ask prices
 * @param {number} input.totalBid - Path total at bid prices
 * @param {number} input.seconds - Path time
 * @param {boolean} input.partial - Some inputs have no price, so the totals are understated
 * @returns {string} Plain-text line, never HTML
 */
export function proSellLineText({ itemHrid, level, totalAsk, totalBid, seconds, partial }) {
    const { price, side } = currentSellSidePrice(itemHrid, level);
    if (price === null) return `Pro selling: no ${side} price for +${level}, so no rate`;
    if (partial) return `Pro selling at ${formatKMB3Digits(price)}: some inputs have no price, so no rate`;
    const taxRate = sellerTaxRate();
    const atAsk = proSellFigures({ cost: totalAsk, seconds, price, taxRate });
    const atBid = proSellFigures({ cost: totalBid, seconds, price, taxRate });
    if (!atAsk || !atBid) return `Pro selling at ${formatKMB3Digits(price)}: no cost figure, so no rate`;
    const rate = (figures) => `${formatKMB3Digits(Math.round(figures.perHour))}/hr`;
    const each = formatKMB3Digits(atAsk.net);
    return (
        `Pro selling at ${formatKMB3Digits(price)} (${side}): ${rate(atAsk)} at ask cost, ` +
        `${rate(atBid)} at bid cost (${each} each after tax)`
    );
}

/**
 * The buy-form line: what a pro makes selling to the player's bid, with a verdict and the break-even bid.
 * @param {Object} input
 * @param {number} input.bid - The price typed in the form
 * @param {number|null} input.cost - The Pro route's total, null when there is none
 * @param {number|null} input.seconds - The Pro route's time
 * @param {number|null} [input.cheapestCost] - The cheapest route's total, which sets the break-even; `cost` when
 *   the route shown is the only one
 * @param {'ask'|'bid'} [input.side] - The side the materials are priced on
 * @param {boolean} input.partial - Some inputs have no price
 * @param {Array<{totalCost: number, totalTime: number}>} [input.routes] - Every priced route: each has its own time,
 *   so the lowest bid covering the pro rate is not always the cheapest route's
 * @returns {{text: string, kind: 'unlikely'|'low'|'good'|'unknown'}} The line and its tone
 */
export function proBidLine({
    bid,
    cost,
    seconds,
    cheapestCost = cost,
    side = 'ask',
    partial,
    routes = [{ totalCost: cost, totalTime: seconds }],
}) {
    if (partial)
        return { kind: 'unknown', text: 'Pro enhancer check: some inputs have no price, so no cost to compare' };
    const figures = proSellFigures({ cost, seconds, price: bid });
    if (!figures) return { kind: 'unknown', text: 'Pro enhancer check: no cost figure for this item' };
    const proRate = proHourlyRate();
    const verdict = proSellVerdict(figures.perHour, proRate || targetHourlyRate());
    const perHour = Math.round(figures.perHour);
    const breakEven = formatWithSeparator(breakEvenBid(cheapestCost));
    const rate = (value) => `${formatKMB3Digits(Math.abs(value))}/hr`;
    let lead;
    // Rounds to 0 (or -0, which `< 0` misses): a figure under half a coin an hour is not "earn 0/hr"
    if (perHour === 0) lead = 'Pros make nothing at this price';
    else if (perHour < 0) lead = `Pros lose ${rate(perHour)} at this price`;
    else if (verdict.kind === 'low' && proRate)
        lead = `Pros earn ${rate(perHour)}, under the ${rate(proRate)} pro rate`;
    else if (verdict.kind === 'low') lead = `Pros earn ${rate(perHour)}, under your ${rate(targetHourlyRate())}`;
    else lead = `Pros earn ${rate(perHour)} at this price`;
    const atRate = Math.min(
        ...routes.map((route) => priceAtRate(route.totalCost, route.totalTime, proRate) ?? Infinity)
    );
    const atRateText = Number.isFinite(atRate) ? ` · at pro rate: ${formatWithSeparator(atRate)}` : '';
    return {
        kind: verdict.kind,
        text: `${lead}. Break-even: ${breakEven}${atRateText}`,
        // The working stays a hover away
        title:
            `A pro enhancer's path: cost ${formatKMB3Digits(cost)}, ${durationText(seconds)}, sold to you after tax. ` +
            `Materials priced at the ${side}, from your Buy setting.`,
    };
}
