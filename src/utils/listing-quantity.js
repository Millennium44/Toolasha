/**
 * The quantity cell of a My Listings row, shared by the columns and the age record.
 */

import { parseGameNumber, gameDigitsSource } from './number-parser.js';

/**
 * The filled and order quantities from a listing row's quantity cell, e.g.
 * "62075 / 405K" or "0 / 1" (an enhancement-level prefix like "+7" is stripped
 * by the caller first).
 *
 * Built from {@link gameDigitsSource} rather than a hardcoded `[0-9,.]+`,
 * which assumed the separator is always a comma or a period — wrong in a
 * space-grouping locale, where the whole cell would fail to match at all.
 *
 * @param {string} text - The quantity cell's text, already stripped of any
 *   enhancement-level prefix
 * @returns {{filledQuantity: number, orderQuantity: number,
 *   filledSuffixMultiplier: number, orderSuffixMultiplier: number}|null} The two
 *   quantities and the abbreviation multiplier each was read with — the
 *   multiplier is what the caller compares a live quantity against with
 *   rounding tolerance — or null when the cell is not in the expected shape
 */
export function parseQuantityCell(text) {
    const digits = gameDigitsSource();
    const match = String(text || '').match(
        new RegExp(`(${digits})\\s*([KMB]?)\\s*\\/\\s*(${digits})\\s*([KMB]?)`, 'i')
    );
    if (!match) return null;

    const suffixMultiplier = (suffix) => {
        if (!suffix) return 1;
        const upper = suffix.toUpperCase();
        return upper === 'K' ? 1000 : upper === 'M' ? 1000000 : upper === 'B' ? 1000000000 : 1;
    };

    const filledSuffixMultiplier = suffixMultiplier(match[2]);
    const orderSuffixMultiplier = suffixMultiplier(match[4]);
    return {
        filledQuantity: Math.round(parseGameNumber(match[1]) * filledSuffixMultiplier),
        orderQuantity: Math.round(parseGameNumber(match[3]) * orderSuffixMultiplier),
        filledSuffixMultiplier,
        orderSuffixMultiplier,
    };
}

/**
 * Whether a listing's exact quantity is what a cell shows. An abbreviated cell
 * is cut ("405K" covers 405,000 to 405,999), so it names a range.
 *
 * @param {number} quantity - The listing's exact quantity
 * @param {number} shown - The quantity read from the cell
 * @param {number} [suffixMultiplier=1] - The abbreviation it was read with
 * @returns {boolean}
 */
export function quantityShownAs(quantity, shown, suffixMultiplier = 1) {
    if (suffixMultiplier <= 1) return quantity === shown;
    return Math.floor(quantity / suffixMultiplier) === Math.floor(shown / suffixMultiplier);
}
