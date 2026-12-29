/** That a pricing can tell when anything it reads has moved. */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const world = vi.hoisted(() => ({}));
const fresh = () => ({
    fetched: 1,
    priceVersion: 1,
    epoch: 1,
    chests: { generation: 1, completions: 1 },
    settings: { profitCalc_pricingMode: { id: 'profitCalc_pricingMode', value: 'hybrid' } },
    skills: [{ skillHrid: '/skills/milking', level: 50, experience: 10 }],
    buffVersion: 1,
    worn: { itemHrid: '/items/cheese_brush', enhancementLevel: 5 },
    drinks: [{ itemHrid: '/items/milking_tea' }],
    talismans: { noncombat: {}, buffs: [] },
    rooms: new Map([['/house_rooms/dairy_barn', { houseRoomHrid: '/house_rooms/dairy_barn', level: 3 }]]),
    personal: {},
    data: { communityBuffs: [{ hrid: '/community_buff_types/experience', level: 2 }] },
    inventory: [{ itemHrid: '/items/milk', count: 5 }],
});

vi.mock('../../core/config.js', () => ({
    default: {
        get settingsMap() {
            return world.settings;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => world.skills,
        getBuffStateVersion: () => world.buffVersion,
        getHouseRooms: () => world.rooms,
        getInventory: () => world.inventory,
        get personalActionTypeBuffsMap() {
            return world.personal;
        },
        get characterData() {
            return world.data;
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        get lastFetchTimestamp() {
            return world.fetched;
        },
        get priceVersion() {
            return world.priceVersion;
        },
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    // A saved loadout for one skill only: gear that is neither worn nor slotted
    resolveActionContext: (type) =>
        type === '/action_types/milking'
            ? { equipment: new Map([['/item_locations/milking_tool', world.worn]]), drinks: world.drinks }
            : { equipment: new Map(), drinks: [] },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    expectedValueCalculator: () => world.chests,
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => null,
    getMarketValuesEpoch: () => world.epoch,
}));
vi.mock('../../utils/talisman-bonuses.js', () => ({ talismanBonusesOf: () => world.talismans }));

const { pricingInputs } = await import('./pricing-inputs.js');

const buff = [{ typeHrid: '/buff_types/efficiency', flatBoost: 0.1 }];

describe('pricingInputs', () => {
    beforeEach(() => Object.assign(world, fresh()));

    test.each([
        ['a market fetch', () => (world.fetched = 2)],
        ['an order book or custom price', () => (world.priceVersion = 2)],
        ['the game value map', () => (world.epoch = 2)],
        ['the chest values being thrown away', () => (world.chests.generation = 2)],
        ['the chest values being ready again', () => (world.chests.completions = 2)],
        ['a setting', () => (world.settings.profitCalc_pricingMode.value = 'conservative')],
        ['a level', () => (world.skills[0].level = 51)],
        ['worn gear', () => (world.buffVersion = 2)],
        ['the gear of a saved loadout', () => (world.worn = { ...world.worn, enhancementLevel: 6 })],
        ['the drinks', () => (world.drinks = [])],
        ['the talismans of a saved loadout', () => (world.talismans = { noncombat: { speed: 1 }, buffs: [] })],
        ['a house room', () => (world.rooms.get('/house_rooms/dairy_barn').level = 4)],
        ['a community buff', () => (world.data.communityBuffs[0].level = 3)],
        ['a seal', () => (world.personal = { '/action_types/milking': buff })],
        ['an achievement', () => (world.data.achievementActionTypeBuffsMap = { '/action_types/milking': buff })],
        ['a guild buff', () => (world.data.guildActionTypeBuffsMap = { '/action_types/milking': buff })],
        ['a MooPass buff', () => (world.data.mooPassActionTypeBuffsMap = { '/action_types/milking': buff })],
    ])('%s moves it', (_name, change) => {
        const before = pricingInputs();
        expect(pricingInputs()).toBe(before);
        change();
        expect(pricingInputs()).not.toBe(before);
    });

    test('an action finishing does not: experience and the bag move all the time', () => {
        const before = pricingInputs();
        world.skills[0].experience += 100;
        world.inventory[0].count += 1;
        expect(pricingInputs()).toBe(before);
    });
});
