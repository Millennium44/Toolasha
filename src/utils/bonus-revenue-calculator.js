/**
 * Bonus Revenue Calculator Utility
 * Calculates revenue from essence and rare find drops
 * Shared by both gathering and production profit calculators
 */

import { expectedValueCalculator } from './bundle-bridge.js';
import dataManager from '../core/data-manager.js';
import { parseEssenceFindBonus, parseRareFindBonus, parseRareFindBreakdown } from './equipment-parser.js';
import { calculateHouseRareFind } from './house-efficiency.js';
import { getItemPrice } from './market-data.js';

/**
 * Rare Find (%) one action type gets: equipment, house rooms, achievements, personal and guild buffs.
 * The single source for every reader of a rare drop's real odds (x (1 + total / 100)).
 * @param {string} actionType - e.g. '/action_types/milking'
 * @param {Map} characterEquipment - Equipment map
 * @param {Object} itemDetailMap - Item details map
 * @returns {{equipment: number, house: number, achievement: number, personal: number, guild: number, total: number}}
 */
export function getRareFindParts(actionType, characterEquipment, itemDetailMap) {
    const equipment = parseRareFindBonus(characterEquipment, actionType, itemDetailMap);
    const house = calculateHouseRareFind();
    const achievement = dataManager.getAchievementBuffFlatBoost(actionType, '/buff_types/rare_find') * 100;
    const personal = dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/rare_find') * 100;
    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionType] || [];
    const guild =
        guildBuffs.reduce(
            (sum, b) => (b.typeHrid === '/buff_types/rare_find' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum),
            0
        ) * 100;
    return {
        equipment,
        house,
        achievement,
        personal,
        guild,
        total: equipment + house + achievement + personal + guild,
    };
}

/**
 * Essence Find (%) one action type gets: equipment and guild buffs, the sources the game grants it from.
 * @param {string} actionType - e.g. '/action_types/milking'
 * @param {Map} characterEquipment - Equipment map
 * @param {Object} itemDetailMap - Item details map
 * @returns {number} An essence drop's real odds are its rate x (1 + this / 100)
 */
export function getEssenceFindBonus(actionType, characterEquipment, itemDetailMap) {
    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionType] || [];
    const guild =
        guildBuffs.reduce(
            (sum, b) =>
                b.typeHrid === '/buff_types/essence_find' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum,
            0
        ) * 100;
    return parseEssenceFindBonus(characterEquipment, itemDetailMap, actionType) + guild;
}

/**
 * Value an openable container drop and say whether the figure leaves some contents out.
 * @param {string} itemHrid - Container item HRID
 * @param {boolean} grossContainers - Value with untaxed contents (personal-use mode)
 * @returns {{price: number, partial: boolean}} Expected value (0 when unavailable) and whether any
 *   contained drop had no price
 */
function priceOpenable(itemHrid, grossContainers) {
    const calculator = expectedValueCalculator();
    if (grossContainers) {
        const price = calculator?.calculateGrossContainerValue(itemHrid) || 0;
        // The gross pass records no missing count, so work it fresh for the partial flag
        const result = calculator?.calculateContainerValue?.(itemHrid, null, {
            path: new Set([itemHrid]),
            truncated: false,
            gross: true,
        });
        return { price, partial: Boolean(result?.isPartial) };
    }
    const price = calculator?.getCachedValue(itemHrid) || calculator?.calculateSingleContainer(itemHrid) || 0;
    return { price, partial: (calculator?.containerMissingCounts?.get(itemHrid) || 0) > 0 };
}

/**
 * Calculate bonus revenue from essence and rare find drops
 * Display totals include raw market prices and already-net container EV. Each
 * container drop carries `taxExempt`; `taxExemptBonusRevenue` sums that portion
 * at base actions/hour so callers can omit it from any further market tax.
 * @param {Object} actionDetails - Action details from game data
 * @param {number} actionsPerHour - Base actions per hour (efficiency not applied)
 * @param {Map} characterEquipment - Equipment map
 * @param {Object} itemDetailMap - Item details map
 * @param {Object} [options] - Options
 * @param {boolean} [options.grossContainers=false] - Value openable containers with untaxed contents
 *   (personal-use mode: nothing is sold, so no tax is owed on anything inside)
 * @returns {Object} Bonus revenue data with essence and rare find drops
 */
export function calculateBonusRevenue(
    actionDetails,
    actionsPerHour,
    characterEquipment,
    itemDetailMap,
    { grossContainers = false } = {}
) {
    const totalEssenceFindBonus = getEssenceFindBonus(actionDetails.type, characterEquipment, itemDetailMap);

    const rareParts = getRareFindParts(actionDetails.type, characterEquipment, itemDetailMap);
    const {
        equipment: equipmentRareFindBonus,
        house: houseRareFindBonus,
        achievement: achievementRareFindBonus,
        personal: personalRareFindBonus,
        guild: guildRareFindBonus,
    } = rareParts;
    const rareFindBonus = rareParts.total;
    const equipmentRareFindItems = parseRareFindBreakdown(characterEquipment, actionDetails.type, itemDetailMap);
    const rareFindBreakdown = {
        equipment: equipmentRareFindBonus,
        equipmentItems: equipmentRareFindItems,
        house: houseRareFindBonus,
        achievement: achievementRareFindBonus,
        personal: personalRareFindBonus,
        guild: guildRareFindBonus,
    };

    const bonusDrops = [];
    let totalBonusRevenue = 0;
    // Container EV is already net of its contents' tax, while market prices
    // are gross. Keep display revenue intact and identify the net portion.
    let taxExemptBonusRevenue = 0;
    let hasMissingPrices = false;

    // Process essence drops
    if (actionDetails.essenceDropTable && actionDetails.essenceDropTable.length > 0) {
        for (const drop of actionDetails.essenceDropTable) {
            const itemDetails = itemDetailMap[drop.itemHrid];
            if (!itemDetails) continue;

            // Calculate average drop count
            const avgCount = (drop.minCount + drop.maxCount) / 2;

            // Apply Essence Find multiplier to drop rate
            const finalDropRate = drop.dropRate * (1 + totalEssenceFindBonus / 100);

            // Expected drops per hour
            const dropsPerHour = actionsPerHour * finalDropRate * avgCount;

            // Get price: Check if openable container (use EV), otherwise market price
            let itemPrice = 0;
            let isMissingPrice = false;
            let isPartialPrice = false;
            if (itemDetails.isOpenable) {
                // Use expected value for openable containers (with on-demand fallback)
                const container = priceOpenable(drop.itemHrid, grossContainers);
                itemPrice = container.price;
                isPartialPrice = container.partial;
                if (itemPrice === 0) {
                    console.warn(`[BonusRevenue] EV lookup returned 0 for openable container: ${drop.itemHrid}`);
                    isMissingPrice = true;
                }
            } else {
                // Use market price for regular items, resolved the same way the other
                // outputs are: the user's profit pricing mode, sell side.
                const price = getItemPrice(drop.itemHrid, { context: 'profit', side: 'sell' });
                itemPrice = price ?? 0;
                isMissingPrice = price === null;
            }

            // Revenue per hour from this drop
            const revenuePerHour = dropsPerHour * itemPrice;
            const dropsPerAction = actionsPerHour > 0 ? dropsPerHour / actionsPerHour : 0;
            const revenuePerAction = actionsPerHour > 0 ? revenuePerHour / actionsPerHour : 0;

            bonusDrops.push({
                itemHrid: drop.itemHrid,
                itemName: itemDetails.name,
                dropRate: finalDropRate,
                dropsPerHour,
                dropsPerAction,
                priceEach: itemPrice,
                revenuePerHour,
                revenuePerAction,
                type: 'essence',
                missingPrice: isMissingPrice,
                partialPrice: isPartialPrice,
                taxExempt: Boolean(itemDetails.isOpenable),
            });

            totalBonusRevenue += revenuePerHour;
            if (itemDetails.isOpenable) taxExemptBonusRevenue += revenuePerHour;
            // A crate valued from only some of its contents keeps a positive EV, so it is flagged the
            // way an unpriced drop is: callers read hasMissingPrices for their partial marker
            if (isMissingPrice || (isPartialPrice && dropsPerHour > 0)) {
                hasMissingPrices = true;
            }
        }
    }

    // Process rare find drops
    if (actionDetails.rareDropTable && actionDetails.rareDropTable.length > 0) {
        for (const drop of actionDetails.rareDropTable) {
            const itemDetails = itemDetailMap[drop.itemHrid];
            if (!itemDetails) continue;

            // Calculate average drop count
            const avgCount = (drop.minCount + drop.maxCount) / 2;

            // Apply Rare Find multiplier to drop rate
            const finalDropRate = drop.dropRate * (1 + rareFindBonus / 100);

            // Expected drops per hour
            const dropsPerHour = actionsPerHour * finalDropRate * avgCount;

            // Get price: Check if openable container (use EV), otherwise market price
            let itemPrice = 0;
            let isMissingPrice = false;
            let isPartialPrice = false;
            if (itemDetails.isOpenable) {
                // Use expected value for openable containers (with on-demand fallback)
                const container = priceOpenable(drop.itemHrid, grossContainers);
                itemPrice = container.price;
                isPartialPrice = container.partial;
                if (itemPrice === 0) {
                    console.warn(`[BonusRevenue] EV lookup returned 0 for openable container: ${drop.itemHrid}`);
                    isMissingPrice = true;
                }
            } else {
                // Use market price for regular items, resolved the same way the other
                // outputs are: the user's profit pricing mode, sell side.
                const price = getItemPrice(drop.itemHrid, { context: 'profit', side: 'sell' });
                itemPrice = price ?? 0;
                isMissingPrice = price === null;
            }

            // Revenue per hour from this drop
            const revenuePerHour = dropsPerHour * itemPrice;
            const dropsPerAction = actionsPerHour > 0 ? dropsPerHour / actionsPerHour : 0;
            const revenuePerAction = actionsPerHour > 0 ? revenuePerHour / actionsPerHour : 0;

            bonusDrops.push({
                itemHrid: drop.itemHrid,
                itemName: itemDetails.name,
                dropRate: finalDropRate,
                dropsPerHour,
                dropsPerAction,
                priceEach: itemPrice,
                revenuePerHour,
                revenuePerAction,
                type: 'rare_find',
                missingPrice: isMissingPrice,
                partialPrice: isPartialPrice,
                taxExempt: Boolean(itemDetails.isOpenable),
            });

            totalBonusRevenue += revenuePerHour;
            if (itemDetails.isOpenable) taxExemptBonusRevenue += revenuePerHour;
            // A crate valued from only some of its contents keeps a positive EV, so it is flagged the
            // way an unpriced drop is: callers read hasMissingPrices for their partial marker
            if (isMissingPrice || (isPartialPrice && dropsPerHour > 0)) {
                hasMissingPrices = true;
            }
        }
    }

    return {
        essenceFindBonus: totalEssenceFindBonus, // Essence Find % from equipment + guild
        rareFindBonus, // Rare Find % from equipment + house rooms + achievements (combined)
        rareFindBreakdown,
        bonusDrops, // Array of all bonus drops with details
        totalBonusRevenue, // Total revenue/hour from all bonus drops
        taxExemptBonusRevenue, // Already-net container revenue/hour, before efficiency
        hasMissingPrices,
    };
}
