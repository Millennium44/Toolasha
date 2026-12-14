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
    // The first transaction to run when armed waits, after its requests, until `release`
    let holdArmed = false;
    let releaseHeld = null;
    let abortHeld = false;

    const runNext = () => {
        if (running || queue.length === 0) return;
        running = true;
        const txn = queue.shift();
        const abort = failures > 0 || failRuns.has(runs);
        if (failures > 0) failures -= 1;
        runs += 1;
        const staged = new Map(disk);
        const hold = holdArmed;
        holdArmed = false;
        queueMicrotask(() => {
            // Requests may queue more requests from their handlers (a read, then its put)
            while (txn.requests.length > 0) txn.requests.shift()(staged);
            const finish = () => {
                if (abort || txn.aborted || (hold && abortHeld)) {
                    txn.error = new DOMException('commit failed', 'UnknownError');
                    txn.onabort?.();
                } else {
                    disk.clear();
                    for (const [k, v] of staged) disk.set(k, v);
                    txn.oncomplete?.();
                }
                running = false;
                runNext();
            };
            if (!hold) queueMicrotask(finish);
            else
                new Promise((resolve) => {
                    releaseHeld = resolve;
                }).then(finish);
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
        // The next transaction to run wedges after its requests, holding the store, until released
        hold: () => {
            holdArmed = true;
        },
        release: (abort = false) => {
            abortHeld = abort;
            releaseHeld?.();
        },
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

/**
 * Fake timers run the write watchdog; a store held by a wedged transaction makes `update` answer null
 * and put the write it took over back in the queue, while that write's own transaction is still out there.
 */
describe('Storage write requeued after a timeout, while an earlier try is still outstanding', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
        storage.writeTimeoutMs = 30;
    });

    afterEach(() => {
        storage.writeTimeoutMs = 15_000;
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    // Counting fold: landing it twice counts it twice
    const add = (stored, value) => (stored || 0) + value;

    test('the first try commits late: the requeued copy is not folded a second time', async () => {
        const { db, disk, hold, release } = createSerialDb({ count: 1 });
        storage.db = db;

        storage.set('count', 5, 'settings', false, { fold: add });
        hold();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const updating = storage.update('count', () => undefined, 'settings');
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        // The requeued copy's timer fires and opens its own transaction behind the held one
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY);
        release();
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('count')).toBe(6);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('the first try aborts and the update carries it: the requeued copy is not folded again', async () => {
        const { db, disk, hold, release } = createSerialDb({ count: 1 });
        storage.db = db;

        storage.set('count', 5, 'settings', false, { fold: add });
        hold();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const updating = storage.update('count', () => undefined, 'settings');
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY);
        release(true);
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('count')).toBe(6);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('a flush of the requeued copy is not folded again either', async () => {
        const { db, disk, hold, release } = createSerialDb({ count: 1 });
        storage.db = db;

        storage.set('count', 5, 'settings', false, { fold: add });
        hold();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const updating = storage.update('count', () => undefined, 'settings');
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        // Flushed while still queued: its transaction opens behind the held one
        const flushing = storage.flushAll();
        release();
        await flushing;
        await settle();

        expect(disk.get('count')).toBe(6);
    });
});

describe('Storage.set immediate fold over a write that then fails', () => {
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

    test('a reset in flight is queued again when the immediate fold over it fails too', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        failNext(2);
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await expect(storage.set('ids', ['new'], 'settings', true, { fold: union })).resolves.toBe(false);
        await settle();

        expect(disk.get('ids')).toEqual(['old1', 'old2']);
        expect(storage.pendingWrites.get('settings:ids')?.value).toEqual(['kept']);

        await storage.flushAll();
        await settle();
        expect(disk.get('ids')).toEqual(['kept']);
    });
});

/**
 * An immediate fold that took over a queued plain write (a reset) and then timed out. The reset is queued again
 * so a failure cannot drop it; when the slow transaction commits after all, the reset is on disk inside the
 * folded value, and the copy queued again must not land on top of it.
 */
describe('Storage.set immediate fold over a queued reset that commits after its timeout', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
        storage.writeTimeoutMs = 30;
    });

    afterEach(() => {
        storage.writeTimeoutMs = 15_000;
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const union = (stored, value) => [...new Set([...(stored || []), ...value])];

    test('a later flush does not put the reset back over the committed fold', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;
        const onLanded = vi.fn();
        const onRolledBack = vi.fn();

        storage.set('ids', ['kept'], 'settings', false, { onLanded, onRolledBack });
        hold();
        const saving = storage.set('ids', ['new'], 'settings', true, { fold: union });
        await vi.advanceTimersByTimeAsync(31);
        await expect(saving).resolves.toBe(false);
        expect(storage.pendingWrites.get('settings:ids')?.value).toEqual(['kept']);
        release();
        await settle();
        expect(disk.get('ids')).toEqual(['kept', 'new']);

        await storage.flushAll();
        await settle();
        expect(disk.get('ids')).toEqual(['kept', 'new']);
        expect(storage.pendingWrites.size).toBe(0);
        expect(onLanded).toHaveBeenCalledTimes(1);
        expect(onRolledBack).not.toHaveBeenCalled();
    });

    test('the reset requeued by the timeout and flushed while the fold is held does not land over it', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const saving = storage.set('ids', ['new'], 'settings', true, { fold: union });
        await vi.advanceTimersByTimeAsync(31);
        await expect(saving).resolves.toBe(false);
        // Flushed while still queued: its transaction opens behind the held one
        const flushing = storage.flushAll();
        release();
        await flushing;
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'new']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('the immediate fold aborting after its timeout still leaves the reset queued', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old1', 'old2'] });
        storage.db = db;
        const onRolledBack = vi.fn();

        storage.set('ids', ['kept'], 'settings', false, { onRolledBack });
        hold();
        const saving = storage.set('ids', ['new'], 'settings', true, { fold: union });
        await vi.advanceTimersByTimeAsync(31);
        await expect(saving).resolves.toBe(false);
        release(true);
        await settle();
        expect(disk.get('ids')).toEqual(['old1', 'old2']);
        expect(onRolledBack).toHaveBeenCalledTimes(1);

        await storage.flushAll();
        await settle();
        expect(disk.get('ids')).toEqual(['kept']);
    });
});

/**
 * A debounced write whose timer fired and whose transaction then fails, superseded meanwhile by a replacement:
 * an immediate `set`, a `delete` or a `setMany`. The replacement is the newest word on the key, so an `update`
 * asked for after it must not carry the failed write's stale value.
 */
describe('Storage.update after a replacement superseded a travelling timer write', () => {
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

    const append = (current) => [...(current || []), 'added'];

    test('an immediate replacement: the update builds on it, not on the failed timer value', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['stale'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const replacing = storage.set('ids', ['replacement'], 'settings', true);
        const updating = storage.update('ids', append, 'settings');
        await expect(replacing).resolves.toBe(true);
        await expect(updating).resolves.toEqual({ written: true, value: ['replacement', 'added'] });
        await settle();
        await storage.flushAll();

        expect(disk.get('ids')).toEqual(['replacement', 'added']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('a delete: the update builds on nothing, not on the failed timer value', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['stale'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const deleting = storage.delete('ids', 'settings');
        const updating = storage.update('ids', append, 'settings');
        await expect(deleting).resolves.toBe(true);
        await expect(updating).resolves.toEqual({ written: true, value: ['added'] });
        await settle();

        expect(disk.get('ids')).toEqual(['added']);
    });

    test('an immediate fold over the failed timer value still carries it', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const union = (stored, value) => [...new Set([...(stored || []), ...value])];

        storage.set('ids', ['stale'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        const updating = storage.update('ids', append, 'settings');
        await expect(folding).resolves.toBe(true);
        await updating;
        await settle();

        expect(disk.get('ids')).toEqual(['stale', 'new', 'added']);
    });
});

describe('Storage replacement and carried writes: the remaining paths', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._closingForTeardown = false;
        storage.writeTimeoutMs = 30;
    });

    afterEach(() => {
        storage.writeTimeoutMs = 15_000;
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const append = (current) => [...(current || []), 'added'];
    const union = (stored, value) => [...new Set([...(stored || []), ...value])];

    test('a setMany replacement: the update builds on it, not on the failed timer value', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['stale'], 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const replacing = storage.setMany({ ids: ['replacement'] }, 'settings');
        const updating = storage.update('ids', append, 'settings');
        await expect(replacing).resolves.toBe(true);
        await expect(updating).resolves.toEqual({ written: true, value: ['replacement', 'added'] });
        await settle();

        expect(disk.get('ids')).toEqual(['replacement', 'added']);
    });

    test('an update over a queued reset that commits late is not undone by a flush queued behind it', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const onLanded = vi.fn();

        storage.set('ids', ['kept'], 'settings', false, { onLanded });
        hold();
        const updating = storage.update('ids', append, 'settings');
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        expect(storage.pendingWrites.get('settings:ids')?.value).toEqual(['kept']);
        const flushing = storage.flushAll();
        release();
        await flushing;
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'added']);
        expect(storage.pendingWrites.size).toBe(0);
        expect(onLanded).toHaveBeenCalledTimes(1);
    });

    test('an update that fails after an immediate replacement does not queue the old write again', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['stale'], 'settings');
        hold();
        const updating = storage.update('ids', append, 'settings');
        const replacing = storage.set('ids', ['replacement'], 'settings', true);
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        release(true);
        await replacing;
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['replacement']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('an immediate fold that fails after a delete does not queue the old reset again', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        const deleting = storage.delete('ids', 'settings');
        await vi.advanceTimersByTimeAsync(31);
        await expect(folding).resolves.toBe(false);
        release(true);
        await deleting;
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.has('ids')).toBe(false);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('an immediate fold that fails after an immediate replacement does not queue the old reset again', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        const replacing = storage.set('ids', ['replacement'], 'settings', true);
        await vi.advanceTimersByTimeAsync(31);
        await expect(folding).resolves.toBe(false);
        release(true);
        await replacing;
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['replacement']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('a carrier that fails after a newer debounced write fired does not queue the old write over it', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const delay = storage.SAVE_DEBOUNCE_DELAY;
        storage.SAVE_DEBOUNCE_DELAY = 10;
        try {
            storage.set('ids', ['kept'], 'settings');
            hold();
            const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
            storage.set('ids', ['newer'], 'settings');
            // The newer write's timer fires and its transaction waits behind the held one
            await vi.advanceTimersByTimeAsync(10);
            await vi.advanceTimersByTimeAsync(21);
            await expect(folding).resolves.toBe(false);
            release(true);
            await settle();
            await vi.advanceTimersByTimeAsync(10);
            await settle();
            await storage.flushAll();
            await settle();

            expect(disk.get('ids')).toEqual(['newer']);
        } finally {
            storage.SAVE_DEBOUNCE_DELAY = delay;
        }
    });

    test('an update that fails after a newer debounced write fired does not queue the old write over it', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const delay = storage.SAVE_DEBOUNCE_DELAY;
        storage.SAVE_DEBOUNCE_DELAY = 10;
        try {
            storage.set('ids', ['stale'], 'settings');
            hold();
            const updating = storage.update('ids', append, 'settings');
            storage.set('ids', ['newer'], 'settings');
            await vi.advanceTimersByTimeAsync(10);
            await vi.advanceTimersByTimeAsync(21);
            await expect(updating).resolves.toBeNull();
            release(true);
            await settle();
            await vi.advanceTimersByTimeAsync(10);
            await settle();
            await storage.flushAll();
            await settle();

            expect(disk.get('ids')).toEqual(['newer']);
        } finally {
            storage.SAVE_DEBOUNCE_DELAY = delay;
        }
    });

    test('updateMany refuses while a timer write of one of its keys is still travelling', async () => {
        const { db, disk, failNext } = createSerialDb({ count: 1 });
        storage.db = db;

        storage.set('count', 2, 'settings');
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        const result = await storage.updateMany('settings', ['count'], () => ({ count: 10 }));
        await settle();
        await storage.flushAll();
        await settle();

        expect(result).toBeNull();
        expect(disk.get('count')).toBe(2);
    });
});

/**
 * A write asked for while an outstanding carrier (an `update` or an immediate fold) holds an older entry: the
 * entry is in neither `pendingWrites` nor `_inFlightEntries`, so the newer write takes it over from the
 * carrier. Otherwise the carrier failing would put it back behind the newer write's committed result.
 */
describe('Storage writes asked for while a carrier holds an older entry', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._carriers?.clear();
        storage._closingForTeardown = false;
        storage.writeTimeoutMs = 30;
    });

    afterEach(() => {
        storage.writeTimeoutMs = 15_000;
        storage.cleanupPendingWrites();
        storage._inFlightEntries?.clear();
        storage._carriers?.clear();
        storage.db = null;
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    const union = (stored, value) => [...new Set([...(stored || []), ...value])];
    const append = (current) => [...(current || []), 'updated'];

    test('an update during a held immediate fold carries the reset; the fold aborting does not requeue it', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        const updating = storage.update('ids', append, 'settings');
        await settle();
        release(true);
        await expect(folding).resolves.toBe(false);
        await expect(updating).resolves.toEqual({ written: true, value: ['kept', 'updated'] });
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'updated']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('the update failing too queues the reset again, once', async () => {
        const { db, disk, hold, release, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        const updating = storage.update('ids', append, 'settings');
        await settle();
        failNext();
        release(true);
        await expect(folding).resolves.toBe(false);
        await expect(updating).resolves.toBeNull();
        await settle();
        expect(storage.pendingWrites.get('settings:ids')?.value).toEqual(['kept']);
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['kept']);
    });

    test('a second update during a held update takes its carried write over', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const first = storage.update('ids', (current) => [...current, 'first'], 'settings');
        const second = storage.update('ids', append, 'settings');
        await settle();
        release(true);
        await expect(first).resolves.toBeNull();
        await expect(second).resolves.toEqual({ written: true, value: ['kept', 'updated'] });
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'updated']);
    });

    test('a second immediate fold during a held one folds over the reset it carries', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings');
        hold();
        const first = storage.set('ids', ['a'], 'settings', true, { fold: union });
        const second = storage.set('ids', ['b'], 'settings', true, { fold: union });
        await settle();
        release(true);
        await expect(first).resolves.toBe(false);
        await expect(second).resolves.toBe(true);
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['kept', 'b']);
    });

    test('a debounced fold whose timer fires while a carrier is held folds over the reset it carries', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const delay = storage.SAVE_DEBOUNCE_DELAY;
        storage.SAVE_DEBOUNCE_DELAY = 10;
        try {
            storage.set('ids', ['kept'], 'settings');
            hold();
            const folding = storage.set('ids', ['a'], 'settings', true, { fold: union });
            storage.set('ids', ['b'], 'settings', false, { fold: union });
            await vi.advanceTimersByTimeAsync(10);
            await vi.advanceTimersByTimeAsync(21);
            await expect(folding).resolves.toBe(false);
            release(true);
            await settle();
            await vi.advanceTimersByTimeAsync(10);
            await settle();
            await storage.flushAll();
            await settle();

            expect(disk.get('ids')).toEqual(['kept', 'b']);
        } finally {
            storage.SAVE_DEBOUNCE_DELAY = delay;
        }
    });

    test('an immediate fold during a held update keeps the queued fold the update carries', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings', false, { fold: union });
        hold();
        const updating = storage.update('ids', append, 'settings');
        const folding = storage.set('ids', ['new'], 'settings', true, { fold: union });
        await settle();
        release(true);
        await expect(updating).resolves.toBeNull();
        await expect(folding).resolves.toBe(true);
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['old', 'kept', 'new']);
    });

    test('an update during a held update keeps the queued fold the first one carries', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings', false, { fold: union });
        hold();
        const first = storage.update('ids', (current) => [...current, 'first'], 'settings');
        const second = storage.update('ids', append, 'settings');
        await settle();
        release(true);
        await expect(first).resolves.toBeNull();
        await expect(second).resolves.toEqual({ written: true, value: ['old', 'kept', 'updated'] });
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['old', 'kept', 'updated']);
    });

    test('a debounced fold that fires during a held update keeps the queued fold the update carries', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;
        const delay = storage.SAVE_DEBOUNCE_DELAY;
        storage.SAVE_DEBOUNCE_DELAY = 10;
        try {
            storage.set('ids', ['kept'], 'settings', false, { fold: union });
            hold();
            const updating = storage.update('ids', append, 'settings');
            storage.set('ids', ['b'], 'settings', false, { fold: union });
            await vi.advanceTimersByTimeAsync(10);
            await vi.advanceTimersByTimeAsync(21);
            await expect(updating).resolves.toBeNull();
            release(true);
            await settle();
            await vi.advanceTimersByTimeAsync(10);
            await settle();
            await storage.flushAll();
            await settle();

            expect(disk.get('ids')).toEqual(['old', 'kept', 'b']);
        } finally {
            storage.SAVE_DEBOUNCE_DELAY = delay;
        }
    });

    test('an update that fails under a queued debounced fold keeps the fold it carried', async () => {
        const { db, disk, hold, release } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings', false, { fold: union });
        hold();
        const updating = storage.update('ids', append, 'settings');
        storage.set('ids', ['b'], 'settings', false, { fold: union });
        await vi.advanceTimersByTimeAsync(31);
        await expect(updating).resolves.toBeNull();
        release(true);
        await settle();
        await storage.flushAll();
        await settle();

        expect(disk.get('ids')).toEqual(['old', 'kept', 'b']);
    });

    test('an immediate fold over a queued fold takes it into its value rather than dropping it', async () => {
        const { db, disk } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings', false, { fold: union });
        await expect(storage.set('ids', ['new'], 'settings', true, { fold: union })).resolves.toBe(true);
        await settle();
        await storage.flushAll();

        expect(disk.get('ids')).toEqual(['old', 'kept', 'new']);
        expect(storage.pendingWrites.size).toBe(0);
    });

    test('an immediate fold over a travelling fold that fails takes it into its value', async () => {
        const { db, disk, failNext } = createSerialDb({ ids: ['old'] });
        storage.db = db;

        storage.set('ids', ['kept'], 'settings', false, { fold: union });
        failNext();
        vi.advanceTimersByTime(storage.SAVE_DEBOUNCE_DELAY);
        await expect(storage.set('ids', ['new'], 'settings', true, { fold: union })).resolves.toBe(true);
        await settle();
        await storage.flushAll();

        expect(disk.get('ids')).toEqual(['old', 'kept', 'new']);
    });

    test('updateMany refuses while a carrier holds an entry of one of its keys', async () => {
        const { db, disk, hold, release } = createSerialDb({ count: 1 });
        storage.db = db;

        storage.set('count', 2, 'settings');
        hold();
        const updating = storage.update('count', () => undefined, 'settings');
        const many = storage.updateMany('settings', ['count'], () => ({ count: 10 }));
        await settle();
        release(true);
        await updating;
        const result = await many;
        await settle();
        await storage.flushAll();
        await settle();

        expect(result).toBeNull();
        expect(disk.get('count')).toBe(2);
    });
});
