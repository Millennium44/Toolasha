/**
 * Where a material comes from for a character that cannot buy it, for the surfaces that would otherwise say "buy".
 */

import dataManager from '../../core/data-manager.js';
import { findActionForItem } from '../../utils/item-navigation.js';
import { zonesDroppingItem } from '../../utils/drop-sources.js';
import { getShopCoinCost } from '../../utils/game-lookups.js';

/**
 * @param {string} itemHrid - A material nothing in the plan makes
 * @returns {{verb: 'Gather'|'Get', actionHrid: string|null, where: string}} `actionHrid` is the gathering action,
 *   null when no gathering spot drops it; `where` is '' when no source is known
 */
export function leafSource(itemHrid) {
    const gameData = dataManager.getInitClientData();
    const found = findActionForItem(itemHrid);
    if (found?.type === 'gathering') {
        const where = gameData?.actionDetailMap?.[found.actionHrid]?.name || '';
        return { verb: 'Gather', actionHrid: found.actionHrid, where };
    }
    const zones = [...new Set(zonesDroppingItem(itemHrid, gameData).map((zone) => zone.name))];
    const where = zones.slice(0, 2).join(', ') || (getShopCoinCost(itemHrid) > 0 ? 'shop' : '');
    return { verb: 'Get', actionHrid: null, where };
}
