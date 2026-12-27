/**
 * The mark listing-pins.js puts on a pinned My Listings row, and the one ordering rule every row sorter
 * shares: pinned rows stand above the rest. With the feature off no row carries the mark.
 *
 * No module state lives here, so it is safe to load into more than one production bundle.
 */

import { listingIdsByRow } from './listing-row-ids.js';

export const PIN_MARK = 'mwiListingPinned';

/**
 * The My Listings table a watched node stands for. The class is matched by substring, so the node may be the
 * table's container, and the observer hands over an inserted container without its table.
 * @param {Element} node - A node carrying the table's class
 * @returns {Element|null} The table itself, or the one inside
 */
export function listingsTableOf(node) {
    if (node.tagName === 'TABLE') return node;
    return node.querySelector('table[class*="MarketplacePanel_myListingsTable"]');
}

/**
 * @param {Element} row - A My Listings row
 * @returns {boolean}
 */
export function isRowPinned(row) {
    return row?.dataset?.[PIN_MARK] === 'true';
}

/**
 * @param {Element[]} rows - Rows in the order in force
 * @returns {Element[]} Pinned rows first, each group keeping its order
 */
export function pinnedFirst(rows) {
    return [...rows.filter(isRowPinned), ...rows.filter((row) => !isRowPinned(row))];
}

/**
 * The rows in the order the game draws them, whatever has moved them in the page since.
 * @param {Element} tbody - The My Listings table body
 * @returns {Element[]|null} Rows the game's keys cannot name come last, as they stand; null when none can
 */
export function gameOrderRows(tbody) {
    const keyed = [...listingIdsByRow(tbody).keys()].filter((row) => row.parentElement === tbody);
    if (!keyed.length) return null;
    const named = new Set(keyed);
    return [...keyed, ...[...tbody.querySelectorAll('tr')].filter((row) => !named.has(row))];
}
