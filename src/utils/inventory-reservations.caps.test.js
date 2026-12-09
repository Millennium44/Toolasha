/**
 * The ledger's caps and the sync folds agree on what is kept.
 *
 * The ledger keeps at most 200 owners and 200 tombstones, evicting the oldest without writing a
 * tombstone for what it evicts. The sync folds used to apply neither cap, so a gist copy uploaded
 * before an eviction folded the evicted entry straight back: a pull of this device's own copy
 * differed from the device (an echo every cycle), and the evicted claim came back. Every fold now
 * caps the same way, with one ordering (newest first, owner id breaking a tie), so the fold of this
 * device's own gist copy is this device's ledger.
 *
 * Each ledger here is built by the real writers (`reserve`, `reserveMany`, `release`), and the
 * "gist copy" is the stored ledger snapshotted before the write that evicts.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mockDataManager = vi.hoisted(() => ({
    currentCharacterId: 'market123',
    inventory: [],
    getCurrentCharacterId: vi.fn(() => mockDataManager.currentCharacterId),
    getInventory: vi.fn(() => mockDataManager.inventory),
    on: vi.fn(),
    off: vi.fn(),
}));

const mockConfig = vi.hoisted(() => ({
    getSetting: vi.fn((key) => key === 'inventoryReservations'),
}));

const mockStorage = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        storeFor,
        reset() {
            stores.clear();
        },
        get: vi.fn(async (key, storeName = 'settings', defaultValue = null) => {
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null ? store.get(key) : defaultValue;
        }),
        tryGet: vi.fn(async (key, storeName = 'settings') => {
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null
                ? { found: true, value: structuredClone(store.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, storeName = 'settings') => {
            storeFor(storeName).set(key, structuredClone(value));
            return true;
        }),
        delete: vi.fn(async (key, storeName = 'settings') => {
            storeFor(storeName).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (storeName = 'settings') => Array.from(storeFor(storeName).keys())),
    };
});

vi.mock('../core/data-manager.js', () => ({ default: mockDataManager }));
vi.mock('../core/config.js', () => ({ default: mockConfig }));
vi.mock('../core/storage.js', () => ({ default: mockStorage }));

const { RESERVATIONS_KEY, RELEASED_KEY, reserve, reserveMany, release, flushReservationWrites, _resetReservations } =
    await import('./inventory-reservations.js');
const { mergeForKey } = await import('./sync-merge-registry.js');

const LOGS = '/items/log';
const KEY = `${RESERVATIONS_KEY}_market123`;
const T0 = Date.UTC(2026, 11, 1, 12);
const CAP = 200;

const clone = (value) => structuredClone(value);
const stored = () => clone(mockStorage.storeFor('settings').get(KEY));
const id = (prefix, i) => `${prefix}:${String(i).padStart(3, '0')}`;
const line = (count = 1) => [{ itemHrid: LOGS, count }];
const owners = (ledger) => Object.keys(ledger).filter((owner) => owner !== RELEASED_KEY);

/**
 * A pull of this device's own uploaded copy changes nothing, and folding this device's copy onto the
 * upload adds nothing, whichever way round the upload was folded.
 * @param {Object} local - This device's stored ledger
 * @param {Object} gist - The gist's copy
 * @returns {void}
 */
function expectNoEcho(local, gist) {
    const registration = mergeForKey('settings', KEY);
    for (const upload of [
        registration.merge(clone(local), clone(gist), { forUpload: true }),
        registration.merge(clone(gist), clone(local), { forUpload: true }),
    ]) {
        expect(registration.foldPull(clone(local), clone(upload), { download: {} })).toEqual(local);
        expect(registration.merge(clone(upload), clone(local))).toEqual(upload);
    }
}

/**
 * Every claim the fold kept is at least as new as every claim it left out.
 * @param {Object} folded - The fold's result
 * @param {Array<Object>} sides - The ledgers folded
 * @returns {void}
 */
function expectNewestKept(folded, sides) {
    const kept = owners(folded).map((owner) => folded[owner].updatedAt);
    const left = sides.flatMap((side) =>
        owners(side)
            .filter((owner) => !(owner in folded))
            .map((owner) => side[owner].updatedAt)
    );
    expect(left.length).toBeGreaterThan(0);
    expect(Math.min(...kept)).toBeGreaterThanOrEqual(Math.max(...left));
}

beforeEach(() => {
    mockStorage.reset();
    _resetReservations();
    // The fixtures are stamped from T0, and the fold drops claims past the seven-day TTL by the clock: pin it
    // an hour after T0, past every fixture stamp, or the suite fails a week after T0
    vi.setSystemTime(T0 + 60 * 60 * 1000);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('one device over the owner cap', () => {
    test('201 owners: the evicted claim does not come back from the gist copy', async () => {
        for (let i = 0; i < CAP; i++) {
            vi.setSystemTime(T0 + i * 1000);
            await reserve(id('goal', i), line());
        }
        await flushReservationWrites();
        const gist = stored();
        expect(owners(gist)).toHaveLength(CAP);

        vi.setSystemTime(T0 + CAP * 1000);
        await reserve(id('goal', CAP), line());
        await flushReservationWrites();
        const local = stored();
        expect(owners(local)).toHaveLength(CAP);
        expect(local[id('goal', 0)]).toBeUndefined();

        expectNoEcho(local, gist);
        const pulled = mergeForKey('settings', KEY).foldPull(clone(local), clone(gist), { download: {} });
        expect(pulled[id('goal', 0)]).toBeUndefined();
    });

    test('250 claims in one reserveMany, all stamped alike: the fold evicts the same 50', async () => {
        vi.setSystemTime(T0);
        // Even ids first, so a cap that breaks the tie by key order evicts different owners from one
        // that breaks it by id
        await reserveMany(Array.from({ length: CAP }, (_, i) => ({ ownerId: id('plan', i * 2), lines: line() })));
        await flushReservationWrites();
        const gist = stored();

        await reserveMany(Array.from({ length: 50 }, (_, i) => ({ ownerId: id('plan', i * 2 + 1), lines: line() })));
        await flushReservationWrites();
        const local = stored();
        expect(owners(local)).toHaveLength(CAP);

        expectNoEcho(local, gist);
    });
});

describe('one device over the tombstone cap', () => {
    test('201 releases inside the TTL: the evicted tombstone does not come back', async () => {
        for (let i = 0; i < CAP; i++) {
            vi.setSystemTime(T0 + i * 1000);
            await reserve(id('goal', i), line());
            vi.setSystemTime(T0 + i * 1000 + 500);
            await release(id('goal', i));
        }
        await flushReservationWrites();
        const gist = stored();
        expect(Object.keys(gist[RELEASED_KEY])).toHaveLength(CAP);

        vi.setSystemTime(T0 + CAP * 1000);
        await reserve(id('goal', CAP), line());
        vi.setSystemTime(T0 + CAP * 1000 + 500);
        await release(id('goal', CAP));
        await flushReservationWrites();
        const local = stored();
        expect(Object.keys(local[RELEASED_KEY])).toHaveLength(CAP);
        expect(local[RELEASED_KEY][id('goal', 0)]).toBeUndefined();

        expectNoEcho(local, gist);
    });

    test('releases stamped alike: the fold keeps the same tombstones the device did', async () => {
        vi.setSystemTime(T0);
        await reserveMany(Array.from({ length: CAP }, (_, i) => ({ ownerId: id('plan', i * 2), lines: line() })));
        await reserveMany(Array.from({ length: CAP }, (_, i) => ({ ownerId: id('plan', i * 2), lines: [] })));
        await flushReservationWrites();
        const gist = stored();
        expect(Object.keys(gist[RELEASED_KEY])).toHaveLength(CAP);

        await reserveMany(Array.from({ length: 50 }, (_, i) => ({ ownerId: id('plan', i * 2 + 1), lines: line() })));
        await reserveMany(Array.from({ length: 50 }, (_, i) => ({ ownerId: id('plan', i * 2 + 1), lines: [] })));
        await flushReservationWrites();
        const local = stored();
        expect(Object.keys(local[RELEASED_KEY])).toHaveLength(CAP);

        expectNoEcho(local, gist);
    });
});

describe('two devices each over the cap', () => {
    /**
     * @param {string} prefix - Owner id prefix
     * @param {number} offset - Added to each stamp, so two devices interleave
     * @param {number} [step] - Stamp step between owners
     * @returns {Object} A device's ledger at the cap
     */
    const device = (prefix, offset, step = 2000) =>
        Object.fromEntries(
            Array.from({ length: CAP }, (_, i) => [
                id(prefix, i),
                { label: 'Plan', updatedAt: T0 + i * step + offset, lines: line() },
            ])
        );

    test('the fold keeps the newest 200 of both, the same either way round', () => {
        const phone = device('phone', 0);
        const desktop = device('desktop', 1000);
        const { merge, foldPull } = mergeForKey('settings', KEY);

        const folds = [
            merge(clone(phone), clone(desktop)),
            merge(clone(desktop), clone(phone)),
            foldPull(clone(phone), clone(desktop), { download: {} }),
            foldPull(clone(desktop), clone(phone), { download: {} }),
        ];
        for (const folded of folds) {
            expect(owners(folded)).toHaveLength(CAP);
            expectNewestKept(folded, [phone, desktop]);
            expect(folded).toEqual(folds[0]);
        }
        // Converged: folding either device onto the result adds nothing
        expect(merge(clone(folds[0]), clone(phone))).toEqual(folds[0]);
        expect(foldPull(clone(folds[0]), clone(desktop), { download: {} })).toEqual(folds[0]);
    });

    test('every claim stamped alike: the tie goes the same way on both devices', () => {
        const phone = device('phone', 0, 0);
        const desktop = device('desktop', 0, 0);
        const { merge, foldPull } = mergeForKey('settings', KEY);

        const a = merge(clone(phone), clone(desktop));
        const b = foldPull(clone(desktop), clone(phone), { download: {} });
        expect(owners(a)).toHaveLength(CAP);
        expect(a).toEqual(b);
        expect(merge(clone(a), clone(desktop))).toEqual(a);
    });

    test('each over the tombstone cap: the newest 200 releases are kept, and still suppress', () => {
        const tombstones = (prefix, offset) =>
            Object.fromEntries(Array.from({ length: CAP }, (_, i) => [id(prefix, i), T0 + i * 2000 + offset]));
        const phone = { [RELEASED_KEY]: tombstones('phone', 0) };
        // The desktop still holds a claim the phone released early on
        const desktop = {
            [RELEASED_KEY]: tombstones('desktop', 1000),
            [id('phone', 0)]: { label: 'Plan', updatedAt: T0 - 1000, lines: line() },
        };
        const { merge, foldPull } = mergeForKey('settings', KEY);

        for (const folded of [merge(clone(phone), clone(desktop)), foldPull(clone(desktop), clone(phone), {})]) {
            const kept = Object.values(folded[RELEASED_KEY]);
            expect(kept).toHaveLength(CAP);
            expect(Math.min(...kept)).toBe(T0 + 100 * 2000);
            expect(folded[id('phone', 0)]).toBeUndefined();
        }
    });
});

describe('a claim re-made on a released owner', () => {
    test('the tombstone reserve() dropped does not come back from the gist copy', async () => {
        vi.setSystemTime(T0);
        await reserve('craftingPlan:/items/cheese', line(5));
        vi.setSystemTime(T0 + 1000);
        await release('craftingPlan:/items/cheese');
        await reserve('goal:a', line());
        await flushReservationWrites();
        const gist = stored();
        expect(gist[RELEASED_KEY]).toEqual({ 'craftingPlan:/items/cheese': T0 + 1000 });

        // The panel reopened: the same owner claims again, and reserve() drops its tombstone
        vi.setSystemTime(T0 + 2000);
        await reserve('craftingPlan:/items/cheese', line(7));
        await flushReservationWrites();
        const local = stored();
        expect(local[RELEASED_KEY]).toBeUndefined();

        expectNoEcho(local, gist);
    });

    test('reserveMany drops it the same way, and the fold agrees', async () => {
        vi.setSystemTime(T0);
        await reserveMany([
            { ownerId: 'goal:a', lines: line() },
            { ownerId: 'goal:b', lines: line() },
        ]);
        vi.setSystemTime(T0 + 1000);
        await reserveMany([{ ownerId: 'goal:a', lines: [] }]);
        await flushReservationWrites();
        const gist = stored();

        vi.setSystemTime(T0 + 2000);
        await reserveMany([{ ownerId: 'goal:a', lines: line(3) }]);
        await flushReservationWrites();
        const local = stored();

        expectNoEcho(local, gist);
    });

    test('a ledger an older build wrote with a claim beside its own older tombstone settles in one pull', () => {
        vi.setSystemTime(T0 + 3000);
        // What the fold before this fix wrote on a pull: the re-made claim and the release it outlived
        const legacy = {
            'goal:a': { label: 'Plan', updatedAt: T0 + 2000, lines: line(3) },
            'goal:b': { label: 'Plan', updatedAt: T0, lines: line() },
            [RELEASED_KEY]: { 'goal:a': T0 + 1000, 'goal:gone': T0 + 500 },
        };
        const { merge, foldPull } = mergeForKey('settings', KEY);

        // One pull drops the outlived tombstone and keeps both claims and the other release...
        const settled = foldPull(clone(legacy), merge(clone(legacy), clone(legacy), { forUpload: true }), {});
        expect(settled).toEqual({
            'goal:a': legacy['goal:a'],
            'goal:b': legacy['goal:b'],
            [RELEASED_KEY]: { 'goal:gone': T0 + 500 },
        });
        // ...and from then on the gist's legacy copy is no news
        expectNoEcho(settled, legacy);
    });

    test('a release still beats an older copy of the claim it released, and one made at its moment', () => {
        const { merge, foldPull } = mergeForKey('settings', KEY);
        const released = { [RELEASED_KEY]: { 'goal:a': T0 + 1000 } };
        for (const updatedAt of [T0, T0 + 1000]) {
            const stale = { 'goal:a': { label: 'Plan', updatedAt, lines: line() } };
            for (const folded of [
                merge(clone(released), clone(stale)),
                merge(clone(stale), clone(released)),
                foldPull(clone(stale), clone(released), {}),
                foldPull(clone(released), clone(stale), {}),
            ]) {
                expect(folded).toEqual(released);
            }
        }
    });
});

describe('a claim that outlived its tombstone, then lost to the owner cap', () => {
    test('the tombstone is kept, so a third device’s stale copy stays released', () => {
        const { merge, foldPull } = mergeForKey('settings', KEY);
        // 200 claims newer than everything else here, and the release of goal:x
        const phone = Object.fromEntries(
            Array.from({ length: CAP }, (_, i) => [
                id('goal', i),
                { label: 'Plan', updatedAt: T0 + 10_000 + i, lines: line() },
            ])
        );
        phone[RELEASED_KEY] = { 'goal:x': T0 + 1000 };
        // A re-claim of goal:x after that release, older than every phone claim, so the cap evicts it
        const desktop = { 'goal:x': { label: 'Plan', updatedAt: T0 + 2000, lines: line() } };
        // A third device still holding the copy that was released
        const tablet = { 'goal:x': { label: 'Plan', updatedAt: T0, lines: line() } };

        for (const folded of [
            merge(clone(phone), clone(desktop)),
            merge(clone(desktop), clone(phone)),
            foldPull(clone(phone), clone(desktop), {}),
        ]) {
            expect(folded['goal:x']).toBeUndefined();
            expect(folded[RELEASED_KEY]).toEqual({ 'goal:x': T0 + 1000 });
            expect(merge(clone(folded), clone(tablet))['goal:x']).toBeUndefined();
            expect(foldPull(clone(folded), clone(tablet), {})['goal:x']).toBeUndefined();
        }
    });
});
