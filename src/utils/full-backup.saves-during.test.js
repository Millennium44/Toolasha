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

    describe('after the wait for a slow store was given up on', () => {
        beforeEach(() => (storage.writeTimeoutMs = 30));
        afterEach(() => (storage.writeTimeoutMs = 15_000));

        test.each(Object.keys(saves))('%s does not land over what the store takes late', async (name) => {
            const { running, go } = await restoreHeld();
            const during = saves[name]();
            const result = await running;
            const after = saves[name]();
            go();
            await Promise.all([during, after]);
            await settle();
            expect(fake.data.get('k')).toBe('backup');
            // Not claimed as restored, and told apart from a store that refused
            expect(result.complete).toBe(false);
            expect(result.failed).toEqual([{ store: 'settings', expected: 1, written: 0, unsettled: true }]);
            expect(result.writtenKeys.settings).toEqual([]);
        });

        test('only its keys stop saving', async () => {
            const { running, go } = await restoreHeld();
            await running;
            go();
            fake.holds.start = null;
            await settle();
            expect(await storage.set('other', 'new', 'settings', true)).toBe(true);
            expect(await saves.set()).toBe(false);
        });

        test('one that fails after all leaves the old value; its keys wait for the reload, others save', async () => {
            const { running, go } = await restoreHeld();
            const store = await running;
            expect(store.failed[0].unsettled).toBe(true);
            fake.holds.refuse = true;
            go();
            await settle();
            Object.assign(fake.holds, { start: null, refuse: false });
            expect(fake.data.get('k')).toBe('old');
            expect(await saves.set()).toBe(false);
            expect(await storage.set('other', 'new', 'settings', true)).toBe(true);
            vi.mocked(storage.putAll).mockRestore();
            expect((await importEverything(backup, { markUnfinished: true })).complete).toBe(true);
            expect(fake.data.get('k')).toBe('backup');
        });

        test('restoring again writes it, and says so', async () => {
            const { running, go } = await restoreHeld();
            await running;
            go();
            vi.mocked(storage.putAll).mockRestore();
            fake.data.set('k', 'old');
            expect((await importEverything(backup, { markUnfinished: true })).complete).toBe(true);
            expect(fake.data.get('k')).toBe('backup');
        });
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

describe('two saves of a key a restore is holding', () => {
    const union = (stored, value) => ({ ...stored, ...value });
    const map = { fold: union };
    const failed = { fold: union, keepFailed: true };
    /** What is stored when each is made in order with nothing holding them, for the last column */
    const cases = [
        ['a set, then a debounced set', () => saves.set(), () => storage.set('k', 'newer'), 'newer'],
        ['a set, then a set', () => saves.set(), () => storage.set('k', 'newer', 'settings', true), 'newer'],
        ['several keys, then a debounced set', () => saves.setMany(), () => storage.set('k', 'newer'), 'newer'],
        ['several keys, then a set', () => saves.setMany(), () => storage.set('k', 'newer', 'settings', true), 'newer'],
        ['a delete, then a debounced set', () => saves.delete(), () => storage.set('k', 'newer'), 'newer'],
        ['a delete, then a set', () => saves.delete(), () => storage.set('k', 'newer', 'settings', true), 'newer'],
        ['a debounced set, then a delete', () => storage.set('k', 'memory'), () => saves.delete(), undefined],
        ['a change, then a debounced set', () => saves.update(), () => storage.set('k', 'newer'), 'newer'],
        ['a change, then a set', () => saves.update(), () => storage.set('k', 'newer', 'settings', true), 'newer'],
        [
            'a debounced set, then a change',
            () => storage.set('k', 'memory'),
            () => storage.update('k', (was) => `${was} changed`),
            'memory changed',
        ],
        ['a bulk write, then a set', () => saves.putAll(), () => storage.set('k', 'newer', 'settings', true), 'newer'],
        [
            'a merging set, then a debounced one',
            () => storage.set('k', { a: 1 }, 'settings', true, map),
            () => storage.set('k', { b: 2 }, 'settings', false, map),
            { old: 0, a: 1, b: 2 },
        ],
        [
            'a debounced merging set, then an immediate one',
            () => storage.set('k', { a: 1 }, 'settings', false, map),
            () => storage.set('k', { b: 2 }, 'settings', true, map),
            { old: 0, a: 1, b: 2 },
        ],
        [
            'one kept should it fail, then a debounced one',
            () => storage.set('k', { a: 1 }, 'settings', true, failed),
            () => storage.set('k', { b: 2 }, 'settings', false, failed),
            { old: 0, a: 1, b: 2 },
        ],
        [
            'a delete, then a merging set',
            () => saves.delete(),
            () => storage.set('k', { b: 2 }, 'settings', false, map),
            { b: 2 },
        ],
        [
            'several keys, then a merging set kept should it fail',
            () => storage.setMany({ k: { a: 1 } }),
            () => storage.set('k', { b: 2 }, 'settings', true, failed),
            { a: 1, b: 2 },
        ],
    ];

    test('a page closed and back keeps every save it was holding', async () => {
        fake.data.set('k', { old: 0 });
        storage.restoreTabs._hold('r', ['settings']);
        void storage.set('k', { a: 1 }, 'settings', true, map);
        void storage.set('other', 'queued');
        void storage.update('other', (was) => `${was} changed`);
        void storage.setMany({ several: 1 });
        await settle();
        void storage.closeForTeardown();
        void storage.set('k', { b: 2 }, 'settings', true, map);
        void storage.set('k', { c: 3 }, 'settings', false, map);
        await settle();
        expect([...fake.data.keys()]).toEqual(['k', 'other']);
        expect(fake.data.get('k')).toEqual({ old: 0 });
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        await storage.reopenAfterRestore();
        await settle();
        expect(Object.fromEntries(fake.data)).toEqual({ k: { old: 0, a: 1, b: 2, c: 3 }, other: 'queued', several: 1 });
        storage._dbNulledReason = null;
    });

    const later = () => storage.set('k', { b: 2 }, 'settings', false, map);
    test.each([
        ['several keys, then a merging save', [() => storage.setMany({ k: { a: 1 } }), later], { a: 1, b: 2 }],
        ['a delete, then a merging save', [() => saves.delete(), later], { b: 2 }],
        ['several keys, then a delete', [() => storage.setMany({ k: { a: 1 } }), () => saves.delete()], undefined],
        ['a delete, then several keys', [() => saves.delete(), () => storage.setMany({ k: { a: 1 } })], { a: 1 }],
        [
            'several keys, a delete, then a merging save',
            [() => storage.setMany({ k: { a: 1 } }), () => saves.delete(), later],
            { b: 2 },
        ],
        [
            'a delete, several keys, then two merging saves',
            [
                () => saves.delete(),
                () => storage.setMany({ k: { a: 1 } }),
                () => storage.set('k', { c: 3 }, 'settings', true, map),
                later,
            ],
            { a: 1, b: 2, c: 3 },
        ],
        [
            'several keys, then a plain save',
            [() => storage.setMany({ k: { a: 1 } }), () => storage.set('k', 'newer')],
            'newer',
        ],
    ])('a page closed while holding them, and back, saves them in the order made: %s', async (_n, made, want) => {
        fake.data.set('k', { old: 0 });
        storage.restoreTabs._hold('r', ['settings']);
        const told = made.map((save) => save());
        await settle();
        void storage.closeForTeardown();
        await settle();
        expect(fake.data.get('k')).toEqual({ old: 0 });
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        await storage.reopenAfterRestore();
        await settle();
        expect(fake.data.get('k')).toEqual(want);
        // The saves that were queued already are told by the closing flush that they are not written yet
        expect((await Promise.all(told)).every((answer) => typeof answer === 'boolean')).toBe(true);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test.each([
        ['a save', () => storage.set('k', 'memory', 'settings', true), 'newer'],
        ['several keys', () => storage.setMany({ k: 'memory' }), 'newer'],
        ['a delete', () => saves.delete(), 'newer'],
        ['a save alone', () => storage.set('k', 'memory', 'settings', true), 'memory'],
        ['a delete alone', () => saves.delete(), undefined],
    ])('%s still waiting for a connection when the page closes again keeps its place', async (_n, save, want) => {
        void storage.closeForTeardown();
        let open;
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            await new Promise((resolve) => (open = resolve));
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        void storage.reopenAfterRestore();
        void save();
        void storage.closeForTeardown();
        // In the same turn, as a listener of the closing page's does
        if (want === 'newer') void storage.set('k', 'newer', 'settings', true);
        await settle();
        const back = storage.reopenAfterRestore();
        open();
        await back;
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(fake.data.get('k')).toBe(want);
    });

    test('several keys, and one, saved while the page closes are answered when it is back', async () => {
        void storage.closeForTeardown();
        const saved = [storage.setMany({ k: 'memory', other: 'memory' }), storage.setMany({ several: 1 })];
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        await storage.reopenAfterRestore();
        expect(await Promise.all(saved)).toEqual([true, true]);
        expect(Object.fromEntries(fake.data)).toEqual({ k: 'memory', other: 'memory', several: 1 });
    });

    test('two holds, one ending first: the writes waiting go in the order made', async () => {
        const first = storage.holdWrites(null);
        void storage.putAll('settings', { k: 'memory' });
        const second = storage.holdWrites(null);
        first();
        void storage.putAll('settings', { k: 'newer' });
        await settle();
        second();
        await settle();
        expect(fake.data.get('k')).toBe('newer');
    });

    test('the flush of a closing page, back at once, does not land a value replaced since', async () => {
        void storage.set('k', 'memory');
        storage.holdWrites(null);
        void storage.closeForTeardown();
        let open;
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            await new Promise((resolve) => (open = resolve));
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        const back = storage.reopenAfterRestore();
        void storage.setMany({ k: 'newer' });
        await settle();
        [...storage._writeHolds].forEach((hold) => storage._writeHolds.delete(hold));
        open();
        await back;
        await settle();
        await storage.flushAll();
        expect(fake.data.get('k')).toBe('newer');
    });

    test('a merging save made while the page closes is not replaced by a later one', async () => {
        fake.data.set('k', { old: 0 });
        void storage.closeForTeardown();
        void storage.set('k', { b: 2 }, 'settings', true, map);
        void storage.set('k', { c: 3 }, 'settings', false, map);
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => {
            storage._adoptConnection({ ...fake.db, close() {} });
        });
        await storage.reopenAfterRestore();
        await settle();
        expect(fake.data.get('k')).toEqual({ old: 0, b: 2, c: 3 });
        storage._dbNulledReason = null;
    });

    test.each(cases)('%s: both count, in the order made', async (_name, first, second, want) => {
        if (want && typeof want === 'object') fake.data.set('k', { old: 0 });
        const letGo = storage.holdWrites(new Map([['settings', null]]));
        storage.holdQueue();
        void first();
        await settle();
        void second();
        await settle();
        letGo();
        await storage.endRestore();
        await settle();
        expect(fake.data.get('k')).toEqual(want);
        expect(storage.pendingWrites.size).toBe(0);
    });
});
