/**
 * The flush give-up budget (`MAX_FLUSH_ATTEMPTS`) is for a value the store refuses. A flush that found no
 * connection tried nothing, and must not spend it: every tab hide, unload and character switch flushes.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { default: storage } = await import('./storage.js');

/**
 * A fake IDBDatabase whose readwrite transactions commit every put.
 * @returns {{db: object, disk: Map<string, *>}}
 */
function createDb() {
    const disk = new Map();
    const db = {
        objectStoreNames: ['settings'],
        transaction() {
            const txn = { oncomplete: null, onerror: null, onabort: null, error: null };
            const requests = [];
            txn.objectStore = () => ({
                put: (value, key) => {
                    const req = { onsuccess: null, onerror: null };
                    requests.push(() => {
                        disk.set(key, value);
                        req.onsuccess?.();
                    });
                    return req;
                },
            });
            queueMicrotask(() => {
                for (const run of requests) run();
                queueMicrotask(() => txn.oncomplete?.());
            });
            return txn;
        },
    };
    return { db, disk };
}

describe('Storage.flushAll with no connection', () => {
    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.cleanupPendingWrites();
        storage._closingForTeardown = false;
    });

    afterEach(() => {
        storage.cleanupPendingWrites();
        storage.db = null;
        storage._dbNulledReason = null;
        storage._lastReconnectFailureAt = 0;
        vi.restoreAllMocks();
    });

    test('flushes during an outage keep the queued value and its budget; it lands once the connection is back', async () => {
        const { db, disk } = createDb();
        storage.db = db;
        storage.set('setting', 'changed', 'settings');

        // The connection drops and a reconnect has just failed, so no flush waits for one
        storage.db = null;
        storage._dbNulledReason = 'closed';
        storage._lastReconnectFailureAt = Date.now();
        for (let i = 0; i < 4; i += 1) await storage.flushAll();

        expect(storage.pendingWrites.get('settings:setting')?.value).toBe('changed');
        expect(storage._flushFailures.has('settings:setting')).toBe(false);

        storage.db = db;
        await storage.flushAll();
        expect(disk.get('setting')).toBe('changed');
        expect(storage.pendingWrites.size).toBe(0);
    });
});
