/**
 * Two game tabs on one character share the sessions key, and every attempt in
 * either tab saves the whole map. A tab used to write its memory whole once it
 * had loaded, so a session the other tab deleted or merged away came back on its
 * next save, and one the other tab started vanished. Saves now merge by session
 * id, with removals carried as tombstones.
 *
 * Each "tab" is a fresh import of the storage module over one shared database.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const dataManagerMock = vi.hoisted(() => ({
    currentCharacterId: 'market123',
    currentGameMode: 'standard',
    getCurrentCharacterId: vi.fn(() => dataManagerMock.currentCharacterId),
    getCurrentCharacterGameMode: vi.fn(() => dataManagerMock.currentGameMode),
    on: vi.fn(),
    off: vi.fn(),
}));

// One database for both tabs. Reads and writes copy, as IndexedDB does, so one
// tab's in-place edits never show through in the other's memory.
//
// With `deferCommits`, `set` behaves as the real `Storage._debouncedSave` does: the
// value is handed over at once and lands three seconds later, last timer wins.
// `update` is one readwrite transaction — the read and the write with nothing
// between them, which is what IndexedDB's per-store serialization across tabs gives.
const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    const read = async (key, store = 'settings', fallback = null) => {
        const held = storeFor(store).get(key);
        return held === undefined || held === null ? fallback : structuredClone(held);
    };
    const mock = {
        stores,
        storeFor,
        get: vi.fn(read),
        tryGet: vi.fn(async (key, store = 'settings') => {
            const held = storeFor(store).get(key);
            return held === undefined || held === null
                ? { found: false, value: null }
                : { found: true, value: structuredClone(held) };
        }),
        getJSON: vi.fn(read),
        deferCommits: false,
        teardownListeners: [],
        set: vi.fn(async (key, value, store = 'settings') => {
            const copy = structuredClone(value);
            if (!mock.deferCommits) {
                storeFor(store).set(key, copy);
                return true;
            }
            setTimeout(() => storeFor(store).set(key, copy), 3000);
            return true;
        }),
        update: vi.fn(async (key, mutate, store = 'settings') => {
            await Promise.resolve();
            const held = storeFor(store).get(key);
            const found = held !== undefined;
            const next = mutate(found ? structuredClone(held) : undefined, found);
            if (next === undefined) return { written: false, value: held };
            storeFor(store).set(key, structuredClone(next));
            return { written: true, value: next };
        }),
        onBeforeTeardown: vi.fn((listener) => {
            mock.teardownListeners.push(listener);
            return () => {};
        }),
        // What `importEverything` restores through
        listStores: vi.fn(async () => Array.from(stores.keys())),
        putAll: vi.fn(async (store, entries) => {
            for (const [key, value] of Object.entries(entries)) storeFor(store).set(key, structuredClone(value));
            return Object.keys(entries).length;
        }),
        beginRestore: vi.fn(async () => {}),
        finishRestore: vi.fn(() => {}),
        endRestore: vi.fn(async () => {}),
        delete: vi.fn(async (key, store = 'settings') => storeFor(store).delete(key)),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
        getAll: vi.fn(async (store = 'settings') => structuredClone(Object.fromEntries(storeFor(store)))),
        getAllChecked: async (...args) => ({
            ok: true,
            rows: await vi.fn(async (store = 'settings') => structuredClone(Object.fromEntries(storeFor(store))))(
                ...args
            ),
        }),
    };
    return mock;
});

vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'market123',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/data-manager.js', () => ({ default: dataManagerMock }));
vi.mock('../../core/storage.js', () => ({ default: storageMock }));

const SESSIONS = 'enhancementTracker_sessions_market123';
const TOMBSTONES = 'enhancementTracker_sessionTombstones_market123';
const settings = () => storageMock.storeFor('settings');
const stored = () => settings().get(SESSIONS);
/** The ids a tombstones map hides: the entries an older build reads (see `utils/session-marks.js` for the rest) */
const deletedIn = (graves) => Object.keys(graves || {}).filter((id) => !/^(through|restored):/.test(id));

/** A fresh copy of the storage module: one game tab */
async function openTab() {
    vi.resetModules();
    const tab = await import('./enhancement-storage.js');
    const sessions = await tab.loadSessions();
    return { ...tab, sessions };
}

const session = (id, at, attempts = 0) => ({ id, startTime: 1, lastUpdateTime: at, totalAttempts: attempts });

beforeEach(() => {
    storageMock.stores.clear();
    storageMock.deferCommits = false;
    storageMock.teardownListeners.length = 0;
});

afterEach(() => {
    vi.useRealTimers();
});

describe('two tabs saving the same sessions', () => {
    test('a deletion in one tab survives the other tab’s later save', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();
        const b = await openTab();

        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2']);

        // Tab B still holds s1, and its next attempt saves the map
        b.sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored())).toEqual(['s2']);
        expect(stored().s2.lastUpdateTime).toBe(300);
        // And B's own list has caught up, so it does not show the deleted one
        expect(Object.keys(b.sessions)).toEqual(['s2']);
    });

    test('a merge in one tab survives the other tab’s later save', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100, 3), s2: session('s2', 200, 4) });
        const a = await openTab();
        const b = await openTab();

        // As mergeSessionsIntoOne does: the newest absorbs the others, which are deleted
        a.sessions.s2.totalAttempts = 7;
        delete a.sessions.s1;
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();

        // B starts a run of its own and saves
        b.sessions.s3 = session('s3', 400, 1);
        const heldS2 = b.sessions.s2;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored())).toEqual(['s2', 's3']);
        expect(stored().s2.totalAttempts).toBe(7);
        // B took the merged copy without swapping the object it holds
        expect(b.sessions.s2).toBe(heldS2);
        expect(heldS2.totalAttempts).toBe(7);
    });

    test('a session started in one tab survives the other tab’s save', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100) });
        const a = await openTab();
        const b = await openTab();

        a.sessions.s2 = session('s2', 200, 1);
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();

        b.sessions.s1.lastUpdateTime = 150;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored())).toEqual(['s1', 's2']);
        expect(stored().s1.lastUpdateTime).toBe(150);
        expect(Object.keys(b.sessions)).toEqual(['s1', 's2']);
    });

    test('concurrent updates to one session keep the newer copy, whichever tab saves last', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100, 1) });
        const a = await openTab();
        const b = await openTab();

        a.sessions.s1.lastUpdateTime = 300;
        a.sessions.s1.totalAttempts = 5;
        b.sessions.s1.lastUpdateTime = 200;
        b.sessions.s1.totalAttempts = 3;

        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();
        expect(stored().s1).toMatchObject({ lastUpdateTime: 300, totalAttempts: 5 });

        // B moves past A, and its copy wins from then on
        b.sessions.s1.lastUpdateTime = 400;
        b.sessions.s1.totalAttempts = 6;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        expect(stored().s1).toMatchObject({ lastUpdateTime: 400, totalAttempts: 6 });
    });

    test('a gap one tab recorded survives the other tab’s newer copy, and a legacy session reads none', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100, 1), s2: session('s2', 100, 1) });
        const a = await openTab();
        const b = await openTab();

        // A records a gap; B, with more attempts and a later stamp, never saw it
        a.sessions.s1.gapAttempts = 3;
        a.sessions.s1.lastUpdateTime = 150;
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        b.sessions.s1.lastUpdateTime = 300;
        b.sessions.s1.totalAttempts = 5;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(stored().s1).toMatchObject({ totalAttempts: 5, gapAttempts: 3 });
        expect(b.sessions.s1.gapAttempts).toBe(3);
        expect(stored().s2.gapAttempts).toBeUndefined();
    });

    test('a stale writer after a reload reconcile keeps the gap watermark beside the gap count', async () => {
        const withLast = (actionId) => ({
            ...session('s1', 100, 10),
            lastAttempt: { level: 5, timestamp: 100, actionId, currentCount: 10 },
        });
        settings().set(SESSIONS, { s1: withLast('a1') });
        const a = await openTab();
        const b = await openTab();

        // A reconciles a snapshot at 14: the gap and watermark move, no stamp does
        a.sessions.s1.gapAttempts = 4;
        a.sessions.s1.lastAttempt = { ...a.sessions.s1.lastAttempt, gapThrough: 14 };
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        // B saves a stale copy of the same moment
        b.sessions.s1.coinCost = 50;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(stored().s1.gapAttempts).toBe(4);
        expect(stored().s1.lastAttempt.gapThrough).toBe(14);
        expect(b.sessions.s1.lastAttempt).toMatchObject({ currentCount: 10, gapThrough: 14 });
        // A reopen reads both: the same snapshot has nothing new to count
        const c = await openTab();
        expect(c.sessions.s1).toMatchObject({ gapAttempts: 4, lastAttempt: { gapThrough: 14 } });
    });

    test('an offline gap one tab recorded survives the other tab’s copy, once, on both sides', async () => {
        const gap = (from, charged = 0) => ({ from, to: from + 50, leg: 1, startCount: 1, count: 2, charged });
        settings().set(SESSIONS, { s1: session('s1', 100, 1), s2: session('s2', 100, 1) });
        const a = await openTab();
        const b = await openTab();

        a.sessions.s1.offlineGaps = [gap(10), gap(200)];
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        // B is newer, holds the first login's gap as it charged it, and never saw the second
        Object.assign(b.sessions.s1, { lastUpdateTime: 300, totalAttempts: 5, offlineGaps: [gap(10, 332)] });
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();
        expect(stored().s1).toMatchObject({ totalAttempts: 5, offlineGaps: [gap(10, 332), gap(200)] });

        // A takes B's copy and agrees with it
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        expect(a.sessions.s1.offlineGaps).toEqual([gap(10, 332), gap(200)]);
        expect(stored().s1.offlineGaps).toEqual([gap(10, 332), gap(200)]);
        expect(stored().s2).not.toHaveProperty('offlineGaps');
    });

    test('a gap watermark from a different action is never taken', async () => {
        const withLast = (actionId) => ({
            ...session('s1', 100, 10),
            lastAttempt: { level: 5, timestamp: 100, actionId, currentCount: 10 },
        });
        settings().set(SESSIONS, { s1: withLast('a1') });
        const a = await openTab();
        const b = await openTab();

        a.sessions.s1.lastAttempt = { ...a.sessions.s1.lastAttempt, gapThrough: 14 };
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        b.sessions.s1.lastAttempt = { level: 2, timestamp: 100, actionId: 'a2', currentCount: 3 };
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(b.sessions.s1.lastAttempt.gapThrough).toBeUndefined();
    });

    test('a tab that removes nothing keeps its own unsaved changes over a stale stored copy', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100, 1) });
        const a = await openTab();

        // A cost tracked between attempts moves no stamp; the stored copy is older
        a.sessions.s1.coinCost = 50;
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();

        expect(stored().s1.coinCost).toBe(50);
    });

    test('tombstones expire after the time to live', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();

        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s1']);

        vi.setSystemTime(Date.now() + a.TOMBSTONE_TTL_MS + 1);
        await a.deleteSession(a.sessions, 's2');
        await a.flushSessionWrites();

        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s2']);
    });
});

describe('two tabs whose saves overlap', () => {
    test('both tabs’ changes survive two saves asked for before either has landed', async () => {
        vi.useFakeTimers();
        storageMock.deferCommits = true;
        settings().set(SESSIONS, { s1: session('s1', 100, 1) });
        const a = await openTab();
        const b = await openTab();

        // A starts a session; B, still holding only s1, records an attempt on it.
        // Both ask to save before either write has reached the database.
        a.sessions.s2 = session('s2', 200, 1);
        await a.saveSessions(a.sessions);
        b.sessions.s1.lastUpdateTime = 300;
        b.sessions.s1.totalAttempts = 2;
        await b.saveSessions(b.sessions);
        await vi.advanceTimersByTimeAsync(10_000);
        await a.flushSessionWrites();
        await b.flushSessionWrites();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(Object.keys(stored())).toEqual(['s1', 's2']);
        expect(stored().s1.totalAttempts).toBe(2);
    });

    test('a tab that closes before its save has run still lands it, through the page-close hook', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100, 1) });
        const a = await openTab();
        const b = await openTab();
        expect(storageMock.teardownListeners).toHaveLength(2);

        a.sessions.s2 = session('s2', 200, 1);
        await a.saveSessions(a.sessions);
        b.sessions.s1.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        expect(stored().s2).toBeUndefined();

        // A's page closes inside its delay: its listener (registered first) writes now
        storageMock.teardownListeners[0]('pagehide');
        await vi.advanceTimersByTimeAsync(0);
        expect(Object.keys(stored())).toEqual(['s1', 's2']);

        await vi.advanceTimersByTimeAsync(10_000);
        await b.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s1', 's2']);
        expect(stored().s1.lastUpdateTime).toBe(300);
    });
});

describe('a deleted session a stale tab wrote back', () => {
    test('stays gone once its tombstone has expired, and the tombstone is pruned only after', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();
        const b = await openTab();

        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2']);

        // B, which never read A's tombstone, closes inside its save delay: the page-close
        // write folds with B's old tombstones and puts s1 back under the sessions key
        b.sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        storageMock.teardownListeners[1]('pagehide');
        await vi.advanceTimersByTimeAsync(0);
        expect(Object.keys(stored())).toEqual(['s2', 's1']);

        // Long after the tombstone's time to live, a tab opens and saves twice
        vi.setSystemTime(Date.now() + a.TOMBSTONE_TTL_MS + 1);
        const c = await openTab();
        expect(Object.keys(c.sessions)).toEqual(['s2']);

        await c.saveSessions(c.sessions);
        await c.flushSessionWrites();
        // The fold dropped s1 from what it wrote, and kept the tombstone it read s1 under
        expect(Object.keys(stored())).toEqual(['s2']);
        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s1']);

        await c.saveSessions(c.sessions);
        await c.flushSessionWrites();
        // Nothing left to hide: the tombstone goes, and s1 does not come back
        expect(settings().get(TOMBSTONES)).toEqual({});
        expect(Object.keys(stored())).toEqual(['s2']);
        const reloaded = await openTab();
        expect(Object.keys(reloaded.sessions)).toEqual(['s2']);
    });

    test('an expired tombstone of the departing character still hides a session a switch wrote back', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-01T00:00:00Z'));
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();
        const b = await openTab();
        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();

        // B's departing write, overtaken by a switch, folds with B's stale tombstones
        b.sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        b.resetPendingSessionCache();
        await vi.advanceTimersByTimeAsync(10_000);
        await b.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2', 's1']);

        vi.setSystemTime(Date.now() + a.TOMBSTONE_TTL_MS + 1);
        const c = await openTab();
        expect(Object.keys(c.sessions)).toEqual(['s2']);
        await c.saveSessions(c.sessions);
        await c.flushSessionWrites();
        await c.saveSessions(c.sessions);
        await c.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2']);
        expect(settings().get(TOMBSTONES)).toEqual({});
    });
});

describe('a character switch inside the save delay', () => {
    test('a session deleted just before switching is not folded back out of storage', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();

        await a.deleteSession(a.sessions, 's1');
        // The switch overtakes the delayed save: the departing write lands afterwards
        a.resetPendingSessionCache();
        await vi.advanceTimersByTimeAsync(10_000);
        await a.flushSessionWrites();

        expect(Object.keys(stored())).toEqual(['s2']);
    });
});

describe('a full backup', () => {
    test('carries a session still waiting out its save delay', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100) });
        const a = await openTab();
        a.sessions.s2 = session('s2', 200, 1);
        await a.saveSessions(a.sessions);
        expect(stored().s2).toBeUndefined();

        const { exportEverythingJSON } = await import('../../utils/full-backup.js');
        const backup = JSON.parse(await exportEverythingJSON());
        expect(Object.keys(backup.stores.settings[SESSIONS])).toEqual(['s1', 's2']);
    });
});

describe('a save that cannot read the tombstones', () => {
    test('writes nothing, rather than folding against a stale set of removals', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100) });
        const a = await openTab();
        const probe = storageMock.tryGet.getMockImplementation();
        storageMock.tryGet.mockImplementation(async (key, store) => (key === TOMBSTONES ? null : probe(key, store)));
        try {
            a.sessions.s2 = session('s2', 200, 1);
            await a.saveSessions(a.sessions);
            await a.flushSessionWrites();

            expect(Object.keys(stored())).toEqual(['s1']);
            // Kept in memory for the next save that can read them
            expect(Object.keys(a.sessions)).toEqual(['s1', 's2']);
        } finally {
            storageMock.tryGet.mockImplementation(probe);
        }

        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s1', 's2']);
    });
});

describe('restoring a backup', () => {
    /** A backup file of the settings store as it stands, minus the keys named */
    const backupOf = (...without) => {
        const entries = Object.fromEntries(settings());
        for (const key of without) delete entries[key];
        return {
            formatVersion: 1,
            exportedAt: '2026-10-01T00:00:00.000Z',
            stores: { settings: structuredClone(entries) },
        };
    };

    test('a backup from before a deletion, with no tombstones in it, brings the session back after a reload', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        // Taken before tombstones existed: the sessions key and nothing else
        const backup = backupOf();
        const a = await openTab();
        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s1']);

        const { importEverything } = await import('../../utils/full-backup.js');
        expect((await importEverything(backup)).complete).toBe(true);

        const reloaded = await openTab();
        expect(Object.keys(reloaded.sessions)).toEqual(['s1', 's2']);
    });

    test('a restore keeps the tombstones of sessions it does not bring back', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        const a = await openTab();
        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        // The backup holds s1 again but never had s3
        const backup = backupOf(TOMBSTONES);
        backup.stores.settings[SESSIONS] = { s1: session('s1', 100), s2: session('s2', 200) };
        await a.deleteSession(a.sessions, 's3');
        await a.flushSessionWrites();

        const { importEverything } = await import('../../utils/full-backup.js');
        await importEverything(backup);

        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s3']);
        const reloaded = await openTab();
        expect(Object.keys(reloaded.sessions)).toEqual(['s1', 's2']);
    });

    test('a backup that carries tombstones restores them, less any session it restores', async () => {
        settings().set(SESSIONS, { s2: session('s2', 200) });
        settings().set(TOMBSTONES, { s1: Date.now(), s4: Date.now() });
        const backup = backupOf();
        backup.stores.settings[SESSIONS] = { s1: session('s1', 100), s2: session('s2', 200) };
        settings().set(TOMBSTONES, { s9: Date.now() });

        const { importEverything } = await import('../../utils/full-backup.js');
        await importEverything(backup);

        expect(deletedIn(settings().get(TOMBSTONES))).toEqual(['s4']);
        const reloaded = await openTab();
        expect(Object.keys(reloaded.sessions)).toEqual(['s1', 's2']);
    });
});

describe('another tab clears a tombstone for a session the gist brought back (issue #1192)', () => {
    /**
     * What tab A's pull (or its gist repair) does: writes the gist's sessions map, which holds s1 again, and this
     * device's tombstones less the ids it holds (`reconcileRestoredTombstones`), through the real restore path
     */
    const restoreInOtherTab = async (sessions) => {
        const { importEverything } = await import('../../utils/full-backup.js');
        const payload = {
            formatVersion: 1,
            exportedAt: '2026-12-01T00:00:00.000Z',
            stores: { settings: { [SESSIONS]: structuredClone(sessions) } },
        };
        expect((await importEverything(payload)).complete).toBe(true);
        // What follows is a later act: a restore and a deletion in one millisecond cannot be told apart
        if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 1);
        else await new Promise((resolve) => setTimeout(resolve, 2));
    };
    const graves = () => deletedIn(settings().get(TOMBSTONES)).sort();

    test('a tab still holding the cleared tombstone does not write it back, nor drop the session', async () => {
        settings().set(SESSIONS, {
            s1: session('s1', 100),
            s2: session('s2', 200),
            s3: session('s3', 300),
            s4: session('s4', 400),
        });
        const b = await openTab();
        // B deletes s1 and s4: both tombstones land and B holds them
        await b.deleteSession(b.sessions, 's1');
        await b.deleteSession(b.sessions, 's4');
        await b.flushSessionWrites();
        expect(graves()).toEqual(['s1', 's4']);

        // Tab A takes in the gist, where another device brought s1 back
        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        expect(graves()).toEqual(['s4']);

        // B's next removal saves its tombstones, and its next attempt folds the sessions
        await b.deleteSession(b.sessions, 's3');
        b.sessions.s2.lastUpdateTime = 500;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(graves()).toEqual(['s3', 's4']);
        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(Object.keys(b.sessions).sort()).toEqual(['s1', 's2']);
        // The other character's key is never touched
        expect(settings().get('enhancementTracker_sessionTombstones_iron456')).toBeUndefined();
    });

    test('an attempt saved with no removal keeps the restored session too', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200) });

        b.sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(graves()).toEqual([]);
    });

    test('a tab that only read the tombstone from storage drops it as well', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const a = await openTab();
        await a.deleteSession(a.sessions, 's1');
        await a.flushSessionWrites();
        // B never deleted anything: it holds s1's tombstone because it read it
        const b = await openTab();
        b.sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 300) });

        b.sessions.s2.lastUpdateTime = 400;
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(graves()).toEqual([]);
    });

    test('deleting the restored session again in that tab, after the clear, still deletes it', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200) });

        // B's next attempt takes s1 in, and the player deletes it again
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();
        expect(Object.keys(b.sessions).sort()).toEqual(['s1', 's2']);
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        expect(graves()).toEqual(['s1']);
        expect(Object.keys(stored())).toEqual(['s2']);
    });

    test('a deletion whose write failed before the restore does not undo the restore when it lands', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();
        const update = storageMock.update.getMockImplementation();
        // B's tombstone write fails; its sessions write is left to land
        storageMock.update.mockImplementation(async (key, mutate, store) =>
            key === TOMBSTONES ? { written: false } : update(key, mutate, store)
        );
        try {
            await b.deleteSession(b.sessions, 's1');
            await b.flushSessionWrites();
        } finally {
            storageMock.update.mockImplementation(update);
        }
        expect(settings().get(TOMBSTONES)).toBeUndefined();

        // Meanwhile the gist brings s1 back, with no tombstone to clear
        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200) });

        // B's retry lands after it, but the deletion was made before the restore: the later act stands
        await b.flushSessionWrites();
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(graves()).toEqual([]);
        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
    });

    test('a tombstone whose transaction aborted is not mistaken for one another tab took away', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        settings().set(TOMBSTONES, { s9: Date.now() });
        const b = await openTab();
        const update = storageMock.update.getMockImplementation();
        storageMock.update.mockImplementation(async (key, mutate, store) => {
            if (key !== TOMBSTONES) return update(key, mutate, store);
            // The fold runs, as in a transaction that then aborts: nothing is put down
            mutate(structuredClone(settings().get(TOMBSTONES)), true);
            return { written: false };
        });
        try {
            await b.deleteSession(b.sessions, 's1');
            await b.flushSessionWrites();
        } finally {
            storageMock.update.mockImplementation(update);
        }
        expect(graves()).toEqual(['s9']);

        await b.flushSessionWrites();
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();

        expect(graves()).toEqual(['s1', 's9']);
        expect(Object.keys(stored())).toEqual(['s2']);
    });

    test('a character switch starts the arriving character with nothing seen', async () => {
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200) });
        // B switches away and back before saving again: its tombstones are read afresh
        b.resetPendingSessionCache();
        const sessions = await b.loadSessions();
        sessions.s2.lastUpdateTime = 300;
        await b.saveSessions(sessions);
        await b.flushSessionWrites();

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(graves()).toEqual([]);
    });

    test('a switch overtaking a waiting save does not drop the restored session from storage', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });

        // B's next attempt waits out its delay, and a switch overtakes it: the departing write folds with the
        // tombstones B held at the switch, s1's among them
        b.sessions.s2.lastUpdateTime = 400;
        await b.saveSessions(b.sessions);
        b.resetPendingSessionCache();
        await vi.advanceTimersByTimeAsync(10_000);
        await b.flushSessionWrites();

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2', 's3']);
        expect(stored().s2.lastUpdateTime).toBe(400);
        expect(graves()).toEqual([]);
    });

    test('a tombstone write a switch overtook does not write back the one another tab cleared', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });

        // B's next tombstone write fails without folding, so the switch issues it as the departing write
        const update = storageMock.update.getMockImplementation();
        let failed = false;
        storageMock.update.mockImplementation(async (key, mutate, store) => {
            if (key === TOMBSTONES && !failed) {
                failed = true;
                return { written: false };
            }
            return update(key, mutate, store);
        });
        try {
            await b.deleteSession(b.sessions, 's3');
            await vi.advanceTimersByTimeAsync(0);
            expect(failed).toBe(true);
            b.resetPendingSessionCache();
            await vi.advanceTimersByTimeAsync(10_000);
            await b.flushSessionWrites();
        } finally {
            storageMock.update.mockImplementation(update);
        }

        expect(graves()).toEqual(['s3']);
        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
    });

    test('the page-close write of a waiting save does not drop the restored session from storage', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200) });

        // B closes inside its next save's delay: the page-close write runs with no fresh read of the tombstones
        b.sessions.s2.lastUpdateTime = 400;
        await b.saveSessions(b.sessions);
        storageMock.teardownListeners.at(-1)('pagehide');
        await vi.advanceTimersByTimeAsync(0);

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(stored().s2.lastUpdateTime).toBe(400);
    });

    test('the page-close write still applies a removal made just before it', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200) });
        const b = await openTab();

        await b.deleteSession(b.sessions, 's1');
        storageMock.teardownListeners.at(-1)('pagehide');
        await vi.advanceTimersByTimeAsync(0);

        expect(Object.keys(stored())).toEqual(['s2']);
        expect(graves()).toEqual(['s1']);
    });

    test('a switch overtaking a waiting save still applies a removal made just before it', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        const b = await openTab();
        await b.deleteSession(b.sessions, 's1');
        await b.flushSessionWrites();

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });

        // The restored s1 is in B's next fold only; s3 is deleted and the switch comes before the save lands
        await b.deleteSession(b.sessions, 's3');
        b.resetPendingSessionCache();
        await vi.advanceTimersByTimeAsync(10_000);
        await b.flushSessionWrites();

        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
        expect(graves()).toEqual(['s3']);
    });

    test('a tombstone this tab wrote and another tab cleared before this tab read it back stays cleared', async () => {
        vi.useFakeTimers();
        settings().set(SESSIONS, { s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        const b = await openTab();
        // The tombstone lands at once; the sessions save, whose fold reads the tombstones, waits out its delay
        await b.deleteSession(b.sessions, 's1');
        await vi.advanceTimersByTimeAsync(0);
        expect(graves()).toEqual(['s1']);

        await restoreInOtherTab({ s1: session('s1', 100), s2: session('s2', 200), s3: session('s3', 300) });
        expect(graves()).toEqual([]);

        await b.deleteSession(b.sessions, 's3');
        await vi.advanceTimersByTimeAsync(10_000);
        await b.flushSessionWrites();

        expect(graves()).toEqual(['s3']);
        expect(Object.keys(stored()).sort()).toEqual(['s1', 's2']);
    });
});

describe('sessions merged by hand', () => {
    const graves = () => deletedIn(settings().get(TOMBSTONES));

    async function mergedInOneTab() {
        settings().set(SESSIONS, { s1: session('s1', 100, 3), s2: session('s2', 200, 5) });
        const a = await openTab();
        const { foldSessions } = await import('./enhancement-session.js');
        foldSessions([a.sessions.s1, a.sessions.s2]);
        delete a.sessions.s1;
        return a;
    }

    test('the merged one is not marked deleted before the merge is stored', async () => {
        const a = await mergedInOneTab();
        await a.saveSessions(a.sessions);
        // A page that dies here still has both
        expect(graves()).toEqual([]);
        expect(Object.keys(stored())).toEqual(['s1', 's2']);

        await a.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2']);
        expect(stored().s2.totalAttempts).toBe(8);
        expect(graves()).toEqual(['s1']);
        // Stamped alike, so a later deletion of it can be told from the merge
        expect(stored().s2.mergedParts[0]).toMatchObject({ id: 's1', totalAttempts: 3 });
        expect(stored().s2.mergedParts[0].mergedAt).toBe(settings().get(TOMBSTONES).s1);
    });

    test('a page that closes before the deletion lands leaves the merge, and the next load puts the deletion down', async () => {
        const a = await mergedInOneTab();
        await a.saveSessions(a.sessions);
        // The page-close write folds and stores the sessions; the tombstones' own write comes too late
        const update = storageMock.update.getMockImplementation();
        storageMock.update.mockImplementation(async (key, ...rest) =>
            key === TOMBSTONES ? false : update(key, ...rest)
        );
        storageMock.teardownListeners.at(-1)('pagehide');
        await new Promise((resolve) => setTimeout(resolve, 20));
        storageMock.update.mockImplementation(update);
        expect(stored().s2.totalAttempts).toBe(8);
        expect(graves()).toEqual([]);

        const b = await openTab();
        expect(Object.keys(b.sessions)).toEqual(['s2']);
        await b.flushSessionWrites();
        expect(settings().get(TOMBSTONES).s1).toBe(stored().s2.mergedParts[0].mergedAt);
    });

    test('a stale tab that went on with the merged-away session does not count it twice', async () => {
        const a = await mergedInOneTab();
        const b = await openTab();
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        const own = b.sessions.s1;
        Object.assign(own, { totalAttempts: 6, lastUpdateTime: 300 });
        await b.saveSessions(b.sessions);
        await b.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s2']);
        expect(stored().s2.totalAttempts).toBe(11);
    });

    test('deleting the merged session deletes what is in it, at one time', async () => {
        const a = await mergedInOneTab();
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        await a.deleteSession(a.sessions, 's2');
        await a.flushSessionWrites();
        expect(stored()).toEqual({});
        const marks = settings().get(TOMBSTONES);
        expect(graves().sort()).toEqual(['s1', 's2']);
        expect(marks.s1).toBe(marks.s2);
    });

    test('a merge into a session another tab deleted leaves the merged one listed', async () => {
        const a = await mergedInOneTab();
        const b = await openTab();
        await b.deleteSession(b.sessions, 's2');
        await b.flushSessionWrites();
        await a.saveSessions(a.sessions);
        await a.flushSessionWrites();
        expect(Object.keys(stored())).toEqual(['s1']);
        expect(stored().s1.totalAttempts).toBe(3);
        const reloaded = await openTab();
        expect(Object.keys(reloaded.sessions)).toEqual(['s1']);
    });
});
