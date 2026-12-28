/**
 * Market Data Utility
 * Centralized access to market prices with smart pricing mode handling
 */

import marketAPI from '../api/marketplace.js';
import config from '../core/config.js';
import { getCustomPrice } from '../features/settings/custom-price-overrides.js';
import { formatRelativeTime } from './formatters.js';
import { getIronCowValue } from './ironcow-valuation.js';
import { refreshMarketValues, reconcileBook } from './market-values.js';
import { patientTickPrice, PATIENT_TICK_SETTING_KEYS } from './patient-tick.js';

// Track logged warnings to prevent console spam
const loggedWarnings = new Set();

/**
 * A pricing mode forced on the `'profit'` context for the duration of one call.
 *
 * Some surfaces describe a flow the user's global pricing mode does not:
 * the marketplace's alchemy sort quotes insta-buying the input at ask and
 * insta-selling the outputs at bid, which is `'conservative'` whatever the
 * setting says. Rather than thread an override through every `getItemPrice`
 * call inside the profit calculators, the override sits here — the one place
 * that turns the setting into an ask/bid choice.
 */
let profitPricingModeOverride = null;

/** True only inside a {@link withProfitPricingMode} call made with `toBuyers` */
let sellingToBuyers = false;

/**
 * Run `fn` with the `'profit'` pricing context pinned to a specific mode.
 *
 * Synchronous only: the override is global for its duration, so an awaited
 * callback would leak it across whatever else ran in the meantime. Nesting is
 * safe — the previous override is restored, not cleared.
 *
 * @param {string|null} mode - A `profitCalc_pricingMode` value ('conservative'|'hybrid'|'optimistic'|'patientBuy'), or null for no override
 * @param {Function} fn - Synchronous callback
 * @param {Object} [options]
 * @param {boolean} [options.toBuyers=false] - Every sale in `fn` goes at once to the best buy offer: a custom sell
 *   price is no buyer and is ignored, and a sell-side read that names the ask or the average (a token priced off its
 *   shop) is answered with the bid. Buy-side reads, custom buy prices included, are untouched
 * @returns {*} Whatever `fn` returns
 */
export function withProfitPricingMode(mode, fn, { toBuyers = false } = {}) {
    const previous = profitPricingModeOverride;
    const previousToBuyers = sellingToBuyers;
    profitPricingModeOverride = mode;
    sellingToBuyers = previousToBuyers || toBuyers;
    try {
        return fn();
    } finally {
        profitPricingModeOverride = previous;
        sellingToBuyers = previousToBuyers;
    }
}

/**
 * Get item price based on pricing mode and context
 * @param {string} itemHrid - Item HRID
 * @param {Object} options - Configuration options
 * @param {number} [options.enhancementLevel=0] - Enhancement level
 * @param {string} [options.mode] - Pricing mode ('ask'|'bid'|'average'). If not provided, uses context or user settings
 * @param {string} [options.context] - Context hint ('profit'|'networth'|null). Used to determine pricing mode from settings
 * @param {string} [options.side='sell'] - Transaction side ('buy'|'sell') - used with 'profit' context to determine correct price
 * @param {boolean} [options.marketQuote=false] - Quote the order book even for an Iron Cow character, whose
 *   valuation setting otherwise answers with a vendor/coinify figure — for a real purchase, where only the
 *   book's price is what the coins have to cover
 * @returns {number|null} Price in gold, or null if no market data
 */
export function getItemPrice(itemHrid, options = {}) {
    return getItemPriceInfo(itemHrid, options).price;
}

/**
 * How `reconcileBook` should read one of the market API's answers: whose server it is from, and which sides it
 * already holds at the item's usual price, so that they are not taken for orders on the board.
 * @param {Object|null} priceData - From `marketAPI.getPrice`
 * @returns {Object} Options for `reconcileBook`
 */
function bookOptions(priceData) {
    return {
        foreign: marketAPI.liveSourced === true,
        askEstimated: priceData?.askEstimated === true,
        bidEstimated: priceData?.bidEstimated === true,
    };
}

/**
 * Price an item and say where the number came from.
 *
 * `getItemPrice` returns a bare number and always will — too much depends on
 * that shape. But an item with an empty order book
 * is still priced, from the game's official value map, and a caller that cannot
 * tell that apart from a real listing quietly reports an estimate as a quote.
 * Everything that used to mean "no market data" (`missing`, `hasMissingPrices`,
 * `hasPriceData`) stopped firing the day value-filling landed; this is how a
 * caller gets that signal back.
 *
 * @param {string} itemHrid - Item HRID
 * @param {Object} options - Same options as {@link getItemPrice}
 * @returns {{price: number|null, source: 'custom'|'book'|'value'|'vendor'|'coinify'|null, estimated: boolean}}
 *   `source` is `'custom'` for a user override, `'book'` for a live order-book price,
 *   `'value'` for one derived from the official value map (or a quote held to the item's usual price while the
 *   game has its price ranges off), `'vendor'` / `'coinify'` for an
 *   Iron Cow character valued by `profitCalc_ironCowValuation`, `null` when unpriced.
 *   `estimated` is true exactly when `source === 'value'`.
 */
export function getItemPriceInfo(itemHrid, options = {}) {
    const unpriced = { price: null, source: null, estimated: false };

    // Validate inputs
    if (!itemHrid || typeof itemHrid !== 'string') {
        return unpriced;
    }

    // Handle case where someone passes enhancementLevel as second arg (old API)
    if (typeof options === 'number') {
        options = { enhancementLevel: options };
    }

    // Ensure options is an object
    if (typeof options !== 'object' || options === null) {
        options = {};
    }

    const { enhancementLevel = 0, mode, context, side = 'sell', marketQuote = false } = options;

    // Check for custom price override. A custom sell price is what the player hopes to get, not somebody buying
    const saleToBuyers = sellingToBuyers && side === 'sell';
    const customPrice = saleToBuyers ? null : getCustomPrice(itemHrid, enhancementLevel, side);
    if (customPrice !== null) {
        return { price: customPrice, source: 'custom', estimated: false };
    }

    // An Iron Cow character valuing items off-market: one figure for both sides,
    // and no pricing mode or patient tick, because there is no book to price against
    const ironCowValue = marketQuote ? null : getIronCowValue(itemHrid, enhancementLevel);
    if (ironCowValue) {
        return { price: ironCowValue.price, source: ironCowValue.source, estimated: false };
    }

    // Get raw price data from API, reconciled against the official market value:
    // stale prices are clamped into the tradable range and an empty book is
    // valued the way the game values it.
    refreshMarketValues();
    const priceData = marketAPI.getPrice(itemHrid, enhancementLevel);
    const { ask, bid, askSource, bidSource } = reconcileBook(
        priceData?.ask ?? null,
        priceData?.bid ?? null,
        itemHrid,
        enhancementLevel,
        bookOptions(priceData)
    );

    if (ask === null && bid === null) {
        return unpriced;
    }

    // Determine pricing mode
    const requestedMode = mode || getPricingMode(context, side);
    const pricingMode =
        saleToBuyers && (requestedMode === 'ask' || requestedMode === 'average') ? 'bid' : requestedMode;

    // Validate pricing mode
    const validModes = ['ask', 'bid', 'average'];
    if (!validModes.includes(pricingMode)) {
        const warningKey = `mode:${pricingMode}`;
        if (!loggedWarnings.has(warningKey)) {
            console.warn(`[Market Data] Unknown pricing mode: ${pricingMode}, no price returned`);
            loggedWarnings.add(warningKey);
        }
        // A mode nobody recognises is a bug, and answering it with the ask (or
        // worse, 0) hides that bug behind a plausible number. Unpriced is honest.
        return unpriced;
    }

    // Patient +1 tick: only where the side was resolved from the user's profit mode
    // (an explicit `mode` caller asked for that exact book side), and only for a
    // price read off the live book — a value-map estimate has no queue to jump.
    const tickable = !mode && context === 'profit';

    const resolveSide = (value, source, basis) => {
        if (typeof value !== 'number' || value < 0) {
            return unpriced;
        }
        const price =
            tickable && source === 'book'
                ? patientTickPrice(value, side, basis, {
                      ask,
                      bid,
                      askEstimated: askSource === 'value',
                      bidEstimated: bidSource === 'value',
                      itemHrid,
                      enhancementLevel,
                  })
                : value;
        return { price, source, estimated: source === 'value' };
    };

    // Return price based on mode
    switch (pricingMode) {
        case 'ask':
            return resolveSide(ask, askSource, 'ask');
        case 'bid':
            return resolveSide(bid, bidSource, 'bid');
        case 'average': {
            if (typeof ask !== 'number' || typeof bid !== 'number') {
                return unpriced;
            }

            if (ask < 0 || bid < 0) {
                return unpriced;
            }

            // An average is only as solid as its weaker half
            const estimated = askSource === 'value' || bidSource === 'value';
            return { price: (ask + bid) / 2, source: estimated ? 'value' : 'book', estimated };
        }
        default:
            return resolveSide(ask, askSource, 'ask');
    }
}

/**
 * Whether an item's price is an estimate from the official value map rather
 * than a live order-book quote. The parallel-check counterpart of
 * {@link isPriceOverridden}, for callers that hold a bare number.
 * @param {string} itemHrid - Item HRID
 * @param {Object} [options] - Same options as {@link getItemPrice}
 * @returns {boolean}
 */
export function isPriceEstimated(itemHrid, options = {}) {
    return getItemPriceInfo(itemHrid, options).estimated;
}

/**
 * Check whether a custom price override applies to a given item/side.
 * `getItemPrice` returns a bare number for backward compatibility, so callers that need to
 * know whether that number came from the user's own price overrides (rather than the market)
 * can check this in parallel instead of relying on `getItemPrice`'s return shape.
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @param {string} [side='sell'] - Transaction side ('buy'|'sell')
 * @returns {boolean} True if a custom price override is set for this item/enhancement/side
 */
export function isPriceOverridden(itemHrid, enhancementLevel = 0, side = 'sell') {
    if (!itemHrid || typeof itemHrid !== 'string') {
        return false;
    }

    return getCustomPrice(itemHrid, enhancementLevel, side) !== null;
}

/**
 * A pure market ask price, bypassing custom overrides and Iron Cow valuation.
 *
 * `getItemPrice` deliberately returns an Iron Cow character's off-market valuation instead of
 * the book price — right for profit math, wrong for "what would this cost to buy on the
 * market". A display that converts a coin figure into units of a tradable good (e.g. Cowbells)
 * wants the real ask on any character, IC included.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {number|null} The reconciled market ask price, or null if unpriced
 */
export function getRawMarketAskPrice(itemHrid, enhancementLevel = 0) {
    if (!itemHrid || typeof itemHrid !== 'string') {
        return null;
    }
    refreshMarketValues();
    const priceData = marketAPI.getPrice(itemHrid, enhancementLevel);
    const { ask } = reconcileBook(
        priceData?.ask ?? null,
        priceData?.bid ?? null,
        itemHrid,
        enhancementLevel,
        bookOptions(priceData)
    );
    return typeof ask === 'number' && ask >= 0 ? ask : null;
}

/**
 * Get a short, human-readable description of how stale the current market price data is.
 * Backed by marketAPI's fetch timestamp (data is refreshed at most every CACHE_DURATION).
 * @param {number|null} [ageMs] - Age of the prices a figure was worked out from, when those may not be the current ones
 * @returns {string|null} e.g. "prices 4m old", "prices updated just now", or null if no data loaded yet
 */
export function getPriceAgeString(ageMs = marketAPI.getDataAge()) {
    if (ageMs === null) {
        return null;
    }

    const relative = formatRelativeTime(ageMs);
    return relative === 'Just now' ? 'prices updated just now' : `prices ${relative} old`;
}

/**
 * The raw order-book price an item sells at under the active profit pricing mode: the bid for an instant sale,
 * the ask for a patient one (one tick better when the patient-sell tick is on, like {@link getItemPriceInfo}).
 *
 * Stricter than `getItemPrice`: a custom override, an Iron Cow figure or a value-map estimate on that side is no
 * order anyone can sell into, so each answers null, and none of them hides a real order that is there.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {number|null} Price per item before market tax, or null when no real order stands on that side
 */
export function getModeBookSellPrice(itemHrid, enhancementLevel = 0) {
    const prices = getItemPrices(itemHrid, enhancementLevel);
    if (!prices || prices.source) return null;
    const basis = getPricingMode('profit', 'sell');
    const onAsk = basis === 'ask';
    const price = onAsk ? prices.ask : prices.bid;
    if (!(price > 0) || (onAsk ? prices.askEstimated : prices.bidEstimated)) return null;
    if (!onAsk) return price;
    return patientTickPrice(price, 'sell', 'ask', {
        ask: prices.ask,
        bid: prices.bid,
        askEstimated: prices.askEstimated,
        bidEstimated: prices.bidEstimated,
        itemHrid,
        enhancementLevel,
    });
}

/**
 * Get all price variants for an item
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {Object|null} Object with {ask, bid, average, askEstimated, bidEstimated} or null if no
 *   market data. The `*Estimated` flags are true when that side was filled in from the official
 *   value map, or held to the usual price, rather than read off a live order book. An Iron Cow character valued by
 *   `profitCalc_ironCowValuation` gets that value on every side, with `source` naming it.
 */
export function getItemPrices(itemHrid, enhancementLevel = 0) {
    const ironCowValue = getIronCowValue(itemHrid, enhancementLevel);
    if (ironCowValue) {
        const { price, source } = ironCowValue;
        return { ask: price, bid: price, average: price, askEstimated: false, bidEstimated: false, source };
    }

    refreshMarketValues();
    const priceData = marketAPI.getPrice(itemHrid, enhancementLevel);
    const { ask, bid, askSource, bidSource } = reconcileBook(
        priceData?.ask ?? null,
        priceData?.bid ?? null,
        itemHrid,
        enhancementLevel,
        bookOptions(priceData)
    );

    if (ask === null && bid === null) {
        return null;
    }

    return {
        ask,
        bid,
        // A one-sided book averages to the side that exists. `(ask + bid) / 2`
        // with one side null coerced it to 0 and quoted half the real price —
        // a number that looks like a midpoint and is a fabrication.
        average: ask !== null && bid !== null ? (ask + bid) / 2 : (ask ?? bid),
        askEstimated: askSource === 'value',
        bidEstimated: bidSource === 'value',
    };
}

/**
 * Format price with K/M/B suffixes
 * @param {number} amount - Amount to format
 * @param {Object} options - Formatting options
 * @param {number} [options.decimals=1] - Number of decimal places
 * @param {boolean} [options.showZero=true] - Whether to show '0' for zero values
 * @returns {string} Formatted price string
 */
export function formatPrice(amount, options = {}) {
    const { decimals = 1, showZero = true } = options;

    if (amount === null || amount === undefined) {
        return '--';
    }

    if (amount === 0) {
        return showZero ? '0' : '--';
    }

    const absAmount = Math.abs(amount);
    const sign = amount < 0 ? '-' : '';

    if (absAmount >= 1_000_000_000) {
        return `${sign}${(absAmount / 1_000_000_000).toFixed(decimals)}B`;
    } else if (absAmount >= 1_000_000) {
        return `${sign}${(absAmount / 1_000_000).toFixed(decimals)}M`;
    } else if (absAmount >= 1_000) {
        return `${sign}${(absAmount / 1_000).toFixed(decimals)}K`;
    } else {
        return `${sign}${absAmount.toFixed(decimals)}`;
    }
}

/**
 * Determine pricing mode from context and user settings
 * @param {string} [context] - Context hint ('profit'|'networth'|null)
 * @param {string} [side='sell'] - Transaction side ('buy'|'sell') - used with 'profit' context
 * @returns {string} Pricing mode ('ask'|'bid'|'average')
 */
export function getPricingMode(context, side = 'sell') {
    // If no context, default to 'ask'
    if (!context) {
        return 'ask';
    }

    // Validate context is a string
    if (typeof context !== 'string') {
        return 'ask';
    }

    // Get pricing mode from settings based on context
    switch (context) {
        case 'profit': {
            const profitMode = profitPricingModeOverride || config.getSettingValue('profitCalc_pricingMode');

            // Convert profit calculation modes to price types based on transaction side
            // Conservative: Ask/Bid (instant buy materials, instant sell output)
            // Hybrid: Ask/Ask (instant buy materials, patient sell output)
            // Optimistic: Bid/Ask (patient buy materials, patient sell output)
            // Patient Buy: Bid/Bid (patient buy materials, instant sell output)
            let selectedPriceType;
            switch (profitMode) {
                case 'conservative':
                    selectedPriceType = side === 'buy' ? 'ask' : 'bid';
                    break;
                case 'hybrid':
                    selectedPriceType = 'ask'; // Ask for both buy and sell
                    break;
                case 'optimistic':
                    selectedPriceType = side === 'buy' ? 'bid' : 'ask';
                    break;
                case 'patientBuy':
                    selectedPriceType = 'bid'; // Bid for both buy and sell
                    break;
                default:
                    selectedPriceType = 'ask';
            }
            return selectedPriceType;
        }
        case 'networth': {
            return config.getSettingValue('networth_pricingMode') || 'ask';
        }
        default: {
            const warningKey = `context:${context}`;
            if (!loggedWarnings.has(warningKey)) {
                console.warn(`[Market Data] Unknown context: ${context}, defaulting to ask`);
                loggedWarnings.add(warningKey);
            }
            return 'ask';
        }
    }
}

/**
 * Get prices for multiple items in batch
 * @param {Array<{itemHrid: string, enhancementLevel?: number}>} items - Array of items to price
 * @param {Object} options - Configuration options
 * @param {string} [options.mode] - Pricing mode ('ask'|'bid'|'average')
 * @param {string} [options.context] - Context hint ('profit'|'networth'|null)
 * @param {string} [options.side='sell'] - Transaction side ('buy'|'sell')
 * @returns {Map<string, number>} Map of itemHrid+enhancementLevel to price
 */
export function getItemPricesBatch(items, options = {}) {
    const result = new Map();

    for (const item of items) {
        const key = `${item.itemHrid}:${item.enhancementLevel || 0}`;
        const price = getItemPrice(item.itemHrid, {
            enhancementLevel: item.enhancementLevel || 0,
            mode: options.mode,
            context: options.context,
            side: options.side,
        });

        if (price !== null) {
            result.set(key, price);
        }
    }

    return result;
}

/**
 * Call back whenever a buy-side 'profit' price may have moved: the pricing mode or a
 * patient-tick setting changed, or the market feed updated. For a display that shows such
 * a price and has no owner redrawing it (a marketplace material tab's cost).
 * @param {Function} callback - Called with no arguments; may fire in bursts
 * @returns {Function} Unsubscribe; removes every listener this call added, safe to call more than once
 */
export function onProfitPriceInputsChange(callback) {
    const offs = [];
    for (const key of ['profitCalc_pricingMode', ...PATIENT_TICK_SETTING_KEYS]) {
        const off = config.onSettingChange?.(key, callback);
        if (typeof off === 'function') offs.push(off);
    }
    const onMarket = () => callback();
    marketAPI.on?.(onMarket);
    return () => {
        for (const off of offs.splice(0)) off();
        marketAPI.off?.(onMarket);
    };
}

export default {
    getItemPrice,
    getItemPriceInfo,
    isPriceEstimated,
    getItemPrices,
    formatPrice,
    getPricingMode,
    getItemPricesBatch,
    isPriceOverridden,
    getPriceAgeString,
};
