/**
 * Talisman belt hrid aliases
 *
 * The game renamed the talisman belts and changed their hrids (measured on the test server 2026-12-13):
 * small_talisman_belt -> talisman_belt, medium_talisman_belt -> dragon_belt, large_talisman_belt -> orions_belt.
 * The live server still sends the old hrids until the patch ships there, and saved loadouts, sim snapshots and
 * sim builds keep whichever hrid they were saved with. Every reader of a belt hrid from saved or synced data
 * resolves it here against the item map it is about to look it up in, so a stored belt is never lost.
 * Stored records are never rewritten; only the lookup is.
 */

/** Old hrid -> new hrid */
const OLD_TO_NEW = Object.freeze({
    '/items/small_talisman_belt': '/items/talisman_belt',
    '/items/medium_talisman_belt': '/items/dragon_belt',
    '/items/large_talisman_belt': '/items/orions_belt',
    '/items/large_talisman_belt_refined': '/items/orions_belt_refined',
});

const NEW_TO_OLD = Object.freeze(
    Object.fromEntries(Object.entries(OLD_TO_NEW).map(([oldHrid, newHrid]) => [newHrid, oldHrid]))
);

/**
 * The hrid to look a belt up under: the hrid itself when the map has it, else its other name when the map has that,
 * else the hrid unchanged (so a miss stays a miss).
 * @param {string|null|undefined} hrid - A belt hrid as stored or received
 * @param {Object|null|undefined} itemDetailMap - The map the hrid is about to be looked up in
 * @returns {string|null|undefined} The hrid to use
 */
export function resolveBeltHrid(hrid, itemDetailMap) {
    if (!hrid || !itemDetailMap || itemDetailMap[hrid]) return hrid;
    const other = OLD_TO_NEW[hrid] || NEW_TO_OLD[hrid];
    return other && itemDetailMap[other] ? other : hrid;
}

/**
 * An item's details, finding a renamed belt under its other hrid.
 * @param {Object|null|undefined} itemDetailMap
 * @param {string|null|undefined} hrid
 * @returns {Object|undefined}
 */
export function getItemDetailResolved(itemDetailMap, hrid) {
    if (!hrid || !itemDetailMap) return undefined;
    return itemDetailMap[resolveBeltHrid(hrid, itemDetailMap)];
}

/**
 * A worn belt's label for a result header, "<name> +<level>", finding a renamed belt under its other hrid. A belt
 * missing from the map under both names reads "Unknown belt", never a real belt's name ("Talisman Belt" is now the
 * 1-slot belt's own name, so a fallback to it would mislabel a bigger belt as the smallest one).
 * @param {Object|null|undefined} itemDetailMap
 * @param {string|null|undefined} hrid - The belt hrid as stored or received
 * @param {number|null|undefined} enhancementLevel
 * @returns {string}
 */
export function beltLabel(itemDetailMap, hrid, enhancementLevel) {
    const name = getItemDetailResolved(itemDetailMap, hrid)?.name || 'Unknown belt';
    return `${name} +${enhancementLevel || 0}`;
}
