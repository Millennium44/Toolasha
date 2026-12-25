import { describe, test, expect } from 'vitest';

import {
    filterWindow,
    snapPriceTier,
    weightedMedianPrice,
    splitBuySellVolume,
    computeMarketStats,
    computeAllWindows,
    trimTrailingZeros,
    STAT_WINDOWS_DAYS,
} from './market-volume-stats-math.js';

describe('filterWindow', () => {
    test('keeps only rows within the trailing N days of `now`', () => {
        const now = 10 * 24 * 60 * 60 * 1000; // day 10, in ms
        const rows = [
            { time: 9.5 * 86400 }, // 0.5 days ago
            { time: 6 * 86400 }, // 4 days ago
            { time: 1 * 86400 }, // 9 days ago
        ];
        expect(filterWindow(rows, 1, now)).toHaveLength(1);
        expect(filterWindow(rows, 5, now)).toHaveLength(2);
        expect(filterWindow(rows, 30, now)).toHaveLength(3);
    });

    test('drops rows with no numeric time and tolerates a non-array input', () => {
        expect(filterWindow([{ time: 'x' }, {}], 1)).toEqual([]);
        expect(filterWindow(null, 1)).toEqual([]);
        expect(filterWindow(undefined, 1)).toEqual([]);
    });
});

describe('snapPriceTier', () => {
    test('snaps down to the ladder step at or below the price', () => {
        expect(snapPriceTier(1234, 'down')).toBe(1230);
        expect(snapPriceTier(100, 'down')).toBe(100);
    });

    test('snaps up to the ladder step at or above the price, unchanged when already on it', () => {
        expect(snapPriceTier(1231, 'up')).toBe(1235);
        expect(snapPriceTier(120, 'up')).toBe(120);
    });

    test('a fractional price, such as a mooket I midpoint, never snaps up to below itself', () => {
        expect(snapPriceTier(3.5, 'up')).toBe(4);
        expect(snapPriceTier(163.5, 'up')).toBe(164);
        expect(snapPriceTier(163.5, 'down')).toBe(163);
        expect(snapPriceTier(1000.5, 'up', 5)).toBe(1020);

        const rows = [3.5, 3.5, 3].map((p, i) => ({ a: 4, b: 3, p, v: 0, time: 3600 * i }));
        const stats = computeMarketStats(rows);
        expect(stats.maxPrice).toBe(4);
        expect(stats.maxPrice).toBeGreaterThanOrEqual(stats.avgPrice);
    });

    test('non-positive or non-finite input is 0; 1 and below round up to 2', () => {
        expect(snapPriceTier(0, 'down')).toBe(0);
        expect(snapPriceTier(-5, 'up')).toBe(0);
        expect(snapPriceTier(NaN, 'up')).toBe(0);
        expect(snapPriceTier(1, 'down')).toBe(2);
    });
});

describe('weightedMedianPrice', () => {
    test('finds the price at which half the traded volume has accumulated', () => {
        const rows = [
            { p: 100, v: 10 },
            { p: 120, v: 5 },
        ];
        // sorted: [100 x10, 120 x5], total 15, half 7.5, cumulative hits 10 >= 7.5 at price 100
        expect(weightedMedianPrice(rows)).toBe(100);
    });

    test('excludes rows with a non-positive price or volume', () => {
        const rows = [
            { p: -1, v: 10 },
            { p: 100, v: 0 },
            { p: 50, v: 3 },
        ];
        expect(weightedMedianPrice(rows)).toBe(50);
    });

    test('0 with nothing priced', () => {
        expect(weightedMedianPrice([])).toBe(0);
        expect(weightedMedianPrice([{ p: -1, v: 5 }])).toBe(0);
    });
});

describe('splitBuySellVolume - rows with no price', () => {
    test('a volume-only row (p -1) after a quoted hour is split evenly, not sold wholesale', () => {
        const rows = [
            { a: 100, b: 90, p: 95, v: null, time: 10 * 3600 + 10 },
            { a: -1, b: -1, p: -1, v: 50, time: 11 * 3600 + 10 },
        ];
        expect(splitBuySellVolume(rows)).toEqual({ buyVolume: 25, sellVolume: 25 });
    });

    test('a row priced 0 with a quoted bid is not counted as sold', () => {
        const rows = [{ a: 100, b: 90, p: 0, v: 7, time: 10 * 3600 }];
        expect(splitBuySellVolume(rows)).toEqual({ buyVolume: 4, sellVolume: 4 });
    });
});

describe('computeMarketStats - a side nobody quoted', () => {
    const hour = 100000;

    test.each([
        ['no bid and no hour before', [{ a: 110, b: -1, p: 100, v: 10, time: hour * 3600 }]],
        ['no ask and no hour before', [{ a: -1, b: 90, p: 100, v: 10, time: hour * 3600 }]],
        [
            'no bid this hour or the hour before',
            [
                { a: 110, b: 0, p: 0, v: 0, time: (hour - 1) * 3600 },
                { a: 110, b: 0, p: 100, v: 10, time: hour * 3600 },
            ],
        ],
    ])('%s splits evenly', (_name, rows) => {
        const { buyVolume, sellVolume } = computeMarketStats(rows);
        expect({ buyVolume, sellVolume }).toEqual({ buyVolume: 5, sellVolume: 5 });
    });

    test('a price at the quoted ask is still bought with no bid', () => {
        const stats = computeMarketStats([{ a: 110, b: -1, p: 110, v: 10, time: hour * 3600 }]);
        expect(stats.buyVolume).toBe(10);
        expect(stats.sellVolume).toBe(0);
    });
});

describe('splitBuySellVolume — golden test against the source formulas', () => {
    // Reproduces processMarketData's L2288-2370 hourly heuristic by hand, for
    // one hour with two rows and no previous hour (so last* falls back to cur*):
    //   row1 p=100, v=10: not >= avgAsk(110), not <= avgBid(90) -> split
    //     avgRange = ((110-90)+(110-90))/2 = 20 > 0
    //     minBid=90, maxAsk=110, actualRange=20, buyRatio=(100-90)/20=0.5
    //     -> buy += 5, sell += 5
    //   row2 p=120, v=5: p >= avgAsk(110) -> all buy: buy += 5
    // totals: buy = 10, sell = 5
    const hour = 100000;
    const rows = [
        { a: 110, b: 90, p: 100, v: 10, time: hour * 3600 },
        { a: 110, b: 90, p: 120, v: 5, time: hour * 3600 + 10 },
    ];

    test('matches the hand-computed split', () => {
        expect(splitBuySellVolume(rows)).toEqual({ buyVolume: 10, sellVolume: 5 });
    });

    test('a row at or above either hour’s mean ask counts entirely as bought', () => {
        const result = splitBuySellVolume([{ a: 100, b: 80, p: 100, v: 7, time: hour * 3600 }]);
        expect(result).toEqual({ buyVolume: 7, sellVolume: 0 });
    });

    test('a row at or below either hour’s mean bid counts entirely as sold', () => {
        const result = splitBuySellVolume([{ a: 100, b: 80, p: 80, v: 7, time: hour * 3600 }]);
        expect(result).toEqual({ buyVolume: 0, sellVolume: 7 });
    });

    test('no ask or bid quoted at all splits the row 50/50', () => {
        const result = splitBuySellVolume([{ a: 0, b: 0, p: 90, v: 9, time: hour * 3600 }]);
        // 4.5/4.5, each rounded independently (JS rounds .5 up) -> 5/5
        expect(result).toEqual({ buyVolume: 5, sellVolume: 5 });
    });

    test('a gap in the history does not judge a trade by quotes from days before', () => {
        const later = { a: 220, b: 180, p: 200, v: 40, time: (hour + 72) * 3600 };
        // Three days earlier the item cost half as much: its asks would call every later trade bought
        const old = { a: 110, b: 90, p: 100, v: 0, time: hour * 3600 };
        expect(splitBuySellVolume([old, later])).toEqual({ buyVolume: 20, sellVolume: 20 });
        // The hour right before still counts
        const near = { ...old, time: (hour + 71) * 3600 };
        expect(splitBuySellVolume([near, later])).toEqual({ buyVolume: 40, sellVolume: 0 });
    });

    test('an hour quoted on one side only takes the other side from the hour before, not a price of 0', () => {
        const before = { a: 120, b: 100, p: 110, v: 0, time: (hour - 1) * 3600 };
        const at = (row) => splitBuySellVolume([before, { p: 105, v: 40, time: hour * 3600, ...row }]);
        const both = { buyVolume: 10, sellVolume: 30 };
        expect(at({ a: 120, b: 100 })).toEqual(both);
        expect(at({ a: 120, b: -1 })).toEqual(both);
        expect(at({ a: -1, b: 100 })).toEqual(both);
    });

    test('zero volume rows and rows with no time contribute nothing', () => {
        expect(splitBuySellVolume([{ a: 110, b: 90, p: 100, v: 0, time: hour * 3600 }])).toEqual({
            buyVolume: 0,
            sellVolume: 0,
        });
        expect(splitBuySellVolume([{ a: 110, b: 90, p: 100, v: 5 }])).toEqual({ buyVolume: 0, sellVolume: 0 });
        expect(splitBuySellVolume([])).toEqual({ buyVolume: 0, sellVolume: 0 });
    });
});

describe('computeMarketStats — golden test against the source formulas', () => {
    const hour = 100000;
    const rows = [
        { a: 110, b: 90, p: 100, v: 10, time: hour * 3600 },
        { a: 110, b: 90, p: 120, v: 5, time: hour * 3600 + 10 },
    ];

    test('volume, average, median, min/max and buy/sell all match hand computation', () => {
        const stats = computeMarketStats(rows);
        expect(stats.volume).toBe(15);
        expect(stats.avgPrice).toBeCloseTo(1600 / 15, 10); // (100*10 + 120*5) / 15
        expect(stats.medianPrice).toBe(100);
        expect(stats.buyVolume).toBe(10);
        expect(stats.sellVolume).toBe(5);
        expect(stats.minPrice).toBe(100); // priceIncrement(100) == 1, already on the ladder
        expect(stats.maxPrice).toBe(120); // priceIncrement(120) == 1, already on the ladder
    });

    test('rows with a non-positive price are excluded from average and median, but still count toward volume', () => {
        const withGap = [...rows, { a: -1, b: -1, p: -1, v: 100, time: hour * 3600 + 20 }];
        const stats = computeMarketStats(withGap);
        expect(stats.volume).toBe(115); // 15 + 100, unlike the source, which would also drag the average down
        expect(stats.avgPrice).toBeCloseTo(1600 / 15, 10); // unaffected by the unpriced row
    });

    test('an hour with volume -1 (none recorded) takes nothing off the total', () => {
        const none = { a: 110, b: 90, p: 100, v: -1, time: hour * 3600 + 20 };
        expect(computeMarketStats([...rows, none, none]).volume).toBe(15);
        expect(computeMarketStats([none]).volume).toBe(0);
        expect(computeMarketStats([...rows, none], 0, { volumeMerged: true }).volume).toBe(15);
    });

    test('an empty window is all zeros', () => {
        expect(computeMarketStats([])).toEqual({
            hasData: false,
            hasTrades: false,
            volume: 0,
            avgPrice: 0,
            medianPrice: 0,
            buyVolume: 0,
            sellVolume: 0,
            minPrice: 0,
            maxPrice: 0,
        });
    });

    test('tolerates a non-array input', () => {
        expect(computeMarketStats(null).volume).toBe(0);
    });

    describe('rows with ask/bid but no trades (p and v both 0 on every row)', () => {
        // The live shape a September 2026 probe found for an equipment order
        // book nobody traded in the window: `/items/furious_spear` level 10
        // returned 120 rows shaped like `{a: 626000000, b: 606000000, p: 0, v:
        // 0, time}` — the pool still sights the ask/bid, it just has no trade
        // to report.
        const untradedRows = [
            { a: 620_000_000, b: 600_000_000, p: 0, v: 0, time: hour * 3600 },
            { a: 630_000_000, b: 610_000_000, p: 0, v: 0, time: hour * 3600 + 10 },
        ];

        test('hasData is true and hasTrades is false', () => {
            const stats = computeMarketStats(untradedRows);
            expect(stats.hasData).toBe(true);
            expect(stats.hasTrades).toBe(false);
        });

        test('average and median fall back to the mean ask/bid midpoint', () => {
            const stats = computeMarketStats(untradedRows);
            const meanAsk = (620_000_000 + 630_000_000) / 2;
            const meanBid = (600_000_000 + 610_000_000) / 2;
            const mid = (meanAsk + meanBid) / 2;
            expect(stats.avgPrice).toBeCloseTo(mid, 5);
            expect(stats.medianPrice).toBeCloseTo(mid, 5);
        });

        test('min/max are not manufactured from ask/bid — NaN, not a fabricated range', () => {
            const stats = computeMarketStats(untradedRows);
            expect(stats.minPrice).toBeNaN();
            expect(stats.maxPrice).toBeNaN();
        });

        test('volume and buy/sell stay 0, not fallback values', () => {
            const stats = computeMarketStats(untradedRows);
            expect(stats.volume).toBe(0);
            expect(stats.buyVolume).toBe(0);
            expect(stats.sellVolume).toBe(0);
        });

        test('a window with no ask/bid quoted either has no fallback price (NaN, not 0 read as real)', () => {
            const stats = computeMarketStats([{ a: 0, b: 0, p: 0, v: 0, time: hour * 3600 }]);
            expect(stats.hasData).toBe(true);
            expect(stats.hasTrades).toBe(false);
            expect(stats.avgPrice).toBeNaN();
            expect(stats.medianPrice).toBeNaN();
        });

        test('a traded item is unaffected: hasTrades is true and min/max are the real trade range', () => {
            const stats = computeMarketStats(rows);
            expect(stats.hasData).toBe(true);
            expect(stats.hasTrades).toBe(true);
            expect(stats.minPrice).toBe(100);
            expect(stats.maxPrice).toBe(120);
        });
    });
});

describe('computeAllWindows', () => {
    test('produces one entry per STAT_WINDOWS_DAYS window, filtered from one row set', () => {
        const nowSeconds = 10 * 86400; // day 10, in seconds
        const nowMs = nowSeconds * 1000;
        const rows = [
            { a: 110, b: 90, p: 100, v: 10, time: nowSeconds - 3600 }, // 1h ago
            { a: 110, b: 90, p: 100, v: 5, time: nowSeconds - 4 * 86400 }, // 4 days ago
        ];
        const windows = computeAllWindows(rows, nowMs);
        expect(windows.map((w) => w.days)).toEqual(STAT_WINDOWS_DAYS);
        expect(windows.find((w) => w.days === 1).stats.volume).toBe(10);
        expect(windows.find((w) => w.days === 3).stats.volume).toBe(10);
        expect(windows.find((w) => w.days === 5).stats.volume).toBe(15);
    });
});

describe('trimTrailingZeros', () => {
    test('trims a trailing fractional zero run, and the decimal point if nothing is left', () => {
        expect(trimTrailingZeros('558.10K')).toBe('558.1K');
        expect(trimTrailingZeros('558.00K')).toBe('558K');
        expect(trimTrailingZeros('10.92K')).toBe('10.92K');
        expect(trimTrailingZeros('100')).toBe('100');
    });

    test('passes non-strings through unchanged', () => {
        expect(trimTrailingZeros(null)).toBe(null);
    });
});

describe('snapPriceTier on the September 2026 bins', () => {
    // getBinnedPrice(price, roundUp, enhLevel) from the test-server client
    test('snaps to the new bins, down or up, the way getBinnedPrice does', () => {
        expect(snapPriceTier(1003, 'down')).toBe(1000);
        expect(snapPriceTier(1003, 'up')).toBe(1004);
        expect(snapPriceTier(1004, 'up')).toBe(1004);
        expect(snapPriceTier(123456, 'down')).toBe(123000);
        expect(snapPriceTier(123456, 'up')).toBe(123500);
        expect(snapPriceTier(1, 'down')).toBe(2);
    });

    test('an enhanced item snaps to its wider bins', () => {
        expect(snapPriceTier(1003, 'down', 3)).toBe(1000);
        expect(snapPriceTier(1003, 'up', 3)).toBe(1020);
        expect(snapPriceTier(123456, 'up', 1)).toBe(125000);
        expect(snapPriceTier(850, 'up', 1)).toBe(860);
    });

    test('computeAllWindows threads the level to the min/max snap', () => {
        const now = 10 * 86400 * 1000;
        const rows = [
            { time: 10 * 86400 - 60, p: 1003, v: 1, a: 1003, b: 1003 },
            { time: 10 * 86400 - 60, p: 1017, v: 1, a: 1017, b: 1017 },
        ];
        const [plain] = computeAllWindows(rows, now);
        const [enhanced] = computeAllWindows(rows, now, 2);
        expect([plain.stats.minPrice, plain.stats.maxPrice]).toEqual([1000, 1020]);
        expect([enhanced.stats.minPrice, enhanced.stats.maxPrice]).toEqual([1000, 1020]);
        const [wide] = computeAllWindows([{ ...rows[0], p: 1021 }], now, 2);
        expect([wide.stats.minPrice, wide.stats.maxPrice]).toEqual([1020, 1040]);
    });
});

describe('snapPriceTier with off-grid (pre-patch) prices', () => {
    test('snaps an old-ladder price onto the new bins', () => {
        expect(snapPriceTier(1005, 'down')).toBe(1004);
        expect(snapPriceTier(1005, 'up')).toBe(1008);
        expect(snapPriceTier(44700, 'down')).toBe(44640);
        expect(snapPriceTier(44700, 'up')).toBe(44800);
    });
});

describe('computeAllWindows with merged volume (mooket I prices, mooket II volume)', () => {
    const NOW = 1_800_000_000_000;
    const at = (hoursAgo) => Math.floor(NOW / 1000) - hoursAgo * 3600;
    // Mooket I rows with different prices, volume attached to one row per hour: a reading only in an old hour
    // (4 days back), and null rows (no reading) inside the 1d and 3d windows
    const merged = [
        { a: 110, b: 90, p: 100, v: null, time: at(2) },
        { a: 310, b: 290, p: 300, v: null, time: at(3) },
        { a: 210, b: 190, p: 200, v: null, time: at(40) },
        { a: 120, b: 100, p: 110, v: 9, time: at(96) },
    ];
    const plain = merged.map((row) => ({ ...row, v: 0 }));
    const options = { volumeMerged: true };

    test('a window with no reading has null volume, never 0; one with a reading sums only readings', () => {
        const [d1, d3, d5] = computeAllWindows(merged, NOW, 0, options).map((entry) => entry.stats);
        expect(d1.volume).toBeNull();
        expect(d3.volume).toBeNull();
        expect(d5.volume).toBe(9);
        expect(d1.hasData).toBe(true);
    });

    test('a null reading inside a window next to a real one is skipped, not counted as 0', () => {
        const rows = [
            { a: 2, b: 1, p: 2, v: 5, time: at(1) },
            { a: 2, b: 1, p: 2, v: null, time: at(2) },
            { a: 2, b: 1, p: 2, v: 0, time: at(3) },
        ];
        expect(computeAllWindows(rows, NOW, 0, options)[0].stats.volume).toBe(5);
    });

    test('Average and Median are the same as plain mooket I, over every priced row', () => {
        const mergedStats = computeAllWindows(merged, NOW, 0, options).map((entry) => entry.stats);
        const plainStats = computeAllWindows(plain, NOW, 0).map((entry) => entry.stats);
        mergedStats.forEach((stats, index) => {
            expect(stats.avgPrice).toBe(plainStats[index].avgPrice);
            expect(stats.medianPrice).toBe(plainStats[index].medianPrice);
        });
        expect(mergedStats[0].avgPrice).toBe(200); // (100 + 300) / 2, not only the rows that carry volume
    });

    test('without the option nothing changes: a null v still sums as 0', () => {
        expect(computeAllWindows(merged, NOW, 0)[0].stats.volume).toBe(0);
    });
});
