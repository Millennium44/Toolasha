/**
 * A key this device deletes for good must not come back from the gist.
 *
 * An upload keeps every key only the gist holds, and a pull writes every key this device lacks, so a legacy
 * key the owner deletes on load went round forever: pulled, latched (a reload prompt), deleted by the owner on
 * the next load, kept by the next upload, pulled again. These run the real registrations through the real
 * upload merge and the real `applyPayload` (storage, the importer and the game are stood in for).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storeState = vi.hoisted(() => ({ stores: {} }));
const importedPayloads = vi.hoisted(() => []);

const storageMock = vi.hoisted(() => {
    const map = (name) => (storeState.stores[name] ||= {});
    const has = (name, key) => Object.prototype.hasOwnProperty.call(map(name), key);
    const read = (key, name) =>
        has(name, key) ? { found: true, value: structuredClone(map(name)[key]) } : { found: false, value: null };
    return {
        listStores: async () => Object.keys(storeState.stores),
        async getAllChecked(name) {
            return { ok: true, rows: await this.getAll(name) };
        },
        getAll: async (name) => structuredClone(map(name)),
        get: async (key, name, fallback = null) => (has(name, key) ? structuredClone(map(name)[key]) : fallback),
        tryGet: async (key, name) => read(key, name),
        tryGetMany: async (keys, name) => new Map(keys.map((key) => [key, read(key, name)])),
        tryGetAllKeys: async (name) => Object.keys(map(name)),
        getAllKeys: async (name) => Object.keys(map(name)),
        set: async (key, value, name) => {
            map(name)[key] = structuredClone(value);
            return true;
        },
        delete: async (key, name) => {
            delete map(name)[key];
            return true;
        },
        putAll: async (name, entries) => {
            Object.assign(map(name), structuredClone(entries));
            return Object.keys(entries).length;
        },
        isQuotaExceeded: () => false,
        beginRestore: async () => {},
        endRestore: async () => {},
        pendingWriteCount: () => 0,
        flushAll: async () => {},
    };
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/settings-storage.js', () => ({ default: { reconcileKeyMigrationState: vi.fn(async () => {}) } }));
vi.mock('../../utils/full-backup.js', () => ({
    reconcileRepairedTombstones: async (_store, entries) => ({ entries, read: {} }),
    tombstoneCompanionKey: () => null,
    importEverything: async (payload) => {
        importedPayloads.push(payload);
        return { restored: {}, failed: [], complete: true };
    },
    stripExcludedKeys: (_store, entries) => entries,
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'c1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../market/listing-archive.js', () => ({
    ARCHIVE_PREFIX: 'marketListingArchiveRec',
    default: { read: async () => [] },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: {},
        on: () => {},
        off: () => {},
        getMarketListings: () => [],
        getCurrentCharacterId: () => 'c1',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => null,
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => {},
        onSettingsLoaded: () => () => {},
    },
}));

// Imported for their registrations, as a page load makes them
const { recordKey, bucketOf } = await import('../market/trade-ledger-store.js');
await import('../guild/guild-trials-store.js');
const { applyPayload, mergeForUpload } = await import('./sync-payload.js');

const LEDGER = 'marketListings';
const GUILD = 'guildHistory';
const payload = (store, entries) =>
    JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-08-20T00:00:00.000Z',
        syncScope: 'everything',
        stores: { [store]: entries },
    });
const storeOf = (text, store) => JSON.parse(text).stores[store] || {};
const fill = (listingId, t) => ({
    t,
    itemHrid: '/items/a',
    enhancementLevel: 0,
    side: 'sell',
    quantity: 5,
    price: 100,
    coins: 475,
    listingId,
});
const T1 = Date.UTC(2026, 7, 10, 1);
const T2 = Date.UTC(2026, 7, 11, 1);
const dayOf = (t) => recordKey('c1', bucketOf({ t }));

beforeEach(() => {
    importedPayloads.length = 0;
    storeState.stores = { [LEDGER]: {}, [GUILD]: {}, settings: {} };
});

describe('the guild trials key an older build shared between characters', () => {
    const legacy = { weekStart: 1, tiles: { 'skilling::x': { samples: [1, 2] } } };
    const real = { weekStart: 1, tiles: { 'skilling::y': { samples: [3] } } };

    test('a merged upload takes it out of the gist and keeps the guilds', () => {
        const merged = mergeForUpload(
            payload(GUILD, { guildTrials_Creamland: real }),
            payload(GUILD, { guildTrials_default: legacy, guildTrials_Creamland: real }),
            null
        );

        expect(Object.keys(storeOf(merged.text, GUILD))).toEqual(['guildTrials_Creamland']);
        expect(merged.dropsFromRemote).toBe(true);
    });

    test('a pull does not write it here', async () => {
        await applyPayload(payload(GUILD, { guildTrials_default: legacy, guildTrials_Creamland: real }));

        expect(Object.keys(importedPayloads[0].stores[GUILD] || {})).toEqual(['guildTrials_Creamland']);
    });

    test('a guild whose name only starts with the legacy key is untouched', async () => {
        const other = { guildTrials_defaultGuild: real, guildTrials_default_2: real };
        const merged = mergeForUpload(payload(GUILD, {}), payload(GUILD, other), null);
        expect(Object.keys(storeOf(merged.text, GUILD)).sort()).toEqual(Object.keys(other).sort());

        await applyPayload(payload(GUILD, other));
        expect(Object.keys(importedPayloads[0].stores[GUILD]).sort()).toEqual(Object.keys(other).sort());
    });
});

describe('the trade ledger single key left behind by the split', () => {
    const rows = [fill(1, T1), fill(2, T2), fill(3, T2 + 5)];

    test('a merged upload from a device that no longer holds it carries the fills in day records', () => {
        const merged = mergeForUpload(
            payload(LEDGER, { [dayOf(T1)]: [rows[0]] }),
            payload(LEDGER, { tradeLedgerRecords_c1: rows }),
            null
        );
        const out = storeOf(merged.text, LEDGER);

        expect(Object.keys(out).sort()).toEqual([dayOf(T1), dayOf(T2)].sort());
        expect(out[dayOf(T1)].map((row) => row.listingId)).toEqual([1]);
        expect(out[dayOf(T2)].map((row) => row.listingId).sort()).toEqual([2, 3]);
        expect(merged.dropsFromRemote).toBe(true);
    });

    test('a pull writes the fills as day records and not the single key', async () => {
        await applyPayload(payload(LEDGER, { tradeLedgerRecords_c1: rows }));

        const written = importedPayloads[0].stores[LEDGER];
        expect(Object.keys(written)).not.toContain('tradeLedgerRecords_c1');
        expect(written[dayOf(T2)].map((row) => row.listingId).sort()).toEqual([2, 3]);
    });

    test('a device that still holds the single key (split not done) keeps it whole', () => {
        const merged = mergeForUpload(
            payload(LEDGER, { tradeLedgerRecords_c1: [rows[0]] }),
            payload(LEDGER, { tradeLedgerRecords_c1: rows }),
            null
        );

        expect(Object.keys(storeOf(merged.text, LEDGER))).toEqual(['tradeLedgerRecords_c1']);
    });

    test('a row with no time is filed the way the store files it, under the epoch day', () => {
        const odd = { ...fill(9, 0), t: undefined };
        const merged = mergeForUpload(payload(LEDGER, {}), payload(LEDGER, { tradeLedgerRecords_c1: [odd] }), null);

        expect(Object.keys(storeOf(merged.text, LEDGER))).toEqual([dayOf(0)]);
    });
});
