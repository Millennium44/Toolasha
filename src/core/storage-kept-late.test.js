/**
 * A `keepFailed` write the watchdog gave up on, that commits after all, is not written a second time.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

let storage;
let fake;

const merge = (stored, value) => ({ ...stored, ...value });
const options = { fold: merge, keepFailed: true };

/**
 * Hold every report back, as a slow disk does: the data is written, nobody hears.
 * @returns {function(): Promise<void>} Lets the reports through
 */
function slow() {
    let release;
    fake.holds.answer = new Promise((resolve) => {
        release = resolve;
    });
    return async () => {
        fake.holds.answer = null;
        release();
        await vi.advanceTimersByTimeAsync(10);
    };
}

beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    ({ default: storage } = await import('../core/storage.js'));
    fake = createFakeDb({});
    storage.db = { ...fake.db, close() {} };
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/**
 * @returns {Promise<void>} Once a flush has sent what is queued
 */
async function flush() {
    storage.flushAll();
    await vi.advanceTimersByTimeAsync(10);
}

/**
 * @returns {Promise<void>} Once an update of the key has been given up on
 */
async function update() {
    storage.update('record', (held) => ({ ...held, u: 1 }));
    await vi.advanceTimersByTimeAsync(16_000);
}

describe('a kept write that commits late', () => {
    test('is not queued for another try', async () => {
        const release = slow();
        const saved = storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(16_000);
        expect(await saved).toBe(false);

        await release();
        fake.data.set('record', { a: 9 });
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9 });
    });

    test('is not queued again when it went over an earlier kept write', async () => {
        fake.holds.refuse = true;
        await storage.set('record', { a: 1 }, 'settings', true, options);
        fake.holds.refuse = false;
        const release = slow();
        const saved = storage.set('record', { b: 2 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(16_000);
        expect(await saved).toBe(false);

        await release();
        fake.data.set('record', { a: 9, b: 9 });
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 9 });
    });

    test('is left out of the newer debounced write that was holding it', async () => {
        const release = slow();
        const saved = storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(16_000);
        expect(await saved).toBe(false);
        storage.set('record', { b: 2 }, 'settings', false, options);

        await release();
        fake.data.set('record', { a: 9 });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
    });

    /**
     * A first kept write of `{ a: 1 }` the watchdog gives up on.
     * @returns {Promise<function(): Promise<void>>} Lets its report through
     */
    async function timedOut() {
        const release = slow();
        const saved = storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(16_000);
        expect(await saved).toBe(false);
        return release;
    }

    test.each([
        ['its timer', () => vi.advanceTimersByTimeAsync(3100)],
        ['a flush', flush],
    ])('is left out of a holder already sent by %s when the report comes', async (_name, send) => {
        const release = await timedOut();
        storage.set('record', { b: 2 }, 'settings', false, options);
        // The holder's transaction waits behind the slow one
        let start;
        fake.holds.start = new Promise((resolve) => {
            start = resolve;
        });
        await send();

        await release();
        fake.data.set('record', { a: 9 });
        fake.holds.start = null;
        start();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
    });

    test('is left out of a second holder too', async () => {
        const release = await timedOut();
        storage.set('record', { b: 2 }, 'settings', false, options);
        fake.holds.start = new Promise(() => {});
        await vi.advanceTimersByTimeAsync(20_000);
        fake.holds.start = null;
        storage.set('record', { c: 3 }, 'settings', false, options);

        await release();
        fake.data.set('record', { a: 9 });
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2, c: 3 });
    });

    test('still goes out with its holder when it never commits', async () => {
        fake.holds.refuse = true;
        await storage.set('record', { a: 1 }, 'settings', true, options);
        storage.set('record', { b: 2 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(3100);
        storage.set('record', { c: 3 }, 'settings', false, options);
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2, c: 3 });
    });

    describe('with a backup restore holding the record', () => {
        /** @returns {function(): Promise<void>} Ends the hold and saves what waited */
        function hold() {
            const letGo = storage.holdWrites(new Map([['settings', null]]));
            storage.holdQueue();
            return async () => {
                letGo();
                void storage.endRestore();
                await vi.advanceTimersByTimeAsync(10);
            };
        }

        test.each(['during the hold', 'after it'])(
            'is left out of a save held over it, committing %s',
            async (when) => {
                const release = await timedOut();
                const end = hold();
                storage.set('record', { b: 2 }, 'settings', true, options);
                let start;
                if (when === 'after it') {
                    fake.holds.start = new Promise((resolve) => (start = resolve));
                    await end();
                }
                await release();
                fake.data.set('record', { a: 9 });
                fake.holds.start = null;
                start?.();
                if (when === 'during the hold') await end();
                await vi.advanceTimersByTimeAsync(10_000);
                expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
            }
        );

        /** A held save the watchdog gives up on once the hold is over */
        async function heldThenTimedOut() {
            const end = hold();
            const saved = storage.set('record', { a: 1 }, 'settings', true, options);
            const release = slow();
            await end();
            await vi.advanceTimersByTimeAsync(16_000);
            expect(await saved).toBe(false);
            return release;
        }

        test('a held save that commits late is not written again', async () => {
            const release = await heldThenTimedOut();
            await release();
            fake.data.set('record', { a: 9 });
            await flush();
            expect(fake.data.get('record')).toEqual({ a: 9 });
        });

        test.each([
            ['debounced', () => storage.set('record', { b: 2 }, 'settings', false, options)],
            ['held in its turn', () => storage.set('record', { b: 2 }, 'settings', true, options)],
        ])('a held save that commits late is left out of a newer one, %s', async (how, newer) => {
            const release = await heldThenTimedOut();
            const end = how === 'debounced' ? null : hold();
            newer();
            await release();
            fake.data.set('record', { a: 9 });
            await end?.();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
        });

        test('of two held saves over it, only the late one is left out', async () => {
            const release = await timedOut();
            const end = hold();
            storage.set('record', { b: 2 }, 'settings', true, options);
            storage.set('record', { c: 3 }, 'settings', true, options);
            await release();
            fake.data.set('record', { a: 9 });
            await end();
            expect(fake.data.get('record')).toEqual({ a: 9, b: 2, c: 3 });
        });

        test.each([false, true])('an immediate save over a held one, failing, keeps both (late: %s)', async (late) => {
            const release = await heldThenTimedOut();
            fake.holds.refuse = true;
            fake.holds.answer = null;
            expect(await storage.set('record', { b: 2 }, 'settings', true, options)).toBe(false);
            fake.holds.refuse = false;
            if (late) {
                await release();
                fake.data.set('record', { a: 9 });
            } else fake.data.delete('record');
            await flush();
            expect(fake.data.get('record')).toEqual({ a: late ? 9 : 1, b: 2 });
        });
    });

    test('leaves a newer failed value in place when only an older one landed', async () => {
        const release = slow();
        storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(50);
        storage.set('record', { b: 2 }, 'settings', false, options);
        fake.holds.refuse = true;
        await vi.advanceTimersByTimeAsync(3100);
        fake.holds.refuse = false;
        await release();
        storage.set('record', { c: 3 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2, c: 3 });
    });

    test.each([
        ['a flush', flush],
        ['an update', update],
    ])('is left out when %s resends it after an abort and hears late', async (_name, resend) => {
        fake.holds.refuse = true;
        await storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(3100);
        fake.holds.refuse = false;
        const release = slow();
        await resend();
        storage.set('record', { b: 2 }, 'settings', false, options);

        await release();
        fake.data.set('record', { a: 9 });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
    });

    test('queues an immediate write that failed over a composed entry', async () => {
        fake.holds.refuse = true;
        storage.set('record', {}, 'settings', false);
        storage.set('record', { a: 1 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(3100);
        expect(await storage.set('record', { b: 2 }, 'settings', true, options)).toBe(false);
        fake.holds.refuse = false;
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2 });
    });

    test('keeps a failed value whose retry is still travelling when the next write is asked', async () => {
        fake.holds.refuse = true;
        await storage.set('record', { a: 1 }, 'settings', true, options);
        let start;
        fake.holds.start = new Promise((resolve) => {
            start = resolve;
        });
        await vi.advanceTimersByTimeAsync(3100);
        storage.set('record', { b: 2 }, 'settings', false, options);
        start();
        fake.holds.start = null;
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2 });
    });

    test('keeps a queued value a failed update answered false for, when a newer one follows', async () => {
        storage.set('record', { a: 1 }, 'settings', false, options);
        fake.holds.refuse = true;
        await storage.update('record', (held) => held);
        fake.holds.refuse = false;
        storage.set('record', { b: 2 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2 });
    });

    test('is not queued again when its retry aborts after the first try committed', async () => {
        const release = await timedOut();
        // The retry waits behind the first transaction, then aborts
        let start;
        fake.holds.start = new Promise((resolve) => {
            start = resolve;
        });
        await vi.advanceTimersByTimeAsync(3100);
        await release();
        fake.holds.start = null;
        fake.holds.refuse = true;
        start();
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = false;

        fake.data.set('record', { a: 9 });
        storage.set('record', { b: 2 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
    });

    test('marks everything a committed write stood on, however deep', async () => {
        fake.holds.refuse = true;
        // A queued clear stays a level of its own under what is refused after it
        storage.set('record', {}, 'settings', false);
        await storage.set('record', { b: 2 }, 'settings', true, options);
        fake.holds.refuse = false;
        const first = storage.pendingWrites.get('settings:record').over[0];
        storage.set('record', { c: 3 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(10_000);

        expect(first.landed).toBe(true);
    });

    test('still holds a retry that is out apart when the first try aborts after it was sent', async () => {
        const release = slow();
        fake.holds.refuse = true;
        // The first try: nothing is written, and its abort is heard only when released
        let abort;
        const real = fake.db.transaction;
        storage.db.transaction = () => {
            storage.db.transaction = real;
            const store = { get: () => ({}), put: () => ({}) };
            const transaction = { objectStore: () => store };
            abort = () => transaction.onabort();
            return transaction;
        };
        fake.holds.refuse = false;
        storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(16_000);
        // The retry reaches the disk; its report is held
        await vi.advanceTimersByTimeAsync(3100);
        abort();
        await vi.advanceTimersByTimeAsync(16_000);
        storage.set('record', { b: 2 }, 'settings', false, options);

        await release();
        fake.data.set('record', { a: 9 });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(fake.data.get('record')).toEqual({ a: 9, b: 2 });
    });

    test.each([
        ['aborts', true, { a: 1, b: 2, c: 3 }],
        ['commits late', false, { a: 9, b: 2, c: 3 }],
    ])('goes under the queued value when its travelling write times out and %s', async (_name, lost, wanted) => {
        const release = slow();
        if (lost) fake.holds.refuse = true;
        // The first write's transaction waits; a second is queued meanwhile
        let start;
        fake.holds.start = new Promise((resolve) => {
            start = resolve;
        });
        storage.set('record', { a: 1 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(3100);
        storage.set('record', { b: 2 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(2000);
        // Re-asking keeps the second queued past the first one's watchdog
        for (let waited = 0; waited < 14_000; waited += 2000) {
            storage.set('record', { b: 2 }, 'settings', false, options);
            await vi.advanceTimersByTimeAsync(2000);
        }
        storage.set('record', { c: 3 }, 'settings', false, options);
        start();
        fake.holds.start = null;
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = false;
        await release();
        if (!lost) fake.data.set('record', { a: 9 });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(fake.data.get('record')).toEqual(wanted);
    });

    test('goes beneath a retry when only an older write under it landed', async () => {
        const retry = { fold: merge, retry: true };
        const release = slow();
        storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = true;
        storage.set('record', { b: 2 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(10);
        fake.holds.refuse = false;
        await release();
        fake.holds.refuse = true;
        await storage.set('record', { c: 3 }, 'settings', true, retry);
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(30_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2, c: 3 });
    });

    test('goes with a flush while the immediate write carrying it is still out', async () => {
        const real = fake.db.transaction;
        let abort;
        storage.db.transaction = () => {
            storage.db.transaction = real;
            const store = { get: () => ({}), put: () => ({}) };
            const transaction = { objectStore: () => store };
            abort = () => transaction.onabort();
            return transaction;
        };
        storage.set('record', { a: 1 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(10);
        storage.set('record', { b: 2 }, 'settings', false, options);
        // The flush's report comes after the abort, as one behind it in the store would
        const release = slow();
        const flushed = storage.flushAll();
        await vi.advanceTimersByTimeAsync(10);
        abort();
        await vi.advanceTimersByTimeAsync(10);
        await release();
        await flushed;
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2 });
    });

    test.each([
        ['immediate', true],
        ['debounced', false],
    ])('keeps one level however many %s saves are refused', async (_name, immediate) => {
        const landed = vi.fn();
        fake.holds.refuse = true;
        for (let i = 0; i < 20; i += 1) {
            storage.set('record', { [`f${i}`]: i }, 'settings', immediate, { ...options, onLanded: landed });
            await vi.advanceTimersByTimeAsync(immediate ? 10 : 3100);
        }
        const queued = storage.pendingWrites.get('settings:record');
        expect((queued.over?.length || 0) + (queued.held?.parts.length || 0)).toBeLessThanOrEqual(1);

        fake.holds.refuse = false;
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(Object.keys(fake.data.get('record'))).toHaveLength(20);
    });

    test('keeps a queued clear under the flattened levels', async () => {
        fake.data.set('record', { old: 1 });
        fake.holds.refuse = true;
        storage.set('record', {}, 'settings', false);
        for (const value of [{ a: 1 }, { b: 2 }, { c: 3 }]) {
            await storage.set('record', value, 'settings', true, options);
        }
        fake.holds.refuse = false;
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(10_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2, c: 3 });
    });

    test('keeps what a refused level stands on after its own timer fails', async () => {
        fake.holds.refuse = true;
        await storage.set('record', { a: 1 }, 'settings', true, options);
        storage.pendingWrites.get('settings:record').opaque = true;
        await storage.set('record', { b: 2 }, 'settings', true, options);
        await vi.advanceTimersByTimeAsync(3100);
        await storage.set('record', { c: 3 }, 'settings', true, options);
        fake.holds.refuse = false;
        await vi.advanceTimersByTimeAsync(30_000);

        expect(fake.data.get('record')).toEqual({ a: 1, b: 2, c: 3 });
    });

    test('keeps what a newer save stood on when a save of several keys made before it is queued under it', async () => {
        // Holds only the other key, so the record's own saves are tried while the save of both waits
        const letGo = storage.holdWrites(new Map([['settings', ['gate']]]));
        const several = storage.setMany({ record: { a: 1 }, gate: 1 });
        // Made since: a clear, and a kept save over it, refused
        fake.holds.refuse = true;
        storage.set('record', {}, 'settings', false);
        storage.set('record', { b: 2 }, 'settings', false, options);
        await vi.advanceTimersByTimeAsync(3100);

        const connection = storage.db;
        await storage.closeForTeardown();
        letGo();
        await vi.advanceTimersByTimeAsync(10);
        vi.spyOn(storage, 'openDatabase').mockImplementation(async () => storage._adoptConnection({ ...connection }));
        await storage.reopenAfterRestore();
        // Two more refused: the second folds the levels before it into one value, which must stop at this one
        await storage.set('record', { c: 3 }, 'settings', true, options);
        await storage.set('record', { d: 4 }, 'settings', true, options);
        fake.holds.refuse = false;
        await storage.flushAll();
        await vi.advanceTimersByTimeAsync(30_000);
        await several;

        expect(fake.data.get('record')).toEqual({ b: 2, c: 3, d: 4 });
    });
});
