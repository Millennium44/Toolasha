/**
 * The storage module remembers which keys it could not read, for the performance export.
 *
 * Drives the real `Storage` class against a hand-rolled fake connection whose reads fail the way Firefox's
 * did live ("the underlying storage containing the requested data could not be read").
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { default: storage } = await import('./storage.js');

const unreadable = () => ({
    name: 'UnknownError',
    message: 'The operation failed because the underlying storage containing the requested data could not be read',
});

/**
 * A connection where every get fails, by request error or by transaction abort.
 * @param {'error'|'abort'} how - How the read fails
 * @returns {object} A fake IDBDatabase
 */
function failingDb(how) {
    return {
        objectStoreNames: ['settings'],
        version: 20,
        transaction() {
            const transaction = { onabort: null, onerror: null, oncomplete: null, error: unreadable() };
            transaction.objectStore = () => ({
                get() {
                    const request = { onsuccess: null, onerror: null, result: undefined, error: unreadable() };
                    queueMicrotask(() => {
                        if (how === 'error') request.onerror?.();
                        else transaction.onabort?.();
                    });
                    return request;
                },
            });
            return transaction;
        },
        close() {},
    };
}

let original;
beforeEach(() => {
    original = { db: storage.db, failures: storage._readFailures };
    storage._readFailures = new Map();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    storage.db = original.db;
    storage._readFailures = original.failures;
    vi.restoreAllMocks();
});

describe('unreadable keys in the diagnostics', () => {
    test('a request error on get names the key, the store and the error', async () => {
        storage.db = failingDb('error');
        await storage.get('toolasha_local_chatHistory_public', 'settings', null);

        const failures = storage.diagnostics().readFailures;
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({ store: 'settings', key: 'toolasha_local_chatHistory_public', count: 1 });
        expect(failures[0].error).toContain('could not be read');
    });

    test('an aborted tryGet counts too, and a repeat raises the count instead of adding a row', async () => {
        storage.db = failingDb('abort');
        await storage.tryGet('toolasha_sync_mergeHeld', 'settings');
        await storage.tryGet('toolasha_sync_mergeHeld', 'settings');

        const failures = storage.diagnostics().readFailures;
        expect(failures).toHaveLength(1);
        expect(failures[0].count).toBe(2);
    });

    test('is bounded: past 50 distinct keys the oldest makes room', async () => {
        storage.db = failingDb('error');
        for (let i = 0; i < 60; i++) await storage.get(`key${i}`, 'settings', null);

        const failures = storage.diagnostics().readFailures;
        expect(failures).toHaveLength(50);
        expect(failures.some((entry) => entry.key === 'key0')).toBe(false);
        expect(failures.some((entry) => entry.key === 'key59')).toBe(true);
    });
});
