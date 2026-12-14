import { describe, test, expect, vi, beforeEach } from 'vitest';

import marketAPI from '../api/marketplace.js';
import expectedValueCalculator from '../features/market/expected-value-calculator.js';
import { parseEssenceFindBonus, parseRareFindBonus, parseRareFindBreakdown } from './equipment-parser.js';
import { calculateHouseRareFind } from './house-efficiency.js';
import { calculateBonusRevenue } from './bonus-revenue-calculator.js';

const settings = vi.hoisted(() => ({ values: {} }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('./bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../features/market/expected-value-calculator.js');
    return {
        ...original,
        expectedValueCalculator: () => original.expectedValueCalculator() || mockedexpectedValueCalculator.default,
    };
});

vi.mock('../api/marketplace.js', () => ({
    default: {
        getPrice: vi.fn(),
    },
}));

vi.mock('../features/market/expected-value-calculator.js', () => ({
    default: {
        getCachedValue: vi.fn(),
        calculateSingleContainer: vi.fn(),
        calculateGrossContainerValue: vi.fn(),
    },
}));

vi.mock('./equipment-parser.js', () => ({
    parseEquipmentTalismanBuff: () => 0,
    parseEssenceFindBonus: vi.fn(),
    parseRareFindBonus: vi.fn(),
    parseRareFindBreakdown: vi.fn(),
}));

vi.mock('./house-efficiency.js', () => ({
    calculateHouseRareFind: vi.fn(),
}));

// bonus-revenue-calculator.js now prices non-openable drops through market-data.js's real
// getItemPrice/getPricingMode, the same helper the main output price goes through — so the
// module boundary is pushed down to config (the pricingMode setting) and marketAPI (the
// ask/bid quote) instead of market-data.js itself. No official value map is loaded, so
// reconcileBook is a pure ask/bid pass-through and this file doesn't need to wire up the
// value-map machinery, which is not what this module is responsible for.
vi.mock('../core/config.js', () => ({
    default: { getSettingValue: (key) => settings.values[key] },
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: () => null,
}));

describe('calculateBonusRevenue', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        settings.values = { profitCalc_pricingMode: 'conservative' }; // sell side resolves to bid
        parseEssenceFindBonus.mockReturnValue(0);
        parseRareFindBonus.mockReturnValue(0);
        parseRareFindBreakdown.mockReturnValue([]);
        calculateHouseRareFind.mockReturnValue(0);
        marketAPI.getPrice.mockReturnValue({ ask: 60, bid: 50 });
        expectedValueCalculator.getCachedValue.mockReturnValue(200);
        expectedValueCalculator.calculateSingleContainer.mockReturnValue(200);
    });

    test.each([
        ['essenceDropTable', true],
        ['essenceDropTable', false],
        ['rareDropTable', true],
        ['rareDropTable', false],
    ])('marks already-net container revenue from %s (cached: %s)', (table, cached) => {
        expectedValueCalculator.getCachedValue.mockReturnValue(cached ? 200 : null);
        const action = {
            type: '/action_types/milking',
            [table]: [
                { itemHrid: '/items/small_meteorite_cache', minCount: 1, maxCount: 1, dropRate: 0.05 },
                { itemHrid: '/items/milking_essence', minCount: 1, maxCount: 3, dropRate: 0.1 },
            ],
        };
        const items = {
            '/items/small_meteorite_cache': { name: 'Small Meteorite Cache', isOpenable: true },
            '/items/milking_essence': { name: 'Milking Essence', isOpenable: false },
        };
        const result = calculateBonusRevenue(action, 100, new Map(), items);

        expect(result.totalBonusRevenue).toBe(2000);
        expect(result.taxExemptBonusRevenue).toBe(1000);
        expect(result.bonusDrops.map((drop) => drop.taxExempt)).toEqual([true, false]);
    });

    test('calculates bonus drops from base actions per hour', () => {
        const actionDetails = {
            type: '/action_types/gathering',
            essenceDropTable: [{ itemHrid: '/items/essence', minCount: 1, maxCount: 3, dropRate: 0.1 }],
            rareDropTable: [{ itemHrid: '/items/cache', minCount: 1, maxCount: 1, dropRate: 0.05 }],
        };
        const itemDetailMap = {
            '/items/essence': { name: 'Essence', isOpenable: false },
            '/items/cache': { name: 'Cache', isOpenable: true },
        };

        const result = calculateBonusRevenue(actionDetails, 100, new Map(), itemDetailMap);

        // essence: conservative mode prices the sell side at bid (50), matching the
        // pre-fix hardcoded bid — this pins the case where nothing should change.
        expect(result.totalBonusRevenue).toBe(2000);
        expect(result.bonusDrops).toHaveLength(2);

        const essenceDrop = result.bonusDrops.find((drop) => drop.itemHrid === '/items/essence');
        expect(essenceDrop.dropsPerHour).toBe(20);
        expect(essenceDrop.revenuePerHour).toBe(1000);

        const rareDrop = result.bonusDrops.find((drop) => drop.itemHrid === '/items/cache');
        expect(rareDrop.dropsPerHour).toBe(5);
        expect(rareDrop.revenuePerHour).toBe(1000);
    });

    test('a missing price is reported rather than priced at zero silently', () => {
        marketAPI.getPrice.mockReturnValue({ ask: null, bid: null });
        const actionDetails = {
            type: '/action_types/gathering',
            rareDropTable: [{ itemHrid: '/items/unpriced', minCount: 1, maxCount: 1, dropRate: 1 }],
        };
        const itemDetailMap = { '/items/unpriced': { name: 'Unpriced', isOpenable: false } };

        const result = calculateBonusRevenue(actionDetails, 100, new Map(), itemDetailMap);

        expect(result.bonusDrops[0].priceEach).toBe(0);
        expect(result.bonusDrops[0].missingPrice).toBe(true);
        expect(result.hasMissingPrices).toBe(true);
    });

    describe('pricing mode', () => {
        // ask=60, bid=50 (set in beforeEach). A regular (non-openable) drop must be priced
        // on the sell side of whatever profitCalc_pricingMode the user has set, the same way
        // the main output price is — not hardcoded to bid ("instant sell") regardless of mode.
        // Before the fix every one of these resolved to 50 (the hardcoded bid) whatever the
        // mode said; conservative and patientBuy still land on bid, so hybrid and optimistic
        // are the cases that actually change.
        test.each([
            ['conservative', 50],
            ['hybrid', 60],
            ['optimistic', 60],
            ['patientBuy', 50],
        ])('%s mode prices a rare drop at %i', (mode, expectedPrice) => {
            settings.values.profitCalc_pricingMode = mode;
            const actionDetails = {
                type: '/action_types/gathering',
                rareDropTable: [{ itemHrid: '/items/gem', minCount: 1, maxCount: 1, dropRate: 1 }],
            };
            const itemDetailMap = { '/items/gem': { name: 'Gem', isOpenable: false } };

            const result = calculateBonusRevenue(actionDetails, 10, new Map(), itemDetailMap);

            const drop = result.bonusDrops[0];
            expect(drop.priceEach).toBe(expectedPrice);
            expect(drop.revenuePerHour).toBe(10 * expectedPrice);
        });

        test('an openable container is still priced from expected value, not the pricing mode', () => {
            settings.values.profitCalc_pricingMode = 'hybrid'; // would price a regular drop at ask (60)
            const actionDetails = {
                type: '/action_types/gathering',
                rareDropTable: [{ itemHrid: '/items/cache', minCount: 1, maxCount: 1, dropRate: 1 }],
            };
            const itemDetailMap = { '/items/cache': { name: 'Cache', isOpenable: true } };

            const result = calculateBonusRevenue(actionDetails, 10, new Map(), itemDetailMap);

            expect(result.bonusDrops[0].priceEach).toBe(200); // expectedValueCalculator.getCachedValue mock
        });
    });

    test('grossContainers values openable drops with the untaxed container figure', () => {
        expectedValueCalculator.calculateGrossContainerValue.mockReturnValue(250);
        const action = {
            type: '/action_types/milking',
            rareDropTable: [{ itemHrid: '/items/small_meteorite_cache', minCount: 1, maxCount: 1, dropRate: 0.05 }],
        };
        const items = { '/items/small_meteorite_cache': { name: 'Small Meteorite Cache', isOpenable: true } };

        const taxed = calculateBonusRevenue(action, 100, new Map(), items);
        const gross = calculateBonusRevenue(action, 100, new Map(), items, { grossContainers: true });

        expect(taxed.totalBonusRevenue).toBe(1000); // 100 × 0.05 × 200 (cached taxed EV)
        expect(gross.totalBonusRevenue).toBe(1250); // 100 × 0.05 × 250 (gross EV)
    });

    describe('in the split production build', () => {
        // The utils bundle carries a never-initialized copy of the calculator; the market bundle's
        // live instance, published on the namespace, is the one whose cache is current.
        test('prices an openable drop from the live market-bundle calculator, not the inlined copy', () => {
            const hadWindow = 'window' in globalThis;
            const previousWindow = globalThis.window;
            globalThis.window = {
                ...(previousWindow || {}),
                Toolasha: {
                    Market: {
                        expectedValueCalculator: {
                            getCachedValue: () => 777,
                            calculateSingleContainer: () => 0,
                            calculateGrossContainerValue: () => 0,
                        },
                    },
                },
            };
            try {
                const actionDetails = {
                    type: '/action_types/gathering',
                    rareDropTable: [{ itemHrid: '/items/cache', minCount: 1, maxCount: 1, dropRate: 1 }],
                };
                const itemDetailMap = { '/items/cache': { name: 'Cache', isOpenable: true } };

                const result = calculateBonusRevenue(actionDetails, 10, new Map(), itemDetailMap);

                expect(result.bonusDrops[0].priceEach).toBe(777); // the inlined copy's mock says 200
            } finally {
                if (hadWindow) globalThis.window = previousWindow;
                else delete globalThis.window;
            }
        });
    });
});

describe('calculateBonusRevenue partly priced crates', () => {
    const crateAction = (table) => ({
        type: '/action_types/milking',
        [table]: [{ itemHrid: '/items/crate', dropRate: 0.5, minCount: 1, maxCount: 1 }],
    });
    const itemDetailMap = { '/items/crate': { name: 'Crate', isOpenable: true } };

    beforeEach(() => {
        vi.clearAllMocks();
        settings.values = { profitCalc_pricingMode: 'conservative' };
        parseEssenceFindBonus.mockReturnValue(0);
        parseRareFindBonus.mockReturnValue(0);
        parseRareFindBreakdown.mockReturnValue([]);
        calculateHouseRareFind.mockReturnValue(0);
        expectedValueCalculator.getCachedValue.mockReturnValue(200);
        expectedValueCalculator.calculateGrossContainerValue.mockReturnValue(300);
        expectedValueCalculator.containerMissingCounts = new Map();
        expectedValueCalculator.calculateContainerValue = vi.fn(() => ({ expectedValue: 300, isPartial: false }));
    });

    test.each(['essenceDropTable', 'rareDropTable'])(
        '%s crate with one unpriced content is flagged partial',
        (table) => {
            expectedValueCalculator.containerMissingCounts.set('/items/crate', 1);
            const result = calculateBonusRevenue(crateAction(table), 100, new Map(), itemDetailMap);
            expect(result.hasMissingPrices).toBe(true);
            expect(result.bonusDrops[0].partialPrice).toBe(true);
            expect(result.bonusDrops[0].missingPrice).toBe(false);
            expect(result.totalBonusRevenue).toBeGreaterThan(0);
        }
    );

    test('a fully priced crate is unchanged', () => {
        const result = calculateBonusRevenue(crateAction('rareDropTable'), 100, new Map(), itemDetailMap);
        expect(result.hasMissingPrices).toBe(false);
        expect(result.bonusDrops[0].partialPrice).toBe(false);
    });

    test('personal-use (gross) mode flags a partial crate from the fresh pass', () => {
        expectedValueCalculator.calculateContainerValue.mockReturnValue({ expectedValue: 300, isPartial: true });
        const result = calculateBonusRevenue(crateAction('rareDropTable'), 100, new Map(), itemDetailMap, {
            grossContainers: true,
        });
        expect(result.hasMissingPrices).toBe(true);
        expect(result.bonusDrops[0].priceEach).toBe(300);
    });
});
