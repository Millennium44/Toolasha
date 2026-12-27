/**
 * The display-side market-volume cap.
 *
 * What is under test is the seam every non-planner profit surface shares: a
 * rate bounded when the market cannot absorb what the method produces, left
 * exactly alone when it can — or when nothing could be measured, which is a
 * different fact and must not bound anything — and, when it is bounded, a
 * marker payload in the planner's own wording that no surface may drop.
 *
 * The volume measurement itself is `market-liquidity.js`'s and is tested
 * there; here the pooled-history server is mocked underneath it so the real
 * throttle arithmetic runs.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const settings = vi.hoisted(() => ({ map: {} }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('./bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedmarketHistoryAPI = await import('../features/market/mooket/market-history-api.js');
    return {
        ...original,
        marketHistoryAPI: () => original.marketHistoryAPI() || mockedmarketHistoryAPI.default,
    };
});

vi.mock('../core/config.js', () => ({
    default: {
        getSetting: (key, defaultValue = false) =>
            Object.hasOwn(settings.map, key) ? settings.map[key] : defaultValue,
        getSettingValue: (key, defaultValue = null) =>
            Object.hasOwn(settings.map, key) ? settings.map[key] : defaultValue,
    },
}));

const history = vi.hoisted(() => ({
    rows: {},
    calls: [],
    // A request that must not settle until the test releases it, so a
    // concurrency test can observe several in flight at once.
    hang: false,
    pending: [],
    // An item whose fetch throws, to check that one failure does not stop
    // the rest of a prefetch batch from warming.
    failFor: null,
    // Flips the source to one that carries no volume data at all (mooket I),
    // so a prefetch test can prove it asks the server nothing.
    hasVolume: true,
}));

vi.mock('../features/market/mooket/market-history-api.js', () => ({
    default: {
        fetchHistory: async (itemHrid, level, days) => {
            history.calls.push({ itemHrid, level, days });
            if (history.failFor === itemHrid) throw new Error('the pool did not answer in time');
            if (history.hang) {
                return new Promise((resolve) => {
                    history.pending.push({ itemHrid, resolve: () => resolve(history.rows[itemHrid] ?? null) });
                });
            }
            return history.rows[itemHrid] ?? null;
        },
        currentSource: () => ({ key: 'mooket2', hasVolume: history.hasVolume }),
    },
}));

const { resetLiquidityCache } = await import('../features/planner/market-liquidity.js');
const {
    LIQUIDITY_CAP_SETTING,
    liquidityCapEnabled,
    sellsFromProfitData,
    hasMeasuredVolume,
    prefetchLiquidity,
    capProfitRate,
    capProfitRateCached,
    capProfitData,
    liquidityMarkerHtml,
} = await import('./liquidity-cap.js');

/**
 * History rows for an item that trades `perDay` units a day for 30 days.
 * @param {number} perDay - Units traded each day
 * @returns {Array<Object>} Rows in the shape the pooled server sends
 */
function tradedAt(perDay) {
    const day = 86_400;
    const start = Math.floor(Date.now() / 1000) - 30 * day;
    return Array.from({ length: 30 }, (_, index) => ({
        time: start + index * day,
        a: 1000,
        b: 900,
        p: 950,
        v: perDay,
    }));
}

beforeEach(() => {
    resetLiquidityCache();
    history.rows = {};
    history.calls = [];
    history.hang = false;
    history.pending = [];
    history.failFor = null;
    history.hasVolume = true;
    settings.map = {};
});

describe('the setting', () => {
    test('is on unless the user turned it off', () => {
        expect(liquidityCapEnabled()).toBe(true);

        settings.map[LIQUIDITY_CAP_SETTING] = false;
        expect(liquidityCapEnabled()).toBe(false);
    });

    test('off means the fantasy rate comes back untouched, however thin the market', async () => {
        settings.map[LIQUIDITY_CAP_SETTING] = false;
        history.rows['/items/essence'] = tradedAt(1 / 7);

        const bounded = await capProfitRate({
            goldPerHour: 134_300_000_000,
            sells: [{ itemHrid: '/items/essence', unitsPerHour: 500 }],
        });

        expect(bounded.goldPerHour).toBe(134_300_000_000);
        expect(bounded.capped).toBe(false);
        expect(bounded.limit).toBeNull();
    });
});

describe('an Iron Cow', () => {
    // The real Iron Cow check reads the live game mode off the data manager
    let mode;
    beforeEach(async () => {
        const dataManager = (await import('../core/data-manager.js')).default;
        mode = vi.spyOn(dataManager, 'getCurrentCharacterGameMode');
    });
    afterEach(() => mode.mockRestore());

    test.each(['ironcow', 'legacy_ironcow'])('%s is never capped: it does not sell on the market', async (gameMode) => {
        mode.mockReturnValue(gameMode);
        history.rows['/items/essence'] = tradedAt(1 / 7);
        const sells = [{ itemHrid: '/items/essence', unitsPerHour: 500 }];

        expect(liquidityCapEnabled()).toBe(false);
        const bounded = await capProfitRate({ goldPerHour: 1_000_000, sells });
        expect(bounded).toMatchObject({ goldPerHour: 1_000_000, capped: false, limit: null });
        expect(capProfitRateCached({ goldPerHour: 1_000_000, sells }).goldPerHour).toBe(1_000_000);
        expect(history.calls).toHaveLength(0);
    });

    test('a market character on the same thin book is still capped', async () => {
        mode.mockReturnValue('standard');
        history.rows['/items/essence'] = tradedAt(1 / 7);
        const bounded = await capProfitRate({
            goldPerHour: 1_000_000,
            sells: [{ itemHrid: '/items/essence', unitsPerHour: 500 }],
        });
        expect(bounded.capped).toBe(true);
        expect(bounded.goldPerHour).toBeLessThan(1_000_000);
    });
});

describe('capProfitRate', () => {
    test('names the sales it could not measure, and only those, from the fetch and from the cache', async () => {
        history.rows['/items/milk'] = tradedAt(1_000_000);
        history.rows['/items/essence'] = tradedAt(0);
        const sells = ['milk', 'essence', 'belt', 'coin'].map((name) => ({
            itemHrid: `/items/${name}`,
            unitsPerHour: 1,
            revenuePerHour: 100,
        }));

        const bounded = await capProfitRate({ goldPerHour: 300, sells });

        // The zero-traded essence is a measurement; coins are never sold
        expect(bounded.capped).toBe(true);
        expect(bounded.unmeasured.map((sold) => sold.itemHrid)).toEqual(['/items/belt']);
        expect(capProfitRateCached({ goldPerHour: 300, sells })).toEqual(bounded);
    });

    test('an output that sells once a week crushes the rate, in proportion', async () => {
        history.rows['/items/essence'] = tradedAt(1 / 7);

        const bounded = await capProfitRate({
            goldPerHour: 134_300_000_000,
            sells: [{ itemHrid: '/items/essence', name: 'Tailoring Essence', unitsPerHour: 500 }],
        });

        // 0.25 of 1/7 a day, over 24 hours, against 500/hr wanted
        const allowedPerHour = (0.25 * (1 / 7)) / 24;
        expect(bounded.capped).toBe(true);
        expect(bounded.goldPerHour).toBeCloseTo(134_300_000_000 * (allowedPerHour / 500), 3);
        expect(bounded.goldPerHour).toBeLessThan(1_000_000);
    });

    test('the marker carries the planner wording, the item and the volumes', async () => {
        history.rows['/items/essence'] = tradedAt(1 / 7);

        const { limit } = await capProfitRate({
            goldPerHour: 1_000_000,
            sells: [{ itemHrid: '/items/essence', name: 'Tailoring Essence', unitsPerHour: 500 }],
        });

        expect(limit.kind).toBe('volume');
        expect(limit.note).toBe('limited by market volume (~1/week)');
        expect(limit.detail).toBe('Tailoring Essence trades ~1/week, and you are not the only seller.');
        expect(limit.itemHrid).toBe('/items/essence');
        expect(limit.velocity).toBe('~1/week');
        expect(limit.throttle).toBeGreaterThan(0);
        expect(limit.throttle).toBeLessThan(1);
    });

    test('a bought item that never traded is said so in words', async () => {
        history.rows['/items/essence'] = tradedAt(0);
        history.rows['/items/milk'] = tradedAt(24);
        const boughtAt = (itemHrid) =>
            capProfitRate({
                goldPerHour: 1000,
                sells: [],
                buys: [{ itemHrid, enhancementLevel: 10, unitsPerHour: 5 }],
            });

        const never = await boughtAt('/items/essence');
        expect(never.limit.detail).toContain('Essence +10 has not traded, and you are not the only buyer');
        const some = await boughtAt('/items/milk');
        expect(some.limit.detail).toMatch(/Milk \+10 trades ~\d+\/day, and you are not the only buyer/);
    });

    test('a liquid market leaves the rate exactly as quoted', async () => {
        history.rows['/items/milk'] = tradedAt(1_000_000);

        const bounded = await capProfitRate({
            goldPerHour: 12_400_000,
            sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }],
        });

        expect(bounded).toEqual({ goldPerHour: 12_400_000, capped: false, limit: null });
    });

    test('no history at all is not a measured zero and bounds nothing — the planner rule', async () => {
        const bounded = await capProfitRate({
            goldPerHour: 12_400_000,
            sells: [{ itemHrid: '/items/never_measured', unitsPerHour: 400 }],
        });

        expect(bounded.capped).toBe(false);
        expect(bounded.goldPerHour).toBe(12_400_000);
    });

    test('history that watched and saw nothing trade bounds all the way down', async () => {
        history.rows['/items/dust'] = tradedAt(0);

        const bounded = await capProfitRate({
            goldPerHour: 12_400_000,
            sells: [{ itemHrid: '/items/dust', unitsPerHour: 400 }],
        });

        expect(bounded.capped).toBe(true);
        expect(bounded.goldPerHour).toBe(0);
    });

    test('a rate that earns nothing or names nothing it sells is left alone', async () => {
        history.rows['/items/dust'] = tradedAt(0);

        expect(
            (await capProfitRate({ goldPerHour: -50_000, sells: [{ itemHrid: '/items/dust', unitsPerHour: 1 }] }))
                .capped
        ).toBe(false);
        expect((await capProfitRate({ goldPerHour: 1_000_000, sells: [] })).capped).toBe(false);
        expect((await capProfitRate({ goldPerHour: 1_000_000 })).capped).toBe(false);
        expect((await capProfitRate()).capped).toBe(false);
    });
});

describe('capProfitRateCached', () => {
    test('nothing cached issues no lookup and caps nothing — the all-zones contract', () => {
        history.rows['/items/essence'] = tradedAt(1 / 7);

        const bounded = capProfitRateCached({
            goldPerHour: 134_300_000_000,
            sells: [{ itemHrid: '/items/essence', name: 'Tailoring Essence', unitsPerHour: 500 }],
        });

        expect(history.calls).toHaveLength(0);
        expect(bounded.capped).toBe(false);
        expect(bounded.goldPerHour).toBe(134_300_000_000);
        expect(bounded.limit).toBeNull();
    });

    test('a thin item already cached is capped and marked exactly as capProfitRate would', async () => {
        history.rows['/items/essence'] = tradedAt(1 / 7);
        await prefetchLiquidity([{ itemHrid: '/items/essence' }]);
        history.calls = [];

        const sells = [{ itemHrid: '/items/essence', name: 'Tailoring Essence', unitsPerHour: 500 }];
        const fromCache = capProfitRateCached({ goldPerHour: 134_300_000_000, sells });

        // capProfitRateCached itself issued no lookup, even though the cache
        // was warm — the point under test.
        expect(history.calls).toHaveLength(0);

        resetLiquidityCache();
        history.rows['/items/essence'] = tradedAt(1 / 7);
        const fromFetch = await capProfitRate({ goldPerHour: 134_300_000_000, sells });

        expect(fromCache).toEqual(fromFetch);
        expect(fromCache.capped).toBe(true);
    });

    test('hasMeasuredVolume confirms a measurement, not a lookup that found nothing', async () => {
        expect(hasMeasuredVolume('/items/essence')).toBe(false);
        // The pool has no rows for it: asked, but nothing measured
        await prefetchLiquidity([{ itemHrid: '/items/essence' }]);
        expect(hasMeasuredVolume('/items/essence')).toBe(false);
        history.rows['/items/essence'] = tradedAt(10);
        await prefetchLiquidity([{ itemHrid: '/items/essence' }]);
        expect(hasMeasuredVolume('/items/essence')).toBe(true);
    });

    test('coins never bind a row, however thin the pool says a coin market is', async () => {
        // Every combat zone's drop table contains `/items/coin` at a large
        // per-hour rate (combat-sim-adapter.js's calculateSimRevenue), and
        // this is the path the all-zones table caps through. Coins are not
        // sold on the marketplace, so a cached "coin volume" — however it got
        // there — must bind nothing, exactly as `sellThrottle` refuses to let
        // it in the fetching path.
        history.rows['/items/coin'] = tradedAt(1 / 7);
        await prefetchLiquidity([{ itemHrid: '/items/coin' }]);

        // The warm-up never asked about coins in the first place
        expect(history.calls).toHaveLength(0);

        const bounded = capProfitRateCached({
            goldPerHour: 1_000_000,
            sells: [{ itemHrid: '/items/coin', name: 'Coin', unitsPerHour: 500_000 }],
        });

        expect(bounded.capped).toBe(false);
        expect(bounded.goldPerHour).toBe(1_000_000);
    });

    test('a liquid, cached market leaves the rate exactly as quoted, no lookup', async () => {
        history.rows['/items/milk'] = tradedAt(1_000_000);
        await prefetchLiquidity([{ itemHrid: '/items/milk' }]);
        history.calls = [];

        const bounded = capProfitRateCached({
            goldPerHour: 12_400_000,
            sells: [{ itemHrid: '/items/milk', unitsPerHour: 400 }],
        });

        expect(history.calls).toHaveLength(0);
        expect(bounded).toEqual({ goldPerHour: 12_400_000, capped: false, limit: null });
    });

    test('the setting off comes back untouched, even for a cached thin market', async () => {
        history.rows['/items/essence'] = tradedAt(1 / 7);
        await prefetchLiquidity([{ itemHrid: '/items/essence' }]);
        settings.map[LIQUIDITY_CAP_SETTING] = false;

        const bounded = capProfitRateCached({
            goldPerHour: 134_300_000_000,
            sells: [{ itemHrid: '/items/essence', unitsPerHour: 500 }],
        });

        expect(bounded.capped).toBe(false);
        expect(bounded.goldPerHour).toBe(134_300_000_000);
    });

    test('a rate that earns nothing or names nothing it sells is left alone', () => {
        expect(
            capProfitRateCached({ goldPerHour: -50_000, sells: [{ itemHrid: '/items/dust', unitsPerHour: 1 }] }).capped
        ).toBe(false);
        expect(capProfitRateCached({ goldPerHour: 1_000_000, sells: [] }).capped).toBe(false);
        expect(capProfitRateCached({ goldPerHour: 1_000_000 }).capped).toBe(false);
        expect(capProfitRateCached().capped).toBe(false);
        expect(history.calls).toHaveLength(0);
    });
});

describe('prefetchLiquidity', () => {
    test('warms the cache so a later capProfitRate call costs no new fetch', async () => {
        history.rows['/items/essence'] = tradedAt(24);

        await prefetchLiquidity([{ itemHrid: '/items/essence' }]);
        expect(history.calls).toHaveLength(1);

        await capProfitRate({ goldPerHour: 1_000_000, sells: [{ itemHrid: '/items/essence', unitsPerHour: 500 }] });
        expect(history.calls).toHaveLength(1);
    });

    test('duplicate items in the batch collapse to one fetch', async () => {
        history.rows['/items/essence'] = tradedAt(24);

        await prefetchLiquidity([
            { itemHrid: '/items/essence' },
            { itemHrid: '/items/essence' },
            { itemHrid: '/items/essence', enhancementLevel: 0 },
        ]);

        expect(history.calls).toHaveLength(1);
    });

    test('reports distinct items looked up as (done, total), and a throwing callback does not stop it', async () => {
        const items = ['/items/a', '/items/b', '/items/c'];
        for (const item of items) history.rows[item] = tradedAt(10);
        const seen = [];

        await prefetchLiquidity(
            [...items, '/items/a'].map((itemHrid) => ({ itemHrid })),
            (done, total) => {
                seen.push([done, total]);
                throw new Error('a bad callback');
            }
        );

        expect(seen).toEqual([
            [0, 3],
            [1, 3],
            [2, 3],
            [3, 3],
        ]);
        expect(history.calls).toHaveLength(3);
    });

    test('fetches several items concurrently, bounded rather than all at once', async () => {
        // Sized past the concurrency bound so the fan-out has to prove it is
        // bounded, not just that it overlaps at all.
        const items = ['/items/a', '/items/b', '/items/c', '/items/d', '/items/e', '/items/f'];
        for (const item of items) history.rows[item] = tradedAt(10);
        history.hang = true;

        const prefetchPromise = prefetchLiquidity(items.map((itemHrid) => ({ itemHrid })));

        // Let the synchronous fan-out finish starting its first wave before we look.
        await Promise.resolve();
        await Promise.resolve();

        expect(history.pending.length).toBeGreaterThan(1);
        expect(history.pending.length).toBeLessThan(items.length);
        expect(history.calls.length).toBe(history.pending.length);

        history.pending.forEach((entry) => entry.resolve());
        history.pending = [];
        history.hang = false;
        await prefetchPromise;
    });

    test('one item failing does not stop the rest of the batch from warming', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        history.failFor = '/items/broken';
        history.rows['/items/essence'] = tradedAt(24);

        await prefetchLiquidity([{ itemHrid: '/items/broken' }, { itemHrid: '/items/essence' }]);

        // The broken item settles as unknown volume rather than aborting the batch
        const broken = await capProfitRate({
            goldPerHour: 1_000_000,
            sells: [{ itemHrid: '/items/broken', unitsPerHour: 1 }],
        });
        expect(broken.capped).toBe(false);
        expect(history.calls.filter((call) => call.itemHrid === '/items/essence')).toHaveLength(1);

        vi.restoreAllMocks();
    });

    test('a source with no volume data asks the server nothing', async () => {
        history.hasVolume = false;
        history.rows['/items/essence'] = tradedAt(24);

        await prefetchLiquidity([{ itemHrid: '/items/essence' }, { itemHrid: '/items/rare_charm' }]);

        expect(history.calls).toHaveLength(0);
    });

    test('a batch built from several rows with overlapping drops fetches once per distinct item', async () => {
        // The shape combat-sim-ui.js's all-zones table builds: many rows, each
        // with its own `_sells`, several of them selling the same item.
        const rows = [
            { _sells: [{ itemHrid: '/items/rare_charm' }] },
            { _sells: [{ itemHrid: '/items/rare_charm' }] },
            { _sells: [{ itemHrid: '/items/rare_charm' }, { itemHrid: '/items/meat' }] },
            { _sells: [{ itemHrid: '/items/meat' }] },
        ];
        history.rows['/items/rare_charm'] = tradedAt(1 / 7);
        history.rows['/items/meat'] = tradedAt(1_000_000);
        history.hang = true;

        const prefetchPromise = prefetchLiquidity(rows.flatMap((row) => row._sells));

        // Both distinct items should be in flight at once — proof the batch is
        // not paying its round trips one row (or one duplicate) at a time.
        await Promise.resolve();
        await Promise.resolve();
        expect(history.pending.map((p) => p.itemHrid).sort()).toEqual(['/items/meat', '/items/rare_charm']);

        history.pending.forEach((entry) => entry.resolve());
        history.pending = [];
        history.hang = false;
        await prefetchPromise;

        // Four rows and four `_sells` entries collapsed to exactly two fetches —
        // one per distinct item, not one per row or per duplicate.
        expect(history.calls).toHaveLength(2);
        expect(history.calls.map((c) => c.itemHrid).sort()).toEqual(['/items/meat', '/items/rare_charm']);
    });

    test('capping every row after one warm-up matches capping each row cold, one at a time', async () => {
        history.rows['/items/rare_charm'] = tradedAt(1 / 7);
        history.rows['/items/meat'] = tradedAt(1_000_000);

        const rows = [
            { goldPerHour: 10_000, sells: [{ itemHrid: '/items/rare_charm', name: 'Rare Charm', unitsPerHour: 20 }] },
            { goldPerHour: 8_000, sells: [{ itemHrid: '/items/rare_charm', name: 'Rare Charm', unitsPerHour: 15 }] },
            { goldPerHour: 1_000, sells: [{ itemHrid: '/items/meat', name: 'Meat', unitsPerHour: 200 }] },
        ];

        // Baseline: exactly the old per-row path — no warm-up, one capProfitRate
        // call after another.
        resetLiquidityCache();
        const baseline = [];
        for (const row of rows) baseline.push(await capProfitRate(row));

        // The new path: warm the union once, then bound each row the same way.
        resetLiquidityCache();
        await prefetchLiquidity(rows.flatMap((row) => row.sells));
        const warmed = [];
        for (const row of rows) warmed.push(await capProfitRate(row));

        expect(warmed).toEqual(baseline);
    });
});

describe('sellsFromProfitData — bonus drops repeat with efficiency', () => {
    test('a gathering rare find is counted per efficiency-boosted action, like the outputs beside it', () => {
        const sells = sellsFromProfitData({
            efficiencyMultiplier: 1.5,
            baseOutputs: [{ itemHrid: '/items/eternal_milk', name: 'Eternal Milk', itemsPerHour: 30 }],
            // Per base action, as the bonus-revenue calculator reports it
            bonusRevenue: {
                bonusDrops: [{ itemHrid: '/items/eternal_milk', itemName: 'Eternal Milk', dropsPerHour: 10 }],
            },
        });

        expect(sells).toEqual([{ itemHrid: '/items/eternal_milk', name: 'Eternal Milk', unitsPerHour: 45 }]);
    });
});

describe('sellsFromProfitData — bonus drops by shape', () => {
    const bonus = { bonusDrops: [{ itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 10 }] };

    test('production: per efficiency-boosted action too', () => {
        const sells = sellsFromProfitData({
            itemHrid: '/items/cheese',
            itemName: 'Cheese',
            itemsPerHour: 100,
            efficiencyMultiplier: 1.5,
            bonusRevenue: bonus,
        });

        expect(sells.find((sold) => sold.itemHrid === '/items/essence').unitsPerHour).toBe(15);
    });

    test('alchemy (drop revenues) is left as it reports, whatever else the result carries', () => {
        const sells = sellsFromProfitData({
            itemHrid: '/items/mystery',
            efficiencyMultiplier: 1.5,
            dropRevenues: [{ itemHrid: '/items/gem', itemName: 'Gem', dropsPerHour: 4 }],
            bonusRevenue: bonus,
        });

        expect(sells.find((sold) => sold.itemHrid === '/items/essence').unitsPerHour).toBe(10);
    });
});

describe('sellsFromProfitData — the three calculator shapes', () => {
    test('gathering: the drop table plus bonus drops, aggregated per item', () => {
        const sells = sellsFromProfitData({
            baseOutputs: [
                { itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 300 },
                { itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 50 },
            ],
            bonusRevenue: {
                bonusDrops: [{ itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 2 }],
            },
        });

        expect(sells).toEqual([
            { itemHrid: '/items/milk', name: 'Milk', unitsPerHour: 350 },
            { itemHrid: '/items/essence', name: 'Essence', unitsPerHour: 2 },
        ]);
    });

    test('gathering with Processing: the converted raw is not sold, the processed item is', () => {
        // gathering-profit's shape: one conversion per drop row, both rows of the same milk
        const sells = sellsFromProfitData({
            baseOutputs: [
                { itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 300 },
                { itemHrid: '/items/milk', name: 'Milk', itemsPerHour: 50 },
                { itemHrid: '/items/egg', name: 'Egg', itemsPerHour: 20 },
            ],
            processingConversions: [
                {
                    rawItemHrid: '/items/milk',
                    processedItemHrid: '/items/cheese',
                    processedItem: 'Cheese',
                    rawConsumedPerHour: 40,
                    conversionsPerHour: 20,
                },
                {
                    rawItemHrid: '/items/milk',
                    processedItemHrid: '/items/cheese',
                    processedItem: 'Cheese',
                    rawConsumedPerHour: 10,
                    conversionsPerHour: 5,
                },
            ],
            bonusRevenue: {
                bonusDrops: [{ itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 2 }],
            },
        });

        expect(sells).toEqual([
            { itemHrid: '/items/milk', name: 'Milk', unitsPerHour: 300 },
            { itemHrid: '/items/egg', name: 'Egg', unitsPerHour: 20 },
            { itemHrid: '/items/cheese', name: 'Cheese', unitsPerHour: 25 },
            { itemHrid: '/items/essence', name: 'Essence', unitsPerHour: 2 },
        ]);
    });

    test('alchemy: dropRevenues minus the self-returned copies, which are not sold', () => {
        const sells = sellsFromProfitData({
            dropRevenues: [
                { itemHrid: '/items/charm', itemName: 'Charm', dropsPerHour: 10, isSelfReturn: true },
                { itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 500, revenuePerHour: 900 },
                // The same item again as a bonus find: one book, so one entry
                { itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 100, revenuePerHour: 180 },
            ],
        });

        expect(sells).toEqual([
            { itemHrid: '/items/essence', name: 'Essence', unitsPerHour: 600, revenuePerHour: 1080 },
        ]);
    });

    test('an alchemy rate loses only the slow book, measured live or read from the cache', async () => {
        history.rows['/items/taunt'] = tradedAt(24);
        history.rows['/items/revive'] = tradedAt(1_000_000);
        const rate = {
            goldPerHour: 800,
            sells: sellsFromProfitData({
                dropRevenues: [
                    { itemHrid: '/items/taunt', itemName: 'Taunt', dropsPerHour: 1, revenuePerHour: 100 },
                    { itemHrid: '/items/revive', itemName: 'Revive', dropsPerHour: 1, revenuePerHour: 800 },
                ],
            }),
        };
        const live = await capProfitRate(rate);
        expect(live.goldPerHour).toBeCloseTo(725, 6);
        expect(live.limit.itemName).toBe('Taunt');
        expect(live.limit.detail).toContain('room for 25% of yours');
        expect(capProfitRateCached(rate)).toEqual(live);
    });

    test('production: the one output, gourmet copies included', () => {
        const sells = sellsFromProfitData({
            itemHrid: '/items/donut',
            itemsPerHour: 90,
            gourmetBonusItems: 10,
        });

        expect(sells).toEqual([{ itemHrid: '/items/donut', name: null, unitsPerHour: 100 }]);
    });

    test('production: an enhanced upgrade output sells per variant, split by weight', () => {
        const sells = sellsFromProfitData({
            itemHrid: '/items/rainbow',
            itemName: 'Rainbow',
            itemsPerHour: 90,
            gourmetBonusItems: 10,
            outputVariants: [
                { itemHrid: '/items/rainbow', enhancementLevel: 3, weight: 0.25 },
                { itemHrid: '/items/rainbow', enhancementLevel: 4, weight: 0.75 },
            ],
        });

        expect(sells).toEqual([
            { itemHrid: '/items/rainbow', name: 'Rainbow', enhancementLevel: 3, unitsPerHour: 25 },
            { itemHrid: '/items/rainbow', name: 'Rainbow', enhancementLevel: 4, unitsPerHour: 75 },
        ]);
    });

    test('nothing, zero rates and missing hrids yield nothing rather than guesses', () => {
        expect(sellsFromProfitData(null)).toEqual([]);
        expect(sellsFromProfitData({})).toEqual([]);
        expect(sellsFromProfitData({ baseOutputs: [{ name: 'nameless', itemsPerHour: 10 }] })).toEqual([]);
        expect(sellsFromProfitData({ itemHrid: '/items/donut', itemsPerHour: 0 })).toEqual([]);
    });
});

describe('capProfitData', () => {
    const gathering = () => ({
        profitPerHour: 1_000_000,
        profitPerDay: 24_000_000,
        profitPerAction: 250,
        baseOutputs: [{ itemHrid: '/items/essence', name: 'Essence', itemsPerHour: 500 }],
    });

    test('bounds the pace claims, keeps the raw figure, marks the copy', async () => {
        history.rows['/items/essence'] = tradedAt(24);

        const original = gathering();
        const bounded = await capProfitData(original);

        // 0.25 × 24/day = 6/day = 0.25/hr allowed, against 500/hr wanted
        const throttle = 0.25 / 500;
        expect(bounded.profitPerHour).toBeCloseTo(1_000_000 * throttle, 6);
        expect(bounded.profitPerDay).toBeCloseTo(24_000_000 * throttle, 6);
        expect(bounded.uncappedProfitPerHour).toBe(1_000_000);
        expect(bounded.liquidityLimit.note).toBe('limited by market volume (~24/day)');

        // The per-action margin is real; only the pace was fiction
        expect(bounded.profitPerAction).toBe(250);
    });

    test('sell-tax-excluded data is never volume-capped (nothing is sold)', async () => {
        history.rows['/items/essence'] = tradedAt(24);

        const original = { ...gathering(), excludeSellTax: true };
        const result = await capProfitData(original);

        expect(result).toBe(original);
        expect(result.liquidityLimit).toBeUndefined();
        expect(result.profitPerHour).toBe(1_000_000);
    });

    test('the original calculator result is never touched', async () => {
        history.rows['/items/essence'] = tradedAt(24);

        const original = gathering();
        const bounded = await capProfitData(original);

        expect(bounded).not.toBe(original);
        expect(original.profitPerHour).toBe(1_000_000);
        expect(original.liquidityLimit).toBeUndefined();
    });

    test('an unbounded rate comes back as the same object, unmarked', async () => {
        history.rows['/items/essence'] = tradedAt(1_000_000);

        const original = gathering();
        expect(await capProfitData(original)).toBe(original);
        expect(await capProfitData(null)).toBeNull();
    });
});

describe('liquidityMarkerHtml', () => {
    const limit = {
        note: 'limited by market volume (~1/week)',
        detail: 'Tailoring Essence trades ~1/week, and you are not the only seller.',
    };

    test('prints the planner wording, with the naming detail in the tooltip', () => {
        const html = liquidityMarkerHtml(limit);

        expect(html).toContain('limited by market volume (~1/week)');
        expect(html).toContain('title="limited by market volume (~1/week) — Tailoring Essence trades ~1/week');
    });

    test('the compact form still carries the full story in its tooltip', () => {
        const html = liquidityMarkerHtml(limit, { compact: true });

        expect(html).toContain('>vol-capped<');
        expect(html).toContain('Tailoring Essence');
    });

    test('no cap, no marker', () => {
        expect(liquidityMarkerHtml(null)).toBe('');
        expect(liquidityMarkerHtml(undefined)).toBe('');
    });

    test('a hostile item name cannot break out of the attribute', () => {
        const html = liquidityMarkerHtml({ note: 'limited by market volume (~1/week)', detail: '"><img src=x>' });

        expect(html).not.toContain('"><img');
        expect(html).toContain('&quot;&gt;&lt;img');
    });
});

describe("the player's share of the traded volume", () => {
    const rate = { goldPerHour: 1000, sells: [{ itemHrid: '/items/log', unitsPerHour: 100 }] };

    test('bounds the fetched and the cached rate alike, and follows the setting without a new lookup', async () => {
        history.rows = { '/items/log': tradedAt(240) };

        // 240 a day is 10 an hour; a quarter of that against 100 an hour made
        expect((await capProfitRate(rate)).goldPerHour).toBeCloseTo(25, 6);
        const looked = history.calls.length;

        settings.map.profitCalc_liquidityShare = 50;
        expect((await capProfitRate(rate)).goldPerHour).toBeCloseTo(50, 6);
        expect(capProfitRateCached(rate).goldPerHour).toBeCloseTo(50, 6);
        expect(history.calls).toHaveLength(looked);
    });
});
