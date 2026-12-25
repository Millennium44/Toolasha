/**
 * A container drop with no price is valued by its contents (the expected-value calculator), and a content priced
 * only from the game's value map (an `estimated` price) is a guess, as a drop's own estimated price is (#1304).
 * Such a container is valued on its real-priced contents alone and flagged a floor, so `calculateSimRevenue` names
 * it in `unpricedDrops`. Uses the real calculator over a real `openableLootDropMap` row shape.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initData: null,
    // hrid -> { price, estimated }; a missing key is unpriced
    prices: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => ({ name: hrid.split('/').pop(), isTradable: true }),
        getInitClientData: () => mocks.initData,
        on: () => {},
        off: () => {},
        emit: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => null,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({}),
    expectedValueCalculator: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => {}, off: () => {} },
}));
vi.mock('../../utils/ev-worker-manager.js', () => ({ calculateEVBatch: vi.fn(), terminateEVWorkerPool: vi.fn() }));
vi.mock('../../utils/market-data.js', () => {
    const priceInfo = (hrid) => {
        const entry = mocks.prices[hrid];
        if (!entry) return { price: null, source: null, estimated: false };
        return { price: entry.price, source: entry.estimated ? 'value' : 'book', estimated: Boolean(entry.estimated) };
    };
    return {
        onProfitPriceInputsChange: () => {},
        getItemPriceInfo: priceInfo,
        getItemPrice: (hrid, options) => priceInfo(hrid, options).price,
        getItemPrices: () => ({}),
    };
});
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));

const { default: realEvc } = await import('../market/expected-value-calculator.js');
const { gapMark, unpricedFields } = await import('../../utils/all-zones-snapshot.js');
const { describeChestValue } = await import('../../utils/chest-value-minimum.js');
const { dropUnitValue, calculateSimRevenue } = await import('./combat-sim-adapter.js');

const CHEST = '/items/small_treasure_chest';
const BLUEBERRY = '/items/blueberry';
const GEM = '/items/test_gem';
const NESTED = '/items/test_nested_chest';

// openableLootDropMap rows, as the game sends them
const chestRows = [
    { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
    { itemHrid: GEM, dropRate: 0.5, minCount: 2, maxCount: 2 },
    { itemHrid: BLUEBERRY, dropRate: 1, minCount: 10, maxCount: 10 },
];

beforeEach(() => {
    mocks.prices = { [GEM]: { price: 1000 } };
    mocks.initData = {
        openableLootDropMap: {
            [CHEST]: chestRows,
            [NESTED]: [
                { itemHrid: CHEST, dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: GEM, dropRate: 1, minCount: 1, maxCount: 1 },
            ],
        },
    };
    realEvc.containerCache.clear();
    realEvc.containerMissingCounts.clear();
    realEvc.containerEstimatedCounts.clear();
});

describe('a container with an estimated content', () => {
    test('is valued on its real contents alone and flagged a floor', () => {
        // Blueberry has no order on the sell side: the value map says 672.5M
        mocks.prices[BLUEBERRY] = { price: 672_500_000, estimated: true };
        const { priced, unitValue, floor } = dropUnitValue(CHEST);
        expect(floor).toBe(true);
        expect(priced).toBe(false);
        // 100 coins + 0.5 * 2 gems, taxed; the guessed blueberries add nothing
        expect(unitValue).toBeGreaterThan(0);
        expect(unitValue).toBeLessThan(2000);
    });

    test('a nested container holding one is a floor too', () => {
        mocks.prices[BLUEBERRY] = { price: 672_500_000, estimated: true };
        const { floor, unitValue } = dropUnitValue(NESTED);
        expect(floor).toBe(true);
        expect(unitValue).toBeLessThan(5000);
    });

    test('the firm pass leaves the shared cache alone', () => {
        mocks.prices[BLUEBERRY] = { price: 672_500_000, estimated: true };
        dropUnitValue(CHEST);
        // The cache holds the full figure other readers show (with the estimate, marked "~" there)
        expect(realEvc.getCachedValue(CHEST)).toBeGreaterThan(1e9);
    });

    test('at an explicit tax rate it is a floor too', () => {
        mocks.prices[BLUEBERRY] = { price: 672_500_000, estimated: true };
        const { floor, unitValue } = dropUnitValue(CHEST, 0);
        expect(floor).toBe(true);
        expect(unitValue).toBeCloseTo(100 + 0.5 * 2 * 1000, 6);
    });

    test('calculateSimRevenue books only the firm value and names the chest', () => {
        mocks.prices[BLUEBERRY] = { price: 672_500_000, estimated: true };
        // A dungeon whose completion always drops one chest (the shape the revenue-tax suite uses)
        const simResult = {
            deaths: {},
            dropRateMultiplier: { player1: 1 },
            rareFindMultiplier: { player1: 1 },
            combatDropQuantity: { player1: 0 },
            debuffOnLevelGap: { player1: 0 },
            numberOfPlayers: 1,
            difficultyTier: 0,
            isDungeon: true,
            dungeonsCompleted: 10,
            zoneName: '/actions/combat/chimerical_den',
            consumablesUsed: { player1: {} },
        };
        const gameData = {
            combatMonsterDetailMap: {},
            actionDetailMap: {
                '/actions/combat/chimerical_den': {
                    combatZoneInfo: {
                        dungeonInfo: { rewardDropTable: [{ itemHrid: CHEST, dropRate: 1, minCount: 1, maxCount: 1 }] },
                    },
                },
            },
        };
        const revenue = calculateSimRevenue(simResult, gameData, 'player1', 1, { priceCache: new Map() });
        expect(revenue.unpricedDrops).toContain(CHEST);
        // 10 chests at the firm value, not at the 6.7B a guessed blueberry stack would add
        expect(revenue.revenuePerHour).toBeGreaterThan(0);
        expect(revenue.revenuePerHour).toBeLessThan(1_000_000);
        expect(revenue.dropEntries.map((entry) => entry.itemHrid)).toContain(CHEST);
    });
});

describe('a container with a content nothing prices', () => {
    /** Three completions of a dungeon that always drops one of `itemHrid` */
    const revenueOf = (itemHrid) =>
        calculateSimRevenue(
            {
                deaths: {},
                dropRateMultiplier: { player1: 1 },
                rareFindMultiplier: { player1: 1 },
                combatDropQuantity: { player1: 0 },
                debuffOnLevelGap: { player1: 0 },
                numberOfPlayers: 1,
                difficultyTier: 0,
                isDungeon: true,
                dungeonsCompleted: 3,
                zoneName: '/actions/combat/chimerical_den',
                consumablesUsed: { player1: {} },
            },
            {
                combatMonsterDetailMap: {},
                actionDetailMap: {
                    '/actions/combat/chimerical_den': {
                        combatZoneInfo: {
                            dungeonInfo: { rewardDropTable: [{ itemHrid, dropRate: 1, minCount: 1, maxCount: 1 }] },
                        },
                    },
                },
            },
            'player1',
            1
        );

    test('keeps its value but is a floor, and the dungeon revenue names it', () => {
        // Blueberry has no order and no value-map price either
        const { unitValue, partial } = dropUnitValue(CHEST, 0);
        expect(unitValue).toBeCloseTo(100 + 0.5 * 2 * 1000, 6);
        expect(partial).toBe(true);
        const revenue = revenueOf(CHEST);
        expect(revenue.partialDrops).toEqual([CHEST]);
        // Never among the drops the optimizers refuse to rank profit on
        expect(revenue.unpricedDrops).toEqual([]);
        // The figure saved for the other panels is marked a floor
        expect(gapMark(unpricedFields(revenue))).toBe('≥ ');
        expect(revenueOf(CHEST).dropEntries.map((entry) => entry.itemHrid)).toContain(CHEST);
    });

    test('one inside a nested chest counts too', () => {
        expect(dropUnitValue(NESTED).partial).toBe(true);
    });

    test('nothing is named when every content has a price', () => {
        mocks.prices[BLUEBERRY] = { price: 100 };
        expect(revenueOf(CHEST).partialDrops).toEqual([]);
        expect(gapMark(unpricedFields(revenueOf(CHEST)))).toBe('');
    });

    test('a chest whose missing content comes with a guessed one is named once, as unpriced', () => {
        mocks.prices = { [BLUEBERRY]: { price: 672_500_000, estimated: true } };
        const revenue = revenueOf(CHEST);
        expect(revenue.unpricedDrops).toEqual([CHEST]);
        expect(revenue.partialDrops).toEqual([]);
    });
});

describe('a container with only real contents', () => {
    test('is valued in full and is not a floor', () => {
        mocks.prices[BLUEBERRY] = { price: 100 };
        const { floor, unitValue } = dropUnitValue(CHEST, 0);
        expect(floor).toBe(false);
        expect(unitValue).toBeCloseTo(100 + 0.5 * 2 * 1000 + 10 * 100, 6);
    });
});

describe('a dungeon token in a chest', () => {
    const TOKEN = '/items/chimerical_token';
    const TALON = '/items/griffin_talon';
    const LEATHER = '/items/griffin_leather';
    const DEN_CHEST = '/items/chimerical_chest';
    const line = (itemHrid, count) => ({ itemHrid, costs: [{ itemHrid: TOKEN, count }] });
    // What every other panel (net worth, badges, Combat Statistics, ROI, tooltips) shows for the chest
    const shown = (hrid) =>
        describeChestValue(
            {
                ...realEvc.calculateContainerValue(hrid),
                isPartial: realEvc.calculateContainerValue(hrid).missingCount > 0,
            },
            () => realEvc.calculateFirmContainerValue(hrid)
        );

    beforeEach(() => {
        mocks.prices = { [TALON]: { price: 9_000_000 }, [LEATHER]: { price: 1_200_000 } };
        mocks.initData = {
            shopItemDetailMap: { talon: line(TALON, 3000), leather: line(LEATHER, 600) },
            openableLootDropMap: {
                [DEN_CHEST]: [
                    { itemHrid: TOKEN, dropRate: 1, minCount: 250, maxCount: 550 },
                    { itemHrid: TALON, dropRate: 0.05, minCount: 1, maxCount: 1 },
                ],
                [NESTED]: [{ itemHrid: DEN_CHEST, dropRate: 1, minCount: 2, maxCount: 2 }],
            },
        };
    });

    test('is worth its best really priced shop line when a better one is only a guess', () => {
        mocks.prices[TALON].estimated = true;
        // 400 tokens at 1.2M / 600, one sale tax; the guessed talon drop itself still adds nothing
        const tokens = 400 * 2000 * 0.96;
        expect(realEvc.resolveSellSideValue(TOKEN).value).toBeCloseTo(2000 * 0.96, 6);
        expect(dropUnitValue(DEN_CHEST).unitValue).toBeCloseTo(tokens, 6);
        expect(dropUnitValue(DEN_CHEST, 0).unitValue).toBeCloseTo(400 * 2000, 6);
        expect(dropUnitValue(NESTED).unitValue).toBeCloseTo(2 * tokens, 6);
        // The talon is left out, so the figure stays a minimum
        expect(dropUnitValue(DEN_CHEST).floor).toBe(true);
        expect(shown(DEN_CHEST)).toEqual({ value: expect.closeTo(tokens, 6), minimum: true });
        // Only the talon is a guess: the "marked ~ not counted" notes count it alone
        expect(realEvc.calculateContainerValue(DEN_CHEST).estimatedCount).toBe(1);
    });

    test('loses the mark when nothing else in the chest is left out', () => {
        mocks.prices[TALON].estimated = true;
        mocks.initData.openableLootDropMap[DEN_CHEST].pop();
        const { floor, partial, unitValue } = dropUnitValue(DEN_CHEST);
        expect({ floor, partial }).toEqual({ floor: false, partial: false });
        expect(unitValue).toBeCloseTo(400 * 2000 * 0.96, 6);
        expect(shown(DEN_CHEST).minimum).toBe(false);
    });

    test('with no really priced line it still counts as 0, marked', () => {
        mocks.prices[TALON].estimated = true;
        mocks.prices[LEATHER].estimated = true;
        expect(dropUnitValue(DEN_CHEST)).toMatchObject({ unitValue: 0, floor: true });
        expect(shown(DEN_CHEST)).toEqual({ value: 0, minimum: true });
    });
});
