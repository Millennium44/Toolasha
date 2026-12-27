/**
 * Which pieces of a signed-up trial loadout can no longer be worn.
 */

import { parseWearable } from './loadout-equipment.js';

/**
 * @param {Array<{level: number}>} copies - At least one
 * @param {number} level - The level wanted
 * @returns {number} The held level closest to it, the higher on a tie
 */
function nearest(copies, level) {
    return copies.map((copy) => copy.level).sort((a, b) => Math.abs(a - level) - Math.abs(b - level) || b - a)[0];
}

/**
 * The pieces of a loadout the character no longer has a copy for. Blank slots keep what is worn, so they are
 * never missing. A loadout with `useExactEnhancement` needs that level; any other takes any owned copy. A piece
 * named in two slots needs two copies.
 *
 * @param {Object} loadout - A `characterLoadoutMap` entry
 * @param {Array<Object>} items - The character's items, inventory and worn
 * @returns {Array<{itemHrid: string, level: number, heldLevel: number|null}>} `heldLevel` is set for an exact
 *   piece whose item is still owned, at another level: the nearest one, the higher of two equally near
 */
export function missingPieces(loadout, items) {
    const owned = new Map();
    for (const item of items || []) {
        // Worn pieces do not reliably carry a count; only an explicit zero is a copy gone
        if (!item?.itemHrid || item.count === 0) continue;
        if (!owned.has(item.itemHrid)) owned.set(item.itemHrid, []);
        owned.get(item.itemHrid).push({ level: item.enhancementLevel || 0, count: item.count ?? 1 });
    }

    const exact = Boolean(loadout?.useExactEnhancement);
    const short = [];
    for (const [slot, hash] of Object.entries(loadout?.wearableMap || {})) {
        const piece = parseWearable(slot, hash);
        if (!piece) continue;
        const copy = owned
            .get(piece.itemHrid)
            ?.find((entry) => entry.count > 0 && (!exact || entry.level === piece.enhancementLevel));
        if (copy) copy.count -= 1;
        else short.push(piece);
    }

    return short.map((piece) => {
        const spare = (owned.get(piece.itemHrid) || []).filter((entry) => entry.count > 0);
        return {
            itemHrid: piece.itemHrid,
            level: piece.enhancementLevel,
            heldLevel: exact && spare.length ? nearest(spare, piece.enhancementLevel) : null,
        };
    });
}
