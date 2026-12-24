/**
 * How Wisdom and a skill's own experience bonus combine into one XP multiplier.
 *
 * Skilling: the per-skill experience on gear (charms, capes, bottoms, celestial tools, talisman lines) is its
 * own Action Experience bonus that multiplies with Wisdom, `(1 + Wisdom) * (1 + skill XP)`, the game's
 * `calcActionExperienceMultiplier` (patch of 2026-12-04). Combat experience keeps its own rule and is additive.
 *
 * Every reader that turns the two percentages into a number goes through this module.
 */

const COMBAT_ACTION_TYPE = '/action_types/combat';

/**
 * Whether the two bonuses multiply for this action type.
 * @param {string} [actionTypeHrid] - Action type HRID
 * @returns {boolean}
 */
export function multipliesActionExperience(actionTypeHrid) {
    return actionTypeHrid !== COMBAT_ACTION_TYPE;
}

/**
 * XP multiplier (1.0 = no bonus) from Wisdom and the skill's own experience bonus.
 * @param {number} wisdomPct - Wisdom as a percentage (10 for 10%)
 * @param {number} skillPct - Skill-specific experience as a percentage
 * @param {string} [actionTypeHrid] - Action type HRID
 * @returns {number}
 */
export function experienceMultiplier(wisdomPct, skillPct, actionTypeHrid) {
    if (multipliesActionExperience(actionTypeHrid)) return (1 + wisdomPct / 100) * (1 + skillPct / 100);
    return 1 + wisdomPct / 100 + skillPct / 100;
}

/**
 * The single "total bonus" percentage the two make, for readers that only take one number
 * (combat: the sum; skilling: the product's excess over 1).
 * @param {number} wisdomPct - Wisdom as a percentage
 * @param {number} skillPct - Skill-specific experience as a percentage
 * @param {string} [actionTypeHrid] - Action type HRID
 * @returns {number} Percentage (13.3 for a 1.133 multiplier)
 */
export function experienceBonusPercent(wisdomPct, skillPct, actionTypeHrid) {
    if (multipliesActionExperience(actionTypeHrid)) return ((1 + wisdomPct / 100) * (1 + skillPct / 100) - 1) * 100;
    return wisdomPct + skillPct;
}

/**
 * The two factors behind a total, for a breakdown line ("Wisdom x1.100 x Skill XP x1.030");
 * empty where the two add, since the total is just the sum of the lines below it.
 * @param {{multiplies?: boolean, totalWisdom: number, charmExperience: number}} xpData - From calculateExperienceMultiplier
 * @returns {string}
 */
export function describeExperienceFactors(xpData) {
    if (!xpData?.multiplies) return '';
    const wisdom = 1 + (xpData.totalWisdom || 0) / 100;
    const skill = 1 + (xpData.charmExperience || 0) / 100;
    return `Wisdom x${wisdom.toFixed(3)} x Skill XP x${skill.toFixed(3)}`;
}
