/**
 * The longest a debounced write can be put off.
 *
 * Every write of a key restarts its debounce timer. A key written more often than the delay (the order book
 * cache, with a book open and refreshing) was therefore never saved while the writes went on, and every caller
 * awaiting one of them waited with it. The first unsaved write now bounds the wait.
 *
 * Unacceptable: a write lost, an older one landing over a newer, or a caller told "saved" about a value that
 * was not. An extra write is mild.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const { default: storage } = await import('./storage.js');

// Not a divisor of the wait, so a write never falls on the instant the timer is due
const STEP = 1900;

/**
 * A fake connection whose transactions run one at a time in the order they were opened. Each commits after
 * `delay` ms, or aborts when told to fail.
 * @param {Record<string, *>} [seed] - Initial contents
 * @returns {Object} The connection, its contents, and every committed value in order
 */
function createDb(seed = {}) {
    const fake = { disk: new Map(Object.entries(seed)), landed: [], delay: 1, failures: 0, opened: 0 };
    let tail = Promise.resolve();
    fake.db = {
        objectStoreNames: ['settings', 'other'],
        close() {},
        transaction() {
            fake.opened += 1;
            const requests = [];
            const txn = { oncomplete: null, onerror: null, onabort: null, error: null, aborted: false };
            txn.abort = () => (txn.aborted = true);
            const request = (run) => {
                const req = { onsuccess: null, onerror: null, result: undefined };
                requests.push((staged, puts) => {
                    req.result = run(staged, puts);
                    req.onsuccess?.();
                });
                return req;
            };
            txn.objectStore = () => ({
                get: (key) => request((staged) => staged.get(key)),
                put: (value, key) =>
                    request((staged, puts) => {
                        staged.set(key, value);
                        puts.push(value);
                    }),
                delete: (key) => request((staged) => void staged.delete(key)),
            });
            const before = tail;
            tail = (async () => {
                await before;
                const fail = fake.failures > 0;
                if (fail) fake.failures -= 1;
                const staged = new Map(fake.disk);
                const puts = [];
                await null;
                while (requests.length) requests.shift()(staged, puts);
                await new Promise((resolve) => setTimeout(resolve, fake.delay));
                if (fail || txn.aborted) {
                    txn.error = new DOMException('commit failed', 'UnknownError');
                    txn.onabort?.();
                    return;
                }
                fake.disk = staged;
                fake.landed.push(...puts);
                txn.oncomplete?.();
            })();
            return txn;
        },
    };
    return fake;
}

/** Write 1, 2, 3 … to a key every {@link STEP} ms, noting each answer and what was on disk when it came */
function steadyWriter(fake, key = 'books') {
    const answers = [];
    let n = 0;
    return {
        answers,
        async write(count) {
            for (let i = 0; i < count; i++) {
                const mine = ++n;
                (async () => {
                    const saved = await storage.set(key, mine, 'settings');
                    answers.push({ mine, saved, disk: fake.disk.get(key) });
                })();
                await vi.advanceTimersByTimeAsync(STEP);
            }
        },
    };
}

/** An answer of "saved" means that value, or a newer one, is on disk */
const expectHonest = (answers) => {
    for (const { mine, saved, disk } of answers) if (saved) expect(disk).toBeGreaterThanOrEqual(mine);
};

function reset() {
    storage.cleanupPendingWrites();
    storage._inFlightEntries.clear();
    storage._inFlightWrites.clear();
    storage._carriers.clear();
    storage._closingForTeardown = false;
    storage._deafSince = null;
    storage._restoreInProgress = false;
    storage._restorePendingStores?.clear();
    storage._restorePendingKeys?.clear();
    storage.db = null;
}

describe('a key written more often than the debounce delay', () => {
    let fake;

    beforeEach(() => {
        vi.useFakeTimers();
        for (const level of ['error', 'warn', 'log']) vi.spyOn(console, level).mockImplementation(() => {});
        reset();
        fake = createDb();
        storage.db = fake.db;
    });

    afterEach(() => {
        reset();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    test('is saved within the maximum wait, holding the newest value, and every caller is answered', async () => {
        const writer = steadyWriter(fake);
        await writer.write(15);
        expect(fake.landed).toEqual([]);
        await writer.write(2);
        expect(fake.landed).toHaveLength(1);
        expect(writer.answers.length).toBeGreaterThanOrEqual(15);
        expect(writer.answers.every(({ saved }) => saved)).toBe(true);
        expectHonest(writer.answers);

        await writer.write(43);
        // Two minutes of writes: one save per wait, not one per write
        expect(fake.landed.length).toBeGreaterThanOrEqual(3);
        expect(fake.landed.length).toBeLessThanOrEqual(4);
        expect(fake.landed).toEqual([...fake.landed].sort((a, b) => a - b));
        expect(storage.pendingWrites.get('settings:books').resolvers.length).toBeLessThanOrEqual(16);

        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
        expect(fake.disk.get('books')).toBe(60);
        expect(writer.answers).toHaveLength(60);
        expectHonest(writer.answers);
    });

    test('a write that pauses for the debounce delay is still saved once, after the delay', async () => {
        for (let n = 1; n <= 3; n++) {
            storage.set('k', n, 'settings');
            await vi.advanceTimersByTimeAsync(1000);
        }
        await vi.advanceTimersByTimeAsync(1990);
        expect(fake.landed).toEqual([]);
        await vi.advanceTimersByTimeAsync(20);
        expect(fake.landed).toEqual([3]);
    });

    test('the wait of one key does not hurry another', async () => {
        const writer = steadyWriter(fake);
        await writer.write(14);
        storage.set('late', 'x', 'settings');
        await writer.write(1);
        await vi.advanceTimersByTimeAsync(500);
        expect(fake.disk.has('late')).toBe(false);
    });

    test('a refused save answers false, keeps the value, and the next one starts a new wait', async () => {
        const writer = steadyWriter(fake);
        fake.failures = 1;
        await writer.write(17);
        expect(fake.landed).toEqual([]);
        expect(writer.answers.length).toBeGreaterThan(0);
        expect(writer.answers.every(({ saved }) => saved === false)).toBe(true);
        // Not one try per write from here on
        const opened = fake.opened;
        await writer.write(8);
        expect(fake.opened).toBe(opened);
        await writer.write(8);
        expect(fake.landed).toHaveLength(1);
        expectHonest(writer.answers);
    });

    test('a refused save with no write after it is still queued for the next flush', async () => {
        const writer = steadyWriter(fake);
        await writer.write(15);
        fake.failures = 1;
        storage.set('books', 16, 'settings');
        await vi.advanceTimersByTimeAsync(STEP);
        expect(fake.landed).toEqual([]);
        const flush = storage.flushAll();
        await vi.advanceTimersByTimeAsync(10);
        await flush;
        expect(fake.disk.get('books')).toBe(16);
    });

    test('a folding record put off by the wait keeps what another tab stored meanwhile', async () => {
        // The writer queues its whole record each time; the fold adds what only the disk holds
        const fold = (stored, value) => [...new Set([...(stored || []), ...value])].sort((x, y) => x - y);
        const mine = [];
        for (let n = 1; n <= 20; n++) {
            mine.push(n);
            storage.set('lines', [...mine], 'settings', false, { fold });
            if (n === 10) fake.disk.set('lines', [1000]);
            await vi.advanceTimersByTimeAsync(STEP);
        }
        expect(fake.landed).toEqual([[...mine.slice(0, 16), 1000]]);
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
        expect(fake.disk.get('lines')).toEqual([...mine, 1000]);
    });

    test('a delete during the wait stands, and a later write waits afresh', async () => {
        const writer = steadyWriter(fake);
        fake.disk.set('books', 'old');
        await writer.write(14);
        const deleted = storage.delete('books', 'settings');
        await vi.advanceTimersByTimeAsync(5);
        expect(await deleted).toBe(true);
        expect(writer.answers.every(({ saved }) => saved === false)).toBe(true);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.disk.has('books')).toBe(false);
        expect(fake.landed).toEqual([]);

        await writer.write(3);
        expect(fake.landed).toEqual([]);
    });

    test('an update during the wait builds on the waiting value and answers its callers', async () => {
        const writer = steadyWriter(fake);
        await writer.write(14);
        const updated = storage.update('books', (current) => current + 100, 'settings');
        await vi.advanceTimersByTimeAsync(5);
        expect(await updated).toEqual({ written: true, value: 114 });
        expect(writer.answers).toHaveLength(14);
        expectHonest(writer.answers);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.landed).toEqual([114]);
    });

    test('an update asked for while the save it forced travels lands after it', async () => {
        const writer = steadyWriter(fake);
        await writer.write(15);
        fake.delay = 50;
        storage.set('books', 16, 'settings');
        await vi.advanceTimersByTimeAsync(1510);
        expect(storage._inFlightWrites.size).toBe(1);
        const updated = storage.update('books', (current) => current + 100, 'settings');
        await vi.advanceTimersByTimeAsync(200);
        expect((await updated).value).toBe(116);
        expect(fake.landed).toEqual([16, 116]);
    });

    test('a closing page lands the waiting value in its flush, and a write after that is not hurried', async () => {
        const writer = steadyWriter(fake);
        await writer.write(15);
        const closing = storage.closeForTeardown('pagehide');
        const opened = fake.opened;
        storage.set('books', 99, 'settings');
        await vi.advanceTimersByTimeAsync(10);
        await closing;
        expect(fake.landed).toEqual([15]);
        expect(fake.opened).toBe(opened);
        // Still queued for a page that comes back
        expect(storage.pendingWrites.get('settings:books').value).toBe(99);
    });

    test('a restore of the key during the wait keeps the restored value and answers false', async () => {
        const writer = steadyWriter(fake);
        await writer.write(14);
        const began = storage.beginRestore();
        await vi.advanceTimersByTimeAsync(10);
        await began;
        expect(fake.landed).toEqual([14]);
        await writer.write(16);
        fake.disk.set('books', -1);
        storage.finishRestore(new Map([['settings', new Set(['books'])]]));
        storage.endRestore();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fake.disk.get('books')).toBe(-1);
        expect(writer.answers).toHaveLength(30);
        expect(writer.answers.slice(14).every(({ saved }) => saved === false)).toBe(true);
    });

    test('a switch flush lands the waiting value, and nothing writes over what another tab stores after it', async () => {
        const writer = steadyWriter(fake);
        await writer.write(14);
        const flush = storage.flushAll();
        await vi.advanceTimersByTimeAsync(10);
        await flush;
        expect(fake.landed).toEqual([14]);
        expect(writer.answers).toHaveLength(14);
        // The other tab's word
        fake.disk.set('books', 500);
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fake.disk.get('books')).toBe(500);
    });

    describe('another tab upgrading the database takes the connection away', () => {
        const originalIndexedDB = globalThis.indexedDB;
        afterEach(() => {
            globalThis.indexedDB = originalIndexedDB;
            storage._dbNulledReason = null;
            storage._lastReconnectFailureAt = 0;
        });

        /** Every open answers after `after` ms: with a connection to the same database, or refused when `ok()` is not */
        const opensAfter = (after, ok = () => true) => {
            globalThis.indexedDB = {
                open() {
                    const request = {};
                    setTimeout(() => {
                        if (ok()) {
                            request.result = { ...fake.db };
                            request.onsuccess();
                        } else {
                            request.error = new Error('refused');
                            request.onerror();
                        }
                    }, after);
                    return request;
                },
            };
        };

        test('a save falling due without a connection lands on the next one, and nobody is answered early', async () => {
            storage._adoptConnection(fake.db);
            const writer = steadyWriter(fake);
            await writer.write(15);
            opensAfter(1500);
            fake.db.onversionchange();
            expect(storage.db).toBeNull();
            await vi.advanceTimersByTimeAsync(1600);
            // Due by now: at 30 s, with the connection still away
            expect(writer.answers).toEqual([]);
            expect(storage._inFlightWrites.size).toBe(1);

            await writer.write(10);
            await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 10);
            expect(fake.disk.get('books')).toBe(25);
            expect(fake.landed).toEqual([15, 25]);
            expect(writer.answers).toHaveLength(25);
            expect(writer.answers.every(({ saved }) => saved)).toBe(true);
            expectHonest(writer.answers);
        });

        test('with no connection to be had the callers hear false, and the newest value lands once there is', async () => {
            storage._adoptConnection(fake.db);
            let open = false;
            opensAfter(10, () => open);
            const writer = steadyWriter(fake);
            await writer.write(14);
            fake.db.onversionchange();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(writer.answers).toHaveLength(14);
            expect(writer.answers.every(({ saved }) => saved === false)).toBe(true);
            expect(storage.pendingWrites.get('settings:books').value).toBe(14);

            open = true;
            await vi.advanceTimersByTimeAsync(30_000);
            storage._reconnect();
            await vi.advanceTimersByTimeAsync(1000);
            const flush = storage.flushAll();
            await vi.advanceTimersByTimeAsync(10);
            await flush;
            expect(fake.landed).toEqual([14]);
        });

        test.each([
            ['debounced', false],
            ['immediate', true],
        ])('a flush started without a connection does not land over a %s value asked for after it', async (_, now) => {
            storage._adoptConnection(fake.db);
            const writer = steadyWriter(fake);
            // Unbroken writes: the last one, at 28.5 s, is due when the 30 s limit falls
            await writer.write(15);
            storage.set('books', 16, 'settings');
            await vi.advanceTimersByTimeAsync(1100);
            opensAfter(10);
            fake.db.onclose();
            await vi.advanceTimersByTimeAsync(200);
            storage.flushAll();
            await vi.advanceTimersByTimeAsync(30);
            storage.set('books', 99, 'settings', now);
            await vi.advanceTimersByTimeAsync(60_000);
            await storage.flushAll();
            expect(fake.disk.get('books')).toBe(99);
        });

        test('two saves made while the connection is away land in the order they were made', async () => {
            storage._adoptConnection(fake.db);
            // Back 2040 ms after the drop: between the first caller's polls and the second's
            opensAfter(1540);
            fake.db.onclose();
            storage.set('books', 1, 'settings');
            await vi.advanceTimersByTimeAsync(50);
            storage.set('books', 2, 'settings');
            await vi.advanceTimersByTimeAsync(10_000);
            expect(fake.disk.get('books')).toBe(2);
        });
    });

    test('a write asked for while a flush lands an older value is not told that one saved it', async () => {
        fake.delay = 50;
        const answers = [];
        const write = async (n) => answers.push([n, await storage.set('books', n, 'settings'), fake.disk.get('books')]);
        write(1);
        await vi.advanceTimersByTimeAsync(10);
        const flush = storage.flushAll();
        await vi.advanceTimersByTimeAsync(10);
        write(2);
        await vi.advanceTimersByTimeAsync(60);
        await flush;
        expect(answers).toEqual([[1, true, 1]]);
        await vi.advanceTimersByTimeAsync(storage.SAVE_DEBOUNCE_DELAY + 100);
        expect(answers).toEqual([
            [1, true, 1],
            [2, true, 2],
        ]);
    });

    test('any mix of writes, flushes, updates and failures: in order, nothing lost, no false "saved"', async () => {
        let seed = 5;
        const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
        for (let round = 0; round < 60; round++) {
            reset();
            fake = createDb();
            storage.db = fake.db;
            fake.delay = [1, 40, 900][round % 3];
            const pace = [300, 1500, 2900][Math.floor(random() * 3)];
            const answers = [];
            let n = 0;
            const ask = async (mine, asked) => {
                const answer = await asked;
                const saved = answer === true || answer?.written === true;
                answers.push({ mine, saved, disk: fake.disk.get('books') });
            };
            for (let i = 0; i < 50; i++) {
                const roll = random();
                const mine = ++n;
                if (roll < 0.82) ask(mine, storage.set('books', mine, 'settings'));
                else if (roll < 0.88) ask(mine, storage.set('books', mine, 'settings', true));
                else if (roll < 0.93)
                    ask(
                        mine,
                        storage.update('books', () => mine, 'settings')
                    );
                else storage.flushAll({ countFailures: false });
                if (random() < 0.04) fake.failures = 1;
                await vi.advanceTimersByTimeAsync(random() * pace);
            }
            fake.failures = 0;
            const last = ++n;
            ask(last, storage.set('books', last, 'settings'));
            await vi.advanceTimersByTimeAsync(20_000);
            expect(fake.disk.get('books'), `round ${round}`).toBe(last);
            expect(fake.landed, `round ${round}`).toEqual([...fake.landed].sort((a, b) => a - b));
            expectHonest(answers);
            expect(storage.pendingWrites.size).toBe(0);
        }
    });
});
