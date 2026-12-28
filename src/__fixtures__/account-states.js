/**
 * Made-up accounts for the account state (`src/utils/account-state.js`) and what is built on it.
 *
 * Every account is invented: ids are 9000xx, and coins, levels and gear were chosen, not read off a character. What is
 * the game's own: item, room and buff details (checked against the game data of 2026-12-24, trimmed to the fields read
 * here; belts and talisman lines from `talisman-bonuses.js`), the room bills, and the XP totals of the levels used. Two
 * exceptions: an equipment name is made from its hrid, and the cape lists one of its three level requirements. Every
 * price is made up.
 *
 * `buildInitCharacterData` is CONSTRUCTED, not a capture: no whole `init_character_data` message is on file. Its rows
 * have the field names of the captures in `wire/` (items, skills, character actions), and of the fields `data-manager`
 * and its readers take off that message.
 */

import { MODIFIER_DETAILS, RENAMED_BELT_ITEMS, TALISMAN_ENHANCEMENT_TABLE } from './talisman-bonuses.js';

export const TAKEN_AT = Date.parse('2026-12-28T12:00:00Z');
const HOUR_MS = 3_600_000;

const at = (slot) => `/item_locations/${slot}`;
const type = (name) => `/action_types/${name}`;
const skill = (name) => `/skills/${name}`;
const item = (name) => `/items/${name}`;
const piece = (name, enhancementLevel = 0) => ({ itemHrid: item(name), enhancementLevel });

const SKILLING = [
    'milking',
    'foraging',
    'woodcutting',
    'cheesesmithing',
    'crafting',
    'tailoring',
    'cooking',
    'brewing',
    'alchemy',
    'enhancing',
];
const COMBAT = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
export const KIT_TYPES = [...SKILLING, 'combat'].map(type);

const ROOMS = {
    dairy_barn: 'milking',
    garden: 'foraging',
    log_shed: 'woodcutting',
    forge: 'cheesesmithing',
    workshop: 'crafting',
    sewing_parlor: 'tailoring',
    kitchen: 'cooking',
    brewery: 'brewing',
    laboratory: 'alchemy',
    observatory: 'enhancing',
    dining_room: 'stamina',
    library: 'intelligence',
    dojo: 'attack',
    gym: 'melee',
    armory: 'defense',
    archery_range: 'ranged',
    mystical_study: 'magic',
};

/** `levelExperienceTable` at the levels used here: total XP on reaching the level */
export const LEVEL_XP = { 1: 0, 2: 33, 25: 6805, 40: 33697, 55: 154009, 85: 2671127 };

/** `upgradeCostsMap` of the rooms the tests build, by level reached */
const ROOM_BILLS = {
    dairy_barn: { 1: { coin: 500_000, lumber: 75, milk: 1500, cheese_brush: 6 } },
    garden: {
        1: { coin: 500_000, lumber: 75, egg: 500, wheat: 500, cotton: 750, cheese_shears: 6 },
        2: {
            coin: 2_000_000,
            lumber: 150,
            birch_lumber: 150,
            egg: 1000,
            blueberry: 1000,
            wheat: 1000,
            apple: 500,
            cotton: 1500,
            flax: 1500,
            cheese_shears: 9,
            verdant_shears: 9,
        },
    },
    kitchen: { 1: { coin: 500_000, lumber: 75, sugar: 2000, egg: 500, wheat: 500, cheese_spatula: 6 } },
};
/** Invented unit prices of what those bills ask for */
export const MATERIAL_PRICES = {
    coin: 1,
    lumber: 200,
    birch_lumber: 300,
    milk: 40,
    egg: 50,
    blueberry: 60,
    wheat: 30,
    apple: 45,
    cotton: 40,
    flax: 70,
    sugar: 10,
    cheese_brush: 1500,
    cheese_shears: 1500,
    cheese_spatula: 1500,
    verdant_shears: 6000,
};

// --- Game data -----------------------------------------------------------------------------------------------------

const equipment = (name, slot, extra = {}, isTradable = true) => ({
    [item(name)]: {
        hrid: item(name),
        name: name
            .split('_')
            .map((word) => word[0].toUpperCase() + word.slice(1))
            .join(' '),
        categoryHrid: '/item_categories/equipment',
        // The game leaves the field off what cannot be traded
        ...(isTradable ? { isTradable: true } : {}),
        equipmentDetail: { type: `/equipment_types/${slot}`, levelRequirements: [], ...extra },
    },
});
const drink = (name) => ({
    [item(name)]: { hrid: item(name), categoryHrid: '/item_categories/drink', isTradable: true },
});
const needs = (name, level) => ({ levelRequirements: [{ skillHrid: skill(name), level }] });
const usable = (names) => Object.fromEntries(names.map((name) => [type(name), true]));

/** A trimmed `initClientData` holding everything the accounts below own */
export const ACCOUNT_CLIENT_DATA = {
    actionTypeDetailMap: Object.fromEntries(
        [...SKILLING, 'combat', 'labyrinth', 'special'].map((name) => [type(name), { hrid: type(name) }])
    ),
    skillDetailMap: Object.fromEntries(
        [...SKILLING, ...COMBAT, 'total_level'].map((name) => [skill(name), { hrid: skill(name) }])
    ),
    actionDetailMap: {
        '/actions/milking/cow': { hrid: '/actions/milking/cow', type: type('milking') },
        '/actions/foraging/egg': { hrid: '/actions/foraging/egg', type: type('foraging') },
    },
    houseRoomDetailMap: Object.fromEntries(
        Object.entries(ROOMS).map(([room, name]) => [
            `/house_rooms/${room}`,
            {
                skillHrid: skill(name),
                upgradeCostsMap: Object.fromEntries(
                    Object.entries(ROOM_BILLS[room] || {}).map(([level, bill]) => [
                        level,
                        Object.entries(bill).map(([name_, count]) => ({ itemHrid: item(name_), count })),
                    ])
                ),
            },
        ])
    ),
    itemDetailMap: {
        [item('coin')]: { hrid: item('coin'), name: 'Coin' },
        [item('milk')]: { hrid: item('milk'), name: 'Milk', isTradable: true },
        [item('seal_of_efficiency')]: {
            hrid: item('seal_of_efficiency'),
            name: 'Scroll Of Efficiency',
            scrollDetail: { personalBuffTypeHrid: '/personal_buff_types/efficiency' },
        },
        ...drink('gathering_tea'),
        ...drink('efficiency_tea'),
        ...drink('wisdom_tea'),
        ...equipment('burble_brush', 'milking_tool', needs('milking', 35)),
        ...equipment('crimson_brush', 'milking_tool', {
            ...needs('milking', 50),
            noncombatStats: { milkingSpeed: 0.6, milkingChallengeSuccess: 0.08 },
        }),
        ...equipment('rainbow_brush', 'milking_tool', needs('milking', 65)),
        ...equipment('crimson_shears', 'foraging_tool', needs('foraging', 50)),
        ...equipment('earrings_of_gathering', 'earrings', { noncombatStats: { gatheringQuantity: 0.02 } }),
        ...equipment('necklace_of_efficiency', 'neck', { noncombatStats: { skillingEfficiency: 0.02 } }),
        ...equipment('gatherer_cape_refined', 'back', needs('milking', 100), false),
        ...equipment('arcane_bow', 'two_hand', needs('ranged', 80)),
        ...equipment('spiked_bulwark', 'two_hand', needs('defense', 85)),
        ...Object.fromEntries(
            // Sold on the market since the rename; the talisman fixture leaves the field out
            Object.entries(RENAMED_BELT_ITEMS).map(([hrid, belt]) => [hrid, { ...belt, isTradable: true }])
        ),
        ...equipment('cheese_brush', 'milking_tool', needs('milking', 1)),
    },
    personalBuffTypeDetailMap: {
        '/personal_buff_types/efficiency': {
            hrid: '/personal_buff_types/efficiency',
            name: 'Efficiency',
            usableInActionTypeMap: usable(SKILLING.filter((name) => name !== 'enhancing')),
            buff: { typeHrid: '/buff_types/efficiency', ratioBoost: 0, flatBoost: 0.14, duration: 1_800_000_000_000 },
        },
    },
    communityBuffTypeDetailMap: {
        '/community_buff_types/gathering_quantity': {
            hrid: '/community_buff_types/gathering_quantity',
            name: 'Gathering Quantity',
            usableInActionTypeMap: usable(['foraging', 'milking', 'woodcutting']),
            buff: { typeHrid: '/buff_types/gathering', flatBoost: 0.2, flatBoostLevelBonus: 0.005 },
        },
    },
    talismanModifierDetailMap: MODIFIER_DETAILS,
    enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
};

// --- States --------------------------------------------------------------------------------------------------------

/**
 * One account. Every kit wears `worn` unless `kits` says otherwise.
 * @param {Object} parts
 * @returns {Object} A fresh `AccountState`, not frozen
 */
function account({ characterId, levels = {}, items = [], worn = {}, kits = {}, rooms = {}, ambient = {}, ...rest }) {
    const levelOf = (name) => levels[name] ?? 1;
    const names = [...SKILLING, ...COMBAT];
    return structuredClone({
        v: 1,
        takenAt: TAKEN_AT,
        source: 'fixture',
        characterId,
        gameMode: 'standard',
        coins: 0,
        skills: {
            ...Object.fromEntries(
                names.map((name) => [skill(name), { level: levelOf(name), experience: LEVEL_XP[levelOf(name)] }])
            ),
            [skill('total_level')]: { level: names.reduce((sum, name) => sum + levelOf(name), 0), experience: 0 },
        },
        items,
        kits: Object.fromEntries(
            KIT_TYPES.map((actionType) => [
                actionType,
                {
                    equipment: Object.fromEntries(
                        Object.entries(kits[actionType] ?? worn).map(([slot, held]) => [at(slot), held])
                    ),
                    drinks: [null, null, null],
                    from: 'worn',
                },
            ])
        ),
        loadoutPieces: [],
        houseRooms: Object.fromEntries(Object.keys(ROOMS).map((room) => [`/house_rooms/${room}`, rooms[room] ?? 0])),
        ambient: {
            communityBuffs: [],
            personalBuffs: {},
            achievementBuffs: {},
            guildBuffs: {},
            mooPassEndsAt: null,
            talismanBonuses: Object.fromEntries(KIT_TYPES.map((actionType) => [actionType, {}])),
            expiring: [],
            ...ambient,
        },
        schedule: { hoursPerDay: 24, shares: { [type('milking')]: 1 } },
        otherIncomePerDay: { value: 0, low: 0, high: 0, from: 'none' },
        ...rest,
    });
}

const TOOLS = { milking: 'brush', foraging: 'shears', woodcutting: 'hatchet' };
const ROOM_OF = { milking: 'dairy_barn', foraging: 'garden', woodcutting: 'log_shed' };
/** Tool tiers and the skill level each asks for */
const TIERS = [
    ['cheese', 1],
    ['verdant', 10],
    ['azure', 20],
    ['burble', 35],
    ['crimson', 50],
    ['rainbow', 65],
    ['holy', 80],
    ['celestial', 90],
];
const BENCH_COINS = { 25: 400_000, 55: 2_500_000, 85: 12_000_000 };

/**
 * The nine accounts of the roadmap bench: one gathering skill at level 25, 55 or 85, one tool, its room at 1, no teas.
 * @param {number} [behind] - How many tiers the tool is below the best its level allows; 0 is a kept-up account
 * @returns {Object[]} Fresh states, not frozen
 */
export function buildBenchAccounts(behind = 2) {
    return Object.keys(TOOLS).flatMap((name, row) =>
        Object.keys(BENCH_COINS).map((key, column) => {
            const level = Number(key);
            const usableTiers = TIERS.filter(([, needed]) => needed <= level);
            const [tier] = usableTiers[Math.max(0, usableTiers.length - 1 - behind)];
            const tool = piece(`${tier}_${TOOLS[name]}`);
            return account({
                characterId: 900_001 + row * 3 + column,
                coins: BENCH_COINS[level],
                levels: { [name]: level },
                items: [{ ...tool, count: 1 }],
                worn: { [`${name}_tool`]: tool },
                rooms: { [ROOM_OF[name]]: 1 },
                schedule: { hoursPerDay: 24, shares: { [type(name)]: 1 } },
            });
        })
    );
}

const TWO_SKILLS = { hoursPerDay: 24, shares: { [type('milking')]: 0.6, [type('foraging')]: 0.4 } };
const EARRINGS = piece('earrings_of_gathering', 2);
const BRUSH = piece('burble_brush', 3);
const SHEARS = piece('crimson_shears');

/**
 * The awkward accounts, by what is awkward about them.
 * @returns {Object<string, Object>} Fresh states, not frozen
 */
export function buildHardAccounts() {
    const tools = { milking_tool: BRUSH, foraging_tool: SHEARS };
    const sealEnd = TAKEN_AT + HOUR_MS;
    const seal = { typeHrid: '/buff_types/efficiency', flatBoost: 0.14 };
    return {
        // One pair of +2 earrings, worn by milking and foraging; no other kit has any
        sharedEarrings: account({
            characterId: 900_010,
            coins: 5_000_000,
            levels: { milking: 55, foraging: 55 },
            items: [BRUSH, SHEARS, EARRINGS].map((held) => ({ ...held, count: 1 })),
            worn: tools,
            kits: {
                [type('milking')]: { ...tools, earrings: EARRINGS },
                [type('foraging')]: { ...tools, earrings: EARRINGS },
            },
            schedule: TWO_SKILLS,
        }),
        // Two +3 brushes, beside three +0 ones of the same name
        ownedTwice: account({
            characterId: 900_011,
            coins: 5_000_000,
            levels: { milking: 55 },
            items: [
                { ...BRUSH, count: 2 },
                { ...piece('burble_brush'), count: 3 },
            ],
            worn: { milking_tool: BRUSH },
        }),
        untradableWorn: account({
            characterId: 900_012,
            coins: 5_000_000,
            levels: { milking: 85 },
            items: [{ ...piece('gatherer_cape_refined', 5), count: 1, sellable: false }],
            worn: { back: piece('gatherer_cape_refined', 5) },
        }),
        ironCow: account({
            characterId: 900_013,
            gameMode: 'ironcow',
            coins: 5_000_000,
            levels: { milking: 55 },
            items: [{ ...BRUSH, count: 1 }],
            worn: { milking_tool: BRUSH },
        }),
        sealEndingSoon: account({
            characterId: 900_014,
            coins: 5_000_000,
            levels: { milking: 55 },
            items: [{ ...BRUSH, count: 1 }],
            worn: { milking_tool: BRUSH },
            ambient: {
                personalBuffs: { [type('milking')]: [{ ...seal, endsAt: sealEnd }] },
                expiring: [
                    { what: 'Scroll Of Efficiency', endsAt: sealEnd, actionTypes: [type('milking')], buffs: [seal] },
                ],
            },
        }),
        // Orion's Belt +10: talisman power 0.2 + 14.5 x 0.004 = 0.258, over a grade 2 Milking Speed line (0.045)
        talismanBelt: account({
            characterId: 900_015,
            coins: 5_000_000,
            levels: { milking: 55 },
            items: [
                { ...BRUSH, count: 1 },
                { ...piece('orions_belt', 10), count: 1 },
            ],
            worn: { milking_tool: BRUSH, belt: piece('orions_belt', 10) },
            ambient: {
                talismanBonuses: Object.fromEntries(
                    KIT_TYPES.map((actionType) => [
                        actionType,
                        { noncombat: { milkingSpeed: 0.045 * 1.258 }, buffs: {}, combat: {} },
                    ])
                ),
            },
        }),
        empty: account({ characterId: 900_016, schedule: { hoursPerDay: 24, shares: {} } }),
    };
}

// --- The login message ---------------------------------------------------------------------------------------------

export const WIRE_ID = 900_020;

let rowId = 900_100;
/** One `characterItems` row. A worn piece is a row whose location is its slot */
export function itemRow(name, { slot = 'inventory', enhancementLevel = 0, count = 1 } = {}) {
    const location = at(slot);
    return {
        id: rowId++,
        characterID: WIRE_ID,
        itemLocationHrid: location,
        itemHrid: item(name),
        enhancementLevel,
        count,
        offlineCount: 0,
        hash: `${WIRE_ID}::${location}::${item(name)}::${enhancementLevel}`,
        createdAt: '2026-08-05T19:50:54Z',
        updatedAt: '2026-12-28T11:00:00Z',
    };
}

/** One `characterLoadoutMap` entry. `pieces`: slot to `[item, enhancementLevel]` */
export function loadoutRow(name, actionType, pieces = {}, overrides = {}) {
    return {
        characterID: WIRE_ID,
        name,
        actionTypeHrid: actionType,
        isDefault: true,
        useExactEnhancement: false,
        ordinal: 0,
        wearableMap: Object.fromEntries(
            Object.entries(pieces).map(([slot, [held, level = 0]]) => [
                at(slot),
                `${WIRE_ID}::${at(slot)}::${item(held)}::${level}`,
            ])
        ),
        drinkItemHrids: ['', '', ''],
        foodItemHrids: ['', '', ''],
        abilityMap: {},
        ...overrides,
    };
}

const drinkSlot = (actionType, slotIndex, name, isActive = true) => ({
    characterID: WIRE_ID,
    actionTypeHrid: actionType,
    consumableSlotTypeHrid: '/consumable_slot_types/drink',
    slotIndex,
    itemHrid: item(name),
    isActive,
    duration: 0,
});

/**
 * A login. Worn: a +3 Burble Brush, +2 earrings, a +10 Orion's Belt with one skilling talisman, a bow. The
 * Milking loadout (id 12) names the +7 Crimson Brush (at the stale +0 a loadout hash carries) and Gathering Tea; the
 * All Skills one (id 3) a necklace; Foraging runs on All Skills. One scroll of Efficiency ends in an hour.
 * @param {Object} [overrides] - Fields replaced on the message
 * @returns {Object} A fresh payload
 */
export function buildInitCharacterData(overrides = {}) {
    const milking = type('milking');
    const foraging = type('foraging');
    const scroll = {
        uniqueHrid: '/buff_uniques/personal_efficiency',
        typeHrid: '/buff_types/efficiency',
        ratioBoost: 0,
        flatBoost: 0.14,
        startTime: '0001-01-01T00:00:00Z',
        duration: 1_800_000_000_000,
    };
    return structuredClone({
        type: 'init_character_data',
        currentTimestamp: new Date(TAKEN_AT).toISOString(),
        character: { id: WIRE_ID, name: 'Player01', gameMode: 'standard' },
        characterInfo: { offlineHourCap: 20, mooPassExpireTime: '2027-01-10T00:00:00Z' },
        characterSkills: [
            ...[...SKILLING, ...COMBAT].map((name) => ({
                characterID: WIRE_ID,
                skillHrid: skill(name),
                level: name === 'milking' ? 55 : 1,
                experience: name === 'milking' ? 160_000 : 0,
            })),
            { characterID: WIRE_ID, skillHrid: skill('total_level'), level: 71, experience: 0 },
        ],
        characterItems: [
            itemRow('coin', { count: 1_250_000 }),
            itemRow('milk', { count: 4_321 }),
            itemRow('gathering_tea', { count: 40 }),
            itemRow('burble_brush', { slot: 'milking_tool', enhancementLevel: 3 }),
            itemRow('burble_brush', { enhancementLevel: 3, count: 2 }),
            itemRow('burble_brush', { count: 3 }),
            itemRow('crimson_brush', { enhancementLevel: 7 }),
            itemRow('earrings_of_gathering', { slot: 'earrings', enhancementLevel: 2 }),
            itemRow('necklace_of_efficiency'),
            itemRow('orions_belt', { slot: 'belt', enhancementLevel: 10 }),
            itemRow('arcane_bow', { slot: 'two_hand', enhancementLevel: 5 }),
            itemRow('gatherer_cape_refined'),
            itemRow('crimson_shears', { count: 0 }),
        ],
        characterItemMarks: [
            {
                characterID: WIRE_ID,
                itemHrid: item('arcane_bow'),
                kind: 'lock',
                minEnhancementLevel: 5,
                maxEnhancementLevel: 1000,
            },
        ],
        characterActions: [],
        characterQuests: [],
        characterHouseRoomMap: {
            '/house_rooms/dairy_barn': { characterID: WIRE_ID, houseRoomHrid: '/house_rooms/dairy_barn', level: 2 },
        },
        actionTypeDrinkSlotsMap: {
            [milking]: [drinkSlot(milking, 0, 'efficiency_tea'), null, null],
            [foraging]: [drinkSlot(foraging, 0, 'wisdom_tea'), drinkSlot(foraging, 1, 'gathering_tea'), null],
        },
        characterLoadoutMap: {
            3: loadoutRow('Everything', '', { neck: ['necklace_of_efficiency'] }),
            12: loadoutRow(
                'Cows',
                milking,
                { milking_tool: ['crimson_brush'] },
                { drinkItemHrids: [item('gathering_tea'), '', ''] }
            ),
            15: loadoutRow('Old cows', milking, { milking_tool: ['burble_brush'] }, { isDefault: false }),
        },
        characterTalismans: [
            {
                id: 900_300,
                characterID: WIRE_ID,
                talismanTypeHrid: '/talisman_types/skilling',
                modifiers: [{ hrid: '/talisman_modifiers/milking_speed', grade: 2 }],
                slotIndex: 1,
            },
        ],
        communityBuffs: [
            {
                hrid: '/community_buff_types/gathering_quantity',
                level: 20,
                isDone: false,
                expireTime: new Date(TAKEN_AT + 5 * HOUR_MS).toISOString(),
            },
        ],
        personalActionTypeBuffsMap: { [milking]: [scroll], [foraging]: [scroll] },
        characterBuffs: [
            {
                characterID: WIRE_ID,
                hrid: '/personal_buff_types/efficiency',
                expiresAt: new Date(TAKEN_AT + HOUR_MS).toISOString(),
            },
        ],
        achievementActionTypeBuffsMap: {
            // `source` is invented: a nested object, which no row is known to carry, to catch one being shared
            [milking]: [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.02, ratioBoost: 0, source: { tier: 1 } }],
        },
        guildActionTypeBuffsMap: {
            [milking]: [{ typeHrid: '/buff_types/action_speed', flatBoost: 0.07, ratioBoost: 0 }],
        },
        mooPassBuffs: [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.05, ratioBoost: 0 }],
        ...overrides,
    });
}

// --- Purchases -----------------------------------------------------------------------------------------------------

/**
 * A gear purchase, bought whole. `cost.coins` is the full price, with no resale taken off.
 * @param {string} name - Item name without its path
 * @param {string} slot
 * @param {number} coins
 * @param {Object} [overrides]
 * @returns {Object}
 */
export function gearPurchase(name, slot, coins, overrides = {}) {
    return {
        id: `gear:${name}`,
        kind: 'gear',
        itemHrid: item(name),
        enhancementLevel: 0,
        slot: at(slot),
        wearers: [type('milking')],
        requires: [],
        after: null,
        cost: {
            coins,
            known: true,
            lines: [{ itemHrid: item(name), count: 1, unitPrice: coins, side: 'ask', thin: false }],
        },
        replaces: [],
        ...overrides,
    };
}

/**
 * A house room purchase: the game's bill for that level at the made-up prices.
 * @param {string} room
 * @param {number} toLevel
 * @param {Object} [overrides]
 * @returns {Object}
 */
export function roomPurchase(room, toLevel, overrides = {}) {
    const lines = Object.entries(ROOM_BILLS[room]?.[toLevel] ?? { coin: 1 }).map(([name, count]) => ({
        itemHrid: item(name),
        count,
        unitPrice: MATERIAL_PRICES[name],
        side: name === 'coin' ? undefined : 'ask',
        thin: false,
    }));
    return {
        id: `room:${room}:${toLevel}`,
        kind: 'room',
        roomHrid: `/house_rooms/${room}`,
        toLevel,
        requires: [],
        after: null,
        cost: { coins: lines.reduce((sum, line) => sum + line.count * line.unitPrice, 0), known: true, lines },
        ...overrides,
    };
}
