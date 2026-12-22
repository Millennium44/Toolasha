/**
 * A hand-rolled fake IDBDatabase for tests that run the real core/storage.js (copied from
 * core/storage-persisted-record.test.js).
 */

/**
 * A fake IDBDatabase over one object store. Values are copied on the way in and out, as IndexedDB
 * does, so a record's live memory is never what "storage" holds.
 * @param {Record<string, *>} initial - Seed values by key
 * @returns {{db: object, data: Map<string, *>, holds: {start: ?Promise, answer: ?Promise, refuse: boolean}}} The fake, its backing
 *   data, and what it is waiting on: `refuse` aborts every write transaction, leaving the data as it was; `start`
 *   stops a transaction before it reads or writes anything, `answer` lets
 *   it reach the data and stops it reporting (a write that commits but whose report comes too late)
 */
export function createFakeDb(initial) {
    const data = new Map(Object.entries(initial).map(([key, value]) => [key, structuredClone(value)]));
    const holds = { start: null, answer: null, refuse: false };
    const db = {
        objectStoreNames: ['settings'],
        transaction(_stores, mode) {
            const queue = [];
            const txn = { oncomplete: null, onerror: null, onabort: null };
            const store = {
                get(key) {
                    const request = { onsuccess: null, onerror: null, result: undefined };
                    queue.push(() => {
                        request.result = data.has(key) ? structuredClone(data.get(key)) : undefined;
                        request.onsuccess?.();
                    });
                    return request;
                },
                getAllKeys() {
                    const request = { onsuccess: null, onerror: null, result: undefined };
                    queue.push(() => {
                        request.result = [...data.keys()].sort();
                        request.onsuccess?.();
                    });
                    return request;
                },
                put(value, key) {
                    const request = { onsuccess: null, onerror: null };
                    queue.push(() => {
                        data.set(key, structuredClone(value));
                        request.onsuccess?.();
                    });
                    return request;
                },
                delete(key) {
                    const request = { onsuccess: null, onerror: null };
                    queue.push(() => {
                        data.delete(key);
                        request.onsuccess?.();
                    });
                    return request;
                },
            };
            const answer = async () => {
                if (holds.answer) await holds.answer;
                txn.oncomplete?.();
            };
            const run = () => {
                // A request may queue another (a fold's put follows its get), so drain until empty
                const before = new Map(data);
                while (queue.length > 0) queue.shift()();
                if (holds.refuse && mode === 'readwrite') {
                    data.clear();
                    for (const [key, value] of before) data.set(key, value);
                    queueMicrotask(() => txn.onabort?.());
                    return;
                }
                queueMicrotask(answer);
            };
            if (holds.start) holds.start.then(run);
            else queueMicrotask(run);
            return {
                ...txn,
                objectStore: () => store,
                set oncomplete(fn) {
                    txn.oncomplete = fn;
                },
                set onerror(fn) {
                    txn.onerror = fn;
                },
                set onabort(fn) {
                    txn.onabort = fn;
                },
            };
        },
    };
    return { db, data, holds };
}
