/**
 * The roadmap's skilling adapter on the real calculators and price modules, over the made-up accounts.
 */
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { calculateGatheringProfit } from '../actions/gathering-profit.js';
import { calculateProductionProfit } from '../actions/production-profit.js';
import { calculateExpPerHour } from '../../utils/experience-calculator.js';
import { applyPurchase, purchaseOutcome } from '../../utils/account-state.js';
import {
    ACCOUNT_CLIENT_DATA,
    buildBenchAccounts,
    buildHardAccounts,
    MATERIAL_PRICES,
} from '../../__fixtures__/account-states.js';
import { floorPriceAfterTax } from '../../utils/profit-constants.js';
import { liveAdapters, livePricings, planBasis, planRoadmap } from './roadmap-planner.js';
import { plannedSkillOf, skillingNotCounted, skillingPurchases, skillingRates } from './skilling-adapter.js';

vi.spyOn(config, 'getSetting').mockImplementation((key) => key === 'profitCalc_craftUpgradeItems');

const item = (name) => `/items/${name}`;
const type = (name) => `/action_types/${name}`;
const MILKING = type('milking');
const FORAGING = type('foraging');
const COMBAT = type('combat');
const SHEESE = type('cheesesmithing');
const at = (slot) => `/item_locations/${slot}`;
const HORIZON = 720;

const TIER_SPEED = { cheese: 0.15, verdant: 0.2, azure: 0.3, burble: 0.45, crimson: 0.6, rainbow: 0.75, holy: 0.9 };
const TIER_LEVEL = { cheese: 1, verdant: 10, azure: 20, burble: 35, crimson: 50, rainbow: 65, holy: 80 };
const TOOLS = { brush: 'milking', shears: 'foraging', hatchet: 'woodcutting' };

const gear = (name, slot, stats, extra = {}) => ({
    hrid: item(name),
    name,
    isTradable: true,
    equipmentDetail: { type: `/equipment_types/${slot}`, levelRequirements: [], noncombatStats: stats },
    ...extra,
});
const needs = (detail, skill, level) => {
    detail.equipmentDetail.levelRequirements = [{ skillHrid: `/skills/${skill}`, level }];
    return detail;
};
const tea = (name, buffType, flatBoost, types) => ({
    hrid: item(name),
    name,
    isTradable: true,
    categoryHrid: '/item_categories/drink',
    consumableDetail: {
        usableInActionTypeMap: Object.fromEntries(types.map((t) => [t, true])),
        buffs: [{ typeHrid: `/buff_types/${buffType}`, flatBoost, ratioBoost: 0 }],
    },
});
const gathering = (name, skill, level, output, extra = {}) => ({
    hrid: `/actions/${skill}/${name}`,
    name,
    type: type(skill),
    baseTimeCost: 10e9,
    levelRequirement: { skillHrid: `/skills/${skill}`, level },
    experienceGain: { skillHrid: `/skills/${skill}`, value: 10 + level },
    dropTable: [{ itemHrid: item(output), dropRate: 1, minCount: 1, maxCount: 3 }],
    ...extra,
});
const smelt = (name, output) => ({
    hrid: `/actions/cheesesmithing/${name}`,
    name,
    type: SHEESE,
    baseTimeCost: 10e9,
    levelRequirement: { skillHrid: '/skills/cheesesmithing', level: 1 },
    experienceGain: { skillHrid: '/skills/cheesesmithing', value: 12 },
    inputItems: [{ itemHrid: item('milk'), count: 4 }],
    outputItems: [{ itemHrid: item(output), count: 1 }],
});

function buildGameData() {
    const data = structuredClone(ACCOUNT_CLIENT_DATA);
    const items = data.itemDetailMap;
    for (const [tool, skill] of Object.entries(TOOLS)) {
        for (const [tier, speed] of Object.entries(TIER_SPEED)) {
            const name = `${tier}_${tool}`;
            const detail = needs(gear(name, `${skill}_tool`, { [`${skill}Speed`]: speed }), skill, TIER_LEVEL[tier]);
            detail.equipmentDetail.noncombatEnhancementBonuses = { [`${skill}Speed`]: speed * 0.02 };
            items[item(name)] = detail;
        }
    }
    Object.assign(items, {
        [item('earrings_of_gathering')]: gear('earrings_of_gathering', 'earrings', { gatheringQuantity: 0.02 }),
        [item('philosophers_earrings')]: gear('philosophers_earrings', 'earrings', { gatheringQuantity: 0.05 }),
        [item('necklace_of_efficiency')]: gear('necklace_of_efficiency', 'neck', { skillingEfficiency: 0.02 }),
        [item('necklace_of_speed')]: gear('necklace_of_speed', 'neck', { skillingSpeed: 0.04 }),
        [item('philosophers_necklace')]: gear('philosophers_necklace', 'neck', {
            skillingEfficiency: 0.05,
            skillingSpeed: 0.05,
        }),
        [item('dairyhand_top')]: gear('dairyhand_top', 'body', { milkingEfficiency: 0.1 }),
        [item('unlisted_top')]: gear('unlisted_top', 'body', { milkingEfficiency: 0.2 }),
        [item('gatherers_pouch')]: gear('gatherers_pouch', 'pouch', { drinkConcentration: 0.02 }),
        [item('gathering_tea')]: tea('gathering_tea', 'gathering', 0.15, [MILKING, FORAGING]),
        [item('efficiency_tea')]: tea('efficiency_tea', 'efficiency', 0.1, [MILKING, FORAGING, SHEESE]),
        [item('super_milk')]: { hrid: item('super_milk'), name: 'Super Milk', isTradable: true },
    });
    for (const name of ['verdant_milk', 'egg', 'log', 'cheese', 'poor_cheese']) {
        items[item(name)] = { hrid: item(name), name, isTradable: true };
    }
    const actions = [
        gathering('cow', 'milking', 1, 'milk'),
        gathering('verdant_cow', 'milking', 40, 'verdant_milk'),
        gathering('holy_cow', 'milking', 80, 'super_milk'),
        gathering('egg', 'foraging', 1, 'egg'),
        gathering('tree', 'woodcutting', 1, 'log'),
        smelt('cheese', 'cheese'),
        smelt('poor_cheese', 'poor_cheese'),
    ];
    data.actionDetailMap = Object.fromEntries(actions.map((action) => [action.hrid, action]));
    for (const [room, skill] of [
        ['dairy_barn', 'milking'],
        ['garden', 'foraging'],
        ['log_shed', 'woodcutting'],
    ]) {
        const detail = data.houseRoomDetailMap[`/house_rooms/${room}`];
        detail.usableInActionTypeMap = { [type(skill)]: true };
        detail.actionBuffs = [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.015, flatBoostLevelBonus: 0.015 }];
        detail.globalBuffs = [{ typeHrid: '/buff_types/wisdom', flatBoost: 0.0005, flatBoostLevelBonus: 0.0005 }];
    }
    data.shopItemDetailMap = {
        '/shop_items/cheese_brush': { itemHrid: item('cheese_brush'), costs: [{ itemHrid: item('coin'), count: 900 }] },
        '/shop_items/verdant_brush': {
            itemHrid: item('verdant_brush'),
            costs: [{ itemHrid: item('coin'), count: 4_000 }],
        },
    };
    // Total XP at a level: the fixture's own at the levels it uses, straight between them
    const known = { 1: 0, 2: 33, 25: 6805, 40: 33697, 55: 154009, 85: 2671127, 100: 10_000_000 };
    const levels = Object.keys(known).map(Number);
    data.levelExperienceTable = Array.from({ length: 101 }, (_, level) => {
        const high = levels.find((l) => l >= level) ?? 100;
        const low = [...levels].reverse().find((l) => l <= level) ?? 1;
        if (level === 0 || high === low) return known[high] ?? 0;
        return Math.round(known[low] + ((known[high] - known[low]) * (level - low)) / (high - low));
    });
    return data;
}

const PRICES = {
    milk: 80,
    verdant_milk: 120,
    super_milk: 300,
    egg: 60,
    log: 70,
    cheese: 1_000,
    poor_cheese: 50,
    gathering_tea: 500,
    efficiency_tea: 700,
    cheese_brush: 1_000,
    cheese_shears: 1_000,
    cheese_hatchet: 1_000,
    verdant_brush: 5_000,
    azure_brush: 20_000,
    burble_brush: 90_000,
    crimson_brush: 400_000,
    rainbow_brush: 1_500_000,
    holy_brush: 6_000_000,
    crimson_shears: 400_000,
    earrings_of_gathering: 1_000_000,
    philosophers_earrings: 3_000_000,
    necklace_of_efficiency: 800_000,
    necklace_of_speed: 700_000,
    philosophers_necklace: 9_000_000,
    dairyhand_top: 600_000,
    gatherers_pouch: 300_000,
    ...MATERIAL_PRICES,
};

/** The order book: one figure both sides; `[name]` may be a map of enhancement level to price */
function listAt(prices) {
    marketAPI.marketData = Object.fromEntries(
        Object.entries(prices).map(([name, price]) => [
            item(name),
            Object.fromEntries(
                Object.entries(typeof price === 'number' ? { 0: price } : price).map(([level, p]) => [
                    level,
                    { a: p, b: p, p, v: 10 },
                ])
            ),
        ])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
}

/** Make `state` the character being played */
function play(state, { wearing = MILKING } = {}) {
    dataManager.currentCharacterId = state.characterId;
    dataManager.currentCharacterGameMode = state.gameMode;
    dataManager.isCharacterSwitching = false;
    dataManager.characterData = { character: { id: state.characterId }, communityBuffs: [] };
    dataManager.characterSkills = Object.entries(state.skills).map(([skillHrid, row]) => ({ skillHrid, ...row }));
    dataManager.characterEquipment = new Map(
        Object.entries(state.kits[wearing].equipment).map(([slot, piece]) => [
            slot,
            { ...piece, itemLocationHrid: slot, count: 1 },
        ])
    );
    dataManager.characterHouseRooms = new Map(
        Object.entries(state.houseRooms).map(([houseRoomHrid, level]) => [houseRoomHrid, { houseRoomHrid, level }])
    );
    dataManager.characterItems = state.items.map((row) => ({ ...row, itemLocationHrid: at('inventory') }));
    dataManager.characterActions = [];
    dataManager.personalActionTypeBuffsMap = {};
    dataManager.actionTypeDrinkSlotsMap = new Map(
        Object.entries(state.kits).map(([actionType, kit]) => [
            actionType,
            kit.drinks.filter(Boolean).map((itemHrid) => ({ itemHrid, isActive: true, duration: 1e11 })),
        ])
    );
    dataManager.buffStateVersion++;
    return state;
}

const copy = (state) => structuredClone(state);
const hard = (name) => copy(buildHardAccounts()[name]);
const rate = (state, actionType, actionHrid, options) =>
    skillingRates(state, actionType, options).find((row) => row.actionHrid === actionHrid);
const byId = (purchases, id) => purchases.find((purchase) => purchase.id === id);
const hold = (state, name, count = 1, enhancementLevel = 0) =>
    state.items.push({ itemHrid: item(name), enhancementLevel, count });

/** A kit wearing these pieces */
function wear(state, actionType, pieces) {
    for (const [slot, [name, level = 0]] of Object.entries(pieces)) {
        state.kits[actionType].equipment[at(slot)] = { itemHrid: item(name), enhancementLevel: level };
    }
}

beforeEach(() => {
    dataManager.initClientData = buildGameData();
    listAt(PRICES);
});

describe('rates agree with the action tile', () => {
    const accounts = [...buildBenchAccounts(), ...buildBenchAccounts(0)];
    const actionOf = { milking: 'cow', foraging: 'egg', woodcutting: 'tree' };

    test.each(accounts.map((state, i) => [i, state.characterId, state]))(
        'bench account %i (%i)',
        async (_i, _id, state) => {
            const actionType = Object.keys(state.schedule.shares)[0];
            const skill = actionType.split('/').pop();
            const actionHrid = `/actions/${skill}/${actionOf[skill]}`;
            play(state, { wearing: actionType });
            const row = rate(state, actionType, actionHrid);
            const tile = await calculateGatheringProfit(actionHrid);
            expect(row.known).toBe(true);
            expect(row.goldPerHour).toBeCloseTo(tile.profitPerHour, 3);
            expect(Math.floor(row.xpPerHour)).toBe(calculateExpPerHour(actionHrid).expPerHour);
        }
    );

    test('an enhanced tool, a tea, a room at 3 and another level all move the figure with the tile', async () => {
        const state = hard('sharedEarrings');
        wear(state, MILKING, { milking_tool: ['burble_brush', 3], earrings: ['earrings_of_gathering', 2] });
        const bare = copy(state);
        bare.kits[MILKING].equipment = {};
        state.kits[MILKING].drinks = [item('efficiency_tea'), null, null];
        hold(state, 'efficiency_tea', 5);
        state.houseRooms['/house_rooms/dairy_barn'] = 3;

        for (const each of [bare, state]) {
            play(each);
            const row = rate(each, MILKING, '/actions/milking/cow');
            const tile = await calculateGatheringProfit('/actions/milking/cow');
            expect(row.goldPerHour).toBeCloseTo(tile.profitPerHour, 3);
            expect(Math.floor(row.xpPerHour)).toBe(calculateExpPerHour('/actions/milking/cow').expPerHour);
        }
        play(bare);
        const plain = rate(bare, MILKING, '/actions/milking/cow');
        play(state);
        expect(rate(state, MILKING, '/actions/milking/cow').goldPerHour).toBeGreaterThan(plain.goldPerHour);
    });

    test('a production action, profitable or not, has its own figure and not the best of the skill', async () => {
        const state = hard('sharedEarrings');
        play(state, { wearing: SHEESE });
        for (const name of ['cheese', 'poor_cheese']) {
            const row = rate(state, SHEESE, `/actions/cheesesmithing/${name}`);
            const tile = await calculateProductionProfit(`/actions/cheesesmithing/${name}`);
            expect(row.goldPerHour).toBeCloseTo(tile.profitPerHour, 3);
        }
        expect(rate(state, SHEESE, '/actions/cheesesmithing/poor_cheese').goldPerHour).toBeLessThan(0);
    });
});

describe('skillingRates', () => {
    test('lists what the level allows, never a locked action at 0', () => {
        const state = play(hard('ownedTwice'));
        expect(skillingRates(state, MILKING).map((row) => row.actionHrid)).toEqual([
            '/actions/milking/cow',
            '/actions/milking/verdant_cow',
        ]);
    });

    test('an unpriced product or tea makes the gold unknown, not 0, and names it', () => {
        delete marketAPI.marketData[item('verdant_milk')];
        const state = hard('ownedTwice');
        play(state);
        expect(rate(state, MILKING, '/actions/milking/verdant_cow')).toMatchObject({
            known: false,
            goldPerHour: null,
            unpriced: [item('verdant_milk')],
        });
        expect(rate(state, MILKING, '/actions/milking/cow')).toMatchObject({ known: true, unpriced: [] });

        state.kits[MILKING].drinks = [item('gathering_tea'), null, null];
        delete marketAPI.marketData[item('gathering_tea')];
        marketAPI.priceVersion++;
        expect(rate(state, MILKING, '/actions/milking/cow')).toMatchObject({
            known: false,
            goldPerHour: null,
            unpriced: [item('gathering_tea')],
        });
    });

    test('teas past the drink slots are not drunk', () => {
        const one = hard('ownedTwice');
        one.kits[MILKING].drinks = [item('efficiency_tea'), null, null];
        const two = copy(one);
        two.kits[MILKING].drinks = [item('efficiency_tea'), item('gathering_tea'), null];
        play(one);
        expect(rate(two, MILKING, '/actions/milking/cow')).toEqual(rate(one, MILKING, '/actions/milking/cow'));
    });

    test('the talisman belt counts', () => {
        const state = play(hard('talismanBelt'));
        const without = copy(state);
        without.ambient.talismanBonuses[MILKING] = {};
        const row = (each) => rate(each, MILKING, '/actions/milking/cow');
        expect(row(state).xpPerHour).toBeGreaterThan(row(without).xpPerHour);
        expect(skillingNotCounted(state)).toEqual([{ kind: 'belt' }]);
    });

    test('a room level raises both figures, against the live rooms', () => {
        const state = play(hard('ownedTwice'));
        const built = copy(state);
        built.houseRooms['/house_rooms/dairy_barn'] = 4;
        const row = (each) => rate(each, MILKING, '/actions/milking/cow');
        expect(row(built).goldPerHour).toBeGreaterThan(row(state).goldPerHour);
        expect(row(built).xpPerHour).toBeGreaterThan(row(state).xpPerHour);
    });

    test("a state's rates do not move with what the live character wears, drinks or has levelled", () => {
        const state = hard('sharedEarrings');
        wear(state, MILKING, { milking_tool: ['burble_brush', 3] });
        state.kits[MILKING].drinks = [item('efficiency_tea'), null, null];
        play(state);
        const before = skillingRates(state, MILKING);

        const other = copy(state);
        other.kits[MILKING].equipment = {};
        other.kits[MILKING].drinks = [item('gathering_tea'), null, null];
        other.skills['/skills/milking'] = { level: 99, experience: 9_000_000 };
        play(other);
        expect(skillingRates(state, MILKING)).toEqual(before);
        expect(skillingRates(other, MILKING)).not.toEqual(before);
    });

    test('a shared price memo gives the same rows', () => {
        const state = play(hard('sharedEarrings'));
        const sharedPrices = {};
        const first = skillingRates(state, MILKING, { sharedPrices });
        expect(skillingRates(state, MILKING, { sharedPrices })).toEqual(first);
        expect(skillingRates(state, MILKING)).toEqual(first);
    });

    test('skills the roadmap does not plan have no rows and are named as not counted', () => {
        const state = play(hard('empty'));
        expect(skillingRates(state, type('alchemy'))).toEqual([]);
        expect(skillingRates(state, COMBAT)).toEqual([]);
        expect(skillingNotCounted(state, [type('alchemy')])).toEqual([{ kind: 'skill', actionType: type('alchemy') }]);
        expect(skillingNotCounted(state)).toEqual([]);
    });

    test('missing pieces and drinks are carried through', () => {
        const state = hard('ownedTwice');
        state.kits[MILKING].missing = [{ slot: at('neck'), itemHrid: item('necklace_of_speed'), enhancementLevel: 5 }];
        state.kits[MILKING].missingDrinks = [item('gathering_tea')];
        expect(skillingNotCounted(state)).toEqual([
            {
                kind: 'missing',
                actionType: MILKING,
                slot: at('neck'),
                itemHrid: item('necklace_of_speed'),
                enhancementLevel: 5,
            },
            { kind: 'missingDrink', actionType: MILKING, itemHrid: item('gathering_tea') },
            { kind: 'belt' },
        ]);
    });

    test('another character is refused, as is a switch in progress', () => {
        const state = play(hard('ownedTwice'));
        const other = { ...state, characterId: 999 };
        expect(() => skillingRates(other, MILKING)).toThrow(expect.objectContaining({ problem: 'character' }));
        expect(() => skillingPurchases(other, HORIZON)).toThrow(expect.objectContaining({ problem: 'character' }));
        dataManager.isCharacterSwitching = true;
        expect(() => skillingRates(state, MILKING)).toThrow(expect.objectContaining({ problem: 'character' }));
    });
});

describe('sales are held to what the market takes', () => {
    const LIMITED = { limitSales: true };
    /** `[name]: volume of the last hour`, or null for one nobody bids on */
    const trade = (volumes) => {
        for (const [name, v] of Object.entries(volumes)) {
            const row = marketAPI.marketData[item(name)][0];
            if (v === null) Object.assign(row, { b: -1, v: 1e9 });
            else row.v = v;
        }
        marketAPI.priceVersion++;
    };
    const PLENTY = { milk: 1e9, verdant_milk: 1e9, egg: 1e9, cheese: 1e9 };
    const cow = (state, options) => rate(state, MILKING, '/actions/milking/cow', options);
    const net = (name) => floorPriceAfterTax(PRICES[name]);
    /** Milk an hour: this fixture's actions have no other drop */
    const milkOf = (state) => cow(state).salesPerHour / net('milk');

    test('a quarter of the units traded in the last hour, and nothing for the rest', () => {
        const state = play(hard('ownedTwice'));
        expect(milkOf(state)).toBeGreaterThan(400);
        trade({ ...PLENTY, milk: 400 });
        const held = cow(state, LIMITED);
        expect(held.salesPerHour).toBeCloseTo(100 * net('milk'), 6);
        expect(held.goldPerHour).toBeCloseTo(100 * net('milk'), 6);
        // It is still gathered, for the XP
        expect(held.xpPerHour).toBe(cow(state).xpPerHour);
        trade(PLENTY);
        expect(cow(state, LIMITED)).toEqual(cow(state));
        expect(cow(state).goldPerHour).toBeCloseTo(milkOf(state) * net('milk'), 6);
    });

    test("the player's own share of the trade", () => {
        const setting = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((id, fallback) => (id === 'profitCalc_liquidityShare' ? 10 : fallback));
        onTestFinished(() => setting.mockRestore());
        trade({ ...PLENTY, milk: 400 });
        expect(cow(play(hard('ownedTwice')), LIMITED).goldPerHour).toBeCloseTo(40 * net('milk'), 6);
    });

    test.each([
        ['nobody bids', null],
        ['nothing was traded', 0],
        ['no volume was recorded', undefined],
    ])('%s: not a candidate, and named', (_why, volume) => {
        trade({ ...PLENTY, verdant_milk: volume });
        const state = play(hard('ownedTwice'));
        const verdant = (options) => rate(state, MILKING, '/actions/milking/verdant_cow', options);
        expect(verdant()).toMatchObject({ known: true, unsold: [] });
        expect(verdant(LIMITED)).toMatchObject({
            known: false,
            goldPerHour: null,
            salesPerHour: null,
            unpriced: [],
            unsold: [item('verdant_milk')],
        });
        expect(cow(state, LIMITED).known).toBe(true);
    });

    test('a drop table is held item by item, with an item in two of its rows as one pile', () => {
        const row = (name) => ({ itemHrid: item(name), dropRate: 1, minCount: 1, maxCount: 3 });
        const { actionDetailMap } = dataManager.initClientData;
        actionDetailMap['/actions/milking/cow'].dropTable = [row('milk'), row('egg'), row('milk'), row('log')];
        const state = play(hard('ownedTwice'));
        const each = cow(state).salesPerHour / (2 * net('milk') + net('egg') + net('log'));
        trade({ ...PLENTY, milk: 4 * 1.5 * each, log: 0 });
        const held = cow(state, LIMITED);
        expect(held).toMatchObject({ known: true, unsold: [item('log')] });
        expect(held.goldPerHour).toBeCloseTo(each * (1.5 * net('milk') + net('egg')), 4);
    });

    test('what Processing makes is held too, and leaves less of the raw to sell', () => {
        const items = dataManager.initClientData.itemDetailMap;
        items[item('processing_tea')] = tea('processing_tea', 'processing', 0.5, [MILKING]);
        listAt({ ...PRICES, processing_tea: 100 });
        const state = hard('ownedTwice');
        state.kits[MILKING].equipment = {};
        state.kits[MILKING].drinks = [item('processing_tea')];
        play(state);
        const all = cow(state);
        const costs = all.salesPerHour - all.goldPerHour;
        // Half of the milk is turned into cheese, four for one
        const milk = all.salesPerHour / (0.5 * net('milk') + 0.125 * net('cheese'));
        trade({ ...PLENTY, cheese: 40 });
        expect(cow(state, LIMITED).salesPerHour).toBeCloseTo(0.5 * milk * net('milk') + 10 * net('cheese'), 4);
        trade({ ...PLENTY, milk: 40 });
        const held = cow(state, LIMITED);
        expect(held.salesPerHour).toBeCloseTo(10 * net('milk') + 0.125 * milk * net('cheese'), 4);
        expect(held.salesPerHour - held.goldPerHour).toBeCloseTo(costs, 6);
    });

    test('a craft is made for as long as it sells, XP with it, and one at a loss loses what does not sell', () => {
        const state = play(hard('sharedEarrings'), { wearing: SHEESE });
        const craft = (name, options) => rate(state, SHEESE, `/actions/cheesesmithing/${name}`, options);
        const [cheese, poor] = [craft('cheese'), craft('poor_cheese')];
        const made = cheese.salesPerHour / net('cheese');
        trade({ ...PLENTY, cheese: made, poor_cheese: made });
        const held = craft('cheese', LIMITED);
        for (const name of ['goldPerHour', 'xpPerHour', 'salesPerHour']) {
            expect(held[name]).toBeCloseTo(cheese[name] / 4, 6);
        }
        expect(craft('poor_cheese', LIMITED).goldPerHour).toBeCloseTo(
            poor.goldPerHour - 0.75 * made * net('poor_cheese'),
            6
        );
    });

    test('limited and unlimited readings of one run do not mix', () => {
        trade({ ...PLENTY, milk: 400 });
        const state = play(hard('ownedTwice'));
        const sharedPrices = {};
        for (const limitSales of [true, false, 0.2, true, 1]) {
            const options = { limitSales };
            expect(skillingRates(state, MILKING, { ...options, sharedPrices })).toEqual(
                skillingRates(state, MILKING, options)
            );
        }
    });

    test('the lower-price check takes its share off the sales, not off the profit', async () => {
        trade(PLENTY);
        const state = hard('ownedTwice');
        state.kits[MILKING].drinks = [item('efficiency_tea'), null, null];
        state.schedule = { hoursPerDay: 24, shares: { [MILKING]: 1 } };
        state.coins = 0;
        play(state);
        const { goldPerHour, salesPerHour } = rate(state, MILKING, '/actions/milking/verdant_cow', LIMITED);
        expect(salesPerHour).toBeGreaterThan(goldPerHour * 1.001);
        const carryAt = async (pricing) => {
            const adapters = { ...liveAdapters(), levelXp: [0, 0], ownedGear: () => [], purchases: () => [] };
            const result = await planRoadmap(state, adapters, { horizonHours: 24, pricings: [pricing] });
            expect(result.notCounted.map(({ kind }) => kind)).not.toContain('saleCut');
            return result.days.at(-1).carry.mid;
        };
        const [player, , worse] = livePricings();
        expect(await carryAt(player)).toBeCloseTo(24 * goldPerHour, 3);
        expect(await carryAt(worse)).toBeCloseTo(24 * (goldPerHour - 0.15 * salesPerHour), 3);
    });
});

describe('which skills are planned', () => {
    test('the three gathering skills; the others are refused by name', async () => {
        expect(
            ['milking', 'foraging', 'woodcutting', 'crafting', 'brewing'].map((n) => plannedSkillOf(type(n)))
        ).toEqual(['milking', 'foraging', 'woodcutting', null, null]);
        const state = hard('sharedEarrings');
        state.schedule = { hoursPerDay: 24, shares: { [SHEESE]: 0.5, [MILKING]: 0.25 } };
        play(state);
        const refused = { kind: 'skill', actionType: SHEESE, why: 'sales' };
        expect(skillingNotCounted(state)).toContainEqual(refused);
        expect(skillingNotCounted(state, [type('alchemy')])).toEqual([{ kind: 'skill', actionType: type('alchemy') }]);
        const both = await planRoadmap(state, liveAdapters(), { horizonHours: 24 });
        expect(both.skills.map(({ actionType }) => actionType)).toEqual([MILKING]);
        expect(both.notCounted).toContainEqual(refused);
        state.schedule.shares = { [SHEESE]: 1 };
        const alone = await planRoadmap(state, liveAdapters(), { horizonHours: 24 });
        expect(alone).toMatchObject({ status: 'skills-not-planned', steps: [] });
        expect(alone.notCounted).toContainEqual(refused);
        expect(skillingPurchases(state, HORIZON)).toEqual([]);
    });
});

describe('what a plan on the real modules rests on', () => {
    const OPTIONS = { horizonHours: 240, pricings: livePricings() };
    const basisOf = (state, options) => planBasis(state, liveAdapters(), { ...OPTIONS, ...options });

    test('a new price file with the same prices changes nothing; a price the plan uses does', async () => {
        const state = play(buildBenchAccounts()[0]);
        const basis = await basisOf(state);
        listAt(PRICES);
        marketAPI.lastFetchTimestamp += 3_600_000;
        expect(await basisOf(state)).toBe(basis);
        // Nothing milking makes, wears or builds with
        listAt({ ...PRICES, log: 71, crimson_shears: 1 });
        expect(await basisOf(state)).toBe(basis);
        for (const changed of [{ milk: 81 }, { dairyhand_top: 600_001 }, { verdant_milk: 121 }]) {
            listAt({ ...PRICES, ...changed });
            expect(await basisOf(state), JSON.stringify(changed)).not.toBe(basis);
        }
        listAt(PRICES);
        expect(await basisOf(state)).toBe(basis);
        dataManager.characterSkills = dataManager.characterSkills.map((row) => ({ ...row, level: row.level + 1 }));
        expect(await basisOf(state)).not.toBe(basis);
    });

    test('a volume counts as soon as it could hold back what the plan makes, before it holds back anything now', async () => {
        const state = play(buildBenchAccounts()[0]);
        const volume = (v) => {
            listAt(PRICES);
            for (const levels of Object.values(marketAPI.marketData)) levels[0].v = v;
        };
        const now = () => skillingRates(state, MILKING, { limitSales: true });
        const cow = skillingRates(state, MILKING).find((row) => row.actionHrid === '/actions/milking/cow');
        const made = cow.salesPerHour / floorPriceAfterTax(PRICES.milk);
        volume(1e9);
        const [basis, free] = [await basisOf(state), now()];
        volume(1e8);
        expect(await basisOf(state)).toBe(basis);
        // A quarter of this is twice what is made now, and less than with every piece on
        volume(4 * 2 * made);
        expect(now()).toEqual(free);
        expect(await basisOf(state)).not.toBe(basis);
    });

    test('a run goes on through new price files, and starts over when one moves a price', async () => {
        const run = async (onFile) => {
            listAt(PRICES);
            const state = play(buildBenchAccounts()[0]);
            const told = [];
            let files = 0;
            const result = await planRoadmap(state, liveAdapters(), {
                ...OPTIONS,
                lookMs: 0,
                sliceMs: 0,
                stopped: () => {
                    if (files < 2) onFile(files++);
                    return false;
                },
                onProgress: ({ done }) => told.push(done),
            });
            return [result, told];
        };
        const [still, once] = [await run(() => {}), await run(() => listAt(PRICES))];
        expect(once).toEqual(still);
        expect(still[0].status).not.toBe('changed');
        const [moved, told] = await run((file) => file === 1 && listAt({ ...PRICES, milk: 90 }));
        expect(told[0]).toBe(0);
        expect(moved.basis).not.toBe(still[0].basis);
    });
});

describe('skillingPurchases', () => {
    const buy = (state, horizon = HORIZON) => skillingPurchases(play(state), horizon);

    test('every purchase is one the account state takes, with a whole bill', () => {
        for (const state of [hard('sharedEarrings'), hard('ownedTwice'), ...buildBenchAccounts()]) {
            const purchases = buy(copy(state));
            expect(purchases.length).toBeGreaterThan(0);
            expect(new Set(purchases.map((p) => p.id)).size).toBe(purchases.length);
            for (const purchase of purchases) {
                const before = purchase.after
                    ? applyPurchase({ ...state, coins: 1e12 }, byId(purchases, purchase.after))
                    : state;
                const { problem } = purchaseOutcome(before, purchase);
                expect([null, 'level', 'coins', ...(purchase.cost.known ? [] : ['unpriced'])]).toContain(problem);
            }
        }
    });

    test('earrings two skills share are bought once for both and the old pair sells once', () => {
        listAt({ ...PRICES, earrings_of_gathering: { 0: 1_000_000, 2: 1_200_000 } });
        const state = hard('sharedEarrings');
        const earrings = byId(buy(state), `gear:${item('philosophers_earrings')}:0`);
        expect(earrings.wearers).toEqual([MILKING, FORAGING]);
        expect(earrings.cost).toMatchObject({ coins: 3_000_000, known: true });
        const after = applyPurchase({ ...state, coins: 5_000_000 }, earrings);
        expect(after.kits[FORAGING].equipment[at('earrings')].itemHrid).toBe(item('philosophers_earrings'));
        expect(after.items.some((row) => row.itemHrid === item('earrings_of_gathering'))).toBe(false);
        expect(purchaseOutcome(state, earrings).sold).toHaveLength(1);
    });

    test('a kit with a blank slot wears it too, or the old piece would be kept', () => {
        const state = hard('ownedTwice');
        hold(state, 'necklace_of_efficiency');
        for (const actionType of Object.keys(state.kits)) {
            wear(state, actionType, { neck: ['necklace_of_efficiency'] });
        }
        const necklace = byId(buy(state), `gear:${item('philosophers_necklace')}:0`);
        expect(necklace.wearers).toHaveLength(Object.keys(state.kits).length);
        expect(purchaseOutcome({ ...state, coins: 1e9 }, necklace).sold).toHaveLength(1);
    });

    test('a kit it would not suit keeps its own, and so the old piece is kept', () => {
        const state = hard('ownedTwice');
        dataManager.initClientData.itemDetailMap[item('necklace_of_efficiency')].equipmentDetail.combatStats = {
            armor: 5,
        };
        hold(state, 'necklace_of_efficiency');
        for (const actionType of Object.keys(state.kits)) {
            wear(state, actionType, { neck: ['necklace_of_efficiency'] });
        }
        const necklace = byId(buy(state), `gear:${item('philosophers_necklace')}:0`);
        expect(necklace.wearers).toEqual([MILKING]);
        expect(purchaseOutcome({ ...state, coins: 1e9 }, necklace).sold).toEqual([]);
    });

    test("a tool goes in its own skill's kit alone, and replaces lists the other tools on offer", () => {
        const state = hard('sharedEarrings');
        const brush = byId(buy(state), `gear:${item('crimson_brush')}:0`);
        expect(brush.wearers).toEqual([MILKING]);
        expect(brush.requires).toEqual([{ skillHrid: '/skills/milking', level: 50 }]);
        const replaced = brush.replaces.map((row) => [row.itemHrid, row.enhancementLevel, row.sellPrice]);
        expect(replaced).toContainEqual([item('burble_brush'), 3, null]);
        expect(replaced.length).toBeGreaterThan(1);
    });

    test('enhanced gear is offered at the levels the market lists and no others', () => {
        listAt({ ...PRICES, dairyhand_top: { 0: 600_000, 3: 900_000, 5: 2_000_000 } });
        const offered = buy(hard('ownedTwice')).filter((p) => p.itemHrid === item('dairyhand_top'));
        expect(offered.map((p) => [p.enhancementLevel, p.cost.coins])).toEqual([
            [0, 600_000],
            [3, 900_000],
            [5, 2_000_000],
        ]);
    });

    test('a worn enhanced tool is worth what enhancing made it', () => {
        const state = hard('ownedTwice');
        // Azure at +20 is twice its base, more than a burble brush at +0 and less than a crimson one
        hold(state, 'azure_brush', 1, 20);
        wear(state, MILKING, { milking_tool: ['azure_brush', 20] });
        const offered = buy(state).map((p) => p.itemHrid);
        expect(offered).not.toContain(item('burble_brush'));
        expect(offered).toContain(item('rainbow_brush'));
    });

    test('buying takes the ask and selling the old piece takes the bid', () => {
        listAt(PRICES);
        marketAPI.marketData[item('crimson_brush')] = { 0: { a: 500_000, b: 450_000, p: 475_000, v: 10 } };
        marketAPI.marketData[item('burble_brush')] = { 0: { a: 100_000, b: 80_000, p: 90_000, v: 10 } };
        marketAPI.priceVersion++;
        const mode = vi
            .spyOn(config, 'getSettingValue')
            .mockImplementation((key, fallback) => (key === 'profitCalc_pricingMode' ? 'conservative' : fallback));
        onTestFinished(() => mode.mockRestore());
        const state = hard('ownedTwice');
        hold(state, 'burble_brush');
        wear(state, MILKING, { milking_tool: ['burble_brush'] });
        const brush = byId(buy(state), `gear:${item('crimson_brush')}:0`);
        expect(brush.cost.coins).toBe(500_000);
        expect(brush.replaces.find((row) => row.itemHrid === item('burble_brush')).sellPrice).toBe(80_000);
    });

    test('an untradable worn piece sells for nothing and is kept', () => {
        const state = hard('untradableWorn');
        state.schedule.shares = { [MILKING]: 1 };
        const cape = dataManager.initClientData.itemDetailMap[item('gatherer_cape_refined')].equipmentDetail;
        cape.noncombatStats = { gatheringQuantity: 0.01 };
        dataManager.initClientData.itemDetailMap[item('new_cape')] = gear('new_cape', 'back', {
            gatheringQuantity: 0.5,
        });
        listAt({ ...PRICES, new_cape: 1_000_000 });
        const purchase = byId(buy(state), `gear:${item('new_cape')}:0`);
        expect(purchase.replaces).toEqual([
            { itemHrid: item('gatherer_cape_refined'), enhancementLevel: 5, sellPrice: null },
        ]);
        const outcome = purchaseOutcome(state, purchase);
        expect(outcome.sold).toEqual([]);
        expect(outcome.netCost).toBe(1_000_000);
    });

    test('a two-handed piece goes in its own slot, as the state keys it', () => {
        dataManager.initClientData.itemDetailMap[item('great_brush')] = gear('great_brush', 'two_hand', {
            milkingEfficiency: 0.1,
        });
        listAt({ ...PRICES, great_brush: 1_000 });
        const state = hard('ownedTwice');
        const purchase = byId(buy(state), `gear:${item('great_brush')}:0`);
        expect(purchase.slot).toBe(at('two_hand'));
        expect(purchaseOutcome(state, purchase).problem).toBeNull();
    });

    test('a piece with no listing is unpriced, never free', () => {
        const top = byId(buy(hard('ownedTwice')), `gear:${item('unlisted_top')}:0`);
        expect(top.cost).toEqual({ coins: null, known: false, lines: [] });
    });

    test('what the player does not want is taken out first, and what it beat is offered in its place', () => {
        const state = hard('ownedTwice');
        const ids = (options) => skillingPurchases(play(state), HORIZON, options).map(({ id }) => id);
        const all = ids();
        const top = `gear:${item('dairyhand_top')}:0`;
        expect(all).toContain(top);
        // A dearer copy with the same stats is beaten by the cheaper one
        dataManager.initClientData.itemDetailMap[item('dearer_top')] = gear('dearer_top', 'body', {
            milkingEfficiency: 0.1,
        });
        listAt({ ...PRICES, dearer_top: 700_000 });
        const dearer = `gear:${item('dearer_top')}:0`;
        expect(ids()).toEqual(all);
        const without = ids({ excluded: new Set([top]) });
        expect(without).toContain(dearer);
        expect(without).not.toContain(top);
        expect(ids({ excluded: new Set([top, dearer]) })).toEqual(all.filter((id) => id !== top));
    });

    test('a room level the player does not want takes the ones after it along', () => {
        const state = buildBenchAccounts()[3];
        state.houseRooms['/house_rooms/garden'] = 0;
        const { upgradeCostsMap } = dataManager.initClientData.houseRoomDetailMap['/house_rooms/garden'];
        upgradeCostsMap[1] ??= upgradeCostsMap[2];
        const rooms = (excluded) =>
            skillingPurchases(play(state), HORIZON, { excluded: new Set(excluded) })
                .filter(({ kind }) => kind === 'room')
                .map(({ toLevel }) => toLevel);
        expect(rooms([])).toEqual([1, 2]);
        expect(rooms(['room:/house_rooms/garden:1'])).toEqual([]);
        expect(rooms(['room:/house_rooms/garden:2'])).toEqual([1]);
    });

    test('a locked piece waits for its level when the horizon can reach it, and is left out when it cannot', () => {
        const state = hard('ownedTwice');
        const far = buy(state, 24 * 365).map((p) => p.itemHrid);
        expect(far).toContain(item('rainbow_brush'));
        expect(buy(state, 0).map((p) => p.itemHrid)).not.toContain(item('rainbow_brush'));
    });

    test('the next two levels of each scheduled room, the second after the first', () => {
        const rooms = buy(buildBenchAccounts()[3]).filter((p) => p.kind === 'room');
        expect(rooms.map((p) => [p.roomHrid, p.toLevel, p.after])).toEqual([['/house_rooms/garden', 2, null]]);
        expect(rooms[0].cost.lines.find((line) => line.itemHrid === item('coin')).count).toBe(2_000_000);
    });

    test('a room material nothing prices leaves the cost unknown', () => {
        delete marketAPI.marketData[item('birch_lumber')];
        marketAPI.priceVersion++;
        const room = byId(buy(buildBenchAccounts()[3]), 'room:/house_rooms/garden:2');
        expect(room.cost).toEqual({ coins: null, known: false, lines: [] });
    });

    test('an Iron Cow is offered shop gear and rooms it holds the materials for', () => {
        const state = hard('ironCow');
        state.items[0].itemHrid = item('cheese_brush');
        state.items[0].enhancementLevel = 0;
        wear(state, MILKING, { milking_tool: ['cheese_brush'] });
        const purchases = buy(state);
        expect(purchases.map((p) => p.id)).toEqual([`gear:${item('verdant_brush')}:0`]);
        expect(purchases[0].cost.lines[0]).toMatchObject({ unitPrice: 4_000, side: 'shop' });

        for (const line of dataManager.initClientData.houseRoomDetailMap['/house_rooms/dairy_barn']
            .upgradeCostsMap[1]) {
            if (line.itemHrid !== item('coin')) state.items.push({ ...line, enhancementLevel: 0 });
        }
        expect(buy(state).map((p) => p.id)).toContain('room:/house_rooms/dairy_barn:1');
    });

    test('nothing scheduled, nothing to buy', () => {
        expect(buy(hard('empty'))).toEqual([]);
    });
});
