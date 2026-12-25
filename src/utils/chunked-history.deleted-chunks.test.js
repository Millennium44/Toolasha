/**
 * A chunk every row of which is deleted leaves the gist and the disk before its deletions expire.
 *
 * Absence is not a deletion to sync: the upload keeps every key only the gist holds, so a chunk one device emptied
 * stayed in the gist for good, a peer's read dropped its rows but left the record on disk, and once the stones aged
 * out after thirty days every device read the rows back. Worst failure: a row nobody deleted is lost, so a chunk
 * stays whenever anything is unsure (a restore mark, a row no stone covers, a refused mass delete). These run the
 * real upload merge and the registry's real retention rules.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        get: vi.fn(async (key, _storeName, fallback) => (store.has(key) ? structuredClone(store.get(key)) : fallback)),
        set: vi.fn(async (key, value, _storeName, _immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, structuredClone(next));
            return true;
        }),
        delete: vi.fn(async (key) => {
            store.delete(key);
            return true;
        }),
        getMany: vi.fn(async (keys) => {
            const result = new Map();
            for (const key of keys) result.set(key, store.has(key) ? structuredClone(store.get(key)) : null);
            return result;
        }),
        getAllKeys: vi.fn(async () => [...store.keys()]),
        tryGetAllKeys: vi.fn(async () => [...store.keys()]),
        // One transaction over several keys, as the real one: nothing lands between its read and its write
        updateMany: vi.fn(async (_storeName, keys, mutate) => {
            const read = (key) => (store.has(key) ? structuredClone(store.get(key)) : undefined);
            const entries = mutate(Object.fromEntries(keys.map((key) => [key, read(key)])));
            for (const [key, value] of Object.entries(entries || {})) store.set(key, structuredClone(value));
            return { written: Object.keys(entries || {}) };
        }),
        isQuotaExceeded: vi.fn(() => false),
    };
    return mock;
});

vi.mock('../core/storage.js', () => ({ default: storageMock }));
vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'c1', on: () => {}, off: () => {} },
}));
vi.mock('../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_key, fallback) => fallback },
}));

const { createChunkedHistory, timeChunkId, TOMBSTONE_MAX_AGE_MS } = await import('./chunked-history.js');
const { retentionDrops, registerSyncRetention, mergeForKey } = await import('./sync-merge-registry.js');
const { mergeForUpload } = await import('../features/sync/sync-payload.js');

const STORE = 'xpHistory';
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 6, 15, 12);
const MAY = 'e9Rec_c1_2026-05';
const JUNE = 'e9Rec_c1_2026-06';
const TOMB = 'e9RecTomb_c1';

const options = {
    storeName: STORE,
    prefix: 'e9Rec',
    legacyKey: (charId) => `e9Legacy_${charId}`,
    groupOf: (point) => timeChunkId(point?.t, 'month'),
    compare: (a, b) => a.t - b.t,
    label: 'E9',
    immediate: true,
};
/** One device's store; every device shares the one registration the first made, as a page does */
const device = () => createChunkedHistory(options);

const at = (month, day) => ({ t: Date.UTC(2026, month - 1, day), v: `${month}-${day}` });
const may = [at(5, 1), at(5, 2)];
const june = [at(6, 1), at(6, 2), at(6, 3), at(6, 4)];

const disk = () => Object.fromEntries([...storageMock.store].map(([key, value]) => [key, structuredClone(value)]));
const loadDisk = (entries) => {
    storageMock.store.clear();
    for (const [key, value] of Object.entries(entries)) storageMock.store.set(key, structuredClone(value));
};
const text = (stores) =>
    JSON.stringify({ formatVersion: 1, exportedAt: 'x', syncScope: 'everything', stores: { [STORE]: stores } });
/** This device's disk folded over the gist, as an automatic push builds its upload */
const uploadOver = (gist) => JSON.parse(mergeForUpload(text(disk()), text(gist), null).text).stores[STORE];
/** A pull through the registry's pull folds: a key this device lacks is written whole */
const pull = (gist) => {
    for (const [key, incoming] of Object.entries(gist)) {
        const registration = mergeForKey(STORE, key);
        const local = storageMock.store.get(key);
        const next = local === undefined || !registration ? incoming : registration.mergeForPull(local, incoming);
        storageMock.store.set(key, structuredClone(next));
    }
};
const settle = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** The gist holding both months, and device A's disk after it deleted every May row on purpose */
async function deletedMay() {
    const a = device();
    await a.save('c1', [...may, ...june]);
    const gist = disk();
    vi.setSystemTime(T0 + DAY);
    await a.save('c1', june, { deleted: may });
    await settle();
    return { a, gist };
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    storageMock.store.clear();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the upload', () => {
    test('leaves out a gist chunk every row of which is deleted, so the rows do not come back later', async () => {
        const { gist } = await deletedMay();
        const uploaded = uploadOver(gist);
        expect(Object.keys(uploaded)).not.toContain(MAY);
        expect(uploaded[JUNE]).toHaveLength(4);
        expect(uploaded[TOMB]).toBeTruthy();

        // A fresh device pulls the gist 31 days on, when the deletions have aged out
        vi.setSystemTime(T0 + DAY + TOMBSTONE_MAX_AGE_MS + DAY);
        loadDisk({});
        pull(uploaded);
        const b = device();
        expect((await b.load('c1')).map((point) => point.v)).toEqual(june.map((point) => point.v));
    });

    test('keeps a chunk with a row another device restored since (a later restore mark)', async () => {
        const { gist } = await deletedMay();
        // The other device restored 5-1: its mark, later than the deletion, is in the gist's deletions key
        const id = JSON.stringify(may[0]);
        const restored = structuredClone(gist);
        restored[TOMB] = { [id]: { at: T0 + 2 * DAY, fp: '', bulk: false, restored: true } };
        restored[MAY] = [may[0]];
        vi.setSystemTime(T0 + 3 * DAY);
        expect(Object.keys(uploadOver(restored))).toContain(MAY);
    });

    test('keeps a chunk holding a row no deletion covers (added on the other device after it)', async () => {
        const { gist } = await deletedMay();
        const later = structuredClone(gist);
        later[MAY] = [...may, at(5, 3)];
        // Kept whole, as any key only the gist holds is: the deleted rows in it are dropped by every read
        const uploaded = uploadOver(later);
        expect(uploaded[MAY].map((point) => point.v)).toContain('5-3');
    });

    test('keeps a chunk the read would refuse to empty as a mass delete', async () => {
        const a = device();
        const big = [at(5, 1), at(5, 2), at(5, 3)];
        await a.save('c1', [...big, at(6, 1)]);
        const gist = disk();
        vi.setSystemTime(T0 + DAY);
        await a.save('c1', [at(6, 1)], { deleted: big });
        await settle();
        // Three of four rows by ordinary deletions: the read keeps them all, so the gist must too
        const uploaded = uploadOver(gist);
        expect(uploaded[MAY]).toHaveLength(3);
    });

    test('drops the chunk after a whole-history clear, which the read never refuses', async () => {
        const a = device();
        const big = [at(5, 1), at(5, 2), at(5, 3)];
        await a.save('c1', [...big, at(6, 1)]);
        const gist = disk();
        vi.setSystemTime(T0 + DAY);
        await a.clear('c1');
        const uploaded = uploadOver(gist);
        expect(Object.keys(uploaded)).not.toContain(MAY);
        expect(Object.keys(uploaded)).not.toContain(JUNE);
    });
});

describe('the other device', () => {
    test('removes the emptied chunk from its own disk when its read applies the deletions', async () => {
        const { a, gist } = await deletedMay();
        const theirs = disk();
        // B holds both months and pulls A's deletions
        loadDisk(gist);
        pull({ [TOMB]: theirs[TOMB] });
        a.forget();
        const b = device();
        expect((await b.load('c1')).map((point) => point.v)).toEqual(june.map((point) => point.v));
        await settle();
        expect(storageMock.store.has(MAY)).toBe(false);
        expect(storageMock.store.get(JUNE)).toHaveLength(4);
    });

    test('keeps a chunk one of whose rows a restore mark on its own disk puts back', async () => {
        const { gist } = await deletedMay();
        const theirs = disk();
        loadDisk(gist);
        const stones = structuredClone(theirs[TOMB]);
        stones[JSON.stringify(may[0])] = { at: T0 + 2 * DAY, fp: '', bulk: false, restored: true };
        storageMock.store.set(TOMB, stones);
        vi.setSystemTime(T0 + 3 * DAY);
        const b = device();
        expect((await b.load('c1')).map((point) => point.v)).toEqual(['5-1', ...june.map((point) => point.v)]);
        await settle();
        // The chunk stays (the next save rewrites it without the deleted row, as before)
        expect(storageMock.store.get(MAY).map((point) => point.v)).toContain('5-1');
    });

    test('a pull never deletes its own copy for the rule, only leaves the gist copy unwritten', async () => {
        const { gist } = await deletedMay();
        const theirs = disk();
        const local = { ...gist };
        const download = { [TOMB]: theirs[TOMB] };
        const keys = [...Object.keys(download), ...Object.keys(local)];
        const valueOf = (key) => (Object.hasOwn(download, key) ? download[key] : local[key]);
        expect(retentionDrops(STORE, keys, undefined, { supersedeValueOf: valueOf }).has(MAY)).toBe(true);
        expect(
            retentionDrops(STORE, keys, undefined, { supersedeValueOf: valueOf, displacingOnly: true }).has(MAY)
        ).toBe(false);
    });
});

describe('the rule beside an owner rule on the same prefix', () => {
    test('both apply: the owner rule is not displaced by this one, nor this one by it', async () => {
        const { gist } = await deletedMay();
        const unregister = registerSyncRetention({
            store: STORE,
            prefix: 'e9Rec_',
            parse: (key) => {
                const match = /^e9Rec_(c\d)_(\d{4})-(\d{2})$/.exec(key);
                return match ? { group: match[1], order: Number(match[2]) * 12 + Number(match[3]) } : null;
            },
            keep: 3,
        });
        try {
            const april = 'e9Rec_c1_2026-04';
            const july = 'e9Rec_c1_2026-07';
            const stores = { ...gist, [TOMB]: disk()[TOMB], [april]: [at(4, 1)], [july]: [at(7, 1)] };
            const drops = retentionDrops(STORE, Object.keys(stores), (key) => stores[key]);
            // The owner keeps the newest three months, so April goes; this rule drops May for its deletions
            expect([...drops].sort()).toEqual([april, MAY]);
        } finally {
            unregister();
        }
    });
});

describe('a chunk the rule cannot judge is kept', () => {
    test('no deletions key, a null row, a row with no identity, or a value that is not a list', async () => {
        const { gist } = await deletedMay();
        const stones = disk()[TOMB];
        const judge = (stores) => retentionDrops(STORE, Object.keys(stores), (key) => stores[key]).has(MAY);
        expect(judge({ [MAY]: gist[MAY] })).toBe(false);
        expect(judge({ [MAY]: [...gist[MAY], null], [TOMB]: stones })).toBe(false);
        expect(judge({ [MAY]: 'not a list', [TOMB]: stones })).toBe(false);
        expect(judge({ [MAY]: [], [TOMB]: stones })).toBe(false);
        expect(judge({ [MAY]: gist[MAY], [TOMB]: stones })).toBe(true);
    });
});

describe('a PC clock far ahead of the clock the deletions are stamped with', () => {
    test('a deletion made there is kept, and still hides the row a peer brings back', async () => {
        // The game server says T0; this PC is 40 days ahead, past the 30 days a deletion is kept
        vi.setSystemTime(T0 + 40 * DAY);
        const behind = () =>
            createChunkedHistory({ ...options, prefix: 'e9Clock', label: 'E9 clock', clock: () => T0 });
        const a = behind();
        await a.save('c1', [...may, ...june]);
        const gist = disk();
        await a.save('c1', june, { deleted: may });
        await settle();
        expect(Object.keys(storageMock.store.get('e9ClockTomb_c1') ?? {})).toHaveLength(2);

        pull(gist);
        expect((await behind().load('c1')).map((point) => point.v)).toEqual(june.map((point) => point.v));
    });
});
