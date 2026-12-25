/**
 * The optimizers' production gold against the action tile's own calculator, on the real price modules:
 * both answer "what does this action make an hour" and must not disagree.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { calculateSkillPerformance } from './tea-optimizer.js';

const settings = {};
const realSetting = config.getSetting.bind(config);
vi.spyOn(config, 'getSetting').mockImplementation((key, ...rest) =>
    key in settings ? settings[key] : realSetting(key, ...rest)
);

const item = (hrid) => ({ hrid, name: hrid.split('/').pop(), itemLevel: 1, sellPrice: 1, isTradable: true });
const recipe = (name, input, upgrade, output) => ({
    hrid: `/actions/crafting/${name}`,
    name,
    type: '/action_types/crafting',
    baseTimeCost: 10e9,
    levelRequirement: { skillHrid: '/skills/crafting', level: 1 },
    experienceGain: { skillHrid: '/skills/crafting', value: 10 },
    inputItems: [{ itemHrid: input, count: 4 }],
    upgradeItemHrid: upgrade,
    outputItems: [{ itemHrid: output, count: 1 }],
});

const LUMBER = '/items/lumber';
const FINE = '/items/fine_lumber';
const BOW_1 = '/items/bow_1';
const BOW_2 = '/items/bow_2';
const BOW_3 = '/items/bow_3';

/** Set the order book: one number is both sides */
function listAt(prices) {
    marketAPI.marketData = Object.fromEntries(
        Object.entries(prices).map(([hrid, price]) => [hrid, { 0: { a: price, b: price, p: price, v: 10 } }])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
}
const optimizer = (name) =>
    calculateSkillPerformance('crafting', new Map(), [], 50, new Set([`/actions/crafting/${name}`]));

beforeEach(() => {
    for (const key of Object.keys(settings)) delete settings[key];
    Object.assign(settings, { profitCalc_craftUpgradeItems: true, itemTooltip_detailedProfitFlat: false });
    const recipes = [
        recipe('bow_1', LUMBER, null, BOW_1),
        recipe('bow_2', LUMBER, BOW_1, BOW_2),
        recipe('bow_3', FINE, BOW_2, BOW_3),
    ];
    dataManager.initClientData = {
        itemDetailMap: Object.fromEntries([LUMBER, FINE, BOW_1, BOW_2, BOW_3].map((hrid) => [hrid, item(hrid)])),
        actionDetailMap: Object.fromEntries(recipes.map((action) => [action.hrid, action])),
        houseRoomDetailMap: {},
        communityBuffTypeDetailMap: {},
        shopItemDetailMap: {},
    };
    dataManager.characterSkills = [{ skillHrid: '/skills/crafting', level: 50 }];
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterItems = [];
    dataManager.characterActions = [];
    dataManager.actionTypeDrinkSlotsMap = new Map();
    dataManager.characterData = {};
});

describe('an action the optimizer cannot price', () => {
    test('an output with no price is flagged, not shown as a plain 0', () => {
        listAt({ [LUMBER]: 100 });
        const result = optimizer('bow_1');
        expect(result.goldPerHour).toBe(0);
        expect(result.hasMissingPrices).toBe(true);
    });

    test('an action that simply loses money at real prices is not flagged', () => {
        listAt({ [LUMBER]: 100, [BOW_1]: 50 });
        const result = optimizer('bow_1');
        expect(result.goldPerHour).toBe(0);
        expect(result.hasMissingPrices).toBe(false);
    });
});
