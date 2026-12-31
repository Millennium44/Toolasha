/**
 * Readings no balance can explain: one taken before the game's value map arrived is not recorded as if certain,
 * and one already in the history is left out of what is shown while staying in storage.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        get: vi.fn(async (key, store, fallback) => fallback),
        set: vi.fn(async () => true),
        delete: vi.fn(async () => true),
        getMany: vi.fn(async () => new Map()),
        getAllKeys: vi.fn(async () => []),
        tryGetAllKeys: vi.fn(async () => []),
        tryGet: vi.fn(async () => ({ found: false, value: null })),
        putAll: vi.fn(async () => 0),
        isQuotaExceeded: () => false,
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char-1' } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
vi.mock('./networth-exclusions.js', () => ({ initExclusions: vi.fn(async () => {}) }));

const { default: networthHistory } = await import('./networth-history.js');
const { withoutHouseSpikes } = await import('./networth-house-spikes.js');

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-26T12:00:00Z');
const REAL = 4_535_312_791_696_044;
/** The figure the test character's All-Time High showed */
const SPIKE = 1.470909649e22;

const at = (hoursAgo, total, extra = {}) => ({ t: NOW - hoursAgo * HOUR, total, ...extra });
const shown = (points) => {
    networthHistory.history = points;
    return networthHistory.getHistory().map((point) => point.total);
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    networthHistory.history = [];
    networthHistory.detailHistory = [];
    networthHistory.characterId = 'char-1';
    networthHistory._containerSkips = 0;
});

afterEach(() => {
    networthHistory.disable();
    vi.useRealTimers();
});

describe('a price fault already in the history', () => {
    test('is left out of what is read, and stays stored', () => {
        expect(shown([at(4, REAL), at(3, SPIKE), at(2, REAL + 5)])).toEqual([REAL, REAL + 5]);
        expect(networthHistory.history).toHaveLength(3);
        expect(networthHistory.hiddenReadings()).toBe(1);
        expect(networthHistory.getGrowthHistory()).toHaveLength(2);
        expect(networthHistory.getForecastHistory()).toHaveLength(2);
        expect(networthHistory.recentSeries(24)).toHaveLength(2);
    });

    test('several in a row, and two separate ones, all go', () => {
        expect(shown([at(9, REAL), at(8, SPIKE), at(7, SPIKE / 2), at(6, REAL), at(5, SPIKE), at(4, REAL)])).toEqual([
            REAL,
            REAL,
            REAL,
        ]);
    });

    test('a long absence before it does not hide the fault', () => {
        expect(shown([at(900, REAL), at(3, SPIKE), at(2, REAL)])).toEqual([REAL, REAL]);
    });
});

describe('a real balance is never left out', () => {
    test.each([
        ['a rise that stayed', [at(4, 1e9), at(3, 5e11), at(2, 5e11), at(1, 6e11)]],
        ['the newest reading', [at(4, REAL), at(3, SPIKE)]],
        ['the oldest reading', [at(4, SPIKE), at(3, REAL)]],
        ['a balance held longer than two days', [at(100, 1e9), at(99, 5e11), at(50, 5e11), at(2, 1e9)]],
        ['a rise under a hundredfold', [at(4, 1e10), at(3, 9.9e11), at(2, 1e10)]],
        ['a fall that is not back near where it was', [at(4, 1e9), at(3, 1e12), at(2, 5e10)]],
        ['a dip', [at(4, REAL), at(3, 1e9), at(2, REAL)]],
        ['a reading between two faulty low ones', [at(5, REAL), at(4, 1e9), at(3, REAL), at(2, 1e9), at(1, REAL)]],
        ['a small new character', [at(4, 1000), at(3, 900_000), at(2, 1000)]],
        ['no reading before it but zero', [at(4, 0), at(3, 5e11), at(2, 1e9)]],
        ['a setting change on it', [at(4, REAL), at(3, SPIKE, { marker: { changes: [] } }), at(2, REAL)]],
        ['a setting change after it', [at(4, REAL), at(3, SPIKE), at(2, REAL, { marker: { changes: [] } })]],
    ])('%s', (_name, points) => {
        networthHistory.history = points;
        expect(networthHistory.getHistory()).toBe(points);
        expect(networthHistory.hiddenReadings()).toBe(0);
    });
});

describe('a house valued far too high for some hours', () => {
    /** Live, 2026-12-30 06:27, 07:27, 08:27 and 09:27: only the house was wrong */
    const LIVE = [
        [1_120_991_703, 19_797_872_934],
        [2_398_599_132, 21_008_567_701],
        [12_469_216_722, 31_064_701_485],
        [1_113_107_467, 19_708_613_950],
    ];
    const live = () =>
        LIVE.map(([house, total], i) => ({
            ...at(8 - i, total, { house, nonExcluded: total - 5, gold: 1_019_000_000 }),
        }));

    test('both hours read with the house beside them, and the All-Time High is right again', () => {
        const stored = live();
        const before = JSON.stringify(stored);
        networthHistory.history = stored;
        const read = networthHistory.getHistory();
        const over = LIVE[2][0] - LIVE[0][0];
        expect(read.map((point) => point.house)).toEqual([LIVE[0][0], LIVE[0][0], LIVE[0][0], LIVE[3][0]]);
        expect(read[2]).toEqual({
            ...stored[2],
            house: LIVE[0][0],
            total: LIVE[2][1] - over,
            nonExcluded: LIVE[2][1] - 5 - over,
        });
        expect(Math.max(...read.map((point) => point.total))).toBeLessThan(19_800_000_000);
        // The gold panel sets it against day records that hold the house as it was
        expect(networthHistory.recordedHistory()).toBe(stored);
        // Every point is still there, and storage holds them as they were
        expect(networthHistory.hiddenReadings()).toBe(0);
        expect(JSON.stringify(networthHistory.history)).toBe(before);
        networthHistory.history = read;
        expect(networthHistory.getHistory()).toBe(read);
    });

    test('a pull from a device holding the same readings, or some this one lacks, reads the same', () => {
        const points = live();
        networthHistory.history = [points[0], points[1], points[3]];
        networthHistory._adoptPulled('char-1', live(), []);
        const read = networthHistory.getHistory();
        expect(read).toHaveLength(4);
        expect(read.slice(0, 3).map((point) => point.house)).toEqual(Array(3).fill(LIVE[0][0]));
        networthHistory._adoptPulled('char-1', live(), []);
        expect(networthHistory.getHistory()).toEqual(read);
    });

    test('the item detail of such an hour holds the rooms of the last good one', () => {
        networthHistory.history = live();
        const items = (value) => ({
            '/items/milk:0': { count: 1, value: 7 },
            'house:/house_rooms/gym': { count: 8, value },
        });
        networthHistory.detailHistory = live().map(({ t, house }) => ({ t, items: items(house) }));
        expect(networthHistory.getDetailSnapshot(live()[2].t).items).toEqual(items(LIVE[0][0]));
        expect(networthHistory.getDetailSnapshot(live()[3].t).items).toEqual(items(LIVE[3][0]));
    });

    const house = (hoursAgo, value, total = 1e10 + value, extra = {}) =>
        at(hoursAgo, total, { house: value, ...extra });
    const marker = { marker: { changes: [] } };
    test.each([
        ['an upgrade that stays', [house(5, 1e9), house(4, 2e9), house(3, 2e9), house(2, 2.1e9)]],
        ['a slow rise', [house(5, 1e9), house(4, 1.3e9), house(3, 1.7e9), house(2, 2.2e9)]],
        ['a rise that is back a day later', [house(40, 1e9), house(39, 2e9), house(15, 2e9), house(14, 1e9)]],
        ['a small spike', [house(4, 1e9), house(3, 1.4e9), house(2, 1e9)]],
        ['back at another level', [house(4, 1e9), house(3, 9e9), house(2, 1.5e9)]],
        ['the newest reading', [house(4, 1e9), house(3, 9e9)]],
        ['a dip', [house(5, 1e9), house(4, 1e8), house(3, 1e9), house(2, 1e8), house(1, 1e9)]],
        [
            'a room put back in and out: the total never moved',
            [house(4, 1e9, 2e10), house(3, 9e9, 2e10), house(2, 1e9, 2e10)],
        ],
        ['a setting change on it', [house(4, 1e9), house(3, 9e9, 19e9, marker), house(2, 1e9)]],
        ['a setting change after it', [house(4, 1e9), house(3, 9e9), house(2, 1e9, 11e9, marker)]],
        ['the houses left out', [house(4, 0), house(3, 9e9), house(2, 0)]],
        ['an entry that is no reading', [house(4, 1e9), null, house(2, 1e9)]],
        ['readings without a house', [at(4, 1e9), at(3, 3e9), at(2, 1e9)]],
    ])('%s is left alone', (_name, points) => {
        expect(withoutHouseSpikes(points)).toBe(points);
    });
});

describe('a reading priced before the value map arrived', () => {
    const reading = (total, marketValuesMissing) => ({
        totalNetworth: total,
        marketValuesMissing,
        coins: 0,
        currentAssets: {
            inventory: { value: total, breakdown: [] },
            equipped: { value: 0, breakdown: [] },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
    });
    const take = (data, hourly = true) => {
        networthHistory.networthFeature = { currentData: data };
        return networthHistory.takeSnapshot(false, hourly);
    };

    test('is not recorded; the next one with the map is', async () => {
        await take(reading(SPIKE, true), false);
        await take(reading(SPIKE, true));
        expect(networthHistory.history).toEqual([]);
        await take(reading(REAL, false));
        expect(networthHistory.history.map((point) => point.total)).toEqual([REAL]);
    });

    test('is not recorded however many hours the map takes', async () => {
        for (let hour = 0; hour < 6; hour += 1) await take(reading(SPIKE, true));
        expect(networthHistory.history).toEqual([]);
        await take(reading(REAL, false));
        expect(networthHistory.history).toHaveLength(1);
    });
});

describe('a switch between the test server prices and the live ones', () => {
    const HOURS_A_DAY = 24;
    const reading = (total, live) => ({
        totalNetworth: total,
        coins: 0,
        valuation: { networth_pricingMode: 'ask', ...(live === undefined ? {} : { pricing_useLivePrices: live }) },
        currentAssets: {
            inventory: { value: total, breakdown: [] },
            equipped: { value: 0, breakdown: [] },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
    });
    /** One reading a day, 1% up each day in the prices then in use */
    const days = async (count, live, from) => {
        for (let day = 0; day < count; day += 1) {
            vi.advanceTimersByTime(HOURS_A_DAY * HOUR);
            networthHistory.networthFeature = { currentData: reading(from * 1.01 ** day, live) };
            await networthHistory.takeSnapshot(false, true);
        }
    };

    beforeEach(() => {
        networthHistory.markerState = null;
    });

    test('is marked where it happened, both ways, and nowhere else', async () => {
        await days(2, true, 5e15);
        await days(2, false, 5e18);
        await days(2, true, 5e15);
        const marked = networthHistory.history.map((point) => point.marker?.changes ?? null);
        expect(marked).toEqual([
            null,
            null,
            [{ id: 'pricing_useLivePrices', from: true, to: false }],
            null,
            [{ id: 'pricing_useLivePrices', from: false, to: true }],
            null,
        ]);
    });

    test('a reading stored before the source was kept marks nothing', async () => {
        await days(1, undefined, 5e15);
        await days(1, false, 5e15);
        expect(networthHistory.history.some((point) => point.marker)).toBe(false);
    });

    test('the forecast reads the pace on each side and not the switch', async () => {
        await days(6, true, 5e15);
        await days(6, false, 5e18);
        await days(6, true, 5.1e15);
        const points = networthHistory.getForecastSeries().points;
        expect(points.at(-1).total).toBeCloseTo(networthHistory.history.at(-1).total, -3);
        const moves = points.slice(1).map((point, i) => point.total / points[i].total);
        // 1% a day, and nothing over the two switches
        expect(moves.filter((move) => Math.abs(move - 1.01) < 1e-6)).toHaveLength(15);
        expect(moves.filter((move) => Math.abs(move - 1) < 1e-6)).toHaveLength(2);
        // The record itself is as it was read
        expect(networthHistory.history[6].total).toBe(5e18);
    });
});
