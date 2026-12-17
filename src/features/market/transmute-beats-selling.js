/**
 * Whether transmuting one unit of an item beats selling it, over the player's gold rate.
 *
 * Asks the same function the tooltip's "Instead of selling" lines are drawn from (`liveSellRoutes`), so the
 * inventory dot and the Bulk Sell Assistant hint can never disagree with the tooltip. Nothing here is a
 * second formula: it reads one route out of that result.
 */

import { liveSellRoutes } from './alchemy-instead-of-buying.js';
import { formatKMB } from '../../utils/formatters.js';

/**
 * The transmute route's gain per hour of alchemy over the gold rate, when it clearly wins.
 *
 * Null when selling wins or ties, when no gold rate is set (the tooltip then shows no "over your gold rate"
 * figure), or when the figure is partial: an output unpriced, or a missing price anywhere in the working. A
 * partial figure is a floor, and a mark that might be wrong is worse than none.
 *
 * @param {string} itemHrid
 * @returns {{gainPerHour: number}|null}
 */
export function transmuteBeatsSelling(itemHrid) {
    if (!itemHrid) return null;
    const { routes } = liveSellRoutes(itemHrid);
    const route = routes?.find((candidate) => candidate.actionType === 'transmute');
    if (!route) return null;
    if (route.partlyUnpriced || (route.unpriced && route.unpriced.length > 0)) return null;
    if (!(route.timeCostPerUnit > 0) || !(route.secondsPerUnit > 0)) return null;
    const gainPerHour = (route.margin * 3600) / route.secondsPerUnit;
    if (!(gainPerHour > 0) || !Number.isFinite(gainPerHour)) return null;
    return { gainPerHour };
}

/**
 * The line the dot's hover and the Bulk Sell strip both say.
 * @param {number} gainPerHour
 * @returns {string}
 */
export function transmuteBeatsSellingText(gainPerHour) {
    return `Transmuting beats selling: +${formatKMB(gainPerHour)}/hr over your gold rate`;
}
