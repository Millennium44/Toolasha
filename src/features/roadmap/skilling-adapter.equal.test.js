/**
 * The roadmap reads a skill's actions all at once (`skillActionReader`). Every figure has to be what the calculator
 * says of that action alone, to the last digit, and nothing it keeps may outlive what it was worked out from.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { calculateSkillPerformance, getDrinkSlotCount } from '../../utils/tea-optimizer.js';
import { attachTalismanBonuses } from '../../utils/talisman-bonuses.js';
import { withProfitPricingMode } from '../../utils/market-data.js';
import { ACCOUNT_CLIENT_DATA, buildHardAccounts } from '../../__fixtures__/account-states.js';
import { skillingRates, skillingRateTable } from './skilling-adapter.js';

const settings = { profitCalc_craftUpgradeItems: true };
vi.spyOn(config, 'getSetting').mockImplementation((key) => settings[key] ?? false);

const item = (name) => `/items/${name}`;
const type = (name) => `/action_types/${name}`;
const at = (slot) => `/item_locations/${slot}`;
const SKILLS = ['milking', 'cheesesmithing', 'crafting', 'brewing'];

const gear = (name, slot, noncombatStats, combatStats = {}) => ({
    hrid: item(name),
    name,
    isTradable: true,
    itemLevel: 50,
    equipmentDetail: {
        type: `/equipment_types/${slot}`,
        levelRequirements: [],
        noncombatStats,
        noncombatEnhancementBonuses: Object.fromEntries(
            Object.entries(noncombatStats).map(([stat, value]) => [stat, value * 0.02])
        ),
        combatStats,
    },
});
const tea = (name, ...buffs) => ({
    hrid: item(name),
    name,
    isTradable: true,
    consumableDetail: { buffs: buffs.map(([buff, flatBoost]) => ({ typeHrid: `/buff_types/${buff}`, flatBoost })) },
});
const action = (skill, name, level, extra) => ({
    hrid: `/actions/${skill}/${name}`,
    name,
    type: type(skill),
    baseTimeCost: 7e9 + level * 3e7,
    levelRequirement: { skillHrid: `/skills/${skill}`, level },
    experienceGain: { skillHrid: `/skills/${skill}`, value: 7.3 + level * 1.1 },
    essenceDropTable: [{ itemHrid: item(`${skill}_essence`), dropRate: 0.13, minCount: 1, maxCount: 2 }],
    rareDropTable: [
        { itemHrid: item('small_crate'), dropRate: 0.0031, minCount: 1, maxCount: 1 },
        // Not in the game's item list yet: skipped, and what comes after it keeps its own price
        { itemHrid: item('not_out_yet'), dropRate: 0.5, minCount: 1, maxCount: 1 },
        { itemHrid: item('star_fragment'), dropRate: 0.0007, minCount: 1, maxCount: 3 },
    ],
    ...extra,
});
const drops = (output, dropRate = 1) => ({
    dropTable: [{ itemHrid: item(output), dropRate, minCount: 1, maxCount: 3 }],
});
/** `made` from `[item, count]` inputs, on top of an upgrade item */
const made = (output, inputs, upgrade = '', count = 1) => ({
    inputItems: inputs.map(([name, needed]) => ({ itemHrid: item(name), count: needed })),
    outputItems: [{ itemHrid: item(output), count }],
    upgradeItemHrid: upgrade && item(upgrade),
});

const ACTIONS = [
    action('milking', 'cow', 1, drops('milk')),
    action('milking', 'azure_cow', 20, drops('azure_milk', 0.8)),
    action('milking', 'holy_cow', 80, drops('holy_milk')),
    action('cheesesmithing', 'cheese', 1, made('cheese', [['milk', 2]])),
    action('cheesesmithing', 'azure_cheese', 20, made('azure_cheese', [['azure_milk', 2]])),
    // A chain three long, and two ends that share the start of it
    action('cheesesmithing', 'brush_1', 1, made('brush_1', [['cheese', 11]])),
    action('cheesesmithing', 'brush_2', 20, made('brush_2', [['azure_cheese', 12]], 'brush_1')),
    action('cheesesmithing', 'brush_3', 35, made('brush_3', [['azure_cheese', 31]], 'brush_2')),
    action('cheesesmithing', 'brush_4', 50, made('brush_4', [['azure_cheese', 47]], 'brush_3')),
    action('cheesesmithing', 'shears_4', 50, made('shears_4', [['azure_cheese', 44]], 'brush_3')),
    // Its upgrade item is dearer to craft than to buy
    action('cheesesmithing', 'brush_5', 60, made('brush_5', [['azure_cheese', 9]], 'cheap_part')),
    action('cheesesmithing', 'cheap_part', 5, made('cheap_part', [['azure_cheese', 400]])),
    // Crafted upgrade items of another skill, and an input nobody sells
    action('crafting', 'handle', 1, made('handle', [['log', 7]], 'brush_2', 2)),
    action('crafting', 'grip', 30, made('grip', [['log', 9]], 'handle')),
    action('crafting', 'odd', 10, made('odd', [['unlisted', 3]])),
    { ...action('crafting', 'no_xp', 10, made('no_xp', [['log', 1]])), experienceGain: undefined },
    action('brewing', 'coffee', 1, made('coffee', [['log', 1]], '', 1)),
    action('brewing', 'super_coffee', 30, made('super_coffee', [['log', 4]], 'coffee')),
];

function buildGameData() {
    const data = structuredClone(ACCOUNT_CLIENT_DATA);
    const plain = ['milk', 'azure_milk', 'holy_milk', 'cheese', 'azure_cheese', 'log', 'unlisted', 'star_fragment'];
    plain.push('brush_1', 'brush_2', 'brush_3', 'brush_4', 'brush_5', 'shears_4', 'cheap_part', 'handle', 'grip');
    plain.push('odd', 'no_xp', 'coffee', 'super_coffee', ...SKILLS.map((skill) => `${skill}_essence`));
    for (const [i, name] of plain.entries()) {
        data.itemDetailMap[item(name)] = { hrid: item(name), name, isTradable: true, sellPrice: 13 * (i + 1) };
    }
    data.itemDetailMap[item('small_crate')] = { hrid: item('small_crate'), name: 'Small Crate', isOpenable: true };
    for (const detail of [
        gear('pouch', 'pouch', { drinkConcentration: 0.07 }, { drinkSlots: 2 }),
        gear('necklace', 'neck', { skillingEfficiency: 0.031, skillingSpeed: 0.043 }),
        gear('ring', 'ring', { skillingRareFind: 0.17, skillingEssenceFind: 0.11 }),
        gear('earrings', 'earrings', { gatheringQuantity: 0.051 }),
        gear('charm', 'charm', { skillingExperience: 0.053 }),
        gear('belt', 'belt', {}),
        tea('artisan_tea', ['artisan', 0.1], ['action_level', 5]),
        tea('efficiency_tea', ['efficiency', 0.1]),
        tea('wisdom_tea', ['wisdom', 0.12]),
        tea('gourmet_tea', ['gourmet', 0.12]),
        tea('processing_tea', ['processing', 0.15]),
        tea('gathering_tea', ['gathering', 0.15]),
        ...SKILLS.map((skill) => tea(`${skill}_tea`, [`${skill}_level`, 3])),
    ]) {
        data.itemDetailMap[detail.hrid] = detail;
    }
    data.actionDetailMap = Object.fromEntries(ACTIONS.map((each) => [each.hrid, structuredClone(each)]));
    for (const detail of Object.values(data.houseRoomDetailMap)) {
        detail.usableInActionTypeMap = { [detail.skillHrid.replace('/skills/', '/action_types/')]: true };
        detail.actionBuffs = [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.015, flatBoostLevelBonus: 0.015 }];
        detail.globalBuffs = [
            { typeHrid: '/buff_types/wisdom', flatBoost: 0.0005, flatBoostLevelBonus: 0.0005 },
            { typeHrid: '/buff_types/rare_find', flatBoost: 0.002, flatBoostLevelBonus: 0.002 },
        ];
    }
    return data;
}

/** `[ask, bid]`; `unlisted` has neither */
const BOOK = {
    milk: [83, 79],
    azure_milk: [211, 197],
    holy_milk: [1_017, 960],
    cheese: [310, 280],
    azure_cheese: [905, 871],
    log: [61, 55],
    star_fragment: [15_300, 14_100],
    // Dearer to buy than to craft
    brush_1: [30_000, 9_000],
    brush_2: [90_000, 31_000],
    brush_3: [400_000, 95_000],
    brush_4: [900_000, 610_000],
    brush_5: [70_000, 52_000],
    shears_4: [870_000, 640_000],
    cheap_part: [1_300, 900],
    handle: [250_000, 118_000],
    grip: [700_000, 540_000],
    odd: [9_000, 7_000],
    no_xp: [410, 390],
    coffee: [5_100, 700],
    super_coffee: [9_700, 8_100],
    artisan_tea: [913, 880],
    efficiency_tea: [407, 390],
    wisdom_tea: [1_011, 950],
    gourmet_tea: [811, 700],
    processing_tea: [771, 700],
    gathering_tea: [503, 480],
    ...Object.fromEntries(
        SKILLS.flatMap((skill, i) => [
            [`${skill}_tea`, [601 + i, 555]],
            [`${skill}_essence`, [97, 91 - i]],
        ])
    ),
};
const list = (book) => {
    marketAPI.marketData = Object.fromEntries(
        Object.entries(book).map(([name, [a, b]]) => [item(name), { 0: { a, b, p: a, v: 10 } }])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
};

const FULL = { pouch: 3, necklace: 5, ring: 2, earrings: 0, charm: 7, belt: 0 };
const SLOT = { pouch: 'pouch', necklace: 'neck', ring: 'ring', earrings: 'earrings', charm: 'charm', belt: 'belt' };
const kit = (pieces, drinks) => ({
    equipment: Object.fromEntries(
        Object.entries(pieces).map(([name, enhancementLevel]) => [
            at(SLOT[name]),
            { itemHrid: item(name), enhancementLevel },
        ])
    ),
    drinks: drinks.map((name) => name && item(name)),
    from: 'worn',
});

/** An account with these pieces and drinks in every kit */
function accountOf({ pieces = FULL, drinks = () => [], level = 55, rooms = 3, talismans = null } = {}) {
    const state = structuredClone(buildHardAccounts().ownedTwice);
    for (const skill of SKILLS) {
        state.kits[type(skill)] = kit(pieces, drinks(skill));
        state.skills[`/skills/${skill}`] = { level, experience: 0 };
    }
    for (const room of Object.keys(ACCOUNT_CLIENT_DATA.houseRoomDetailMap)) state.houseRooms[room] = rooms;
    state.ambient.talismanBonuses = talismans ? Object.fromEntries(SKILLS.map((s) => [type(s), talismans])) : {};
    return state;
}

const buff = (name, flatBoost) => ({ typeHrid: `/buff_types/${name}`, uniqueHrid: name, flatBoost, ratioBoost: 0 });
/** Every live buff there is, none of them round, so that a sum taken in another order shows */
function play(state, { wearing = state.kits[type('milking')], buffs = 1 } = {}) {
    dataManager.currentCharacterId = state.characterId;
    dataManager.isCharacterSwitching = false;
    const map = (...rows) =>
        Object.fromEntries(SKILLS.map((s, i) => [type(s), rows.map(([n, x]) => buff(n, x * buffs * (1 + i / 7)))]));
    dataManager.characterData = {
        character: { id: state.characterId, gameMode: 'standard' },
        communityBuffs: [
            { hrid: '/community_buff_types/production_efficiency', level: 7 },
            { hrid: '/community_buff_types/experience', level: 11 },
        ],
        achievementActionTypeBuffsMap: map(['efficiency', 0.021], ['rare_find', 0.017], ['gathering', 0.013]),
        guildActionTypeBuffsMap: map(['efficiency', 0.011], ['action_speed', 0.023], ['essence_find', 0.041]),
    };
    dataManager.personalActionTypeBuffsMap = map(['efficiency', 0.037], ['action_speed', 0.029], ['processing', 0.031]);
    dataManager.characterSkills = SKILLS.map((skill) => ({ skillHrid: `/skills/${skill}`, level: 61, experience: 0 }));
    dataManager.characterEquipment = new Map(
        Object.entries(wearing.equipment).map(([slot, piece]) => [slot, { ...piece, itemLocationHrid: slot, count: 1 }])
    );
    // Live rooms are not the state's: what a room adds to XP is a difference from these
    dataManager.characterHouseRooms = new Map(
        Object.keys(state.houseRooms).map((houseRoomHrid, i) => [houseRoomHrid, { houseRoomHrid, level: i % 5 }])
    );
    dataManager.characterItems = [];
    dataManager.characterActions = [];
    dataManager.actionTypeDrinkSlotsMap = new Map(
        SKILLS.map((skill) => [
            type(skill),
            wearing.drinks.filter(Boolean).map((itemHrid) => ({ itemHrid, isActive: true, duration: 1e11 })),
        ])
    );
    dataManager.buffStateVersion++;
    return state;
}

/** What the calculator says of each action alone, as the adapter asked for it before */
function oneByOne(state, actionType) {
    const { itemDetailMap, actionDetailMap } = dataManager.getInitClientData();
    const { equipment, drinks } = state.kits[actionType];
    const worn = attachTalismanBonuses(
        new Map(Object.entries(equipment).map(([slot, piece]) => [slot, { ...piece, itemLocationHrid: slot }])),
        state.ambient.talismanBonuses[actionType]
    );
    const teas = drinks.filter(Boolean).slice(0, getDrinkSlotCount(worn, itemDetailMap));
    const skill = actionType.replace('/action_types/', '');
    return Object.values(actionDetailMap)
        .filter((each) => each.type === actionType)
        .flatMap(({ hrid }) => {
            const result = calculateSkillPerformance(
                skill,
                worn,
                teas,
                state.skills[`/skills/${skill}`].level,
                new Set([hrid]),
                { houseRoomLevels: state.houseRooms, goldOfAll: true }
            );
            if (!result.actionsOffered || result.blockedActionCount) return [];
            const known = !result.hasMissingPrices;
            return [[hrid, known, known ? result.goldPerHour : null, result.xpPerHour, result.countsUpgradeCrafts]];
        });
}
const allAtOnce = (state, actionType, options) =>
    skillingRates(state, actionType, options).map((row) => [
        row.actionHrid,
        row.known,
        row.goldPerHour,
        row.xpPerHour,
        row.countsUpgradeCrafts,
    ]);

const SETUPS = {
    'nothing worn or drunk': { pieces: {}, rooms: 0 },
    'every piece, no drinks': {},
    'the skill tea and Artisan, which raises what an action needs': {
        drinks: (skill) => [`${skill}_tea`, 'artisan_tea', 'efficiency_tea'],
    },
    'Gourmet, Processing and Wisdom, more drinks than slots': {
        drinks: () => ['gourmet_tea', 'processing_tea', 'wisdom_tea', 'efficiency_tea'],
    },
    'a gap in the drinks, and one slot': {
        pieces: { necklace: 11 },
        drinks: () => [null, 'artisan_tea', 'wisdom_tea'],
    },
    'a slotted belt: doubled drinks, Prosperity, Abundance, Epiphany': {
        drinks: (skill) => ['artisan_tea', 'gourmet_tea', `${skill}_tea`],
        talismans: {
            noncombat: { invigoration: 0.17, prosperity: 0.09, abundance: 0.03, epiphany: 0.05, skillingSpeed: 0.021 },
            buffs: { '/buff_types/gourmet': 0.03, '/buff_types/processing': 0.07 },
            combat: {},
        },
    },
};

let chests;
beforeEach(() => {
    settings.profitCalc_craftUpgradeItems = true;
    dataManager.initClientData = buildGameData();
    list(BOOK);
    chests = { [item('small_crate')]: 7_031.7 };
    globalThis.window ??= globalThis;
    vi.stubGlobal('Toolasha', {
        Market: {
            expectedValueCalculator: {
                isInitialized: true,
                getCachedValue: (hrid) => chests[hrid],
                calculateSingleContainer: () => null,
                containerMissingCounts: new Map(),
            },
        },
    });
});

describe('to the last digit what the calculator says of each action alone', () => {
    test.each(Object.entries(SETUPS))('%s', (_name, setup) => {
        const other = kit({ necklace: 4, pouch: 0 }, ['efficiency_tea', 'artisan_tea']);
        const seen = { rows: 0, crafted: 0 };
        for (const run of [(fn) => fn(), (fn) => withProfitPricingMode('conservative', fn)]) {
            const shared = {};
            for (const level of [1, 24, 55, 62, 118]) {
                const state = play(accountOf({ ...setup, level }), { wearing: other });
                for (const skill of SKILLS) {
                    const alone = run(() => oneByOne(state, type(skill)));
                    expect(run(() => allAtOnce(state, type(skill), { sharedPrices: shared }))).toEqual(alone);
                    seen.rows += alone.length;
                    seen.crafted += alone.filter((row) => row[4]).length;
                }
            }
        }
        expect(seen.rows).toBeGreaterThan(80);
        expect(seen.crafted).toBeGreaterThan(20);
    });

    test('with upgrade items bought, and with a chest that has no value', () => {
        settings.profitCalc_craftUpgradeItems = false;
        chests = {};
        const state = play(accountOf(SETUPS['every piece, no drinks']));
        for (const skill of SKILLS) {
            const rows = allAtOnce(state, type(skill));
            expect(rows).toEqual(oneByOne(state, type(skill)));
            expect(rows.some((row) => row[4])).toBe(false);
            expect(rows.some((row) => row[1])).toBe(false);
        }
    });

    test('the table holds the same figures as the rows', () => {
        const state = play(accountOf());
        const { labels, numbers, width } = skillingRateTable(state, type('crafting'));
        const rows = skillingRates(state, type('crafting'));
        expect(labels.rows.map(({ actionHrid }) => actionHrid)).toEqual(rows.map(({ actionHrid }) => actionHrid));
        rows.forEach((row, i) => {
            expect(labels.places.get(row.actionHrid)).toBe(i);
            expect(numbers[i * width]).toBe(row.goldPerHour ?? NaN);
            expect(numbers[i * width + 1]).toBe(row.xpPerHour);
            if (row.known) expect(numbers[i * width + 2]).toBe(row.salesPerHour);
        });
        const odd = rows.find((row) => row.actionHrid.endsWith('/odd'));
        expect(odd).toMatchObject({ known: false, goldPerHour: null });
        expect(odd.unpriced).toContain(item('unlisted'));
    });
});

describe('sales', () => {
    const read = (state, skill, options) =>
        new Map(skillingRates(state, type(skill), options).map((row) => [row.actionHrid.split('/').pop(), row]));

    test.each(Object.entries(SETUPS))('%s: what a price moves the gold by, it moves the sales by', (_name, setup) => {
        const state = play(accountOf({ ...setup, level: 118 }));
        const before = SKILLS.map((skill) => read(state, skill));
        // Sold and never bought, so only sales move
        const ends = ['holy_milk', 'brush_4', 'shears_4', 'brush_5', 'grip', 'no_xp', 'super_coffee', 'small_crate'];
        list({ ...BOOK, ...Object.fromEntries(ends.slice(0, -1).map((name) => [name, BOOK[name].map((p) => p * 2)])) });
        chests[item('small_crate')] *= 3;
        const after = SKILLS.map((skill) => read(state, skill));
        let moved = 0;
        before.forEach((rows, i) => {
            for (const [name, row] of rows) {
                if (!row.known) continue;
                const now = after[i].get(name);
                expect(now.salesPerHour - row.salesPerHour).toBeCloseTo(now.goldPerHour - row.goldPerHour, 4);
                if (now.salesPerHour > row.salesPerHour * 1.5) moved++;
            }
        });
        expect(moved).toBeGreaterThan(5);
    });

    test('of gathering, the gold before the teas: the same is taken off every action', () => {
        const dry = play(accountOf({ drinks: () => [] }));
        for (const row of read(dry, 'milking').values()) expect(row.goldPerHour).toBe(row.salesPerHour);
        const costs = [...read(play(accountOf({ drinks: () => ['wisdom_tea'] })), 'milking').values()].map(
            (row) => row.salesPerHour - row.goldPerHour
        );
        expect(costs[0]).toBeGreaterThan(0);
        for (const cost of costs) expect(cost).toBeCloseTo(costs[0], 6);
    });
});

describe('nothing is kept past what it was worked out from', () => {
    /** Same call, same state: `change` moves something live, and the next reading is what the calculator says then */
    const follows = (change, options = {}) => {
        const state = play(accountOf(SETUPS['the skill tea and Artisan, which raises what an action needs']));
        const before = SKILLS.map((skill) => allAtOnce(state, type(skill)));
        change(state);
        const after = SKILLS.map((skill) => allAtOnce(state, type(skill), options));
        expect(after).not.toEqual(before);
        expect(after).toEqual(SKILLS.map((skill) => oneByOne(state, type(skill))));
    };

    test('a price update', () => follows(() => list({ ...BOOK, azure_cheese: [1_500, 1_400] })));
    test("a chest's value", () => follows(() => (chests[item('small_crate')] = 99_000)));
    test('a changed setting', () => follows(() => (settings.profitCalc_craftUpgradeItems = false)));
    test('a buff', () => follows((state) => play(state, { buffs: 1.5 })));
    test('live rooms', () => follows(() => dataManager.characterHouseRooms.clear()));
    test("live gear, which another skill's craft is made in", () =>
        follows((state) => play(state, { wearing: kit({ necklace: 20 }, []) })));
    test('a character switch', () => {
        const mine = play(accountOf());
        const before = allAtOnce(mine, type('milking'));
        const theirs = { ...accountOf({ pieces: { necklace: 9 }, rooms: 1 }), characterId: 777 };
        play(theirs);
        expect(() => skillingRates(mine, type('milking'))).toThrow(expect.objectContaining({ problem: 'character' }));
        const after = allAtOnce(theirs, type('milking'));
        expect(after).toEqual(oneByOne(theirs, type('milking')));
        expect(after).not.toEqual(before);
    });

    test.each([
        ['a piece', { pieces: { ...FULL, ring: 9 } }],
        ['a drink', { drinks: () => ['wisdom_tea'] }],
        ['the order of the drinks past the slots', { pieces: {}, drinks: () => ['wisdom_tea', 'efficiency_tea'] }],
        ['the rooms', { rooms: 6 }],
        ['the talismans', { talismans: { noncombat: { skillingSpeed: 0.3 }, buffs: {}, combat: {} } }],
        ['the level', { level: 90 }],
    ])('within one run, another state with other %s', (_name, setup) => {
        const sharedPrices = {};
        const first = play(accountOf());
        const second = accountOf(setup);
        for (const state of [first, second, first]) {
            for (const skill of SKILLS) {
                expect(allAtOnce(state, type(skill), { sharedPrices })).toEqual(oneByOne(state, type(skill)));
            }
        }
        expect(allAtOnce(second, type('milking'))).not.toEqual(allAtOnce(first, type('milking')));
    });
});
