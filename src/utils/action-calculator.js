/**
 * Action Calculator
 * Shared calculation logic for action time and efficiency
 * Used by action-time-display.js and quick-input-buttons.js
 */

import dataManager from '../core/data-manager.js';
import { parseEquipmentSpeedBonuses, parseEquipmentEfficiencyBonuses } from './equipment-parser.js';
import {
    parseTeaEfficiency,
    parseTeaEfficiencyBreakdown,
    getDrinkConcentration,
    parseActionLevelBonus,
    parseActionLevelBonusBreakdown,
    parseTeaSkillLevelBonus,
} from './tea-parser.js';
import { calculateHouseEfficiency, calculateHouseActionSpeed } from './house-efficiency.js';
import { getCommunityProductionEfficiency } from './community-buffs.js';
import { stackAdditive } from './efficiency.js';
import { MIN_ACTION_TIME_SECONDS } from './profit-constants.js';
import { resolveActionContext } from './action-context.js';
import { INVIGORATION_ACTION_TYPES, drinkEffectConcentration, drinkOutcomes, mixOutcomes } from './talisman-bonuses.js';

/**
 * Calculate complete action statistics (time + efficiency)
 * @param {Object} actionDetails - Action detail object from game data
 * @param {Object} options - Configuration options
 * @param {Array} options.skills - Character skills array
 * @param {Array} options.equipment - Character equipment array
 * @param {Object} options.itemDetailMap - Item detail map from game data
 * @param {string} options.actionHrid - Action HRID for task detection (optional)
 * @param {boolean} options.includeCommunityBuff - Include community buff in efficiency (default: false)
 * @param {boolean} options.includeBreakdown - Include detailed breakdown data (default: false)
 * @param {number} options.levelRequirementOverride - Override base level requirement (e.g., item level for alchemy)
 * @param {{drinks?: Array}|null} options.actionContext - Exact hypothetical action drinks to score
 * @returns {Object} { actionTime, totalEfficiency, breakdown? }
 */
export function calculateActionStats(actionDetails, options = {}) {
    // Invigoration is two outcomes, each worked out whole and weighted (the level-efficiency clamp is not linear)
    if (!options.actionContext?.drinkOutcome && INVIGORATION_ACTION_TYPES.includes(actionDetails?.type)) {
        const outcomes = drinkOutcomes(options.equipment, actionDetails.type);
        if (outcomes.length > 1) {
            const parts = outcomes.map(({ outcome, weight }) => ({
                weight,
                value: calculateActionStats(actionDetails, {
                    ...options,
                    actionContext: { ...(options.actionContext ?? {}), drinkOutcome: outcome },
                }),
            }));
            return parts.some((part) => !part.value) ? null : mixOutcomes(parts);
        }
    }
    const {
        skills,
        equipment,
        itemDetailMap,
        actionHrid,
        includeCommunityBuff = false,
        includeBreakdown = false,
        levelRequirementOverride,
        actionContext = null,
    } = options;

    try {
        // Calculate base action time
        const baseTime = actionDetails.baseTimeCost / 1e9; // nanoseconds to seconds

        // Get equipment speed bonus
        const speedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap);
        const personalSpeedBonus = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/action_speed');

        const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionDetails.type] || [];
        const guildSpeedBonus = guildBuffs.reduce(
            (sum, b) =>
                b.typeHrid === '/buff_types/action_speed' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum,
            0
        );
        const guildEfficiency = guildBuffs.reduce(
            (sum, b) =>
                b.typeHrid === '/buff_types/efficiency' ? sum + ((b.flatBoost || 0) + (b.ratioBoost || 0)) * 100 : sum,
            0
        );

        // House rooms that grant /buff_types/action_speed rather than efficiency —
        // the Observatory speeds up enhancing. It belongs in the divisor with the
        // other speed sources, never in the efficiency total: a shorter action is
        // not a free extra action, and the two have different arithmetic.
        const houseSpeedBonus = calculateHouseActionSpeed(actionDetails.type);

        // Calculate action time with equipment speed
        let actionTime = baseTime / (1 + speedBonus + personalSpeedBonus + guildSpeedBonus + houseSpeedBonus);

        // Apply task speed multiplicatively (if action is an active task)
        if (actionHrid && dataManager.isTaskAction(actionHrid)) {
            const taskSpeedBonus = dataManager.getTaskSpeedBonus(); // Returns percentage (e.g., 15 for 15%)
            actionTime = actionTime / (1 + taskSpeedBonus / 100); // Apply multiplicatively
        }

        // Enforce game minimum action time
        actionTime = Math.max(MIN_ACTION_TIME_SECONDS, actionTime);

        // Calculate efficiency
        const skillLevel = getSkillLevel(skills, actionDetails.type);
        const baseRequirement = levelRequirementOverride ?? actionDetails.levelRequirement?.level ?? 1;

        // Get drink concentration
        const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);
        // Invigoration (talisman) makes the drinks' effects stronger on cooking and brewing; the plain figure stays for costs
        const effectConcentration = drinkEffectConcentration(
            equipment,
            actionDetails.type,
            drinkConcentration,
            actionContext?.drinkOutcome ?? 'normal'
        );

        // Get active drinks for this action type (loadout-snapshot aware)
        const activeDrinks = actionContext?.drinks ?? resolveActionContext(actionDetails.type).drinks;

        // Calculate Action Level bonus from teas
        const actionLevelBonus = parseActionLevelBonus(activeDrinks, itemDetailMap, effectConcentration);

        // Get Action Level bonus breakdown (if requested)
        let actionLevelBreakdown = null;
        if (includeBreakdown) {
            actionLevelBreakdown = parseActionLevelBonusBreakdown(activeDrinks, itemDetailMap, effectConcentration);
        }

        // Calculate effective requirement
        // Game uses full fractional action level bonus (no flooring)
        const effectiveRequirement = baseRequirement + actionLevelBonus;

        // Calculate tea skill level bonus (e.g., +8 Cheesesmithing from Ultra Cheesesmithing Tea)
        const teaSkillLevelBonus = parseTeaSkillLevelBonus(
            actionDetails.type,
            activeDrinks,
            itemDetailMap,
            effectConcentration
        );

        // Calculate efficiency components
        // Apply tea skill level bonus to effective player level
        const effectiveLevel = skillLevel + teaSkillLevelBonus;
        const levelEfficiency = Math.max(0, effectiveLevel - effectiveRequirement);
        const houseEfficiency = calculateHouseEfficiency(actionDetails.type);
        const equipmentEfficiency = parseEquipmentEfficiencyBonuses(equipment, actionDetails.type, itemDetailMap);
        const achievementEfficiency =
            dataManager.getAchievementBuffFlatBoost(actionDetails.type, '/buff_types/efficiency') * 100;
        const personalEfficiency =
            dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/efficiency') * 100;

        // Calculate tea efficiency
        let teaEfficiency;
        let teaBreakdown = null;
        if (includeBreakdown) {
            // Get detailed breakdown
            teaBreakdown = parseTeaEfficiencyBreakdown(
                actionDetails.type,
                activeDrinks,
                itemDetailMap,
                effectConcentration
            );
            teaEfficiency = teaBreakdown.reduce((sum, tea) => sum + tea.efficiency, 0);
        } else {
            // Simple total
            teaEfficiency = parseTeaEfficiency(actionDetails.type, activeDrinks, itemDetailMap, effectConcentration);
        }

        // Get community buff efficiency (if requested). Which skills it covers and how
        // strong it is both come from the game's own buff definition.
        const communityEfficiency = includeCommunityBuff ? getCommunityProductionEfficiency(actionDetails.type) : 0;

        // Total efficiency (stack all components additively)
        const totalEfficiency = stackAdditive(
            levelEfficiency,
            houseEfficiency,
            equipmentEfficiency,
            teaEfficiency,
            communityEfficiency,
            achievementEfficiency,
            personalEfficiency,
            guildEfficiency
        );

        // Build result object
        const result = {
            actionTime,
            totalEfficiency,
        };
        // Levels still to gain before level efficiency starts; left out at zero, which is nearly always
        if (effectiveLevel < effectiveRequirement) {
            result.levelEfficiencyDeficit = effectiveRequirement - effectiveLevel;
        }

        // Add breakdown if requested
        if (includeBreakdown) {
            result.efficiencyBreakdown = {
                levelEfficiency,
                houseEfficiency,
                equipmentEfficiency,
                teaEfficiency,
                teaBreakdown,
                communityEfficiency,
                achievementEfficiency,
                personalEfficiency,
                guildEfficiency,
                skillLevel,
                baseRequirement,
                actionLevelBonus,
                actionLevelBreakdown,
                effectiveRequirement,
                teaSkillLevelBonus,
                effectiveLevel,
            };
        }

        return result;
    } catch (error) {
        console.error('[Action Calculator] Error calculating action stats:', error);
        return null;
    }
}

/**
 * Get character skill level for a skill type
 * @param {Array} skills - Character skills array
 * @param {string} skillType - Skill type HRID (e.g., "/action_types/cheesesmithing")
 * @returns {number} Skill level
 */
function getSkillLevel(skills, skillType) {
    // Combat/labyrinth actions don't map to a single skill — efficiency scaling doesn't apply. Neither do the
    // game's special actions (party ready): no skill exists for them, and that is not an error
    if (
        skillType === '/action_types/combat' ||
        skillType === '/action_types/labyrinth' ||
        skillType === '/action_types/special'
    ) {
        return 1;
    }
    // Map action type to skill HRID
    const skillHrid = skillType.replace('/action_types/', '/skills/');
    const skill = skills.find((s) => s.skillHrid === skillHrid);
    if (!skill) {
        console.error(`[ActionCalculator] Skill not found: ${skillHrid}`);
    }
    return skill?.level || 1;
}
