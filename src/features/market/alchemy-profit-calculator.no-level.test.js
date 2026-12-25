/**
 * An item with no `itemLevel` (crates, orbs, torches, Labyrinth scrolls) is level 0 to the game: its panel reads
 * `itemLevel || 0` for level efficiency, the essence and crate rates and the coin fee.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ initClientData: null }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.initClientData?.itemDetailMap?.[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: 30 }],
        getEquipment: () => new Map(),
        getInventory: () => [],
        getActionDrinkSlots: () => [],
        getHouseRooms: () => new Map(),
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        characterData: {},
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: () => ({ ask: 1000, bid: 900 }), on: () => () => {}, off: () => {} },
}));
vi.mock('./expected-value-calculator.js', () => ({
    default: { getCachedValue: () => 0, calculateSingleContainer: () => 0, containerMissingCounts: new Map() },
}));

const { default: calculator } = await import('./alchemy-profit-calculator.js');
const { bonusDropsOf } = await import('./alchemy-instead-of-buying.js');

const action = (type) => ({
    hrid: `/actions/alchemy/${type}`,
    type: '/action_types/alchemy',
    baseTimeCost: 20_000_000_000,
    levelRequirement: { skillHrid: '/skills/alchemy', level: 1 },
});
const SCROLL = '/items/seal_of_efficiency';
const CRATE = '/items/basic_tea_crate';

beforeEach(() => {
    game.initClientData = {
        actionDetailMap: Object.fromEntries(
            ['coinify', 'decompose', 'transmute'].map((t) => [`/actions/alchemy/${t}`, action(t)])
        ),
        itemDetailMap: {
            [CRATE]: {
                name: 'Basic Tea Crate',
                sellPrice: 2500,
                alchemyDetail: { bulkMultiplier: 1, isCoinifiable: true },
            },
            [SCROLL]: {
                name: 'Scroll',
                sellPrice: 0,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    decomposeItems: [{ itemHrid: CRATE, count: 1 }],
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [{ itemHrid: CRATE, dropRate: 1, minCount: 1, maxCount: 1 }],
                },
            },
            '/items/alchemy_essence': { name: 'Alchemy Essence' },
            '/items/small_artisans_crate': { name: "Small Artisan's Crate", isOpenable: true },
        },
    };
});

describe('an item with no level', () => {
    // 180 attempts an hour before efficiency; alchemy 30 over level 0 is +30%
    const RATE = 180 * 1.3;

    test('earns the whole alchemy level as efficiency and the level 0 bonus drops, in every action', () => {
        const results = [
            calculator.calculateCoinifyProfit(CRATE, 0, false, null, null, 'none'),
            calculator.calculateDecomposeProfit(SCROLL, 0, false, null, null, 'none'),
            calculator.calculateTransmuteProfit(SCROLL, false, null, 'none'),
        ];
        for (const result of results) {
            expect(result.actionsPerHour).toBeCloseTo(RATE, 9);
            expect(result.dropRevenues.find((drop) => drop.isEssence).dropRate).toBeCloseTo(100 / 1800, 12);
            expect(result.dropRevenues.find((drop) => drop.isRare).dropRate).toBeCloseTo(100 / 144000, 12);
        }
        // Coins 12,500 x 0.7 less the crate, and one essence in 18 attempts sold at 1,000 less 4%
        expect(results[0].profitPerHour).toBeCloseTo((8750 - 1000 + 960 / 18) * RATE, 6);
    });

    test('has the same speed in the metrics and the session timing', () => {
        expect(calculator.calculateAlchemyMetrics('coinify', CRATE, false, null, 'none').actionsPerHour).toBeCloseTo(
            RATE,
            9
        );
        expect(calculator.getAlchemyActionTiming('/actions/alchemy/coinify', CRATE).efficiency).toBeCloseTo(0.3, 12);
        // No item known: the action's own requirement
        expect(calculator.getAlchemyActionTiming('/actions/alchemy/coinify').efficiency).toBeCloseTo(0.29, 12);
    });

    test('is ranked at the same bonus rates by "instead of buying"', () => {
        expect(bonusDropsOf({}).map((drop) => drop.perAction)).toEqual([100 / 1800, 100 / 144000]);
    });
});
