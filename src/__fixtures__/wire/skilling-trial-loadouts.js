/**
 * A foraging skilling trial measured on the TEST server on 2026-12-27: what the game stated at the start of each
 * tier, with the signed-up loadout changed during tier 6 (the game read the new gear from tier 7).
 *
 * Measured: the tier rows, the skill level, the garden's level, and every buff total.
 * Constructed: the loadout ids and names, the two body pieces and how the gear totals are spread over pieces (only
 * the sums were read), and the building's detail row (its field names are the game's; 2 levels a level is the fit
 * to E = 139 at level 15).
 */

/** `[seconds from the first tier's start, efficiency, progressPerAction, successRate]` for tiers 1-21 */
export const TRIAL_TIERS = [
    [0, 0.74, 241, 1],
    [12, 0.74, 241, 1],
    [25, 0.74, 241, 1],
    [37, 0.74, 241, 1],
    [52, 0.74, 241, 1],
    [73, 0.74, 241, 1],
    [89, 0.94, 269, 1],
    [107, 0.94, 269, 0.9584],
    [124, 0.94, 269, 0.8884],
    [144, 0.94, 269, 0.8184],
    [166, 0.94, 269, 0.7484],
    [194, 0.94, 269, 0.678],
    [219, 0.94, 269, 0.608],
    [246, 0.94, 269, 0.538],
    [275, 0.94, 269, 0.468],
    [314, 0.94, 269, 0.398],
    [348, 0.94, 269, 0.328],
    [391, 0.94, 269, 0.258],
    [439, 0.94, 269, 0.188],
    [496, 0.94, 269, 0.118],
    [566, 0.94, 269, 0.05],
];

/** The last tier's end, on the same clock */
export const TRIAL_END_SECONDS = 655;

/** Stated with every tier */
export const TRIAL_ACTION_MS = 2660;
export const TRIAL_DOUBLE_CHANCE = 0.555;

export const FORAGING_LEVEL = 109;
export const GARDEN_HRID = '/guild_buildings/garden';
export const GARDEN_LEVEL = 15;

export const BUILDING_DETAIL_MAP = {
    [GARDEN_HRID]: {
        buffs: [
            {
                uniqueHrid: '/buff_uniques/guild_building_foraging_level',
                typeHrid: '/buff_types/foraging_level',
                flatBoost: 2,
                flatBoostLevelBonus: 2,
            },
        ],
    },
};

const buff = (name, flatBoost) => ({ typeHrid: `/buff_types/${name}`, flatBoost, ratioBoost: 0 });
const FORAGING = '/action_types/foraging';

/** The character's buff maps for foraging. The tea map is there to show it is not read */
export const BUFF_MAPS = {
    houseActionTypeBuffsMap: { [FORAGING]: [buff('efficiency', 0.12), buff('wisdom', 0.068)] },
    guildActionTypeBuffsMap: { [FORAGING]: [buff('efficiency', 0.08), buff('action_speed', 0.07)] },
    achievementActionTypeBuffsMap: { [FORAGING]: [buff('efficiency', 0.02), buff('gathering', 0.02)] },
    communityActionTypeBuffsMap: { [FORAGING]: [buff('gathering', 0.295), buff('wisdom', 0.295)] },
    mooPassActionTypeBuffsMap: { [FORAGING]: [buff('wisdom', 0.05)] },
    consumableActionTypeBuffsMap: { [FORAGING]: [buff('foraging_level', 9.6), buff('efficiency', 0.192)] },
};

const piece = (noncombatStats, noncombatEnhancementBonuses = {}) => ({
    equipmentDetail: { noncombatStats, noncombatEnhancementBonuses },
});

export const ITEM_DETAILS = {
    // 0.1 + 50 steps (+20) x 0.002 = 0.2
    '/items/fixture_forager_top': piece({ foragingEfficiency: 0.1 }, { foragingEfficiency: 0.002 }),
    '/items/fixture_chef_top': piece({ cookingEfficiency: 0.2 }),
    '/items/fixture_shears': piece({ foragingSpeed: 2.448, foragingEfficiency: 0.4, foragingChallengeSuccess: 0.6792 }),
    '/items/fixture_gloves': piece({ skillingSpeed: 0.24, skillingEfficiency: 0.12 }),
    '/items/fixture_necklace': piece({ gatheringQuantity: 0.24 }),
};

/** A saved loadout's pieces, each at +20. `null` leaves the slot blank */
export function loadoutPieces({ body, tool = 'fixture_shears' }) {
    return [
        ['body', body],
        ['foraging_tool', tool],
        ['hands', 'fixture_gloves'],
        ['neck', 'fixture_necklace'],
    ]
        .filter(([, item]) => item)
        .map(([slot, item]) => ({
            itemLocationHrid: `/item_locations/${slot}`,
            itemHrid: `/items/${item}`,
            enhancementLevel: 20,
        }));
}
