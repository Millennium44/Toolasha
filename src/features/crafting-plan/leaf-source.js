/**
 * Where a material comes from for a character that cannot buy it, for the surfaces that would otherwise say "buy".
 */

import dataManager from '../../core/data-manager.js';
import { findActionForItem } from '../../utils/item-navigation.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { getShopCoinCost } from '../../utils/game-lookups.js';
import { actionStartEligibility } from '../../utils/craft-start-eligibility.js';

/** Whether the character has the level to start a gathering action; unknown levels refuse nothing */
function canGather(action) {
    const check = actionStartEligibility(action);
    if (check.status !== 'unknown') return check.status === 'available';
    const requirement = action.levelRequirement;
    const level = dataManager.getSkills?.()?.find((skill) => skill.skillHrid === requirement?.skillHrid)?.level;
    return !(level < requirement?.level);
}

/** `needs Foraging 25`: the lowest level any gathering spot for the item asks */
function levelNeeded(itemHrid, gameData) {
    const [lowest] = Object.values(gameData?.actionDetailMap || {})
        .filter((action) => action.dropTable?.some((drop) => drop.itemHrid === itemHrid))
        .map((action) => action.levelRequirement)
        .filter(Boolean)
        .sort((a, b) => a.level - b.level);
    if (!lowest) return '';
    const skill = lowest.skillHrid.split('/').pop();
    return `needs ${skill[0].toUpperCase()}${skill.slice(1)} ${lowest.level}`;
}

/**
 * @param {string} itemHrid - A material nothing in the plan makes
 * @returns {{verb: 'Gather'|'Get', actionHrid: string|null, where: string}} `actionHrid` is the gathering action,
 *   null when no gathering spot the character can use drops it; `where` is '' when no source is known
 */
export function leafSource(itemHrid) {
    const gameData = dataManager.getInitClientData();
    const found = findActionForItem(itemHrid, { canGather });
    if (found?.type === 'gathering') {
        const where = gameData?.actionDetailMap?.[found.actionHrid]?.name || '';
        return { verb: 'Gather', actionHrid: found.actionHrid, where };
    }
    // A spot drops it, but none the character has the level for
    if (!found && findActionForItem(itemHrid)?.type === 'gathering') {
        return { verb: 'Gather', actionHrid: null, where: levelNeeded(itemHrid, gameData) };
    }
    const zones = [...new Set(zonesDroppingItem(itemHrid, gameData).map((zone) => zone.name))];
    const where = zones.slice(0, 2).join(', ') || (getShopCoinCost(itemHrid) > 0 ? 'shop' : '');
    return { verb: 'Get', actionHrid: null, where };
}
