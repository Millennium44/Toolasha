/**
 * A merged push never reads this device's own expired entries as news from the gist.
 *
 * With one device every automatic push folds this device's copy with the gist's, and the sync then asks
 * whether a pull of the result would change this device's copy. Two records aged entries by the clock
 * inside that fold: the inventory reservation ledger (its load sweep drops claims past the TTL with no
 * tombstone, and the fold brought the gist's stale copy straight back) and the market listing tombstones
 * (the fold aged this device's record, which keeps an aged-out tombstone until its next write). Either way
 * the fold of this device's own copy differed from it, the gist was marked as holding news, and the next
 * pull latched the key behind a reload prompt, every cycle. Each record now registers a pull fold that
 * ages only the incoming side; the upload still ages both, so the gist sheds what every device swept.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        listStores: async () => [],
        getAllChecked: async () => ({ ok: true, rows: {} }),
        getAll: async () => ({}),
        tryGet: async () => ({ found: false, value: null }),
        beginRestore: async () => {},
        endRestore: async () => {},
        putAll: async () => 0,
        get: async () => null,
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
        tryGetAllKeys: async () => [],
        getMany: async () => new Map(),
    },
}));
vi.mock('../../core/settings-storage.js', () => ({ default: { reconcileKeyMigrationState: async () => {} } }));
vi.mock('../../utils/full-backup.js', () => ({
    reconcileRepairedTombstones: async (_store, entries) => ({ entries, read: {} }),
    tombstoneCompanionKey: () => null,
    importEverything: async () => ({ restored: {}, expected: {}, failed: [], complete: true }),
    stripExcludedKeys: (storeName, entries) => entries,
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getMarketListings: () => [],
        getCurrentCharacterId: () => 'c1',
        getCurrentCharacterGameMode: () => 'standard',
        getInventory: () => [],
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (key, fallback) => fallback },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { updatePrice: vi.fn(), updatePrices: vi.fn() } }));

const { TOMBSTONE_MAX_AGE_MS, mergeListingGraves } = await import('../market/estimated-listing-age.js');
const { RESERVATION_TTL_MS, RELEASED_KEY } = await import('../../utils/inventory-reservations.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { mergeForUpload, wholeKeyHashes } = await import('./sync-payload.js');

const NOW = Date.UTC(2026, 11, 2, 12);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const LEDGER_KEY = 'inventoryReservationLedger_c1';
const GRAVES_KEY = 'marketListingGraves_c1';

const clone = (value) => structuredClone(value);
const claim = (updatedAt, count = 3) => ({
    label: 'Plan',
    updatedAt,
    lines: [{ itemHrid: '/items/log', enhancementLevel: 0, count }],
});

/**
 * @param {string} store - Object store
 * @param {string} key - Storage key
 * @param {*} value - The record
 * @returns {string} A payload holding that one record
 */
const payloadOf = (store, key, value) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-12-02T00:00:00.000Z',
        syncScope: 'everything',
        stores: { [store]: { [key]: value } },
    });

/**
 * A baseline saying the gist is unmoved since the last exchange and this device has moved: the upload then
 * folds with this device's copy as the incoming side.
 * @param {string} store - Object store
 * @param {string} key - Storage key
 * @param {*} gist - The gist's copy
 * @returns {Object} The baseline
 */
function mineMovedBaseline(store, key, gist) {
    const hashes = wholeKeyHashes(payloadOf(store, key, gist));
    const [id] = Object.keys(hashes);
    return { [id]: { gist: hashes[id], local: 'an-older-local-copy' } };
}

/**
 * Every way an upload of this device's copy reaches the "does the gist hold news" check.
 * @param {string} store - Object store
 * @param {string} key - Storage key
 * @param {*} local - This device's stored copy
 * @param {*} gist - The gist's copy
 * @returns {void}
 */
function expectNoEcho(store, key, local, gist) {
    for (const baseline of [null, mineMovedBaseline(store, key, gist)]) {
        const { remoteAdds } = mergeForUpload(payloadOf(store, key, local), payloadOf(store, key, gist), baseline);
        expect(remoteAdds).toBe(false);
    }
    const registration = mergeForKey(store, key);
    for (const upload of [
        registration.merge(clone(local), clone(gist), { forUpload: true }),
        registration.merge(clone(gist), clone(local), { forUpload: true }),
    ]) {
        // What a pull of this device's own upload does to this device's copy: nothing
        expect(registration.foldPull(clone(local), clone(upload), { download: {} })).toEqual(local);
        // The upload loop guard: this device's copy folded onto the uploaded one adds nothing
        expect(registration.merge(clone(upload), clone(local))).toEqual(upload);
    }
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('inventory reservations: an expired claim is not news', () => {
    // This device, its load sweep already run: three live claims and one live release
    const local = {
        'goal:a': claim(NOW - DAY),
        'goal:b': claim(NOW - 2 * DAY, 5),
        'craftingPlan:/items/cheese': claim(NOW - 3 * DAY, 7),
        [RELEASED_KEY]: { 'goal:old': NOW - DAY },
    };
    // Its own copy in the gist, uploaded before the sweep: a claim and a release since past the TTL
    const gist = {
        ...clone(local),
        'goal:stale': claim(NOW - RESERVATION_TTL_MS - HOUR),
        [RELEASED_KEY]: { 'goal:old': NOW - DAY, 'goal:gone': NOW - RESERVATION_TTL_MS - 2 * HOUR },
    };

    test('a swept claim the gist still holds does not come back on a pull', () => {
        const swept = { 'goal:a': claim(NOW - DAY) };
        const own = { ...clone(swept), 'goal:stale': claim(NOW - RESERVATION_TTL_MS - HOUR) };

        const folded = mergeForKey('settings', LEDGER_KEY).foldPull(clone(swept), own, { download: {} });

        expect(folded).toEqual(swept);
    });

    test('a merged push of its own copy leaves no news for the next pull, in either orientation', () => {
        expectNoEcho('settings', LEDGER_KEY, local, gist);
    });

    test('the reported shape: an empty ledger against a gist holding one expired claim', () => {
        expectNoEcho('settings', LEDGER_KEY, {}, { 'goal:stale': claim(NOW - RESERVATION_TTL_MS - HOUR) });
    });

    test('the baseline helper does turn the upload round: a tie goes to this device only then', () => {
        const mine = { 'goal:a': claim(NOW - DAY, 1) };
        const theirs = { 'goal:a': claim(NOW - DAY, 2) };
        const countUploaded = (baseline) =>
            JSON.parse(
                mergeForUpload(
                    payloadOf('settings', LEDGER_KEY, mine),
                    payloadOf('settings', LEDGER_KEY, theirs),
                    baseline
                ).text
            ).stores.settings[LEDGER_KEY]['goal:a'].lines[0].count;

        expect(countUploaded(null)).toBe(2);
        expect(countUploaded(mineMovedBaseline('settings', LEDGER_KEY, theirs))).toBe(1);
    });

    test('a claim that expired this session, not yet swept, makes no echo either', () => {
        const unswept = { ...clone(local), 'goal:expiring': claim(NOW - RESERVATION_TTL_MS - 60_000) };
        expectNoEcho('settings', LEDGER_KEY, unswept, { ...clone(unswept), ...clone(gist) });
    });

    test('the upload sheds expired claims and releases from both sides, so the gist does not grow', () => {
        const { merge } = mergeForKey('settings', LEDGER_KEY);
        for (const upload of [merge(clone(local), clone(gist)), merge(clone(gist), clone(local))]) {
            expect(upload['goal:stale']).toBeUndefined();
            expect(upload[RELEASED_KEY]).toEqual({ 'goal:old': NOW - DAY });
            expect(Object.keys(upload).sort()).toEqual(
                ['craftingPlan:/items/cheese', 'goal:a', 'goal:b', RELEASED_KEY].sort()
            );
        }
    });

    test('a live claim from another device arrives; a released one does not come back', () => {
        const { foldPull, merge } = mergeForKey('settings', LEDGER_KEY);
        const peer = {
            'goal:peer': claim(NOW - 6 * DAY),
            // A peer still carrying the copy this device released
            'goal:old': claim(NOW - 2 * DAY),
        };

        for (const folded of [foldPull(clone(local), clone(peer), {}), merge(clone(local), clone(peer))]) {
            expect(folded['goal:peer']).toEqual(peer['goal:peer']);
            expect(folded['goal:old']).toBeUndefined();
            expect(folded[RELEASED_KEY]).toEqual({ 'goal:old': NOW - DAY });
        }
    });

    test('a claim made after the release, on the reused owner id, still arrives', () => {
        const reclaimed = { 'goal:old': claim(NOW - HOUR, 9) };
        const folded = mergeForKey('settings', LEDGER_KEY).foldPull(clone(local), reclaimed, {});
        expect(folded['goal:old']).toEqual(reclaimed['goal:old']);
    });

    test('an expired release still covers a claim this device has not swept, and is not written back', () => {
        const unswept = { 'goal:x': claim(NOW - RESERVATION_TTL_MS - 3 * HOUR), 'goal:a': claim(NOW - DAY) };
        const peer = { [RELEASED_KEY]: { 'goal:x': NOW - RESERVATION_TTL_MS - 2 * HOUR } };

        const folded = mergeForKey('settings', LEDGER_KEY).foldPull(clone(unswept), peer, {});

        expect(folded).toEqual({ 'goal:a': claim(NOW - DAY) });
    });

    test('one owner on both sides: the later claim, whichever side holds it', () => {
        const { foldPull } = mergeForKey('settings', LEDGER_KEY);
        const newer = { 'goal:a': claim(NOW - HOUR, 11) };

        expect(foldPull(clone(local), clone(newer), {})['goal:a']).toEqual(newer['goal:a']);
        expect(foldPull(clone(newer), clone(local), {})['goal:a']).toEqual(newer['goal:a']);
    });

    test('a claim the owner cap evicted, still in the gist, is no news (#1206)', () => {
        // This device at the 200-owner cap; its gist copy predates the write that evicted goal:000
        const atCap = Object.fromEntries(
            Array.from({ length: 200 }, (_, i) => [`goal:${String(i + 1).padStart(3, '0')}`, claim(NOW - DAY + i)])
        );
        const gist = { ...clone(atCap), 'goal:000': claim(NOW - 2 * DAY) };
        delete gist['goal:200'];

        expectNoEcho('settings', LEDGER_KEY, atCap, gist);
    });

    test('a tombstone dropped by a re-claim, still in the gist, is no news', () => {
        const reclaimed = { 'goal:old': claim(NOW - HOUR, 9) };
        expectNoEcho('settings', LEDGER_KEY, reclaimed, { [RELEASED_KEY]: { 'goal:old': NOW - DAY } });
    });

    test('the pull fold is its own, so the sync never turns it round', () => {
        const registration = mergeForKey('settings', LEDGER_KEY);
        expect(registration.mergeForPull).not.toBe(registration.merge);
    });
});

describe('market listing tombstones: an aged-out tombstone is not news', () => {
    // This device's stored record, last written over a month after its oldest deletion
    const local = {
        removed: {
            190000001: NOW - TOMBSTONE_MAX_AGE_MS - DAY,
            190000002: NOW - 2 * DAY,
            190000003: NOW - DAY,
        },
        clearedThrough: 0,
        restored: [{ at: NOW - 5 * DAY, ids: [190000009] }],
    };
    // Its own copy in the gist, aged by the last merged push: one fewer
    const gist = mergeListingGraves(clone(local), clone(local), NOW);

    test('the record folded with itself on a pull is itself', () => {
        const folded = mergeForKey('marketListings', GRAVES_KEY).foldPull(clone(local), clone(local), {});
        expect(folded).toEqual(local);
    });

    test('a merged push of its own copy leaves no news for the next pull, in either orientation', () => {
        expect(Object.keys(gist.removed)).toHaveLength(2);
        expectNoEcho('marketListings', GRAVES_KEY, local, gist);
    });

    test('a live tombstone from another device arrives; an aged-out one does not', () => {
        const peer = {
            removed: { 190000004: NOW - HOUR, 190000005: NOW - TOMBSTONE_MAX_AGE_MS - HOUR },
            clearedThrough: 0,
        };

        const folded = mergeForKey('marketListings', GRAVES_KEY).foldPull(clone(local), peer, {});

        expect(folded.removed).toEqual({ ...local.removed, 190000004: NOW - HOUR });
        expect(folded.restored).toEqual(local.restored);
    });

    test('a restore stamp from another device takes back the older tombstones of its ids, not newer ones', () => {
        const peer = {
            removed: {},
            clearedThrough: 0,
            restored: [{ at: NOW - 36 * HOUR, ids: [190000002, 190000003] }],
        };

        const folded = mergeForKey('marketListings', GRAVES_KEY).foldPull(clone(local), peer, {});

        // 002 was deleted before the import and is restored; 003 was deleted after it and stays deleted
        expect(Object.keys(folded.removed).sort()).toEqual(['190000001', '190000003']);
        expect(folded.restored.map((stamp) => stamp.at)).toEqual([NOW - 36 * HOUR, NOW - 5 * DAY]);
    });

    test('the higher clear watermark stands on a pull', () => {
        const peer = { removed: {}, clearedThrough: 190000002 };
        const folded = mergeForKey('marketListings', GRAVES_KEY).foldPull(clone(local), peer, {});
        expect(folded.clearedThrough).toBe(190000002);
    });

    test("the record's own writes still age it, so it stays bounded", () => {
        expect(Object.keys(mergeListingGraves(clone(local), null, NOW).removed).sort()).toEqual([
            '190000002',
            '190000003',
        ]);
    });

    test('the pull fold is its own, so the sync never turns it round', () => {
        const registration = mergeForKey('marketListings', GRAVES_KEY);
        expect(registration.mergeForPull).not.toBe(registration.merge);
    });
});
