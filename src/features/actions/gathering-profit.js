/**
 * Gathering Profit Calculator
 *
 * Calculates comprehensive profit/hour for gathering actions (Foraging, Woodcutting, Milking) including:
 * - All drop table items at market prices
 * - Drink consumption costs
 * - Equipment speed bonuses
 * - Efficiency buffs (level, house, tea, equipment)
 * - Market tax
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import { calculateBonusRevenue } from '../../utils/bonus-revenue-calculator.js';
import { getItemPrice } from '../../utils/market-data.js';
import { GATHERING_TYPES } from '../../utils/profit-constants.js';
import { getActionEfficiencyContext } from '../../utils/efficiency.js';
import { expectedProcessedItemsWithAbundance } from '../../utils/gathering-processing.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import {
    calculateProfitPerAction,
    calculateProfitPerDay,
    calculateActionsPerHour,
    calculateSaleTax,
    calculateTeaCostsPerHour,
    createPriceCache,
} from '../../utils/profit-helpers.js';

/**
 * Cache for processing action conversions (inputItemHrid → conversion data)
 * Built once per game data load to avoid O(n) searches through action map
 */
let processingConversionCache = null;
// The action map the cache was built from: a game patch swaps in a new one mid-session
let processingConversionSource = null;

/**
 * Build processing conversion cache from game data
 * @param {Object} gameData - Game data from dataManager
 * @returns {Map} Map of inputItemHrid → {actionHrid, outputItemHrid, conversionRatio}
 */
function buildProcessingConversionCache(gameData) {
    const cache = new Map();
    const validProcessingTypes = [
        '/action_types/cheesesmithing', // Milk → Cheese conversions
        '/action_types/crafting', // Log → Lumber conversions
        '/action_types/tailoring', // Cotton/Flax/Bamboo/Cocoon/Radiant → Fabric conversions
    ];

    for (const [actionHrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (!validProcessingTypes.includes(action.type)) {
            continue;
        }

        const inputItem = action.inputItems?.[0];
        const outputItem = action.outputItems?.[0];

        if (inputItem && outputItem) {
            cache.set(inputItem.itemHrid, {
                actionHrid: actionHrid,
                outputItemHrid: outputItem.itemHrid,
                conversionRatio: inputItem.count,
            });
        }
    }

    return cache;
}

/**
 * Calculate comprehensive profit for a gathering action
 * @param {string} actionHrid - Action HRID (e.g., "/actions/foraging/asteroid_belt")
 * @param {Object} [options]
 * @param {boolean} [options.keepSellTax=false] - Ignore the personal-use sell-tax exclusion
 *   (`profitCalc_excludeSellTax`) and always deduct the market tax. Pass it from any consumer
 *   that values output as a sale (planners, optimizers, rankings, calibration).
 * @param {{equipment: Map, drinks: Array}|null} [options.actionContext=null] - Gear and drinks to cost
 *   the action with (a queued row's own loadout); the per-skill default when omitted
 * @returns {Object|null} Profit data or null if not applicable
 */
export async function calculateGatheringProfit(actionHrid, { keepSellTax = false, actionContext = null } = {}) {
    const gameData = dataManager.getInitClientData();
    const actionDetail = gameData.actionDetailMap[actionHrid];

    if (!actionDetail) {
        return null;
    }

    // Only process gathering actions (Foraging, Woodcutting, Milking) with drop tables
    if (!GATHERING_TYPES.includes(actionDetail.type)) {
        return null;
    }

    if (!actionDetail.dropTable) {
        return null; // No drop table - nothing to calculate
    }

    // Build processing conversion cache once per game data (lazy initialization)
    if (!processingConversionCache || processingConversionSource !== gameData.actionDetailMap) {
        processingConversionCache = buildProcessingConversionCache(gameData);
        processingConversionSource = gameData.actionDetailMap;
    }

    const getCachedPrice = createPriceCache(getItemPrice);

    // Note: Market API is pre-loaded by caller (max-produceable.js)
    // No need to check or fetch here

    const effCtx = getActionEfficiencyContext(actionDetail, { isProduction: false, gameData, actionContext });

    const {
        equipment,
        drinkSlots,
        drinkConcentration,
        actionTime: actualTimePerActionSec,
        speedBonus,
        gourmetBonus,
        processingBonus,
        equipmentEfficiency,
        equipmentEfficiencyItems,
        houseEfficiency,
        teaEfficiency,
        achievementEfficiency,
        personalEfficiency,
        totalGathering,
        gatheringDetails,
        abundance = 0,
        efficiencyBreakdown,
        efficiencyMultiplier,
    } = effCtx;

    const { totalEfficiency, levelEfficiency } = efficiencyBreakdown;
    const {
        gatheringTea = 0,
        communityGathering = 0,
        achievementGathering = 0,
        personalGathering = 0,
        equipmentGathering = 0,
    } = gatheringDetails ?? {};

    const teaCostData = calculateTeaCostsPerHour({
        drinkSlots,
        drinkConcentration,
        itemDetailMap: gameData.itemDetailMap,
        getItemPrice: getCachedPrice,
    });
    const drinkCostPerHour = teaCostData.totalCostPerHour;
    const drinkCosts = teaCostData.costs.map((tea) => ({
        name: tea.itemName,
        priceEach: tea.pricePerDrink,
        drinksPerHour: tea.drinksPerHour,
        costPerHour: tea.totalCost,
        missingPrice: tea.missingPrice,
    }));

    const actionsPerHour = calculateActionsPerHour(actualTimePerActionSec);

    // Calculate revenue from drop table
    // Processing rolls over the gathered stack for a completion, after any
    // efficiency repeats have added their drops to that stack.
    let baseRevenuePerHour = 0;
    // No longer accumulated: Gourmet only applies to production skills (see efficiency.js), and
    // this file only ever runs for gathering actions. Kept at 0 so the return shape matches
    // production-profit.js's for any shared display code.
    const gourmetRevenueBonus = 0;
    const gourmetRevenueBonusPerAction = 0;
    let processingRevenueBonus = 0; // Track extra revenue from Processing Tea
    let processingRevenueBonusPerAction = 0; // Per-action processing revenue
    const processingConversions = []; // Track conversion details for display
    const baseOutputs = []; // Baseline outputs (before gourmet and processing)
    const gourmetBonuses = []; // Gourmet bonus outputs (display-only)
    const dropTable = actionDetail.dropTable;

    for (const drop of dropTable) {
        const rawPrice = getCachedPrice(drop.itemHrid, { context: 'profit', side: 'sell' });
        const rawPriceMissing = rawPrice === null;
        const resolvedRawPrice = rawPriceMissing ? 0 : rawPrice;
        // Apply gathering quantity bonus to drop amounts
        const baseAvgAmount = (drop.minCount + drop.maxCount) / 2;
        // Abundance triples the gathered amount with its chance: (1 + 2 x chance) times in expectation. It scales the
        // resources gathered (this drop table) only; essence and rare finds below are separate rolls and stay as is
        const avgAmountPerAction = baseAvgAmount * (1 + totalGathering) * (1 + 2 * abundance);

        // Check if this item has a Processing Tea conversion (using cache for O(1) lookup)
        // Processing Tea only applies to: Milk→Cheese, Log→Lumber, Cotton/Flax/Bamboo/Cocoon/Radiant→Fabric
        const conversionData = processingConversionCache.get(drop.itemHrid);
        const processedItemHrid = conversionData?.outputItemHrid || null;
        const _processingActionHrid = conversionData?.actionHrid || null;

        // Per-action calculations (efficiency will be applied when converting to items per hour)
        let processedPerAction = 0;

        const rawItemName = gameData.itemDetailMap[drop.itemHrid]?.name || 'Unknown';
        const baseItemsPerHour = actionsPerHour * drop.dropRate * avgAmountPerAction * efficiencyMultiplier;
        const baseItemsPerAction = drop.dropRate * avgAmountPerAction;
        const baseRevenuePerAction = baseItemsPerAction * resolvedRawPrice;
        const baseRevenueLine = baseItemsPerHour * resolvedRawPrice;
        baseRevenuePerHour += baseRevenueLine;

        baseOutputs.push({
            itemHrid: drop.itemHrid,
            name: rawItemName,
            itemsPerHour: baseItemsPerHour,
            itemsPerAction: baseItemsPerAction,
            dropRate: drop.dropRate,
            priceEach: resolvedRawPrice,
            revenuePerHour: baseRevenueLine,
            revenuePerAction: baseRevenuePerAction,
            missingPrice: rawPriceMissing,
        });

        if (processedItemHrid && processingBonus > 0) {
            // Get conversion ratio from cache (e.g., 1 Milk → 1 Cheese)
            const conversionRatio = conversionData.conversionRatio;

            // Processing rolls once on the whole completion, including efficiency repeats.
            // Average the floored conversion of each possible whole stack.
            // With Abundance the stack is tripled with its chance: the same count of whole conversions, worked out on
            // the tripled stack, weighted by that chance
            const stackConversions = expectedProcessedItemsWithAbundance(
                drop,
                conversionRatio,
                totalGathering,
                efficiencyMultiplier,
                abundance
            );
            const processedPerCompletion = processingBonus * stackConversions;
            processedPerAction = efficiencyMultiplier > 0 ? processedPerCompletion / efficiencyMultiplier : 0;

            const processedPrice = getCachedPrice(processedItemHrid, { context: 'profit', side: 'sell' });
            const processedPriceMissing = processedPrice === null;
            const resolvedProcessedPrice = processedPriceMissing ? 0 : processedPrice;

            const processedItemsPerHour = actionsPerHour * processedPerCompletion;
            const processedItemsPerAction = processedPerAction;

            // Track processing details
            const processedItemName = gameData.itemDetailMap[processedItemHrid]?.name || 'Unknown';

            // Value gain per conversion = cheese value - cost of milk used
            const costOfMilkUsed = conversionRatio * resolvedRawPrice;
            const valueGainPerConversion = resolvedProcessedPrice - costOfMilkUsed;
            const revenueFromConversion = processedItemsPerHour * valueGainPerConversion;
            const rawConsumedPerHour = processedItemsPerHour * conversionRatio;
            const rawConsumedPerAction = processedItemsPerAction * conversionRatio;

            processingRevenueBonus += revenueFromConversion;
            processingRevenueBonusPerAction += processedItemsPerAction * valueGainPerConversion;
            processingConversions.push({
                rawItemHrid: drop.itemHrid,
                processedItemHrid,
                rawItem: rawItemName,
                processedItem: processedItemName,
                valueGain: valueGainPerConversion,
                conversionsPerHour: processedItemsPerHour,
                conversionsPerAction: processedItemsPerAction,
                rawConsumedPerHour,
                rawConsumedPerAction,
                rawPriceEach: resolvedRawPrice,
                processedPriceEach: resolvedProcessedPrice,
                revenuePerHour: revenueFromConversion,
                revenuePerAction: processedItemsPerAction * valueGainPerConversion,
                missingPrice: rawPriceMissing || processedPriceMissing,
            });
        }
    }

    // Calculate bonus revenue from essence and rare find drops. This is intentionally returned
    // as-is (base actions/hour, not efficiency-scaled): profit-display.js's bonusDrops rendering
    // depends on that and re-applies efficiencyMultiplier itself via getBonusDropPerHourTotals.
    // The personal-use toggle also zeroes the tax; the flag is false for Iron Cow (already untaxed)
    // so the "sell tax excluded" marker never shows on a character it changes nothing for.
    const excludeSellTax =
        !keepSellTax && !isIronCowCharacter() && config.getSettingValue('profitCalc_excludeSellTax', false) === true;
    const bonusRevenue = calculateBonusRevenue(actionDetail, actionsPerHour, equipment, gameData.itemDetailMap, {
        grossContainers: excludeSellTax,
    });

    // Apply efficiency multiplier to bonus revenue (efficiency repeats the action, including bonus rolls)
    const efficiencyBoostedBonusRevenue = bonusRevenue.totalBonusRevenue * efficiencyMultiplier;

    const revenuePerHour =
        baseRevenuePerHour + gourmetRevenueBonus + processingRevenueBonus + efficiencyBoostedBonusRevenue;

    const hasMissingPrices =
        drinkCosts.some((drink) => drink.missingPrice) ||
        baseOutputs.some((output) => output.missingPrice) ||
        gourmetBonuses.some((output) => output.missingPrice) ||
        processingConversions.some((conversion) => conversion.missingPrice) ||
        (bonusRevenue?.hasMissingPrices ?? false);

    // Calculate market tax — an Iron Cow character never pays it: it cannot use the
    // market at all, so its revenue (vendor sale, coinify, or the value-map fallback
    // for an item with neither) is never actually taxed.
    // Taxed per unit sold, as the game pays it (qty * floor(price * 0.96)), so a cheap drop's rounding counts.
    // A raw item a Processing conversion consumed was never sold, so its tax comes back off; a container
    // bonus drop is already net of its contents' tax.
    let saleTaxPerHour = 0;
    for (const output of baseOutputs) saleTaxPerHour += output.itemsPerHour * calculateSaleTax(output.priceEach);
    for (const conversion of processingConversions) {
        saleTaxPerHour +=
            conversion.conversionsPerHour * calculateSaleTax(conversion.processedPriceEach) -
            conversion.rawConsumedPerHour * calculateSaleTax(conversion.rawPriceEach);
    }
    for (const drop of bonusRevenue.bonusDrops || []) {
        if (!drop.taxExempt)
            saleTaxPerHour += drop.dropsPerHour * efficiencyMultiplier * calculateSaleTax(drop.priceEach);
    }
    const marketTax = isIronCowCharacter() || excludeSellTax ? 0 : saleTaxPerHour;

    // Calculate net profit (revenue - market tax - drink costs)
    const profitPerHour = revenuePerHour - marketTax - drinkCostPerHour;

    return {
        profitPerHour,
        profitPerAction: calculateProfitPerAction(profitPerHour, actionsPerHour * efficiencyMultiplier), // Profit per action
        profitPerDay: calculateProfitPerDay(profitPerHour), // Profit per day
        revenuePerHour,
        marketTax, // Market tax per hour actually deducted (0 for Iron Cow or when excluded)
        excludeSellTax, // True when the personal-use sell-tax exclusion shaped this figure
        drinkCostPerHour,
        drinkCosts, // Array of individual drink costs {name, priceEach, costPerHour}
        actionsPerHour, // Base actions per hour (without efficiency)
        baseOutputs, // Display-only base outputs {name, itemsPerHour, dropRate, priceEach, revenuePerHour}
        gourmetBonuses, // Display-only gourmet bonus outputs
        totalEfficiency, // Total efficiency percentage
        efficiencyMultiplier, // Efficiency as multiplier (1 + totalEfficiency / 100)
        speedBonus,
        bonusRevenue, // Essence and rare find details
        gourmetBonus, // Gourmet bonus percentage
        processingBonus, // Processing Tea chance (as decimal)
        processingRevenueBonus, // Extra revenue from Processing conversions
        processingConversions, // Array of conversion details {rawItem, processedItem, valueGain}
        processingRevenueBonusPerAction, // Processing bonus per action
        gourmetRevenueBonus, // Gourmet bonus revenue per hour
        gourmetRevenueBonusPerAction, // Gourmet bonus revenue per action
        abundance, // Talisman Abundance chance (triples the gathered amount), as a decimal
        gatheringQuantity: totalGathering, // Total gathering quantity bonus (as decimal) - renamed for display consistency
        hasMissingPrices,
        pricingMode: config.getSettingValue('profitCalc_pricingMode', 'hybrid'), // Pricing mode for display
        details: {
            levelEfficiency,
            houseEfficiency,
            teaEfficiency,
            equipmentEfficiency,
            equipmentEfficiencyItems,
            achievementEfficiency,
            personalEfficiency,
            gourmetBonus,
            communityBuffQuantity: communityGathering, // Community Buff component (as decimal)
            gatheringTeaBonus: gatheringTea, // Gathering Tea component (as decimal)
            achievementGathering: achievementGathering, // Achievement Tier component (as decimal)
            personalGathering: personalGathering, // Personal buff (seal) component (as decimal)
            equipmentGathering: equipmentGathering, // Equipment (gathering tool) component (as decimal)
        },
    };
}
