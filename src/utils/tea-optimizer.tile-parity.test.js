/**
 * The optimizers' production gold against the action tile's own calculator, on the real price modules:
 * both answer "what does this action make an hour" and must not disagree.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { calculateProductionProfit } from '../features/actions/production-profit.js';
import { calculateSaleTax } from './profit-helpers.js';
import * as talismans from './talisman-bonuses.js';
import { calculateSkillPerformance, scoreEquipmentSetup } from './tea-optimizer.js';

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

describe('an upgrade item that is cheaper to craft than to buy', () => {
    const tile = async (name) => (await calculateProductionProfit(`/actions/crafting/${name}`)).profitPerHour;

    test('is crafted, cost and time, as the tile crafts it, down a chain of two', async () => {
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_1]: 5_000, [BOW_2]: 9_000, [BOW_3]: 20_000 });
        for (const name of ['bow_1', 'bow_2', 'bow_3']) {
            expect(optimizer(name).goldPerHour).toBeCloseTo(await tile(name), 3);
        }
        const gear = scoreEquipmentSetup('crafting', 'gold', new Map(), 50, new Set(['/actions/crafting/bow_3']));
        expect(gear).toBeCloseTo(await tile('bow_3'), 3);
    });

    test('is bought when the setting is off, and when buying is cheaper', async () => {
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_1]: 5_000, [BOW_2]: 9_000, [BOW_3]: 20_000 });
        const crafted = optimizer('bow_3').goldPerHour;
        settings.profitCalc_craftUpgradeItems = false;
        const bought = optimizer('bow_3').goldPerHour;
        expect(bought).not.toBeCloseTo(crafted, 0);
        expect(bought).toBeCloseTo(await tile('bow_3'), 3);

        settings.profitCalc_craftUpgradeItems = true;
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_1]: 200, [BOW_2]: 250, [BOW_3]: 20_000 });
        expect(optimizer('bow_3').goldPerHour).toBeCloseTo(await tile('bow_3'), 3);
    });

    test('with no listing of its own has to be crafted: its bill and its time count, down the chain', () => {
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_3]: 20_000 });
        const unlisted = optimizer('bow_3');
        const perCraft = 20_000 - calculateSaleTax(20_000) - 1_200 - 400 - 400;
        // Three crafts of 10 s, each at 49% efficiency
        expect(unlisted.goldPerHour).toBeCloseTo((3600 / (30 / 1.49)) * perCraft, 3);
        expect(unlisted.hasMissingPrices).toBe(false);

        // Bought at an estimate where crafting it is switched off
        settings.profitCalc_craftUpgradeItems = false;
        const bought = optimizer('bow_3');
        expect(bought.goldPerHour).toBeCloseTo((3600 / (10 / 1.49)) * perCraft, 3);
        expect(bought.hasMissingPrices).toBe(true);
    });

    test('is flagged when an ingredient of its craft has no price, and not when all have one', () => {
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_1]: 5_000, [BOW_2]: 9_000, [BOW_3]: 20_000 });
        expect(optimizer('bow_3').hasMissingPrices).toBe(false);
        listAt({ [FINE]: 300, [BOW_1]: 400, [BOW_2]: 9_000, [BOW_3]: 20_000 });
        expect(optimizer('bow_3').hasMissingPrices).toBe(true);
    });
});

describe('what crafting the upgrade item takes and yields', () => {
    const ESSENCE = '/items/essence';
    const net = (price) => price - calculateSaleTax(price);
    const actions = () => dataManager.initClientData.actionDetailMap;
    const rolls = { itemHrid: ESSENCE, dropRate: 0.5, minCount: 1, maxCount: 1 };

    beforeEach(() => {
        dataManager.initClientData.itemDetailMap[ESSENCE] = item(ESSENCE);
        actions()['/actions/crafting/bow_1'].essenceDropTable = [rolls];
        // Bow 2 needs level 40, so at level 50 it gets 10% efficiency where bow 1 gets 49%
        actions()['/actions/crafting/bow_2'].levelRequirement.level = 40;
    });

    test('each craft has its own efficiency, and its drops are sold', () => {
        listAt({ [LUMBER]: 100, [BOW_1]: 5_000, [BOW_2]: 9_000, [ESSENCE]: 300 });
        const perCraft = net(9_000) - 800 + 0.5 * net(300);
        const seconds = 10 / 1.1 + 10 / 1.49;
        expect(optimizer('bow_2').goldPerHour).toBeCloseTo((3600 / seconds) * perCraft, 3);
        const gear = scoreEquipmentSetup('crafting', 'gold', new Map(), 50, new Set(['/actions/crafting/bow_2']));
        expect(gear).toBeCloseTo((3600 / seconds) * perCraft, 3);
    });

    test('a bought one adds neither', () => {
        listAt({ [LUMBER]: 100, [BOW_1]: 300, [BOW_2]: 9_000, [ESSENCE]: 300 });
        expect(optimizer('bow_2').goldPerHour).toBeCloseTo(360 * 1.1 * (net(9_000) - 700), 3);
    });

    test('the minimum time holds for each craft, not for the two together', () => {
        for (const name of ['bow_1', 'bow_2']) actions()[`/actions/crafting/${name}`].baseTimeCost = 1e9;
        listAt({ [LUMBER]: 100, [BOW_1]: 5_000, [BOW_2]: 9_000, [ESSENCE]: 300 });
        const seconds = 3 / 1.1 + 3 / 1.49;
        const perCraft = net(9_000) - 800 + 0.5 * net(300);
        expect(optimizer('bow_2').goldPerHour).toBeCloseTo((3600 / seconds) * perCraft, 3);
    });

    test('a drop of it that nothing prices is flagged', () => {
        listAt({ [LUMBER]: 100, [BOW_1]: 5_000, [BOW_2]: 9_000 });
        expect(optimizer('bow_2').hasMissingPrices).toBe(true);
        listAt({ [LUMBER]: 100, [BOW_1]: 300, [BOW_2]: 9_000 });
        expect(optimizer('bow_2').hasMissingPrices).toBe(false);
    });

    test('Prosperity pays on it too', () => {
        listAt({ [LUMBER]: 100, [BOW_1]: 5_000, [BOW_2]: 9_000, [ESSENCE]: 300 });
        dataManager.initClientData.itemDetailMap[BOW_1].sellPrice = 1_000;
        const stat = vi
            .spyOn(talismans, 'talismanStat')
            .mockImplementation((_gear, name) => (name === talismans.SKILLING_SPECIAL_STATS.prosperity ? 0.1 : 0));
        const perCraft = net(9_000) - 800 + 0.5 * net(300) + 0.1 * 1_000 + 0.1 * 1;
        expect(optimizer('bow_2').goldPerHour).toBeCloseTo((3600 / (10 / 1.1 + 10 / 1.49)) * perCraft, 3);
        stat.mockRestore();
    });

    test('a Gourmet copy saves that share of its materials, time and drops', () => {
        for (const name of ['bow_1', 'bow_2']) actions()[`/actions/crafting/${name}`].type = '/action_types/brewing';
        for (const name of ['bow_1', 'bow_2']) {
            actions()[`/actions/crafting/${name}`].levelRequirement.skillHrid = '/skills/brewing';
        }
        dataManager.characterSkills = [{ skillHrid: '/skills/brewing', level: 50 }];
        listAt({ [LUMBER]: 100, [BOW_1]: 5_000, [BOW_2]: 9_000, [ESSENCE]: 300 });
        vi.spyOn(dataManager, 'getPersonalBuffFlatBoost').mockImplementation((_type, buff) =>
            buff === '/buff_types/gourmet' ? 0.25 : 0
        );
        const result = calculateSkillPerformance('brewing', new Map(), [], 50, new Set(['/actions/crafting/bow_2']));
        const perCraft = 1.25 * net(9_000) - 400 + (0.5 * net(300) - 400) / 1.25;
        const seconds = 10 / 1.1 + 10 / 1.49 / 1.25;
        expect(result.goldPerHour).toBeCloseTo((3600 / seconds) * perCraft, 3);
        dataManager.getPersonalBuffFlatBoost.mockRestore();
    });
});
