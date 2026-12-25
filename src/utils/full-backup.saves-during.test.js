/**
 * Saves this page makes while a backup is being restored, over the real storage module.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import storage from '../core/storage.js';
import { createFakeDb } from '../__fixtures__/fake-idb.js';
import { importEverything } from './full-backup.js';

let fake;
const backup = { formatVersion: 1, exportedAt: 'x', stores: { settings: { k: 'backup' } } };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
    for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
    fake = createFakeDb({ k: 'old', other: 'old' });
    storage.db = fake.db;
});
afterEach(() => {
    storage._restorePendingKeys.clear();
    storage.db = null;
    vi.restoreAllMocks();
});

const saves = {
    set: () => storage.set('k', 'memory', 'settings', true),
    update: () => storage.update('k', () => 'memory', 'settings'),
    updateMany: () => storage.updateMany('settings', ['k'], () => ({ k: 'memory' })),
    setMany: () => storage.setMany({ k: 'memory' }, 'settings'),
    putAll: () => storage.putAll('settings', { k: 'memory' }),
    delete: () => storage.delete('k', 'settings'),
};

/** Restore, with the restored store's transaction open until `go` is called */
async function restoreHeld(options = {}) {
    let go;
    const real = storage.putAll.bind(storage);
    let reached;
    const atStore = new Promise((resolve) => (reached = resolve));
    vi.spyOn(storage, 'putAll').mockImplementation((store, entries, opts) => {
        if (entries.k !== 'backup') return real(store, entries, opts);
        fake.holds.start = new Promise((resolve) => (go = resolve));
        const write = real(store, entries, opts);
        reached();
        return write;
    });
    const running = importEverything(backup, { markUnfinished: true, ...options });
    await atStore;
    return {
        running,
        go: () => {
            fake.holds.start = null;
            go();
        },
    };
}

describe('a save made while a restore writes the same key', () => {
    test.each(Object.keys(saves))('%s does not land over the restored value', async (name) => {
        const { running, go } = await restoreHeld();
        const save = saves[name]();
        await settle();
        go();
        expect((await running).complete).toBe(true);
        await save;
        expect(fake.data.get('k')).toBe('backup');
    });

    test('one made after the store landed, before the restore is over, does not either', async () => {
        const beforeDone = vi.fn();
        vi.spyOn(storage, 'endRestore').mockImplementationOnce(async () => {
            await saves.set();
            await storage.endRestore();
        });
        await importEverything(backup, { markUnfinished: true, beforeDone });
        expect(fake.data.get('k')).toBe('backup');
    });

    test('it goes ahead when the restore could not write the store, and so do later ones', async () => {
        const { running, go } = await restoreHeld();
        fake.holds.refuse = true;
        const save = saves.set();
        await settle();
        go();
        // Only the restore's own transaction is refused
        await vi.waitFor(() => expect(storage._writeHolds.size).toBe(0));
        fake.holds.refuse = false;
        expect((await running).complete).toBe(false);
        await save;
        expect(await saves.set()).toBe(true);
        expect(fake.data.get('k')).toBe('memory');
    });

    test('a save to another key does not wait', async () => {
        const { running, go } = await restoreHeld();
        fake.holds.start = null;
        expect(await storage.set('other', 'new', 'settings', true)).toBe(true);
        go();
        await running;
        expect(fake.data.get('other')).toBe('new');
    });

    test('a page closing lets go of the value rather than writing it over the restored one', async () => {
        const { running, go } = await restoreHeld();
        void storage.set('k', 'memory', 'settings');
        void storage.set('other', 'new', 'settings');
        const flushed = storage.closeForTeardown();
        go();
        await Promise.all([running, flushed]);
        storage._closingForTeardown = false;
        expect(fake.data.get('k')).toBe('backup');
        expect(fake.data.get('other')).toBe('new');
    });

    test("a sync pull's write is as it was: a newer save lands after it", async () => {
        const { running, go } = await restoreHeld({ markUnfinished: false, liveSafeMerge: true });
        const save = saves.set();
        await settle();
        go();
        await Promise.all([running, save]);
        expect(fake.data.get('k')).toBe('memory');
    });
});
