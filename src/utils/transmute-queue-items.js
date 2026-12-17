/**
 * Which entries of a custom inventory tab the alchemy queue walk can take.
 *
 * Read by two bundles: the tab header (market) asks whether to draw its "Queue alchemy" button, and the walk
 * (actions) builds its steps from the same answer, so both agree on what counts. Pure functions over the game data
 * the data manager holds; no module state, so a copy per bundle is harmless.
 */

import dataManager from '../core/data-manager.js';
import { resolveStoredHrid } from './talisman-belt-aliases.js';

/** The transmute action, one action for every item */
export const TRANSMUTE_ACTION = '/actions/alchemy/transmute';
/** The alchemy actions the walk may queue, in the order a tie between them is broken */
export const ALCHEMY_ACTION_TYPES = ['coinify', 'decompose', 'transmute'];

/**
 * The action hrid of an alchemy tab.
 * @param {string} type - coinify, decompose or transmute
 * @returns {string}
 */
export function alchemyActionHrid(type) {
    return `/actions/alchemy/${type}`;
}

/**
 * The alchemy actions an item has, in tie-break order (the profit calculator's own tests for each).
 * @param {Object|null|undefined} details - The item's game details
 * @returns {Array<'coinify'|'decompose'|'transmute'>}
 */
export function availableAlchemyActions(details) {
    const alchemy = details?.alchemyDetail;
    if (!alchemy) return [];
    const types = [];
    if (alchemy.isCoinifiable === true) types.push('coinify');
    if (alchemy.decomposeItems) types.push('decompose');
    if (alchemy.transmuteDropTable) types.push('transmute');
    return types;
}
/** The custom tabs' line-break marker (custom-tabs-data.js LINEBREAK_HRID), not an item */
const LINEBREAK_HRID = '__linebreak__';
const INVENTORY = '/item_locations/inventory';

/**
 * Split a stored tab entry into its base item and `+N` level.
 * @param {string} entry - e.g. `/items/foo` or `/items/foo+3`
 * @returns {{hrid: string, level: number}}
 */
function splitEntry(entry) {
    const match = /^(.*?)\+(\d+)$/.exec(entry);
    return match ? { hrid: match[1], level: Number(match[2]) } : { hrid: entry, level: 0 };
}

/**
 * How many of an item sit in the bag, plain (+0) copies and enhanced ones apart.
 * @param {string} hrid
 * @param {Array} inventory - `dataManager.getInventory()`
 * @returns {{plain: number, enhanced: number}}
 */
export function heldCounts(hrid, inventory = dataManager.getInventory?.() || []) {
    let plain = 0;
    let enhanced = 0;
    for (const item of inventory) {
        if (!item || item.itemHrid !== hrid) continue;
        if ((item.itemLocationHrid || INVENTORY) !== INVENTORY) continue;
        const count = Number(item.count) || 0;
        if (Number(item.enhancementLevel) > 0) enhanced += count;
        else plain += count;
    }
    return { plain, enhanced };
}

/**
 * Sort a tab's entries, in tab order, into items the walk can take and items it skips (with the reason).
 *
 * A `+N` entry is skipped (the walk queues +0 stacks), and so is an item with no alchemy action, one not
 * in the bag as a +0 stack, and a second entry naming an item already taken. Line breaks are not items. The alchemy
 * level check needs the calculator and is the walk's, not this list's.
 *
 * @param {Array<string>} entries - The tab's own `items`
 * @param {Array} [inventory] - Defaults to the data manager's
 * @returns {{items: Array<{hrid: string, name: string, held: number, actions: string[]}>, skipped: Array<{hrid: string, name: string,
 *   reason: string}>}}
 */
export function classifyTransmuteEntries(entries, inventory = dataManager.getInventory?.() || []) {
    const items = [];
    const skipped = [];
    const seen = new Set();
    const known = (hrid) => Boolean(dataManager.getItemDetails?.(hrid));
    for (const raw of entries || []) {
        if (typeof raw !== 'string' || !raw || raw === LINEBREAK_HRID) continue;
        const entry = resolveStoredHrid(raw, (key) => known(splitEntry(key).hrid));
        const { hrid, level } = splitEntry(entry);
        const details = dataManager.getItemDetails?.(hrid);
        const name = details?.name || hrid.replace('/items/', '').replace(/_/g, ' ');
        if (level > 0) {
            skipped.push({ hrid, name: `${name} +${level}`, reason: 'enhanced — only +0 stacks are queued' });
            continue;
        }
        if (seen.has(hrid)) continue;
        seen.add(hrid);
        const actions = availableAlchemyActions(details);
        if (actions.length === 0) {
            skipped.push({ hrid, name, reason: 'has no alchemy action' });
            continue;
        }
        const { plain, enhanced } = heldCounts(hrid, inventory);
        if (plain <= 0) {
            skipped.push({
                hrid,
                name,
                reason: enhanced > 0 ? 'only enhanced copies are held' : 'not in the inventory',
            });
            continue;
        }
        items.push({ hrid, name, held: plain, actions });
    }
    return { items, skipped };
}

/**
 * Whether a tab holds at least one item the walk could take: the header's test for drawing its button.
 * @param {Array<string>} entries - The tab's own `items`
 * @returns {boolean}
 */
export function hasTransmutableEntry(entries) {
    return classifyTransmuteEntries(entries).items.length > 0;
}
