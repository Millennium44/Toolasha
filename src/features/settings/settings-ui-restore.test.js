/**
 * @vitest-environment happy-dom
 *
 * Restore Backup, pressed as the button, over the real importer, the real sync manager's notes and the real merge.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fake = vi.hoisted(() => ({ db: new Map(), damaged: new Set(), refuse: new Set(), before: null }));

vi.mock('../../core/storage.js', () => {
    const rows = (store) => fake.db.get(store) ?? fake.db.set(store, new Map()).get(store);
    const DAMAGE = 'NotReadableError: The requested file could not be read';
    const healthy = (store) => [...rows(store)].filter(([key]) => !fake.damaged.has(key));
    const get = async (key, store = 'settings', fallback = null) =>
        rows(store).has(key) && !fake.damaged.has(key) ? structuredClone(rows(store).get(key)) : fallback;
    return {
        default: {
            listStores: async () => [...fake.db.keys()],
            getAllChecked: async (store) =>
                healthy(store).length === rows(store).size
                    ? { ok: true, rows: Object.fromEntries(rows(store)) }
                    : { ok: false, error: DAMAGE },
            readStoreKeyByKey: async (store) => ({
                ok: true,
                rows: Object.fromEntries(healthy(store)),
                damaged: [...rows(store).keys()].filter((key) => fake.damaged.has(key)),
            }),
            tryGet: async (key, store) => {
                if (fake.damaged.has(key)) return null;
                return { found: rows(store).has(key), value: structuredClone(rows(store).get(key) ?? null) };
            },
            get,
            getJSON: get,
            set: async (key, value, store) => Boolean(rows(store).set(key, value)),
            parseJSON: (raw, _key, fallback = null) => (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? fallback)),
            update: async (key, mutate, store) => {
                if (fake.refuse.has(key)) return null;
                const next = mutate(structuredClone(rows(store).get(key)), rows(store).has(key));
                if (next !== undefined) rows(store).set(key, structuredClone(next));
                return { written: next !== undefined, value: rows(store).get(key) };
            },
            FOLD_DELETE: 'fold-delete',
            writeTimeoutCount: () => fake.timeouts,
            putAll: async (store, entries, options) => {
                await fake.before?.('put', store, entries);
                if (fake.slow && store === 'settings' && Object.keys(entries).includes('script_settingsMap_c1')) {
                    // Given up on, and landing all the same: at once, or when the test says
                    const land = () => Object.entries(entries).forEach(([key, value]) => rows(store).set(key, value));
                    if (fake.slow === 'before') land();
                    else fake.land = land;
                    fake.timeouts += 1;
                    return 0;
                }
                if (fake.refuse.has(store) && !Object.keys(entries).some((key) => key.startsWith('toolasha_')))
                    return 0;
                for (const [key, value] of Object.entries(entries)) {
                    const next = options?.folds?.[key]?.(rows(store).get(key), value) ?? value;
                    if (next === 'fold-delete') rows(store).delete(key);
                    else rows(store).set(key, structuredClone(next));
                    fake.damaged.delete(key);
                }
                return Object.keys(entries).length;
            },
            delete: async (key, store) => {
                rows(store).delete(key);
                return true;
            },
            flushAll: async () => {},
            beginRestore: async () => {},
            finishRestore: () => {},
            endRestore: async () => fake.before?.('end'),
        },
    };
});
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async ({ choices }) => (fake.answers?.shift() ?? choices[0].value) || 'restore',
}));

const { default: settingsUI } = await import('./settings-ui.js');
const { exportEverythingJSON } = await import('../../utils/full-backup.js');
const { createChunkedHistory } = await import('../../utils/chunked-history.js');
const { default: syncManager } = await import('../sync/sync-manager.js');
const { applyPayload, exchangeBaseline, mergeForUpload } = await import('../sync/sync-payload.js');

const MAP = 'script_settingsMap_c1';
const STAMPS = `settings_changedAt_${MAP}`;
const settings = () => fake.db.get('settings');
const device = (stores) => {
    fake.db = new Map(Object.entries(stores).map(([store, rows]) => [store, new Map(Object.entries(rows))]));
    if (!fake.db.has('settings')) fake.db.set('settings', new Map());
    fake.damaged = new Set();
};
/** A backup made on a device holding `stores`, with these records damaged */
async function backupOf(stores, damaged = []) {
    device(stores);
    fake.damaged = new Set(damaged);
    return exportEverythingJSON();
}

/** Press Restore Backup and pick this file; returns once the handler can go no further */
async function pressRestore(json) {
    document.body.innerHTML = '';
    const host = document.createElement('div');
    document.body.appendChild(host);
    settingsUI.addUtilityButtons(host);
    let input;
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function () {
        input = this;
    });
    [...host.querySelectorAll('button')].find((el) => el.textContent.includes('Restore Backup')).click();
    click.mockRestore();
    Object.defineProperty(input, 'files', { value: [{ text: async () => json }] });
    input.dispatchEvent(new Event('change'));
    // Most restores end in a message, which a busy machine can take longer than a fixed wait to reach
    for (let i = 0; i < 60 && !alert.mock?.calls.length; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 20));
}

beforeEach(() => {
    Object.assign(fake, {
        db: new Map(),
        damaged: new Set(),
        refuse: new Set(),
        before: null,
        answers: null,
        slow: null,
    });
    fake.timeouts = 0;
    for (const level of ['warn', 'error', 'info']) vi.spyOn(console, level).mockImplementation(() => {});
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('alert', vi.fn());
});
afterEach(() => {
    // A page closed part way took these with it
    Object.assign(syncManager, { busy: false, _restoring: false });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('a backup restored while syncs run', () => {
    /** The sync lock: held by whom, and who waits */
    const lockManager = () => {
        const held = new Set();
        return {
            held,
            async request(name, options, run) {
                if (held.has(name)) return run(null);
                held.add(name);
                try {
                    return await run({ name });
                } finally {
                    held.delete(name);
                }
            },
        };
    };

    test.each([
        ['one that worked', false],
        ['one that did not', true],
    ])(
        'no sync can run from before the first write until it is recorded, nor is held by the message: %s',
        async (_n, bad) => {
            const locks = lockManager();
            const json = await backupOf({ settings: { a: 1 }, xpHistory: { x: 1 } });
            device({ settings: { a: 0 }, xpHistory: { x: 0 } });
            if (bad) fake.refuse.add('xpHistory');
            vi.stubGlobal('navigator', { locks });
            const during = [];
            fake.before = async (_what, _store, entries) => {
                // The unfinished-restore mark is this device's own, and goes last, once syncs may run again
                if (Object.keys(entries ?? {}).join() === 'toolasha_local_unfinishedRestore') return;
                during.push([Object.keys(entries ?? {}).join(), locks.held.has('toolasha-sync')]);
            };
            let atAlert = null;
            vi.stubGlobal('alert', () => (atAlert ??= locks.held.has('toolasha-sync')));
            await pressRestore(json);
            await vi.waitFor(() => expect(atAlert).toBe(false));
            expect(during.some(([keys]) => keys.includes('toolasha_sync_baseline'))).toBe(true);
            expect(during.filter(([, held]) => !held)).toEqual([]);
            expect(locks.held.has('toolasha-sync')).toBe(false);
        }
    );

    test('a restore that throws lets syncs run again before it says so', async () => {
        const locks = lockManager();
        const json = await backupOf({ settings: { a: 1 } });
        device({ settings: { a: 0 } });
        vi.stubGlobal('navigator', { locks });
        fake.before = () => {
            throw new Error('storage is gone');
        };
        let atAlert = null;
        vi.stubGlobal('alert', () => (atAlert ??= locks.held.has('toolasha-sync')));
        await pressRestore(json);
        await vi.waitFor(() => expect(atAlert).toBe(false));
    });
});

describe('settings history around a restored backup', () => {
    const NAME = 'actionBar_showProfit';
    const map = (isTrue) => ({ [NAME]: { id: NAME, type: 'checkbox', isTrue } });
    const historyOf = (id) => settings().get(`toolasha_local_settingsHistory_${id}`);
    const withHistory = (id) => ({
        [`toolasha_local_settingsHistory_${id}`]: {
            v: 1,
            days: [{ at: 1, day: '2026-12-01', values: { [NAME]: false }, unset: [] }],
            before: [],
        },
    });

    test('every character it writes gets a copy from before it, and is not told another script did it', async () => {
        const json = await backupOf({
            settings: { [MAP]: map(true), script_settingsMap_c2: map(true), script_settingsMap_shared: {} },
        });
        device({
            settings: {
                [MAP]: map(false),
                script_settingsMap_c2: map(false),
                script_settingsMap_c3: map(false),
                ...withHistory('c1'),
                ...withHistory('c2'),
                ...withHistory('c3'),
            },
        });
        await pressRestore(json);
        for (const id of ['c1', 'c2']) {
            expect(historyOf(id).before).toHaveLength(1);
            expect(historyOf(id).before[0]).toMatchObject({ kind: 'backup', values: { [NAME]: false } });
            expect(historyOf(id).replaced).toBe(true);
        }
        expect(historyOf('c3')).toEqual(withHistory('c3').toolasha_local_settingsHistory_c3);
    });

    test('one that did not land leaves no copy and no mark behind to hide a later loss', async () => {
        const json = await backupOf({ settings: { [MAP]: map(true) } });
        device({ settings: { [MAP]: map(false), ...withHistory('c1') } });
        fake.refuse.add('settings');
        await pressRestore(json);
        expect(settings().get(MAP)).toEqual(map(false));
        expect(historyOf('c1')).not.toHaveProperty('replaced');
        expect(historyOf('c1').before).toEqual([]);
    });

    test.each(['before', 'after'])(
        'a write given up on that lands %s the settings are read again leaves the copy',
        async (when) => {
            const json = await backupOf({ settings: { [MAP]: map(true) } });
            device({ settings: { [MAP]: map(false), ...withHistory('c1') } });
            fake.slow = when;
            await pressRestore(json);
            expect(settings().get(MAP)).toEqual(map(when === 'before'));
            fake.land?.();
            expect(settings().get(MAP)).toEqual(map(true));
            expect(historyOf('c1').before).toHaveLength(1);
            expect(historyOf('c1').before[0]).toMatchObject({ kind: 'backup', values: { [NAME]: false } });
        }
    );

    test('a copy that cannot be kept is asked about, and Cancel restores nothing', async () => {
        const json = await backupOf({ settings: { [MAP]: map(true) } });
        device({ settings: { [MAP]: map(false) } });
        fake.refuse.add('toolasha_local_settingsHistory_c1');
        fake.answers = ['restore', 'no'];
        await pressRestore(json);
        expect(settings().get(MAP)).toEqual(map(false));
        fake.answers = ['restore', 'go'];
        await pressRestore(json);
        expect(settings().get(MAP)).toEqual(map(true));
    });
});

describe('a backup saved without a companion record', () => {
    const map = (isTrue) => ({ opt: { id: 'opt', isTrue } });
    const stamps = { opt: { at: 5000, seq: null } };

    test.each([
        ['a new device', {}, []],
        ['one whose own stamps read', { settings: { [MAP]: map(false), [STAMPS]: stamps } }, []],
        ['the one whose stamps are damaged', { settings: { [MAP]: map(false), [STAMPS]: stamps } }, [STAMPS]],
    ])('without the settings change stamps: the next sync keeps the restored settings, on %s', async (_n, now, bad) => {
        const json = await backupOf({ settings: { [MAP]: map(true), [STAMPS]: { opt: { at: 1000 } } } }, [STAMPS]);
        device(now);
        fake.damaged = new Set(bad);
        await pressRestore(json);
        expect(settings().get(MAP)).toEqual(map(true));

        const body = (rows) =>
            JSON.stringify({ formatVersion: 1, exportedAt: 'x', syncScope: 'everything', stores: { settings: rows } });
        const mine = Object.fromEntries([...settings()].filter(([key]) => !key.startsWith('toolasha_')));
        const baseline = settings().get('toolasha_sync_baseline');
        const gist = body({ [MAP]: map(false), [STAMPS]: stamps });
        expect(JSON.parse(mergeForUpload(body(mine), gist, baseline).text).stores.settings[MAP]).toEqual(map(true));
    });

    const APPLIED = `settings_key_migrations_applied_${MAP}`;
    test.each([
        ['a backup saved without the record', { [APPLIED]: ['a'] }, [APPLIED], undefined],
        ['a whole backup from before there was one', {}, [], undefined],
        ['a backup that carries it', { [APPLIED]: ['a'] }, [], ['a']],
    ])('the upgrades a restored settings map still needs are not taken as done: %s', async (_n, extra, bad, want) => {
        const json = await backupOf({ settings: { [MAP]: map(true), ...extra } }, bad);
        const other = 'settings_key_migrations_applied_script_settingsMap_c2';
        device({ settings: { [MAP]: map(false), [APPLIED]: ['a', 'b'], [other]: ['a', 'b'] } });
        await pressRestore(json);
        expect(settings().get(MAP)).toEqual(map(true));
        expect(settings().get(APPLIED)).toEqual(want);
        // Another character's map, which the backup does not hold
        expect(settings().get(other)).toEqual(['a', 'b']);
    });

    test('without the session deletions: a session deleted here since is not left hidden', async () => {
        const SESSIONS = 'enhancementTracker_sessions';
        const GONE = 'enhancementTracker_sessionTombstones';
        const both = { s1: { id: 's1' }, s2: { id: 's2' } };
        const json = await backupOf({ settings: { [SESSIONS]: both, [GONE]: { old: 1 } } }, [GONE]);

        const deletedAt = Date.now() + 1000;
        device({ settings: { [SESSIONS]: { s2: { id: 's2' } }, [GONE]: { s1: deletedAt, s9: 8 } } });
        await pressRestore(json);
        expect(settings().get(SESSIONS)).toEqual(both);
        // Every restored session says so, or another device's deletion, heard of here or not, would take it again
        const marks = settings().get(GONE);
        expect(marks).toEqual({ s9: 8, 'restored:s1': expect.any(Number), 'restored:s2': expect.any(Number) });
        expect(marks['restored:s1']).toBeGreaterThanOrEqual(deletedAt);

        // The device they are still damaged on: left alone
        device({ settings: { [SESSIONS]: {}, [GONE]: { s9: 8 } } });
        fake.damaged = new Set([GONE]);
        await pressRestore(json);
        expect(settings().get(SESSIONS)).toEqual(both);
        expect(fake.damaged.has(GONE)).toBe(true);
    });
});

describe("a backup saved without a chunked history's deletions", () => {
    const history = createChunkedHistory({
        storeName: 'networthHistory',
        prefix: 'restoreGoneRec',
        legacyKey: (charId) => `restoreGone_${charId}`,
        groupOf: () => 'd',
        compare: (a, b) => a.t - b.t,
        identityOf: (row) => row.id,
    });
    const rows = [1, 2, 3].map((t) => ({ id: `r${t}`, t }));
    const stone = (row, at) => ({ [history._identity(row)]: history._stoneFor(row, at, false) });

    test('a row deleted before the backup stays deleted; one deleted since comes back', async () => {
        const tombs = history.tombKey('c1');
        const before = stone(rows[0], Date.now() - 60_000);
        const stores = { networthHistory: { restoreGoneRec_c1_d: rows, [tombs]: before } };
        const json = await backupOf(stores, [tombs]);
        device({
            networthHistory: {
                restoreGoneRec_c1_d: rows,
                [tombs]: { ...before, ...stone(rows[1], Date.now() + 1000) },
            },
        });
        await pressRestore(json);
        const after = fake.db.get('networthHistory').get(tombs);
        expect(after).toMatchObject(before);
        expect(after[history._identity(rows[1])]).toMatchObject({ restored: true });
    });

    test('the same for the archived market listings', async () => {
        const tombs = 'marketListingArchiveRecTomb_c1';
        const listings = { 'marketListingArchiveRec_c1_2026-08': [{ id: 1 }, { id: 2 }] };
        const before = { 1: { at: Date.now() - 60_000, fp: 'x' } };
        const json = await backupOf({ marketListings: { ...listings, [tombs]: before } }, [tombs]);
        device({ marketListings: { [tombs]: { ...before, 2: { at: Date.now() + 1000, fp: 'y' } } } });
        await pressRestore(json);
        expect(fake.db.get('marketListings').get(tombs)).toEqual(before);
    });
});

describe('logs whose deletions are applied on load', () => {
    const LOG = 'marketListingTimestamps_c1';
    const GRAVES = 'marketListingGraves_c1';
    const rows = [1, 2, 3, 4].map((id) => ({ id, itemHrid: '/items/cheese', timestamp: id }));

    test.each([
        ['a whole backup from before any deletion', {}, [], -1000],
        ['a backup without the deletions', { [GRAVES]: { removed: { 9: 1 }, clearedThrough: 0 } }, [GRAVES], 60_000],
    ])('restored market listings show, and stay after a sync: %s', async (_name, extra, bad, since) => {
        const { applyListingGraves, mergeListingGraves } = await import('../market/estimated-listing-age.js');
        const json = await backupOf({ marketListings: { [LOG]: rows, ...extra } }, bad);
        // Single deletions, one stamped by a clock ahead; then a clear
        const at = Date.now() + since;
        const removed = { 1: at, 2: Date.now() + 60_000, 3: at, 4: at, 9: at };
        const graves = { removed, clearedThrough: 4, restored: { 9: 5 } };
        device({ marketListings: { [LOG]: [], [GRAVES]: graves } });
        await pressRestore(json);

        const after = fake.db.get('marketListings').get(GRAVES);
        expect(applyListingGraves(rows, after)).toEqual(rows);
        expect(Object.keys(after.removed)).toEqual(['9']);
        expect(applyListingGraves(rows, mergeListingGraves(after, graves))).toEqual(rows);
        // Deleted again after the restore: gone
        const again = { removed: { 1: Date.now() + 120_000 }, clearedThrough: 0 };
        expect(applyListingGraves(rows, mergeListingGraves(after, again))).toHaveLength(3);
    });

    test('a listing deleted before a backup saved without the deletions stays deleted, though a pull put it back', async () => {
        const { applyListingGraves } = await import('../market/estimated-listing-age.js');
        const json = await backupOf({ marketListings: { [LOG]: rows, [GRAVES]: { removed: {} } } }, [GRAVES]);
        const graves = { removed: { 1: Date.now() - 60_000, 2: Date.now() + 60_000 }, clearedThrough: 0 };
        device({ marketListings: { [LOG]: rows, [GRAVES]: graves } });
        await pressRestore(json);
        const shown = applyListingGraves(rows, fake.db.get('marketListings').get(GRAVES));
        expect(shown.map((row) => row.id)).toEqual([2, 3, 4]);
    });

    const run = (team, duration) => ({ teamKey: team, timestamp: '2026-12-01T00:00:00.000Z', duration });
    const stone = (of) => ({ id: `${of.teamKey}|${of.timestamp}|${of.duration}`, at: Date.parse(of.timestamp) });
    const [one, two, mangled, other] = [run('A', 1), run('B', 2), run('C', 3), run('D', 4)];

    test.each([
        ['a whole backup from before any deletion', {}, [], -1000, 0],
        ['a whole backup, cleared here since', {}, [], 60_000, 0],
        ['one saved without them, cleared before it', { allRunsClearedAt: 5 }, ['allRunsClearedAt'], -1000, null],
        ['one saved without them, cleared since', { allRunsClearedAt: 5 }, ['allRunsClearedAt'], 60_000, 0],
    ])('restored dungeon runs show: %s', async (_name, extra, bad, clearedIn, want) => {
        const json = await backupOf({ unifiedRuns: { allRuns: [one, two, mangled], ...extra } }, bad);
        const clearedAt = Date.now() + clearedIn;
        device({
            unifiedRuns: {
                allRuns: [],
                allRunsClearedAt: clearedAt,
                allRunsDeleted: [stone(one), stone(two).id, stone(mangled), stone(other)],
                allRunsDateOrderRepairBackups: [{ original: stone(mangled), replacement: run('C', 1) }],
            },
        });
        await pressRestore(json);
        const after = fake.db.get('unifiedRuns');
        expect(after.get('allRuns')).toHaveLength(3);
        expect(after.get('allRunsClearedAt')).toBe(want ?? clearedAt);
        // The date repair's own deletion stays: the mended copy is there already
        expect(after.get('allRunsDeleted')).toEqual([stone(mangled), stone(other)]);
    });

    test('a sync pull takes back neither', async () => {
        const mine = { allRuns: [], allRunsClearedAt: 9, allRunsDeleted: [stone(one)] };
        const graves = { removed: { 1: Date.now() }, clearedThrough: 0 };
        device({ unifiedRuns: mine, marketListings: { [GRAVES]: graves } });
        const { importEverything } = await import('../../utils/full-backup.js');
        const stores = { unifiedRuns: { allRuns: [one] }, marketListings: { [LOG]: rows } };
        await importEverything({ formatVersion: 1, stores }, { liveSafeMerge: true });
        expect(Object.fromEntries(fake.db.get('unifiedRuns'))).toEqual({ ...mine, allRuns: [one] });
        expect(fake.db.get('marketListings').get(GRAVES)).toEqual(graves);
    });
});

describe('what sync is told a restore wrote', () => {
    const SESSIONS = 'enhancementTracker_sessions';
    const GONE = 'enhancementTracker_sessionTombstones';
    const payload = (rows) =>
        JSON.stringify({ formatVersion: 1, exportedAt: 'x', syncScope: 'everything', stores: { settings: rows } });

    test.each([
        ['a backup saved without the deletions', { [GONE]: { old: 1 } }, [GONE]],
        ['a whole backup made before any deletion', {}, []],
    ])('%s: the restored session survives a sync that brings its deletion back', async (_name, extra, damaged) => {
        const json = await backupOf({ settings: { [SESSIONS]: { s1: { id: 's1' } }, ...extra } }, damaged);
        const later = Date.now() + 1000;
        const synced = { [SESSIONS]: {}, [GONE]: { s1: later } };
        device({ settings: { ...synced, toolasha_sync_baseline: exchangeBaseline(payload(synced), payload(synced)) } });
        await pressRestore(json);

        // Another device has synced since, still carrying the deletion
        const gist = payload({ [SESSIONS]: {}, [GONE]: { s1: later, s3: later } });
        const baseline = settings().get('toolasha_sync_baseline');
        const mine = Object.fromEntries([...settings()].filter(([key]) => !key.startsWith('toolasha_')));
        const up = JSON.parse(mergeForUpload(payload(mine), gist, baseline).text).stores.settings;
        expect(up[SESSIONS]).toEqual({ s1: { id: 's1' } });
        expect(up[GONE]).not.toHaveProperty('s1');

        await applyPayload(gist, { mode: 'merge', baseline });
        expect(settings().get(SESSIONS)).toEqual({ s1: { id: 's1' } });
        expect(settings().get(GONE)).not.toHaveProperty('s1');
    });

    test('a key the restore left alone is not named', async () => {
        device({ unifiedRuns: { allRunsDeleted: [{ id: 'mine', at: 2 }] } });
        await pressRestore(
            JSON.stringify({
                formatVersion: 1,
                exportedAt: new Date().toISOString(),
                stores: { unifiedRuns: { allRunsDeleted: [{ id: 'old', at: 1 }], other: 1 } },
                leftOut: [{ store: 'unifiedRuns', records: 1, keys: ['allRuns'] }],
            })
        );
        const noted = Object.values(settings().get('toolasha_sync_baseline'))[0];
        expect(noted.keys).toEqual({ unifiedRuns: ['other'] });
    });
});

describe('a restore still counts as unfinished until sync knows of it and the player was told', () => {
    const MARKER = 'toolasha_local_unfinishedRestore';
    const marker = () => settings().has(MARKER);

    test('a page closed while the held saves go out, before the sync note', async () => {
        const json = await backupOf({ settings: {}, xpHistory: { x: 'backup' } });
        device({ xpHistory: { x: 'mine' } });
        fake.before = (step) => (step === 'end' ? new Promise(() => {}) : undefined);
        await pressRestore(json);
        expect(fake.db.get('xpHistory').get('x')).toBe('backup');
        expect(settings().has('toolasha_sync_baseline')).toBe(false);
        expect(marker()).toBe(true);
    });

    test('a page closed while the sync note is written', async () => {
        const json = await backupOf({ settings: {}, xpHistory: { x: 'backup' } });
        device({ xpHistory: { x: 'mine' } });
        fake.before = (_step, _store, entries) => (entries?.toolasha_sync_baseline ? new Promise(() => {}) : undefined);
        await pressRestore(json);
        expect(marker()).toBe(true);
    });

    test('a full disk: marked while the failure is on screen, not after it was read', async () => {
        const json = await backupOf({ settings: {}, xpHistory: { x: 'backup' } });
        device({ xpHistory: { x: 'mine' } });
        fake.refuse.add('xpHistory');
        let during = null;
        alert.mockImplementation(() => (during = marker()));
        await pressRestore(json);
        expect(alert.mock.calls.at(-1)[0]).toContain('did not finish');
        expect(during).toBe(true);
        expect(marker()).toBe(false);
    });

    test('a store that took too long: the message says it may still land, and to reload and restore again', async () => {
        const json = await backupOf({ settings: {}, xpHistory: { x: 'backup' } });
        device({ xpHistory: { x: 'mine' } });
        const { default: storage } = await import('../../core/storage.js');
        const real = storage.putAll;
        storage.putAll = async (store, entries, options) => {
            if (store !== 'xpHistory') return real(store, entries, options);
            if (options.attempt) options.attempt.unsettled = true;
            return 0;
        };
        try {
            await pressRestore(json);
        } finally {
            storage.putAll = real;
        }
        const said = alert.mock.calls.at(-1)[0];
        expect(said).toContain('did not finish');
        expect(said).toContain('may still be saving');
        expect(said).toContain('Until you reload this page');
        expect(said).not.toContain('disk');
    });

    test('a finished restore is not marked by the time its message is up', async () => {
        const json = await backupOf({ settings: {}, xpHistory: { x: 'backup' } });
        device({ xpHistory: { x: 'mine' } });
        let during = null;
        alert.mockImplementation(() => (during = marker()));
        await pressRestore(json);
        expect(alert.mock.calls.at(-1)[0]).toContain('Reload now');
        expect(during).toBe(false);
    });
});
