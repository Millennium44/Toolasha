/**
 * Experience Parser Utility
 * Parses wisdom and experience bonuses from all sources
 *
 * Experience Formula (Skilling):
 * Live:  Final XP = Base XP × (1 + Wisdom + Charm Experience), the two ADDITIVE
 * Test server (2026-12-04 patch): Final XP = Base XP × (1 + Wisdom) × (1 + Action Experience), where Action
 * Experience is the per-skill gear experience (charms, capes, talisman lines) and any action_experience buff.
 * See action-experience.js, which owns the choice between the two.
 */

import dataManager from '../core/data-manager.js';
import { getEnhancementMultiplier } from './enhancement-multipliers.js';
import { getDrinkConcentration } from './tea-parser.js';
import { resolveActionContext } from './action-context.js';
import { experienceBonusPercent, experienceMultiplier, multipliesActionExperience } from './action-experience.js';
import {
    INVIGORATION_ACTION_TYPES,
    SKILLING_SPECIAL_STATS,
    drinkOutcomes,
    mixOutcomes,
    talismanStat,
} from './talisman-bonuses.js';

const COMBAT_ACTION_TYPE = '/action_types/combat';

/**
 * Parse equipment wisdom bonus: the `skillingExperience` stat, or for combat the `combatExperience` combat stat
 * @param {Map} equipment - Character equipment map
 * @param {Object} itemDetailMap - Item details from game data
 * @param {string} [actionTypeHrid] - Action type; skilling when omitted
 * @returns {Object} {total: number, breakdown: Array} Total wisdom and item breakdown
 */
export function parseEquipmentWisdom(equipment, itemDetailMap, actionTypeHrid) {
    const combat = actionTypeHrid === COMBAT_ACTION_TYPE;
    let totalWisdom = 0;
    const breakdown = [];

    for (const [_slot, item] of equipment) {
        const itemDetails = itemDetailMap[item.itemHrid];
        if (!itemDetails?.equipmentDetail) continue;

        const { noncombatStats, combatStats } = itemDetails.equipmentDetail;
        const baseWisdom = (combat ? combatStats?.combatExperience : noncombatStats?.skillingExperience) || 0;
        if (baseWisdom === 0) continue;

        const enhancementLevel = item.enhancementLevel || 0;
        const multiplier = getEnhancementMultiplier(itemDetails, enhancementLevel);
        const itemWisdom = baseWisdom * multiplier * 100;
        totalWisdom += itemWisdom;

        // Add to breakdown
        breakdown.push({
            name: itemDetails.name,
            value: itemWisdom,
            enhancementLevel: enhancementLevel,
        });
    }

    // Slotted talismans (their Skilling Experience line); empty on live and without a belt
    const talismanWisdom = combat ? 0 : talismanStat(equipment, 'skillingExperience') * 100;
    if (talismanWisdom > 0) {
        totalWisdom += talismanWisdom;
        breakdown.push({ name: 'Talismans', value: talismanWisdom, enhancementLevel: 0 });
    }

    return {
        total: totalWisdom,
        breakdown: breakdown,
    };
}

/**
 * Parse skill-specific charm experience (e.g., foragingExperience)
 * @param {Map} equipment - Character equipment map
 * @param {string} skillHrid - Skill HRID (e.g., "/skills/foraging")
 * @param {Object} itemDetailMap - Item details from game data
 * @returns {Object} {total: number, breakdown: Array} Total charm XP and item breakdown
 */
export function parseCharmExperience(equipment, skillHrid, itemDetailMap) {
    let totalCharmXP = 0;
    const breakdown = [];

    // Convert skill HRID to stat name (e.g., "/skills/foraging" → "foragingExperience")
    const skillName = skillHrid.replace('/skills/', '');
    const statName = `${skillName}Experience`;

    for (const [_slot, item] of equipment) {
        const itemDetails = itemDetailMap[item.itemHrid];
        if (!itemDetails?.equipmentDetail) continue;

        // Skilling skills are noncombat stats; combat skills (charms, bulwarks) are combat stats
        const { noncombatStats, combatStats } = itemDetails.equipmentDetail;
        const baseCharmXP = noncombatStats?.[statName] || combatStats?.[statName] || 0;
        if (baseCharmXP === 0) continue;

        const enhancementLevel = item.enhancementLevel || 0;
        const multiplier = getEnhancementMultiplier(itemDetails, enhancementLevel);
        const itemCharmXP = baseCharmXP * multiplier * 100;
        totalCharmXP += itemCharmXP;

        // Add to breakdown
        breakdown.push({
            name: itemDetails.name,
            value: itemCharmXP,
            enhancementLevel: enhancementLevel,
        });
    }

    // Slotted talismans carry the same per-skill experience line a charm does
    const talismanXP = talismanStat(equipment, statName) * 100;
    if (talismanXP > 0) {
        totalCharmXP += talismanXP;
        breakdown.push({ name: 'Talismans', value: talismanXP, enhancementLevel: 0 });
    }

    return {
        total: totalCharmXP,
        breakdown: breakdown,
    };
}

const ACTION_EXPERIENCE_BUFF = '/buff_types/action_experience';
// Maps whose buffs the game unions into an action's, minus equipment (read off the items above) and consumables
// (read off the drink slots); the test server's Action Experience takes the ratio boost of any of them
const ACTION_EXPERIENCE_BUFF_MAPS = [
    'mooPassActionTypeBuffsMap',
    'communityActionTypeBuffsMap',
    'houseActionTypeBuffsMap',
    'guildActionTypeBuffsMap',
    'achievementActionTypeBuffsMap',
    'personalActionTypeBuffsMap',
];

/**
 * Action Experience from buffs other than gear (test server only): the sum of the ratio boost of every
 * `/buff_types/action_experience` entry the character's buff maps carry for this action type. None is known to
 * exist yet, so this reads 0 until the game sends one.
 * @param {string} actionTypeHrid - Action type HRID
 * @returns {number} Percentage
 */
export function parseBuffActionExperience(actionTypeHrid) {
    if (!multipliesActionExperience(actionTypeHrid)) return 0;
    let total = 0;
    for (const mapName of ACTION_EXPERIENCE_BUFF_MAPS) {
        const buffs = dataManager.characterData?.[mapName]?.[actionTypeHrid] ?? dataManager[mapName]?.[actionTypeHrid];
        if (!Array.isArray(buffs)) continue;
        for (const buff of buffs) {
            if (buff?.typeHrid === ACTION_EXPERIENCE_BUFF) total += (buff.ratioBoost || 0) * 100;
        }
    }
    return total;
}

/**
 * Parse house room wisdom bonus
 * All house rooms provide +0.05% wisdom per level
 * @returns {number} Total wisdom from house rooms (e.g., 0.4 for 8 total levels)
 */
export function parseHouseRoomWisdom() {
    const houseRooms = dataManager.getHouseRooms();
    if (!houseRooms || houseRooms.size === 0) {
        return 0;
    }

    // Sum all house room levels
    let totalLevels = 0;
    for (const [_hrid, room] of houseRooms) {
        totalLevels += room.level || 0;
    }

    // Formula: totalLevels × 0.05% per level
    return totalLevels * 0.05;
}

/**
 * Parse community buff wisdom bonus
 * Formula: 20% + ((level - 1) × 0.5%)
 * @returns {number} Wisdom percentage from community buff (e.g., 29.5 for T20)
 */
export function parseCommunityBuffWisdom() {
    const buffLevel = dataManager.getCommunityBuffLevel('/community_buff_types/experience');
    if (!buffLevel) {
        return 0;
    }

    // Formula: 20% base + 0.5% per level above 1
    return 20 + (buffLevel - 1) * 0.5;
}

/**
 * Parse MooPass wisdom bonus
 * MooPass provides a flat 5% wisdom boost
 * @returns {number} Wisdom percentage from MooPass (5% if active, 0 if not)
 */
export function parseMooPassWisdom() {
    const mooPassBuffs = dataManager.getMooPassBuffs();
    if (!mooPassBuffs || mooPassBuffs.length === 0) {
        return 0;
    }

    // Check for wisdom buff from MooPass
    const wisdomBuff = mooPassBuffs.find((buff) => buff.typeHrid === '/buff_types/wisdom');

    if (!wisdomBuff || !wisdomBuff.flatBoost) {
        return 0;
    }

    // Convert to percentage (0.05 → 5%)
    return wisdomBuff.flatBoost * 100;
}

/**
 * Parse wisdom from active consumables (Wisdom Tea/Coffee)
 * @param {Array} drinkSlots - Active drink slots for the action type
 * @param {Object} itemDetailMap - Item details from game data
 * @param {number} drinkConcentration - Drink concentration bonus (e.g., 12.16 for 12.16%)
 * @returns {number} Wisdom percentage from consumables (e.g., 13.46 for 12% × 1.1216)
 */
export function parseConsumableWisdom(drinkSlots, itemDetailMap, drinkConcentration) {
    if (!drinkSlots || drinkSlots.length === 0) {
        return 0;
    }

    let totalWisdom = 0;

    for (const drink of drinkSlots) {
        if (!drink || !drink.itemHrid) continue; // Skip empty slots

        const itemDetails = itemDetailMap[drink.itemHrid];
        if (!itemDetails?.consumableDetail) continue;

        // Check for wisdom buff (typeHrid === "/buff_types/wisdom")
        const buffs = itemDetails.consumableDetail.buffs || [];
        for (const buff of buffs) {
            // Check if this is a wisdom buff by typeHrid
            if (buff.typeHrid === '/buff_types/wisdom' && buff.flatBoost) {
                // Base wisdom (e.g., 0.12 for 12%)
                const baseWisdom = buff.flatBoost * 100;

                // Scale with drink concentration
                const scaledWisdom = baseWisdom * (1 + drinkConcentration / 100);

                totalWisdom += scaledWisdom;
            }
        }
    }

    return totalWisdom;
}

/**
 * Calculate total experience multiplier and breakdown
 * @param {string} skillHrid - Skill HRID (e.g., "/skills/foraging")
 * @param {string} actionTypeHrid - Action type HRID (e.g., "/action_types/foraging")
 * @param {{equipment?: Map, drinks?: Array}} [actionContext] - Optional setup to score; omitted fields use the active setup
 * @returns {Object} Experience data with breakdown
 */
export function calculateExperienceMultiplier(skillHrid, actionTypeHrid, actionContext = null) {
    // Invigoration is two outcomes (the Wisdom drinks as they are, or twice as strong), each worked out whole and
    // weighted, so a caller that multiplies this by efficiency can pick one outcome for both
    if (!actionContext?.drinkOutcome && INVIGORATION_ACTION_TYPES.includes(actionTypeHrid)) {
        const equipment = actionContext?.equipment ?? resolveActionContext(actionTypeHrid).equipment;
        const outcomes = drinkOutcomes(equipment, actionTypeHrid);
        if (outcomes.length > 1) {
            return mixOutcomes(
                outcomes.map(({ outcome, weight }) => ({
                    weight,
                    value: calculateExperienceMultiplier(skillHrid, actionTypeHrid, {
                        ...(actionContext ?? {}),
                        equipment,
                        drinkOutcome: outcome,
                    }),
                }))
            );
        }
    }
    const activeContext = resolveActionContext(actionTypeHrid);
    const equipment = actionContext?.equipment ?? activeContext.equipment;
    const activeDrinks = actionContext?.drinks ?? activeContext.drinks;
    const gameData = dataManager.getInitClientData();
    const itemDetailMap = gameData?.itemDetailMap || {};

    // Get drink concentration (tea-parser returns a decimal; convert to percentage for parseConsumableWisdom)
    const drinkConcentration = equipment ? getDrinkConcentration(equipment, itemDetailMap) * 100 : 0;

    // Parse wisdom from all sources
    const equipmentWisdomData = parseEquipmentWisdom(equipment, itemDetailMap, actionTypeHrid);
    const equipmentWisdom = equipmentWisdomData.total;
    const houseWisdom = parseHouseRoomWisdom();
    const communityWisdom = parseCommunityBuffWisdom();
    // Invigoration, doubled outcome: the Wisdom drinks are twice as strong (their Wisdom is linear in the concentration)
    const doubled = actionContext?.drinkOutcome === 'doubled' && INVIGORATION_ACTION_TYPES.includes(actionTypeHrid);
    const consumableWisdom = parseConsumableWisdom(activeDrinks, itemDetailMap, drinkConcentration) * (doubled ? 2 : 1);
    const achievementWisdom = dataManager.getAchievementBuffFlatBoost(actionTypeHrid, '/buff_types/wisdom') * 100;
    const mooPassWisdom = parseMooPassWisdom();
    const personalWisdom = dataManager.getPersonalBuffFlatBoost(actionTypeHrid, '/buff_types/wisdom') * 100;
    const guildBuffs = dataManager.characterData?.guildActionTypeBuffsMap?.[actionTypeHrid] || [];
    const guildWisdom =
        guildBuffs.reduce(
            (sum, b) => (b.typeHrid === '/buff_types/wisdom' ? sum + (b.flatBoost || 0) + (b.ratioBoost || 0) : sum),
            0
        ) * 100;

    const totalWisdom =
        equipmentWisdom +
        houseWisdom +
        communityWisdom +
        consumableWisdom +
        achievementWisdom +
        mooPassWisdom +
        personalWisdom +
        guildWisdom;

    // Parse charm experience (skill-specific) - now returns object with total and breakdown
    const charmData = parseCharmExperience(equipment, skillHrid, itemDetailMap);
    const buffActionExperience = parseBuffActionExperience(actionTypeHrid);
    if (buffActionExperience > 0) {
        charmData.breakdown.push({ name: 'Buffs', value: buffActionExperience, enhancementLevel: 0 });
    }
    // The buff-sourced part (test server only) joins gear's skill experience as one Action Experience bonus
    const charmExperience = charmData.total + buffActionExperience;

    // Epiphany (talisman Special line): a chance to double the XP of a skilling action, so (1 + chance) times the
    // XP in expectation. It scales the final XP, not the additive Wisdom pool, and does nothing on combat
    const epiphany =
        actionTypeHrid === COMBAT_ACTION_TYPE ? 0 : talismanStat(equipment, SKILLING_SPECIAL_STATS.epiphany);

    // Total multiplier: Wisdom and skill experience (added on live, multiplied on the test server), then Epiphany
    const totalMultiplier = experienceMultiplier(totalWisdom, charmExperience, actionTypeHrid) * (1 + epiphany);
    // The one-number "XP bonus" the breakdown panels print above the sources (before Epiphany)
    const bonusPercent = experienceBonusPercent(totalWisdom, charmExperience, actionTypeHrid);

    return {
        totalMultiplier,
        epiphany,
        totalWisdom,
        charmExperience,
        bonusPercent,
        multiplies: multipliesActionExperience(actionTypeHrid),
        charmBreakdown: charmData.breakdown,
        wisdomBreakdown: equipmentWisdomData.breakdown,
        breakdown: {
            equipmentWisdom,
            houseWisdom,
            communityWisdom,
            consumableWisdom,
            achievementWisdom,
            mooPassWisdom,
            personalWisdom,
            guildWisdom,
            charmExperience,
        },
    };
}

export default {
    parseEquipmentWisdom,
    parseCharmExperience,
    parseHouseRoomWisdom,
    parseCommunityBuffWisdom,
    parseMooPassWisdom,
    parseConsumableWisdom,
    calculateExperienceMultiplier,
};
