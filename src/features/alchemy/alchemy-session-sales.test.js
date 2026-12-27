/**
 * Own recorded sales, matched to the sessions that made the goods: oldest first, each sale once.
 */

import { describe, test, expect, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_k, _s, fallback) => fallback, set: async () => true },
}));

const { matchSales } = await import('./alchemy-session-sales.js');

const PEARL = '/items/pearl';
const COIN = '/items/coin';

const made = (id, startTime, count, held) => ({
    id,
    startTime,
    results: { [PEARL]: { count, totalValue: count * 100 } },
    ...(held === undefined ? {} : { promise: { at: startTime, held: held === null ? undefined : { [PEARL]: held } } }),
});
const trade = (t, side, quantity, coins = quantity * 96, over = {}) => ({
    t,
    itemHrid: PEARL,
    enhancementLevel: 0,
    side,
    quantity,
    price: 100,
    coins,
    listingId: t,
    ...over,
});
const match = (sessions, records, now = null) =>
    matchSales({ sessions, records, ownedNow: now === null ? null : { [PEARL]: now } });
const of = (matches, id) => matches.get(id)[PEARL];

describe('matching sales to sessions', () => {
    test('a sale is never given to two sessions, and the older one is sold first', () => {
        const matches = match([made('b', 200, 10), made('a', 100, 10)], [trade(300, 'sell', 12)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 10, left: 0, coins: 960 });
        expect(of(matches, 'b')).toMatchObject({ sold: 2, left: 8, coins: 192 });
    });

    test('a sale from before the session is not its own', () => {
        expect(of(match([made('a', 100, 10)], [trade(50, 'sell', 10)]), 'a')).toMatchObject({ sold: 0, left: 10 });
    });

    test('stock owned before the run is sold before what the run made', () => {
        const matches = match([made('a', 100, 10, 7)], [trade(200, 'sell', 9)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 2, left: 8, heldBefore: 7 });
    });

    test('an earlier session’s unsold goods in that stock stay its own', () => {
        const matches = match([made('a', 100, 5, 0), made('b', 200, 10, 5)], [trade(300, 'sell', 6)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 5, left: 0 });
        expect(of(matches, 'b')).toMatchObject({ sold: 1, left: 9, heldBefore: 0 });
    });

    test('an earlier session’s goods no longer there at the next start were used, not sold', () => {
        const matches = match([made('a', 100, 5, 0), made('b', 200, 10, 2)], [trade(300, 'sell', 6)]);
        expect(of(matches, 'a')).toMatchObject({ gone: 3, sold: 2, left: 0 });
        expect(of(matches, 'b')).toMatchObject({ sold: 4, left: 6 });
    });

    test('what is owned now settles what is still unsold', () => {
        expect(of(match([made('a', 100, 10, 0)], [trade(200, 'sell', 4)], 1), 'a')).toMatchObject({
            sold: 4,
            left: 1,
            gone: 5,
        });
    });

    test('goods bought in between are sold in their turn', () => {
        const records = [trade(150, 'buy', 5, 500), trade(300, 'sell', 12)];
        const matches = match([made('a', 100, 5), made('b', 200, 5)], records);
        expect(of(matches, 'a').sold).toBe(5);
        expect(of(matches, 'b').sold).toBe(2);
    });

    test('unknown stock is said as unknown, not as none', () => {
        expect(of(match([made('a', 100, 5)], []), 'a').heldBefore).toBeNull();
        expect(of(match([made('a', 100, 5, null)], []), 'a').heldBefore).toBeNull();
    });

    test('enhanced copies, other items, coins and self-returns are left alone', () => {
        const session = {
            id: 'a',
            startTime: 100,
            results: {
                [PEARL]: { count: 5, totalValue: 500 },
                [COIN]: { count: 900, totalValue: 900 },
                '/items/star_fragment': { count: 9, totalValue: 0, isSelfReturn: true },
            },
        };
        const records = [
            trade(200, 'sell', 3, 300, { enhancementLevel: 2 }),
            trade(201, 'sell', 3, 300, { itemHrid: '/items/amber' }),
        ];
        const matches = match([session], records);
        expect(Object.keys(matches.get('a'))).toEqual([PEARL]);
        expect(of(matches, 'a').sold).toBe(0);
    });

    test('over random histories no sale is counted twice and every item is accounted for', () => {
        let state = 7;
        const roll = (n) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
        for (let round = 0; round < 40; round++) {
            const sessions = Array.from({ length: 1 + roll(6) }, (_, i) =>
                made(`s${i}`, roll(1000), 1 + roll(30), roll(2) ? roll(40) : undefined)
            );
            const records = Array.from({ length: roll(12) }, () =>
                trade(roll(1200), roll(4) ? 'sell' : 'buy', 1 + roll(20))
            );
            const rows = [...match(sessions, records, roll(30)).values()].map((r) => r[PEARL]);
            const sold = rows.reduce((sum, r) => sum + r.sold, 0);
            const sales = records.filter((r) => r.side === 'sell').reduce((sum, r) => sum + r.quantity, 0);
            expect(sold).toBeLessThanOrEqual(sales);
            for (const r of rows) {
                expect(r.sold + r.left + r.gone).toBe(r.made);
                expect(Math.min(r.sold, r.left, r.gone)).toBeGreaterThanOrEqual(0);
                expect(r.coins).toBeCloseTo(r.sold * 96, 6);
            }
        }
    });
});
