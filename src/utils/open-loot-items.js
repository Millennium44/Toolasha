/**
 * Which stacks of a custom inventory tab the Open loot walk can open, and how many of each.
 *
 * Read by two bundles: the tab header (market) asks whether to draw its "Open loot" button, and the walk
 * (actions) builds its steps from the same answer. Pure reads of the data manager; no module state, so a copy per
 * bundle is harmless.
 *
 * Only `/item_categories/loot` is ever opened. `isOpenable` is also true for the scrolls (`seal_of_*`), and
 * opening one uses it up and starts a buff.
 */

import dataManager from '../core/data-manager.js';

export const LOOT_CATEGORY = '/item_categories/loot';
/** A bag can be sold on the market; the Cowbells inside cannot */
export const COWBELL_BAG = '/items/bag_of_10_cowbells';
const SCROLL_CATEGORY = '/item_categories/scroll';
const INVENTORY = '/item_locations/inventory';
const LINEBREAK_HRID = '__linebreak__';

/**
 * How many +0 copies of an item sit in the bag.
 * @param {string} hrid
 * @returns {number}
 */
export function heldLoot(hrid) {
    let count = 0;
    for (const item of dataManager.getInventory?.() || []) {
        if (!item || item.itemHrid !== hrid) continue;
        if ((item.itemLocationHrid || INVENTORY) !== INVENTORY) continue;
        if (Number(item.enhancementLevel) > 0) continue;
        count += Number(item.count) || 0;
    }
    return count;
}

/** @param {string} hrid @returns {string} */
export function lootName(hrid) {
    return (
        dataManager.getItemDetails?.(hrid)?.name ||
        String(hrid || '')
            .replace('/items/', '')
            .replace(/_/g, ' ')
    );
}

/**
 * What can be opened of one item right now: every check the walk makes at a step's arrival and again at the press.
 * @param {string} hrid
 * @returns {{count: number, held: number, keyHrid: string|null, keys: number|null, reason: string}} `count` is 0 when
 *   `reason` says why
 */
export function openableNow(hrid) {
    const details = dataManager.getItemDetails?.(hrid);
    const keyHrid = details?.openKeyItemHrid || null;
    const held = heldLoot(hrid);
    const keys = keyHrid ? heldLoot(keyHrid) : null;
    const answer = (count, reason) => ({ count, held, keyHrid, keys, reason });
    if (!details?.isOpenable || details.categoryHrid !== LOOT_CATEGORY) return answer(0, 'is not loot');
    if (hrid === COWBELL_BAG) return answer(0, 'left closed: a bag can be sold, opened Cowbells cannot');
    if (dataManager.isItemLocked?.(hrid, 0)) return answer(0, 'marked Lock');
    if (dataManager.isItemFavorite?.(hrid, 0)) return answer(0, 'marked Favorite');
    if (held <= 0) return answer(0, 'not in the inventory');
    if (keyHrid && keys <= 0) return answer(0, `no ${lootName(keyHrid)}`);
    return answer(keyHrid ? Math.min(held, keys) : held, '');
}

/**
 * Sort a tab's entries, in tab order, into stacks to open and openables left closed (with the reason). Anything that
 * cannot be opened at all (cheese, a sword, a line break) is not mentioned.
 *
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {{items: Array<{hrid: string, name: string}>, skipped: Array<{hrid: string, name: string, reason: string}>}}
 */
export function classifyLootEntries(entries) {
    const items = [];
    const skipped = [];
    const seen = new Set();
    for (const raw of entries || []) {
        if (typeof raw !== 'string' || !raw || raw === LINEBREAK_HRID || /\+\d+$/.test(raw)) continue;
        if (seen.has(raw)) continue;
        seen.add(raw);
        const details = dataManager.getItemDetails?.(raw);
        if (!details?.isOpenable) continue;
        const name = lootName(raw);
        if (details.categoryHrid === SCROLL_CATEGORY) {
            skipped.push({ hrid: raw, name, reason: 'a scroll: opening it starts a buff' });
            continue;
        }
        const { count, reason, keyHrid, keys, held } = openableNow(raw);
        if (count > 0) items.push({ hrid: raw, name });
        else skipped.push({ hrid: raw, name, reason, keyMissing: Boolean(keyHrid) && keys <= 0 && held > 0 });
    }
    return { items, skipped };
}

/**
 * Whether a tab holds at least one stack the walk could open: the header's test for drawing its button.
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {boolean}
 */
export function hasOpenableEntry(entries) {
    return classifyLootEntries(entries).items.length > 0;
}
