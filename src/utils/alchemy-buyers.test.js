/**
 * The one rule for a sale nobody would pay near its asking price: what counts as sold, and that the calculator's own
 * output list and the item's drop table are judged alike.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const world = vi.hoisted(() => ({
    book: {},
    mode: 'hybrid',
    gameMode: 'standard',
    items: {},
    crates: {},
    shop: {},
    reads: 0,
    custom: {},
    loaded: true,
}));

vi.mock('../core/config.js', () => ({
    default: {
        getSetting: () => false,
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? world.mode : fallback),
    },
}));
vi.mock('../features/settings/custom-price-overrides.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getCustomPrice: (hrid, _level, side) => (side === 'sell' ? (world.custom[hrid] ?? null) : null),
}));
vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: world.items,
            openableLootDropMap: world.crates,
            labyrinthShopItemDetailMap: world.shop,
        }),
        getItemDetails: (hrid) => world.items[hrid] ?? null,
        getCurrentCharacterGameMode: () => world.gameMode,
    },
}));
vi.mock('../api/marketplace.js', () => ({
    default: {
        isLoaded: () => world.loaded,
        getPrice: (hrid, level = 0, options = {}) => {
            world.reads += 1;
            const entry = world.book[level ? `${hrid}+${level}` : hrid];
            // A price moved into the tradable range is what a plain read answers; the order itself is `standing`
            return entry ? { ask: entry.ask, bid: options.standing ? entry.bid : (entry.moved ?? entry.bid) } : null;
        },
    },
}));

const {
    alchemyBacking,
    buyersText,
    linesBacking,
    linesShortfall,
    profitToBuyers,
    resultBacking,
    saleBuyers,
    savingTier,
} = await import('./alchemy-buyers.js');

const A = '/items/a';
const B = '/items/b';
const CRATE = '/items/crate';
const IN = '/items/in';

const result = (actionType, dropRevenues, extra = {}) => ({
    actionType,
    itemHrid: IN,
    actionsPerHour: 100,
    successRate: 1,
    requirementCosts: [{ itemHrid: IN, count: 2 }],
    dropRevenues,
    ...extra,
});
const drop = (itemHrid, dropsPerHour, extra = {}) => ({ itemHrid, dropsPerHour, ...extra });

beforeEach(() => {
    world.mode = 'hybrid';
    world.gameMode = 'standard';
    world.book = { [A]: { ask: 1000, bid: 100 }, [B]: { ask: 1000, bid: 900 } };
    world.crates = {};
    world.shop = {};
    world.items = { [IN]: { name: 'In' }, [A]: { name: 'A' }, [B]: { name: 'B' } };
    world.reads = 0;
    world.custom = {};
    world.loaded = true;
});

describe('what a calculator result sells', () => {
    test('is judged as its drop table is, a returned input, a duplicate row and a bonus drop included', () => {
        world.items[IN].alchemyDetail = {
            transmuteDropTable: [
                { itemHrid: A, dropRate: 0.2, minCount: 1, maxCount: 3 },
                { itemHrid: A, dropRate: 0.1, minCount: 1, maxCount: 1 },
                { itemHrid: B, dropRate: 0.5, minCount: 1, maxCount: 1 },
                { itemHrid: IN, dropRate: 0.2, minCount: 1, maxCount: 1 },
            ],
        };
        world.book[IN] = { ask: 1_000_000, bid: 1_000_000 };
        // Two copies an action, so 200 rolls an hour
        const run = result('transmute', [
            drop(A, 80),
            drop(A, 20),
            drop(B, 100),
            drop(IN, 40, { isSelfReturn: true }),
            drop(B, 30, { isEssence: true }),
        ]);
        const buyers = saleBuyers();
        const table = alchemyBacking('transmute', run, world.items[IN], buyers);
        const list = resultBacking(run, buyers);
        expect(list.backed).toBe(table.backed);
        expect(list.buyersPay).toBeCloseTo(table.buyersPay, 6);
        // (100 x 100 + 130 x 900) / 200 copies
        expect(list.buyersPay).toBeCloseTo(635, 6);
        // 127,000 of 230,000 is 55%
        expect(list.backed).toBe(false);
    });

    test('an output counts at what the figure credits it with, whatever stands on the book', () => {
        const C = '/items/c';
        const judge = (...drops) => resultBacking(result('decompose', drops), saleBuyers());
        // Neither offer: the calculator credits its usual value, which nobody pays
        world.book[C] = { ask: null, bid: null };
        expect(judge(drop(C, 100, { price: 1_000_000 }))).toEqual({ backed: false, buyersPay: 0 });
        // Beside an output with buyers it still has to be covered
        expect(judge(drop(B, 1, { price: 1000 }), drop(C, 1, { price: 300 })).backed).toBe(false);
        expect(judge(drop(B, 1, { price: 1000 }), drop(C, 1, { price: 280 })).backed).toBe(true);
        // No sell offer and a real buy offer: that offer counts, and covers for a poor one on a small output
        world.book[C].bid = 950_000;
        expect(judge(drop(C, 1, { price: 1_000_000 }), drop(A, 1, { price: 1000, isEssence: true })).backed).toBe(true);
    });

    test('a buy offer for an output the calculator could not price counts too', () => {
        world.items[IN].alchemyDetail = { decomposeItems: [{ itemHrid: '/items/c', count: 2 }] };
        world.book['/items/c'] = { ask: null, bid: 5000 };
        const run = (actionType) =>
            result(actionType, [drop(A, 100, { price: 1000 })], { unpricedOutputs: ['/items/c'] });
        // 100 for A and 2 x 2 x 5,000, over two input copies
        expect(resultBacking(run('decompose'), saleBuyers())).toEqual({ backed: true, buyersPay: 10_050 });
        // The item's decompose list says nothing about another action
        expect(resultBacking(run('coinify'), saleBuyers()).backed).toBe(false);
    });

    test('an untradable cape is never sold, so its assumed value needs no buyer', () => {
        const CAPE = '/items/cape';
        const run = result('unrefine', [drop(CAPE, 100, { price: 5_000_000, revenuePerHour: 500_000_000 })], {
            profitPerHour: 7,
            assumedCapes: [{ itemHrid: CAPE, enhancementLevel: 0, value: 5_000_000 }],
        });
        expect(resultBacking(run, saleBuyers()).backed).toBe(true);
        expect(profitToBuyers(run, saleBuyers())).toBe(7);
        expect(resultBacking({ ...run, assumedCapes: [] }, saleBuyers()).backed).toBe(false);
    });

    test("a token's buyers are the best offer a token across its shop, not the offer for its best listing", () => {
        const sold = (itemHrid, count, outputCount) => ({ itemHrid, outputCount, cost: { count } });
        // Worth 50 a token through A, which lists for 1,000; nobody bids near that
        world.shop = { a: sold(A, 20) };
        const run = result('decompose', [drop('/items/token', 100, { price: 50, isShopValued: true })], {
            shopValuedOutputs: [{ itemHrid: '/items/token', valuePerUnit: 50, sourceItemHrid: A }],
        });
        expect(resultBacking(run, saleBuyers())).toEqual({ backed: false, buyersPay: 2.5 });
        // B lists for 45 a token and somebody pays 40.5 a token for it
        world.shop.b = sold(B, 40, 2);
        world.book[B] = { ask: 900, bid: 810 };
        expect(resultBacking(run, saleBuyers())).toEqual({ backed: true, buyersPay: 20.25 });
        world.shop = {};
        expect(resultBacking(run, saleBuyers())).toEqual({ backed: false, buyersPay: 0 });
    });

    test('prices not loaded yet say nothing about buyers', () => {
        world.loaded = false;
        world.book = {};
        expect(saleBuyers()).toBeNull();
        expect(resultBacking(result('decompose', [drop(A, 100, { price: 1000 })]), saleBuyers()).backed).toBe(true);
    });

    test('a price moved into the tradable range is no offer', () => {
        world.book[B] = { ask: 1000, bid: null, moved: 900 };
        const { backed, buyersPay } = resultBacking(result('decompose', [drop(B, 100)]), saleBuyers());
        expect(backed).toBe(false);
        expect(buyersPay).toBe(0);
    });

    test('coins need no buyer, and a crate is worth its contents on each side', () => {
        expect(resultBacking(result('coinify', [drop('/items/coin', 5000)]), saleBuyers()).backed).toBe(true);
        world.items[CRATE] = { name: 'Crate', isOpenable: true };
        world.crates[CRATE] = [{ itemHrid: A, dropRate: 1, minCount: 1, maxCount: 1 }];
        expect(resultBacking(result('coinify', [drop(CRATE, 1)]), saleBuyers()).backed).toBe(false);
        world.book[A].bid = 800;
        expect(resultBacking(result('coinify', [drop(CRATE, 1)]), saleBuyers()).backed).toBe(true);
    });

    test('an unrefined copy is judged at its own level', () => {
        world.book[`${A}+5`] = { ask: 9000, bid: 8000 };
        const run = result('unrefine', [drop(A, 100, { enhancementLevel: 5 })]);
        expect(resultBacking(run, saleBuyers())).toEqual({ backed: true, buyersPay: 4000 });
        world.book[`${A}+5`].bid = 1000;
        expect(resultBacking(run, saleBuyers()).backed).toBe(false);
    });

    test('nothing is said when nothing is sold on the market', () => {
        const run = result('decompose', [drop(A, 100)]);
        expect(resultBacking(run, saleBuyers()).backed).toBe(false);
        // The personal-use switch
        expect(resultBacking({ ...run, excludeSellTax: true }, saleBuyers()).backed).toBe(true);
        for (const mode of ['conservative', 'patientBuy']) {
            world.mode = mode;
            expect(saleBuyers()).toBeNull();
        }
        world.mode = 'hybrid';
        world.gameMode = 'ironcow';
        expect(saleBuyers()).toBeNull();
        expect(resultBacking(run, null).backed).toBe(true);
    });

    test("the calculator's own price spares the read, a typed one included", () => {
        const sold = (extra) => resultBacking(result('decompose', [drop(B, 100, extra)]), saleBuyers());
        world.reads = 0;
        // The buy offer alone
        expect(sold({ price: 1000 }).backed).toBe(true);
        expect(world.reads).toBe(1);
        // Typed far above what anybody pays
        world.custom[B] = 5000;
        expect(sold({ price: 5000 }).backed).toBe(false);
    });

    test('sold straight to buyers: every output at its buy offer after tax, one nobody bids on at nothing', () => {
        const run = result(
            'decompose',
            [
                drop(A, 100, { price: 1000, revenuePerHour: 96_000 }),
                drop(B, 100, { price: 1000, revenuePerHour: 96_000 }),
                drop('/items/coin', 500, { price: 1, revenuePerHour: 500 }),
                drop('/items/c', 10, { price: 700, revenuePerHour: 6720 }),
                drop(IN, 10, { isSelfReturn: true, price: 9, revenuePerHour: 80 }),
            ],
            { profitPerHour: 150_000 }
        );
        // 96 and 864 a copy in place of 960 each, and nothing for the last one
        expect(profitToBuyers(run, saleBuyers())).toBe(150_000 - 86_400 - 9600 - 6720);
        expect(profitToBuyers(run, null)).toBeNull();
    });

    test('each price is read once a pass, and a new pass sees a moved offer', () => {
        const run = result('decompose', [drop(A, 100)]);
        const buyers = saleBuyers();
        resultBacking(run, buyers);
        const { reads } = world;
        resultBacking(run, buyers);
        expect(world.reads).toBe(reads);
        world.book[A].bid = 900;
        expect(resultBacking(run, saleBuyers()).backed).toBe(true);
    });
});

describe('a list of outputs with choices', () => {
    const judge = (...lines) => linesBacking(lines, saleBuyers(), 1);

    test('a kept output, a retransmuted one with no sales known and the item wanted count in full', () => {
        expect(judge({ itemHrid: A, units: 1, role: 'output' }).backed).toBe(false);
        for (const how of [{ kept: true }, { retransmuted: true }, { role: 'target' }]) {
            expect(judge({ itemHrid: A, units: 1, role: 'output', value: 1000, ...how })).toEqual({
                backed: true,
                buyersPay: 0,
            });
        }
        // 5,000 kept covers for 1,000 sold at 100; 1,000 kept does not
        const sold = { itemHrid: A, units: 1, role: 'output' };
        expect(judge({ itemHrid: B, units: 1, kept: true, value: 5000 }, sold).backed).toBe(true);
        expect(judge({ itemHrid: B, units: 1, kept: true, value: 1000 }, sold).backed).toBe(false);
    });

    test('a retransmuted output is judged by what its copies end up sold as', () => {
        // One copy becomes half an A, listed at 1,000, half a B and a coin or two
        const sells = [
            { itemHrid: A, unitsPerHour: 0.5, sellValue: 960 },
            { itemHrid: B, unitsPerHour: 0.5, sellValue: 960 },
        ];
        const line = { itemHrid: '/items/c', units: 2, role: 'output', value: 1500, retransmuted: true, sells };
        // 100 and 900 for 1,000 each
        expect(judge(line)).toEqual({ backed: false, buyersPay: 1000 });
        expect(judge({ ...line, role: 'self', kept: false }).backed).toBe(false);
        expect(linesShortfall([line], saleBuyers())).toBeCloseTo(960 - 96 + (960 - 864), 6);
        world.book[A].bid = 500;
        expect(judge(line)).toEqual({ backed: true, buyersPay: 1400 });
        // Nothing of it is sold in the end
        expect(judge({ ...line, sells: [] })).toEqual({ backed: true, buyersPay: 0 });
    });

    test('the shortfall is what the sold lines would lose at the buy offers', () => {
        const short = (...lines) => linesShortfall(lines, saleBuyers());
        expect(short({ itemHrid: A, units: 10, value: 9600 })).toBe(9600 - 960);
        expect(short({ itemHrid: A, units: 10, value: 9600, kept: true })).toBe(0);
        // No listing, so it counted as nothing: its buy offer is a gain
        world.book[A].ask = null;
        expect(short({ itemHrid: A, units: 10, value: 0 })).toBe(-960);
        expect(linesShortfall([], null)).toBeNull();
    });

    test('an output the figure counts as nothing, for want of a listing, never covers for another', () => {
        world.book['/items/c'] = { ask: null, bid: 1_000_000 };
        const figure = judge({ itemHrid: A, units: 1, value: 960 }, { itemHrid: '/items/c', units: 1, value: 0 });
        expect(figure).toEqual({ backed: false, buyersPay: 100 });
    });

    test('an ignored output and a returned copy count on neither side; a returned copy the player sells does', () => {
        const sold = { itemHrid: B, units: 1, role: 'output' };
        expect(judge(sold, { itemHrid: A, units: 9, ignored: true }).backed).toBe(true);
        expect(judge(sold, { itemHrid: A, units: 9, role: 'self', value: 9000 }).backed).toBe(true);
        expect(judge(sold, { itemHrid: A, units: 9, role: 'self', kept: false, value: 9000 }).backed).toBe(false);
    });
});

test('the note uses the tooltip words, and is empty for a covered figure', () => {
    expect(buyersText({ backed: false, buyersPay: 1_200_000 })).toBe('buyers pay 1.20M/unit');
    expect(buyersText({ backed: false, buyersPay: 0 })).toBe('no buy offers');
    expect(buyersText({ backed: true, buyersPay: 5 })).toBe('');
    expect(buyersText(null)).toBe('');
});

test('savings with buyers come first, then those at the asking price, then losses, then no figure', () => {
    const rows = [
        { netSaved: null, backed: true },
        { netSaved: -5, backed: true },
        { netSaved: 9, backed: false },
        { netSaved: 1, backed: true },
    ];
    expect(rows.map((row) => savingTier(row, true))).toEqual([3, 2, 1, 0]);
    expect(rows.map((row) => savingTier(row, false))).toEqual([0, 0, 1, 0]);
});
