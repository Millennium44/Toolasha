/**
 * Item finder: every one-step way of getting an item, priced the way the rest of the script prices it.
 *
 * Given an item, this lists its routes: buying it (market, coin shop, token shop), making it (each
 * recipe), gathering it, transmuting or decomposing something into it, opening a container that holds
 * it, and the combat zones that drop it. Each route is one step: its inputs are bought, never made in
 * turn, and a container is bought, never farmed (multi-step chains are a later phase).
 *
 * Every figure comes from the calculator the rest of the script already uses, so the finder and a
 * tooltip never disagree about the same item:
 * - market: `getItemPriceInfo` on the player's Buy side (profit pricing mode, patient tick); a buy is
 *   never taxed. A value-map estimate is no order anyone can fill, so it leaves the row incomplete.
 * - craft: `profitCalculator.calculateProfit` per recipe (materials and drinks on the Buy side).
 * - gather: `calculateGatheringProfit` through the Collection Optimizer's `gatherRoute`, including an action
 *   whose drop Processing turns into the item (Milk into Cheese); with no Processing chance that row is locked.
 * - transmute: the calculator's setups through the optimizer's `transmuteSetups`.
 * - decompose: `calculateDecomposeProfit` per setup, the same basis (`alchemyRunBasis`) transmute uses.
 * - container: its drop table, plus the chest key a dungeon chest takes (`getKeyUnitCost`).
 * - shop: the coin price of an entry that sells the +0 item; never the test server's Tester tab. A line paid
 *   in dungeon tokens is valued through the token's own shop (`calculateDungeonTokenValueDetail`).
 *
 * Everything a route yields besides the item is credited as it sells: the Sell side after the market
 * tax, once (`saleParts`, as the optimizer does); a crate nobody bids on is valued as its contents.
 * An output with no price leaves the credit partial and the row says so. An input with no price makes
 * the row incomplete: it shows no total and never sorts as the cheapest.
 *
 * Combat zones are listed from the same discovery Seek uses, and nothing is simulated here.
 */

import dataManager from '../../core/data-manager.js';
import profitCalculator from './profit-calculator.js';
import alchemyProfitCalculator from './alchemy-profit-calculator.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import {
    createBuyQuote,
    gatherRoute,
    realizedSalePrice,
    saleParts,
    setupIsBuyable,
    transmuteSetups,
    craftBonus,
} from '../collection/collection-optimizer.js';
import { getItemPriceInfo, getPricingMode } from '../../utils/market-data.js';
import { getCustomPrice } from '../settings/custom-price-overrides.js';
import { isIronCowCharacter, getIronCowValue, getIronCowValuationMode } from '../../utils/ironcow-valuation.js';
import { canStartAction } from '../../utils/efficiency.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { GATHERING_TYPES } from '../../utils/profit-constants.js';
import { getDrinkConcentration, parseTeaSkillLevelBonus } from '../../utils/tea-parser.js';
import { alchemyRunBasis } from '../../utils/self-use-alchemy.js';
import { shopEntriesFor, isTesterShopEntry } from '../../utils/shop-index.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { getKeyUnitCost } from '../../utils/key-cost.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { DUNGEON_TOKEN_HRIDS, calculateDungeonTokenValueDetail } from '../../utils/token-valuation.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';

const COIN_HRID = '/items/coin';

/** Why an Iron Cow's market-priced route shows no cost: it never buys or sells on the market */
export const IRON_COW_UNPRICED = 'Iron Cow: no market prices';

/** Why an Iron Cow's alchemy route shows no cost: each setup needs a catalyst or tea it has no way to get */
export const IRON_COW_NO_SETUP = 'Iron Cow: every setup needs a catalyst or tea it cannot buy';
const INVENTORY_LOCATION = '/item_locations/inventory';

/** Route kinds, in the order the filter chips show them */
export const ROUTE_KINDS = Object.freeze(['buy', 'shop', 'craft', 'gather', 'alchemy', 'container']);

/** Chip and row labels */
export const KIND_LABELS = Object.freeze({
    buy: 'Buy',
    shop: 'Shop',
    craft: 'Craft',
    gather: 'Gather',
    alchemy: 'Alchemy',
    container: 'Chest',
    combat: 'Combat',
});

/**
 * Average of a drop's count range times its chance: the expected units one roll gives.
 * @param {{minCount?: number, maxCount?: number, dropRate?: number}} drop
 * @returns {number}
 */
export function expectedUnits(drop) {
    const min = Number(drop?.minCount) || 0;
    const max = Number.isFinite(Number(drop?.maxCount)) ? Number(drop.maxCount) : min;
    return ((min + max) / 2) * (Number(drop?.dropRate) || 0);
}

/**
 * A collection-optimizer source route turned into figures per unit of one target: what the route
 * spends (its `cost`, coins paid back already off), what its other outputs sell for, the net, and
 * the time. The target is kept, never sold, so its own sale is not credited.
 * @param {Object} route - From `gatherRoute`, `transmuteRoute` or {@link decomposeRoute}
 * @param {string} targetHrid
 * @returns {{yieldPerSource: number, gross: number, credit: number, net: number, seconds: number}|null} Null
 *   when the route does not yield the target
 */
export function perTarget(route, targetHrid) {
    const yieldPerSource = Number(route?.yields?.get?.(targetHrid)) || 0;
    if (!(yieldPerSource > 0)) return null;
    let creditPerSource = 0;
    for (const [hrid, entry] of route.kept || []) {
        if (hrid === targetHrid) continue;
        creditPerSource += (Number(entry?.perSource) || 0) * (Number(entry?.unit) || 0);
    }
    const gross = (Number(route.cost) || 0) / yieldPerSource;
    const credit = creditPerSource / yieldPerSource;
    return {
        yieldPerSource,
        gross,
        credit,
        net: gross - credit,
        seconds: (Number(route.seconds) || 0) / yieldPerSource,
    };
}

/**
 * Whether any output of a route other than the target itself has no sale price, so its credit is
 * partial. The target is kept, never sold, so a target with no bid does not make the credit partial.
 * @param {Object} route - A source route with `yields`
 * @param {string} targetHrid
 * @param {(hrid: string) => Array<Object>|null} sell - `saleParts` for one unit
 * @returns {boolean}
 */
export function creditIsPartial(route, targetHrid, sell) {
    for (const hrid of route?.yields?.keys?.() || []) {
        if (hrid === targetHrid || hrid === COIN_HRID) continue;
        if (!sell(hrid)) return true;
    }
    return false;
}

/**
 * Whether an item's Sell side is only a value-map estimate, so {@link realizedSalePrice} credits it as 0
 * (nobody is quoting that side, deliberately: the Collection Optimizer relies on it). Mirrors that
 * function's own test, so the finder can say a credit leaves such an item out without changing the shared
 * return shape. A container is not unquoted: it is valued as its contents instead.
 * @param {string} hrid
 * @param {(hrid: string) => boolean} isContainer
 * @returns {boolean}
 */
export function isUnquotedSale(hrid, isContainer = () => false) {
    if (hrid === COIN_HRID || isContainer(hrid)) return false;
    const info = getItemPriceInfo(hrid, { context: 'profit', side: 'sell' });
    return Boolean(info) && info.price !== null && info.price !== undefined && Boolean(info.estimated);
}

/**
 * Whether any output a route credits (the target excluded: it is kept) is sold at 0 because only an
 * estimate prices it, so the row's net cost is an upper bound. Looks through opened crates to their contents.
 * @param {Iterable<string>} hrids - The outputs the route yields
 * @param {string} targetHrid
 * @param {(hrid: string) => Array<Object>|null} sell - `saleParts` for one unit
 * @param {(hrid: string) => boolean} unquoted - {@link isUnquotedSale} for the character
 * @returns {boolean}
 */
export function creditHasUnquoted(hrids, targetHrid, sell, unquoted) {
    for (const hrid of hrids || []) {
        if (hrid === targetHrid || hrid === COIN_HRID) continue;
        for (const part of sell(hrid) || []) {
            if (part.itemHrid === COIN_HRID || part.unit === null || part.unit === undefined) continue;
            if (part.itemHrid !== targetHrid && unquoted(part.itemHrid)) return true;
        }
    }
    return false;
}

/**
 * Decomposing a bought item S, as a source route in the optimizer's shape ({@link perTarget} reads it).
 * Each attempt consumes S, as the calculator charges it; on success it pays S's `decomposeItems`; every
 * attempt also rolls the alchemy-wide bonus drops (essences, rare finds), which are credited.
 * @param {string} sourceHrid - S
 * @param {Object|null} result - `calculateDecomposeProfit(S)` or one of its candidate setups
 * @param {Array<{itemHrid: string, count: number}>} outputs - S's `alchemyDetail.decomposeItems`
 * @param {Object} opts
 * @param {number} opts.buy - What one S costs
 * @param {(hrid: string) => Array<Object>|null} opts.sell - `saleParts` for one unit of an output
 * @returns {Object|null}
 */
export function decomposeRoute(sourceHrid, result, outputs, { buy, sell }) {
    const basis = alchemyRunBasis(result);
    if (!basis || !Array.isArray(outputs) || !(buy > 0)) return null;
    const { actionsPerHour, bulk, successRate, overheadPerHour } = basis;
    const unitsPerHour = actionsPerHour * bulk;
    const yields = new Map();
    const add = (hrid, units) => {
        if (!hrid || !(units > 0)) return;
        yields.set(hrid, (yields.get(hrid) || 0) + units);
    };
    for (const output of outputs) add(output?.itemHrid, (Number(output?.count) || 0) * successRate);
    for (const drop of result?.dropRevenues || []) {
        if (!drop?.itemHrid || !(drop.isEssence || drop.isRare)) continue;
        add(drop.itemHrid, (Number(drop.dropsPerHour) || 0) / unitsPerHour);
    }
    if (yields.size === 0) return null;
    const kept = new Map();
    let coins = 0;
    let partlyUnpriced = false;
    for (const [hrid, units] of yields) {
        const parts = sell(hrid);
        if (!parts) {
            partlyUnpriced = true;
            continue;
        }
        for (const part of parts) {
            const added = units * part.units;
            if (part.itemHrid === COIN_HRID) {
                coins += added * part.unit;
            } else if (part.unit !== null && part.unit !== undefined) {
                const have = kept.get(part.itemHrid);
                kept.set(part.itemHrid, { perSource: (have?.perSource || 0) + added, unit: part.unit });
            }
        }
    }
    return {
        route: 'decompose',
        sourceHrid,
        cost: buy + overheadPerHour / unitsPerHour - coins,
        seconds: 3600 / unitsPerHour,
        yields,
        kept,
        partlyUnpriced,
    };
}

/**
 * What a quantity of a row comes to: the net per item times the units, with a bought input re-priced
 * for that many (up the order book the player has seen, within a week's volume, as the Collection
 * Optimizer prices a bought source). Time is per item times the units; unknown stays unknown.
 *
 * A recipe's ingredients the player already holds are not bought: the total is the cash still to spend, each
 * held unit taken off at the price the row charged it, and `held` lists what is used (one pool per item, so
 * two lines of one ingredient never spend the same stack twice). Their value is consumed, not paid; the panel
 * says so. A row that is incomplete stays so even when its unpriced ingredient is held.
 * @param {Object} row - A route row
 * @param {number} need - Units still needed
 * @param {Function|null} quote - `createBuyQuote()`
 * @param {((hrid: string) => number)|null} [heldOf] - +0 copies of an item in the inventory
 * @returns {{total: number|null, seconds: number|null, note: string|null,
 *   held: Array<{itemHrid: string, units: number, value: number}>}}
 */
export function evaluateRow(row, need, quote = null, heldOf = null) {
    const seconds = row.secondsPerItem === null || row.secondsPerItem === undefined ? null : row.secondsPerItem * need;
    if (!row.perItem || row.incomplete || row.locked) return { total: null, seconds, note: null, held: [] };
    if (!(need > 0)) return { total: 0, seconds: 0, note: null, held: [] };
    let total = row.perItem.net * need;
    const held = [];
    if (heldOf && Array.isArray(row.inputs)) {
        const pool = new Map();
        for (const input of row.inputs) {
            const have = pool.has(input.itemHrid)
                ? pool.get(input.itemHrid)
                : Math.max(0, Number(heldOf(input.itemHrid)) || 0);
            const units = Math.min(have, input.unitsPerItem * need);
            pool.set(input.itemHrid, have - units);
            if (!(units > 0)) continue;
            total -= units * input.unitPrice;
            const seen = held.find((entry) => entry.itemHrid === input.itemHrid);
            if (seen) {
                seen.units += units;
                seen.value += units * input.unitPrice;
            } else held.push({ itemHrid: input.itemHrid, units, value: units * input.unitPrice });
        }
    }
    const done = (result) => ({ ...result, held });
    let note = null;
    const purchase = row.purchase;
    // A buy order on the bid waits for sellers at its own price: every unit costs the bid, and the wait is
    // what is unknown (the time column says so). Walking the asks would price it as a buy-now order
    if (purchase?.waits) return done({ total, seconds, note: 'buy order: fills as sellers come' });
    if (quote && purchase?.hrid && purchase.ask > 0 && purchase.perItem > 0) {
        const units = purchase.perItem * need;
        const result = quote({ hrid: purchase.hrid, ask: purchase.ask }, units);
        if (result && !result.feasible) {
            return done({
                total: null,
                seconds,
                note: result.unpriced ? 'more than the order book shows' : 'more than the market trades in a week',
            });
        }
        if (result && Number.isFinite(result.gold)) {
            const extra = result.gold - units * purchase.ask;
            total += extra;
            if (extra > 0.5) note = 'priced up the order book';
        }
    }
    return done({ total, seconds, note });
}

/**
 * The player's Buy side for an item when a real order (or their own custom price) stands behind it: a
 * value-map estimate is no order anyone can fill. `waits` is a buy order on the bid, which fills only as
 * sellers come, so its time is unknown and it is never walked up the asks.
 * @param {string} hrid
 * @returns {{price: number, waits: boolean}|null}
 */
export function liveBuy(hrid) {
    const info = getItemPriceInfo(hrid, { context: 'profit', side: 'buy', marketQuote: true });
    if (!info || info.estimated || !['book', 'custom'].includes(info.source) || !(info.price > 0)) return null;
    return { price: info.price, waits: info.source === 'book' && getPricingMode('profit', 'buy') === 'bid' };
}

/**
 * What an item with no usable order is missing, in the Buy side's own terms: a player buying at the bid is
 * waiting for a seller to fill a buy order, so the thing absent is a bid, not a sell order.
 * @returns {string} 'no live sell order' (Buy side on the ask or a custom price) or 'no live buy order (bid)'
 */
function noLiveOrder() {
    return getPricingMode('profit', 'buy') === 'bid' ? 'no live buy order (bid)' : 'no live sell order';
}

/**
 * The quote a page of rows shares: each bought input's book and weekly volume read once. None for an
 * Iron Cow, which never buys.
 * @returns {Function|null}
 */
export function createFinderQuote() {
    return isIronCowCharacter() ? null : createBuyQuote();
}

/**
 * Rank rows for display. Locked and incomplete rows always come after priced ones, whatever the sort:
 * a route that cannot be taken is neither the cheapest nor the fastest. `cost` sorts by total (net per
 * item when there is no total), `time` by seconds; unknown sorts last.
 * @param {Array<Object>} rows - Rows with their `evaluation`
 * @param {'cost'|'time'} sort
 * @returns {Array<Object>} A new array
 */
export function sortRows(rows, sort = 'cost') {
    const tier = (row) =>
        row.locked ? 2 : row.evaluation?.total === null || row.evaluation?.total === undefined ? 1 : 0;
    const value = (row) => {
        const figure =
            sort === 'time'
                ? row.evaluation?.seconds
                : (row.evaluation?.total ?? (row.incomplete || row.locked ? null : row.perItem?.net));
        return Number.isFinite(figure) ? figure : Infinity;
    };
    // Infinity for anything unknown, compared without subtracting (Infinity - Infinity is NaN)
    const compare = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
    const net = (row) =>
        Number.isFinite(row.perItem?.net) && !row.incomplete && !row.locked ? row.perItem.net : Infinity;
    return [...rows].sort(
        (a, b) =>
            compare(tier(a), tier(b)) ||
            compare(value(a), value(b)) ||
            // Equal totals (nothing left to buy makes every total 0): the cheaper per item first
            compare(net(a), net(b))
    );
}

/**
 * How many +0 copies of an item sit in the inventory.
 * @param {Array<Object>|null} characterItems
 * @param {string} itemHrid
 * @returns {number}
 */
export function ownedCount(characterItems, itemHrid) {
    let total = 0;
    for (const entry of characterItems || []) {
        if (entry?.itemHrid !== itemHrid) continue;
        if ((Number(entry.enhancementLevel) || 0) !== 0) continue;
        if (entry.itemLocationHrid && entry.itemLocationHrid !== INVENTORY_LOCATION) continue;
        total += Number(entry.count) || 0;
    }
    return total;
}

/**
 * The combat zones that drop an item, one entry per zone with its tiers.
 * @param {string} itemHrid
 * @param {Object} gameData - init_client_data
 * @returns {Array<{zoneHrid: string, name: string, tiers: number[], isDungeon: boolean}>}
 */
export function combatZonesFor(itemHrid, gameData) {
    const byZone = new Map();
    for (const { zoneHrid, difficultyTier, name } of zonesDroppingItem(itemHrid, gameData)) {
        if (!byZone.has(zoneHrid)) {
            byZone.set(zoneHrid, {
                zoneHrid,
                name,
                tiers: [],
                isDungeon: Boolean(gameData?.actionDetailMap?.[zoneHrid]?.combatZoneInfo?.isDungeon),
            });
        }
        byZone.get(zoneHrid).tiers.push(difficultyTier);
    }
    return [...byZone.values()];
}

/**
 * The shop entries that sell the +0 item, Tester tab never included (its prices are not the game's).
 * @param {Object|null} shopMap - `shopItemDetailMap`
 * @param {string} itemHrid
 * @returns {Array<{coins: number|null, units: number, costs: Array<{itemHrid: string, count: number}>}>}
 */
export function shopOffers(shopMap, itemHrid) {
    const offers = [];
    for (const [key, entry] of shopEntriesFor(shopMap, itemHrid)) {
        if (isTesterShopEntry(entry, key)) continue;
        if (!entry?.costs?.length) continue;
        if ((Number(entry.enhancementLevel) || 0) > 0) continue;
        const units = Number(entry.outputCount) > 0 ? Number(entry.outputCount) : 1;
        const coinOnly = entry.costs.every((cost) => cost.itemHrid === COIN_HRID);
        offers.push({
            coins: coinOnly ? entry.costs.reduce((sum, cost) => sum + (Number(cost.count) || 0), 0) : null,
            units,
            costs: entry.costs.map((cost) => ({ itemHrid: cost.itemHrid, count: Number(cost.count) || 0 })),
        });
    }
    return offers;
}

/**
 * Build every route row for one item. Async (the calculators are) and sliced so the page stays
 * responsive; `cancelled()` is checked after every await, and a cancelled build returns null.
 * @param {string} itemHrid
 * @param {Object} [opts]
 * @param {() => boolean} [opts.cancelled]
 * @returns {Promise<{rows: Array<Object>, combat: Array<Object>, ironCow: boolean, tradable: boolean,
 *   ironCowValuation: 'market'|'vendor'|'best'}|null>} `ironCowValuation` is 'market' for a character that is not Iron Cow
 */
export async function findItemRoutes(itemHrid, { cancelled = () => false } = {}) {
    const gameData = dataManager.getInitClientData?.();
    const itemDetailMap = gameData?.itemDetailMap || {};
    const target = itemDetailMap[itemHrid];
    if (!target) return { rows: [], combat: [], ironCow: false, tradable: false, ironCowValuation: 'market' };
    const nameOf = (hrid) => itemDetailMap[hrid]?.name || hrid.split('/').pop().replace(/_/g, ' ');
    const ironCow = isIronCowCharacter();
    // What an Iron Cow's items are worth to it: 'market' means nothing it could actually be paid
    const valuation = ironCow ? getIronCowValuationMode() : 'market';
    // A price an Iron Cow can stand behind: one the player typed in for that side, else the vendor or coinify
    // value it chose (the order getItemPriceInfo resolves them in); a market price is not one
    const offMarketPrice = (hrid, side = 'sell') =>
        ironCow ? (getCustomPrice(hrid, 0, side) ?? getIronCowValue(hrid)?.price ?? null) : null;
    // Whether any of these outputs is credited at such a price (the target is kept, coins are not a choice)
    // An Iron Cow cannot buy an input: it counts one it holds or can craft at its vendor/coinify value, and any
    // one at a price the player typed in. An input valued only at vendor, with none held and no recipe, is out of reach
    const inputPrice = (hrid) => {
        const custom = getCustomPrice(hrid, 0, 'buy');
        if (custom !== null && custom !== undefined) return custom;
        return heldCount(hrid) > 0 || profitCalculator.findProductionAction?.(hrid)
            ? offMarketPrice(hrid, 'buy')
            : null;
    };
    const hasChosenCredit = (hrids) =>
        [...hrids].some((hrid) => hrid !== itemHrid && hrid !== COIN_HRID && offMarketPrice(hrid, 'sell') !== null);
    const tradable = target.isTradable === true;
    const rows = [];

    // A source is bought at the player's Buy side, and only from a real order (or their own custom price):
    // a value-map estimate has no order behind it, and an Iron Cow never uses the market
    const buyable = (hrid) => (ironCow ? null : liveBuy(hrid));
    const coinOffer = (hrid) => {
        let best = null;
        for (const offer of shopOffers(gameData.shopItemDetailMap, hrid)) {
            if (offer.coins > 0 && (best === null || offer.coins / offer.units < best))
                best = offer.coins / offer.units;
        }
        return best;
    };
    // The cheaper of the market and the coin shop, and which it is
    const sourcePrice = (hrid) => {
        const market = buyable(hrid);
        const shop = coinOffer(hrid);
        if (shop !== null && (market === null || shop <= market.price))
            return { price: shop, from: 'shop', waits: false };
        if (market !== null) return { price: market.price, from: 'market', waits: market.waits };
        return null;
    };

    const containerDrops = (hrid) => gameData.openableLootDropMap?.[hrid] ?? null;
    const isContainer = (hrid) => Array.isArray(containerDrops(hrid)) && containerDrops(hrid).length > 0;
    const sales = new Map();
    // An Iron Cow sells nothing on the market: an output is credited at its vendor/coinify value when the
    // player chose one (no tax: no market), else not at all, and a crate nobody values is opened for its contents
    const saleOf = (hrid) => {
        if (hrid === COIN_HRID) return 1;
        return ironCow ? offMarketPrice(hrid, 'sell') : realizedSalePrice(hrid, isContainer);
    };
    const unquoted = (hrid) => !ironCow && isUnquotedSale(hrid, isContainer);
    const sell = (hrid) => {
        if (!sales.has(hrid)) sales.set(hrid, saleParts(hrid, { saleOf, containerDrops }));
        return sales.get(hrid);
    };

    // Market
    if (!ironCow && tradable) {
        const live = liveBuy(itemHrid);
        // A Buy side on the bid is an order that waits for a seller: how long is not known
        const waits = Boolean(live?.waits);
        rows.push({
            kind: 'buy',
            label: 'Market',
            detail: live ? (waits ? 'buy order (bid)' : 'buy now (ask)') : null,
            incomplete: live ? null : noLiveOrder(),
            perItem: live ? { gross: live.price, credit: 0, net: live.price } : null,
            secondsPerItem: waits ? null : 0,
            purchase: live ? { hrid: itemHrid, ask: live.price, perItem: 1, waits } : null,
        });
    }

    // Shop
    for (const offer of shopOffers(gameData.shopItemDetailMap, itemHrid)) {
        if (offer.coins > 0) {
            const each = offer.coins / offer.units;
            rows.push({
                kind: 'shop',
                label: 'Shop',
                detail: offer.units > 1 ? `${offer.units} per purchase` : 'coins',
                perItem: { gross: each, credit: 0, net: each },
                secondsPerItem: 0,
            });
        } else {
            rows.push(tokenShopRow(offer, { nameOf, ironCow }));
        }
    }

    // Craft: every recipe that makes the item, locked ones listed too
    if (profitCalculator.findProductionAction?.(itemHrid)) {
        try {
            // The upgrade input is bought, not crafted first: a one-step route, with no chain time added
            const preferred = await profitCalculator.calculateProfit(itemHrid, {
                keepSellTax: true,
                upgradeItemOwned: true,
            });
            if (cancelled()) return null;
            const recipes = preferred ? [preferred] : [];
            for (const actionHrid of preferred?.productionCandidates || []) {
                if (actionHrid === preferred.actionHrid) continue;
                const alternative = await profitCalculator.calculateProfit(itemHrid, {
                    actionHrid,
                    keepSellTax: true,
                    upgradeItemOwned: true,
                });
                if (cancelled()) return null;
                if (alternative) recipes.push(alternative);
            }
            for (const data of recipes) rows.push(craftRow(data, itemHrid, { sell, nameOf, ironCow, unquoted }));
        } catch (error) {
            console.error('[ItemFinder] Craft routes failed for', itemHrid, error);
        }
    }

    // Gather: a drop of the item, or a drop Processing turns into it (Milk into Cheese)
    const actionDetailMap = gameData.actionDetailMap || {};
    const levels = new Map((dataManager.getSkills?.() || []).map((skill) => [skill.skillHrid, skill.level]));
    const processedFrom = processingSources(itemHrid, actionDetailMap);
    for (const [actionHrid, action] of Object.entries(actionDetailMap)) {
        if (!GATHERING_TYPES.includes(action?.type) || !Array.isArray(action.dropTable)) continue;
        const drops = action.dropTable.some((drop) => drop?.itemHrid === itemHrid);
        const raw = action.dropTable.find((drop) => processedFrom.has(drop?.itemHrid))?.itemHrid ?? null;
        if (!drops && !raw) continue;
        await yieldToBrowser();
        if (cancelled()) return null;
        const requirement = action.levelRequirement;
        const { equipment, drinks } = resolveActionContext(action.type);
        const have = levels.get(requirement?.skillHrid) ?? 1;
        const open =
            !requirement?.skillHrid ||
            canStartAction({
                requiredLevel: requirement.level || 1,
                skillLevel: have,
                teaSkillLevelBonus: parseTeaSkillLevelBonus(
                    action.type,
                    drinks,
                    itemDetailMap,
                    getDrinkConcentration(equipment, itemDetailMap)
                ),
            });
        // Only through Processing: the route is the gathering action with a Processing chance on it
        const viaProcessing = drops ? '' : ` · Processing ${nameOf(raw)}`;
        const base = { kind: 'gather', label: `${action.name}${viaProcessing}`, actionHrid };
        if (!open) {
            rows.push({
                ...base,
                locked: `needs level ${requirement.level} (you: ${have})`,
                perItem: null,
                secondsPerItem: null,
            });
            continue;
        }
        try {
            const profit = await calculateGatheringProfit(actionHrid, { keepSellTax: true });
            if (cancelled()) return null;
            const route = gatherRoute(actionHrid, profit, { sell });
            const figures = route ? perTarget(route, itemHrid) : null;
            if (!figures) {
                // No Processing chance in the drinks (or gear) this skill uses: the raw drop never becomes the item
                if (!drops) {
                    rows.push({
                        ...base,
                        locked: `needs a Processing chance (Processing Tea) to turn ${nameOf(raw)} into ${nameOf(itemHrid)}`,
                        perItem: null,
                        secondsPerItem: null,
                    });
                }
                continue;
            }
            const drinksUnpriced = (profit?.drinkCosts || []).some((drink) => drink?.missingPrice);
            // A drink priced only by a value-map estimate has no order behind it (the drink rows carry no
            // estimate flag, so its price is read here)
            const drinksEstimated = (drinks || [])
                .map((drink) => drink?.itemHrid)
                .filter((hrid) => hrid && !liveBuy(hrid));
            // An Iron Cow buys nothing, so its drink spend and sales are not market figures
            const incomplete = ironCow
                ? IRON_COW_UNPRICED
                : drinksUnpriced
                  ? 'a drink has no price'
                  : drinksEstimated.length > 0
                    ? `${noLiveOrder()} for ${drinksEstimated.map(nameOf).join(', ')}`
                    : null;
            rows.push({
                ...base,
                detail: `${formatYield(figures.yieldPerSource)} per action`,
                incomplete,
                estimate: !ironCow && !drinksUnpriced && drinksEstimated.length > 0 ? figures.net : undefined,
                perItem: incomplete ? null : { gross: figures.gross, credit: figures.credit, net: figures.net },
                partialCredit: !incomplete && creditIsPartial(route, itemHrid, sell),
                unquotedCredit: !incomplete && creditHasUnquoted(route.yields?.keys?.(), itemHrid, sell, unquoted),
                secondsPerItem: figures.seconds,
            });
        } catch (error) {
            console.error('[ItemFinder] Gather route failed for', actionHrid, error);
        }
    }

    // Alchemy: transmute and decompose something bought into the item
    for (const [sourceHrid, details] of Object.entries(itemDetailMap)) {
        const alchemy = details?.alchemyDetail;
        if (!alchemy || sourceHrid === itemHrid) continue;
        const transmutes =
            Array.isArray(alchemy.transmuteDropTable) &&
            Number(alchemy.transmuteSuccessRate) > 0 &&
            alchemy.transmuteDropTable.some((drop) => drop?.itemHrid === itemHrid);
        const decomposes =
            Array.isArray(alchemy.decomposeItems) && alchemy.decomposeItems.some((out) => out?.itemHrid === itemHrid);
        if (!transmutes && !decomposes) continue;
        await yieldToBrowser();
        if (cancelled()) return null;
        const bought = sourcePrice(sourceHrid);
        for (const verb of [transmutes && 'transmute', decomposes && 'decompose'].filter(Boolean)) {
            const base = {
                kind: 'alchemy',
                label: `${verb === 'transmute' ? 'Transmute' : 'Decompose'} ${nameOf(sourceHrid)}`,
                sourceHrid,
            };
            if (!bought) {
                rows.push({
                    ...base,
                    incomplete: ironCow ? IRON_COW_UNPRICED : `${nameOf(sourceHrid)} has ${noLiveOrder()}`,
                    perItem: null,
                    secondsPerItem: null,
                });
                continue;
            }
            try {
                // The calculators price the source themselves; a source only the coin shop sells has no market
                // price there, so the price chosen here goes in with it
                const opts = {
                    buy: bought.price,
                    sell,
                    inputBuyOverride: (hrid) => (hrid === sourceHrid ? bought.price : null),
                    // An Iron Cow cannot buy a catalyst or tea: a setup that needs one only the market prices
                    // is not a route it can take
                    setupAllowed: ironCow ? setupIsOffMarket(inputPrice) : undefined,
                };
                const setups = (options) =>
                    verb === 'transmute'
                        ? transmuteSetups(sourceHrid, alchemy.transmuteDropTable, options)
                        : decomposeSetups(sourceHrid, alchemy.decomposeItems, options);
                const cheapest = (routes) => {
                    let found = null;
                    for (const route of routes) {
                        const figures = perTarget(route, itemHrid);
                        if (figures && (found === null || figures.net < found.figures.net)) found = { route, figures };
                    }
                    return found;
                };
                const best = cheapest(setups(opts));
                if (!best) {
                    // Every setup needs a market-only input: no cost to show, but the time is still the player's
                    const timed = ironCow ? cheapest(setups({ ...opts, setupAllowed: undefined })) : null;
                    if (timed) {
                        rows.push({
                            ...base,
                            incomplete: IRON_COW_NO_SETUP,
                            perItem: null,
                            secondsPerItem: timed.figures.seconds,
                        });
                    }
                    continue;
                }
                const { route, figures } = best;
                // A source bought on the bid waits for sellers like the Market row does: time unknown
                const waits = bought.from === 'market' && bought.waits;
                rows.push({
                    ...base,
                    detail: `${formatYield(figures.yieldPerSource)} per ${nameOf(sourceHrid)}${bought.from === 'shop' ? ' (shop)' : ''}`,
                    perItem: { gross: figures.gross, credit: figures.credit, net: figures.net },
                    partialCredit: creditIsPartial(route, itemHrid, sell),
                    noMarketCredit: ironCow && valuation === 'market' && !hasChosenCredit(route.yields.keys()),
                    unquotedCredit: creditHasUnquoted(route.yields?.keys?.(), itemHrid, sell, unquoted),
                    secondsPerItem: waits ? null : figures.seconds,
                    purchase:
                        bought.from === 'market'
                            ? { hrid: sourceHrid, ask: bought.price, perItem: 1 / figures.yieldPerSource, waits }
                            : null,
                });
            } catch (error) {
                console.error('[ItemFinder] Alchemy route failed for', sourceHrid, error);
            }
        }
    }

    // Containers: buy one and open it
    for (const [containerHrid, drops] of Object.entries(gameData.openableLootDropMap || {})) {
        if (!Array.isArray(drops) || containerHrid === itemHrid) continue;
        const perOpen = drops
            .filter((drop) => drop?.itemHrid === itemHrid)
            .reduce((sum, drop) => sum + expectedUnits(drop), 0);
        if (!(perOpen > 0)) continue;
        rows.push(
            containerRow(containerHrid, drops, itemHrid, perOpen, {
                sourcePrice,
                sell,
                nameOf,
                ironCow,
                unquoted,
                offMarketPrice: inputPrice,
                hasChosenCredit,
                valuation,
                keyOf: (hrid) => itemDetailMap[hrid]?.openKeyItemHrid ?? null,
            })
        );
    }

    // Said only where some output is left uncredited and none is credited through a price the player chose
    for (const row of rows) if (!row.partialCredit || !row.noMarketCredit) delete row.noMarketCredit;

    const combat = combatZonesFor(itemHrid, gameData);
    return { rows, combat, ironCow, tradable, ironCowValuation: valuation };
}

/**
 * A shop line paid in dungeon tokens (Griffin Leather for 600 Chimerical Tokens), priced through the token value
 * the token tooltip and net worth use: what one token buys at its own shop's best line, on the side the pricing
 * mode reads, untaxed as those show it. That is a value, not coins spent, and the row says so. Any other currency,
 * a token nothing prices, or an Iron Cow (the value is a market price) leaves the row incomplete, never cheap; a
 * token valued only through a value-map estimate is incomplete too, with the estimate shown as one.
 * @param {{units: number, costs: Array<{itemHrid: string, count: number}>}} offer - From {@link shopOffers}
 * @param {{nameOf: Function, ironCow: boolean}} deps
 * @returns {Object} A shop row
 */
export function tokenShopRow(offer, { nameOf, ironCow = false }) {
    const paid = offer.costs.map((cost) => `${cost.count} ${nameOf(cost.itemHrid)}`).join(' + ');
    const base = {
        kind: 'shop',
        label: 'Shop',
        detail: `${paid}${offer.units > 1 ? ` for ${offer.units}` : ''}`,
        secondsPerItem: 0,
    };
    if (ironCow) return { ...base, incomplete: IRON_COW_UNPRICED, perItem: null };
    let total = 0;
    const unpriced = [];
    const estimated = [];
    const via = [];
    for (const cost of offer.costs) {
        if (cost.itemHrid === COIN_HRID) {
            total += cost.count;
            continue;
        }
        const detail = DUNGEON_TOKEN_HRIDS.has(cost.itemHrid) ? calculateDungeonTokenValueDetail(cost.itemHrid) : null;
        if (!(detail?.value > 0) || !(cost.count > 0)) {
            unpriced.push(cost.itemHrid);
            continue;
        }
        if (detail.estimated) estimated.push(cost.itemHrid);
        total += detail.value * cost.count;
        via.push(`${nameOf(cost.itemHrid)} at ${formatYield(detail.value)} (${nameOf(detail.itemHrid)})`);
    }
    if (unpriced.length > 0) {
        return { ...base, incomplete: `no value for ${unpriced.map(nameOf).join(', ')}`, perItem: null };
    }
    const each = total / offer.units;
    const valued = `tokens valued, not coins: ${via.join(', ')}`;
    if (estimated.length > 0) {
        return {
            ...base,
            detail: `${base.detail} · ${valued}`,
            incomplete: `${estimated.map(nameOf).join(', ')} valued only by an estimate`,
            estimate: each,
            perItem: null,
        };
    }
    return { ...base, detail: `${base.detail} · ${valued}`, perItem: { gross: each, credit: 0, net: each } };
}

/** The action types whose single-input recipe is a Processing conversion, as gathering-profit.js reads them */
const PROCESSING_TYPES = Object.freeze([
    '/action_types/cheesesmithing',
    '/action_types/crafting',
    '/action_types/tailoring',
]);

/**
 * The raw gathered items Processing turns into an item: Milk for Cheese, Log for Lumber. Built the way the
 * gathering calculator builds its conversion map (each processing-type action's first input to its first
 * output, a later action winning), so a raw item is listed here exactly when that calculator converts it into
 * this item. The figures still come from the calculator's `processingConversions`; this only picks actions.
 * @param {string} itemHrid
 * @param {Object} actionDetailMap
 * @returns {Set<string>}
 */
export function processingSources(itemHrid, actionDetailMap) {
    const conversions = new Map();
    for (const action of Object.values(actionDetailMap || {})) {
        if (!PROCESSING_TYPES.includes(action?.type)) continue;
        const input = action.inputItems?.[0]?.itemHrid;
        const output = action.outputItems?.[0]?.itemHrid;
        if (input && output) conversions.set(input, output);
    }
    const sources = new Set();
    for (const [input, output] of conversions) if (output === itemHrid) sources.add(input);
    return sources;
}

/**
 * Every catalyst/tea setup the calculator weighs for decomposing S, each as its own route (the way
 * the optimizer offers transmute setups); the cheapest per target is kept by the caller.
 * @param {string} sourceHrid
 * @param {Array<Object>} outputs - `decomposeItems`
 * @param {{buy: number, sell: Function}} opts
 * @returns {Array<Object>}
 */
function decomposeSetups(sourceHrid, outputs, opts) {
    const override = opts?.inputBuyOverride ?? null;
    const allowed = opts?.setupAllowed ?? (() => true);
    const listed = alchemyProfitCalculator.calculateCandidateResults?.('decompose', sourceHrid, override) ?? [];
    const candidates = (
        listed.length > 0
            ? listed.filter(setupIsBuyable)
            : [alchemyProfitCalculator.calculateDecomposeProfit(sourceHrid, 0, false, null, null, null, override)]
    ).filter((result) => !result || allowed(result));
    return candidates
        .map((result) => (result ? decomposeRoute(sourceHrid, result, outputs, opts) : null))
        .filter(Boolean);
}

/**
 * How many of an item the player holds in the bag, unenhanced.
 * @param {string} hrid
 * @returns {number} 0 also when the inventory has not loaded
 */
function heldCount(hrid) {
    return (dataManager.getInventory?.() || [])
        .filter(
            (item) =>
                item.itemHrid === hrid &&
                !(item.enhancementLevel > 0) &&
                (!item.itemLocationHrid || item.itemLocationHrid === '/item_locations/inventory')
        )
        .reduce((sum, item) => sum + (item.count || 0), 0);
}

/**
 * Whether an alchemy setup needs nothing an Iron Cow can only price at the market: its catalyst and every
 * tea it drinks have a value the player chose (vendor or coinify). A setup with neither always passes.
 * @param {(hrid: string) => number|null} offMarketPrice
 * @returns {(result: Object|null) => boolean}
 */
export function setupIsOffMarket(offMarketPrice) {
    return (result) =>
        [result?.winningCatalystHrid, ...(result?.consumableCosts ?? []).map((cost) => cost?.itemHrid)]
            .filter(Boolean)
            .every((hrid) => offMarketPrice(hrid) !== null);
}

/**
 * One recipe as a row: materials and drinks per item made (Gourmet copies divide them, efficiency
 * does not), less what its bonus drops (essence, Artisan's Crate) and Prosperity coins pay back.
 * @param {Object} data - A `calculateProfit` result
 * @param {string} itemHrid
 * @param {{sell: Function, nameOf: Function}} deps
 * @returns {Object}
 */
export function craftRow(data, itemHrid, { sell, nameOf, ironCow = false, unquoted = () => false }) {
    const details = dataManager.getActionDetails?.(data.actionHrid) ?? null;
    const base = {
        kind: 'craft',
        label: `${details?.name || nameOf(itemHrid)} · Lv ${data.baseRequirement ?? '?'}`,
        actionHrid: data.actionHrid,
        detail: (data.materialCosts || [])
            .map((m) => `${nameOf(m.itemHrid)} ×${formatYield(m.baseAmount ?? m.amount ?? 0)}`)
            .join(', '),
    };
    const open = canStartAction({
        requiredLevel: data.baseRequirement,
        skillLevel: data.skillLevel,
        teaSkillLevelBonus: data.teaSkillLevelBonus,
        actionLevelBonus: data.actionLevelBonus,
    });
    const perHour = Number(data.totalItemsPerHour);
    const secondsPerItem = perHour > 0 ? 3600 / perHour : null;
    if (!open) {
        return {
            ...base,
            locked: `needs level ${data.effectiveRequirement} (you: ${data.skillLevel})`,
            perItem: null,
            secondsPerItem,
        };
    }
    if (ironCow) return { ...base, incomplete: IRON_COW_UNPRICED, perItem: null, secondsPerItem };
    // With "craft upgrade items" on, the calculator prices an upgrade input that is cheaper to craft at its
    // craft cost (and flags it estimated, and missing when that craft bill is partial). This route buys it, so
    // it is re-priced at the live Buy side, which clears both flags; one with no live order keeps them
    const lineTotal = (data.materialCosts || []).reduce((sum, entry) => sum + (Number(entry?.totalCost) || 0), 0);
    const hourly = lineTotal > 0 ? Number(data.materialCostPerHour) / lineTotal : 0;
    let materialCostPerHour = Number(data.materialCostPerHour);
    const materials = (data.materialCosts || []).map((entry) => {
        if (!entry?.isCrafted) return entry;
        const live = liveBuy(entry.itemHrid);
        if (!live) return entry;
        const amount = Number(entry.amount) || 1;
        materialCostPerHour += (live.price - (Number(entry.askPrice) || 0)) * amount * hourly;
        return {
            ...entry,
            estimatedPrice: false,
            missingPrice: false,
            askPrice: live.price,
            totalCost: live.price * amount,
        };
    });
    const unpriced = [...materials, ...(data.teaCosts || [])].filter((entry) => entry?.missingPrice);
    if (unpriced.length > 0) {
        return {
            ...base,
            incomplete: `no price for ${unpriced.map((entry) => nameOf(entry.itemHrid)).join(', ')}`,
            perItem: null,
            secondsPerItem,
        };
    }
    // A recipe with several outputs bills its whole bench spend to this one; without pricing the
    // co-products no honest per-item split exists (the own-use tooltip line says nothing either)
    if ((details?.outputItems?.length ?? 0) > 1) {
        return { ...base, incomplete: 'makes several items; cost not split', perItem: null, secondsPerItem };
    }
    if (!(perHour > 0)) return { ...base, incomplete: 'no rate', perItem: null, secondsPerItem: null };
    const gross = (materialCostPerHour + Number(data.totalTeaCostPerHour || 0)) / perHour;
    const bonus = craftBonus(data, sell);
    let credit = (Number(data.prosperityCoinsPerHour) || 0) / perHour + (bonus?.coins || 0);
    for (const [hrid, entry] of bonus?.kept || []) {
        if (hrid === itemHrid) continue;
        credit += (Number(entry?.perSource) || 0) * (Number(entry?.unit) || 0);
    }
    // A value-map estimate is no order anyone can fill: the row is incomplete, as the Market row is for an
    // item with only an estimate, and the estimated figure is shown only as such
    // Tea rows carry no estimate flag (only `missingPrice`), so a tea's price is read for where it came from
    const estimated = [
        ...materials.filter((entry) => entry?.estimatedPrice),
        ...(data.teaCosts || []).filter(
            (entry) => entry?.itemHrid && (entry.estimatedPrice || !liveBuy(entry.itemHrid))
        ),
    ];
    if (estimated.length > 0) {
        return {
            ...base,
            incomplete: `${noLiveOrder()} for ${estimated.map((entry) => nameOf(entry.itemHrid)).join(', ')}`,
            estimate: gross - credit,
            perItem: null,
            secondsPerItem,
        };
    }
    // Units of each ingredient one item made takes, at the price the gross charged it, so a quantity can be
    // drawn from what the player holds ({@link evaluateRow}); coins are cash either way
    const inputs =
        hourly > 0
            ? materials
                  .filter((entry) => entry?.itemHrid && entry.itemHrid !== COIN_HRID && Number(entry.amount) > 0)
                  .map((entry) => ({
                      itemHrid: entry.itemHrid,
                      unitsPerItem: (Number(entry.amount) * hourly) / perHour,
                      unitPrice: Number(entry.askPrice) || 0,
                  }))
            : [];
    return {
        ...base,
        perItem: { gross, credit, net: gross - credit },
        inputs,
        partialCredit: Boolean(bonus?.partlyUnpriced),
        unquotedCredit: creditHasUnquoted(bonus?.yields?.keys?.(), itemHrid, sell, unquoted),
        secondsPerItem,
    };
}

/**
 * One container as a row: its price (and the chest key a dungeon chest takes) per expected copy of the
 * item, less what its other contents sell for.
 * @param {string} containerHrid
 * @param {Array<Object>} drops - `openableLootDropMap[containerHrid]`
 * @param {string} itemHrid
 * @param {number} perOpen - Expected copies per opening
 * @param {Object} deps
 * @returns {Object}
 */
export function containerRow(
    containerHrid,
    drops,
    itemHrid,
    perOpen,
    {
        sourcePrice,
        sell,
        nameOf,
        ironCow,
        unquoted = () => false,
        keyOf = () => null,
        offMarketPrice = () => null,
        hasChosenCredit = () => false,
        valuation = 'market',
    }
) {
    // The chest's own `openKeyItemHrid` (every dungeon chest carries one), the shared table as a fallback
    const keyHrid = keyOf(containerHrid) ?? DUNGEON_CHEST_CHEST_KEYS[containerHrid] ?? null;
    const base = {
        kind: 'container',
        label: `Open ${nameOf(containerHrid)}`,
        sourceHrid: containerHrid,
        detail: `${formatYield(perOpen)} per open${keyHrid ? ` + ${nameOf(keyHrid)}` : ''}`,
        secondsPerItem: 0,
    };
    const bought = sourcePrice(containerHrid);
    if (!bought) {
        return {
            ...base,
            incomplete: ironCow ? IRON_COW_UNPRICED : `${nameOf(containerHrid)} is not for sale`,
            perItem: null,
        };
    }
    // An Iron Cow cannot buy a key: it counts only at a value the player chose, never the market's
    const key = keyHrid ? (ironCow ? offMarketPrice(keyHrid) : getKeyUnitCost(keyHrid)) : 0;
    if (keyHrid && !(key > 0)) {
        return {
            ...base,
            incomplete: ironCow ? `Iron Cow: cannot buy ${nameOf(keyHrid)}` : `no price for ${nameOf(keyHrid)}`,
            perItem: null,
        };
    }
    let credit = 0;
    let partialCredit = false;
    for (const drop of drops) {
        if (!drop?.itemHrid || drop.itemHrid === itemHrid) continue;
        const units = expectedUnits(drop);
        if (!(units > 0)) continue;
        const parts = sell(drop.itemHrid);
        if (!parts) {
            partialCredit = true;
            continue;
        }
        for (const part of parts) {
            if (part.unit !== null && part.unit !== undefined) credit += units * part.units * part.unit;
        }
    }
    const gross = (bought.price + key) / perOpen;
    // A container bought on the bid waits for sellers like the Market row does: time unknown
    const waits = bought.from === 'market' && Boolean(bought.waits);
    return {
        ...base,
        detail: `${base.detail}${bought.from === 'shop' ? ' (shop)' : ''}`,
        perItem: { gross, credit: credit / perOpen, net: gross - credit / perOpen },
        partialCredit,
        noMarketCredit:
            ironCow &&
            valuation === 'market' &&
            !hasChosenCredit(drops.filter((drop) => expectedUnits(drop) > 0).map((drop) => drop.itemHrid)),
        unquotedCredit: creditHasUnquoted(
            drops.map((drop) => (expectedUnits(drop) > 0 ? drop.itemHrid : null)).filter(Boolean),
            itemHrid,
            sell,
            unquoted
        ),
        secondsPerItem: waits ? null : 0,
        purchase:
            bought.from === 'market' ? { hrid: containerHrid, ask: bought.price, perItem: 1 / perOpen, waits } : null,
    };
}

/**
 * A small count, readable: 2, 0.5, 0.013.
 * @param {number} value
 * @returns {string}
 */
export function formatYield(value) {
    const number = Number(value) || 0;
    if (number >= 10 || Number.isInteger(number)) return String(Math.round(number * 10) / 10);
    return String(Number(number.toPrecision(2)));
}
