/**
 * A merged push never reads this device's own copy, or its own earlier upload, as news because of the clock.
 *
 * Four records aged this device's own markers by `Date.now()` inside the fold while the stored record ages them
 * only when it is written, so a fold of this device's own earlier upload differed from the copy it held and a
 * non-live-safe key latched a reload prompt. Each registers its own pull fold (so the sync never turns a pull
 * round: that branch ages the other side), which ages only the incoming side and keeps this device's own for up
 * to twice their age so a device that only pulls does not grow them without bound; the upload ages both sides.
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
    default: { on: () => {}, off: () => {}, getCurrentCharacterId: () => 'A' },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (key, fallback) => fallback },
}));

const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
const { mergeForUpload, wholeKeyHashes } = await import('./sync-payload.js');
const { createChunkedHistory, timeChunkId, TOMBSTONE_MAX_AGE_MS } = await import('../../utils/chunked-history.js');
await import('../combat/meter-history.js');
await import('../combat-sim/party-saved.js');
await import('../combat-sim/party-roster.js');

createChunkedHistory({
    storeName: 'testStore',
    prefix: 'clockRec',
    legacyKey: (charId) => `legacy_${charId}`,
    groupOf: (point) => timeChunkId(point?.t, 'month'),
    compare: (a, b) => a.t - b.t,
    label: 'ClockTest',
});

const NOW = Date.UTC(2026, 11, 2, 12);
const DAY = 24 * 60 * 60 * 1000;
const clone = (value) => structuredClone(value);

const payloadOf = (store, key, value) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-12-02T00:00:00.000Z',
        syncScope: 'everything',
        stores: { [store]: { [key]: value } },
    });

/** A baseline saying the gist is unmoved and this device has moved: the upload folds this device in as incoming */
function mineMovedBaseline(store, key, gist) {
    const hashes = wholeKeyHashes(payloadOf(store, key, gist));
    const [id] = Object.keys(hashes);
    return { [id]: { gist: hashes[id], local: 'an-older-local-copy' } };
}

const summary = (id, endedAt) => ({ id, type: 'combat', endedAt, basis: 'stream', favourite: false, name: null });
const stone = (at) => ({ at, fp: 'f', bulk: false });
const party = (id, updatedAt) => ({
    id,
    name: id,
    members: [],
    addedAt: 1,
    updatedAt,
});

/**
 * Each record: this device's stored copy (its own sweep already removed what expired), the gist's copy of it
 * (uploaded before that, so it still holds the expired marker), and the same record with a marker aged between
 * one and two times its limit, which a device that only pulls must still hold, and one older than that.
 */
const CASES = {
    'Saved meter sessions': (() => {
        const live = [summary('a', 3), summary('b', 2), summary('c', 1)];
        const withMarkers = (markers) => [...live, { deleted: markers }];
        return {
            store: 'combatExport',
            key: 'meterHistoryIndex_A_combat',
            ttl: 90 * DAY,
            local: withMarkers({ z: NOW - DAY }),
            gist: withMarkers({ z: NOW - DAY, y: NOW - 100 * DAY, x: NOW - 120 * DAY }),
            held: (age) => withMarkers({ z: NOW - DAY, old: NOW - age }),
            markersOf: (value) => Object.keys(value.find((element) => element.deleted)?.deleted || {}).sort(),
        };
    })(),
    'Combat Sim saved parties': (() => {
        const base = { savedAt: 5, parties: [party('sp-a', 30), party('sp-b', 20), party('sp-c', 10)], capped: {} };
        return {
            store: 'settings',
            key: 'combatSimSavedParties',
            ttl: 30 * DAY,
            local: { ...base, removed: { 'sp-z': NOW - DAY } },
            gist: { ...base, removed: { 'sp-z': NOW - DAY, 'sp-y': NOW - 40 * DAY, 'sp-x': NOW - 50 * DAY } },
            held: (age) => ({ ...base, removed: { 'sp-z': NOW - DAY, 'sp-old': NOW - age } }),
            markersOf: (value) => Object.keys(value.removed).sort(),
        };
    })(),
    'Combat Sim party finder roster': (() => {
        const base = { savedAt: 5, entries: [], builds: [] };
        return {
            store: 'settings',
            key: 'combatSimPartyRoster',
            ttl: 30 * DAY,
            local: { ...base, removed: { z: NOW - DAY } },
            gist: { ...base, removed: { z: NOW - DAY, y: NOW - 40 * DAY, x: NOW - 50 * DAY } },
            held: (age) => ({ ...base, removed: { z: NOW - DAY, old: NOW - age } }),
            markersOf: (value) => Object.keys(value.removed).sort(),
        };
    })(),
    'ClockTest deletions': {
        store: 'testStore',
        key: 'clockRecTomb_A',
        ttl: TOMBSTONE_MAX_AGE_MS,
        local: { c: stone(NOW - DAY), d: stone(NOW - 2 * DAY) },
        gist: {
            c: stone(NOW - DAY),
            d: stone(NOW - 2 * DAY),
            a: stone(NOW - 40 * DAY),
            b: stone(NOW - 50 * DAY),
        },
        held: (age) => ({ c: stone(NOW - DAY), d: stone(NOW - 2 * DAY), old: stone(NOW - age) }),
        markersOf: (value) => Object.keys(value).sort(),
    },
};

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
});

afterEach(() => {
    vi.useRealTimers();
});

describe.each(Object.entries(CASES))('%s', (label, c) => {
    const registration = () => mergeForKey(c.store, c.key);

    test('is the registration the case is written for', () => {
        expect(registration().label).toBe(label);
    });

    test('has its own pull fold, so the sync never takes the swapped-roles branch', () => {
        expect(registration().mergeForPull).not.toBe(registration().merge);
    });

    test('a marker this device aged away does not come back from its own earlier upload', () => {
        // The gist is unmoved and this device has: the orientation that folds the gist's copy as the base
        const { foldPull } = registration();
        expect(c.markersOf(foldPull(clone(c.local), clone(c.gist), {}))).toEqual(c.markersOf(c.local));
        const baseline = mineMovedBaseline(c.store, c.key, c.gist);
        const { remoteAdds } = mergeForUpload(
            payloadOf(c.store, c.key, c.local),
            payloadOf(c.store, c.key, c.gist),
            baseline
        );
        expect(remoteAdds).toBe(false);
    });

    test('a pull of this device’s own copy, markers past their age included, changes nothing', () => {
        const stored = c.held(c.ttl + 5 * DAY);
        const { foldPull, merge } = registration();
        expect(foldPull(clone(stored), clone(stored), {})).toEqual(stored);
        expect(merge(clone(stored), clone(stored))).toEqual(stored);
    });

    test('an upload ages both sides, so the gist sheds expired markers', () => {
        const { merge } = registration();
        for (const upload of [
            merge(clone(c.gist), clone(c.local), { forUpload: true }),
            merge(clone(c.local), clone(c.gist), { forUpload: true }),
        ]) {
            expect(c.markersOf(upload)).toEqual(c.markersOf(c.local));
        }
    });

    test('a pull-only device does not hold a marker for ever: past twice its age it goes', () => {
        const { foldPull } = registration();
        const tooOld = c.held(2 * c.ttl + DAY);
        expect(c.markersOf(foldPull(clone(tooOld), clone(tooOld), {}))).toEqual(c.markersOf(c.local));
        const within = c.held(2 * c.ttl - DAY);
        expect(foldPull(clone(within), clone(within), {})).toEqual(within);
    });

    test('a fresh marker from the other side still arrives', () => {
        const { foldPull } = registration();
        const peer = c.held(DAY);
        const union = [...new Set([...c.markersOf(c.local), ...c.markersOf(peer)])].sort();
        expect(c.markersOf(foldPull(clone(c.local), peer, {}))).toEqual(union);
    });
});
