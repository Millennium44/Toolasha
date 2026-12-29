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
    reads: 0,
    custom: {},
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
        getInitClientData: () => ({ itemDetailMap: world.items, openableLootDropMap: world.crates }),
        getItemDetails: (hrid) => world.items[hrid] ?? null,
        getCurrentCharacterGameMode: () => world.gameMode,
    },
}));
vi.mock('../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid, level = 0, options = {}) => {
            world.reads += 1;
            const entry = world.book[level ? `${hrid}+${level}` : hrid];
            // A price moved into the tradable range is what a plain read answers; the order itself is `standing`
            return entry ? { ask: entry.ask, bid: options.standing ? entry.bid : (entry.moved ?? entry.bid) } : null;
        },
    },
}));

const { alchemyBacking, buyersText, linesBacking, resultBacking, saleBuyers, savingTier } =
    await import('./alchemy-buyers.js');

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
    world.items = { [IN]: { name: 'In' }, [A]: { name: 'A' }, [B]: { name: 'B' } };
    world.reads = 0;
    world.custom = {};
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

    test('an output with no sell offer counts on neither side; one with no buy offer counts as nothing', () => {
        world.book['/items/c'] = { ask: null, bid: 1_000_000 };
        expect(resultBacking(result('decompose', [drop(A, 1), drop('/items/c', 1)]), saleBuyers()).backed).toBe(false);
        world.book['/items/c'] = { ask: 300, bid: null };
        // 900 of 1,300 is 69%
        expect(resultBacking(result('decompose', [drop(B, 1), drop('/items/c', 1)]), saleBuyers()).backed).toBe(false);
        world.book['/items/c'].ask = 280;
        expect(resultBacking(result('decompose', [drop(B, 1), drop('/items/c', 1)]), saleBuyers()).backed).toBe(true);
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

    test("the calculator's own listing price spares the read, except where its row cannot vouch for one", () => {
        const sold = (extra, estimatedOutputs = []) =>
            resultBacking(
                result('decompose', [drop(B, 100, { price: 1000, ...extra })], { estimatedOutputs }),
                saleBuyers()
            );
        const reads = (...args) => {
            world.reads = 0;
            sold(...args);
            return world.reads;
        };
        // The buy offer alone, against the listing and the buy offer
        expect(reads({})).toBe(1);
        expect(reads({}, [B])).toBe(2);
        expect(sold({}).backed).toBe(true);
        // No sell offer: an estimate, a bonus drop or a shop's value is no listing, so nothing is judged by it
        world.book[B] = { ask: null, bid: 1 };
        for (const args of [[{}, [B]], [{ isEssence: true }], [{ isRare: true }], [{ isShopValued: true }]]) {
            expect(sold(...args)).toEqual({ backed: true, buyersPay: 0 });
        }
        // Nor is the price the player typed in
        world.custom[B] = 1000;
        expect(sold({})).toEqual({ backed: true, buyersPay: 0 });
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

    test('a kept or retransmuted output and the item wanted are not sold, and count in full', () => {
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
