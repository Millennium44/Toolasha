/**
 * A chunk write that finds a row on disk this tab deleted earlier.
 *
 * Someone put it back: a stale tab, or a restore this tab never heard of. Worst failures: a restored row lost for
 * good, or a real delete undone for good. The stored deletions decide, and a save with nothing to decide reads
 * nothing extra.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        /** Awaited before a chunk write, by key */
        hold: null,
        /** Run once, between a chunk write and the check that follows it */
        beforeCheck: null,
        refuseCheck: false,
        get: vi.fn(async (key, _storeName, fallback) => read(key) ?? fallback),
        set: vi.fn(async (key, value, _storeName, _immediate, options) => {
            if (mock.hold && !key.includes('Tomb_')) await mock.hold;
            const next = options?.fold ? (options.fold(read(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, structuredClone(next));
            return true;
        }),
        updateMany: vi.fn(async (_storeName, keys, mutate) => {
            await mock.beforeCheck?.();
            if (mock.refuseCheck) return null;
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
        }),
        delete: vi.fn(async (key) => store.delete(key) || true),
        getMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, read(key) ?? null]))),
        getAllKeys: vi.fn(async () => [...store.keys()]),
        tryGetAllKeys: vi.fn(async () => [...store.keys()]),
        isQuotaExceeded: () => false,
    };
    return mock;
});

vi.mock('../core/storage.js', () => ({ default: storageMock }));

const { createChunkedHistory } = await import('./chunked-history.js');

const T0 = Date.now() - 60 * 60 * 1000;
const row = (n) => ({ t: T0 + n, v: n });
const rows = (...ns) => ns.map(row);
const CHUNK = 'rRec_c1_day';
const TOMB = 'rRecTomb_c1';

describe.each([
    ['live-safe, plain rows', { liveSafe: true }],
    ['not live-safe, plain rows', { liveSafe: false }],
    ['live-safe, named rows', { liveSafe: true, identityOf: (entry) => entry.v, mergeCopies: (a) => a }],
])('%s', (_name, wiring) => {
    const tab = () =>
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'rRec',
            legacyKey: (charId) => `rLegacy_${charId}`,
            groupOf: () => 'day',
            compare: (a, b) => a.t - b.t,
            immediate: true,
            label: 'R',
            ...wiring,
        });
    const onDisk = () => (storageMock.store.get(CHUNK) || []).map((entry) => entry.v);
    const reloaded = async () => (await tab().load('c1')).map((entry) => entry.v);
    /** What an append does: the list the store holds, and one more */
    const append = async (store, ...ns) => store.save('c1', [...(await store.load('c1')), ...rows(...ns)]);
    const drop = async (store, ...ns) => {
        const list = await store.load('c1');
        await store.save(
            'c1',
            list.filter((entry) => !ns.includes(entry.v)),
            { deleted: list.filter((entry) => ns.includes(entry.v)) }
        );
    };
    const restore = async (...ns) => {
        const other = tab();
        await other.save('c1', [...(await other.load('c1')), ...rows(...ns)], {
            restore: rows(...ns).map((entry) => (wiring.identityOf ? entry.v : JSON.stringify(entry))),
        });
    };

    let mine;
    beforeEach(async () => {
        storageMock.store.clear();
        Object.assign(storageMock, { hold: null, beforeCheck: null, refuseCheck: false });
        mine = tab();
        await mine.save('c1', rows(1, 2, 3, 4, 5, 6, 7, 8));
        vi.clearAllMocks();
    });

    test('a restored row stays, its neighbors deleted with it do not', async () => {
        await drop(mine, 2, 3, 4);
        await restore(3);
        await append(mine, 9);
        expect(onDisk()).toEqual([1, 3, 5, 6, 7, 8, 9]);
        expect((await mine.load('c1')).map((entry) => entry.v)).toEqual([1, 3, 5, 6, 7, 8, 9]);
        expect(await reloaded()).toEqual([1, 3, 5, 6, 7, 8, 9]);
    });

    test('rows a stale tab wrote back go again', async () => {
        const deleted = [2, 3, 4, 5, 6, 7];
        await drop(mine, ...deleted);
        storageMock.store.set(CHUNK, rows(1, 2, 3, 4, 5, 6, 7, 8));
        await append(mine, 9);
        expect(onDisk()).toEqual([1, 8, 9]);
        expect(await reloaded()).toEqual([1, 8, 9]);
    });

    test('a restore landing between the write and the check is kept', async () => {
        await drop(mine, 3);
        storageMock.store.set(CHUNK, rows(1, 2, 3, 4, 5, 6, 7, 8));
        storageMock.beforeCheck = async () => {
            storageMock.beforeCheck = null;
            const [id, stone] = Object.entries(storageMock.store.get(TOMB))[0];
            storageMock.store.set(TOMB, { [id]: { at: stone.at + 1, fp: '', bulk: false, restored: true } });
        };
        await append(mine, 9);
        expect(await reloaded()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        await append(mine, 10);
        expect(await reloaded()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    test('a check that cannot be made leaves the row, and the next write decides', async () => {
        await drop(mine, 3);
        storageMock.store.set(CHUNK, rows(1, 2, 3, 4, 5, 6, 7, 8));
        storageMock.refuseCheck = true;
        await append(mine, 9);
        expect(onDisk()).toContain(3);
        expect(await reloaded()).not.toContain(3);
        storageMock.refuseCheck = false;
        await append(mine, 10);
        expect(onDisk()).not.toContain(3);
    });

    test('a row whose deletion another tab took off the record is kept', async () => {
        await drop(mine, 3);
        const here = tab();
        await here.load('c1');
        // What the gist repair does: the rows back, their deletions gone
        storageMock.store.set(CHUNK, rows(1, 2, 3, 4, 5, 6, 7, 8));
        storageMock.store.set(TOMB, {});
        await append(here, 9);
        expect(await reloaded()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    });

    test('a save with nothing to decide asks nothing: append, delete, window sliding', async () => {
        await append(mine, 9);
        await drop(mine, 3, 4);
        await append(mine, 10);
        // The oldest rows sliding out of a window, and out of a chunk that still holds others
        await mine.save('c1', (await mine.load('c1')).slice(2));
        await append(mine, 11);
        expect(onDisk()).toEqual([5, 6, 7, 8, 9, 10, 11]);
        expect(storageMock.updateMany).not.toHaveBeenCalled();
        expect(storageMock.get.mock.calls.filter(([key]) => key === TOMB)).toEqual([]);
    });

    test('a delete and an append queued together take the row off without asking', async () => {
        let release;
        storageMock.hold = new Promise((resolve) => (release = resolve));
        const saves = [drop(mine, 2, 3, 4, 5, 6, 7)];
        await Promise.resolve();
        await Promise.resolve();
        saves.push(append(mine, 9));
        release();
        await Promise.all(saves);
        expect(onDisk()).toEqual([1, 8, 9]);
    });

    test('a chunk with only rows to be deleted is removed', async () => {
        await drop(mine, 1, 2, 3, 4, 5, 6, 7, 8);
        expect(storageMock.store.has(CHUNK)).toBe(false);
        storageMock.store.set(CHUNK, rows(1, 2));
        const next = tab();
        // Two of two: under the floor of a refused mass delete, so the read drops both
        expect(await next.load('c1')).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(storageMock.store.has(CHUNK)).toBe(false);
    });

    test('a restored row deleted here again stays deleted', async () => {
        await drop(mine, 3);
        await restore(3);
        await append(mine, 9);
        await drop(mine, 3);
        await append(mine, 10);
        expect(await reloaded()).toEqual([1, 2, 4, 5, 6, 7, 8, 9, 10]);
    });
});

describe('a copy further along than the one deleted here', () => {
    const run = (id, attempts) => ({ id, t: T0 + id, attempts });
    const tab = () =>
        createChunkedHistory({
            storeName: 'testStore',
            prefix: 'rRec',
            legacyKey: (charId) => `rLegacy_${charId}`,
            groupOf: () => 'day',
            compare: (a, b) => a.t - b.t,
            immediate: true,
            label: 'R',
            liveSafe: true,
            identityOf: (entry) => entry.id,
            revisionOf: (entry) => entry.attempts,
            mergeCopies: (a, b) => (b.attempts > a.attempts ? b : a),
        });
    const stored = async () => (await tab().load('c1')).map((entry) => [entry.id, entry.attempts]);

    let mine;
    beforeEach(async () => {
        storageMock.store.clear();
        Object.assign(storageMock, { hold: null, beforeCheck: null, refuseCheck: false });
        mine = tab();
        const all = [run(1, 1), run(2, 1), run(3, 1), run(4, 1)];
        await mine.save('c1', all);
        await mine.save(
            'c1',
            all.filter((entry) => entry.id !== 3),
            { deleted: [run(3, 1)] }
        );
        storageMock.store.set(CHUNK, [run(1, 1), run(2, 1), run(3, 8), run(4, 1)]);
    });

    test.each([
        ['an append', undefined],
        ['an import of something else', { restore: [5] }],
    ])('survives %s, and the save after it', async (_name, options) => {
        await mine.save('c1', [...(await mine.load('c1')), run(5, 1)], options);
        await mine.save('c1', [...(await mine.load('c1')), run(6, 1)]);
        expect(await stored()).toEqual([
            [1, 1],
            [2, 1],
            [3, 8],
            [4, 1],
            [5, 1],
            [6, 1],
        ]);
    });
});
