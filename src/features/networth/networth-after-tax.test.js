import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({
    get: vi.fn(async (key, store, fallback) => fallback),
    set: vi.fn(),
    delete: vi.fn(async () => true),
    getMany: vi.fn(async (keys) => new Map(keys.map((key) => [key, null]))),
    getAllKeys: vi.fn(async () => []),
    tryGetAllKeys: vi.fn(async () => []),
    putAll: vi.fn(async () => 0),
    isQuotaExceeded: vi.fn(() => false),
}));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({ default: { getCurrentCharacterId: () => 'char-1' } }));
vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));

const { default: networthHistory, seriesStore } = await import('./networth-history.js');
const { default: networthMovers } = await import('./networth-movers.js');
const { afterTaxSeries } = await import('./networth-after-tax.js');
const { forecastNetworth } = await import('./networth-forecast.js');

const DAY = 24 * 3_600_000;

/** A reading holding 5,000 coins, two 1,000 tradable swords and a 3,000 untradable trophy: 80 of tax */
function reading(extra = {}) {
    return {
        totalNetworth: 10000,
        marketTax: 80,
        coins: 5000,
        countedCoins: 5000,
        excluded: { total: 0, items: [] },
        currentAssets: {
            inventory: { value: 10000, breakdown: [] },
            equipped: { value: 0, breakdown: [] },
            listings: { value: 0, breakdown: [] },
        },
        fixedAssets: {
            houses: { totalCost: 0, breakdown: [] },
            abilities: { totalCost: 0, breakdown: [] },
            abilityBooks: { totalCost: 0, breakdown: [] },
        },
        ...extra,
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-02T12:00:00Z'));
    storageMock.set.mockReset();
    networthHistory.history = [];
    networthHistory.characterId = 'char-1';
    networthHistory.markerState = null;
    networthHistory.networthFeature = null;
    networthMovers.reset();
    seriesStore.forget();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('afterTaxSeries', () => {
    test('takes each stamped point after its own tax', () => {
        const points = [
            { t: 1, total: 1000, tax: 40 },
            { t: 2, total: 2000, tax: 40 },
        ];
        const result = afterTaxSeries(points, points);
        expect(result.basis).toBe('after-tax');
        expect(result.legacyScaled).toBe(false);
        expect(result.points.map((p) => p.total)).toEqual([960, 1960]);
    });

    test('rebases a point recorded before tax by the first stamped share, so the seam has no step', () => {
        const original = [
            { t: 1, total: 1000 },
            { t: 2, total: 1100 },
            { t: 3, total: 1210, tax: 48.4 },
        ];
        const result = afterTaxSeries(original, original);
        expect(result.legacyScaled).toBe(true);
        const totals = result.points.map((p) => p.total);
        // A constant 4% share: every daily change is what it was gross
        expect(totals[1] / totals[0]).toBeCloseTo(1.1, 10);
        expect(totals[2] / totals[1]).toBeCloseTo(1.1, 10);
    });

    test('with no stamped point it uses the live share, and without that stays gross and says so', () => {
        const points = [{ t: 1, total: 1000 }];
        expect(afterTaxSeries(points, points, 0.04).points[0].total).toBeCloseTo(960, 10);
        const gross = afterTaxSeries(points, points, null);
        expect(gross.basis).toBe('gross');
        expect(gross.points[0].total).toBe(1000);
    });

    test('a point whose total is zero carries no share and is not read as untaxed', () => {
        const points = [
            { t: 1, total: 0, tax: 0 },
            { t: 2, total: 1000, tax: 40 },
        ];
        expect(afterTaxSeries(points, points).points.map((p) => p.total)).toEqual([0, 960]);
    });
});

describe('a snapshot records the tax its total would owe', () => {
    test('coins and an untradable item add none: 80 on a 10,000 total of coins, swords and a trophy', async () => {
        networthHistory.networthFeature = { currentData: reading() };
        await networthHistory.takeSnapshot();

        const point = networthHistory.history.at(-1);
        expect(point.total).toBe(10000);
        expect(point.tax).toBe(80);
    });

    test('no figure from the calculator means no stamp, not a stamp of zero', async () => {
        const data = reading();
        delete data.marketTax;
        networthHistory.networthFeature = { currentData: data };
        await networthHistory.takeSnapshot();

        expect('tax' in networthHistory.history.at(-1)).toBe(false);
    });
});

describe('the forecast series', () => {
    const run = (count, taxFor) =>
        Array.from({ length: count }, (_, i) => {
            const total = Math.round(1000 * 1.02 ** i);
            const point = { t: Date.now() - (count - i) * DAY, total };
            return taxFor ? { ...point, tax: Math.round(taxFor * total) } : point;
        });

    test('ends on the after-tax level, which is what the forecast starts from', () => {
        networthHistory.history = run(40, 0.04);
        const last = networthHistory.history.at(-1);
        const series = networthHistory.getForecastSeries();

        expect(series.basis).toBe('after-tax');
        expect(series.points.at(-1).total).toBeCloseTo(last.total - last.tax, 6);
        const forecast = forecastNetworth(series.points, { days: 30, seed: 3 });
        expect(forecast.status).toBe('complete');
        expect(forecast.fan.p50[0]).toBeCloseTo(last.total - last.tax, 6);
    });

    test('a history recorded before tax is rebased: growth matches the gross series, level is after tax', () => {
        const stamped = run(40, 0.04);
        networthHistory.history = stamped.map((point, i) => (i < 20 ? { t: point.t, total: point.total } : point));
        const series = networthHistory.getForecastSeries();

        expect(series.legacyScaled).toBe(true);
        const grossFan = forecastNetworth(stamped, { days: 30, seed: 3 });
        const taxedFan = forecastNetworth(series.points, { days: 30, seed: 3 });
        // No step at the seam: the drift is the gross drift, to rounding of the stored integers
        expect(taxedFan.medianDailyGrowthPercent).toBeCloseTo(grossFan.medianDailyGrowthPercent, 1);
        // Read unrebased, the 4% drop at the seam would have been counted as a loss
        const mixed = stamped.map((point, i) => ({ ...point, total: i < 20 ? point.total : point.total - point.tax }));
        expect(forecastNetworth(mixed, { days: 30, seed: 3 }).medianDailyGrowthPercent).not.toBeCloseTo(
            grossFan.medianDailyGrowthPercent,
            1
        );
    });

    test('before any reading has a tax stamp, the live reading supplies the share', () => {
        networthHistory.history = run(40, null);
        networthHistory.networthFeature = { currentData: reading() };
        const series = networthHistory.getForecastSeries();

        expect(series.basis).toBe('after-tax');
        expect(series.points.at(-1).total).toBeCloseTo(networthHistory.history.at(-1).total * (1 - 0.008), 6);
    });
});

describe('a block of points with no stamp between stamped ones', () => {
    const DAY_MS = 24 * 3_600_000;
    // A: 3.5% share; three points from an older build; B: 2% share
    const original = [
        { t: 0, total: 1000, tax: 35 },
        { t: DAY_MS, total: 1000 },
        { t: 2 * DAY_MS, total: 1000 },
        { t: 3 * DAY_MS, total: 1000 },
        { t: 4 * DAY_MS, total: 1000, tax: 20 },
    ];

    test('has no step at either edge: gross flat means after-tax moves only by the share change, evenly', () => {
        const totals = afterTaxSeries(original, original).points.map((p) => p.total);
        const steps = totals.slice(1).map((total, i) => total - totals[i]);
        // 3.5% to 2% over four days: 3.75 a day, the same each day, none concentrated at an edge
        for (const step of steps) expect(step).toBeCloseTo(3.75, 8);
    });

    test('points before the first stamp take the first share, after the last the last', () => {
        const edge = [
            { t: 1, total: 1000 },
            { t: 2, total: 1000, tax: 35 },
            { t: 3, total: 1000, tax: 20 },
            { t: 4, total: 1000 },
        ];
        expect(afterTaxSeries(edge, edge).points.map((p) => p.total)).toEqual([965, 965, 980, 980]);
    });
});

describe('turning "Ability books as inventory" on or off', () => {
    const books = (to, taxStep) => ({
        changes: [{ id: 'networth_abilityBooksAsInventory', from: !to, to, step: 0, stepCounted: 0, taxStep }],
        step: 0,
        stepCounted: 0,
        unseparated: [],
        raw: 0,
    });

    test('leaves no step in the after-tax line: the books tax it adds is taken back out', () => {
        // Gross flat at 10,000; the switch adds 40 of tax (1,000 of books at 4%) at t=2
        const history = [
            { t: 1, total: 10000, tax: 80 },
            { t: 2, total: 10000, tax: 120, marker: books(true, 40) },
            { t: 3, total: 10000, tax: 120 },
        ];
        const totals = afterTaxSeries(history, history).points.map((p) => p.total);
        expect(totals).toEqual([9920, 9920, 9920]);
    });

    test('turning it back off takes the tax off again without a step', () => {
        const history = [
            { t: 1, total: 10000, tax: 120 },
            { t: 2, total: 10000, tax: 80, marker: books(false, -40) },
        ];
        expect(afterTaxSeries(history, history).points.map((p) => p.total)).toEqual([9880, 9880]);
    });

    test("another device's marking of the same change within the window counts once", () => {
        const history = [
            { t: 1, total: 10000, tax: 80 },
            { t: 2, total: 10000, tax: 120, marker: books(true, 40) },
            { t: 3, total: 10000, tax: 120, marker: books(true, 40) },
        ];
        expect(afterTaxSeries(history, history).points.map((p) => p.total)).toEqual([9920, 9920, 9920]);
    });
});
