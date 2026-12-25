/**
 * Profit Calculation Helpers
 * Pure functions for profit/rate calculations used across features
 *
 * These functions consolidate duplicated calculations from:
 * - profit-calculator.js
 * - gathering-profit.js
 * - task-profit-calculator.js
 * - action-time-display.js
 * - tooltip-prices.js
 */

import {
    SECONDS_PER_HOUR,
    HOURS_PER_DAY,
    DRINKS_PER_HOUR_BASE,
    MARKET_TAX,
    MIN_ACTION_TIME_SECONDS,
    floorPriceAfterTax,
} from './profit-constants.js';
import { getItemPriceInfo, getPricingMode } from './market-data.js';
import { getCustomPrice } from '../features/settings/custom-price-overrides.js';
import { getShopCoinCost } from './game-lookups.js';
import { getProductionCost, getProductionCostDetailed } from './enhancement-pricing.js';
import { isIronCowCharacter } from './ironcow-valuation.js';

/**
 * Calculate actions per hour from action time
 * @param {number} actionTimeSeconds - Time per action in seconds
 * @returns {number} Actions per hour (0 if invalid input)
 *
 * @example
 * calculateActionsPerHour(6) // Returns 600 (3600 / 6)
 * calculateActionsPerHour(0) // Returns 0 (invalid)
 */
export function calculateActionsPerHour(actionTimeSeconds) {
    if (!actionTimeSeconds || actionTimeSeconds <= 0) {
        return 0;
    }
    return SECONDS_PER_HOUR / Math.max(MIN_ACTION_TIME_SECONDS, actionTimeSeconds);
}

/**
 * Calculate effective actions per hour after efficiency
 * @param {number} actionsPerHour - Base actions per hour (without efficiency)
 * @param {number} [efficiencyMultiplier=1] - Efficiency multiplier (1 + efficiencyPercent/100)
 * @returns {number} Effective actions per hour (0 if invalid input)
 *
 * @example
 * calculateEffectiveActionsPerHour(600, 1.2) // Returns 720
 */
export function calculateEffectiveActionsPerHour(actionsPerHour, efficiencyMultiplier = 1) {
    if (!actionsPerHour || actionsPerHour <= 0) {
        return 0;
    }
    if (!efficiencyMultiplier || efficiencyMultiplier <= 0) {
        return 0;
    }
    return actionsPerHour * efficiencyMultiplier;
}

/**
 * Calculate hours needed for a number of actions
 * @param {number} actionCount - Number of queued actions
 * @param {number} actionsPerHour - Actions per hour rate
 * @returns {number} Hours needed (0 if invalid input)
 *
 * @example
 * calculateHoursForActions(600, 600) // Returns 1
 * calculateHoursForActions(1200, 600) // Returns 2
 */
export function calculateHoursForActions(actionCount, actionsPerHour) {
    if (!actionsPerHour || actionsPerHour <= 0) {
        return 0;
    }
    return actionCount / actionsPerHour;
}

/**
 * Calculate seconds needed for a number of actions
 * @param {number} actionCount - Number of queued actions
 * @param {number} actionsPerHour - Actions per hour rate
 * @returns {number} Seconds needed (0 if invalid input)
 *
 * @example
 * calculateSecondsForActions(100, 600) // Returns 600 (100/600 * 3600)
 */
export function calculateSecondsForActions(actionCount, actionsPerHour) {
    return calculateHoursForActions(actionCount, actionsPerHour) * SECONDS_PER_HOUR;
}

/**
 * Calculate profit per action from hourly profit data
 *
 * IMPORTANT: This assumes profitPerHour already includes efficiency.
 * The formula works because:
 * - profitPerHour = actionsPerHour × efficiencyMultiplier × profitPerItem
 * - profitPerHour / actionsPerHour = efficiencyMultiplier × profitPerItem
 * - This gives profit per ATTEMPT (what the queue shows)
 *
 * @param {number} profitPerHour - Profit per hour (includes efficiency)
 * @param {number} actionsPerHour - Base actions per hour (without efficiency)
 * @returns {number} Profit per action (0 if invalid input)
 *
 * @example
 * // With 150% efficiency (2.5x), 600 actions/hr, 50 profit/item:
 * // profitPerHour = 600 × 2.5 × 50 = 75,000
 * calculateProfitPerAction(75000, 600) // Returns 125 (profit per action)
 */
export function calculateProfitPerAction(profitPerHour, actionsPerHour) {
    if (!actionsPerHour || actionsPerHour <= 0) {
        return 0;
    }
    return profitPerHour / actionsPerHour;
}

/**
 * Calculate total profit for a number of actions
 *
 * @param {number} profitPerHour - Profit per hour (includes efficiency)
 * @param {number} actionsPerHour - Base actions per hour (without efficiency)
 * @param {number} actionCount - Number of queued actions
 * @returns {number} Total profit (0 if invalid input)
 *
 * @example
 * // Queue shows "Produce 100 times" with 75,000 profit/hr and 600 actions/hr
 * calculateTotalProfitForActions(75000, 600, 100) // Returns 12,500
 */
export function calculateTotalProfitForActions(profitPerHour, actionsPerHour, actionCount) {
    const profitPerAction = calculateProfitPerAction(profitPerHour, actionsPerHour);
    return profitPerAction * actionCount;
}

/**
 * Calculate profit per day from hourly profit
 * @param {number} profitPerHour - Profit per hour
 * @returns {number} Profit per day
 *
 * @example
 * calculateProfitPerDay(10000) // Returns 240,000
 */
export function calculateProfitPerDay(profitPerHour) {
    return profitPerHour * HOURS_PER_DAY;
}

/**
 * Calculate drink consumption rate with Drink Concentration
 * @param {number} drinkConcentration - Drink Concentration stat as decimal (e.g., 0.15 for 15%)
 * @returns {number} Drinks consumed per hour
 *
 * @example
 * calculateDrinksPerHour(0)    // Returns 12 (base rate)
 * calculateDrinksPerHour(0.15) // Returns 13.8 (12 × 1.15)
 */
export function calculateDrinksPerHour(drinkConcentration = 0) {
    return DRINKS_PER_HOUR_BASE * (1 + drinkConcentration);
}

/**
 * Calculate tea consumption costs per hour
 * @param {Object} params - Tea cost inputs
 * @param {Array} params.drinkSlots - Equipped drink slots
 * @param {number} params.drinkConcentration - Drink Concentration stat as decimal
 * @param {Object} params.itemDetailMap - Item detail map for names
 * @param {Function} params.getItemPrice - Price resolver function
 * @returns {Object} Tea costs breakdown
 */
export function calculateTeaCostsPerHour({
    drinkSlots = [],
    drinkConcentration = 0,
    itemDetailMap = {},
    getItemPrice,
}) {
    if (!Array.isArray(drinkSlots) || drinkSlots.length === 0) {
        return {
            costs: [],
            totalCostPerHour: 0,
            hasMissingPrices: false,
            drinksPerHour: calculateDrinksPerHour(drinkConcentration),
        };
    }

    const drinksPerHour = calculateDrinksPerHour(drinkConcentration);

    const costs = drinkSlots.reduce((entries, drink) => {
        if (!drink || !drink.itemHrid) {
            return entries;
        }

        const itemDetails = itemDetailMap[drink.itemHrid];
        const itemName = itemDetails?.name || 'Unknown';
        const price =
            typeof getItemPrice === 'function'
                ? getItemPrice(drink.itemHrid, { context: 'profit', side: 'buy' })
                : null;
        const isPriceMissing = price === null;
        const resolvedPrice = isPriceMissing ? 0 : price;
        const totalCost = resolvedPrice * drinksPerHour;

        entries.push({
            itemHrid: drink.itemHrid,
            itemName,
            pricePerDrink: resolvedPrice,
            drinksPerHour,
            totalCost,
            missingPrice: isPriceMissing,
        });

        return entries;
    }, []);

    const totalCostPerHour = costs.reduce((sum, entry) => sum + entry.totalCost, 0);
    const hasMissingPrices = costs.some((entry) => entry.missingPrice);

    return {
        costs,
        totalCostPerHour,
        hasMissingPrices,
        drinksPerHour,
    };
}

/**
 * The tax rate that actually applies to a character's output revenue.
 *
 * An Iron Cow character cannot use the marketplace at all, so nothing it
 * realizes — a vendor sale, a coinify, or the game's own value-map estimate
 * for an item with neither (the same fallback a market character's empty
 * order book gets) — ever pays the marketplace fee. The fallback case is
 * still a proxy for something this character cannot sell on the market
 * either way, not a sale on it, so it is untaxed for the same reason the
 * vendor/coinify figures are. The rate is character-wide rather than
 * per-item so every output-revenue call site gets it for free by going
 * through {@link calculatePriceAfterTax}.
 *
 * @param {number} [taxRate=MARKET_TAX] - The rate that would apply on a market character
 * @returns {number} `0` for the current Iron Cow character, `taxRate` otherwise
 */
export function outputTaxRate(taxRate = MARKET_TAX) {
    return isIronCowCharacter() ? 0 : taxRate;
}

/**
 * Calculate one unit's price after marketplace tax, floored to whole coins as the game pays it.
 * A character who pays no tax (Iron Cow) keeps the price as it is. For anything that is not one
 * unit's listing price (an average, an expected value, a total, a synthetic or craft value, a rate)
 * use {@link calculateValueAfterTax}, which does not floor.
 * @param {number} price - One unit's listing price before tax
 * @param {number} [taxRate=MARKET_TAX] - Tax rate (e.g., 0.04 for 4%)
 * @returns {number} Price after tax deduction, in whole coins
 *
 * @example
 * calculatePriceAfterTax(100) // Returns 96 (MARKET_TAX is 4% since the September 2026 market patch)
 * calculatePriceAfterTax(6) // Returns 5 (5.76 floored)
 */
export function calculatePriceAfterTax(price, taxRate = MARKET_TAX) {
    const rate = outputTaxRate(taxRate);
    if (!(rate > 0)) return price;
    return floorPriceAfterTax(price, rate);
}

/**
 * The tax the game takes off ONE unit sold at `price`: the price less what {@link calculatePriceAfterTax} leaves.
 * Whole coins, since the game pays qty * floor(price * 0.96); zero for a character who pays none (Iron Cow).
 * A figure that sells many units multiplies this by the count, never the 4% by a gross total, so a cheap item's
 * rounding is not lost (at 6 coins the tax is 1, not 0.24).
 * @param {number} price - One unit's listing price before tax
 * @param {number} [taxRate=MARKET_TAX] - Tax rate (e.g., 0.04 for 4%)
 * @returns {number} Coins of tax on one unit
 */
export function calculateSaleTax(price, taxRate = MARKET_TAX) {
    if (!(price > 0)) return 0;
    return price - calculatePriceAfterTax(price, taxRate);
}

/**
 * Tax taken off a value that is not one unit's listing price, without flooring: an average or expected
 * value, a total over several units, a synthetic or craft value, a token's worth. Same character-aware
 * rate as {@link calculatePriceAfterTax}.
 * @param {number} value - The value before tax
 * @param {number} [taxRate=MARKET_TAX] - Tax rate (e.g., 0.04 for 4%)
 * @returns {number} The value after tax, fractional
 */
export function calculateValueAfterTax(value, taxRate = MARKET_TAX) {
    return value * (1 - outputTaxRate(taxRate));
}

/**
 * Create a memoized price lookup closure backed by a fresh Map per calculation.
 * Caches results keyed on itemHrid + side + enhancementLevel to avoid redundant
 * market API calls within a single profit calculation pass.
 *
 * @param {Function} getItemPriceFn - Price resolver function (itemHrid, options) => number|null
 * @returns {Function} getCachedPrice(itemHrid, options) closure
 *
 * @example
 * const getCachedPrice = createPriceCache(getItemPrice);
 * const price = getCachedPrice('/items/cotton', { context: 'profit', side: 'sell' });
 */
export function createPriceCache(getItemPriceFn) {
    const priceCache = new Map();

    return function getCachedPrice(itemHrid, options) {
        const side = options?.side || '';
        const enhancementLevel = options?.enhancementLevel ?? '';
        const cacheKey = `${itemHrid}|${side}|${enhancementLevel}`;

        if (priceCache.has(cacheKey)) {
            return priceCache.get(cacheKey);
        }

        const price = getItemPriceFn(itemHrid, options);
        priceCache.set(cacheKey, price);
        return price;
    };
}

/**
 * Calculate action-based totals for production actions
 * Uses per-action base inputs (efficiency only affects time)
 *
 * @param {Object} params - Calculation parameters
 * @param {number} params.actionsCount - Number of queued actions
 * @param {number} params.actionsPerHour - Base actions per hour
 * @param {number} params.outputAmount - Items produced per action
 * @param {number} params.outputPrice - Output price per item (pre-tax)
 * @param {number|null} [params.priceAfterTax=null] - What the calculator netted per output item; absent, the
 *   listing price is floored here the same way
 * @param {number} params.gourmetBonus - Gourmet bonus as decimal (e.g., 0.1 for 10%)
 * @param {Array} [params.bonusDrops] - Entries with revenuePerAction and optional taxExempt for already-net EV
 * @param {Array} [params.materialCosts] - Material cost entries per action
 * @param {number} params.totalTeaCostPerHour - Tea cost per hour
 * @param {number} [params.efficiencyMultiplier=1] - Efficiency multiplier for time scaling
 * @param {boolean} [params.excludeSellTax=false] - Personal-use mode: charge no market tax
 * @param {number|null} [params.hoursTaken=null] - Hours the count really takes, for a caller that knows them (task
 *   badge, levels gained on the way); drinks are charged over it. Absent, the count over the hourly rate
 * @param {number} [params.prosperityCoinsPerAction=0] - Talisman Prosperity coins per action (untaxed; not revenue)
 * @returns {Object} Totals and time values
 */
export function calculateProductionActionTotalsFromBase({
    actionsCount,
    actionsPerHour,
    outputAmount,
    outputPrice,
    priceAfterTax = null,
    gourmetBonus,
    bonusDrops = [],
    materialCosts = [],
    totalTeaCostPerHour,
    efficiencyMultiplier = 1,
    excludeSellTax = false,
    prosperityCoinsPerAction = 0,
    hoursTaken = null,
}) {
    const effectiveActionsPerHour = calculateEffectiveActionsPerHour(actionsPerHour, efficiencyMultiplier);
    if (!effectiveActionsPerHour || effectiveActionsPerHour <= 0) {
        return {
            totalProsperityCoins: 0,
            totalBaseItems: 0,
            totalGourmetItems: 0,
            totalBaseRevenue: 0,
            totalGourmetRevenue: 0,
            totalBonusRevenue: 0,
            totalRevenue: 0,
            totalMarketTax: 0,
            totalMaterialCost: 0,
            totalTeaCost: 0,
            totalCosts: 0,
            totalProfit: 0,
            hoursNeeded: 0,
        };
    }
    // actionsCount represents completed actions (including efficiency repeats), so no
    // additional efficiencyMultiplier scaling is needed — it's already baked into the count.
    const totalBaseItems = outputAmount * actionsCount;
    const totalGourmetItems = outputAmount * gourmetBonus * actionsCount;
    const totalBaseRevenue = totalBaseItems * outputPrice;
    const totalGourmetRevenue = totalGourmetItems * outputPrice;
    const totalBonusRevenue = bonusDrops.reduce((sum, drop) => sum + (drop.revenuePerAction || 0) * actionsCount, 0);
    const totalRevenue = totalBaseRevenue + totalGourmetRevenue + totalBonusRevenue;
    // Missing metadata is a gross market value, preserving older callers (taxed below)
    // Tax by the unit, as the game takes it: each output item and each market-priced bonus drop is taxed at its own
    // price. A drop without its price (an older caller) falls back to the rate on its revenue
    const outputUnitTax = Number.isFinite(priceAfterTax) ? outputPrice - priceAfterTax : calculateSaleTax(outputPrice);
    const bonusTax = bonusDrops.reduce((sum, drop) => {
        if (drop.taxExempt) return sum;
        if (Number.isFinite(drop.priceEach) && Number.isFinite(drop.dropsPerAction)) {
            return sum + drop.dropsPerAction * actionsCount * calculateSaleTax(drop.priceEach);
        }
        return sum + (drop.revenuePerAction || 0) * actionsCount * outputTaxRate();
    }, 0);
    const totalMarketTax = excludeSellTax ? 0 : (totalBaseItems + totalGourmetItems) * (outputUnitTax || 0) + bonusTax;
    const totalMaterialCost = materialCosts.reduce((sum, material) => sum + material.totalCost * actionsCount, 0);
    const hoursNeeded = hoursTaken ?? calculateHoursForActions(actionsCount, effectiveActionsPerHour);
    const totalTeaCost = totalTeaCostPerHour * hoursNeeded;
    const totalCosts = totalMaterialCost + totalTeaCost + totalMarketTax;
    // Prosperity coins are paid, not sold: they add to profit but are not taxed revenue
    const totalProsperityCoins = (prosperityCoinsPerAction || 0) * actionsCount;
    const totalProfit = totalRevenue + totalProsperityCoins - totalCosts;

    return {
        totalProsperityCoins,
        totalBaseItems,
        totalGourmetItems,
        totalBaseRevenue,
        totalGourmetRevenue,
        totalBonusRevenue,
        totalRevenue,
        totalMarketTax,
        totalMaterialCost,
        totalTeaCost,
        totalCosts,
        totalProfit,
        hoursNeeded,
    };
}

/**
 * Calculate action-based totals for gathering actions
 * Uses per-action base inputs (efficiency only affects time)
 *
 * @param {Object} params - Calculation parameters
 * @param {number} params.actionsCount - Number of queued actions
 * @param {number} params.actionsPerHour - Base actions per hour
 * @param {Array} [params.baseOutputs] - Base outputs with revenuePerAction
 * @param {Array} [params.bonusDrops] - Entries with revenuePerAction and optional taxExempt for already-net EV
 * @param {number} params.processingRevenueBonusPerAction - Processing bonus per action
 * @param {Array} [params.processingConversions] - Processing conversions with per-action counts and both prices;
 *   absent, the bonus is taxed at the rate
 * @param {number} params.gourmetRevenueBonusPerAction - Gourmet bonus revenue per action
 * @param {number} params.drinkCostPerHour - Drink costs per hour
 * @param {number} [params.efficiencyMultiplier=1] - Efficiency multiplier for time scaling
 * @param {boolean} [params.excludeSellTax=false] - Personal-use mode: charge no market tax
 * @param {number|null} [params.hoursTaken=null] - Hours the count really takes, for a caller that knows them (task
 *   badge, levels gained on the way); drinks are charged over it. Absent, the count over the hourly rate
 * @returns {Object} Totals and time values
 */
export function calculateGatheringActionTotalsFromBase({
    actionsCount,
    actionsPerHour,
    baseOutputs = [],
    bonusDrops = [],
    processingRevenueBonusPerAction,
    processingConversions = null,
    gourmetRevenueBonusPerAction,
    drinkCostPerHour,
    efficiencyMultiplier = 1,
    excludeSellTax = false,
    hoursTaken = null,
}) {
    const effectiveActionsPerHour = calculateEffectiveActionsPerHour(actionsPerHour, efficiencyMultiplier);
    if (!effectiveActionsPerHour || effectiveActionsPerHour <= 0) {
        return {
            totalBaseRevenue: 0,
            totalBonusRevenue: 0,
            totalProcessingRevenue: 0,
            totalGourmetRevenue: 0,
            totalRevenue: 0,
            totalMarketTax: 0,
            totalDrinkCost: 0,
            totalCosts: 0,
            totalProfit: 0,
            hoursNeeded: 0,
        };
    }
    const totalBaseRevenue = baseOutputs.reduce(
        (sum, output) => sum + (output.revenuePerAction || 0) * actionsCount,
        0
    );
    const totalBonusRevenue = bonusDrops.reduce((sum, drop) => sum + (drop.revenuePerAction || 0) * actionsCount, 0);
    const totalProcessingRevenue = (processingRevenueBonusPerAction || 0) * actionsCount;
    const totalGourmetRevenue = (gourmetRevenueBonusPerAction || 0) * actionsCount;
    const totalRevenue = totalBaseRevenue + totalGourmetRevenue + totalBonusRevenue + totalProcessingRevenue;
    // Tax by the unit, as the game takes it (see the production totals above). The raw item a conversion consumes
    // was never sold, so its tax comes back off. Anything without the prices to do it by unit takes the rate
    const rate = outputTaxRate();
    const priced = (entry) => Number.isFinite(entry?.priceEach) && Number.isFinite(entry?.itemsPerAction);
    let totalMarketTax = 0;
    for (const output of baseOutputs) {
        totalMarketTax += priced(output)
            ? output.itemsPerAction * actionsCount * calculateSaleTax(output.priceEach)
            : (output.revenuePerAction || 0) * actionsCount * rate;
    }
    for (const drop of bonusDrops) {
        if (drop.taxExempt) continue;
        totalMarketTax +=
            Number.isFinite(drop.priceEach) && Number.isFinite(drop.dropsPerAction)
                ? drop.dropsPerAction * actionsCount * calculateSaleTax(drop.priceEach)
                : (drop.revenuePerAction || 0) * actionsCount * rate;
    }
    if (Array.isArray(processingConversions)) {
        for (const conversion of processingConversions) {
            totalMarketTax +=
                ((conversion.conversionsPerAction || 0) * calculateSaleTax(conversion.processedPriceEach || 0) -
                    (conversion.rawConsumedPerAction || 0) * calculateSaleTax(conversion.rawPriceEach || 0)) *
                actionsCount;
        }
    } else {
        totalMarketTax += totalProcessingRevenue * rate;
    }
    totalMarketTax += totalGourmetRevenue * rate;
    if (excludeSellTax) totalMarketTax = 0;
    const hoursNeeded = hoursTaken ?? calculateHoursForActions(actionsCount, effectiveActionsPerHour);
    const totalDrinkCost = drinkCostPerHour * hoursNeeded;
    const totalCosts = totalDrinkCost + totalMarketTax;
    const totalProfit = totalRevenue - totalCosts;

    return {
        totalBaseRevenue,
        totalBonusRevenue,
        totalProcessingRevenue,
        totalGourmetRevenue,
        totalRevenue,
        totalMarketTax,
        totalDrinkCost,
        totalCosts,
        totalProfit,
        hoursNeeded,
    };
}

/**
 * Resolve the best available price for an item through the full resolution chain:
 * custom override → shop floor → market price → production cost fallback
 *
 * @param {string} itemHrid - Item HRID
 * @param {Object} options - Configuration options
 * @param {number} [options.enhancementLevel=0] - Enhancement level
 * @param {string} [options.mode] - Pricing mode ('ask'|'bid'|'average')
 * @param {string} [options.context] - Context for pricing mode ('profit'|'networth')
 * @param {string} [options.side='sell'] - Transaction side ('buy'|'sell')
 * @param {{type: string, bonus: number}|null} [options.artisan=null] - The Artisan reduction a craft-cost fallback
 *   uses for one action type, when the caller scores other drinks than the character's (getProductionCostDetailed)
 * @returns {{ price: number|null, custom: boolean, missing: boolean, estimated: boolean }}
 *   `price` is null when nothing in the chain could price the item — unpriced, not free.
 *   `estimated` is true when the number is the game's official value for an item whose
 *   order book is empty, or a production-cost fallback: a figure, but not a quote.
 */
export function resolveItemPrice(itemHrid, options = {}) {
    const { enhancementLevel = 0, mode, context, side = 'sell', artisan = null } = options;

    // 1. Custom override — absolute priority
    const customPrice = getCustomPrice(itemHrid, enhancementLevel, side);
    if (customPrice !== null) {
        return { price: customPrice, custom: true, missing: false, estimated: false };
    }

    // 2. Market price (via getItemPriceInfo which handles pricing mode and provenance)
    const market = getItemPriceInfo(itemHrid, { enhancementLevel, mode, context, side });
    const marketPrice = market.price;

    // 3. Shop price floor (buy-side, +0 only: the shop sells the base item, never an
    // enhanced copy, so its price is the wrong figure for a +N input)
    if (side === 'buy' && enhancementLevel === 0) {
        const shopCost = getShopCoinCost(itemHrid);
        if (shopCost > 0 && (marketPrice === null || shopCost <= marketPrice)) {
            return { price: shopCost, custom: false, missing: false, estimated: false };
        }
    }

    if (marketPrice !== null) {
        return { price: marketPrice, custom: false, missing: false, estimated: market.estimated };
    }

    // 4. Production cost fallback — priced on the same ask/bid side the market
    // lookup above would have used. An explicit `mode` still wins; otherwise this
    // must go through `getPricingMode` like step 2 does, not default straight to
    // 'ask' — a caller pricing the buy side under 'optimistic'/'patientBuy' (bid)
    // got its craft-cost fallback quoted at ask, overstating cost for exactly the
    // items with no order book at all, and skewing the craft-vs-buy comparison
    // for upgrade items to boot.
    //
    // Only for +0. A craft yields a +0 item, so for an enhanced level it is the price
    // of a different thing: quoting it would present a +10 piece at its base craft cost.
    // An enhanced level with no listing stays unpriced and the caller decides (e.g. base
    // price plus enhancement materials).
    if (enhancementLevel === 0) {
        const prodCost = getProductionCost(itemHrid, mode || getPricingMode(context, side), context, artisan);
        if (prodCost > 0) {
            // `production` says the figure is a craft cost. `partial` says the bill is a lower bound: an input
            // (or an input's own input) nothing prices was counted as 0, so it is not what the item costs
            const costMode = mode || getPricingMode(context, side);
            const partial = Boolean(getProductionCostDetailed(itemHrid, costMode, context, null, artisan).partial);
            return {
                price: prodCost,
                custom: false,
                missing: false,
                estimated: true,
                production: true,
                ...(partial ? { partial: true } : {}),
            };
        }
    }

    // 5. No price found — null, so a caller that forgets to check `missing`
    // gets a visible NaN rather than a silent "this material is free"
    return { price: null, custom: false, missing: true, estimated: false };
}

export default {
    // Rate conversions
    calculateActionsPerHour,
    calculateEffectiveActionsPerHour,
    calculateHoursForActions,
    calculateSecondsForActions,

    // Profit
    calculateProfitPerAction,
    calculateTotalProfitForActions,
    calculateProfitPerDay,

    // Costs
    calculateDrinksPerHour,
    calculateTeaCostsPerHour,
    calculatePriceAfterTax,
    calculateSaleTax,
    calculateValueAfterTax,
    floorPriceAfterTax,
    outputTaxRate,
    createPriceCache,
    resolveItemPrice,

    calculateProductionActionTotalsFromBase,
    calculateGatheringActionTotalsFromBase,
};
