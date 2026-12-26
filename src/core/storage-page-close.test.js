/**
 * What a closing page keeps: Chromium throws away a write transaction it was never told to commit.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

let storage;
let fake;

const merge = (stored, value) => ({ ...stored, ...value });

beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    ({ default: storage } = await import('../core/storage.js'));
    fake = createFakeDb({ gone: 1 });
    storage.db = { ...fake.db, close() {} };
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

/**
 * Run `writes`, then close the page before any transaction has run.
 * @param {function(): void} writes - What the page does as it leaves
 * @returns {Promise<void>} Once everything that survives has run
 */
async function closeAfter(writes) {
    writes();
    fake.holds.closed = true;
    await vi.advanceTimersByTimeAsync(10);
}

describe('a closing page', () => {
    test('keeps every queued plain value, beside a folding one it cannot save', async () => {
        for (let i = 0; i < 3; i += 1) storage.set(`k${i}`, i, 'settings');
        storage.set('record', { a: 1 }, 'settings', false, { fold: merge });

        await closeAfter(() => storage.closeForTeardown());

        expect([0, 1, 2].map((i) => fake.data.get(`k${i}`))).toEqual([0, 1, 2]);
        expect(fake.data.has('record')).toBe(false);
    });

    test('keeps an immediate save and a delete', async () => {
        await closeAfter(() => {
            storage.set('now', 1, 'settings', true);
            storage.delete('gone', 'settings');
        });

        expect(fake.data.get('now')).toBe(1);
        expect(fake.data.has('gone')).toBe(false);
    });

    test('keeps a debounced save whose timer has just sent it', async () => {
        storage.set('sent', 1, 'settings');
        await vi.advanceTimersByTimeAsync(2999);
        let start;
        fake.holds.start = new Promise((resolve) => {
            start = resolve;
        });
        await vi.advanceTimersByTimeAsync(1);

        await closeAfter(start);

        expect(fake.data.get('sent')).toBe(1);
    });

    test('commit throwing leaves the save to commit by itself', async () => {
        const real = fake.db.transaction;
        storage.db.transaction = (...args) => {
            const transaction = real(...args);
            transaction.commit = () => {
                throw new Error('InvalidStateError');
            };
            return transaction;
        };

        expect(await Promise.race([storage.set('k', 1, 'settings', true), vi.advanceTimersByTimeAsync(10)])).not.toBe(
            false
        );
        expect(fake.data.get('k')).toBe(1);
    });

    test('a bulk write that fails after commit still requeues every key', async () => {
        const answers = [storage.set('k0', 0, 'settings'), storage.set('k1', 1, 'settings')];
        fake.holds.refuse = true;
        await storage.flushAll();

        expect(await Promise.all(answers)).toEqual([false, false]);
        expect(storage.pendingWrites.size).toBe(2);
    });
});
