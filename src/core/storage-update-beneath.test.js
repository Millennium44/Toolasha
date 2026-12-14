/**
 * `update` and a folding `set` against a debounced write that is already travelling, or one a flush has
 * already landed.
 *
 * A debounced write whose timer fired is out of `pendingWrites` and in its own transaction. A newer write
 * to the key bumps the key's generation, which stops that one requeueing if it fails. That is right for a
 * replacement (an immediate `set`, a `delete`), and loses the value for a read-modify-write: it reads a disk
 * that never got the value.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { default: storage } = await import('./storage.js');

/**
 * A fake IDBDatabase whose readwrite transactions run one at a time, in the order they were opened, as
 * IndexedDB runs them on one store. `failNext` makes the next transactions to run abort after their requests.
 * @param {Record<string, *>} seed - Initial `settings` contents
 * @returns {{db: object, disk: Map<string, *>, failNext: Function, failRun: Function}}
 */
function createSerialDb(seed = {}) {
    const disk = new Map(Object.entries(seed));
    const queue = [];
    let running = false;
    let failures = 0;
    let runs = 0;
    const failRuns = new Set();

    const runNext = () => {
        if (running || queue.length === 0) return;
        running = true;
        const txn = queue.shift();
        const abort = failures > 0 || failRuns.has(runs);
        if (failures > 0) failures -= 1;
        runs += 1;
        const staged = new Map(disk);
        queueMicrotask(() => {
            // Requests may queue more requests from their handlers (a read, then its put)
            while (txn.requests.length > 0) txn.requests.shift()(staged);
            queueMicrotask(() => {
                if (abort || txn.aborted) {
                    txn.error = new DOMException('commit failed', 'UnknownError');
                    txn.onabort?.();
                } else {
                    disk.clear();
                    for (const [k, v] of staged) disk.set(k, v);
                    txn.oncomplete?.();
                }
                running = false;
                runNext();
            });
        });
    };

    const db = {
        objectStoreNames: ['settings'],
        transaction() {
            const txn = { oncomplete: null, onerror: null, onabort: null, error: null, requests: [], aborted: false };
            txn.abort = () => {
                txn.aborted = true;
            };
            const request = (run) => {
                const req = { onsuccess: null, onerror: null, result: undefined };
                txn.requests.push((staged) => {
                    req.result = run(staged);
                    req.onsuccess?.();
                });
                return req;
            };
            txn.objectStore = () => ({
                get: (key) => request((staged) => staged.get(key)),
                put: (value, key) => request((staged) => void staged.set(key, value)),
                delete: (key) => request((staged) => void staged.delete(key)),
            });
            queue.push(txn);
            runNext();
            return txn;
        },
    };
    return {
        db,
        disk,
        failNext: (count = 1) => (failures += count),
        // Abort only the transaction `ahead` places after the next one to run (0 = the next)
        failRun: (ahead) => failRuns.add(runs + ahead),
    };
}

/** Let every queued microtask and zero-delay timer run. */
async function settle() {
    for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
}

describe('Storage.update against a debounced write already in flight', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
    });

    afterEach(() => {
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('a timer write that fails under a successful update is carried by the update, not lost', async () => {
        const { db, disk, failNext } = createSerialDb({ lines: ['a'] });
        storage.db = db;

        storage.set('lines', ['a', 'queued'], 'settings');
        failNext();
        // The timer fires and opens its transaction; the update is asked for while it travels
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const result = await storage.update('lines', (current) => [...current, 'updated'], 'settings');
        await settle();

        expect(result).toEqual({ written: true, value: ['a', 'queued', 'updated'] });
        expect(disk.get('lines')).toEqual(['a', 'queued', 'updated']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('when the update fails too, the timer write is queued again rather than dropped', async () => {
        const { db, disk, failNext } = createSerialDb({ lines: ['a'] });
        storage.db = db;

        storage.set('lines', ['a', 'queued'], 'settings');
        failNext(2);
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await expect(storage.update('lines', (current) => [...current, 'updated'], 'settings')).resolves.toBeNull();
        await settle();

        expect(disk.get('lines')).toEqual(['a']);
        expect(storage.pendingWrites.get('settings:lines')?.value).toEqual(['a', 'queued']);

        await storage.flushAll();
        expect(disk.get('lines')).toEqual(['a', 'queued']);
    });

    test('a timer write that committed first is read from disk, not applied twice', async () => {
        const { db, disk } = createSerialDb({ lines: ['a'] });
        storage.db = db;

        storage.set('lines', ['a', 'queued'], 'settings', false, {
            fold: (stored, value) => [...(stored || []), ...value.slice(1)],
        });
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await storage.update('lines', (current) => [...current, 'updated'], 'settings');
        await settle();

        expect(disk.get('lines')).toEqual(['a', 'queued', 'updated']);
    });
});

describe('Storage.update over a queued write a flush has already landed', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
    });

    afterEach(() => {
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('the fold is not run a second time over the copy the flush wrote', async () => {
        const { db, disk } = createSerialDb({ count: 1 });
        storage.db = db;

        // A folding write that adds to what is stored: landing it twice counts it twice
        storage.set('count', 5, 'settings', false, { fold: (stored, value) => (stored || 0) + value });
        // The flush opens its transaction first and keeps the entry queued until it commits
        const flushing = storage.flushAll();
        const updating = storage.update('count', (current) => current * 10, 'settings');
        await Promise.all([flushing, updating]);
        await settle();

        expect(disk.get('count')).toBe(60);
    });

    test('an update that aborts after the flush landed the entry does not tell its writer it rolled back', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const { db, disk, failRun } = createSerialDb({ count: 1 });
        storage.db = db;
        const onLanded = vi.fn();
        const onRolledBack = vi.fn();

        storage.set('count', 5, 'settings', false, {
            fold: (stored, value) => (stored || 0) + value,
            onLanded,
            onRolledBack,
        });
        // The flush's transaction runs first and commits; the update's is the next one, and aborts
        failRun(1);
        const flushing = storage.flushAll();
        const updating = storage.update('count', (current) => current * 10, 'settings');
        await flushing;
        await expect(updating).resolves.toBeNull();
        await settle();

        expect(disk.get('count')).toBe(6);
        expect(onLanded).toHaveBeenCalledTimes(1);
        expect(onRolledBack).not.toHaveBeenCalled();
        expect(storage.pendingWrites.size).toBe(0);
    });
});

describe('Storage.update over a queued fold that deletes the key', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
    });

    afterEach(() => {
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('a mutate that declines still lands the queued delete', async () => {
        const { db, disk } = createSerialDb({ chunk: [1, 2, 3] });
        storage.db = db;

        storage.set('chunk', null, 'settings', false, { fold: () => storage.FOLD_DELETE });
        const mutate = vi.fn(() => undefined);
        const result = await storage.update('chunk', mutate, 'settings');
        await settle();

        expect(mutate).toHaveBeenCalledWith(undefined, false);
        expect(result).toEqual({ written: true, value: undefined });
        expect(disk.has('chunk')).toBe(false);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('a mutate that answers a value writes it over the queued delete', async () => {
        const { db, disk } = createSerialDb({ chunk: [1, 2, 3] });
        storage.db = db;

        storage.set('chunk', null, 'settings', false, { fold: () => storage.FOLD_DELETE });
        await storage.update('chunk', (current) => [...(current || []), 9], 'settings');
        await settle();

        expect(disk.get('chunk')).toEqual([9]);
    });
});

describe('Storage.set with a fold against a plain write already in flight', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
    });

    afterEach(() => {
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const union = (stored, value) => [...new Set([...(stored || []), ...value])];

    test('a debounced fold queued while a reset travels and fails folds into the reset', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;

        // A reset (plain write) is landing when the next folding write is asked for
        storage.set('ids', ['kept'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        storage.set('ids', ['new'], 'settings', false, { fold: union });
        await settle();
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY);
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'new']);
    });

    test('an immediate fold asked for while a reset travels and fails folds into the reset', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await storage.set('ids', ['new'], 'settings', true, { fold: union });
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'new']);
    });

    test('a reset that commits first is folded over from the disk, once', async () => {
        const { db, disk } = createSerialDb({ ids: ['old1'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await storage.set('ids', ['new'], 'settings', true, { fold: union });
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'new']);
    });
});
