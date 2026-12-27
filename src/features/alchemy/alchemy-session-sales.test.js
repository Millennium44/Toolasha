/**
 * Own recorded sales, matched to the sessions that made the goods: oldest first, each sale once.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: { get: async (_k, _s, fallback) => fallback, set: async () => true },
}));

const ledger = vi.hoisted(() => ({ records: [] }));
const page = vi.hoisted(() => ({ charId: 'char-1', listings: [], items: [] }));
const store = vi.hoisted(() => ({ sessions: {}, unreadable: null, fails: null, open: 0, onLoad: null }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => page.charId,
        getMarketListings: () => page.listings,
        get characterItems() {
            return page.items;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    tradeLedgerStore: () => ({ isInitialized: true, isReady: () => true, getRecords: () => ledger.records }),
}));
vi.mock('./alchemy-promise-stamp.js', async () => {
    const { default: dataManager } = await import('../../core/data-manager.js');
    return {
        ownedCounts: (hrids) => {
            const owned = {};
            for (const row of dataManager.characterItems) if (hrids.has(row.itemHrid)) owned[row.itemHrid] = row.count;
            return owned;
        },
    };
});
vi.mock('./alchemy-session-store.js', async (importOriginal) => ({
    ...(await importOriginal()),
    createAlchemySessionStore: (key) => {
        store.open += 1;
        return {
            load: async () => {
                store.onLoad?.();
                if (store.fails === key) throw new Error('no');
                return store.unreadable === key ? [] : structuredClone(store.sessions[key] || []);
            },
            wasUnreadable: () => store.unreadable === key,
            dispose: () => {
                store.open -= 1;
            },
        };
    },
}));

const { matchSales, loadSessionSales } = await import('./alchemy-session-sales.js');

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

const HOUR = 3_600_000;
/** A run that takes time, as real ones do */
const ran = (id, start, hours, count, held) => ({
    ...made(id, start, count, held),
    lastActivityTime: start + hours * HOUR,
});

describe('a run cannot have sold what it had not made yet', () => {
    test('stock bought and sold on during a long run is not credited to it', () => {
        const records = [trade(HOUR, 'buy', 500, 50_000), trade(2 * HOUR, 'sell', 500)];
        const a = of(match([ran('a', 0, 10, 100, 0)], records), 'a');
        // 20 can have been made by then; the first 10 of them are older than the bought stock
        expect(a.sold).toBe(10);
        expect(a.coins).toBeCloseTo(960, 6);
    });

    test('a sale larger than the run can cover leaves the rest unclaimed', () => {
        expect(of(match([ran('a', 0, 10, 100, 0)], [trade(5 * HOUR, 'sell', 80)]), 'a')).toMatchObject({
            sold: 50,
            left: 50,
        });
    });

    test('after the run all of it can have been sold', () => {
        expect(of(match([ran('a', 0, 10, 100, 0)], [trade(11 * HOUR, 'sell', 100)]), 'a').sold).toBe(100);
    });
});

describe('goods sold before an even spread says they were made', () => {
    test('one drop sold during the run is sold, not gone', () => {
        const matches = match([ran('a', 0, 10, 1, 0)], [trade(8 * HOUR, 'sell', 1)], 0);
        expect(of(matches, 'a')).toMatchObject({ sold: 1, gone: 0, left: 0, coins: 96, unplaced: 0 });
    });

    test('most of a run sold early', () => {
        const matches = match([ran('a', 0, 10, 100, 0)], [trade(2 * HOUR, 'sell', 80)], 20);
        expect(of(matches, 'a')).toMatchObject({ sold: 80, gone: 0, left: 20, coins: 80 * 96 });
    });

    test('also when the next run’s starting stock is what shows them missing', () => {
        const runs = [ran('a', 0, 10, 1, 0), ran('b', 20 * HOUR, 1, 5, 0)];
        expect(of(match(runs, [trade(8 * HOUR, 'sell', 1)], 5), 'a')).toMatchObject({ sold: 1, gone: 0 });
    });

    test('never more than it made, and what was used stays used', () => {
        const records = [trade(2 * HOUR, 'sell', 500)];
        expect(of(match([ran('a', 0, 10, 100, 0)], records, 0), 'a')).toMatchObject({
            sold: 100,
            gone: 0,
            unplaced: 400,
        });
        expect(of(match([ran('a', 0, 10, 100, 0)], [trade(2 * HOUR, 'sell', 30)], 0), 'a')).toMatchObject({
            sold: 30,
            gone: 70,
        });
    });

    test('bought goods answer for the sales first', () => {
        const records = [trade(HOUR, 'buy', 500, 50_000), trade(2 * HOUR, 'sell', 500)];
        // 10 were made before the purchase; the 60 missing at the end are 10 bought ones and 50 used
        expect(of(match([ran('a', 0, 10, 100, 0)], records, 40), 'a')).toMatchObject({ sold: 10, gone: 50, left: 40 });
    });

    test('a sale before or after the run is not claimed for it', () => {
        const runs = [ran('a', 10 * HOUR, 10, 100, 0)];
        expect(of(match(runs, [trade(9 * HOUR, 'sell', 30)], 0), 'a')).toMatchObject({
            sold: 0,
            gone: 100,
            unplaced: 0,
        });
    });
});

describe('sales the login found, stamped as it was read', () => {
    const login = 20 * HOUR;
    // Run A made 50; 30 sold overnight, so 20 were left when run B opened at the login
    const runs = (held) => [ran('a', 0, 2, 50, 0), ran('b', login, 3, 5000, held)];

    test.each([
        ['before the new run was opened', login - 900],
        ['the moment it was opened', login],
        ['after it was opened', login + 4000],
    ])('go to the older run when read %s', (_name, t) => {
        const matches = match(runs(20), [trade(t, 'sell', 30)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 30, gone: 0, left: 20 });
        expect(of(matches, 'b')).toMatchObject({ sold: 0, heldBefore: 0 });
    });

    test('several fills of one login all do', () => {
        const matches = match(runs(20), [trade(login + 4000, 'sell', 10), trade(login + 4001, 'sell', 20)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 30, gone: 0, left: 20 });
    });

    test('a sale really made just after the start is still the older run’s, with nothing invented', () => {
        const matches = match(runs(50), [trade(login + 9000, 'sell', 30)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 30, gone: 0, left: 20 });
        expect(of(matches, 'b')).toMatchObject({ sold: 0, heldBefore: 0 });
    });

    test('all go to the older run though the new one makes many a second', () => {
        const fast = [ran('a', 0, 2, 50, 0), ran('b', login, 1, 36_000, 20)];
        const matches = match(fast, [trade(login + 4000, 'sell', 30)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 30, gone: 0, left: 20 });
        expect(of(matches, 'b').sold).toBe(0);
    });

    test('thirty single fills of one login are one group', () => {
        const fills = Array.from({ length: 30 }, (_, i) => trade(login + 4000 + i, 'sell', 1));
        const matches = match(runs(20), fills);
        expect(of(matches, 'a')).toMatchObject({ sold: 30, gone: 0, left: 20 });
        expect(of(matches, 'b')).toMatchObject({ sold: 0, heldBefore: 0 });
        // With no older goods none of them is the new run's, each alone being few enough or not
        const alone = match([ran('b', login, 3, 5000, 0)], fills, 0);
        expect(of(alone, 'b')).toMatchObject({ sold: 0, unplaced: 30 });
    });

    test('a sale the run can have made by then is its own once older goods are out', () => {
        const matches = match([ran('b', login, 1, 36_000, 0)], [trade(login + 30_000, 'sell', 30)]);
        expect(of(matches, 'b')).toMatchObject({ sold: 30, unplaced: 0 });
    });

    test('stock from elsewhere and a purchase just after the start are both sold before the run’s goods', () => {
        const records = [trade(login + 5000, 'buy', 100), trade(login + HOUR, 'sell', 110)];
        expect(of(match([ran('b', login, 3, 5000, 10)], records), 'b')).toMatchObject({ sold: 0, heldBefore: 10 });
    });

    test('a purchase just after the start takes nothing from the older run', () => {
        const older = [ran('a', 0, 2, 20, 0), ran('b', login, 3, 5000, 25)];
        const matches = match(older, [trade(login + 5000, 'buy', 100)]);
        expect(of(matches, 'a')).toMatchObject({ sold: 0, gone: 0, left: 20 });
        expect(of(matches, 'b').heldBefore).toBe(5);
    });

    test('a sale just after the start leaves no stock that is not there', () => {
        const records = [trade(login + 9000, 'sell', 30), trade(login + 9 * HOUR, 'sell', 31)];
        const matches = match(runs(60), records);
        // 60 owned: 10 from elsewhere, 50 from A. The first 30 sold are those 10 and 20 of A's, then its other 30
        expect(of(matches, 'a')).toMatchObject({ sold: 50, gone: 0, left: 0 });
        expect(of(matches, 'b')).toMatchObject({ sold: 1, heldBefore: 10 });
    });

    test('with no older goods it stays unclaimed', () => {
        const matches = match([ran('b', login, 3, 5000, 0)], [trade(login + 4000, 'sell', 30)]);
        expect(of(matches, 'b').sold).toBe(0);
    });
});

describe('reading the sessions', () => {
    beforeEach(() => {
        Object.assign(page, { charId: 'char-1', listings: [], items: [{ itemHrid: PEARL, count: 0 }] });
        Object.assign(store, { sessions: {}, unreadable: null, fails: null, open: 0, onLoad: null });
        ledger.records = [trade(3 * HOUR, 'sell', 10)];
        store.sessions = {
            transmuteSessions: [ran('t', 0, 1, 10, 0)],
            decomposeSessions: [ran('d', 1.5 * HOUR, 1, 10, 10)],
        };
    });

    test('lets go of every store it opened, also when one fails', async () => {
        await loadSessionSales();
        expect(store.open).toBe(0);
        store.fails = 'decomposeSessions';
        await expect(loadSessionSales()).rejects.toThrow('no');
        await vi.waitFor(() => expect(store.open).toBe(0));
    });

    test('a kind that cannot be read is not a kind with no sessions', async () => {
        expect((await loadSessionSales()).matches.get('t')[PEARL].sold).toBe(10);
        store.unreadable = 'transmuteSessions';
        // Else the decompose run would be given the transmute run's sale
        expect(await loadSessionSales()).toMatchObject({ matches: null, reason: 'sessions' });
    });

    test('nothing comes back for a character that was switched away from meanwhile', async () => {
        store.onLoad = () => {
            page.charId = 'char-2';
        };
        expect(await loadSessionSales()).toBeNull();
    });

    test('parts of one run are matched on their own and shown as one row', async () => {
        const part = (over) => ({
            ...ran('p1', 0, 1, 10, 3),
            inputItemHrid: '/items/star_fragment',
            bulkMultiplier: 1,
            totalAttempts: 20,
            totalSuccesses: 10,
            catalystsUsed: {},
            ...over,
        });
        const start = HOUR + 5000;
        store.sessions = {
            transmuteSessions: [part(), part({ ...ran('p2', start, 1, 10, 13), totalAttempts: 20 })],
        };
        ledger.records = [trade(5 * HOUR, 'sell', 15)];
        page.items = [{ itemHrid: PEARL, count: 8 }];
        const { matches } = await loadSessionSales();
        // 3 owned before go first, then all of the first part and 2 of the second
        expect(matches.get('p1')[PEARL]).toMatchObject({ made: 20, sold: 12, left: 8, gone: 0, heldBefore: 3 });
    });
});
