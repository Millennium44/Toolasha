/**
 * The three per-day recorders (combat loot, chest openings, production income) through the real chunked store
 * and a fold-aware storage fake: a pull is "keys written to storage, then announced", exactly what the sync does.
 *
 * Worst failure pinned: a pulled day dropped by this device's next save, or this device's unsaved day dropped
 * by the fold. The mocked-store file beside this one pins the subscription and the fold helper.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const storageMock = vi.hoisted(() => {
    const store = new Map();
    const mock = {
        store,
        FOLD_DELETE: Symbol('fold-delete'),
        isQuotaExceeded: () => false,
        get: async (key, storeName, fallback) => (store.has(key) ? store.get(key) : fallback),
        set: async (key, value, storeName, immediate, options) => {
            const fold = options?.fold;
            const next = fold ? (fold(store.get(key), value) ?? value) : value;
            if (next === mock.FOLD_DELETE) store.delete(key);
            else store.set(key, structuredClone(next));
            return true;
        },
        getMany: async (keys) => new Map(keys.map((key) => [key, store.has(key) ? store.get(key) : null])),
        delete: async (key) => {
            store.delete(key);
            return true;
        },
        getAllKeys: async () => [...store.keys()],
        tryGetAllKeys: async () => [...store.keys()],
        putAll: async (storeName, entries) => {
            for (const [key, value] of Object.entries(entries)) store.set(key, structuredClone(value));
            return Object.keys(entries).length;
        },
        flushAll: async () => {},
    };
    return mock;
});

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, offSettingChange: () => {} },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {}, onSocketEvent: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        getCurrentCharacterId: () => 'me',
        isFromActiveSocket: () => true,
        getCurrentActions: () => [],
        characterData: null,
    },
}));

const { default: combatLoot } = await import('./combat-loot-recorder.js');
const { default: chestOpenings } = await import('./chest-opening-recorder.js');
const { default: productionIncome } = await import('./production-income-recorder.js');
const { announceSyncPullApplied } = await import('../../utils/sync-merge-registry.js');

const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const stretch = (from, to) => ({ first: { t: from, loot: { a: 1 } }, last: { t: to, loot: { a: 2 } } });

const FAMILIES = [
    {
        name: 'combat loot',
        recorder: combatLoot,
        mine: { d: '2026-12-02', runs: { r1: { stretches: [stretch(100, 200)] } } },
        theirs: { d: '2026-12-02', runs: { r1: { stretches: [stretch(100, 200), stretch(900, 950)] } } },
        other: { d: '2026-12-01', runs: { r2: { stretches: [stretch(10, 20)] } } },
        unsaved: { d: '2026-11-30', runs: { r3: { stretches: [stretch(1, 2)] } } },
        size: (row) => row.runs.r1.stretches.length,
    },
    {
        name: 'chest openings',
        recorder: chestOpenings,
        mine: { d: '2026-12-02', openings: { '/items/small_treasure_chest': { count: 3, gained: {} } } },
        theirs: {
            d: '2026-12-02',
            openings: {
                '/items/small_treasure_chest': { count: 3, gained: {} },
                '/items/medium_treasure_chest': { count: 2, gained: {} },
            },
        },
        other: { d: '2026-12-01', openings: { '/items/large_treasure_chest': { count: 1, gained: {} } } },
        unsaved: { d: '2026-11-30', openings: { '/items/small_treasure_chest': { count: 1, gained: {} } } },
        size: (row) => Object.keys(row.openings).length,
    },
    {
        name: 'production income',
        recorder: productionIncome,
        mine: { d: '2026-12-02', outputValue: 100, inputValue: 40, actions: 5, offlineProfit: 0 },
        theirs: { d: '2026-12-02', outputValue: 300, inputValue: 120, actions: 15, offlineProfit: 0 },
        other: { d: '2026-12-01', outputValue: 50, inputValue: 20, actions: 2, offlineProfit: 0 },
        unsaved: { d: '2026-11-30', outputValue: 5, inputValue: 2, actions: 1, offlineProfit: 0 },
        size: (row) => row.actions,
    },
];

/** Put a row into the recorder the way recording does, so its chunk is marked to be written */
function record(recorder, row) {
    const live = recorder._rowFor(row.d);
    for (const key of Object.keys(live)) if (key !== 'd') delete live[key];
    Object.assign(live, structuredClone(row));
}

/** Every day the recorder's stored chunks hold, after one more read from a fresh reader */
async function storedDays(recorder) {
    const rows = await recorder._store.load('me');
    return rows;
}

/** A fresh recorder with nothing in memory and the given storage contents */
async function startFresh(recorder, contents) {
    storageMock.store.clear();
    for (const [key, value] of contents) storageMock.store.set(key, structuredClone(value));
    recorder.cleanup();
    recorder._forget();
    await recorder.initialize();
    await recorder.load();
}

describe.each(FAMILIES)('$name recorder, through the real store', (family) => {
    const { recorder } = family;
    let theirDevice;

    beforeEach(async () => {
        // The other device's storage after it recorded its days
        await startFresh(recorder, []);
        record(recorder, family.other);
        record(recorder, family.theirs);
        recorder._save();
        await settle();
        theirDevice = new Map(storageMock.store);

        // This device: only its own, older copy of today, plus one day it has not saved yet
        await startFresh(recorder, []);
        record(recorder, family.mine);
        recorder._save();
        await settle();
    });

    /** What a pull does: the other device's chunks written under this one's, then announced */
    async function pull(contents) {
        for (const [key, value] of contents) storageMock.store.set(key, structuredClone(value));
        announceSyncPullApplied({ networthHistory: [...contents.keys()] });
        await settle();
    }

    test('a pulled day, a longer copy of a held day and an unsaved day all survive the next save', async () => {
        record(recorder, family.unsaved);

        const chunks = new Map([...theirDevice].filter(([key]) => !key.includes('Tomb')));
        await pull(chunks);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);

        recorder._save();
        await settle();

        const days = (await storedDays(recorder)).map((row) => row.d);
        expect(days).toEqual(['2026-11-30', '2026-12-01', '2026-12-02']);
        const today = recorder._rows.find((row) => row.d === '2026-12-02');
        expect(family.size(today)).toBeGreaterThan(family.size(family.mine));
    });

    test('a day the other device deleted leaves memory, and the days it did not name stay', async () => {
        // The other device removes yesterday: its store files the deletion beside the chunks
        await startFresh(recorder, theirDevice);
        // (these recorders never delete from the middle themselves; the store's own deletion is what a peer
        // running another build, or a future delete button, would file)
        const gone = recorder._rows.find((row) => row.d === '2026-12-01');
        recorder._rows = recorder._rows.filter((row) => row.d !== '2026-12-01');
        await recorder._store.save('me', recorder._rows, { deleted: [gone] });
        await settle();
        const afterDelete = new Map(storageMock.store);
        expect([...afterDelete.keys()].some((key) => key.includes('Tomb'))).toBe(true);

        // This device still holds both days
        await startFresh(recorder, theirDevice);
        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-01', '2026-12-02']);

        const written = new Map();
        for (const [key, value] of afterDelete)
            if (!theirDevice.has(key) || key.includes('Tomb')) written.set(key, value);
        const deleted = [...theirDevice.keys()].filter((key) => !afterDelete.has(key));
        for (const key of deleted) storageMock.store.delete(key);
        for (const [key, value] of written) storageMock.store.set(key, structuredClone(value));
        announceSyncPullApplied({ networthHistory: [...written.keys()] }, { networthHistory: deleted });
        await settle();

        expect(recorder._rows.map((row) => row.d)).toEqual(['2026-12-02']);
    });
});
