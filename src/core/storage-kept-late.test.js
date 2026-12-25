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
});
