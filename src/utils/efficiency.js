/**
 * Efficiency Utilities Module
 * Calculations for efficiency stacking and breakdowns
 */

import dataManager from '../core/data-manager.js';
import { resolveActionContext } from './action-context.js';
import {
    parseEquipmentSpeedBonuses,
    parseEquipmentEfficiencyBonuses,
    parseEquipmentEfficiencyBreakdown,
    parseGatheringQuantityBonus,
    parseEquipmentTalismanBuff,
} from './equipment-parser.js';
import {
    parseTeaEfficiency,
    parseGourmetBonus,
    parseProcessingBonus,
    parseGatheringBonus,
    getDrinkConcentration,
    parseTeaSkillLevelBonus,
    parseActionLevelBonus,
    parseArtisanBonus,
} from './tea-parser.js';
import { calculateHouseEfficiency } from './house-efficiency.js';
import { getCommunityGatheringQuantity } from './community-buffs.js';
import { GATHERING_TYPES, PRODUCTION_TYPES } from './profit-constants.js';
import {
    INVIGORATION_ACTION_TYPES,
    SKILLING_SPECIAL_STATS,
    drinkEffectConcentration,
    drinkOutcomes,
    mixOutcomes,
    talismanStat,
} from './talisman-bonuses.js';

/**
 * Stack additive bonuses (most game bonuses)
 * @param {number[]} bonuses - Array of bonus percentages
 * @returns {number} Total stacked bonus percentage
 *
 * @example
 * stackAdditive([10, 20, 5])
 * // Returns: 35
 * // Because: 10% + 20% + 5% = 35%
 */
export function stackAdditive(...bonuses) {
    return bonuses.reduce((total, bonus) => total + bonus, 0);
}

/**
 * Calculate efficiency multiplier from efficiency percentage
 * Efficiency gives bonus action completions per time-consuming action
 *
 * @param {number} efficiencyPercent - Efficiency as percentage (e.g., 150 for 150%)
 * @returns {number} Multiplier (e.g., 2.5 for 150% efficiency)
 *
 * @example
 * calculateEfficiencyMultiplier(0)   // Returns 1.0 (no bonus)
 * calculateEfficiencyMultiplier(50)  // Returns 1.5
 * calculateEfficiencyMultiplier(150) // Returns 2.5
 */
export function calculateEfficiencyMultiplier(efficiencyPercent) {
    return 1 + (efficiencyPercent || 0) / 100;
}

/**
 * Calculate efficiency breakdown from supplied sources
 * @param {Object} params - Efficiency inputs
 * @param {number} params.requiredLevel - Action required level
 * @param {number} params.skillLevel - Player skill level
 * @param {number} [params.teaSkillLevelBonus=0] - Bonus skill levels from tea
 * @param {number} [params.actionLevelBonus=0] - Action level bonus from tea (affects requirement)
 * @param {number} [params.houseEfficiency=0] - House room efficiency bonus
 * @param {number} [params.equipmentEfficiency=0] - Equipment efficiency bonus
 * @param {number} [params.teaEfficiency=0] - Tea efficiency bonus
 * @param {number} [params.communityEfficiency=0] - Community buff efficiency bonus
 * @param {number} [params.achievementEfficiency=0] - Achievement efficiency bonus
 * @param {number} [params.personalEfficiency=0] - Personal buff (seal) efficiency bonus
 * @returns {Object} Efficiency breakdown
 */
export function calculateEfficiencyBreakdown({
    requiredLevel,
    skillLevel,
    teaSkillLevelBonus = 0,
    actionLevelBonus = 0,
    houseEfficiency = 0,
    equipmentEfficiency = 0,
    teaEfficiency = 0,
    communityEfficiency = 0,
    achievementEfficiency = 0,
    personalEfficiency = 0,
    guildEfficiency = 0,
}) {
    // The game's own calcGatheringProductionLevelEfficiencyBuff compares the real
    // boosted skill level against the effective requirement. It does not clamp a
    // below-requirement skill level up to the requirement first — doing that credits
    // a tea that only partly closes the gap as if it closed all of it (skill 18,
    // requirement 20, tea +3 is +1% level efficiency, not +3%).
    const effectiveRequirement = (requiredLevel || 0) + actionLevelBonus;
    const effectiveLevel = (skillLevel || 0) + teaSkillLevelBonus;
    const levelEfficiency = Math.max(0, effectiveLevel - effectiveRequirement);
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

    return {
        totalEfficiency,
        levelEfficiency,
        effectiveRequirement,
        effectiveLevel,
        breakdown: {
            houseEfficiency,
            equipmentEfficiency,
            teaEfficiency,
            communityEfficiency,
            achievementEfficiency,
            personalEfficiency,
            guildEfficiency,
            actionLevelBonus,
            teaSkillLevelBonus,
        },
    };
}

/**
 * Whether a boosted skill level meets a gathering/production action's *start*
 * requirement, matching the game's own `checkLevelRequirementsWithBuff`.
 *
 * This is a different rule from {@link calculateEfficiencyBreakdown}'s level
 * efficiency, which the game leaves unfloored and untruncated because it is a
 * continuous bonus. Starting an action is a yes/no gate, and the client applies
 * it differently:
 * - the boosted skill level (base level + tea skill-level bonus, drink
 *   concentration already folded in) is **floored**, not left fractional;
 * - the Action Level buff (Artisan Tea) is **truncated toward zero** and then
 *   *added to the requirement* rather than to the level — it never lowers what
 *   you need, it only raises it.
 *
 * A tea that helps efficiency once an action is running can still block that
 * same action from starting at all — Artisan Tea's whole failure mode.
 *
 * @param {Object} params - Inputs
 * @param {number} params.requiredLevel - The action's base level requirement
 * @param {number} params.skillLevel - Player's base skill level
 * @param {number} [params.teaSkillLevelBonus=0] - Flat skill-level bonus from tea (DC folded in)
 * @param {number} [params.actionLevelBonus=0] - Action Level bonus from tea, e.g. Artisan Tea (DC folded in)
 * @returns {boolean} Whether the action can be started
 *
 * @example
 * // Base level 45, Artisan Tea +5 Action Level scaled to 6.0 by drink concentration
 * canStartAction({ requiredLevel: 40, skillLevel: 45, actionLevelBonus: 6.0 })
 * // Returns: false — 45 < 40 + 6
 */
export function canStartAction({ requiredLevel, skillLevel, teaSkillLevelBonus = 0, actionLevelBonus = 0 }) {
    const boostedLevel = Math.floor((skillLevel || 0) + (teaSkillLevelBonus || 0));
    const effectiveRequirement = (requiredLevel || 0) + Math.trunc(actionLevelBonus || 0);
    return boostedLevel >= effectiveRequirement;
}

/**
 * Build the shared efficiency context for a production or gathering action.
 * Consolidates equipment lookup, tea parsing, house bonus, skill level, and
 * efficiency breakdown calculation that would otherwise be duplicated across
 * profit-calculator.js (production) and gathering-profit.js (gathering).
 *
 * @param {Object} actionDetails - Action detail object from dataManager
 * @param {Object} [options={}] - Configuration flags
 * @param {boolean} [options.isProduction=false] - True for production actions.
 *   When true: includes artisanBonus, actionLevelBonus, uses calculateHouseEfficiency.
 *   When false (gathering): uses inline houseRooms loop, includes gatheringQuantity.
 * @param {Object} [options.gameData=null] - Pre-fetched gameData (required for gathering path).
 * @param {number} [options.communityEfficiency=0] - Community buff efficiency (production only).
 *   Caller computes this via their own method (e.g. calculateCommunityBuffBonus) and passes it in.
 * @param {{equipment: Map, drinks: Array}|null} [options.actionContext=null] - Gear and drinks to
 *   cost the action with (a queued row's own loadout); the per-skill default when omitted
 * @returns {Object} Efficiency context with all computed values
 */
export function getActionEfficiencyContext(actionDetails, options = {}) {
    const given = options.actionContext ?? null;
    // Invigoration is two outcomes (the drinks as they are, or twice as strong), not one average: the level-efficiency
    // clamp and the product of efficiency and Gourmet are not linear. Each outcome is worked out whole, then weighted.
    // A caller that already picked an outcome (`drinkOutcome` on the context) gets that one.
    if (!given?.drinkOutcome && INVIGORATION_ACTION_TYPES.includes(actionDetails.type)) {
        const resolved = given ?? resolveActionContext(actionDetails.type);
        const outcomes = drinkOutcomes(resolved.equipment, actionDetails.type);
        if (outcomes.length > 1) {
            return mixOutcomes(
                outcomes.map(({ outcome, weight }) => ({
                    weight,
                    value: buildActionEfficiencyContext(actionDetails, {
                        ...options,
                        actionContext: { ...resolved, drinkOutcome: outcome },
                    }),
                }))
            );
        }
    }
    return buildActionEfficiencyContext(actionDetails, options);
}

/**
 * The chance of a free extra copy (Gourmet) on a production action: the tea in the skill's own slots with Drink
 * Concentration, a Seal of Gourmet's personal buff and the talisman share. Zero off production.
 * @param {Object} args
 * @param {string} args.actionType
 * @param {Map} args.equipment
 * @param {Array} args.drinks - Active drinks of the skill
 * @param {Object} args.itemDetailMap
 * @param {'normal'|'doubled'} [args.outcome] - One outcome of Invigoration; left out, the average over them
 * @returns {number} Extra copies per item made, as a decimal (0.12 for 12%)
 */
export function gourmetBonusFor({ actionType, equipment, drinks, itemDetailMap, outcome }) {
    if (!PRODUCTION_TYPES.includes(actionType)) return 0;
    const concentration = getDrinkConcentration(equipment, itemDetailMap);
    return (
        parseGourmetBonus(
            drinks,
            itemDetailMap,
            drinkEffectConcentration(equipment, actionType, concentration, outcome)
        ) +
        dataManager.getPersonalBuffFlatBoost(actionType, '/buff_types/gourmet') +
        parseEquipmentTalismanBuff(equipment, '/buff_types/gourmet')
    );
}

/**
 * One outcome of {@link getActionEfficiencyContext} (see there).
 * @param {Object} actionDetails
 * @param {Object} options
 * @returns {Object}
 */
function buildActionEfficiencyContext(actionDetails, options = {}) {
    const { isProduction = false, gameData = null, communityEfficiency = 0, actionContext = null } = options;

    const skills = dataManager.getSkills();
    const { equipment, drinks: drinkSlots } = actionContext ?? resolveActionContext(actionDetails.type);
    const itemDetailMap = gameData?.itemDetailMap ?? dataManager.getInitClientData()?.itemDetailMap ?? {};

    // Drink concentration
    const drinkConcentration = getDrinkConcentration(equipment, itemDetailMap);

    // Action time (nanoseconds → seconds)
    const baseTimePerActionSec = actionDetails.baseTimeCost / 1e9;
    const speedBonus = parseEquipmentSpeedBonuses(equipment, actionDetails.type, itemDetailMap);
    const personalSpeedBonus = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/action_speed');

    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionDetails.type] || [];
    const guildSpeedBonus = guildBuffs.reduce(
        (sum, b) => (b.typeHrid === '/buff_types/action_speed' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum),
        0
    );
    const guildEfficiency = guildBuffs.reduce(
        (sum, b) =>
            b.typeHrid === '/buff_types/efficiency' ? sum + ((b.flatBoost || 0) + (b.ratioBoost || 0)) * 100 : sum,
        0
    );

    const actionTime = baseTimePerActionSec / (1 + speedBonus + personalSpeedBonus + guildSpeedBonus);

    // Skill level
    const baseRequirement = actionDetails.levelRequirement?.level || 1;
    const skillHrid = actionDetails.levelRequirement?.skillHrid;
    let skillLevel = baseRequirement;
    if (skills) {
        for (const skill of skills) {
            if (skill.skillHrid === skillHrid) {
                skillLevel = skill.level;
                break;
            }
        }
    }

    // Invigoration (talisman Special line): in the doubled outcome the active drinks' effects are twice what they are
    // (on top of Drink Concentration). Only the effects of the drinks scale; what a drink costs (its drinks per hour,
    // which Drink Concentration shortens) does not, so the cost keeps reading `drinkConcentration`.
    const invigoration = INVIGORATION_ACTION_TYPES.includes(actionDetails.type)
        ? talismanStat(equipment, SKILLING_SPECIAL_STATS.invigoration)
        : 0;
    const effectConcentration = drinkEffectConcentration(
        equipment,
        actionDetails.type,
        drinkConcentration,
        actionContext?.drinkOutcome ?? 'normal'
    );

    // Tea bonuses (shared by both paths)
    const teaSkillLevelBonus = parseTeaSkillLevelBonus(
        actionDetails.type,
        drinkSlots,
        itemDetailMap,
        effectConcentration
    );
    const teaEfficiency = parseTeaEfficiency(actionDetails.type, drinkSlots, itemDetailMap, effectConcentration);
    const processingBonus = GATHERING_TYPES.includes(actionDetails.type)
        ? parseProcessingBonus(drinkSlots, itemDetailMap, drinkConcentration) +
          dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/processing') +
          parseEquipmentTalismanBuff(equipment, '/buff_types/processing')
        : 0;
    const gourmetBonus = gourmetBonusFor({
        actionType: actionDetails.type,
        equipment,
        drinks: drinkSlots,
        itemDetailMap,
        outcome: actionContext?.drinkOutcome ?? 'normal',
    });

    // Equipment efficiency
    const equipmentEfficiency = parseEquipmentEfficiencyBonuses(equipment, actionDetails.type, itemDetailMap);
    const equipmentEfficiencyItems = parseEquipmentEfficiencyBreakdown(equipment, actionDetails.type, itemDetailMap);
    const achievementEfficiency =
        dataManager.getAchievementBuffFlatBoost(actionDetails.type, '/buff_types/efficiency') * 100;
    const personalEfficiency = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/efficiency') * 100;

    // Production-specific: artisan bonus, action level bonus, house via calculateHouseEfficiency
    // Gathering-specific: house via inline houseRooms loop
    let artisanBonus = 0;
    let actionLevelBonus = 0;
    let houseEfficiency = 0;

    // House efficiency is one calculation for both paths: calculateHouseEfficiency reads
    // the game's own houseRoomDetailMap, so production and gathering can no longer disagree
    houseEfficiency = calculateHouseEfficiency(actionDetails.type, { gameData });

    if (isProduction) {
        artisanBonus = parseArtisanBonus(drinkSlots, itemDetailMap, effectConcentration);
        actionLevelBonus = parseActionLevelBonus(drinkSlots, itemDetailMap, effectConcentration);
    }

    // Gathering-only: gathering quantity bonuses
    let totalGathering = 0;
    let gatheringDetails = null;

    if (!isProduction && GATHERING_TYPES.includes(actionDetails.type)) {
        const gatheringTea = parseGatheringBonus(drinkSlots, itemDetailMap, drinkConcentration);
        const communityGathering = getCommunityGatheringQuantity(actionDetails.type);
        const achievementGathering = dataManager.getAchievementBuffFlatBoost(
            actionDetails.type,
            '/buff_types/gathering'
        );
        const personalGathering = dataManager.getPersonalBuffFlatBoost(actionDetails.type, '/buff_types/gathering');
        // Gathering tools (e.g. milking gloves) carry a flat gatheringQuantity noncombat stat.
        // It was missing here even though equipmentEfficiency a few lines up already reads the
        // same equipment map for the analogous skillingEfficiency stat.
        const equipmentGathering = parseGatheringQuantityBonus(equipment, itemDetailMap);
        totalGathering =
            gatheringTea + communityGathering + achievementGathering + personalGathering + equipmentGathering;
        gatheringDetails = {
            gatheringTea,
            communityGathering,
            achievementGathering,
            personalGathering,
            equipmentGathering,
        };
    }

    // Build efficiency breakdown
    const efficiencyBreakdown = calculateEfficiencyBreakdown({
        requiredLevel: baseRequirement,
        skillLevel,
        teaSkillLevelBonus,
        actionLevelBonus,
        houseEfficiency,
        equipmentEfficiency,
        teaEfficiency,
        communityEfficiency,
        achievementEfficiency,
        personalEfficiency,
        guildEfficiency,
    });

    const efficiencyMultiplier = calculateEfficiencyMultiplier(efficiencyBreakdown.totalEfficiency);

    // Abundance (talisman Special line): a chance to triple what a gathering action gathers, so the gathered amount
    // is (1 + 2 x chance) times larger in expectation. Zero off gathering.
    const abundance = GATHERING_TYPES.includes(actionDetails.type)
        ? talismanStat(equipment, SKILLING_SPECIAL_STATS.abundance)
        : 0;

    return {
        // Equipment / drinks
        equipment,
        drinkSlots,
        drinkConcentration,
        itemDetailMap,
        // Timing
        actionTime,
        speedBonus,
        personalSpeedBonus,
        guildSpeedBonus,
        baseTimePerActionSec,
        // Skill
        skillLevel,
        baseRequirement,
        // Tea bonuses
        teaSkillLevelBonus,
        teaEfficiency,
        processingBonus,
        gourmetBonus,
        // Equipment efficiency
        equipmentEfficiency,
        equipmentEfficiencyItems,
        achievementEfficiency,
        personalEfficiency,
        guildEfficiency,
        // Production-only (zero for gathering)
        artisanBonus,
        actionLevelBonus,
        houseEfficiency,
        communityEfficiency,
        // Gathering-only (zero/null for production)
        totalGathering,
        gatheringDetails,
        abundance,
        // Talisman Invigoration chance (cooking and brewing; zero elsewhere)
        invigoration,
        // Final efficiency results
        efficiencyBreakdown,
        efficiencyMultiplier,
    };
}

export default {
    stackAdditive,
    calculateEfficiencyMultiplier,
    calculateEfficiencyBreakdown,
    canStartAction,
    gourmetBonusFor,
    getActionEfficiencyContext,
};
