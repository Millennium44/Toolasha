/**
 * The optimizers' production gold against the action tile's own calculator, on the real price modules:
 * both answer "what does this action make an hour" and must not disagree.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../core/config.js';
import dataManager from '../core/data-manager.js';
import marketAPI from '../api/marketplace.js';
import { calculateProductionProfit } from '../features/actions/production-profit.js';
import { calculateExpPerHour, includeUpgradeCrafts, upgradeCraftsNote } from './experience-calculator.js';
import { calculateSaleTax } from './profit-helpers.js';
import * as talismans from './talisman-bonuses.js';
import { calculateSkillPerformance, findOptimalTeas, scoreEquipmentSetup } from './tea-optimizer.js';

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

describe('XP/hr when the upgrade item is crafted', () => {
    const own = (name) => calculateExpPerHour(`/actions/crafting/${name}`);
    const tileOf = async (name, options) =>
        includeUpgradeCrafts(own(name), await calculateProductionProfit(`/actions/crafting/${name}`, options));
    const craftedPrices = { [LUMBER]: 100, [FINE]: 300, [BOW_1]: 5_000, [BOW_2]: 9_000, [BOW_3]: 20_000 };

    beforeEach(() => {
        const actions = dataManager.initClientData.actionDetailMap;
        actions['/actions/crafting/bow_1'].experienceGain.value = 5;
        actions['/actions/crafting/bow_2'].experienceGain.value = 20;
        actions['/actions/crafting/bow_3'].experienceGain.value = 100;
    });

    test('its time and its XP are in the hour, down the chain, in the optimizer and on the tile', async () => {
        listAt(craftedPrices);
        // Three crafts of 10 s at 49% efficiency, teaching 100, 20 and 5
        const expected = (3600 / (30 / 1.49)) * 125;
        const scored = optimizer('bow_3');
        expect(scored.xpPerHour).toBeCloseTo(expected, 6);
        expect(scored.countsUpgradeCrafts).toBe(true);
        const gear = scoreEquipmentSetup('crafting', 'xp', new Map(), 50, new Set(['/actions/crafting/bow_3']));
        expect(gear).toBeCloseTo(expected, 6);
        const search = findOptimalTeas('crafting', 'xp', null, 'bow_3', null, null, new Map(), null, null, {
            collectAll: true,
            includeEmpty: true,
        });
        expect(search.countsUpgradeCrafts).toBe(true);
        expect(search.evaluatedAll.find((entry) => entry.teas.length === 0).score).toBeCloseTo(expected, 6);

        const tile = await tileOf('bow_3');
        expect(tile.expPerHour).toBe(Math.floor(expected));
        expect(tile.modifiedXP).toBeCloseTo(125, 9);
        // The time a climb is walked with gives the same rate back
        expect((3600 / tile.actionTime) * (1 + tile.totalEfficiency / 100) * tile.modifiedXP).toBeCloseTo(expected, 6);
        expect(upgradeCraftsNote(tile)).toBe(
            'Counts the time and the XP of crafting the upgrade item, as Profit/hr does.'
        );
    });

    test('a craft of another skill takes its time and adds no XP', async () => {
        listAt(craftedPrices);
        const first = dataManager.initClientData.actionDetailMap['/actions/crafting/bow_1'];
        first.type = '/action_types/tailoring';
        first.experienceGain.skillHrid = '/skills/tailoring';
        first.levelRequirement.skillHrid = '/skills/tailoring';
        dataManager.characterSkills.push({ skillHrid: '/skills/tailoring', level: 1 });

        // Bow 1 at level 1 has no efficiency: a whole 10 s
        const expected = (3600 / (20 / 1.49 + 10)) * 120;
        expect(optimizer('bow_3').xpPerHour).toBeCloseTo(expected, 6);
        const tile = await tileOf('bow_3');
        expect(tile.expPerHour).toBe(Math.floor(expected));
        expect(upgradeCraftsNote(tile)).toBe(
            'Counts the time and the XP of crafting the upgrade item, as Profit/hr does. ' +
                'Its Tailoring crafts give no Crafting XP, only take time.'
        );
        expect(upgradeCraftsNote(await tileOf('bow_2'))).toBe(
            'Counts the time to craft the upgrade item, as Profit/hr does. ' +
                'Its Tailoring crafts give no Crafting XP, only take time.'
        );
    });

    test('an upgrade item with no price of its own is crafted, and counted', async () => {
        listAt({ [LUMBER]: 100, [FINE]: 300, [BOW_3]: 20_000 });
        expect(optimizer('bow_3').xpPerHour).toBeCloseTo((3600 / (30 / 1.49)) * 125, 6);
        expect((await tileOf('bow_3')).expPerHour).toBe(Math.floor((3600 / (30 / 1.49)) * 125));
    });

    test('bought, switched off, flat profit, or an enhanced copy in the slot: the action alone, as before', async () => {
        const alone = (3600 / (10 / 1.49)) * 100;
        const expectAlone = async (options) => {
            const tile = await tileOf('bow_3', options);
            expect(tile.expPerHour).toBe(Math.floor(alone));
            expect(upgradeCraftsNote(tile)).toBe('');
        };
        listAt({ ...craftedPrices, [BOW_1]: 200, [BOW_2]: 250 });
        await expectAlone();
        expect(optimizer('bow_3')).toMatchObject({ xpPerHour: alone, countsUpgradeCrafts: false });

        listAt(craftedPrices);
        await expectAlone({ upgradeItemLevel: 3 });
        settings.profitCalc_craftUpgradeItems = false;
        await expectAlone();
        expect(optimizer('bow_3')).toMatchObject({ xpPerHour: alone, countsUpgradeCrafts: false });
        settings.profitCalc_craftUpgradeItems = true;
        settings.itemTooltip_detailedProfitFlat = true;
        await expectAlone();
        expect(optimizer('bow_3')).toMatchObject({ xpPerHour: alone, countsUpgradeCrafts: false });
    });

    test('the action alone, which the queue row and its total read, never changes', async () => {
        listAt(craftedPrices);
        await tileOf('bow_3');
        expect(own('bow_3')).toMatchObject({ expPerHour: Math.floor((3600 / (10 / 1.49)) * 100), modifiedXP: 100 });
        expect(includeUpgradeCrafts(null, null)).toBeNull();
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

describe('the crafts behind an action are made with the scored drinks, whatever is worn', () => {
    const ARTISAN = '/items/artisan_tea';
    const EFFICIENCY = '/items/efficiency_tea';
    const GOURMET = '/items/gourmet_tea';
    const BREW_ARTISAN = '/items/brewing_artisan_tea';
    const CRAFTING = '/action_types/crafting';
    const BREWING = '/action_types/brewing';
    const buff = (name, flatBoost) => ({ typeHrid: `/buff_types/${name}`, flatBoost, ratioBoost: 0 });
    const tea = (hrid, types, ...buffs) => ({
        ...item(hrid),
        categoryHrid: '/item_categories/drink',
        consumableDetail: { usableInActionTypeMap: Object.fromEntries(types.map((type) => [type, true])), buffs },
    });
    const drinkOn = (drinksByType) => {
        dataManager.actionTypeDrinkSlotsMap = new Map(
            Object.entries(drinksByType).map(([type, hrids]) => [
                type,
                hrids.map((itemHrid) => ({ itemHrid, isActive: true, duration: 1e11 })),
            ])
        );
        dataManager.buffStateVersion++;
    };
    const put = (...recipes) => {
        const { itemDetailMap, actionDetailMap } = dataManager.initClientData;
        dataManager.initClientData = {
            ...dataManager.initClientData,
            actionDetailMap: { ...actionDetailMap, ...Object.fromEntries(recipes.map((r) => [r.hrid, r])) },
            itemDetailMap: {
                ...itemDetailMap,
                ...Object.fromEntries(recipes.map((r) => [r.outputItems[0].itemHrid, item(r.outputItems[0].itemHrid)])),
            },
        };
    };
    const tile = async (name, options) =>
        (await calculateProductionProfit(`/actions/crafting/${name}`, options)).profitPerHour;
    const score = (name, teas, equipment = new Map()) =>
        calculateSkillPerformance('crafting', equipment, teas, 50, new Set([`/actions/crafting/${name}`])).goldPerHour;
    const teaPrices = { [ARTISAN]: 10, [EFFICIENCY]: 10, [GOURMET]: 10, [BREW_ARTISAN]: 10 };

    beforeEach(() => {
        Object.assign(dataManager.initClientData.itemDetailMap, {
            [ARTISAN]: tea(ARTISAN, [CRAFTING, BREWING], buff('artisan', 0.1)),
            [EFFICIENCY]: tea(EFFICIENCY, [CRAFTING, BREWING], buff('efficiency', 0.1)),
            [GOURMET]: tea(GOURMET, [BREWING], buff('gourmet', 0.12)),
            [BREW_ARTISAN]: tea(BREW_ARTISAN, [BREWING], buff('artisan', 0.2)),
        });
        dataManager.characterSkills = ['crafting', 'brewing'].map((s) => ({ skillHrid: `/skills/${s}`, level: 50 }));
        const chest = recipe('chest_2', LUMBER, '/items/chest_1', '/items/chest_2');
        chest.inputItems[0].count = 1;
        const base = recipe('chest_1', LUMBER, null, '/items/chest_1');
        base.inputItems[0].count = 100;
        put(base, chest);
        listAt({ [LUMBER]: 100, '/items/chest_1': 50_000, '/items/chest_2': 15_000, ...teaPrices });
    });

    test.each([
        ['nothing', []],
        ['Artisan', [ARTISAN]],
        ['Efficiency', [EFFICIENCY]],
    ])('with %s worn, the scores and the recommendation are the same', async (_name, worn) => {
        drinkOn({ [CRAFTING]: worn });
        expect(score('chest_2', [])).toBeCloseTo(1_153_260, 0);
        expect(score('chest_2', [ARTISAN])).toBeCloseTo(1_424_022, 0);
        expect(score('chest_2', [EFFICIENCY])).toBeCloseTo(1_230_540, 0);
        const only = new Set(['/actions/crafting/chest_2']);
        // The equipment ranking counts no drinks at all
        expect(scoreEquipmentSetup('crafting', 'gold', new Map(), 50, only)).toBeCloseTo(1_153_260, 0);
        const { evaluatedAll } = findOptimalTeas('crafting', 'gold', null, null, null, null, new Map(), only, 50, {
            collectAll: true,
        });
        expect(evaluatedAll.map(({ teas }) => teas.join())).toEqual(expect.arrayContaining([ARTISAN, EFFICIENCY]));
        for (const { teas, score: found } of evaluatedAll) {
            expect(found).toBeCloseTo(score('chest_2', teas), 3);
        }

        // What the tile says once each set is really worn
        for (const teas of [[], [ARTISAN], [EFFICIENCY], [ARTISAN, EFFICIENCY]]) {
            const found = score('chest_2', teas);
            drinkOn({ [CRAFTING]: teas });
            expect(found).toBeCloseTo(await tile('chest_2'), 3);
            drinkOn({ [CRAFTING]: worn });
        }
    });

    test('the tile itself, given a setup that is not worn, crafts the chain with it', async () => {
        for (const teas of [[], [ARTISAN]]) {
            drinkOn({ [CRAFTING]: teas });
            const really = await tile('chest_2');
            drinkOn({ [CRAFTING]: teas.length ? [] : [ARTISAN] });
            const drinks = teas.map((itemHrid) => ({ itemHrid }));
            expect(await tile('chest_2', { actionContext: { equipment: new Map(), drinks } })).toBeCloseTo(really, 6);
        }
    });

    test('the scored Artisan decides whether the upgrade item is crafted at all', async () => {
        listAt({ [LUMBER]: 100, '/items/chest_1': 9_500, '/items/chest_2': 15_000, ...teaPrices });
        for (const worn of [[], [ARTISAN]]) {
            for (const teas of [[], [ARTISAN]]) {
                drinkOn({ [CRAFTING]: worn });
                const found = score('chest_2', teas);
                drinkOn({ [CRAFTING]: teas });
                expect(found).toBeCloseTo(await tile('chest_2'), 3);
            }
        }
    });

    test('a material nothing lists is made with the scored Artisan too', async () => {
        put(recipe('plank', LUMBER, null, '/items/plank'), recipe('stool', '/items/plank', null, '/items/stool'));
        listAt({ [LUMBER]: 100, '/items/stool': 15_000, ...teaPrices });
        drinkOn({});
        const found = score('stool', [ARTISAN]);
        drinkOn({ [CRAFTING]: [ARTISAN] });
        expect(found).toBeCloseTo(await tile('stool'), 3);
        const bare = score('stool', []);
        expect(await tile('stool', { actionContext: { equipment: new Map(), drinks: [] } })).toBeCloseTo(bare, 3);
        drinkOn({});
        expect(bare).toBeCloseTo(await tile('stool'), 3);
    });

    test('a craft of another skill keeps the drinks set up for that skill', async () => {
        const brewed = { ...recipe('ink', LUMBER, null, '/items/ink'), type: BREWING };
        brewed.levelRequirement = { skillHrid: '/skills/brewing', level: 1 };
        put(brewed, recipe('scroll', LUMBER, '/items/ink', '/items/scroll'));
        listAt({ [LUMBER]: 100, '/items/ink': 5_000, '/items/scroll': 9_000, ...teaPrices });
        const seen = new Set();
        for (const brewing of [[], [BREW_ARTISAN, GOURMET]]) {
            for (const teas of [[], [ARTISAN]]) {
                drinkOn({ [BREWING]: brewing, [CRAFTING]: teas.length ? [] : [ARTISAN] });
                const found = score('scroll', teas);
                drinkOn({ [BREWING]: brewing, [CRAFTING]: teas });
                expect(found).toBeCloseTo(await tile('scroll'), 3);
                seen.add(Math.round(found));
            }
        }
        expect(seen.size).toBe(4);
    });

    test('random chains: the score is what the tile makes once that set is worn', async () => {
        let seed = 11;
        const random = (n) => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return Math.floor((seed / 0x80000000) * n);
        };
        const sets = {
            crafting: [[], [ARTISAN], [EFFICIENCY], [ARTISAN, EFFICIENCY]],
            brewing: [[], [GOURMET], [BREW_ARTISAN], [ARTISAN, GOURMET], [BREW_ARTISAN, EFFICIENCY, GOURMET]],
        };
        const anySet = (skill) => sets[skill][random(sets[skill].length)];
        let crafted = 0;
        for (let round = 0; round < 150; round++) {
            const prices = { [LUMBER]: 50 + random(200), [FINE]: 50 + random(500), ...teaPrices };
            const depth = 2 + random(3);
            const steps = Array.from({ length: depth }, (_, level) => {
                const skill = random(3) ? 'crafting' : 'brewing';
                const step = recipe(
                    `r_${level}`,
                    random(2) ? LUMBER : FINE,
                    level ? `/items/r_${level - 1}` : null,
                    `/items/r_${level}`
                );
                step.type = `/action_types/${skill}`;
                step.levelRequirement = { skillHrid: `/skills/${skill}`, level: 1 + random(45) };
                step.inputItems[0].count = 1 + random(100);
                step.outputItems[0].count = 1 + random(3);
                // One in three is not listed; the last one always is
                if (level === depth - 1 || random(3)) prices[`/items/r_${level}`] = 1_000 + random(20_000);
                return step;
            });
            prices[`/items/r_${depth - 1}`] = 2_000_000;
            put(...steps);
            listAt(prices);

            const last = steps[depth - 1];
            const skill = last.type.split('/').pop();
            const other = skill === 'crafting' ? 'brewing' : 'crafting';
            const elsewhere = anySet(other);
            const worn = anySet(skill);
            const teas = anySet(skill);
            const drinks = teas.map((itemHrid) => ({ itemHrid }));
            const scored = () => calculateSkillPerformance(skill, new Map(), teas, 50, new Set([last.hrid]));

            drinkOn({ [last.type]: worn, [`/action_types/${other}`]: elsewhere });
            const { goldPerHour } = scored();
            const asGiven = await calculateProductionProfit(last.hrid, {
                actionContext: { equipment: new Map(), drinks },
            });
            drinkOn({ [last.type]: teas, [`/action_types/${other}`]: elsewhere });
            const really = await calculateProductionProfit(last.hrid);

            const tolerance = really.profitPerHour * 1e-9;
            expect(Math.abs(goldPerHour - really.profitPerHour)).toBeLessThan(tolerance);
            expect(Math.abs(asGiven.profitPerHour - really.profitPerHour)).toBeLessThan(tolerance);
            if (really.upgradeChainCrafted) crafted++;
        }
        expect(crafted).toBeGreaterThan(50);
    });
});
