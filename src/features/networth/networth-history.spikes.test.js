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
