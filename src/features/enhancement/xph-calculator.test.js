/**
 * Tests for the XP/hr calculator's profit column.
 *
 * `calculateItemXPH()` already had its own XP/hr, gold/XP and cost/hr arithmetic exercised by hand
 * through the panel; this file pins that arithmetic (the profit column must not change it) and
 * covers what the profit column itself adds: a per-hour figure from the enhanced item's own price
 * at the row's target level, net of the same materials/protection cost the sweep already tallies,
 * bounded by the shared market-liquidity cap, and labelled — never zero, never free — when either
 * side of that cannot be priced.
 */

import { describe, test, expect, vi, beforeAll, beforeEach } from 'vitest';
import { MARKET_TAX } from '../../utils/profit-constants.js';

const ITEM = '/items/test_sword';
const MATERIAL = '/items/test_material';

/** The enhancement engine's answer, mutated per test. One attempt, one hour, always succeeds. */
const engineResult = vi.hoisted(() => ({
    visitCounts: [1],
    successRates: [{ actualRate: 100 }],
    totalTime: 3600,
    attempts: 1,
    protectionCount: 0,
}));

/** Market prices for the finished item, keyed `hrid::level`; empty unless a test sets one. */
const prices = vi.hoisted(() => ({}));

/** perAttemptMaterialCost()'s answer, mutated per test. */
const materialCostResult = vi.hoisted(() => ({ cost: 100, hasCost: true, costPartial: false }));
const baseItemPrice = vi.hoisted(() => ({ value: 200 }));

/** capProfitRate()'s answer, mutated per test. */
const liquidityResult = vi.hoisted(() => ({ goldPerHour: 0, capped: false, limit: null }));

/** Calls the mocked capProfitRate received, so a test can check what was asked for. */
const capCalls = vi.hoisted(() => []);

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (key, fallback) => fallback,
        isFeatureEnabled: () => false,
        Z_FLOATING_PANEL: 1,
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {} },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ itemDetailMap: {} }) },
}));

vi.mock('../../utils/enhancement-calculator.js', () => ({
    calculateEnhancement: vi.fn(() => engineResult),
    blessedMirrorChance: () => 0,
    mirrorLandingOdds: (usedMirror) => usedMirror.map(() => 1),
}));

const xpCalls = vi.hoisted(() => []);
vi.mock('./enhancement-xp.js', () => ({
    calculateSuccessXP: (...args) => {
        xpCalls.push(args);
        return 10;
    },
    calculateFailureXP: () => 2,
}));

vi.mock('./enhancement-params-source.js', () => ({
    benchNote: () => null,
    enhancementParamsFor: () => ({}),
}));

vi.mock('./tooltip-enhancement.js', () => ({
    getCheapestProtectionPrice: vi.fn(() => ({ itemHrid: null, price: 0 })),
    getRealisticBaseItemPrice: vi.fn(() => baseItemPrice.value),
    calculatePerAttemptMaterialCost: vi.fn(() => materialCostResult),
    calculateEnhancementPath: vi.fn(),
    buildEnhancementTooltipHTML: vi.fn(),
}));

vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: () => {},
    unregisterFloatingPanel: () => {},
    bringPanelToFront: () => {},
}));

vi.mock('../../utils/panel-minimize.js', () => ({
    attachMinimize: () => ({ refreshSummary: () => {}, destroy: () => {} }),
}));

vi.mock('../../utils/command-registry.js', () => ({
    registerCommand: () => {},
    unregisterCommand: () => {},
}));

/** The profit pricing mode the mocked price lookup resolves the Sell side from */
const profitMode = vi.hoisted(() => ({ value: 'conservative' }));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // Same side mapping as the real getPricingMode(profit, sell): conservative/patientBuy sell at the bid,
    // hybrid/optimistic at the ask. A zero or missing side on the book is the value map's estimate.
    getItemPriceInfo: vi.fn((hrid, { enhancementLevel = 0, context, side } = {}) => {
        const book = prices[`${hrid}::${enhancementLevel}`];
        if (!book || context !== 'profit' || side !== 'sell') return { price: null, source: null, estimated: false };
        const basis = ['conservative', 'patientBuy'].includes(profitMode.value) ? 'bid' : 'ask';
        const real = book[basis] > 0;
        const price = real ? book[basis] : (book.estimate ?? null);
        return { price, source: real ? 'book' : price === null ? null : 'value', estimated: !real && price !== null };
    }),
}));

vi.mock('../../utils/liquidity-cap.js', () => ({
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    capProfitRate: vi.fn((args) => {
        capCalls.push(args);
        return Promise.resolve(liquidityResult);
    }),
    liquidityMarkerHtml: (limit, { compact = false } = {}) =>
        limit ? `<span title="${limit.note} — ${limit.detail}">${compact ? 'vol-capped' : limit.note}</span>` : '',
}));

vi.mock('../../utils/background-work.js', () => ({
    yieldToEventLoop: () => Promise.resolve(),
}));

let calculateItemXPH;
let capXPHRowProfit;
let profitCellHTML;
let compareXPHRows;
let xphCalculator;

beforeAll(async () => {
    ({
        calculateItemXPH,
        capXPHRowProfit,
        profitCellHTML,
        compareXPHRows,
        default: xphCalculator,
    } = await import('./xph-calculator.js'));
});

const itemDetails = { name: 'Test Sword', itemLevel: 10, enhancementCosts: [{ itemHrid: MATERIAL, count: 1 }] };
const params = {
    enhancingLevel: 100,
    houseLevel: 0,
    toolBonus: 0,
    speedBonus: 0,
    teas: { blessed: false },
    guzzlingBonus: 0,
    blessedTeaBonus: 0,
};

beforeEach(() => {
    for (const key of Object.keys(prices)) delete prices[key];
    engineResult.visitCounts = [1];
    engineResult.successRates = [{ actualRate: 100 }];
    engineResult.totalTime = 3600;
    engineResult.attempts = 1;
    engineResult.protectionCount = 0;
    materialCostResult.cost = 100;
    materialCostResult.hasCost = true;
    materialCostResult.costPartial = false;
    baseItemPrice.value = 200;
    liquidityResult.goldPerHour = 0;
    liquidityResult.capped = false;
    liquidityResult.limit = null;
    capCalls.length = 0;
    xpCalls.length = 0;
    profitMode.value = 'conservative';
});

describe('calculateItemXPH', () => {
    test('the existing XP/hr, gold/XP and cost/hr figures are unchanged by the profit column', () => {
        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        // totalXP = 1 attempt * (100% * 10 successXP + 0% * 2 failXP) = 10; 1 attempt in 1 hour.
        expect(result.xph).toBe(10);
        expect(result.goldPerXP).toBeCloseTo(100 / 10);
        expect(result.costPerHour).toBeCloseTo(10 * 10);
        expect(result.costPartial).toBe(false);
    });

    test('profit is computed from the enhanced item’s own price at the target level', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        // 1 item/hr sold at bid (400), net of tax, minus the base item and material cost.
        const expectedProfit = 400 * (1 - MARKET_TAX) - 200 - 100;
        expect(result.profitPerHour).toBeCloseTo(expectedProfit);
        expect(result.profitUnavailableReason).toBeNull();
    });

    test('profit follows the Sell side of the profit pricing mode: bid when conservative, ask when optimistic', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };

        profitMode.value = 'conservative';
        const instant = calculateItemXPH(ITEM, itemDetails, 5, 0, params);
        profitMode.value = 'optimistic';
        const patient = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(instant.profitPerHour).toBeCloseTo(400 * (1 - MARKET_TAX) - 200 - 100);
        expect(patient.profitPerHour).toBeCloseTo(500 * (1 - MARKET_TAX) - 200 - 100);
        expect(patient.profitEstimated).toBe(false);
    });

    test('a side the book does not list is the value map estimate, kept but flagged, never the other side', () => {
        // Bid empty on a conservative sell: the other side's 500 is not what the player sells at
        prices[`${ITEM}::5`] = { ask: 500, bid: 0, estimate: 300 };

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).toBeCloseTo(300 * (1 - MARKET_TAX) - 200 - 100);
        expect(result.profitEstimated).toBe(true);
        expect(profitCellHTML(result)).toContain('*');
    });

    test('a side with neither a listing nor an estimate leaves the row unpriced, not zero', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 0 };

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).toBeNull();
        expect(result.profitUnavailableReason).toBe('unpriced');
    });

    test('profit is unavailable when the +0 item has no known acquisition cost', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };
        baseItemPrice.value = 0;

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).toBeNull();
        expect(result.profitUnavailableReason).toBe('no-base-price');
    });

    test('hourly cost uses exact run throughput even when displayed XP/hr rounds', () => {
        engineResult.totalTime = 2700;
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.xph).toBe(13);
        expect(result.costPerHour).toBeCloseTo(100 * (3600 / 2700));
        expect(result.profitPerHour).toBeCloseTo((400 * (1 - MARKET_TAX) - 300) * (3600 / 2700));
    });

    test('an item whose enhanced form cannot be priced is labelled, not zero or free', () => {
        // No entry in `prices` at all for +5 — getItemPriceInfo answers unpriced.
        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).toBeNull();
        expect(result.profitUnavailableReason).toBe('unpriced');
    });

    test('an item with no known run cost is labelled, not treated as a zero-cost item', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };
        materialCostResult.hasCost = false;

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).toBeNull();
        expect(result.profitUnavailableReason).toBe('no-cost');
    });

    test('a priced protection does not stand in for unpriced materials', async () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };
        materialCostResult.hasCost = false;
        engineResult.protectionCount = 2;
        const { getCheapestProtectionPrice } = await import('./tooltip-enhancement.js');
        getCheapestProtectionPrice.mockReturnValueOnce({ itemHrid: '/items/mirror_of_protection', price: 50 });

        const result = calculateItemXPH(ITEM, itemDetails, 5, 3, params);

        expect(result.costPerHour).toBeNull();
        expect(result.goldPerXP).toBeNull();
        expect(result.profitPerHour).toBeNull();
        expect(result.profitUnavailableReason).toBe('no-cost');
    });

    test('a protection built from an unpriced input flags the row partial, never a firm cost', async () => {
        engineResult.protectionCount = 2;
        const { getCheapestProtectionPrice } = await import('./tooltip-enhancement.js');
        // Drop any one-shot answer an earlier test left unconsumed
        getCheapestProtectionPrice.mockReset();
        getCheapestProtectionPrice.mockImplementation(() => ({ itemHrid: null, price: 0 }));
        getCheapestProtectionPrice.mockReturnValueOnce({
            itemHrid: '/items/mirror_of_protection',
            price: 50,
            partial: true,
        });

        const result = calculateItemXPH(ITEM, itemDetails, 5, 3, params);

        expect(result.costPartial).toBe(true);
        expect(result.costPerHour).toBeGreaterThan(0);
    });

    test.each([
        [1, 0],
        [2, 2],
    ])('protect from %i runs the solver with protection from %i', async (asked, used) => {
        const { calculateEnhancement } = await import('../../utils/enhancement-calculator.js');
        const { getCheapestProtectionPrice } = await import('./tooltip-enhancement.js');
        engineResult.protectionCount = 2;
        getCheapestProtectionPrice.mockReturnValueOnce({ itemHrid: '/items/mirror', price: 50 });

        const result = calculateItemXPH(ITEM, itemDetails, 5, asked, params);
        getCheapestProtectionPrice.mockReset().mockReturnValue({ itemHrid: null, price: 0 });

        expect(calculateEnhancement.mock.lastCall[0].protectFrom).toBe(used);
        // The game never spends a protection below +2, so none may be billed there
        expect(result.costPerHour).toBeCloseTo(used === 0 ? 100 : 100 + 2 * 50);
    });

    test('a partially-priced cost still produces a profit figure, flagged partial', () => {
        prices[`${ITEM}::5`] = { ask: 500, bid: 400 };
        materialCostResult.costPartial = true;

        const result = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        expect(result.profitPerHour).not.toBeNull();
        expect(result.costPartial).toBe(true);
    });
});

describe('capXPHRowProfit', () => {
    test('a thin market throttles profit/hr and carries the limit marker', async () => {
        const row = { itemHrid: ITEM, itemsPerHour: 2, profitPerHour: 1000, liquidityLimit: null };
        liquidityResult.goldPerHour = 200;
        liquidityResult.capped = true;
        liquidityResult.limit = { kind: 'volume', note: 'limited by market volume (~1/week)', throttle: 0.2 };

        const bounded = await capXPHRowProfit(row);

        expect(bounded.profitPerHour).toBe(200);
        expect(bounded.uncappedProfitPerHour).toBe(1000);
        expect(bounded.liquidityLimit).toBe(liquidityResult.limit);
        // Bounded on what this row actually sells, not on some other item's volume
        expect(capCalls[0]).toMatchObject({ goldPerHour: 1000, sells: [{ itemHrid: ITEM, unitsPerHour: 2 }] });
    });

    test('the volume checked is the finished item at its target level, not the +0 item', async () => {
        prices[`${ITEM}::5`] = { ask: 5000, bid: 4000 };
        const row = calculateItemXPH(ITEM, itemDetails, 5, 0, params);

        await capXPHRowProfit(row);

        expect(capCalls[0].sells).toEqual([{ itemHrid: ITEM, enhancementLevel: 5, unitsPerHour: 1 }]);
    });

    test('a liquid market leaves the row untouched', async () => {
        const row = { itemHrid: ITEM, itemsPerHour: 2, profitPerHour: 1000, liquidityLimit: null };
        liquidityResult.capped = false;

        const bounded = await capXPHRowProfit(row);

        expect(bounded).toBe(row);
    });

    test('a row with no priced profit is never sent through the volume check', async () => {
        const row = { itemHrid: ITEM, itemsPerHour: 2, profitPerHour: null, liquidityLimit: null };

        const bounded = await capXPHRowProfit(row);

        expect(bounded).toBe(row);
        expect(capCalls).toHaveLength(0);
    });
});

describe('profitCellHTML', () => {
    test('an uncapped row is unchanged: the figure alone, no marker', () => {
        const html = profitCellHTML({ profitPerHour: 7300000000, costPartial: false, liquidityLimit: null });

        expect(html).not.toContain('vol-capped');
        expect(html).toBe('<span style="color:#00c896;">7.3B</span>');
    });

    test('a capped row renders the value and the marker as separate, separated things', () => {
        const html = profitCellHTML({
            profitPerHour: 500,
            costPartial: false,
            liquidityLimit: { kind: 'volume', note: 'limited by market volume (~1/week)', detail: 'X trades ~1/week.' },
        });

        expect(html).toContain('vol-capped');
        expect(html).toContain('500</span>');
        // Not glued together: the value's closing tag and the marker's opening tag are not adjacent.
        expect(html).not.toMatch(/<\/span><span/);
    });

    test('a profit capped all the way to (rounded) nothing reads as ~0, not a bare 0', () => {
        const html = profitCellHTML({
            profitPerHour: 0.3,
            uncappedProfitPerHour: 900000,
            costPartial: false,
            liquidityLimit: { kind: 'volume', note: 'limited by market volume (~1/week)', detail: 'X trades ~1/week.' },
        });

        expect(html).toContain('~0');
        expect(html).not.toMatch(/>0<\/span>/);
        expect(html).toContain('900.0K');
        expect(html).toContain('vol-capped');
    });

    test('a row that could not be priced at all is labelled, not zero or free', () => {
        const html = profitCellHTML({ profitPerHour: null, profitUnavailableReason: 'unpriced' });

        expect(html).toContain('unpriced');
    });
});

describe('the wisdom a ranked row is computed with', () => {
    test('is the bench being ranked, not the character as they stand', () => {
        calculateItemXPH(ITEM, itemDetails, 5, 0, { ...params, experienceBonus: 12.5 });
        expect(xpCalls.length).toBeGreaterThan(0);
        for (const args of xpCalls) expect(args[2]).toBeCloseTo(0.125, 9);
    });
});

describe('ordering rows by a cost-derived column', () => {
    const row = (name, over) => ({
        name,
        xph: 1,
        goldPerXP: 1,
        costPerHour: 1,
        profitPerHour: 1,
        costPartial: false,
        ...over,
    });
    const order = (rows, key, asc) => [...rows].sort((a, b) => compareXPHRows(a, b, key, asc)).map((r) => r.name);

    const rows = [
        row('priced-low', { profitPerHour: 100, costPerHour: 500, goldPerXP: 5 }),
        row('partial-high', { profitPerHour: 9_000_000, costPerHour: 1, goldPerXP: 0.01, costPartial: true }),
        row('priced-high', { profitPerHour: 5000, costPerHour: 200, goldPerXP: 2 }),
        row('no-profit', { profitPerHour: null }),
    ];

    test('a partial-cost row follows every fully priced row, whichever way profit sorts', () => {
        expect(order(rows, 'profitPerHour', false)).toEqual(['priced-high', 'priced-low', 'partial-high', 'no-profit']);
        expect(order(rows, 'profitPerHour', true)).toEqual(['priced-low', 'priced-high', 'partial-high', 'no-profit']);
    });

    test('the same holds for cost per hour and gold per XP, where a missing price reads cheap', () => {
        expect(order(rows, 'costPerHour', true).at(-1)).toBe('partial-high');
        expect(order(rows, 'goldPerXP', true)).toEqual(['no-profit', 'priced-high', 'priced-low', 'partial-high']);
    });

    test('columns the cost does not feed are not reordered by it', () => {
        const byXp = [row('a', { xph: 10, costPartial: true }), row('b', { xph: 20 })];
        expect(order(byXp, 'xph', false)).toEqual(['b', 'a']);
        expect(order(byXp, 'xph', true)).toEqual(['a', 'b']);
    });
});

describe('the folded header status line', () => {
    afterEach(() => {
        xphCalculator.lastResults = [];
    });

    test('says No run yet, then the count and the best XP/hr row', () => {
        expect(xphCalculator._minimizedSummary()).toBe('No run yet');
        xphCalculator.lastResults = [
            { name: 'Sword', xph: 1200 },
            { name: 'Helmet', xph: 15000 },
            { name: 'Ring', xph: 900 },
        ];
        expect(xphCalculator._minimizedSummary()).toBe('3 items \u00b7 best Helmet 15.0K XP/h');
    });
});
