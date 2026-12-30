/**
 * Networth History — `recentSeries`, the read the equipment savings ETA falls
 * back to when combat has nothing to say.
 *
 * The snapshot pipeline itself (hourly capture, compaction, IndexedDB writes)
 * is not exercised here; `recentSeries` is a pure filter over `history`, so
 * it is tested against that array directly rather than through a full
 * `initialize`/`takeSnapshot` cycle.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({
    get: vi.fn(async (key, store, fallback) => fallback),
    set: vi.fn(),
    delete: vi.fn(async () => true),
    getMany: vi.fn(async (keys, store) => {
        const result = new Map();
        for (const key of keys) result.set(key, await storageMock.get(key, store, null));
        return result;
    }),
    getAllKeys: vi.fn(async () => []),
    // Delegates, so the per-test `getAllKeys` implementations below drive
    // the listing `chunked-history.js` actually reads through
    tryGetAllKeys: vi.fn(async (...args) => storageMock.getAllKeys(...args)),
    tryGet: vi.fn(async (key, store) => {
        const value = await storageMock.get(key, store, null);
        return { found: value != null, value };
    }),
    putAll: vi.fn(async () => 0),
    isQuotaExceeded: vi.fn(() => false),
}));

const dataManagerMock = vi.hoisted(() => ({ currentCharacterId: 'char-1' }));
const exclusionsMock = vi.hoisted(() => ({ initExclusions: vi.fn(async () => {}) }));
vi.mock('./networth-exclusions.js', () => exclusionsMock);

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => dataManagerMock.currentCharacterId },
}));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: networthHistory, pruneHistory, seriesStore } = await import('./networth-history.js');
const { retentionDrops, mergeForKey, isLiveSafeKey, announceSyncPullApplied } =
    await import('../../utils/sync-merge-registry.js');

const HOUR = 3_600_000;

/** A snapshot `hoursAgo` hours before "now", with the given total */
const point = (hoursAgo, total) => ({ t: Date.now() - hoursAgo * HOUR, total });

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-04T00:00:00Z'));
    networthHistory.history = [];
    networthHistory.detailHistory = [];
    networthHistory.characterId = 'char-1';
    dataManagerMock.currentCharacterId = 'char-1';
    for (const fn of Object.values(storageMock)) fn.mockClear?.();
    storageMock.get.mockImplementation(async (key, store, fallback) => fallback);
    storageMock.getAllKeys.mockImplementation(async () => []);
    storageMock.tryGetAllKeys.mockImplementation(async (...args) => storageMock.getAllKeys(...args));
    storageMock.putAll.mockImplementation(async () => 0);
    storageMock.delete.mockImplementation(async () => true);
    storageMock.isQuotaExceeded.mockImplementation(() => false);
    seriesStore.forget();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('a reader that waits for the history', () => {
    afterEach(() => vi.restoreAllMocks());

    test.each([
        ['loads', async () => [], true],
        ['cannot be read', async () => Promise.reject(new Error('blocked')), false],
    ])('hears once that it is there when it %s, and starts over for another character', async (_name, load, loads) => {
        networthHistory.disable();
        vi.spyOn(seriesStore, 'load').mockImplementation(load);
        const heard = vi.fn(() => networthHistory.isReady());
        networthHistory.onceUpdated(heard);
        // One that stopped waiting hears nothing
        networthHistory.onceUpdated(heard)();
        expect(networthHistory.isReady()).toBe(false);

        const started = networthHistory.initialize({ currentData: null });
        await (loads ? started : expect(started).rejects.toThrow('blocked'));
        expect(heard.mock.results).toEqual([{ type: 'return', value: true }]);
        expect(networthHistory.hasReading()).toBe(false);

        dataManagerMock.currentCharacterId = 'char-2';
        expect(networthHistory.isReady()).toBe(false);
        networthHistory.disable();
    });
});

describe('recentSeries', () => {
    test('keeps only points inside the window, oldest first', () => {
        networthHistory.history = [point(72, 100), point(40, 200), point(10, 300), point(1, 400)];
        expect(networthHistory.recentSeries(48).map((p) => p.total)).toEqual([200, 300, 400]);
    });

    test('an empty history is an empty window', () => {
        expect(networthHistory.recentSeries(48)).toEqual([]);
    });

    test('everything outside the window leaves nothing, not the whole history', () => {
        // Reading `.history` directly here would return two points; the window
        // is what a caller outside this module actually asked for
        networthHistory.history = [point(100, 100), point(72, 200)];
        expect(networthHistory.recentSeries(48)).toEqual([]);
    });

    test('a non-positive window is nothing rather than everything', () => {
        networthHistory.history = [point(1, 100)];
        expect(networthHistory.recentSeries(0)).toEqual([]);
        expect(networthHistory.recentSeries(-5)).toEqual([]);
    });

    test('a point exactly at the edge of the window is kept', () => {
        networthHistory.history = [point(48, 100)];
        expect(networthHistory.recentSeries(48)).toHaveLength(1);
    });
});

const DAY = 24 * HOUR;
const YEAR = 365 * DAY;

describe('pruneHistory', () => {
    test('leaves the recent year exactly as it is', () => {
        const now = Date.now();
        const history = Array.from({ length: 200 }, (_, i) => ({ t: now - (200 - i) * HOUR, total: i }));

        expect(pruneHistory(history, now)).toEqual(history);
    });

    test('thins anything past a year to one point a day', () => {
        const now = Date.now();
        // Two days of hourly points, all older than a year
        const old = Array.from({ length: 48 }, (_, i) => ({ t: now - YEAR - DAY * 2 + i * HOUR, total: i }));
        const recent = [{ t: now - HOUR, total: 999 }];

        const pruned = pruneHistory([...old, ...recent], now);

        // One per day-bucket for the old span, and the recent point untouched
        expect(pruned.length).toBeLessThanOrEqual(4);
        expect(pruned.at(-1)).toEqual(recent[0]);
        // The tail is still a trend, not a single point
        expect(pruned.length).toBeGreaterThan(1);
        for (let i = 1; i < pruned.length - 1; i++) {
            expect(pruned[i].t - pruned[i - 1].t).toBeGreaterThanOrEqual(DAY - HOUR);
        }
    });

    test('keeps the oldest point of the record rather than losing the start of the trend', () => {
        const now = Date.now();
        const oldest = { t: now - YEAR - DAY * 5, total: 1 };
        const pruned = pruneHistory([oldest, { t: now - YEAR - DAY * 5 + HOUR, total: 2 }, { t: now, total: 3 }], now);

        expect(pruned[0]).toEqual(oldest);
    });

    test('an empty or absent history prunes to nothing rather than throwing', () => {
        expect(pruneHistory([], Date.now())).toEqual([]);
        expect(pruneHistory(null, Date.now())).toEqual([]);
        expect(pruneHistory(undefined, Date.now())).toEqual([]);
    });

    test('points without a timestamp are dropped rather than kept forever', () => {
        const now = Date.now();
        expect(pruneHistory([{ total: 5 }, { t: now, total: 6 }], now)).toEqual([{ t: now, total: 6 }]);
    });
});

/**
 * The smallest networth payload `takeDetailSnapshot` will accept.
 * @returns {Object} Fake currentData
 */
function fakeNetworthData() {
    return {
        totalNetworth: 1050,
        coins: 1000,
        currentAssets: {
            inventory: { value: 10, breakdown: [{ itemHrid: '/items/milk', count: 3, value: 30 }] },
            equipped: { value: 20, breakdown: [] },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
    };
}

describe('detail snapshots are stored one key each', () => {
    test('a new snapshot writes only itself, not the whole window', () => {
        networthHistory.detailHistory = Array.from({ length: 5 }, (_, i) => ({ t: i, items: {} }));

        networthHistory.takeDetailSnapshot(fakeNetworthData());

        const detailWrites = storageMock.set.mock.calls.filter(([key]) => String(key).startsWith('networthDetail_'));
        expect(detailWrites).toHaveLength(1);
        expect(detailWrites[0][0]).toBe(`networthDetail_char-1_${Date.now()}`);
        // What is written is one snapshot, not an array of them
        expect(Array.isArray(detailWrites[0][1])).toBe(false);
        expect(detailWrites[0][1].t).toBe(Date.now());
    });

    test('a snapshot that falls out of the window takes its key with it', () => {
        // 25 is the cap, so pushing a 26th drops the oldest
        networthHistory.detailHistory = Array.from({ length: 25 }, (_, i) => ({ t: 1000 + i, items: {} }));

        networthHistory.takeDetailSnapshot(fakeNetworthData());

        expect(storageMock.delete).toHaveBeenCalledWith('networthDetail_char-1_1000', 'networthHistory');
        expect(networthHistory.detailHistory).toHaveLength(25);
    });

    test('keeps an inventory and equipped copy of the same item and enhancement level', () => {
        const data = fakeNetworthData();
        data.currentAssets.inventory.breakdown = [
            { itemHrid: '/items/cheese_sword', enhancementLevel: 5, count: 1, value: 100 },
        ];
        data.currentAssets.equipped.breakdown = [{ itemHrid: '/items/cheese_sword', enhancementLevel: 5, value: 100 }];

        networthHistory.takeDetailSnapshot(data);

        expect(networthHistory.detailHistory.at(-1).items['/items/cheese_sword:5']).toEqual({ count: 2, value: 200 });
    });

    test('uses counted coins once when the inventory breakdown also contains the coin row', () => {
        const data = fakeNetworthData();
        data.coins = 5000;
        data.countedCoins = 5000;
        data.currentAssets.inventory.breakdown = [{ itemHrid: '/items/coin', count: 5000, value: 5000 }];

        networthHistory.takeDetailSnapshot(data);

        expect(networthHistory.detailHistory.at(-1).items['/items/coin:0']).toEqual({ count: 5000, value: 5000 });
    });

    /** A working detail store: putAll, delete, getAllKeys and get (which getMany reads through) share one map */
    function detailStore(initial) {
        const stored = new Map(Object.entries(initial));
        storageMock.get.mockImplementation(async (key, store, fallback) =>
            stored.has(key) ? stored.get(key) : fallback
        );
        storageMock.putAll.mockImplementation(async (store, entries) => {
            for (const [key, value] of Object.entries(entries)) stored.set(key, value);
            return Object.keys(entries).length;
        });
        storageMock.delete.mockImplementation(async (key) => stored.delete(key));
        storageMock.getAllKeys.mockImplementation(async () => [...stored.keys()]);
        return stored;
    }

    test('the old single-array key is migrated into per-snapshot keys and removed', async () => {
        const legacy = [
            { t: 1, items: { a: 1 } },
            { t: 2, items: { b: 2 } },
        ];
        const stored = detailStore({ 'networthDetail_char-1': legacy });

        const loaded = await networthHistory._loadDetailHistory(networthHistory._generation, 'char-1');

        expect(loaded).toEqual(legacy);
        expect(storageMock.putAll).toHaveBeenCalledWith('networthHistory', {
            'networthDetail_char-1_1': legacy[0],
            'networthDetail_char-1_2': legacy[1],
        });
        expect(stored.has('networthDetail_char-1')).toBe(false);
    });

    test('the old array is kept when its snapshots were not all written', async () => {
        const legacy = [
            { t: 1, items: { a: 1 } },
            { t: 2, items: { b: 2 } },
            { t: 3, items: { c: 3 } },
        ];
        const stored = detailStore({ 'networthDetail_char-1': legacy });
        // A refused bulk write answers with the count that landed: here none
        storageMock.putAll.mockImplementation(async () => 0);

        await networthHistory._loadDetailHistory(networthHistory._generation, 'char-1');

        expect(stored.get('networthDetail_char-1')).toEqual(legacy);
    });

    test('a migrated array is read together with snapshot keys a pull already landed', async () => {
        const legacy = [{ t: 1, items: { a: 1 } }];
        detailStore({
            'networthDetail_char-1': legacy,
            'networthDetail_char-1_500': { t: 500, items: { b: 2 } },
        });

        const loaded = await networthHistory._loadDetailHistory(networthHistory._generation, 'char-1');

        expect(loaded.map((s) => s.t)).toEqual([1, 500]);
    });

    test('already-split snapshots are gathered back into timestamp order', async () => {
        const stored = {
            'networthDetail_char-1_300': { t: 300, items: {} },
            'networthDetail_char-1_100': { t: 100, items: {} },
            'networthDetail_char-1_200': { t: 200, items: {} },
            networth_char1: [], // a key of a different shape in the same store
        };
        storageMock.getAllKeys.mockImplementation(async () => Object.keys(stored));
        storageMock.get.mockImplementation(async (key, store, fallback) => stored[key] ?? fallback);

        const loaded = await networthHistory._loadDetailHistory(networthHistory._generation, 'char-1');

        expect(loaded.map((s) => s.t)).toEqual([100, 200, 300]);
        expect(storageMock.putAll).not.toHaveBeenCalled();
    });

    test('a switch during the legacy read does not migrate one character onto another', async () => {
        // Character A's legacy detail array, held open — this is the await
        // `_loadDetailHistory` is sitting behind when the switch lands
        const legacyA = [{ t: 1, items: { a: 1 } }];
        let releaseA;
        storageMock.get.mockImplementation(
            (key) =>
                new Promise((resolve) => {
                    releaseA = () => resolve(key === 'networthDetail_char-A' ? legacyA : null);
                })
        );

        networthHistory.characterId = 'char-A';
        const generation = networthHistory._generation;
        const stale = networthHistory._loadDetailHistory(generation, 'char-A');

        // The switch: disable() bumps the generation, and character B arrives
        networthHistory.disable();
        networthHistory.characterId = 'char-B';

        releaseA();
        expect(await stale).toEqual([]);

        // Nothing of A's may be written under B's keys, and B's own legacy
        // record must still be there for B's own load to migrate
        expect(storageMock.putAll).not.toHaveBeenCalled();
        expect(storageMock.delete).not.toHaveBeenCalledWith('networthDetail_char-B', 'networthHistory');
    });
});

describe('what the hourly snapshot writes, as the sync write counter reads it (#909)', () => {
    test('with the window full, every synced key it writes or deletes is one the hourly push may hold', async () => {
        const { isHotWriteKey } = await import('../sync/sync-split.js');
        const { DEVICE_ONLY_STORE_KEY_PREFIXES } = await import('../sync/sync-ownership.js');
        networthHistory.characterId = '603281';
        dataManagerMock.currentCharacterId = '603281';
        // A full day of hourly snapshots: the new one pushes the oldest, about 25 hours back, out
        networthHistory.detailHistory = Array.from({ length: 25 }, (_, i) => ({
            t: Date.now() - (25 - i) * HOUR,
            items: {},
        }));
        networthHistory.history = [point(1, 100)];
        networthHistory.networthFeature = { currentData: fakeNetworthData() };
        storageMock.set.mockClear();
        storageMock.delete.mockClear();

        await networthHistory.takeSnapshot();

        const deviceOnly = DEVICE_ONLY_STORE_KEY_PREFIXES.networthHistory;
        // Every write here is to the networthHistory store
        const synced = [...storageMock.set.mock.calls, ...storageMock.delete.mock.calls]
            .map(([key]) => String(key))
            .filter((key) => !deviceOnly.some((prefix) => key.startsWith(prefix)));
        expect(synced).toContain(`networthDetail_603281_${Date.now()}`);
        expect(synced).toContain(`networthDetail_603281_${Date.now() - 25 * HOUR}`);
        for (const key of synced) expect(isHotWriteKey('networthHistory', key), key).toBe(true);
    });
});

describe('shrine value in a snapshot', () => {
    const takeWith = async (guildShrines) => {
        const data = fakeNetworthData();
        data.fixedAssets.guildShrines = guildShrines;
        networthHistory.history = [point(1, 100)];
        networthHistory.networthFeature = { currentData: data };
        await networthHistory.takeSnapshot();
        return networthHistory.history[networthHistory.history.length - 1];
    };

    test('a shrine value the game has not sent yet is not recorded as 0', async () => {
        const last = await takeWith({ totalCost: 0, tokens: 0, breakdown: [], known: false });
        expect(last).not.toHaveProperty('guildShrines');
    });

    test('a known shrine value, including a true 0, is recorded', async () => {
        const last = await takeWith({ totalCost: 0, tokens: 0, breakdown: [], known: true });
        expect(last.guildShrines).toBe(0);
    });
});

describe('the compact series is stored one record per month', () => {
    /** Every series record `set()` was asked to write */
    const seriesWrites = () => storageMock.set.mock.calls.filter(([key]) => String(key).startsWith('networthSeries_'));

    /** A snapshot in the given UTC month */
    const monthly = (year, month, total) => ({ t: Date.UTC(year, month - 1, 15), total });

    test('an hourly snapshot writes the current month, not the whole series', async () => {
        // Three months of history, of which only the last can change
        await seriesStore.save('char-1', [monthly(2026, 6, 1), monthly(2026, 7, 2), monthly(2026, 8, 3)]);
        storageMock.set.mockClear();
        networthHistory.history = [monthly(2026, 6, 1), monthly(2026, 7, 2), monthly(2026, 8, 3)];
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await networthHistory.takeSnapshot();

        expect(seriesWrites().map(([key]) => key)).toEqual(['networthSeries_char-1_2026-08']);
    });

    test('the chart still gets one flat array, whatever it is stored as', async () => {
        const stored = {
            'networthSeries_char-1_2026-08': [monthly(2026, 8, 3)],
            'networthSeries_char-1_2026-06': [monthly(2026, 6, 1)],
            'networthSeries_char-1_2026-07': [monthly(2026, 7, 2)],
        };
        storageMock.getAllKeys.mockImplementation(async () => Object.keys(stored));
        storageMock.get.mockImplementation(async (key, store, fallback) => stored[key] ?? fallback);

        expect((await seriesStore.load('char-1')).map((p) => p.total)).toEqual([1, 2, 3]);
    });

    test('the pre-split single key is turned into records and removed', async () => {
        const legacy = [monthly(2026, 6, 1), monthly(2026, 7, 2)];
        storageMock.get.mockImplementation(async (key, store, fallback) =>
            key === 'networth_char-1' ? legacy : fallback
        );
        storageMock.putAll.mockImplementation(async (store, entries) => Object.keys(entries).length);

        const loaded = await seriesStore.load('char-1');

        expect(loaded).toEqual(legacy);
        expect(storageMock.putAll).toHaveBeenCalledWith(
            'networthHistory',
            {
                'networthSeries_char-1_2026-06': [legacy[0]],
                'networthSeries_char-1_2026-07': [legacy[1]],
            },
            expect.anything()
        );
        expect(storageMock.delete).toHaveBeenCalledWith('networth_char-1', 'networthHistory');
    });

    test('a split that will not fit leaves the single key alone and readable', async () => {
        const legacy = [monthly(2026, 6, 1), monthly(2026, 7, 2)];
        storageMock.get.mockImplementation(async (key, store, fallback) =>
            key === 'networth_char-1' ? legacy : fallback
        );
        storageMock.putAll.mockImplementation(async () => 0);
        storageMock.isQuotaExceeded.mockImplementation(() => true);

        expect(await seriesStore.load('char-1')).toEqual(legacy);
        expect(storageMock.delete).not.toHaveBeenCalledWith('networth_char-1', 'networthHistory');
        expect(seriesStore.isLegacy()).toBe(true);
    });

    test('thinning past retention deletes the months it emptied', async () => {
        const old = { t: Date.now() - 400 * 24 * 3_600_000, total: 1 };
        await seriesStore.save('char-1', [old, { t: Date.now(), total: 2 }]);
        storageMock.delete.mockClear();

        await seriesStore.save('char-1', [{ t: Date.now(), total: 2 }]);

        const oldMonth = new Date(old.t).toISOString().slice(0, 7);
        expect(storageMock.delete).toHaveBeenCalledWith(`networthSeries_char-1_${oldMonth}`, 'networthHistory');
    });
});

describe('a reading priced before the exclusion list loaded', () => {
    /** A feature whose recalculate() republishes data with the given exclusion status */
    const featureWith = (status, after = 'loaded') => {
        const feature = {
            currentData: { ...fakeNetworthData(), exclusionsStatus: status },
            recalculate: vi.fn(async () => {
                feature.currentData = { ...fakeNetworthData(), exclusionsStatus: after };
            }),
        };
        return feature;
    };

    beforeEach(() => {
        exclusionsMock.initExclusions.mockReset();
        exclusionsMock.initExclusions.mockImplementation(async () => {});
    });

    test('while pending it is skipped, then recorded as soon as the list loads, with no hour wait', async () => {
        const feature = featureWith('pending');
        networthHistory.networthFeature = feature;
        let finishLoading;
        exclusionsMock.initExclusions.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finishLoading = resolve;
                })
        );

        const taken = networthHistory.takeSnapshot();
        await Promise.resolve();
        expect(networthHistory.history).toHaveLength(0);

        finishLoading();
        await taken;
        expect(feature.recalculate).toHaveBeenCalledTimes(1);
        expect(networthHistory.history).toHaveLength(1);
    });

    test('an unreadable list (failed) is recorded as before, with no wait', async () => {
        networthHistory.networthFeature = featureWith('failed');
        await networthHistory.takeSnapshot();
        expect(exclusionsMock.initExclusions).not.toHaveBeenCalled();
        expect(networthHistory.history).toHaveLength(1);
    });

    test('a loaded list, empty or not, and data that does not say, are recorded', async () => {
        networthHistory.networthFeature = featureWith('loaded');
        await networthHistory.takeSnapshot();
        expect(networthHistory.history).toHaveLength(1);

        networthHistory.history = [];
        networthHistory.networthFeature = { currentData: fakeNetworthData() };
        await networthHistory.takeSnapshot();
        expect(networthHistory.history).toHaveLength(1);
    });

    test('a read that retried and is still pending records nothing and does not loop', async () => {
        const feature = featureWith('pending', 'pending');
        networthHistory.networthFeature = feature;
        await networthHistory.takeSnapshot();
        expect(feature.recalculate).toHaveBeenCalledTimes(1);
        expect(exclusionsMock.initExclusions).toHaveBeenCalledTimes(1);
        expect(networthHistory.history).toHaveLength(0);
    });

    test('a character switch while the list loads records nothing under the wrong character', async () => {
        const feature = featureWith('pending');
        networthHistory.networthFeature = feature;
        exclusionsMock.initExclusions.mockImplementation(async () => {
            // The switch lands inside the read: the feature is torn down and the arriving character is current
            networthHistory._generation += 1;
            dataManagerMock.currentCharacterId = 'char-2';
        });

        await networthHistory.takeSnapshot();

        expect(feature.recalculate).not.toHaveBeenCalled();
        expect(networthHistory.history).toHaveLength(0);
        expect(storageMock.set).not.toHaveBeenCalled();
    });
});

describe('the guild shrine total', () => {
    test('is recorded when the calculator costed the shrines', async () => {
        const data = fakeNetworthData();
        data.fixedAssets.guildShrines = { totalCost: 1234.6, breakdown: [] };
        networthHistory.networthFeature = { currentData: data };

        await networthHistory.takeSnapshot();

        expect(networthHistory.history.at(-1).guildShrines).toBe(1235);
    });

    test('is left off entirely when it did not, so the chart draws a gap not a zero', async () => {
        // Pre-shrine calculator output: `fixedAssets` has no `guildShrines` at all
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await networthHistory.takeSnapshot();

        expect(networthHistory.history.at(-1)).not.toHaveProperty('guildShrines');
    });
});

describe('a calculation that had nothing to price with', () => {
    test('is not recorded as a zero net worth', async () => {
        const data = fakeNetworthData();
        Object.assign(data, { unavailable: true, totalNetworth: 0, coins: 0 });
        networthHistory.networthFeature = { currentData: data };

        await networthHistory.takeSnapshot();

        expect(networthHistory.history).toEqual([]);
        expect(networthHistory.detailHistory).toEqual([]);
    });
});

describe('standing down when storage is full', () => {
    test('no snapshot is built or written once the quota has been hit', async () => {
        storageMock.isQuotaExceeded.mockImplementation(() => true);
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await networthHistory.takeSnapshot();

        expect(storageMock.set).not.toHaveBeenCalled();
        expect(networthHistory.history).toEqual([]);
        expect(networthHistory.detailHistory).toEqual([]);
    });
});

describe('a character switch mid-initialize', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('a stale resume does not bleed the departing character into the arriving character', async () => {
        // Character A's chunked-history read is held open — this is the await
        // `initialize()` is sitting behind when the switch happens.
        dataManagerMock.currentCharacterId = 'char-A';
        let resolveA;
        const pendingA = new Promise((resolve) => {
            resolveA = resolve;
        });
        vi.spyOn(seriesStore, 'load').mockImplementation((charId) =>
            charId === 'char-A' ? pendingA : Promise.resolve([])
        );
        const saveSpy = vi.spyOn(seriesStore, 'save').mockImplementation(() => {});

        const feature = { currentData: fakeNetworthData() };
        const staleInit = networthHistory.initialize(feature);

        // The switch away from A: `character_switching`'s synchronous disable(),
        // exactly as feature-registry.js runs it before the arriving character's
        // own initialize() starts.
        networthHistory.disable();

        // Character B logs in and finishes its own initialize() first — this is
        // the realistic ordering, since B's read is not stuck behind anything.
        dataManagerMock.currentCharacterId = 'char-B';
        await networthHistory.initialize(feature);
        expect(networthHistory.characterId).toBe('char-B');
        saveSpy.mockClear();

        // A's read finally lands, carrying A's data — a total no snapshot of
        // B's ever produced.
        resolveA([{ t: 1, total: 999999 }]);
        await staleInit;

        // The stale continuation must not have touched state that is now B's:
        // neither the in-memory series nor anything written under B's key may
        // carry A's total.
        expect(networthHistory.characterId).toBe('char-B');
        expect(networthHistory.history.some((row) => row.total === 999999)).toBe(false);
        for (const [charId, rows] of saveSpy.mock.calls) {
            if (charId !== 'char-B') continue;
            expect(rows.some((row) => row.total === 999999)).toBe(false);
        }
    });
});

/**
 * `networthHistory`'s soft budget (`STORE_KEY_BUDGETS` in `core/storage.js`) is
 * sized per character and names the twenty-five item-level detail snapshots
 * alongside the series chunks. The health panel's per-character count is built
 * from prefixes registered in `utils/chunked-history.js`, and the detail
 * snapshots are written key by key rather than through a `ChunkedHistory` — so
 * without an explicit registration they drop out of the count and a leak in
 * them (their deletes are fire-and-forget) could never trip the budget.
 */
describe('the detail snapshots are visible to the per-character budget count', () => {
    test('a character is credited with its detail keys as well as its series chunks', async () => {
        const { maxRecordsPerCharacter } = await import('../../utils/chunked-history.js');

        const keys = [
            'networthSeries_char-1_2026-07',
            'networthSeries_char-1_2026-08',
            'networthDetail_char-1_1000',
            'networthDetail_char-1_2000',
            'networthDetail_char-1_3000',
            // Another character, whose keys must not be added to char-1's
            'networthSeries_char-2_2026-08',
            'networthDetail_char-2_1000',
            // The pre-split single key, which is not a record
            'networthDetail_char-1',
        ];

        expect(maxRecordsPerCharacter('networthHistory', keys)).toBe(5);
    });
});

describe('the recorded gold figure', () => {
    test('is the coins on hand when nothing excludes them', async () => {
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await networthHistory.takeSnapshot();

        expect(networthHistory.history.at(-1).gold).toBe(1000);
    });

    test('is the coins that count, so the chart’s inventory-less-gold line cannot dive', async () => {
        // Coin is an excludable item like any other: `inventory` no longer
        // carries it, and a `gold` of the full balance made the chart draw
        // Inventory as `inventory - gold` — the whole balance as a loss
        const data = fakeNetworthData();
        data.countedCoins = 0;

        networthHistory.networthFeature = { currentData: data };
        await networthHistory.takeSnapshot();

        const snapshot = networthHistory.history.at(-1);
        expect(snapshot.gold).toBe(0);
        expect(snapshot.inventory - snapshot.gold).toBeGreaterThanOrEqual(0);
        expect(networthHistory.detailHistory.at(-1).items['/items/coin:0']).toEqual({ count: 0, value: 0 });
    });
});

describe("the detail snapshots' window, as sync applies it", () => {
    test('keeps the newest 25 per character over both sides, and drops the pre-split key they supersede', () => {
        const keys = [
            ...Array.from({ length: 27 }, (_, i) => `networthDetail_32030_${1_000 + i}`),
            ...Array.from({ length: 3 }, (_, i) => `networthDetail_32325_${1_000 + i}`),
            'networthDetail_32030',
            'networthDetail_32325',
            'networthDetail_99999',
            'networthSeries_32030_2026-10',
        ];

        const values = {
            networthDetail_32030: [{ t: 1 }], // older than the window the 27 snapshot keys fill
            networthDetail_32325: [{ t: 1000 }], // its snapshot key is present
            networthDetail_99999: [{ t: 5 }], // no snapshot key at all: the only copy
        };

        expect([...retentionDrops('networthHistory', keys, (key) => values[key])].sort()).toEqual([
            'networthDetail_32030',
            'networthDetail_32030_1000',
            'networthDetail_32030_1001',
            'networthDetail_32325',
        ]);
    });

    test('keeps the pre-split key while an entry has neither a snapshot key nor an age past the window', () => {
        const keys = ['networthDetail_32030_5000', 'networthDetail_32030'];
        const read = (legacy) => (key) => (key === 'networthDetail_32030' ? legacy : { t: 5000 });

        // Another snapshot (a fresh install) is not proof the array was migrated
        expect(retentionDrops('networthHistory', keys, read([{ t: 4000 }, { t: 5000 }])).size).toBe(0);
        expect([...retentionDrops('networthHistory', keys, read([{ t: 5000 }]))]).toEqual(['networthDetail_32030']);
        // No value to judge by: left alone
        expect(retentionDrops('networthHistory', keys).size).toBe(0);
    });
});

describe('a sync fold of a series month does not bring back thinned points', () => {
    test('hourly points a year old are thinned again after a union with the gist, which still holds them', () => {
        const day = Date.UTC(2025, 5, 10);
        const local = [{ t: day, total: 1 }];
        const gist = Array.from({ length: 24 }, (_, hour) => ({ t: day + hour * HOUR, total: hour }));
        const registration = mergeForKey('networthHistory', 'networthSeries_char-1_2025-06');

        const folded = registration.mergeForPull(local, gist);

        // One point for the day, as pruneHistory leaves it: nothing for the next load to thin
        expect(folded).toHaveLength(1);
        expect(pruneHistory(folded)).toEqual(folded);
    });

    test('recent points are all kept', () => {
        const now = Date.now();
        const registration = mergeForKey('networthHistory', 'networthSeries_char-1_2026-08');
        const folded = registration.mergeForPull([{ t: now - HOUR, total: 1 }], [{ t: now - 2 * HOUR, total: 2 }]);
        expect(folded).toHaveLength(2);
    });
});

describe('detail snapshots take a pull without a reload', () => {
    test('a snapshot key is live-safe and keeps this device’s copy when both exist', () => {
        const key = 'networthDetail_char-1_1780000000000';
        expect(isLiveSafeKey('networthHistory', key)).toBe(true);
        const registration = mergeForKey('networthHistory', key);
        const mine = { t: 1780000000000, items: { a: { count: 1, value: 1 } } };
        const theirs = { t: 1780000000000, items: {} };
        expect(registration.mergeForPull(mine, theirs)).toBe(mine);
        expect(registration.merge(mine, theirs)).toBe(mine);
        expect(registration.merge(null, theirs)).toBe(theirs);
    });

    test('the pre-split array key, which the next load migrates and deletes, is not', () => {
        expect(isLiveSafeKey('networthHistory', 'networthDetail_char-1')).toBe(false);
        expect(isLiveSafeKey('networthHistory', 'networthDetail_12345')).toBe(false);
    });
});

describe('a sync pull that landed under the running page', () => {
    test('the points it brought join the history, and a point taken since is kept', () => {
        const mine = point(1, 100);
        networthHistory.history = [mine];

        networthHistory._adoptPulled('char-1', [point(5, 50), point(1, 100), { t: 'bad' }]);

        expect(networthHistory.history.map((entry) => entry.total)).toEqual([50, 100]);
        expect(networthHistory.history[1]).toBe(mine);
    });

    test('points for another character are not taken in', () => {
        networthHistory.history = [point(1, 100)];

        networthHistory._adoptPulled('char-2', [point(5, 50)]);

        expect(networthHistory.history).toHaveLength(1);
    });

    test('a point older than a year is thinned the way the history thins its own', () => {
        const day = Date.now() - 400 * 24 * HOUR;
        networthHistory.history = [];

        networthHistory._adoptPulled('char-1', [
            { t: day, total: 1 },
            { t: day + HOUR, total: 2 },
        ]);

        expect(networthHistory.history).toHaveLength(1);
    });
});

describe('a deletion a sync pull brought', () => {
    test('the points it removed leave the history', () => {
        const keep = point(1, 100);
        const gone = point(5, 50);
        networthHistory.history = [gone, keep];

        networthHistory._adoptPulled('char-1', [], [gone]);

        expect(networthHistory.history).toEqual([keep]);
    });
});

describe('detail snapshots a sync pull wrote', () => {
    const snap = (t) => ({ t, items: { a: { count: 1, value: t } } });
    const settle = () => vi.advanceTimersByTimeAsync(0);
    const serve = (records) =>
        storageMock.getMany.mockImplementation(async (keys) => new Map(keys.map((key) => [key, records[key] ?? null])));

    test('join the window the 24h diff reads, deduped, sorted and held to the window', async () => {
        networthHistory.detailHistory = [snap(10), snap(30)];
        serve({ networthDetail_char1_20: snap(20), networthDetail_char1_30: snap(30) });
        networthHistory.characterId = 'char1';

        announceSyncPullApplied({ networthHistory: ['networthDetail_char1_20', 'networthDetail_char1_30'] });
        await settle();

        expect(networthHistory.detailWindow().map((entry) => entry.t)).toEqual([10, 20, 30]);
        expect(networthHistory.getDetailSnapshot(19).t).toBe(20);
    });

    test('push the oldest out past the window and delete its key', async () => {
        networthHistory.characterId = 'char1';
        networthHistory.detailHistory = Array.from({ length: 25 }, (_, i) => snap(100 + i));
        serve({ networthDetail_char1_500: snap(500) });

        announceSyncPullApplied({ networthHistory: ['networthDetail_char1_500'] });
        await settle();

        expect(networthHistory.detailHistory).toHaveLength(25);
        expect(networthHistory.detailHistory.at(-1).t).toBe(500);
        expect(storageMock.delete).toHaveBeenCalledWith('networthDetail_char1_100', 'networthHistory');
    });

    test('are ignored for another character, and when the character left during the read', async () => {
        networthHistory.characterId = 'char1';
        networthHistory.detailHistory = [];
        serve({ networthDetail_char2_5: snap(5), networthDetail_char1_6: snap(6) });

        announceSyncPullApplied({ networthHistory: ['networthDetail_char2_5'] });
        await settle();
        expect(networthHistory.detailHistory).toEqual([]);

        announceSyncPullApplied({ networthHistory: ['networthDetail_char1_6'] });
        networthHistory.disable();
        await settle();
        expect(networthHistory.detailHistory).toEqual([]);
    });
});

describe('the item maps behind the "what moved" view', () => {
    const moverWrites = () => storageMock.set.mock.calls.filter(([key]) => String(key).startsWith('networthMovers_'));

    test('a snapshot also keeps the reading item map, from the breakdown already calculated', async () => {
        const { default: networthMovers } = await import('./networth-movers.js');
        await networthMovers.load('char-1');
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await networthHistory.takeSnapshot();

        expect(moverWrites()).toHaveLength(1);
        expect(moverWrites()[0][1].rows).toEqual([['h', '/items/milk', 0, 3, 30]]);
        networthMovers.reset();
    });

    test('a map write that throws leaves the history point written', async () => {
        const { default: networthMovers } = await import('./networth-movers.js');
        await networthMovers.load('char-1');
        storageMock.set.mockImplementation((key) => {
            if (String(key).startsWith('networthMovers')) throw new Error('quota');
        });
        networthHistory.networthFeature = { currentData: fakeNetworthData() };

        await expect(networthHistory.takeSnapshot()).resolves.toBeUndefined();

        expect(networthHistory.history).toHaveLength(1);
        // The detail snapshot, written before the maps, still landed
        expect(storageMock.set.mock.calls.some(([key]) => String(key).startsWith('networthDetail_'))).toBe(true);
        storageMock.set.mockReset();
        networthMovers.reset();
    });

    test('disable forgets the maps of the character being left', async () => {
        const { default: networthMovers } = await import('./networth-movers.js');
        await networthMovers.load('char-1');
        networthHistory.disable();
        expect(networthMovers.characterId).toBe(null);
        expect(networthMovers.ready).toBe(false);
    });
});

describe('setting-change markers on history points', () => {
    const TOKEN = '/items/labyrinth_token';
    const LAB = 'networth_includeLabyrinthTokens';

    /** A reading valued under the given labyrinth switch; tokens are valued 0 while it is off */
    const reading = (labOn, { total = 1000, other = 50 } = {}) => {
        const data = fakeNetworthData();
        const tokenValue = labOn ? 400 : 0;
        data.totalNetworth = total + tokenValue + other;
        data.currentAssets.inventory.breakdown = [
            { itemHrid: TOKEN, enhancementLevel: 0, count: 8, value: tokenValue },
            { itemHrid: '/items/milk', enhancementLevel: 0, count: 3, value: other },
        ];
        data.valuation = { [LAB]: labOn, networth_pricingMode: 'ask', 'rule:networth_includeLabyrinthTokens': 2 };
        return data;
    };

    const take = async (data) => {
        networthHistory.networthFeature = { currentData: data };
        vi.advanceTimersByTime(HOUR);
        await networthHistory.takeSnapshot();
        return networthHistory.history.at(-1);
    };

    const fresh = async () => {
        const { default: networthMovers } = await import('./networth-movers.js');
        networthMovers.reset();
        await networthMovers.load('char-1');
        networthHistory.markerState = null;
        return networthMovers;
    };

    test('the first reading only sets the baseline; a later one valued under a changed switch carries the step', async () => {
        await fresh();
        const first = await take(reading(false));
        expect(first.marker).toBeUndefined();
        expect(networthHistory.markerState.settings[LAB]).toBe(false);

        const second = await take(reading(true));
        expect(second.marker.changes).toEqual([{ id: LAB, from: false, to: true, step: 400, stepCounted: 400 }]);
        expect(second.marker.step).toBe(400);
        // The recorded line is the raw one
        expect(second.total).toBe(1450);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(storageMock.set.mock.calls.some(([key]) => key === 'networthMarkerState_char-1')).toBe(true);
    });

    test('a change is marked once: the next reading under the same settings has none', async () => {
        await fresh();
        await take(reading(false));
        await take(reading(true));
        const third = await take(reading(true));
        expect(third.marker).toBeUndefined();
    });

    test('flipped on and off between readings leaves no marker', async () => {
        await fresh();
        await take(reading(false));
        // the switch was on for a while but no reading was taken under it
        const next = await take(reading(false));
        expect(next.marker).toBeUndefined();
    });

    test('a change made while the page was closed is found from the stored state, once', async () => {
        const movers = await fresh();
        const before = await take(reading(false));
        networthHistory.markerState = null;
        storageMock.get.mockImplementation(async (key, store, fallback) =>
            key === 'networthMarkerState_char-1' ? { t: before.t, settings: { [LAB]: false } } : fallback
        );
        networthHistory.markerState = await networthHistory._loadMarkerState('char-1');
        expect(movers.last.t).toBe(before.t);

        const after = await take(reading(true));
        expect(after.marker.step).toBe(400);
        expect((await take(reading(true))).marker).toBeUndefined();
    });

    test('a change another device already marked at a later point is not marked again', async () => {
        await fresh();
        const base = await take(reading(false));
        networthHistory.history.push({
            t: base.t + 1,
            total: 1400,
            marker: { changes: [{ id: LAB, from: false, to: true }], step: 400, unseparated: [], raw: 400 },
        });
        const mine = await take(reading(true));
        expect(mine.marker).toBeUndefined();
    });

    test('without the earlier reading item map the step is not invented', async () => {
        const movers = await fresh();
        await take(reading(false));
        movers.last = null;
        const next = await take(reading(true));
        expect(next.marker.step).toBe(null);
        expect(next.marker.unseparated).toEqual([LAB]);
        expect(next.marker.raw).toBe(400);
    });

    test('an unrelated rise does not enter the step', async () => {
        await fresh();
        await take(reading(false, { other: 50 }));
        const next = await take(reading(true, { other: 900 }));
        expect(next.marker.step).toBe(400);
        expect(next.marker.raw).toBe(400 + 850);
    });

    test('a point with a marker survives the compaction of identical totals', () => {
        const marked = { t: 2, total: 5, marker: { changes: [], step: 0, unseparated: [], raw: 0 } };
        networthHistory.history = [{ t: 1, total: 5 }, marked];
        networthHistory.pushSnapshot({ t: 3, total: 5 });
        expect(networthHistory.history.map((p) => p.t)).toEqual([1, 2, 3]);

        networthHistory.history = [
            { t: 1, total: 5 },
            { t: 2, total: 5 },
        ];
        networthHistory.pushSnapshot({ t: 3, total: 5 });
        expect(networthHistory.history.map((p) => p.t)).toEqual([1, 3]);
    });

    test('readings with the same total but a changing tax are not compacted away', () => {
        networthHistory.history = Array.from({ length: 7 }, (_, i) => ({ t: i + 1, total: 1000, tax: 10 + i }));
        networthHistory.pushSnapshot({ t: 8, total: 1000, tax: 17 });
        expect(networthHistory.history.map((p) => p.t)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

        // The same tax still compacts, and an unstamped reading compares on total as before
        networthHistory.history = [
            { t: 1, total: 1000, tax: 40 },
            { t: 2, total: 1000, tax: 40 },
        ];
        networthHistory.pushSnapshot({ t: 3, total: 1000, tax: 40 });
        expect(networthHistory.history.map((p) => p.t)).toEqual([1, 3]);
        networthHistory.history = [
            { t: 1, total: 1000 },
            { t: 2, total: 1000 },
        ];
        networthHistory.pushSnapshot({ t: 3, total: 1000, tax: 40 });
        expect(networthHistory.history.map((p) => p.t)).toEqual([1, 3]);
    });

    test('growth reads leave the step out and the stored history is not rewritten', () => {
        const now = Date.now();
        networthHistory.history = [
            { t: now - 3 * HOUR, total: 1000 },
            { t: now - 2 * HOUR, total: 1400, marker: { changes: [], step: 400, unseparated: [], raw: 400 } },
            { t: now - HOUR, total: 1450 },
        ];
        expect(networthHistory.recentSeries(24).map((p) => p.total)).toEqual([1000, 1000, 1050]);
        expect(networthHistory.getGrowthHistory().map((p) => p.total)).toEqual([1000, 1000, 1050]);
        expect(networthHistory.history.map((p) => p.total)).toEqual([1000, 1400, 1450]);
    });

    test('pending changes show what moved since the last reading and is not yet marked', async () => {
        await fresh();
        await take(reading(false));
        expect(networthHistory.pendingChanges(reading(true)).map((c) => c.id)).toEqual([LAB]);
        expect(networthHistory.pendingChanges(reading(false))).toEqual([]);
    });

    test('leaving the character forgets the remembered settings', async () => {
        await fresh();
        await take(reading(false));
        networthHistory.disable();
        expect(networthHistory.markerState).toBe(null);
        expect(networthHistory.pendingChanges(reading(true))).toEqual([]);
    });
});

describe('compaction keeps a reading whose money moved between categories', () => {
    const reading = ({ coins, listings = 0, house = 0 }) => ({
        totalNetworth: coins + listings + house,
        coins,
        currentAssets: {
            inventory: { value: coins, breakdown: [] },
            equipped: { value: 0, breakdown: [] },
            listings: { value: listings, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: house, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
    });

    const record = async (readings) => {
        for (const data of readings) {
            vi.advanceTimersByTime(HOUR);
            networthHistory.networthFeature = { currentData: reading(data) };
            await networthHistory.takeSnapshot();
        }
        return networthHistory.history.map((p) => [p.gold, p.listings, p.house]);
    };

    afterEach(() => {
        networthHistory.networthFeature = null;
    });

    test('a buy order placed and cancelled between two equal readings stays in the history', async () => {
        const recorded = await record([{ coins: 900 }, { coins: 100, listings: 800 }, { coins: 900 }]);
        expect(recorded).toEqual([
            [900, 0, 0],
            [100, 800, 0],
            [900, 0, 0],
        ]);
    });

    test('a buy order left open is dated by the first reading that shows it', async () => {
        const open = { coins: 100, listings: 800 };
        const recorded = await record([{ coins: 900 }, open, open, open, open]);
        expect(recorded).toEqual([
            [900, 0, 0],
            [100, 800, 0],
            [100, 800, 0],
        ]);
    });
});
