/** @vitest-environment happy-dom
 *
 * What Bulk Sell does with an order book while the game has its price ranges off, on the real band module: every
 * bid can be sold into, so the player is kept out of the ones nobody would mean to take.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    buildEnhancedOrderBooksNoRanges,
    buildOrderBooksNoRanges,
    buildOrderBooksUpdated,
} from '../../__fixtures__/wire/market.js';

const CHEESE = '/items/cheese';
const MILK = '/items/milk';
const SPEAR = '/items/furious_spear_refined';

const settings = vi.hoisted(() => ({}));
const game = vi.hoisted(() => ({ handlers: new Map(), details: {} }));
const opened = vi.hoisted(() => []);
/** Whether the game shows no Sell button to insta-sell with */
const instant = vi.hoisted(() => ({ missing: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => settings[key],
        getSettingValue: (key, fallback) => settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: (event, handler) => game.handlers.set(event, handler),
        off: () => {},
        getMarketItemValues: () => ({
            marketValuesVersion: 1,
            marketItemValues: { [CHEESE]: { 0: 1000 }, [MILK]: { 0: 50 } },
        }),
        getItemDetails: () => null,
        getInitClientData: () => ({ itemDetailMap: game.details }),
        getInventory: () => [],
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'char',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, register: () => () => {} } }));
vi.mock('../../core/storage.js', () => ({ default: { get: async () => null, set: async () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../inventory/watchlist.js', () => ({ watchlistEntries: () => [] }));
vi.mock('../inventory/custom-tabs/custom-tabs-data.js', () => ({
    loadConfig: async () => ({ tabs: [] }),
    findTab: () => null,
    collectTabItems: () => new Set(),
    collectItemsAboveTab: () => new Set(),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [], whenReady: async () => true },
}));
vi.mock('../../utils/material-calculator.js', () => ({ calculateQueuedMaterialsForAction: () => new Map() }));
vi.mock('../../utils/inventory-reservations.js', () => ({
    ensureReservationsLoaded: async () => {},
    reservationsReadable: () => true,
    reservedElsewhere: () => 0,
}));
vi.mock('./marketplace-shortcuts.js', () => ({
    default: {
        clickInstantActionButton: (label) => {
            opened.push(`now:${label}`);
            return instant.missing ? Promise.reject(new Error('Timeout')) : new Promise(() => {});
        },
        clickListingButton: (label) => {
            opened.push(`list:${label}`);
            return Promise.resolve();
        },
        findQuantityInput: () => null,
    },
}));

const { default: bulkSell } = await import('./bulk-sell-assistant.js');
const { setTradedAverageSource, _resetMarketValues } = await import('../../utils/market-values.js');

const arrive = (message) => game.handlers.get('market_item_order_books_updated')(message);
const milkBook = () => buildOrderBooksNoRanges().marketItemOrderBooks.orderBooks[0];
const book = (asks, bids) => ({
    asks: asks.map(([price, quantity]) => ({ price, quantity })),
    bids: bids.map(([price, quantity]) => ({ price, quantity })),
});

beforeEach(() => {
    for (const key of ['SupplyRatio', 'QueueDays', 'MinListingValue', 'MaxSpreadPct', 'MinPatientPremium']) {
        settings[`market_bulkSell${key}`] = 0;
    }
    settings.market_bulkSellVendorCheck = false;
    game.details = {};
    opened.length = 0;
    instant.missing = false;
    bulkSell.state = 'preparing';
    bulkSell._opSeq = 1;
    bulkSell.queue = [];
    bulkSell.current = { itemHrid: MILK, enhancementLevel: 0, count: 5 };
});
afterEach(() => {
    bulkSell.state = 'idle';
    bulkSell.current = null;
    _resetMarketValues();
});

describe('Bulk Sell while the price ranges are off', () => {
    test('a bid outside the old guess is sold into, with no word about a range', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        // On a guess of 40 to 60 around 50 the 72 bid was "above the tradable range"
        const { decision } = bulkSell._evaluateBook(milkBook());
        expect(decision.warning).toMatch(/above the tradable range/);

        arrive(buildOrderBooksNoRanges());
        const off = bulkSell._evaluateBook(milkBook());
        expect(off.decision).toMatchObject({ insta: true, price: 72 });
        expect(off.decision.warning).toBeUndefined();
    });

    test('a real low bid counts, where the old guess would have thrown it out', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        bulkSell.current.itemHrid = CHEESE;
        const falling = book([[700, 10]], [[650, 100]]);
        expect(bulkSell._evaluateBook(falling).insta).toBe(false);
        arrive(buildOrderBooksNoRanges());
        expect(bulkSell._evaluateBook(falling).decision).toMatchObject({ insta: true, price: 650 });
    });

    test('an ask above the old guess is what a listing goes in at', () => {
        arrive(buildOrderBooksNoRanges());
        expect(bulkSell._evaluateBook(milkBook()).decision).toMatchObject({ insta: false, price: 84 });
        bulkSell._decideAndOpen(milkBook());
        expect(opened).toEqual(['list:+ New Sell Listing']);
    });

    test('a bid at a sliver of the usual price is never sold into, and the walk down the book stops above it', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 50 };
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        expect(bulkSell._evaluateBook(book([[1050, 10]], [[1, 1000]])).insta).toBe(false);

        const walked = bulkSell._evaluateBook(
            book(
                [[1050, 10]],
                [
                    [990, 10],
                    [900, 10],
                    [1, 1000],
                ]
            )
        );
        expect(walked.decision).toMatchObject({ insta: true, price: 900 });
        expect(walked.decision.reason).toContain('book still short');
    });

    test('only such bids and no asks: skipped, and the reason says why', () => {
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 50 };
        const skip = vi.spyOn(bulkSell, '_skip').mockImplementation(() => {});
        arrive(buildOrderBooksNoRanges());
        bulkSell._decideAndOpen(book([], [[1, 1000]]));
        expect(skip).toHaveBeenLastCalledWith('only bids far below the usual price');
        bulkSell._decideAndOpen(book([], []));
        expect(skip).toHaveBeenLastCalledWith('no orders');
        bulkSell._decideAndOpen(null);
        expect(skip).toHaveBeenLastCalledWith('no orders');
        skip.mockRestore();
    });

    test('a lone silly ask does not make a small stack worth listing, and a listing beside one is warned about', () => {
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
        const silly = book([[1_000_000_000, 1]], [[990, 100]]);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        settings.market_bulkSellMinListingValue = 1_000_000;
        // Sold at once, and still told: the book does not agree with itself
        const sold = bulkSell._evaluateBook(silly);
        expect(sold.decision).toMatchObject({ insta: true, price: 990 });
        expect(sold.decision.warning).toMatch(/far above the usual price/);

        settings.market_bulkSellMinListingValue = 0;
        const listed = bulkSell._evaluateBook(silly);
        expect(listed.decision).toMatchObject({ insta: false, price: 1_000_000_000 });
        expect(listed.decision.warning).toMatch(/far above the usual price/);
    });

    test('the strip prints the warning before a listing, and when an insta-sell falls back to one', async () => {
        vi.spyOn(bulkSell, '_watchClose').mockImplementation(() => {});
        vi.spyOn(bulkSell, '_render').mockImplementation(() => {});
        const silly = book([[1_000_000_000, 1]], [[990, 100]]);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        for (const fallsBack of [false, true]) {
            opened.length = 0;
            instant.missing = fallsBack;
            settings.market_bulkSellMinListingValue = fallsBack ? 1_000_000 : 0;
            bulkSell.state = 'preparing';
            bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5, name: 'Cheese' };
            bulkSell._decideAndOpen(silly);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(opened.at(-1)).toBe('list:+ New Sell Listing');
            expect(opened).toHaveLength(fallsBack ? 2 : 1);
            expect(bulkSell.state).toBe('awaiting_confirm');
            const { headline, detail, urgent } = bulkSell._statusParts();
            expect(urgent).toBe(true);
            expect(headline).toMatch(/^⚠ .*List/);
            expect(detail).toContain('far above the usual price: check the price before you sell');
        }
        vi.restoreAllMocks();
    });

    test('a lone ask far below the usual price is warned about too', () => {
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
        arrive(buildOrderBooksNoRanges());
        expect(bulkSell._evaluateBook(book([[2, 1]], [])).decision.warning).toMatch(/far below the usual price/);
    });

    test('the vendor is weighed against what the ask is worth, not what it says', () => {
        settings.market_bulkSellVendorCheck = true;
        bulkSell.current = { itemHrid: CHEESE, enhancementLevel: 0, count: 5 };
        game.details = { [CHEESE]: { sellPrice: 5000 } };
        const vendor = vi.spyOn(bulkSell, '_openVendorSell').mockReturnValue(true);
        arrive(buildOrderBooksNoRanges());
        setTradedAverageSource(() => 1000);
        expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[1_000_000_000, 1]], [])))).toBe(true);
        vendor.mockRestore();
    });

    describe('a book that would sell at a sliver of the worth', () => {
        const at = (hrid, count = 5) => {
            settings.market_bulkSellMinListingValue = 1e12;
            bulkSell.current = { itemHrid: hrid, enhancementLevel: 0, count, name: 'Thing' };
            arrive(buildOrderBooksNoRanges());
        };

        test('two agreeing sides near nothing do not outvote the trades: listed, never sold at 2', () => {
            at(CHEESE);
            setTradedAverageSource(() => 1000);
            const { decision } = bulkSell._evaluateBook(
                book(
                    [
                        [3, 1],
                        [1000, 900],
                    ],
                    [[2, 100000]]
                )
            );
            expect(decision).toMatchObject({ insta: false, price: 3 });
            expect(decision.warning).toMatch(/lowest sell offer is far below the usual price/);
        });

        test('an average pushed down by a few cheap trades does not lower the floor', () => {
            at(CHEESE);
            setTradedAverageSource(() => 2);
            const { decision } = bulkSell._evaluateBook(book([[1000, 10]], [[2, 100000]]));
            expect(decision).toMatchObject({ insta: false, price: 1000 });
            expect(decision.warning).toMatch(/recent trades and the game’s own value are far apart/);
        });

        test('a lone bid or ask with nothing to judge it by is followed, and the strip says so', () => {
            for (const [lone, expected] of [
                [book([], [[2, 100]]), { insta: true, price: 2 }],
                [book([[2, 100]], []), { insta: false, price: 2 }],
            ]) {
                at(SPEAR);
                bulkSell.decision = bulkSell._evaluateBook(lone).decision;
                expect(bulkSell.decision).toMatchObject(expected);
                bulkSell.state = 'awaiting_confirm';
                const { headline, detail, urgent } = bulkSell._statusParts();
                expect(urgent).toBe(true);
                expect(headline).toMatch(/^⚠ /);
                expect(detail).toContain('Nothing says what this usually sells for: check the price before you sell');
            }
        });

        test('nor does the vendor buy it because the only ask is a sliver', () => {
            at(CHEESE);
            settings.market_bulkSellVendorCheck = true;
            game.details = { [CHEESE]: { sellPrice: 5 } };
            const vendor = vi.spyOn(bulkSell, '_openVendorSell').mockReturnValue(true);
            expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[3, 1]], [])))).toBe(false);
            // With nothing to judge by the vendor is weighed against the ask as it is, and the doubt goes along
            at(SPEAR);
            game.details = { [SPEAR]: { sellPrice: 5 } };
            expect(bulkSell._tryVendorSell(bulkSell._evaluateBook(book([[3, 1]], [])))).toBe(true);
            expect(vendor).toHaveBeenLastCalledWith(5, 2, expect.stringMatching(/nothing says/));
            vendor.mockRestore();
        });
    });

    test('a thin enhanced item with one bid and nothing to judge it by is left as quoted', () => {
        settings.market_bulkSellMinListingValue = 1e12;
        bulkSell.current = { itemHrid: SPEAR, enhancementLevel: 0, count: 1 };
        const message = buildEnhancedOrderBooksNoRanges();
        arrive(message);
        const levels = message.marketItemOrderBooks.orderBooks;
        expect(bulkSell._evaluateBook(levels[0]).decision).toMatchObject({ insta: true, price: 852000000 });
        bulkSell.current.enhancementLevel = 1;
        expect(bulkSell._evaluateBook(levels[1])).toBeNull();
        bulkSell.current.enhancementLevel = 12;
        expect(bulkSell._evaluateBook(levels[12]).decision).toMatchObject({ insta: true, price: 1500000000 });
    });

    test('back on, the range rules return', () => {
        settings.market_bulkSellMinListingValue = 1_000_000;
        arrive(buildOrderBooksNoRanges());
        const back = buildOrderBooksUpdated();
        arrive(back);
        expect(bulkSell._evaluateBook(milkBook()).decision.warning).toMatch(/above the tradable range/);
    });
});
