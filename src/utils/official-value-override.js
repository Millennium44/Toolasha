/**
 * The game's own value for an item the high-enhancement cost rule would otherwise price.
 *
 * Shared by net worth and the inventory badges so both follow the same `networth_valueSource`
 * decision: badges and sort order must not disagree with the net worth total. The one exception: a value that
 * trades at a silly price lifted is held in the total alone (`believableValueFor`), as an absurd offer is.
 */

import config from '../core/config.js';
import marketAPI from '../api/marketplace.js';
import { ironCowBook } from './ironcow-valuation.js';
import { believableValueFor, refreshMarketValues } from './market-values.js';

/**
 * In officialValue mode the setting promises the game's number, so a published value wins at
 * every level, +13 and above included. Null in orderBook mode, for an Iron Cow character (whose
 * own valuation outranks it, as in resolveNetworthPrices), or when the game has no value.
 *
 * @param {string} itemHrid - Item HRID
 * @param {number} enhancementLevel - Enhancement level
 * @returns {number|null} The official value, or null to use the existing chain
 */
export function officialValueOverride(itemHrid, enhancementLevel) {
    if ((config.getSettingValue('networth_valueSource') || 'orderBook') !== 'officialValue') return null;
    if (ironCowBook(itemHrid, enhancementLevel)) return null;
    refreshMarketValues();
    const official = believableValueFor(itemHrid, enhancementLevel, { foreign: marketAPI.liveSourced === true });
    return official !== null && official > 0 ? official : null;
}
