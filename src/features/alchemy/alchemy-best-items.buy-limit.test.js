/**
 * @vitest-environment happy-dom
 *
 * Best Items' buying limit on the real calculators and the real volume cap: only the market history is made up.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';
import marketAPI from '../../api/marketplace.js';
import dataManager from '../../core/data-manager.js';
import { resetLiquidityCache } from '../planner/market-liquidity.js';
import alchemyProfitCalculator from '../market/alchemy-profit-calculator.js';

/** Units traded a day, by `hrid:level`; an item not listed has no history */
const traded = vi.hoisted(() => ({}));

vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketHistoryAPI: () => ({
        enabled: true,
        currentSource: () => ({ key: 'test', hasVolume: true }),
        fetchHistory: async (itemHrid, level) => {
            const perDay = traded[`${itemHrid}:${level}`];
            if (perDay === undefined) return null;
            const now = Math.floor(Date.now() / 1000);
            return Array.from({ length: 30 }, (_, day) => ({ time: now - day * 86_400, a: 1, b: 1, v: perDay }));
        },
    }),
    alchemyProfitCalculator: () => alchemyProfitCalculator,
}));

const { default: bestItems } = await import('./alchemy-best-items.js');
const { watchedStockMoved } = await import('../../utils/alchemy-buys.js');

const GEM = '/items/gem';
const CATALYST = '/items/catalyst_of_decomposition';
const item = (name, extra = {}) => ({
    hrid: `/items/${name}`,
    name,
    itemLevel: 1,
    isTradable: true,
    sellPrice: 1,
    ...extra,
});

beforeEach(() => {
    for (const key of Object.keys(traded)) delete traded[key];
    resetLiquidityCache();
    const items = [
        item('gem', { alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: '/items/dust', count: 4 }] } }),
        item('dust'),
        item('enhancing_essence'),
        item('catalyst_of_decomposition'),
    ];
    dataManager.initClientData = {
        itemDetailMap: Object.fromEntries(items.map((entry) => [entry.hrid, entry])),
        actionDetailMap: {
            '/actions/alchemy/decompose': {
                hrid: '/actions/alchemy/decompose',
                type: '/action_types/alchemy',
                baseTimeCost: 20e9,
                levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
                experienceGain: { skillHrid: '', value: 0 },
            },
        },
        houseRoomDetailMap: {},
        communityBuffTypeDetailMap: {},
        shopItemDetailMap: {},
        enhancementLevelTotalBonusMultiplierTable: Array.from({ length: 21 }, (_, level) => level),
    };
    dataManager.characterSkills = [{ skillHrid: '/skills/alchemy', level: 70 }];
    dataManager.characterEquipment = new Map();
    dataManager.characterHouseRooms = new Map();
    dataManager.characterItems = [];
    dataManager.characterActions = [];
    dataManager.actionTypeDrinkSlotsMap = new Map();
    dataManager.characterData = {};
    const at = (price) => ({ a: price, b: price, p: price, v: 10 });
    marketAPI.marketData = {
        [GEM]: { 0: at(1000), 3: at(1000) },
        '/items/dust': { 0: at(900) },
        '/items/enhancing_essence': { 0: at(900) },
        [CATALYST]: { 0: at(1) },
    };
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
    traded['/items/dust:0'] = 1e9;
    traded['/items/enhancing_essence:0'] = 1e9;
});

const rank = () => bestItems.calculateRankings('decompose').find((row) => row.itemHrid === GEM);

describe('the buying limit, end to end', () => {
    test('a catalyst that cannot be bought gives way to none, and the row says so', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 24;
        const raw = rank();
        expect(raw.catalyst).toBe(CATALYST);

        const [row] = await bestItems.withLiquidityCaps([raw]);

        expect(row.catalyst).toBeNull();
        expect(row.catalystInstead).toBe(CATALYST);
        expect(row.profitData.catalystCost.itemHrid).toBeNull();
        expect(row.profitPerHour).toBeLessThan(raw.profitPerHour);
        expect(bestItems.catalystNote(row)).toBe(
            'Assumes no catalyst: not enough catalyst_of_decomposition can be bought.'
        );
        // Stock of the catalyst it left still counts as a change worth ranking again
        dataManager.characterItems = [
            { itemHrid: CATALYST, count: 90_000, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(bestItems.heldSignature([row])).toContain(CATALYST);
    });

    test('a repaint under the same prices solves no catalyst again', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 24;
        const solve = vi.spyOn(alchemyProfitCalculator, 'restrictedToCatalyst');
        const [first] = await bestItems.withLiquidityCaps([rank()]);
        const solved = solve.mock.calls.length;
        const [again] = await bestItems.withLiquidityCaps([rank()]);
        expect(solved).toBeGreaterThan(0);
        expect(solve.mock.calls.length).toBe(solved);
        expect(again.profitPerHour).toBe(first.profitPerHour);
        marketAPI.priceVersion++;
        await bestItems.withLiquidityCaps([rank()]);
        expect(solve.mock.calls.length).toBeGreaterThan(solved);
        solve.mockRestore();
    });

    test('the best-item answer says which held stock it leaned on', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 24;
        const answer = await bestItems.topSellingItems(3, { types: ['decompose'] });
        expect(answer.watch).toContainEqual(expect.objectContaining({ itemHrid: CATALYST, tenths: 0 }));
        expect(watchedStockMoved(answer.watch)).toBe(false);
        dataManager.characterItems = [
            { itemHrid: CATALYST, count: 90_000, itemLocationHrid: '/item_locations/inventory' },
        ];
        expect(watchedStockMoved(answer.watch)).toBe(true);
    });

    test('watches stock for every rate it is used at, not the first row alone', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 24;
        dataManager.characterItems = [
            { itemHrid: CATALYST, count: 3000, itemLocationHrid: '/item_locations/inventory' },
        ];
        const light = { itemHrid: CATALYST, unitsPerHour: 1, held: 3000 };
        const heavy = { itemHrid: CATALYST, unitsPerHour: 1000, held: 3000 };
        const read = vi.spyOn(bestItems, 'stockRead').mockReturnValueOnce([light, heavy]);
        const answer = await bestItems.topSellingItems(3, { types: ['decompose'] });
        read.mockRestore();
        dataManager.characterItems[0].count = 30_000;
        expect(watchedStockMoved(answer.watch)).toBe(true);
    });

    test('a self-use row on another catalyst is still valued as materials', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 24;
        const [entry] = bestItems.valueAsMaterials([rank()], 'decompose');

        const [row] = await bestItems.withLiquidityCaps([entry]);

        expect(row.catalystInstead).toBe(CATALYST);
        expect(row.selfUse).toBeTruthy();
    });

    test('a catalyst that trades enough is kept', async () => {
        traded[`${GEM}:0`] = 1e9;
        traded[`${CATALYST}:0`] = 1e9;
        const [row] = await bestItems.withLiquidityCaps([rank()]);
        expect(row.catalyst).toBe(CATALYST);
        expect(row.catalystInstead).toBeUndefined();
    });

    test('an enhanced input is held to its own volume and the stock held of it', async () => {
        dataManager.characterItems = [
            { itemHrid: GEM, enhancementLevel: 3, count: 48, itemLocationHrid: '/item_locations/inventory' },
        ];
        traded[`${GEM}:0`] = 1e9;
        traded[`${GEM}:3`] = 96; // a quarter of it over a day is 1 an hour; the stack is 2 an hour
        traded[`${CATALYST}:0`] = 24;
        const profitData = alchemyProfitCalculator.calculateDecomposeProfit(GEM, 3);
        const entry = { ...rank(), profitData, profitPerHour: profitData.profitPerHour };

        const [row] = await bestItems.withLiquidityCaps([entry]);

        // The catalyst gave way too, and then it is the input that binds
        expect(row.catalystInstead).toBe(CATALYST);
        expect(row.catalyst).toBeNull();
        expect(row.liquidityLimit.itemHrid).toBe(GEM);
        expect(row.profitData.enhancementLevel).toBe(3);
        expect(row.profitPerHour).toBeCloseTo((row.uncappedProfitPerHour * 3) / row.profitData.actionsPerHour, 6);
    });
});
