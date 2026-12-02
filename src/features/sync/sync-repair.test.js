import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Putting a damaged sync record right from the gist.
 *
 * The storage fake is one device's settings and dungeonRuns stores with a list of damaged keys, answering
 * `putIfDamaged` / `deleteIfDamaged` as the real ones do (the real ones are tested against a fake IndexedDB in
 * `core/storage-damaged-record.test.js`). The payloads are the real shape: `{formatVersion, exportedAt, stores}`.
 */

const state = vi.hoisted(() => ({
    stores: {},
    damaged: new Set(),
    queued: new Set(),
    puts: [],
    deletes: [],
    reconciled: [],
    putAlls: [],
    latched: [],
    readable: new Set(),
    order: [],
    putResult: null,
    failCompanions: false,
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
            return { ok: true, rows: { ...(state.stores[name] || {}) } };
        },
        listStores: async () => Object.keys(state.stores),
        tryGet: async (key, store) => {
            if (state.damaged.has(id(store, key))) return null;
            const rows = state.stores[store] || {};
            return Object.hasOwn(rows, key) ? { found: true, value: rows[key] } : { found: false, value: null };
        },
        wasReadableThisSession: (key, store) => state.readable.has(id(store, key)),
        putIfDamaged: async (key, store, value, companions) => {
            state.puts.push({ key, store, value, companions });
            state.order.push('put');
            if (state.putResult) return state.putResult;
            if (state.queued.has(id(store, key))) return { written: false, reason: 'queued-write' };
            if (!state.damaged.has(id(store, key))) {
                const present = Object.hasOwn(state.stores[store] || {}, key);
                return { written: false, reason: present ? 'readable' : 'missing' };
            }
            // One transaction: a failing companion leaves the record as it was
            if (state.failCompanions && Object.keys(companions || {}).length > 0) {
                return { written: false, reason: 'aborted' };
            }
            Object.assign((state.stores[store] ||= {}), { [key]: value }, companions || {});
            state.damaged.delete(id(store, key));
            return { written: true };
        },
        deleteIfDamaged: async (key, store) => {
            state.deletes.push({ key, store });
            if (state.queued.has(id(store, key))) return { deleted: false, reason: 'write-pending' };
            if (!state.damaged.has(id(store, key))) return { deleted: false, reason: 'readable' };
            delete (state.stores[store] || {})[key];
            state.damaged.delete(id(store, key));
            return { deleted: true };
        },
        putAll: async (name, entries, options) => {
            state.putAlls.push({ name, entries, options });
            state.order.push('stamps');
            state.stores[name] = { ...(state.stores[name] || {}), ...entries };
            return Object.keys(entries).length;
        },
        finishRestore: (written) => {
            state.latched.push(written);
            state.order.push('latch');
        },
        beginRestore: async () => {},
        endRestore: async () => {},
    },
}));

vi.mock('../../core/settings-storage.js', () => ({
    default: {
        reconcileKeyMigrationState: async (keys) => {
            state.reconciled.push(keys);
        },
    },
}));

vi.mock('../../utils/full-backup.js', () => ({
    reconcileRepairedTombstones: async (_store, entries) => ({ entries, read: {} }),
    tombstoneCompanionKey: () => null,
    // A live-safe record is never latched (its real rule is tested in full-backup.test.js)
    latchKeysFor: (_store, key) => (key.startsWith('liveRec') ? new Set() : new Set([key])),
    importEverything: async () => ({ restored: {}, expected: {}, failed: [], complete: true }),
    stripExcludedKeys: (storeName, entries) => entries,
}));

const { GistError } = await import('./gist-client.js');
const { registerSyncMerge, clearSyncMerges, onSyncPullApplied } = await import('../../utils/sync-merge-registry.js');
const { addExternalKeyPrefixes } = await import('./sync-ownership.js');
const { KEY_EXTERNAL_KEYS, _resetExternalKeys, ensureExternalKeysLoaded, registeredSyncKeys } =
    await import('./sync-external-keys.js');
const { buildPayloadJSON } = await import('./sync-payload.js');
const { repairFromGist, rebuildExternalKeys } = await import('./sync-repair.js');

const MAP = 'script_settingsMap_12345';
const STAMPS = `settings_changedAt_${MAP}`;

/** A downloaded gist: the real payload shape */
const gistOf = (stores, extra = {}) => ({
    payload: JSON.stringify({
        formatVersion: 1,
        exportedAt: '2026-12-01T00:00:00.000Z',
        syncScope: 'settings',
        stores,
        ...extra,
    }),
});

/** Deps for a linked, idle sync reading `remote` */
const deps = (remote, overrides = {}) => ({
    configured: true,
    busy: () => false,
    readGist: vi.fn(async () => remote),
    ...overrides,
});

const damage = (store, key, value = { stale: true }) => {
    (state.stores[store] ||= {})[key] = value;
    state.damaged.add(id(store, key));
};

let offs = [];

beforeEach(() => {
    state.stores = { settings: {}, dungeonRuns: {} };
    state.damaged = new Set();
    state.queued = new Set();
    state.puts = [];
    state.deletes = [];
    state.reconciled = [];
    state.putAlls = [];
    state.latched = [];
    state.readable = new Set();
    state.order = [];
    state.putResult = null;
    state.failCompanions = false;
    _resetExternalKeys();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    offs = [
        registerSyncMerge({
            store: 'dungeonRuns',
            base: 'run',
            merge: (local, incoming) => [...new Set([...local, ...incoming])],
            label: 'runs',
        }),
    ];
});

afterEach(() => {
    for (const off of offs) off();
    clearSyncMerges();
    vi.restoreAllMocks();
});

describe('replacing a damaged carried record with the gist copy', () => {
    test('takes the gist value for that key only, leaving the other damaged keys alone', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        damage('settings', 'toolasha_characterGameModes');
        const remote = gistOf({
            settings: { toolasha_collapsedGroups: { a: true }, toolasha_characterGameModes: { 1: 'x' } },
        });

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, deps(remote));

        expect(result).toMatchObject({ ok: true, action: 'replaced' });
        expect(state.stores.settings.toolasha_collapsedGroups).toEqual({ a: true });
        expect(state.damaged.has('settings:toolasha_characterGameModes')).toBe(true);
        expect(state.puts).toHaveLength(1);
    });

    test('a registered-merge key lands as the gist stored it', async () => {
        damage('dungeonRuns', 'run_char');
        const remote = gistOf({ dungeonRuns: { run_char: ['r1', 'r2', 'r2'], run_other: ['x'] } });

        const result = await repairFromGist({ store: 'dungeonRuns', key: 'run_char' }, deps(remote));

        expect(result.ok).toBe(true);
        expect(state.stores.dungeonRuns.run_char).toEqual(['r1', 'r2', 'r2']);
        expect(state.stores.dungeonRuns.run_other).toBeUndefined();
    });

    test('a settings map takes the gist map without the token, reloads, and forgets the migration record', async () => {
        damage('settings', MAP);
        const remote = gistOf({
            settings: {
                [MAP]: { chatFilter: { isTrue: false }, sync_token: { value: 'ghp_other' }, threads: { value: 8 } },
                [STAMPS]: { chatFilter: { at: 5, seq: 1 } },
            },
        });

        const result = await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(result.ok).toBe(true);
        expect(result.message).toMatch(/Reload the page/);
        expect(state.stores.settings[MAP].chatFilter).toEqual({ isTrue: false });
        // The settings in this payload were written by a build that did not strip the token; it is not taken
        expect(JSON.stringify(state.stores.settings[MAP])).not.toContain('ghp_other');
        expect(state.reconciled).toEqual([[MAP]]);
        // The stamps describing the kept values commit with it, in the one transaction...
        expect(state.puts[0].companions).toEqual({ [STAMPS]: { chatFilter: { at: 5, seq: 1 } } });
        expect(state.putAlls).toEqual([]);
        // ...and the record is latched, so this page's older copy cannot be saved back over the repair
        expect(state.latched).toHaveLength(1);
        expect([...state.latched[0].get('settings')]).toEqual([MAP]);
    });

    test('a replaced record is latched until reload; a live-safe one, a delete and a refusal latch nothing', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        await repairFromGist(
            { store: 'settings', key: 'toolasha_collapsedGroups' },
            deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }))
        );
        expect(state.latched).toHaveLength(1);
        expect([...state.latched[0].get('settings')]).toEqual(['toolasha_collapsedGroups']);

        state.latched = [];
        offs.push(registerSyncMerge({ store: 'dungeonRuns', base: 'liveRec', merge: (a) => a, liveSafe: true }));
        damage('dungeonRuns', 'liveRec_1');
        const live = await repairFromGist(
            { store: 'dungeonRuns', key: 'liveRec_1' },
            deps(gistOf({ dungeonRuns: { liveRec_1: ['x'] } }))
        );
        expect(live.ok).toBe(true);
        expect(live.message).not.toMatch(/Reload the page now/);

        damage('settings', 'toolasha_characterGameModes');
        await repairFromGist({ store: 'settings', key: 'toolasha_characterGameModes' }, deps(gistOf({ settings: {} })));
        state.queued.add('settings:toolasha_collapsedGroups');
        damage('settings', 'toolasha_collapsedGroups');
        await repairFromGist(
            { store: 'settings', key: 'toolasha_collapsedGroups' },
            deps(gistOf({ settings: { toolasha_collapsedGroups: { b: 1 } } }))
        );
        expect(state.latched).toEqual([]);
    });

    test('a settings map the gist holds as a string stays a string', async () => {
        damage('settings', MAP);
        const remote = gistOf({ settings: { [MAP]: JSON.stringify({ a: { isTrue: true } }) } });

        await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(typeof state.stores.settings[MAP]).toBe('string');
        expect(JSON.parse(state.stores.settings[MAP])).toEqual({ a: { isTrue: true } });
    });

    test('a settings map that is not a keyed object is not written', async () => {
        damage('settings', MAP);
        const remote = gistOf({ settings: { [MAP]: [1, 2] } });

        const result = await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(result).toMatchObject({ ok: false, reason: 'unusable' });
        expect(state.puts).toEqual([]);
    });

    test('the gist holds no copy of the key: the unreadable record is deleted, nothing is put', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        const remote = gistOf({ settings: { toolasha_characterGameModes: { 1: 'x' } } });

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, deps(remote));

        expect(result).toMatchObject({ ok: true, action: 'deleted' });
        expect(state.deletes).toEqual([{ key: 'toolasha_collapsedGroups', store: 'settings' }]);
        expect(state.puts).toEqual([]);
        expect(state.stores.settings.toolasha_collapsedGroups).toBeUndefined();
    });

    test('a gist with no such store says nothing about the key, so nothing is deleted', async () => {
        damage('dungeonRuns', 'run_char');
        const remote = gistOf({ settings: {} });

        const result = await repairFromGist({ store: 'dungeonRuns', key: 'run_char' }, deps(remote));

        expect(result).toMatchObject({ ok: false, reason: 'store-not-in-gist' });
        expect(state.deletes).toEqual([]);
        expect(state.damaged.has('dungeonRuns:run_char')).toBe(true);
    });

    test('a record that became readable again is not written over, and its value stays', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        // Another tab rewrote it after this tab listed it
        state.damaged.clear();
        state.damaged.add('settings:toolasha_collapsedGroups');
        const live = { fresh: 1 };
        const remote = gistOf({ settings: { toolasha_collapsedGroups: { old: 1 } } });
        const storage = (await import('../../core/storage.js')).default;
        const real = storage.putIfDamaged;
        storage.putIfDamaged = async (key, store, value) => {
            state.damaged.delete(id(store, key));
            state.stores[store][key] = live;
            return real(key, store, value);
        };
        try {
            const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, deps(remote));
            expect(result).toMatchObject({ ok: false, reason: 'not-damaged' });
            expect(state.stores.settings.toolasha_collapsedGroups).toEqual(live);
        } finally {
            storage.putIfDamaged = real;
        }
    });

    test('a record no longer listed as damaged is refused before the gist is read', async () => {
        state.stores.settings.toolasha_collapsedGroups = { fine: 1 };
        const d = deps(gistOf({ settings: {} }));

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, d);

        expect(result).toMatchObject({ ok: false, reason: 'not-damaged' });
        expect(d.readGist).not.toHaveBeenCalled();
    });

    test('a write queued in this tab is refused and the record keeps its damaged flag', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        state.queued.add('settings:toolasha_collapsedGroups');
        const remote = gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } });

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, deps(remote));

        expect(result).toMatchObject({ ok: false, reason: 'queued-write' });
        expect(state.damaged.has('settings:toolasha_collapsedGroups')).toBe(true);
    });

    test('a link that changed while the gist downloaded writes nothing', async () => {
        damage('settings', 'toolasha_collapsedGroups');

        const result = await repairFromGist(
            { store: 'settings', key: 'toolasha_collapsedGroups' },
            deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }), { stillLinked: async () => false })
        );

        expect(result).toMatchObject({ ok: false, reason: 'link-changed' });
        expect(state.puts).toEqual([]);
        expect(state.deletes).toEqual([]);
    });

    test.each([
        ['sync is not set up', { configured: false }, 'not-linked'],
        ['a sync is running', { busy: () => true }, 'busy'],
        ['no gist is linked', { readGist: async () => null }, 'no-gist'],
        [
            'the gist is the other server’s',
            {
                readGist: async () => {
                    throw new GistError('wrong-server', 'other');
                },
            },
            'other-server',
        ],
        [
            'the gist is encrypted and no passphrase is set',
            {
                readGist: async () => {
                    throw new GistError('passphrase', 'needs one');
                },
            },
            'passphrase',
        ],
        [
            'the gist cannot be downloaded',
            {
                readGist: async () => {
                    throw new GistError('offline', 'offline');
                },
            },
            'gist-unreadable',
        ],
        ['the gist text is not a payload', { readGist: async () => ({ payload: '{not json' }) }, 'gist-unreadable'],
        [
            'the gist is in a newer format',
            { readGist: async () => ({ payload: JSON.stringify({ formatVersion: 99, stores: {} }) }) },
            'gist-unreadable',
        ],
    ])('writes nothing when %s', async (_name, override, reason) => {
        damage('settings', 'toolasha_collapsedGroups');

        const result = await repairFromGist(
            { store: 'settings', key: 'toolasha_collapsedGroups' },
            deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }), override)
        );

        expect(result).toMatchObject({ ok: false, reason });
        expect(result.message).toMatch(/Nothing was changed|nothing was changed/i);
        expect(state.puts).toEqual([]);
        expect(state.deletes).toEqual([]);
        expect(state.damaged.has('settings:toolasha_collapsedGroups')).toBe(true);
    });

    test('a record sync does not carry is not repaired from the gist', async () => {
        damage('settings', 'toolasha_local_chatHistory_public');
        const remote = gistOf({ settings: { toolasha_local_chatHistory_public: { tabs: {} } } });

        const result = await repairFromGist(
            { store: 'settings', key: 'toolasha_local_chatHistory_public' },
            deps(remote)
        );

        expect(result).toMatchObject({ ok: false, reason: 'not-carried' });
        expect(state.puts).toEqual([]);
    });
});

describe('review fixes: timeouts, copies held by this page, ordering, stamps', () => {
    test('a write that timed out says the result is unknown and to reload, never that nothing changed', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        state.putResult = { written: false, reason: 'timed-out' };

        const result = await repairFromGist(
            { store: 'settings', key: 'toolasha_collapsedGroups' },
            deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }))
        );

        expect(result).toMatchObject({ ok: false, reason: 'timed-out' });
        expect(result.message).toMatch(/unknown/);
        expect(result.message).toMatch(/Reload the page/);
        expect(result.message).not.toMatch(/nothing was changed/i);
    });

    test('a record this page read earlier is not replaced, and the gist is not even read', async () => {
        damage('settings', 'toolasha_collapsedGroups');
        state.readable.add('settings:toolasha_collapsedGroups');
        const d = deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }));

        const result = await repairFromGist({ store: 'settings', key: 'toolasha_collapsedGroups' }, d);

        expect(result).toMatchObject({ ok: false, reason: 'held-in-page' });
        expect(d.readGist).not.toHaveBeenCalled();
        expect(state.puts).toEqual([]);
        expect(state.deletes).toEqual([]);
        expect(state.latched).toEqual([]);
    });

    test('the latch goes up right after the put, before the stamps and the migration record', async () => {
        damage('settings', MAP);
        const remote = gistOf({ settings: { [MAP]: { a: { isTrue: true } }, [STAMPS]: { a: { at: 1, seq: 1 } } } });

        await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(state.order).toEqual(['put', 'latch']);
    });

    test('a gist with no stamps for the map writes an empty stamps record, as a pull does', async () => {
        damage('settings', MAP);
        state.stores.settings[STAMPS] = { a: { at: 999, seq: 9 } };
        const remote = gistOf({ settings: { [MAP]: { a: { isTrue: true } } } });

        await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(state.puts[0].companions).toEqual({ [STAMPS]: {} });
        expect(state.stores.settings[STAMPS]).toEqual({});
    });
});

describe('stamps alone, and consumers of a repaired record', () => {
    test('a damaged stamps record is never replaced on its own, even though its map reads fine', async () => {
        state.stores.settings[MAP] = { a: { isTrue: true } };
        damage('settings', STAMPS);
        const remote = gistOf({ settings: { [MAP]: { a: { isTrue: false } }, [STAMPS]: { a: { at: 1, seq: 1 } } } });

        const result = await repairFromGist({ store: 'settings', key: STAMPS }, deps(remote));

        expect(result).toMatchObject({ ok: false, reason: 'stamps-only' });
        expect(result.message).toMatch(/Nothing was changed/);
        expect(state.puts).toEqual([]);
        expect(state.deletes).toEqual([]);
        expect(state.damaged.has(id('settings', STAMPS))).toBe(true);
    });

    test('a pull subscriber hears the repaired key and its stamps, and a deleted key', async () => {
        const heard = [];
        const off = onSyncPullApplied((written, deleted) => heard.push({ written, deleted }));
        try {
            damage('settings', MAP);
            await repairFromGist(
                { store: 'settings', key: MAP },
                deps(gistOf({ settings: { [MAP]: { a: { isTrue: true } }, [STAMPS]: { a: { at: 1, seq: 1 } } } }))
            );
            damage('settings', 'toolasha_collapsedGroups');
            await repairFromGist(
                { store: 'settings', key: 'toolasha_collapsedGroups' },
                deps(gistOf({ settings: {} }))
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            off();
        }

        expect(heard).toEqual([
            { written: { settings: [MAP, STAMPS] }, deleted: {} },
            { written: {}, deleted: { settings: ['toolasha_collapsedGroups'] } },
        ]);
    });

    test('a refused repair announces nothing', async () => {
        const heard = [];
        const off = onSyncPullApplied((written) => heard.push(written));
        try {
            damage('settings', 'toolasha_collapsedGroups');
            state.queued.add('settings:toolasha_collapsedGroups');
            await repairFromGist(
                { store: 'settings', key: 'toolasha_collapsedGroups' },
                deps(gistOf({ settings: { toolasha_collapsedGroups: { a: 1 } } }))
            );
            await new Promise((resolve) => setTimeout(resolve, 0));
        } finally {
            off();
        }
        expect(heard).toEqual([]);
    });
});

describe('the map and its stamps are one write', () => {
    test('a stamps write that fails leaves the map unwritten, still damaged, unlatched and unreconciled', async () => {
        damage('settings', MAP);
        state.failCompanions = true;
        const remote = gistOf({ settings: { [MAP]: { a: { isTrue: true } }, [STAMPS]: { a: { at: 1, seq: 1 } } } });

        const result = await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(result).toMatchObject({ ok: false });
        expect(state.damaged.has(id('settings', MAP))).toBe(true);
        expect(state.stores.settings[MAP]).toEqual({ stale: true });
        expect(state.latched).toEqual([]);
        expect(state.reconciled).toEqual([]);
    });

    test('on success both land, in a single storage call', async () => {
        damage('settings', MAP);
        const remote = gistOf({ settings: { [MAP]: { a: { isTrue: true } }, [STAMPS]: { a: { at: 1, seq: 1 } } } });

        await repairFromGist({ store: 'settings', key: MAP }, deps(remote));

        expect(state.puts).toHaveLength(1);
        expect(state.stores.settings[STAMPS]).toEqual({ a: { at: 1, seq: 1 } });
        expect(state.stores.settings[MAP].a).toEqual({ isTrue: true });
    });
});

describe('rebuilding the key-prefix registry from the gist', () => {
    const REGISTRY = {
        otherScript: { prefixes: { otherPrefs_: 100 }, removed: {} },
    };

    test('unions the gist list with this page registrations and writes it over the damaged record', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        // A registration made on this page while the record could not be read
        addExternalKeyPrefixes('pageScript', ['pagePrefs_'], { notify: false });
        const remote = gistOf({ settings: {} }, { externalKeys: REGISTRY });

        const result = await rebuildExternalKeys(deps(remote));

        expect(result).toMatchObject({ ok: true, action: 'rebuilt' });
        const written = state.stores.settings[KEY_EXTERNAL_KEYS];
        expect(Object.keys(written).sort()).toEqual(['otherScript', 'pageScript']);
        expect(written.otherScript.prefixes).toEqual({ otherPrefs_: 100 });
        expect(await ensureExternalKeysLoaded()).toBe(true);
        expect(await registeredSyncKeys()).toEqual({ otherScript: ['otherPrefs_'], pageScript: ['pagePrefs_'] });
    });

    test('the gist list is held to the pull rules: a prefix overlapping a page owner is not taken', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        addExternalKeyPrefixes('pageScript', ['sharedPrefs_'], { notify: false });
        const remote = gistOf(
            { settings: {} },
            { externalKeys: { otherScript: { prefixes: { sharedPrefs_deeper_: 5 }, removed: {} } } }
        );

        await rebuildExternalKeys(deps(remote));

        expect(Object.keys(state.stores.settings[KEY_EXTERNAL_KEYS])).toEqual(['pageScript']);
    });

    test('a sync that starts before the write stands the rebuild down without touching memory', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        let calls = 0;
        const result = await rebuildExternalKeys(
            deps(gistOf({ settings: {} }, { externalKeys: REGISTRY }), { busy: () => ++calls > 1 })
        );

        expect(result).toMatchObject({ ok: false, reason: 'busy' });
        expect(await registeredSyncKeys()).toEqual({});
        expect(state.puts).toEqual([]);
    });

    test('a gist that carries no registry yields this page registrations alone', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        addExternalKeyPrefixes('pageScript', ['pagePrefs_'], { notify: false });

        const result = await rebuildExternalKeys(deps(gistOf({ settings: {} })));

        expect(result.ok).toBe(true);
        expect(Object.keys(state.stores.settings[KEY_EXTERNAL_KEYS])).toEqual(['pageScript']);
    });

    test('a gist that cannot be read writes nothing, so another script keys are not dropped', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        const failing = deps(null, {
            readGist: async () => {
                throw new GistError('offline', 'offline');
            },
        });

        const result = await rebuildExternalKeys(failing);

        expect(result).toMatchObject({ ok: false, reason: 'gist-unreadable' });
        expect(state.puts).toEqual([]);
        expect(state.damaged.has(id('settings', KEY_EXTERNAL_KEYS))).toBe(true);
    });

    test.each([
        ['an unparseable gist', { payload: '{nope' }],
        ['a newer-format gist', { payload: JSON.stringify({ formatVersion: 99, stores: {} }) }],
        ['a gist whose registry is not an object', gistOf({ settings: {} }, { externalKeys: [1] })],
    ])('%s writes nothing', async (_name, remote) => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');

        const result = await rebuildExternalKeys(deps(remote));

        expect(result).toMatchObject({ ok: false, reason: 'gist-unreadable' });
        expect(state.puts).toEqual([]);
    });

    test('sync off, other-server gist and no gist write nothing either', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');

        expect((await rebuildExternalKeys(deps(gistOf({}), { configured: false }))).reason).toBe('not-linked');
        expect(
            (
                await rebuildExternalKeys(
                    deps(null, {
                        readGist: async () => {
                            throw new GistError('wrong-server', 'x');
                        },
                    })
                )
            ).reason
        ).toBe('other-server');
        expect((await rebuildExternalKeys(deps(null, { readGist: async () => null }))).reason).toBe('no-gist');
        expect(state.puts).toEqual([]);
    });

    test('a registry that became readable again is not written over', async () => {
        state.stores.settings[KEY_EXTERNAL_KEYS] = { kept: { prefixes: { keptPrefix_: 1 }, removed: {} } };

        const result = await rebuildExternalKeys(deps(gistOf({ settings: {} }, { externalKeys: REGISTRY })));

        expect(result).toMatchObject({ ok: false, reason: 'not-damaged' });
        expect(Object.keys(state.stores.settings[KEY_EXTERNAL_KEYS])).toEqual(['kept']);
    });

    test('a write queued in this tab leaves the damaged record as it is', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');
        state.queued.add(id('settings', KEY_EXTERNAL_KEYS));

        const result = await rebuildExternalKeys(deps(gistOf({ settings: {} }, { externalKeys: REGISTRY })));

        expect(result).toMatchObject({ ok: false, reason: 'queued-write' });
        expect(state.stores.settings[KEY_EXTERNAL_KEYS]).toBe('garbage');
    });
});

describe('the sync error while the registry is damaged', () => {
    test('names the Diagnostics action, and carries the once-a-session damaged notice', async () => {
        damage('settings', KEY_EXTERNAL_KEYS, 'garbage');

        const error = await buildPayloadJSON('settings').catch((caught) => caught);

        expect(error).toBeInstanceOf(GistError);
        expect(error.kind).toBe('store-unreadable');
        expect(error.notice).toBe('store-unreadable:damaged');
        expect(error.actionable).toBe(true);
        expect(error.message).toMatch(/Rebuild from the gist/);
        expect(error.message).not.toMatch(/reload the page/i);
    });

    test('an unreadable registry that is not damaged keeps the old retry advice', async () => {
        const storage = (await import('../../core/storage.js')).default;
        const real = storage.tryGet;
        storage.tryGet = async () => null;
        try {
            const error = await buildPayloadJSON('settings').catch((caught) => caught);
            expect(error.kind).toBe('storage');
            expect(error.message).toMatch(/reload the page/i);
        } finally {
            storage.tryGet = real;
        }
    });
});
