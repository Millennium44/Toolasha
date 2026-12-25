/**
 * Enhancement pricing
 *
 * What an enhancement run's inputs cost: the materials it burns every attempt,
 * the protection it spends on a protected failure, and the base item it starts
 * from.
 *
 * These rules used to live in `features/enhancement/tooltip-enhancement.js`,
 * which is where they were written and where most of their callers still are.
 * Two other surfaces — the sim's upgrade advisor and the inventory savings card
 * — could not import them (a different bundle each, and the market bundle
 * cannot reach into the enhancement feature), so each carried its own copy of
 * the rules, and the copies had drifted:
 *
 *   * the advisor had an inline transcription of the material rule, including a
 *     second hard-coded trainee-charm price;
 *   * the savings card priced materials at `ask || sellPrice`, with no
 *     cross-fill and no production fallback, which on a bid-only book quoted
 *     the vendor price — a ninth of the real bill on the fixtures in
 *     `enhancement-cost-parity.test.js`.
 *
 * Living under `src/utils` and shared through the utils bundle, this module is
 * reachable from every bundle, so there is one rule again. `tooltip-enhancement.js`
 * re-exports everything here, so its own callers did not have to move.
 *
 * Pure of the DOM and of any panel: it reads the game data and the market feed
 * and returns numbers.
 */

import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { getItemPrice, getItemPrices, getPricingMode } from './market-data.js';
import { getArtisanBonus } from './artisan-bonus.js';
import { ARTISAN_MATERIAL_MODE, artisanInputTotal } from './artisan-material-mode.js';
import { findProducingAction } from './production-index.js';
import { baseCapeIsPlainZero, getCapeBaseValue, getCapeBaseValueStamp, isUntradableCape } from './untradable-cape.js';
import { getMarketValuesEpoch } from './market-values.js';
import { taskShopTokenPrice } from './task-shop-value.js';
import { getCustomPriceVersion } from '../features/settings/custom-price-overrides.js';
import { getIronCowValuationMode } from './ironcow-valuation.js';

/**
 * What the game's vendor charges for a trainee charm.
 *
 * Nobody lists trainee charms on the market — there is no profit in reselling
 * something the shop stocks at a fixed price — so the market has no ask for one
 * and a market-only reading shows the bottom tier as unpriced. It is not
 * unpriced; it costs this, always.
 *
 * This is the one place the figure lives. It used to be written out three
 * times: here, inline in the upgrade advisor, and again in the profile score
 * calculator. `charm-value.js` re-exports it for the charm panel, which judges
 * every other tier's value per coin against it.
 *
 * The shop sells them unenhanced. A trainee charm at +5 is somebody's
 * enhancement work and is priced by the market like anything else.
 */
export const TRAINEE_SHOP_PRICE = 250_000;

const TASK_CRYSTAL = '/items/task_crystal';

/**
 * Production cost and chain time memos. Both depend on market prices and on the
 * player's buff state (artisan tea and drink concentration change what a recipe
 * consumes), so an entry is only good for the price feed *and* the gear/drink
 * state it was computed against: each entry carries the versions it saw, and an
 * update just bumps a version — O(1) instead of emptying both maps — so every
 * older entry misses on its next read and is recomputed (and overwritten) then.
 * The price version is this module's own counter, fed by the market feed; the
 * buff version is read from dataManager, which bumps it on equipment and drink
 * slot changes, so this module needs no websocket wiring of its own and tests
 * drive invalidation by mocking the getter. The maps stay bounded by the number
 * of distinct keys, since a key is re-set rather than appended.
 */
const _costCache = new Map();
const _chainTimeCache = new Map();
/**
 * Costs worked out with a stated Artisan bonus ({@link getProductionCostDetailed}'s `artisan`). The bonus is part of
 * the key, and it moves with every Drink Concentration a search tries, so this map is emptied whenever a version
 * moves rather than left to keep an entry per bonus ever asked for.
 */
const _statedCostCache = new Map();
let _statedVersions = '';
let _priceVersion = 0;

// Optional chaining: tests and older bundles may mock dataManager without the
// getter, and a fingerprint that cannot be read simply never invalidates.
// A custom price changes what the recipe's inputs cost, and the memo's keys do not name them. An edit
// does notify the market feed (bumping the price version), but first load of the stored map does not,
// so the override store's own version is part of every entry too. A bundle or test without the store
// has no custom prices to version.
function _customVersion() {
    let custom = 0;
    let values = 0;
    try {
        custom = getCustomPriceVersion();
    } catch {
        // No override store
    }
    try {
        // The game's value map clamps and fills getPrice() without any order book moving
        values = getMarketValuesEpoch();
    } catch {
        // A suite that mocks the value module without the counter has no map to version
    }
    return `${custom}|${values}`;
}

// The market's own price version moves the moment a price does; the listener counter below moves
// only on the notification, which a burst of patches coalesces for 100 ms (and a fetch sends after
// it has loaded patches). A cost computed in that window would otherwise be stored under the old
// counter with new-price inputs, then served after the notification as if it were fresh. Both are
// kept: a stub without the version still invalidates on its listener.
function _feedVersion() {
    return `${_priceVersion}|${marketAPI?.priceVersion ?? ''}`;
}

function _buffVersion() {
    return dataManager.getBuffStateVersion?.() ?? 0;
}

// Optional chaining because this module is now imported from four bundles and from tests that
// stub the market API without a subscribe hook. Without a feed the memo simply never invalidates,
// which is correct for a caller that has no prices to invalidate against.
marketAPI?.on?.(() => {
    _priceVersion++;
});

/**
 * Price one enhancement material.
 *
 * Four callers used to each carry their own copy of these rules — trainee
 * charms are untradeable and priced flat, coins are worth their face value, and
 * a market quote with one side missing borrows the side that exists — and they
 * had already drifted apart. This is the single answer all of them ask.
 *
 * @param {string} itemHrid - Material item HRID
 * @param {'ask'|'bid'} [side='ask'] - Which side of the book to price against
 * @returns {number} Unit price in coins, or 0 when nothing is known about the item
 */
export function getEnhancementMaterialPrice(itemHrid, side = 'ask') {
    if (!itemHrid) return 0;

    // Untradeable: no market listing exists, so use the fixed value on both sides
    if (itemHrid.startsWith('/items/trainee_')) {
        return TRAINEE_SHOP_PRICE;
    }
    if (itemHrid === '/items/coin') {
        return 1;
    }

    const marketPrice = getItemPrices(itemHrid, 0);
    if (marketPrice) {
        let ask = marketPrice.ask;
        let bid = marketPrice.bid;

        // Match MCS behavior: when only one side is quoted, both sides use it.
        // A missing side reads as null, and `null < 0` is false, so testing for
        // a negative sentinel never fired: a one-sided book fell through to the
        // production-cost/vendor fallback below instead of using the quote it
        // did have. "Not a positive number" is what missing looks like.
        if (ask > 0 && !(bid > 0)) bid = ask;
        if (bid > 0 && !(ask > 0)) ask = bid;

        const price = side === 'bid' ? bid : ask;
        if (price > 0) return price;
    }

    // Fallback: what it costs to craft. Never the NPC sell price - it is a fraction of what the
    // item costs to buy, and a figure that low reads as a cheap run. No quote and no recipe is 0,
    // which every caller treats as unpriced rather than free.
    return getProductionCost(itemHrid, side) || 0;
}

/**
 * What one attempt's materials come to, and whether anything in the recipe went
 * unpriced.
 *
 * Materials are consumed on every attempt regardless of success or failure, and
 * the cost is the same at every enhancement level (`enhancementCosts` is not
 * level-indexed), so one figure serves a whole run.
 *
 * `hasMissingPrices` is the part that matters to a caller: a material nobody
 * can price contributes nothing to the sum, and a total that quietly leaves it
 * out is an under-quote, not a price. Every surface that shows the figure says
 * so rather than presenting a partial bill as a full one.
 *
 * @param {Object} itemDetails - Item details containing `enhancementCosts`
 * @param {Object} [options] - Options
 * @param {function(string, string): number} [options.priceMaterial] - Price one
 *   material; defaults to {@link getEnhancementMaterialPrice}, and exists so a
 *   caller with its own price feed (the enhancing panel reads `resolveItemPrice`)
 *   can keep it without re-implementing the tallying rules
 * @returns {{cost: number, hasCost: boolean, hasMissingPrices: boolean}} Coins per
 *   attempt, whether anything at all could be priced, and whether anything could not
 */
export function perAttemptMaterialCost(itemDetails, { priceMaterial = getEnhancementMaterialPrice } = {}) {
    if (!itemDetails?.enhancementCosts?.length) {
        return { cost: 0, hasCost: false, hasMissingPrices: false };
    }

    let cost = 0;
    let hasCost = false;
    let hasMissingPrices = false;

    for (const material of itemDetails.enhancementCosts) {
        // A material the recipe does not consume costs nothing whatever its quote, and needs none
        if (!(material.count > 0)) continue;
        const price = priceMaterial(material.itemHrid, 'ask');
        if (price > 0) {
            cost += material.count * price;
            hasCost = true;
        } else {
            hasMissingPrices = true;
        }
    }

    return { cost, hasCost, hasMissingPrices };
}

/**
 * The inflation guard on a bought item's price, as a pure function of its two quotes.
 * @param {{ask?: number|null, bid?: number|null, productionCost?: number}} inputs - Quotes
 *   (non-positive or missing reads as "no quote") and what the item costs to craft
 * @returns {number} Coins, 0 when nothing is known
 */
export function applyInflationGuard({ ask: rawAsk, bid: rawBid, productionCost = 0 }) {
    const ask = rawAsk > 0 ? rawAsk : 0;
    const bid = rawBid > 0 ? rawBid : 0;

    // If both ask and bid exist
    if (ask > 0 && bid > 0) {
        // If ask is significantly higher than bid (>30% markup), use max(bid, production)
        if (ask / bid > 1.3) {
            return Math.max(bid, productionCost);
        }
        // Otherwise use ask (normal market)
        return ask;
    }

    // If only ask exists
    if (ask > 0) {
        // If ask is inflated compared to production, use production
        if (productionCost > 0 && ask / productionCost > 1.3) {
            return productionCost;
        }
        // Otherwise use max of ask and production
        return Math.max(ask, productionCost);
    }

    // If only bid exists, use max(bid, production)
    if (bid > 0) {
        return Math.max(bid, productionCost);
    }

    // No market data - use production cost as fallback
    return productionCost;
}

/**
 * Get realistic base item price with production cost fallback
 * Matches original MWI Tools v25.0 getRealisticBaseItemPrice logic
 * @param {string} itemHrid - The item
 * @param {Object} [options] - Options
 * @param {function(string): ({ask?: number|null, bid?: number|null}|null)} [options.quoteOf] - Where the
 *   two quotes come from; defaults to the raw reconciled book (`getItemPrices`). The shared enhancement
 *   input rule injects the profit resolver's reading here
 * @returns {number} Coins, 0 when nothing is known
 */
export function getRealisticBaseItemPrice(itemHrid, { quoteOf = (hrid) => getItemPrices(hrid, 0) } = {}) {
    const marketPrice = quoteOf(itemHrid);
    return applyInflationGuard({
        ask: marketPrice?.ask,
        bid: marketPrice?.bid,
        productionCost: getProductionCost(itemHrid),
    });
}

/**
 * Calculate production cost from crafting recipe
 * Matches original MWI Tools v25.0 getBaseItemProductionCost logic
 * @param {string} itemHrid - The item
 * @param {'ask'|'bid'} [mode='ask'] - Pricing side to use for input materials
 * @param {string} [context='profit'] - Pricing context
 * @param {{type: string, bonus: number}|null} [artisan=null] - See {@link getProductionCostDetailed}
 * @returns {number} Coins per unit produced
 */
export function getProductionCost(itemHrid, mode = 'ask', context = 'profit', artisan = null) {
    return getProductionCostDetailed(itemHrid, mode, context, null, artisan).cost;
}

/**
 * getProductionCost, plus whether the bill is partial: an input (or the upgrade item) nothing could
 * price was counted as 0, so the figure is a lower bound, not a cost. An input whose own cost is a
 * partial bill makes this one partial too.
 * @param {string} itemHrid - The item
 * @param {'ask'|'bid'} [mode='ask'] - Pricing side to use for input materials
 * @param {string} [context='profit'] - Pricing context
 * @param {string|null} [artisanMode=null] - Pass ARTISAN_MATERIAL_MODE.WORST_CASE to round each input's
 *   Artisan-reduced count up per craft (a craft consumes whole units); any other value keeps the averaged count
 * @param {{type: string, bonus: number}|null} [artisan=null] - The Artisan reduction to use for one action type, at
 *   every depth of the recipe tree: a caller scoring drinks the character does not have on passes theirs. A drink
 *   works in its own skill's slots only, so crafts of any other type, and every craft when this is left out, use the
 *   drinks the character has set up for that skill
 * @returns {{cost: number, partial: boolean, direct: {cost: number, partial: boolean}}} Coins per unit produced and
 *   whether an input was unpriced; `direct` is the same without the upgrade item (left out when nothing makes it)
 */
export function getProductionCostDetailed(
    itemHrid,
    mode = 'ask',
    context = 'profit',
    artisanMode = null,
    artisan = null
) {
    const roundPerCraft = artisanMode === ARTISAN_MATERIAL_MODE.WORST_CASE;
    // Game data not loaded yet: nothing can be priced. Unpriced (cost 0, flagged partial), never a
    // throw, and not cached, so the answer is recomputed once the data arrives
    if (!dataManager.getInitClientData()) return { cost: 0, partial: true };
    // The cape setting is part of the key: a refined cape's upgrade item is priced by it
    // The pricing context is part of the key: a decompose cape base is read on that context's Sell side
    // The Iron Cow valuation is part of the key: getItemPrice answers an Iron Cow character's inputs with
    // vendor or coinify figures under it, and switching it moves no price feed, buff or custom version
    const statedArtisan = artisan ? `|${artisan.type}=${artisan.bonus}` : '';
    const cacheKey = `${itemHrid}|${mode}|${context}|${getCapeBaseValueStamp()}|${roundPerCraft ? 'whole' : 'avg'}|${getIronCowValuationMode()}${statedArtisan}`;
    const feedVersion = _feedVersion();
    const buffVersion = _buffVersion();
    const customVersion = _customVersion();
    const cache = artisan ? _statedCostCache : _costCache;
    if (artisan) {
        const versions = `${feedVersion}|${buffVersion}|${customVersion}`;
        if (versions !== _statedVersions) _statedCostCache.clear();
        _statedVersions = versions;
    }
    const cached = cache.get(cacheKey);
    if (
        cached &&
        cached.version === feedVersion &&
        cached.buffVersion === buffVersion &&
        cached.customVersion === customVersion
    ) {
        // A caller recording what its own figure is priced from (the net-worth cost cache) reads
        // this cost's inputs through the memo, not getPrice(), so it is handed them here
        marketAPI?.notePriceReads?.(cached.reads);
        return cached.value;
    }
    // The prices this cost reads, kept with it for the replay above; null (unknown) without a recorder
    const recorder = typeof marketAPI?.recordPriceReads === 'function' ? marketAPI.recordPriceReads() : null;
    // A recipe that leads back to its own output cannot be costed: unpriced, partial, never remembered
    const inProgress = `${itemHrid}|${mode}|${roundPerCraft ? 'whole' : 'avg'}${statedArtisan}`;
    if (_costing.has(inProgress)) return { cost: 0, partial: true, volatile: true };
    _costing.add(inProgress);
    let result;
    try {
        result = _computeProductionCost(itemHrid, mode, context, roundPerCraft, artisan);
    } finally {
        _costing.delete(inProgress);
        recorder?.stop();
    }
    // A figure missing only because the Task Shop valuation was not ready yet is not remembered: nothing
    // the cache watches changes when that valuation arrives
    if (result.volatile) return result;
    const reads = recorder && !recorder.wide ? recorder.keys : null;
    cache.set(cacheKey, { version: feedVersion, buffVersion, customVersion, value: result, reads });
    return result;
}

/** Items whose production cost is being worked out right now, to stop a recipe cycle */
const _costing = new Set();

function _computeProductionCost(itemHrid, mode = 'ask', context = 'profit', roundPerCraft = false, artisan = null) {
    const gameData = dataManager.getInitClientData();
    const itemDetails = gameData.itemDetailMap[itemHrid];

    if (!itemDetails || !itemDetails.name) {
        return { cost: 0, partial: false };
    }

    // Find the action whose primary output is this item
    const producer = findProducingAction(itemHrid, { primaryOnly: true, actionDetailMap: gameData.actionDetailMap });
    if (!producer) {
        return { cost: 0, partial: false };
    }

    const { action } = producer;
    const outputCount = producer.output.count || 1;
    let totalPrice = 0;
    let partial = false;
    let volatile = false;

    // Compute artisan tea reduction dynamically (same approach as material-calculator.js).
    // resolveActionContext drops a drink that is slotted but out of stock and no longer
    // buffed, matching the Missing Materials panel.
    const artisanBonus = artisan?.type === action.type ? Math.max(0, artisan.bonus) : getArtisanBonus(action.type);
    const craftArtisanMode = roundPerCraft ? ARTISAN_MATERIAL_MODE.WORST_CASE : null;
    // Units of one input a single craft consumes: averaged, or rounded up when each craft is billed whole
    const unitsPerCraft = (count) =>
        roundPerCraft && artisanBonus > 0
            ? artisanInputTotal(count, artisanBonus, 1, ARTISAN_MATERIAL_MODE.WORST_CASE)
            : count * (1 - artisanBonus);

    // Sum up input material costs (artisan tea reduces material quantities, not upgrade items)
    if (action.inputItems) {
        for (const input of action.inputItems) {
            if (input.itemHrid === '/items/coin') {
                totalPrice += unitsPerCraft(input.count);
                continue;
            }
            // Inputs are bought, so a per-side custom price must answer with its buy figure
            let inputPrice = getItemPrice(input.itemHrid, { mode, side: 'buy' }) || 0;
            if (inputPrice === 0) {
                const crafted = getProductionCostDetailed(input.itemHrid, mode, context, craftArtisanMode, artisan);
                inputPrice = crafted.cost;
                if (crafted.partial) partial = true;
                if (crafted.volatile) volatile = true;
            }
            // A Task Crystal is untradable with no recipe: it is worth the Task Tokens it is bought with
            // (an estimate, the same valuation the enhancement input rule gives it). This is what lets a
            // task badge, whose recipe is crystals plus the lower badge, be priced by what it costs to make
            if (inputPrice === 0 && input.itemHrid === TASK_CRYSTAL) {
                const tokens = taskShopTokenPrice(input.itemHrid);
                if (tokens) {
                    inputPrice = tokens.price;
                    if (tokens.partial) partial = true;
                }
                // Never cached either way: the token value moves with the profit pricing mode and the
                // chests' expected values, none of which the cache's versions track, so a cached badge
                // would keep its old cost while the crystal beside it was repriced
                volatile = true;
            }
            if (!(inputPrice > 0) && input.count > 0) partial = true;
            totalPrice += inputPrice * unitsPerCraft(input.count);
        }
    }

    const direct = { cost: totalPrice / outputCount, partial };

    // Add upgrade item cost if this is an upgrade recipe (not affected by artisan tea)
    // Use min(market, craft) so refined items reflect the cheapest way to obtain the base item
    if (action.upgradeItemHrid) {
        const upgradeMarketPrice = getItemPrice(action.upgradeItemHrid, { mode, side: 'buy' }) || 0;
        const upgradeCraft = getProductionCostDetailed(
            action.upgradeItemHrid,
            mode,
            context,
            craftArtisanMode,
            artisan
        );
        const upgradeCraftPrice = upgradeCraft.cost;
        let upgradePrice;
        if (upgradeMarketPrice > 0 && upgradeCraftPrice > 0) {
            upgradePrice = Math.min(upgradeMarketPrice, upgradeCraftPrice);
            if (upgradeCraftPrice < upgradeMarketPrice && upgradeCraft.partial) partial = true;
        } else {
            upgradePrice = upgradeMarketPrice || upgradeCraftPrice;
            if (!upgradeMarketPrice && upgradeCraft.partial) partial = true;
        }
        if (upgradeCraft.volatile) volatile = true;
        // An untradable cape has no market and no recipe: the base of a refined one is what the cape
        // setting assumes. Nothing is the player's own choice, a complete bill; a mirror with no price is not
        if (!(upgradePrice > 0) && isUntradableCape(action.upgradeItemHrid)) {
            upgradePrice = getCapeBaseValue({ mode, itemHrid: action.upgradeItemHrid, context });
        }
        if (!(upgradePrice > 0) && !baseCapeIsPlainZero(itemHrid, action.upgradeItemHrid)) partial = true;
        totalPrice += upgradePrice;
    }

    return { cost: totalPrice / outputCount, partial, direct, ...(volatile ? { volatile: true } : {}) };
}

/**
 * Get total crafting chain time for an item's upgrade path (recursive).
 * Sums base action times through the upgrade item chain, stopping when market is cheaper. Both prices are read on the
 * profit Buy side, the side the profit calculator costs the same chain on, so the time and the cost take one route.
 * @param {string} itemHrid - Item HRID to get production chain time for
 * @param {string|null} [artisanMode=null] - ARTISAN_MATERIAL_MODE.WORST_CASE picks each craft-versus-buy step
 *   from per-craft rounded costs, the route getProductionCostDetailed takes with the same mode
 * @returns {number} Total chain time in seconds (base times, no speed bonuses applied)
 */
export function getProductionChainTime(itemHrid, artisanMode = null) {
    const rounding = artisanMode === ARTISAN_MATERIAL_MODE.WORST_CASE ? 'whole' : 'avg';
    const cacheKey = `${itemHrid}|${rounding}|${getPricingMode('profit', 'buy')}`;
    const feedVersion = _feedVersion();
    const buffVersion = _buffVersion();
    const customVersion = _customVersion();
    const cached = _chainTimeCache.get(cacheKey);
    if (
        cached &&
        cached.version === feedVersion &&
        cached.buffVersion === buffVersion &&
        cached.customVersion === customVersion
    ) {
        return cached.value;
    }
    const result = _computeProductionChainTime(itemHrid, artisanMode);
    _chainTimeCache.set(cacheKey, { version: feedVersion, buffVersion, customVersion, value: result });
    return result;
}

/**
 * Whether an upgrade item is crafted rather than bought: the choice getProductionCostDetailed makes for the same
 * item on the profit Buy side.
 * @param {string} upgradeItemHrid - The upgrade item
 * @param {string|null} artisanMode - As for {@link getProductionChainTime}
 * @returns {boolean}
 */
function isUpgradeItemCrafted(upgradeItemHrid, artisanMode) {
    const mode = getPricingMode('profit', 'buy');
    const marketPrice = getItemPrice(upgradeItemHrid, { mode, side: 'buy' }) || 0;
    const craftPrice = getProductionCostDetailed(upgradeItemHrid, mode, 'profit', artisanMode).cost;
    return craftPrice > 0 && (marketPrice === 0 || craftPrice < marketPrice);
}

function _computeProductionChainTime(itemHrid, artisanMode = null) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return 0;

    const action = findProducingAction(itemHrid, {
        primaryOnly: true,
        actionDetailMap: gameData.actionDetailMap,
    })?.action;

    if (!action || !action.baseTimeCost) return 0;

    let totalTime = action.baseTimeCost / 1e9;

    if (action.upgradeItemHrid) {
        if (isUpgradeItemCrafted(action.upgradeItemHrid, artisanMode)) {
            totalTime += getProductionChainTime(action.upgradeItemHrid, artisanMode);
        }
    }

    return totalTime;
}

/**
 * Get cheapest protection item price
 *
 * Tests: item itself, mirror of protection, and specific protection items.
 *
 * `price` is null when none of the options could be priced — not 0. A zero read
 * as a price makes protection free, and the upgrade advisor duly ranked the
 * most-protected path first on an under-quote it had no basis for. Callers that
 * gate on `price > 0` are unaffected; the ones that want a number take
 * `?.price || 0` and get the same 0 they always did.
 *
 * @param {string} itemHrid - The item being enhanced
 * @param {Object} [options] - Options
 * @param {boolean} [options.includeSelf=true] - Whether a second copy of the item
 *   itself counts as protection. The savings card turns this off: it exists for
 *   untradable gear, where there is no second copy to buy at any price, and the
 *   vendor sell price the fallback would find is not an offer anyone will honour
 * @param {function(string): number} [options.priceOf] - Price one protection option; defaults to
 *   {@link getRealisticBaseItemPrice} on the raw book
 * @returns {{price: number|null, itemHrid: string|null}} The cheapest option
 */
export function getCheapestProtectionPrice(itemHrid, { includeSelf = true, priceOf = getRealisticBaseItemPrice } = {}) {
    const gameData = dataManager.getInitClientData();
    const itemDetails = gameData.itemDetailMap[itemHrid];

    // Build list of protection options: [item itself, mirror, ...specific items]
    const protectionOptions = includeSelf ? [itemHrid, '/items/mirror_of_protection'] : ['/items/mirror_of_protection'];

    // Add specific protection items if they exist
    if (itemDetails?.protectionItemHrids && itemDetails.protectionItemHrids.length > 0) {
        protectionOptions.push(...itemDetails.protectionItemHrids);
    }

    // Find cheapest option
    let cheapestPrice = Infinity;
    let cheapestItemHrid = null;
    for (const protectionHrid of protectionOptions) {
        const price = priceOf(protectionHrid);
        if (price > 0 && price < cheapestPrice) {
            cheapestPrice = price;
            cheapestItemHrid = protectionHrid;
        }
    }

    return {
        price: cheapestPrice === Infinity ? null : cheapestPrice,
        itemHrid: cheapestItemHrid,
    };
}
