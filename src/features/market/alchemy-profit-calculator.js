/**
 * Alchemy Profit Calculator Module
 * Calculates profit for alchemy actions (Coinify, Decompose, Transmute) from game JSON data
 *
 * Success Rates (Base, Unmodified):
 * - Coinify: 70% (0.7)
 * - Decompose: 60% (0.6)
 * - Transmute: Varies by item (from item.alchemyDetail.transmuteSuccessRate)
 *
 * Success Rate Modifiers:
 * - Tea: Catalytic Tea provides /buff_types/alchemy_success (5% ratio boost, scales with Drink Concentration)
 * - Catalyst (type-specific): +15% multiplicative, consumed once per successful action
 * - Catalyst (prime): +25% multiplicative, consumed once per successful action
 * - Under-level penalty: perLevel = 0.9 / itemLevel, applied when alchemyLevel < itemLevel.
 *   It keys off the item's level, not the action, so all three types take it.
 * - Formula: finalRate = min(1, baseRate × (1 + catalyst + perLevel × (alchemyLvl - itemLvl) + tea))
 */

import config from '../../core/config.js';
import { DECOMPOSE_BASE_SUCCESS_RATE } from '../../utils/decompose-value.js';
import dataManager from '../../core/data-manager.js';
import { getDrinkConcentration, parseTeaSkillLevelBonus } from '../../utils/tea-parser.js';
import { getItemPrice, getPricingMode, isPriceEstimated, withProfitPricingMode } from '../../utils/market-data.js';
import { isUntradableCape } from '../../utils/untradable-cape.js';
import { getUntradableCapeValue } from '../enhancement/untradable-cape-value.js';
import {
    COINIFY_BASE_SUCCESS_RATE,
    COINIFY_COINS_PER_SELL_PRICE,
    UNDER_LEVEL_PENALTY_NUMERATOR,
    isIronCowCharacter,
} from '../../utils/ironcow-valuation.js';
import { SECONDS_PER_HOUR, MIN_ACTION_TIME_SECONDS, MARKET_TAX } from '../../utils/profit-constants.js';
import { getAlchemySuccessBonus } from '../../utils/buff-parser.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { getAlchemyOutputShopValue } from '../../utils/alchemy-shop-value.js';
import {
    parseEquipmentSpeedBonuses,
    debugEquipmentSpeedBonuses,
    parseEssenceFindBonus,
    parseRareFindBonus,
} from '../../utils/equipment-parser.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { resolveActionContext } from '../../utils/action-context.js';
import { SKILLING_SPECIAL_STATS, talismanStat } from '../../utils/talisman-bonuses.js';
import { calculateHouseRareFind } from '../../utils/house-efficiency.js';
import expectedValueCalculator from './expected-value-calculator.js';
import {
    calculateActionsPerHour,
    calculatePriceAfterTax,
    calculateValueAfterTax,
    calculateProfitPerDay,
    calculateTeaCostsPerHour,
} from '../../utils/profit-helpers.js';

/**
 * Whether one calculation values its sold outputs without the market tax: the caller asked to follow the
 * personal-use switch (`profitCalc_excludeSellTax`) and it is on. Opt-in, so every consumer that ranks or
 * compares alchemy by what a sale earns (market sort, Best Items and the planner, decompose chains, "instead
 * of buying", self-use lines, retransmute) keeps the sale value without asking. False for an Iron Cow, which
 * pays no tax anyway, so the "sell tax excluded" marker never shows where it changes nothing.
 * @param {{honorExcludeSellTax?: boolean}} [options]
 * @returns {boolean}
 */
function sellTaxExcluded(options) {
    return (
        options?.honorExcludeSellTax === true &&
        !isIronCowCharacter() &&
        config.getSettingValue('profitCalc_excludeSellTax', false) === true
    );
}

/**
 * What one sold unit realizes: its price after market tax, or the whole price under the personal-use switch.
 * @param {number} price
 * @param {boolean} excludeSellTax - From {@link sellTaxExcluded}
 * @param {boolean} [listed=true] - False for a synthetic value (a shop conversion) rather than a listing price,
 *   which is taxed without flooring
 * @returns {number}
 */
function afterSellTax(price, excludeSellTax, listed = true) {
    if (excludeSellTax) return price;
    return listed ? calculatePriceAfterTax(price) : calculateValueAfterTax(price);
}

/**
 * What an untradable cape is assumed to be worth where the market has no price for it, or null
 * when the item is not one or nothing could value it (then it stays unpriced, never 0).
 * @param {string} itemHrid - Item HRID
 * @param {number} [enhancementLevel=0] - Enhancement level
 * @returns {{itemHrid: string, enhancementLevel: number, value: number, partial: boolean}|null}
 */
function assumedCape(itemHrid, enhancementLevel = 0, side = 'buy') {
    if (!isUntradableCape(itemHrid)) return null;
    // The Mirror of Protection stand-in is read on the side this term is on: inputs are bought, outputs
    // are what the player would otherwise sell. (An enhanced cape's path buys its own inputs.)
    const cape = getUntradableCapeValue(
        itemHrid,
        enhancementLevel,
        enhancementLevel > 0 ? {} : { mode: getPricingMode('profit', side) }
    );
    // A figure that is only a floor (the base counts as nothing, or an input is unpriced) must not
    // pass for a price: the row stays unpriced, as it was before the setting existed
    return cape?.value > 0 && !cape.partial ? { itemHrid, enhancementLevel, value: cape.value, partial: false } : null;
}

// Base success rates for alchemy actions
const BASE_SUCCESS_RATES = {
    COINIFY: COINIFY_BASE_SUCCESS_RATE, // 70%
    DECOMPOSE: DECOMPOSE_BASE_SUCCESS_RATE, // 60%
    // TRANSMUTE: varies by item (from alchemyDetail.transmuteSuccessRate)
};

// Catalyst item HRIDs — type-specific catalysts and the universal prime catalyst
const CATALYST_HRIDS = {
    coinify: '/items/catalyst_of_coinification',
    decompose: '/items/catalyst_of_decomposition',
    transmute: '/items/catalyst_of_transmutation',
    prime: '/items/prime_catalyst',
};

// Multiplicative success rate bonuses for catalysts (hardcoded — not in game data structures)
const CATALYST_BONUSES = {
    typeSpecific: 0.15, // 15% multiplicative
    prime: 0.25, // 25% multiplicative
};

/**
 * Read Alchemy Success from the drinks in the calculation context. The active
 * character buff map can describe a different loadout than a queued action or
 * a planner's saved context.
 * @param {Array} drinkSlots - Drinks for the calculation context
 * @param {Object} itemDetailMap - Item details from init_client_data
 * @param {number} drinkConcentration - Drink Concentration as a decimal
 * @returns {number} Alchemy Success bonus as a decimal
 */
function getAlchemySuccessBonusFromDrinks(drinkSlots, itemDetailMap, drinkConcentration) {
    let bonus = 0;
    for (const drink of drinkSlots || []) {
        const buffs = itemDetailMap?.[drink?.itemHrid]?.consumableDetail?.buffs;
        if (!Array.isArray(buffs)) continue;
        for (const buff of buffs) {
            if (buff.typeHrid === '/buff_types/alchemy_success') {
                bonus += (buff.ratioBoost || 0) * (1 + drinkConcentration);
            }
        }
    }
    return bonus;
}

// Under-level penalty: perLevel = UNDER_LEVEL_PENALTY_NUMERATOR (0.9) / itemLevel per level
// below the item's level. The coinify constants live in utils/ironcow-valuation.js, which
// values an item at its coinify output and must agree with this calculator.

// The alchemy coin fee lives in utils/alchemy-fees.js — see getAlchemyCoinCost.

/**
 * True only inside {@link AlchemyProfitCalculator#atBuyersPrices}. The expected-value calculator's shared container
 * cache holds figures in the player's own pricing mode, so a run on another sell side may neither read nor fill it.
 */
let sellingToBuyers = false;

/**
 * Calculate alchemy-specific bonus drops (essences + rares) from item level.
 * Alchemy actions don't have essenceDropTable/rareDropTable in game data,
 * so we compute them from the item's level using reverse-engineered formulas.
 * An item with no level (crates, orbs, scrolls, torches) is level 0, as the game's own panel reads it
 * for these rates, for efficiency and for the coin fee.
 *
 * Essence: baseRate = (100 + itemLevel) / 1800
 * Rare (Small, level 0-34):  baseRate = (100 + itemLevel) / 144000
 * Rare (Medium, level 35-69): baseRate = (65 + itemLevel) / 216000
 * Rare (Large, level 70+):    baseRate = (30 + itemLevel) / 288000
 *
 * @param {number} itemLevel - The item's level (from itemDetails.itemLevel)
 * @param {number} actionsPerHour - Actions per hour (with efficiency)
 * @param {Map} equipment - Character equipment map
 * @param {Object} itemDetailMap - Item details map
 * @param {Object} [options]
 * @param {boolean} [options.excludeSellTax=false] - Personal-use mode: a market drop keeps its whole price and a
 *   container is valued with untaxed contents
 * @returns {Object} Bonus drop data with drops array and breakdowns
 */
function calculateAlchemyBonusDrops(
    itemLevel,
    actionsPerHour,
    equipment,
    itemDetailMap,
    { excludeSellTax = false } = {}
) {
    const essenceFindBonus = parseEssenceFindBonus(equipment, itemDetailMap, '/action_types/alchemy');

    const equipmentRareFindBonus = parseRareFindBonus(equipment, '/action_types/alchemy', itemDetailMap);
    const houseRareFindBonus = calculateHouseRareFind();
    const achievementRareFindBonus =
        dataManager.getAchievementBuffFlatBoost('/action_types/alchemy', '/buff_types/rare_find') * 100;
    const personalRareFindBonus =
        dataManager.getPersonalBuffFlatBoost('/action_types/alchemy', '/buff_types/rare_find') * 100;

    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.['/action_types/alchemy'] || [];
    const guildRareFindBonus =
        guildBuffs.reduce(
            (sum, b) => (b.typeHrid === '/buff_types/rare_find' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum),
            0
        ) * 100;
    const guildEssenceFindBonus =
        guildBuffs.reduce(
            (sum, b) =>
                b.typeHrid === '/buff_types/essence_find' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum,
            0
        ) * 100;

    const totalEssenceFindBonus = essenceFindBonus + guildEssenceFindBonus;
    const rareFindBonus =
        equipmentRareFindBonus +
        houseRareFindBonus +
        achievementRareFindBonus +
        personalRareFindBonus +
        guildRareFindBonus;

    // The container EV calculator records how many contained drops it could not price
    const containerPartlyUnpriced = (hrid) => (expectedValueCalculator.containerMissingCounts?.get(hrid) || 0) > 0;
    // Personal-use mode: a container's expected value with untaxed contents. Worked fresh (the shared cache
    // holds the taxed figure, and the gross pass records no missing count), so it says itself when it is partial.
    // A run at buyers' prices is worked fresh too, taxed unless that switch is on: an explicit tax rate keeps the
    // expected-value calculator off its shared cache.
    const freshContainer = (hrid) => {
        const result = expectedValueCalculator.calculateContainerValue(hrid, null, {
            path: new Set([hrid]),
            truncated: false,
            ...(excludeSellTax ? { gross: true } : { saleTaxRate: MARKET_TAX }),
        });
        return {
            value: result?.expectedValue || 0,
            partial: Boolean(result?.isPartial),
            estimated: (result?.estimatedCount || 0) > 0,
        };
    };
    const workFresh = excludeSellTax || sellingToBuyers;

    const bonusDrops = [];
    // Bonus drops nobody can price still ride in at 0 revenue; the caller lists them beside
    // its own unpriced outputs so the understatement is shown rather than silent
    const unpricedDrops = [];
    // Filled at buyers' prices only, where the caller has to tell a real buy offer from a stand-in
    const estimatedDrops = [];
    let totalBonusRevenue = 0;

    // Essence drop: Alchemy Essence
    const baseEssenceRate = (100 + itemLevel) / 1800;
    const finalEssenceRate = baseEssenceRate * (1 + totalEssenceFindBonus / 100);
    const essenceDropsPerHour = actionsPerHour * finalEssenceRate;

    let essencePrice = 0;
    // What one drop realizes: a container's expected value has already paid its contents' market tax,
    // a market sale pays it here, like every other sold output. Under the personal-use switch neither is
    // taxed: the container is valued gross (never cached, the shared cache holds the taxed figure).
    let essenceNetPrice = 0;
    const essenceItemDetails = itemDetailMap['/items/alchemy_essence'];
    if (essenceItemDetails?.isOpenable) {
        const fresh = workFresh ? freshContainer('/items/alchemy_essence') : null;
        essencePrice = fresh ? fresh.value : expectedValueCalculator.getCachedValue('/items/alchemy_essence') || 0;
        essenceNetPrice = essencePrice;
        const partial = fresh ? fresh.partial : containerPartlyUnpriced('/items/alchemy_essence');
        if (!(essencePrice > 0) || partial) {
            unpricedDrops.push('/items/alchemy_essence');
        }
        if (sellingToBuyers && fresh.estimated) estimatedDrops.push('/items/alchemy_essence');
    } else {
        const marketPrice = getItemPrice('/items/alchemy_essence', { context: 'profit', side: 'sell' });
        if (marketPrice === null || marketPrice === undefined) unpricedDrops.push('/items/alchemy_essence');
        if (sellingToBuyers && isPriceEstimated('/items/alchemy_essence', { context: 'profit', side: 'sell' })) {
            estimatedDrops.push('/items/alchemy_essence');
        }
        essencePrice = marketPrice || 0;
        essenceNetPrice = afterSellTax(essencePrice, excludeSellTax);
    }

    const essenceRevenuePerHour = essenceDropsPerHour * essenceNetPrice;
    bonusDrops.push({
        itemHrid: '/items/alchemy_essence',
        count: 1,
        dropRate: finalEssenceRate,
        effectiveDropRate: finalEssenceRate,
        price: essencePrice,
        isEssence: true,
        isRare: false,
        revenuePerAttempt: finalEssenceRate * essenceNetPrice,
        revenuePerHour: essenceRevenuePerHour,
        dropsPerHour: essenceDropsPerHour,
    });
    totalBonusRevenue += essenceRevenuePerHour;

    // Rare drop: Artisan's Crate (size depends on item level)
    let baseRareRate;
    let crateHrid;
    if (itemLevel < 35) {
        baseRareRate = (100 + itemLevel) / 144000;
        crateHrid = '/items/small_artisans_crate';
    } else if (itemLevel < 70) {
        baseRareRate = (65 + itemLevel) / 216000;
        crateHrid = '/items/medium_artisans_crate';
    } else {
        baseRareRate = (30 + itemLevel) / 288000;
        crateHrid = '/items/large_artisans_crate';
    }

    const finalRareRate = baseRareRate * (1 + rareFindBonus / 100);
    const rareDropsPerHour = actionsPerHour * finalRareRate;

    let cratePrice = 0;
    let crateNetPrice = 0;
    const crateItemDetails = itemDetailMap[crateHrid];
    if (crateItemDetails?.isOpenable) {
        // Try cached EV first, then compute on-demand if cache is empty
        const fresh = workFresh ? freshContainer(crateHrid) : null;
        cratePrice = fresh
            ? fresh.value
            : expectedValueCalculator.getCachedValue(crateHrid) ||
              expectedValueCalculator.calculateSingleContainer(crateHrid) ||
              0;
        crateNetPrice = cratePrice;
        // A positive but partial value is a floor, not an estimate: some contained drop had no price
        const partial = fresh ? fresh.partial : containerPartlyUnpriced(crateHrid);
        if (!(cratePrice > 0) || partial) unpricedDrops.push(crateHrid);
        if (sellingToBuyers && fresh.estimated) estimatedDrops.push(crateHrid);
    } else {
        const marketPrice = getItemPrice(crateHrid, { context: 'profit', side: 'sell' });
        if (marketPrice === null || marketPrice === undefined) unpricedDrops.push(crateHrid);
        if (sellingToBuyers && isPriceEstimated(crateHrid, { context: 'profit', side: 'sell' })) {
            estimatedDrops.push(crateHrid);
        }
        cratePrice = marketPrice || 0;
        crateNetPrice = afterSellTax(cratePrice, excludeSellTax);
    }

    const rareRevenuePerHour = rareDropsPerHour * crateNetPrice;
    bonusDrops.push({
        itemHrid: crateHrid,
        count: 1,
        dropRate: finalRareRate,
        effectiveDropRate: finalRareRate,
        price: cratePrice,
        isEssence: false,
        isRare: true,
        revenuePerAttempt: finalRareRate * crateNetPrice,
        revenuePerHour: rareRevenuePerHour,
        dropsPerHour: rareDropsPerHour,
    });
    totalBonusRevenue += rareRevenuePerHour;

    return {
        bonusDrops,
        unpricedDrops,
        estimatedDrops,
        totalBonusRevenue,
        essenceFindBonus: totalEssenceFindBonus,
        rareFindBonus,
        rareFindBreakdown: {
            equipment: equipmentRareFindBonus,
            house: houseRareFindBonus,
            achievement: achievementRareFindBonus,
            personal: personalRareFindBonus,
            guild: guildRareFindBonus,
            total: rareFindBonus,
        },
        essenceFindBreakdown: {
            equipment: essenceFindBonus,
            guild: guildEssenceFindBonus,
            total: totalEssenceFindBonus,
        },
    };
}

/**
 * Per-tea action speed contributions from the equipped drinks.
 * Speed teas expose a `/buff_types/action_speed` buff whose flatBoost is a decimal
 * (0.06 for +6%) and, like every other tea bonus, scales with Drink Concentration.
 *
 * @param {Array} drinkSlots - Active drink slots for the action type
 * @param {Object} itemDetailMap - Item details from init_client_data
 * @param {number} drinkConcentration - Drink Concentration as a decimal (0.12 for 12%)
 * @returns {Array<{name: string, speedBonus: number}>} One entry per tea that grants speed
 */
export function parseTeaSpeedDetails(drinkSlots, itemDetailMap, drinkConcentration = 0) {
    if (!Array.isArray(drinkSlots) || !itemDetailMap) {
        return [];
    }

    const details = [];

    for (const drink of drinkSlots) {
        if (!drink || !drink.itemHrid) continue;

        const itemDetails = itemDetailMap[drink.itemHrid];
        const buffs = itemDetails?.consumableDetail?.buffs;
        if (!Array.isArray(buffs)) continue;

        let speedBonus = 0;
        for (const buff of buffs) {
            if (buff?.typeHrid !== '/buff_types/action_speed') continue;
            speedBonus += (buff.flatBoost || 0) * (1 + drinkConcentration);
        }

        if (speedBonus > 0) {
            details.push({ name: itemDetails.name, speedBonus });
        }
    }

    return details;
}

/**
 * Build the action speed breakdown for an alchemy action and fold the tea speed
 * bonus into the action time.
 *
 * calculateActionStats() already divides the base time by the equipment, personal
 * and guild speed bonuses but ignores drinks. Speed sources stack additively, so
 * the multiplier it applied is recovered as baseTime / actionTime and the tea
 * bonus is added to it rather than applied as a second, multiplicative division.
 *
 * @param {Object} actionDetails - Action detail object from game data
 * @param {Object} params
 * @param {Map} params.equipment - Equipment map from dataManager.getEquipment()
 * @param {Object} params.itemDetailMap - Item details from init_client_data
 * @param {Array} params.drinkSlots - Active drink slots for the action type
 * @param {number} params.drinkConcentration - Drink Concentration as a decimal
 * @param {number} params.actionTime - Action time in seconds from calculateActionStats()
 * @returns {{actionTime: number, actionSpeedBreakdown: Object}}
 */
function buildActionSpeedStats(
    actionDetails,
    { equipment, itemDetailMap, drinkSlots, drinkConcentration, actionTime }
) {
    const baseTime = actionDetails.baseTimeCost / 1e9;
    const equipmentSpeed = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap);

    // Per-item equipment speed breakdown (skill-specific + generic skilling speed)
    const skillSpecificSpeed = actionDetails.type.replace('/action_types/', '') + 'Speed';
    const equipmentDetails = debugEquipmentSpeedBonuses(equipment, itemDetailMap)
        .filter((item) => item.speedType === skillSpecificSpeed || item.speedType === 'skillingSpeed')
        .map((item) => ({
            name: item.itemName,
            enhancementLevel: item.enhancementLevel,
            speedBonus: item.scaledBonus,
        }));

    const teaDetails = parseTeaSpeedDetails(drinkSlots, itemDetailMap, drinkConcentration);
    const teaSpeed = teaDetails.reduce((sum, tea) => sum + tea.speedBonus, 0);

    let adjustedActionTime = actionTime;
    if (teaSpeed > 0 && actionTime > 0 && baseTime > 0) {
        const appliedSpeedMultiplier = baseTime / actionTime;
        adjustedActionTime = Math.max(MIN_ACTION_TIME_SECONDS, baseTime / (appliedSpeedMultiplier + teaSpeed));
    }

    return {
        actionTime: adjustedActionTime,
        actionSpeedBreakdown: {
            total: equipmentSpeed + teaSpeed,
            equipment: equipmentSpeed,
            tea: teaSpeed,
            equipmentDetails,
            teaDetails,
        },
    };
}

/**
 * The time one alchemy action takes with the current gear, house, community buff and teas, and the
 * efficiency those add. History viewers use it to turn a session's recorded attempts into hours.
 * Same speed math as `calculateTransmuteMetrics` (equipment, personal and guild speed, then the tea
 * bonus folded in additively), with the input item's level as the requirement override.
 *
 * @param {string} actionHrid - '/actions/alchemy/transmute' | '/actions/alchemy/coinify' | '/actions/alchemy/decompose'
 * @param {string|null} [itemHrid] - The input item; its level is the level requirement efficiency is judged against, as in the other alchemy calculations
 * @returns {{actionTime: number, efficiency: number}|null} Seconds per action, efficiency as a decimal; null when unknown
 */
function getAlchemyActionTiming(actionHrid, itemHrid = null) {
    try {
        const gameData = dataManager.getInitClientData();
        const actionDetails = gameData?.actionDetailMap?.[actionHrid];
        if (!gameData || !actionDetails) return null;
        const context = resolveActionContext('/action_types/alchemy');
        const equipment = context.equipment ?? dataManager.getEquipment();
        const drinkSlots = context.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
        const inputDetails = itemHrid ? dataManager.getItemDetails(itemHrid) : null;
        const actionStats = calculateActionStats(actionDetails, {
            skills: dataManager.getSkills(),
            equipment,
            actionContext: context,
            itemDetailMap: gameData.itemDetailMap,
            includeCommunityBuff: true,
            includeBreakdown: true,
            levelRequirementOverride: inputDetails ? inputDetails.itemLevel || 0 : undefined,
        });
        if (!actionStats) return null;
        const { actionTime } = buildActionSpeedStats(actionDetails, {
            equipment,
            itemDetailMap: gameData.itemDetailMap,
            drinkSlots,
            drinkConcentration: getDrinkConcentration(equipment, gameData.itemDetailMap),
            actionTime: actionStats.actionTime,
        });
        if (!(actionTime > 0) || !Number.isFinite(actionTime)) return null;
        const efficiency = Number(actionStats.totalEfficiency) / 100;
        return { actionTime, efficiency: Number.isFinite(efficiency) && efficiency > 0 ? efficiency : 0 };
    } catch (error) {
        console.error('[AlchemyProfitCalculator] Failed to read alchemy action timing:', error);
        return null;
    }
}

function calculateNoTeaEconomics(
    actionDetails,
    { equipment, skills, itemDetailMap, itemLevel, excludeSellTax = false }
) {
    const actionStats = calculateActionStats(actionDetails, {
        skills,
        equipment,
        actionContext: { drinks: [] },
        itemDetailMap,
        includeCommunityBuff: true,
        includeBreakdown: true,
        levelRequirementOverride: itemLevel,
    });
    if (!actionStats) return null;

    const { actionTime, actionSpeedBreakdown } = buildActionSpeedStats(actionDetails, {
        equipment,
        itemDetailMap,
        drinkSlots: [],
        drinkConcentration: 0,
        actionTime: actionStats.actionTime,
    });
    const efficiencyDecimal = actionStats.totalEfficiency / 100;
    const actionsPerHour = calculateActionsPerHour(actionTime) * (1 + efficiencyDecimal);
    const alchemyBonus = calculateAlchemyBonusDrops(itemLevel, actionsPerHour, equipment, itemDetailMap, {
        excludeSellTax,
    });
    return {
        actionTime,
        actionSpeedBreakdown,
        efficiencyDecimal,
        efficiencyBreakdown: actionStats.efficiencyBreakdown,
        actionsPerHour,
        alchemyBonus,
        alchemyBonusRevenue: alchemyBonus.totalBonusRevenue,
    };
}

class AlchemyProfitCalculator {
    constructor() {
        // Cache for item detail map, and the client data object it was taken from
        this._itemDetailMap = null;
        this._itemDetailSource = null;
        // Set only for the duration of one synchronous calculateCandidateResults(), resultAtBuyersPrices() or
        // calculateTransmuteAttemptTerms() call: narrows _bestCatalystCombo to a single candidate.
        // Null everywhere else, so every other caller gets the full search.
        this._comboFilter = null;
    }

    /**
     * Work one calculation out with only one catalyst (or none) to choose from, the teas still picked as usual.
     * @param {string|null} catalystHrid - The catalyst, or null for none
     * @param {() => Object|null} compute - A synchronous calculator call
     * @returns {Object|null} Its answer; null where that catalyst has no price
     */
    restrictedToCatalyst(catalystHrid, compute) {
        const previous = this._comboFilter;
        this._comboFilter = (combo) => combo.catalystHrid === catalystHrid;
        try {
            return compute();
        } finally {
            this._comboFilter = previous;
        }
    }

    /**
     * Run a synchronous calculation with every output sold straight to buyers (the bid), the inputs still bought the
     * way the player's pricing mode buys them. Nothing worked out inside may be kept in a cache that does not name
     * the sell side.
     * @template T
     * @param {() => T} compute - A synchronous calculator call
     * @returns {T}
     */
    atBuyersPrices(compute) {
        const mode = getPricingMode('profit', 'buy') === 'bid' ? 'patientBuy' : 'conservative';
        const previous = sellingToBuyers;
        sellingToBuyers = true;
        try {
            return withProfitPricingMode(mode, compute, { toBuyers: true });
        } finally {
            sellingToBuyers = previous;
        }
    }

    /**
     * A Decompose or Transmute result worked out again with its outputs sold straight to buyers: same input price,
     * same catalyst and tea, only the sell side differs. Its `estimatedOutputs` also names the bonus drops whose bid
     * is a stand-in.
     * @param {Object} listed - The best-setup result (see `calculateAllProfits`) to compare with
     * @param {{honorExcludeSellTax?: boolean}} [options] - The options `listed` was worked out with
     * @returns {Object|null} Null for another action, or when it cannot be worked out
     */
    resultAtBuyersPrices(listed, options = {}) {
        const { actionType, itemHrid, enhancementLevel = 0 } = listed;
        if (actionType !== 'decompose' && actionType !== 'transmute') return null;
        const catalystHrid = listed.winningCatalystHrid ?? null;
        const usesTea = Boolean(listed.winningTeaUsed);
        // The row's own input price, not one worked out again: an untradable cape's value is read off sell prices
        const pinned = { ...options, inputCost: listed.requirementCosts?.[0]?.price };
        const previous = this._comboFilter;
        this._comboFilter = (combo) => combo.catalystHrid === catalystHrid && combo.usesTea === usesTea;
        try {
            return this.atBuyersPrices(() =>
                actionType === 'decompose'
                    ? this.calculateDecomposeProfit(itemHrid, enhancementLevel, false, null, null, null, null, pinned)
                    : this.calculateTransmuteProfit(itemHrid, false, null, null, null, enhancementLevel, null, pinned)
            );
        } finally {
            this._comboFilter = previous;
        }
    }

    /**
     * The price of the item an alchemy action consumes, at the buy side.
     * The market price, unless `inputBuyOverride` offers a cheaper one (or the market has none).
     * Base items only: the shop sells nothing enhanced.
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level of the input
     * @param {Function|null} [inputBuyOverride] - See `calculateCoinifyProfit`
     * @returns {number|null} Price, or null when nobody prices it
     */
    _marketInputBuyPrice(itemHrid, enhancementLevel = 0, inputBuyOverride = null) {
        const market = getItemPrice(itemHrid, { context: 'profit', side: 'buy', enhancementLevel });
        if (!inputBuyOverride || enhancementLevel) return market;
        const alternative = inputBuyOverride(itemHrid);
        if (alternative === null || alternative === undefined || !(alternative >= 0)) return market;
        if (market === null || !(market > 0) || alternative < market) return alternative;
        return market;
    }

    /**
     * The price of the item an alchemy action consumes, falling back to the assumed value of an
     * untradable cape when the market has nothing (a cape is never listed). The cape fallback is
     * returned beside the price so the result can say the figure is an assumption.
     * @param {string} itemHrid - Item HRID
     * @param {number} [enhancementLevel=0] - Enhancement level of the input
     * @param {Function|null} [inputBuyOverride] - See `calculateCoinifyProfit`
     * @returns {{price: number|null, assumedCape: Object|null}} Price (null when nobody prices it)
     */
    _resolveInput(itemHrid, enhancementLevel = 0, inputBuyOverride = null) {
        const market = this._marketInputBuyPrice(itemHrid, enhancementLevel, inputBuyOverride);
        if (market !== null) return { price: market, assumedCape: null };
        const cape = assumedCape(itemHrid, enhancementLevel, 'buy');
        return cape ? { price: cape.value, assumedCape: cape } : { price: null, assumedCape: null };
    }

    /**
     * One side of an Unrefine: the market's price, else the assumed value of an untradable cape.
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level
     * @param {'buy'|'sell'} side - Which side of the book the market price is read from
     * @returns {{price: number|null, assumedCape: Object|null}} Price (null when nobody prices it)
     */
    _resolveUnrefineSide(itemHrid, enhancementLevel, side) {
        const market = getItemPrice(itemHrid, { context: 'profit', side, enhancementLevel });
        if (market !== null) return { price: market, assumedCape: null };
        const cape = assumedCape(itemHrid, enhancementLevel, side);
        return cape ? { price: cape.value, assumedCape: cape } : { price: null, assumedCape: null };
    }

    /**
     * {@link _resolveInput}, price only.
     * @param {string} itemHrid - Item HRID
     * @param {number} [enhancementLevel=0] - Enhancement level of the input
     * @param {Function|null} [inputBuyOverride] - See `calculateCoinifyProfit`
     * @returns {number|null}
     */
    _inputBuyPrice(itemHrid, enhancementLevel = 0, inputBuyOverride = null) {
        return this._resolveInput(itemHrid, enhancementLevel, inputBuyOverride).price;
    }

    /**
     * Get item detail map (lazy-loaded and cached)
     * @returns {Object} Item details map from init_client_data
     */
    getItemDetailMap() {
        // A game patch swaps a new copy into the data manager mid-session
        const initData = dataManager.getInitClientData();
        if (!this._itemDetailMap || initData !== this._itemDetailSource) {
            this._itemDetailMap = initData?.itemDetailMap || {};
            this._itemDetailSource = initData;
        }
        return this._itemDetailMap;
    }

    /**
     * Under-level success penalty: alchemy punishes working above your level, and the
     * penalty depends on the item's level, not on which alchemy action you ran. It used
     * to be applied on the transmute path only, which left coinify and decompose quoting
     * an under-levelled character the full base rate.
     *
     * Formula: `perLevel × (alchemyLevel - itemLevel)` with `perLevel = 0.9 / itemLevel`,
     * so it is 0 at or above the item's level and never worse than -0.9 (a 90% cut) at
     * level 1 against a max-level item.
     *
     * `alchemyLevel` is the BOOSTED level — base skill level plus any `/buff_types/alchemy_level`
     * tea buff (Alchemy Tea / Ultra Alchemy Tea), scaled by Drink Concentration — the same level
     * `calculateActionStats()` uses for the alchemy efficiency bonus via `parseTeaSkillLevelBonus`.
     * A planned setup (skilling optimizer, tea optimizer) that drinks an Alchemy Tea has to see
     * that level lifted here too, or its penalty and its efficiency disagree about the same tea.
     *
     * @param {number} itemLevel - The item's level
     * @param {Array|null} [skillsOverride] - Character skills, or a planned substitute
     * @param {{drinkSlots?: Array, itemDetailMap?: Object, equipment?: Map}} [teaContext] - Where
     *   to read the boosting tea from; each defaults to the live character's own state
     * @returns {number} Penalty term, <= 0, additive into the success-rate bonus sum
     */
    getUnderLevelPenalty(itemLevel, skillsOverride = null, teaContext = {}) {
        const level = itemLevel || 1;
        const skills = skillsOverride ?? dataManager.getSkills();
        const alchemySkill = skills?.find((s) => s.skillHrid === '/skills/alchemy');
        const baseAlchemyLevel = alchemySkill?.level || 1;

        const itemDetailMap = teaContext.itemDetailMap ?? this.getItemDetailMap();
        // drinkSlots and equipment are resolved together (never one raw, one loadout-aware) —
        // a caller that supplies neither gets the same resolveActionContext pair every other
        // undefaulted alchemy term uses, not an independent raw read of each.
        const resolved =
            teaContext.drinkSlots !== undefined && teaContext.equipment !== undefined
                ? null
                : resolveActionContext('/action_types/alchemy');
        const drinkSlots = teaContext.drinkSlots ?? resolved.drinks;
        const equipment = teaContext.equipment ?? resolved.equipment;
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
        const teaSkillLevelBonus = parseTeaSkillLevelBonus(
            '/action_types/alchemy',
            drinkSlots,
            itemDetailMap,
            drinkConcentration
        );
        const alchemyLevel = baseAlchemyLevel + teaSkillLevelBonus;

        return alchemyLevel < level ? (UNDER_LEVEL_PENALTY_NUMERATOR / level) * (alchemyLevel - level) : 0;
    }

    /**
     * The under-level penalty a no-tea candidate faces: the live drinks may lift the
     * effective alchemy level, and a candidate that drops them drops that lift too.
     * @param {number} itemLevel
     * @param {Array|null} skills
     * @param {Object} noTeaEconomics - Null when no no-tea candidate exists
     * @param {{itemDetailMap: Object, equipment: Map}} context
     * @returns {number|null} The penalty without drinks, null when there is no no-tea candidate
     */
    _noTeaLevelPenalty(itemLevel, skills, noTeaEconomics, { itemDetailMap, equipment }) {
        if (!noTeaEconomics) return null;
        return this.getUnderLevelPenalty(itemLevel, skills, { drinkSlots: [], itemDetailMap, equipment });
    }

    /**
     * The unmodified base success rate for one kind of alchemy on one item.
     *
     * Public because the success-rate stamp written onto an alchemy session has
     * to be the SAME number this calculator quotes — a stamp computed from a
     * second copy of these constants could drift out of step, and the panel
     * would then be judging the calculator against a model it never held.
     * Reached as a method rather than as an exported constant because the
     * trackers live in another bundle and see only this singleton.
     *
     * @param {string} actionType - `coinify` | `decompose` | `transmute`
     * @param {Object|null} itemDetails - The input item, for the transmute rate
     * @returns {number} Base rate 0..1, or 0 when there is none
     */
    baseSuccessRateFor(actionType, itemDetails) {
        if (actionType === 'coinify') return BASE_SUCCESS_RATES.COINIFY;
        if (actionType === 'decompose') return BASE_SUCCESS_RATES.DECOMPOSE;
        if (actionType === 'transmute') return itemDetails?.alchemyDetail?.transmuteSuccessRate || 0;
        return 0;
    }

    /**
     * What a catalyst is worth to the success rate, and therefore also whether
     * an item HRID is a catalyst at all.
     * @param {string|null} catalystHrid - Candidate item
     * @returns {number} Multiplicative bonus, 0 when it is not a catalyst
     */
    /**
     * Fold the tea speed into an action time from calculateActionStats(), as the full costing does.
     * Exposed so a ranking divides the hourly tea spend by the same actions per hour.
     * @param {Object} actionDetails - Action detail object from game data
     * @param {Object} params - See buildActionSpeedStats
     * @returns {{actionTime: number, actionSpeedBreakdown: Object}}
     */
    actionSpeedStats(actionDetails, params) {
        return buildActionSpeedStats(actionDetails, params);
    }

    /**
     * Alchemy Success from the drinks of an explicit context (a queued row's loadout), with the
     * Drink Concentration of that context's gear. The live buff map describes whatever is
     * running now, which can be another loadout.
     * @param {{equipment?: Map, drinks?: Array}|null} actionContext - Gear and drinks to read
     * @returns {number|null} Bonus as a decimal, or null when no context is given
     */
    successBonusFromContext(actionContext) {
        if (!actionContext) return null;
        const itemDetailMap = this.getItemDetailMap();
        const equipment = actionContext.equipment ?? dataManager.getEquipment();
        const drinks = actionContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
        return getAlchemySuccessBonusFromDrinks(drinks, itemDetailMap, getDrinkConcentration(equipment, itemDetailMap));
    }

    catalystSuccessBonus(catalystHrid) {
        if (!catalystHrid) return 0;
        if (catalystHrid === CATALYST_HRIDS.prime) return CATALYST_BONUSES.prime;
        return Object.values(CATALYST_HRIDS).includes(catalystHrid) ? CATALYST_BONUSES.typeSpecific : 0;
    }

    /**
     * Calculate success rate with detailed breakdown
     * @param {number} baseRate - Base success rate (0-1)
     * @param {number} catalystBonus - Catalyst multiplicative bonus (0, 0.15, or 0.25)
     * @param {number|null} teaBonusOverride - If provided, use this instead of reading live buffs
     * @param {number} levelPenalty - Under-level penalty term (negative when below item level, 0 otherwise)
     * @returns {Object} Success rate breakdown { total, base, tea, catalyst, levelPenalty }
     */
    calculateSuccessRateBreakdown(baseRate, catalystBonus = 0, teaBonusOverride = null, levelPenalty = 0) {
        try {
            const teaBonus = teaBonusOverride !== null ? teaBonusOverride : getAlchemySuccessBonus();

            // Calculate final success rate:
            // base × (1 + catalyst + levelPenalty + tea)
            // levelPenalty is 0 when at or above item level
            const total = Math.min(1.0, baseRate * (1 + catalystBonus + levelPenalty + teaBonus));

            return {
                total: Math.max(0, total),
                base: baseRate,
                tea: teaBonus,
                catalyst: catalystBonus,
                levelPenalty,
            };
        } catch (error) {
            console.error('[AlchemyProfitCalculator] Failed to calculate success rate breakdown:', error);
            return {
                total: baseRate,
                base: baseRate,
                tea: 0,
                catalyst: 0,
            };
        }
    }

    /**
     * Seconds per alchemy action and the efficiency, for the history viewers' Profit/h.
     * @param {string} actionHrid
     * @returns {{actionTime: number, efficiency: number}|null}
     */
    getAlchemyActionTiming(actionHrid, itemHrid = null) {
        return getAlchemyActionTiming(actionHrid, itemHrid);
    }

    /**
     * Calculate only the nonmonetary Transmute metrics used by XP displays.
     * Enhanced self-returns have unknown output value, but that does not make
     * the item's success rate or action speed unknown.
     * @param {string} itemHrid - Item HRID
     * @param {boolean} [useLiveSetup=false] - Use the queued/live catalyst and drinks
     * @param {number|null} [teaBonusOverride=null]
     * @param {'none'|'typeSpecific'|'prime'|null} [catalystChoice=null]
     * @param {Object|null} [actionContext=null]
     * @returns {{successRate:number,actionsPerHour:number}|null}
     */
    calculateTransmuteMetrics(
        itemHrid,
        useLiveSetup = false,
        teaBonusOverride = null,
        catalystChoice = null,
        actionContext = null
    ) {
        return this.calculateAlchemyMetrics(
            'transmute',
            itemHrid,
            useLiveSetup,
            teaBonusOverride,
            catalystChoice,
            actionContext
        );
    }

    /**
     * The price-independent figures of one alchemy action on one item: its success rate, its
     * attempts per hour, and for coinify the coins it pays per attempt. An unpriced input (an
     * enhanced item with no orders) makes the profit unknown, not the item's success rate,
     * speed or coin payout, so the XP and Cash lines read these when the profit calculators
     * return null. The same terms the profit calculators use with a forced catalyst: base rate,
     * catalyst, the context's tea and the under-level penalty; speed from the same action stats.
     * Never a profit figure.
     * @param {'coinify'|'decompose'|'transmute'} actionType
     * @param {string} itemHrid - Item HRID
     * @param {boolean} [useLiveSetup=false] - Use the queued/live catalyst and drinks
     * @param {number|null} [teaBonusOverride=null]
     * @param {'none'|'typeSpecific'|'prime'|null} [catalystChoice=null]
     * @param {Object|null} [actionContext=null]
     * @returns {{successRate:number,actionsPerHour:number,incomePerAttempt?:number}|null} Null
     *   when the item cannot take this action; `incomePerAttempt` only for coinify
     */
    calculateAlchemyMetrics(
        actionType,
        itemHrid,
        useLiveSetup = false,
        teaBonusOverride = null,
        catalystChoice = null,
        actionContext = null
    ) {
        try {
            const gameData = dataManager.getInitClientData();
            const itemDetails = dataManager.getItemDetails(itemHrid);
            const actionDetails = gameData?.actionDetailMap?.[`/actions/alchemy/${actionType}`];
            const baseSuccessRate = this.baseSuccessRateFor(actionType, itemDetails);
            if (!gameData || !itemDetails || !actionDetails || baseSuccessRate <= 0) return null;
            // The same eligibility the profit calculators check
            if (actionType === 'coinify' && itemDetails.alchemyDetail?.isCoinifiable !== true) return null;
            if (actionType === 'decompose' && !itemDetails.alchemyDetail?.decomposeItems) return null;
            // Coins are never taxed or priced: sell price x bulk x 5 on each success
            const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;
            const coinsPerSuccess =
                actionType === 'coinify'
                    ? (itemDetails.sellPrice || 0) * bulkMultiplier * COINIFY_COINS_PER_SELL_PRICE
                    : null;
            const withIncome = (metrics) =>
                coinsPerSuccess === null
                    ? metrics
                    : { ...metrics, incomePerAttempt: coinsPerSuccess * metrics.successRate };

            const itemLevel = itemDetails.itemLevel || 0;
            const resolvedContext = actionContext ?? resolveActionContext('/action_types/alchemy');
            const skills = actionContext?.skills ?? dataManager.getSkills();
            const equipment = resolvedContext.equipment ?? dataManager.getEquipment();
            const drinkSlots = resolvedContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
            const levelPenalty = this.getUnderLevelPenalty(itemLevel, skills, {
                drinkSlots,
                itemDetailMap: gameData.itemDetailMap,
                equipment,
            });
            const actionStats = calculateActionStats(actionDetails, {
                skills,
                equipment,
                actionContext: resolvedContext,
                itemDetailMap: gameData.itemDetailMap,
                includeCommunityBuff: true,
                includeBreakdown: true,
                levelRequirementOverride: itemDetails.itemLevel || 0,
            });
            if (!actionStats) return null;

            const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
            const resolvedTeaBonus =
                teaBonusOverride !== null
                    ? teaBonusOverride
                    : getAlchemySuccessBonusFromDrinks(drinkSlots, gameData.itemDetailMap, drinkConcentration);
            const speedStats = buildActionSpeedStats(actionDetails, {
                equipment,
                itemDetailMap: gameData.itemDetailMap,
                drinkSlots,
                drinkConcentration,
                actionTime: actionStats.actionTime,
            });
            const actionsPerHour =
                calculateActionsPerHour(speedStats.actionTime) * (1 + actionStats.totalEfficiency / 100);

            if (useLiveSetup || catalystChoice !== null) {
                let catalystBonus = 0;
                if (catalystChoice === 'typeSpecific') catalystBonus = CATALYST_BONUSES.typeSpecific;
                else if (catalystChoice === 'prime') catalystBonus = CATALYST_BONUSES.prime;
                else if (useLiveSetup && catalystChoice === null) {
                    const catalystUse = document.querySelector(
                        '[class*="SkillActionDetail_catalystItemInputContainer"] [class*="Item_itemContainer"] svg use'
                    );
                    const href = catalystUse?.getAttribute('href') || catalystUse?.getAttribute('xlink:href') || '';
                    const liveHrid = href.match(/#(.+)$/)?.[1];
                    if (liveHrid === 'prime_catalyst') catalystBonus = CATALYST_BONUSES.prime;
                    else if (liveHrid && Object.values(CATALYST_HRIDS).some((hrid) => hrid.endsWith(`/${liveHrid}`))) {
                        catalystBonus = CATALYST_BONUSES.typeSpecific;
                    }
                }
                const successRate = this.calculateSuccessRateBreakdown(
                    baseSuccessRate,
                    catalystBonus,
                    resolvedTeaBonus,
                    levelPenalty
                ).total;
                return Number.isFinite(actionsPerHour) ? withIncome({ successRate, actionsPerHour }) : null;
            }

            // The XP picker has no trustworthy profit basis for choosing a
            // different tea/catalyst combination here. Report the current
            // setup's XP metrics rather than inventing a monetary optimum.
            const successRate = this.calculateSuccessRateBreakdown(
                baseSuccessRate,
                0,
                resolvedTeaBonus,
                levelPenalty
            ).total;
            return Number.isFinite(actionsPerHour) ? withIncome({ successRate, actionsPerHour }) : null;
        } catch (error) {
            console.error(`[AlchemyProfitCalculator] Failed to calculate ${actionType} metrics:`, error);
            return null;
        }
    }

    /**
     * Find the best catalyst+tea combination for an alchemy action.
     * Evaluates 6 combinations (no/type/prime catalyst × no/live tea) and returns
     * the combo that yields the highest profitPerHour.
     *
     * @param {Object} params
     * @param {string} params.actionType - 'coinify' | 'decompose' | 'transmute'
     * @param {number} params.baseSuccessRate - Base success rate before modifiers
     * @param {number} params.actionsPerHour - Actions per hour (with efficiency)
     * @param {number} params.efficiencyDecimal - Efficiency as decimal
     * @param {number} params.actionTime - Action time in seconds
     * @param {number} params.alchemyBonusRevenue - Bonus revenue per hour (essences + rares)
     * @param {Function} params.computeNetProfit - fn(successRate) => netProfitPerAttempt
     * @param {Function} params.computeTeaCost - fn(teaBonus) => totalTeaCostPerHour
     * @param {number} [params.levelPenalty=0] - Under-level penalty with the live drinks (an Alchemy Tea
     *   raises the effective level)
     * @param {number|null} [params.noTeaLevelPenalty] - The penalty without the drinks; the no-tea
     *   candidates use it (null: same as `levelPenalty`)
     * @param {boolean} [params.fixedTeaSelection=false] - Keep the supplied drinks in every catalyst candidate
     * @param {boolean} [params.hasMissingTeaPrices=false] - Exclude unpriced drinks from optional searches
     * @returns {Object} { catalystBonus, catalystHrid, catalystPrice, teaBonus, teaCostPerHour, successRateBreakdown }
     */
    _bestCatalystCombo({
        actionType,
        baseSuccessRate,
        actionsPerHour,
        efficiencyDecimal,
        actionTime,
        alchemyBonusRevenue,
        computeNetProfit,
        computeTeaCost,
        levelPenalty = 0,
        teaBonusOverride = null,
        fixedTeaSelection = false,
        hasMissingTeaPrices = false,
        noTeaEconomics = null,
        noTeaLevelPenalty = null,
        conservation = 0,
    }) {
        const liveTeaBonus = teaBonusOverride !== null ? teaBonusOverride : getAlchemySuccessBonus();
        const typeSpecificHrid = CATALYST_HRIDS[actionType];
        const primeCatalystHrid = CATALYST_HRIDS.prime;
        const typeSpecificPrice = getItemPrice(typeSpecificHrid, { context: 'profit', side: 'buy' });
        const primeCatalystPrice = getItemPrice(primeCatalystHrid, { context: 'profit', side: 'buy' });

        // Left out of the choices below for want of a price: a result says so, since "no catalyst won" is then
        // not a verdict on the one never compared
        const unpricedCatalysts = [
            ...(typeSpecificPrice === null ? [typeSpecificHrid] : []),
            ...(primeCatalystPrice === null ? [primeCatalystHrid] : []),
        ];

        const catalystChoices = [
            { catalystBonus: 0, catalystHrid: null, catalystPrice: 0 },
            ...(typeSpecificPrice === null
                ? []
                : [
                      {
                          catalystBonus: CATALYST_BONUSES.typeSpecific,
                          catalystHrid: typeSpecificHrid,
                          catalystPrice: typeSpecificPrice,
                      },
                  ]),
            ...(primeCatalystPrice === null
                ? []
                : [
                      {
                          catalystBonus: CATALYST_BONUSES.prime,
                          catalystHrid: primeCatalystHrid,
                          catalystPrice: primeCatalystPrice,
                      },
                  ]),
        ];
        const teaChoices = fixedTeaSelection
            ? [{ teaBonus: liveTeaBonus, usesTea: true }]
            : hasMissingTeaPrices
              ? [{ teaBonus: 0, usesTea: false }]
              : [
                    { teaBonus: liveTeaBonus, usesTea: true },
                    { teaBonus: 0, usesTea: false },
                ];
        const allCombinations = catalystChoices.flatMap((catalyst) =>
            teaChoices.map((tea) => ({ ...catalyst, ...tea }))
        );
        const combinations = this._comboFilter ? allCombinations.filter(this._comboFilter) : allCombinations;

        let best = null;
        let bestProfitPerHour = -Infinity;

        for (const combo of combinations) {
            const economics = !combo.usesTea && noTeaEconomics ? noTeaEconomics : null;
            const comboActionsPerHour = economics?.actionsPerHour ?? actionsPerHour;
            const comboEfficiency = economics?.efficiencyDecimal ?? efficiencyDecimal;
            const comboActionTime = economics?.actionTime ?? actionTime;
            const comboBonusRevenue = economics?.alchemyBonusRevenue ?? alchemyBonusRevenue;
            const successRateBreakdown = this.calculateSuccessRateBreakdown(
                baseSuccessRate,
                combo.catalystBonus,
                combo.teaBonus,
                !combo.usesTea && noTeaLevelPenalty !== null ? noTeaLevelPenalty : levelPenalty
            );
            const successRate = successRateBreakdown.total;

            // Catalyst cost: consumed once per successful action, less the share Conservation (talisman Special
            // line) keeps
            const catalystCostPerAttempt = combo.catalystPrice * successRate * (1 - conservation);
            const catalystCostPerHour = catalystCostPerAttempt * comboActionsPerHour;

            const netProfitPerAttempt = computeNetProfit(successRate) - catalystCostPerAttempt;
            // A fixed candidate may contain speed/efficiency tea without an Alchemy
            // Success buff. It still has a real cost even though teaBonus is zero.
            const teaCostPerHour = combo.usesTea ? computeTeaCost(combo.teaBonus) : 0;

            const profitPerSecond = (netProfitPerAttempt * (1 + comboEfficiency)) / comboActionTime;
            const profitPerHour = profitPerSecond * SECONDS_PER_HOUR + comboBonusRevenue - teaCostPerHour;

            if (profitPerHour > bestProfitPerHour) {
                bestProfitPerHour = profitPerHour;
                best = {
                    ...combo,
                    successRateBreakdown,
                    successRate,
                    catalystCostPerAttempt,
                    catalystCostPerHour,
                    teaCostPerHour,
                    netProfitPerAttempt,
                    profitPerHour,
                    unpricedCatalysts,
                };
            }
        }

        return best;
    }

    /**
     * The item in the live panel's catalyst slot.
     * @returns {string|null} Item HRID, or null for an empty slot
     */
    _liveCatalystHrid() {
        const catalystUse = document.querySelector(
            '[class*="SkillActionDetail_catalystItemInputContainer"] [class*="Item_itemContainer"] svg use'
        );
        // Item icons carry the sprite id on `xlink:href`; only some carry a
        // plain `href`. `alchemy-profit.js` reads this same node with both, and
        // reading one alone left the live catalyst unseen — worth 15% or 25% of
        // the success rate — on whichever the game happens to emit.
        const catalystHref = catalystUse?.getAttribute('href') || catalystUse?.getAttribute('xlink:href') || null;
        const iconName = catalystHref?.match(/#(.+)$/)?.[1] || null;
        return iconName ? `/items/${iconName}` : null;
    }

    /**
     * Why the live panel has no figure: the first item it needs a price of and has none.
     * @param {string} itemHrid - The item in the panel
     * @param {number} enhancementLevel - Its enhancement level
     * @param {'coinify'|'decompose'|'transmute'|'unrefine'} actionType - The tab
     * @returns {{itemHrid: string, enhancementLevel: number}|null} Null when a price is not the reason
     */
    unpricedLiveItem(itemHrid, enhancementLevel, actionType) {
        if (actionType === 'unrefine') {
            const baseHrid = dataManager.getItemDetails(itemHrid)?.alchemyDetail?.unrefineDetail?.baseItemHrid;
            if (!baseHrid) return null;
            if (this._resolveUnrefineSide(itemHrid, enhancementLevel, 'buy').price === null) {
                return { itemHrid, enhancementLevel };
            }
            return this._resolveUnrefineSide(baseHrid, enhancementLevel, 'sell').price === null
                ? { itemHrid: baseHrid, enhancementLevel }
                : null;
        }
        if (this._inputBuyPrice(itemHrid, enhancementLevel) === null) return { itemHrid, enhancementLevel };
        const catalystHrid = this._liveCatalystHrid();
        return Object.values(CATALYST_HRIDS).includes(catalystHrid) &&
            getItemPrice(catalystHrid, { context: 'profit', side: 'buy' }) === null
            ? { itemHrid: catalystHrid, enhancementLevel: 0 }
            : null;
    }

    _liveSetupCombo({
        baseSuccessRate,
        actionsPerHour,
        efficiencyDecimal,
        actionTime,
        alchemyBonusRevenue,
        computeNetProfit,
        computeTeaCost,
        levelPenalty = 0,
        teaBonusOverride = null,
        conservation = 0,
    }) {
        const liveTeaBonus = teaBonusOverride !== null ? teaBonusOverride : getAlchemySuccessBonus();

        const liveCatalystHrid = this._liveCatalystHrid();

        let catalystBonus = 0;
        let catalystHrid = null;
        let catalystPrice = 0;

        if (liveCatalystHrid === CATALYST_HRIDS.prime) {
            catalystBonus = CATALYST_BONUSES.prime;
            catalystHrid = liveCatalystHrid;
        } else if (liveCatalystHrid && Object.values(CATALYST_HRIDS).includes(liveCatalystHrid)) {
            catalystBonus = CATALYST_BONUSES.typeSpecific;
            catalystHrid = liveCatalystHrid;
        }
        if (catalystHrid) {
            catalystPrice = getItemPrice(catalystHrid, { context: 'profit', side: 'buy' });
            if (catalystPrice === null) return null;
        }

        const successRateBreakdown = this.calculateSuccessRateBreakdown(
            baseSuccessRate,
            catalystBonus,
            liveTeaBonus,
            levelPenalty
        );
        const successRate = successRateBreakdown.total;
        const catalystCostPerAttempt = catalystPrice * successRate * (1 - conservation);
        const catalystCostPerHour = catalystCostPerAttempt * actionsPerHour;
        const teaCostPerHour = computeTeaCost(liveTeaBonus);
        const netProfitPerAttempt = computeNetProfit(successRate) - catalystCostPerAttempt;
        const profitPerSecond = (netProfitPerAttempt * (1 + efficiencyDecimal)) / actionTime;
        const profitPerHour = profitPerSecond * SECONDS_PER_HOUR + alchemyBonusRevenue - teaCostPerHour;
        return {
            catalystBonus,
            catalystHrid,
            catalystPrice,
            teaBonus: liveTeaBonus,
            successRateBreakdown,
            successRate,
            catalystCostPerAttempt,
            catalystCostPerHour,
            teaCostPerHour,
            netProfitPerAttempt,
            profitPerHour,
        };
    }

    /**
     * Compute one specific, caller-chosen catalyst combination (no live tea/profit search) —
     * for callers that need a forced "none" / type-specific / prime catalyst rather than
     * whichever combo is most profitable or whatever the live action panel has equipped.
     * Live tea bonus is still applied, matching _bestCatalystCombo's "with tea" combos.
     * @param {Object} params - Same shape as _bestCatalystCombo, plus:
     * @param {'none'|'typeSpecific'|'prime'} params.catalystChoice
     * @returns {Object} Same shape as _bestCatalystCombo/_liveSetupCombo's return value.
     */
    _forcedCatalystCombo({
        actionType,
        baseSuccessRate,
        actionsPerHour,
        efficiencyDecimal,
        actionTime,
        alchemyBonusRevenue,
        computeNetProfit,
        computeTeaCost,
        levelPenalty = 0,
        teaBonusOverride = null,
        catalystChoice = 'none',
        conservation = 0,
    }) {
        const liveTeaBonus = teaBonusOverride !== null ? teaBonusOverride : getAlchemySuccessBonus();

        let catalystBonus = 0;
        let catalystHrid = null;
        let catalystPrice = 0;

        if (catalystChoice === 'typeSpecific') {
            catalystBonus = CATALYST_BONUSES.typeSpecific;
            catalystHrid = CATALYST_HRIDS[actionType];
        } else if (catalystChoice === 'prime') {
            catalystBonus = CATALYST_BONUSES.prime;
            catalystHrid = CATALYST_HRIDS.prime;
        }
        if (catalystHrid) {
            catalystPrice = getItemPrice(catalystHrid, { context: 'profit', side: 'buy' });
            if (catalystPrice === null) return null;
        }

        const successRateBreakdown = this.calculateSuccessRateBreakdown(
            baseSuccessRate,
            catalystBonus,
            liveTeaBonus,
            levelPenalty
        );
        const successRate = successRateBreakdown.total;
        const catalystCostPerAttempt = catalystPrice * successRate * (1 - conservation);
        const catalystCostPerHour = catalystCostPerAttempt * actionsPerHour;
        const teaCostPerHour = computeTeaCost(liveTeaBonus);
        const netProfitPerAttempt = computeNetProfit(successRate) - catalystCostPerAttempt;
        const profitPerSecond = (netProfitPerAttempt * (1 + efficiencyDecimal)) / actionTime;
        const profitPerHour = profitPerSecond * SECONDS_PER_HOUR + alchemyBonusRevenue - teaCostPerHour;

        return {
            catalystBonus,
            catalystHrid,
            catalystPrice,
            teaBonus: liveTeaBonus,
            successRateBreakdown,
            successRate,
            catalystCostPerAttempt,
            catalystCostPerHour,
            teaCostPerHour,
            netProfitPerAttempt,
            profitPerHour,
        };
    }

    /**
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level (default 0)
     * @param {boolean} [useLiveSetup] - Read the live panel's catalyst/tea. Ignored when catalystChoice is given.
     * @param {number|null} [teaBonusOverride]
     * @param {Object|null} [actionContext]
     * @param {'none'|'typeSpecific'|'prime'|null} [catalystChoice] - Force a catalyst, as for transmute
     * @param {Function|null} [inputBuyOverride] - An alternative buy price for the item put into the action
     *   (`(itemHrid) => price|null`), used when it is cheaper than the market or the market has none; a coin-priced
     *   NPC shop offer is the one caller. Asked for this one call only, never kept: null prices the input at the
     *   market alone. Base items only.
     * @param {Object} [options]
     * @param {boolean} [options.honorExcludeSellTax=false] - Follow the personal-use switch
     *   (`profitCalc_excludeSellTax`): sold outputs keep their whole price and the result carries
     *   `excludeSellTax: true` while it is on. Only the alchemy panel, the action bar and queue, and the item
     *   tooltip's alchemy lines ask; everything else keeps the sale value.
     * @returns {Object|null} Detailed profit data or null if not coinifiable
     */
    calculateCoinifyProfit(
        itemHrid,
        enhancementLevel = 0,
        useLiveSetup = false,
        teaBonusOverride = null,
        actionContext = null,
        catalystChoice = null,
        inputBuyOverride = null,
        options = {}
    ) {
        try {
            const excludeSellTax = sellTaxExcluded(options);
            const gameData = dataManager.getInitClientData();
            const itemDetails = dataManager.getItemDetails(itemHrid);

            if (!gameData || !itemDetails) {
                return null;
            }

            // Check if item is coinifiable
            if (!itemDetails.alchemyDetail || itemDetails.alchemyDetail.isCoinifiable !== true) {
                return null;
            }

            // Get alchemy action details
            const actionDetails = gameData.actionDetailMap['/actions/alchemy/coinify'];
            if (!actionDetails) {
                return null;
            }

            // Get pricing mode
            const pricingMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');

            // Calculate action stats (time + efficiency) using shared helper
            // Alchemy uses item level (not action requirement) for efficiency calculation
            // A caller-supplied actionContext (tea optimizer combos, a queued row's own
            // context) is used exactly as given. With none, resolveActionContext is called
            // ONCE and that same equipment/drinks pair feeds every term below — tea cost,
            // action speed, the under-level penalty and calculateActionStats' efficiency —
            // so a slotted tea that is out of stock, or a saved loadout that differs from
            // what's slotted, can't be charged by one term and ignored by another.
            const resolvedContext = actionContext ?? resolveActionContext('/action_types/alchemy');
            const equipment = resolvedContext.equipment ?? dataManager.getEquipment();
            const drinkSlots = resolvedContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
            const skills = actionContext?.skills ?? dataManager.getSkills();
            const actionStats = calculateActionStats(actionDetails, {
                skills,
                equipment,
                actionContext: resolvedContext,
                itemDetailMap: gameData.itemDetailMap,
                includeCommunityBuff: true,
                includeBreakdown: true,
                levelRequirementOverride: itemDetails.itemLevel || 0,
            });

            const { totalEfficiency } = actionStats;
            let { efficiencyBreakdown } = actionStats;

            // Get drink concentration separately (not in breakdown from calculateActionStats)
            const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
            // Alchemy Success comes from the drinks this calculation prices (a saved loadout's, a queued row's),
            // like their cost, speed and level lift; the live buff map can describe other drinks
            const contextTeaBonus =
                teaBonusOverride !== null
                    ? teaBonusOverride
                    : getAlchemySuccessBonusFromDrinks(drinkSlots, gameData.itemDetailMap, drinkConcentration);

            // Action speed breakdown, and the action time with tea speed folded in
            let { actionTime, actionSpeedBreakdown } = buildActionSpeedStats(actionDetails, {
                equipment,
                itemDetailMap: gameData.itemDetailMap,
                drinkSlots,
                drinkConcentration,
                actionTime: actionStats.actionTime,
            });

            // Calculate input cost (material cost)
            const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;
            const inputQuote = this._resolveInput(itemHrid, enhancementLevel, inputBuyOverride);
            const pricePerItem = inputQuote.price;
            if (pricePerItem === null) {
                return null; // No market data
            }
            const assumedCapes = inputQuote.assumedCape ? [inputQuote.assumedCape] : [];
            const materialCost = pricePerItem * bulkMultiplier;

            // Coinify has no coin cost — items go in, coins come out
            const coinCost = 0;

            // Calculate output value (coins produced)
            // Formula: sellPrice × bulkMultiplier × 5
            const coinsProduced = (itemDetails.sellPrice || 0) * bulkMultiplier * COINIFY_COINS_PER_SELL_PRICE;

            // Calculate per-hour values
            // Actions per hour (for display breakdown) - includes efficiency for display purposes
            // Convert efficiency from percentage to decimal (81.516% -> 0.81516)
            let efficiencyDecimal = totalEfficiency / 100;
            let actionsPerHourWithEfficiency = calculateActionsPerHour(actionTime) * (1 + efficiencyDecimal);

            // Calculate bonus revenue (essences + rares) from item level
            const itemLevel = itemDetails.itemLevel || 0;
            let alchemyBonus = calculateAlchemyBonusDrops(
                itemLevel,
                actionsPerHourWithEfficiency,
                equipment,
                gameData.itemDetailMap,
                { excludeSellTax }
            );
            const noTeaEconomics =
                !catalystChoice &&
                !useLiveSetup &&
                !actionContext?.fixedTeaSelection &&
                drinkSlots?.some((drink) => drink?.itemHrid)
                    ? calculateNoTeaEconomics(actionDetails, {
                          equipment,
                          skills,
                          itemDetailMap: gameData.itemDetailMap,
                          itemLevel,
                          excludeSellTax,
                      })
                    : null;

            // Calculate live tea cost (used for tea combinations)
            const teaCostData = calculateTeaCostsPerHour({
                drinkSlots,
                drinkConcentration,
                itemDetailMap: gameData.itemDetailMap,
                getItemPrice: (hrid) => getItemPrice(hrid, { context: 'profit', side: 'buy' }),
            });

            // Find the best catalyst+tea combination (tooltip) or use live setup (action page)
            const _comboFn = catalystChoice
                ? this._forcedCatalystCombo.bind(this)
                : useLiveSetup
                  ? this._liveSetupCombo.bind(this)
                  : this._bestCatalystCombo.bind(this);
            const combo = _comboFn({
                actionType: 'coinify',
                baseSuccessRate: BASE_SUCCESS_RATES.COINIFY,
                levelPenalty: this.getUnderLevelPenalty(itemLevel, skills, {
                    drinkSlots,
                    itemDetailMap: gameData.itemDetailMap,
                    equipment,
                }),
                noTeaLevelPenalty: this._noTeaLevelPenalty(itemLevel, skills, noTeaEconomics, {
                    itemDetailMap: gameData.itemDetailMap,
                    equipment,
                }),
                actionsPerHour: actionsPerHourWithEfficiency,
                efficiencyDecimal,
                actionTime,
                alchemyBonusRevenue: alchemyBonus.totalBonusRevenue,
                computeNetProfit: (successRate) => coinsProduced * successRate - (materialCost + coinCost),
                computeTeaCost: () => teaCostData.totalCostPerHour,
                teaBonusOverride: contextTeaBonus,
                catalystChoice,
                fixedTeaSelection: actionContext?.fixedTeaSelection === true,
                hasMissingTeaPrices: teaCostData.hasMissingPrices,
                noTeaEconomics,
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
            });
            if (!combo) return null;

            if (!combo.usesTea && noTeaEconomics) {
                actionTime = noTeaEconomics.actionTime;
                actionSpeedBreakdown = noTeaEconomics.actionSpeedBreakdown;
                efficiencyDecimal = noTeaEconomics.efficiencyDecimal;
                efficiencyBreakdown = noTeaEconomics.efficiencyBreakdown;
                actionsPerHourWithEfficiency = noTeaEconomics.actionsPerHour;
                alchemyBonus = noTeaEconomics.alchemyBonus;
            }

            const {
                successRateBreakdown,
                successRate,
                catalystCostPerAttempt,
                catalystCostPerHour,
                teaCostPerHour,
                netProfitPerAttempt,
                profitPerHour: comboProfitPerHour,
            } = combo;

            // Revenue per attempt using winning combo's success rate
            const revenuePerAttempt = coinsProduced * successRate;
            const costPerAttempt = materialCost + coinCost + catalystCostPerAttempt;

            // Per-hour totals
            const materialCostPerHour = (materialCost + coinCost) * actionsPerHourWithEfficiency;
            const revenuePerHour = revenuePerAttempt * actionsPerHourWithEfficiency + alchemyBonus.totalBonusRevenue;

            const profitPerHour = comboProfitPerHour;
            const profitPerDay = calculateProfitPerDay(profitPerHour);

            // Build detailed breakdowns
            const requirementCosts = [
                {
                    itemHrid,
                    count: bulkMultiplier,
                    price: pricePerItem,
                    costPerAction: materialCost,
                    costPerHour: materialCost * actionsPerHourWithEfficiency,
                    enhancementLevel: enhancementLevel || 0,
                },
            ];

            // Add coin cost entry if applicable
            if (coinCost > 0) {
                requirementCosts.push({
                    itemHrid: '/items/coin',
                    count: coinCost,
                    price: 1,
                    costPerAction: coinCost,
                    costPerHour: coinCost * actionsPerHourWithEfficiency,
                    enhancementLevel: 0,
                });
            }

            const coinRevenuePerHour = revenuePerAttempt * actionsPerHourWithEfficiency;

            const dropRevenues = [
                {
                    itemHrid: '/items/coin',
                    count: coinsProduced,
                    dropRate: 1.0, // Coins always drop
                    effectiveDropRate: 1.0,
                    price: 1, // Coins are 1:1
                    isEssence: false,
                    isRare: false,
                    revenuePerAttempt,
                    revenuePerHour: coinRevenuePerHour,
                    dropsPerHour: coinsProduced * successRate * actionsPerHourWithEfficiency,
                },
            ];

            // Add alchemy essence and rare drops
            for (const drop of alchemyBonus.bonusDrops) {
                dropRevenues.push(drop);
            }

            const catalystCost = {
                itemHrid: combo.catalystHrid,
                price: combo.catalystPrice,
                costPerSuccess: combo.catalystPrice,
                costPerAttempt: catalystCostPerAttempt,
                costPerHour: catalystCostPerHour,
            };

            const consumableCosts = (combo.usesTea === false ? [] : teaCostData.costs).map((cost) => ({
                itemHrid: cost.itemHrid,
                price: cost.pricePerDrink,
                drinksPerHour: cost.drinksPerHour,
                costPerHour: cost.totalCost,
                // Counted at 0 above for want of a price, not free
                missingPrice: cost.missingPrice === true,
            }));

            // Return comprehensive data matching what action panel needs
            return {
                // Basic info
                actionType: 'coinify',
                /** True when the personal-use switch left the sell tax out of every sold output */
                excludeSellTax,
                itemHrid,
                enhancementLevel,
                /** Bonus drops left out of the revenue for want of a price */
                unpricedOutputs: [...alchemyBonus.unpricedDrops],
                /** Untradable capes valued at an assumption (the cape setting), not a quote */
                assumedCapes,

                // Summary totals
                profitPerHour,
                profitPerDay,
                revenuePerHour,

                // Actions and rates
                actionsPerHour: actionsPerHourWithEfficiency,
                actionTime,

                // Per-attempt economics
                materialCost,
                catalystPrice: combo.catalystPrice,
                /** Chance (talisman Conservation) a catalyst a success would use up is kept; catalystPrice is per use */
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
                costPerAttempt,
                incomePerAttempt: revenuePerAttempt,
                netProfitPerAttempt,
                profitPerAction: profitPerHour / actionsPerHourWithEfficiency,

                // Per-hour costs
                materialCostPerHour,
                catalystCostPerHour,
                totalTeaCostPerHour: teaCostPerHour,

                // Detailed breakdowns
                requirementCosts,
                dropRevenues,
                catalystCost,
                consumableCosts,

                // Core stats
                successRate,
                efficiency: efficiencyDecimal, // Decimal form (0.81516 for 81.516%)

                // Modifier breakdowns
                successRateBreakdown,
                efficiencyBreakdown,
                actionSpeedBreakdown,
                rareFindBreakdown: alchemyBonus.rareFindBreakdown,
                essenceFindBreakdown: alchemyBonus.essenceFindBreakdown,

                // Winning catalyst/tea combo indicators (for tooltip icons)
                winningCatalystHrid: combo.catalystHrid,
                /** Catalysts the search could not price, so never compared (empty outside the best-combo search) */
                unpricedCatalysts: combo.unpricedCatalysts || [],
                winningTeaUsed: combo.usesTea !== false && teaCostData.costs.length > 0,
                hasMissingPrices:
                    combo.usesTea !== false && teaCostData.costs.length > 0 && teaCostData.hasMissingPrices,

                // Pricing info
                pricingMode,
            };
        } catch (error) {
            console.error('[AlchemyProfitCalculator] Failed to calculate coinify profit:', error);
            return null;
        }
    }

    /**
     * Calculate Decompose profit for an item with full detailed breakdown
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level (default 0)
     * @param {boolean} [useLiveSetup] - Read the live panel's catalyst/tea. Ignored when catalystChoice is given.
     * @param {number|null} [teaBonusOverride]
     * @param {Object|null} [actionContext]
     * @param {'none'|'typeSpecific'|'prime'|null} [catalystChoice] - Force a catalyst, as for transmute
     * @param {Function|null} [inputBuyOverride] - An alternative buy price for the item put into the action
     *   (`(itemHrid) => price|null`), used when it is cheaper than the market or the market has none; a coin-priced
     *   NPC shop offer is the one caller. Asked for this one call only, never kept: null prices the input at the
     *   market alone. Base items only.
     * @param {{honorExcludeSellTax?: boolean, inputCost?: number}} [options] - As for {@link calculateCoinifyProfit};
     *   `inputCost` is what the caller says one unit put in costs, instead of any market price (a piece it enhanced
     *   itself has none it would pay)
     * @returns {Object|null} Profit data or null if not decomposable
     */
    calculateDecomposeProfit(
        itemHrid,
        enhancementLevel = 0,
        useLiveSetup = false,
        teaBonusOverride = null,
        actionContext = null,
        catalystChoice = null,
        inputBuyOverride = null,
        options = {}
    ) {
        try {
            const excludeSellTax = sellTaxExcluded(options);
            const gameData = dataManager.getInitClientData();
            const itemDetails = dataManager.getItemDetails(itemHrid);

            if (!gameData || !itemDetails) {
                return null;
            }

            // Check if item is decomposable
            if (!itemDetails.alchemyDetail || !itemDetails.alchemyDetail.decomposeItems) {
                return null;
            }

            // Get alchemy action details
            const actionDetails = gameData.actionDetailMap['/actions/alchemy/decompose'];
            if (!actionDetails) {
                return null;
            }

            // Get pricing mode
            const pricingMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');

            // Calculate action stats (time + efficiency) using shared helper
            // Alchemy uses item level (not action requirement) for efficiency calculation
            // A caller-supplied actionContext (tea optimizer combos, a queued row's own
            // context) is used exactly as given. With none, resolveActionContext is called
            // ONCE and that same equipment/drinks pair feeds every term below — tea cost,
            // action speed, the under-level penalty and calculateActionStats' efficiency —
            // so a slotted tea that is out of stock, or a saved loadout that differs from
            // what's slotted, can't be charged by one term and ignored by another.
            const resolvedContext = actionContext ?? resolveActionContext('/action_types/alchemy');
            const equipment = resolvedContext.equipment ?? dataManager.getEquipment();
            const drinkSlots = resolvedContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
            const skills = actionContext?.skills ?? dataManager.getSkills();
            const actionStats = calculateActionStats(actionDetails, {
                skills,
                equipment,
                actionContext: resolvedContext,
                itemDetailMap: gameData.itemDetailMap,
                includeCommunityBuff: true,
                includeBreakdown: true,
                levelRequirementOverride: itemDetails.itemLevel || 0,
            });

            const { totalEfficiency } = actionStats;
            let { efficiencyBreakdown } = actionStats;

            const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
            // Alchemy Success comes from the drinks this calculation prices (a saved loadout's, a queued row's),
            // like their cost, speed and level lift; the live buff map can describe other drinks
            const contextTeaBonus =
                teaBonusOverride !== null
                    ? teaBonusOverride
                    : getAlchemySuccessBonusFromDrinks(drinkSlots, gameData.itemDetailMap, drinkConcentration);

            // Action speed breakdown, and the action time with tea speed folded in
            let { actionTime, actionSpeedBreakdown } = buildActionSpeedStats(actionDetails, {
                equipment,
                itemDetailMap: gameData.itemDetailMap,
                drinkSlots,
                drinkConcentration,
                actionTime: actionStats.actionTime,
            });

            // Get input cost (market price of the item being decomposed).
            // Some items (e.g. Holy Milk) consume multiple copies per action — bulkMultiplier
            // scales both the input consumed and the base decompose outputs received.
            const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;
            const inputQuote = Number.isFinite(options?.inputCost)
                ? { price: options.inputCost, assumedCape: null }
                : this._resolveInput(itemHrid, enhancementLevel, inputBuyOverride);
            const pricePerItem = inputQuote.price;
            if (pricePerItem === null) {
                return null; // No market data
            }
            const assumedCapes = inputQuote.assumedCape ? [inputQuote.assumedCape] : [];
            const inputPrice = pricePerItem * bulkMultiplier;

            // Calculate output value
            let outputValue = 0;
            const dropDetails = [];
            // An output nobody can price contributes nothing to the revenue, which
            // understates the profit rather than overstating it — but silently. The
            // display says which outputs are missing instead of showing a partial
            // bill as a full one.
            const unpricedOutputs = [];
            const estimatedOutputs = [];
            // Outputs the market never prices but a shop conversion does (Labyrinth Tokens)
            const shopValuedOutputs = [];

            // 1. Base decompose items (always received on success)
            for (const output of itemDetails.alchemyDetail.decomposeItems) {
                if (output.itemHrid === '/items/coin') {
                    // The pouches hand back coins: worth their face, never listed, never taxed
                    const coins = output.count * bulkMultiplier;
                    outputValue += coins;
                    dropDetails.push({
                        itemHrid: output.itemHrid,
                        count: coins,
                        price: 1,
                        afterTax: 1,
                        isEssence: false,
                        expectedValue: coins,
                    });
                    continue;
                }
                const outputPrice = getItemPrice(output.itemHrid, { context: 'profit', side: 'sell' });
                const shopValue = outputPrice === null ? getAlchemyOutputShopValue(output.itemHrid) : null;
                const capeOutput = outputPrice === null && !shopValue ? assumedCape(output.itemHrid, 0, 'sell') : null;
                if (capeOutput) {
                    // Untradable, so it is never sold: valued untaxed, and marked as an assumption
                    const outputCount = output.count * bulkMultiplier;
                    const dropValue = capeOutput.value * outputCount;
                    outputValue += dropValue;
                    assumedCapes.push(capeOutput);
                    estimatedOutputs.push(output.itemHrid);
                    dropDetails.push({
                        itemHrid: output.itemHrid,
                        count: outputCount,
                        price: capeOutput.value,
                        afterTax: capeOutput.value,
                        isEssence: false,
                        expectedValue: dropValue,
                    });
                } else if (shopValue) {
                    // Taxed: the shop value is the market sell price of what the shop converts the
                    // token into, so turning it into gold is a market sale — matches the history windows.
                    // Under the personal-use switch the shop reward is kept, like every other output
                    const outputCount = output.count * bulkMultiplier;
                    const afterTax = afterSellTax(shopValue.valuePerUnit, excludeSellTax, false);
                    const dropValue = afterTax * outputCount;
                    outputValue += dropValue;
                    shopValuedOutputs.push({ itemHrid: output.itemHrid, ...shopValue });
                    dropDetails.push({
                        itemHrid: output.itemHrid,
                        count: outputCount,
                        price: shopValue.valuePerUnit,
                        afterTax,
                        isEssence: false,
                        isShopValued: true,
                        expectedValue: dropValue,
                    });
                } else if (outputPrice === null) {
                    unpricedOutputs.push(output.itemHrid);
                } else {
                    if (isPriceEstimated(output.itemHrid, { context: 'profit', side: 'sell' })) {
                        estimatedOutputs.push(output.itemHrid);
                    }
                    const afterTax = afterSellTax(outputPrice, excludeSellTax);
                    const outputCount = output.count * bulkMultiplier;
                    const dropValue = afterTax * outputCount;
                    outputValue += dropValue;

                    dropDetails.push({
                        itemHrid: output.itemHrid,
                        count: outputCount,
                        price: outputPrice,
                        afterTax,
                        isEssence: false,
                        expectedValue: dropValue,
                    });
                }
            }

            // 2. Enhancing Essence (if item is enhanced)
            let essenceAmount = 0;
            if (enhancementLevel > 0) {
                const itemLevel = itemDetails.itemLevel || 0;
                essenceAmount = Math.round(2 * (0.5 + 0.1 * Math.pow(1.05, itemLevel)) * Math.pow(2, enhancementLevel));

                const essencePrice = getItemPrice('/items/enhancing_essence', { context: 'profit', side: 'sell' });
                if (essencePrice === null) {
                    unpricedOutputs.push('/items/enhancing_essence');
                } else {
                    if (isPriceEstimated('/items/enhancing_essence', { context: 'profit', side: 'sell' })) {
                        estimatedOutputs.push('/items/enhancing_essence');
                    }
                    const afterTax = afterSellTax(essencePrice, excludeSellTax);
                    const dropValue = afterTax * essenceAmount;
                    outputValue += dropValue;

                    dropDetails.push({
                        itemHrid: '/items/enhancing_essence',
                        count: essenceAmount,
                        price: essencePrice,
                        afterTax,
                        isEssence: true,
                        expectedValue: dropValue,
                    });
                }
            }

            const coinCost = getAlchemyCoinCost(itemDetails, 'decompose');

            // Calculate per-hour values
            // Convert efficiency from percentage to decimal
            let efficiencyDecimal = totalEfficiency / 100;
            let actionsPerHourWithEfficiency = calculateActionsPerHour(actionTime) * (1 + efficiencyDecimal);

            // Calculate bonus revenue (essences + rares) from item level
            const itemLevel = itemDetails.itemLevel || 0;
            let alchemyBonus = calculateAlchemyBonusDrops(
                itemLevel,
                actionsPerHourWithEfficiency,
                equipment,
                gameData.itemDetailMap,
                { excludeSellTax }
            );
            const noTeaEconomics =
                !catalystChoice &&
                !useLiveSetup &&
                !actionContext?.fixedTeaSelection &&
                drinkSlots?.some((drink) => drink?.itemHrid)
                    ? calculateNoTeaEconomics(actionDetails, {
                          equipment,
                          skills,
                          itemDetailMap: gameData.itemDetailMap,
                          itemLevel,
                          excludeSellTax,
                      })
                    : null;

            // Calculate live tea cost (used for tea combinations)
            const teaCostData = calculateTeaCostsPerHour({
                drinkSlots,
                drinkConcentration,
                itemDetailMap: gameData.itemDetailMap,
                getItemPrice: (hrid) => getItemPrice(hrid, { context: 'profit', side: 'buy' }),
            });

            // Find the best catalyst+tea combination (tooltip) or use live setup (action page)
            const _comboFn = catalystChoice
                ? this._forcedCatalystCombo.bind(this)
                : useLiveSetup
                  ? this._liveSetupCombo.bind(this)
                  : this._bestCatalystCombo.bind(this);
            const combo = _comboFn({
                actionType: 'decompose',
                baseSuccessRate: BASE_SUCCESS_RATES.DECOMPOSE,
                levelPenalty: this.getUnderLevelPenalty(itemLevel, skills, {
                    drinkSlots,
                    itemDetailMap: gameData.itemDetailMap,
                    equipment,
                }),
                noTeaLevelPenalty: this._noTeaLevelPenalty(itemLevel, skills, noTeaEconomics, {
                    itemDetailMap: gameData.itemDetailMap,
                    equipment,
                }),
                actionsPerHour: actionsPerHourWithEfficiency,
                efficiencyDecimal,
                actionTime,
                alchemyBonusRevenue: alchemyBonus.totalBonusRevenue,
                computeNetProfit: (successRate) => outputValue * successRate - (inputPrice + coinCost),
                computeTeaCost: () => teaCostData.totalCostPerHour,
                teaBonusOverride: contextTeaBonus,
                catalystChoice,
                fixedTeaSelection: actionContext?.fixedTeaSelection === true,
                hasMissingTeaPrices: teaCostData.hasMissingPrices,
                noTeaEconomics,
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
            });
            if (!combo) return null;

            if (!combo.usesTea && noTeaEconomics) {
                actionTime = noTeaEconomics.actionTime;
                actionSpeedBreakdown = noTeaEconomics.actionSpeedBreakdown;
                efficiencyDecimal = noTeaEconomics.efficiencyDecimal;
                efficiencyBreakdown = noTeaEconomics.efficiencyBreakdown;
                actionsPerHourWithEfficiency = noTeaEconomics.actionsPerHour;
                alchemyBonus = noTeaEconomics.alchemyBonus;
            }

            const {
                successRateBreakdown,
                successRate,
                catalystCostPerAttempt,
                catalystCostPerHour,
                teaCostPerHour,
                netProfitPerAttempt,
                profitPerHour: comboProfitPerHour,
            } = combo;

            // Revenue and cost using winning combo's success rate
            const revenuePerAttempt = outputValue * successRate;
            const costPerAttempt = inputPrice + coinCost + catalystCostPerAttempt;

            // Per-hour totals
            const materialCostPerHour = (inputPrice + coinCost) * actionsPerHourWithEfficiency;
            const revenuePerHour = revenuePerAttempt * actionsPerHourWithEfficiency + alchemyBonus.totalBonusRevenue;

            const profitPerHour = comboProfitPerHour;
            const profitPerDay = calculateProfitPerDay(profitPerHour);

            // Build detailed breakdowns
            const requirementCosts = [
                {
                    itemHrid,
                    count: bulkMultiplier,
                    price: pricePerItem,
                    costPerAction: inputPrice,
                    costPerHour: inputPrice * actionsPerHourWithEfficiency,
                    enhancementLevel: enhancementLevel || 0,
                },
            ];

            // Add coin cost entry if applicable
            if (coinCost > 0) {
                requirementCosts.push({
                    itemHrid: '/items/coin',
                    count: coinCost,
                    price: 1,
                    costPerAction: coinCost,
                    costPerHour: coinCost * actionsPerHourWithEfficiency,
                    enhancementLevel: 0,
                });
            }

            const dropRevenues = dropDetails.map((drop) => ({
                itemHrid: drop.itemHrid,
                count: drop.count,
                dropRate: 1.0, // Decompose drops are guaranteed on success
                effectiveDropRate: 1.0,
                price: drop.price,
                isEssence: drop.isEssence,
                isRare: false,
                isShopValued: drop.isShopValued || false,
                revenuePerAttempt: drop.expectedValue * successRate,
                revenuePerHour: drop.expectedValue * successRate * actionsPerHourWithEfficiency,
                dropsPerHour: drop.count * successRate * actionsPerHourWithEfficiency,
            }));

            // Add alchemy essence and rare drops
            for (const drop of alchemyBonus.bonusDrops) {
                dropRevenues.push(drop);
            }

            const catalystCost = {
                itemHrid: combo.catalystHrid,
                price: combo.catalystPrice,
                costPerSuccess: combo.catalystPrice,
                costPerAttempt: catalystCostPerAttempt,
                costPerHour: catalystCostPerHour,
            };

            const consumableCosts = (combo.usesTea === false ? [] : teaCostData.costs).map((cost) => ({
                itemHrid: cost.itemHrid,
                price: cost.pricePerDrink,
                drinksPerHour: cost.drinksPerHour,
                costPerHour: cost.totalCost,
                // Counted at 0 above for want of a price, not free
                missingPrice: cost.missingPrice === true,
            }));

            // Return comprehensive data matching what action panel needs
            return {
                // Basic info
                actionType: 'decompose',
                /** True when the personal-use switch left the sell tax out of every sold output */
                excludeSellTax,
                itemHrid,
                enhancementLevel,
                /** Output hrids left out of the revenue for want of a price */
                unpricedOutputs: [...unpricedOutputs, ...alchemyBonus.unpricedDrops],
                estimatedOutputs: [...estimatedOutputs, ...alchemyBonus.estimatedDrops],
                /** Outputs valued through a shop conversion: `{itemHrid, valuePerUnit, sourceItemName, ...}` */
                shopValuedOutputs,
                /** Untradable capes valued at an assumption (the cape setting), not a quote */
                assumedCapes,

                // Summary totals
                profitPerHour,
                profitPerDay,
                revenuePerHour,

                // Actions and rates
                actionsPerHour: actionsPerHourWithEfficiency,
                actionTime,

                // Per-attempt economics
                materialCost: inputPrice,
                catalystPrice: combo.catalystPrice,
                /** Chance (talisman Conservation) a catalyst a success would use up is kept; catalystPrice is per use */
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
                costPerAttempt,
                incomePerAttempt: revenuePerAttempt,
                netProfitPerAttempt,
                profitPerAction: profitPerHour / actionsPerHourWithEfficiency,

                // Per-hour costs
                materialCostPerHour,
                catalystCostPerHour,
                totalTeaCostPerHour: teaCostPerHour,

                // Detailed breakdowns
                requirementCosts,
                dropRevenues,
                catalystCost,
                consumableCosts,

                // Core stats
                successRate,
                efficiency: efficiencyDecimal,

                // Modifier breakdowns
                successRateBreakdown,
                efficiencyBreakdown,
                actionSpeedBreakdown,
                rareFindBreakdown: alchemyBonus.rareFindBreakdown,
                essenceFindBreakdown: alchemyBonus.essenceFindBreakdown,

                // Winning catalyst/tea combo indicators (for tooltip icons)
                winningCatalystHrid: combo.catalystHrid,
                /** Catalysts the search could not price, so never compared (empty outside the best-combo search) */
                unpricedCatalysts: combo.unpricedCatalysts || [],
                winningTeaUsed: combo.usesTea !== false && teaCostData.costs.length > 0,
                hasMissingPrices:
                    combo.usesTea !== false && teaCostData.costs.length > 0 && teaCostData.hasMissingPrices,

                // Pricing info
                pricingMode,
            };
        } catch (error) {
            console.error('[AlchemyProfitCalculator] Failed to calculate decompose profit:', error);
            return null;
        }
    }

    /**
     * Calculate Transmute profit for an item with full detailed breakdown
     * @param {string} itemHrid - Item HRID
     * @param {boolean} [useLiveSetup] - Read the live action panel's catalyst/tea instead of
     *   searching for the best combination. Ignored when catalystChoice is given.
     * @param {number|null} [teaBonusOverride]
     * @param {'none'|'typeSpecific'|'prime'|null} [catalystChoice] - Force a specific catalyst
     *   instead of searching for the best one or reading the live panel.
     * @param {Object|null} [actionContext]
     * @param {number} [enhancementLevel=0] - Enhancement level of the input item
     * @param {Function|null} [inputBuyOverride] - An alternative buy price for the item put into the action
     *   (`(itemHrid) => price|null`), used when it is cheaper than the market or the market has none; a coin-priced
     *   NPC shop offer is the one caller. Asked for this one call only, never kept: null prices the input at the
     *   market alone. Base items only.
     * @param {{honorExcludeSellTax?: boolean, inputCost?: number}} [options] - As for
     *   {@link calculateDecomposeProfit}
     * @returns {Object|null} Profit data or null if not transmutable
     */
    calculateTransmuteProfit(
        itemHrid,
        useLiveSetup = false,
        teaBonusOverride = null,
        catalystChoice = null,
        actionContext = null,
        enhancementLevel = 0,
        inputBuyOverride = null,
        options = {}
    ) {
        try {
            const excludeSellTax = sellTaxExcluded(options);
            const gameData = dataManager.getInitClientData();
            const itemDetails = dataManager.getItemDetails(itemHrid);

            if (!gameData || !itemDetails) {
                return null;
            }

            // Check if item is transmutable
            if (!itemDetails.alchemyDetail || !itemDetails.alchemyDetail.transmuteDropTable) {
                return null;
            }

            // Get base success rate from item
            const baseSuccessRate = itemDetails.alchemyDetail.transmuteSuccessRate || 0;
            if (baseSuccessRate === 0) {
                return null; // Cannot transmute
            }

            // Transmute drop rows don't carry an enhancement level. Until the server's
            // returned-item level is known, an enhanced input with a same-HRID outcome
            // can't be valued safely as either a self-return or a base-level sale.
            if (
                enhancementLevel > 0 &&
                itemDetails.alchemyDetail.transmuteDropTable.some((drop) => drop.itemHrid === itemHrid)
            ) {
                return null;
            }

            const itemLevel = itemDetails.itemLevel || 0;
            // A caller-supplied actionContext (tea optimizer combos, a queued row's own
            // context) is used exactly as given. With none, resolveActionContext is called
            // ONCE and that same equipment/drinks pair feeds every term below — tea cost,
            // action speed, the under-level penalty and calculateActionStats' efficiency —
            // so a slotted tea that is out of stock, or a saved loadout that differs from
            // what's slotted, can't be charged by one term and ignored by another.
            const resolvedContext = actionContext ?? resolveActionContext('/action_types/alchemy');
            const skills = actionContext?.skills ?? dataManager.getSkills();
            const equipment = resolvedContext.equipment ?? dataManager.getEquipment();
            const drinkSlots = resolvedContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
            const levelPenalty = this.getUnderLevelPenalty(itemLevel, skills, {
                drinkSlots,
                itemDetailMap: gameData.itemDetailMap,
                equipment,
            });

            // Get alchemy action details
            const actionDetails = gameData.actionDetailMap['/actions/alchemy/transmute'];
            if (!actionDetails) {
                return null;
            }

            // Get pricing mode
            const pricingMode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');

            // Calculate action stats (time + efficiency) using shared helper
            // Alchemy uses item level (not action requirement) for efficiency calculation
            const actionStats = calculateActionStats(actionDetails, {
                skills,
                equipment,
                actionContext: resolvedContext,
                itemDetailMap: gameData.itemDetailMap,
                includeCommunityBuff: true,
                includeBreakdown: true,
                levelRequirementOverride: itemDetails.itemLevel || 0,
            });

            const { totalEfficiency } = actionStats;
            let { efficiencyBreakdown } = actionStats;

            const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
            // Alchemy Success comes from the drinks this calculation prices (a saved loadout's, a queued row's),
            // like their cost, speed and level lift; the live buff map can describe other drinks
            const contextTeaBonus =
                teaBonusOverride !== null
                    ? teaBonusOverride
                    : getAlchemySuccessBonusFromDrinks(drinkSlots, gameData.itemDetailMap, drinkConcentration);

            // Action speed breakdown, and the action time with tea speed folded in
            let { actionTime, actionSpeedBreakdown } = buildActionSpeedStats(actionDetails, {
                equipment,
                itemDetailMap: gameData.itemDetailMap,
                drinkSlots,
                drinkConcentration,
                actionTime: actionStats.actionTime,
            });

            // Get input cost (market price of the item being transmuted)
            const inputQuote = Number.isFinite(options?.inputCost)
                ? { price: options.inputCost, assumedCape: null }
                : this._resolveInput(itemHrid, enhancementLevel, inputBuyOverride);
            const inputPrice = inputQuote.price;
            if (inputPrice === null) {
                return null; // No market data
            }
            const assumedCapes = inputQuote.assumedCape ? [inputQuote.assumedCape] : [];

            // Get bulk multiplier (number of items consumed AND produced per action)
            const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;

            // Calculate expected value of outputs, excluding self-returns (Milkonomy-style)
            // Self-returns are when you get the same item back - these don't count as income
            let expectedOutputValue = 0;
            // As decompose: an unpriced drop is left out of the revenue, and the
            // display says so rather than quoting a partial total as a full one
            const unpricedOutputs = [];
            const estimatedOutputs = [];
            let selfReturnRate = 0;
            let selfReturnCount = 0;
            const dropDetails = [];

            for (const drop of itemDetails.alchemyDetail.transmuteDropTable) {
                const isSelfReturn = drop.itemHrid === itemHrid;
                const averageCount = (drop.minCount + drop.maxCount) / 2;

                if (isSelfReturn) {
                    // Track self-return for cost adjustment
                    selfReturnRate = drop.dropRate;
                    selfReturnCount = averageCount * bulkMultiplier;
                }

                const outputPrice = getItemPrice(drop.itemHrid, { context: 'profit', side: 'sell' });
                const capeOutput = outputPrice === null && !isSelfReturn ? assumedCape(drop.itemHrid, 0, 'sell') : null;
                if (capeOutput) {
                    // Untradable, so it is never sold: valued untaxed, and marked as an assumption
                    const dropValue = capeOutput.value * drop.dropRate * averageCount * bulkMultiplier;
                    expectedOutputValue += dropValue;
                    assumedCapes.push(capeOutput);
                    estimatedOutputs.push(drop.itemHrid);
                    dropDetails.push({
                        itemHrid: drop.itemHrid,
                        dropRate: drop.dropRate,
                        minCount: drop.minCount,
                        maxCount: drop.maxCount,
                        averageCount,
                        price: capeOutput.value,
                        expectedValue: dropValue,
                        isSelfReturn,
                    });
                } else if (outputPrice === null) {
                    // A self-return is credited at the input's buy price through the
                    // material cost above and never enters the revenue, so a missing
                    // resale price leaves nothing understated. It stays in the drop list at
                    // that same buy price, or a reader of dropRevenues (the risk model) would
                    // see the branch pay nothing.
                    if (isSelfReturn) {
                        dropDetails.push({
                            itemHrid: drop.itemHrid,
                            dropRate: drop.dropRate,
                            minCount: drop.minCount,
                            maxCount: drop.maxCount,
                            averageCount,
                            price: inputPrice,
                            expectedValue: 0,
                            isSelfReturn,
                        });
                    } else {
                        unpricedOutputs.push(drop.itemHrid);
                    }
                } else {
                    if (!isSelfReturn && isPriceEstimated(drop.itemHrid, { context: 'profit', side: 'sell' })) {
                        estimatedOutputs.push(drop.itemHrid);
                    }
                    const afterTax = afterSellTax(outputPrice, excludeSellTax);
                    // Expected value: price × dropRate × averageCount × bulkMultiplier
                    const dropValue = afterTax * drop.dropRate * averageCount * bulkMultiplier;

                    // Only add to revenue if NOT a self-return
                    if (!isSelfReturn) {
                        expectedOutputValue += dropValue;
                    }

                    dropDetails.push({
                        itemHrid: drop.itemHrid,
                        dropRate: drop.dropRate,
                        minCount: drop.minCount,
                        maxCount: drop.maxCount,
                        averageCount,
                        price: outputPrice,
                        expectedValue: isSelfReturn ? 0 : dropValue, // Self-return has 0 effective value
                        isSelfReturn,
                    });
                }
            }

            const coinCost = getAlchemyCoinCost(itemDetails, 'transmute');

            // Gross material cost (before self-return adjustment)
            const grossMaterialCost = inputPrice * bulkMultiplier;

            // Calculate per-hour values
            // Convert efficiency from percentage to decimal
            let efficiencyDecimal = totalEfficiency / 100;
            let actionsPerHourWithEfficiency = calculateActionsPerHour(actionTime) * (1 + efficiencyDecimal);

            // Calculate bonus revenue (essences + rares) from item level
            let alchemyBonus = calculateAlchemyBonusDrops(
                itemLevel,
                actionsPerHourWithEfficiency,
                equipment,
                gameData.itemDetailMap,
                { excludeSellTax }
            );
            const noTeaEconomics =
                !catalystChoice &&
                !useLiveSetup &&
                !actionContext?.fixedTeaSelection &&
                drinkSlots?.some((drink) => drink?.itemHrid)
                    ? calculateNoTeaEconomics(actionDetails, {
                          equipment,
                          skills,
                          itemDetailMap: gameData.itemDetailMap,
                          itemLevel,
                          excludeSellTax,
                      })
                    : null;

            // Calculate live tea cost (used for tea combinations)
            const teaCostData = calculateTeaCostsPerHour({
                drinkSlots,
                drinkConcentration,
                itemDetailMap: gameData.itemDetailMap,
                getItemPrice: (hrid) => getItemPrice(hrid, { context: 'profit', side: 'buy' }),
            });

            // Force a specific catalyst if the caller asked for one; otherwise find the best
            // catalyst+tea combination (tooltip) or use live setup (action page).
            // Note: selfReturnValue depends on successRate so it must be computed inside the combo loop.
            const _comboFn = catalystChoice
                ? this._forcedCatalystCombo.bind(this)
                : useLiveSetup
                  ? this._liveSetupCombo.bind(this)
                  : this._bestCatalystCombo.bind(this);
            const combo = _comboFn({
                actionType: 'transmute',
                baseSuccessRate,
                actionsPerHour: actionsPerHourWithEfficiency,
                efficiencyDecimal,
                actionTime,
                alchemyBonusRevenue: alchemyBonus.totalBonusRevenue,
                computeNetProfit: (successRate) => {
                    const selfReturnVal = inputPrice * selfReturnRate * successRate * selfReturnCount;
                    const netMat = grossMaterialCost - selfReturnVal;
                    return expectedOutputValue * successRate - (netMat + coinCost);
                },
                computeTeaCost: () => teaCostData.totalCostPerHour,
                levelPenalty,
                noTeaLevelPenalty: this._noTeaLevelPenalty(itemLevel, skills, noTeaEconomics, {
                    itemDetailMap: gameData.itemDetailMap,
                    equipment,
                }),
                teaBonusOverride: contextTeaBonus,
                catalystChoice,
                fixedTeaSelection: actionContext?.fixedTeaSelection === true,
                hasMissingTeaPrices: teaCostData.hasMissingPrices,
                noTeaEconomics,
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
            });
            if (!combo) return null;

            if (!combo.usesTea && noTeaEconomics) {
                actionTime = noTeaEconomics.actionTime;
                actionSpeedBreakdown = noTeaEconomics.actionSpeedBreakdown;
                efficiencyDecimal = noTeaEconomics.efficiencyDecimal;
                efficiencyBreakdown = noTeaEconomics.efficiencyBreakdown;
                actionsPerHourWithEfficiency = noTeaEconomics.actionsPerHour;
                alchemyBonus = noTeaEconomics.alchemyBonus;
            }

            const {
                successRateBreakdown,
                successRate,
                catalystCostPerAttempt,
                catalystCostPerHour,
                teaCostPerHour,
                netProfitPerAttempt,
                profitPerHour: comboProfitPerHour,
            } = combo;

            // Compute final self-return and material cost using winning combo's success rate
            const selfReturnValue = inputPrice * selfReturnRate * successRate * selfReturnCount;
            const netMaterialCost = grossMaterialCost - selfReturnValue;

            // Revenue and cost using winning combo
            const revenuePerAttempt = expectedOutputValue * successRate;
            const costPerAttempt = netMaterialCost + coinCost + catalystCostPerAttempt;

            // Per-hour totals
            const materialCostPerHour = (netMaterialCost + coinCost) * actionsPerHourWithEfficiency;
            const revenuePerHour = revenuePerAttempt * actionsPerHourWithEfficiency + alchemyBonus.totalBonusRevenue;

            const profitPerHour = comboProfitPerHour;
            const profitPerDay = calculateProfitPerDay(profitPerHour);

            // Build detailed breakdowns
            const requirementCosts = [
                {
                    itemHrid,
                    count: bulkMultiplier,
                    price: inputPrice,
                    costPerAction: netMaterialCost, // Net cost after self-return
                    costPerHour: netMaterialCost * actionsPerHourWithEfficiency,
                    enhancementLevel,
                    selfReturnRate: selfReturnRate > 0 ? selfReturnRate : undefined,
                    selfReturnValue: selfReturnValue > 0 ? selfReturnValue : undefined,
                },
            ];

            // Add coin cost entry if applicable
            if (coinCost > 0) {
                requirementCosts.push({
                    itemHrid: '/items/coin',
                    count: coinCost,
                    price: 1,
                    costPerAction: coinCost,
                    costPerHour: coinCost * actionsPerHourWithEfficiency,
                    enhancementLevel: 0,
                });
            }

            const dropRevenues = dropDetails.map((drop) => ({
                itemHrid: drop.itemHrid,
                count: drop.averageCount * bulkMultiplier,
                dropRate: drop.dropRate,
                effectiveDropRate: drop.dropRate,
                price: drop.price,
                isEssence: false,
                isRare: false,
                isSelfReturn: drop.isSelfReturn || false,
                revenuePerAttempt: drop.expectedValue * successRate,
                revenuePerHour: drop.expectedValue * successRate * actionsPerHourWithEfficiency,
                dropsPerHour:
                    drop.averageCount * bulkMultiplier * drop.dropRate * successRate * actionsPerHourWithEfficiency,
            }));

            // Add alchemy essence and rare drops
            for (const drop of alchemyBonus.bonusDrops) {
                dropRevenues.push(drop);
            }

            const catalystCost = {
                itemHrid: combo.catalystHrid,
                price: combo.catalystPrice,
                costPerSuccess: combo.catalystPrice,
                costPerAttempt: catalystCostPerAttempt,
                costPerHour: catalystCostPerHour,
            };

            const consumableCosts = (combo.usesTea === false ? [] : teaCostData.costs).map((cost) => ({
                itemHrid: cost.itemHrid,
                price: cost.pricePerDrink,
                drinksPerHour: cost.drinksPerHour,
                costPerHour: cost.totalCost,
                // Counted at 0 above for want of a price, not free
                missingPrice: cost.missingPrice === true,
            }));

            // Return comprehensive data matching what action panel needs
            return {
                // Basic info
                actionType: 'transmute',
                /** True when the personal-use switch left the sell tax out of every sold output */
                excludeSellTax,
                itemHrid,
                enhancementLevel,
                /** Output hrids left out of the revenue for want of a price */
                unpricedOutputs: [...unpricedOutputs, ...alchemyBonus.unpricedDrops],
                estimatedOutputs: [...estimatedOutputs, ...alchemyBonus.estimatedDrops],
                /** Untradable capes valued at an assumption (the cape setting), not a quote */
                assumedCapes,

                // Summary totals
                profitPerHour,
                profitPerDay,
                revenuePerHour,

                // Actions and rates
                actionsPerHour: actionsPerHourWithEfficiency,
                actionTime,

                // Per-attempt economics
                materialCost: netMaterialCost, // Net cost after self-return adjustment
                grossMaterialCost,
                selfReturnValue,
                catalystPrice: combo.catalystPrice,
                /** Chance (talisman Conservation) a catalyst a success would use up is kept; catalystPrice is per use */
                conservation: talismanStat(equipment, SKILLING_SPECIAL_STATS.conservation),
                costPerAttempt,
                incomePerAttempt: revenuePerAttempt,
                netProfitPerAttempt,
                profitPerAction: comboProfitPerHour / actionsPerHourWithEfficiency,

                // Per-hour costs
                materialCostPerHour,
                catalystCostPerHour,
                totalTeaCostPerHour: teaCostPerHour,

                // Detailed breakdowns
                requirementCosts,
                dropRevenues,
                catalystCost,
                consumableCosts,

                // Core stats
                successRate,
                efficiency: efficiencyDecimal,

                // Modifier breakdowns
                successRateBreakdown,
                efficiencyBreakdown,
                actionSpeedBreakdown,
                rareFindBreakdown: alchemyBonus.rareFindBreakdown,
                essenceFindBreakdown: alchemyBonus.essenceFindBreakdown,

                // Winning catalyst/tea combo indicators (for tooltip icons)
                winningCatalystHrid: combo.catalystHrid,
                /** Catalysts the search could not price, so never compared (empty outside the best-combo search) */
                unpricedCatalysts: combo.unpricedCatalysts || [],
                winningTeaUsed: combo.usesTea !== false && teaCostData.costs.length > 0,
                hasMissingPrices:
                    combo.usesTea !== false && teaCostData.costs.length > 0 && teaCostData.hasMissingPrices,

                // Pricing info
                pricingMode,
            };
        } catch (error) {
            console.error('[AlchemyProfitCalculator] Failed to calculate transmute profit:', error);
            return null;
        }
    }

    /**
     * The per-attempt terms of one transmute, for a caller that values a book it does not hold (the retransmute
     * figure): the success rate, attempt rate, catalyst and coin cost of running the action on `itemHrid` with a
     * given setup. It needs no price for the item itself. Nothing here changes `calculateTransmuteProfit`; it asks
     * it for one call, with the input priced at a placeholder that the terms never read.
     * @param {string} itemHrid - A base item (enhancement level 0)
     * @param {Object} [setup] - How the catalyst and tea are chosen, as the plain figure it is compared with did:
     *   `useLiveSetup` reads the action panel's catalyst, `catalystChoice` forces one on top of that, and otherwise
     *   `catalystHrid` (null for none) with `usesTea` picks one candidate of the best-combo search
     * @param {boolean} [setup.useLiveSetup]
     * @param {'none'|'typeSpecific'|'prime'|null} [setup.catalystChoice]
     * @param {string|null} [setup.catalystHrid]
     * @param {boolean} [setup.usesTea]
     * @param {Object|null} [setup.actionContext] - A what-if setup, as `calculateTransmuteProfit`'s `actionContext`.
     *   With `fixedTeaSelection` its drinks are the only tea choice, so `usesTea` picks nothing
     * @returns {{successRate: number, actionsPerHour: number, catalystCostPerAttempt: number, coinCost: number,
     *   bulkMultiplier: number}|null} Null when the action cannot run on the item or its setup cannot be priced
     */
    calculateTransmuteAttemptTerms(itemHrid, setup = {}) {
        const {
            useLiveSetup = false,
            catalystChoice = null,
            catalystHrid = null,
            usesTea = true,
            actionContext = null,
        } = setup;
        const pickOne = !useLiveSetup && !catalystChoice;
        // A fixed selection's one tea choice is counted as "with tea" even when it holds no priced drink, which the
        // plain result reports as no tea used
        const anyTea = actionContext?.fixedTeaSelection === true;
        let result = null;
        if (pickOne) {
            this._comboFilter = (combo) => combo.catalystHrid === catalystHrid && (anyTea || combo.usesTea === usesTea);
        }
        try {
            result = this.calculateTransmuteProfit(
                itemHrid,
                useLiveSetup,
                null,
                catalystChoice,
                actionContext,
                0,
                () => 0
            );
        } finally {
            if (pickOne) this._comboFilter = null;
        }
        if (!result || !(result.actionsPerHour > 0)) return null;
        const coin = result.requirementCosts?.find((cost) => cost.itemHrid === '/items/coin');
        return {
            successRate: result.successRate,
            actionsPerHour: result.actionsPerHour,
            catalystCostPerAttempt: result.catalystCost?.costPerAttempt || 0,
            // Catalysts an attempt uses up, for the volume cap's buying side
            catalystUnitsPerAttempt:
                result.catalystCost?.price > 0 ? result.catalystCost.costPerAttempt / result.catalystCost.price : 0,
            coinCost: coin?.costPerAction || 0,
            // Drinks run on every attempt, and buy the success bonus the terms already carry
            teaCostPerAttempt: (result.totalTeaCostPerHour || 0) / result.actionsPerHour,
            bulkMultiplier: result.requirementCosts?.[0]?.count || 1,
            // The catalyst these terms used (null: none), so a caller can say which one the live setup is
            catalystHrid: result.winningCatalystHrid ?? null,
            // A drink in the setup has no price, so teaCostPerAttempt leaves it out (a partial spend)
            spendIncomplete: result.hasMissingPrices === true,
        };
    }

    /**
     * Calculate the economics of returning refined equipment to its base item while preserving
     * enhancement level. Unrefine succeeds at a fixed 100%; Alchemy Success cannot improve it,
     * although a selected tea still carries its real hourly cost.
     * @param {string} itemHrid
     * @param {number} enhancementLevel
     * @param {boolean} useLiveSetup
     * @param {number|null} teaBonusOverride
     * @param {{equipment?: Map, drinks?: Array, skills?: Array}|null} actionContext
     * @param {{honorExcludeSellTax?: boolean}} [options] - As for {@link calculateCoinifyProfit}
     * @returns {Object|null}
     */
    calculateUnrefineProfit(
        itemHrid,
        enhancementLevel = 0,
        useLiveSetup = false,
        teaBonusOverride = null,
        actionContext = null,
        options = {}
    ) {
        try {
            const excludeSellTax = sellTaxExcluded(options);
            const gameData = dataManager.getInitClientData();
            const itemDetails = dataManager.getItemDetails(itemHrid);
            const unrefineDetail = itemDetails?.alchemyDetail?.unrefineDetail;
            const actionDetails = gameData?.actionDetailMap?.['/actions/alchemy/unrefine'];
            if (!itemDetails || !unrefineDetail?.baseItemHrid || !actionDetails) return null;

            // A caller-supplied actionContext is used exactly as given. With none,
            // resolveActionContext is called ONCE and that same equipment/drinks pair
            // feeds every term below, matching the other three alchemy actions.
            const resolvedContext = actionContext ?? resolveActionContext('/action_types/alchemy');
            const equipment = resolvedContext.equipment ?? dataManager.getEquipment();
            const drinkSlots = resolvedContext.drinks ?? dataManager.getActionDrinkSlots('/action_types/alchemy');
            const skills = actionContext?.skills ?? dataManager.getSkills();
            const actionStats = calculateActionStats(actionDetails, {
                skills,
                equipment,
                actionContext: resolvedContext,
                itemDetailMap: gameData.itemDetailMap,
                includeCommunityBuff: true,
                includeBreakdown: true,
                levelRequirementOverride: itemDetails.itemLevel || 0,
            });
            if (!actionStats) return null;

            const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
            let { actionTime, actionSpeedBreakdown } = buildActionSpeedStats(actionDetails, {
                equipment,
                itemDetailMap: gameData.itemDetailMap,
                drinkSlots,
                drinkConcentration,
                actionTime: actionStats.actionTime,
            });

            // An untradable cape has no market on either side: it is valued at the cape setting plus
            // its refinement and enhancement, and the output (never sold) is not taxed
            const inputQuote = this._resolveUnrefineSide(itemHrid, enhancementLevel, 'buy');
            const outputQuote = this._resolveUnrefineSide(unrefineDetail.baseItemHrid, enhancementLevel, 'sell');
            const pricePerItem = inputQuote.price;
            const baseOutputPrice = outputQuote.price;
            if (pricePerItem === null || baseOutputPrice === null) return null;
            const assumedCapes = [inputQuote.assumedCape, outputQuote.assumedCape].filter(Boolean);

            const bulkMultiplier = itemDetails.alchemyDetail?.bulkMultiplier || 1;
            const inputPrice = pricePerItem * bulkMultiplier;

            const baseOutputAfterTax = outputQuote.assumedCape
                ? baseOutputPrice
                : afterSellTax(baseOutputPrice, excludeSellTax);
            let outputValue = baseOutputAfterTax;
            const unpricedOutputs = [];
            const estimatedOutputs =
                outputQuote.assumedCape ||
                isPriceEstimated(unrefineDetail.baseItemHrid, {
                    context: 'profit',
                    side: 'sell',
                    enhancementLevel,
                })
                    ? [unrefineDetail.baseItemHrid]
                    : [];
            const dropDetails = [
                {
                    itemHrid: unrefineDetail.baseItemHrid,
                    count: 1,
                    price: baseOutputPrice,
                    afterTax: baseOutputAfterTax,
                    enhancementLevel,
                    expectedValue: baseOutputAfterTax,
                    isEssence: false,
                },
            ];
            const shard = unrefineDetail.shardReturn;
            if (shard?.itemHrid && shard.count > 0) {
                const price = getItemPrice(shard.itemHrid, { context: 'profit', side: 'sell' });
                if (price !== null) {
                    if (isPriceEstimated(shard.itemHrid, { context: 'profit', side: 'sell' })) {
                        estimatedOutputs.push(shard.itemHrid);
                    }
                    const afterTax = afterSellTax(price, excludeSellTax);
                    outputValue += afterTax * shard.count;
                    dropDetails.push({
                        itemHrid: shard.itemHrid,
                        count: shard.count,
                        price,
                        afterTax,
                        expectedValue: afterTax * shard.count,
                        isEssence: false,
                    });
                } else {
                    unpricedOutputs.push(shard.itemHrid);
                }
            }

            let efficiencyDecimal = actionStats.totalEfficiency / 100;
            let efficiencyBreakdown = actionStats.efficiencyBreakdown;
            let actionsPerHour = calculateActionsPerHour(actionTime) * (1 + efficiencyDecimal);
            const coinCost = getAlchemyCoinCost(itemDetails, 'unrefine');
            const netProfitPerAttempt = outputValue - inputPrice - coinCost;
            let alchemyBonus = calculateAlchemyBonusDrops(
                itemDetails.itemLevel || 0,
                actionsPerHour,
                equipment,
                gameData.itemDetailMap,
                { excludeSellTax }
            );
            const noTeaEconomics =
                !useLiveSetup && !actionContext?.fixedTeaSelection && drinkSlots?.some((drink) => drink?.itemHrid)
                    ? calculateNoTeaEconomics(actionDetails, {
                          equipment,
                          skills,
                          itemDetailMap: gameData.itemDetailMap,
                          itemLevel: itemDetails.itemLevel || 0,
                          excludeSellTax,
                      })
                    : null;
            const teaCosts = calculateTeaCostsPerHour({
                drinkSlots,
                drinkConcentration,
                itemDetailMap: gameData.itemDetailMap,
                getItemPrice: (hrid) => getItemPrice(hrid, { context: 'profit', side: 'buy' }),
            });
            const teaProfit =
                netProfitPerAttempt * actionsPerHour + alchemyBonus.totalBonusRevenue - teaCosts.totalCostPerHour;
            const noTeaProfit = noTeaEconomics
                ? netProfitPerAttempt * noTeaEconomics.actionsPerHour + noTeaEconomics.alchemyBonusRevenue
                : -Infinity;
            // An unpriced tea would be charged at 0, so it may only stand when it is not optional
            const usesTea =
                teaCosts.costs.length > 0 &&
                (!noTeaEconomics || (!teaCosts.hasMissingPrices && teaProfit >= noTeaProfit));
            if (!usesTea && noTeaEconomics) {
                actionTime = noTeaEconomics.actionTime;
                actionSpeedBreakdown = noTeaEconomics.actionSpeedBreakdown;
                efficiencyDecimal = noTeaEconomics.efficiencyDecimal;
                efficiencyBreakdown = noTeaEconomics.efficiencyBreakdown;
                actionsPerHour = noTeaEconomics.actionsPerHour;
                alchemyBonus = noTeaEconomics.alchemyBonus;
            }
            const teaCostPerHour = usesTea ? teaCosts.totalCostPerHour : 0;
            const profitPerHour =
                netProfitPerAttempt * actionsPerHour + alchemyBonus.totalBonusRevenue - teaCostPerHour;
            const revenuePerHour = outputValue * actionsPerHour + alchemyBonus.totalBonusRevenue;
            const requirementCosts = [
                {
                    itemHrid,
                    count: bulkMultiplier,
                    price: pricePerItem,
                    costPerAction: inputPrice,
                    costPerHour: inputPrice * actionsPerHour,
                    enhancementLevel,
                },
            ];
            if (coinCost > 0) {
                requirementCosts.push({
                    itemHrid: '/items/coin',
                    count: coinCost,
                    price: 1,
                    costPerAction: coinCost,
                    costPerHour: coinCost * actionsPerHour,
                    enhancementLevel: 0,
                });
            }
            const dropRevenues = dropDetails.map((drop) => ({
                itemHrid: drop.itemHrid,
                count: drop.count,
                dropRate: 1,
                effectiveDropRate: 1,
                price: drop.price,
                isEssence: false,
                isRare: false,
                revenuePerAttempt: drop.expectedValue,
                revenuePerHour: drop.expectedValue * actionsPerHour,
                dropsPerHour: drop.count * actionsPerHour,
                enhancementLevel: drop.enhancementLevel || 0,
            }));
            dropRevenues.push(...alchemyBonus.bonusDrops);
            const consumableCosts = (usesTea ? teaCosts.costs : []).map((cost) => ({
                itemHrid: cost.itemHrid,
                price: cost.pricePerDrink,
                drinksPerHour: cost.drinksPerHour,
                costPerHour: cost.totalCost,
                // Counted at 0 above for want of a price, not free
                missingPrice: cost.missingPrice === true,
            }));
            const successRateBreakdown = this.calculateSuccessRateBreakdown(1, 0, teaBonusOverride || 0, 0);

            return {
                actionType: 'unrefine',
                /** True when the personal-use switch left the sell tax out of every sold output */
                excludeSellTax,
                itemHrid,
                enhancementLevel,
                unpricedOutputs: [...unpricedOutputs, ...alchemyBonus.unpricedDrops],
                estimatedOutputs: [...estimatedOutputs, ...alchemyBonus.estimatedDrops],
                /** Untradable capes valued at an assumption (the cape setting), not a quote */
                assumedCapes,
                profitPerHour,
                profitPerDay: calculateProfitPerDay(profitPerHour),
                revenuePerHour,
                actionsPerHour,
                actionTime,
                materialCost: inputPrice,
                catalystPrice: 0,
                costPerAttempt: inputPrice + coinCost,
                incomePerAttempt: outputValue,
                netProfitPerAttempt,
                profitPerAction: profitPerHour / actionsPerHour,
                materialCostPerHour: (inputPrice + coinCost) * actionsPerHour,
                catalystCostPerHour: 0,
                totalTeaCostPerHour: teaCostPerHour,
                dropDetails,
                requirementCosts,
                dropRevenues,
                catalystCost: {
                    itemHrid: null,
                    price: 0,
                    costPerSuccess: 0,
                    costPerAttempt: 0,
                    costPerHour: 0,
                },
                consumableCosts,
                successRate: 1,
                successRateBreakdown,
                efficiency: efficiencyDecimal,
                efficiencyBreakdown,
                actionSpeedBreakdown,
                rareFindBreakdown: alchemyBonus.rareFindBreakdown,
                essenceFindBreakdown: alchemyBonus.essenceFindBreakdown,
                winningCatalystHrid: null,
                winningTeaUsed: usesTea,
                hasMissingPrices: usesTea && teaCosts.hasMissingPrices,
                pricingMode: config.getSettingValue('profitCalc_pricingMode', 'hybrid'),
            };
        } catch (error) {
            console.error('[AlchemyProfitCalculator] Failed to calculate unrefine profit:', error);
            return null;
        }
    }

    /**
     * Every catalyst/tea candidate the tooltip search weighs for one action, each as the
     * full result that candidate gives — so a caller with a different objective than the
     * taxed profit per hour (the self-use lines) can pick its own best. The candidates are
     * exactly _bestCatalystCombo's: no / type-specific / prime catalyst × live drinks / no
     * drinks, less any it leaves out (an unpriced catalyst, unpriced drinks). The default
     * search and every other caller are untouched.
     * @param {'decompose'|'transmute'|'coinify'} actionType
     * @param {string} itemHrid - The item; a base one (level 0) unless `decompose` says otherwise
     * @param {Function|null} [inputBuyOverride] - Priced as for the single-action calculators, for this call only
     * @param {{enhancementLevel?: number, inputCost?: number, actionContext?: Object|null}} [decompose] - Decompose
     *   only: the level put in, what one costs the caller, and the setup when it is already resolved
     * @returns {Array<Object>} One result per available candidate; empty when the action does not apply
     */
    calculateCandidateResults(actionType, itemHrid, inputBuyOverride = null, decompose = {}) {
        let run = null;
        if (actionType === 'decompose')
            run = () =>
                this.calculateDecomposeProfit(
                    itemHrid,
                    decompose.enhancementLevel ?? 0,
                    false,
                    null,
                    decompose.actionContext ?? null,
                    null,
                    inputBuyOverride,
                    { inputCost: decompose.inputCost }
                );
        else if (actionType === 'transmute')
            run = () => this.calculateTransmuteProfit(itemHrid, false, null, null, null, 0, inputBuyOverride);
        else if (actionType === 'coinify')
            run = () => this.calculateCoinifyProfit(itemHrid, 0, false, null, null, null, inputBuyOverride);
        if (!run) return [];

        const results = [];
        for (const catalystHrid of [null, CATALYST_HRIDS[actionType], CATALYST_HRIDS.prime]) {
            for (const usesTea of [true, false]) {
                this._comboFilter = (combo) => combo.catalystHrid === catalystHrid && combo.usesTea === usesTea;
                try {
                    const result = run();
                    if (result) results.push(result);
                } finally {
                    this._comboFilter = null;
                }
            }
        }
        return results;
    }

    /**
     * Calculate all applicable profits for an item
     * @param {string} itemHrid - Item HRID
     * @param {number} enhancementLevel - Enhancement level (default 0)
     * @param {{honorExcludeSellTax?: boolean}} [options] - As for {@link calculateCoinifyProfit}
     * @returns {Object} Object with all applicable profit calculations
     */
    calculateAllProfits(itemHrid, enhancementLevel = 0, options = {}) {
        const results = {};

        // Try coinify
        const coinifyProfit = this.calculateCoinifyProfit(
            itemHrid,
            enhancementLevel,
            false,
            null,
            null,
            null,
            null,
            options
        );
        if (coinifyProfit) {
            results.coinify = coinifyProfit;
        }

        // Try decompose
        const decomposeProfit = this.calculateDecomposeProfit(
            itemHrid,
            enhancementLevel,
            false,
            null,
            null,
            null,
            null,
            options
        );
        if (decomposeProfit) {
            results.decompose = decomposeProfit;
        }

        // Try transmute. A +N input is valued at its own level, as the Alchemy panel does; one whose drop table
        // can return the item itself comes back null there (the returned level is not known)
        const transmuteProfit = this.calculateTransmuteProfit(
            itemHrid,
            false,
            null,
            null,
            null,
            enhancementLevel,
            null,
            options
        );
        if (transmuteProfit) {
            results.transmute = transmuteProfit;
        }

        const unrefineProfit = this.calculateUnrefineProfit(itemHrid, enhancementLevel, false, null, null, options);
        if (unrefineProfit) {
            results.unrefine = unrefineProfit;
        }

        return results;
    }
}

const alchemyProfitCalculator = new AlchemyProfitCalculator();

export default alchemyProfitCalculator;
