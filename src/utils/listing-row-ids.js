/**
 * Listing ids of My Listings rows, read from the game's own React keys.
 *
 * Each `<tr>` of the My Listings table is keyed by its listing id (measured
 * live 2026-11-18: the tr fiber's `key` is the id as a string, and its `.return`
 * is the tbody). Matching rows by item, price and rounded quantity cannot tell
 * two identical listings apart; the key can. One walk per table, not one per
 * row, because finding a fiber costs a walk of the whole React tree.
 */

import { fiberFor } from './react-click.js';

const MAX_ROW_FIBERS = 5000;

/**
 * Map each row of a table body to its listing id.
 * Rows with no readable key are left out, so the caller falls back to its own match.
 * @param {Element} tbody - The My Listings table body
 * @returns {Map<Element, string>} Row element to listing id (string)
 */
export function listingIdsByRow(tbody) {
    const ids = new Map();
    try {
        const tbodyFiber = fiberFor(tbody);
        if (!tbodyFiber) return ids;
        const stack = [];
        // Pushed last-first, so the map lists the rows in the order the game draws them
        const pushChildren = (parent) => {
            const children = [];
            for (let child = parent.child; child; child = child.sibling) children.push(child);
            for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
        };
        pushChildren(tbodyFiber);
        let guard = 0;
        while (stack.length && guard++ < MAX_ROW_FIBERS) {
            const fiber = stack.pop();
            const node = fiber.stateNode;
            if (fiber.tag === 5 && node?.tagName === 'TR') {
                if (fiber.key != null && fiber.key !== '' && /^\d+$/.test(String(fiber.key))) {
                    ids.set(node, String(fiber.key));
                }
                continue;
            }
            // A fragment or wrapper between the tbody and its rows
            pushChildren(fiber);
        }
    } catch (error) {
        console.error('[ListingRowIds] React key lookup failed:', error);
    }
    return ids;
}

export default { listingIdsByRow };
