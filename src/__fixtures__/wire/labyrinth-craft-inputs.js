/**
 * The labyrinth materials and two of the recipes made from them, as the game sends them, for tests of which gear the
 * Craft & Enhance window takes beside the dungeon recipes.
 *
 * Source: `initClientData` of the live game, data version 2026-12-24. Entries are trimmed to the fields read.
 *
 * Shapes worth knowing:
 *  - A recipe's `category` is by equipment slot (`/action_categories/tailoring/feet`), never "labyrinth".
 *  - Labyrinth shop lines carry one `cost` in `/items/labyrinth_token`, not a `costs` array.
 *  - The shop also sells capes (equipment, untradable), which are not materials.
 *  - A ★ recipe upgrades its base item, keeps its enhancement and takes Labyrinth Refinement Shards.
 */

const shopLine = (name, count) => ({
    hrid: `/labyrinth_shop_items/${name}`,
    itemHrid: `/items/${name}`,
    cost: { itemHrid: '/items/labyrinth_token', count },
    outputCount: 1,
});

/** `labyrinthShopItemDetailMap`, trimmed */
export const LABYRINTH_SHOP = {
    '/labyrinth_shop_items/pathfinder_lodestone': shopLine('pathfinder_lodestone', 1000),
    '/labyrinth_shop_items/explorers_compass': shopLine('explorers_compass', 1500),
    '/labyrinth_shop_items/labyrinth_refinement_shard': shopLine('labyrinth_refinement_shard', 500),
};

export const PATHFINDER_BOOTS_ACTION = {
    hrid: '/actions/tailoring/pathfinder_boots',
    type: '/action_types/tailoring',
    category: '/action_categories/tailoring/feet',
    name: 'Pathfinder Boots',
    upgradeItemHrid: '',
    retainAllEnhancement: false,
    inputItems: [
        { itemHrid: '/items/pathfinder_lodestone', count: 10 },
        { itemHrid: '/items/umbral_boots', count: 30 },
        { itemHrid: '/items/centaur_boots', count: 12 },
    ],
    outputItems: [{ itemHrid: '/items/pathfinder_boots', count: 1 }],
};

export const EXPLORERS_WATCH_REFINED_ACTION = {
    hrid: '/actions/crafting/explorers_watch_refined',
    type: '/action_types/crafting',
    category: '/action_categories/crafting/off_hand',
    name: "Explorer's Watch ★",
    upgradeItemHrid: '/items/explorers_watch',
    retainAllEnhancement: true,
    inputItems: [{ itemHrid: '/items/labyrinth_refinement_shard', count: 150 }],
    outputItems: [{ itemHrid: '/items/explorers_watch_refined', count: 1 }],
};
