/**
 * Networth Calculator
 * Calculates total character networth including:
 * - Equipped items
 * - Inventory items
 * - Market listings
 * - Houses (all 17)
 * - Abilities (equipped + others)
 * - Guild shrine levels bought (credits, and the tokens spent on them at the held-token rate)
 *
 * Tokens held in the inventory (task, dungeon, labyrinth, guild) are valued at
 * the best gold one token converts into, and listed again in a token breakdown
 * that is a view of the inventory figure, never added to the total twice.
 */

import dataManager from '../../core/data-manager.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import marketAPI from '../../api/marketplace.js';
import { explainAbilityCost } from '../../utils/ability-cost-calculator.js';
import {
    MARKET_TAX,
    COWBELL_BAG_HRID,
    COWBELL_BAG_TAX,
    floorPriceAfterTax,
    PRODUCTION_TYPES,
} from '../../utils/profit-constants.js';
import { calculateHouseBuildCost } from '../../utils/house-cost-calculator.js';
import { calculateEnhancementPath } from '../enhancement/tooltip-enhancement.js';
import { getEnhancingParams } from '../../utils/enhancement-config.js';
import { calculateTaskTokenValue } from '../tasks/task-profit-calculator.js';
import {
    calculateDungeonTokenValueDetail,
    calculateLabyrinthItemValue,
    LABYRINTH_VALUED_HRIDS,
} from '../../utils/token-valuation.js';
import { explainGuildTokenValue, isGuildTokenHrid } from '../guild/guild-token-value.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import config from '../../core/config.js';
import networthCache from './networth-cache.js';
import { benchParamsFor, usablePath, pathPartial, isCacheableEnhancementCost } from './enhancement-cost-rules.js';
import { getItemPrice, getItemPrices } from '../../utils/market-data.js';
import {
    refreshMarketValues,
    believableValueFor,
    reconcileBook,
    marketValuesMissing,
    withAbsurdAsksHeld,
} from '../../utils/market-values.js';
import { calculateItemValueBatch } from '../../utils/networth-worker-manager.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { describeChestValue } from '../../utils/chest-value-minimum.js';
import { taskShopTokenPrice, TASK_CRYSTAL_HRID } from '../../utils/task-shop-value.js';
import { getKeyUnitCost } from '../../utils/key-cost.js';
import { ironCowBook } from '../../utils/ironcow-valuation.js';
import { readValuationSignature, PRICE_SOURCE } from './networth-markers.js';
import { officialValueOverride } from '../../utils/official-value-override.js';
import { getShopCoinCost } from '../../utils/game-lookups.js';
import { validateNetworthCache } from './networth-cache-validation.js';
import { isExcluded, getExclusions, exclusionsStatus } from './networth-exclusions.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { getArtisanBonus } from '../../utils/artisan-bonus.js';
import { getCapeBaseValue, isRefinedCape, isUntradableCape, baseCapeIsPlainZero } from '../../utils/untradable-cape.js';
import { buildGoldPerCredit, priceGuildCreditCosts } from '../../utils/guild-credit-pricing.js';
import { GUILD_CREDIT_HRIDS } from '../../utils/guild-credit-hrids.js';
import { guildCreditPricingMode } from '../../utils/guild-credit-networth-side.js';
import { getCustomPriceOverrides } from '../settings/custom-price-overrides.js';

/**
 * What an enhancing cost depends on in a bench. Speed, experience and rare find move the time and the yield, not the
 * cost, so a change in one of those is no reason to doubt a price move.
 * @param {Object} params - Enhancing parameters
 * @returns {Array<*>}
 */
function benchCostInputs(params) {
    const blessed = Boolean(params.teas?.blessed ?? params.blessedTea);
    return [
        params.enhancingLevel,
        params.toolBonus,
        params.conservation || 0,
        blessed ? [params.guzzlingBonus, params.blessedTeaBonus] : null,
    ];
}

/**
 * What a run is valued on beside the settings in its signature. Two runs with the same stamps moved because prices did.
 * - `customPrices`: the player's own prices;
 * - `bench`, `capeBench`: the enhancing stats an item valued at its enhancing cost is worked out from. An untradable
 *   cape is costed on the character's own bench, everything else on the simulator's (`benchParamsFor`);
 * - `artisan`: the share of materials a craft saves, per skill, in an item valued at its crafting cost;
 * - `chests`: whether a chest counts the cowbells in it.
 * @returns {Record<string, string|null>} Each as text, null when it could not be read
 */
function readValuationStamps() {
    const read = (from) => {
        try {
            return JSON.stringify(from()) ?? null;
        } catch {
            return null;
        }
    };
    return {
        // Sorted, so a map read back in another order is the same map
        customPrices: read(() => Object.entries(getCustomPriceOverrides()).sort(([a], [b]) => (a < b ? -1 : 1))),
        bench: read(() => benchCostInputs(getEnhancingParams())),
        capeBench: read(() => {
            const held = dataManager.getCombinedData()?.characterItems || [];
            const cape = held.find((item) => isUntradableCape(item.itemHrid));
            return cape ? benchCostInputs(benchParamsFor(cape.itemHrid)) : 'none held';
        }),
        artisan: read(() => PRODUCTION_TYPES.map((type) => getArtisanBonus(type))),
        chests: read(() => config.getSetting('expectedValue_includeCowbells') === true),
    };
}

/**
 * One net worth run's gold-per-credit tables, built on first use and at most once per pricing side.
 *
 * `buildGoldPerCredit` walks the whole item map and prices every item that converts into a credit. A run
 * reads it for every held credit stack, every held guild token, the token breakdown and the shrine levels,
 * each of which used to rebuild it. The memo lives for one run only, so nothing carries a stale price or
 * pricing side into the next one; each caller still passes the side it reads at call time.
 * @returns {(mode: string) => Object} Pricing side → creditItemHrid → gold per credit
 */
function createCreditRateMemo() {
    const tables = new Map();
    return (mode) => {
        if (!tables.has(mode)) tables.set(mode, buildGoldPerCredit(mode));
        return tables.get(mode);
    };
}

/** The pricing sides the guild token valuation reads as given (it reads any other as ask) */
const GUILD_TOKEN_PRICING_SIDES = new Set(['ask', 'bid', 'average']);

/**
 * Gold per credit at a pricing side: from the run's tables when there are some, else built fresh.
 * @param {string} mode - Pricing side
 * @param {Function|null} creditRates - One run's tables, or null
 * @returns {Object} creditItemHrid → gold per credit
 */
function goldPerCreditFor(mode, creditRates) {
    return creditRates ? creditRates(mode) : buildGoldPerCredit(mode);
}

/**
 * Calculate the value of a single item
 * @param {Object} item - Item data {itemHrid, enhancementLevel, count}
 * @param {Map} priceCache - Optional price cache from getPricesBatch()
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {number} Total value in coins
 */
export async function calculateItemValue(item, priceCache = null, creditRates = null) {
    return (await calculateItemValueDetailed(item, priceCache, creditRates)).value;
}

/**
 * calculateItemValue, plus whether the value is a partial crafting bill (an input
 * nothing can price counted as 0). The value is the same either way.
 * @param {Object} item - Item data {itemHrid, enhancementLevel, count}
 * @param {Map} priceCache - Optional price cache from getPricesBatch()
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {Promise<{value: number, partial: boolean}>} Total value in coins and the partial flag
 */
export async function calculateItemValueDetailed(item, priceCache = null, creditRates = null) {
    // Every price net worth reads for itself goes through withAbsurdAsksHeld, entered per synchronous stretch.
    // networthBaseValue, the badges' reading, stays outside it
    return withAbsurdAsksHeld(() => itemValueDetailed(item, priceCache, creditRates));
}

/** {@link calculateItemValueDetailed}'s reading, inside its scope */
function itemValueDetailed(item, priceCache, creditRates) {
    const { itemHrid, enhancementLevel = 0, count = 1 } = item;
    // The enhancement-cost cache is keyed on the simulator bench; an untradable cape is costed on the
    // character's own bench, which that key does not see, so a cape is never cached
    const cacheable = isCacheableEnhancementCost(itemHrid);

    let itemValue = 0;
    let partial = false;

    // Check if high enhancement cost mode is enabled
    const useHighEnhancementCost = config.getSetting('networth_highEnhancementUseCost');
    const minLevel = config.getSetting('networth_highEnhancementMinLevel') || 13;

    // For enhanced items (1+)
    if (enhancementLevel >= 1) {
        // For high enhancement levels, use cost instead of market price (if enabled)
        const officialValue =
            useHighEnhancementCost && enhancementLevel >= minLevel
                ? officialValueOverride(itemHrid, enhancementLevel)
                : null;
        if (officialValue !== null) {
            // Official-value mode: the game's figure beats the enhancement-cost rule
            itemValue = officialValue;
        } else if (useHighEnhancementCost && enhancementLevel >= minLevel) {
            // Check cache first
            const cachedCost = cacheable ? networthCache.get(itemHrid, enhancementLevel) : null;
            if (cachedCost !== null) {
                itemValue = cachedCost;
                partial = networthCache.isPartial(itemHrid, enhancementLevel);
            } else {
                // Calculate enhancement cost (ignore market price)
                const enhancementParams = benchParamsFor(itemHrid);
                const enhancementPath = calculateEnhancementPath(itemHrid, enhancementLevel, enhancementParams, {
                    priceContext: 'networth',
                });

                // A path with an unpriced material or base is a partial bill, not a value: fall back to the
                // base item's price, as the worker does
                if (usablePath(enhancementPath)) {
                    itemValue = enhancementPath.optimalStrategy.totalCost;
                    // Partial when an input the path SELECTED is a partial crafting bill, as the path itself
                    // reports it
                    partial = pathPartial(enhancementPath);
                    // Cache the result
                    if (cacheable) networthCache.set(itemHrid, enhancementLevel, itemValue, partial);
                } else {
                    console.warn('[Networth] Enhancement calculation failed for:', itemHrid, '+' + enhancementLevel);
                    // No cost to put ahead of the market: the level's own price is the value, as below the
                    // cost rule's minimum level. Only a level nothing prices falls back to the base item
                    const levelPrice = getMarketPrice(itemHrid, enhancementLevel, priceCache, creditRates);
                    if (levelPrice > 0) {
                        itemValue = levelPrice;
                    } else {
                        ({ price: itemValue, partial } = priceWithPartial(itemHrid, 0, priceCache, creditRates));
                        // The +0 figure stands in for an enhanced piece: a floor, never a complete price. An
                        // untradable cape keeps its own rule (its fallback says whether it is partial)
                        if (cacheable) partial = true;
                    }
                }
            }
        } else {
            // Normal logic for lower enhancement levels: try market price first, then calculate
            const marketPrice = getMarketPrice(itemHrid, enhancementLevel, priceCache, creditRates);

            if (marketPrice > 0) {
                itemValue = marketPrice;
            } else {
                // No market data, calculate enhancement cost
                const cachedCost = cacheable ? networthCache.get(itemHrid, enhancementLevel) : null;
                if (cachedCost !== null) {
                    itemValue = cachedCost;
                    partial = networthCache.isPartial(itemHrid, enhancementLevel);
                } else {
                    const enhancementParams = benchParamsFor(itemHrid);
                    const enhancementPath = calculateEnhancementPath(itemHrid, enhancementLevel, enhancementParams, {
                        priceContext: 'networth',
                    });

                    // A path with an unpriced material or base is a partial bill, not a value: fall back to the
                    // base item's price, as the worker does
                    if (usablePath(enhancementPath)) {
                        itemValue = enhancementPath.optimalStrategy.totalCost;
                        partial = pathPartial(enhancementPath);
                        if (cacheable) networthCache.set(itemHrid, enhancementLevel, itemValue, partial);
                    } else {
                        console.warn(
                            '[Networth] Enhancement calculation failed for:',
                            itemHrid,
                            '+' + enhancementLevel
                        );
                        ({ price: itemValue, partial } = priceWithPartial(itemHrid, 0, priceCache, creditRates));
                        if (cacheable) partial = true;
                    }
                }
            }
        }
    } else {
        // Unenhanced items: use market price or crafting cost
        ({ price: itemValue, partial } = priceWithPartial(itemHrid, enhancementLevel, priceCache, creditRates));
    }

    return { value: itemValue * count, partial };
}

/**
 * The prices net worth should use for one item at one enhancement level.
 *
 * Honors the "Net worth value source" setting and reconciles the raw order book
 * against the game's official market value:
 *   - officialValue: the game's own published value (a single estimate), when it
 *     has one — the figure behind the inventory's Total Market Value.
 *   - orderBook: the live ask/bid, with a stale price clamped into the tradable
 *     range and an empty book filled from the value.
 * A pass-through to the raw order book when the item has no official value or pushed band.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {Map|null} priceCache - Batch cache from getPricesBatch(), or null to fetch
 * @returns {{ask:number|null, bid:number|null, average:number|null}|number|null}
 */
function resolveNetworthPrices(itemHrid, enhancementLevel, priceCache = null) {
    // An Iron Cow character's own valuation outranks the batch cache, which is the raw book
    const ironCow = ironCowBook(itemHrid, enhancementLevel);
    if (ironCow) {
        return { ask: ironCow.ask, bid: ironCow.bid, average: ironCow.ask };
    }

    // A level marketplace.json has no entry for is left out of the batch cache
    // altogether, and is as empty a book as one listed at -1/-1: it must reach
    // the value fill below too, the way getItemPrices() fills it without a cache
    const raw = priceCache
        ? (priceCache.get(`${itemHrid}:${enhancementLevel}`) ?? { ask: null, bid: null })
        : getItemPrices(itemHrid, enhancementLevel);

    refreshMarketValues();
    const valueSource = config.getSettingValue('networth_valueSource') || 'orderBook';
    if (valueSource === 'officialValue') {
        const official = believableValueFor(itemHrid, enhancementLevel, { foreign: marketAPI.liveSourced === true });
        if (official !== null) {
            return { ask: official, bid: official, average: official };
        }
    }

    if (raw && typeof raw === 'object') {
        const { ask, bid } = reconcileBook(raw.ask ?? null, raw.bid ?? null, itemHrid, enhancementLevel, {
            foreign: marketAPI.liveSourced === true,
        });
        if (ask === null && bid === null) {
            return null;
        }
        return { ask, bid, average: ask !== null && bid !== null ? (ask + bid) / 2 : null };
    }

    return raw ?? null;
}

/**
 * Is this a currency that priced at 0 because nothing could price it?
 *
 * A currency worth 0 and a currency nobody can value yet look identical in a
 * total, and only one of the two is worth saying out loud. Task tokens are
 * priced through the Task Shop, so before the shop and the market are both
 * readable there is no figure — which is a different statement from "these are
 * worth nothing", and the row says which one it is.
 *
 * @param {string} itemHrid - Item HRID
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {boolean} True when the item is a currency with no obtainable price
 */
export function isUnpricedCurrency(itemHrid, creditRates = null) {
    const kind = tokenKind(itemHrid);
    if (kind !== 'task' && kind !== 'labyrinth' && kind !== 'guild' && kind !== 'credit') return false;
    if (!isTokenIncluded(itemHrid)) return false;

    return !(explainTokenValue(itemHrid, creditRates).rate > 0);
}

/** The dungeon shop tokens, each valued at the best line in the shop that takes it */
const DUNGEON_TOKEN_HRIDS = new Set([
    '/items/chimerical_token',
    '/items/sinister_token',
    '/items/enchanted_token',
    '/items/pirate_token',
    '/items/constellation_token',
]);

/** The labyrinth shop's currency */
export const LABYRINTH_TOKEN_HRID = '/items/labyrinth_token';

/** The setting that keeps each optional token kind in net worth; dungeon tokens always count */
export const TOKEN_INCLUDE_SETTINGS = {
    task: 'networth_includeTaskTokens',
    labyrinth: 'networth_includeLabyrinthTokens',
    guild: 'networth_includeGuildTokens',
    credit: 'networth_includeGuildCredits',
};

/**
 * Which kind of token an item is, if any.
 * @param {string} itemHrid - Item HRID
 * @returns {'task'|'dungeon'|'labyrinth'|'guild'|'credit'|null} The kind, or null for anything else
 */
export function tokenKind(itemHrid) {
    if (itemHrid === '/items/task_token') return 'task';
    if (DUNGEON_TOKEN_HRIDS.has(itemHrid)) return 'dungeon';
    if (LABYRINTH_VALUED_HRIDS.has(itemHrid)) return 'labyrinth';
    if (isGuildTokenHrid(itemHrid)) return 'guild';
    if (GUILD_CREDIT_HRIDS.has(itemHrid)) return 'credit';
    return null;
}

/**
 * Whether a token kind's setting keeps it in net worth. Dungeon tokens have no
 * setting and always count; the three optional kinds are counted unless their
 * setting is explicitly off.
 * @param {string} itemHrid - Item HRID
 * @returns {boolean} True when the token is counted
 */
function isTokenIncluded(itemHrid) {
    const setting = TOKEN_INCLUDE_SETTINGS[tokenKind(itemHrid)];
    return !setting || config.getSetting(setting) !== false;
}

/** Why a guild token is unpriced while its exchange rate is only the setting's assumption */
export const GUILD_RATE_UNKNOWN_NOTE = 'no exchange rate yet — open the Guild Shop exchange to read it';

/**
 * What one token is worth and what it is best converted into, whatever the
 * token's setting says — the breakdown shows an excluded token's rate too.
 *
 * - Task tokens: the best Task Shop line (`calculateTaskTokenValue`).
 * - Dungeon tokens: the best line of their dungeon shop, else their essence.
 * - Labyrinth tokens: the best labyrinth shop line, priced the way the dungeon
 *   tokens are — the tooltip's best Gold/Token under the default mode.
 * - Guild tokens: the guild-token valuation, tokens → credits → gold.
 * - Guild credits: the cheapest gold cost of one credit through the items that convert into it.
 *
 * @param {string} itemHrid - Token HRID
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo); without one the
 *   gold-per-credit table is built fresh for this call
 * @returns {{rate: number|null, bestItemHrid: string|null, note: string|null}} Coins per token
 *   (null when nothing prices it), the item it converts into, and a provenance note
 */
export function explainTokenValue(itemHrid, creditRates = null) {
    return withAbsurdAsksHeld(() => tokenValueLine(itemHrid, creditRates));
}

/** {@link explainTokenValue}'s reading, inside its scope */
function tokenValueLine(itemHrid, creditRates) {
    const none = { rate: null, bestItemHrid: null, note: null };
    switch (tokenKind(itemHrid)) {
        case 'task': {
            const tokenData = calculateTaskTokenValue();
            return tokenData?.tokenValue > 0
                ? {
                      rate: tokenData.tokenValue,
                      bestItemHrid: tokenData.bestShopItemHrid || null,
                      note: tokenData.isEstimated ? 'from an estimated price' : null,
                      ...(tokenData.isEstimated ? { estimated: true } : {}),
                  }
                : none;
        }
        case 'dungeon': {
            const detail = calculateDungeonTokenValueDetail(itemHrid, 'profitCalc_pricingMode', null);
            return detail?.value > 0
                ? {
                      rate: detail.value,
                      bestItemHrid: detail.itemHrid,
                      note: detail.via === 'essence' ? 'no shop line priced, valued at its essence' : null,
                  }
                : none;
        }
        case 'labyrinth': {
            // The token, or a seal scroll at what decomposing it returns (priced as a seal in a chest is)
            const isToken = itemHrid === LABYRINTH_TOKEN_HRID;
            const detail = isToken
                ? calculateLabyrinthItemValue(itemHrid, 'profitCalc_pricingMode', null)
                : calculateLabyrinthItemValue(itemHrid);
            if (!(detail?.value > 0)) return none;
            const route = isToken
                ? null
                : `decomposes into ${detail.tokens} labyrinth tokens at ` +
                  `${Math.round(detail.successRate * 100)}%, after tax, less ${detail.coinCost} coins`;
            const guess = detail.estimated ? 'from an estimated price' : null;
            return {
                rate: detail.value,
                bestItemHrid: detail.itemHrid,
                note: [route, guess].filter(Boolean).join(', ') || null,
                ...(detail.estimated ? { estimated: true } : {}),
            };
        }
        case 'guild': {
            const { valuation, rate } = guildTokenRate(guildCreditPricingMode(), creditRates);
            if (valuation?.assumed) return { ...none, note: GUILD_RATE_UNKNOWN_NOTE };
            return rate > 0 ? { rate, bestItemHrid: valuation.creditItemHrid || null, note: valuation.note } : none;
        }
        case 'credit': {
            // Never listed: the cheapest tradeable item that converts into one, read at the
            // same side the shrine levels and held guild tokens use. No rate is unpriced,
            // not free
            const perCredit = goldPerCreditFor(guildCreditPricingMode(), creditRates)[itemHrid];
            return perCredit > 0 ? { rate: perCredit, bestItemHrid: null, note: null } : none;
        }
        default:
            return none;
    }
}

/**
 * Get market price for an item
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {Map} priceCache - Optional price cache from getPricesBatch()
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {number} Price per item (uses networth pricing mode setting)
 */
function getMarketPrice(itemHrid, enhancementLevel, priceCache = null, creditRates = null) {
    return priceWithPartial(itemHrid, enhancementLevel, priceCache, creditRates).price;
}

/**
 * What opening one of this item is worth, when net worth may stand that in for a market price: an openable
 * whose contents can be valued. Already net of market tax.
 *
 * @param {string} itemHrid - Item HRID
 * @returns {{value: number, minimum: boolean}|null}
 */
function chestContents(itemHrid) {
    if (!expectedValueCalculator.isInitialized || !dataManager.getItemDetails(itemHrid)?.isOpenable) return null;
    const chest = describeChestValue(expectedValueCalculator.calculateExpectedValue(itemHrid), () =>
        expectedValueCalculator.calculateFirmContainerValue(itemHrid)
    );
    return chest && (chest.value > 0 || chest.minimum) ? chest : null;
}

/**
 * The chest contents this item is valued on, or null when net worth carries it at anything else. Follows
 * `priceWithPartial`'s path to the chest branch.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {Map} [priceCache] - Optional price cache from getPricesBatch()
 * @returns {{value: number, minimum: boolean}|null}
 */
function valuedOnContents(itemHrid, enhancementLevel, priceCache = null) {
    return withAbsurdAsksHeld(() => contentsValuation(itemHrid, enhancementLevel, priceCache));
}

/** {@link valuedOnContents}'s reading, inside its scope */
function contentsValuation(itemHrid, enhancementLevel, priceCache) {
    if (enhancementLevel > 0 || !dataManager.getItemDetails(itemHrid)?.isOpenable) return null;
    if (calculateCurrencyValue(itemHrid) !== null) return null;
    const pricingMode = config.getSettingValue('networth_pricingMode') || 'ask';
    const prices = resolveNetworthPrices(itemHrid, 0, priceCache);
    if ((typeof prices === 'number' ? prices : prices?.[pricingMode]) > 0) return null;
    return chestContents(itemHrid);
}

/**
 * Whether this item is valued on its chest contents with the dungeon chest key not taken off, because nothing
 * prices the key: the figure reads high by the key.
 *
 * @param {string} itemHrid - Item HRID
 * @param {Map} [priceCache] - Optional price cache from getPricesBatch()
 * @returns {boolean}
 */
function chestKeyLeftOut(itemHrid, priceCache = null) {
    const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[itemHrid];
    if (!chestKeyHrid) return false;
    return withAbsurdAsksHeld(
        () => valuedOnContents(itemHrid, 0, priceCache)?.value > 0 && getKeyUnitCost(chestKeyHrid) === null
    );
}

/**
 * getMarketPrice, plus whether the figure is a partial bill: a crafting cost
 * with an input nothing can price, which counts the priced inputs and leaves the
 * rest at 0. The price still counts (the maintainer's call: a partial bill beats
 * valuing the item at 0), but whoever shows it must say so.
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @param {Map} priceCache - Optional price cache from getPricesBatch()
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @param {'ask'|'bid'|null} [side] - Side to price at; the net worth pricing mode when not given
 * @returns {{price: number, partial: boolean}} Price per item and whether it is a partial bill
 */
function priceWithPartial(itemHrid, enhancementLevel, priceCache = null, creditRates = null, side = null) {
    // Special handling for currencies
    const currencyValue = calculateCurrencyValue(itemHrid, creditRates, side);
    if (currencyValue !== null) {
        return { price: currencyValue, partial: false };
    }

    // Determine which price field to use based on networth pricing mode
    const pricingMode = side || config.getSettingValue('networth_pricingMode') || 'ask';

    // Reconciled against the official market value and the value-source setting
    const prices = resolveNetworthPrices(itemHrid, enhancementLevel, priceCache);

    // Try selected pricing mode first
    const price = typeof prices === 'number' ? prices : prices?.[pricingMode];
    if (price && price > 0) {
        return { price, partial: false };
    }

    // No valid price - try fallbacks (only for base items)
    // Enhanced items should calculate via enhancement path, not crafting cost
    if (enhancementLevel === 0) {
        // Check if it's an openable container (crates, caches, chests)
        // A chest holding a price only the game's value map supplied is valued on its real-priced contents
        // (a floor), and one with an unpriced content is a floor too: either way the total says so
        const chest = chestContents(itemHrid);
        if (chest) {
            let netValue = chest.value;

            // Deduct chest key cost for dungeon chests
            const chestKeyHrid = DUNGEON_CHEST_CHEST_KEYS[itemHrid];
            if (chestKeyHrid && netValue > 0) {
                // Through the key pricing resolver, not the raw setting: an
                // unresolved 'synced' or 'craft' indexes nothing on the price
                // map and would quietly deduct the ask instead
                netValue -= getKeyUnitCost(chestKeyHrid) ?? 0;
            }

            // A key dearer than the contents leaves the chest worth nothing, never less: a held chest can stay shut
            return { price: Math.max(0, netValue), partial: chest.minimum };
        }

        // A Task Crystal is never listed or crafted: it is worth the Task Tokens it is bought with
        if (itemHrid === TASK_CRYSTAL_HRID) {
            // The tokens' switch covers it: a pile of crystals is a pile of spent tokens
            if (config.getSetting(TOKEN_INCLUDE_SETTINGS.task) === false) return { price: 0, partial: false };
            return taskCrystalCost();
        }

        // Try crafting cost as fallback
        const bill = craftingBill(itemHrid, side);
        if (bill.cost > 0) {
            return { price: bill.cost, partial: bill.partial };
        }

        // Try shop cost as final fallback (for shop-only items)
        const shopCost = getShopCoinCost(itemHrid);
        if (shopCost > 0) {
            return { price: shopCost, partial: false };
        }

        // An untradable cape nothing else prices (no listing, no recipe): the cape setting's value.
        // On "nothing" it is 0 and says so: a total with such a cape in it is a floor, never silently
        // complete. (A refined cape with no bill stays 0 and partial: its base is not the whole of it.)
        if (isUntradableCape(itemHrid)) {
            const capeValue = isRefinedCape(itemHrid)
                ? 0
                : getCapeBaseValue({ context: 'networth', mode: pricingMode, itemHrid });
            return { price: capeValue, partial: !(capeValue > 0) };
        }
    }

    return { price: 0, partial: false };
}

/**
 * What net worth carries one of an item at — the valuation the total itself is
 * built from: currencies at theirs, then the market at the pricing mode, then
 * (base items only) an openable's expected value, a material cost or a shop
 * price.
 *
 * Exported for the gold attribution, which has to value a gain the way net
 * worth valued it or the difference lands in its residual.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel] - Enhancement level
 * @returns {number} Coins per item, 0 when nothing can say
 */
export function networthUnitValue(itemHrid, enhancementLevel = 0) {
    return withAbsurdAsksHeld(() => getMarketPrice(itemHrid, enhancementLevel) || 0);
}

/**
 * What net worth carries one unenhanced item at when its pricing mode is this side: the side's market price,
 * else what an openable holds, the material bill with every input at the same side, or a shop price.
 *
 * Exported for the inventory badges, which show both sides at once and must read the way net worth does.
 *
 * @param {string} itemHrid - Item HRID
 * @param {'ask'|'bid'} side - Side of the book
 * @returns {{price: number, partial: boolean}} Coins per item, and whether the figure is a floor
 */
export function networthBaseValue(itemHrid, side) {
    return priceWithPartial(itemHrid, 0, null, null, side);
}

/**
 * What net worth carries one of a base item at, and whether that is a minimum. Unlike `networthUnitValue` this
 * tells an item worth 0 (a chest whose key costs more than its contents) from one nothing can value.
 *
 * Exported for the gold attribution's chest row, which takes off an opened chest exactly what the total held.
 *
 * @param {string} itemHrid - Item HRID
 * @returns {{value: number, partial: boolean}|null} null when nothing can value it
 */
export function networthCarriedValue(itemHrid) {
    const { price, partial } = withAbsurdAsksHeld(() => priceWithPartial(itemHrid, 0));
    const value = price || 0;
    if (value === 0 && !partial && !(valuedOnContents(itemHrid, 0)?.value > 0)) return null;
    return { value, partial };
}

/**
 * Calculate value for currency items
 * @param {string} itemHrid - Item HRID
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @param {'ask'|'bid'|null} [side] - Side to price at; the net worth pricing mode when not given
 * @returns {number|null} Currency value per unit, or null if not a currency
 */
function calculateCurrencyValue(itemHrid, creditRates = null, side = null) {
    // Coins: Face value (1 coin = 1 value)
    if (itemHrid === '/items/coin') {
        return 1;
    }

    // Cowbells: Market value of Bag of 10 Cowbells / 10 (if enabled)
    if (itemHrid === '/items/cowbell') {
        // Check if cowbells should be included in net worth
        const includeCowbells = config.getSetting('networth_includeCowbells');
        if (!includeCowbells) {
            return null; // Don't include cowbells in net worth
        }

        // networth_pricingMode is documented as ignored once the value source is the game's
        // own market value (see the setting's help text) — match resolveNetworthPrices'
        // handling of every other item rather than always pricing through the order book.
        const valueSource = config.getSettingValue('networth_valueSource') || 'orderBook';
        let bagPrice = 0;
        if (valueSource === 'officialValue') {
            refreshMarketValues();
            const foreign = marketAPI.liveSourced === true;
            bagPrice = believableValueFor('/items/bag_of_10_cowbells', 0, { foreign }) || 0;
        }
        if (bagPrice <= 0) {
            const pricingMode = side || config.getSettingValue('networth_pricingMode') || 'ask';
            bagPrice = getItemPrice('/items/bag_of_10_cowbells', { mode: pricingMode }) || 0;
        }
        if (bagPrice > 0) {
            return bagPrice / 10;
        }
        // Fallback: vendor value
        return 100000;
    }

    // Task Tokens: Expected value from Task Shop chests
    if (itemHrid === '/items/task_token') {
        const includeTaskTokens = config.getSetting('networth_includeTaskTokens');
        if (includeTaskTokens === false) {
            return null; // Don't include task tokens in net worth
        }

        const tokenData = calculateTaskTokenValue();
        if (tokenData && tokenData.tokenValue > 0) {
            return tokenData.tokenValue;
        }
        // Market data not loaded yet: the task shop is what prices a token, and until it
        // can be read there is no honest figure. A stand-in 30,000 apiece was worse than
        // nothing — a five-figure token stack appeared in the total, moved when nothing
        // about the character had, and settled somewhere else once prices arrived. Report
        // the tokens as unvalued instead, which is what offline economics already does.
        return 0;
    }

    // Dungeon tokens: the best line of their own shop (profitCalc_pricingMode,
    // 'hybrid' by default, so the ask). Labyrinth tokens: the same rule over the
    // labyrinth shop. Guild tokens: tokens → credits → gold. An excluded
    // labyrinth or guild token is worth 0 here, not whatever a fallback finds
    const kind = tokenKind(itemHrid);
    if (kind === 'dungeon' || kind === 'labyrinth' || kind === 'guild' || kind === 'credit') {
        if (!isTokenIncluded(itemHrid)) return 0;
        // The inner reading: the badges come through here too, so it takes the caller's scope
        return tokenValueLine(itemHrid, creditRates).rate || 0;
    }

    return null; // Not a currency
}

/**
 * Item → crafting action lookups, built once per game data.
 *
 * Every recalculation used to rediscover which action makes an item by scanning
 * the whole `actionDetailMap` — per item, so a full pass was
 * O(items × actions), and on a live account that scan alone was most of a
 * ~350ms synchronous block every few seconds (the stutter of 2026-08-29).
 * Two maps from one pass instead: by first output (the "this item is crafted
 * as" relation `addItemWithUpgrades` wants) and by any output with its count
 * (what `calculateCraftingCost` prices against).
 *
 * Keyed on the actionDetailMap object itself, so a character switch or data
 * reload rebuilds it and nothing has to remember to invalidate.
 */
let actionIndexes = null;
let actionIndexSource = null;

/** The last calculateNetworth run's per-phase milliseconds, for diagnosis. */
export let lastCalcPhases = null;

/** Single items whose valuation exceeded ~15ms in the last run — the indivisible chunks. */
export let lastSlowItems = null;

function getActionIndexes() {
    const map = dataManager.getInitClientData()?.actionDetailMap || null;
    if (!map) return null;
    if (actionIndexSource !== map) {
        actionIndexSource = map;
        const byPrimaryOutput = new Map();
        const byAnyOutput = new Map();
        for (const action of Object.values(map)) {
            if (!action.outputItems?.length) continue;
            const primary = action.outputItems[0].itemHrid;
            if (!byPrimaryOutput.has(primary)) byPrimaryOutput.set(primary, action);
            for (const output of action.outputItems) {
                if (!byAnyOutput.has(output.itemHrid)) byAnyOutput.set(output.itemHrid, { action, output });
            }
        }
        actionIndexes = { byPrimaryOutput, byAnyOutput };
    }
    return actionIndexes;
}

/**
 * Calculate crafting cost for an item (simple version without efficiency bonuses)
 * Applies the player's real Artisan reduction (x1 with no tea) to input materials
 * @param {string} itemHrid - Item HRID
 * @returns {number} Total material cost or 0 if not craftable
 */
export function calculateCraftingCost(itemHrid) {
    return calculateCraftingCostDetailed(itemHrid).cost;
}

/**
 * calculateCraftingCost, plus whether the bill is partial: an input (or the
 * upgrade item) that nothing can price adds 0, so the cost understates the item.
 * An input whose own price is itself a partial bill makes this one partial too.
 * @param {string} itemHrid - Item HRID
 * @returns {{cost: number, partial: boolean}} Per-item cost and whether an input was unpriced
 */
export function calculateCraftingCostDetailed(itemHrid) {
    return withAbsurdAsksHeld(() => craftingBill(itemHrid));
}

/**
 * The Task Tokens a Task Crystal is bought with, in coins, as chests and enhancing costs price it.
 * @returns {{price: number, partial: boolean}} 0 and partial while the Task Shop cannot be read yet
 */
function taskCrystalCost() {
    const tokens = taskShopTokenPrice(TASK_CRYSTAL_HRID);
    return tokens ? { price: tokens.price, partial: tokens.partial } : { price: 0, partial: true };
}

function craftingBill(itemHrid, side = null) {
    // The producing action comes from the once-built index rather than a scan
    // of every action in the game — see getActionIndexes
    const found = getActionIndexes()?.byAnyOutput.get(itemHrid);
    if (!found) return { cost: 0, partial: false };
    const { action, output } = found;

    let partial = false;
    let inputCost = 0;
    if (action.inputItems && action.inputItems.length > 0) {
        for (const input of action.inputItems) {
            // The task token switch leaves out held crystals, never what a badge cost to craft
            const inputPrice =
                input.itemHrid === TASK_CRYSTAL_HRID
                    ? taskCrystalCost()
                    : priceWithPartial(input.itemHrid, 0, null, null, side);
            if (inputPrice.partial || (!(inputPrice.price > 0) && input.count > 0)) partial = true;
            inputCost += inputPrice.price * input.count;
        }
    }

    // Artisan reduces input materials by the player's real bonus for this action's skill (none: x1)
    inputCost *= 1 - getArtisanBonus(action.type);

    // Add upgrade item cost (not affected by Artisan Tea)
    let upgradeCost = 0;
    if (action.upgradeItemHrid) {
        const upgrade = priceWithPartial(action.upgradeItemHrid, 0, null, null, side);
        // A base cape the "nothing" setting counts as free is a complete bill, not a missing price
        if (!baseCapeIsPlainZero(itemHrid, action.upgradeItemHrid) && (upgrade.partial || !(upgrade.price > 0))) {
            partial = true;
        }
        upgradeCost = upgrade.price;
    }

    // Divide by output count to get per-item cost
    return { cost: (inputCost + upgradeCost) / (output.count || 1), partial };
}

/**
 * Calculate total value of all houses (all 17)
 * @param {Object} characterHouseRooms - Map of character house rooms
 * @returns {Object} {totalCost, breakdown: [{name, level, cost}]}
 */
export function calculateAllHousesCost(characterHouseRooms) {
    return withAbsurdAsksHeld(() => housesCost(characterHouseRooms));
}

/** {@link calculateAllHousesCost}'s reading, inside its scope */
function housesCost(characterHouseRooms) {
    const gameData = dataManager.getInitClientData();
    if (!gameData) return { totalCost: 0, breakdown: [] };

    const houseRoomDetailMap = gameData.houseRoomDetailMap;
    if (!houseRoomDetailMap) return { totalCost: 0, breakdown: [] };

    let totalCost = 0;
    const breakdown = [];

    for (const [houseRoomHrid, houseData] of Object.entries(characterHouseRooms)) {
        const level = houseData.level || 0;
        if (level === 0) continue;

        // Net worth values the rooms at the instant ask, whatever the Buy dropdown says
        const cost = calculateHouseBuildCost(houseRoomHrid, level, { pricing: 'ask' });
        totalCost += cost;

        // Get human-readable name
        const houseDetail = houseRoomDetailMap[houseRoomHrid];
        const houseName = houseDetail?.name || houseRoomHrid.replace('/house_rooms/', '');

        breakdown.push({
            hrid: houseRoomHrid,
            name: houseName,
            level: level,
            cost: cost,
        });
    }

    // Sort by cost descending
    breakdown.sort((a, b) => b.cost - a.cost);

    return { totalCost, breakdown };
}

/**
 * Calculate total value of all abilities
 * @param {Array} characterAbilities - Array of character abilities
 * @param {Object} abilityCombatTriggersMap - Map of equipped abilities
 * @returns {Object} {totalCost, equippedCost, breakdown, equippedBreakdown, otherBreakdown}
 */
export function calculateAllAbilitiesCost(characterAbilities, abilityCombatTriggersMap) {
    return withAbsurdAsksHeld(() => abilitiesCost(characterAbilities, abilityCombatTriggersMap));
}

/** {@link calculateAllAbilitiesCost}'s reading, inside its scope */
function abilitiesCost(characterAbilities, abilityCombatTriggersMap) {
    if (!characterAbilities || characterAbilities.length === 0) {
        return {
            totalCost: 0,
            equippedCost: 0,
            breakdown: [],
            equippedBreakdown: [],
            otherBreakdown: [],
        };
    }

    let totalCost = 0;
    let equippedCost = 0;
    const breakdown = [];
    const equippedBreakdown = [];
    const otherBreakdown = [];

    // Create set of equipped ability HRIDs from abilityCombatTriggersMap keys
    const equippedHrids = new Set(Object.keys(abilityCombatTriggersMap || {}));

    for (const ability of characterAbilities) {
        if (!ability.abilityHrid || ability.level === 0) continue;

        // No listing for the book is no price, not a free ability. Counting it
        // as zero quietly understated the total and put the row at the bottom
        // of the list as though it were worthless
        const priced = explainAbilityCost(ability.abilityHrid, ability.level);
        const unpriced = priced?.total == null;
        const cost = unpriced ? 0 : priced.total;
        totalCost += cost;

        // Format ability name for display
        const abilityName = ability.abilityHrid
            .replace('/abilities/', '')
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');

        const abilityData = {
            hrid: ability.abilityHrid,
            name: `${abilityName} ${ability.level}`,
            cost: cost,
            unpriced,
            books: priced?.books ?? 0,
        };

        breakdown.push(abilityData);

        // Categorize as equipped or other
        if (equippedHrids.has(ability.abilityHrid)) {
            equippedCost += cost;
            equippedBreakdown.push(abilityData);
        } else {
            otherBreakdown.push(abilityData);
        }
    }

    // Sort all breakdowns by cost descending
    breakdown.sort((a, b) => b.cost - a.cost);
    equippedBreakdown.sort((a, b) => b.cost - a.cost);
    otherBreakdown.sort((a, b) => b.cost - a.cost);

    return {
        totalCost,
        equippedCost,
        breakdown,
        equippedBreakdown,
        otherBreakdown,
    };
}

/**
 * What a guild token is worth in net worth: the best guild shop exchange at this side, and nothing at all at a
 * rate nobody read (the `guildTokenCreditRate` setting's guess must not move the total). Held tokens and the
 * tokens spent on shrine levels both go through here, so the two always follow one rule.
 * @param {string} pricingMode - Pricing side
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {{valuation: Object, rate: number|null}} The valuation, and the gold per token or null when unpriced
 */
function guildTokenRate(pricingMode, creditRates = null) {
    // The same credit table the held credits are valued from. The valuation reads a side it does not
    // recognise as ask, so the table is built for that side too
    const side = GUILD_TOKEN_PRICING_SIDES.has(pricingMode) ? pricingMode : 'ask';
    const valuation = explainGuildTokenValue(pricingMode, { goldPerCredit: goldPerCreditFor(side, creditRates) });
    if (valuation?.assumed) return { valuation, rate: null };
    return { valuation, rate: valuation?.gold > 0 ? valuation.gold : null };
}

/**
 * Cumulative cost of every guild shrine level the character has bought.
 *
 * A shrine level is paid for in guild credits and guild tokens. Credits have a
 * gold value — the cheapest tradeable items that convert into them, the rate the
 * guild exchange table quotes — so levels 1..current can be priced the way
 * houses and abilities are, at the same pricing mode as the rest of net worth.
 * The tokens spent are valued by the rule held tokens use (the best guild shop
 * exchange at this same side, and no value at all at a rate nobody read), so
 * buying a level does not take its tokens out of the total. With no usable rate
 * they are returned as a count and `tokensUnpriced` says the total is a floor.
 *
 * The levels ride on guild traffic that may not have arrived this session, in
 * which case data-manager hands back the reading it persisted, or nothing at
 * all. Nothing at all is reported as `known: false` so the display omits the row
 * rather than claiming the character has bought no shrine levels.
 *
 * @param {Object} characterGuildBuffMap - buffHrid → `{guildBuffHrid, level}`
 * @param {string} [pricingMode='ask'] - Pricing side, as the net worth setting selects it
 * @param {Function} [creditRates] - One run's credit rate tables (see createCreditRateMemo)
 * @returns {{totalCost: number, tokens: number, breakdown: Array<Object>, known: boolean, unpriced?: Array<string>,
 *   tokensUnpriced?: boolean}}
 */
export function calculateGuildShrinesCost(characterGuildBuffMap, pricingMode = 'ask', creditRates = null) {
    return withAbsurdAsksHeld(() => shrinesCost(characterGuildBuffMap, pricingMode, creditRates));
}

/** {@link calculateGuildShrinesCost}'s reading, inside its scope */
function shrinesCost(characterGuildBuffMap, pricingMode, creditRates) {
    const detailMap = dataManager.getInitClientData()?.guildBuffDetailMap;
    if (!detailMap || !characterGuildBuffMap || Object.keys(characterGuildBuffMap).length === 0) {
        return { totalCost: 0, tokens: 0, breakdown: [], known: false };
    }

    // The rule held tokens use, at the same side: the best exchange, and nothing at a rate nobody read
    const { rate: tokenRate } = guildTokenRate(pricingMode, creditRates);

    // Built once and shared: every level of every shrine prices the same credits
    const goldPerCredit = goldPerCreditFor(pricingMode, creditRates);

    let totalCost = 0;
    let totalTokens = 0;
    const breakdown = [];
    // Credits no conversion prices: counted at 0 in the total, so the total is a floor and has to say so
    const unpriced = new Set();
    // Tokens spent with no rate to value them at: counted at 0 too, so the total is a floor for this reason also
    let tokensUnpriced = false;

    for (const [buffHrid, entry] of Object.entries(characterGuildBuffMap)) {
        const level = Math.max(0, Math.floor(Number(entry?.level) || 0));
        const detail = detailMap[buffHrid];
        if (!detail || level <= 0) continue;

        let cost = 0;
        let tokens = 0;
        const shrineUnpriced = new Set();
        for (let step = 1; step <= level; step++) {
            const levelCost = detail.levelCosts?.[String(step)];
            if (!levelCost) continue;
            tokens += Math.max(0, Math.floor(Number(levelCost.guildTokenCost) || 0));
            // An unpriced credit contributes nothing rather than blocking the
            // whole row: this is a running total of what was spent, and one
            // credit type without a conversion should not blank the other four.
            // It is named, though, so the display can say the figure is a floor
            const { lines } = priceGuildCreditCosts(levelCost.creditCosts, { mode: pricingMode, goldPerCredit });
            for (const line of lines) {
                cost += line.gold || 0;
                if (line.gold === null) {
                    shrineUnpriced.add(line.name);
                    unpriced.add(line.name);
                }
            }
        }

        // Tokens at the held-token rate, so a bought level is not worth less than the tokens it took. Added
        // after the credits, to the row and to the total alike, so exclusions and the breakdown agree
        const tokenGold = tokens > 0 && tokenRate > 0 ? tokens * tokenRate : 0;
        if (tokens > 0 && !(tokenRate > 0)) tokensUnpriced = true;
        cost += tokenGold;

        totalCost += cost;
        totalTokens += tokens;

        // Named off the buff, not the shrine: Force sells a combat buff and a
        // skilling one, and two rows both called "Force" would be unreadable
        const buffName = buffHrid
            .replace('/guild_buffs/', '')
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');

        breakdown.push({
            hrid: buffHrid,
            name: `${buffName} ${level}`,
            level,
            cost,
            tokens,
            tokenGold,
            unpriced: [...shrineUnpriced],
        });
    }

    breakdown.sort((a, b) => b.cost - a.cost);

    return { totalCost, tokens: totalTokens, breakdown, known: true, unpriced: [...unpriced], tokensUnpriced };
}

/**
 * Calculate values for multiple items in parallel using workers
 * @param {Array} items - Array of items to value
 * @param {Map} priceCache - Price cache
 * @param {Object} gameData - Game data
 * @returns {Promise<Array>} Array of values in same order as items
 */
/**
 * The flat price map a worker batch is handed, built once per price cache.
 *
 * Flattening the whole cache is O(prices) on the main thread, and one
 * recalculation used to do it twice — once for the equipped batch and once for
 * the inventory batch, most of a 100ms synchronous block each. The map only
 * depends on the cache, the pricing mode and the value source, so it is
 * memoised on the cache object itself and the build loop hands the browser a
 * frame on a clock, the same way the valuation loop does.
 *
 * The base key carries a **reconciled** price — what `getMarketPrice` would
 * return on this thread, via `resolveNetworthPrices`: the official value when
 * the value source says so, and otherwise the order book banded and, on a side
 * the book leaves empty, filled from the official value. The cache itself is
 * only clamped (`marketAPI.getPrice` bands what it hands out), so shipping its
 * raw sides left the worker valuing an illiquid item at its craft cost while
 * the main thread valued the identical item at the game's own figure. Full
 * reconciliation inside the worker is not worth its weight; doing it once here,
 * where the flatten already runs, costs one resolve per cached entry.
 *
 * `_ask` and `_bid` stay raw on purpose: the worker's enhancement-cost path no longer prices
 * its inputs from them. The inputs (materials, protection, mirror, base item) are priced on this
 * thread by the shared enhancement input rule in the net-worth mode, with custom prices and the shop
 * floor, and shipped beside the map (`inputPrices` in `calculateItemValueBatch`). The raw sides now
 * only feed the worker's fallbacks, which still carry a production-cost copy of their own.
 */
const priceMapMemo = new WeakMap();

async function priceMapFor(priceCache, pricingMode) {
    if (!priceCache) return {};
    const valueSource = config.getSettingValue('networth_valueSource') || 'orderBook';
    const memo = priceMapMemo.get(priceCache);
    if (memo && memo.pricingMode === pricingMode && memo.valueSource === valueSource) return memo.priceMap;

    const priceMap = {};
    let sliceStart = performance.now();
    for (const [key, prices] of priceCache.entries()) {
        // "hrid:level" — an hrid carries no colon, so the last one splits it
        const split = key.lastIndexOf(':');
        // The same answer as on this thread, so inside the same scope
        const resolved = withAbsurdAsksHeld(() =>
            resolveNetworthPrices(key.slice(0, split), Number(key.slice(split + 1)) || 0, priceCache)
        );

        if (typeof prices === 'number') {
            priceMap[key] = typeof resolved === 'number' ? resolved : prices;
        } else if (prices && typeof prices === 'object') {
            // Store ask and bid WITHOUT coalescing null to 0 (preserve null for "no data" vs "0 price")
            priceMap[key + '_ask'] = prices.ask;
            priceMap[key + '_bid'] = prices.bid;
            // Store selected pricing mode at the base key for worker item valuation.
            // Leave it unset when the mode price is missing so the worker falls
            // back to enhancement-cost calculation like calculateItemValue does,
            // instead of silently substituting ask.
            const modePrice = typeof resolved === 'number' ? resolved : resolved?.[pricingMode];
            if (modePrice && modePrice > 0) {
                priceMap[key] = modePrice;
            }
        } else {
            priceMap[key] = 0;
        }
        if (performance.now() - sliceStart > 12) {
            await yieldToBrowser();
            sliceStart = performance.now();
        }
    }
    priceMapMemo.set(priceCache, { pricingMode, valueSource, priceMap });
    return priceMap;
}

async function calculateItemValuesParallel(items, priceCache, gameData, creditRates = null) {
    // Prepare configuration options
    const useHighEnhancementCost = config.getSetting('networth_highEnhancementUseCost');
    const minLevel = config.getSetting('networth_highEnhancementMinLevel') || 13;
    const enhancementParams = getEnhancingParams();
    const pricingMode = config.getSettingValue('networth_pricingMode') || 'ask';

    // Separate items into those that need workers vs those that don't
    const itemsNeedingWorkers = [];
    const itemsNotNeedingWorkers = [];
    const itemMapping = []; // Track which original index goes where

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const enhancementLevel = item.enhancementLevel || 0;

        // Check if this specific item needs worker processing
        let needsWorker = false;

        if (enhancementLevel >= 1) {
            // Check if high enhancement cost mode applies
            // The worker only runs the enhancement-cost rule; an item the game publishes a value
            // for in officialValue mode never reaches it (calculateItemValue answers directly)
            if (useHighEnhancementCost && enhancementLevel >= minLevel) {
                needsWorker = officialValueOverride(item.itemHrid, enhancementLevel) === null;
            } else {
                // Check if the configured pricing mode's price is missing — valuation
                // uses that mode, so classifying on ask alone would run the expensive
                // enhancement-path fallback synchronously on the main thread. Resolve
                // the same way getMarketPrice will, so an item the official value can
                // price (or a book the value can fill) is not sent to the worker.
                const resolved = resolveNetworthPrices(item.itemHrid, enhancementLevel, priceCache);
                const hasMarketPrice =
                    resolved && (typeof resolved === 'number' ? resolved > 0 : resolved[pricingMode] > 0);

                if (!hasMarketPrice) {
                    needsWorker = true;
                }
            }
        }

        if (needsWorker) {
            itemMapping.push({ originalIndex: i, workerIndex: itemsNeedingWorkers.length, useWorker: true });
            itemsNeedingWorkers.push(item);
        } else {
            itemMapping.push({ originalIndex: i, sequentialIndex: itemsNotNeedingWorkers.length, useWorker: false });
            itemsNotNeedingWorkers.push(item);
        }
    }

    // Calculate both groups in parallel
    const [workerResults, sequentialResults] = await Promise.all([
        // Worker group
        itemsNeedingWorkers.length > 0
            ? (async () => {
                  const priceMap = await priceMapFor(priceCache, pricingMode);
                  // The worker cannot walk an untradable cape's recipe with the cape setting, so it is
                  // handed this thread's own fallback bill for each such cape it may have to fall back on
                  const capeFallbacks = {};
                  // Untradable capes are costed on the character's own bench in the worker too
                  let capeParams = null;
                  for (const item of itemsNeedingWorkers) {
                      if (capeFallbacks[item.itemHrid] || !isUntradableCape(item.itemHrid)) continue;
                      capeFallbacks[item.itemHrid] = withAbsurdAsksHeld(() =>
                          priceWithPartial(item.itemHrid, 0, priceCache, creditRates)
                      );
                      capeParams ??= benchParamsFor(item.itemHrid);
                  }

                  // Each piece's own-level price at the pricing mode, for the worker's own fallback: the price
                  // map only knows the levels the order book lists, and the game may value one it does not
                  const levelPrices = {};
                  for (const { itemHrid, enhancementLevel } of itemsNeedingWorkers) {
                      const price = withAbsurdAsksHeld(() =>
                          getMarketPrice(itemHrid, enhancementLevel, priceCache, creditRates)
                      );
                      if (price > 0) levelPrices[`${itemHrid}:${enhancementLevel}`] = price;
                  }

                  try {
                      // The worker reports which of its items are partial crafting bills
                      // (indexes into itemsNeedingWorkers) through the last argument
                      const partialIndexes = new Set();
                      const values = await calculateItemValueBatch(
                          itemsNeedingWorkers,
                          priceMap,
                          {
                              useHighEnhancementCost,
                              minLevel,
                              enhancementParams,
                              capeFallbacks,
                              capeParams,
                              levelPrices,
                          },
                          gameData,
                          partialIndexes
                      );
                      return { values, partialIndexes };
                  } catch (error) {
                      // Fallback to sequential for worker items
                      console.warn('[NetworthCalculator] Worker failed, falling back to sequential:', error);
                      const values = [];
                      const partialIndexes = new Set();
                      for (const item of itemsNeedingWorkers) {
                          const detailed = await calculateItemValueDetailed(item, priceCache, creditRates);
                          if (detailed.partial) partialIndexes.add(values.length);
                          values.push(detailed.value);
                      }
                      return { values, partialIndexes };
                  }
              })()
            : Promise.resolve({ values: [], partialIndexes: new Set() }),

        // Sequential group
        itemsNotNeedingWorkers.length > 0
            ? (async () => {
                  const values = [];
                  const partialIndexes = new Set();
                  // Yield on a clock, not a count: item costs vary by orders of
                  // magnitude, and what the frame budget cares about is time
                  const slow = [];
                  let sliceStart = performance.now();
                  for (const item of itemsNotNeedingWorkers) {
                      const itemStart = performance.now();
                      const { value, partial } = await calculateItemValueDetailed(item, priceCache, creditRates);
                      if (partial) partialIndexes.add(values.length);
                      const itemMs = performance.now() - itemStart;
                      // One item over the frame budget is an indivisible chunk
                      // no slicing can help — record it so the next stall hunt
                      // reads a name instead of re-instrumenting
                      if (itemMs > 15) {
                          slow.push({
                              itemHrid: item.itemHrid,
                              enhancementLevel: item.enhancementLevel || 0,
                              ms: Math.round(itemMs),
                          });
                      }
                      values.push(value);
                      if (performance.now() - sliceStart > 12) {
                          await yieldToBrowser();
                          sliceStart = performance.now();
                      }
                  }
                  lastSlowItems = slow;
                  return { values, partialIndexes };
              })()
            : Promise.resolve({ values: [], partialIndexes: new Set() }),
    ]);

    // Reconstruct results in original order
    const finalResults = new Array(items.length);
    const partial = new Set();
    for (const mapping of itemMapping) {
        if (mapping.useWorker) {
            finalResults[mapping.originalIndex] = workerResults.values[mapping.workerIndex];
            if (workerResults.partialIndexes.has(mapping.workerIndex)) partial.add(mapping.originalIndex);
        } else {
            finalResults[mapping.originalIndex] = sequentialResults.values[mapping.sequentialIndex];
            if (sequentialResults.partialIndexes.has(mapping.sequentialIndex)) partial.add(mapping.originalIndex);
        }
    }

    return { values: finalResults, partial };
}

/**
 * Calculate total networth
 * @returns {Promise<Object>} Networth data with breakdowns
 */
export async function calculateNetworth() {
    // The settings this run is valued under, read before anything is awaited: the history notes a setting
    // change against the settings a reading was actually valued with, not the ones set by the time it is stored
    const valuation = readValuationSignature();
    const stamps = readValuationStamps();
    // Whether the exclusion list was read when this run started: until it is, every exclusion reads as absent and
    // the figures count excluded items, so the history waits (see takeSnapshot)
    const exclusionsAtStart = exclusionsStatus();
    // Held chests with no price of their own are valued by the expected-value calculator, and are 0 while it is
    // rebuilding (login, a price tick). Its state at both ends of the run says whether this reading had it throughout
    const containersAtStart = {
        ready: expectedValueCalculator.isInitialized === true,
        generation: expectedValueCalculator.generation,
    };
    // Without the game's value map nothing holds a price to its tradable range, so one absurd listing times a big
    // stack (or the books of a high ability) is the total. Prices from another server never use the map
    const marketValuesMissingAtStart = marketAPI.liveSourced !== true && marketValuesMissing();
    // Where the time went, phase by phase, for the last run — readable at
    // `Toolasha.Market.networthCalculator.lastCalcPhases` when hunting a stall. Kept always-on
    // because recording eight numbers costs nothing and the 2026-08-29 stutter
    // hunt spent its hours exactly here, guessing.
    const phases = {};
    let phaseStart = performance.now();
    const phase = (name) => {
        phases[name] = Math.round(performance.now() - phaseStart);
        phaseStart = performance.now();
    };

    // Gold per guild credit, built at most once per pricing side for this run: every held credit, every held
    // guild token, the token breakdown and the shrine levels read the same table instead of each rescanning the
    // whole item map. Local to the run, so the next run (a price or setting change) builds afresh
    const creditRates = createCreditRateMemo();

    const gameData = dataManager.getCombinedData();
    if (!gameData) {
        console.error('[Networth] No game data available');
        return createEmptyNetworthData();
    }

    // Ensure market data is loaded (check in-memory first to avoid storage reads)
    if (!marketAPI.isLoaded()) {
        const marketData = await marketAPI.fetch();
        if (!marketData) {
            console.error('[Networth] Failed to fetch market data');
            return createEmptyNetworthData();
        }
    }

    // Read once the market is loaded, since the first load is what settles it
    valuation[PRICE_SOURCE] = marketAPI.liveSourced === true;

    // Invalidate cache if market data changed (wrap for cache compatibility)
    // The enhancement costs it holds are priced from the net-worth mode, the custom prices and the
    // base-crafting setting as well as the book, so a change in any of them empties it too
    validateNetworthCache();

    const characterItems = gameData.characterItems || [];
    const marketListings = gameData.myMarketListings || [];
    const characterHouseRooms = gameData.characterHouseRoomMap || {};
    const characterAbilities = gameData.characterAbilities || [];
    const abilityCombatTriggersMap = gameData.abilityCombatTriggersMap || {};

    // OPTIMIZATION: Pre-fetch all market prices in one batch
    const itemsToPrice = [];
    const itemsToFetch = new Set();

    // Helper to recursively add upgrade items
    const addItemWithUpgrades = (itemHrid) => {
        if (itemsToFetch.has(itemHrid)) return; // Already added
        itemsToFetch.add(itemHrid);

        // The crafting action for this item, from the once-built index — the
        // per-item actionDetailMap scan this replaces was O(items × actions)
        const action = getActionIndexes()?.byPrimaryOutput.get(itemHrid);
        if (action) {
            // Add all input materials to price fetch list
            if (action.inputItems) {
                for (const input of action.inputItems) {
                    if (!itemsToFetch.has(input.itemHrid)) {
                        itemsToFetch.add(input.itemHrid);
                    }
                }
            }

            // If this item has an upgrade item (e.g., refined items), recursively fetch that too
            if (action.upgradeItemHrid) {
                addItemWithUpgrades(action.upgradeItemHrid); // Recursive call
            }
        }
    };

    // What an enhanced item's valuation reaches for beyond its own recipe: the
    // materials each attempt burns, and whatever can protect it. The worker
    // prices all of these out of this same cache (see the closure walk in
    // networth-worker-manager.js), and none of them were ever collected — so
    // they crossed the thread boundary unpriced and the worker fell back to
    // sellPrice or production cost for materials the main thread was quoting at
    // the live market.
    let hasEnhancedItem = false;
    const addEnhancementInputs = (itemHrid) => {
        hasEnhancedItem = true;
        const details = gameData.itemDetailMap?.[itemHrid];
        if (!details) return;
        for (const material of details.enhancementCosts || []) addItemWithUpgrades(material.itemHrid);
        for (const protHrid of details.protectionItemHrids || []) addItemWithUpgrades(protHrid);
    };

    // Collect all items that need pricing
    for (const item of characterItems) {
        itemsToPrice.push({ itemHrid: item.itemHrid, enhancementLevel: item.enhancementLevel || 0 });
        addItemWithUpgrades(item.itemHrid); // Add upgrade chain
        if ((item.enhancementLevel || 0) >= 1) addEnhancementInputs(item.itemHrid);
    }

    // Collect market listings items
    for (const listing of marketListings) {
        itemsToPrice.push({ itemHrid: listing.itemHrid, enhancementLevel: listing.enhancementLevel || 0 });
        addItemWithUpgrades(listing.itemHrid); // Add upgrade chain
        if ((listing.enhancementLevel || 0) >= 1) addEnhancementInputs(listing.itemHrid);
    }

    // The two mirrors are reachable from every enhancement path — the
    // Philosopher's Mirror shortcut and the universal protection item — so they
    // are collected once for the character rather than once per item
    if (hasEnhancedItem) {
        addItemWithUpgrades('/items/philosophers_mirror');
        addItemWithUpgrades('/items/mirror_of_protection');
    }

    // Add all collected base items at enhancement level 0
    for (const itemHrid of itemsToFetch) {
        itemsToPrice.push({ itemHrid, enhancementLevel: 0 });
    }

    // Batch fetch all prices at once (eliminates ~400 redundant lookups)
    const priceCache = withAbsurdAsksHeld(() => marketAPI.getPricesBatch(itemsToPrice));
    phase('collectAndPrice');

    // The offers an item is priced from, kept on its row: a side the game's value stands in for is no offer
    const quoteOf = (itemHrid, enhancementLevel = 0) => {
        const quote = priceCache?.get(`${itemHrid}:${enhancementLevel || 0}`);
        if (!quote) return null;
        return {
            ask: quote.ask > 0 && !quote.askEstimated ? quote.ask : null,
            bid: quote.bid > 0 && !quote.bidEstimated ? quote.bid : null,
        };
    };

    // A loadout exclusion describes each item by slot and the enhancement
    // level the loadout resolves to. Match all three fields so a different
    // equipped slot or enhancement copy is not silently excluded with it.
    const loadoutExcludedEquipmentToName = new Map();
    const equipmentKey = (equipment) =>
        `${equipment.itemLocationHrid}:${equipment.itemHrid}:${equipment.enhancementLevel || 0}`;
    const loadoutExclusions = getExclusions().filter((e) => e.type === 'loadout');
    if (loadoutExclusions.length > 0) {
        const loadout = loadoutSnapshot() || bundledLoadoutSnapshot;
        const allSnapshots = loadout.getAllSnapshots();
        for (const exc of loadoutExclusions) {
            const snapshot = allSnapshots.find((s) => s.name === exc.value);
            if (snapshot) {
                for (const eq of loadout.resolveEquipment(snapshot)) {
                    const key = equipmentKey(eq);
                    if (!loadoutExcludedEquipmentToName.has(key)) {
                        loadoutExcludedEquipmentToName.set(key, exc.value);
                    }
                }
            }
        }
    }

    // The market tax the value counted in the total would still owe if it were sold. Only items the market
    // trades are taxed, so coins and untradable items add nothing; a sell listing is already valued net of its
    // fee. Excluded items are included, because the history's `total` counts them too.
    let marketTax = 0;
    // What a stack of `count` units valued at `value` keeps after the fee `rate`. A +0 stack whose unit value is a
    // whole number is a real market price, which the game pays as qty * floor(price * 0.96), so a cheap stack's
    // rounding counts. An enhanced, averaged, crafted or other synthetic value is not a listing price: it takes the
    // plain rate (as calculateValueAfterTax does). The rate is applied as given: net worth has always taxed here
    // whatever the character, and the history zeroes an Iron Cow's stamp itself.
    const netOfFee = (value, count, rate, enhancementLevel = 0) => {
        const units = count > 0 ? count : 1;
        const each = value / units;
        if (enhancementLevel > 0 || !(each > 0) || !Number.isInteger(each)) return value * (1 - rate);
        return units * floorPriceAfterTax(each, rate);
    };
    const taxOn = (itemHrid, value, count, enhancementLevel = 0) => {
        if (itemHrid === '/items/coin' || gameData.itemDetailMap[itemHrid]?.isTradable !== true) return 0;
        if (!(value > 0)) return 0;
        // A chest valued on its contents is already net of the fee on them
        if (valuedOnContents(itemHrid, enhancementLevel, priceCache)) return 0;
        const rate = itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;
        return value - netOfFee(value, count, rate, enhancementLevel);
    };

    // Accumulate excluded amounts keyed by type:value
    const excludedByKey = new Map();
    const excludedRows = { items: [], houses: [], abilities: [], guildShrines: [] };
    const trackExcluded = (type, value, name, amount, count = 0) => {
        const key = `${type}:${value}`;
        if (!excludedByKey.has(key)) {
            excludedByKey.set(key, { type, value, name, amount: 0, count: 0 });
        }
        const entry = excludedByKey.get(key);
        entry.amount += amount;
        // Units, for an item excluded by name; 0 for everything else
        entry.count += count;
    };

    // Items valued on a partial crafting bill (an input nothing can price), counted ones only: the
    // value stays in the total, and the display says it is a floor
    const partialItems = new Map();
    // Counted chests whose unpriced key was not taken off: those figures, and the total, read high
    const keyUnpricedItems = new Map();

    // A tradable item nothing could price (no book, no game value, no recipe, no shop line) is counted at 0. That
    // is not a worthless item: it is a missing price, and a total holding it is a floor. An untradable item at 0
    // (trainee gear) is worth nothing on purpose and stays out of this. Tokens and seals are left to
    // isUnpricedCurrency, which knows a 0 their include setting chose from one nothing could price
    const unpricedTradable = (itemHrid, value, count) =>
        value === 0 &&
        count > 0 &&
        tokenKind(itemHrid) === null &&
        gameData.itemDetailMap?.[itemHrid]?.isTradable === true;

    // Calculate equipped items value using workers
    let equippedValue = 0;
    const equippedBreakdown = [];

    const entireEquippedExcluded = isExcluded('assetType', 'equipped');
    const equippedItems = characterItems.filter((item) => item.itemLocationHrid !== '/item_locations/inventory');
    const { values: equippedValues, partial: equippedPartial } = await calculateItemValuesParallel(
        equippedItems,
        priceCache,
        gameData,
        creditRates
    );

    for (let i = 0; i < equippedItems.length; i++) {
        const item = equippedItems[i];
        const value = equippedValues[i];

        const itemDetails = gameData.itemDetailMap[item.itemHrid];
        const itemName = itemDetails?.name || item.itemHrid.replace('/items/', '');
        const displayName = item.enhancementLevel > 0 ? `${itemName} +${item.enhancementLevel}` : itemName;
        marketTax += taxOn(item.itemHrid, value, item.count, item.enhancementLevel || 0);

        const isPartial = equippedPartial.has(i);
        // A missing price, not a partial bill: the row keeps its own flag (the mover rows read `partial`)
        const unpriced = unpricedTradable(item.itemHrid, value, item.count ?? 1);
        const row = {
            name: displayName,
            value,
            itemHrid: item.itemHrid,
            enhancementLevel: item.enhancementLevel || 0,
            partial: isPartial,
            unpriced,
            quote: quoteOf(item.itemHrid, item.enhancementLevel),
        };

        // Check exclusions in priority order: assetType > item > loadout
        if (entireEquippedExcluded) {
            trackExcluded('assetType', 'equipped', 'All Equipped Items', value);
            excludedRows.items.push({ ...row, count: 1 });
            continue;
        }
        if (isExcluded('item', item.itemHrid)) {
            trackExcluded('item', item.itemHrid, displayName, value, item.count || 0);
            excludedRows.items.push({ ...row, count: 1 });
            continue;
        }
        const loadoutName = loadoutExcludedEquipmentToName.get(equipmentKey(item));
        if (loadoutName) {
            trackExcluded('loadout', loadoutName, `Loadout: ${loadoutName}`, value);
            excludedRows.items.push({ ...row, count: 1 });
            continue;
        }

        equippedValue += value;
        if (isPartial || unpriced) partialItems.set(`${item.itemHrid}:${item.enhancementLevel || 0}`, displayName);
        equippedBreakdown.push(row);
    }

    phase('equipped');

    // Calculate inventory items value using workers
    let inventoryValue = 0;
    const inventoryBreakdown = [];
    const inventoryByCategory = {};

    // Separate ability books for Fixed Assets section
    let abilityBooksValue = 0;
    const abilityBooksBreakdown = [];
    // With the Ability Books asset type excluded, "Ability books as inventory" decides whether these count at all:
    // held back while it is off, counted as inventory while it is on. The history's marker for that switch needs
    // this much, since the step shows in the non-excluded line and never in the total.
    const switchedBooks = { value: 0, partial: false };
    // The tax every held ability book would owe: what "Ability books as inventory" adds to or takes off the total's tax
    let bookTax = 0;

    // Track gold coins separately for header display
    let coinCount = 0;
    // And separately again, the coins that survived the exclusions. Coin is an
    // excludable item like any other, and every other snapshot field the
    // history records is post-exclusion — so a `gold` recorded as the full
    // balance while `inventory` no longer carries it made the chart's
    // inventory-less-gold line dive by the whole coin balance
    let countedCoins = 0;

    const inventoryItems = characterItems.filter((item) => item.itemLocationHrid === '/item_locations/inventory');
    const { values: inventoryValues, partial: inventoryPartial } = await calculateItemValuesParallel(
        inventoryItems,
        priceCache,
        gameData,
        creditRates
    );
    phase('inventoryValues');

    // Every token held, by hrid. Marked counted only where its value is added to
    // a total below, so the breakdown's counted sum is exactly the share of the
    // inventory figure the tokens make up — a view, never a second count
    const tokenEntries = new Map();

    for (let i = 0; i < inventoryItems.length; i++) {
        const item = inventoryItems[i];
        const value = inventoryValues[i];

        // Extract coin count for header display (always track regardless of exclusion)
        if (item.itemHrid === '/items/coin') {
            coinCount = item.count || 0;
        }

        // Add to breakdown
        const itemDetails = gameData.itemDetailMap[item.itemHrid];
        const itemName = itemDetails?.name || item.itemHrid.replace('/items/', '');
        const displayName = item.enhancementLevel > 0 ? `${itemName} +${item.enhancementLevel}` : itemName;

        if (tokenKind(item.itemHrid)) {
            const entry = tokenEntries.get(item.itemHrid);
            if (entry) {
                entry.count += item.count || 0;
                entry.heldValue += value;
            } else {
                tokenEntries.set(item.itemHrid, {
                    itemHrid: item.itemHrid,
                    name: displayName,
                    count: item.count || 0,
                    heldValue: value,
                    counted: false,
                });
            }
        }

        const itemData = {
            name: displayName,
            value,
            count: item.count,
            itemHrid: item.itemHrid,
            enhancementLevel: item.enhancementLevel || 0,
            isOpenable: itemDetails?.isOpenable === true,
            // A currency the shop cannot price yet contributes 0 — the same
            // situation the ability rows already distinguish from "worth nothing"
            // A tradable item nothing prices is the same case: a missing figure, not a worthless stack
            unpriced:
                value === 0 &&
                (isUnpricedCurrency(item.itemHrid, creditRates) ||
                    unpricedTradable(item.itemHrid, value, item.count ?? 0)),
            // Valued on a crafting bill with an unpriced input: counted, but a floor
            partial: inventoryPartial.has(i),
            keyUnpriced: (item.count || 0) > 0 && chestKeyLeftOut(item.itemHrid, priceCache),
            quote: quoteOf(item.itemHrid, item.enhancementLevel),
        };

        // Check if this is an ability book
        const categoryHrid = itemDetails?.categoryHrid || '/item_categories/other';
        const isAbilityBook = categoryHrid === '/item_categories/ability_book';
        const booksAsInventory = config.getSetting('networth_abilityBooksAsInventory') === true;
        // A book valued as a fixed asset is costed, not sold
        if (!(isAbilityBook && !booksAsInventory))
            marketTax += taxOn(item.itemHrid, value, item.count, item.enhancementLevel || 0);
        if (isAbilityBook) bookTax += taxOn(item.itemHrid, value, item.count, item.enhancementLevel || 0);

        // Check item-level and category-level exclusions
        if (isExcluded('item', item.itemHrid)) {
            trackExcluded('item', item.itemHrid, displayName, value, item.count || 0);
            excludedRows.items.push(itemData);
            continue;
        }
        // Coin is never excluded by category — it must be excluded individually
        if (item.itemHrid !== '/items/coin' && isExcluded('category', categoryHrid)) {
            const categoryName = gameData.itemCategoryDetailMap?.[categoryHrid]?.name || 'Other';
            trackExcluded('category', categoryHrid, `${categoryName} (category)`, value);
            excludedRows.items.push(itemData);
            continue;
        }
        if (isAbilityBook && isExcluded('assetType', 'abilityBooks')) {
            switchedBooks.value += value;
            if (itemData.partial) switchedBooks.partial = true;
            if (!booksAsInventory) {
                trackExcluded('assetType', 'abilityBooks', 'All Ability Books', value);
                excludedRows.items.push(itemData);
                continue;
            }
        }

        if (tokenEntries.has(item.itemHrid)) tokenEntries.get(item.itemHrid).counted = true;
        // A counted currency nothing can price yet is a floor too, not a stack worth nothing
        if (itemData.partial || itemData.unpriced) {
            partialItems.set(`${item.itemHrid}:${item.enhancementLevel || 0}`, displayName);
        }
        if (itemData.keyUnpriced) keyUnpricedItems.set(item.itemHrid, displayName);

        if (isAbilityBook && !booksAsInventory) {
            // Add to ability books (Fixed Assets)
            abilityBooksValue += value;
            abilityBooksBreakdown.push(itemData);
        } else {
            // Add to regular inventory (Current Assets)
            inventoryValue += value;
            inventoryBreakdown.push(itemData);
            if (item.itemHrid === '/items/coin') {
                countedCoins = item.count || 0;
            }

            // Coin is always listed individually — never bucketed into a category
            if (item.itemHrid !== '/items/coin') {
                const categoryName = gameData.itemCategoryDetailMap?.[categoryHrid]?.name || 'Other';

                if (!inventoryByCategory[categoryName]) {
                    inventoryByCategory[categoryName] = {
                        items: [],
                        totalValue: 0,
                        categoryHrid,
                    };
                }

                inventoryByCategory[categoryName].items.push(itemData);
                inventoryByCategory[categoryName].totalValue += value;
            }
        }
    }

    // Sort items within each category by value descending
    for (const category of Object.values(inventoryByCategory)) {
        category.items.sort((a, b) => b.value - a.value);
    }

    // Sort ability books by value descending
    abilityBooksBreakdown.sort((a, b) => b.value - a.value);

    const tokens = buildTokenBreakdown(tokenEntries, gameData.itemDetailMap, creditRates);

    phase('inventoryBreakdown');

    // Calculate market listings value
    let listingsValue = 0;
    const listingsBreakdown = [];
    const clientData = dataManager.getInitClientData();

    for (const listing of marketListings) {
        // A listing the game has ended is no longer holding anything on the
        // market: whatever it did not trade has already moved into the
        // unclaimed counts, and taxing it again (or counting the remainder as
        // still locked) would value the same coins twice.
        const ended = listing.status && listing.status !== '/market_listing_status/active';
        const quantity = ended ? 0 : listing.orderQuantity - listing.filledQuantity;
        const enhancementLevel = listing.enhancementLevel || 0;
        const itemName = clientData?.itemDetailMap?.[listing.itemHrid]?.name || listing.itemHrid;

        if (listing.isSell) {
            // Selling: value is locked in listing + unclaimed coins
            // Apply marketplace fee (cowbells are taxed higher than everything else)
            // No fee off a chest valued on its contents: they are net already
            const netAlready = ended || Boolean(valuedOnContents(listing.itemHrid, enhancementLevel, priceCache));
            const fee = netAlready ? 0 : listing.itemHrid === COWBELL_BAG_HRID ? COWBELL_BAG_TAX : MARKET_TAX;

            // Still on the market: the units yet to sell, taxed at what they
            // would net. Ended: the units handed back, untaxed and yours
            const { value, partial: listingPartial } = await calculateItemValueDetailed(
                {
                    itemHrid: listing.itemHrid,
                    enhancementLevel,
                    count: ended ? listing.unclaimedItemCount || 0 : quantity,
                },
                priceCache,
                creditRates
            );

            // An ended listing's handed-back units are held items again, not yet netted of the fee
            const listingUnits = ended ? listing.unclaimedItemCount || 0 : quantity;
            if (ended) marketTax += taxOn(listing.itemHrid, value, listingUnits, enhancementLevel);
            // Netted per unit where the value is a real +0 listing price (units * floor(price * (1 - fee)))
            const netValue = value > 0 ? netOfFee(value, listingUnits, fee, enhancementLevel) : value;
            const listingValue = netValue + listing.unclaimedCoinCount;
            listingsValue += listingValue;
            listingsBreakdown.push({
                itemHrid: listing.itemHrid,
                enhancementLevel,
                name: itemName,
                isSell: true,
                // Units the figure stands for, so the history's mover view can split a change into units and price
                count: ended ? listing.unclaimedItemCount || 0 : quantity,
                value: listingValue,
                // Units yet to value: an ended listing with none left has no figure to be a floor of
                partial: listingPartial && listingUnits > 0,
                keyUnpriced: listingUnits > 0 && chestKeyLeftOut(listing.itemHrid, priceCache),
                unpriced: unpricedTradable(listing.itemHrid, value, listingUnits),
                // The items alone, without the coins waiting in the listing: `gross` before the fee, `net` as counted
                goods: { count: listingUnits, gross: value, net: netValue, handedBack: Boolean(ended) },
                quote: quoteOf(listing.itemHrid, enhancementLevel),
            });
        } else {
            // Buying: value is locked coins + unclaimed items
            const { value: unclaimedValue, partial: unclaimedPartial } = await calculateItemValueDetailed(
                { itemHrid: listing.itemHrid, enhancementLevel, count: listing.unclaimedItemCount },
                priceCache,
                creditRates
            );

            // Unclaimed coins are yours whatever the listing's status. On an
            // ended order they are the refund of what never filled; on a live
            // one they are the price improvement a fill was cheaper by, and
            // those coins were dropped from the total entirely — the market
            // header's own "unclaimed" figure counts them on every listing.
            // They cannot double-count `quantity * price`, which is what is
            // still locked against the units that have *not* filled.
            marketTax += taxOn(listing.itemHrid, unclaimedValue, listing.unclaimedItemCount, enhancementLevel);
            const listingValue = quantity * listing.price + unclaimedValue + (listing.unclaimedCoinCount || 0);
            listingsValue += listingValue;
            listingsBreakdown.push({
                itemHrid: listing.itemHrid,
                enhancementLevel,
                name: itemName,
                isSell: false,
                count: quantity,
                value: listingValue,
                partial: unclaimedPartial && (listing.unclaimedItemCount || 0) > 0,
                keyUnpriced: (listing.unclaimedItemCount || 0) > 0 && chestKeyLeftOut(listing.itemHrid, priceCache),
                unpriced: unpricedTradable(listing.itemHrid, unclaimedValue, listing.unclaimedItemCount || 0),
                goods: {
                    count: listing.unclaimedItemCount || 0,
                    gross: unclaimedValue,
                    net: unclaimedValue,
                    handedBack: true,
                },
                quote: quoteOf(listing.itemHrid, enhancementLevel),
            });
        }
    }

    listingsBreakdown.sort((a, b) => b.value - a.value);

    // Apply listings exclusion
    // The exclusion holds whatever the section is worth: listings that value to 0 are still excluded, and
    // must not mark the total as a floor
    if (isExcluded('assetType', 'listings')) {
        if (listingsValue > 0) trackExcluded('assetType', 'listings', 'All Market Listings', listingsValue);
        listingsValue = 0;
    } else {
        for (const listing of listingsBreakdown) {
            if (listing.partial || listing.unpriced)
                partialItems.set(`${listing.itemHrid}:${listing.enhancementLevel || 0}`, listing.name);
            if (listing.keyUnpriced) keyUnpricedItems.set(listing.itemHrid, listing.name);
        }
    }

    phase('listings');

    // Calculate houses value — apply per-room and whole-section exclusions
    let housesData = calculateAllHousesCost(characterHouseRooms);
    if (isExcluded('assetType', 'houses') && housesData.totalCost > 0) {
        trackExcluded('assetType', 'houses', 'All Houses', housesData.totalCost);
        excludedRows.houses.push(...housesData.breakdown);
        housesData = { totalCost: 0, breakdown: [] };
    } else {
        let excludedRoomCost = 0;
        const remainingRooms = [];
        for (const room of housesData.breakdown) {
            if (isExcluded('houseRoom', room.hrid)) {
                trackExcluded('houseRoom', room.hrid, room.name, room.cost);
                excludedRows.houses.push(room);
                excludedRoomCost += room.cost;
            } else {
                remainingRooms.push(room);
            }
        }
        if (excludedRoomCost > 0) {
            housesData = { totalCost: housesData.totalCost - excludedRoomCost, breakdown: remainingRooms };
        }
    }

    // Calculate abilities value — apply per-ability and whole-section exclusions
    let abilitiesData = calculateAllAbilitiesCost(characterAbilities, abilityCombatTriggersMap);
    // As for listings: an excluded section of abilities nothing prices is still excluded
    if (isExcluded('assetType', 'abilities')) {
        if (abilitiesData.totalCost > 0) {
            trackExcluded('assetType', 'abilities', 'All Abilities', abilitiesData.totalCost);
        }
        excludedRows.abilities.push(...abilitiesData.breakdown);
        abilitiesData = {
            totalCost: 0,
            equippedCost: 0,
            breakdown: [],
            equippedBreakdown: [],
            otherBreakdown: [],
        };
    } else {
        let excludedAbilityCost = 0;
        let excludedEquippedCost = 0;
        const remainingBreakdown = [];
        const remainingEquipped = [];
        const remainingOther = [];
        const equippedHridSet = new Set(abilitiesData.equippedBreakdown.map((a) => a.hrid));
        for (const ability of abilitiesData.breakdown) {
            if (isExcluded('ability', ability.hrid)) {
                trackExcluded('ability', ability.hrid, ability.name, ability.cost);
                excludedRows.abilities.push(ability);
                excludedAbilityCost += ability.cost;
                if (equippedHridSet.has(ability.hrid)) {
                    excludedEquippedCost += ability.cost;
                }
            } else {
                remainingBreakdown.push(ability);
                if (equippedHridSet.has(ability.hrid)) {
                    remainingEquipped.push(ability);
                } else {
                    remainingOther.push(ability);
                }
            }
        }
        // By count, not cost: an excluded ability nothing prices costs 0 and still has to leave the lists
        if (remainingBreakdown.length !== abilitiesData.breakdown.length) {
            abilitiesData = {
                totalCost: abilitiesData.totalCost - excludedAbilityCost,
                equippedCost: abilitiesData.equippedCost - excludedEquippedCost,
                breakdown: remainingBreakdown,
                equippedBreakdown: remainingEquipped,
                otherBreakdown: remainingOther,
            };
        }
    }

    // A counted ability whose book nothing prices adds 0: the total is a floor by that much
    for (const ability of abilitiesData.breakdown) {
        if (ability.unpriced) partialItems.set(`ability:${ability.hrid}`, ability.name);
    }

    // Calculate guild shrines value — apply per-shrine and whole-section exclusions.
    // The levels are not part of getCombinedData(): they arrive on guild traffic
    // rather than with the character, and data-manager holds them separately.
    // Credits are never priced from the official value map (buildGoldPerCredit refuses
    // estimated prices), so networth_pricingMode is the only knob that could move this
    // total — and its help text says it is ignored once the value source is the game's
    // own market value. Pin the mode rather than reading the setting so ask/bid stop
    // changing the shrine total for anyone on officialValue, matching that promise.
    const shrinesPricingMode = guildCreditPricingMode();
    let guildShrinesData = calculateGuildShrinesCost(
        dataManager.characterGuildBuffMap,
        shrinesPricingMode,
        creditRates
    );
    // As for listings: an excluded section nothing prices is still excluded, and leaves no floor behind
    if (isExcluded('assetType', 'guildShrines')) {
        if (guildShrinesData.totalCost > 0) {
            trackExcluded('assetType', 'guildShrines', 'All Guild Shrines', guildShrinesData.totalCost);
        }
        excludedRows.guildShrines.push(...guildShrinesData.breakdown);
        guildShrinesData = { totalCost: 0, tokens: 0, breakdown: [], known: guildShrinesData.known, unpriced: [] };
    } else {
        let excludedShrineCost = 0;
        let excludedShrineTokens = 0;
        const remainingShrines = [];
        for (const shrine of guildShrinesData.breakdown) {
            if (isExcluded('guildShrine', shrine.hrid)) {
                trackExcluded('guildShrine', shrine.hrid, shrine.name, shrine.cost);
                excludedRows.guildShrines.push(shrine);
                excludedShrineCost += shrine.cost;
                excludedShrineTokens += shrine.tokens;
            } else {
                remainingShrines.push(shrine);
            }
        }
        if (excludedShrineCost > 0 || excludedShrineTokens > 0) {
            guildShrinesData = {
                totalCost: guildShrinesData.totalCost - excludedShrineCost,
                tokens: guildShrinesData.tokens - excludedShrineTokens,
                breakdown: remainingShrines,
                known: guildShrinesData.known,
                // Only the credits of the shrines still counted can leave the total short
                unpriced: [...new Set(remainingShrines.flatMap((shrine) => shrine.unpriced || []))],
                // One token rate serves every shrine: with none, the total is still a floor while any
                // shrine left in it spent tokens
                tokensUnpriced:
                    !!guildShrinesData.tokensUnpriced && remainingShrines.some((shrine) => shrine.tokens > 0),
            };
        }
    }

    // A counted shrine with a credit nothing converts into, or spent tokens no exchange rate values, adds 0 for
    // them: the row reads "at least", and the total is a floor by that much too
    for (const shrine of guildShrinesData.breakdown) {
        if (shrine.unpriced?.length > 0 || (shrine.tokens > 0 && !(shrine.tokenGold > 0))) {
            partialItems.set(`guildShrine:${shrine.hrid}`, `${shrine.name} (guild shrine)`);
        }
    }

    phase('housesAbilitiesShrines');

    // Build excluded summary
    const excludedItems = [...excludedByKey.values()].sort((a, b) => b.amount - a.amount);
    const excludedTotal = excludedItems.reduce((sum, e) => sum + e.amount, 0);

    // Calculate totals
    const currentAssetsTotal = equippedValue + inventoryValue + listingsValue;
    const fixedAssetsTotal =
        housesData.totalCost + abilitiesData.totalCost + abilityBooksValue + guildShrinesData.totalCost;
    const totalNetworth = currentAssetsTotal + fixedAssetsTotal;

    phase('totals');
    lastCalcPhases = phases;

    // Sort breakdowns by value descending
    equippedBreakdown.sort((a, b) => b.value - a.value);
    inventoryBreakdown.sort((a, b) => b.value - a.value);

    return {
        totalNetworth,
        // Tax the counted-and-excluded value would owe on the market; the history stores it as `tax`
        marketTax,
        valuation,
        // 'pending' when the list was still unread at either end of this run (or the character changed under it),
        // 'failed' when a read was attempted and the list is unreadable, else 'loaded'
        exclusionsStatus: combineExclusionStatus(exclusionsAtStart, exclusionsStatus()),
        // True when a held or listed chest may have been valued without the calculator: the history waits
        containersPending:
            !(
                containersAtStart.ready &&
                expectedValueCalculator.isInitialized === true &&
                containersAtStart.generation === expectedValueCalculator.generation
            ) &&
            [...characterItems, ...marketListings].some(
                // The drop table, not `isOpenable`: seal scrolls are openable too, and hold nothing to price
                (item) => Boolean(dataManager.getInitClientData()?.openableLootDropMap?.[item.itemHrid])
            ),
        // True when the run began before the game's value map was there to check prices against: the history waits
        marketValuesMissing: marketValuesMissingAtStart,
        // What the character holds that decides whether some settings can matter at all
        valuationFacts: {
            capeHeld: characterItems.some((item) => isUntradableCape(item.itemHrid)),
            // Read off the bag, since one excluded by name or category is in no breakdown
            crystalHeld: characterItems.some((item) => item.itemHrid === TASK_CRYSTAL_HRID),
            switchedBooks,
            bookTax,
            // One that changed (or was first loaded) while the run was going is not known: some rows had the old one
            stamps: Object.fromEntries(
                Object.entries(readValuationStamps()).map(([id, stamp]) => [id, stamp === stamps[id] ? stamp : null])
            ),
        },
        // What the exclusions leave out of the breakdowns and the headline figure, in the shape of the breakdowns.
        // The history's total holds it, so its price moves are part of that total's
        excludedRows,
        // Counted items valued on a crafting bill with an input nothing can price: the total
        // includes the priced inputs' cost, so it is a floor by this much of the picture
        partial: { count: partialItems.size, names: [...partialItems.values()] },
        keyUnpriced: { count: keyUnpricedItems.size, names: [...keyUnpricedItems.values()] },
        coins: coinCount,
        countedCoins,
        excluded: { total: excludedTotal, items: excludedItems },
        // A view of tokens already inside the inventory value — never add it to a total
        tokens,
        currentAssets: {
            total: currentAssetsTotal,
            equipped: { value: equippedValue, breakdown: equippedBreakdown },
            inventory: {
                value: inventoryValue,
                breakdown: inventoryBreakdown,
                byCategory: inventoryByCategory,
            },
            listings: { value: listingsValue, breakdown: listingsBreakdown },
        },
        fixedAssets: {
            total: fixedAssetsTotal,
            houses: housesData,
            abilities: abilitiesData,
            abilityBooks: {
                totalCost: abilityBooksValue,
                breakdown: abilityBooksBreakdown,
            },
            guildShrines: guildShrinesData,
        },
    };
}

/**
 * The token breakdown: every token held, with its count, the best gold one
 * token converts into, what that line is, and the total.
 *
 * A counted token's total is the value the inventory figure already carries for
 * it, so `value` (the counted sum) is a share of the inventory value and must
 * never be added to a total. A token left out — by its setting or a net worth
 * exclusion — is listed with what it would be worth, flagged `counted: false`.
 *
 * @param {Map} entries - itemHrid → {itemHrid, name, count, heldValue, counted}
 * @param {Object} [itemDetailMap] - Item details, for the converted item's name
 * @returns {{value: number, items: Array<Object>}} Counted sum and one row per token
 */
function buildTokenBreakdown(entries, itemDetailMap = {}, creditRates = null) {
    let countedValue = 0;
    const items = [];
    for (const entry of entries.values()) {
        if (!(entry.count > 0)) continue;
        const { rate, bestItemHrid, note } = explainTokenValue(entry.itemHrid, creditRates);
        const settingOff = !isTokenIncluded(entry.itemHrid);
        const counted = entry.counted && !settingOff;
        const value = counted ? entry.heldValue : rate > 0 ? rate * entry.count : 0;
        if (counted) countedValue += value;
        items.push({
            itemHrid: entry.itemHrid,
            name: entry.name,
            kind: tokenKind(entry.itemHrid),
            // What `rate` is per: a seal scroll is priced per scroll (its tokens' worth), the rest per token
            unit:
                entry.itemHrid !== LABYRINTH_TOKEN_HRID && LABYRINTH_VALUED_HRIDS.has(entry.itemHrid)
                    ? 'scroll'
                    : 'token',
            count: entry.count,
            rate: rate > 0 ? rate : null,
            value,
            bestItemHrid,
            bestItemName: bestItemHrid
                ? itemDetailMap?.[bestItemHrid]?.name || bestItemHrid.split('/').pop().replace(/_/g, ' ')
                : null,
            note,
            counted,
            // Why a token is not counted: its include setting, or a net worth exclusion
            excludedBy: counted ? null : settingOff ? 'setting' : 'exclusion',
            unpriced: !(rate > 0),
        });
    }
    items.sort((a, b) => b.value - a.value);
    return { value: countedValue, items };
}

/**
 * One status for a run that saw the exclusion list at two moments: pending if either was, else failed if either was.
 * @param {'loaded'|'pending'|'failed'} start
 * @param {'loaded'|'pending'|'failed'} end
 * @returns {'loaded'|'pending'|'failed'}
 */
function combineExclusionStatus(start, end) {
    if (start === 'pending' || end === 'pending') return 'pending';
    if (start === 'failed' || end === 'failed') return 'failed';
    return 'loaded';
}

/**
 * Create empty networth data structure
 *
 * Returned when there was nothing to price with — no game data, or no market
 * data at all. `unavailable` says so, because every figure in it is a zero
 * that measures nothing and must not be recorded as a reading.
 *
 * @returns {Object} Empty networth data
 */
function createEmptyNetworthData() {
    return {
        unavailable: true,
        totalNetworth: 0,
        partial: { count: 0, names: [] },
        keyUnpriced: { count: 0, names: [] },
        coins: 0,
        countedCoins: 0,
        excluded: { total: 0, items: [] },
        tokens: { value: 0, items: [] },
        currentAssets: {
            total: 0,
            equipped: { value: 0, breakdown: [] },
            inventory: { value: 0, breakdown: [], byCategory: {} },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            total: 0,
            houses: { totalCost: 0, breakdown: [] },
            abilities: {
                totalCost: 0,
                equippedCost: 0,
                breakdown: [],
                equippedBreakdown: [],
                otherBreakdown: [],
            },
            abilityBooks: {
                totalCost: 0,
                breakdown: [],
            },
            guildShrines: { totalCost: 0, tokens: 0, breakdown: [], known: false },
        },
    };
}
