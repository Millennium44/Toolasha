/**
 * Which of the player's listings are undercut, what a listing's row says after a cancel, and which units are still to
 * be posted, on the game's own row shapes.
 */
import { describe, expect, test } from 'vitest';
import { buildCancelledListing, buildPlacedListing } from '../../__fixtures__/wire/market.js';
import {
    CanceledUnits,
    joinListings,
    listingSlots,
    ownRowAt,
    ownSellListings,
    readListingRow,
    uncollectedListings,
    undercutListings,
    withoutListings,
} from './bulk-sell-relist.js';

const CHEESE = '/items/cheese';
const mine = (id, orderQuantity, price, more = {}) => buildPlacedListing({ id, orderQuantity, price, ...more });
const ask = (listingId, price, quantity = 5) => ({ listingId, price, quantity });

describe('undercut listings', () => {
    const own = [mine(1, 55, 132), mine(2, 40, 129), mine(3, 7, 135, { filledQuantity: 3 })];

    test('are those above another seller, dearest first, with what is left of each', () => {
        const book = { asks: [ask(2, 129, 40), ask(90, 130), ask(1, 132, 55), ask(3, 135, 4)] };
        expect(undercutListings({ own, book, newPrice: 129 })).toEqual([
            { id: 3, units: 4, price: 135, cheaper: 130 },
            { id: 1, units: 55, price: 132, cheaper: 130 },
        ]);
    });

    test.each([
        ['a tie', [ask(90, 132)]],
        ['one’s own listings alone', [ask(2, 129), ask(1, 132)]],
        ['a row with no seller’s id', [{ price: 100, quantity: 5 }]],
        ['a row with nothing left', [ask(90, 100, 0)]],
        ['an empty book', []],
        ['no book', null],
    ])('are none for %s', (_what, asks) => {
        const only = [mine(1, 55, 132), mine(2, 40, 129)].filter(({ id }) => id === 1);
        expect(undercutListings({ own: asks?.length === 2 ? own : only, book: { asks }, newPrice: 99 })).toEqual([]);
    });

    test('are none where the new listing would not be cheaper, or has no price', () => {
        const book = { asks: [ask(90, 5)] };
        expect(undercutListings({ own: [own[0]], book, newPrice: 132 })).toEqual([]);
        expect(undercutListings({ own: [own[0]], book, newPrice: 0 })).toEqual([]);
        expect(undercutListings({ own: [own[0]], book, newPrice: null })).toEqual([]);
    });

    test('match ids sent as text', () => {
        expect(undercutListings({ own: [own[0]], book: { asks: [ask('1', 100)] }, newPrice: 99 })).toEqual([]);
    });
});

describe('listings the new units can join', () => {
    const first = mine(10, 34, 233600);
    const second = mine(30, 7, 233600);
    const joined = (id, units) => ({ id, units, price: 233600, join: true });
    const row = (id, quantity = 5) => ask(id, 233600, quantity);
    const me = row(10, 34);
    const full = [me, ...Array.from({ length: 19 }, (_, index) => row(100 + index))];

    // Twenty rows ending at the price, one of them a listing since ended: nineteen are left to look at
    const gone = [ask(5, 233000), ...Array.from({ length: 18 }, (_, index) => ask(200 + index, 233000)), me];

    test.each([
        ['nobody else at the price', [first], [me, ask(90, 233800)], [joined(10, 34)]],
        ['another seller behind', [first], [me, row(20)], []],
        ['another seller ahead', [first], [row(5), me], [joined(10, 34)]],
        ['an earlier row with a later id', [first], [row(20), me], []],
        ['a later row with an earlier id', [first], [me, row(5)], []],
        ['a row without an owner', [first], [{ price: 233600, quantity: 5 }, me], []],
        ['two own listings', [first, second], [me, row(30, 7)], [joined(10, 34), joined(30, 7)]],
        ['two own with a seller between', [first, second], [me, row(20), row(30, 7)], [joined(30, 7)]],
        ['partly filled', [mine(10, 40, 233600, { filledQuantity: 6 })], [me], [joined(10, 34)]],
        ['a book from before the part fill', [mine(10, 40, 233600, { filledQuantity: 6 })], [row(10, 40)], []],
        ['a book without the listing', [first], [ask(90, 233800)], []],
        ['another price', [mine(10, 34, 233800)], [ask(10, 233800, 34)], []],
        ['a book cut off at the price', [first], full, []],
        ['cut off, with an ended row left out', [first], withoutListings({ asks: gone }, (id) => id === 5), []],
    ])('%s', (_what, own, asks, expected) => {
        const book = Array.isArray(asks) ? { asks } : asks;
        expect(joinListings({ own, book, newPrice: 233600 })).toEqual(expected);
    });
});

test('own sell listings are the active ones of the item and level with units left', () => {
    const rows = [
        mine(1, 5, 10),
        mine(2, 5, 10, { enhancementLevel: 3 }),
        mine(3, 5, 10, { isSell: false }),
        mine(4, 5, 10, { filledQuantity: 5 }),
        mine(5, 5, 10, { itemHrid: '/items/milk' }),
        buildCancelledListing({ id: 6, orderQuantity: 5 }),
    ];
    expect(ownSellListings(rows, CHEESE, 0).map(({ id }) => id)).toEqual([1]);
    expect(ownSellListings(rows, CHEESE, 3).map(({ id }) => id)).toEqual([2]);
    expect(ownSellListings(null, CHEESE)).toEqual([]);
});

test('a price is beside one’s own listing in a tie too', () => {
    const own = [mine(1, 55, 132)];
    expect(ownRowAt([ask(90, 132), ask(1, 132)], 132, own)).toBe(true);
    expect(ownRowAt([ask(90, 131), ask(1, 132)], 131, own)).toBe(false);
    expect(ownRowAt(null, 131, own)).toBe(false);
});

describe('a listing’s row', () => {
    const row = (more) => readListingRow(buildCancelledListing({ orderQuantity: 55, ...more }));

    test('of a cancel gives back what was not sold, in the bag or to collect', () => {
        expect(row()).toEqual({ ended: true, units: 55, toCollect: 0 });
        expect(row({ filledQuantity: 15 })).toEqual({ ended: true, units: 40, toCollect: 0 });
        expect(row({ filledQuantity: 15, unclaimedItemCount: 40 })).toEqual({ ended: true, units: 40, toCollect: 40 });
    });

    test('of a sold out, an expired or a still active listing', () => {
        const filled = { status: '/market_listing_status/filled', filledQuantity: 55, unclaimedCoinCount: 9 };
        expect(row(filled)).toEqual({ ended: true, units: 0, toCollect: 0 });
        expect(row({ status: '/market_listing_status/expired' })).toEqual({ ended: true, units: 0, toCollect: 0 });
        expect(readListingRow(mine(1, 55, 9, { filledQuantity: 5 }))).toEqual({
            ended: false,
            units: 50,
            toCollect: 0,
        });
    });
});

test('only canceled sell listings with items inside are to be collected', () => {
    const rows = [
        buildCancelledListing({ id: 1, orderQuantity: 5, unclaimedItemCount: 5, price: 7 }),
        buildCancelledListing({ id: 2, orderQuantity: 5, unclaimedCoinCount: 5 }),
        buildCancelledListing({ id: 3, isSell: false, unclaimedItemCount: 5 }),
        mine(4, 5, 7, { unclaimedItemCount: 5 }),
    ];
    expect(uncollectedListings(rows, CHEESE)).toEqual([{ id: 1, items: 5, units: 5, price: 7 }]);
});

test('a book loses the rows of gone listings only', () => {
    const book = { asks: [ask(1, 5), ask(2, 6)], bids: [] };
    expect(withoutListings(book, (id) => id === 1).asks).toEqual([ask(2, 6)]);
    expect(withoutListings(book, () => false)).toBe(book);
    expect(withoutListings(null, () => true)).toBe(null);
});

describe('canceled units', () => {
    const setUp = (bag) => {
        const held = { bag };
        const units = new CanceledUnits(() => held.bag);
        const add = (id, count) =>
            units.add({ id, itemHrid: CHEESE, level: 0, name: 'Cheese', units: count, price: 132 });
        return { held, units, add };
    };
    const done = (id, orderQuantity) => buildCancelledListing({ id, orderQuantity });

    test('go from sent, to on their way, to the bag', () => {
        const { held, units, add } = setUp(60);
        const entry = add(1, 55);
        expect(units.lines()[0]).toContain('the game has not answered');
        units.answer(entry, done(1, 55));
        expect(units.ended('1')).toBe(true);
        expect(units.lines()).toEqual(['55 from the old listing are canceled but not in your inventory yet.']);
        held.bag = 115;
        expect(units.lines({ named: true })).toEqual(['55 Cheese from the old listing are in your inventory.']);
    });

    test('of several listings are added up, and a sale takes them down to what is left', () => {
        const { held, units, add } = setUp(0);
        for (const [id, count] of [
            [1, 5],
            [2, 6],
            [3, 7],
        ]) {
            const entry = add(id, count);
            held.bag += count;
            units.answer(entry, done(id, count));
        }
        expect(units.lines()).toEqual(['18 from the old listing are in your inventory.']);
        held.bag = 6;
        units.sold(CHEESE, 0, 6);
        expect(units.lines()).toEqual(['6 from the old listing are in your inventory.']);
        held.bag = 0;
        expect(units.lines()).toEqual([]);
        expect(units.size).toBe(0);
    });

    test('are not brought back by the same row sent again after a sale', () => {
        const { held, units, add } = setUp(0);
        const entry = add(1, 55);
        held.bag = 55;
        units.answer(entry, done(1, 55));
        held.bag = 10;
        units.sold(CHEESE, 0, 10);
        units.answer(entry, done(1, 55));
        expect(units.of(CHEESE, 0)[0].units).toBe(10);
    });

    test('still on their way are kept through a sale of the others', () => {
        const { held, units, add } = setUp(60);
        units.answer(add(1, 55), done(1, 55));
        held.bag = 0;
        units.sold(CHEESE, 0, 0);
        expect(units.lines()[0]).toContain('not in your inventory yet');
        held.bag = 55;
        expect(units.lines()).toEqual(['55 from the old listing are in your inventory.']);
    });

    test('of a listing that vanished are what the bag gained', () => {
        const { held, units, add } = setUp(60);
        const entry = add(1, 55);
        held.bag = 100;
        units.vanished(entry);
        expect(units.of(CHEESE, 0)[0].units).toBe(40);
        const none = add(2, 9);
        units.vanished(none);
        expect(units.get(2)).toBeNull();
    });
});

describe('the player’s listings as they come and go', () => {
    const gone = (units, ...ids) => ids.filter((id) => units.ended(id));

    test('have ended when sold out, expired, canceled or missing, and not while on the market', () => {
        const units = new CanceledUnits(() => 0);
        const filled = { status: '/market_listing_status/filled', filledQuantity: 9, unclaimedCoinCount: 5 };
        units.follow([mine(1, 9, 5), mine(2, 9, 5), mine(3, 9, 5), mine(4, 9, 5), mine(5, 9, 5)]);
        expect(gone(units, 1, 2, 3, 4, 5)).toEqual([]);
        units.follow(
            [mine(1, 9, 5), mine(2, 9, 5, filled), mine(5, 9, 5, { filledQuantity: 9 })],
            [buildCancelledListing({ id: 3, orderQuantity: 9, price: 5 })]
        );
        expect(gone(units, 1, 2, 3, 4, 5)).toEqual([2, 3, 4, 5]);
    });

    test('name their item when they end or sell in part, once each', () => {
        const units = new CanceledUnits(() => 0);
        const ended = buildCancelledListing({ id: 7, orderQuantity: 9, price: 5, enhancementLevel: 2 });
        units.follow([mine(1, 9, 5), mine(2, 9, 5)]);
        expect(units.follow([mine(1, 9, 5), mine(2, 9, 5)])).toEqual([]);
        expect(units.follow([mine(1, 9, 5, { filledQuantity: 2 }), mine(2, 9, 5)])).toHaveLength(1);
        expect(units.follow([mine(1, 9, 5, { filledQuantity: 2 })])).toHaveLength(1);
        // Placed and gone before it was ever looked at
        expect(units.follow([mine(1, 9, 5, { filledQuantity: 2 })], [ended])).toEqual([
            { itemHrid: ended.itemHrid, level: 2 },
        ]);
        expect(units.follow([mine(1, 9, 5, { filledQuantity: 2 })], [ended])).toEqual([]);
    });

    test('are back when a list that was empty for a moment has them again', () => {
        const units = new CanceledUnits(() => 0);
        units.follow([mine(1, 9, 5)]);
        units.follow([]);
        units.follow([mine(1, 9, 5)]);
        expect(units.ended(1)).toBe(false);
    });

    test('leave a buy listing out', () => {
        const units = new CanceledUnits(() => 0);
        units.follow([mine(1, 9, 5, { isSell: false })]);
        units.follow([]);
        expect(units.ended(1)).toBe(false);
    });

    test('have sold when they offer less than when last seen', () => {
        const units = new CanceledUnits(() => 0);
        units.follow([mine(1, 9, 5, { filledQuantity: 2 })]);
        expect(units.shrank(mine(1, 9, 5, { filledQuantity: 2, unclaimedCoinCount: 0 }))).toBe(false);
        expect(units.shrank(mine(1, 9, 5, { filledQuantity: 3 }))).toBe(true);
        expect(units.shrank(mine(7, 9, 5, { filledQuantity: 3 }))).toBe(false);
        units.clear();
        expect(units.shrank(mine(1, 9, 5, { filledQuantity: 3 }))).toBe(false);
    });
});

describe('listing slots', () => {
    test('are taken by every listing held, whatever its kind, once each', () => {
        const rows = [mine(1, 5, 7), mine(2, 5, 7, { isSell: false }), buildCancelledListing({ id: 3 }), mine(1, 5, 7)];
        expect(listingSlots(28, rows)).toEqual({ cap: 28, used: 3 });
        expect(listingSlots(28, [])).toEqual({ cap: 28, used: 0 });
    });

    test.each([undefined, null, 0, NaN, '28'])('are not known for a limit of %s', (cap) => {
        expect(listingSlots(cap, [])).toBeNull();
    });
});
