/**
 * Unpriced-item tracking for inventory totals.
 *
 * The badge manager writes 0 into a tile's value dataset when an item has no price at all, and every
 * total skips values <= 0, so a total that left something out read low with nothing to say so. A tile
 * that is expected to carry a price (not a currency, not untradeable trainee gear) stores its name in
 * `dataset.expectPrice`; a tile whose value on the summed side is still <= 0 is unpriced.
 */

import { GUESS_MARK } from '../../utils/chest-value-minimum.js';

/** Leading mark on a total that left something unpriced (the "at least" convention used across Toolasha). */
export const UNPRICED_MARK = '≥';

/** Tags a name whose value is counted but partial, inside the list `summarizeTileValues` returns. */
const PARTIAL_TAG = '\u0001';

/** Tags a name whose value is counted with an unpriced chest key not taken off, so it reads high. */
const KEY_TAG = '\u0002';

/** The dataset field that says so, per summed side. */
const KEY_FIELDS = { askValue: 'keyUnpricedAsk', bidValue: 'keyUnpricedBid' };

/** How many unpriced names a hover lists before "and N more". */
const MAX_LISTED_NAMES = 10;

/**
 * Sum the positive values of tiles on one side and collect the names of tiles that should have a price
 * on that side but do not.
 * @param {Iterable<HTMLElement>} tiles - Item tiles carrying the value datasets
 * @param {string} valueKey - Dataset key to sum, e.g. 'askValue'
 * @returns {{total: number, unpriced: string[]}} Total and distinct unpriced names, in tile order
 */
export function summarizeTileValues(tiles, valueKey) {
    let total = 0;
    const unpriced = new Set();
    for (const tile of tiles) {
        const value = parseFloat(tile.dataset[valueKey]);
        if (value > 0) {
            total += value;
            // A tile priced on part of what it is (a chest counted on its real-priced contents) is in the total
            // but the total is a floor: the name rides along with a tag so `unpricedTitle` can say why
            if (tile.dataset.partialValue) unpriced.add(`${PARTIAL_TAG}${tile.dataset.partialValue}`);
            const keyless = tile.dataset[KEY_FIELDS[valueKey]];
            if (keyless) unpriced.add(`${KEY_TAG}${keyless}`);
        } else if (tile.dataset.expectPrice) {
            unpriced.add(tile.dataset.expectPrice);
        }
    }
    return { total, unpriced: [...unpriced] };
}

/**
 * The mark in front of a total: "~" when it holds a chest whose unpriced key was not taken off (it can then be
 * high, so it is no floor), else "≥" when something was left out, else nothing.
 * @param {string[]} names - `unpriced` from `summarizeTileValues`
 * @returns {string}
 */
export function totalMark(names) {
    if (!names || names.length === 0) return '';
    return names.some((name) => name.startsWith(KEY_TAG)) ? GUESS_MARK : UNPRICED_MARK;
}

/**
 * Hover text naming the items a total left out.
 * @param {string[]} names
 * @returns {string} Empty when nothing was left out
 */
export function unpricedTitle(names) {
    if (!names || names.length === 0) return '';
    const list = (group) => {
        const shown = group.slice(0, MAX_LISTED_NAMES).join(', ');
        const more = group.length > MAX_LISTED_NAMES ? ` and ${group.length - MAX_LISTED_NAMES} more` : '';
        return `${shown}${more}`;
    };
    const partial = names.filter((name) => name.startsWith(PARTIAL_TAG)).map((name) => name.slice(1));
    const keyless = names.filter((name) => name.startsWith(KEY_TAG)).map((name) => name.slice(1));
    const unpriced = names.filter((name) => !name.startsWith(PARTIAL_TAG) && !name.startsWith(KEY_TAG));
    const lines = [];
    if (unpriced.length > 0) lines.push(`Not included, no market price: ${list(unpriced)}`);
    if (partial.length > 0) lines.push(`Counted, but not fully priced from orders: ${list(partial)}`);
    if (keyless.length > 0) lines.push(`Chest key has no price and is not taken off: ${list(keyless)}`);
    return lines.join('\n');
}
