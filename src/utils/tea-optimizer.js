/**
 * Tea Optimizer Utility
 * Calculates optimal tea combinations for XP or Gold optimization
 */

import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import {
    calculateEfficiencyBreakdown,
    calculateEfficiencyMultiplier,
    canStartAction,
    getActionEfficiencyContext,
} from './efficiency.js';
import { resolveActionContext } from './action-context.js';
import { calculateExperienceMultiplier } from './experience-parser.js';
import { experienceMultiplier } from './action-experience.js';
import { houseBuffTotalsForLevels } from './house-efficiency.js';
import { getDrinkConcentration } from './tea-parser.js';
import {
    parseEquipmentSpeedBonuses,
    parseEquipmentEfficiencyBonuses,
    parseGatheringQuantityBonus,
    parseEquipmentTalismanBuff,
} from './equipment-parser.js';
import {
    calculateActionsPerHour,
    calculateEffectiveActionsPerHour,
    calculateDrinksPerHour,
    calculateSaleTax,
    resolveItemPrice,
} from './profit-helpers.js';
import { capProfitRateCached, sellsFromProfitData } from './liquidity-cap.js';
import { buysFromProfitData, catalystBound, otherCatalysts } from './alchemy-buys.js';
import { getItemPrice, getItemPriceInfo, getPricingMode } from './market-data.js';
import { getProductionCostDetailed } from './enhancement-pricing.js';
import { findProducingAction } from './production-index.js';
import { MIN_ACTION_TIME_SECONDS } from './profit-constants.js';
import { getShopCoinCost } from './game-lookups.js';
import { calculateBonusRevenue } from './bonus-revenue-calculator.js';
import { alchemyProfitCalculator, expectedValueCalculator } from './bundle-bridge.js';
import { runningAction } from './combat-actions.js';
import { expectedProcessedItems } from './gathering-processing.js';
import { getCommunityGatheringQuantity, getCommunityProductionEfficiency } from './community-buffs.js';
import {
    PROSPERITY_ACTION_TYPES,
    SKILLING_SPECIAL_STATS,
    drinkEffectConcentration,
    drinkOutcomes,
    talismanStat,
} from './talisman-bonuses.js';

/**
 * Skill name to action type mapping.
 *
 * Exported because callers that reason about *which* skill a buff or a house
 * room serves need the same map, and a second copy of it is a second thing to
 * forget when the game adds a skill.
 */
export const SKILL_TO_ACTION_TYPE = {
    milking: '/action_types/milking',
    foraging: '/action_types/foraging',
    woodcutting: '/action_types/woodcutting',
    cheesesmithing: '/action_types/cheesesmithing',
    crafting: '/action_types/crafting',
    tailoring: '/action_types/tailoring',
    cooking: '/action_types/cooking',
    brewing: '/action_types/brewing',
    alchemy: '/action_types/alchemy',
};

const GATHERING_SKILLS = ['milking', 'foraging', 'woodcutting'];
const PRODUCTION_SKILLS = ['cheesesmithing', 'crafting', 'tailoring', 'cooking', 'brewing', 'alchemy'];

/** Match the game's item-side requirements for each Alchemy operation. */
export function isAlchemyContextApplicable(context, itemDetailMap) {
    const detail = itemDetailMap?.[context?.itemHrid]?.alchemyDetail;
    if (!detail) return false;
    switch (context.actionType) {
        case 'coinify':
            return detail.isCoinifiable === true;
        case 'decompose':
            return Array.isArray(detail.decomposeItems);
        case 'transmute':
            return Array.isArray(detail.transmuteDropTable);
        case 'unrefine':
            return Boolean(detail.unrefineDetail?.baseItemHrid);
        default:
            return false;
    }
}

/**
 * Get all relevant teas for a skill and optimization goal
 * Returns teas grouped by exclusivity (skill teas are mutually exclusive)
 * @param {string} skillName - Skill name (e.g., 'milking')
 * @param {string} goal - 'xp' or 'gold'
 * @returns {Object} { skillTeas: [], generalTeas: [] }
 */
export function getRelevantTeas(skillName, goal) {
    const skill = skillName.toLowerCase();
    const isGathering = GATHERING_SKILLS.includes(skill);

    // Skill-specific teas (mutually exclusive - can only equip ONE)
    const skillTeas = [`/items/${skill}_tea`, `/items/super_${skill}_tea`, `/items/ultra_${skill}_tea`];

    // General teas (can equip any combination)
    const generalTeas = new Set();

    // Universal efficiency tea
    generalTeas.add('/items/efficiency_tea');

    // Artisan tea is production-only (confirmed by the maintainer 2026-08-29):
    // the game does not let it buff gathering actions, so offering it there
    // recommended a tea whose bonuses would never apply
    if (skill !== 'alchemy' && !isGathering) {
        generalTeas.add('/items/artisan_tea');
    }

    // Catalytic tea - alchemy success rate boost
    if (skill === 'alchemy') {
        generalTeas.add('/items/catalytic_tea');
    }

    // Wisdom tea - always shown so users can evaluate the XP/gold trade-off in any mode
    generalTeas.add('/items/wisdom_tea');

    if (goal === 'xp') {
        if (skill === 'cooking' || skill === 'brewing') {
            // Gourmet tea shown on XP tab too — users may want to run it alongside XP teas
            generalTeas.add('/items/gourmet_tea');
        }
    } else if (goal === 'gold') {
        if (isGathering) {
            // Gathering-specific gold teas
            generalTeas.add('/items/gathering_tea');
            generalTeas.add('/items/processing_tea');
        } else if (skill === 'cooking' || skill === 'brewing') {
            // Gourmet tea only applies to cooking and brewing
            generalTeas.add('/items/gourmet_tea');
        }
    }

    // Filter to only teas that exist in game data
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) {
        return { skillTeas: [], generalTeas: [] };
    }

    return {
        skillTeas: skillTeas.filter((hrid) => gameData.itemDetailMap[hrid]),
        generalTeas: Array.from(generalTeas).filter((hrid) => gameData.itemDetailMap[hrid]),
    };
}

/**
 * Generate all valid tea combinations respecting exclusivity rules
 * - Can only use ONE skill-specific tea (mutually exclusive)
 * - Can use any combination of general teas
 * - Tea count cannot exceed the available drink slots (up to 3)
 * @param {Object} teaGroups - { skillTeas: [], generalTeas: [] }
 * @param {Object|null} constraints - Optional pinned and banned teas
 * @param {number} maxDrinkSlots - Available slots for this equipment setup
 * @param {boolean} [includeEmpty=false] - Also offer the no-tea setup (only when nothing is pinned)
 * @returns {Array<Array<string>>} Array of valid tea combinations
 */
function generateCombinations(teaGroups, constraints = null, maxDrinkSlots = 3, includeEmpty = false) {
    const { skillTeas, generalTeas } = teaGroups;
    const combinations = [];

    // Helper to add combination if valid
    const addCombo = (combo) => {
        if (combo.length > 0 && combo.length <= maxDrinkSlots) {
            if (constraints) {
                if ([...constraints.pinned].some((t) => !combo.includes(t))) return;
                if (combo.some((t) => constraints.banned.has(t))) return;
            }
            combinations.push(combo);
        }
    };

    // No tea at all is a legal setup; any pin rules it out, a ban cannot
    if (includeEmpty && !(constraints && constraints.pinned.size > 0)) combinations.push([]);

    // Option 1: No skill tea, only general teas (1-3 general teas)
    for (let i = 0; i < generalTeas.length; i++) {
        addCombo([generalTeas[i]]);
        for (let j = i + 1; j < generalTeas.length; j++) {
            addCombo([generalTeas[i], generalTeas[j]]);
            for (let k = j + 1; k < generalTeas.length; k++) {
                addCombo([generalTeas[i], generalTeas[j], generalTeas[k]]);
            }
        }
    }

    // Option 2: One skill tea + general teas (1 skill + 0-2 general)
    for (const skillTea of skillTeas) {
        // Just skill tea alone
        addCombo([skillTea]);

        // Skill tea + 1 general tea
        for (let i = 0; i < generalTeas.length; i++) {
            addCombo([skillTea, generalTeas[i]]);

            // Skill tea + 2 general teas
            for (let j = i + 1; j < generalTeas.length; j++) {
                addCombo([skillTea, generalTeas[i], generalTeas[j]]);
            }
        }
    }

    return combinations;
}

/**
 * Get the drink-slot capacity for the equipment setup being scored.
 * The game grants one drink slot by default and adds the equipped pouch's
 * combatStats.drinkSlots. Enhancing a pouch does not change that slot count.
 * @param {Map<string, Object>} equipment - Current or planned equipment keyed by item location HRID
 * @param {Object} itemDetailMap - Item details from init_client_data
 * @returns {number} Available drink slots, clamped to the game's 1–3 range
 */
export function getDrinkSlotCount(equipment, itemDetailMap) {
    const pouchHrid = equipment?.get?.('/item_locations/pouch')?.itemHrid;
    const rawBonus = itemDetailMap?.[pouchHrid]?.equipmentDetail?.combatStats?.drinkSlots;
    const slotBonus = Number.isFinite(rawBonus) ? rawBonus : 0;
    return Math.min(3, Math.max(1, 1 + slotBonus));
}

/**
 * Parse tea buffs from a tea combination
 * @param {Array<string>} teaHrids - Array of tea item HRIDs
 * @param {Object} itemDetailMap - Item details from game data
 * @param {number} drinkConcentration - Drink concentration as decimal
 * @param {Map|null} [equipment] - Gear the setup wears; its slotted talismans add Gourmet and Processing
 * @param {string|null} [actionType] - The skill's action type; with it, Invigoration adds `doubled` buffs and `invigoration`
 * @returns {Object} Aggregated buff values
 */
function parseTeaBuffs(teaHrids, itemDetailMap, drinkConcentration, equipment = null, actionType = null) {
    const buffs = parseTeaBuffsAt(teaHrids, itemDetailMap, drinkConcentration, equipment);
    // Invigoration (talisman Special, cooking and brewing): with chance p the drinks' effects are twice what they are.
    // That is a second outcome, scored whole beside this one (see mixScores), never an average of the two
    const outcomes = actionType ? drinkOutcomes(equipment, actionType) : [];
    if (outcomes.length > 1) {
        buffs.invigoration = outcomes[1].weight;
        buffs.doubled = parseTeaBuffsAt(
            teaHrids,
            itemDetailMap,
            drinkEffectConcentration(equipment, actionType, drinkConcentration, 'doubled'),
            equipment
        );
    }
    return buffs;
}

/**
 * Score one figure across the Invigoration outcomes: the buffs as they are, weighted 1 - p, and the doubled buffs,
 * weighted p. Without Invigoration it is the plain call. Efficiency clamps at 0 and XP and profit multiply it by
 * Wisdom and Gourmet from the same drinks, so each outcome is worked out whole rather than averaging the buffs.
 * @param {Object} buffs - From {@link parseTeaBuffs}
 * @param {function(Object): number} score - The figure for one outcome's buffs
 * @returns {number}
 */
function mixScores(buffs, score) {
    if (!buffs.doubled) return score(buffs);
    return (1 - buffs.invigoration) * score(buffs) + buffs.invigoration * score(buffs.doubled);
}

/** Level gate for one outcome's buffs: the doubled outcome can raise the requirement past the player's level */
function outcomeCanStart(action, playerLevel, normalizedSkill) {
    return (outcomeBuffs) =>
        canStartAction({
            requiredLevel: action.levelRequirement?.level || 1,
            skillLevel: playerLevel,
            teaSkillLevelBonus: outcomeBuffs.skillLevels[normalizedSkill] || 0,
            actionLevelBonus: outcomeBuffs.actionLevel,
        });
}

/** One outcome's tea buffs at a Drink Concentration */
function parseTeaBuffsAt(teaHrids, itemDetailMap, drinkConcentration, equipment) {
    const buffs = {
        efficiency: 0,
        wisdom: 0,
        gathering: 0,
        processing: 0,
        artisan: 0,
        gourmet: 0,
        actionLevel: 0,
        alchemySuccess: 0,
        actionSpeed: 0, // decimal (0.06 for +6%), as parseTeaSpeedDetails reads it for the gold side
        skillLevels: {}, // skill name → level bonus
    };

    for (const teaHrid of teaHrids) {
        const itemDetails = itemDetailMap[teaHrid];
        if (!itemDetails?.consumableDetail?.buffs) continue;

        for (const buff of itemDetails.consumableDetail.buffs) {
            const baseValue = buff.flatBoost || 0;
            const scaledValue = baseValue * (1 + drinkConcentration);

            switch (buff.typeHrid) {
                case '/buff_types/efficiency':
                    buffs.efficiency += scaledValue * 100; // Convert to percentage
                    break;
                case '/buff_types/wisdom':
                    buffs.wisdom += scaledValue * 100;
                    break;
                case '/buff_types/gathering':
                    buffs.gathering += scaledValue;
                    break;
                case '/buff_types/processing':
                    buffs.processing += scaledValue;
                    break;
                case '/buff_types/artisan':
                    buffs.artisan += scaledValue;
                    break;
                case '/buff_types/gourmet':
                    buffs.gourmet += scaledValue;
                    break;
                case '/buff_types/action_level':
                    buffs.actionLevel += scaledValue;
                    break;
                case '/buff_types/action_speed':
                    buffs.actionSpeed += scaledValue;
                    break;
                case '/buff_types/alchemy_success':
                    // alchemy_success uses ratioBoost, not flatBoost
                    buffs.alchemySuccess += (buff.ratioBoost || 0) * (1 + drinkConcentration);
                    break;
                default:
                    // Check for skill level buffs (e.g., /buff_types/milking_level)
                    if (buff.typeHrid.endsWith('_level')) {
                        const skillMatch = buff.typeHrid.match(/\/buff_types\/(\w+)_level/);
                        if (skillMatch) {
                            const skill = skillMatch[1];
                            buffs.skillLevels[skill] = (buffs.skillLevels[skill] || 0) + scaledValue;
                        }
                    }
            }
        }
    }

    // Slotted talismans give Gourmet and Processing like a tea does (not scaled by Drink Concentration)
    if (equipment) {
        buffs.processing += parseEquipmentTalismanBuff(equipment, '/buff_types/processing');
        buffs.gourmet += parseEquipmentTalismanBuff(equipment, '/buff_types/gourmet');
        // Abundance (talisman Special): a chance to triple the resources a gathering action gathers
        buffs.abundance = talismanStat(equipment, SKILLING_SPECIAL_STATS.abundance);
    }

    return buffs;
}

/** Potential skill-tea reach for the action picker and missing-price checks. */
function maxSkillTeaBonus(skillName, itemDetailMap, concentration) {
    return Math.max(
        0,
        ...['', 'super_', 'ultra_'].map(
            (prefix) =>
                parseTeaBuffs([`/items/${prefix}${skillName}_tea`], itemDetailMap, concentration).skillLevels[
                    skillName
                ] || 0
        )
    );
}

/**
 * XP/hour for an action with a specific tea combination, across the Invigoration outcomes. When the profit beside it
 * crafts the upgrade item, the hour holds those crafts too: their time, and the XP of those that train the scored
 * skill. The outcomes are weighted by the time each fills, as {@link calculateProductionGoldPerHour} weighs them.
 * @param {Object} actionDetails - Action details from game data
 * @param {Object} buffs - Parsed tea buffs, both outcomes
 * @param {number} playerLevel - Player's skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} context - Equipment, itemDetailMap; one object per search. `countsUpgradeCrafts` is set on it when
 *   an upgrade item is crafted
 * @param {function(Object): boolean} [canStart] - Whether one outcome's buffs let the action start
 * @returns {number} XP per hour
 */
function calculateXpPerHour(actionDetails, buffs, playerLevel, otherEfficiency, context, canStart = () => true) {
    const upgradeCraft = actionDetails.upgradeItemHrid
        ? upgradeCraftFigures(
              actionDetails,
              buffs,
              playerLevel,
              otherEfficiency,
              context,
              scoredArtisan(actionDetails.type, buffs)
          )
        : null;
    if (upgradeCraft) context.countsUpgradeCrafts = true;
    const score = (drinks) =>
        canStart(drinks)
            ? xpOutcome(actionDetails, drinks, playerLevel, otherEfficiency, context, upgradeCraft)
            : { xp: 0, span: 1 };
    const plain = score(buffs);
    if (!buffs.doubled) return plain.xp;
    const doubled = score(buffs.doubled);
    if (!upgradeCraft) return (1 - buffs.invigoration) * plain.xp + buffs.invigoration * doubled.xp;
    const plainShare = (1 - buffs.invigoration) * plain.span;
    const doubledShare = buffs.invigoration * doubled.span;
    return (plainShare * plain.xp + doubledShare * doubled.xp) / (plainShare + doubledShare);
}

/**
 * One Invigoration outcome of {@link calculateXpPerHour} (the only one when the line is not worn).
 * @param {Object} actionDetails - Action details from game data
 * @param {Object} buffs - One outcome's tea buffs
 * @param {number} playerLevel - Player's skill level
 * @param {Object} otherEfficiency - Other efficiency sources (house, equipment, etc.)
 * @param {Object} context - Additional context (equipment, itemDetailMap)
 * @param {{seconds: number, xp: number}|null} upgradeCraft - From {@link upgradeCraftFigures}
 * @returns {{xp: number, span: number}} XP per hour, and how much longer a craft takes with its upgrade item's
 *   crafting than without (1 when the item is bought)
 */
function xpOutcome(actionDetails, buffs, playerLevel, otherEfficiency, context, upgradeCraft) {
    if (!actionDetails.experienceGain?.value) {
        return { xp: 0, span: 1 };
    }

    const { equipment, itemDetailMap } = context;
    const requiredLevel = actionDetails.levelRequirement?.level || 1;
    const skillName = actionDetails.type.split('/').pop();

    // Calculate tea skill level bonus for this skill
    const teaSkillLevelBonus = buffs.skillLevels[skillName] || 0;

    // Get equipment speed bonus
    const equipmentSpeedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap) || 0;

    // Get equipment efficiency bonus
    const equipmentEfficiencyBonus = parseEquipmentEfficiencyBonuses(equipment, actionDetails.type, itemDetailMap) || 0;

    // Calculate efficiency breakdown
    const efficiencyData = calculateEfficiencyBreakdown({
        requiredLevel,
        skillLevel: playerLevel,
        teaSkillLevelBonus,
        actionLevelBonus: buffs.actionLevel,
        houseEfficiency: otherEfficiency.house || 0,
        equipmentEfficiency: equipmentEfficiencyBonus,
        teaEfficiency: buffs.efficiency,
        communityEfficiency: otherEfficiency.community || 0,
        achievementEfficiency: otherEfficiency.achievement || 0,
        personalEfficiency: otherEfficiency.personal || 0,
        guildEfficiency: otherEfficiency.guild || 0,
    });

    const totalEfficiency = efficiencyData.totalEfficiency;
    const efficiencyMultiplier = calculateEfficiencyMultiplier(totalEfficiency);

    // Calculate actions per hour with equipment speed bonus
    const baseTime = (actionDetails.baseTimeCost || 3e9) / 1e9;
    const actionTime =
        baseTime /
        (1 +
            equipmentSpeedBonus +
            (otherEfficiency.houseSpeed || 0) +
            (otherEfficiency.personalSpeed || 0) +
            (otherEfficiency.guildSpeed || 0));
    // Every efficiency repeat needs its own upgrade item, and the minimum action time applies to each action
    const ownTime = Math.max(MIN_ACTION_TIME_SECONDS, actionTime);
    const chainTime = (upgradeCraft?.seconds || 0) * efficiencyMultiplier;
    const baseActionsPerHour = calculateActionsPerHour(ownTime + chainTime);
    const actionsPerHour = calculateEffectiveActionsPerHour(baseActionsPerHour, efficiencyMultiplier);

    // Get the FULL XP multiplier from all sources
    const skillHrid = actionDetails.experienceGain.skillHrid;
    // Score the selected setup's gear, not the currently worn gear. Tea wisdom is
    // supplied by `buffs` below, so leave active drinks out of the base multiplier.
    const currentXpData = calculateExperienceMultiplier(skillHrid, actionDetails.type, { equipment, drinks: [] });

    // Replace current tea wisdom with our calculated tea wisdom
    const currentTeaWisdom = currentXpData.breakdown?.consumableWisdom || 0;
    const baseWisdomWithoutTea = currentXpData.totalWisdom - currentTeaWisdom;
    const totalWisdomWithOurTea = baseWisdomWithoutTea + buffs.wisdom + (otherEfficiency.houseWisdomDelta || 0);
    const charmExperience = currentXpData.charmExperience || 0;
    // Epiphany (talisman) doubles some actions' XP, as in calculateExperienceMultiplier's own total
    const xpMultiplier =
        experienceMultiplier(totalWisdomWithOurTea, charmExperience, actionDetails.type) *
        (1 + (currentXpData.epiphany || 0));

    // XP per hour; the upgrade item's crafts of this skill are made in the same setup, so at the same multiplier
    const baseXp = actionDetails.experienceGain.value + (upgradeCraft?.xp || 0);
    return { xp: actionsPerHour * baseXp * xpMultiplier, span: (ownTime + chainTime) / ownTime };
}

/**
 * Calculate Gold/hour for a gathering action with a specific tea combination
 * @param {Object} actionDetails - Action details from game data
 * @param {Object} buffs - Parsed tea buffs
 * @param {number} playerLevel - Player's skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} gameData - Full game data
 * @param {Object} context - Additional context (equipment, itemDetailMap)
 * @returns {number} Gold per hour (profit after market tax)
 */
function calculateGatheringGoldPerHour(actionDetails, buffs, playerLevel, otherEfficiency, gameData, context) {
    const { equipment, itemDetailMap, priceMemo } = context;
    // A drop's sell price does not depend on the tea combination, so one optimizer run quotes it once
    // (the run's context carries the memo; a caller without one quotes every time, as before)
    const sellPrice = (itemHrid) => {
        if (!priceMemo) return getItemPrice(itemHrid, { context: 'profit', side: 'sell' }) || 0;
        let price = priceMemo.get(itemHrid);
        if (price === undefined) {
            price = getItemPrice(itemHrid, { context: 'profit', side: 'sell' }) || 0;
            priceMemo.set(itemHrid, price);
        }
        return price;
    };
    const requiredLevel = actionDetails.levelRequirement?.level || 1;
    const skillName = actionDetails.type.split('/').pop();

    // Calculate tea skill level bonus for this skill
    const teaSkillLevelBonus = buffs.skillLevels[skillName] || 0;

    // Get equipment speed bonus
    const equipmentSpeedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap) || 0;

    // Get equipment efficiency bonus
    const equipmentEfficiencyBonus = parseEquipmentEfficiencyBonuses(equipment, actionDetails.type, itemDetailMap) || 0;

    // Calculate efficiency
    const efficiencyData = calculateEfficiencyBreakdown({
        requiredLevel,
        skillLevel: playerLevel,
        teaSkillLevelBonus,
        actionLevelBonus: buffs.actionLevel,
        houseEfficiency: otherEfficiency.house || 0,
        equipmentEfficiency: equipmentEfficiencyBonus,
        teaEfficiency: buffs.efficiency,
        communityEfficiency: otherEfficiency.community || 0,
        achievementEfficiency: otherEfficiency.achievement || 0,
        personalEfficiency: otherEfficiency.personal || 0,
        guildEfficiency: otherEfficiency.guild || 0,
    });

    const totalEfficiency = efficiencyData.totalEfficiency;
    const efficiencyMultiplier = calculateEfficiencyMultiplier(totalEfficiency);

    // Calculate actions per hour (with speed bonus, WITHOUT efficiency - efficiency applied to outputs)
    const baseTime = (actionDetails.baseTimeCost || 3e9) / 1e9;
    const actionTime =
        baseTime /
        (1 +
            equipmentSpeedBonus +
            (otherEfficiency.houseSpeed || 0) +
            (otherEfficiency.personalSpeed || 0) +
            (otherEfficiency.guildSpeed || 0));
    const actionsPerHour = calculateActionsPerHour(actionTime);

    // Calculate revenue from drops
    let totalRevenue = 0;
    // Tax per unit sold, as the game takes it (the tile's own rule), so a tea ranks on the figure the tile shows
    let saleTax = 0;
    const dropTable = actionDetails.dropTable || [];
    const gatheringBonus = 1 + buffs.gathering + (otherEfficiency.gathering || 0);

    for (const drop of dropTable) {
        const dropRate = drop.dropRate ?? 1;
        const minCount = drop.minCount || 1;
        const maxCount = drop.maxCount || minCount;
        const avgCount = (minCount + maxCount) / 2;

        // Apply gathering bonus to quantity
        // Abundance triples the amount with its chance: (1 + 2 x chance) times in expectation, as gathering-profit reads it
        const abundance = buffs.abundance || 0;
        const avgAmountPerAction = avgCount * gatheringBonus * (1 + 2 * abundance);

        // Get item price (use 'sell' side for output items to match tile calculation)
        const rawPrice = sellPrice(drop.itemHrid);

        // Check for processing conversion (tea and talisman share, plus a Processing scroll or seal: the tile adds the
        // personal buff to the same chance)
        const processingChance = buffs.processing + (otherEfficiency.personalProcessing || 0);
        if (processingChance > 0) {
            const processedData = findProcessingConversion(drop.itemHrid, gameData);
            if (processedData) {
                const processedPrice = sellPrice(processedData.outputItemHrid);
                const conversionRatio = processedData.conversionRatio;

                // Processing converts the whole stack after efficiency repeats.
                // With Abundance the stack is tripled with its chance
                const stackDrop = { ...drop, dropRate, minCount, maxCount };
                const processedPerCompletion =
                    processingChance *
                    ((1 - abundance) *
                        expectedProcessedItems(stackDrop, conversionRatio, gatheringBonus - 1, efficiencyMultiplier) +
                        (abundance > 0
                            ? abundance *
                              expectedProcessedItems(
                                  stackDrop,
                                  conversionRatio,
                                  3 * gatheringBonus - 1,
                                  efficiencyMultiplier
                              )
                            : 0));

                // Net processing bonus = processed value - cost of raw converted
                const processingNetValue =
                    actionsPerHour * processedPerCompletion * (processedPrice - conversionRatio * rawPrice);

                // Total = base raw revenue + processing net gain
                const baseRawItemsPerHour = actionsPerHour * dropRate * avgAmountPerAction * efficiencyMultiplier;
                totalRevenue += baseRawItemsPerHour * rawPrice + processingNetValue;
                // The raw a conversion consumes was never sold: its tax comes back off
                saleTax +=
                    baseRawItemsPerHour * calculateSaleTax(rawPrice) +
                    actionsPerHour *
                        processedPerCompletion *
                        (calculateSaleTax(processedPrice) - conversionRatio * calculateSaleTax(rawPrice));
                continue;
            }
        }

        // No processing - simple calculation
        const itemsPerHour = actionsPerHour * dropRate * avgAmountPerAction * efficiencyMultiplier;
        totalRevenue += itemsPerHour * rawPrice;
        saleTax += itemsPerHour * calculateSaleTax(rawPrice);
    }

    // Add bonus revenue from essence and rare find drops
    const bonusRevenue = calculateBonusRevenue(actionDetails, actionsPerHour, equipment, itemDetailMap);
    const efficiencyBoostedBonusRevenue = bonusRevenue.totalBonusRevenue * efficiencyMultiplier;
    totalRevenue += efficiencyBoostedBonusRevenue;

    // A container bonus drop is already net of its contents' tax
    for (const drop of bonusRevenue.bonusDrops || []) {
        if (!drop.taxExempt) saleTax += drop.dropsPerHour * efficiencyMultiplier * calculateSaleTax(drop.priceEach);
    }
    const profitPerHour = totalRevenue - saleTax;

    return profitPerHour;
}

/**
 * A value one search works out once and reads again for every combination. The search's `context` holds it, so it
 * lives no longer than the search and its prices, gear and drinks cannot move under it.
 * @param {Object} context - The search's context
 * @param {string} name - Which memo
 * @param {*} key
 * @param {function(): *} make - Works the value out the first time
 * @returns {*}
 */
function remembered(context, name, key, make) {
    const memos = (context.memos ??= {});
    const memo = (memos[name] ??= new Map());
    let value = memo.get(key);
    if (value === undefined) {
        value = make();
        memo.set(key, value);
    }
    return value;
}

/**
 * {@link inputBuyPrice}, looked up once per search and Artisan reduction (a material only its craft cost prices
 * follows that reduction).
 * @param {Object} context - The search's context
 * @param {string} itemHrid
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}
 * @returns {{price: number|null, estimated: boolean}}
 */
function searchBuyPrice(context, itemHrid, artisan) {
    const byItem = remembered(context, 'buyPrices', artisan?.bonus ?? null, () => new Map());
    let info = byItem.get(itemHrid);
    if (!info) {
        info = inputBuyPrice(itemHrid, artisan);
        byItem.set(itemHrid, info);
    }
    return info;
}

/**
 * What an item sells for, looked up once per search: no drink changes it.
 * @param {Object} context - The search's context
 * @param {string} itemHrid
 * @returns {{price: number|null, estimated: boolean}}
 */
function searchSellPrice(context, itemHrid) {
    return remembered(context, 'sellPrices', itemHrid, () =>
        getItemPriceInfo(itemHrid, { context: 'profit', side: 'sell' })
    );
}

/**
 * {@link upgradeChain}, worked out once per search and Artisan reduction.
 * @param {Object} context - The search's context
 * @param {Object} actionDetails
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}
 * @returns {Array<Object>}
 */
function searchUpgradeChain(context, actionDetails, artisan) {
    const byAction = remembered(context, 'chains', artisan?.bonus ?? null, () => new Map());
    let chain = byAction.get(actionDetails);
    if (!chain) {
        chain = upgradeChain(actionDetails, artisan);
        byAction.set(actionDetails, chain);
    }
    return chain;
}

/**
 * The Buy-side price of something an action consumes, as the action tile prices it (`resolveItemPrice`): a custom
 * price first, else the shop's coin price when the shop sells it for no more than the market, else the market, else
 * what crafting it costs.
 * @param {string} itemHrid - Item HRID
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}, for that craft cost
 * @returns {{price: number|null, estimated: boolean}}
 */
function inputBuyPrice(itemHrid, artisan) {
    // Coins have no market price but a face value of 1
    if (itemHrid === '/items/coin') return { price: 1, estimated: false };
    const market = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy' });
    if (market.source === 'custom') return market;
    const shopCost = getShopCoinCost(itemHrid);
    if (shopCost > 0 && (market.price === null || shopCost <= market.price)) {
        return { price: shopCost, estimated: false };
    }
    if (market.price !== null) return market;
    // Nothing quotes it: its craft cost, an estimate, or null when nothing can price that either
    const made = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy', artisan });
    return { price: made.price, estimated: made.estimated };
}

/**
 * The scored drinks' Artisan reduction, as a craft cost takes it (`getProductionCostDetailed`): the crafts behind an
 * action are made with the drinks being scored, not with those the character has on. A drink works in its own skill's
 * slots only, so a scored set never touches a craft of another skill: that one uses what the character has set up
 * there, as on the action tile. Averaged over Invigoration's outcomes by their chance.
 * @param {string} type - Action type of the scored skill
 * @param {Object} buffs - From {@link parseTeaBuffs}
 * @returns {{type: string, bonus: number}}
 */
function scoredArtisan(type, buffs) {
    return { type, bonus: mixScores(buffs, ({ artisan }) => artisan) };
}

/**
 * How a recipe's upgrade item is crafted, when "Use crafting cost for upgrade items if cheaper" makes the action
 * tile craft it: the same settings, the same two prices and the same comparison as `profit-calculator.js`.
 * @param {Object} actionDetails - Action details from game data
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}
 * @returns {{cost: number, partial: boolean}|null} The craft's cost per item and whether an ingredient of it has no
 *   price; null when the item is bought
 */
function craftedUpgrade(actionDetails, artisan) {
    const itemHrid = actionDetails.upgradeItemHrid;
    if (!itemHrid || itemHrid === '/items/coin') return null;
    if (!config.getSetting('profitCalc_craftUpgradeItems') || config.getSetting('itemTooltip_detailedProfitFlat')) {
        return null;
    }
    const craft = getProductionCostDetailed(itemHrid, getPricingMode('profit', 'buy'), 'profit', null, artisan);
    if (!(craft.cost > 0)) return null;
    const buy = resolveItemPrice(itemHrid, { context: 'profit', side: 'buy', artisan });
    // `production`: nothing sells it, so the price is its own craft cost and it has to be crafted
    if (buy.price > 0 && !buy.production && !(craft.cost < buy.price)) return null;
    return craft;
}

/**
 * The crafts behind a crafted upgrade item, nearest first: each one's own upgrade item is crafted too while that is
 * cheaper than buying it (the walk `getProductionCostDetailed` prices).
 * @param {Object} actionDetails - The final action
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}; it can turn a purchase into a craft
 * @returns {Array<{action: Object, count: number, cost: number, upgradeCost: number}>} Per craft: copies it makes,
 *   its materials, and how much of them is its own upgrade item. Empty when the upgrade item is bought
 */
function upgradeChain(actionDetails, artisan) {
    const chain = [];
    if (!craftedUpgrade(actionDetails, artisan)) return chain;
    const actionDetailMap = dataManager.getInitClientData()?.actionDetailMap;
    const mode = getPricingMode('profit', 'buy');
    const seen = new Set();
    let itemHrid = actionDetails.upgradeItemHrid;
    while (itemHrid && !seen.has(itemHrid)) {
        seen.add(itemHrid);
        const producer = findProducingAction(itemHrid, { primaryOnly: true, actionDetailMap });
        const { cost } = getProductionCostDetailed(itemHrid, mode, 'profit', null, artisan);
        const price = chain.length ? getItemPrice(itemHrid, { mode, side: 'buy' }) || 0 : 0;
        const crafted = producer && cost > 0 && (!(price > 0) || cost < price);
        if (chain.length) chain[chain.length - 1].upgradeCost = crafted ? cost : price;
        if (!crafted) break;
        const count = producer.output.count || 1;
        chain.push({ action: producer.action, count, cost: cost * count, upgradeCost: 0 });
        itemHrid = producer.action.upgradeItemHrid;
    }
    return chain;
}

/**
 * What one crafted upgrade item costs, how long it takes and what crafting it yields, as `profit-calculator.js` works
 * it out: every craft of the chain is an ordinary action with its own minimum time and efficiency, it rolls its own
 * essence and rare drops, Prosperity pays on it, and a Gourmet copy (Brewing) saves that share of a craft.
 *
 * @param {Object} actionDetails - The final action
 * @param {Object} buffs - The scored drinks ({@link parseTeaBuffs}, both Invigoration outcomes). A chain craft in the
 *   same skill is made in the scored setup; one in another skill in what the character uses there
 * @param {number} playerLevel - Skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} context - Equipment, itemDetailMap; also holds what the next call can use again: the parts of each
 *   craft no drink changes, and the chain per Artisan reduction
 * @param {{type: string, bonus: number}} artisan - From {@link scoredArtisan}
 * @returns {{cost: number, seconds: number, revenue: number, xp: number}|null} Per upgrade item; `revenue` is after
 *   tax, `xp` the base XP of the crafts that train the final action's skill. Null when the item is bought
 */
function upgradeCraftFigures(actionDetails, buffs, playerLevel, otherEfficiency, context, artisan) {
    const { equipment, itemDetailMap } = context;
    context.upgradeChains ??= new Map();
    if (!context.upgradeChains.has(actionDetails)) context.upgradeChains.set(actionDetails, new Map());
    // The materials, and which crafts are cheaper than buying, follow the scored Artisan
    const byArtisan = context.upgradeChains.get(actionDetails);
    let chain = byArtisan.get(artisan.bonus);
    if (!chain) {
        context.chainCrafts ??= new Map();
        chain = searchUpgradeChain(context, actionDetails, artisan).map((craft) => {
            const { action, count } = craft;
            const known = context.chainCrafts.get(action);
            if (known) return { ...craft, ...known };
            const other = action.type === actionDetails.type ? null : resolveActionContext(action.type);
            const gear = other?.equipment ?? equipment;
            const drops = calculateBonusRevenue(action, 1, gear, itemDetailMap)?.bonusDrops || [];
            const yielded = drops.reduce(
                (sum, drop) =>
                    sum +
                    drop.dropsPerHour * (drop.priceEach - (drop.taxExempt ? 0 : calculateSaleTax(drop.priceEach))),
                0
            );
            const output = action.outputItems?.[0]?.itemHrid;
            const fixed = {
                revenue: yielded + prosperityCoins(action, gear, [{ itemHrid: output, count }], itemDetailMap),
                outcomes:
                    other &&
                    drinkOutcomes(gear, action.type).map(({ outcome, weight }) => {
                        const setup = getActionEfficiencyContext(action, {
                            isProduction: true,
                            communityEfficiency: getCommunityProductionEfficiency(action.type),
                            actionContext: { ...other, drinkOutcome: outcome },
                        });
                        return {
                            weight,
                            actionTime: setup.actionTime,
                            efficiencyMultiplier: setup.efficiencyMultiplier,
                            gourmet: setup.gourmetBonus,
                            artisan: setup.artisanBonus,
                        };
                    }),
            };
            context.chainCrafts.set(action, fixed);
            return { ...craft, ...fixed };
        });
        byArtisan.set(artisan.bonus, chain);
    }
    if (!chain.length) return null;

    const trains = ({ experienceGain }) =>
        experienceGain?.value > 0 && experienceGain.skillHrid === actionDetails.experienceGain?.skillHrid;
    // From the far end of the chain to the upgrade item itself
    let made = null;
    for (const { action, count, cost, upgradeCost, revenue, outcomes: elsewhere } of [...chain].reverse()) {
        const outcomes =
            elsewhere ||
            (buffs.doubled
                ? [
                      { weight: 1 - buffs.invigoration, drinks: buffs },
                      { weight: buffs.invigoration, drinks: buffs.doubled },
                  ]
                : [{ weight: 1, drinks: buffs }]
            ).map(({ weight, drinks }) => ({
                weight,
                ...productionSetup(action, drinks, playerLevel, otherEfficiency, context),
                artisan: drinks.artisan,
            }));
        const efficiency = outcomes.reduce((sum, o) => sum + o.weight * o.efficiencyMultiplier, 0);
        const perCraft = (key) =>
            outcomes.reduce((sum, o) => sum + o.weight * o.efficiencyMultiplier * o[key], 0) / efficiency;
        const copies = count * (1 + perCraft('gourmet'));
        let materials = cost + (made ? made.cost - upgradeCost : 0);
        if (outcomes.length > 1) {
            // The shared craft cost averages Artisan by chance; the doubled drinks make more of the crafts
            const byChance = outcomes.reduce((sum, o) => sum + o.weight * o.artisan, 0);
            materials += (cost - upgradeCost) * ((1 - perCraft('artisan')) / (1 - byChance) - 1);
        }
        made = {
            cost: materials / copies,
            seconds:
                (Math.max(MIN_ACTION_TIME_SECONDS, outcomes[0].actionTime) / efficiency + (made?.seconds || 0)) /
                copies,
            revenue: (revenue + (made?.revenue || 0)) / copies,
            xp: ((trains(action) ? action.experienceGain.value : 0) + (made?.xp || 0)) / copies,
        };
    }
    return made;
}

/**
 * Untaxed coins an action pays from Prosperity (talisman Special line, Cheesesmithing, Crafting and Tailoring): with
 * its chance, the vendor value of what the action produced. Gourmet copies are left out, as `profit-calculator.js` does.
 * @param {Object} actionDetails - The action
 * @param {Map} equipment - Gear it is run in
 * @param {Array<{itemHrid: string, count: number}>} outputs - What one action makes
 * @param {Object} itemDetailMap - Item details
 * @returns {number} Coins per action
 */
function prosperityCoins(actionDetails, equipment, outputs, itemDetailMap) {
    if (!PROSPERITY_ACTION_TYPES.includes(actionDetails.type)) return 0;
    const chance = talismanStat(equipment, SKILLING_SPECIAL_STATS.prosperity);
    if (!(chance > 0)) return 0;
    return outputs.reduce(
        (sum, { itemHrid, count }) => sum + chance * (Number(itemDetailMap?.[itemHrid]?.sellPrice) || 0) * count,
        0
    );
}

/**
 * How a production action runs in a scored setup.
 * @param {Object} actionDetails - The action
 * @param {Object} buffs - One outcome's tea buffs
 * @param {number} playerLevel - Skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} context - Equipment, itemDetailMap
 * @returns {{actionTime: number, efficiencyMultiplier: number, gourmet: number}} Seconds an action (before the game's
 *   minimum), its efficiency multiplier, and the chance of a Gourmet copy
 */
function productionSetup(actionDetails, buffs, playerLevel, otherEfficiency, context) {
    const { type } = actionDetails;
    const gear = remembered(context, 'gear', type, () => ({
        efficiency: parseEquipmentEfficiencyBonuses(context.equipment, type, context.itemDetailMap) || 0,
        speed: parseEquipmentSpeedBonuses(context.equipment, type, context.itemDetailMap) || 0,
    }));
    const { totalEfficiency } = calculateEfficiencyBreakdown({
        requiredLevel: actionDetails.levelRequirement?.level || 1,
        skillLevel: playerLevel,
        teaSkillLevelBonus: buffs.skillLevels[type.split('/').pop()] || 0,
        actionLevelBonus: buffs.actionLevel,
        houseEfficiency: otherEfficiency.house || 0,
        equipmentEfficiency: gear.efficiency,
        teaEfficiency: buffs.efficiency,
        communityEfficiency: otherEfficiency.community || 0,
        achievementEfficiency: otherEfficiency.achievement || 0,
        personalEfficiency: otherEfficiency.personal || 0,
        guildEfficiency: otherEfficiency.guild || 0,
    });
    const speed =
        1 +
        gear.speed +
        (otherEfficiency.houseSpeed || 0) +
        (otherEfficiency.personalSpeed || 0) +
        (otherEfficiency.guildSpeed || 0);
    const isCookingOrBrewing = type === '/action_types/cooking' || type === '/action_types/brewing';
    return {
        actionTime: (actionDetails.baseTimeCost || 3e9) / 1e9 / speed,
        efficiencyMultiplier: calculateEfficiencyMultiplier(totalEfficiency),
        // Tea and talisman share plus a Gourmet scroll or seal, which the tile adds to the same chance
        gourmet: isCookingOrBrewing ? buffs.gourmet + (otherEfficiency.personalGourmet || 0) : 0,
    };
}

/**
 * Gold an hour for a production action with a specific tea combination, across the Invigoration outcomes.
 *
 * Each outcome is weighted by its chance (see {@link mixScores}). When the hour also holds the upgrade item's
 * crafting, an outcome that finishes more crafts needs more upgrade items, so it fills more of the hour.
 *
 * @param {Object} actionDetails - Action details from game data
 * @param {Object} buffs - Parsed tea buffs
 * @param {number} playerLevel - Player's skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} context - Additional context (equipment, itemDetailMap); one object per search
 * @param {function(Object): boolean} [canStart] - Whether one outcome's buffs let the action start
 * @returns {number} Gold per hour (profit after market tax)
 */
function calculateProductionGoldPerHour(
    actionDetails,
    buffs,
    playerLevel,
    otherEfficiency,
    context,
    canStart = () => true
) {
    // An upgrade item that is cheaper to craft than to buy is crafted, its time and yields included, as on the tile
    const artisan = scoredArtisan(actionDetails.type, buffs);
    const upgradeCraft = upgradeCraftFigures(actionDetails, buffs, playerLevel, otherEfficiency, context, artisan);
    const score = (drinks) =>
        canStart(drinks)
            ? productionOutcome(actionDetails, drinks, playerLevel, otherEfficiency, context, upgradeCraft, artisan)
            : { gold: 0, span: 1 };
    const plain = score(buffs);
    if (!buffs.doubled) return plain.gold;
    const doubled = score(buffs.doubled);
    const plainShare = (1 - buffs.invigoration) * plain.span;
    const doubledShare = buffs.invigoration * doubled.span;
    return (plainShare * plain.gold + doubledShare * doubled.gold) / (plainShare + doubledShare);
}

/**
 * One Invigoration outcome of {@link calculateProductionGoldPerHour} (the only one when the line is not worn).
 * @param {Object} actionDetails - Action details from game data
 * @param {Object} buffs - One outcome's tea buffs
 * @param {number} playerLevel - Player's skill level
 * @param {Object} otherEfficiency - Other efficiency sources
 * @param {Object} context - Additional context (equipment, itemDetailMap)
 * @param {{cost: number, seconds: number, revenue: number}|null} upgradeCraft - From {@link upgradeCraftFigures}
 * @param {{type: string, bonus: number}} artisan - From {@link scoredArtisan}, for a material only crafting prices
 * @returns {{gold: number, span: number}} Gold an hour, and how much longer a craft takes with its upgrade item's
 *   crafting than without (1 when the item is bought)
 */
function productionOutcome(actionDetails, buffs, playerLevel, otherEfficiency, context, upgradeCraft, artisan) {
    const { equipment, itemDetailMap } = context;
    const { actionTime, efficiencyMultiplier, gourmet } = productionSetup(
        actionDetails,
        buffs,
        playerLevel,
        otherEfficiency,
        context
    );

    // Actions per hour (with speed bonus, WITHOUT efficiency - efficiency applied to outputs). Every efficiency repeat
    // needs its own upgrade item, and the minimum action time applies to each action on its own.
    const ownTime = Math.max(MIN_ACTION_TIME_SECONDS, actionTime);
    const chainTime = (upgradeCraft?.seconds || 0) * efficiencyMultiplier;
    const actionsPerHour = calculateActionsPerHour(ownTime + chainTime);

    // Input costs, on the 'buy' side to match the tile. The upgrade item is NOT affected by Artisan Tea.
    let inputCost = 0;
    if (upgradeCraft) {
        inputCost += upgradeCraft.cost;
    } else if (actionDetails.upgradeItemHrid) {
        inputCost += searchBuyPrice(context, actionDetails.upgradeItemHrid, artisan).price || 0;
    }
    for (const input of actionDetails.inputItems || []) {
        inputCost += (searchBuyPrice(context, input.itemHrid, artisan).price || 0) * input.count * (1 - buffs.artisan);
    }

    // Output revenue after market tax (with Gourmet copies), on the 'sell' side to match the tile
    let revenue = 0;
    for (const output of actionDetails.outputItems || []) {
        const price = searchSellPrice(context, output.itemHrid).price || 0;
        revenue += (price - calculateSaleTax(price)) * output.count * (1 + gourmet);
    }

    // Essence and rare find drops. A container's value has already paid its contents' market tax.
    const bonusRevenue = calculateBonusRevenue(actionDetails, actionsPerHour, equipment, itemDetailMap);
    let bonusPerHour = bonusRevenue?.totalBonusRevenue || 0;
    for (const drop of bonusRevenue?.bonusDrops || []) {
        if (!drop.taxExempt) bonusPerHour -= drop.dropsPerHour * calculateSaleTax(drop.priceEach);
    }

    const perAction =
        revenue +
        prosperityCoins(actionDetails, equipment, actionDetails.outputItems || [], itemDetailMap) +
        (upgradeCraft?.revenue || 0) -
        inputCost;
    return {
        gold: (actionsPerHour * perAction + bonusPerHour) * efficiencyMultiplier,
        span: (ownTime + chainTime) / ownTime,
    };
}

/**
 * Calculate Gold/hour for an alchemy action with a specific tea combination
 * @param {Object} alchemyContext - { actionType: 'coinify'|'decompose'|'transmute', itemHrid, enhancementLevel }, and
 *   optionally `inputBuyOverride`: another price the item can be bought at (the NPC shop's), as Best Items passes one
 * @param {Object} buffs - Parsed tea buffs (includes alchemySuccess)
 * @returns {{profitPerHour: number, hasMissingPrice: boolean, catalystBonus?: number, profitData: Object|null}}
 *   Signed profit after all costs; `profitData` is null when the action could not be priced at all
 */
function priceAlchemy(alchemyContext, buffs, actionContext = null) {
    const { actionType, itemHrid, enhancementLevel = 0, inputBuyOverride = null } = alchemyContext;
    const teaBonusOverride = buffs.alchemySuccess || 0;
    // Every call from this optimizer is evaluating one explicit drink candidate.
    // The profit calculator may still choose the best catalyst, but it must not
    // compare that candidate against a synthetic no-tea setup that keeps the
    // candidate's speed/efficiency while dropping its cost.
    const fixedActionContext = actionContext ? { ...actionContext, fixedTeaSelection: true } : null;

    let profitData = null;
    if (actionType === 'coinify') {
        profitData = alchemyProfitCalculator()?.calculateCoinifyProfit(
            itemHrid,
            enhancementLevel,
            false,
            teaBonusOverride,
            fixedActionContext,
            null,
            inputBuyOverride
        );
    } else if (actionType === 'decompose') {
        profitData = alchemyProfitCalculator()?.calculateDecomposeProfit(
            itemHrid,
            enhancementLevel,
            false,
            teaBonusOverride,
            fixedActionContext,
            null,
            inputBuyOverride
        );
    } else if (actionType === 'transmute') {
        profitData = alchemyProfitCalculator()?.calculateTransmuteProfit(
            itemHrid,
            false,
            teaBonusOverride,
            null,
            fixedActionContext,
            enhancementLevel,
            inputBuyOverride
        );
    } else if (actionType === 'unrefine') {
        profitData = alchemyProfitCalculator()?.calculateUnrefineProfit(
            itemHrid,
            enhancementLevel,
            false,
            teaBonusOverride,
            fixedActionContext
        );
    }

    if (!profitData) return { profitPerHour: 0, hasMissingPrice: true, profitData: null };
    // unpricedOutputs/estimatedOutputs describe outputs only. The input item and the winning
    // catalyst can also be priced by the official-value fallback (or not at all), and the
    // calculator exposes no flag for that, so ask the price source the way it priced them
    const uncertainInput = (hrid, level = 0) => {
        if (!hrid) return false;
        // The other price (the shop's) is a real one, and stands in where the market has none
        if (hrid === itemHrid && !level && inputBuyOverride?.(hrid) > 0) return false;
        const info = getItemPriceInfo(hrid, { context: 'profit', side: 'buy', enhancementLevel: level });
        return info.price === null || info.estimated;
    };
    return {
        profitPerHour: profitData.profitPerHour || 0,
        profitData,
        // The success bonus of the catalyst this gold figure was priced with
        catalystBonus: profitData.successRateBreakdown?.catalyst || 0,
        hasMissingPrice:
            (Array.isArray(profitData.unpricedOutputs) && profitData.unpricedOutputs.length > 0) ||
            (Array.isArray(profitData.estimatedOutputs) && profitData.estimatedOutputs.length > 0) ||
            uncertainInput(itemHrid, enhancementLevel) ||
            uncertainInput(profitData.winningCatalystHrid),
    };
}

/**
 * {@link priceAlchemy}, held to what the market buys and sells where the context says so (`volumeCap`), from the
 * volumes already looked up. Where the catalyst is what cannot be bought, the other catalysts and none are priced
 * and held too, and the best one is the answer.
 * @param {Object} alchemyContext
 * @param {Object} buffs
 * @param {Object|null} [actionContext]
 * @returns {Object} As {@link priceAlchemy}; held, with `uncappedProfitPerHour`, `liquidityLimit`, `unmeasured`,
 *   and `assumedCatalyst` (`{itemHrid, instead}`) where the catalyst was changed
 */
function calculateAlchemyGoldPerHour(alchemyContext, buffs, actionContext = null) {
    const priced = priceAlchemy(alchemyContext, buffs, actionContext);
    if (!alchemyContext.volumeCap) return priced;
    const hold = (figure) => {
        const capped = capProfitRateCached({
            goldPerHour: figure.profitPerHour,
            sells: sellsFromProfitData(figure.profitData),
            buys: buysFromProfitData(figure.profitData),
        });
        return {
            ...figure,
            profitPerHour: capped.capped ? capped.goldPerHour : figure.profitPerHour,
            uncappedProfitPerHour: figure.profitPerHour,
            liquidityLimit: capped.capped ? capped.limit : null,
            unmeasured: capped.unmeasured || [],
        };
    };
    const first = hold(priced);
    if (!catalystBound(first.liquidityLimit)) return first;
    let best = first;
    const used = priced.profitData?.winningCatalystHrid || null;
    for (const itemHrid of otherCatalysts(alchemyContext.actionType, used)) {
        const other = alchemyProfitCalculator().restrictedToCatalyst(itemHrid, () =>
            priceAlchemy(alchemyContext, buffs, actionContext)
        );
        if (!other.profitData) continue;
        const held = hold(other);
        if (held.profitPerHour > best.profitPerHour) {
            best = { ...held, assumedCatalyst: { itemHrid, instead: first.liquidityLimit.itemHrid } };
        }
    }
    return best;
}

/**
 * Character skills with one planned level substituted without mutating the live DTO.
 * @param {string} skillHrid
 * @param {number} level
 * @returns {Array<Object>}
 */
function skillsWithPlannedLevel(skillHrid, level) {
    const skills = (dataManager.getSkills() || []).map((skill) => ({ ...skill }));
    const existing = skills.find((skill) => skill.skillHrid === skillHrid);
    if (existing) existing.level = level;
    else skills.push({ skillHrid, level });
    return skills;
}

/**
 * Calculate XP/hour for an alchemy action with a specific tea combination.
 * Alchemy XP is derived from item level, not from actionDetails.experienceGain.
 * @param {Object} alchemyContext - { actionType, itemHrid, enhancementLevel }
 * @param {Object} buffs - Parsed tea buffs
 * @param {number} playerLevel - Player's alchemy level
 * @param {Object} otherEfficiency - Non-tea efficiency sources
 * @param {Object} calcContext - { equipment, itemDetailMap }
 * @returns {number} XP per hour
 */
function calculateAlchemyXpPerHour(
    alchemyContext,
    buffs,
    playerLevel,
    otherEfficiency,
    calcContext,
    catalystBonus = 0
) {
    const { actionType, itemHrid } = alchemyContext;
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return 0;

    const actionHrid = `/actions/alchemy/${actionType}`;
    const actionDetails = gameData.actionDetailMap[actionHrid];
    if (!actionDetails) return 0;

    const itemDetails = gameData.itemDetailMap?.[itemHrid];
    if (!itemDetails) return 0;

    // Base XP from alchemy formula (depends on action type + item level). A level-less input
    // (Labyrinth scrolls) is level 0, as on the action panel and the queue rows.
    const itemLevel = itemDetails.itemLevel || 0;
    let baseXP;
    switch (actionType) {
        case 'coinify':
            baseXP = itemLevel + 10;
            break;
        case 'decompose':
        case 'unrefine':
            baseXP = itemLevel * 1.4 + 14;
            break;
        case 'transmute':
            baseXP = itemLevel * 1.6 + 16;
            break;
        default:
            return 0;
    }

    // Success rate with this tea's alchemy bonus (affects XP: failures give 10%)
    const teaBonusOverride = buffs.alchemySuccess || 0;
    let baseSuccessRate;
    if (actionType === 'coinify') baseSuccessRate = 0.7;
    else if (actionType === 'decompose') baseSuccessRate = 0.6;
    else if (actionType === 'unrefine') baseSuccessRate = 1;
    else baseSuccessRate = itemDetails.alchemyDetail?.transmuteSuccessRate || 0;
    // A transmute table at a 0% rate cannot be run; the calculator refuses it, and the
    // 10%-on-failure term below would otherwise award XP for an action that never happens
    if (!(baseSuccessRate > 0)) return 0;

    // Coinify, Decompose and Transmute all use the item's level for the same
    // under-level penalty. Catalytic Tea is additive with that penalty inside
    // the success multiplier, matching calculateSuccessRateBreakdown in the
    // profit calculator; multiplying the two terms makes the XP and Gold
    // recommendations disagree about the exact same action.
    //
    // The penalty reads the BOOSTED alchemy level — base level plus this candidate's own
    // Alchemy Tea skill-level buff — the same level the efficiency term below uses. Reading
    // the base level here would let a candidate's Alchemy Tea raise its efficiency while its
    // success rate still quoted the pre-tea level.
    const boostedPlayerLevel = playerLevel + (buffs.skillLevels['alchemy'] || 0);
    const levelPenalty =
        actionType !== 'unrefine' && boostedPlayerLevel < itemLevel
            ? (0.9 / itemLevel) * (boostedPlayerLevel - itemLevel)
            : 0;

    const successRate = Math.max(
        0,
        Math.min(1.0, baseSuccessRate * (1 + levelPenalty + teaBonusOverride + catalystBonus))
    );

    // XP per action: success gives full XP, failure gives 10%
    // Wisdom multiplier — replace current tea wisdom with our hypothetical tea wisdom
    // The candidate's gear is part of the simulated setup. Candidate tea wisdom is
    // added below from `buffs`, so current drinks must not leak into the base.
    const xpData = calculateExperienceMultiplier('/skills/alchemy', '/action_types/alchemy', {
        equipment: calcContext.equipment,
        drinks: [],
    });
    const currentTeaWisdom = xpData.breakdown?.consumableWisdom || 0;
    const baseWisdomWithoutTea = xpData.totalWisdom - currentTeaWisdom;
    const totalWisdomWithOurTea = baseWisdomWithoutTea + buffs.wisdom + (otherEfficiency.houseWisdomDelta || 0);
    const charmExperience = xpData.charmExperience || 0;
    // Epiphany (talisman) doubles some actions' XP, as in calculateExperienceMultiplier's own total
    const wisdomMultiplier =
        experienceMultiplier(totalWisdomWithOurTea, charmExperience, '/action_types/alchemy') *
        (1 + (xpData.epiphany || 0));

    const fullXP = baseXP * wisdomMultiplier;
    const xpPerAction = successRate * fullXP + (1 - successRate) * fullXP * 0.1;

    // Actions per hour (uses item level for efficiency, not action level requirement)
    const requiredLevel = itemLevel;
    const { equipment, itemDetailMap } = calcContext;
    const teaSkillLevelBonus = buffs.skillLevels['alchemy'] || 0;
    const equipmentSpeedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap) || 0;
    const equipmentEfficiencyBonus = parseEquipmentEfficiencyBonuses(equipment, actionDetails.type, itemDetailMap) || 0;

    const efficiencyData = calculateEfficiencyBreakdown({
        requiredLevel,
        skillLevel: playerLevel,
        teaSkillLevelBonus,
        actionLevelBonus: buffs.actionLevel,
        houseEfficiency: otherEfficiency.house || 0,
        equipmentEfficiency: equipmentEfficiencyBonus,
        teaEfficiency: buffs.efficiency,
        communityEfficiency: otherEfficiency.community || 0,
        achievementEfficiency: otherEfficiency.achievement || 0,
        personalEfficiency: otherEfficiency.personal || 0,
        guildEfficiency: otherEfficiency.guild || 0,
    });

    const efficiencyMultiplier = calculateEfficiencyMultiplier(efficiencyData.totalEfficiency);
    const baseTime = (actionDetails.baseTimeCost || 20e9) / 1e9;
    const actionTime =
        baseTime /
        (1 +
            equipmentSpeedBonus +
            (otherEfficiency.houseSpeed || 0) +
            (otherEfficiency.personalSpeed || 0) +
            (otherEfficiency.guildSpeed || 0) +
            // A speed tea in the candidate, added like the other sources, as the gold side does
            (buffs.actionSpeed || 0));
    const baseActionsPerHour = calculateActionsPerHour(actionTime);
    const actionsPerHour = calculateEffectiveActionsPerHour(baseActionsPerHour, efficiencyMultiplier);

    return actionsPerHour * xpPerAction;
}

/**
 * Find processing conversion for an item
 * @param {string} itemHrid - Item HRID
 * @param {Object} gameData - Game data
 * @returns {Object|null} Conversion data or null
 */
function findProcessingConversion(itemHrid, gameData) {
    const map = gameData?.actionDetailMap;
    if (!map || typeof map !== 'object') return null;
    return processingIndexFor(map).get(itemHrid) ?? null;
}

const PROCESSING_ACTION_TYPES = ['/action_types/cheesesmithing', '/action_types/crafting', '/action_types/tailoring'];

/** @type {WeakMap<Object, Map<string, {outputItemHrid: string, conversionRatio: number}>>} actionDetailMap → first conversion per raw item */
const processingIndexes = new WeakMap();

/**
 * The first processing recipe that takes each raw item as its first input, in the map's own order (a
 * scan of every action per drop, per tea combination, per action was the hot spot). Built once per map
 * object, so a new init_client_data rebuilds it.
 * @param {Object} actionDetailMap - `initClientData.actionDetailMap`
 * @returns {Map<string, {outputItemHrid: string, conversionRatio: number}>}
 */
function processingIndexFor(actionDetailMap) {
    let index = processingIndexes.get(actionDetailMap);
    if (index) return index;
    index = new Map();
    for (const action of Object.values(actionDetailMap)) {
        if (!PROCESSING_ACTION_TYPES.includes(action.type)) continue;
        const inputItem = action.inputItems?.[0];
        const outputItem = action.outputItems?.[0];
        if (!outputItem || inputItem?.itemHrid === undefined || index.has(inputItem.itemHrid)) continue;
        index.set(inputItem.itemHrid, { outputItemHrid: outputItem.itemHrid, conversionRatio: inputItem.count });
    }
    processingIndexes.set(actionDetailMap, index);
    return index;
}

/**
 * Whether any material an action's gold/hour score depends on has no price data.
 *
 * calculateGatheringGoldPerHour / calculateProductionGoldPerHour treat an unpriced item as
 * worth 0 (`getItemPrice(...) || 0`), deliberately matching the live action tile's own
 * numeric convention. But the tile calculators (gathering-profit.js, profit-calculator.js)
 * also track a `hasMissingPrices`/`missingPrice` flag alongside that 0, precisely so the UI
 * can warn that the number rests on a guess rather than a quote — an unpriced input reading as
 * "free" can make an action look like the best gold/hour option when its true cost is simply
 * unknown. This mirrors that flag for the optimizer's own recommendations, which had no such
 * signal at all.
 *
 * Checked independently of any specific tea combination (a combo-agnostic pass over the
 * action's own item list), so it costs nothing extra inside the combination search loop that
 * calls the gold functions once per combo.
 *
 * "No price data" has to mean `getItemPriceInfo(...).estimated`, not a null price. Since
 * value-filling landed, an item with an empty order book is still priced — from the game's
 * official value map — so a null price now means only "not an item anybody can price at all",
 * and a check written against it fires essentially never. market-data.js says as much in
 * `getItemPriceInfo`'s own comment: every older signal of this kind (`missing`,
 * `hasMissingPrices`, `hasPriceData`) stopped firing that day, and `estimated` is how a caller
 * gets it back. A flag meant to say "this number rests on a guess rather than a quote" is
 * exactly that flag.
 *
 * @param {Object} actionDetails - Action details from game data
 * @param {boolean} isGathering - Whether this is a gathering-skill action (vs. production)
 * @param {Object} gameData - Full game data (for resolving processing conversions)
 * @returns {boolean}
 */
/**
 * Whether ranking a gathering/production skill's equipment by gold has to lean on an item
 * with no price data.
 *
 * The skilling optimizer's per-slot equipment progression (skilling-optimizer-engine.js)
 * scores gathering skills by gold via `scoreEquipmentSetup`, which — like the tile calculators
 * it wraps — treats an unpriced material as worth 0 rather than excluding the action. That is
 * the same blind spot {@link actionHasUnpricedMaterials} exists to flag for the tea optimizer's
 * own Gold/hr figure, but the equipment ranking had no equivalent signal: a slot's "best" item
 * could win purely because the market has no listing for something it consumes or drops, and
 * the progression table gave no indication the number was a guess.
 *
 * Checked independent of any specific equipment, same as `actionHasUnpricedMaterials` itself —
 * whether an action's gold score depends on an unpriced item does not change with what is worn.
 *
 * With `inputsOnly`, only what an action consumes on the Buy side counts (its inputs and upgrade
 * item): an unpriced input is charged as free, so the cost is understated and every gold figure
 * reads high, while an unpriced product or drop only leaves value out.
 *
 * @param {string} skillName - Skill name
 * @param {number} playerLevel - Player's skill level (or a hypothetical one, for planning ahead)
 * @param {Set<string>|null} [selectedActionHrids] - Actions to check, or null for all available
 * @param {{inputsOnly?: boolean}} [options]
 * @returns {boolean} Whether any available action's gold score rests on an unpriced material
 */
export function skillGoldHasUnpricedMaterials(
    skillName,
    playerLevel,
    selectedActionHrids = null,
    { inputsOnly = false } = {}
) {
    const normalizedSkill = skillName.toLowerCase();
    const isGathering = GATHERING_SKILLS.includes(normalizedSkill);
    const isProduction = PRODUCTION_SKILLS.includes(normalizedSkill);
    if (!isGathering && !isProduction) return false;

    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return false;

    const concentration = getDrinkConcentration(dataManager.getEquipment(), gameData.itemDetailMap || {});
    const maxBonus = maxSkillTeaBonus(normalizedSkill, gameData.itemDetailMap || {}, concentration);
    const { available: actions } = getActionsForSkill(normalizedSkill, playerLevel, selectedActionHrids, maxBonus);
    // The equipment ranking this speaks for is scored with no drinks (scoreEquipmentSetup)
    const artisan = { type: SKILL_TO_ACTION_TYPE[normalizedSkill], bonus: 0 };
    if (inputsOnly) return !isGathering && actions.some((action) => actionHasUnpricedInputs(action, artisan));
    const context = {};
    return actions.some((action) => actionHasUnpricedMaterials(action, isGathering, gameData, { artisan, context }));
}

/**
 * Whether a production action consumes something with no Buy-side price: an input or its upgrade item.
 * @param {Object} actionDetails - Action details
 * @param {{type: string, bonus: number}|null} artisan - From {@link scoredArtisan}
 * @returns {boolean}
 */
function actionHasUnpricedInputs(actionDetails, artisan) {
    // A crafted upgrade item is priced by its craft bill, whatever its own listing says
    const upgradeCraft = craftedUpgrade(actionDetails, artisan);
    if (upgradeCraft?.partial) return true;
    const consumed = [
        upgradeCraft ? null : actionDetails.upgradeItemHrid,
        ...(actionDetails.inputItems || []).map((i) => i.itemHrid),
    ];
    return consumed.some((itemHrid) => {
        if (!itemHrid) return false;
        const info = inputBuyPrice(itemHrid, artisan);
        return info.price === null || info.estimated;
    });
}

/**
 * The gold an hour of a set of actions: that of the most profitable one, which is the one a player after gold runs.
 *
 * Never an average over the profitable ones. Which those are depends on the setup, so an item that tips one more action
 * into a small profit would drag the average down and rank below a worse item. The best of the same actions can only
 * rise when a setup gets better.
 *
 * An unpriced input counts as free, which reads high, so such an action is picked only when every action has one. An
 * unpriced product only leaves value out: its action competes with what is known.
 * @param {Array<{action: Object, gold: number, inputUnpriced: boolean}>} scored - Every action that can start
 * @returns {{gold: number, action: Object|null}} `gold` is 0 when nothing earns; `action` is then null
 */
function bestActionGold(scored) {
    const priced = scored.filter((row) => !row.inputUnpriced);
    let best = null;
    for (const row of priced.length ? priced : scored) {
        if (row.gold > (best?.gold ?? 0)) best = row;
    }
    return { gold: best?.gold ?? 0, action: best?.action ?? null };
}

/**
 * Whether a gathering action's Processing outcome would be sold as an item with no price data. Only a
 * combination with a Processing chance above 0 ever sells it, so unlike the rest of
 * {@link actionHasUnpricedMaterials} this depends on the tea combination.
 * @param {Object} actionDetails - Gathering action details
 * @param {Object} gameData - Full game data
 * @returns {boolean}
 */
export function actionProcessedOutputUnpriced(actionDetails, gameData) {
    return (actionDetails.dropTable || []).some((drop) => {
        const processedData = findProcessingConversion(drop.itemHrid, gameData);
        if (!processedData || processedData.outputItemHrid === '/items/coin') return false;
        const info = getItemPriceInfo(processedData.outputItemHrid, { context: 'profit', side: 'sell' });
        return info.price === null || info.estimated;
    });
}

export function actionHasUnpricedMaterials(
    actionDetails,
    isGathering,
    gameData,
    { skipProcessing = false, artisan = null, context = {} } = {}
) {
    const isPriced = (itemHrid, side) => {
        if (itemHrid === '/items/coin') return true;
        const info = side === 'buy' ? searchBuyPrice(context, itemHrid, artisan) : searchSellPrice(context, itemHrid);
        return info.price !== null && !info.estimated;
    };

    // Both gold scorers also add calculateBonusRevenue (essence / rare drop tables), so an
    // unpriced bonus drop makes the figure a guess exactly like an unpriced material. Whether a
    // price exists does not depend on rate or gear, so score one action per hour on empty gear;
    // a drop with no chance (per-action count of 0) can never contribute and is not flagged.
    const dropsUnpriced = (action) => {
        if (!action.essenceDropTable?.length && !action.rareDropTable?.length) return false;
        const drops = calculateBonusRevenue(action, 1, new Map(), gameData?.itemDetailMap || {})?.bonusDrops || [];
        // A container (taxExempt) valued from only some of its contents keeps a positive EV and no
        // missingPrice; the expected-value calculator records how many contents it left out
        const containerPartlyUnpriced = (hrid) =>
            (expectedValueCalculator()?.containerMissingCounts?.get(hrid) || 0) > 0;
        return drops.some(
            (drop) =>
                drop.dropsPerHour > 0 &&
                (drop.missingPrice ||
                    (drop.taxExempt ? containerPartlyUnpriced(drop.itemHrid) : !isPriced(drop.itemHrid, 'sell')))
        );
    };
    // What crafting the upgrade item drops is in the figure too
    const bonusDropUnpriced = () =>
        [
            actionDetails,
            ...(isGathering ? [] : searchUpgradeChain(context, actionDetails, artisan).map(({ action }) => action)),
        ].some((action) => remembered(context, 'dropsUnpriced', action, () => dropsUnpriced(action)));

    if (isGathering) {
        for (const drop of actionDetails.dropTable || []) {
            if (!isPriced(drop.itemHrid, 'sell')) return true;
            if (skipProcessing) continue;
            const processedData = findProcessingConversion(drop.itemHrid, gameData);
            if (processedData && !isPriced(processedData.outputItemHrid, 'sell')) return true;
        }
        return bonusDropUnpriced();
    }

    const upgradeCraft = craftedUpgrade(actionDetails, artisan);
    if (upgradeCraft?.partial) return true;
    if (!upgradeCraft && actionDetails.upgradeItemHrid && !isPriced(actionDetails.upgradeItemHrid, 'buy')) return true;
    for (const input of actionDetails.inputItems || []) {
        if (!isPriced(input.itemHrid, 'buy')) return true;
    }
    for (const output of actionDetails.outputItems || []) {
        if (!isPriced(output.itemHrid, 'sell')) return true;
    }
    return bonusDropUnpriced();
}

/**
 * Get all actions for a skill that the player can do
 * @param {string} skillName - Skill name
 * @param {number} playerLevel - Player's skill level
 * @returns {Array<Object>} Array of action details
 */
/**
 * Get all actions for a skill, separating available from excluded
 * @param {string} skillName - Skill name
 * @param {number} playerLevel - Player's skill level
 * @returns {Object} { available: [], excluded: [] } with exclusion reasons
 */
function getActionsForSkill(skillName, playerLevel, selectedActionHrids = null, skillBonus = 0) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return { available: [], excluded: [] };

    const actionType = SKILL_TO_ACTION_TYPE[skillName.toLowerCase()];
    if (!actionType) return { available: [], excluded: [] };

    const available = [];
    const excluded = [];

    for (const [hrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.type !== actionType) continue;
        if (selectedActionHrids && !selectedActionHrids.has(hrid)) continue;

        const requiredLevel = action.levelRequirement?.level || 1;
        if (Math.floor(playerLevel + skillBonus) >= requiredLevel) {
            available.push(action);
        } else {
            excluded.push({ action, reason: 'level', requiredLevel });
        }
    }

    return { available, excluded };
}

/**
 * Get all actions for a skill for display purposes, including level-locked ones.
 * Sorted by the game's own sortIndex (the convention the combat zone dropdown already uses)
 * rather than level+name: actions sharing a level requirement are not alphabetical in the
 * game's own list, so level+name reordered them against what the player sees in-game.
 * @param {string} skillName
 * @param {number} playerLevel
 * @returns {Array<{ hrid, name, requiredLevel, available, sortIndex }>} Sorted by sortIndex
 */
export function getSkillActionsForDisplay(skillName, playerLevel, equipment = dataManager.getEquipment()) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.actionDetailMap) return [];

    const actionType = SKILL_TO_ACTION_TYPE[skillName.toLowerCase()];
    if (!actionType) return [];

    const maxBonus = maxSkillTeaBonus(
        skillName.toLowerCase(),
        gameData.itemDetailMap || {},
        getDrinkConcentration(equipment, gameData.itemDetailMap || {})
    );
    const result = [];
    for (const [hrid, action] of Object.entries(gameData.actionDetailMap)) {
        if (action.type !== actionType) continue;
        const requiredLevel = action.levelRequirement?.level || 1;
        result.push({
            hrid,
            name: action.name,
            requiredLevel,
            available: Math.floor(playerLevel + maxBonus) >= requiredLevel,
            requiresTea: playerLevel < requiredLevel && Math.floor(playerLevel + maxBonus) >= requiredLevel,
            sortIndex: action.sortIndex ?? 0,
        });
    }
    return result.sort((a, b) => a.sortIndex - b.sortIndex || a.name.localeCompare(b.name));
}

/**
 * Calculate tea consumption cost per hour for a tea combination
 * Uses the same pricing logic as the tile calculation
 *
 * A tea with no real book price (`getItemPriceInfo` reports `null` or an
 * `estimated` value-map figure, the same "not a quote anybody would trade
 * at" bar `actionHasUnpricedMaterials` holds action items to) still gets
 * charged at `getItemPrice(...) || 0`, i.e. free — matching the tile
 * calculators' own numeric convention for an unpriced item. `hasMissingPrices`
 * says so, rather than letting a combo that leans on a free-looking tea win
 * the gold ranking with no indication the number rests on a guess.
 *
 * @param {Array<string>} teaHrids - Array of tea item HRIDs
 * @param {number} drinkConcentration - Drink concentration as decimal
 * @returns {{ total: number, breakdown: Array<{hrid: string, name: string, unitsPerHour: number, unitPrice: number, costPerHour: number, unpriced: boolean}>, hasMissingPrices: boolean }}
 */
function calculateTeaCostPerHour(teaHrids, drinkConcentration) {
    const gameData = dataManager.getInitClientData();
    const drinksPerHour = calculateDrinksPerHour(drinkConcentration);
    const breakdown = [];
    let total = 0;
    let hasMissingPrices = false;

    for (const teaHrid of teaHrids) {
        // Use getItemPrice with 'profit' context and 'buy' side to match tile calculation
        const priceInfo = getItemPriceInfo(teaHrid, { context: 'profit', side: 'buy' });
        if (priceInfo.price === null || priceInfo.estimated) hasMissingPrices = true;
        const unitPrice = priceInfo.price || 0;
        const costPerHour = unitPrice * drinksPerHour;
        const name = gameData?.itemDetailMap?.[teaHrid]?.name || teaHrid;
        // A custom price of 0 is a price; only a tea with none at all leaves its cost out of the total
        const unpriced = priceInfo.price === null;
        breakdown.push({ hrid: teaHrid, name, unitsPerHour: drinksPerHour, unitPrice, costPerHour, unpriced });
        total += costPerHour;
    }

    return { total, breakdown, hasMissingPrices };
}

/**
 * Get other efficiency sources (non-tea)
 *
 * ## The house override
 *
 * With no `houseRoomLevels` this reads the character's own rooms and is the
 * path every existing caller takes, unchanged. Passed a level map, it answers
 * the question the live reader cannot — "what would this be with the Kitchen a
 * level higher" — and answers it from each room's own `actionBuffs` and
 * `globalBuffs` rather than the `level × 1.5` shorthand below. That matters
 * twice over: the shorthand credits *every* buff a room tagged for the action
 * type has as efficiency (the Observatory's action speed included), and an
 * override only means anything when it is differenced against a baseline
 * computed the same way. Callers ranking an upgrade should therefore pass the
 * character's current levels for the baseline too, not omit the option.
 *
 * @param {string} actionType - Action type HRID
 * @param {Map<string, number>|Object<string, number>|null} [houseRoomLevels] - House room
 *   levels to model instead of the character's own
 * @returns {Object} Other efficiency values. `houseSpeed` is a ratio and
 *   `houseWisdomDelta` a percentage *difference* from what the character's real
 *   rooms already grant — both are 0 unless an override is in play.
 */
function getOtherEfficiencySources(actionType, houseRoomLevels = null) {
    const _equipment = dataManager.getEquipment();
    const houseRoomsMap = dataManager.getHouseRooms();
    const houseRooms = houseRoomsMap ? Array.from(houseRoomsMap.values()) : [];
    const gameData = dataManager.getInitClientData();

    const result = {
        house: 0,
        houseSpeed: 0,
        houseWisdomDelta: 0,
        equipment: 0,
        community: 0,
        achievement: 0,
        wisdom: 0,
        gathering: 0,
        personal: 0,
        personalSpeed: 0,
        personalGourmet: 0,
        personalProcessing: 0,
        guild: 0,
        guildSpeed: 0,
    };

    if (!gameData) return result;

    // Seal (personal) and guild buffs: the same sources getActionEfficiencyContext and
    // calculateActionStats count, so a combo scored here matches the action panel's figure
    result.personal = dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/efficiency') * 100;
    result.personalSpeed = dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/action_speed');
    // Gourmet and Processing scrolls or seals add to the tea and talisman chance the way the action tile stacks them
    result.personalGourmet = dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/gourmet');
    result.personalProcessing = dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/processing');
    for (const buff of dataManager.characterData?.guildActionTypeBuffsMap?.[actionType] || []) {
        const boost = (buff.flatBoost || 0) + (buff.ratioBoost || 0);
        if (buff.typeHrid === '/buff_types/efficiency') result.guild += boost * 100;
        if (buff.typeHrid === '/buff_types/action_speed') result.guildSpeed += boost;
    }

    // House efficiency
    if (houseRoomLevels) {
        // Hypothetical rooms: the buff model, per the doc comment above.
        const detailMap = gameData.houseRoomDetailMap;
        const asked = houseBuffTotalsForLevels(houseRoomLevels, actionType, detailMap);
        // Wisdom is already in the character's experience multiplier from their
        // real rooms, so only the difference may be applied on top — adding the
        // whole hypothetical total would count the rooms they already own twice.
        const actual = new Map();
        for (const [hrid, room] of houseRoomsMap || []) actual.set(room.houseRoomHrid || hrid, room.level || 0);
        const owned = houseBuffTotalsForLevels(actual, actionType, detailMap);

        result.house = asked.efficiency * 100;
        result.houseSpeed = asked.actionSpeed;
        result.houseWisdomDelta = (asked.wisdom - owned.wisdom) * 100;
    } else if (houseRooms) {
        for (const room of houseRooms) {
            const roomDetail = gameData.houseRoomDetailMap?.[room.houseRoomHrid];
            if (roomDetail?.usableInActionTypeMap?.[actionType]) {
                result.house += (room.level || 0) * 1.5;
            }
        }
    }

    // Community efficiency buff - use production_efficiency for production skills
    // Match the tile's calculation from profit-calculator.js
    const isProductionType = PRODUCTION_SKILLS.some((skill) => actionType.includes(skill));
    const communityBuffType = isProductionType
        ? '/community_buff_types/production_efficiency'
        : '/community_buff_types/efficiency';
    const communityEffLevel = dataManager.getCommunityBuffLevel(communityBuffType);
    if (communityEffLevel) {
        // Get buff definition from game data for accurate calculation
        const buffDef = gameData.communityBuffTypeDetailMap?.[communityBuffType];
        if (buffDef?.usableInActionTypeMap?.[actionType] && buffDef?.buff) {
            // Formula: flatBoost + (level - 1) × flatBoostLevelBonus
            const baseBonus = (buffDef.buff.flatBoost || 0) * 100;
            const levelBonus = (communityEffLevel - 1) * (buffDef.buff.flatBoostLevelBonus || 0) * 100;
            result.community = baseBonus + levelBonus;
        } else {
            // Fallback to old formula if buff doesn't apply to this action
            result.community = 0;
        }
    }

    // Gathering quantity from everything but teas and equipment, which the callers add for the
    // combo and the gear they are scoring: the community buff (strength and skills from the
    // game's own definition), achievement tiers and a Seal of Gathering — the same non-tea,
    // non-gear sources getActionEfficiencyContext stacks for the action panel's figure
    result.gathering =
        getCommunityGatheringQuantity(actionType) +
        dataManager.getAchievementBuffFlatBoost(actionType, '/buff_types/gathering') +
        dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/gathering');

    // Community wisdom buff
    const communityWisdomLevel = dataManager.getCommunityBuffLevel('/community_buff_types/experience');
    if (communityWisdomLevel) {
        result.wisdom = 20 + (communityWisdomLevel - 1) * 0.5;
    }

    // Achievement buffs
    result.achievement = dataManager.getAchievementBuffFlatBoost(actionType, '/buff_types/efficiency') * 100;

    // Equipment efficiency (simplified - would need full parser for accuracy)
    // For now, we'll skip this as it requires more complex parsing

    return result;
}

/**
 * Find optimal tea combination for a skill and goal
 * @param {string} skillName - Skill name (e.g., 'Milking')
 * @param {string} goal - 'xp' or 'gold'
 * @param {string|null} locationName - Optional location name to filter actions (e.g., "Silly Cow Valley")
 * @param {string|null} actionNameFilter - Optional action name to restrict optimization to a single action
 * @param {number|null} playerLevelOverride - Planned level; null uses the live character level
 * @param {{collectAll?: boolean, teaSetGoal?: string, includeEmpty?: boolean}|null} options - `collectAll` adds `evaluatedAll`
 *   (every scored combination, not just the top five); `teaSetGoal` picks which goal's tea list is
 *   enumerated, so an XP pass and a gold pass can score the identical set of combinations
 * @returns {Object} Optimization result
 */
export function findOptimalTeas(
    skillName,
    goal,
    locationName = null,
    actionNameFilter = null,
    constraints = null,
    alchemyContext = null,
    equipmentOverride = null,
    selectedActionHrids = null,
    playerLevelOverride = null,
    options = null
) {
    const normalizedSkill = skillName.toLowerCase();
    const isGathering = GATHERING_SKILLS.includes(normalizedSkill);
    const isProduction = PRODUCTION_SKILLS.includes(normalizedSkill);

    if (!isGathering && !isProduction) {
        return { error: `Unknown skill: ${skillName}` };
    }

    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) {
        return { error: 'Game data not loaded' };
    }
    if (
        normalizedSkill === 'alchemy' &&
        alchemyContext &&
        !isAlchemyContextApplicable(alchemyContext, gameData.itemDetailMap)
    ) {
        return { error: 'This item cannot perform the selected Alchemy action.' };
    }

    // Get player's skill level
    const skills = dataManager.getSkills();
    const skillHrid = `/skills/${normalizedSkill}`;
    let playerLevel = Number.isFinite(playerLevelOverride) && playerLevelOverride >= 1 ? playerLevelOverride : 1;
    if (playerLevelOverride == null || !Number.isFinite(playerLevelOverride) || playerLevelOverride < 1) {
        for (const skill of skills || []) {
            if (skill.skillHrid === skillHrid) {
                playerLevel = skill.level;
                break;
            }
        }
    }

    // Get drink concentration
    const equipment = equipmentOverride ?? dataManager.getEquipment();
    const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);

    // Get relevant teas and generate combinations
    const relevantTeas = getRelevantTeas(normalizedSkill, options?.teaSetGoal || goal);
    const drinkSlotCount = getDrinkSlotCount(equipment, gameData.itemDetailMap);
    const combinations = generateCombinations(
        relevantTeas,
        constraints,
        drinkSlotCount,
        Boolean(options?.includeEmpty)
    );

    // Get actions for this skill (available and excluded)
    // Discover recipes any candidate can unlock, then score each candidate's
    // own skill-unlocked set. Artisan's penalty is still checked per action.
    const maxSkillBonus = Math.max(
        0,
        ...combinations.map(
            (combo) =>
                parseTeaBuffs(combo, gameData.itemDetailMap, drinkConcentration).skillLevels[normalizedSkill] || 0
        )
    );
    const actionData = getActionsForSkill(normalizedSkill, playerLevel, selectedActionHrids, maxSkillBonus);
    let actions = actionData.available;
    let excludedActions = actionData.excluded;

    // Filter to specific location if provided (using game data category)
    if (locationName && gameData.actionCategoryDetailMap) {
        // Find the category HRID that matches this location name AND skill
        // Multiple skills can have categories with the same name (e.g., "Material" exists for both Tailoring and Cheesesmithing)
        // So we need to match the skill-specific category path
        let targetCategoryHrid = null;
        const skillPrefix = `/action_categories/${normalizedSkill}/`;

        for (const [categoryHrid, categoryDetail] of Object.entries(gameData.actionCategoryDetailMap)) {
            // Match both the category name AND ensure it's for the correct skill
            if (categoryDetail.name === locationName && categoryHrid.startsWith(skillPrefix)) {
                targetCategoryHrid = categoryHrid;
                break;
            }
        }

        // Filter actions to only those in this category
        if (targetCategoryHrid) {
            // Filter available actions
            actions = actions.filter((action) => action.category === targetCategoryHrid);

            // Also filter excluded actions to same category (so we only show relevant excluded items)
            excludedActions = excludedActions.filter((item) => item.action.category === targetCategoryHrid);
        }
    }

    // Optionally narrow to a single action by name
    if (actionNameFilter) {
        actions = actions.filter((a) => a.name === actionNameFilter);
        excludedActions = excludedActions.filter((item) => item.action.name === actionNameFilter);
    }

    // Check if there are no available actions (even if there are excluded ones)
    if (actions.length === 0) {
        const locationSuffix = locationName ? ` at ${locationName}` : '';
        if (excludedActions.length > 0) {
            const lowestLevel = Math.min(...excludedActions.map((item) => item.requiredLevel));
            return {
                error: `No actions available for ${skillName}${locationSuffix} at level ${playerLevel}. All actions require level ${lowestLevel}+.`,
            };
        } else {
            return { error: `No actions available for ${skillName}${locationSuffix} at level ${playerLevel}` };
        }
    }

    // Get other efficiency sources
    const actionType = SKILL_TO_ACTION_TYPE[normalizedSkill];
    const otherEfficiency = getOtherEfficiencySources(actionType);

    // Equipment gathering quantity, as scoreEquipmentSetup and calculateSkillPerformance add it:
    // how much quantity the gear already gives decides whether a Gathering Tea or an
    // Efficiency Tea is worth more, so leaving it out tilts the recommendation
    if (isGathering) {
        const equipGathering = parseGatheringQuantityBonus(equipment, gameData.itemDetailMap);
        if (equipGathering > 0) otherEfficiency.gathering = (otherEfficiency.gathering || 0) + equipGathering;
    }

    // Score each combination
    const results = [];

    // Create context for calculations
    const calcContext = {
        equipment,
        itemDetailMap: gameData.itemDetailMap,
        // This run's sell prices by item, quoted once however many combinations ask
        priceMemo: new Map(),
    };

    // Whether each action's gold score depends on an unpriced item. A combination changes that only through its
    // Artisan (which decides whether an upgrade item is crafted or bought), so it is worked out once per reduction
    // rather than per combination. Only meaningful for the gold goal: prices reach an XP score only through whether
    // an upgrade item is crafted or bought, never as an amount.
    const unpricedByArtisan = new Map();
    const unpricedActions = (artisan) => {
        if (!unpricedByArtisan.has(artisan.bonus)) {
            const options = { skipProcessing: true, artisan, context: calcContext };
            unpricedByArtisan.set(
                artisan.bonus,
                new Map(
                    actions.map((action) => [
                        action.name,
                        actionHasUnpricedMaterials(action, isGathering, gameData, options),
                    ])
                )
            );
        }
        return unpricedByArtisan.get(artisan.bonus);
    };
    const flagsUnpriced = goal === 'gold' && !alchemyContext;
    const inputUnpricedByArtisan = new Map();
    const inputUnpriced = (action, artisan) => {
        if (isGathering) return false;
        const key = `${action.hrid}|${artisan.bonus}`;
        if (!inputUnpricedByArtisan.has(key)) {
            inputUnpricedByArtisan.set(key, actionHasUnpricedInputs(action, artisan));
        }
        return inputUnpricedByArtisan.get(key);
    };
    // The Processing outcome is sold only by a combination that has a Processing chance, so it is checked per combo
    const processedUnpricedByAction =
        flagsUnpriced && isGathering
            ? new Map(actions.map((action) => [action.name, actionProcessedOutputUnpriced(action, gameData)]))
            : null;

    for (const combo of combinations) {
        const buffs = parseTeaBuffs(combo, gameData.itemDetailMap, drinkConcentration, equipment, actionType);

        // Calculate tea cost per hour for this combo
        const teaCostPerHour = calculateTeaCostPerHour(combo, drinkConcentration);

        let totalScore = 0;
        let profitableCount = 0;
        let hasMissingPrices = false;
        const actionScores = [];
        // What bestActionGold picks from (gold goal, not Alchemy, which scores one item)
        const goldRows = [];
        const processingChance = (buffs.processing || 0) + (otherEfficiency.personalProcessing || 0);
        const artisan = scoredArtisan(actionType, buffs);
        const unpricedByAction = flagsUnpriced ? unpricedActions(artisan) : null;
        // Whether this combination's result for an action depends on an unpriced item (gold goal only)
        const dependsOnUnpriced = (actionName) =>
            Boolean(
                unpricedByAction?.get(actionName) ||
                (processingChance > 0 && processedUnpricedByAction?.get(actionName))
            );

        // Alchemy mode: score the specific item, not all actions
        if (alchemyContext) {
            const actionName = `${alchemyContext.actionType}: ${alchemyContext.itemName || alchemyContext.itemHrid}`;
            let score;
            const actionContext = {
                equipment,
                drinks: combo.filter(Boolean).map((itemHrid) => ({ itemHrid })),
                skills: skillsWithPlannedLevel('/skills/alchemy', playerLevel),
            };
            if (goal === 'xp') {
                // Always score XP with the catalyst this candidate's gold figure used (a catalyst
                // raises success, and failures give 10% XP), so a search, the XP floor and
                // calculateSkillPerformance all read the same setup the same way
                const catalystBonus = calculateAlchemyGoldPerHour(alchemyContext, buffs, actionContext).catalystBonus;
                score = calculateAlchemyXpPerHour(
                    alchemyContext,
                    buffs,
                    playerLevel,
                    otherEfficiency,
                    calcContext,
                    catalystBonus
                );
                totalScore += score;
            } else {
                const goldResult = calculateAlchemyGoldPerHour(alchemyContext, buffs, actionContext);
                score = goldResult.profitPerHour;
                if (goldResult.hasMissingPrice) hasMissingPrices = true;
                if (score > 0) {
                    totalScore += score;
                    profitableCount++;
                }
            }
            actionScores.push({ action: actionName, score });
        } else {
            for (const action of actions) {
                let score = 0;
                // A combo suggesting Artisan Tea is exactly the case that can block the
                // action it is being scored for: the Action Level buff raises the start
                // requirement; the shared action universe includes tea-unlocked recipes
                // (see getActionsForSkill). A combo that would not let the action
                // start scores it 0 rather than crediting a rate the game would refuse.
                const canStart = canStartAction({
                    requiredLevel: action.levelRequirement?.level || 1,
                    skillLevel: playerLevel,
                    teaSkillLevelBonus: buffs.skillLevels[normalizedSkill] || 0,
                    actionLevelBonus: buffs.actionLevel,
                });
                // The doubled outcome (Invigoration) can raise the requirement past the level: it scores 0 there
                const gate = outcomeCanStart(action, playerLevel, normalizedSkill);

                if (canStart && goal === 'xp') {
                    score = calculateXpPerHour(action, buffs, playerLevel, otherEfficiency, calcContext, gate);
                    totalScore += score;
                } else if (canStart && isGathering) {
                    score = mixScores(buffs, (b) =>
                        gate(b)
                            ? calculateGatheringGoldPerHour(
                                  action,
                                  b,
                                  playerLevel,
                                  otherEfficiency,
                                  gameData,
                                  calcContext
                              )
                            : 0
                    );
                    // Deduct tea costs from gold score
                    score -= teaCostPerHour.total;
                    goldRows.push({ action, gold: score, inputUnpriced: inputUnpriced(action, artisan) });
                    if (score > 0) {
                        totalScore += score;
                        profitableCount++;
                    }
                    // Flagged even when the unpriced item made the action a loss: the combo's result depends on it
                    if (dependsOnUnpriced(action.name)) hasMissingPrices = true;
                } else if (canStart) {
                    score = calculateProductionGoldPerHour(
                        action,
                        buffs,
                        playerLevel,
                        otherEfficiency,
                        calcContext,
                        gate
                    );
                    // Deduct tea costs from gold score
                    score -= teaCostPerHour.total;
                    goldRows.push({ action, gold: score, inputUnpriced: inputUnpriced(action, artisan) });
                    if (score > 0) {
                        totalScore += score;
                        profitableCount++;
                    }
                    // Flagged even when the unpriced item made the action a loss: the combo's result depends on it
                    if (dependsOnUnpriced(action.name)) hasMissingPrices = true;
                }

                actionScores.push({
                    action: action.name,
                    score,
                    ...(unpricedByAction ? { hasMissingPrices: dependsOnUnpriced(action.name) } : {}),
                });
            }
        }

        // The combo's own tea cost is subtracted from every counted action's score, so a tea
        // with no real book price (see calculateTeaCostPerHour) is exactly as much of a "this
        // number rests on a guess" case as an unpriced action material — but only when the combo
        // actually counted for something; a wholly unprofitable combo does not become the pick.
        if (goal === 'gold' && profitableCount > 0 && teaCostPerHour.hasMissingPrices) hasMissingPrices = true;

        // Average XP over this combo's skill-unlocked recipes, including zero
        // for any Artisan blocks. A hypothetical Ultra on another combo must not
        // dilute this one's rates. This matches calculateSkillPerformance.
        const skillUnlockedCount = actions.filter((action) =>
            canStartAction({
                requiredLevel: action.levelRequirement?.level || 1,
                skillLevel: playerLevel,
                teaSkillLevelBonus: buffs.skillLevels[normalizedSkill] || 0,
            })
        ).length;
        const bestGold = flagsUnpriced ? bestActionGold(goldRows) : null;

        results.push({
            teas: combo,
            totalScore,
            // Gold: the best action's own (see bestActionGold). XP: the average
            avgScore: bestGold ? bestGold.gold : totalScore / (alchemyContext ? 1 : skillUnlockedCount || 1),
            bestActionName: bestGold?.action?.name ?? null,
            actionScores,
            buffs,
            teaCostPerHour,
            profitableCount, // Track how many actions are profitable
            hasMissingPrices, // Whether any counted action's score relies on an unpriced item
        });
    }

    // Sort by avgScore, the figure every caller headlines ("Gold/hr", "XP/hr": tea-recommendation.js,
    // skilling-optimizer-ui.js), never totalScore: a sum could pick a combo that makes more actions marginally
    // profitable over one whose best action earns more. For XP it is the average over each combo's skill-unlocked
    // set, with Artisan-blocked recipes still counted as zero.
    // A combination whose result depends on an unpriced item ranks after every fully priced one; each group
    // keeps its own order (Array.prototype.sort is stable).
    results.sort((a, b) => Number(a.hasMissingPrices) - Number(b.hasMissingPrices) || b.avgScore - a.avgScore);

    // Get tea names for display
    const getTeaName = (hrid) => gameData.itemDetailMap[hrid]?.name || hrid;

    // Format excluded actions for display
    const excludedForDisplay = excludedActions
        .map((item) => ({
            action: item.action.name,
            reason: item.reason,
            requiredLevel: item.requiredLevel,
        }))
        .sort((a, b) => a.requiredLevel - b.requiredLevel);

    // Handle case where no actions are available (all excluded by level)
    if (results.length === 0 || !results[0]) {
        return {
            optimal: null,
            isConsistent: false,
            skill: skillName,
            goal,
            playerLevel,
            drinkConcentration,
            otherEfficiency,
            actionsEvaluated: 0,
            profitableActionsCount: 0,
            combinationsEvaluated: combinations.length,
            ...(options?.collectAll ? { evaluatedAll: [] } : {}),
            allResults: [],
            excludedActions: excludedForDisplay,
            teaCostPerHour: { total: 0, breakdown: [] },
        };
    }

    // Check if top result is consistent across all actions
    const topResult = results[0];
    const isConsistent = topResult.actionScores.every((as, _i, _arr) => {
        return as.score > 0;
    });

    return {
        optimal: {
            teas: topResult.teas.map((hrid) => ({
                hrid,
                name: getTeaName(hrid),
            })),
            totalScore: topResult.totalScore,
            avgScore: topResult.avgScore,
            // The action the gold figure is for; null for XP, Alchemy, or when nothing earns
            bestActionName: topResult.bestActionName,
            actionScores: topResult.actionScores,
            buffs: topResult.buffs, // Include for UI debugging
            profitableCount: topResult.profitableCount, // How many actions are profitable
            // True when a counted action's gold score relies on at least one item with no
            // price data (treated as free/worthless per calculateGatheringGoldPerHour /
            // calculateProductionGoldPerHour's "match the tile calculation" convention) — a
            // caller should present this recommendation's gold number as uncertain rather than
            // definitive when true.
            hasMissingPrices: topResult.hasMissingPrices || false,
        },
        isConsistent,
        skill: skillName,
        goal,
        playerLevel,
        // An XP score that counts crafting an action's upgrade item, as its gold score does
        countsUpgradeCrafts: calcContext.countsUpgradeCrafts === true,
        drinkConcentration,
        otherEfficiency,
        actionsEvaluated: alchemyContext ? 1 : actions.length,
        profitableActionsCount: topResult.profitableCount, // For display in stats
        combinationsEvaluated: combinations.length,
        ...(options?.collectAll
            ? {
                  // Every scored combination, signed: the single-action score keeps a loss as a loss
                  // (totalScore/avgScore floor a gold loss at 0), and `unpriced` is the combo's own
                  // flag: an unpriced action input or a tea with no real book price
                  evaluatedAll: results.map((r) => ({
                      teas: r.teas,
                      names: r.teas.map(getTeaName),
                      score: r.actionScores[0]?.score ?? 0,
                      unpriced: Boolean(
                          (alchemyContext ? r.hasMissingPrices : r.actionScores[0]?.hasMissingPrices) ||
                          r.teaCostPerHour?.hasMissingPrices
                      ),
                  })),
              }
            : {}),
        allResults: results.slice(0, 5).map((r) => ({
            teas: r.teas.map(getTeaName),
            avgScore: r.avgScore,
            teaCostPerHour: r.teaCostPerHour,
            hasMissingPrices: r.hasMissingPrices,
        })),
        excludedActions: excludedForDisplay, // Actions excluded due to level
        // Include top result's tea cost for debug
        teaCostPerHour: topResult.teaCostPerHour,
    };
}

const XP_FLOOR_MIN_PERCENT = 50;
const XP_FLOOR_MAX_PERCENT = 100;
const XP_FLOOR_DEFAULT_PERCENT = 95;

/**
 * Clamp an XP-floor percentage to the supported range; anything unusable falls back to the default.
 * @param {*} value
 * @returns {number}
 */
export function normalizeXpFloorPercent(value) {
    const n = Number(value);
    if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return XP_FLOOR_DEFAULT_PERCENT;
    return Math.min(XP_FLOOR_MAX_PERCENT, Math.max(XP_FLOOR_MIN_PERCENT, n));
}

const teaComboKey = (teas) => [...teas].sort().join('|');

/**
 * Pick the best-gold tea combination that keeps at least `floorPercent` of the best XP/hr.
 * Pure: takes already-scored candidates, so a percentage change only re-filters them.
 *
 * Outcomes (`status`): 'none' (no candidates), 'no-xp' (best XP/hr is not above 0), 'no-gold' (no
 * qualifying candidate has a finite gold figure), 'same' (the top-XP setup is also the best
 * qualifying one), 'ok' (a different setup qualifies and trades some XP for gold).
 * Unpriced candidates are only chosen when every qualifying candidate is unpriced.
 * @param {Array<{teas: string[], names?: string[], xp: number, gold: number, unpriced?: boolean}>} candidates
 * @param {number} floorPercent
 * @returns {Object}
 */
export function pickXpFloorChoice(candidates, floorPercent) {
    const floor = normalizeXpFloorPercent(floorPercent);
    const list = (candidates || []).filter((c) => c && Number.isFinite(c.xp));
    if (list.length === 0) return { status: 'none', floorPercent: floor };

    // Highest XP/hr, ties to the better gold, then fewer teas, then a stable key order
    const goldOf = (c) => (Number.isFinite(c.gold) ? c.gold : -Infinity);
    const order = (a, b) =>
        b.xp - a.xp ||
        goldOf(b) - goldOf(a) ||
        a.teas.length - b.teas.length ||
        teaComboKey(a.teas).localeCompare(teaComboKey(b.teas));
    const baseline = [...list].sort(order)[0];
    if (!(baseline.xp > 0)) return { status: 'no-xp', floorPercent: floor, baseline };

    const threshold = baseline.xp * (floor / 100) * (1 - 1e-9);
    const eligible = list.filter((c) => c.xp >= threshold && Number.isFinite(c.gold));
    if (eligible.length === 0) return { status: 'no-gold', floorPercent: floor, baseline };

    const priced = eligible.filter((c) => !c.unpriced);
    const pool = priced.length > 0 ? priced : eligible;
    const pick = [...pool].sort((a, b) => b.gold - a.gold || order(a, b))[0];

    const base = { floorPercent: floor, baseline, pick };
    if (teaComboKey(pick.teas) === teaComboKey(baseline.teas)) return { status: 'same', ...base };
    return {
        status: 'ok',
        ...base,
        xpRetainedPercent: (pick.xp / baseline.xp) * 100,
        goldDelta: Number.isFinite(baseline.gold) ? pick.gold - baseline.gold : null,
    };
}

/**
 * For one action, score every legal tea combination on XP/hr and on net gold/hr (the same scoring
 * findOptimalTeas uses, over one shared combination set) and apply the XP floor.
 * Needs a single action (an action name or an Alchemy context); otherwise 'not-single-action'.
 * @param {string} skillName
 * @param {Object} params
 * @param {string|null} [params.locationName]
 * @param {string|null} [params.actionName]
 * @param {Object|null} [params.constraints] - { pinned, banned } sets, applied to both passes
 * @param {Object|null} [params.alchemyContext]
 * @param {number|string} [params.floorPercent]
 * @param {number|null} [params.playerLevel]
 * @returns {Object} pickXpFloorChoice result, or status 'error' / 'not-single-action'
 */
export function findXpFloorChoice(skillName, params = {}) {
    const { locationName = null, actionName = null, constraints = null, alchemyContext = null } = params;
    if (!actionName && !alchemyContext) return { status: 'not-single-action' };
    const run = (goal) =>
        findOptimalTeas(
            skillName,
            goal,
            locationName,
            actionName,
            constraints,
            alchemyContext,
            null,
            null,
            params.playerLevel ?? null,
            { collectAll: true, teaSetGoal: 'gold', includeEmpty: true }
        );
    const xpPass = run('xp');
    const goldPass = run('gold');
    const failed = xpPass.error ? xpPass : goldPass.error ? goldPass : null;
    if (failed) return { status: 'error', error: failed.error };
    if (!xpPass.optimal) return { status: 'none', floorPercent: normalizeXpFloorPercent(params.floorPercent) };
    if (!alchemyContext && (xpPass.actionsEvaluated !== 1 || goldPass.actionsEvaluated !== 1)) {
        return { status: 'not-single-action' };
    }

    const goldByKey = new Map((goldPass.evaluatedAll || []).map((r) => [teaComboKey(r.teas), r]));
    const candidates = [];
    for (const r of xpPass.evaluatedAll || []) {
        const g = goldByKey.get(teaComboKey(r.teas));
        if (!g) continue;
        candidates.push({ teas: r.teas, names: r.names, xp: r.score, gold: g.score, unpriced: g.unpriced });
    }
    return pickXpFloorChoice(candidates, params.floorPercent);
}

/**
 * Read an Alchemy queue item's item HRID and enhancement level from the game's compound hash.
 * @param {string} hash
 * @returns {{itemHrid: string|null, enhancementLevel: number}}
 */
function parseAlchemyItemHash(hash) {
    if (!hash) return { itemHrid: null, enhancementLevel: 0 };
    const parts = hash.split('::');
    const itemHrid = parts.find((part) => part.startsWith('/items/')) || null;
    const parsedLevel = Number.parseInt(parts[parts.length - 1], 10);
    return { itemHrid, enhancementLevel: Number.isFinite(parsedLevel) ? parsedLevel : 0 };
}

/**
 * Resolve the Alchemy item/action the character is actually running. Queue position is determined
 * by the shared game-order helper, not by array position or an Alchemy-only search.
 * @returns {{actionType: string, itemHrid: string, enhancementLevel: number}|null}
 */
export function resolveActiveAlchemyItemContext() {
    const action = runningAction(dataManager.getCurrentActions?.() || []);
    if (!action?.actionHrid?.startsWith('/actions/alchemy/')) return null;

    const actionType = action.actionHrid.replace('/actions/alchemy/', '');
    if (!['coinify', 'decompose', 'transmute', 'unrefine'].includes(actionType)) return null;

    const { itemHrid, enhancementLevel } = parseAlchemyItemHash(action.primaryItemHash);
    return itemHrid ? { actionType, itemHrid, enhancementLevel } : null;
}

/**
 * Find the highest-level item at or below the player's alchemy level for use as a scoring reference.
 * Falls back to the lowest available alchemy item if none are at/below the player's level.
 * @param {number} playerLevel
 * @param {Object} itemDetailMap
 * @returns {string|null}
 */
function getRepresentativeAlchemyItemHrid(playerLevel, itemDetailMap) {
    let bestHrid = null;
    let bestLevel = 0;
    let fallbackHrid = null;
    let fallbackLevel = Infinity;
    for (const [hrid, detail] of Object.entries(itemDetailMap)) {
        if (!Array.isArray(detail.alchemyDetail?.decomposeItems) || !detail.itemLevel) continue;
        if (detail.itemLevel <= playerLevel) {
            if (detail.itemLevel > bestLevel) {
                bestLevel = detail.itemLevel;
                bestHrid = hrid;
            }
        } else if (detail.itemLevel < fallbackLevel) {
            fallbackLevel = detail.itemLevel;
            fallbackHrid = hrid;
        }
    }
    return bestHrid ?? fallbackHrid;
}

/**
 * Score a hypothetical equipment setup for a skill and goal with zero tea buffs.
 * Used by the skilling optimizer to rank equipment candidates per slot independently of teas.
 * @param {string} skillName
 * @param {string} goal - 'xp' or 'gold'
 * @param {Map} equipment - Map<itemLocationHrid, { itemHrid, enhancementLevel }>
 * @param {number} playerLevel
 * @returns {number} Average XP/hr across available actions, or the best one's Gold/hr (see bestActionGold)
 */
export function scoreEquipmentSetup(
    skillName,
    goal,
    equipment,
    playerLevel,
    selectedActionHrids = null,
    teaHrids = [],
    alchemyContext = null
) {
    const normalizedSkill = skillName.toLowerCase();
    const isGathering = GATHERING_SKILLS.includes(normalizedSkill);
    const isProduction = PRODUCTION_SKILLS.includes(normalizedSkill);

    if (!isGathering && !isProduction) return 0;

    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return 0;
    if (
        normalizedSkill === 'alchemy' &&
        alchemyContext &&
        !isAlchemyContextApplicable(alchemyContext, gameData.itemDetailMap)
    )
        return 0;

    const actionType = SKILL_TO_ACTION_TYPE[normalizedSkill];
    if (!actionType) return 0;

    const otherEfficiency = getOtherEfficiencySources(actionType);

    // Add equipment gathering quantity bonus — not captured by the standard speed/efficiency parsers
    if (isGathering) {
        const equipGathering = parseGatheringQuantityBonus(equipment, gameData.itemDetailMap);
        if (equipGathering > 0) otherEfficiency.gathering = (otherEfficiency.gathering || 0) + equipGathering;
    }

    let { available: actions } = getActionsForSkill(normalizedSkill, playerLevel, selectedActionHrids);

    const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
    const buffs = parseTeaBuffs(teaHrids, gameData.itemDetailMap, drinkConcentration, equipment);

    // A selection made only of actions a skill tea unlocks has nothing available at the bare level.
    // Callers rank equipment independently of teas (teaHrids is empty), so fall back to the tea reach
    // the action picker offered — the chosen teas' own bonus if they give one, else the best skill tea —
    // and score those actions at that level. Only the level counts: no other tea buff is applied.
    // Whenever any selected action is available bare, this is skipped and scores are unchanged.
    let unlockBonus = 0;
    if (!actions.length) {
        unlockBonus =
            buffs.skillLevels[normalizedSkill] ||
            maxSkillTeaBonus(normalizedSkill, gameData.itemDetailMap, drinkConcentration);
        if (unlockBonus > 0) {
            actions = getActionsForSkill(normalizedSkill, playerLevel, selectedActionHrids, unlockBonus).available;
        }
    }
    if (!actions.length) return 0;
    const emptyBuffs = {
        efficiency: 0,
        wisdom: 0,
        gathering: 0,
        processing: 0,
        artisan: 0,
        gourmet: 0,
        actionLevel: 0,
        alchemySuccess: 0,
        skillLevels: {},
    };

    const calcContext = { equipment, itemDetailMap: gameData.itemDetailMap };
    const actionBuffs =
        unlockBonus > 0 ? { ...emptyBuffs, skillLevels: { [normalizedSkill]: unlockBonus } } : emptyBuffs;

    // Alchemy XP is derived from item level, not from action data — standard calculateXpPerHour
    // always returns 0 for alchemy. Use a dedicated path with a representative item instead —
    // and, for the gold goal, the alchemy profit calculator rather than the XP one: this branch
    // used to return calculateAlchemyXpPerHour regardless of `goal`, so every gold-goal caller
    // (the skilling optimizer's per-slot equipment ranking) was scoring alchemy equipment on
    // XP/hour under a "Gold/hr" label.
    if (normalizedSkill === 'alchemy') {
        const repItemHrid = getRepresentativeAlchemyItemHrid(playerLevel, gameData.itemDetailMap);
        const context =
            alchemyContext ||
            (goal === 'xp' && repItemHrid ? { actionType: 'decompose', itemHrid: repItemHrid } : null);
        if (!context) return 0;
        const actionContext = {
            equipment,
            drinks: teaHrids.filter(Boolean).map((itemHrid) => ({ itemHrid })),
            skills: skillsWithPlannedLevel('/skills/alchemy', playerLevel),
        };
        const goldResult = calculateAlchemyGoldPerHour(context, buffs, actionContext);
        if (goal === 'gold') return goldResult.profitPerHour;
        // A catalyst raises success, and failures give 10% XP, so the XP figure needs the catalyst
        // the gold figure for this setup would use
        return calculateAlchemyXpPerHour(
            context,
            buffs,
            playerLevel,
            otherEfficiency,
            calcContext,
            goldResult.catalystBonus
        );
    }

    if (goal === 'xp') {
        let totalXp = 0;
        for (const action of actions) {
            totalXp += calculateXpPerHour(action, actionBuffs, playerLevel, otherEfficiency, calcContext);
        }
        return totalXp / actions.length;
    }

    const artisan = scoredArtisan(actionType, actionBuffs);
    return bestActionGold(
        actions.map((action) => ({
            action,
            gold: isGathering
                ? calculateGatheringGoldPerHour(
                      action,
                      actionBuffs,
                      playerLevel,
                      otherEfficiency,
                      gameData,
                      calcContext
                  )
                : calculateProductionGoldPerHour(action, actionBuffs, playerLevel, otherEfficiency, calcContext),
            inputUnpriced: !isGathering && actionHasUnpricedInputs(action, artisan),
        }))
    ).gold;
}

/**
 * Get buff description for a tea
 * @param {string} teaHrid - Tea item HRID
 * @returns {string} Human-readable buff description
 */
export function getTeaBuffDescription(teaHrid, drinkConcentration = 0) {
    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return '';

    const itemDetails = gameData.itemDetailMap[teaHrid];
    if (!itemDetails?.consumableDetail?.buffs) return '';

    const dcMultiplier = 1 + drinkConcentration;
    const descriptions = [];

    for (const buff of itemDetails.consumableDetail.buffs) {
        const baseValue = buff.flatBoost || 0;
        const scaledValue = baseValue * dcMultiplier;
        const dcBonus = baseValue * drinkConcentration;

        switch (buff.typeHrid) {
            case '/buff_types/efficiency':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% eff', true));
                break;
            case '/buff_types/wisdom':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% XP', true));
                break;
            case '/buff_types/gathering':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% gathering', true));
                break;
            case '/buff_types/processing':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% processing', true));
                break;
            case '/buff_types/artisan':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% mat savings', true));
                break;
            case '/buff_types/gourmet':
                descriptions.push(formatBuffWithDC(scaledValue * 100, dcBonus * 100, '% extra output', true));
                break;
            case '/buff_types/action_level':
                descriptions.push(formatBuffWithDC(scaledValue, dcBonus, ' action lvl', false));
                break;
            case '/buff_types/alchemy_success': {
                // Catalytic Tea: the game sends this one as a ratioBoost
                const ratio = buff.ratioBoost || 0;
                descriptions.push(
                    formatBuffWithDC(ratio * dcMultiplier * 100, ratio * drinkConcentration * 100, '% success', true)
                );
                break;
            }
            default:
                if (buff.typeHrid.endsWith('_level')) {
                    const skill = buff.typeHrid.match(/\/buff_types\/(\w+)_level/)?.[1];
                    if (skill) {
                        descriptions.push(formatBuffWithDC(scaledValue, dcBonus, ` ${skill}`, false));
                    }
                }
        }
    }

    return descriptions.join(', ');
}

/**
 * Format a buff value with optional drink concentration bonus
 * @param {number} scaledValue - Total value including DC
 * @param {number} dcBonus - Just the DC bonus portion
 * @param {string} suffix - Unit suffix (e.g., '% eff', ' tailoring')
 * @param {boolean} isPercent - Whether to format as percentage
 * @returns {string} Formatted string like "+8.8 tailoring (+.8)"
 */
function formatBuffWithDC(scaledValue, dcBonus, suffix, isPercent) {
    // Format the main value
    const mainFormatted = isPercent
        ? `+${Number.isInteger(scaledValue) ? scaledValue : scaledValue.toFixed(1)}${suffix}`
        : `+${Number.isInteger(scaledValue) ? scaledValue : scaledValue.toFixed(1)}${suffix}`;

    // If no DC bonus, just return the main value
    if (dcBonus === 0) {
        return mainFormatted;
    }

    // Format the DC bonus (with % suffix if percentage)
    const dcFormatted = isPercent
        ? `(+${dcBonus < 1 ? dcBonus.toFixed(1) : dcBonus.toFixed(0)}%)`
        : `(+${dcBonus < 1 ? dcBonus.toFixed(1) : dcBonus.toFixed(0)})`;

    return `${mainFormatted} ${dcFormatted}`;
}

/**
 * Calculate XP/hr and Gold/hr for a specific equipment and tea setup.
 * Unlike scoreEquipmentSetup (which uses empty teas for equipment comparison),
 * this evaluates a real configured setup and returns both metrics.
 * @param {string} skillName
 * @param {Map} equipment - Map<itemLocationHrid, { itemHrid, enhancementLevel }>
 * @param {string[]} teaHrids - Tea item HRIDs (null/empty entries are filtered)
 * @param {number} playerLevel
 * @param {Set<string>|null} selectedActionHrids
 * @param {Object} [options]
 * @param {Map<string, number>|Object<string, number>|null} [options.houseRoomLevels] - Model
 *   these house room levels instead of the character's own, so an upgrade can be scored
 *   before it is bought. Omitted, nothing about this call changes.
 * @param {Object|null} [options.alchemyContext] - Exact Alchemy action and item to score;
 *   otherwise the running action is used before the representative fallback.
 * @param {boolean} [options.useRunningAlchemy] - False skips the running action: a caller that already ruled it out
 * @param {'xp'|'gold'|null} [options.only] - Work out this figure alone (the other reads 0), for a caller scoring many
 *   setups. Alchemy always gets both.
 * @param {Object|null} [options.sharedPrices] - An empty object handed to every call of one run, so what no gear changes
 *   (prices, upgrade chains, what is unpriced) is looked up once. Never keep one across a price or setting change.
 * @param {boolean} [options.goldOfAll] - True when every selected action is going to run (the queue): gold is then the
 *   plain average of all that can start, a loss counted as one, and can be below 0. Otherwise it is the best one's
 * @returns {{ xpPerHour: number, goldPerHour: number, teaCostPerHour: number, goldActionName: string|null }}
 */
export function calculateSkillPerformance(
    skillName,
    equipment,
    teaHrids,
    playerLevel,
    selectedActionHrids = null,
    {
        houseRoomLevels = null,
        alchemyContext = null,
        useRunningAlchemy = true,
        only = null,
        sharedPrices = null,
        goldOfAll = false,
    } = {}
) {
    const normalizedSkill = skillName.toLowerCase();
    const isGathering = GATHERING_SKILLS.includes(normalizedSkill);
    const isProduction = PRODUCTION_SKILLS.includes(normalizedSkill);

    const empty = { xpPerHour: 0, goldPerHour: 0, teaCostPerHour: 0, hasMissingPrices: false };
    if (!isGathering && !isProduction) return empty;
    if (selectedActionHrids !== null && selectedActionHrids.size === 0) return empty;

    const gameData = dataManager.getInitClientData();
    if (!gameData?.itemDetailMap) return empty;
    if (
        normalizedSkill === 'alchemy' &&
        alchemyContext &&
        !isAlchemyContextApplicable(alchemyContext, gameData.itemDetailMap)
    )
        return empty;

    const actionType = SKILL_TO_ACTION_TYPE[normalizedSkill];
    if (!actionType) return empty;

    const filteredTeas = (teaHrids || []).filter(Boolean);
    const drinkConcentration = getDrinkConcentration(equipment, gameData.itemDetailMap);
    const buffs = parseTeaBuffs(filteredTeas, gameData.itemDetailMap, drinkConcentration, equipment, actionType);
    const { available: actions } = getActionsForSkill(
        normalizedSkill,
        playerLevel,
        selectedActionHrids,
        buffs.skillLevels[normalizedSkill] || 0
    );
    if (!actions.length) return empty;

    const otherEfficiency = getOtherEfficiencySources(actionType, houseRoomLevels);
    if (isGathering) {
        const equipGathering = parseGatheringQuantityBonus(equipment, gameData.itemDetailMap);
        if (equipGathering > 0) otherEfficiency.gathering = (otherEfficiency.gathering || 0) + equipGathering;
    }

    const teaCost = calculateTeaCostPerHour(filteredTeas, drinkConcentration);
    const calcContext = { equipment, itemDetailMap: gameData.itemDetailMap };
    if (sharedPrices) {
        // Only the memos no gear reaches; the others are this setup's own
        calcContext.memos = {};
        for (const name of ['buyPrices', 'sellPrices', 'chains', 'dropsUnpriced']) {
            calcContext.memos[name] = sharedPrices[name] ??= new Map();
        }
        sharedPrices.unpriced ??= new Map();
        sharedPrices.inputUnpriced ??= new Map();
    }

    // Alchemy XP and gold are both derived from a representative item rather
    // than from action data — see scoreEquipmentSetup's identical special
    // case. Left to fall through to the generic loop below, calculateXpPerHour
    // always returns 0 for alchemy (it has no experienceGain, by design — see
    // calculateAlchemyXpPerHour's own doc comment) and calculateProductionGoldPerHour
    // ignores buffs.alchemySuccess entirely, so this skill's XP/hr always read
    // as zero and its Gold/hr never reflected a catalytic tea's whole effect.
    if (normalizedSkill === 'alchemy') {
        let itemContext = alchemyContext || (useRunningAlchemy ? resolveActiveAlchemyItemContext() : null);
        if (!itemContext) {
            const repItemHrid = getRepresentativeAlchemyItemHrid(playerLevel, gameData.itemDetailMap);
            if (!repItemHrid) return empty;
            itemContext = { actionType: 'decompose', itemHrid: repItemHrid };
        }
        const actionContext = {
            equipment,
            drinks: filteredTeas.map((itemHrid) => ({ itemHrid })),
            skills: skillsWithPlannedLevel('/skills/alchemy', playerLevel),
        };
        const goldResult = calculateAlchemyGoldPerHour(itemContext, buffs, actionContext);
        // XP uses the catalyst the gold figure was priced with: it raises success, and failures give 10% XP
        const xpPerHour = calculateAlchemyXpPerHour(
            itemContext,
            buffs,
            playerLevel,
            otherEfficiency,
            calcContext,
            goldResult.catalystBonus
        );
        const goldPerHour = goldResult.profitPerHour;
        return {
            xpPerHour: xpPerHour > 0 ? xpPerHour : 0,
            goldPerHour: goldPerHour > 0 ? goldPerHour : 0,
            teaCostPerHour: teaCost.total,
            hasMissingPrices: goldResult.hasMissingPrice || teaCost.hasMissingPrices,
            // Below 0 for an item that loses gold, which goldPerHour shows as 0
            signedGoldPerHour: goldResult.uncappedProfitPerHour ?? goldPerHour,
            // The calculator's own result, for what it sells; null when the action could not be priced
            alchemyProfitData: goldResult.profitData,
            ...(itemContext.volumeCap
                ? {
                      uncappedGoldPerHour: Math.max(0, goldResult.uncappedProfitPerHour),
                      liquidityLimit: goldResult.liquidityLimit,
                      unmeasured: goldResult.unmeasured,
                      assumedCatalyst: goldResult.assumedCatalyst ?? null,
                  }
                : {}),
        };
    }

    let totalXp = 0;
    const goldRows = [];
    let hasMissingPrices = false;
    let blockedActionCount = 0;

    for (const action of actions) {
        // These are the character's actual current teas, not a hypothetical combo — but the
        // same rule applies: Artisan Tea's Action Level buff can block an action the bare
        // skill level would otherwise allow (see getActionsForSkill), and a "current
        // performance" figure for an action that cannot currently be started is not a rate.
        const canStart = canStartAction({
            requiredLevel: action.levelRequirement?.level || 1,
            skillLevel: playerLevel,
            teaSkillLevelBonus: buffs.skillLevels[normalizedSkill] || 0,
            actionLevelBonus: buffs.actionLevel,
        });
        if (!canStart) {
            blockedActionCount++;
            continue;
        }

        const gate = outcomeCanStart(action, playerLevel, normalizedSkill);
        if (only !== 'gold') {
            const xp = calculateXpPerHour(action, buffs, playerLevel, otherEfficiency, calcContext, gate);
            if (xp > 0) {
                totalXp += xp;
            }
        }
        if (only === 'xp') continue;

        const gold =
            (isGathering
                ? mixScores(buffs, (b) =>
                      gate(b)
                          ? calculateGatheringGoldPerHour(
                                action,
                                b,
                                playerLevel,
                                otherEfficiency,
                                gameData,
                                calcContext
                            )
                          : 0
                  )
                : calculateProductionGoldPerHour(action, buffs, playerLevel, otherEfficiency, calcContext, gate)) -
            teaCost.total;
        if (gold > 0 && teaCost.hasMissingPrices) hasMissingPrices = true;
        // Flagged whatever the sign, as findOptimalTeas does: an output nobody prices is what makes the action
        // read as a loss, and the 0 shown for it is then no answer
        const artisan = scoredArtisan(actionType, buffs);
        const known = sharedPrices?.unpriced;
        const key = `${action.hrid}|${artisan.bonus}`;
        const unpriced =
            known?.get(key) ??
            actionHasUnpricedMaterials(action, isGathering, gameData, { artisan, context: calcContext });
        known?.set(key, unpriced);
        if (unpriced) hasMissingPrices = true;

        const inputsKnown = sharedPrices?.inputUnpriced;
        const inputUnpriced = inputsKnown?.get(key) ?? (!isGathering && actionHasUnpricedInputs(action, artisan));
        inputsKnown?.set(key, inputUnpriced);
        goldRows.push({ action, gold, inputUnpriced });
    }

    const best = bestActionGold(goldRows);
    const averageGold = () => goldRows.reduce((sum, row) => sum + row.gold, 0) / (goldRows.length || 1);

    return {
        // Same divisor as findOptimalTeas for these teas: every skill-unlocked
        // action, including zero for recipes blocked by Artisan's action-level buff.
        xpPerHour: totalXp / actions.length,
        goldPerHour: goldOfAll ? averageGold() : best.gold,
        // The action that figure is for; null when nothing earns, or for the average of all
        goldActionName: goldOfAll ? null : (best.action?.name ?? null),
        teaCostPerHour: teaCost.total,
        // See actionHasUnpricedMaterials: true when a runnable action's gold depends on an item with no
        // price data (an input treated as free, an output as worth nothing), counted in goldPerHour or not.
        hasMissingPrices,
        // Actions the drinks' Action Level buff stops from starting: they count as 0 in the XP
        // average above and are left out of the gold, so a caller can say why a figure is low
        blockedActionCount,
        actionsOffered: actions.length,
        // Some action's XP and gold both count crafting its upgrade item
        countsUpgradeCrafts: calcContext.countsUpgradeCrafts === true,
    };
}

export default {
    findOptimalTeas,
    getRelevantTeas,
    getTeaBuffDescription,
    scoreEquipmentSetup,
    getSkillActionsForDisplay,
    calculateSkillPerformance,
};
