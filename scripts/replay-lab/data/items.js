/**
 * Which items the built character holds. hrids only, no game data: with the static data handed in, more kinds and the
 * longest real names are picked from it.
 */

const item = (name) => `/items/${name}`;

/** The longest item name in the game data of 2026-11-28 ("Grandmaster Cheesesmithing Charm") */
export const LONGEST_KNOWN_ITEM = item('grandmaster_cheesesmithing_charm');

/** Held items with no full market price (see prices.js): no entry at all, no offer on either side, no bid */
export const UNPRICED = {
    absent: item('cheese_brush'),
    noOffers: item('wooden_bow'),
    askOnly: item('cheese_hatchet'),
};

/** Raw materials: in a `huge` market these cost 10^13 and what is made from them sells for 1 or 2 coins */
export const RAW_ITEMS = ['milk', 'wheat', 'sugar', 'egg', 'log', 'cotton'].map(item);

const STACKED = [
    ...RAW_ITEMS,
    ...[
        'cheese',
        'azure_cheese',
        'lumber',
        'apple',
        'donut',
        'cupcake',
        'spaceberry_cake',
        'star_fruit_gummy',
        'milking_tea',
        'efficiency_tea',
        'wisdom_tea',
        'gathering_tea',
        'stamina_coffee',
        'task_token',
        'cowbell',
        'large_artisans_crate',
        'mirror_of_protection',
        'philosophers_stone',
        'enhancing_essence',
    ].map(item),
];

/** Held, but the game's market does not list them (no `isTradable` in the game data) */
export const NOT_ON_MARKET = ['task_token', 'cowbell', 'large_artisans_crate'].map(item);

/**
 * Gear rows as `[hrid, enhancement level, count, worn location or null]`. The sword is held at three levels, one of
 * them worn; the boots are a stack of three
 */
export const GEAR = [
    [item('cheese_sword'), 10, 1, 'main_hand'],
    [item('cheese_sword'), 0, 4, null],
    [item('cheese_sword'), 3, 1, null],
    [item('cheese_boots'), 5, 1, 'feet'],
    [item('cheese_boots'), 0, 3, null],
    [item('cheese_helmet'), 7, 1, 'head'],
    [item('linen_gloves'), 0, 3, null],
    [item('cheese_alembic'), 2, 1, 'alchemy_tool'],
    [item('azure_sword'), 12, 1, null],
    [item('gobo_stabber'), 8, 1, null],
    [UNPRICED.absent, 4, 1, 'milking_tool'],
    [UNPRICED.noOffers, 0, 3, null],
    [UNPRICED.askOnly, 1, 1, null],
];

/**
 * @param {Object|null} gameData - `init_client_data`, or null to use the built-in list alone
 * @param {number} [kinds] - How many kinds of stacked item to aim for
 * @returns {string[]} Item hrids held in stacks
 */
export function stackedItems(gameData, kinds = 250) {
    const out = [...STACKED, LONGEST_KNOWN_ITEM];
    const map = gameData?.itemDetailMap;
    if (!map) return out;
    const known = new Set([...out, ...GEAR.map(([hrid]) => hrid), item('coin')]);
    const longest = Object.keys(map).sort(
        (a, b) => (map[b].name?.length ?? 0) - (map[a].name?.length ?? 0) || a.localeCompare(b)
    )[0];
    if (longest && !known.has(longest)) {
        out.push(longest);
        known.add(longest);
    }
    // Spread across the whole table rather than its first letters
    const rest = Object.keys(map)
        .filter((hrid) => !known.has(hrid) && !map[hrid].equipmentDetail)
        .sort();
    const step = Math.max(1, Math.floor(rest.length / Math.max(1, kinds - out.length)));
    for (let i = 0; i < rest.length && out.length < kinds; i += step) out.push(rest[i]);
    return out;
}
