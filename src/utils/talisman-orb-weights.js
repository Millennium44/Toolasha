/**
 * Talisman orb weights
 *
 * One scale for every talisman orb, shared by the reroll advisor (talisman window) and the Combat Sim's talisman
 * line ranking, so both weigh a strategy the same way: the cheaper of a live listing and the cost of crafting the orb
 * from its recipe (the player's own price always wins), when every orb has one of them; otherwise the game's item value
 * (`sellPrice`), otherwise one each. The scale is all or nothing: coins only when every orb is priced one of those
 * ways. A coin cost is shown only when every orb used has such a price; the tester shop's prices are never used.
 *
 * Stateless: the price reader is passed in or read live on each call.
 */

import { getItemPriceInfo } from './market-data.js';
import { hasRecipeLevel, LOWBALL_SHARE, marketBuyQuote, orbRecipeCost } from './talisman-orb-recipe-cost.js';

/** The live listing (or the player's own price) of each orb that has one; an estimate is not a market price */
function marketQuotes(hrids, priceInfo) {
    const listed = {};
    const own = new Set();
    for (const hrid of hrids) {
        let quote = null;
        try {
            quote = priceInfo(hrid, { context: 'profit', side: 'buy', marketQuote: true });
        } catch (error) {
            console.error('[TalismanOrbWeights] Pricing an orb failed:', error);
        }
        if (quote && (quote.source === 'book' || quote.source === 'custom') && quote.price > 0) {
            listed[hrid] = quote.price;
            if (quote.source === 'custom') own.add(hrid);
        }
    }
    return { listed, own };
}

/**
 * Coins per orb for a figure that must not depend on who is looking: each orb's listing, else what its recipe costs
 * (an input that is itself an orb at that orb's price). An orb with neither is left out. Unlike {@link orbWeights} one
 * unpriced orb does not take the others' coin prices away.
 * @param {string[]} hrids - Orb item hrids
 * @param {Function} priceInfo - getItemPriceInfo-shaped, already bound to the side wanted
 * @param {Function} recipeCost - (hrid, {orbHrids, priceOrb}) => coins|null
 * @returns {Object<string, number>}
 */
export function orbCoinPrices(hrids, priceInfo, recipeCost) {
    const { listed } = marketQuotes(hrids, priceInfo);
    const prices = { ...listed };
    const orbHrids = new Set(hrids);
    for (let pass = 0, changed = true; changed && pass <= hrids.length; pass++) {
        const known = { ...prices };
        changed = false;
        for (const hrid of orbHrids) {
            if (listed[hrid] > 0) continue;
            let cost = null;
            try {
                cost = recipeCost(hrid, { orbHrids, priceOrb: (orb) => known[orb] || null });
            } catch (error) {
                console.error('[TalismanOrbWeights] Pricing an orb recipe failed:', error);
            }
            if (!Number.isFinite(cost) || !(cost > 0) || (known[hrid] > 0 && cost >= known[hrid])) continue;
            prices[hrid] = cost;
            changed = true;
        }
    }
    return prices;
}

/**
 * Each item at the cheaper of buying and crafting it, for items made from one another (orbs, or cores).
 *
 * The player's own price is never second-guessed, and crafting only undercuts a listing when the character has the
 * level for the recipe. A buy price far under both the sell offer and the crafting cost is a lowball offer nobody
 * fills (a Binding Orb at 67M beside a sell offer of 1,992M), so the sell offer stands in for it. An item with neither
 * a listing nor a fully priced recipe is crafted with estimates for the inputs nobody sells.
 * @param {string[]} hrids
 * @param {Function} priceInfo - getItemPriceInfo-shaped
 * @param {Function} recipeCost - (hrid, {orbHrids, priceOrb, craftable, estimates}) => coins|null
 * @returns {{prices: Object<string, number>, listed: Object<string, number>, crafted: string[], estimated: string[],
 *   belowAsk: string[]}} `listed` holds market prices only; `crafted` the items priced by recipe; `estimated` those of
 *   them priced with an estimate; `belowAsk` the items at a buy price under their sell offer
 */
function buyOrCraft(hrids, priceInfo, recipeCost) {
    const orbHrids = new Set(hrids);
    const cost = (hrid, options) => {
        try {
            const value = recipeCost(hrid, { orbHrids, ...options });
            return Number.isFinite(value) && value > 0 ? value : null;
        } catch (error) {
            console.error('[TalismanOrbWeights] Pricing a recipe failed:', error);
            return null;
        }
    };
    const quotes = {};
    for (const hrid of orbHrids) quotes[hrid] = marketBuyQuote(hrid, priceInfo);
    const listed = {};
    const belowAsk = new Set();
    for (const hrid of orbHrids) {
        const { price, own, ask } = quotes[hrid];
        if (!(price > 0)) continue;
        listed[hrid] = price;
        if (own || price === ask) continue;
        const priceOrb = (orb) => quotes[orb]?.ask ?? quotes[orb]?.price ?? null;
        const rightAway = Math.min(ask ?? Infinity, cost(hrid, { priceOrb, estimates: true }) ?? Infinity);
        if (rightAway < Infinity && price < rightAway * LOWBALL_SHARE) {
            if (ask > 0) listed[hrid] = ask;
            else delete listed[hrid];
        } else if (price < ask) belowAsk.add(hrid);
    }

    // An input that is itself one of the items uses its cheapest price from the pass before (most orbs are upgraded
    // from a Reshaping Orb). Prices only fall, so a pass that lowers none ends it; recipes that need each other stay
    // unpriced, and the pass count is capped.
    const prices = { ...listed };
    const crafted = new Set();
    const estimated = new Set();
    for (const estimates of [false, true]) {
        const open = hrids.filter((hrid) => !quotes[hrid].own && !(estimates && prices[hrid] > 0));
        for (let pass = 0, changed = true; changed && pass <= hrids.length; pass++) {
            const known = { ...prices };
            changed = false;
            for (const hrid of open) {
                const made = cost(hrid, {
                    priceOrb: (orb) => known[orb] || null,
                    ...(listed[hrid] > 0 ? { craftable: hasRecipeLevel } : {}),
                    ...(estimates ? { estimates } : {}),
                });
                if (made === null || (known[hrid] > 0 && made >= known[hrid])) continue;
                prices[hrid] = made;
                crafted.add(hrid);
                if (estimates) estimated.add(hrid);
                belowAsk.delete(hrid);
                changed = true;
            }
        }
    }
    return { prices, listed, crafted: [...crafted], estimated: [...estimated], belowAsk: [...belowAsk] };
}

/**
 * The cost weight of every orb, on one scale, and the market price of each orb that has one.
 * @param {Object} info - talismanInfo
 * @param {Object} itemDetailMap
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @param {Function} [recipeCost] - (hrid, {orbHrids, priceOrb}) => coins|null; injectable for tests
 * @returns {{weights: Object<string, number>, prices: Object<string, number>, scale: 'market'|'itemValue'|'count',
 *   crafted: string[], estimated: string[], belowAsk: string[]}} `prices` holds market and crafting prices; see
 *   {@link buyOrCraft} for the lists
 */
export function orbWeights(info, itemDetailMap, priceInfo = getItemPriceInfo, recipeCost = orbRecipeCost) {
    const hrids = [...Object.keys(info?.rerollInputMap || {})];
    if (info?.lockInputItemHrid) hrids.push(info.lockInputItemHrid);
    const { prices, listed, crafted, estimated, belowAsk } = buyOrCraft(hrids, priceInfo, recipeCost);
    if (hrids.length > 0 && hrids.every((hrid) => prices[hrid] > 0)) {
        return { weights: { ...prices }, prices, scale: 'market', crafted, estimated, belowAsk };
    }
    // Not every orb has a coin price: no coin figure at all, so only the listings are kept
    for (const hrid of crafted) {
        if (listed[hrid] > 0) prices[hrid] = listed[hrid];
        else delete prices[hrid];
    }
    const none = { crafted: [], estimated: [], belowAsk: [] };
    const values = {};
    for (const hrid of hrids) values[hrid] = Number(itemDetailMap?.[hrid]?.sellPrice) || 0;
    if (hrids.every((hrid) => values[hrid] > 0)) return { weights: values, prices, scale: 'itemValue', ...none };
    const ones = {};
    for (const hrid of hrids) ones[hrid] = 1;
    return { weights: ones, prices, scale: 'count', ...none };
}

/**
 * The price of every talisman core (create and add lines), read as the orbs are: the cheaper of buying and crafting,
 * or the player's own price. A core with neither is left out (never 0, never the tester shop).
 * @param {Object} info - talismanInfo
 * @param {Function} [priceInfo] - getItemPriceInfo-shaped; injectable for tests
 * @param {Function} [recipeCost] - As for {@link orbWeights}
 * @returns {{prices: Object<string, number>, crafted: string[], estimated: string[], belowAsk: string[]}}
 */
export function corePrices(info, priceInfo = getItemPriceInfo, recipeCost = orbRecipeCost) {
    const hrids = new Set();
    if (info?.createInputItemHrid) hrids.add(info.createInputItemHrid);
    for (const input of Object.values(info?.addModifierInputMap || {})) if (input?.itemHrid) hrids.add(input.itemHrid);
    const { prices, crafted, estimated, belowAsk } = buyOrCraft([...hrids], priceInfo, recipeCost);
    return { prices, crafted, estimated, belowAsk };
}

/**
 * Coins the expected orb counts cost, or null unless every orb used has a market or crafting price.
 * @param {Object<string, number>} counts
 * @param {Object<string, number>} prices - Market and crafting prices
 * @returns {number|null}
 */
export function coinCost(counts, prices) {
    const used = Object.keys(counts || {});
    if (used.length === 0) return null;
    if (!used.every((hrid) => prices?.[hrid] > 0)) return null;
    return used.reduce((sum, hrid) => sum + counts[hrid] * prices[hrid], 0);
}

/**
 * Weights rounded to two significant figures, so a small price move keeps the same solve.
 * @param {Object<string, number>} weights
 * @returns {Object<string, number>}
 */
export function roundWeights(weights) {
    const out = {};
    for (const [hrid, value] of Object.entries(weights || {}))
        out[hrid] = value > 0 ? Number(value.toPrecision(2)) : value;
    return out;
}
