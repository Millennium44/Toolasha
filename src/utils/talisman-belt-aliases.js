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

/**
 * A belt's other hrid (old for new, new for old), or null for any other item. For stores keyed by item hrid that
 * are not looked up in an item map: a record saved under one name still matches the belt under the other.
 * @param {string|null|undefined} hrid
 * @returns {string|null}
 */
export function otherBeltHrid(hrid) {
    if (!hrid) return null;
    return OLD_TO_NEW[hrid] || NEW_TO_OLD[hrid] || null;
}

/**
 * A belt's current (post-rename) hrid, for grouping records saved under either name; any other hrid unchanged.
 * @param {string|null|undefined} hrid
 * @returns {string|null|undefined}
 */
export function currentBeltHrid(hrid) {
    return (hrid && OLD_TO_NEW[hrid]) || hrid;
}

/**
 * The hrids to look an item up under in a store keyed by item hrid, in order: the hrid asked with first, then a
 * belt's other name. When a store holds both names for one belt, the entry under the hrid asked with wins (callers
 * ask with the name the game lists now). Stored records are never rewritten; only the lookup is.
 * @param {string|null|undefined} hrid
 * @returns {string[]} Empty for no hrid
 */
export function storeHridsFor(hrid) {
    if (!hrid) return [];
    const other = otherBeltHrid(hrid);
    return other ? [hrid, other] : [hrid];
}

/**
 * Whether two item hrids name the same item (equal, or one belt under its old and new hrid).
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {boolean}
 */
export function sameItemHrid(a, b) {
    if (!a || !b) return false;
    return a === b || otherBeltHrid(a) === b;
}

/**
 * The key to look a stored item hrid up under in a live map keyed by item hrid (an inventory tile map, a count map):
 * the hrid itself when the map has it, else a belt's other name when the map has that, else the hrid unchanged. A
 * `+N` enhancement suffix is kept.
 * @param {string|null|undefined} key - A stored hrid, possibly with `+N`
 * @param {(key: string) => boolean} has - Whether the live map holds a key
 * @returns {string|null|undefined}
 */
export function resolveStoredHrid(key, has) {
    if (!key || has(key)) return key;
    const match = /^(.*?)(\+\d+)?$/.exec(key);
    const other = otherBeltHrid(match[1]);
    if (!other) return key;
    const alias = other + (match[2] || '');
    return has(alias) ? alias : key;
}

/**
 * A set of stored item hrids plus each belt's other name at the same `+N` level, so a membership check by the name
 * the game lists now finds a row saved under the old one (and the reverse).
 * @param {Iterable<string>} hrids - Stored hrids, possibly with a `+N` level
 * @returns {Set<string>}
 */
export function withBeltAliases(hrids) {
    const set = new Set(hrids || []);
    for (const hrid of [...set]) {
        const [, base, level = ''] = /^(.*?)(\+\d+)?$/.exec(String(hrid));
        const other = otherBeltHrid(base);
        if (other) set.add(other + level);
    }
    return set;
}
