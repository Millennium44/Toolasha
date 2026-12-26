/**
 * A backup made before the one-time date repair, restored on a device where the repair has run: over the real
 * storage, importer and run history.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createFakeBrowser } from '../../__fixtures__/fake-idb.js';

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'A', getCurrentCharacterName: () => 'Cow', on: () => {} },
}));

const { default: storage } = await import('../../core/storage.js');
const { importEverything } = await import('../../utils/full-backup.js');
const { default: history, RUNS_KEY, RUNS_STORE, RUNS_DATE_REPAIR_KEY } = await import('./dungeon-tracker-storage.js');

const CLEAR_MS = 14 * 60_000 + 13_000;
const run = (start, duration) => ({
    timestamp: start.toISOString(),
    duration,
    dungeonName: 'Chimerical Den',
    teamKey: 'A,B',
    tier: 2,
    recordedBy: 'A',
});
/** March 1st and 2nd read as January 3rd and February 3rd */
const mangled = () => {
    const start = new Date(2026, 0, 3, 23, 56, 0);
    return run(start, new Date(2026, 1, 3, 0, 10, 13) - start);
};
const good = () => [13, 14, 15, 16, 17].map((day) => run(new Date(2026, 5, day, 10), CLEAR_MS));
const backup = (more = {}) => ({
    formatVersion: 1,
    exportedAt: '2026-08-20T10:00:00.000Z',
    stores: { [RUNS_STORE]: { [RUNS_KEY]: [...good(), mangled()], ...more } },
});

let browser;
const rows = () => browser.stores.get(RUNS_STORE);

beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
    browser = createFakeBrowser(['settings', RUNS_STORE]);
    storage.db = browser.connect().db;
    history._resetCache();
});
afterEach(() => {
    history._resetCache();
    storage.cleanupPendingWrites();
    storage._restorePendingKeys.clear();
    storage.db = null;
    vi.restoreAllMocks();
});

/** What a page load does with the history, before it is shown */
async function start() {
    history._resetCache();
    storage._restorePendingKeys.clear();
    await history.repairSwappedDateRuns();
    await history.scrubOutlierRuns();
    return history.getAllRuns();
}

test.each([
    ['one with no runs of its own', []],
    ['the one it was made on, which has mended them since', [...good(), mangled()]],
])('its misread run is mended, not thrown away, on %s', async (_name, held) => {
    if (held.length > 0) rows().set(RUNS_KEY, held);
    await start();
    expect(rows().get(RUNS_DATE_REPAIR_KEY)).toBeGreaterThan(0);
    expect((await importEverything(backup(), { markUnfinished: true })).complete).toBe(true);
    const runs = await start();
    expect(runs).toHaveLength(6);
    expect(runs.map((entry) => entry.duration)).toEqual(Array(6).fill(CLEAR_MS));
});

test('a backup that carries the marker, or was saved without a damaged one, leaves it set', async () => {
    await start();
    const own = rows().get(RUNS_DATE_REPAIR_KEY);
    await importEverything(backup({ [RUNS_DATE_REPAIR_KEY]: 5 }), { markUnfinished: true });
    expect(rows().get(RUNS_DATE_REPAIR_KEY)).toBe(5);

    rows().set(RUNS_DATE_REPAIR_KEY, own);
    const incomplete = {
        ...backup(),
        formatVersion: 2,
        leftOut: [{ store: RUNS_STORE, records: 1, keys: [RUNS_DATE_REPAIR_KEY] }],
    };
    expect((await importEverything(incomplete, { markUnfinished: true })).complete).toBe(true);
    expect(rows().get(RUNS_DATE_REPAIR_KEY)).toBe(own);
});

test('the marker goes with the runs or not at all, and is not counted as restored', async () => {
    await start();
    const own = rows().get(RUNS_DATE_REPAIR_KEY);
    const real = storage.putAll.bind(storage);
    const refuse = vi
        .spyOn(storage, 'putAll')
        .mockImplementation((store, ...rest) => (store === RUNS_STORE ? Promise.resolve(0) : real(store, ...rest)));
    const failed = await importEverything(backup(), { markUnfinished: true });
    expect(failed.failed).toEqual([{ store: RUNS_STORE, expected: 1, written: 0 }]);
    expect(rows().get(RUNS_DATE_REPAIR_KEY)).toBe(own);
    refuse.mockRestore();

    const done = await importEverything(backup(), { markUnfinished: true });
    expect(done.restored[RUNS_STORE]).toBe(1);
    expect(done.writtenKeys[RUNS_STORE]).toEqual([RUNS_KEY]);
    expect(rows().has(RUNS_DATE_REPAIR_KEY)).toBe(false);
});

test('a sync pull leaves the marker alone', async () => {
    await start();
    await importEverything(backup(), { liveSafeMerge: true });
    expect(rows().get(RUNS_DATE_REPAIR_KEY)).toBeGreaterThan(0);
});
