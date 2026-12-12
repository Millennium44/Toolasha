/**
 * Gear a planned level cannot wear.
 *
 * The Skilling Simulator plans at a level that may be lower than the character's. A piece whose requirement is above
 * that level (in the planned skill, or any other skill it asks for) stays worn in the Equipment rows and counts toward
 * the figures unless it is taken off, which flatters the plan.
 */

import dataManager from '../../core/data-manager.js';

/**
 * The worn pieces that need more than the planned level, in slot order.
 * @param {Map<string, {itemHrid: string, enhancementLevel?: number}>} equipment - locationHrid to worn piece
 * @param {string} skillName - The skill being planned, e.g. `Woodcutting`
 * @param {number} plannedLevel - Its planned level (the character's other skills stay as they are)
 * @returns {Array<{locationHrid: string, itemHrid: string, name: string}>}
 */
export function gearAbovePlannedLevel(equipment, skillName, plannedLevel) {
    const itemDetailMap = dataManager.getInitClientData()?.itemDetailMap;
    if (!itemDetailMap || !equipment?.size) return [];
    const levels = new Map((dataManager.getSkills() || []).map((skill) => [skill.skillHrid, skill.level]));
    levels.set(`/skills/${String(skillName).toLowerCase()}`, plannedLevel);

    const over = [];
    for (const [locationHrid, worn] of equipment) {
        const detail = itemDetailMap[worn?.itemHrid];
        const unmet = (detail?.equipmentDetail?.levelRequirements || []).some(
            (req) => req.skillHrid && (levels.get(req.skillHrid) ?? 1) < req.level
        );
        if (unmet) over.push({ locationHrid, itemHrid: worn.itemHrid, name: detail.name || worn.itemHrid });
    }
    return over;
}

/**
 * The one line that says which pieces came off.
 * @param {Array<{name: string}>} removed
 * @param {number} plannedLevel
 * @returns {string} Empty when nothing came off
 */
export function gearRemovedNote(removed, plannedLevel) {
    if (!removed.length) return '';
    return `Took off gear that needs more than level ${plannedLevel}: ${removed.map((piece) => piece.name).join(', ')}.`;
}
