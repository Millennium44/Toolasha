/**
 * The marker a backup restore keeps while it writes, so one cut short by closing the page is known at the next start.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const fake = vi.hoisted(() => ({ db: new Map(), calls: [], beforePut: null, refuseMarker: false }));

vi.mock('../core/storage.js', () => ({
    default: {
        listStores: async () => [...fake.db.keys()],
        getAll: async (store) => Object.fromEntries(fake.db.get(store)),
        getAllChecked: async (store) => ({ ok: true, rows: Object.fromEntries(fake.db.get(store)) }),
        tryGet: async (key, store) => ({ found: fake.db.get(store).has(key), value: fake.db.get(store).get(key) }),
        flushAll: async () => {},
        beginRestore: async () => fake.calls.push('begin'),
        finishRestore: () => fake.calls.push('finish'),
        endRestore: async () => fake.calls.push('end'),
        FOLD_DELETE: 'fold-delete',
        putAll: async (store, entries, options) => {
            // `finishRestore` has latched the store by now: only a write that says so gets through
            if (!options?.bypassRestoreLatch) return 0;
            if (options.folds?.[KEY]) {
                const next = options.folds[KEY](fake.db.get(store).get(KEY), entries[KEY]);
                if (next === 'fold-delete') {
                    fake.calls.push(`delete ${KEY}`);
                    fake.db.get(store).delete(KEY);
                } else fake.db.get(store).set(KEY, next);
                return 1;
            }
            if (fake.refuseMarker && KEY in entries) return 0;
            await fake.beforePut?.(store, entries);
            fake.calls.push(KEY in entries ? 'mark' : `put ${store}`);
            for (const [key, value] of Object.entries(entries)) fake.db.get(store).set(key, value);
            return Object.keys(entries).length;
        },
    },
}));

const KEY = 'toolasha_local_unfinishedRestore';
const { UNFINISHED_RESTORE_KEY, clearUnfinishedRestore, exportEverythingJSON, importEverything, unfinishedRestore } =
    await import('./full-backup.js');

const payload = () => ({
    formatVersion: 1,
    exportedAt: '2026-12-01T10:00:00.000Z',
    stores: { settings: { a: 'new' }, xpHistory: { x: 'new' }, dungeonRuns: { r: 'new' } },
});
const marker = () => fake.db.get('settings').get(KEY);
const restore = (options = { markUnfinished: true }) => importEverything(payload(), options);

/** The Web Locks the page has: one holder a name, `ifAvailable` answered at once with null when it is held */
function fakeLocks() {
    const tails = new Map();
    const held = new Set();
    return {
        request: async (name, { ifAvailable, signal }, run) => {
            if (ifAvailable && held.has(name)) return run(null);
            const before = tails.get(name);
            const mine = (async () => {
                await Promise.race([
                    before,
                    new Promise((_, reject) =>
                        signal?.addEventListener('abort', () => reject(new DOMException('gave up', 'AbortError')))
                    ),
                ]);
                held.add(name);
                try {
                    return await run({ name });
                } finally {
                    held.delete(name);
                }
            })();
            tails.set(
                name,
                mine.catch(() => {})
            );
            return mine;
        },
    };
}

beforeEach(() => {
    fake.db = new Map([
        ['settings', new Map([['a', 'old']])],
        ['xpHistory', new Map([['x', 'old']])],
        ['dungeonRuns', new Map([['r', 'old']])],
    ]);
    Object.assign(fake, { calls: [], beforePut: null, refuseMarker: false });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe.each([
    ['with the page locks', true],
    ['in a browser without them', false],
])('a restore, %s', (_name, withLocks) => {
    beforeEach(() => vi.stubGlobal('navigator', withLocks ? { locks: fakeLocks() } : {}));

    test('is marked before its first store and cleared last, once the caller is done with it', async () => {
        expect(KEY).toBe(UNFINISHED_RESTORE_KEY);
        const beforeDone = async (result) => fake.calls.push(result.complete ? 'told' : 'told it failed');
        expect((await restore({ markUnfinished: true, beforeDone })).complete).toBe(true);
        expect(fake.calls).toEqual([
            'begin',
            'mark',
            // Each store latched as it lands
            'put settings',
            'finish',
            'put xpHistory',
            'finish',
            'put dungeonRuns',
            'finish',
            'end',
            'told',
            `delete ${KEY}`,
        ]);
        expect((await unfinishedRestore()).marker).toBeNull();
    });

    test('whose page closes part way leaves the marker, and running it again takes it away', async () => {
        // The page is gone: the write never answers and nothing after it runs
        let atSecond;
        const reached = new Promise((resolve) => (atSecond = resolve));
        fake.beforePut = (store) => {
            if (store !== 'xpHistory') return undefined;
            atSecond();
            return new Promise(() => {});
        };
        void restore();
        await reached;

        // The next page
        fake.beforePut = null;
        vi.stubGlobal('navigator', withLocks ? { locks: fakeLocks() } : {});
        const found = await unfinishedRestore();
        expect(found.busy).toBe(false);
        expect(found.marker).toMatchObject({ exportedAt: '2026-12-01T10:00:00.000Z', at: expect.any(Number) });
        expect(fake.db.get('settings').get('a')).toBe('new');
        expect(fake.db.get('xpHistory').get('x')).toBe('old');

        await restore();
        expect((await unfinishedRestore()).marker).toBeNull();
    });

    test('that throws keeps the marker only if it had begun to write', async () => {
        fake.beforePut = (store, entries) => {
            if (store === 'xpHistory') throw new Error('gone');
            return entries;
        };
        await expect(restore()).rejects.toThrow('gone');
        expect(marker()).toBeTruthy();
    });

    test('whose store would not write still reached its end: the player is told there and then', async () => {
        const putAll = (await import('../core/storage.js')).default;
        const real = putAll.putAll;
        putAll.putAll = async (store, ...rest) => (store === 'xpHistory' ? 0 : real(store, ...rest));
        try {
            expect((await restore()).complete).toBe(false);
        } finally {
            putAll.putAll = real;
        }
        expect(marker()).toBeUndefined();
    });

    test('whose caller could not record it stays marked', async () => {
        const beforeDone = async () => {
            throw new Error('no sync note');
        };
        await expect(restore({ markUnfinished: true, beforeDone })).rejects.toThrow('no sync note');
        expect(marker()).toBeTruthy();
    });

    test('goes ahead when the marker cannot be written', async () => {
        fake.refuseMarker = true;
        expect((await restore()).complete).toBe(true);
        expect(fake.db.get('dungeonRuns').get('r')).toBe('new');
        expect(marker()).toBeUndefined();
    });
});

describe('the marker', () => {
    test('is never written by a sync pull', async () => {
        await restore({ liveSafeMerge: true });
        await restore({});
        expect(fake.calls).not.toContain('mark');
    });

    test('is in no backup, and one planted in a file is not restored', async () => {
        fake.db.get('settings').set(KEY, { id: 'x', at: 1 });
        expect(await exportEverythingJSON()).not.toContain('unfinishedRestore');
        fake.db.get('settings').delete(KEY);
        await importEverything({ formatVersion: 1, stores: { settings: { [KEY]: { id: 'x', at: 1 }, b: 1 } } });
        expect(marker()).toBeUndefined();
        expect(fake.db.get('settings').get('b')).toBe(1);
    });

    test('of another restore is not cleared', async () => {
        fake.db.get('settings').set(KEY, { id: 'mine', at: 1 });
        await clearUnfinishedRestore('other');
        expect(marker()).toEqual({ id: 'mine', at: 1 });
        await clearUnfinishedRestore('mine');
        expect(marker()).toBeUndefined();
    });

    test('of a restore running in another tab reads as busy, and waiting finds nothing once it is done', async () => {
        vi.stubGlobal('navigator', { locks: fakeLocks() });
        let release;
        let atLast;
        const reached = new Promise((resolve) => (atLast = resolve));
        fake.beforePut = (store) => {
            if (store !== 'dungeonRuns') return undefined;
            atLast();
            return new Promise((resolve) => (release = resolve));
        };
        const running = restore();
        await reached;
        expect(await unfinishedRestore()).toEqual({ busy: true, marker: null });

        const waiting = unfinishedRestore({ wait: true });
        release();
        await running;
        expect(await waiting).toEqual({ busy: false, marker: null });
    });

    test('of a restore pressed while another tab was starting reads as busy in a third', async () => {
        vi.stubGlobal('navigator', { locks: fakeLocks() });
        // The starting tab's look for a marker, answered late
        let answer;
        const starting = navigator.locks.request('toolasha-full-restore', {}, () => new Promise((r) => (answer = r)));
        let release;
        let atLast;
        const reached = new Promise((resolve) => (atLast = resolve));
        fake.beforePut = (store) => {
            if (store !== 'dungeonRuns') return undefined;
            atLast();
            return new Promise((resolve) => (release = resolve));
        };
        await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
        const running = restore();
        await new Promise((resolve) => setTimeout(resolve, 5));
        answer();
        await starting;
        await reached;
        expect(await unfinishedRestore()).toEqual({ busy: true, marker: null });
        release();
        expect((await running).complete).toBe(true);
    });

    test('a restore still running in another tab stops this one after seconds, before anything is written', async () => {
        vi.useFakeTimers();
        try {
            vi.stubGlobal('navigator', { locks: fakeLocks() });
            void navigator.locks.request('toolasha-full-restore', {}, () => new Promise(() => {}));
            await vi.advanceTimersByTimeAsync(0);
            const failure = vi.fn();
            const running = restore().catch(failure);
            await vi.advanceTimersByTimeAsync(4900);
            expect(failure).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(200);
            await running;
            expect(failure.mock.calls[0]?.[0].message).toContain('another tab is busy with your saved data');
            expect(fake.calls).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a refused lock stops neither the restore nor the check', async () => {
        vi.stubGlobal('navigator', { locks: { request: () => Promise.reject(new Error('SecurityError')) } });
        expect((await restore()).complete).toBe(true);
        expect(fake.calls.filter((call) => call === 'begin')).toHaveLength(1);
        expect(await unfinishedRestore()).toEqual({ busy: false, marker: null });
    });
});
