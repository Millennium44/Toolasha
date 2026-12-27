/**
 * A backup made under 3.92 to 3.95, before the seal scroll repair, restored on a device where the repair has run:
 * over the real storage, importer, chunked history and item maps.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createFakeBrowser } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => '4811', getCurrentCharacterName: () => 'Cow', on: () => {} },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: storage } = await import('../../core/storage.js');
const { importEverything } = await import('../../utils/full-backup.js');
const { default: networthHistory } = await import('./networth-history.js');

const STORE = 'networthHistory';
const CID = '4811';
const DONE = `networthMarkerRepair_${CID}`;
const T_PREV = Date.UTC(2026, 10, 24, 19, 58);
const T_CUR = Date.UTC(2026, 10, 24, 20, 58);
const BASE = 50_000_000_000;
const SEALS = 123_650_000;

const point = (t, total) => ({
    t,
    total,
    nonExcluded: total,
    gold: 1_000_000_000,
    inventory: total - 1_000_000_000,
    equipment: 0,
    listings: 0,
    house: 0,
    abilities: 0,
    guildShrines: 0,
});
const itemMap = (t, prevT, total, seals) => ({
    v: 1,
    cid: CID,
    t,
    prevT,
    jump: total !== BASE,
    total,
    nonExcluded: total,
    house: 0,
    abilities: 0,
    shrines: 0,
    pm: 'ask',
    vs: 'officialValue',
    ic: null,
    cut: 0,
    rows: [
        ['h', '/items/labyrinth_token', 0, 100, 5_000_000],
        seals > 0 ? ['h', '/items/seal_of_wisdom', 0, 4, seals] : ['h', '/items/seal_of_wisdom', 0, 4, 0, 1],
    ],
    ex: {},
    exOther: false,
});
const records = [itemMap(T_PREV, null, BASE, 0), itemMap(T_CUR, T_PREV, BASE + SEALS + 1_000_000, SEALS)];
const backup = (more = {}) => ({
    formatVersion: 1,
    exportedAt: '2026-11-28T10:00:00.000Z',
    stores: {
        [STORE]: {
            [`networthSeries_${CID}_2026-11`]: records.map((record) => point(record.t, record.total)),
            ...Object.fromEntries(records.map((record) => [`networthMovers_${CID}_${record.t}`, record])),
            [`networthMoversIndex_${CID}`]: records.map(({ t, prevT, jump, total }) => ({ t, prevT, jump, total })),
            ...more,
        },
    },
});

let browser;
const rows = () => browser.stores.get(STORE);

/** What a page load does with the history */
async function start() {
    networthHistory.disable();
    storage._restorePendingKeys.clear();
    await networthHistory.initialize({ currentData: null });
    await vi.waitFor(async () => {
        await storage.flushAll();
        expect(rows().get(DONE)?.seals).toBe(true);
    });
    return networthHistory.getHistory();
}

beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-20T12:00:00Z'));
    for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
    browser = createFakeBrowser(['settings', STORE]);
    storage.db = browser.connect().db;
    rows().set(DONE, { seals: true, at: 1 });
});
afterEach(() => {
    networthHistory.disable();
    storage.cleanupPendingWrites();
    storage._restorePendingKeys.clear();
    storage.db = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
});

test('the seal scroll step the backup brings back is taken out of growth again, once, and every point stays', async () => {
    rows().set('networthMarkerRepair_99', { seals: true, at: 1 });
    expect((await importEverything(backup(), { markUnfinished: true })).complete).toBe(true);
    const history = await start();
    expect(history.map((p) => [p.t, p.total])).toEqual(records.map((record) => [record.t, record.total]));
    expect(history[1].marker).toMatchObject({ step: SEALS });
    expect(rows().get('networthMarkerRepair_99')).toEqual({ seals: true, at: 1 });

    // Run once more over the repaired points: nothing changes
    rows().delete(DONE);
    expect((await start())[1].marker).toEqual(history[1].marker);
});

test('on the device it was made on, which has repaired that reading since: still there, marked once', async () => {
    rows().delete(DONE);
    for (const [key, value] of Object.entries(backup().stores[STORE])) rows().set(key, value);
    const repaired = await start();
    expect(repaired[1].marker).toMatchObject({ step: SEALS });
    expect((await importEverything(backup(), { markUnfinished: true })).complete).toBe(true);
    const history = await start();
    expect(history.map((p) => p.t)).toEqual([T_PREV, T_CUR]);
    expect(history[1].marker).toEqual(repaired[1].marker);
});

test('a backup that carries the record keeps it, and a sync pull leaves this device its own', async () => {
    await importEverything(backup({ [DONE]: { seals: true, at: 5 } }), { markUnfinished: true });
    expect(rows().get(DONE)).toEqual({ seals: true, at: 5 });
    await importEverything(backup(), { liveSafeMerge: true });
    expect(rows().get(DONE)).toEqual({ seals: true, at: 5 });
});
