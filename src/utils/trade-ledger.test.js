/**
 * Tests for trade ledger fill detection and aggregation
 */

import { describe, test, expect } from 'vitest';
import {
    detectFills,
    trimLedger,
    repairOverRecorded,
    aggregateLedger,
    weekStartOf,
    fillCoins,
    LEDGER_RECORD_CAP,
} from './trade-ledger.js';
import { MARKET_TAX, COWBELL_BAG_TAX } from './profit-constants.js';
import { buildPartlyFilledBuy, buildFilledBuyUncollected, buildCollectedBuy } from '../__fixtures__/wire/market.js';

const ACTIVE = '/market_listing_status/active';
const CANCELLED = '/market_listing_status/cancelled';
const FILLED = '/market_listing_status/filled';

/** A wire-shaped listing with overridable fields. */
function listing(overrides = {}) {
    return {
        id: 1,
        itemHrid: '/items/coal',
        enhancementLevel: 0,
        price: 100,
        orderQuantity: 100,
        filledQuantity: 0,
        isSell: false,
        status: ACTIVE,
        ...overrides,
    };
}

describe('fillCoins', () => {
    test('a sale pays qty * floor(price * keep): 50 wheat at 6 pays 250, not 288', () => {
        expect(fillCoins(true, 50, 6)).toBe(250);
        expect(fillCoins(true, 50, 2)).toBe(50);
    });

    test('buys spend the full gross', () => {
        expect(fillCoins(false, 40, 100)).toBe(4000);
    });

    test('sells net the market tax', () => {
        expect(fillCoins(true, 40, 100)).toBe(Math.round(4000 * (1 - MARKET_TAX)));
        expect(fillCoins(true, 40, 100)).toBe(3840);
    });

    test('a sold bag of cowbells nets its own tax, not the market rate', () => {
        const bag = { itemHrid: '/items/bag_of_10_cowbells', isSell: true, price: 300000, orderQuantity: 10 };
        const first = detectFills({}, [listing(bag)], { now: 1 });
        const { fills } = detectFills(first.states, [listing({ ...bag, filledQuantity: 10, status: FILLED })], {
            now: 2,
        });

        expect(fills[0].coins).toBe(Math.round(3_000_000 * (1 - COWBELL_BAG_TAX)));
        expect(fillCoins(false, 10, 300000, '/items/bag_of_10_cowbells')).toBe(3_000_000);
    });
});

describe('detectFills', () => {
    test('first sighting establishes a baseline, never a fill', () => {
        const { fills, states } = detectFills({}, [listing({ filledQuantity: 60 })], { now: 1000 });

        expect(fills).toEqual([]);
        expect(states['1']).toMatchObject({ filledQuantity: 60, itemHrid: '/items/coal' });
    });

    test('an increase in filledQuantity is a fill for the delta', () => {
        const first = detectFills({}, [listing({ filledQuantity: 10 })], { now: 1000 });
        const { fills } = detectFills(first.states, [listing({ filledQuantity: 25 })], { now: 2000 });

        expect(fills).toEqual([
            {
                t: 2000,
                itemHrid: '/items/coal',
                enhancementLevel: 0,
                side: 'buy',
                quantity: 15,
                price: 100,
                coins: 1500,
                listingId: 1,
            },
        ]);
    });

    test('sell fills carry coins net of tax', () => {
        const first = detectFills({}, [listing({ isSell: true, filledQuantity: 0 })], { now: 1000 });
        const { fills } = detectFills(first.states, [listing({ isSell: true, filledQuantity: 40 })], { now: 2000 });

        expect(fills).toHaveLength(1);
        expect(fills[0].side).toBe('sell');
        expect(fills[0].coins).toBe(3840);
    });

    test('successive partial fills each produce a record', () => {
        let states = detectFills({}, [listing()], { now: 1 }).states;

        const second = detectFills(states, [listing({ filledQuantity: 10 })], { now: 2 });
        states = second.states;
        const third = detectFills(states, [listing({ filledQuantity: 30 })], { now: 3 });

        expect(second.fills[0].quantity).toBe(10);
        expect(third.fills[0].quantity).toBe(20);
    });

    test('unchanged listings produce nothing and report no change', () => {
        const first = detectFills({}, [listing({ filledQuantity: 10 })], { now: 1 });
        const second = detectFills(first.states, [listing({ filledQuantity: 10 })], { now: 2 });

        expect(second.fills).toEqual([]);
        expect(second.changed).toBe(false);
    });

    test('a cancel after a partial fill still records the fill, then tombstones the state', () => {
        const first = detectFills({}, [listing({ filledQuantity: 5 })], { now: 1 });
        const { fills, states } = detectFills(first.states, [listing({ filledQuantity: 12, status: CANCELLED })], {
            now: 2,
        });

        expect(fills[0].quantity).toBe(7);
        expect(states['1']).toEqual({ done: true });
    });

    test('an instant fill — placed and terminal in one live event — is recorded in full', () => {
        const { fills, states } = detectFills({}, [listing({ isSell: true, filledQuantity: 100, status: FILLED })], {
            now: 1,
        });

        expect(fills).toHaveLength(1);
        expect(fills[0]).toMatchObject({ side: 'sell', quantity: 100 });
        expect(states['1']).toEqual({ done: true });
    });

    test('a listing placed and partly filled at once counts the crossing part when the event reports it', () => {
        const placed = listing({ isSell: true, orderQuantity: 1000, filledQuantity: 300 });
        const { fills, states } = detectFills({}, [placed], { now: 1, changedIds: new Set([1]) });

        expect(fills).toHaveLength(1);
        expect(fills[0]).toMatchObject({ side: 'sell', quantity: 300 });
        // The rest fills later against that baseline, not from zero again
        const later = detectFills(states, [{ ...placed, filledQuantity: 1000, status: FILLED }], { now: 2 });
        expect(later.fills[0].quantity).toBe(700);
    });

    test('a buy that filled under its price at placement costs what was paid, not the limit', () => {
        // Wire capture 2026-11-28: 10 cheese at 584, 4 taken at 574, the 40 difference waiting on the listing
        const placed = buildPartlyFilledBuy();
        const { fills, states } = detectFills({}, [placed], { now: 1, changedIds: new Set([placed.id]) });

        expect(fills).toHaveLength(1);
        expect(fills[0]).toMatchObject({ side: 'buy', quantity: 4, price: 584, coins: 4 * 574 });
        // The rest fills while resting, at the order's own price: the same 40 is still unclaimed and not taken twice
        const later = detectFills(states, [{ ...placed, filledQuantity: 10, status: FILLED }], { now: 2 });
        expect(later.fills[0]).toMatchObject({ quantity: 6, coins: 6 * 584 });
    });

    test('a buy filled in full at placement, and the realized profit of selling it on', () => {
        const bought = buildFilledBuyUncollected();
        const first = detectFills({}, [bought], { now: 1 });
        expect(first.fills[0]).toMatchObject({ side: 'buy', quantity: 1, coins: 45280 - 1440 });
        // Collecting sends the listing again with nothing left to claim
        expect(detectFills(first.states, [buildCollectedBuy()], { now: 2 }).fills).toEqual([]);

        const sold = { t: 3, itemHrid: bought.itemHrid, side: 'sell', quantity: 1, price: 50000, coins: 48000 };
        const { items } = aggregateLedger([...first.fills, sold]);
        expect(items[0].avgBuyPrice).toBe(43840);
        expect(items[0].realizedProfit).toBe(48000 - 43840);
    });

    test('unclaimed coins never change a sell, a resting fill, or a fill they cannot be a refund of', () => {
        // A sell holds its proceeds there
        const sell = listing({ isSell: true, filledQuantity: 100, status: FILLED, unclaimedCoinCount: 9600 });
        expect(detectFills({}, [sell], { now: 1 }).fills[0].coins).toBe(9600);
        // A resting buy fills at its own price; what waits on it is an earlier refund
        const resting = { 1: { filledQuantity: 3, itemHrid: '/items/coal', enhancementLevel: 0, price: 100 } };
        const more = listing({ filledQuantity: 5, unclaimedCoinCount: 30 });
        expect(detectFills(resting, [more], { now: 1 }).fills[0].coins).toBe(200);
        // Absent, zero (already collected), fractional or as large as the fill itself
        for (const unclaimedCoinCount of [undefined, 0, 12.5, 300, 5000]) {
            const buy = listing({ filledQuantity: 3, orderQuantity: 3, status: FILLED, unclaimedCoinCount });
            expect(detectFills({}, [buy], { now: 1 }).fills[0].coins).toBe(300);
        }
        // A cancelled order first seen at its cancel: whatever it holds is not read as a price improvement
        const cancelled = listing({ filledQuantity: 8, orderQuantity: 10, status: CANCELLED, unclaimedCoinCount: 200 });
        expect(detectFills({}, [cancelled], { now: 1 }).fills[0].coins).toBe(800);
    });

    test('an unknown active listing the event did not report changed stays baseline-only', () => {
        const { fills } = detectFills({}, [listing({ id: 2, filledQuantity: 300 })], {
            now: 1,
            changedIds: new Set([1]),
        });

        expect(fills).toEqual([]);
    });

    test('claiming a counted listing does not count it again', () => {
        const first = detectFills({}, [listing({ filledQuantity: 100, status: FILLED })], { now: 1 });
        const { fills, changed } = detectFills(first.states, [listing({ filledQuantity: 100, status: FILLED })], {
            now: 2,
        });

        expect(fills).toEqual([]);
        expect(changed).toBe(false);
    });

    test('a terminal listing first seen on a snapshot is history, not a fill — and stays uncounted', () => {
        const snap = detectFills({}, [listing({ filledQuantity: 100, status: FILLED })], { now: 1, snapshot: true });
        expect(snap.fills).toEqual([]);

        // A later live event for it (the claim) must not invent the fill either
        const live = detectFills(snap.states, [listing({ filledQuantity: 100, status: FILLED })], { now: 2 });
        expect(live.fills).toEqual([]);
    });

    test('snapshot cleanup sweeps tombstones for listings no longer on the wire', () => {
        const first = detectFills({}, [listing({ filledQuantity: 100, status: FILLED })], { now: 1 });
        const { states } = detectFills(first.states, [listing({ id: 2, filledQuantity: 0 })], {
            now: 2,
            snapshot: true,
        });

        expect(states['1']).toBeUndefined();
        expect(states['2']).toBeDefined();
    });

    test('snapshot mode drops stale states without inventing fills', () => {
        const first = detectFills({}, [listing({ id: 1, filledQuantity: 3 }), listing({ id: 2, filledQuantity: 0 })], {
            now: 1,
        });
        const { fills, states, changed } = detectFills(first.states, [listing({ id: 2, filledQuantity: 0 })], {
            now: 2,
            snapshot: true,
        });

        expect(fills).toEqual([]);
        expect(states['1']).toBeUndefined();
        expect(states['2']).toBeDefined();
        expect(changed).toBe(true);
    });

    test('offline fills surface when a snapshot shows more filled than the stored baseline', () => {
        const first = detectFills({}, [listing({ filledQuantity: 4 })], { now: 1 });
        const { fills } = detectFills(first.states, [listing({ filledQuantity: 9 })], { now: 2, snapshot: true });

        expect(fills[0].quantity).toBe(5);
    });

    test('duplicate occurrences of a listing in one batch do not double-count', () => {
        const first = detectFills({}, [listing({ filledQuantity: 0 })], { now: 1 });
        const { fills } = detectFills(
            first.states,
            [listing({ filledQuantity: 10 }), listing({ filledQuantity: 10 })],
            { now: 2 }
        );

        expect(fills).toHaveLength(1);
    });

    test('malformed listings are ignored', () => {
        const { fills, states } = detectFills({}, [null, {}, listing({ id: undefined }), { id: 5, price: 3 }], {
            now: 1,
        });

        expect(fills).toEqual([]);
        expect(states).toEqual({});
    });
});

describe('trimLedger', () => {
    test('keeps everything under the cap', () => {
        const records = [{ t: 1 }, { t: 2 }];
        expect(trimLedger(records, 5)).toEqual(records);
    });

    test('evicts the oldest records first', () => {
        const records = [{ t: 3 }, { t: 1 }, { t: 2 }, { t: 4 }];
        expect(trimLedger(records, 2)).toEqual([{ t: 3 }, { t: 4 }]);
    });

    test('default cap is generous', () => {
        expect(LEDGER_RECORD_CAP).toBeGreaterThanOrEqual(10000);
    });
});

describe('weekStartOf', () => {
    test('timestamps in the same local week share a week start', () => {
        const monday = new Date(2026, 0, 5, 9, 0).getTime(); // Mon Jan 5 2026
        const sunday = new Date(2026, 0, 11, 23, 0).getTime(); // Sun Jan 11 2026
        expect(weekStartOf(monday)).toBe(weekStartOf(sunday));
        expect(weekStartOf(monday)).toBe(new Date(2026, 0, 5, 0, 0).getTime());
    });

    test('the week boundary falls between Sunday and Monday', () => {
        const sunday = new Date(2026, 0, 4, 23, 59).getTime();
        const monday = new Date(2026, 0, 5, 0, 1).getTime();
        expect(weekStartOf(sunday)).not.toBe(weekStartOf(monday));
    });
});

describe('aggregateLedger', () => {
    const t = (day, hour = 12) => new Date(2026, 0, day, hour).getTime();

    /** A fill record as detectFills emits them. */
    function record(overrides = {}) {
        return {
            t: t(5),
            itemHrid: '/items/coal',
            enhancementLevel: 0,
            side: 'buy',
            quantity: 10,
            price: 100,
            coins: 1000,
            listingId: 1,
            ...overrides,
        };
    }

    test('a belt bought under its old hrid and sold under its new one is one item with the sale matched', () => {
        const records = [
            record({ itemHrid: '/items/large_talisman_belt', quantity: 1, price: 1000, coins: 1000 }),
            record({ itemHrid: '/items/orions_belt', side: 'sell', quantity: 1, price: 1500, coins: 1440, t: t(6) }),
        ];
        const both = aggregateLedger(records, { '/items/large_talisman_belt': {}, '/items/orions_belt': {} }).items;
        expect(both).toHaveLength(1);
        expect(both[0]).toMatchObject({ itemHrid: '/items/orions_belt', boughtQty: 1, soldQty: 1, matchedQty: 1 });
        expect(both[0].realizedProfit).toBe(440);
    });

    test('the grouped belt row exposes a name the item map has: only the old one on a server before the rename', () => {
        const records = [
            record({ itemHrid: '/items/large_talisman_belt', quantity: 1, price: 1000, coins: 1000 }),
            record({ itemHrid: '/items/orions_belt', side: 'sell', quantity: 1, price: 1500, coins: 1440, t: t(6) }),
        ];
        const old = aggregateLedger(records, { '/items/large_talisman_belt': {} }).items;
        expect(old).toHaveLength(1);
        expect(old[0].itemHrid).toBe('/items/large_talisman_belt');
        // No map at all: the hrid first seen
        expect(aggregateLedger(records).items[0].itemHrid).toBe('/items/large_talisman_belt');
        // Only the new name known
        expect(aggregateLedger(records, { '/items/orions_belt': {} }).items[0].itemHrid).toBe('/items/orions_belt');
    });

    test('buys and sells aggregate into per-item quantities and averages', () => {
        const { items } = aggregateLedger([
            record({ quantity: 10, coins: 1000 }),
            record({ side: 'sell', quantity: 4, price: 150, coins: 588, t: t(6) }),
        ]);

        expect(items).toHaveLength(1);
        const item = items[0];
        expect(item.boughtQty).toBe(10);
        expect(item.avgBuyPrice).toBe(100);
        expect(item.soldQty).toBe(4);
        expect(item.avgSellNet).toBe(147);
        expect(item.lastActivity).toBe(t(6));
    });

    test('realized profit matches sells against average buy cost', () => {
        // Buy 10 @ 100, then 10 @ 200 → average cost 150. Sell 5 netting 1,000.
        const { items } = aggregateLedger([
            record({ quantity: 10, coins: 1000 }),
            record({ quantity: 10, coins: 2000, t: t(5, 13) }),
            record({ side: 'sell', quantity: 5, coins: 1000, t: t(6) }),
        ]);

        expect(items[0].matchedQty).toBe(5);
        expect(items[0].realizedProfit).toBeCloseTo(1000 - 5 * 150, 6);
    });

    test('sells of items never bought stay revenue, not fake 100% profit', () => {
        const { items, totals } = aggregateLedger([record({ side: 'sell', quantity: 4, coins: 588 })]);

        expect(items[0].realizedProfit).toBeNull();
        expect(items[0].avgBuyPrice).toBeNull();
        expect(items[0].unmatchedRevenue).toBe(588);
        expect(totals.realizedProfit).toBe(0);
        expect(totals.unmatchedRevenue).toBe(588);
    });

    test('a sell larger than the buy pool realizes only the matched slice', () => {
        // Bought 4 @ 100; sold 10 netting 1,960 (196 each). 4 matched, 6 unmatched.
        const { items } = aggregateLedger([
            record({ quantity: 4, coins: 400 }),
            record({ side: 'sell', quantity: 10, coins: 1960, t: t(6) }),
        ]);

        const item = items[0];
        expect(item.matchedQty).toBe(4);
        expect(item.realizedProfit).toBeCloseTo(4 * 196 - 400, 6);
        expect(item.unmatchedRevenue).toBeCloseTo(6 * 196, 6);
    });

    test('enhancement levels are separate items', () => {
        const { items } = aggregateLedger([
            record({ itemHrid: '/items/cheese_sword', enhancementLevel: 0 }),
            record({ itemHrid: '/items/cheese_sword', enhancementLevel: 5, t: t(6) }),
        ]);

        expect(items).toHaveLength(2);
    });

    test('items sort by most recent activity first', () => {
        const { items } = aggregateLedger([
            record({ itemHrid: '/items/coal', t: t(5) }),
            record({ itemHrid: '/items/milk', t: t(9) }),
        ]);

        expect(items[0].itemHrid).toBe('/items/milk');
    });

    test('weeks bucket by local Monday and sort most recent first', () => {
        const { weeks } = aggregateLedger([
            record({ t: t(5) }), // week of Mon Jan 5
            record({ side: 'sell', quantity: 5, coins: 735, t: t(6) }),
            record({ t: t(14) }), // week of Mon Jan 12
        ]);

        expect(weeks).toHaveLength(2);
        expect(weeks[0].weekStart).toBe(weekStartOf(t(14)));
        expect(weeks[1].weekStart).toBe(weekStartOf(t(5)));
        expect(weeks[1].boughtCoins).toBe(1000);
        expect(weeks[1].soldCoinsNet).toBe(735);
    });

    test('a week with sells but no ledger-known cost reports revenue, not profit', () => {
        const { weeks } = aggregateLedger([record({ side: 'sell', quantity: 4, coins: 588 })]);

        expect(weeks[0].realizedProfit).toBeNull();
        expect(weeks[0].soldCoinsNet).toBe(588);
        expect(weeks[0].unmatchedRevenue).toBe(588);
    });

    test('cross-week matching still works: buys one week, sells the next', () => {
        const { weeks } = aggregateLedger([
            record({ quantity: 10, coins: 1000, t: t(5) }),
            record({ side: 'sell', quantity: 10, coins: 1470, t: t(14) }),
        ]);

        const sellWeek = weeks.find((week) => week.weekStart === weekStartOf(t(14)));
        expect(sellWeek.realizedProfit).toBeCloseTo(470, 6);
    });

    test('empty and malformed input aggregates to nothing', () => {
        expect(aggregateLedger([]).items).toEqual([]);
        expect(aggregateLedger(null).items).toEqual([]);
        expect(aggregateLedger([null, {}]).items).toEqual([]);
    });
});

describe('repairOverRecorded', () => {
    const row = (listingId, t, quantity, coins = quantity * 95) => ({
        t,
        itemHrid: '/items/a',
        enhancementLevel: 0,
        side: 'sell',
        quantity,
        price: 100,
        coins,
        listingId,
    });
    const caps = (entries) => new Map(entries);

    test('nothing to do: no caps, an empty ledger, or non-array input', () => {
        const rows = [row(1, 1, 5)];
        expect(repairOverRecorded(rows, new Map()).records).toBe(rows);
        expect(repairOverRecorded([], caps([[1, 5]])).repairedIds.size).toBe(0);
        expect(repairOverRecorded(null, caps([[1, 5]])).records).toEqual([]);
    });

    test('exact and under-recorded listings come back as the same rows', () => {
        const rows = [row(1, 1, 5), row(1, 2, 5), row(2, 3, 4)];
        const result = repairOverRecorded(
            rows,
            caps([
                [1, 10],
                [2, 9],
            ])
        );
        expect(result.records).toBe(rows);
        expect(result.repairedIds.size).toBe(0);
    });

    test('keeps the earliest fills and trims the one the cap falls inside', () => {
        const result = repairOverRecorded(
            [row(1, 30, 4, 380), row(1, 10, 4, 380), row(1, 20, 4, 380), row(2, 15, 9, 855)],
            caps([[1, 10]])
        );
        expect([...result.repairedIds]).toEqual([1]);
        expect(result.records.map((r) => [r.listingId, r.t, r.quantity, r.coins])).toEqual([
            [1, 10, 4, 380],
            [2, 15, 9, 855],
            [1, 20, 4, 380],
            [1, 30, 2, 190],
        ]);
    });

    test('fills at the same millisecond collapse to the smaller, so a returning untrimmed row loses', () => {
        const once = repairOverRecorded([row(1, 1, 4), row(1, 2, 4), row(1, 3, 4)], caps([[1, 10]])).records;
        const back = repairOverRecorded([...once, row(1, 3, 4)], caps([[1, 10]])).records;
        expect(back.map((r) => r.quantity)).toEqual([4, 4, 2]);
        expect(repairOverRecorded(back, caps([[1, 10]])).repairedIds.size).toBe(0);
    });

    test('the trimmed row is marked, and only an untrimmed row beside a trimmed one is dropped', () => {
        const trimmed = repairOverRecorded([row(1, 1, 4), row(1, 2, 4), row(1, 3, 4)], caps([[1, 10]])).records;
        expect(trimmed.map((r) => !!r.trimmed)).toEqual([false, false, true]);
        // Two real fills sharing a millisecond, nothing trimmed there: both stay
        const together = repairOverRecorded([row(2, 1, 3), row(2, 1, 3), row(2, 2, 3)], caps([[2, 6]])).records;
        expect(together.map((r) => [r.t, r.quantity])).toEqual([
            [1, 3],
            [1, 3],
        ]);
    });

    test('is idempotent', () => {
        const c = caps([[1, 7]]);
        const first = repairOverRecorded([row(1, 1, 5), row(1, 2, 5), row(1, 3, 5)], c).records;
        expect(repairOverRecorded(first, c).records).toBe(first);
    });
});

describe('repairOverRecorded with a trim from a count now known to be too low', () => {
    const fillRow = (t, quantity, extra = {}) => ({
        t,
        itemHrid: '/items/a',
        enhancementLevel: 0,
        side: 'sell',
        quantity,
        price: 100,
        coins: quantity * 95,
        listingId: 1,
        ...extra,
    });
    const total = (rows) => rows.reduce((sum, row) => sum + row.quantity, 0);
    const trim = (t, quantity) => fillRow(t, quantity, { trimmed: true });
    const cap = (n) => new Map([[1, n]]);

    test('an original of 5 and a trimmed 1 at one millisecond, cap 5: the fill is whole again', () => {
        const { records, repairedIds } = repairOverRecorded([fillRow(1, 5), trim(1, 1)], cap(5));
        expect(records).toEqual([fillRow(1, 5)]);
        expect(repairedIds.has(1)).toBe(true);
    });

    test('the same in the other order', () => {
        expect(repairOverRecorded([trim(1, 1), fillRow(1, 5)], cap(5)).records).toEqual([fillRow(1, 5)]);
    });

    test('a cap between the two: cut from the original, not stacked on the trim', () => {
        const { records } = repairOverRecorded([fillRow(1, 5), trim(1, 1)], cap(3));
        expect(records.map((row) => row.quantity)).toEqual([3]);
        expect(records[0].trimmed).toBe(true);
    });

    test('a trim that was right keeps standing against its original, as before', () => {
        const rows = [fillRow(1, 3), fillRow(2, 5), trim(2, 2)];
        expect(repairOverRecorded(rows, cap(5)).records).toEqual([fillRow(1, 3), trim(2, 2)]);
    });

    test('a doubling cannot come back through it: never more than the cap', () => {
        // The real 5, its double, and a trim of the first from a lower count
        const rows = [fillRow(1, 5), trim(1, 3), fillRow(2, 5)];
        expect(total(repairOverRecorded(rows, cap(5)).records)).toBe(5);
        expect(total(repairOverRecorded(rows, cap(9)).records)).toBe(9);
    });

    test('three copies of one fill cut to different counts count once', () => {
        const rows = [fillRow(1, 5), trim(1, 1), trim(1, 2)];
        for (const count of [1, 2, 3, 5]) {
            expect(total(repairOverRecorded(rows, cap(count)).records)).toBe(count);
        }
    });

    test('two trims of one fill whose original is gone count once, and leave the later fill whole', () => {
        // Short of the cap of 30 even so: nothing real may be cut for the second copy
        const rows = [trim(1, 16), trim(1, 7), fillRow(2, 10)];
        expect(repairOverRecorded(rows, cap(30)).records).toEqual([trim(1, 16), fillRow(2, 10)]);
    });

    test('two originals at one millisecond beside a trim of one of them: both come back, up to the cap', () => {
        const { records } = repairOverRecorded([fillRow(1, 3), fillRow(1, 2), trim(1, 1)], cap(4));
        expect(records.map((row) => row.quantity)).toEqual([3, 1]);
    });

    describe('with rows elsewhere that may or may not land', () => {
        const elsewhere = (...rows) => new Map([[1, rows]]);

        test('they would make up the shortfall: the listing is left alone', () => {
            const rows = [fillRow(1, 5), trim(1, 1)];
            const result = repairOverRecorded(rows, cap(5), elsewhere(fillRow(2, 4)));
            expect(result.records).toBe(rows);
            expect(result.repairedIds.size).toBe(0);
        });

        test('they would not: the original comes back, as with none', () => {
            const { records } = repairOverRecorded([fillRow(1, 5), trim(1, 1)], cap(5), elsewhere(fillRow(2, 3)));
            expect(records).toEqual([fillRow(1, 5)]);
        });

        test('copies of one fill among them count once', () => {
            const there = elsewhere(fillRow(2, 4), trim(2, 2), trim(2, 3));
            const { records } = repairOverRecorded([fillRow(1, 5), trim(1, 1)], cap(5), there);
            expect(records).toEqual([fillRow(1, 5)]);
            const enough = elsewhere(fillRow(2, 4), trim(2, 3), fillRow(3, 1));
            expect(repairOverRecorded([fillRow(1, 5), trim(1, 1)], cap(5), enough).repairedIds.size).toBe(0);
        });

        test('a trim the rows here already justify is not asked about them', () => {
            const rows = [fillRow(1, 3), fillRow(2, 5), trim(2, 2)];
            expect(repairOverRecorded(rows, cap(5), elsewhere(fillRow(3, 9))).records).toEqual([
                fillRow(1, 3),
                trim(2, 2),
            ]);
        });

        test('with no trim in view they change nothing: the cut is the plain one', () => {
            const rows = [fillRow(1, 5), fillRow(2, 5), fillRow(3, 5)];
            const { records } = repairOverRecorded(rows, cap(10), elsewhere(fillRow(4, 50), trim(4, 1)));
            expect(records).toEqual([fillRow(1, 5), fillRow(2, 5)]);
        });

        test('they never join the result, and another listing on the same pass is still cut', () => {
            const other = (t, quantity) => fillRow(t, quantity, { listingId: 2 });
            const rows = [fillRow(1, 5), trim(1, 1), other(1, 4), other(2, 4)];
            const caps = new Map([
                [1, 5],
                [2, 4],
            ]);
            const { records, repairedIds } = repairOverRecorded(rows, caps, elsewhere(fillRow(9, 4)));
            expect([...repairedIds]).toEqual([2]);
            expect(records.map((row) => [row.listingId, row.t, row.quantity])).toEqual([
                [1, 1, 5],
                [1, 1, 1],
                [2, 1, 4],
            ]);
        });
    });

    test('settled: run again, or with the original back again, it gives the same rows', () => {
        const once = repairOverRecorded([fillRow(1, 3), fillRow(1, 2), trim(1, 1)], cap(4)).records;
        expect(repairOverRecorded(once, cap(4)).records).toBe(once);
        const back = repairOverRecorded([...once, fillRow(1, 2)], cap(4)).records;
        expect(back.map((row) => row.quantity)).toEqual(once.map((row) => row.quantity));
    });
});
