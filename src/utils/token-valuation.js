/**
 * Token Valuation Utility
 * Shared logic for calculating dungeon token values
 * (Task token valuation lives in features/tasks/task-profit-calculator.js)
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import { decomposeUnitValue } from './decompose-value.js';
import { getItemPrice, getItemPriceInfo, getItemPrices, getModeBookSellPrice } from './market-data.js';
import { isPatientTickOn, patientTickPrice } from './patient-tick.js';
import { calculateValueAfterTax } from './profit-helpers.js';
import { isTesterShopEntry } from './shop-index.js';
import { testerShopEnabled } from './tester-shop.js';
import { SCROLL_TOKEN_COST } from './token-worth.js';

/** Essence a dungeon token falls back to when its shop prices nothing. */
const TOKEN_ESSENCE_MAP = {
    '/items/chimerical_token': '/items/chimerical_essence',
    '/items/sinister_token': '/items/sinister_essence',
    '/items/enchanted_token': '/items/enchanted_essence',
    '/items/pirate_token': '/items/pirate_essence',
    '/items/constellation_token': '/items/constellation_essence',
};

/**
 * Stands in for `respectModeSetting` when a caller sells for real: price each shop reward off the raw order book
 * on the side the profit pricing mode sells on (the bid, or the ask one tick better when the patient-sell tick is
 * on), counting no custom price, Iron Cow figure or value-map estimate.
 */
export const MODE_BOOK_SELL = 'modeBookSell';

/** The dungeon currency tokens; each can be valued through its own token shop. */
export const DUNGEON_TOKEN_HRIDS = new Set(Object.keys(TOKEN_ESSENCE_MAP));

/**
 * Which side of the book a token valuation quotes, from the user's settings.
 * @param {string} pricingModeSetting - Config key for the profit pricing mode
 * @param {string} respectModeSetting - Config key for whether that mode is respected
 * @returns {'ask'|'bid'}
 */
export function tokenPricingSide(pricingModeSetting, respectModeSetting) {
    // `false` in place of a setting key pins the bid outright, for a caller that promises an instant sale
    if (respectModeSetting === false) return 'bid';
    const pricingMode = config.getSettingValue(pricingModeSetting, 'hybrid');
    const respectPricingMode = config.getSettingValue(respectModeSetting, true);
    if (!respectPricingMode) return 'bid';
    // Conservative/Patient Buy sell into the bid; Hybrid/Optimistic wait for the ask
    return pricingMode === 'conservative' || pricingMode === 'patientBuy' ? 'bid' : 'ask';
}

/**
 * Calculate dungeon token value based on best shop item value.
 *
 * A token is worth the most valuable thing its own shop converts it into —
 * the same rule {@link labyrinthTokenValue} runs on, and the same one the task
 * shop uses. Three details that a naive read of the shop map gets wrong and
 * this does not: a line's token cost may sit anywhere in `costs`, not only at
 * `costs[0]`; a line can hand over several of something (`outputCount`); and a
 * line paid for with a token *and* something else says nothing clean about
 * what a token alone is worth, so it is skipped rather than credited free.
 *
 * Prices go through `getItemPrice`, so a user's custom price overrides count
 * here exactly as they do everywhere else.
 *
 * @param {string} tokenHrid - Token HRID (e.g., '/items/chimerical_token')
 * @param {string} pricingModeSetting - Config setting key for pricing mode (default: 'profitCalc_pricingMode')
 * @param {string|false} respectModeSetting - Config setting key for respect pricing mode flag (default:
 *   'expectedValue_respectPricingMode'), or `false` for an instant sale: order-book bids only, whatever
 *   the settings say
 * @param {'ask'|'bid'|null} [forcedSide] - Quote exactly this side of the book, ignoring the pricing settings
 * @returns {number|null} Value per token, or null if no data
 */
export function calculateDungeonTokenValue(
    tokenHrid,
    pricingModeSetting = 'profitCalc_pricingMode',
    respectModeSetting = 'expectedValue_respectPricingMode',
    forcedSide = null
) {
    return (
        calculateDungeonTokenValueDetail(tokenHrid, pricingModeSetting, respectModeSetting, forcedSide)?.value ?? null
    );
}

/**
 * {@link calculateDungeonTokenValue}, but also naming what the token is best
 * converted into — the shop line, or the essence when no line is priced — for
 * anywhere the figure has to be explained rather than only used.
 *
 * @param {string} tokenHrid - Token HRID (e.g., '/items/chimerical_token')
 * @param {string} pricingModeSetting - Config setting key for pricing mode
 * @param {string} respectModeSetting - Config setting key for respect pricing mode flag
 * @param {'ask'|'bid'|null} [forcedSide] - Quote exactly this side of the book, ignoring the pricing settings
 * @param {{realFirst?: boolean}} [options] - `realFirst`: the best line with a real price on that side wins over a
 *   better one the value map alone prices, which then sets the rate only when no line has a real price. For a token
 *   inside a chest, whose figure must rest on something that can really be sold
 * @returns {{value: number, itemHrid: string, via: 'shop'|'essence', estimated: boolean}|null} Coins per token and
 *   the item they come from, or null if no data. `estimated` is true when that item's price is a stand-in from the
 *   official value map (no listing, no custom price), so the token's value is an estimate too
 */
export function calculateDungeonTokenValueDetail(
    tokenHrid,
    pricingModeSetting = 'profitCalc_pricingMode',
    respectModeSetting = 'expectedValue_respectPricingMode',
    forcedSide = null,
    { realFirst = false } = {}
) {
    const gameData = dataManager.getInitClientData();
    if (!gameData) return null;

    const priceOf = tokenPriceOf(pricingModeSetting, respectModeSetting, forcedSide);

    // Only single-currency lines price a token cleanly
    const tokenShop = indexFor(gameData.shopItemDetailMap).singleCurrency.get(tokenHrid) || NO_LINES;

    const estimatedAt = (itemHrid) =>
        tokenPriceIsEstimated(itemHrid, pricingModeSetting, respectModeSetting, forcedSide);

    const best = tokenValueDetailIn(tokenShop, priceOf, tokenHrid);
    if (best) {
        const estimated = estimatedAt(best.itemHrid);
        const real =
            estimated && realFirst
                ? tokenValueDetailIn(
                      tokenShop.filter((line) => !estimatedAt(line.itemHrid)),
                      priceOf,
                      tokenHrid
                  )
                : null;
        return real ? { ...real, via: 'shop', estimated: false } : { ...best, via: 'shop', estimated };
    }

    // Nothing in the shop is priced: fall back to the token's essence
    const essenceHrid = TOKEN_ESSENCE_MAP[tokenHrid];
    const essencePrice = priceOf(essenceHrid);
    return essencePrice > 0
        ? { value: essencePrice, itemHrid: essenceHrid, via: 'essence', estimated: estimatedAt(essenceHrid) }
        : null;
}

/**
 * Whether the price {@link tokenPriceOf} returns for an item is a value-map stand-in rather than a listing or a
 * custom price. The pricers that read the raw book (an instant sale, the mode-book sell side) only ever answer
 * with a real order, so they are never estimates.
 * @param {string} itemHrid - The item that was priced
 * @param {string} pricingModeSetting - Config setting key for pricing mode
 * @param {string|false} respectModeSetting - As for {@link tokenPriceOf}
 * @param {'ask'|'bid'|null} forcedSide - As for {@link tokenPriceOf}
 * @returns {boolean}
 */
function tokenPriceIsEstimated(itemHrid, pricingModeSetting, respectModeSetting, forcedSide) {
    if (!itemHrid) return false;
    if (forcedSide === 'ask' || forcedSide === 'bid') {
        return Boolean(getItemPriceInfo(itemHrid, { mode: forcedSide })?.estimated);
    }
    if (respectModeSetting === false || respectModeSetting === MODE_BOOK_SELL) return false;
    const mode = tokenPricingSide(pricingModeSetting, respectModeSetting);
    return Boolean(getItemPriceInfo(itemHrid, { mode })?.estimated);
}

/**
 * The best coins a labyrinth token converts into at the labyrinth shop, priced
 * the way {@link calculateDungeonTokenValue} prices a dungeon token: the same
 * side of the book from the same settings, custom prices and the patient tick
 * included. Under the default Hybrid mode that is the ask — the figure the
 * labyrinth token's own tooltip shows as its best Gold/Token.
 *
 * @param {string} pricingModeSetting - Config setting key for pricing mode
 * @param {string} respectModeSetting - Config setting key for respect pricing mode flag
 * @param {'ask'|'bid'|null} [forcedSide] - Quote exactly this side of the book, ignoring the pricing settings
 * @param {{tradableOnly?: boolean}} [options] - `tradableOnly` reads only shop lines the player could sell, for a
 *   figure that must rest on a sale (a custom price on an untradable line is no sale)
 * @returns {{value: number, itemHrid: string, estimated: boolean}|null} Coins per token, the shop item, and whether
 *   that item's price is only a value-map stand-in; null when nothing is priced
 */
export function calculateLabyrinthTokenValueDetail(
    pricingModeSetting = 'profitCalc_pricingMode',
    respectModeSetting = 'expectedValue_respectPricingMode',
    forcedSide = null,
    { tradableOnly = false } = {}
) {
    const gameData = dataManager.getInitClientData();
    const shopMap = gameData?.labyrinthShopItemDetailMap;
    if (!shopMap) return null;
    const priceOf = tokenPriceOf(pricingModeSetting, respectModeSetting, forcedSide);
    const bestOf = (lines) => labyrinthTokenValueDetail(Object.fromEntries(lines), priceOf);
    let lines = Object.entries(shopMap);
    let best = null;
    if (tradableOnly) {
        lines = lines.filter(([, line]) => gameData.itemDetailMap?.[line.itemHrid]?.isTradable === true);
        // A sale figure rests on a real price while any line has one: a value-map stand-in (an unlisted
        // Explorer's Compass) sets the rate only when nothing else can
        best = bestOf(
            lines.filter(
                ([, line]) => !tokenPriceIsEstimated(line.itemHrid, pricingModeSetting, respectModeSetting, forcedSide)
            )
        );
    }
    best ||= bestOf(lines);
    if (!best) return null;
    const estimated = tokenPriceIsEstimated(best.itemHrid, pricingModeSetting, respectModeSetting, forcedSide);
    return { ...best, estimated };
}

/** The labyrinth shop's currency */
const LABYRINTH_TOKEN = '/items/labyrinth_token';

/** The Labyrinth scrolls (seals): never listed on the market, bought from the labyrinth shop with tokens. */
export const SEAL_HRIDS = new Set([
    '/items/seal_of_action_speed',
    '/items/seal_of_attack_speed',
    '/items/seal_of_cast_speed',
    '/items/seal_of_combat_drop',
    '/items/seal_of_critical_rate',
    '/items/seal_of_damage',
    '/items/seal_of_efficiency',
    '/items/seal_of_gathering',
    '/items/seal_of_gourmet',
    '/items/seal_of_processing',
    '/items/seal_of_rare_find',
    '/items/seal_of_wisdom',
]);

/** Items valued through the labyrinth shop rather than the market: the token itself and the seals */
export const LABYRINTH_VALUED_HRIDS = new Set([LABYRINTH_TOKEN, ...SEAL_HRIDS]);

/**
 * Tokens one seal costs: its own labyrinth shop line when the game data has one, else what the shop charged when this was written (SCROLL_TOKEN_COST).
 * @param {string} sealHrid - A member of SEAL_HRIDS
 * @param {Object} [shopMap] - The game's `labyrinthShopItemDetailMap`
 * @returns {number}
 */
export function sealTokenCost(sealHrid, shopMap = dataManager.getInitClientData()?.labyrinthShopItemDetailMap) {
    const line = Object.values(shopMap || {}).find((entry) => entry?.itemHrid === sealHrid);
    const cost = line?.cost?.count || 0;
    return cost > 0 ? cost / (line.outputCount || 1) : SCROLL_TOKEN_COST;
}

/**
 * What one Labyrinth Token, or one seal scroll, is worth to its owner. The token is its best shop conversion
 * ({@link calculateLabyrinthTokenValueDetail}), gross, the way {@link calculateDungeonTokenValue} is. A seal is never
 * listed, so it is what decomposing it returns: its tokens, each valued after sale tax, at the decompose success
 * rate, less the fee. Not the tokens it costs to buy. Held seals and seals inside a chest both come through here.
 *
 * @param {string} itemHrid - A member of LABYRINTH_VALUED_HRIDS
 * @param {string} [pricingModeSetting] - Config setting key for pricing mode
 * @param {string|false|null} [respectModeSetting] - Config setting key for respect pricing mode flag
 * @param {'ask'|'bid'|null} [forcedSide] - Quote exactly this side of the book
 * @param {{netOf?: (gross: number) => number}} [options] - How a seal's token is netted; the current character's
 *   market tax by default
 * @returns {{value: number, itemHrid: string, tokens: number, estimated: boolean, successRate?: number,
 *   coinCost?: number}|null} Coins per item, the shop item that sets the token's rate, and the tokens one item is (a
 *   token) or decomposes into (a seal); null for any other item or when the shop prices nothing
 */
export function calculateLabyrinthItemValue(
    itemHrid,
    pricingModeSetting = 'profitCalc_pricingMode',
    respectModeSetting = 'expectedValue_respectPricingMode',
    forcedSide = null,
    { netOf = (gross) => calculateValueAfterTax(gross) } = {}
) {
    if (!LABYRINTH_VALUED_HRIDS.has(itemHrid)) return null;
    const isSeal = itemHrid !== LABYRINTH_TOKEN;
    const token = calculateLabyrinthTokenValueDetail(pricingModeSetting, respectModeSetting, forcedSide, {
        tradableOnly: isSeal,
    });
    if (!(token?.value > 0)) return null;
    const { itemHrid: shopItemHrid, estimated } = token;
    if (!isSeal) return { value: token.value, itemHrid: shopItemHrid, tokens: 1, estimated };

    const route = decomposeUnitValue(dataManager.getItemDetails(itemHrid), (hrid) =>
        hrid === LABYRINTH_TOKEN ? netOf(token.value) : null
    );
    if (!route) return null;
    const tokens = route.outputs.find((output) => output.itemHrid === LABYRINTH_TOKEN)?.count;
    const { value, successRate, coinCost } = route;
    return { value, itemHrid: shopItemHrid, tokens, estimated, successRate, coinCost };
}

/**
 * The pricer a token valuation reads its shop lines through.
 * @param {string} pricingModeSetting - Config setting key for pricing mode
 * @param {string} respectModeSetting - Config setting key for respect pricing mode flag
 * @param {'ask'|'bid'|null} [forcedSide] - Quote exactly this book side (no patient tick), ignoring both settings
 * @returns {Function} `(itemHrid) => number|null`
 */
export function tokenPriceOf(pricingModeSetting, respectModeSetting, forcedSide = null) {
    if (forcedSide === 'ask' || forcedSide === 'bid') {
        return (hrid) => (hrid ? getItemPrice(hrid, { mode: forcedSide }) : null);
    }
    // An instant-sale caller (`false`) gets order-book bids only: a custom price or value-map
    // estimate is no bid anyone can sell into
    if (respectModeSetting === false) {
        // The raw book, so a custom override neither counts nor hides a real bid
        return (hrid) => {
            if (!hrid) return null;
            const prices = getItemPrices(hrid);
            return prices && !prices.source && !prices.bidEstimated && prices.bid > 0 ? prices.bid : null;
        };
    }
    if (respectModeSetting === MODE_BOOK_SELL) return (hrid) => (hrid ? getModeBookSellPrice(hrid) : null);
    const mode = tokenPricingSide(pricingModeSetting, respectModeSetting);
    // Following the global mode, a sale at the ask is a patient one and takes the
    // +1 tick like every other profit price. Respect switched off pins the bid,
    // an exact side, and a custom price or value estimate has no queue to jump.
    const tickable = mode === 'ask' && pricingModeSetting === 'profitCalc_pricingMode' && isPatientTickOn('sell');
    return (hrid) => {
        if (!hrid) return null;
        if (!tickable) return getItemPrice(hrid, { mode });
        const { price, source } = getItemPriceInfo(hrid, { mode });
        if (source !== 'book') return price;
        const book = getItemPrices(hrid);
        return patientTickPrice(price, 'sell', 'ask', {
            ask: book?.ask,
            bid: book?.bid,
            bidEstimated: Boolean(book?.bidEstimated),
            itemHrid: hrid,
        });
    };
}

const NO_LINES = Object.freeze([]);

/**
 * @typedef {Object} ShopLineIndex
 * @property {Map<string, Object>} firstByItem - itemHrid → the first line selling it (the test server's Tester tab excluded)
 * @property {Map<string, Object>} testerFirstByItem - itemHrid → the first Tester-tab line selling it
 * @property {Map<string, Object[]>} byCurrency - currency → lines with it among their costs, in map order
 * @property {Map<string, Object[]>} singleCurrency - currency → lines paid for with it alone, in map order
 */

/** @type {WeakMap<Object, ShopLineIndex>} shop map → its lines indexed once, so a lookup does not rescan the map */
const lineIndexes = new WeakMap();

/**
 * The lines of a shop map indexed by item sold and by currency, built once per map object. Every
 * list keeps the map's own order, so a lookup finds the same line a scan of the map always did.
 * @param {Object|null|undefined} shopMap - One of the game's shop maps
 * @returns {ShopLineIndex}
 */
function indexFor(shopMap) {
    if (!shopMap || typeof shopMap !== 'object')
        return {
            firstByItem: new Map(),
            testerFirstByItem: new Map(),
            byCurrency: new Map(),
            singleCurrency: new Map(),
        };
    let index = lineIndexes.get(shopMap);
    if (index) return index;
    index = { firstByItem: new Map(), testerFirstByItem: new Map(), byCurrency: new Map(), singleCurrency: new Map() };
    for (const [key, line] of Object.entries(shopMap)) {
        // The test server's Tester tab sells things at flat coin prices that no market ever offered; it
        // prices an item only when the player has asked for it (see tester-shop.js), so it is kept apart
        if (isTesterShopEntry(line, key)) {
            if (line?.itemHrid && !index.testerFirstByItem.has(line.itemHrid)) {
                index.testerFirstByItem.set(line.itemHrid, line);
            }
            continue;
        }
        if (line?.itemHrid && !index.firstByItem.has(line.itemHrid)) index.firstByItem.set(line.itemHrid, line);
        const costs = shopCosts(line);
        const seen = new Set();
        for (const cost of costs) {
            const currency = cost?.itemHrid;
            if (!currency || seen.has(currency)) continue;
            seen.add(currency);
            let list = index.byCurrency.get(currency);
            if (!list) index.byCurrency.set(currency, (list = []));
            list.push(line);
        }
        if (costs.length === 1 && costs[0]?.itemHrid) {
            const currency = costs[0].itemHrid;
            let list = index.singleCurrency.get(currency);
            if (!list) index.singleCurrency.set(currency, (list = []));
            list.push(line);
        }
    }
    lineIndexes.set(shopMap, index);
    return index;
}

/**
 * The first line of a shop map that sells an item.
 * @param {Object} shopMap - One of the game's shop maps
 * @param {string} itemHrid - The item
 * @returns {Object|undefined}
 */
function firstLineSelling(shopMap, itemHrid) {
    if (!shopMap) return undefined;
    // Only a real item name is indexed; anything else keeps the plain scan
    if (!itemHrid) return Object.values(shopMap).find((entry) => entry?.itemHrid === itemHrid);
    const index = indexFor(shopMap);
    return index.firstByItem.get(itemHrid) ?? (testerShopEnabled() ? index.testerFirstByItem.get(itemHrid) : undefined);
}

/**
 * A shop line's costs, whichever shape the shop keeps them in.
 *
 * The dungeon shop carries a `costs` array; the task and labyrinth shops carry a
 * single `cost` (task shop verified live 2026-10-15). Same idea, two spellings.
 *
 * @param {Object} line - A shop line
 * @returns {Array<{itemHrid: string, count: number}>}
 */
export function shopCosts(line) {
    if (Array.isArray(line?.costs)) return line.costs;
    if (line?.cost) return [line.cost];
    return [];
}

/**
 * The best coins one token buys, within the shop that takes it.
 *
 * A token is worth the most valuable thing its own shop converts to. Only lines
 * the market prices count — a line nobody can sell says nothing about what a
 * token is worth.
 *
 * @param {Object} shopMap - One of the game's shop maps
 * @param {Function} priceOf - `(itemHrid) => number|null`
 * @param {string} tokenHrid - The currency
 * @returns {number} Coins per token, or 0
 */
function tokenValueIn(shopMap, priceOf, tokenHrid) {
    return tokenValueDetailIn(indexFor(shopMap).byCurrency.get(tokenHrid) || NO_LINES, priceOf, tokenHrid)?.value || 0;
}

/**
 * {@link tokenValueIn}, with the shop item the best value comes from.
 * @param {Iterable<Object>} lines - The shop lines to read, in map order
 * @param {Function} priceOf - `(itemHrid) => number|null`
 * @param {string} tokenHrid - The currency
 * @returns {{value: number, itemHrid: string}|null} Best coins per token, or null
 */
function tokenValueDetailIn(lines, priceOf, tokenHrid) {
    let best = null;

    for (const line of lines) {
        const cost = shopCosts(line).find((entry) => entry?.itemHrid === tokenHrid);
        if (!(cost?.count > 0)) continue;

        const price = priceOf(line.itemHrid);
        if (!(price > 0)) continue;

        const perToken = (price * (line.outputCount || 1)) / cost.count;
        if (!best || perToken > best.value) best = { value: perToken, itemHrid: line.itemHrid };
    }
    return best;
}

/**
 * What a shop charges for something, in coins.
 *
 * Some equipment is never listed on the market at all — capes drop, and are
 * otherwise bought from a shop for tokens. A market-only reading says such a
 * piece cannot be had at any price, which is the opposite of true. The shop
 * knows the price; it is just quoted in a currency that needs converting, and a
 * token converts at whatever the best line in its own shop is worth.
 *
 * @param {string} itemHrid - The item
 * @param {Array<Object>} shopMaps - The game's shop maps, in preference order
 * @param {Function} priceOf - `(itemHrid) => number|null`, a market ask
 * @returns {number|null} Coins, or null when no shop sells it for anything priceable
 */
export function shopPurchasePrice(itemHrid, shopMaps, priceOf) {
    for (const shopMap of shopMaps || []) {
        const line = firstLineSelling(shopMap, itemHrid);
        const costs = shopCosts(line);
        if (!costs.length) continue;

        let total = 0;
        let priced = true;

        for (const cost of costs) {
            const each =
                cost?.itemHrid === '/items/coin'
                    ? 1
                    : priceOf(cost?.itemHrid) || tokenValueIn(shopMap, priceOf, cost?.itemHrid);
            // One unpriceable currency makes the whole line unpriceable rather
            // than cheap, the same rule the rest of this file runs on
            if (!(each > 0) || !(cost?.count > 0)) {
                priced = false;
                break;
            }
            total += each * cost.count;
        }

        if (priced && total > 0) return total / (line.outputCount || 1);
    }
    return null;
}

/**
 * {@link shopPurchasePrice} with every currency valued the way the profit pricing mode
 * values a sale: a dungeon token through its own shop at the mode's side, anything else
 * at the profit sell price. This is the reading the treasure tracker prices a shop-only
 * piece with, so a cape's cost agrees wherever it is shown. No tax is added.
 *
 * @param {string} itemHrid - The item
 * @param {Array<Object>} shopMaps - The game's shop maps, in preference order
 * @returns {number|null} Coins, or null when nothing prices it
 */
export function shopPurchasePriceByMode(itemHrid, shopMaps) {
    return shopPurchasePrice(itemHrid, shopMaps, (hrid) =>
        hrid ? (calculateDungeonTokenValue(hrid) ?? getItemPrice(hrid, { context: 'profit', side: 'sell' })) : null
    );
}

/**
 * The best coins a labyrinth token can be turned into.
 *
 * Labyrinth rewards are bought with tokens, and a token is worth whatever the
 * most valuable thing in its shop converts to. Only tradable shop lines count —
 * a shop line nobody can sell prices a token at nothing, which would then price
 * every reward at nothing.
 *
 * @param {Object} shopMap - The game's `labyrinthShopItemDetailMap`
 * @param {Function} priceOf - `(itemHrid) => number|null`
 * @returns {number} Coins per token, or 0 when nothing in the shop is priced
 */
export function labyrinthTokenValue(shopMap, priceOf) {
    return labyrinthTokenValueDetail(shopMap, priceOf)?.value || 0;
}

/**
 * {@link labyrinthTokenValue}, but also saying which shop line produced the
 * best conversion — needed anywhere the value has to be explained ("via
 * Labyrinth Refinement Shard"), not just used.
 *
 * @param {Object} shopMap - The game's `labyrinthShopItemDetailMap`
 * @param {Function} priceOf - `(itemHrid) => number|null`
 * @returns {{value: number, itemHrid: string}|null} The best per-token value
 *   and the item it comes from, or null when nothing in the shop is priced
 */
export function labyrinthTokenValueDetail(shopMap, priceOf) {
    let best = null;

    for (const line of Object.values(shopMap || {})) {
        const cost = line?.cost?.count || 0;
        if (!(cost > 0)) continue;

        const price = priceOf(line.itemHrid);
        if (!(price > 0)) continue;

        // One token can buy several of something, and the shop says so
        const perToken = (price * (line.outputCount || 1)) / cost;
        if (!best || perToken > best.value) best = { value: perToken, itemHrid: line.itemHrid };
    }
    return best;
}

/**
 * What a labyrinth reward is worth, through the tokens it costs.
 *
 * Scrolls and seals never appear on the market — they are bought from the
 * labyrinth shop and used — so a market-only reading prices them at nothing and
 * leaves them out of a chest's contents entirely. They cost tokens, and tokens
 * have a value, so they have one.
 *
 * @param {string} itemHrid - The reward
 * @param {Object} shopMap - The game's `labyrinthShopItemDetailMap`
 * @param {Function} priceOf - `(itemHrid) => number|null`
 * @returns {number|null} Coins, or null when it is not a labyrinth reward
 */
export function labyrinthRewardValue(itemHrid, shopMap, priceOf) {
    const line = Object.values(shopMap || {}).find((entry) => entry?.itemHrid === itemHrid);
    const cost = line?.cost?.count || 0;
    if (!(cost > 0)) return null;

    const perToken = labyrinthTokenValue(shopMap, priceOf);
    if (!(perToken > 0)) return null;

    return (perToken * cost) / (line.outputCount || 1);
}
