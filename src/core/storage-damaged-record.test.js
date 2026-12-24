/**
 * A record the browser can no longer read.
 *
 * Firefox keeps large values in files of their own; when one is lost, the record's every read fails with
 * `NotReadableError`, every read batched with it aborts, and a whole-store read fails. Live (2026-11-30) that was
 * `toolasha_local_chatHistory_public`, and every sync push failed for over an hour.
 *
 * Drives the real `Storage` class against a hand-rolled fake connection that fails the way Firefox did. It proves
 * the module's behavior, not the browser's.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { default: storage, approximateBytes } = await import('./storage.js');

const notReadable = () => ({
    name: 'NotReadableError',
    message: 'The operation failed because the underlying storage containing the requested data could not be read.',
});
const aborted = () => ({
    name: 'AbortError',
    message: 'A request was aborted, for example through a call to IDBTransaction.abort.',
});

/**
 * A fake connection over one in-memory store.
 *
 * A read of a `damaged` key errors with `NotReadableError` and aborts its transaction, failing every other request
 * in it with `AbortError`, as Firefox does. A key in `flaky` aborts its transaction with `AbortError` alone: a read
 * that failed for a reason that says nothing about the record.
 * @param {Object} data - key → value
 * @param {Object} [options] - Which keys fail
 * @param {Array<string>} [options.damaged] - Keys whose values are gone from disk
 * @param {Array<string>} [options.flaky] - Keys whose reads abort without saying why
 * @param {Array<string>} [options.failPuts] - Keys whose writes abort their transaction
 * @returns {{db: object, data: Map, damaged: Set}} The fake
 */
function fakeDb(data, { damaged = [], flaky = [], failPuts = [] } = {}) {
    const rows = new Map(Object.entries(data));
    const broken = new Set(damaged);
    const shaky = new Set(flaky);
    const db = {
        objectStoreNames: ['settings'],
        version: 20,
        close() {},
        transaction(_stores, mode = 'readonly') {
            const tx = { onabort: null, onerror: null, oncomplete: null, error: null, mode };
            const queue = [];
            let finished = false;
            // As IndexedDB does: an aborted readwrite transaction leaves nothing of what it wrote
            const snapshot = mode === 'readwrite' ? { rows: new Map(rows), broken: new Set(broken) } : null;
            const abort = (error) => {
                tx.error = error;
                finished = true;
                if (snapshot) {
                    rows.clear();
                    for (const [k, v] of snapshot.rows) rows.set(k, v);
                    broken.clear();
                    for (const k of snapshot.broken) broken.add(k);
                }
                for (const pending of queue.splice(0)) {
                    pending.request.error = aborted();
                    pending.request.onerror?.();
                }
                queueMicrotask(() => tx.onabort?.());
            };
            const run = () => {
                while (queue.length > 0 && !finished) {
                    const { request, action } = queue.shift();
                    action(request);
                }
                if (!finished) {
                    finished = true;
                    setTimeout(() => tx.oncomplete?.(), 0);
                }
            };
            const schedule = (action) => {
                const request = { onsuccess: null, onerror: null, result: undefined, error: null };
                if (queue.length === 0) queueMicrotask(run);
                queue.push({ request, action });
                return request;
            };
            const failRead = (request, key) => {
                if (broken.has(key)) {
                    request.error = notReadable();
                    // A handled error (preventDefault) keeps the transaction open, as IndexedDB's does
                    let handled = false;
                    request.onerror?.({ target: request, preventDefault: () => (handled = true) });
                    if (!handled) abort(notReadable());
                    return true;
                }
                if (shaky.has(key)) {
                    abort(aborted());
                    return true;
                }
                return false;
            };
            tx.objectStore = () => ({
                get: (key) =>
                    schedule((request) => {
                        if (failRead(request, key)) return;
                        request.result = rows.get(key);
                        request.onsuccess?.({ target: request });
                    }),
                getAllKeys: () =>
                    schedule((request) => {
                        request.result = [...rows.keys()].sort();
                        request.onsuccess?.({ target: request });
                    }),
                openCursor: () => {
                    const keys = [...rows.keys()].sort();
                    let index = 0;
                    const step = (request) => {
                        if (index >= keys.length) {
                            request.result = null;
                            request.onsuccess?.({ target: request });
                            return;
                        }
                        const key = keys[index];
                        if (failRead(request, key)) return;
                        request.result = {
                            key,
                            value: rows.get(key),
                            continue: () => {
                                index += 1;
                                queue.push({ request, action: step });
                                queueMicrotask(run);
                            },
                        };
                        request.onsuccess?.({ target: request });
                    };
                    return schedule(step);
                },
                put: (value, key) =>
                    schedule((request) => {
                        if (failPuts.includes(key)) {
                            abort(aborted());
                            return;
                        }
                        rows.set(key, value);
                        broken.delete(key);
                        request.onsuccess?.({ target: request });
                    }),
                delete: (key) =>
                    schedule((request) => {
                        rows.delete(key);
                        broken.delete(key);
                        request.onsuccess?.({ target: request });
                    }),
            });
            return tx;
        },
    };
    return { db, data: rows, damaged: broken };
}

/** 120 ordinary keys and the two chat records from the live report */
function liveLikeData() {
    const data = {};
    for (let i = 0; i < 120; i += 1) data[`key_${String(i).padStart(3, '0')}`] = { n: i };
    data.toolasha_local_chatHistory_public = { tabs: { a: ['x'] } };
    data.toolasha_local_chatHistory_guild_1865 = { tabs: { g: ['y'] } };
    return data;
}

let original;
beforeEach(() => {
    original = { db: storage.db, damaged: storage._damagedRecords, large: storage._largeWrites };
    storage._damagedRecords = new Map();
    storage._largeWrites = new Map();
    storage._damagedListeners.clear();
    storage._sizeCheckedAt?.clear();
    storage._largeWritesNoted?.clear();
    storage._scansInFlight?.clear();
    storage._damageScanStartedAt.clear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    storage.db = original.db;
    storage._damagedRecords = original.damaged;
    storage._largeWrites = original.large;
    storage._damagedListeners.clear();
    vi.restoreAllMocks();
});

describe('a damaged record is found by its own read', () => {
    test('the whole-store read fails, and the key-by-key read leaves out only the damaged record', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] });
        storage.db = fake.db;

        expect((await storage.getAllChecked('settings')).ok).toBe(false);

        const scan = await storage.readStoreKeyByKey('settings');
        expect(scan.ok).toBe(true);
        expect(scan.damaged).toEqual(['toolasha_local_chatHistory_public']);
        expect(Object.keys(scan.rows)).toHaveLength(121);
        expect(scan.rows.toolasha_local_chatHistory_guild_1865).toEqual({ tabs: { g: ['y'] } });
        expect(scan.rows.key_000).toEqual({ n: 0 });
        expect(Object.hasOwn(scan.rows, 'toolasha_local_chatHistory_public')).toBe(false);
    });

    test('getMany answers the healthy keys beside a damaged one with what is saved', async () => {
        const { db } = fakeDb({ before: 1, broken: 'gone', after: { kept: true }, last: 3 }, { damaged: ['broken'] });
        storage.db = db;

        const read = await storage.getMany(['before', 'broken', 'after', 'absent', 'last'], 'settings');

        expect([...read]).toEqual([
            ['before', 1],
            ['broken', null],
            ['after', { kept: true }],
            ['absent', null],
            ['last', 3],
        ]);
    });

    test('getMany re-reads the keys a passing abort left unanswered', async () => {
        const first = fakeDb({ a: 1, b: 2 }, { flaky: ['a'] }).db;
        const second = fakeDb({ a: 1, b: 2 }).db;
        let opened = 0;
        storage.db = { ...first, transaction: (...args) => (opened++ === 0 ? first : second).transaction(...args) };

        expect([...(await storage.getMany(['a', 'b'], 'settings'))]).toEqual([
            ['a', 1],
            ['b', 2],
        ]);
    });

    test('a key that only aborted alongside the damaged one is not flagged', async () => {
        storage.db = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] }).db;

        // Batched together, as the live reads were: both fail, only one is damaged
        const batch = await storage.tryGetMany(
            ['toolasha_local_chatHistory_guild_1865', 'toolasha_local_chatHistory_public'],
            'settings'
        );
        expect(batch).toBeNull();
        expect(storage.damagedRecords()).toEqual([]);

        await storage.readStoreKeyByKey('settings');
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['toolasha_local_chatHistory_public']);
    });

    test('a lone read of the damaged record flags it and tells listeners once', async () => {
        storage.db = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] }).db;
        const heard = [];
        storage.onDamagedRecord((entry) => heard.push(entry));

        expect(await storage.tryGet('toolasha_local_chatHistory_public', 'settings')).toBeNull();
        expect(await storage.get('toolasha_local_chatHistory_public', 'settings', 'fallback')).toBe('fallback');
        await storage.readStoreKeyByKey('settings');

        expect(heard).toHaveLength(1);
        expect(heard[0]).toMatchObject({ store: 'settings', key: 'toolasha_local_chatHistory_public' });
        expect(heard[0].error).toMatch(/NotReadableError/);
        expect(storage.diagnostics().damagedRecords).toHaveLength(1);
    });

    test('with no sync running, a batched read and a whole-store read still name the damaged record', async () => {
        storage.db = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] }).db;

        // The chat history's own batched read: confirmed by a lone re-read once the batch has settled
        await storage.tryGetMany(
            ['toolasha_local_chatHistory_guild_1865', 'toolasha_local_chatHistory_public'],
            'settings'
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['toolasha_local_chatHistory_public']);

        // A whole-store read cannot say which record: a background key-by-key read names it
        storage._damagedRecords.clear();
        storage._damageScanStartedAt.clear();
        expect(await storage.getAll('settings')).toBeDefined();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['toolasha_local_chatHistory_public']);
    });

    test('a read that fails for any other reason makes the key-by-key read fail, never skip it', async () => {
        storage.db = fakeDb(liveLikeData(), {
            damaged: ['toolasha_local_chatHistory_public'],
            flaky: ['key_050'],
        }).db;

        const scan = await storage.readStoreKeyByKey('settings');

        expect(scan.ok).toBe(false);
        expect(scan.error).toMatch(/key_050/);
        expect(storage.damagedRecords().map((entry) => entry.key)).not.toContain('key_050');
    });

    test('a store whose keys cannot be listed is not read as empty', async () => {
        storage.db = fakeDb(liveLikeData()).db;
        vi.spyOn(storage, 'tryGetAllKeys').mockResolvedValue(null);

        expect(await storage.readStoreKeyByKey('settings')).toMatchObject({ ok: false });
    });

    test('deleting the damaged record clears it, and the store reads whole again', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] });
        storage.db = fake.db;
        await storage.readStoreKeyByKey('settings');
        expect(storage.damagedRecords()).toHaveLength(1);

        expect(await storage.delete('toolasha_local_chatHistory_public', 'settings')).toBe(true);

        expect(storage.damagedRecords()).toEqual([]);
        expect(fake.data.has('toolasha_local_chatHistory_guild_1865')).toBe(true);
        expect(fake.data.size).toBe(121);
        expect((await storage.getAllChecked('settings')).ok).toBe(true);
    });
});

describe('large writes are noted once per key', () => {
    test('a value over 1 MB is logged with its size once a session, a small one never', async () => {
        storage.db = fakeDb({}).db;
        const big = 'x'.repeat(1.5 * 1024 * 1024);

        await storage.set('toolasha_local_chatHistory_public', { tabs: { a: [big] } }, 'settings', true);
        await storage.set('toolasha_local_chatHistory_public', { tabs: { a: [big, big] } }, 'settings', true);
        await storage.set('small', { a: 1 }, 'settings', true);

        const notes = console.warn.mock.calls.filter((call) => /Large value written/.test(String(call[0])));
        expect(notes).toHaveLength(1);
        expect(notes[0][0]).toMatch(/toolasha_local_chatHistory_public in settings, about 1\.5 MB/);
        expect(storage.largeWrites()).toEqual([
            expect.objectContaining({ key: 'toolasha_local_chatHistory_public', store: 'settings', complete: true }),
        ]);
    });

    test('the size walk stops at its budget rather than walking a huge value', () => {
        const many = Array.from({ length: 50_000 }, (_, i) => i);
        expect(approximateBytes(many, Infinity, 1000)).toMatchObject({ complete: false });
        expect(approximateBytes({ a: 'abc' }, Infinity, 1000)).toEqual({ bytes: 4, complete: true, estimated: false });
    });
});

describe('clearing and rewriting a damaged record (pre-PR review)', () => {
    test('deleteIfDamaged deletes a record that is still damaged, and nothing else', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] });
        storage.db = fake.db;

        expect(await storage.deleteIfDamaged('toolasha_local_chatHistory_public', 'settings')).toEqual({
            deleted: true,
        });

        expect(fake.data.has('toolasha_local_chatHistory_public')).toBe(false);
        expect(fake.data.size).toBe(121);
    });

    test('putIfDamaged writes over a damaged record, leaves others alone and forgets the flag', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg', 'other'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        await storage.tryGet('other', 'settings');
        expect(storage.damagedRecords()).toHaveLength(2);

        expect(await storage.putIfDamaged('reg', 'settings', { keys: ['a'] })).toEqual({ written: true });

        expect(fake.data.get('reg')).toEqual({ keys: ['a'] });
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['other']);
        expect(fake.damaged.has('other')).toBe(true);
    });

    test('putIfDamaged writes the record and its companions in one transaction', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');

        expect(await storage.putIfDamaged('reg', 'settings', { v: 1 }, { reg_stamps: { a: 1 } })).toEqual({
            written: true,
        });

        expect(fake.data.get('reg')).toEqual({ v: 1 });
        expect(fake.data.get('reg_stamps')).toEqual({ a: 1 });
        expect(storage.damagedRecords()).toEqual([]);
    });

    test('an expected companion another tab changed since the read stops the whole write', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        fake.data.set('reg_graves', { a: 1, b: 2, c: 3 });

        const outcome = await storage.putIfDamaged(
            'reg',
            'settings',
            { v: 1 },
            { reg_graves: { b: 2 } },
            { expect: { reg_graves: { a: 1, b: 2 } } }
        );

        expect(outcome).toEqual({ written: false, reason: 'companion-changed' });
        expect(fake.data.get('reg_graves')).toEqual({ a: 1, b: 2, c: 3 });
        expect(fake.data.get('reg')).not.toEqual({ v: 1 });
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['reg']);
    });

    test('an expected companion still holding what was read is written with the record', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        fake.data.set('reg_graves', { a: 1, b: 2 });

        const outcome = await storage.putIfDamaged(
            'reg',
            'settings',
            { v: 1 },
            { reg_graves: { b: 2 } },
            { expect: { reg_graves: { a: 1, b: 2 } } }
        );

        expect(outcome).toEqual({ written: true });
        expect(fake.data.get('reg')).toEqual({ v: 1 });
        expect(fake.data.get('reg_graves')).toEqual({ b: 2 });
    });

    test('a companion that fails leaves the record unwritten and still damaged', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'], failPuts: ['reg_stamps'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const outcome = await storage.putIfDamaged('reg', 'settings', { v: 1 }, { reg_stamps: { a: 1 } });

        expect(outcome.written).toBe(false);
        expect(fake.data.get('reg')).not.toEqual({ v: 1 });
        expect(fake.data.has('reg_stamps')).toBe(false);
        expect(fake.damaged.has('reg')).toBe(true);
        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['reg']);
    });

    test('putIfDamaged writes no companion over a record that is readable again', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        fake.damaged.delete('reg');
        fake.data.set('reg', { fresh: 1 });

        const outcome = await storage.putIfDamaged('reg', 'settings', { v: 1 }, { reg_stamps: { a: 1 } });

        expect(outcome).toEqual({ written: false, reason: 'readable' });
        expect(fake.data.has('reg_stamps')).toBe(false);
    });

    test('putIfDamaged refuses a record that is readable again and leaves its value', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        fake.damaged.delete('reg');
        fake.data.set('reg', { keys: ['good'] });

        expect(await storage.putIfDamaged('reg', 'settings', { keys: [] })).toEqual({
            written: false,
            reason: 'readable',
        });

        expect(fake.data.get('reg')).toEqual({ keys: ['good'] });
        expect(storage.damagedRecords()).toEqual([]);
    });

    test('putIfDamaged refuses a missing key and does not create it', async () => {
        const fake = fakeDb(liveLikeData());
        storage.db = fake.db;

        expect(await storage.putIfDamaged('nope', 'settings', { a: 1 })).toEqual({
            written: false,
            reason: 'missing',
        });

        expect(fake.data.has('nope')).toBe(false);
    });

    test('putIfDamaged refuses while a write for the key is queued in this tab', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        storage.pendingWrites.set('settings:reg', { value: { keys: ['q'] }, storeName: 'settings', resolvers: [] });
        try {
            expect(await storage.putIfDamaged('reg', 'settings', { keys: [] })).toEqual({
                written: false,
                reason: 'queued-write',
            });
            expect(fake.damaged.has('reg')).toBe(true);
        } finally {
            storage.pendingWrites.delete('settings:reg');
        }
    });

    test('a repaired record latched as a pull latches it refuses this page’s own saves until reload', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        expect(await storage.putIfDamaged('reg', 'settings', { keys: ['gist'] })).toEqual({ written: true });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        storage.finishRestore(new Map([['settings', new Set(['reg'])]]));
        try {
            expect(await storage.set('reg', { keys: ['stale page copy'] }, 'settings', true)).toBe(false);
            expect(fake.data.get('reg')).toEqual({ keys: ['gist'] });
            // Another record of the store is still saved
            expect(await storage.set('other_key', { a: 1 }, 'settings', true)).toBe(true);
        } finally {
            storage._restorePendingKeys.clear();
            storage._restorePendingStores.clear();
        }
    });

    test('a key read fine earlier this session is told apart from one that was never readable', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['never_readable_key'] });
        storage.db = fake.db;
        const goodKey = Object.keys(liveLikeData())[0];
        await storage.tryGet(goodKey, 'settings');
        await storage.tryGet('never_readable_key', 'settings');

        expect(storage.wasReadableThisSession(goodKey, 'settings')).toBe(true);
        expect(storage.wasReadableThisSession('never_readable_key', 'settings')).toBe(false);
        // Damaged after a good read: still told apart from one never readable
        fake.damaged.add(goodKey);
        await storage.tryGet(goodKey, 'settings');
        expect(storage.damagedRecords().map((entry) => entry.key)).toContain(goodKey);
        expect(storage.wasReadableThisSession(goodKey, 'settings')).toBe(true);
    });

    test('a missing key stays out of the damaged list after a refused repair', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['reg'] });
        storage.db = fake.db;
        await storage.tryGet('reg', 'settings');
        fake.damaged.delete('reg');
        fake.data.delete('reg');

        expect(await storage.putIfDamaged('reg', 'settings', { a: 1 })).toEqual({ written: false, reason: 'missing' });

        expect(storage.damagedRecords()).toEqual([]);
        expect(fake.data.has('reg')).toBe(false);
    });

    test("two tabs list it, one clears and the chat rewrites it: the other tab's clear deletes nothing", async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] });
        storage.db = fake.db;
        await storage.tryGet('toolasha_local_chatHistory_public', 'settings');
        expect(storage.damagedRecords()).toHaveLength(1);
        // Tab A cleared it and the chat wrote a fresh record; this tab's list still names it
        fake.damaged.delete('toolasha_local_chatHistory_public');
        fake.data.set('toolasha_local_chatHistory_public', { tabs: { fresh: ['new line'] } });

        const outcome = await storage.deleteIfDamaged('toolasha_local_chatHistory_public', 'settings');

        expect(outcome).toEqual({ deleted: false, reason: 'readable' });
        expect(fake.data.get('toolasha_local_chatHistory_public')).toEqual({ tabs: { fresh: ['new line'] } });
        expect(storage.damagedRecords()).toEqual([]);
    });

    test('an update that reads and writes the record in a committed transaction clears the flag', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] });
        storage.db = fake.db;
        await storage.tryGet('toolasha_local_chatHistory_public', 'settings');
        fake.damaged.delete('toolasha_local_chatHistory_public');

        await storage.update('toolasha_local_chatHistory_public', () => ({ tabs: {} }), 'settings');

        expect(storage.damagedRecords()).toEqual([]);
    });

    test('a bulk write whose transaction aborts leaves the damaged record listed', async () => {
        const fake = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'], failPuts: ['key_001'] });
        storage.db = fake.db;
        await storage.tryGet('toolasha_local_chatHistory_public', 'settings');

        await storage.putAll('settings', { toolasha_local_chatHistory_public: { tabs: {} }, key_001: { n: 1 } });

        expect(storage.damagedRecords().map((entry) => entry.key)).toEqual(['toolasha_local_chatHistory_public']);
    });

    test('one failed whole-store read and a sync asking for the key-by-key read start one read', async () => {
        storage.db = fakeDb(liveLikeData(), { damaged: ['toolasha_local_chatHistory_public'] }).db;
        storage._damageScanStartedAt.clear();
        const listings = vi.spyOn(storage, 'tryGetAllKeys');

        expect((await storage.getAllChecked('settings')).ok).toBe(false);
        const scan = await storage.readStoreKeyByKey('settings');
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(scan.ok).toBe(true);
        expect(listings).toHaveBeenCalledTimes(1);
    });
});

describe('the size check is bounded per write (pre-PR review)', () => {
    test('a record of many small values is still noted, its size estimated and said so', async () => {
        storage.db = fakeDb({}).db;
        const many = Array.from({ length: 300_000 }, (_, i) => i);

        await storage.set('bigHistory', many, 'settings', true);

        const note = console.warn.mock.calls.find((call) => /Large value written: bigHistory/.test(String(call[0])));
        expect(note?.[0]).toMatch(/about 2\.3 MB \(estimated from its first 20,000 parts\)/);
        expect(storage.largeWrites()[0]).toMatchObject({ key: 'bigHistory', estimated: true });
    });

    test('a key measured small is not measured again for a minute, then is', async () => {
        storage.db = fakeDb({}).db;
        const now = vi.spyOn(Date, 'now');
        now.mockReturnValue(1_000_000);
        await storage.set('grows', { a: 'x' }, 'settings', true);
        await storage.set('grows', { a: 'x'.repeat(2 * 1024 * 1024) }, 'settings', true);
        expect(storage.largeWrites()).toEqual([]);

        now.mockReturnValue(1_000_000 + 61_000);
        await storage.set('grows', { a: 'x'.repeat(2 * 1024 * 1024) }, 'settings', true);
        expect(storage.largeWrites().map((entry) => entry.key)).toEqual(['grows']);
    });
});
