/**
 * What-if builds the editor lets you make but the game would not: gear above the character's level, and an ability in
 * a slot Intelligence has not opened. The sim still runs them; the editor says so beside the sections.
 */

import { abilitySlotUnlocks } from './ability-order.js';

/** `/skills/attack` to the DTO key `attackLevel`, or null for a skill the DTO does not carry */
function levelKey(skillHrid) {
    const name = String(skillHrid || '').split('/')[2];
    return name ? `${name}Level` : null;
}

/**
 * @param {Object} dto - Player DTO (equipment keyed by full equipment-type hrid, abilities by slot)
 * @param {Object} gameData - Game data payload
 * @returns {{gear: string, abilities: string}} One line each; an empty string when that kind has nothing to say
 */
export function simLevelWarnings(dto, gameData) {
    const itemDetailMap = gameData?.itemDetailMap || {};
    const abilityDetailMap = gameData?.abilityDetailMap || {};

    const over = [];
    for (const worn of Object.values(dto?.equipment || {})) {
        const detail = itemDetailMap[worn?.hrid];
        for (const req of detail?.equipmentDetail?.levelRequirements || []) {
            const key = levelKey(req.skillHrid);
            const have = key ? Number(dto[key]) : NaN;
            if (!Number.isFinite(have) || have >= req.level) continue;
            const skill = key.replace(/Level$/, '');
            over.push(
                `${detail.name || worn.hrid} (${skill[0].toUpperCase()}${skill.slice(1)} ${req.level}, has ${have})`
            );
            break;
        }
    }

    const unlocked = abilitySlotUnlocks(dto, gameData);
    const requirements = gameData?.abilitySlotsLevelRequirementList;
    const locked = [];
    (dto?.abilities || []).forEach((ability, slot) => {
        if (!ability || unlocked[slot] !== false) return;
        const name = abilityDetailMap[ability.hrid]?.name || String(ability.hrid).split('/').pop();
        locked.push(`${name} in slot ${slot} (Intelligence ${requirements?.[slot + 1]}, has ${dto.intelligenceLevel})`);
    });

    return {
        gear: over.length ? `Above this character's level, still simulated: ${over.join(', ')}.` : '',
        abilities: locked.length ? `In a slot Intelligence has not opened, still simulated: ${locked.join(', ')}.` : '',
    };
}
