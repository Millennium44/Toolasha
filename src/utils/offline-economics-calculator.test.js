import { beforeEach, describe, expect, test, vi } from 'vitest';

const { mockGetItemDetails, mockResolveSellSideValue, mockResolveBuySideValue, mockCalculateTaskTokenValue } =
    vi.hoisted(() => ({
        mockGetItemDetails: vi.fn(),
        mockResolveSellSideValue: vi.fn(),
        mockResolveBuySideValue: vi.fn(),
        mockCalculateTaskTokenValue: vi.fn(),
    }));
const { mockGetKeyUnitCost } = vi.hoisted(() => ({ mockGetKeyUnitCost: vi.fn() }));
vi.mock('./key-cost.js', () => ({ getKeyUnitCost: mockGetKeyUnitCost }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('./bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../features/market/expected-value-calculator.js');
    return {
        ...original,
        expectedValueCalculator: () => original.expectedValueCalculator() || mockedexpectedValueCalculator.default,
    };
});

vi.mock('../core/data-manager.js', () => ({ default: { getItemDetails: mockGetItemDetails } }));
vi.mock('../features/market/expected-value-calculator.js', () => ({
    default: { resolveSellSideValue: mockResolveSellSideValue, resolveBuySideValue: mockResolveBuySideValue },
}));
vi.mock('../features/tasks/task-profit-calculator.js', () => ({
    calculateTaskTokenValue: mockCalculateTaskTokenValue,
}));

import { calculateOfflineEconomics } from './offline-economics-calculator.js';

const NOW = '2026-08-19T12:00:00.000Z';
const EIGHT_HOURS_AGO = '2026-08-19T04:00:00.000Z'; // 28,800s = 1/3 of a day

describe('calculateOfflineEconomics', () => {
    beforeEach(() => {
        mockGetItemDetails.mockReset().mockReturnValue({ isTradable: true });
        mockResolveSellSideValue.mockReset();
        mockResolveBuySideValue.mockReset();
        mockCalculateTaskTokenValue.mockReset().mockReturnValue({ error: 'Market data not loaded' });
    });

    test('gained item (positive offlineCount) is valued sell-side and taxed when needsTax is true', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: true });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(mockResolveSellSideValue).toHaveBeenCalledWith('/items/cheese', 0);
        expect(result.revenue).toBeCloseTo(10 * 100 * 0.96); // MARKET_TAX = 0.04
        expect(result.cost).toBe(0);
        expect(result.profit).toBeCloseTo(result.revenue);
        expect(result.isPartial).toBe(false);
    });

    test('consumed item (negative offlineCount) is valued buy-side and never taxed', () => {
        mockResolveBuySideValue.mockReturnValue({ value: 50, source: 'market' });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/log', enhancementLevel: 0, offlineCount: -4 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(mockResolveBuySideValue).toHaveBeenCalledWith('/items/log', 0);
        expect(result.cost).toBe(4 * 50);
        expect(result.revenue).toBe(0);
        expect(result.profit).toBe(-200);
    });

    test('mixed gained and consumed items compute Revenue, Cost, and Profit independently', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 10, source: 'market', needsTax: false });
        mockResolveBuySideValue.mockReturnValue({ value: 3, source: 'market' });

        const result = calculateOfflineEconomics({
            offlineItems: [
                { itemHrid: '/items/gained_a', enhancementLevel: 0, offlineCount: 5 },
                { itemHrid: '/items/consumed_a', enhancementLevel: 0, offlineCount: -2 },
            ],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(50);
        expect(result.cost).toBe(6);
        expect(result.profit).toBe(44);
    });

    test('a value with needsTax true is not taxed when the item is non-tradeable', () => {
        mockGetItemDetails.mockReturnValue({ name: 'Bound Thing' });
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: true });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/bound_thing', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(100);
    });

    test('Coin gained and consumed are both valued at face value with no tax', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 1, source: 'coin', needsTax: false });
        mockResolveBuySideValue.mockReturnValue({ value: 1, source: 'coin' });

        const result = calculateOfflineEconomics({
            offlineItems: [
                { itemHrid: '/items/coin', enhancementLevel: 0, offlineCount: 1000 },
                { itemHrid: '/items/coin', enhancementLevel: 0, offlineCount: -200 },
            ],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(1000);
        expect(result.cost).toBe(200);
    });

    test('a gained openable container uses the resolver-provided expected value untaxed', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 5000, source: 'expectedValue', needsTax: false });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/large_treasure_chest', enhancementLevel: 0, offlineCount: 2 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(10000);
        expect(result.lines[0].source).toBe('expectedValue');
    });

    test('an item that cannot be valued is marked partial and excluded from Revenue/Cost, never treated as zero', () => {
        mockResolveSellSideValue.mockReturnValueOnce({ value: 100, source: 'market', needsTax: false });
        mockResolveSellSideValue.mockReturnValueOnce(null);

        const result = calculateOfflineEconomics({
            offlineItems: [
                { itemHrid: '/items/valuable', enhancementLevel: 0, offlineCount: 1 },
                { itemHrid: '/items/unvaluable', enhancementLevel: 2, offlineCount: 3 },
            ],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.isPartial).toBe(true);
        expect(result.unvaluedItems).toEqual([{ itemHrid: '/items/unvaluable', enhancementLevel: 2, offlineCount: 3 }]);
        expect(result.revenue).toBe(100);
    });

    describe('an enhanced item that changed level offline', () => {
        const brush = (enhancementLevel, offlineCount) => ({
            itemHrid: '/items/cheese_brush',
            enhancementLevel,
            offlineCount,
        });
        const priced = (levels) => {
            const at = (hrid, level) => {
                const value = hrid === '/items/cheese_brush' ? levels[level] : 100;
                return value === undefined ? null : { value, source: 'market', needsTax: false };
            };
            mockResolveSellSideValue.mockImplementation(at);
            mockResolveBuySideValue.mockImplementation(at);
        };
        const calculate = (offlineItems) =>
            calculateOfflineEconomics({ offlineItems, currentTimestamp: NOW, lastOfflineTime: EIGHT_HOURS_AGO });
        const cheese = { itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: -21 };

        test('from an unpriced level to a priced one is no gain of the whole item', () => {
            priced({ 0: 1000 });
            // The captured login: +2 to +0 over seven attempts
            const result = calculate([cheese, brush(2, -1), brush(0, 1)]);
            expect(result.profit).toBe(-2100);
            expect(result.isPartial).toBe(true);
            expect(result.unvaluedItems).toEqual([brush(2, -1), { ...brush(0, 1), levelChange: true }]);
            expect(result.lines.map((line) => line.itemHrid)).toEqual(['/items/cheese']);
        });

        test('from a priced level to an unpriced one is no loss of the whole item', () => {
            priced({ 0: 1000 });
            const result = calculate([brush(0, -1), brush(7, 1), cheese]);
            expect(result.profit).toBe(-2100);
            expect(result.unvaluedItems).toEqual([{ ...brush(0, -1), levelChange: true }, brush(7, 1)]);
        });

        test('only as many as changed level are left out of a bigger row', () => {
            priced({ 0: 1000, 1: 1200 });
            // Three crafted beside the two that fell back from +2
            const result = calculate([brush(2, -2), brush(0, 4), brush(1, 1)]);
            expect(result.revenue).toBe(2 * 1000 + 1200);
            expect(result.unvaluedItems).toEqual([brush(2, -2), { ...brush(0, 2), levelChange: true }]);
        });

        test('a change between two unpriced levels leaves out no copy at a priced level', () => {
            priced({ 0: 1000 });
            // Ten crafted, or ten used up as protections, beside +4 to +5
            const crafted = calculate([brush(4, -1), brush(0, 10), brush(5, 1)]);
            expect(crafted.profit).toBe(10_000);
            expect(crafted.unvaluedItems).toEqual([brush(4, -1), brush(5, 1)]);
            const protections = calculate([brush(5, 1), brush(0, -10), brush(4, -1)]);
            expect(protections.profit).toBe(-10_000);
            // Two climbed out of +4, one of them fell to +0: one of the ten is that one
            expect(calculate([brush(4, -2), brush(5, 1), brush(0, 10)]).profit).toBe(9000);
        });

        test('says what each level of an enhanced item was counted at', () => {
            priced({ 0: 1000 });
            expect(calculate([cheese, brush(2, -1), brush(0, 1)]).countedLevels).toEqual({
                '/items/cheese_brush': { 0: 1000, 2: null, from: 2, to: 0 },
            });
            // Which copy changed level is not told beside others
            expect(calculate([brush(4, -1), brush(5, 1), brush(0, -2)]).countedLevels).toEqual({
                '/items/cheese_brush': { 0: 1000, 4: null, 5: null },
            });
            expect(calculate([cheese, brush(0, 3)]).countedLevels).toEqual({});
        });

        test('both levels priced, or an unpriced gain beside a priced one, are untouched', () => {
            priced({ 0: 1000, 2: 1500 });
            expect(calculate([brush(2, -1), brush(0, 1)])).toMatchObject({ profit: -500, isPartial: false });
            expect(calculate([brush(5, 1), brush(0, 3)])).toMatchObject({
                profit: 3000,
                unvaluedItems: [brush(5, 1)],
            });
        });
    });

    test('zero-length offline window does not divide by zero and reports null per-day figures', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: false });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: NOW,
        });

        expect(result.durationSeconds).toBe(0);
        expect(result.revenuePerDay).toBeNull();
        expect(result.costPerDay).toBeNull();
        expect(result.profitPerDay).toBeNull();
    });

    test('an invalid (negative) offline window does not divide by zero either', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: false });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: EIGHT_HOURS_AGO,
            lastOfflineTime: NOW,
        });

        expect(result.durationSeconds).toBe(0);
        expect(result.revenuePerDay).toBeNull();
    });

    test('per-day figures scale the wall-clock offline duration up to a full day', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: false });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO, // 8 hours = 1/3 of a day
        });

        expect(result.revenue).toBe(100);
        expect(result.revenuePerDay).toBeCloseTo(300);
    });

    test('enhancement level is propagated to the resolver, not hardcoded to 0', () => {
        mockResolveSellSideValue.mockReturnValue({ value: 100, source: 'market', needsTax: false });

        calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/sword', enhancementLevel: 7, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(mockResolveSellSideValue).toHaveBeenCalledWith('/items/sword', 7);
    });

    test('a gained Task Token uses the real task-profit-calculator value, not a fake zero', () => {
        mockCalculateTaskTokenValue.mockReturnValue({ tokenValue: 25000, error: null });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/task_token', enhancementLevel: 0, offlineCount: 2 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(50000);
        expect(result.isPartial).toBe(false);
        expect(mockResolveSellSideValue).not.toHaveBeenCalled();
    });

    test('a Task Token is marked partial when the market data is not yet loaded, not valued at zero', () => {
        mockCalculateTaskTokenValue.mockReturnValue({ tokenValue: null, error: 'Market data not loaded' });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/task_token', enhancementLevel: 0, offlineCount: 2 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.isPartial).toBe(true);
        expect(result.revenue).toBe(0);
        expect(result.unvaluedItems).toHaveLength(1);
    });

    test('a chest valued with some contents unpriced is flagged partial and named, not shown as a whole value', () => {
        mockResolveSellSideValue.mockImplementation((hrid) =>
            hrid === '/items/chest'
                ? { value: 400, source: 'expectedValue', needsTax: false, missingCount: 2 }
                : { value: 10, source: 'market', needsTax: false }
        );

        const result = calculateOfflineEconomics({
            offlineItems: [
                { itemHrid: '/items/chest', enhancementLevel: 0, offlineCount: 3 },
                { itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 5 },
            ],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(3 * 400 + 5 * 10);
        expect(result.isPartial).toBe(true);
        expect(result.unvaluedItems).toEqual([]);
        expect(result.partialItems).toEqual([
            { itemHrid: '/items/chest', enhancementLevel: 0, offlineCount: 3, missingCount: 2 },
        ]);
    });

    test('a Task Token priced from a partly unpriced shop line is flagged partial', () => {
        mockCalculateTaskTokenValue.mockReturnValue({ tokenValue: 25000, isPartial: true, error: null });

        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/task_token', enhancementLevel: 0, offlineCount: 2 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(50000);
        expect(result.isPartial).toBe(true);
        expect(result.partialItems).toHaveLength(1);
    });

    test('an offlineCount of exactly 0 is skipped rather than misclassified', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/log', enhancementLevel: 0, offlineCount: 0 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(mockResolveSellSideValue).not.toHaveBeenCalled();
        expect(mockResolveBuySideValue).not.toHaveBeenCalled();
        expect(result.lines).toHaveLength(0);
        expect(result.isPartial).toBe(false);
    });

    test('an empty offlineItems array produces a zero, non-partial result', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
        });

        expect(result.revenue).toBe(0);
        expect(result.cost).toBe(0);
        expect(result.isPartial).toBe(false);
    });
});

describe('calculateOfflineEconomics - offline cap overrun', () => {
    const TWO_DAYS_AGO = '2026-08-17T12:00:00.000Z'; // 48h away

    beforeEach(() => {
        mockResolveSellSideValue.mockReset().mockReturnValue({ value: 100, source: 'market', needsTax: false });
        mockResolveBuySideValue.mockReset();
        mockCalculateTaskTokenValue.mockReset().mockReturnValue({ error: 'Market data not loaded' });
    });

    test('away time within the cap reports no overrun', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO, // 8h away
            offlineHourCap: 24,
        });

        expect(result.awayHours).toBeCloseTo(8);
        expect(result.offlineHourCap).toBe(24);
        expect(result.overrunHours).toBe(0);
        expect(result.overrunValue).toBeNull();
    });

    test('away time past the cap reports the overrun hours and costs it at profit ÷ capped hours', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: TWO_DAYS_AGO, // 48h away
            offlineHourCap: 20,
        });

        // profit = 10 * 100 = 1000, over 48h away with a 20h cap => 28h overrun
        expect(result.awayHours).toBeCloseTo(48);
        expect(result.overrunHours).toBeCloseTo(28);
        expect(result.overrunValue).toBeCloseTo((1000 / 20) * 28);
    });

    test('per-day figures divide by the hours that earned, as the overrun line does', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: TWO_DAYS_AGO, // 48h away, only 20h counted
            offlineHourCap: 20,
        });

        // 1000 earned in 20h is 1200 a day, not the 500 a day that dividing by the 48h away gives
        expect(result.earnedSeconds).toBe(20 * 3600);
        expect(result.revenuePerDay).toBeCloseTo(1200);
        expect(result.profitPerDay).toBeCloseTo(1200);
        // And the overrun line still costs the same hours at the same rate
        expect(result.overrunValue).toBeCloseTo((result.profitPerDay / 24) * 28);
    });

    test('away time under the cap, or no known cap, keeps dividing by the whole window', () => {
        const under = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO,
            offlineHourCap: 24,
        });
        const unknown = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 1 }],
            currentTimestamp: NOW,
            lastOfflineTime: TWO_DAYS_AGO,
        });

        expect(under.revenuePerDay).toBeCloseTo(300);
        expect(unknown.earnedSeconds).toBe(unknown.durationSeconds);
        expect(unknown.revenuePerDay).toBeCloseTo(50);
    });

    test('away time exactly at the cap reports no overrun (not a hair past it)', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: EIGHT_HOURS_AGO, // 8h away
            offlineHourCap: 8,
        });

        expect(result.overrunHours).toBe(0);
        expect(result.overrunValue).toBeNull();
    });

    test('a missing cap reports no overrun even when the away time is very long', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: TWO_DAYS_AGO,
        });

        expect(result.offlineHourCap).toBeNull();
        expect(result.overrunHours).toBe(0);
        expect(result.overrunValue).toBeNull();
    });

    test('a zero cap reports no overrun rather than treating it as "always over"', () => {
        const result = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: TWO_DAYS_AGO,
            offlineHourCap: 0,
        });

        expect(result.offlineHourCap).toBeNull();
        expect(result.overrunHours).toBe(0);
        expect(result.overrunValue).toBeNull();
    });

    test('an unreadable (zero-length or backwards) window reports no overrun even with a known cap', () => {
        const zeroLength = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: NOW,
            lastOfflineTime: NOW,
            offlineHourCap: 20,
        });
        const backwards = calculateOfflineEconomics({
            offlineItems: [{ itemHrid: '/items/cheese', enhancementLevel: 0, offlineCount: 10 }],
            currentTimestamp: EIGHT_HOURS_AGO,
            lastOfflineTime: NOW,
            offlineHourCap: 20,
        });

        expect(zeroLength.overrunHours).toBe(0);
        expect(zeroLength.overrunValue).toBeNull();
        expect(backwards.overrunHours).toBe(0);
        expect(backwards.overrunValue).toBeNull();
    });
});

describe('calculateOfflineEconomics: dungeon chests', () => {
    const session = (...offlineItems) => ({
        offlineItems,
        currentTimestamp: NOW,
        lastOfflineTime: EIGHT_HOURS_AGO,
    });
    const chest = (itemHrid, offlineCount) => ({ itemHrid, enhancementLevel: 0, offlineCount });

    beforeEach(() => {
        mockGetItemDetails.mockReset().mockReturnValue({ isTradable: false });
        mockResolveSellSideValue.mockReset().mockReturnValue({ value: 1000, source: 'expectedValue', needsTax: false });
        mockGetKeyUnitCost.mockReset().mockReturnValue(300);
    });

    test('a gained dungeon chest counts less its chest key, refinement chests too', () => {
        const result = calculateOfflineEconomics(
            session(chest('/items/chimerical_chest', 3), chest('/items/sinister_refinement_chest', 2))
        );

        expect(mockGetKeyUnitCost).toHaveBeenCalledWith('/items/chimerical_chest_key');
        expect(mockGetKeyUnitCost).toHaveBeenCalledWith('/items/sinister_chest_key');
        expect(result.revenue).toBe(5 * 700);
        expect(result.lines[0]).toMatchObject({ unitValue: 700, source: 'chestLessKey' });
    });

    test('a chest whose key has no price is named unvalued, never counted with a free key', () => {
        mockGetKeyUnitCost.mockReturnValue(null);

        const result = calculateOfflineEconomics(session(chest('/items/pirate_chest', 4)));

        expect(result.revenue).toBe(0);
        expect(result.isPartial).toBe(true);
        expect(result.unvaluedItems).toEqual([
            { itemHrid: '/items/pirate_chest', enhancementLevel: 0, offlineCount: 4 },
        ]);
    });

    test('a key dearer than a partly priced chest floors at zero, as net worth does', () => {
        mockGetKeyUnitCost.mockReturnValue(5000);
        mockResolveSellSideValue.mockReturnValue({
            value: 1000,
            source: 'expectedValue',
            needsTax: false,
            missingCount: 1,
        });

        const result = calculateOfflineEconomics(session(chest('/items/pirate_chest', 2)));

        expect(result.revenue).toBe(0);
        expect(result.partialItems).toHaveLength(1);
    });

    test('a fully priced chest worth less than its key counts as 0, and other openables pay no key', () => {
        mockGetKeyUnitCost.mockReturnValue(1500);

        const result = calculateOfflineEconomics(
            session(chest('/items/pirate_chest', 2), chest('/items/large_treasure_chest', 1))
        );

        expect(result.revenue).toBe(1000);
        expect(result.isPartial).toBe(false);
        expect(mockGetKeyUnitCost).toHaveBeenCalledTimes(1);
    });
});
