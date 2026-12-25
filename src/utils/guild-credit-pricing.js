/**
 * Guild credit pricing
 *
 * Guild credits are never listed on the marketplace, so "what did this shrine
 * level cost" has no direct answer. It has an indirect one: credits are obtained
 * by handing in ordinary tradeable items at published conversion rates, so the
 * gold value of a credit is the price of the cheapest item that yields one.
 *
 * That is the same reasoning the guild credit exchange table uses, kept here so
 * the upgrade advisor and the build score agree with the exchange table and with
 * each other rather than each inventing a rate.
 *
 * Guild *tokens* are not priced here: they are bought *with* the guild shop's exchange
 * and have no conversion of their own. `guild-token-value.js` prices them (credits per
 * token times the gold per credit this file builds); callers add that to this total.
 */

import dataManager from '../core/data-manager.js';
import { getItemPriceInfo } from './market-data.js';

/**
 * The price lookup options for one credit item: a forced book side (`mode`, with `side` choosing the
 * custom-price override), or - when `context` names one - the player's own pricing for that context,
 * which resolves the book side (and any patient tick) from their settings on the given transaction side.
 * @param {string} mode - Book side ('ask'|'bid'|'average'); ignored when a context is named
 * @param {'buy'|'sell'|undefined} side - Transaction side
 * @param {'profit'|'networth'|undefined} context - Pricing context to follow instead of a forced book side
 * @returns {Object} Options for getItemPriceInfo
 */
function lookupOptions(mode, side, context) {
    if (context) return { context, side: side || 'buy' };
    return side ? { mode, side } : { mode };
}

/** Item map → its items that convert into guild credits: a small part of the map, fixed for as long as the map is */
const convertibleItems = new WeakMap();

/**
 * The items that convert into guild credits, in the item map's own order.
 * @param {Object} itemDetailMap - The game's item map, replaced (never edited) when the game sends a new one
 * @returns {Array<[string, Object]>} [itemHrid, item details]
 */
function convertibleEntries(itemDetailMap) {
    let entries = convertibleItems.get(itemDetailMap);
    if (!entries) {
        entries = Object.entries(itemDetailMap).filter(([, item]) => item.guildCreditConversions?.length > 0);
        convertibleItems.set(itemDetailMap, entries);
    }
    return entries;
}

/**
 * Cheapest gold cost of one credit of each type, by conversion.
 * @param {string} [mode='ask'] - Pricing side: 'ask' to buy the items in, 'bid' to value what you hand over
 * @param {Object} [options]
 * @param {'buy'|'sell'} [options.side] - The transaction side, for a custom-price override: callers that
 *   acquire the items pass 'buy' (book mode alone does not select the override side)
 * @param {'profit'|'networth'} [options.context] - Follow the player's pricing mode for this context
 *   (`mode` is then ignored): 'profit' with side 'buy' is the Buy side of the Buy/Sell dropdowns
 * @returns {Object} creditItemHrid → gold per credit
 */
export function buildGoldPerCredit(mode = 'ask', { side, context } = {}) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};
    const cheapest = {};

    for (const [hrid, item] of convertibleEntries(itemDetailMap)) {
        const conversions = item.guildCreditConversions;
        // One lookup per item, not one per conversion - this runs over the whole item map
        const { price, estimated } = getItemPriceInfo(hrid, lookupOptions(mode, side, context));
        // "Cheapest item that yields a credit" is a claim about what you could actually buy.
        // An item priced off the official value map has no order book behind it, so quoting a
        // credit at that price says you can buy something nobody is selling - and being an
        // estimate of an illiquid item, it is exactly the kind of number that wins a minimum.
        if (!(price > 0) || estimated) continue;

        for (const conversion of conversions) {
            if (!(conversion.creditCount > 0)) continue;
            const perCredit = (price * conversion.itemCount) / conversion.creditCount;
            const creditHrid = conversion.creditItemHrid;
            if (!cheapest[creditHrid] || perCredit < cheapest[creditHrid]) cheapest[creditHrid] = perCredit;
        }
    }

    return cheapest;
}

/**
 * Price a list of credit costs in gold.
 *
 * A credit item with a real market listing of its own is taken at that price;
 * every other one — including one whose only price is an estimate off the value
 * map — falls back to the cheapest conversion. An item with neither is
 * reported rather than counted as free — a total that quietly drops a line is
 * worse than no total.
 *
 * @param {Array<{itemHrid: string, count: number}>} creditCosts - Costs to price
 * @param {Object} [options]
 * @param {string} [options.mode='ask'] - Pricing side
 * @param {'buy'|'sell'} [options.side] - Custom-price override side; 'buy' for an acquisition cost
 * @param {'profit'|'networth'} [options.context] - Follow the player's pricing mode for this context
 *   (`mode` is then ignored), as {@link buildGoldPerCredit} does
 * @param {Object} [options.goldPerCredit] - Prebuilt rate map, to avoid rebuilding it per call
 * @returns {{lines: Array<Object>, total: number|null, unpriced: Array<string>}}
 */
export function priceGuildCreditCosts(creditCosts, { mode = 'ask', goldPerCredit = null, side, context } = {}) {
    const rates = goldPerCredit || buildGoldPerCredit(mode, { side, context });
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap || {};

    const lines = [];
    const unpriced = [];
    let total = 0;

    for (const { itemHrid, count } of creditCosts || []) {
        if (!itemHrid || !(count > 0)) continue;
        const name = itemDetailMap[itemHrid]?.name || itemHrid.split('/').pop().replace(/_/g, ' ');
        // Same gate as buildGoldPerCredit: a price derived from the official value
        // map has no order book behind it, and taking it here let an invented figure
        // beat the conversion rate that the rate map had already refused to use it for
        const { price: direct, estimated } = getItemPriceInfo(itemHrid, lookupOptions(mode, side, context));
        const each = direct > 0 && !estimated ? direct : rates[itemHrid] || null;

        lines.push({ itemHrid, name, count, goldEach: each, gold: each === null ? null : each * count });
        if (each === null) unpriced.push(name);
        else total += each * count;
    }

    return { lines, total: unpriced.length > 0 ? null : total, unpriced };
}
