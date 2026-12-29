/**
 * Networth Item Valuation Worker Manager
 * Manages parallel item valuation calculations including enhancement paths
 */

import WorkerPool, { createIdlePoolReaper } from './worker-pool.js';
import {
    applyMirrorOptimization,
    BASE_SUCCESS_RATES,
    BLESSED_TEA_BASE_CHANCE,
    buildEnhancementMarkov,
} from './enhancement-calculator.js';
import { createMatrixMath } from './matrix-inverse.js';
import { getShopCoinCost } from './game-lookups.js';
import { yieldToBrowser } from './yield-to-browser.js';
import { TRAINEE_SHOP_PRICE } from './enhancement-pricing.js';
import { getArtisanBonus } from './artisan-bonus.js';
import { priceBase, priceGuarded, priceMaterial } from './enhancement-input-pricing.js';
import { getCapeBaseValue, isRefinedCape, isUntradableCape } from './untradable-cape.js';
import config from '../core/config.js';
import { withAbsurdAsksHeld } from './market-values.js';

// Worker pool instance
let workerPool = null;
const idleReaper = createIdlePoolReaper(
    () => terminateItemValueWorkerPool(),
    undefined,
    () => Boolean(workerPool) && (workerPool.getStats().busyWorkers > 0 || workerPool.getStats().queuedTasks > 0)
);

// Worker script as inline string.
// The Markov chain is not written here: a blob worker cannot import a module, so the real
// buildEnhancementMarkov is serialised in below and networth costs the same chain the tooltip
// quotes, clamp and blessed-tea chance included.
const WORKER_SCRIPT = `
// The matrix helper the chain needs, serialised in the same way the chain
// itself is — this used to importScripts ~600 KB of unminified math.js per
// worker for one 20x20 inverse.
const math = (${createMatrixMath.toString()})();

// Cache for item valuations
const valuationCache = new Map();

// Enhancement calculation BASE_SUCCESS_RATES
const BASE_SUCCESS_RATES = ${JSON.stringify(BASE_SUCCESS_RATES)};
const DEFAULT_BLESSED_TEA_CHANCE = ${BLESSED_TEA_BASE_CHANCE};
const buildEnhancementMarkov = ${buildEnhancementMarkov.toString()};
const applyMirrorOptimization = ${applyMirrorOptimization.toString()};

/**
 * Calculate production cost from crafting/upgrading recipe
 * @param {string} itemHrid - Item HRID
 * @param {Object} priceMap - Price map
 * @param {Object} recipes - Action detail map from game data
 * @param {Object} [flags] - When given, flags.partial is set true if any input (or the upgrade item)
 *   could not be priced even by its own production cost: the figure then understates the item
 * @returns {number} Production cost
 */
function calculateProductionCost(itemHrid, priceMap, recipes, flags) {
    // The recipe index is built on the main thread from the same any-output
    // rule calculateCraftingCost uses, and carries the matched output's count
    const action = recipes[itemHrid] || null;

    if (!action) {
        return 0;
    }

    let totalPrice = 0;

    // Sum up input material costs
    if (action.inputItems) {
        for (const input of action.inputItems) {
            // Match main thread: calculateCraftingCost prices inputs through
            // getMarketPrice, which honors networth_pricingMode. The manager
            // writes that mode's price at the plain base key (see priceMapFor)
            // and leaves the key unset when the mode has no price, which is
            // exactly main's "no price -> fall through" case. Reading :0_ask
            // here instead priced every input on the ask side no matter what
            // the setting said.
            let inputPrice = priceMap[input.itemHrid + ':0'];
            if (!(inputPrice > 0)) inputPrice = 0;

            // Recursively calculate production cost if no market price (matches main thread)
            if (inputPrice === 0) {
                inputPrice = calculateProductionCost(input.itemHrid, priceMap, recipes, flags);
            }
            if (flags && !(inputPrice > 0) && input.count > 0) flags.partial = true;

            totalPrice += inputPrice * input.count;
        }
    }

    // Artisan reduction, resolved on the main thread per action skill and shipped in the payload
    totalPrice *= 1 - (action.artisanBonus > 0 ? action.artisanBonus : 0);

    // Add upgrade item cost if this is an upgrade recipe (for refined items)
    if (action.upgradeItemHrid) {
        // Same mode-priced base key as the inputs above
        let upgradePrice = priceMap[action.upgradeItemHrid + ':0'];
        if (!(upgradePrice > 0)) upgradePrice = 0;

        // Recursively calculate production cost if no market price (matches main thread)
        if (upgradePrice === 0) {
            upgradePrice = calculateProductionCost(action.upgradeItemHrid, priceMap, recipes, flags);
        }
        if (flags && !(upgradePrice > 0)) flags.partial = true;

        totalPrice += upgradePrice;
    }

    // Divide by the matched output's count, as calculateCraftingCost does: an
    // action that yields ten of something does not make each one cost a batch.
    return totalPrice / (action.outputCount || 1);
}

/**
 * Calculate enhancement path cost using proper strategy optimization
 * @param {Object} params - Enhancement calculation parameters
 * @returns {number} Total cost
 */
function calculateEnhancementCost(params) {
    const { itemHrid, targetLevel, enhancementParams, itemDetails, priceMap, recipes, flags, inputPrices } = params;

    if (!itemDetails.enhancementCosts || targetLevel < 1 || targetLevel > 20) {
        return null;
    }

    const itemLevel = itemDetails.itemLevel || 1;

    // Get base item cost using realistic pricing (matches main thread logic)
    // The main thread prices every input with the shared rule and ships the figures (inputPrices);
    // a price map alone, from a caller that ships none, is read the old way below
    const basePrice =
        inputPrices && inputPrices.base && itemHrid in inputPrices.base
            ? inputPrices.base[itemHrid] || 0
            : getRealisticPrice(itemHrid, null, priceMap, recipes, flags);
    // The shipped partial reading is the shared rule's: the base that was CHOSEN (the crafting-cost
    // choice included) is a partial crafting bill
    if (flags && inputPrices && inputPrices.basePartial && inputPrices.basePartial[itemHrid]) flags.partial = true;

    // The base item is paid once whatever happens, so an unpriced one understates every level.
    // Together with an unpriced material (below) it makes the bill a partial one, not a price:
    // return null and the caller falls back to the base item's price, as the main thread does
    // when the path reports pricesPartial.
    // An untradable cape's base is the cape setting's assumption: at its 0 the run is just the
    // materials, flagged partial through basePartial above, not an unpriced input
    const baseAssumed = Boolean(inputPrices && inputPrices.baseAssumed && inputPrices.baseAssumed[itemHrid]);
    if (!(basePrice > 0) && !baseAssumed) return null;
    let hasUnpricedMaterial = false;

    // Build cost array for each level by testing all protection strategies
    const targetCosts = new Array(targetLevel + 1);
    targetCosts[0] = basePrice;
    // Per level: whether the cheapest traditional strategy spends a protection that is a partial bill
    const levelPartial = new Array(targetLevel + 1).fill(false);

    for (let level = 1; level <= targetLevel; level++) {
        // Calculate per-attempt material cost (sum of ALL materials)
        let perAttemptMaterialCost = 0;
        if (itemDetails.enhancementCosts && itemDetails.enhancementCosts.length > 0) {
            for (const material of itemDetails.enhancementCosts) {
                let materialPrice = 0;

                // The shared rule's figure, shipped from the main thread: trainee charms, coins, custom
                // prices, the shop floor and the net-worth mode are all settled there
                if (inputPrices && inputPrices.material && material.itemHrid in inputPrices.material) {
                    materialPrice = inputPrices.material[material.itemHrid] || 0;
                    if (!(materialPrice > 0) && material.count > 0) hasUnpricedMaterial = true;
                    if (
                        flags &&
                        materialPrice > 0 &&
                        inputPrices.materialPartial &&
                        inputPrices.materialPartial[material.itemHrid] &&
                        material.count > 0
                    ) {
                        flags.partial = true;
                    }
                } else if (material.itemHrid.startsWith('/items/trainee_')) {
                    materialPrice = (inputPrices && inputPrices.traineePrice) || ${TRAINEE_SHOP_PRICE};
                } else if (material.itemHrid === '/items/coin') {
                    materialPrice = 1; // Coins have face value of 1
                } else {
                    // Try to get market price from priceMap
                    const hasMarketData = (material.itemHrid + ':0_ask') in priceMap || (material.itemHrid + ':0') in priceMap;

                    if (hasMarketData) {
                        let ask = priceMap[material.itemHrid + ':0_ask'];
                        if (ask === undefined) ask = priceMap[material.itemHrid + ':0'];
                        let bid = priceMap[material.itemHrid + ':0_bid'];

                        // Match MCS behavior: when only one side is quoted, both sides use it. A missing
                        // side arrives as null (the order book's own answer) as well as -1, and
                        // null < 0 is false, so "not a positive number" is what missing looks like -
                        // the same test getEnhancementMaterialPrice runs on the main thread.
                        if (ask > 0 && !(bid > 0)) {
                            bid = ask;
                        }
                        if (bid > 0 && !(ask > 0)) {
                            ask = bid;
                        }

                        // MCS uses just ask for material prices (matches main thread)
                        materialPrice = ask > 0 ? ask : 0;
                    } else {
                        materialPrice = 0;
                    }

                    // A key present but quoted -1 on both sides — the marketplace's "no live
                    // order" — is not a price, it is an absent book, and taking it literally
                    // charged the run a negative amount per attempt. Main's
                    // getEnhancementMaterialPrice falls back to the craft cost and then to 0
                    // (never the vendor price), so an entry with nothing positive on either side
                    // does the same here. A material still at 0 makes the whole
                    // enhancement-path valuation unavailable (null below) rather than a partial
                    // bill shown as the item's value.
                    if (!(materialPrice > 0)) {
                        // A craft cost that skipped an unpriced input of its own is a partial bill:
                        // the path is still the value, but its caller is told (flags.partial)
                        const materialFlags = { partial: false };
                        materialPrice = calculateProductionCost(material.itemHrid, priceMap, recipes, materialFlags);
                        if (materialPrice > 0 && materialFlags.partial && flags) flags.partial = true;
                    }
                    if (!(materialPrice > 0) && material.count > 0) hasUnpricedMaterial = true;
                }

                perAttemptMaterialCost += materialPrice * material.count;
            }
        }

        if (hasUnpricedMaterial) return null;

        // Test no protection (protectFrom = 0)
        let minCost = Infinity;
        let minPartial = false;
        const noProtResult = calculateStrategyRealCost(
            enhancementParams,
            itemLevel,
            level,
            0,
            perAttemptMaterialCost,
            basePrice,
            priceMap,
            itemDetails,
            itemHrid,
            recipes,
            inputPrices,
            null
        );
        if (noProtResult < minCost) {
            minCost = noProtResult;
        }

        // Test protection from level 2 to current level
        for (let protectFrom = 2; protectFrom <= level; protectFrom++) {
            const strategyInfo = { protectionPartial: false };
            const protResult = calculateStrategyRealCost(
                enhancementParams,
                itemLevel,
                level,
                protectFrom,
                perAttemptMaterialCost,
                basePrice,
                priceMap,
                itemDetails,
                itemHrid,
                recipes,
                inputPrices,
                strategyInfo
            );
            if (protResult < minCost) {
                minCost = protResult;
                minPartial = strategyInfo.protectionPartial;
            }
        }

        targetCosts[level] = minCost;
        levelPartial[level] = minPartial;
    }

    // Apply Philosopher's Mirror optimization, through the same serialised sweep the tooltip
    // path runs, so the two cannot drift (it starts at +3: the game will not mirror below +2).
    // The tooltip prices the mirror with getRealisticBaseItemPrice; so does this, rather than the
    // pricing-mode price, which on a wide ask/bid spread quotes a different mirror than the path
    // the same item takes on the main thread
    const mirrorPrice = getRealisticPrice('/items/philosophers_mirror', null, priceMap, recipes, undefined, inputPrices);

    // A Blessed Tea mirror success can be +2; same chance the chain gives an ordinary success
    const mirrorBlessedChance = (enhancementParams.teas?.blessed ?? enhancementParams.blessedTea)
        ? Math.min(1, (enhancementParams.blessedTeaBonus ?? DEFAULT_BLESSED_TEA_CHANCE) * (enhancementParams.guzzlingBonus ?? 1))
        : 0;
    const traditionalCosts = [...targetCosts];
    // A refined piece is mirrored with plain copies of its unrefined base: the route is compared with
    // the copy's price in place (the main thread's rule), not repriced after a refined-priced route wins
    // An untradable cape's copy on the cape setting's "nothing" is worth 0, not the refined cape's bill
    const copyPrice = (inputPrices && inputPrices.copyPrice ? inputPrices.copyPrice[itemHrid] : 0) || 0;
    const copyAssumed = Boolean(inputPrices && inputPrices.copyAssumed && inputPrices.copyAssumed[itemHrid]);
    const copyCosts =
        copyPrice > 0 || copyAssumed
            ? traditionalCosts.map((cost, level) =>
                  level === 0 ? copyPrice : Math.max(0, cost - traditionalCosts[0]) + copyPrice
              )
            : null;
    const usedMirror = applyMirrorOptimization(targetCosts, mirrorPrice, mirrorBlessedChance, copyCosts);

    // Whether the inputs the finished plan SELECTED include a partial crafting bill: a level built the
    // traditional way is partial when its cheapest strategy spends a partial protection; a level built
    // with the mirror is partial when the mirror is, or either level it stands on is
    if (flags && inputPrices && inputPrices.guardedPartial) {
        const mirrorPartial = Boolean(inputPrices.guardedPartial['/items/philosophers_mirror']);
        const planPartial = [];
        for (let level = 0; level <= targetLevel; level++) {
            planPartial[level] =
                level >= 3 && usedMirror[level]
                    ? mirrorPartial || planPartial[level - 1] || planPartial[level - 2]
                    : levelPartial[level];
        }
        if (planPartial[targetLevel]) flags.partial = true;
        // A refined piece's mirror route consumes copies of the unrefined base, priced separately: when
        // the route is the one chosen, that base's crafting bill counts too
        if (usedMirror[targetLevel] && inputPrices.copyPartial && inputPrices.copyPartial[itemHrid]) {
            flags.partial = true;
        }
    }

    // The sweep already priced every consumed copy at the plain base's price (the main thread's leaf
    // rule), so both threads total the same plan
    return targetCosts[targetLevel];
}

/**
 * Calculate real cost for a specific protection strategy
 * Now includes support for Blessed Tea
 */
function calculateStrategyRealCost(
    enhancementParams,
    itemLevel,
    targetLevel,
    protectFrom,
    perAttemptMaterialCost,
    baseItemPrice,
    priceMap,
    itemDetails,
    itemHrid,
    recipes,
    inputPrices,
    info
) {
    const { enhancingLevel, toolBonus, guzzlingBonus = 1.0, blessedTeaBonus = DEFAULT_BLESSED_TEA_CHANCE } = enhancementParams;
    // getEnhancingParams() nests Blessed at teas.blessed; older callers pass a flat blessedTea
    const blessedTea = Boolean(enhancementParams.teas?.blessed ?? enhancementParams.blessedTea);

    // Calculate success multiplier
    let totalBonus;
    if (enhancingLevel >= itemLevel) {
        const levelAdvantage = 0.05 * (enhancingLevel - itemLevel);
        totalBonus = 1 + (toolBonus + levelAdvantage) / 100;
    } else {
        totalBonus = 1 - 0.5 * (1 - enhancingLevel / itemLevel) + toolBonus / 100;
    }

    // Build Markov chain (shared with the main-thread calculator)
    const markov = buildEnhancementMarkov(math, {
        baseSuccessRates: BASE_SUCCESS_RATES,
        successMultiplier: totalBonus,
        targetLevel,
        protectFrom,
        blessedTea,
        guzzlingBonus,
        blessedTeaBonus,
    });

    // Solve for expected attempts and protections
    const Q = markov.subset(math.index(math.range(0, targetLevel), math.range(0, targetLevel)));
    const I = math.identity(targetLevel);
    const M = math.inv(math.subtract(I, Q));

    let attempts = 0;
    for (let i = 0; i < targetLevel; i++) {
        attempts += M.get([0, i]);
    }

    // Calculate expected protection uses
    let protections = 0;
    if (protectFrom > 0 && protectFrom < targetLevel) {
        for (let i = protectFrom; i < targetLevel; i++) {
            const timesAtLevel = M.get([0, i]);
            const failureChance = markov.get([i, i - 1]);
            protections += timesAtLevel * failureChance;
        }
        // Conservation (talisman Special) keeps a protection item a failure would consume; the options priced
        // below are never a Philosopher's Mirror. Inline clamp: this script cannot import the main-thread helper
        const keptChance = Number(enhancementParams.conservation) > 0 ? Math.min(1, Number(enhancementParams.conservation)) : 0;
        protections *= 1 - keptChance;
    }

    // The cheapest protection that has a price: the item itself, Mirror of Protection and the item's
    // listed protection items, each at the shared rule's guarded price. An option nobody prices is not
    // an option; none priced leaves the strategy with no protection bill to quote, so it is dropped
    let protectionPrice = 0;
    if (protections > 0) {
        const options = [itemHrid, '/items/mirror_of_protection'];
        if (itemDetails.protectionItemHrids && itemDetails.protectionItemHrids.length > 0) {
            for (const protHrid of itemDetails.protectionItemHrids) options.push(protHrid);
        }
        protectionPrice = Infinity;
        let chosen = null;
        // A copy of the item itself is priced as its base is (the crafting-cost choice included), as the
        // main thread prices it; every other option at the shared rule's guarded price
        const shippedSelf = Boolean(inputPrices && inputPrices.base && itemHrid in inputPrices.base);
        for (const hrid of options) {
            const price =
                hrid === itemHrid && shippedSelf
                    ? inputPrices.base[itemHrid] || 0
                    : getRealisticPrice(hrid, hrid === itemHrid ? baseItemPrice : null, priceMap, recipes, undefined, inputPrices);
            if (price > 0 && price < protectionPrice) {
                protectionPrice = price;
                chosen = hrid;
            }
        }
        if (info && chosen && inputPrices) {
            const partials = chosen === itemHrid && shippedSelf ? inputPrices.basePartial : inputPrices.guardedPartial;
            if (partials) info.protectionPartial = Boolean(partials[chosen]);
        }
        if (protectionPrice === Infinity) return Infinity;
    }

    const materialCost = perAttemptMaterialCost * attempts;
    const protectionCost = protectionPrice * protections;

    return baseItemPrice + materialCost + protectionCost;
}

/**
 * Get realistic price for an item (matches main thread logic)
 * Handles inflation detection and fallbacks
 */
function getRealisticPrice(itemHrid, knownBasePrice, priceMap, recipes, outFlags, inputPrices) {
    if (inputPrices && inputPrices.guarded && itemHrid in inputPrices.guarded) {
        return inputPrices.guarded[itemHrid] || 0;
    }
    let ask = priceMap[itemHrid + ':0_ask'];
    if (ask === undefined) ask = priceMap[itemHrid + ':0'];
    if (ask === null || ask === undefined) ask = 0;

    let bid = priceMap[itemHrid + ':0_bid'];
    if (bid === null || bid === undefined) bid = 0;

    // Calculate production cost as fallback
    const productionFlags = { partial: false };
    const productionCost = calculateProductionCost(itemHrid, priceMap, recipes, productionFlags);

    // The caller is told (outFlags.partial) only when the figure returned is the production cost
    // and that cost skipped an unpriced input
    const result = (value, usedProduction) => {
        if (usedProduction && productionFlags.partial && outFlags) outFlags.partial = true;
        return value;
    };

    // If both ask and bid exist
    if (ask > 0 && bid > 0) {
        // If ask is significantly higher than bid (>30% markup), use max(bid, production)
        if (ask / bid > 1.3) {
            return result(Math.max(bid, productionCost), productionCost > bid);
        }
        // Otherwise use ask (normal market)
        return ask;
    }

    // If only ask exists
    if (ask > 0) {
        // If ask is inflated compared to production, use production
        if (productionCost > 0 && ask / productionCost > 1.3) {
            return result(productionCost, true);
        }
        // Otherwise use max of ask and production
        return result(Math.max(ask, productionCost), productionCost > ask);
    }

    // If only bid exists, use max(bid, production)
    if (bid > 0) {
        return result(Math.max(bid, productionCost), productionCost > bid);
    }

    // No market data - use production cost or known base price
    return productionCost > 0 ? result(productionCost, true) : knownBasePrice || 0;
}

/**
 * What one unenhanced copy is worth when the enhancement path cannot be priced: the pricing-mode
 * price, then the craft cost, then the shop's coin price - the order getMarketPrice runs on the
 * main thread (an openable's expected value never reaches an enhanced piece). Without the shop
 * step a shop-sold piece with no market quote was worth 0 here and its shop price there.
 */
function fallbackBasePrice(itemHrid, priceMap, recipes, shopCosts, outFlags, inputPrices) {
    let basePrice = priceMap[itemHrid + ':0'] || 0;
    // An untradable cape's whole fallback bill is the main thread's own figure, shipped in the payload:
    // the worker's recipe walk cannot know the cape setting's value for the recipe's base cape, so it
    // would price a refined cape at its refinement materials alone
    const shippedCape = inputPrices && inputPrices.capeFallback ? inputPrices.capeFallback[itemHrid] : null;
    if (basePrice === 0 && shippedCape) {
        if (outFlags && shippedCape.partial) outFlags.partial = true;
        return shippedCape.price;
    }
    if (basePrice === 0) {
        // A craft cost that skipped an unpriced input is a partial bill: still the value (the
        // main thread counts the priced inputs too), but reported so the display can say so
        const flags = { partial: false };
        basePrice = calculateProductionCost(itemHrid, priceMap, recipes, flags);
        if (basePrice > 0 && outFlags) outFlags.partial = flags.partial;
    }
    if (!(basePrice > 0)) {
        basePrice = (shopCosts && shopCosts[itemHrid]) || 0;
    }
    // An untradable cape nothing else prices: the cape setting's value, or 0 flagged partial, as the
    // main thread's fallback ends (shipped in inputPrices, since the worker cannot read settings)
    const cape = inputPrices && inputPrices.capeFallback ? inputPrices.capeFallback[itemHrid] : null;
    if (!(basePrice > 0) && cape) {
        basePrice = cape.price;
        if (outFlags && cape.partial) outFlags.partial = true;
    }
    return basePrice;
}

/**
 * Whether an item's fallback is the shipped untradable-cape bill, which carries its own partial reading.
 * @param {Object} inputPrices - Shipped input prices
 * @param {string} itemHrid - Item HRID
 * @returns {boolean}
 */
function isCapeFallback(inputPrices, itemHrid) {
    return Boolean(inputPrices && inputPrices.capeFallback && inputPrices.capeFallback[itemHrid]);
}

/**
 * Calculate value for a single item
 * @param {Object} data - Item data
 * @returns {Object} {itemIndex, value}
 */
function calculateItemValue(data) {
    const { itemIndex, item, priceMap, useHighEnhancementCost, minLevel, itemDetails, recipes, shopCosts, inputPrices } = data;
    // An untradable cape is costed on the character's own bench, shipped beside the batch's
    const enhancementParams =
        inputPrices && inputPrices.capeParams && inputPrices.capeFallback && inputPrices.capeFallback[item.itemHrid]
            ? inputPrices.capeParams
            : data.enhancementParams;
    const { itemHrid, enhancementLevel = 0, count = 1 } = item;

    let itemValue = 0;
    const flags = { partial: false };

    // For enhanced items (1+)
    if (enhancementLevel >= 1) {
        // For high enhancement levels, use cost instead of market price (if enabled)
        if (useHighEnhancementCost && enhancementLevel >= minLevel) {
            // Calculate enhancement cost
            const pathFlags = { partial: false };
            const cost = calculateEnhancementCost({
                itemHrid,
                targetLevel: enhancementLevel,
                enhancementParams,
                itemDetails,
                priceMap,
                recipes,
                flags: pathFlags,
                inputPrices
            });

            if (cost !== null && cost > 0) {
                itemValue = cost;
                if (pathFlags.partial) flags.partial = true;
            } else if (priceMap[itemHrid + ':' + enhancementLevel] > 0) {
                // No cost to put ahead of the market: the level's own price, as the main thread falls back
                itemValue = priceMap[itemHrid + ':' + enhancementLevel];
            } else {
                // Fallback to base item price, production cost or shop price
                itemValue = fallbackBasePrice(itemHrid, priceMap, recipes, shopCosts, flags, inputPrices);
                // An enhanced piece carried at its +0 figure is a floor, whatever that figure is; an
                // untradable cape keeps its own rule (its fallback bill above says whether it is partial)
                if (!isCapeFallback(inputPrices, itemHrid)) flags.partial = true;
            }
        } else {
            // Normal logic: try market price first
            const marketPrice = priceMap[itemHrid + ':' + enhancementLevel] || 0;

            if (marketPrice > 0) {
                itemValue = marketPrice;
            } else {
                // No market data, calculate enhancement cost
                const pathFlags = { partial: false };
                const cost = calculateEnhancementCost({
                    itemHrid,
                    targetLevel: enhancementLevel,
                    enhancementParams,
                    itemDetails,
                    priceMap,
                    recipes,
                    flags: pathFlags,
                    inputPrices
                });

                if (cost !== null && cost > 0) {
                    itemValue = cost;
                    if (pathFlags.partial) flags.partial = true;
                } else {
                    itemValue = fallbackBasePrice(itemHrid, priceMap, recipes, shopCosts, flags, inputPrices);
                    if (!isCapeFallback(inputPrices, itemHrid)) flags.partial = true;
                }
            }
        }
    } else {
        // Unenhanced items: use market price or production cost
        itemValue = fallbackBasePrice(itemHrid, priceMap, recipes, shopCosts, flags, inputPrices);
    }

    return { itemIndex, value: itemValue * count, partial: flags.partial };
}

/**
 * Calculate values for a batch of items
 * @param {Array} items - Array of item data objects
 * @returns {Array} Array of {itemIndex, value} results
 */
function calculateItemValueBatch(items, shared) {
    const results = [];

    for (const itemData of items) {
        // The heavy shared pieces ride the message once, not once per item
        const result = calculateItemValue(Object.assign({}, itemData, shared));
        results.push(result);
    }

    return results;
}

self.onmessage = function (e) {
    const { taskId, data } = e.data;
    try {
        const { action, params } = data;

        if (action === 'calculateBatch') {
            const shared = {
                priceMap: params.priceMap,
                recipes: params.recipes,
                useHighEnhancementCost: params.useHighEnhancementCost,
                minLevel: params.minLevel,
                enhancementParams: params.enhancementParams,
                shopCosts: params.shopCosts,
                inputPrices: params.inputPrices
            };
            const results = calculateItemValueBatch(params.items, shared);
            self.postMessage({ taskId, result: results });
        } else if (action === 'clearCache') {
            valuationCache.clear();
            self.postMessage({ taskId, result: { success: true, message: 'Cache cleared' } });
        } else {
            throw new Error(\`Unknown action: \${action}\`);
        }
    } catch (error) {
        self.postMessage({ taskId, error: error.message || String(error) });
    }
};
`;

/**
 * Get or create the worker pool instance
 */
async function getWorkerPool() {
    idleReaper.touch();

    if (workerPool) {
        return workerPool;
    }

    try {
        // Create worker blob from inline script
        const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });

        // Initialize worker pool with 2-4 workers
        workerPool = new WorkerPool(blob);
        await workerPool.initialize();

        return workerPool;
    } catch (error) {
        throw error;
    }
}

/**
 * The plain item a refined piece is built from, when the game data has it (the tooltip's rule).
 * @param {string} itemHrid - Item HRID
 * @param {Object} gameData - Game data with `itemDetailMap`
 * @returns {string|null}
 */
function unrefinedBaseOf(itemHrid, gameData) {
    if (!String(itemHrid || '').endsWith('_refined')) return null;
    const base = String(itemHrid).replace(/_refined$/, '');
    return gameData?.itemDetailMap?.[base] ? base : null;
}

/**
 * Calculate values for multiple items in parallel
 * @param {Array} items - Array of item objects
 * @param {Object} priceMap - Price map for all items
 * @param {Object} config - Configuration options
 * @param {Object} gameData - Game data with item details
 * @param {Set<number>} [partialOut] - Receives the indexes of items valued on a partial crafting bill
 * @returns {Promise<Array>} Array of values in same order as input
 */
/**
 * Recipe index (item hrid → its producing action), built once per game data.
 *
 * The worker used to receive the whole actionDetailMap and scan it per lookup;
 * structured-cloning that map into every chunk of every batch was most of the
 * networth recalc's remaining main-thread stall (2026-08-29). The index keeps
 * only the recipes each batch can actually reach.
 *
 * It mirrors the main thread's `byAnyOutput` index exactly (see
 * getActionIndexes in networth-calculator.js): an item is "produced by" the
 * first action that lists it among *any* of its outputs, not only as the
 * primary one, and the matched output's count rides along so the worker can
 * divide a batch cost down to a per-item cost the way calculateCraftingCost
 * does. Indexing on the primary output alone left every secondary output — the
 * by-products of a craft — with no recipe at all in the worker.
 */
const recipeIndexMemo = new WeakMap();

function recipeIndexFor(actionDetailMap) {
    let index = recipeIndexMemo.get(actionDetailMap);
    if (index) return index;
    index = new Map();
    for (const actionHrid in actionDetailMap) {
        const action = actionDetailMap[actionHrid];
        if (!action.outputItems || action.outputItems.length === 0) continue;
        for (const output of action.outputItems) {
            if (index.has(output.itemHrid)) continue;
            index.set(output.itemHrid, {
                inputItems: action.inputItems || null,
                upgradeItemHrid: action.upgradeItemHrid || null,
                actionType: action.type || null,
                outputCount: output.count || 1,
            });
        }
    }
    recipeIndexMemo.set(actionDetailMap, index);
    return index;
}

export async function calculateItemValueBatch(items, priceMap, configOptions, gameData, partialOut = null) {
    const recipeIndex = recipeIndexFor(gameData.actionDetailMap || {});

    // Every hrid the worker's fallback chains can reach from this batch: the
    // items themselves, their enhancement materials and protection items, the
    // two special mirrors, and the transitive production closure of all of it
    const needed = new Set();
    const addWithProduction = (hrid) => {
        if (!hrid || needed.has(hrid)) return;
        needed.add(hrid);
        const recipe = recipeIndex.get(hrid);
        if (!recipe) return;
        if (recipe.inputItems) {
            for (const input of recipe.inputItems) addWithProduction(input.itemHrid);
        }
        if (recipe.upgradeItemHrid) addWithProduction(recipe.upgradeItemHrid);
    };
    addWithProduction('/items/philosophers_mirror');
    addWithProduction('/items/mirror_of_protection');

    // Prepare data for workers - need to include item details and material details
    const itemsWithDetails = items.map((item, index) => {
        const itemDetails = gameData.itemDetailMap[item.itemHrid];
        addWithProduction(item.itemHrid);

        // Include material item details for sellPrice fallback
        const allItemDetails = {};
        if (itemDetails && itemDetails.enhancementCosts) {
            for (const material of itemDetails.enhancementCosts) {
                addWithProduction(material.itemHrid);
                const materialDetail = gameData.itemDetailMap[material.itemHrid];
                if (materialDetail) {
                    allItemDetails[material.itemHrid] = {
                        sellPrice: materialDetail.sellPrice,
                        name: materialDetail.name,
                    };
                }
            }
        }
        if (itemDetails && itemDetails.protectionItemHrids) {
            for (const protHrid of itemDetails.protectionItemHrids) addWithProduction(protHrid);
        }

        return {
            itemIndex: index,
            item,
            itemDetails: itemDetails ? { ...itemDetails, allItemDetails } : {},
        };
    });

    // Only the reachable slice of each shared structure crosses the thread
    // boundary. Keys are copied only where they exist, because the worker's
    // enhancement-material path tests presence, not value.
    // The Artisan bonus is read fresh for every batch (never kept in the memoized recipe index), so a tea
    // change shows in the next recalculation
    const recipes = {};
    const prunedPriceMap = {};
    const artisanByType = new Map();
    const artisanFor = (type) => {
        if (!artisanByType.has(type)) artisanByType.set(type, type ? getArtisanBonus(type) : 0);
        return artisanByType.get(type);
    };
    for (const hrid of needed) {
        const recipe = recipeIndex.get(hrid);
        if (recipe) recipes[hrid] = { ...recipe, artisanBonus: artisanFor(recipe.actionType) };
        for (const suffix of [':0', ':0_ask', ':0_bid']) {
            const key = hrid + suffix;
            if (key in priceMap) prunedPriceMap[key] = priceMap[key];
        }
    }
    for (const item of items) {
        const levelKey = `${item.itemHrid}:${item.enhancementLevel || 0}`;
        if (levelKey in priceMap) prunedPriceMap[levelKey] = priceMap[levelKey];
        // The caller's own reading of the level's price, which also covers a level the price map has no key for
        else if (configOptions.levelPrices?.[levelKey] > 0) {
            prunedPriceMap[levelKey] = configOptions.levelPrices[levelKey];
        }
    }

    // The shop's coin price of each enhanced piece in the batch: the last fallback the main thread's
    // getMarketPrice reaches for, and the worker has no game data to read it from
    const shopCosts = {};
    for (const item of items) {
        if (!((item.enhancementLevel || 0) >= 1) || item.itemHrid in shopCosts) continue;
        const shopCost = getShopCoinCost(item.itemHrid);
        if (shopCost > 0) shopCosts[item.itemHrid] = shopCost;
    }

    // The inputs' prices, resolved here with the shared rule in the net-worth mode: the worker cannot
    // call the resolver (no custom prices, shop or pricing settings over there), so it is handed numbers
    const inputPrices = {
        material: {},
        guarded: {},
        base: {},
        // Which of those figures is a partial crafting bill (a recipe input nothing prices)
        materialPartial: {},
        guardedPartial: {},
        basePartial: {},
        // Which base is an assumed value (an untradable cape's), not a quote or an unpriced input
        baseAssumed: {},
        // An untradable cape's last-resort value, {price, partial}, where its path fails
        capeFallback: {},
        // The bench untradable capes are costed on (null when the batch holds none)
        capeParams: configOptions.capeParams || null,
        // A refined piece's mirror route consumes copies of the unrefined base: its price and whether
        // that base is a partial crafting bill, or a value the cape setting assumes, keyed by the refined item
        copyPrice: {},
        copyAssumed: {},
        copyPartial: {},
        traineePrice: TRAINEE_SHOP_PRICE,
    };
    const resolveGuarded = (hrid) => {
        if (hrid && !(hrid in inputPrices.guarded)) {
            const guarded = priceGuarded(hrid, { context: 'networth' });
            inputPrices.guarded[hrid] = guarded.price;
            inputPrices.guardedPartial[hrid] = Boolean(guarded.partial);
        }
    };
    withAbsurdAsksHeld(() => {
        resolveGuarded('/items/philosophers_mirror');
        resolveGuarded('/items/mirror_of_protection');
    });
    // A big inventory is hundreds of distinct pieces; the resolving hands the browser a frame on a
    // clock, like the price-map flatten that feeds this batch
    let sliceStart = performance.now();
    const resolveInputs = (item, itemDetails) => {
        const base = priceBase(item.itemHrid, { context: 'networth' });
        inputPrices.base[item.itemHrid] = base.price;
        inputPrices.basePartial[item.itemHrid] = Boolean(base.partial);
        inputPrices.baseAssumed[item.itemHrid] = Boolean(base.assumed);
        if (isUntradableCape(item.itemHrid)) {
            const price = isRefinedCape(item.itemHrid)
                ? 0
                : getCapeBaseValue({
                      itemHrid: item.itemHrid,
                      context: 'networth',
                      mode: config.getSettingValue('networth_pricingMode') || 'ask',
                  });
            // The caller's figure is the main thread's complete fallback bill (a refined cape's base and
            // refinement together); without one, only the unrefined base can be read here
            inputPrices.capeFallback[item.itemHrid] = configOptions.capeFallbacks?.[item.itemHrid] ?? {
                price,
                partial: !(price > 0),
            };
        }
        const copyHrid = unrefinedBaseOf(item.itemHrid, gameData);
        if (copyHrid) {
            const copy = priceBase(copyHrid, { context: 'networth' });
            inputPrices.copyPrice[item.itemHrid] = copy.price;
            inputPrices.copyPartial[item.itemHrid] = Boolean(copy.partial);
            inputPrices.copyAssumed[item.itemHrid] = Boolean(copy.assumed);
        }
        resolveGuarded(item.itemHrid);
        for (const protHrid of itemDetails.protectionItemHrids || []) resolveGuarded(protHrid);
        for (const material of itemDetails.enhancementCosts || []) {
            if (!(material.itemHrid in inputPrices.material)) {
                const priced = priceMaterial(material.itemHrid, { context: 'networth' });
                inputPrices.material[material.itemHrid] = priced.price;
                inputPrices.materialPartial[material.itemHrid] = Boolean(priced.partial);
            }
        }
    };
    for (const item of items) {
        if (!((item.enhancementLevel || 0) >= 1)) continue;
        const itemDetails = gameData.itemDetailMap[item.itemHrid];
        if (!itemDetails || item.itemHrid in inputPrices.base) continue;
        if (performance.now() - sliceStart > 12) {
            await yieldToBrowser();
            sliceStart = performance.now();
        }
        withAbsurdAsksHeld(() => resolveInputs(item, itemDetails));
    }

    const shared = {
        priceMap: prunedPriceMap,
        inputPrices,
        recipes,
        shopCosts,
        useHighEnhancementCost: configOptions.useHighEnhancementCost,
        minLevel: configOptions.minLevel,
        enhancementParams: configOptions.enhancementParams,
    };

    // Taken only now: the resolving above yields, and a pool taken before it could be torn down meanwhile,
    // then rebuild its workers with nothing left holding it to terminate them
    const pool = await getWorkerPool();

    // Split items into chunks for parallel processing. The floor matters: a
    // twenty-item batch split across the whole pool cloned the shared context
    // once per worker for two items each — parallelism only pays once a chunk
    // carries enough work to outweigh its own serialisation.
    const chunkSize = Math.max(Math.ceil(itemsWithDetails.length / pool.getStats().poolSize), 16);
    const chunks = [];

    for (let i = 0; i < itemsWithDetails.length; i += chunkSize) {
        chunks.push(itemsWithDetails.slice(i, i + chunkSize));
    }

    // Process chunks in parallel
    const tasks = chunks.map((chunk) => ({
        action: 'calculateBatch',
        params: { items: chunk, ...shared },
    }));

    const results = await pool.executeAll(tasks);

    // Flatten results and sort by itemIndex to maintain order
    const flatResults = results.flat();
    flatResults.sort((a, b) => a.itemIndex - b.itemIndex);

    // Which items are partial crafting bills (indexes into `items`), for a caller that asks
    if (partialOut) {
        for (const r of flatResults) if (r.partial) partialOut.add(r.itemIndex);
    }

    // Extract just the values
    return flatResults.map((r) => r.value);
}

/**
 * Clear the worker cache
 */
export async function clearItemValueCache() {
    if (!workerPool) {
        return;
    }

    const pool = await getWorkerPool();
    return pool.execute({
        action: 'clearCache',
    });
}

/**
 * Get worker pool statistics
 */
export function getItemValueWorkerStats() {
    return workerPool ? workerPool.getStats() : null;
}

/**
 * Terminate the worker pool
 */
export function terminateItemValueWorkerPool() {
    idleReaper.cancel();
    if (workerPool) {
        workerPool.terminate();
        workerPool = null;
    }
}
