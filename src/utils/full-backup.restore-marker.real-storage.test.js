/**
 * Clearing a restore's marker, over the real storage module.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import storage from '../core/storage.js';
import { createFakeDb } from '../__fixtures__/fake-idb.js';
import { UNFINISHED_RESTORE_KEY as KEY, clearUnfinishedRestore } from './full-backup.js';

const mine = { id: 'mine', at: 1 };
const theirs = { id: 'theirs', at: 2 };
let fake;

beforeEach(() => {
    for (const level of ['warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
    fake = createFakeDb({ [KEY]: mine });
    storage.db = fake.db;
    // As after a restore: the store is latched
    storage.finishRestore(['settings']);
});
afterEach(() => {
    storage._restorePendingKeys.clear();
    storage._restorePendingStores?.clear();
    storage.db = null;
    vi.restoreAllMocks();
});

test('it goes when it is this restore’s, past the latch, and another restore’s stays', async () => {
    await clearUnfinishedRestore('other');
    expect(fake.data.get(KEY)).toEqual(mine);
    await clearUnfinishedRestore('mine');
    expect(fake.data.has(KEY)).toBe(false);
    await clearUnfinishedRestore('mine');
    expect(fake.data.has(KEY)).toBe(false);
});

test('a restore starting in another tab meanwhile keeps the marker it wrote', async () => {
    const open = fake.db.transaction.bind(fake.db);
    let opened = 0;
    vi.spyOn(fake.db, 'transaction').mockImplementation((...args) => {
        // The other tab's write lands after the first transaction, before any second one
        opened += 1;
        if (opened === 2) fake.data.set(KEY, theirs);
        return open(...args);
    });
    await clearUnfinishedRestore('mine');
    if (opened === 1) fake.data.set(KEY, theirs);
    expect(fake.data.get(KEY)).toEqual(theirs);
});

test('one that cannot be read stays', async () => {
    const open = fake.db.transaction.bind(fake.db);
    vi.spyOn(fake.db, 'transaction').mockImplementation((...args) => {
        const transaction = open(...args);
        const store = transaction.objectStore();
        transaction.objectStore = () => ({
            ...store,
            get: () => {
                const request = { onerror: null, error: new DOMException('damaged', 'NotReadableError') };
                queueMicrotask(() => {
                    request.onerror?.({ preventDefault: () => {} });
                    transaction.onabort?.();
                });
                return request;
            },
        });
        return transaction;
    });
    await clearUnfinishedRestore('mine');
    expect(fake.data.get(KEY)).toEqual(mine);
});
