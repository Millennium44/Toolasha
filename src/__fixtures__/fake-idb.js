/**
 * A hand-rolled fake IDBDatabase for tests that run the real core/storage.js (copied from
 * core/storage-persisted-record.test.js).
 */

/**
 * A fake IDBDatabase over one object store. Values are copied on the way in and out, as IndexedDB
 * does, so a record's live memory is never what "storage" holds.
 * @param {Record<string, *>} initial - Seed values by key
 * @param {{data?: Map<string, *>, holds?: Object}} [shared] - Another connection's data to open, and holds to share
 * @returns {{db: object, data: Map<string, *>, holds: {start: ?Promise, answer: ?Promise, refuse: boolean,
 *   refuseReads: boolean}}} The fake, its backing data, and what it is waiting on: `refuse` aborts every write
 *   transaction, leaving the data as it was; `refuseReads` aborts every read-only one unanswered; `start`
 *   stops a transaction before it reads or writes anything, `answer` lets
 *   it reach the data and stops it reporting (a write that commits but whose report comes too late); `closed`
 *   throws away every write transaction not yet run that `commit()` was never called on. A request issued after
 *   `commit()` throws
 */
export function createFakeDb(initial, shared = {}) {
    const data = shared.data || new Map(Object.entries(initial).map(([key, value]) => [key, structuredClone(value)]));
    const holds = shared.holds || { start: null, answer: null, refuse: false, refuseReads: false };
    const db = {
        objectStoreNames: ['settings'],
        transaction(_stores, mode) {
            const queue = [];
            const txn = { oncomplete: null, onerror: null, onabort: null };
            let committed = false;
            // A committed transaction takes no more requests, as in IndexedDB
            const open = () => {
                if (!committed) return;
                const error = new Error('The transaction has been committed');
                error.name = 'TransactionInactiveError';
                throw error;
            };
            const store = {
                get(key) {
                    open();
                    const request = { onsuccess: null, onerror: null, result: undefined };
                    queue.push(() => {
                        request.result = data.has(key) ? structuredClone(data.get(key)) : undefined;
                        request.onsuccess?.();
                    });
                    return request;
                },
                getAllKeys() {
                    open();
                    const request = { onsuccess: null, onerror: null, result: undefined };
                    queue.push(() => {
                        request.result = [...data.keys()].sort();
                        request.onsuccess?.();
                    });
                    return request;
                },
                openCursor() {
                    open();
                    const request = { onsuccess: null, onerror: null, result: undefined };
                    let rows = null;
                    let at = 0;
                    const step = () => {
                        rows ??= [...data.entries()].sort(([one], [two]) => (one < two ? -1 : 1));
                        const row = rows[at];
                        at += 1;
                        request.result = row
                            ? {
                                  key: row[0],
                                  value: structuredClone(row[1]),
                                  continue: () => {
                                      open();
                                      queue.push(step);
                                  },
                              }
                            : null;
                        request.onsuccess?.({ target: request });
                    };
                    queue.push(step);
                    return request;
                },
                put(value, key) {
                    open();
                    const request = { onsuccess: null, onerror: null };
                    queue.push(() => {
                        data.set(key, structuredClone(value));
                        request.onsuccess?.();
                    });
                    return request;
                },
                delete(key) {
                    open();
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
                // A closing page throws away what was never told to commit
                if (holds.closed && mode === 'readwrite' && !committed) return;
                if (holds.refuseReads && mode !== 'readwrite') {
                    queueMicrotask(() => txn.onabort?.());
                    return;
                }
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
                commit() {
                    committed = true;
                },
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

/**
 * One browser's database: several object stores, each serialized on its own, that any number of tabs open.
 * @param {string[]} names - Object store names
 * @returns {{stores: Map<string, Map<string, *>>, connect: function(): {db: object, holds: Object}}} The data by
 *   store, and `connect`, one tab's connection with its own holds (see {@link createFakeDb})
 */
export function createFakeBrowser(names) {
    const stores = new Map(names.map((name) => [name, new Map()]));
    const connect = () => {
        const holds = { start: null, answer: null, refuse: false, refuseReads: false };
        const parts = new Map(names.map((name) => [name, createFakeDb({}, { data: stores.get(name), holds }).db]));
        const db = {
            objectStoreNames: Object.assign([...names], { contains: (name) => names.includes(name) }),
            close() {},
            transaction: (wanted, mode) =>
                parts.get(Array.isArray(wanted) ? wanted[0] : wanted).transaction(wanted, mode),
        };
        return { db, holds };
    };
    return { stores, connect };
}
