/** @vitest-environment happy-dom */
/**
 * The materials table's upgrade item rows, drawn from the real profit calculator's own result: the label and price
 * are the choice the profit under the table was worked out with. Only the game's data, the market and storage are
 * stood in for.
 */
import { describe, test, expect, vi, beforeEach, afterAll } from 'vitest';

const state = vi.hoisted(() => ({ settings: {}, custom: {}, customVersion: 0 }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback) => fallback,
        set: async () => true,
        getJSON: async (_key, _store, fallback) => fallback,
        setJSON: async () => true,
        onBeforeTeardown: () => {},
    },
}));
vi.mock('../settings/custom-price-overrides.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCustomPrice: (hrid, _level, side) => state.custom[hrid]?.[side] ?? null,
    getCustomPriceVersion: () => state.customVersion,
}));

const { default: config } = await import('../../core/config.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { default: marketAPI } = await import('../../api/marketplace.js');
const { default: profitCalculator } = await import('./profit-calculator.js');
const { default: tooltipPrices } = await import('./tooltip-prices.js');

const getSetting = config.getSetting.bind(config);
const getSettingValue = config.getSettingValue.bind(config);
vi.spyOn(config, 'getSetting').mockImplementation((key) =>
    key in state.settings ? state.settings[key] : getSetting(key)
);
vi.spyOn(config, 'getSettingValue').mockImplementation((key, fallback) =>
    key in state.settings ? state.settings[key] : getSettingValue(key, fallback)
);
afterAll(() => vi.restoreAllMocks());

const item = (name, extra = {}) => [
    `/items/${name.toLowerCase().replaceAll(' ', '_')}`,
    { hrid: `/items/${name.toLowerCase().replaceAll(' ', '_')}`, name, sellPrice: 1, ...extra },
];
const craft = (skill, name, inputs, upgradeItemHrid = '') => [
    `/actions/${skill}/${name}`,
    {
        hrid: `/actions/${skill}/${name}`,
        name,
        type: `/action_types/${skill}`,
        function: '/action_functions/production',
        baseTimeCost: 10e9,
        levelRequirement: { skillHrid: `/skills/${skill}`, level: 1 },
        upgradeItemHrid,
        inputItems: Object.entries(inputs).map(([input, count]) => ({ itemHrid: `/items/${input}`, count })),
        outputItems: [{ itemHrid: `/items/${name}`, count: 1 }],
        essenceDropTable: null,
        rareDropTable: null,
    },
];
const init = {
    itemDetailMap: Object.fromEntries([
        item('Coin'),
        item('Bar'),
        item('Leaf'),
        item('Relic'),
        item('Bow One'),
        item('Bow Two'),
        item('Bow Three'),
        item('Relic Bow'),
        item('Scrap'),
        item('Odd Bow'),
        item('Odd Bow Two'),
        item('Stave'),
        item('Stave Two'),
        item('Stave Three'),
        item('Tea'),
        item('Super Tea'),
        item('Gourmet Tea', {
            categoryHrid: '/item_categories/drink',
            consumableDetail: {
                usableInActionTypeMap: { '/action_types/brewing': true },
                buffs: [
                    {
                        typeHrid: '/buff_types/gourmet',
                        ratioBoost: 0,
                        ratioBoostLevelBonus: 0,
                        flatBoost: 0.25,
                        flatBoostLevelBonus: 0,
                    },
                ],
            },
        }),
    ]),
    actionDetailMap: Object.fromEntries([
        craft('crafting', 'bow_one', { bar: 10 }),
        craft('crafting', 'bow_two', { bar: 20 }, '/items/bow_one'),
        craft('crafting', 'bow_three', { bar: 30 }, '/items/bow_two'),
        // Nothing makes its upgrade item
        craft('crafting', 'relic_bow', { bar: 30 }, '/items/relic'),
        craft('crafting', 'odd_bow', { bar: 10, scrap: 1 }),
        craft('crafting', 'odd_bow_two', { bar: 10 }, '/items/odd_bow'),
        // Nearly all of its cost is in the first level
        craft('crafting', 'stave', { bar: 50 }),
        craft('crafting', 'stave_two', { bar: 1 }, '/items/stave'),
        craft('crafting', 'stave_three', { bar: 1 }, '/items/stave_two'),
        craft('brewing', 'tea', { leaf: 10 }),
        craft('brewing', 'super_tea', { leaf: 20 }, '/items/tea'),
    ]),
    shopItemDetailMap: {},
    communityBuffTypeDetailMap: {},
    houseRoomDetailMap: {},
    openableLootDropMap: {},
    enhancementLevelTotalBonusMultiplierTable: [0],
};

const setPrices = (prices) => {
    marketAPI.marketData = Object.fromEntries(
        Object.entries({ bar: [10, 8], leaf: [10, 8], ...prices }).map(([name, [a, b]]) => [
            `/items/${name}`,
            { 0: { a, b } },
        ])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
};
const drink = (type, itemHrid) => {
    dataManager.actionTypeDrinkSlotsMap = new Map([
        [`/action_types/${type}`, itemHrid ? [{ itemHrid, isActive: true, duration: 1e11 }] : []],
    ]);
    dataManager.buffStateVersion++;
};

/**
 * Draw the table the tooltip draws for an item
 * @returns {Promise<{rows: Array<string[]>, total: string[], line: Object}>} The upgrade item's rows and the Total
 *   as [material, count, ask, bid], and the calculator's own line for the upgrade item
 */
async function draw(name) {
    const profitData = await profitCalculator.calculateProfit(`/items/${name}`);
    const host = document.createElement('div');
    host.innerHTML = tooltipPrices.buildDetailedProfitDisplay(profitData, true);
    const rows = [...host.querySelectorAll('tr')].map((tr) => [...tr.children].map((cell) => cell.textContent));
    return {
        rows: rows.filter(([label]) => /^(Craft|Buy) /.test(label)),
        total: rows.find(([label]) => label === 'Total'),
        line: profitData.materialCosts.find((material) => material.isUpgradeItem),
    };
}

beforeEach(() => {
    state.settings = {
        profitCalc_pricingMode: 'hybrid',
        profitCalc_craftUpgradeItems: true,
        itemTooltip_detailedProfitFlat: false,
        itemTooltip_craftCostSubMaterials: false,
        profitCalc_patientTickBuy: false,
    };
    state.custom = {};
    state.customVersion++;
    init.shopItemDetailMap = {};
    dataManager.initClientData = init;
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterSkills = ['crafting', 'brewing'].map((s) => ({ skillHrid: `/skills/${s}`, level: 1 }));
    dataManager.characterItems = [
        { itemHrid: '/items/gourmet_tea', count: 9, itemLocationHrid: '/item_locations/inventory' },
    ];
    drink('crafting', null);
    setPrices({});
});

describe('the materials table draws the upgrade choice the profit is worked out with', () => {
    test('crafted down the chain, each level its own materials', async () => {
        setPrices({ bow_one: [500, 450], bow_two: [900, 850], bow_three: [990, 980] });

        const { rows, total, line } = await draw('bow_three');

        expect(rows).toEqual([
            ['Craft Bow Two', '1.0', '200', '160'],
            ['Craft Bow One', '1.0', '100', '80'],
        ]);
        expect(total).toEqual(['Total', '32.0', '600', '480']);
        expect(line).toMatchObject({ isCrafted: true, askPrice: 300 });
    });

    test('crafted on the side the profit buys on, though the ask side alone would buy', async () => {
        state.settings.profitCalc_pricingMode = 'optimistic';
        setPrices({ bow_one: [90, 85], bow_two: [280, 260], bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        // Bid: the bars of both bows are 240 against 260 to buy the second one. Ask is the same crafts at ask
        expect(line).toMatchObject({ isCrafted: true, askPrice: 240 });
        expect(rows.map(([label]) => label)).toEqual(['Craft Bow Two', 'Craft Bow One']);
        expect(rows.map((row) => row.slice(2))).toEqual([
            ['200', '160'],
            ['100', '80'],
        ]);
    });

    describe('a side on which another route is cheaper', () => {
        const figures = ({ rows, total }) => [...rows, total].flatMap((row) => row.slice(2));

        test('still shows what the crafted route costs there, never a negative or mixed figure', async () => {
            state.settings.profitCalc_pricingMode = 'optimistic';
            // On the ask side both bows are far cheaper to buy than to craft; on the bid side nobody offers that
            setPrices({ bow_one: [5, 90], bow_two: [6, 260], bow_three: [990, 980] });

            const drawn = await draw('bow_three');

            expect(drawn.line).toMatchObject({ isCrafted: true, askPrice: 240 });
            expect(drawn.rows).toEqual([
                ['Craft Bow Two', '1.0', '200', '160'],
                ['Craft Bow One', '1.0', '100', '80'],
            ]);
            expect(drawn.total.slice(2)).toEqual(['600', '480']);
            expect(figures(drawn).every((text) => !text.includes('-'))).toBe(true);
        });

        test('a level bought on the profit side shows its price on the other, not its craft cost', async () => {
            setPrices({ bow_one: [70, 600], bow_two: [900, 850], bow_three: [990, 980] });
            expect((await draw('bow_three')).rows).toEqual([
                ['Craft Bow Two', '1.0', '200', '160'],
                ['Buy Bow One', '1.0', '70', '600'],
            ]);

            setPrices({ bow_two: [250, 900], bow_three: [990, 980] });
            expect((await draw('bow_three')).rows).toEqual([['Buy Bow Two', '1.0', '250', '900']]);
        });

        test('a cheap listing of a dear first level does not turn the next craft negative', async () => {
            state.settings.profitCalc_pricingMode = 'optimistic';
            setPrices({ stave: [5, 900], stave_two: [900, 850], stave_three: [990, 980] });

            const drawn = await draw('stave_three');

            expect(drawn.rows).toEqual([
                ['Craft Stave Two', '1.0', '10', '8'],
                ['Craft Stave', '1.0', '500', '400'],
            ]);
            expect(drawn.total.slice(2)).toEqual(['520', '416']);
        });
    });

    test('bought on the side the profit buys on, though the ask side alone would craft', async () => {
        state.settings.profitCalc_pricingMode = 'optimistic';
        setPrices({ bow_two: [900, 200], bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        expect(line).toMatchObject({ isCrafted: false, askPrice: 200 });
        expect(rows).toEqual([['Buy Bow Two', '1.0', '900', '200']]);
    });

    test('a chain bought part way down stops there', async () => {
        setPrices({ bow_one: [70, 60], bow_two: [900, 850], bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        expect(line.askPrice).toBe(270);
        expect(rows).toEqual([
            ['Craft Bow Two', '1.0', '200', '160'],
            ['Buy Bow One', '1.0', '70', '60'],
        ]);
    });

    test('an upgrade item nothing sells says Craft at the craft cost', async () => {
        setPrices({ bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        expect(line).toMatchObject({ isCrafted: true, askPrice: 300 });
        expect(rows.map(([label, , ask]) => [label, ask])).toEqual([
            ['Craft Bow Two', '200'],
            ['Craft Bow One', '100'],
        ]);
    });

    test('Gourmet copies save their share of each craft, so the rows add up to what the profit charged', async () => {
        state.settings.profitCalc_pricingMode = 'conservative';
        drink('brewing', '/items/gourmet_tea');
        setPrices({ tea: [500, 400], super_tea: [990, 980], gourmet_tea: [10, 9] });

        const { rows, total, line } = await draw('super_tea');

        expect(line.askPrice).toBeCloseTo(100 / 1.25, 6);
        expect(rows).toEqual([['Craft Tea', '1.0', '80', '64']]);
        expect(total.slice(2)).toEqual(['280', '224']);
    });

    test('a custom price decides it both ways', async () => {
        setPrices({ bow_two: [900, 850], bow_three: [990, 980] });
        state.custom = { '/items/bow_two': { buy: 123 } };
        state.customVersion++;

        const cheap = await draw('bow_three');
        expect(cheap.line).toMatchObject({ isCrafted: false, askPrice: 123, customPrice: true });
        expect(cheap.rows).toEqual([['Buy Bow Two', '1.0', '123', '123']]);

        state.custom = { '/items/bow_two': { buy: 7777 } };
        state.customVersion++;
        const dear = await draw('bow_three');
        expect(dear.line).toMatchObject({ isCrafted: true, askPrice: 300 });
        expect(dear.rows[0]).toEqual(['Craft Bow Two', '1.0', '200', '160']);
    });

    test('a shop that undercuts crafting is a Buy at the shop price', async () => {
        init.shopItemDetailMap = {
            '/shop_items/bow_two': {
                hrid: '/shop_items/bow_two',
                itemHrid: '/items/bow_two',
                costs: [{ itemHrid: '/items/coin', count: 50 }],
                outputCount: 1,
            },
        };
        setPrices({ bow_two: [900, 850], bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        expect(line).toMatchObject({ isCrafted: false, askPrice: 50 });
        expect(rows).toEqual([['Buy Bow Two', '1.0', '50', '50']]);
    });

    test.each([
        ['the craft setting off', { profitCalc_craftUpgradeItems: false }],
        ['the direct recipe only', { itemTooltip_detailedProfitFlat: true }],
    ])('with %s it is a Buy at market', async (_name, settings) => {
        Object.assign(state.settings, settings);
        setPrices({ bow_two: [900, 850], bow_three: [990, 980] });

        const { rows, line } = await draw('bow_three');

        expect(line).toMatchObject({ isCrafted: false, askPrice: 900 });
        expect(rows).toEqual([['Buy Bow Two', '1.0', '900', '850']]);
    });

    test('an upgrade item with no recipe is a Buy, and unpriced reads "-"', async () => {
        setPrices({ relic: [400, 350], relic_bow: [990, 980] });
        expect((await draw('relic_bow')).rows).toEqual([['Buy Relic', '1.0', '400', '350']]);

        setPrices({ relic_bow: [990, 980] });
        const { rows, total } = await draw('relic_bow');
        expect(rows).toEqual([['Buy Relic', '1.0', '-', '-']]);
        expect(total[2]).toMatch(/^≥ /);
    });

    test('a craft with an input nothing prices is marked as a floor', async () => {
        setPrices({ odd_bow: [900, 850], odd_bow_two: [990, 980] });

        const { rows, total, line } = await draw('odd_bow_two');

        expect(line).toMatchObject({ isCrafted: true, askPrice: 100, missingPrice: true });
        expect(rows).toEqual([['Craft Odd Bow', '1.0', '≥ 100', '≥ 80']]);
        expect(total.slice(2)).toEqual(['≥ 200', '≥ 160']);
    });
});
