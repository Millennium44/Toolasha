import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * A gist repair reconciles the repaired record's tombstones as a pull does (issue #1177).
 *
 * Unlike `sync-repair.test.js`, `utils/full-backup.js` is real here: the reconcile, its companion rules and the
 * latch are the ones a pull uses. The storage fake answers `putIfDamaged` as one transaction (the real one is tested
 * against a fake IndexedDB in `core/storage-damaged-record.test.js`). Payloads are the real `{formatVersion,
 * exportedAt, stores}` shape; the keys are the real scoped ones: `enhancementTracker_sessions_<charId>` beside
 * `enhancementTracker_sessionTombstones_<charId>` (`{id: removedAt}`), and `marketListingArchiveRec_<charId>_<YYYY-MM>`
 * (an array of listings with numeric ids) beside `marketListingArchiveRecTomb_<charId>` (`{id: {at}}`).
 */

const state = vi.hoisted(() => ({
    stores: {},
    damaged: new Set(),
    unreadable: new Set(),
    puts: [],
    latched: [],
    failPut: null,
    onTryGet: null,
    /** The order the repair reads, writes and holds in */
    events: [],
}));

const id = (store, key) => `${store}:${key}`;

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        damagedRecords: () =>
            [...state.damaged].map((entry) => {
                const [store, ...rest] = entry.split(':');
                return { store, key: rest.join(':'), error: 'NotReadableError', at: 1, writtenBytes: null };
            }),
        async getAllChecked(name) {
            return { ok: true, rows: structuredClone(state.stores[name] || {}) };
        },
        listStores: async () => Object.keys(state.stores),
        tryGet: async (key, store) => {
            state.events.push(`read ${key}`);
            state.onTryGet?.(key, store);
            if (state.damaged.has(id(store, key)) || state.unreadable.has(id(store, key))) return null;
            const rows = state.stores[store] || {};
            return Object.hasOwn(rows, key)
                ? { found: true, value: structuredClone(rows[key]) }
                : { found: false, value: null };
        },
        wasReadableThisSession: () => false,
        putIfDamaged: async (key, store, value, companions, options) => {
            state.events.push('put');
            state.puts.push({ key, store, value, companions: structuredClone(companions) });
            if (options !== undefined) state.puts.at(-1).options = structuredClone(options);
            if (state.failPut) return state.failPut;
            if (!state.damaged.has(id(store, key))) return { written: false, reason: 'readable' };
            // As the real one does, in the write's own transaction: a companion changed since the caller read it
            for (const [companionKey, was] of Object.entries(options?.expect || {})) {
                if (JSON.stringify(state.stores[store]?.[companionKey]) !== JSON.stringify(was)) {
                    return { written: false, reason: 'companion-changed' };
                }
            }
            // One transaction: the record and every companion land together
            Object.assign((state.stores[store] ||= {}), { [key]: value }, structuredClone(companions || {}));
            state.damaged.delete(id(store, key));
            return { written: true };
        },
        deleteIfDamaged: async () => ({ deleted: false, reason: 'readable' }),
        finishRestore: (written) => {
            state.events.push('latch');
            state.latched.push(written);
        },
        beginRestore: async () => {
            state.events.push('begin');
        },
        endRestore: async () => {
            state.events.push('end');
        },
    },
}));

vi.mock('../../core/settings-storage.js', () => ({
    default: { reconcileKeyMigrationState: async () => {} },
}));

const { onSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const { _resetExternalKeys } = await import('./sync-external-keys.js');
const { buildPayloadJSON } = await import('./sync-payload.js');
const { repairFromGist } = await import('./sync-repair.js');

const SESSIONS = 'enhancementTracker_sessions_12345';
const GRAVES = 'enhancementTracker_sessionTombstones_12345';
const OTHER_GRAVES = 'enhancementTracker_sessionTombstones_67890';
const CHUNK = 'marketListingArchiveRec_12345_2026-11';
const TOMBS = 'marketListingArchiveRecTomb_12345';
const OTHER_TOMBS = 'marketListingArchiveRecTomb_67890';

const session = (startTime) => ({ startTime, totalAttempts: 3, itemHrid: '/items/holy_sword' });
const listing = (listingId, extra = {}) => ({ id: listingId, itemHrid: '/items/holy_sword', price: 1000, ...extra });

/** A downloaded gist: the real payload shape */
const gistOf = (stores, syncScope = 'settings') => ({
    payload: JSON.stringify({ formatVersion: 1, exportedAt: '2026-12-01T00:00:00.000Z', syncScope, stores }),
});

/** This device's last push (`exportedAt`): after every tombstone seeded below unless a test says otherwise */
const EXCHANGE_AT = 1700000001000;

const deps = (remote, exchangedAt = new Date(EXCHANGE_AT).toISOString()) => ({
    configured: true,
    busy: () => false,
    readGist: vi.fn(async () => remote),
    lastPushedAt: async () => exchangedAt,
});

const damage = (store, key, value = 'garbage') => {
    (state.stores[store] ||= {})[key] = value;
    state.damaged.add(id(store, key));
};

/** This device: s1 and s3 deleted here (s1 later restored on another device), another character's graves beside */
function seedSessions() {
    damage('settings', SESSIONS);
    state.stores.settings[GRAVES] = { s1: 1700000000000, s3: 1700000000500, s4: 1700000000900 };
    state.stores.settings[OTHER_GRAVES] = { s1: 1700000000000, s2: 1700000000100 };
}

/** The gist: s1 restored by another device, s2 kept; s3 and s4 not held, so still deleted */
const sessionsGist = () =>
    gistOf({
        settings: {
            [SESSIONS]: { s1: session(1), s2: session(2) },
            // The gist's own graves never come down with a repair: only the one record is taken
            [GRAVES]: { s9: 1700000000000 },
        },
    });

/** This device: listings 101 and 105 deleted here (101 later restored elsewhere), another character's beside */
function seedArchive() {
    state.stores.marketListings = {};
    damage('marketListings', CHUNK);
    state.stores.marketListings[TOMBS] = {
        101: { at: 1700000000000 },
        105: { at: 1700000000200, fp: '', bulk: false },
        107: { at: 1700000000300, bulk: true },
    };
    state.stores.marketListings[OTHER_TOMBS] = { 101: { at: 1700000000000 } };
}

/** The gist's chunk: 101 restored (held twice, as two devices' copies can leave it), 102 and 103 kept */
const archiveGist = () =>
    gistOf(
        {
            settings: {},
            marketListings: {
                [CHUNK]: [listing(101), listing(101, { price: 1200 }), listing(102), listing(103)],
            },
        },
        'everything'
    );

let offs = [];

beforeEach(() => {
    state.stores = { settings: {} };
    state.damaged = new Set();
    state.unreadable = new Set();
    state.puts = [];
    state.latched = [];
    state.failPut = null;
    state.onTryGet = null;
    state.events = [];
    _resetExternalKeys();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    offs = [];
});

afterEach(() => {
    for (const off of offs) off();
    vi.restoreAllMocks();
});

describe('the repair holds this tab’s writes as a pull does (issue #1192)', () => {
    test('waiting saves land before the tombstones are read, and new ones wait until the latch is up', async () => {
        seedSessions();

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(state.events).toEqual(['begin', `read ${GRAVES}`, 'put', 'latch', 'end']);
    });

    test('a repair that refuses after the hold began still releases it', async () => {
        seedSessions();
        state.unreadable.add(`settings:${GRAVES}`);

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: false, reason: 'tombstones-unreadable' });
        expect(state.events).toEqual(['begin', `read ${GRAVES}`, 'end']);
    });
});

describe('enhancement sessions repaired from the gist', () => {
    test('a session the gist restored loses its tombstone here; the others keep theirs', async () => {
        seedSessions();

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(state.stores.settings[SESSIONS]).toEqual({ s1: session(1), s2: session(2) });
        // s1 shows again; s3 and s4, which the gist's copy does not hold, stay deleted
        expect(state.stores.settings[GRAVES]).toEqual({ s3: 1700000000500, s4: 1700000000900 });
        // Another character's tombstones are not this record's
        expect(state.stores.settings[OTHER_GRAVES]).toEqual({ s1: 1700000000000, s2: 1700000000100 });
        // One write: the record and its tombstones together
        expect(state.puts).toHaveLength(1);
        expect(state.puts[0].companions).toEqual({ [GRAVES]: { s3: 1700000000500, s4: 1700000000900 } });
    });

    test('the next push carries no tombstone for the restored session', async () => {
        seedSessions();
        await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        const payload = JSON.parse(await buildPayloadJSON('settings'));

        expect(payload.stores.settings[GRAVES]).toEqual({ s3: 1700000000500, s4: 1700000000900 });
        expect(payload.stores.settings[SESSIONS]).toEqual({ s1: session(1), s2: session(2) });
    });

    test('the tombstones are latched and announced with the record, as a pull does', async () => {
        seedSessions();
        const heard = [];
        offs.push(onSyncPullApplied((written) => heard.push(written)));

        await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(state.latched).toHaveLength(1);
        expect([...state.latched[0].get('settings')].sort()).toEqual([GRAVES, SESSIONS].sort());
        expect(heard).toEqual([{ settings: [SESSIONS, GRAVES] }]);
    });

    test('with no tombstones stored here, none are written', async () => {
        damage('settings', SESSIONS);

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result.ok).toBe(true);
        expect(state.puts[0].companions).toEqual({});
        expect(Object.hasOwn(state.stores.settings, GRAVES)).toBe(false);
    });

    test('tombstones that cannot be read: nothing is written, the record stays damaged and unlatched', async () => {
        seedSessions();
        state.unreadable.add(id('settings', GRAVES));
        const before = structuredClone(state.stores);

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: false, reason: 'tombstones-unreadable' });
        expect(result.message).toMatch(/nothing was changed/i);
        expect(state.puts).toEqual([]);
        expect(state.latched).toEqual([]);
        expect(state.stores).toEqual(before);
        expect(state.damaged.has(id('settings', SESSIONS))).toBe(true);
    });

    test('a write that fails leaves the record and its tombstones as they were', async () => {
        seedSessions();
        state.failPut = { written: false, reason: 'aborted' };
        const before = structuredClone(state.stores);
        const heard = [];
        offs.push(onSyncPullApplied((written) => heard.push(written)));

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result.ok).toBe(false);
        expect(state.stores).toEqual(before);
        expect(state.stores.settings[GRAVES]).toEqual({ s1: 1700000000000, s3: 1700000000500, s4: 1700000000900 });
        expect(state.latched).toEqual([]);
        expect(heard).toEqual([]);
    });

    test('a sync that starts while the tombstones are read writes nothing', async () => {
        seedSessions();
        let syncing = false;
        // The sync starts during the tombstone read itself, so only a check after that read can see it
        state.onTryGet = (key) => {
            if (key === GRAVES) syncing = true;
        };

        const result = await repairFromGist(
            { store: 'settings', key: SESSIONS },
            { ...deps(sessionsGist()), busy: () => syncing }
        );

        expect(syncing).toBe(true);
        expect(result).toMatchObject({ ok: false, reason: 'busy' });
        expect(state.puts).toEqual([]);
        expect(state.stores.settings[GRAVES]).toEqual({ s1: 1700000000000, s3: 1700000000500, s4: 1700000000900 });
    });

    test('a gist link that changes while the tombstones are read writes nothing', async () => {
        seedSessions();
        let linked = true;
        state.onTryGet = (key) => {
            if (key === GRAVES) linked = false;
        };

        const result = await repairFromGist(
            { store: 'settings', key: SESSIONS },
            { ...deps(sessionsGist()), stillLinked: async () => linked }
        );

        expect(result).toMatchObject({ ok: false, reason: 'link-changed' });
        expect(state.puts).toEqual([]);
    });
});

describe('archived market listings repaired from the gist', () => {
    test('a listing the gist restored loses its tombstone; the others keep theirs', async () => {
        seedArchive();

        const result = await repairFromGist({ store: 'marketListings', key: CHUNK }, deps(archiveGist()));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(state.stores.marketListings[CHUNK].map((row) => row.id)).toEqual([101, 101, 102, 103]);
        expect(state.stores.marketListings[TOMBS]).toEqual({
            105: { at: 1700000000200, fp: '', bulk: false },
            107: { at: 1700000000300, bulk: true },
        });
        expect(state.stores.marketListings[OTHER_TOMBS]).toEqual({ 101: { at: 1700000000000 } });
        expect(Object.keys(state.puts[0].companions)).toEqual([TOMBS]);
        expect([...state.latched[0].get('marketListings')].sort()).toEqual([CHUNK, TOMBS].sort());
    });

    test('the next push carries no tombstone for the restored listing', async () => {
        seedArchive();
        await repairFromGist({ store: 'marketListings', key: CHUNK }, deps(archiveGist()));

        const payload = JSON.parse(await buildPayloadJSON('everything'));

        expect(Object.keys(payload.stores.marketListings[TOMBS]).sort()).toEqual(['105', '107']);
    });

    test('tombstones that cannot be read: nothing is written', async () => {
        seedArchive();
        state.unreadable.add(id('marketListings', TOMBS));
        const before = structuredClone(state.stores);

        const result = await repairFromGist({ store: 'marketListings', key: CHUNK }, deps(archiveGist()));

        expect(result).toMatchObject({ ok: false, reason: 'tombstones-unreadable' });
        expect(state.puts).toEqual([]);
        expect(state.stores).toEqual(before);
    });
});

describe("this device's own deletions since the last exchange", () => {
    /** Deleted here after the last exchange, in the write whose sessions blob was then damaged: never pushed */
    const T2 = EXCHANGE_AT + 60_000;

    test('a grave newer than the exchange stays, though the gist copy still holds the session', async () => {
        damage('settings', SESSIONS);
        // s1: deleted before the exchange and restored elsewhere since; s2: deleted here after the exchange
        state.stores.settings[GRAVES] = { s1: 1700000000000, s2: T2, s3: 1700000000500 };

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        // s2 stays hidden (its grave stands); s1, whose grave predates the exchange, shows again
        expect(state.stores.settings[GRAVES]).toEqual({ s2: T2, s3: 1700000000500 });

        const payload = JSON.parse(await buildPayloadJSON('settings'));
        expect(payload.stores.settings[GRAVES]).toEqual({ s2: T2, s3: 1700000000500 });
    });

    test('an archived listing deleted after the exchange keeps its stone', async () => {
        seedArchive();
        state.stores.marketListings[TOMBS][102] = { at: T2, fp: 'x', bulk: false };

        await repairFromGist({ store: 'marketListings', key: CHUNK }, deps(archiveGist()));

        expect(Object.keys(state.stores.marketListings[TOMBS]).sort()).toEqual(['102', '105', '107']);
        expect(state.stores.marketListings[TOMBS][102]).toEqual({ at: T2, fp: 'x', bulk: false });
    });

    test('no exchange on record, or one stamped ahead of this clock: every grave stays', async () => {
        for (const exchangedAt of [null, 'not a time', new Date(Date.now() + 3_600_000).toISOString()]) {
            state.stores = { settings: {} };
            state.damaged = new Set();
            seedSessions();

            const result = await repairFromGist(
                { store: 'settings', key: SESSIONS },
                deps(sessionsGist(), exchangedAt)
            );

            expect(result.ok).toBe(true);
            expect(state.stores.settings[GRAVES]).toEqual({ s1: 1700000000000, s3: 1700000000500, s4: 1700000000900 });
        }
    });
});

describe('another tab writing the tombstones during the repair', () => {
    test('a grave written between the read and the put is not overwritten; nothing is written', async () => {
        seedSessions();
        // The other tab's write lands right after the repair's own read of the tombstones
        state.onTryGet = (key) => {
            if (key !== GRAVES) return;
            state.onTryGet = null;
            queueMicrotask(() => {
                state.stores.settings[GRAVES] = { ...state.stores.settings[GRAVES], s7: EXCHANGE_AT + 5 };
            });
        };

        const result = await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(result).toMatchObject({ ok: false, reason: 'companion-changed' });
        expect(result.message).toMatch(/nothing was changed/i);
        expect(state.stores.settings[GRAVES]).toEqual({
            s1: 1700000000000,
            s3: 1700000000500,
            s4: 1700000000900,
            s7: EXCHANGE_AT + 5,
        });
        expect(state.damaged.has(id('settings', SESSIONS))).toBe(true);
        expect(state.latched).toEqual([]);
    });

    test('the put names the tombstones it was built from', async () => {
        seedSessions();

        await repairFromGist({ store: 'settings', key: SESSIONS }, deps(sessionsGist()));

        expect(state.puts[0].options).toEqual({
            expect: { [GRAVES]: { s1: 1700000000000, s3: 1700000000500, s4: 1700000000900 } },
        });
    });
});

describe('records without tombstones', () => {
    test('a record of no tombstone pair is written exactly as before, with no companions', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        // A tombstones-looking key that is not this record's companion stays out of it
        state.stores.settings[GRAVES] = { s1: 1700000000000 };
        const remote = gistOf({ settings: { toolasha_collapsedGroups: { market: true } } });

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, deps(remote));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(state.puts).toEqual([
            { key: 'toolasha_collapsedGroups', store: 'settings', value: { market: true }, companions: {} },
        ]);
        expect(state.stores.settings[GRAVES]).toEqual({ s1: 1700000000000 });
    });

    test('a damaged tombstones record itself is replaced from the gist without reconciling anything', async () => {
        damage('settings', GRAVES);
        state.stores.settings[SESSIONS] = { s1: session(1) };
        const remote = gistOf({ settings: { [GRAVES]: { s1: 1700000000000 } } });

        const result = await repairFromGist({ store: 'settings', key: GRAVES }, deps(remote));

        expect(result.ok).toBe(true);
        expect(state.puts).toEqual([{ key: GRAVES, store: 'settings', value: { s1: 1700000000000 }, companions: {} }]);
    });
});
