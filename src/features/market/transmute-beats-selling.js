/**
 * Whether an alchemy action (transmute, coinify or decompose) on one unit of an item beats selling it, over the
 * player's gold rate.
 *
 * Asks the same function the tooltip's "Instead of selling" lines are drawn from (`liveSellRoutes`), so the
 * inventory dot and the Bulk Sell Assistant hint can never disagree with the tooltip. Nothing here is a
 * second formula: it reads the routes out of that result and keeps the best.
 */

import { liveSellRoutes } from './alchemy-instead-of-buying.js';
import { formatKMB } from '../../utils/formatters.js';
import { isIronCowCharacter } from '../../utils/ironcow-valuation.js';

/** The actions that can turn a held item into more than its sale */
const ACTIONS = ['transmute', 'coinify', 'decompose'];
const VERB = { transmute: 'Transmuting', coinify: 'Coinifying', decompose: 'Decomposing' };

/**
 * One route's gain per hour of alchemy over the gold rate, when it clearly wins.
 *
 * Null when selling wins or ties, when no gold rate is set (the tooltip then shows no "over your gold rate"
 * figure), or when the figure is partial: an output unpriced, or a missing price anywhere in the working. A
 * partial figure is a floor, and a mark that might be wrong is worse than none.
 *
 * @param {Object} route - One of `liveSellRoutes(...).routes`
 * @returns {number|null}
 */
function gainOf(route) {
    if (route.partlyUnpriced || (route.unpriced && route.unpriced.length > 0)) return null;
    if (!(route.timeCostPerUnit > 0) || !(route.secondsPerUnit > 0)) return null;
    const gainPerHour = (route.margin * 3600) / route.secondsPerUnit;
    if (!(gainPerHour > 0) || !Number.isFinite(gainPerHour)) return null;
    return gainPerHour;
}

/**
 * The alchemy action that beats selling by the most per hour over the gold rate, if any clearly does. Routes whose
 * outputs buy offers do not cover are passed over (the tooltip lists them in gray).
 *
 * @param {string} itemHrid
 * @returns {{gainPerHour: number, gainPerUnit: number, actionType: 'transmute'|'coinify'|'decompose'}|null}
 *   `gainPerUnit` is one unit's margin over selling it, after the gold rate
 */
export function alchemyBeatsSelling(itemHrid) {
    // An Iron Cow character cannot sell on the market, so the tooltip draws no "Instead of selling" for it
    if (!itemHrid || isIronCowCharacter()) return null;
    const { routes } = liveSellRoutes(itemHrid);
    let best = null;
    for (const route of routes || []) {
        // A route buy offers do not cover is shown in the tooltip only
        if (!ACTIONS.includes(route.actionType) || route.backed === false) continue;
        const gainPerHour = gainOf(route);
        if (gainPerHour !== null && (!best || gainPerHour > best.gainPerHour)) {
            best = { gainPerHour, gainPerUnit: route.margin, actionType: route.actionType };
        }
    }
    return best;
}

/**
 * The hover's second line: what doing it to every held copy earns over selling them, once.
 * @param {number} gainPerUnit - One unit's margin over selling, after the gold rate
 * @param {number} held - Copies held
 * @returns {string} '' when none are held
 */
export function heldCopiesGainText(gainPerUnit, held) {
    if (!(held > 0) || !(gainPerUnit > 0)) return '';
    return `Your ${held.toLocaleString('en-US')}: +${formatKMB(gainPerUnit * held)} over selling them`;
}

/**
 * The line the dot's hover and the Bulk Sell strip both say.
 * @param {number|null} gainPerHour - Null gives no hourly figure (rarely sold, or none once bought copies are paid)
 * @param {string} [actionType='transmute']
 * @param {string} [held] - What holds the figure back
 * @returns {string}
 */
export function alchemyBeatsSellingText(gainPerHour, actionType = 'transmute', held = '') {
    const verb = VERB[actionType] || VERB.transmute;
    const mark = held ? ` (${held})` : '';
    if (gainPerHour === null) return `${verb} beats selling${mark}`;
    return `${verb} beats selling: +${formatKMB(gainPerHour)}/hr over your gold rate${mark}`;
}
