/**
 * Alchemy Lookup arithmetic: GET IT (every source for an amount wanted) and USE IT (each action on
 * the item itself), with the per-output Keep / Sell / Ignore what-ifs. Plain price tables; the
 * calculator results carry only the fields the valuation reads.
 */
import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => 0, getSettingValue: (k, f) => f } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => null, getItemDetails: () => null, getCurrentCharacterId: () => null },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { lastFetchTimestamp: 1 } }));
vi.mock('./alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
    withProfitPricingMode: (_mode, fn) => fn(),
}));
// A flat 10% tax keeps the arithmetic readable
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * 0.9,
    calculateActionsPerHour: () => 0,
    calculateTeaCostsPerHour: () => ({ totalCostPerHour: 0 }),
}));

const {
    computeGetIt,
    computeUseIt,
    mergeLines,
    spendBreakdown,
    default: alchemyLookup,
} = await import('./alchemy-lookup.js');

const TARGET = '/items/provoke';
const BOOK_A = '/items/elusiveness';
const BOOK_B = '/items/vampirism';
const FRENZY = '/items/frenzy';
const SHELL = '/items/spike_shell';
const NOPRICE = '/items/mystery';
const GEAR = '/items/gear';
const LEATHER = '/items/leather';

/** Book A: target 20%, Frenzy twice (15% + 5% of two), self-return 10%, an unpriced item 10% */
const ITEMS = {
    [BOOK_A]: {
        name: 'Elusiveness',
        alchemyDetail: {
            transmuteDropTable: [
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.2 },
                { itemHrid: FRENZY, minCount: 1, maxCount: 1, dropRate: 0.15 },
                { itemHrid: FRENZY, minCount: 2, maxCount: 2, dropRate: 0.05 },
                { itemHrid: SHELL, minCount: 1, maxCount: 1, dropRate: 0.3 },
                { itemHrid: BOOK_A, minCount: 1, maxCount: 1, dropRate: 0.1 },
                { itemHrid: NOPRICE, minCount: 1, maxCount: 1, dropRate: 0.2 },
            ],
        },
    },
    // Book B: a worse 10% target chance, the rest Spike Shell
    [BOOK_B]: {
        name: 'Vampirism',
        alchemyDetail: {
            transmuteDropTable: [
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.1 },
                { itemHrid: SHELL, minCount: 1, maxCount: 1, dropRate: 0.9 },
            ],
        },
    },
    // The target transmutes too: it is both a lookup target and an output of itself (self-return)
    [TARGET]: {
        name: 'Provoke',
        alchemyDetail: {
            isCoinifiable: true,
            transmuteDropTable: [
                { itemHrid: FRENZY, minCount: 1, maxCount: 1, dropRate: 0.5 },
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.5 },
            ],
        },
    },
    [GEAR]: {
        name: 'Gear',
        alchemyDetail: { decomposeItems: [{ itemHrid: LEATHER, count: 10 }] },
    },
};

/** 100 actions/hr, 100% success, 100 coin per action, 1000 catalyst + 500 tea per hour */
const run = (itemHrid, extra = {}) => ({
    itemHrid,
    actionsPerHour: 100,
    successRate: 1,
    requirementCosts: [
        { itemHrid, count: 1 },
        { itemHrid: '/items/coin', count: 100, costPerAction: 100 },
    ],
    catalystCostPerHour: 1000,
    totalTeaCostPerHour: 500,
    dropRevenues: [],
    winningCatalystHrid: '/items/catalyst_of_transmutation',
    ...extra,
});

const PRICES = {
    [TARGET]: { ask: 10000, bid: 9000 },
    [BOOK_A]: { ask: 1000, bid: 800 },
    [BOOK_B]: { ask: 500, bid: 400 },
    [FRENZY]: { ask: 2000, bid: 1800 },
    [SHELL]: { ask: 300, bid: 200 },
    [GEAR]: { ask: 5000, bid: 4000 },
    [LEATHER]: { ask: 100, bid: 90 },
};

const depsFor = (extra = {}, prices = PRICES) => ({
    sources: [
        { sourceHrid: BOOK_A, actionType: 'transmute' },
        { sourceHrid: BOOK_B, actionType: 'transmute' },
    ],
    getItemDetails: (hrid) => ITEMS[hrid] ?? null,
    askOf: (hrid) => prices[hrid]?.ask ?? null,
    sellOf: (hrid) => (prices[hrid]?.bid != null ? prices[hrid].bid * 0.9 : null),
    candidatesOf: (_type, hrid) => [run(hrid)],
    modeOf: () => 'sell',
    want: 20,
    ...extra,
});

describe('mergeLines', () => {
    test('a duplicated output becomes one row; an unpriced one keeps null, never 0', () => {
        const merged = mergeLines(
            [
                { itemHrid: FRENZY, units: 0.15, role: 'output', unit: 100, value: 15 },
                { itemHrid: FRENZY, units: 0.1, role: 'output', unit: 100, value: 10, bonus: true },
                { itemHrid: NOPRICE, units: 0.2, role: 'output', unit: null, value: null },
                { itemHrid: TARGET, units: 0.2, role: 'target', unit: null, value: null },
            ],
            10
        );
        expect(merged).toHaveLength(3);
        const frenzy = merged.find((line) => line.itemHrid === FRENZY);
        expect(frenzy.qty).toBeCloseTo(2.5, 9);
        expect(frenzy.value).toBeCloseTo(250, 9);
        expect(frenzy.bonus).toBe(true);
        const none = merged.find((line) => line.itemHrid === NOPRICE);
        expect(none.value).toBeNull();
        expect(none.unpriced).toBe(true);
        expect(merged.find((line) => line.role === 'target').unpriced).toBe(false);
    });
});

describe('computeGetIt: the setup is picked with the held copies counted', () => {
    // Every success yields the target. No catalyst: 50% success. Catalyst: 100% success, 900 a run.
    const SRC = '/items/plain_book';
    const setups = (hrid) => [
        run(hrid, {
            successRate: 0.5,
            requirementCosts: [{ itemHrid: hrid, count: 1 }],
            catalystCostPerHour: 0,
            totalTeaCostPerHour: 0,
        }),
        run(hrid, {
            successRate: 1,
            requirementCosts: [{ itemHrid: hrid, count: 1 }],
            catalystCostPerHour: 90000,
            totalTeaCostPerHour: 0,
        }),
    ];
    const plainDeps = (held) => ({
        sources: [{ sourceHrid: SRC, actionType: 'transmute' }],
        getItemDetails: (hrid) =>
            hrid === SRC
                ? {
                      name: 'Plain Book',
                      alchemyDetail: {
                          transmuteDropTable: [{ itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 1 }],
                      },
                  }
                : null,
        // Bought at 1000; a held copy sells for 100 after tax
        askOf: (hrid) => (hrid === SRC ? 1000 : hrid === TARGET ? 5000 : null),
        sellOf: (hrid) => (hrid === SRC ? 100 : null),
        candidatesOf: (_type, hrid) => setups(hrid),
        modeOf: () => 'sell',
        heldOf: () => held,
        want: 10,
    });

    test('bought copies: the catalyst wins (1,900 a target against 2,000)', () => {
        const row = computeGetIt(TARGET, plainDeps(0)).rows[0];
        expect(row.successRate).toBe(1);
        expect(row.totalCost).toBeCloseTo(19000, 6);
    });

    test('cheap held copies: no catalyst wins, since its failures burn held copies worth 100', () => {
        // No catalyst: 20 runs, 20 held copies at 100 = 2,000. Catalyst: 10 runs, 1,000 + 9,000 = 10,000
        const row = computeGetIt(TARGET, plainDeps(1000)).rows[0];
        expect(row.successRate).toBe(0.5);
        expect(row.totalCost).toBeCloseTo(2000, 6);
        expect(row.heldUsed).toBeCloseTo(20, 9);
    });
});

describe('computeGetIt: held sources that come back', () => {
    // Half the runs return the source, half yield the target; no coin, catalyst or tea
    const LOOP = '/items/loop_book';
    const loopDeps = (held) => ({
        sources: [{ sourceHrid: LOOP, actionType: 'transmute' }],
        getItemDetails: (hrid) =>
            hrid === LOOP
                ? {
                      name: 'Loop Book',
                      alchemyDetail: {
                          transmuteDropTable: [
                              { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.5 },
                              { itemHrid: LOOP, minCount: 1, maxCount: 1, dropRate: 0.5 },
                          ],
                      },
                  }
                : null,
        // Buy price 100; a held copy sells for 50 after tax
        askOf: (hrid) => (hrid === LOOP ? 100 : hrid === TARGET ? 1000 : null),
        sellOf: (hrid) => (hrid === LOOP ? 50 : null),
        candidatesOf: (_type, hrid) => [
            run(hrid, {
                requirementCosts: [{ itemHrid: hrid, count: 1 }],
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
            }),
        ],
        modeOf: () => 'sell',
        heldOf: () => held,
        want: 50,
    });

    test('held copies are charged on what the runs use up net of the copies they return', () => {
        // 100 runs use 100 copies and return 50: 50 are used up. Bought, that is 50 × 100 = 5,000;
        // from 100 held copies, the 50 used up are worth 50 × 50 = 2,500 — never 0
        const bought = computeGetIt(TARGET, loopDeps(0)).rows[0];
        expect(bought.totalCost).toBeCloseTo(5000, 6);
        const held = computeGetIt(TARGET, loopDeps(100)).rows[0];
        expect(held.heldUsed).toBeCloseTo(50, 9);
        expect(held.totalCost).toBeCloseTo(2500, 6);
        // Fewer held than are used up: only those are charged at the held value
        const few = computeGetIt(TARGET, loopDeps(20)).rows[0];
        expect(few.heldUsed).toBe(20);
        expect(few.totalCost).toBeCloseTo(5000 - 20 * 50, 6);
    });
});

describe('computeGetIt', () => {
    test('costs every source for the amount wanted, cheapest total first, losers included', () => {
        const found = computeGetIt(TARGET, depsFor());
        expect(found.targetAsk).toBe(10000);
        expect(found.buyCost).toBe(200000);
        expect(found.rows.map((row) => row.sourceHrid)).toEqual([BOOK_A, BOOK_B]);
        const a = found.rows[0];
        // Book A per action: spend 1000 + 100 + 15 = 1115; credit Frenzy 0.25 × 1620 + Shell 0.3 × 180
        // + self 0.1 × 1000 = 405 + 54 + 100 = 559; target 0.2 per action
        expect(a.costPerUnit).toBeCloseTo((1115 - 559) / 0.2, 6);
        expect(a.runs).toBeCloseTo(100, 9);
        expect(a.seconds).toBeCloseTo(100 * 36, 6);
        expect(a.extrasValue).toBeCloseTo(100 * 559, 6);
        expect(a.netSaved).toBeCloseTo(200000 - 20 * a.costPerUnit, 6);
        expect(a.savingPerUnit).toBeCloseTo(10000 - a.costPerUnit, 6);
        expect(a.partlyUnpriced).toBe(true);
        expect(a.unpriced).toEqual([NOPRICE]);
        // Lines for the amount wanted: Frenzy merged, the target counted, the self-return credited
        const frenzy = a.lines.find((line) => line.itemHrid === FRENZY);
        expect(frenzy.qty).toBeCloseTo(25, 9);
        expect(a.lines.find((line) => line.role === 'target').qty).toBeCloseTo(20, 9);
        expect(a.lines.find((line) => line.role === 'self').qty).toBeCloseTo(10, 9);
        expect(a.spend.input).toBeCloseTo(100 * 1000, 6);
        expect(a.spend.coins).toBeCloseTo(100 * 100, 6);
        expect(a.spend.catalyst).toBeCloseTo(1000, 6);
        expect(a.spend.tea).toBeCloseTo(500, 6);
    });

    test('Keep values an output at its buy price untaxed; Ignore at a flagged zero', () => {
        const sell = computeGetIt(TARGET, depsFor()).rows.find((row) => row.sourceHrid === BOOK_A);
        const keep = computeGetIt(TARGET, depsFor({ modeOf: (h) => (h === FRENZY ? 'keep' : 'sell') })).rows.find(
            (row) => row.sourceHrid === BOOK_A
        );
        const ignore = computeGetIt(TARGET, depsFor({ modeOf: (h) => (h === FRENZY ? 'ignore' : 'sell') })).rows.find(
            (row) => row.sourceHrid === BOOK_A
        );
        expect(keep.costPerUnit).toBeCloseTo(sell.costPerUnit - (0.25 * (2000 - 1620)) / 0.2, 6);
        expect(ignore.costPerUnit).toBeCloseTo(sell.costPerUnit + (0.25 * 1620) / 0.2, 6);
        expect(ignore.ignored).toEqual([FRENZY]);
        expect(ignore.unpriced).toEqual([NOPRICE]);
        const line = ignore.lines.find((l) => l.itemHrid === FRENZY);
        expect(line.ignored).toBe(true);
        expect(line.value).toBe(0);
    });

    test('held copies of a source are charged at their bid after tax, and only as many as are used', () => {
        const none = computeGetIt(TARGET, depsFor()).rows.find((row) => row.sourceHrid === BOOK_B);
        const some = computeGetIt(TARGET, depsFor({ heldOf: (h) => (h === BOOK_B ? 50 : 0) })).rows.find(
            (row) => row.sourceHrid === BOOK_B
        );
        const lots = computeGetIt(TARGET, depsFor({ heldOf: (h) => (h === BOOK_B ? 1e6 : 0) })).rows.find(
            (row) => row.sourceHrid === BOOK_B
        );
        // Book B needs 200 runs for 20; each held copy saves 500 − 360
        expect(some.heldUsed).toBe(50);
        expect(some.totalCost).toBeCloseTo(none.totalCost - 50 * 140, 6);
        expect(lots.heldUsed).toBeCloseTo(200, 9);
        expect(lots.totalCost).toBeCloseTo(none.totalCost - 200 * 140, 6);
    });

    test('a held source without a real bid is never free: no discount', () => {
        const prices = { ...PRICES, [BOOK_B]: { ask: 500 } };
        const row = computeGetIt(TARGET, depsFor({ heldOf: () => 99 }, prices)).rows.find(
            (r) => r.sourceHrid === BOOK_B
        );
        expect(row.heldDiscount).toBe(0);
    });

    test('a gold rate charges each source its time', () => {
        const free = computeGetIt(TARGET, depsFor());
        const paid = computeGetIt(TARGET, depsFor({ goldPerHour: 3_600_000 }));
        const a = paid.rows.find((row) => row.sourceHrid === BOOK_A);
        // 180 s per target (36 s an action, 0.2 a run) at 1000/s
        expect(a.timeCostPerUnit).toBeCloseTo(180000, 6);
        expect(a.effectiveCost).toBeCloseTo(free.rows.find((r) => r.sourceHrid === BOOK_A).costPerUnit + 180000, 6);
    });

    test('no real buy price for the target: costs still shown, savings null', () => {
        const prices = { ...PRICES, [TARGET]: {} };
        const found = computeGetIt(TARGET, depsFor({}, prices));
        expect(found.targetAsk).toBeNull();
        expect(found.buyCost).toBeNull();
        expect(found.rows).toHaveLength(2);
        expect(found.rows[0].savingPerUnit).toBeNull();
        expect(found.rows[0].netSaved).toBeNull();
    });

    test('sources priced only by an estimate are counted, not costed', () => {
        const prices = { ...PRICES, [BOOK_A]: {}, [BOOK_B]: {} };
        const found = computeGetIt(TARGET, depsFor({}, prices));
        expect(found.rows).toEqual([]);
        expect(found.unpricedSources).toBe(2);
    });

    test('runs are whole: the cost, copies, outputs and time are for whole runs, not a fraction of one', () => {
        // 0.06 target per run: 7 wanted is 116.67 expected runs, so 117 whole ones
        const deps = (want) => depsFor({ want, candidatesOf: (_type, hrid) => [run(hrid, { successRate: 0.6 })] });
        const frac = computeGetIt(TARGET, deps(7)).rows.find((row) => row.sourceHrid === BOOK_B);
        expect(Number.isInteger(frac.runs)).toBe(true);
        // Copies used and the cost follow the whole runs
        expect(frac.inputUnits).toBe(frac.runs * frac.inputPerRun);
        expect(frac.totalCost).toBeCloseTo(frac.made * frac.effectiveCost, 6);
        expect(frac.made).toBeGreaterThanOrEqual(7);
        expect(frac.made).toBeCloseTo(frac.runs * 0.06, 9);
        expect(frac.spend.input).toBe(frac.runs * 1 * 500);
        // A want that is already a whole number of runs is costed exactly as before
        const whole = computeGetIt(TARGET, deps(6)).rows.find((row) => row.sourceHrid === BOOK_B);
        expect(whole.runs).toBe(100);
        expect(whole.made).toBe(6);
        expect(whole.totalCost).toBeCloseTo(6 * whole.effectiveCost, 6);
        // One wanted still costs a whole run, never a sixth of one
        const one = computeGetIt(TARGET, deps(1)).rows.find((row) => row.sourceHrid === BOOK_B);
        expect(one.runs).toBe(17);
        expect(one.totalCost).toBeGreaterThan(1 * one.effectiveCost);
    });

    test('a run that makes far more than is wanted is credited for the spare ones at their sell price', () => {
        // 10 target per run and one wanted: the run's cost is for ten, and nine are left to sell
        const ten = { dropTable: [{ itemHrid: TARGET, dropRate: 1, minCount: 10, maxCount: 10 }] };
        const base = depsFor({ want: 1 });
        const details = (hrid) => {
            const item = base.getItemDetails(hrid);
            return hrid === BOOK_B
                ? { ...item, alchemyDetail: { ...item.alchemyDetail, transmuteDropTable: ten.dropTable } }
                : item;
        };
        const deps = {
            ...base,
            getItemDetails: details,
            candidatesOf: (_type, hrid) => [run(hrid, { successRate: 1 })],
        };
        const row = computeGetIt(TARGET, deps).rows.find((r) => r.sourceHrid === BOOK_B);
        expect(row.made).toBe(10);
        expect(row.surplusValue).toBeCloseTo(9 * base.sellOf(TARGET), 6);
        expect(row.netSaved).toBeCloseTo(base.askOf(TARGET) + row.surplusValue - row.totalCost, 6);
        expect(row.netSaved).toBeGreaterThan(0);
        // No sell price for the target: the saving is a floor, and says so
        const unsold = computeGetIt(TARGET, {
            ...deps,
            sellOf: (hrid) => (hrid === TARGET ? null : base.sellOf(hrid)),
        }).rows.find((r) => r.sourceHrid === BOOK_B);
        expect(unsold.surplusValue).toBe(0);
        expect(unsold.partlyUnpriced).toBe(true);
        expect(unsold.unpriced).toContain(TARGET);
    });

    test('no sources at all, and a want of 0', () => {
        expect(computeGetIt(TARGET, depsFor({ sources: [] })).rows).toEqual([]);
        const zero = computeGetIt(TARGET, depsFor({ want: 0 }));
        expect(zero.want).toBe(0);
        expect(zero.rows[0].runs).toBe(0);
        expect(zero.rows[0].netSaved).toBe(0);
    });
});

describe('computeUseIt', () => {
    const useDeps = (extra = {}) => ({
        ...depsFor(),
        actions: ['transmute', 'coinify'],
        candidatesOf: (type, hrid) =>
            type === 'coinify'
                ? [run(hrid, { dropRevenues: [{ itemHrid: '/items/coin', count: 5000 }] })]
                : [run(hrid)],
        ...extra,
    });

    test('market: bought at its buy price, every output sold after tax', () => {
        const found = computeUseIt(TARGET, useDeps({ modeOf: () => 'keep' }));
        const transmute = found.actions.find((a) => a.actionType === 'transmute');
        // Spend 10000 + 115; credit Frenzy 0.5 × 1620 + self 0.5 × 10000
        expect(transmute.market.netPerAction).toBeCloseTo(0.5 * 1620 + 5000 - 10115, 6);
        expect(transmute.market.netPerHour).toBeCloseTo(transmute.market.netPerAction * 100, 6);
        const coinify = found.actions.find((a) => a.actionType === 'coinify');
        expect(coinify.market.netPerAction).toBeCloseTo(5000 - 10115, 6);
    });

    test('choices: a held copy at its bid after tax, outputs by their modes', () => {
        const found = computeUseIt(TARGET, useDeps({ heldOf: () => 3, modeOf: () => 'keep' }));
        expect(found.ownBasis).toBe('held');
        const transmute = found.actions.find((a) => a.actionType === 'transmute');
        const input = 9000 * 0.9;
        // Frenzy kept at 2000; the self-return at the held value
        expect(transmute.choices.netPerAction).toBeCloseTo(0.5 * 2000 + 0.5 * input - (input + 115), 6);
        expect(transmute.choices.lines.find((l) => l.itemHrid === FRENZY).kept).toBe(true);
    });

    test('not held: choices are priced at the buy price; a gold rate above the figure is flagged', () => {
        const found = computeUseIt(TARGET, useDeps({ goldPerHour: 1e9 }));
        expect(found.ownBasis).toBe('bought');
        expect(found.actions.every((a) => a.belowGoldRate)).toBe(true);
    });

    test('the hourly figure is held to the supply: bought from the market, choices from the stock too', () => {
        // 100 coinifies an hour of one copy each, none returned: 100 copies an hour
        const asked = [];
        const supplyOf = (hrid, unitsPerHour, held) => {
            asked.push([hrid, unitsPerHour, held]);
            return { pace: 0.5, rare: false, label: 'buy-capped', detail: 'x' };
        };
        const gainful = { askOf: (hrid) => (hrid === TARGET ? 100 : (PRICES[hrid]?.ask ?? null)) };
        const plain = computeUseIt(TARGET, useDeps({ ...gainful, actions: ['coinify'] }));
        const capped = computeUseIt(TARGET, useDeps({ ...gainful, actions: ['coinify'], supplyOf }));
        const [action] = capped.actions;
        expect(action.market.netPerHour).toBeCloseTo(plain.actions[0].market.netPerHour * 0.5);
        expect(action.market.netPerAction).toBeCloseTo(plain.actions[0].market.netPerAction);
        expect(action.market.supply.label).toBe('buy-capped');
        expect(asked[0]).toEqual([TARGET, 100, 0]);
    });

    test('held copies are passed as supply for the choices only; a rare item has no hourly figure', () => {
        const asked = [];
        const supplyOf = (hrid, unitsPerHour, held) => {
            asked.push(held);
            return { pace: 0.001, rare: true, label: 'rarely sold', detail: 'x' };
        };
        const found = computeUseIt(
            TARGET,
            useDeps({
                sellOf: () => 100,
                heldOf: () => 7,
                goldPerHour: 1e9,
                actions: ['coinify'],
                supplyOf,
            })
        );
        const [action] = found.actions;
        expect(action.choices.netPerHour).toBeNull();
        expect(action.belowGoldRate).toBe(false);
        expect(asked).toContain(7);
    });

    test('copies held with no buy order for them are still copies to run through', () => {
        const asked = [];
        const supplyOf = (_hrid, _unitsPerHour, held) => {
            asked.push(held);
            return null;
        };
        const found = computeUseIt(
            TARGET,
            useDeps({
                askOf: (hrid) => (hrid === TARGET ? 100 : (PRICES[hrid]?.ask ?? null)),
                sellOf: () => null,
                heldOf: () => 7,
                actions: ['coinify'],
                supplyOf,
            })
        );
        // Priced at the buy price, the seven held counted; Buy & sell counts none
        expect(found.ownBasis).toBe('bought');
        expect(asked).toEqual([7, 0]);
    });

    test('a loss is not scaled by supply', () => {
        const supplyOf = () => ({ pace: 0.5, rare: true, label: 'rarely sold', detail: 'x' });
        const found = computeUseIt(TARGET, useDeps({ actions: ['coinify'], supplyOf }));
        expect(found.actions[0].market.netPerHour).toBeCloseTo((5000 - 10115) * 100);
        expect(found.actions[0].market.supply).toBeUndefined();
    });

    test('no price at all for the item: no figures, no zeros', () => {
        const prices = { ...PRICES, [TARGET]: {} };
        const found = computeUseIt(TARGET, { ...useDeps(), askOf: () => null, sellOf: () => null });
        expect(found.ownBasis).toBeNull();
        expect(found.actions[0].market).toBeNull();
        expect(found.actions[0].choices).toBeNull();
        expect(prices[TARGET].ask).toBeUndefined();
    });

    test('an item with no alchemy action has no rows', () => {
        expect(computeUseIt(GEAR, useDeps({ actions: [] })).actions).toEqual([]);
    });
});

describe('spendBreakdown', () => {
    test('splits a run into input, coins, catalyst and tea', () => {
        expect(spendBreakdown(run(GEAR), 10, 5000)).toEqual({ input: 50000, coins: 1000, catalyst: 100, tea: 50 });
    });
});

describe('the live lookup', () => {
    test('says the character is not loaded before game data is in', async () => {
        expect(await alchemyLookup.lookup(TARGET, { want: 1 })).toEqual({ status: 'notLoaded', itemHrid: TARGET });
        expect(alchemyLookup.searchItems('pro')).toEqual([]);
        expect(alchemyLookup.resolveItem('Provoke')).toBeNull();
    });
});
