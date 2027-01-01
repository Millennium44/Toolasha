/**
 * Whether turning Iron Cow mode off can tell that the restored settings reached storage, against the real config and
 * settings storage: their saves run one at a time, a refused one is retried later by itself, and the snapshot is the
 * only copy of the originals until they have landed.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const MAP = 'script_settingsMap_char1';
const SNAPSHOT = 'toolasha_ironCowSnapshot_char1';

const world = vi.hoisted(() => ({
    store: new Map(),
    /** Run once right after the next read of the snapshot: what another tab does meanwhile */
    afterSnapshotRead: null,
    /** How many of the next reads of the settings map fail; each refuses the save that made it */
    failReads: 0,
}));

vi.mock('../../core/storage.js', () => {
    const copy = (value) => (value === undefined ? undefined : structuredClone(value));
    const storage = {
        damagedRecords: () => [],
        isRestorePending: () => false,
        parseJSON: (raw, _key, fallback = null) => (typeof raw === 'string' ? JSON.parse(raw) : (raw ?? fallback)),
        tryGet: async (key) => {
            if (key === MAP && world.failReads > 0) {
                world.failReads -= 1;
                return null;
            }
            const found = world.store.get(key) != null;
            const answer = { found, value: found ? copy(world.store.get(key)) : null };
            if (key === SNAPSHOT && world.afterSnapshotRead) {
                world.afterSnapshotRead();
                world.afterSnapshotRead = null;
            }
            return answer;
        },
        get: async (key, _store, fallback = null) => copy(world.store.get(key)) ?? fallback,
        getJSON: async (key, _store, fallback = null) => copy(world.store.get(key)) ?? fallback,
        set: async (key, value) => {
            world.store.set(key, copy(value));
            return true;
        },
        setMany: async (entries) => {
            for (const [key, value] of Object.entries(entries)) world.store.set(key, copy(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(copy(world.store.get(key)), world.store.has(key));
            if (next !== undefined) world.store.set(key, copy(next));
            return { written: next !== undefined, value: copy(world.store.get(key)) };
        },
        updateMany: async (_store, keys, mutate) => {
            const values = Object.fromEntries(keys.map((key) => [key, copy(world.store.get(key))]));
            const entries = mutate({ ...values }) || {};
            for (const [key, value] of Object.entries(entries)) world.store.set(key, copy(value));
            return { values: { ...values, ...entries }, written: Object.keys(entries) };
        },
        delete: async (key) => world.store.delete(key),
    };
    storage.setJSON = storage.set;
    return { default: storage };
});

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterName: () => 'One',
        getCurrentCharacterGameMode: () => 'standard',
        on: () => {},
        off: () => {},
    },
}));

const { default: config } = await import('../../core/config.js');
const { default: settingsStorage } = await import('../../core/settings-storage.js');
const { default: ironCowMode } = await import('./iron-cow-mode.js');

const stored = (id) => world.store.get(MAP)?.[id]?.isTrue;

describe('turning Iron Cow mode off, with the real settings saves', () => {
    beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        world.store = new Map();
        world.failReads = 0;
        await config.loadSettings();
        config.setSetting('market_showOrderTotals', true);
        config.setSetting('sellQueue', true);
        await settingsStorage.whenSaved();
        expect(await ironCowMode.enable()).toBe(true);
        await settingsStorage.whenSaved();
        expect([stored('ironCow_enabled'), stored('market_showOrderTotals'), stored('sellQueue')]).toEqual([
            true,
            false,
            false,
        ]);
    });
    afterEach(() => {
        config.clearSettingsCache();
        vi.restoreAllMocks();
    });

    test('the originals are stored by the time the snapshot is cleared', async () => {
        expect(await ironCowMode.disable()).toBe(true);
        expect([stored('ironCow_enabled'), stored('market_showOrderTotals'), stored('sellQueue')]).toEqual([
            false,
            true,
            true,
        ]);
        expect(world.store.get(SNAPSHOT)).toBeNull();
    });

    test('a save refused on the way is carried by the last one, and the snapshot still cleared', async () => {
        world.failReads = 3;
        expect(await ironCowMode.disable()).toBe(true);
        expect([stored('ironCow_enabled'), stored('market_showOrderTotals'), stored('sellQueue')]).toEqual([
            false,
            true,
            true,
        ]);
        expect(world.store.get(SNAPSHOT)).toBeNull();
    });

    test('while every save is refused the stored mode is still on, and the snapshot is kept', async () => {
        world.failReads = Infinity;
        expect(await ironCowMode.disable()).toBe(true);
        world.failReads = 0;
        // What a reload would find: the mode on, and the originals to put back
        expect([stored('ironCow_enabled'), stored('market_showOrderTotals')]).toEqual([true, false]);
        expect(world.store.get(SNAPSHOT).market_showOrderTotals.value).toBe(true);
    });

    test.each([
        ['taken anew by another tab: left as it is', { takenBy: 'new' }, false],
        ['cleared by another tab: stays cleared', null, false],
        ['filled in by another tab: both additions kept', {}, true],
    ])('a snapshot %s', async (_name, change, addsMissing) => {
        const full = world.store.get(SNAPSHOT);
        const mark = Object.keys(full).find((key) => typeof full[key] === 'string');
        const { sellQueue: _missing, ...older } = full;
        world.store.set(SNAPSHOT, older);
        const theirs = change && {
            ...older,
            ...(change.takenBy ? { [mark]: change.takenBy } : {}),
            market_showOrderTotals: { type: 'checkbox', value: false },
        };
        world.afterSnapshotRead = () => world.store.set(SNAPSHOT, theirs);

        await ironCowMode.reconcile();
        const { sellQueue, ...rest } = world.store.get(SNAPSHOT) ?? {};
        expect(rest).toEqual(theirs ?? {});
        expect(Boolean(sellQueue)).toBe(addsMissing);
    });
});
