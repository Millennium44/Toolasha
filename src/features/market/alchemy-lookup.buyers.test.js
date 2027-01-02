/**
 * The Lookup needs real buyers: a route or action whose sales nobody would pay near the asking price for ranks after
 * those with buyers, and every figure and automatic choice stays as it was.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({ asks: {}, bids: {}, mode: 'hybrid', gameMode: 'standard', books: {} }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (k) => k !== 'ironCow_enabled', getSettingValue: (_k, f) => f },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => null,
        getItemDetails: () => null,
        getCurrentCharacterId: () => null,
        getCurrentCharacterGameMode: () => world.gameMode,
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        lastFetchTimestamp: 1,
        getPrice: (hrid) => ({ ask: world.asks[hrid] ?? null, bid: world.bids[hrid] ?? null }),
    },
}));
vi.mock('./alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: (_context, side) => (side === 'sell' && world.mode === 'conservative' ? 'bid' : 'ask'),
    getItemPriceInfo: (hrid) => {
        const price = (world.mode === 'conservative' ? world.bids : world.asks)[hrid] ?? null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
    withProfitPricingMode: (_mode, fn) => fn(),
}));
// A flat 10% tax keeps the arithmetic readable
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * 0.9,
    calculateValueAfterTax: (value) => value * 0.9,
    calculateActionsPerHour: () => 0,
    calculateTeaCostsPerHour: () => ({ totalCostPerHour: 0 }),
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteBookValue: (hrid) => world.books[hrid] ?? null,
}));

const { computeGetIt, computeUseIt } = await import('./alchemy-lookup.js');
const { saleBuyers } = await import('../../utils/alchemy-buyers.js');

const TARGET = '/items/target';
const CHEAP = '/items/cheap';
const FAIR = '/items/fair';
const GEM = '/items/gem';
const DUST = '/items/dust';
const drop = (itemHrid, dropRate) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 });
let items;

const run = (itemHrid) => ({
    itemHrid,
    actionsPerHour: 100,
    successRate: 1,
    requirementCosts: [{ itemHrid, count: 1 }],
    catalystCostPerHour: 0,
    totalTeaCostPerHour: 0,
    dropRevenues: [],
});
const deps = (extra = {}) => ({
    getItemDetails: (hrid) => items[hrid] ?? null,
    askOf: (hrid) => world.asks[hrid] ?? null,
    sellOf: (hrid) => (world.asks[hrid] == null ? null : world.asks[hrid] * 0.9),
    candidatesOf: (_type, hrid) => [run(hrid)],
    modeOf: () => 'auto',
    goldPerHour: 1000,
    buyers: saleBuyers(),
    ...extra,
});
const getIt = (extra = {}) =>
    computeGetIt(
        TARGET,
        deps({
            sources: [CHEAP, FAIR].map((sourceHrid) => ({ sourceHrid, actionType: 'transmute' })),
            want: 10,
            ...extra,
        })
    );
const useIt = (itemHrid, actions = ['transmute'], extra = {}) => computeUseIt(itemHrid, deps({ actions, ...extra }));

beforeEach(() => {
    world.mode = 'hybrid';
    world.gameMode = 'standard';
    world.books = {};
    // Cheap makes Dust beside the target, Fair makes Gem; both cost the same
    items = {
        [CHEAP]: { alchemyDetail: { transmuteDropTable: [drop(TARGET, 0.5), drop(DUST, 0.5)] } },
        [FAIR]: { alchemyDetail: { transmuteDropTable: [drop(TARGET, 0.5), drop(GEM, 0.5)] } },
    };
    world.asks = { [TARGET]: 10_000, [CHEAP]: 8000, [FAIR]: 8000, [DUST]: 90_000, [GEM]: 9000 };
    world.bids = { [TARGET]: 9500, [CHEAP]: 7000, [FAIR]: 7000, [GEM]: 8000 };
});

describe('GET IT', () => {
    test('a route saving more on side outputs nobody buys comes after one with buyers, its figure unchanged', () => {
        const { rows } = getIt();
        expect(rows.map((row) => row.sourceHrid)).toEqual([FAIR, CHEAP]);
        expect(rows.map((row) => row.backed)).toEqual([true, false]);
        expect(rows[1].buyersPay).toBe(0);
        const before = getIt({ buyers: null }).rows;
        expect(before.map((row) => row.sourceHrid)).toEqual([CHEAP, FAIR]);
        expect(rows[1].netSaved).toBe(before[0].netSaved);
        expect(rows[0].netSaved).toBe(before[1].netSaved);
    });

    test('says what a route saves with its side outputs and surplus sold to buyers', () => {
        world.bids[DUST] = 50_000;
        const [fair, cheap] = getIt().rows;
        // 20 runs for 10: 10 Dust an order, listed at 90,000 and bid at 50,000
        expect(cheap.savedToBuyers).toBeCloseTo(cheap.netSaved - 10 * 40_000 * 0.9, 6);
        expect(fair.savedToBuyers).toBeCloseTo(fair.netSaved - 10 * 1000 * 0.9, 6);
        expect(getIt({ buyers: null }).rows[0].savedToBuyers).toBeNull();
    });

    test('a rarely sold source keeps its own mark, and comes last within its buyers group', () => {
        const rare = { rare: true, label: 'rarely sold' };
        const order = (...scarce) =>
            getIt({ supplyOf: (hrid) => (scarce.includes(hrid) ? rare : null) }).rows.map((row) => [
                row.sourceHrid,
                row.backed,
                row.supply?.label ?? null,
            ]);
        // Real buyers go first even on a rarely sold source
        expect(order(FAIR)).toEqual([
            [FAIR, true, 'rarely sold'],
            [CHEAP, false, null],
        ]);
        expect(order(CHEAP)).toEqual([
            [FAIR, true, null],
            [CHEAP, false, 'rarely sold'],
        ]);
        world.bids[DUST] = 80_000;
        expect(order(CHEAP)).toEqual([
            [FAIR, true, null],
            [CHEAP, true, 'rarely sold'],
        ]);
    });

    test('a route that loses against buying does not climb over one that saves for having buyers', () => {
        world.asks[FAIR] = 90_000;
        expect(getIt().rows.map((row) => row.sourceHrid)).toEqual([CHEAP, FAIR]);
    });

    test('side outputs kept need no buyer', () => {
        expect(getIt({ modeOf: () => 'keep' }).rows.map((row) => row.sourceHrid)).toEqual([CHEAP, FAIR]);
    });

    test('selling instantly and Iron Cow: no rule', () => {
        world.bids[DUST] = 100;
        for (const change of [() => (world.mode = 'conservative'), () => (world.gameMode = 'ironcow')]) {
            world.mode = 'hybrid';
            change();
            expect(getIt().rows.every((row) => row.backed)).toBe(true);
        }
    });
});

describe('USE IT', () => {
    test('an action nobody buys from comes after one somebody does, whatever it earns', () => {
        items[CHEAP].alchemyDetail.decomposeItems = [{ itemHrid: GEM, count: 1 }];
        items[CHEAP].alchemyDetail.transmuteDropTable = [drop(DUST, 1)];
        const { actions } = useIt(CHEAP, ['transmute', 'decompose']);
        expect(actions.map((action) => action.actionType)).toEqual(['decompose', 'transmute']);
        expect(actions[1].market).toMatchObject({ backed: false, buyersPay: 0 });
        expect(actions[1].market.netPerHour).toBeGreaterThan(actions[0].market.netPerHour);
        // An offer that comes later is seen by the next lookup
        world.bids[DUST] = 80_000;
        expect(useIt(CHEAP, ['transmute', 'decompose']).actions[0].actionType).toBe('transmute');
    });

    test('an action that loses comes last, with buyers or without', () => {
        items[CHEAP].alchemyDetail.decomposeItems = [{ itemHrid: GEM, count: 1 }];
        items[CHEAP].alchemyDetail.transmuteDropTable = [drop(DUST, 1)];
        // Gem has buyers, but selling it no longer pays for the copy
        world.asks[GEM] = 2000;
        world.bids[GEM] = 1900;
        const { actions } = useIt(CHEAP, ['decompose', 'transmute']);
        expect(actions.map(({ actionType, market }) => [actionType, market.backed])).toEqual([
            ['transmute', false],
            ['decompose', true],
        ]);
        expect(actions[1].market.netPerHour).toBeLessThan(0);
        // No rule, nothing moved
        const plain = useIt(CHEAP, ['decompose', 'transmute'], { buyers: null }).actions;
        expect(plain.map((action) => action.actionType)).toEqual(['decompose', 'transmute']);
    });

    describe('an output on auto', () => {
        const dust = (extra) => useIt(CHEAP, ['transmute'], extra).actions[0].choices;
        const line = (figure) => figure.lines.find((entry) => entry.itemHrid === DUST);
        beforeEach(() => {
            items[CHEAP].alchemyDetail.transmuteDropTable = [drop(DUST, 1)];
            // Sells for 81,000 after tax at the asking price; 40,000 transmuted again
            world.books[DUST] = { sell: 81_000, retransmute: 40_000, hours: 0, partial: false };
        });

        test('is credited at the better of its listing and retransmuting, buyers or not, and marked', () => {
            for (const bid of [undefined, 50_000]) {
                world.bids[DUST] = bid;
                expect(line(dust()).retransmuted).toBeUndefined();
                expect(line(dust()).value).toBe(81_000);
                expect(dust()).toMatchObject({ backed: false, buyersPay: bid ?? 0 });
                // The same figures as without the rule
                const plain = dust({ buyers: null });
                expect(dust().netPerAction).toBe(plain.netPerAction);
                expect(dust().netPerHour).toBe(plain.netPerHour);
            }
            world.bids[DUST] = 70_000;
            expect(dust().backed).toBe(true);
        });

        test('retransmuted where that is worth more, but sold when that earns more an hour, buyers or not', () => {
            world.books[DUST] = { sell: 81_000, retransmute: 82_000, hours: 1, partial: false };
            expect(line(dust()).retransmuted).toBeUndefined();
            expect(dust().netPerHour).toBe(dust({ buyers: null }).netPerHour);
            world.books[DUST].hours = 0;
            expect(line(dust()).retransmuted).toBe(true);
            expect(dust().backed).toBe(true);
        });

        test('retransmuted, it needs buyers for what the retransmute sells', () => {
            const sells = [{ itemHrid: GEM, unitsPerHour: 10, sellValue: 8100 }];
            world.books[DUST] = { sell: 81_000, retransmute: 82_000, hours: 0, partial: false, sells };
            // Gem lists at 9,000 and is bid at 8,000
            expect(line(dust()).retransmuted).toBe(true);
            expect(dust()).toMatchObject({ backed: true, buyersPay: 80_000 });
            world.bids[GEM] = 1000;
            expect(dust()).toMatchObject({ backed: false, buyersPay: 10_000 });
            expect(dust().netPerAction).toBe(dust({ buyers: null }).netPerAction);
        });

        test("the player's own Sell stands, and is marked", () => {
            const figure = dust({ modeOf: () => 'sell' });
            expect(line(figure).retransmuted).toBeUndefined();
            expect(figure.backed).toBe(false);
        });
    });
});
