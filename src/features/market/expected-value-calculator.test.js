/**
 * Expected Value Calculator — drop pricing and container EV math.
 *
 * The worker pool (calculateNestedContainers/initialize) is not exercised here;
 * these tests drive the synchronous per-container math directly (getDropPrice,
 * calculateSingleContainer, getDropBreakdown) against a mocked game and market.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { MARKET_TAX, COWBELL_BAG_TAX } from '../../utils/profit-constants.js';

const mocks = vi.hoisted(() => ({
    settings: { expectedValue_includeCowbells: true },
    initData: null,
    itemDetails: {},
    prices: {},
    /** hrids whose price in `prices` is a value-map estimate, not a listing */
    estimatedPrices: new Set(),
    /** token hrids whose shop-line price is a value-map stand-in */
    estimatedTokens: new Set(),
    priceCalls: [],
    customPrices: {},
    dungeonTokenValues: {},
    /** key -> Set<callback>, for config.onSettingChange */
    settingChangeCallbacks: new Map(),
    /** marketAPI.on(cb) registrations */
    marketListeners: [],
    marketLoaded: true,
    emitted: [],
    /** event -> Set<handler>, for dataManager.on */
    gameListeners: new Map(),
    ironCow: false,
}));

vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => mocks.marketLoaded,
        fetch: vi.fn(),
        getPrice: () => null,
        on: (cb) => mocks.marketListeners.push(cb),
        off: (cb) => {
            mocks.marketListeners = mocks.marketListeners.filter((registered) => registered !== cb);
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, def) => mocks.settings[key] ?? def,
        onSettingChange: (key, cb) => {
            if (!mocks.settingChangeCallbacks.has(key)) mocks.settingChangeCallbacks.set(key, new Set());
            mocks.settingChangeCallbacks.get(key).add(cb);
            return () => mocks.settingChangeCallbacks.get(key)?.delete(cb);
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getItemDetails: (hrid) => mocks.itemDetails[hrid] ?? null,
        on: (event, handler) => {
            if (!mocks.gameListeners.has(event)) mocks.gameListeners.set(event, new Set());
            mocks.gameListeners.get(event).add(handler);
        },
        off: (event, handler) => mocks.gameListeners.get(event)?.delete(handler),
        emit: (event) => mocks.emitted.push(event),
    },
}));

vi.mock('../../utils/token-valuation.js', () => ({
    SEAL_HRIDS: new Set(),
    calculateLabyrinthItemValue: () => null,
    DUNGEON_TOKEN_HRIDS: new Set([
        '/items/chimerical_token',
        '/items/sinister_token',
        '/items/enchanted_token',
        '/items/pirate_token',
    ]),
    calculateDungeonTokenValue: (hrid) => (hrid in mocks.dungeonTokenValues ? mocks.dungeonTokenValues[hrid] : null),
    calculateDungeonTokenValueDetail: (hrid) =>
        hrid in mocks.dungeonTokenValues
            ? {
                  value: mocks.dungeonTokenValues[hrid],
                  itemHrid: null,
                  via: 'shop',
                  estimated: mocks.estimatedTokens.has(hrid),
              }
            : null,
    calculateLabyrinthTokenValueDetail: () => null,
}));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, options) => {
        mocks.priceCalls.push([hrid, options]);
        return hrid in mocks.prices ? mocks.prices[hrid] : null;
    },
    getItemPriceInfo: (hrid, options) => {
        mocks.priceCalls.push([hrid, options]);
        const price = hrid in mocks.prices ? mocks.prices[hrid] : null;
        return { price, source: price === null ? null : 'book', estimated: mocks.estimatedPrices.has(hrid) };
    },
}));

vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => 0,
    getCustomPrice: (hrid, enhancementLevel, side) => mocks.customPrices[`${hrid}:${enhancementLevel}:${side}`] ?? null,
}));

vi.mock('../../utils/profit-helpers.js', async () => {
    const { floorPriceAfterTax } = await vi.importActual('../../utils/profit-constants.js');
    return {
        calculatePriceAfterTax: (price, taxRate = 0.02) => floorPriceAfterTax(price, taxRate),
        calculateValueAfterTax: (price, taxRate = 0.02) => price * (1 - taxRate),
    };
});

vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isIronCowCharacter: () => mocks.ironCow,
}));

vi.mock('../../utils/ev-worker-manager.js', () => ({
    calculateEVBatch: vi.fn(),
    terminateEVWorkerPool: vi.fn(),
}));

const { default: expectedValueCalculator } = await import('./expected-value-calculator.js');

const CHEST_HRID = '/items/test_chest';
const GEM_HRID = '/items/test_gem';
const JUNK_HRID = '/items/test_junk';

beforeEach(() => {
    mocks.settings = { expectedValue_includeCowbells: true };
    mocks.itemDetails = {
        [CHEST_HRID]: { name: 'Test Chest', isOpenable: true },
        [GEM_HRID]: { name: 'Test Gem', isTradable: true },
        [JUNK_HRID]: { name: 'Test Junk' },
    };
    mocks.prices = {
        [GEM_HRID]: 1000,
        [JUNK_HRID]: 50,
    };
    mocks.priceCalls = [];
    mocks.estimatedPrices = new Set();
    mocks.customPrices = {};
    mocks.dungeonTokenValues = {};
    mocks.estimatedTokens = new Set();
    mocks.initData = {
        openableLootDropMap: {
            [CHEST_HRID]: [
                { itemHrid: GEM_HRID, dropRate: 0.5, minCount: 1, maxCount: 1 },
                { itemHrid: JUNK_HRID, dropRate: 1, minCount: 2, maxCount: 4 },
                { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
            ],
        },
    };
    expectedValueCalculator.containerCache.clear();
    expectedValueCalculator.containerMissingCounts.clear();
    expectedValueCalculator.containerEstimatedCounts.clear();
    expectedValueCalculator.isInitialized = false;
    expectedValueCalculator._initPromise = null;
    mocks.emitted = [];
    mocks.ironCow = false;
});

describe('getDropPrice', () => {
    test('coin is always worth exactly its face value, untaxed', () => {
        expect(expectedValueCalculator.getDropPrice('/items/coin')).toBe(1);
    });

    test('cowbell is priced off the bag, taxed at 18% then split ten ways', () => {
        mocks.prices['/items/bag_of_10_cowbells'] = 1000;
        const price = expectedValueCalculator.getDropPrice('/items/cowbell');
        expect(price).toBeCloseTo((1000 * 0.82) / 10, 6);
    });

    test('cowbell is excluded entirely when the setting is off', () => {
        mocks.settings.expectedValue_includeCowbells = false;
        expect(expectedValueCalculator.getDropPrice('/items/cowbell')).toBe(0);
    });

    test('cowbell has no price when the bag has no market data', () => {
        expect(expectedValueCalculator.getDropPrice('/items/cowbell')).toBeNull();
    });

    test('dungeon tokens delegate to the token valuation helper', () => {
        mocks.dungeonTokenValues['/items/chimerical_token'] = 4200;
        // Valued net of the market sale tax (like the loot log and ROI board): you'd sell what the tokens buy
        expect(expectedValueCalculator.getDropPrice('/items/chimerical_token')).toBeCloseTo(4200 * (1 - MARKET_TAX), 6);
    });

    test('a nested container already in the cache is read from the cache, not the market', () => {
        expectedValueCalculator.containerCache.set(GEM_HRID, 99999);
        expect(expectedValueCalculator.getDropPrice(GEM_HRID)).toBe(99999);
    });

    test('a regular item with no market data prices as null, not zero', () => {
        expect(expectedValueCalculator.getDropPrice('/items/unpriced')).toBeNull();
    });

    test('a regular item with a zero or negative market price also prices as null', () => {
        mocks.prices['/items/free_thing'] = 0;
        expect(expectedValueCalculator.getDropPrice('/items/free_thing')).toBeNull();
    });
});

describe('resolveSellSideValue', () => {
    test('a resolved value carries where it came from and whether the caller still owes tax', () => {
        expect(expectedValueCalculator.resolveSellSideValue(GEM_HRID)).toEqual({
            value: 1000,
            source: 'market',
            needsTax: true,
            estimated: false,
        });
    });

    test('the enhancement level reaches the market lookup instead of being pinned to zero', () => {
        expectedValueCalculator.resolveSellSideValue(GEM_HRID, 5);
        expect(mocks.priceCalls.at(-1)).toEqual([GEM_HRID, { enhancementLevel: 5, context: 'profit', side: 'sell' }]);
    });

    test('a price that came from a custom override says so', () => {
        mocks.customPrices[`${GEM_HRID}:0:sell`] = 1000;
        expect(expectedValueCalculator.resolveSellSideValue(GEM_HRID).source).toBe('custom');
    });

    // Dungeon tokens are netted inside the resolver (shop-item quote x (1 - MARKET_TAX)) and flagged needsTax:false
    // so callers don't tax them a second time; tokens are untradable so a caller's own tax step would skip them anyway.
    test('the special cases are already net figures, so none of them asks for tax', () => {
        mocks.prices['/items/bag_of_10_cowbells'] = 1000;
        mocks.dungeonTokenValues['/items/chimerical_token'] = 4200;
        expectedValueCalculator.containerCache.set(CHEST_HRID, 777);

        for (const hrid of ['/items/coin', '/items/cowbell', '/items/chimerical_token', CHEST_HRID]) {
            expect(expectedValueCalculator.resolveSellSideValue(hrid).needsTax).toBe(false);
        }
    });

    test('a cached container resolves as expected value, not as a market price', () => {
        expectedValueCalculator.containerCache.set(CHEST_HRID, 777);
        expect(expectedValueCalculator.resolveSellSideValue(CHEST_HRID)).toEqual({
            value: 777,
            source: 'expectedValue',
            needsTax: false,
            missingCount: 0,
            estimatedCount: 0,
        });
    });

    test('an unpriceable item resolves to null so a caller can say so rather than count zero', () => {
        expect(expectedValueCalculator.resolveSellSideValue('/items/unpriced')).toBeNull();
    });

    test('getDropPrice still answers exactly the value this resolver produces', () => {
        mocks.dungeonTokenValues['/items/sinister_token'] = 7;
        expect(expectedValueCalculator.getDropPrice('/items/sinister_token')).toBe(
            expectedValueCalculator.resolveSellSideValue('/items/sinister_token').value
        );
    });
});

describe('getDropPriceInfo', () => {
    test('answers the resolver value and its tax contract in one call', () => {
        expect(expectedValueCalculator.getDropPriceInfo(GEM_HRID)).toEqual({ value: 1000, needsTax: true });
        expect(expectedValueCalculator.getDropPriceInfo('/items/coin')).toEqual({ value: 1, needsTax: false });
    });

    test('an unpriceable item is a null value, not a zero', () => {
        expect(expectedValueCalculator.getDropPriceInfo('/items/unpriced')).toEqual({ value: null, needsTax: false });
    });
});

describe('resolveBuySideValue', () => {
    test('an ordinary item is priced buy side, with the enhancement level carried through', () => {
        expect(expectedValueCalculator.resolveBuySideValue(GEM_HRID, 3)).toEqual({ value: 1000, source: 'market' });
        expect(mocks.priceCalls.at(-1)).toEqual([GEM_HRID, { enhancementLevel: 3, context: 'profit', side: 'buy' }]);
    });

    test('coin is still face value', () => {
        expect(expectedValueCalculator.resolveBuySideValue('/items/coin')).toEqual({ value: 1, source: 'coin' });
    });

    test('cowbell is a tenth of the bag with no tax taken off — nothing is being sold', () => {
        mocks.prices['/items/bag_of_10_cowbells'] = 1000;
        expect(expectedValueCalculator.resolveBuySideValue('/items/cowbell')).toEqual({
            value: 100,
            source: 'cowbell',
            estimated: false,
        });
    });

    test('a consumed container is worth what replacing it costs, not what opening it pays', () => {
        expectedValueCalculator.containerCache.set(GEM_HRID, 99999);
        expect(expectedValueCalculator.resolveBuySideValue(GEM_HRID)).toEqual({ value: 1000, source: 'market' });
    });

    test('a buy-side custom override is labelled as one', () => {
        mocks.customPrices[`${GEM_HRID}:0:buy`] = 1000;
        expect(expectedValueCalculator.resolveBuySideValue(GEM_HRID).source).toBe('custom');
    });

    test('an unpriceable item resolves to null', () => {
        expect(expectedValueCalculator.resolveBuySideValue('/items/unpriced')).toBeNull();
    });
});

describe('calculateSingleContainer', () => {
    test('sums each drop after tax, except coin which is untaxed', () => {
        const ev = expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);

        const gemValue = 0.5 * 1 * 1000 * (1 - MARKET_TAX); // 50% chance, taxed
        const junkValue = 1 * 3 * 50 * (1 - MARKET_TAX); // avg count 3, taxed (junk is tradable per isTradable check... wait untradable)
        const coinValue = 1 * 100 * 1; // untaxed

        // Junk carries no isTradable key (how the game marks an untradable item), so it is NOT taxed
        const junkUntaxed = 1 * 3 * 50;
        expect(ev).toBeCloseTo(gemValue + junkUntaxed + coinValue, 6);
        // Sanity: confirms the tax was in fact skipped for junk
        expect(ev).not.toBeCloseTo(gemValue + junkValue + coinValue, 6);
    });

    test('caches the result under the container hrid for reuse as a nested-drop price', () => {
        const ev = expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);
        expect(expectedValueCalculator.containerCache.get(CHEST_HRID)).toBeCloseTo(ev, 6);
    });

    test('a drop with no reachable price is skipped rather than treated as free', () => {
        delete mocks.prices[JUNK_HRID];
        const withMissing = expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);

        const gemValue = 0.5 * 1 * 1000 * (1 - MARKET_TAX);
        const coinValue = 100;
        expect(withMissing).toBeCloseTo(gemValue + coinValue, 6);
    });

    test('a container with no drop table returns null', () => {
        expect(expectedValueCalculator.calculateSingleContainer('/items/no_such_chest', mocks.initData)).toBeNull();
    });

    test('a drop with zero drop rate and zero counts is skipped', () => {
        const data = {
            openableLootDropMap: {
                [CHEST_HRID]: [{ itemHrid: GEM_HRID, dropRate: 0, minCount: 0, maxCount: 0 }],
            },
        };
        expect(expectedValueCalculator.calculateSingleContainer(CHEST_HRID, data)).toBe(0);
    });
});

describe('getDropBreakdown / calculateExpectedValue', () => {
    test('breakdown rows are sorted by expected value, highest first', () => {
        const drops = expectedValueCalculator.getDropBreakdown(CHEST_HRID);
        const values = drops.map((d) => d.expectedValue);
        expect(values).toEqual([...values].sort((a, b) => b - a));
        // Coin (100) beats junk (150 untaxed, so actually junk beats coin) — just assert monotonic order holds
        expect(drops.every((d) => 'hasPriceData' in d)).toBe(true);
    });

    test('a row with no price data is included at zero value, not dropped', () => {
        delete mocks.prices[JUNK_HRID];
        const drops = expectedValueCalculator.getDropBreakdown(CHEST_HRID);
        const junkRow = drops.find((d) => d.itemHrid === JUNK_HRID);
        expect(junkRow.hasPriceData).toBe(false);
        expect(junkRow.expectedValue).toBe(0);
    });

    test('calculateExpectedValue refuses to run before initialize()', () => {
        expect(expectedValueCalculator.calculateExpectedValue(CHEST_HRID)).toBeNull();
    });

    test('calculateExpectedValue rejects items that are not openable', () => {
        expectedValueCalculator.isInitialized = true;
        expect(expectedValueCalculator.calculateExpectedValue(GEM_HRID)).toBeNull();
    });

    test('calculateExpectedValue sums the same breakdown it hands back', () => {
        expectedValueCalculator.isInitialized = true;
        const result = expectedValueCalculator.calculateExpectedValue(CHEST_HRID);
        const expectedSum = result.drops.reduce((sum, d) => sum + d.expectedValue, 0);
        expect(result.expectedValue).toBeCloseTo(expectedSum, 6);
        expect(result.itemHrid).toBe(CHEST_HRID);
    });

    test('a zero-count drop entry is excluded from the breakdown, matching calculateContainerValue', () => {
        // calculateContainerValue (and the worker's countUnpricedDrops) both skip an
        // entry whose minCount and maxCount are both 0 — it can never contribute to the
        // total, so it isn't a real drop. getDropBreakdown lacked the same guard: an
        // unpriced zero-count entry surfaced as a breakdown row with hasPriceData:false,
        // which calculateExpectedValue's missingCount then counted — reporting a chest
        // as partial ("≥ X, N drops unpriced") even though nothing was actually skipped
        // that could have changed the total.
        const ZERO_COUNT_UNPRICED = '/items/zero_count_unpriced';
        mocks.itemDetails[ZERO_COUNT_UNPRICED] = { name: 'Zero Count Unpriced', isTradable: true };
        mocks.initData.openableLootDropMap[CHEST_HRID].push({
            itemHrid: ZERO_COUNT_UNPRICED,
            dropRate: 1,
            minCount: 0,
            maxCount: 0,
        });

        const drops = expectedValueCalculator.getDropBreakdown(CHEST_HRID);
        expect(drops.find((d) => d.itemHrid === ZERO_COUNT_UNPRICED)).toBeUndefined();

        expectedValueCalculator.isInitialized = true;
        try {
            const result = expectedValueCalculator.calculateExpectedValue(CHEST_HRID);
            expect(result.isPartial).toBe(false);
            expect(result.missingCount).toBe(0);
        } finally {
            expectedValueCalculator.isInitialized = false;
        }
    });
});

describe('getCachedValue', () => {
    test('returns null rather than undefined for an uncached container', () => {
        expect(expectedValueCalculator.getCachedValue('/items/never_seen')).toBeNull();
    });

    test('returns the cached figure once computed', () => {
        expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBeGreaterThan(0);
    });
});

describe('invalidateCache', () => {
    test('clears the cache and drops the initialized flag', () => {
        expectedValueCalculator.containerCache.set(CHEST_HRID, 123);
        expectedValueCalculator.isInitialized = true;
        mocks.initData = null; // prevent re-initialize from succeeding synchronously

        expectedValueCalculator.invalidateCache();

        expect(expectedValueCalculator.containerCache.size).toBe(0);
    });
});

describe('nested containers', () => {
    const OUTER = '/items/outer_chest';
    const INNER = '/items/inner_crate';

    beforeEach(() => {
        mocks.itemDetails[OUTER] = { name: 'Outer Chest', isOpenable: true };
        mocks.itemDetails[INNER] = { name: 'Inner Crate', isOpenable: true };
        mocks.initData.openableLootDropMap[OUTER] = [{ itemHrid: INNER, dropRate: 1, minCount: 1, maxCount: 1 }];
        mocks.initData.openableLootDropMap[INNER] = [{ itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 }];
    });

    test('a container inside a container is worth its contents whoever is costed first', () => {
        // This used to be read straight out of containerCache, so the outer chest was
        // worth the crate's contents if the crate happened to have been costed already
        // and worth nothing if it had not — the same chest, two answers, decided by
        // iteration order. Both orders now agree.
        const outerFirst = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData).expectedValue;

        expectedValueCalculator.containerCache.clear();
        expectedValueCalculator.calculateContainerValue(INNER, mocks.initData);
        const innerFirst = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData).expectedValue;

        expect(outerFirst).toBe(innerFirst);
        expect(outerFirst).toBeGreaterThan(0);
    });

    test('opening a tradable nested container taxes its contents only once', () => {
        mocks.itemDetails[INNER].isTradable = true;

        const result = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData);

        expect(result.expectedValue).toBe(1000 * (1 - MARKET_TAX));
        expect(result.isPartial).toBe(false);
    });

    test('the public breakdown preserves the nested container value after contents tax', () => {
        mocks.itemDetails[INNER].isTradable = true;
        expectedValueCalculator.isInitialized = true;

        const result = expectedValueCalculator.calculateExpectedValue(OUTER);

        expect(result.expectedValue).toBe(1000 * (1 - MARKET_TAX));
        expect(result.drops[0].priceEach).toBe(result.drops[0].expectedValue);
    });

    test('the worker price map taxes ordinary sales but preserves already-net valuations', () => {
        mocks.itemDetails[INNER].isTradable = true;
        const priceMap = expectedValueCalculator.buildPriceMap([OUTER, INNER, CHEST_HRID], mocks.initData);

        expect(priceMap[INNER]).toEqual({
            price: 1000 * (1 - MARKET_TAX),
            canBeSold: false,
            missingCount: 0,
            estimated: false,
            estimatedCount: 0,
        });
        expect(priceMap[GEM_HRID]).toEqual({
            price: 1000,
            canBeSold: true,
            missingCount: 0,
            estimated: false,
            estimatedCount: 0,
        });
        expect(priceMap[JUNK_HRID]).toEqual({
            price: 50,
            canBeSold: false,
            missingCount: 0,
            estimated: false,
            estimatedCount: 0,
        });
        expect(priceMap['/items/coin']).toEqual({
            price: 1,
            canBeSold: false,
            missingCount: 0,
            estimated: false,
            estimatedCount: 0,
        });
    });

    test('a container that contains itself terminates instead of recursing forever', () => {
        mocks.initData.openableLootDropMap[INNER] = [
            { itemHrid: OUTER, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];

        const result = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData);

        expect(Number.isFinite(result.expectedValue)).toBe(true);
        expect(result.expectedValue).toBeGreaterThan(0);
    });
});

describe('nested partial containers', () => {
    const OUTER = '/items/outer_chest';
    const INNER = '/items/inner_crate';
    const UNPRICEABLE = '/items/unpriceable_thing';

    beforeEach(() => {
        mocks.itemDetails[OUTER] = { name: 'Outer Chest', isOpenable: true };
        mocks.itemDetails[INNER] = { name: 'Inner Crate', isOpenable: true };
        mocks.itemDetails[UNPRICEABLE] = { name: 'Unpriceable Thing', isTradable: true };
        mocks.initData.openableLootDropMap[OUTER] = [{ itemHrid: INNER, dropRate: 1, minCount: 1, maxCount: 1 }];
        mocks.initData.openableLootDropMap[INNER] = [
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: UNPRICEABLE, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
    });

    test("a nested crate's unpriceable drop makes the chest around it partial too", () => {
        // The nested value used to come back as a bare number, so the crate's missing
        // drop was dropped on the floor and the chest reported a confident figure
        const result = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData);

        expect(result.missingCount).toBe(1);
        expect(result.isPartial).toBe(true);
    });

    test('the public path counts the nested missing drop too', () => {
        // getDropBreakdown used to keep only the nested value and drop its
        // missing count, so tooltips and task valuations read a partial chest
        // as firm even after the container path had learned better
        expectedValueCalculator.isInitialized = true;
        try {
            const result = expectedValueCalculator.calculateExpectedValue(OUTER);

            expect(result.missingCount).toBe(1);
            expect(result.isPartial).toBe(true);
        } finally {
            expectedValueCalculator.isInitialized = false;
        }
    });

    test('a cache hit on the crate still reports the chest as partial', () => {
        expectedValueCalculator.calculateContainerValue(INNER, mocks.initData);
        const result = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData);

        expect(result.missingCount).toBe(1);
    });

    test('a value the cycle guard truncated is not cached', () => {
        // The chest contains the crate and the crate contains the chest, so whichever
        // is asked for first has a branch cut off. Caching that figure would serve an
        // artefact of where the recursion happened to start.
        mocks.initData.openableLootDropMap[INNER] = [
            { itemHrid: OUTER, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];

        const result = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData);

        expect(result.expectedValue).toBeGreaterThan(0);
        expect(expectedValueCalculator.containerCache.has(OUTER)).toBe(false);
        expect(expectedValueCalculator.containerCache.has(INNER)).toBe(false);
    });
});

describe('partially priceable containers', () => {
    const PARTIAL = '/items/partial_chest';
    const UNPRICEABLE = '/items/unpriceable_thing';

    beforeEach(() => {
        mocks.itemDetails[PARTIAL] = { name: 'Partial Chest', isOpenable: true };
        mocks.itemDetails[UNPRICEABLE] = { name: 'Unpriceable Thing', isTradable: true };
        mocks.initData.openableLootDropMap[PARTIAL] = [
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: UNPRICEABLE, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        expectedValueCalculator.isInitialized = true;
    });

    test('a drop nobody can price is counted, so the total is known to be a floor', () => {
        // The count used to go into a local nobody read, so a chest whose best item had
        // no market data reported a confident small number instead of "at least this much"
        const result = expectedValueCalculator.calculateContainerValue(PARTIAL, mocks.initData);

        expect(result.missingCount).toBe(1);
        expect(result.isPartial).toBe(true);
        expect(result.expectedValue).toBeGreaterThan(0);
    });

    test('a fully priced container is not partial', () => {
        mocks.prices[UNPRICEABLE] = 10;

        const result = expectedValueCalculator.calculateContainerValue(PARTIAL, mocks.initData);

        expect(result.missingCount).toBe(0);
        expect(result.isPartial).toBe(false);
    });

    test('calculateExpectedValue carries the same verdict to whoever draws it', () => {
        const evData = expectedValueCalculator.calculateExpectedValue(PARTIAL);

        expect(evData.missingCount).toBe(1);
        expect(evData.isPartial).toBe(true);
    });

    test('calculateSingleContainer still answers with a bare number', () => {
        expect(expectedValueCalculator.calculateSingleContainer(PARTIAL, mocks.initData)).toBeGreaterThan(0);
        expect(expectedValueCalculator.calculateSingleContainer('/items/not_a_container', mocks.initData)).toBeNull();
    });
});

describe('the main-thread fallback when the worker pool fails', () => {
    const PARTIAL = '/items/partial_chest';
    const UNPRICEABLE = '/items/unpriceable_thing';

    beforeEach(async () => {
        mocks.itemDetails[PARTIAL] = { name: 'Partial Chest', isOpenable: true };
        mocks.itemDetails[UNPRICEABLE] = { name: 'Unpriceable Thing', isTradable: true };
        mocks.initData.openableLootDropMap = {
            [PARTIAL]: [
                { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: UNPRICEABLE, dropRate: 1, minCount: 1, maxCount: 1 },
            ],
        };
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        // The pool now throws outright on an empty pool, and the idle reaper can
        // terminate it mid-batch, so this branch is reachable rather than theoretical
        calculateEVBatch.mockRejectedValue(new Error('worker pool gone'));
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    test('a fallback-cached container still knows how much of it could not be priced', async () => {
        // The fallback used to set containerCache alone, so a later nested lookup hit
        // the value cache, missed the count map, and called a partially priced chest
        // a firm figure
        await expectedValueCalculator.calculateNestedContainers(expectedValueCalculator.generation);

        expect(expectedValueCalculator.containerCache.has(PARTIAL)).toBe(true);
        expect(expectedValueCalculator.containerMissingCounts.get(PARTIAL)).toBe(1);
        expect(expectedValueCalculator.resolveContainerValue(PARTIAL)).toMatchObject({ missingCount: 1 });
    });

    test('the fallback does not cache a value the cycle guard truncated', async () => {
        const OUTER = '/items/outer_chest';
        const INNER = '/items/inner_crate';
        mocks.itemDetails[OUTER] = { name: 'Outer Chest', isOpenable: true };
        mocks.itemDetails[INNER] = { name: 'Inner Crate', isOpenable: true };
        mocks.initData.openableLootDropMap = {
            [OUTER]: [
                { itemHrid: INNER, dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
            ],
            [INNER]: [
                { itemHrid: OUTER, dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
            ],
        };

        await expectedValueCalculator.calculateNestedContainers(expectedValueCalculator.generation);

        // Both figures are artefacts of where the recursion started
        expect(expectedValueCalculator.containerCache.has(OUTER)).toBe(false);
        expect(expectedValueCalculator.containerCache.has(INNER)).toBe(false);
    });
});

describe('a nested container nothing in it can be priced', () => {
    const OUTER = '/items/outer_chest';
    const INNER = '/items/inner_crate';
    const UNPRICEABLE = '/items/unpriceable_thing';

    beforeEach(() => {
        mocks.itemDetails[OUTER] = { name: 'Outer Chest', isOpenable: true };
        mocks.itemDetails[INNER] = { name: 'Inner Crate', isOpenable: true };
        mocks.itemDetails[UNPRICEABLE] = { name: 'Unpriceable Thing', isTradable: true };
        mocks.initData.openableLootDropMap[OUTER] = [{ itemHrid: INNER, dropRate: 1, minCount: 1, maxCount: 1 }];
        mocks.initData.openableLootDropMap[INNER] = [{ itemHrid: UNPRICEABLE, dropRate: 1, minCount: 1, maxCount: 1 }];
    });

    test('its missing count is recorded even though its value is zero', () => {
        // Caching gated on a positive total, so an all-unpriced crate was never entered
        // in containerMissingCounts at all — it resolves to 0 rather than null, so the
        // chest around it saw a priced drop with nothing missing behind it
        expectedValueCalculator.calculateContainerValue(INNER, mocks.initData);

        expect(expectedValueCalculator.containerMissingCounts.get(INNER)).toBe(1);
    });

    test('the worker path and the main path agree on how much is missing', () => {
        const mainPath = expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData).missingCount;

        const priceMap = expectedValueCalculator.buildPriceMap([OUTER, INNER], mocks.initData);
        const workerPath = expectedValueCalculator.countUnpricedDrops(
            mocks.initData.openableLootDropMap[OUTER],
            priceMap
        );

        expect(mainPath).toBe(1);
        expect(workerPath).toBe(mainPath);
    });
});

describe('a self-dropping openable', () => {
    // The live Purple's Gift drops itself at 2%: each copy is another opening, so the rest of its table is worth
    // 1 / (1 - 0.02) of itself, not a partial figure
    const PURPLES_GIFT = '/items/purples_gift';
    const SELF_RATE = 0.02;

    beforeEach(() => {
        mocks.itemDetails[PURPLES_GIFT] = { name: "Purple's Gift", isOpenable: true, isTradable: true };
        mocks.itemDetails['/items/coin'] = { name: 'Gold' };
        mocks.initData.openableLootDropMap = {
            [PURPLES_GIFT]: [
                { itemHrid: '/items/coin', dropRate: 1, minCount: 30000, maxCount: 60000 },
                { itemHrid: '/items/coin', dropRate: 0.1, minCount: 150000, maxCount: 300000 },
                { itemHrid: PURPLES_GIFT, dropRate: SELF_RATE, minCount: 1, maxCount: 1 },
            ],
        };
        delete mocks.prices[PURPLES_GIFT];
    });

    const rest = 45000 + 0.1 * 225000;

    test('the self-drop is a geometric return, and the container is not partial for it', () => {
        const gift = expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData);
        expect(gift.expectedValue).toBeCloseTo(rest / (1 - SELF_RATE), 6);
        expect(gift.missingCount).toBe(0);
        expect(gift.isPartial).toBe(false);
        // Nothing was cut off, so it is cached for the next reader
        expect(expectedValueCalculator.containerCache.get(PURPLES_GIFT)).toBeCloseTo(rest / (1 - SELF_RATE), 6);
    });

    test('a stack of copies per opening still converges, and one copy or more per opening stays unpriced', () => {
        mocks.initData.openableLootDropMap[PURPLES_GIFT][2] = {
            itemHrid: PURPLES_GIFT,
            dropRate: 0.25,
            minCount: 1,
            maxCount: 3,
        };
        expect(expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData).expectedValue).toBeCloseTo(
            rest / (1 - 0.5),
            6
        );
        mocks.initData.openableLootDropMap[PURPLES_GIFT][2] = {
            itemHrid: PURPLES_GIFT,
            dropRate: 1,
            minCount: 1,
            maxCount: 1,
        };
        const never = expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData);
        expect(never.isPartial).toBe(true);
    });

    test('the breakdown shows the self row at the full opening value and its total agrees', () => {
        expectedValueCalculator.isInitialized = true;
        try {
            const ev = expectedValueCalculator.calculateExpectedValue(PURPLES_GIFT);
            expect(ev.isPartial).toBe(false);
            expect(ev.expectedValue).toBeCloseTo(rest / (1 - SELF_RATE), 6);
        } finally {
            expectedValueCalculator.isInitialized = false;
        }
    });

    test('the worker cache agrees with the main path and is not partial', async () => {
        const mainPath = expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData);
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockReset();
        calculateEVBatch.mockImplementation(async (containers) =>
            containers.map(({ containerHrid }) => ({ containerHrid, ev: mainPath.expectedValue }))
        );
        await expectedValueCalculator.calculateNestedContainers(expectedValueCalculator.generation);

        expect(expectedValueCalculator.containerMissingCounts.get(PURPLES_GIFT)).toBe(0);
        // The price map hands the worker the full opening value for the self row
        const map = expectedValueCalculator.buildPriceMap([PURPLES_GIFT], mocks.initData);
        expect(map[PURPLES_GIFT].price).toBeCloseTo(rest / (1 - SELF_RATE), 6);
    });

    test('one unpriced drop is one unpriced drop in the breakdown, not one more for the self row', async () => {
        // The self row's price is the container's own opening value, which already carries the one unpriced
        // drop; adding that count to the self row reported two unpriced drops for a table with one
        mocks.initData.openableLootDropMap[PURPLES_GIFT].push({
            itemHrid: '/items/unlisted_thing',
            dropRate: 1,
            minCount: 1,
            maxCount: 1,
        });
        mocks.itemDetails['/items/unlisted_thing'] = { name: 'Unlisted Thing', isTradable: true };
        expectedValueCalculator.isInitialized = true;
        try {
            const ev = expectedValueCalculator.calculateExpectedValue(PURPLES_GIFT);
            expect(ev.isPartial).toBe(true);
            expect(ev.missingCount).toBe(1);
            expect(expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData).missingCount).toBe(1);

            // The worker path records its own count through the real caller
            const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
            calculateEVBatch.mockReset();
            calculateEVBatch.mockImplementation(async (containers) =>
                containers.map(({ containerHrid }) => ({ containerHrid, ev: 1 }))
            );
            expectedValueCalculator.containerMissingCounts.clear();
            await expectedValueCalculator.calculateNestedContainers(expectedValueCalculator.generation);
            expect(expectedValueCalculator.containerMissingCounts.get(PURPLES_GIFT)).toBe(1);
        } finally {
            expectedValueCalculator.isInitialized = false;
        }
    });

    test('a gross pass and an explicit-rate pass scale the same way', () => {
        const gross = expectedValueCalculator.calculateContainerValue(PURPLES_GIFT, mocks.initData, {
            path: new Set(),
            truncated: false,
            gross: true,
        });
        expect(gross.expectedValue).toBeCloseTo(rest / (1 - SELF_RATE), 6);
        expect(expectedValueCalculator.containerCache.has(PURPLES_GIFT)).toBe(false);
    });
});

describe('truncation is per branch, not per traversal', () => {
    const PARENT = '/items/parent_chest';
    const CYCLIC = '/items/cyclic_chest';
    const SIBLING = '/items/sibling_crate';
    const PARTNER = '/items/cyclic_partner';

    beforeEach(() => {
        for (const hrid of [PARENT, CYCLIC, SIBLING, PARTNER]) {
            mocks.itemDetails[hrid] = { name: hrid, isOpenable: true };
        }
        mocks.initData.openableLootDropMap[PARENT] = [
            { itemHrid: CYCLIC, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: SIBLING, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        // Contains itself through another chest (a direct self-drop is a geometric sum, not a cycle): valuing
        // it cuts a branch off
        mocks.initData.openableLootDropMap[CYCLIC] = [
            { itemHrid: PARTNER, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        mocks.initData.openableLootDropMap[PARTNER] = [
            { itemHrid: CYCLIC, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        mocks.initData.openableLootDropMap[SIBLING] = [{ itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 }];
    });

    test('a cyclic sibling does not stop unrelated branches being cached', () => {
        // The flag was never reset, so one self-cyclic container disabled caching for
        // every container costed after it — the whole traversal recomputed from scratch
        expectedValueCalculator.calculateContainerValue(PARENT, mocks.initData);

        expect(expectedValueCalculator.containerCache.has(SIBLING)).toBe(true);
        // ...while the two that genuinely had a branch cut off stay uncached
        expect(expectedValueCalculator.containerCache.has(CYCLIC)).toBe(false);
        expect(expectedValueCalculator.containerCache.has(PARENT)).toBe(false);
    });
});

describe('drops priced only by the value map', () => {
    const OUTER = '/items/outer_chest';
    const INNER = '/items/inner_crate';

    beforeEach(() => {
        mocks.itemDetails[OUTER] = { name: 'Outer Chest', isOpenable: true };
        mocks.itemDetails[INNER] = { name: 'Inner Crate', isOpenable: true };
        mocks.initData.openableLootDropMap[OUTER] = [{ itemHrid: INNER, dropRate: 1, minCount: 1, maxCount: 1 }];
        mocks.initData.openableLootDropMap[INNER] = [
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: JUNK_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        mocks.estimatedPrices.add(JUNK_HRID);
        expectedValueCalculator.isInitialized = true;
    });

    test('a crate priced partly by the value map counts the estimate and keeps the same figure', () => {
        const estimated = expectedValueCalculator.calculateExpectedValue(INNER);
        mocks.estimatedPrices.clear();
        const firm = expectedValueCalculator.calculateExpectedValue(INNER);

        expect(estimated).toMatchObject({ estimatedCount: 1, isEstimated: true, isPartial: false });
        expect(firm).toMatchObject({ estimatedCount: 0, isEstimated: false });
        expect(estimated.expectedValue).toBe(firm.expectedValue);
    });

    test('a chest around it inherits the count, on the direct path and from the cache', () => {
        expect(expectedValueCalculator.calculateExpectedValue(OUTER).estimatedCount).toBe(1);
        expect(expectedValueCalculator.calculateContainerValue(OUTER, mocks.initData).estimatedCount).toBe(1);
        // Now served from the container cache
        expect(expectedValueCalculator.resolveContainerValue(OUTER)).toMatchObject({ estimatedCount: 1 });
    });

    test('the worker recount agrees with the main path', () => {
        const priceMap = {
            [GEM_HRID]: { price: 1000, canBeSold: true, estimated: false, estimatedCount: 0 },
            [JUNK_HRID]: { price: 50, canBeSold: true, estimated: true, estimatedCount: 0 },
        };
        expect(expectedValueCalculator.countEstimatedDrops(mocks.initData.openableLootDropMap[INNER], priceMap)).toBe(
            1
        );
        // An unpriced drop is missing, not estimated
        priceMap[JUNK_HRID] = { price: null, canBeSold: false, estimated: false, estimatedCount: 0 };
        expect(expectedValueCalculator.countEstimatedDrops(mocks.initData.openableLootDropMap[INNER], priceMap)).toBe(
            0
        );
    });

    test('a ~ marks the formatted figure, and a partial one keeps its floor mark', () => {
        const ev = expectedValueCalculator.calculateExpectedValue(INNER);
        expect(expectedValueCalculator.formatExpectedValue(ev)).toBe(`~${Math.round(ev.expectedValue)}`);
        const partial = { ...ev, isPartial: true, missingCount: 2 };
        expect(expectedValueCalculator.formatExpectedValue(partial)).toContain('≥ ~');
    });
});

describe('formatExpectedValue', () => {
    const round = (n) => String(Math.round(n));

    test('a complete total is just the figure', () => {
        expect(
            expectedValueCalculator.formatExpectedValue(
                { expectedValue: 1500, missingCount: 0, isPartial: false },
                round
            )
        ).toBe('1500');
    });

    test('a partial total says it is a floor and how much is missing', () => {
        expect(
            expectedValueCalculator.formatExpectedValue(
                { expectedValue: 1500, missingCount: 2, isPartial: true },
                round
            )
        ).toBe('\u2265 1500 (2 drops unpriced)');
    });

    test('one unpriced drop is a drop, not drops', () => {
        expect(
            expectedValueCalculator.formatExpectedValue({ expectedValue: 10, missingCount: 1, isPartial: true }, round)
        ).toBe('\u2265 10 (1 drop unpriced)');
    });

    test('nothing to say is a dash rather than a number', () => {
        expect(expectedValueCalculator.formatExpectedValue(null, round)).toBe('--');
        expect(expectedValueCalculator.formatExpectedValue({ expectedValue: null }, round)).toBe('--');
    });
});

/**
 * invalidateCache() never used to be called: containerCache filled in once at
 * initialize() and then never recomputed, so a pricing-mode switch, the +1 tick
 * toggle, or a market price update left every openable container (and anything
 * priced off one — alchemy crate revenue, task profit, ...) reading stale
 * numbers until the page reloaded. These tests are against the real
 * setupInvalidationListeners() registration made when the module was imported
 * at the top of this file — same as production, where it is registered once,
 * permanently, at module load.
 */
describe('cache invalidation on pricing changes', () => {
    beforeEach(async () => {
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockReset();
        calculateEVBatch.mockImplementation(async (containerData) =>
            containerData.map((c) => ({ containerHrid: c.containerHrid, ev: 42 }))
        );

        // The listeners this whole describe block exercises are wired up inside
        // initialize() (see its doc comment), not eagerly at module load — so an
        // initial pass has to run before there is anything to trigger.
        if (!expectedValueCalculator._listenersRegistered) {
            await expectedValueCalculator.initialize();
        }
    });

    afterEach(() => {
        if (expectedValueCalculator._invalidateTimer) {
            clearTimeout(expectedValueCalculator._invalidateTimer);
            expectedValueCalculator._invalidateTimer = null;
        }
        vi.useRealTimers();
    });

    test("the game's value map arriving schedules an invalidate", () => {
        vi.useFakeTimers();
        const invalidateSpy = vi.spyOn(expectedValueCalculator, 'invalidateCache').mockImplementation(() => {});

        const handlers = mocks.gameListeners.get('market_item_values_updated');
        expect(handlers?.size).toBeGreaterThan(0);
        handlers.forEach((handler) => handler({}));
        vi.runOnlyPendingTimers();

        expect(invalidateSpy).toHaveBeenCalledTimes(1);
        invalidateSpy.mockRestore();
    });

    test.each([
        'profitCalc_pricingMode',
        'profitCalc_patientTickBuy',
        'profitCalc_patientTickSell',
        'profitCalc_ironCowValuation',
        'expectedValue_respectPricingMode',
        'expectedValue_includeCowbells',
    ])('a %s change schedules an invalidate, debounced', (settingKey) => {
        vi.useFakeTimers();
        const invalidateSpy = vi.spyOn(expectedValueCalculator, 'invalidateCache').mockImplementation(() => {});

        const callbacks = mocks.settingChangeCallbacks.get(settingKey);
        expect(callbacks?.size).toBeGreaterThan(0);
        callbacks.forEach((cb) => cb());

        // Not yet — the whole point of the debounce is to coalesce a burst
        expect(invalidateSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(299);
        expect(invalidateSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(invalidateSpy).toHaveBeenCalledTimes(1);

        invalidateSpy.mockRestore();
    });

    test('a market price update also schedules an invalidate', () => {
        vi.useFakeTimers();
        const invalidateSpy = vi.spyOn(expectedValueCalculator, 'invalidateCache').mockImplementation(() => {});

        expect(mocks.marketListeners.length).toBeGreaterThan(0);
        mocks.marketListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(300);

        expect(invalidateSpy).toHaveBeenCalledTimes(1);
        invalidateSpy.mockRestore();
    });

    test('a price burst that moved no price schedules nothing; one that moved a price does', () => {
        vi.useFakeTimers();
        const invalidateSpy = vi.spyOn(expectedValueCalculator, 'invalidateCache').mockImplementation(() => {});

        const unmoved = { full: false, keys: new Set(), hrids: new Set(), touched: new Set(['/items/egg:0']) };
        mocks.marketListeners.forEach((cb) => cb(unmoved));
        vi.advanceTimersByTime(300);
        expect(invalidateSpy).not.toHaveBeenCalled();

        const moved = {
            full: false,
            keys: new Set(['/items/egg:0']),
            hrids: new Set(['/items/egg']),
            touched: new Set(['/items/egg:0']),
        };
        mocks.marketListeners.forEach((cb) => cb(moved));
        vi.advanceTimersByTime(300);
        expect(invalidateSpy).toHaveBeenCalledTimes(1);

        mocks.marketListeners.forEach((cb) => cb({ full: true, keys: new Set(), hrids: new Set() }));
        vi.advanceTimersByTime(300);
        expect(invalidateSpy).toHaveBeenCalledTimes(2);
        invalidateSpy.mockRestore();
    });

    test('a burst of triggers coalesces into a single invalidate', () => {
        vi.useFakeTimers();
        const invalidateSpy = vi.spyOn(expectedValueCalculator, 'invalidateCache').mockImplementation(() => {});

        mocks.settingChangeCallbacks.get('profitCalc_pricingMode').forEach((cb) => cb());
        vi.advanceTimersByTime(100);
        mocks.settingChangeCallbacks.get('profitCalc_patientTickSell').forEach((cb) => cb());
        vi.advanceTimersByTime(100);
        mocks.marketListeners.forEach((cb) => cb());
        vi.advanceTimersByTime(299); // just under the window from the last trigger

        expect(invalidateSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(invalidateSpy).toHaveBeenCalledTimes(1);

        invalidateSpy.mockRestore();
    });

    test('a finished pass bumps the completion count after invalidation bumped the generation', async () => {
        await expectedValueCalculator.initialize();
        const generation = expectedValueCalculator.generation;
        const completions = expectedValueCalculator.completions;
        expectedValueCalculator.invalidateCache();
        expect(expectedValueCalculator.generation).toBe(generation + 1);
        expect(expectedValueCalculator.completions).toBe(completions);
        await expectedValueCalculator.initialize();
        expect(expectedValueCalculator.generation).toBe(generation + 1);
        expect(expectedValueCalculator.completions).toBe(completions + 1);
    });

    test('concurrent initialize() calls share one pass and emit once', async () => {
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockClear();
        mocks.emitted = [];

        const first = expectedValueCalculator.initialize();
        const second = expectedValueCalculator.initialize();

        expect(second).toBe(first);
        expect(await Promise.all([first, second])).toEqual([true, true]);
        expect(mocks.emitted.filter((e) => e === 'expected_value_initialized')).toHaveLength(1);
        const passes = calculateEVBatch.mock.calls.length;
        expect(passes).toBeGreaterThan(0);

        // Once settled the slot is free and a published calculator short-circuits
        expect(expectedValueCalculator._initPromise).toBe(null);
        expect(await expectedValueCalculator.initialize()).toBe(true);
        expect(calculateEVBatch.mock.calls.length).toBe(passes);
    });

    test('invalidateCache during a pass supersedes it with a fresh shared pass', async () => {
        let resolveFirst;
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockClear();
        calculateEVBatch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        const stale = expectedValueCalculator.initialize();
        expectedValueCalculator.invalidateCache();
        const fresh = expectedValueCalculator._initPromise;

        expect(fresh).not.toBe(stale);
        expect(expectedValueCalculator.initialize()).toBe(fresh);

        resolveFirst([{ containerHrid: CHEST_HRID, ev: 111 }]);
        expect(await stale).toBe(false);
        expect(await fresh).toBe(true);
        expect(expectedValueCalculator.isInitialized).toBe(true);
        // The superseded pass finishing must not have cleared the newer pass's slot early
        expect(expectedValueCalculator.containerCache.get(CHEST_HRID)).not.toBe(111);
    });

    test('cleanup then initialize starts a fresh pass', async () => {
        let resolveFirst;
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        const old = expectedValueCalculator.initialize();
        expectedValueCalculator.cleanup();
        expect(expectedValueCalculator._initPromise).toBe(null);

        const fresh = expectedValueCalculator.initialize();
        expect(fresh).not.toBe(old);
        resolveFirst([{ containerHrid: CHEST_HRID, ev: 111 }]);
        expect(await old).toBe(false);
        expect(await fresh).toBe(true);
    });

    test('invalidateCache bumps the generation, clears the cache, and recomputes', async () => {
        await expectedValueCalculator.initialize();
        expect(expectedValueCalculator.isInitialized).toBe(true);
        expectedValueCalculator.containerCache.set(CHEST_HRID, 999); // a stale figure
        const generationBefore = expectedValueCalculator.generation;

        expectedValueCalculator.invalidateCache();

        expect(expectedValueCalculator.generation).toBe(generationBefore + 1);
        // invalidateCache re-initializes synchronously (fire-and-forget); let its
        // awaits settle before asserting the recomputed figure landed
        await vi.waitFor(() => expect(expectedValueCalculator.isInitialized).toBe(true));
        expect(expectedValueCalculator.containerCache.get(CHEST_HRID)).not.toBe(999);
    });

    test('invalidateCache does not recompute when game data is not loaded', () => {
        mocks.initData = null;
        const initSpy = vi.spyOn(expectedValueCalculator, 'initialize');

        expectedValueCalculator.invalidateCache();

        expect(initSpy).not.toHaveBeenCalled();
        initSpy.mockRestore();
    });

    test('an initialize() pass superseded mid-flight reports failure and leaves isInitialized alone', async () => {
        let resolveFirst;
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        const pass = expectedValueCalculator.initialize();
        // Something else (invalidateCache) supersedes this pass while its first
        // worker call is still pending
        expectedValueCalculator.generation++;
        resolveFirst([{ containerHrid: CHEST_HRID, ev: 111 }]);

        const result = await pass;

        expect(result).toBe(false);
        expect(expectedValueCalculator.isInitialized).toBe(false);
    });

    test('a superseded calculateNestedContainers pass does not write its stale results into the cache', async () => {
        let resolveFirst;
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        const generation = expectedValueCalculator.generation;
        const pass = expectedValueCalculator.calculateNestedContainers(generation);

        // Supersede mid-flight, the same way invalidateCache() would
        expectedValueCalculator.generation++;
        resolveFirst([{ containerHrid: CHEST_HRID, ev: 111 }]);
        await pass;

        expect(expectedValueCalculator.containerCache.has(CHEST_HRID)).toBe(false);
    });

    test('cleanup while a pass is in flight leaves it unpublished, so re-initialize re-registers listeners', async () => {
        let resolveFirst;
        const { calculateEVBatch } = await import('../../utils/ev-worker-manager.js');
        calculateEVBatch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFirst = resolve;
                })
        );

        const pass = expectedValueCalculator.initialize();
        // A character switch tears the feature down while the worker is busy
        expectedValueCalculator.cleanup();
        resolveFirst([{ containerHrid: CHEST_HRID, ev: 111 }]);

        expect(await pass).toBe(false);
        expect(expectedValueCalculator.isInitialized).toBe(false);
        expect(expectedValueCalculator.containerCache.has(CHEST_HRID)).toBe(false);

        // The registry's re-initialize must do real work, listeners included
        expect(await expectedValueCalculator.initialize()).toBe(true);
        expect(mocks.marketListeners.length).toBeGreaterThan(0);
        expect(mocks.settingChangeCallbacks.get('profitCalc_pricingMode')?.size).toBeGreaterThan(0);
    });

    test('cleanup during the market fetch leaves the pass unpublished', async () => {
        expectedValueCalculator.cleanup();
        mocks.marketLoaded = false;
        let resolveFetch;
        const marketAPI = (await import('../../api/marketplace.js')).default;
        marketAPI.fetch.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveFetch = resolve;
                })
        );

        const pass = expectedValueCalculator.initialize();
        expectedValueCalculator.cleanup();
        mocks.marketLoaded = true;
        resolveFetch();

        expect(await pass).toBe(false);
        expect(expectedValueCalculator.isInitialized).toBe(false);

        expect(await expectedValueCalculator.initialize()).toBe(true);
        expect(mocks.marketListeners.length).toBeGreaterThan(0);
    });

    // Guard, not a regression test: the calculator never read this setting, so it passes on the older code
    // too. It pins the contract that the setting is the tooltip row alone (tooltip-prices.js checks it) and
    // that switching it never reaches the calculator, which net worth, badges, combat stats, the loot log
    // and task values read whatever the tooltip setting says.
    test('the tooltip setting is not one the calculator listens to, so toggling it leaves it up with its cache', async () => {
        await expectedValueCalculator.initialize();
        expect(expectedValueCalculator.isInitialized).toBe(true);
        const before = expectedValueCalculator.getCachedValue(CHEST_HRID);
        expect(before).not.toBeNull();

        expect(mocks.settingChangeCallbacks.get('itemTooltip_expectedValue')?.size ?? 0).toBe(0);
        for (const value of [false, true, false]) {
            mocks.settings.itemTooltip_expectedValue = value;
            mocks.settingChangeCallbacks.get('itemTooltip_expectedValue')?.forEach((cb) => cb());
        }

        expect(expectedValueCalculator.isInitialized).toBe(true);
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBe(before);
        expect(expectedValueCalculator.calculateExpectedValue(CHEST_HRID)).not.toBeNull();
        delete mocks.settings.itemTooltip_expectedValue;
    });

    test('cleanup unregisters every setting listener and the market listener', () => {
        expectedValueCalculator.cleanup();

        for (const key of [
            'profitCalc_pricingMode',
            'profitCalc_patientTickBuy',
            'profitCalc_patientTickSell',
            'profitCalc_ironCowValuation',
            'expectedValue_respectPricingMode',
            'expectedValue_includeCowbells',
        ]) {
            expect(mocks.settingChangeCallbacks.get(key)?.size ?? 0).toBe(0);
        }
        expect(mocks.marketListeners.length).toBe(0);

        // Re-register so listeners are live for any test file run after this one
        // shares this module instance (vitest workers reuse the module registry
        // within a file, but keeping the singleton's contract intact is cheap)
        expectedValueCalculator.setupInvalidationListeners();
        expect(mocks.marketListeners.length).toBeGreaterThan(0);
    });
});

describe('calculateGrossContainerValue', () => {
    test('leaves the contents untaxed and never touches the shared cache', () => {
        const taxed = expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);
        expect(taxed).toBeCloseTo(500 * (1 - MARKET_TAX) + 150 + 100, 6);
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBeCloseTo(taxed, 6);

        const gross = expectedValueCalculator.calculateGrossContainerValue(CHEST_HRID);

        expect(gross).toBeCloseTo(500 + 150 + 100, 6);
        // The sale-valued figure every other consumer reads is unchanged
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBeCloseTo(taxed, 6);
    });

    test('does not read a cached taxed value or write one when cold', () => {
        expectedValueCalculator.calculateGrossContainerValue(CHEST_HRID);
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBeNull();
    });

    test('takes Cowbells at a tenth of the untaxed bag, leaving the taxed path alone', () => {
        mocks.prices['/items/bag_of_10_cowbells'] = 1000;
        const ctx = { path: new Set(), truncated: false, gross: true };

        expect(expectedValueCalculator.resolveSellSideValue('/items/cowbell', 0, ctx).value).toBeCloseTo(100, 6);
        expect(expectedValueCalculator.resolveSellSideValue('/items/cowbell').value).toBeCloseTo(
            (1000 * (1 - COWBELL_BAG_TAX)) / 10,
            6
        );
    });
});

describe('dungeon token tax', () => {
    const TOKEN = '/items/chimerical_token';
    const TOKEN_CHEST = '/items/token_chest';

    test('crate EV counts a token net of the sell tax, not the raw shop-item price', () => {
        mocks.dungeonTokenValues[TOKEN] = 1000;
        mocks.initData.openableLootDropMap[TOKEN_CHEST] = [{ itemHrid: TOKEN, dropRate: 1, minCount: 3, maxCount: 3 }];
        mocks.itemDetails[TOKEN_CHEST] = { name: 'Token Chest', isOpenable: true };
        expect(expectedValueCalculator.calculateSingleContainer(TOKEN_CHEST, mocks.initData)).toBeCloseTo(
            3 * 1000 * (1 - MARKET_TAX),
            6
        );
    });

    test('the gross and zero-rate passes leave tokens untaxed; an explicit rate nets at that rate', () => {
        mocks.dungeonTokenValues[TOKEN] = 1000;
        const gross = { path: new Set(), truncated: false, gross: true };
        expect(expectedValueCalculator.resolveSellSideValue(TOKEN, 0, gross).value).toBe(1000);
        expect(expectedValueCalculator.resolveSellSideValue(TOKEN, 0, { saleTaxRate: 0 }).value).toBe(1000);
        expect(expectedValueCalculator.resolveSellSideValue(TOKEN, 0, { saleTaxRate: 0.1 }).value).toBeCloseTo(900, 6);
    });
});

describe('calculateContainerValueAtTaxRate', () => {
    // 500 (gem, sellable) + 150 (untradable junk, exempt) + 100 (coin, exempt)
    test('an Iron Cow rate on a standard live character leaves sellable contents untaxed', () => {
        expect(expectedValueCalculator.calculateContainerValueAtTaxRate(CHEST_HRID, 0)).toBeCloseTo(750, 6);
        // The live path is unchanged and nothing leaked into its cache
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBeNull();
        expect(expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData)).toBeCloseTo(
            500 * (1 - MARKET_TAX) + 250,
            6
        );
    });

    test('a market rate on a live Iron Cow taxes the sellable contents only', () => {
        mocks.ironCow = true;
        expect(expectedValueCalculator.calculateContainerValueAtTaxRate(CHEST_HRID, MARKET_TAX)).toBeCloseTo(
            500 * (1 - MARKET_TAX) + 250,
            6
        );
        // The live Iron Cow path stays untaxed
        expect(expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData)).toBeCloseTo(750, 6);
    });

    test('a cached live figure is not read, and a rate pass does not feed the cache', () => {
        expectedValueCalculator.calculateSingleContainer(CHEST_HRID, mocks.initData);
        const cached = expectedValueCalculator.getCachedValue(CHEST_HRID);
        expect(expectedValueCalculator.calculateContainerValueAtTaxRate(CHEST_HRID, 0)).toBeCloseTo(750, 6);
        expect(expectedValueCalculator.getCachedValue(CHEST_HRID)).toBe(cached);
    });

    test('a nested container is re-valued at the rate rather than read from the cache', () => {
        const OUTER = '/items/test_outer';
        mocks.itemDetails[OUTER] = { name: 'Outer', isOpenable: true };
        mocks.initData.openableLootDropMap[OUTER] = [{ itemHrid: CHEST_HRID, dropRate: 1, minCount: 1, maxCount: 1 }];
        expectedValueCalculator.calculateSingleContainer(OUTER, mocks.initData); // warms the cache, taxed
        expect(expectedValueCalculator.calculateContainerValueAtTaxRate(OUTER, 0)).toBeCloseTo(750, 6);
    });

    test('a cowbell takes its bag rate on a market rate and none at 0, whatever the live character is', () => {
        mocks.prices['/items/bag_of_10_cowbells'] = 1000;
        mocks.ironCow = true;
        const ctx = (saleTaxRate) => ({ path: new Set(), truncated: false, saleTaxRate });
        expect(expectedValueCalculator.resolveSellSideValue('/items/cowbell', 0, ctx(0)).value).toBeCloseTo(100, 6);
        expect(expectedValueCalculator.resolveSellSideValue('/items/cowbell', 0, ctx(MARKET_TAX)).value).toBeCloseTo(
            (1000 * (1 - COWBELL_BAG_TAX)) / 10,
            6
        );
    });
});

describe('cleanup', () => {
    test('cleanup empties every per-container count, the estimated one included', () => {
        expectedValueCalculator.containerCache.set(CHEST_HRID, 5);
        expectedValueCalculator.containerMissingCounts.set(CHEST_HRID, 1);
        expectedValueCalculator.containerEstimatedCounts.set(CHEST_HRID, 2);

        expectedValueCalculator.cleanup();

        expect(expectedValueCalculator.containerCache.size).toBe(0);
        expect(expectedValueCalculator.containerMissingCounts.size).toBe(0);
        expect(expectedValueCalculator.containerEstimatedCounts.size).toBe(0);
    });
});

describe('untradable capes in a chest', () => {
    const CAPE = '/items/chimerical_quiver';
    const REFINED = '/items/chimerical_quiver_refined';
    const MIRROR = '/items/mirror_of_protection';
    const back = { equipmentDetail: { type: '/equipment_types/back' } };

    beforeEach(() => {
        mocks.itemDetails[CAPE] = { name: 'Chimerical Quiver', ...back };
        mocks.itemDetails[REFINED] = { name: 'Chimerical Quiver (Refined)', ...back };
        mocks.prices[MIRROR] = 800_000;
        mocks.initData = {
            openableLootDropMap: {
                [CHEST_HRID]: [
                    { itemHrid: CAPE, dropRate: 0.5, minCount: 2, maxCount: 2 },
                    { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
                ],
            },
        };
    });

    test('with the base cape at nothing, an unlisted cape drop is unpriced (a lower bound), never free', () => {
        expect(expectedValueCalculator.resolveSellSideValue(CAPE)).toBeNull();
        const chest = expectedValueCalculator.calculateContainerValue(CHEST_HRID, mocks.initData);
        expect(chest.missingCount).toBe(1);
        expect(chest.isPartial).toBe(true);
    });

    test('on the mirror setting the drop is worth the mirror, untaxed, and the chest counts it as an estimate', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        expect(expectedValueCalculator.resolveSellSideValue(CAPE)).toEqual({
            value: 800_000,
            source: 'untradableCape',
            needsTax: false,
            estimated: true,
        });
        const chest = expectedValueCalculator.calculateContainerValue(CHEST_HRID, mocks.initData);
        // 0.5 x 2 capes x 800,000 untaxed, plus the gem taxed as a sale
        expect(chest.expectedValue).toBeCloseTo(800_000 + 1000 * (1 - MARKET_TAX), 6);
        expect(chest.estimatedCount).toBe(1);
        expect(chest.missingCount).toBe(0);
    });

    test('a cape the book quotes (an Iron Cow vendor value) keeps that quote', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        mocks.prices[CAPE] = 100_000;
        expect(expectedValueCalculator.resolveSellSideValue(CAPE)).toMatchObject({
            value: 100_000,
            source: 'market',
        });
    });

    test('a refined cape, an enhanced cape or a tradable back piece is not given the base cape value', () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        mocks.itemDetails['/items/cloak'] = { name: 'Cloak', isTradable: true, ...back };
        expect(expectedValueCalculator.resolveSellSideValue(REFINED)).toBeNull();
        expect(expectedValueCalculator.resolveSellSideValue(CAPE, 5)).toBeNull();
        expect(expectedValueCalculator.resolveSellSideValue('/items/cloak')).toBeNull();
    });

    test('a change of the cape setting invalidates the cached container values', () => {
        expectedValueCalculator.setupInvalidationListeners();
        expect(mocks.settingChangeCallbacks.get('untradableCapeBaseValue')?.size).toBeGreaterThan(0);
    });
});

describe('Task Tokens and Task Crystals in a chest', () => {
    const TASK_TOKEN = '/items/task_token';
    const TASK_CRYSTAL = '/items/task_crystal';
    const SHOP_CHEST = '/items/large_treasure_chest';
    const ARTISAN = '/items/large_artisans_crate';
    const CACHE = '/items/large_meteorite_cache';
    const GIFT = '/items/purples_gift';
    const BAD_ROW = '/items/test_unlisted';

    /** The live Task Shop's four lines: `cost` (singular) in task tokens, no `outputCount` */
    const line = (itemHrid, count) => ({
        hrid: `/task_shop_items/${itemHrid.split('/').pop()}`,
        name: itemHrid,
        itemHrid,
        cost: { itemHrid: TASK_TOKEN, count },
        sortIndex: 1,
    });
    const shop = () => ({
        a: line(ARTISAN, 30),
        b: line(CACHE, 30),
        c: line(SHOP_CHEST, 30),
        d: line(TASK_CRYSTAL, 50),
    });
    // 3 gems at 1000, taxed at MARKET_TAX once as a sale: the chest line's value, and so 96 a token
    const CHEST_EV = 3000 * (1 - MARKET_TAX);
    const PER_TOKEN = CHEST_EV / 30;
    const CRYSTAL = 50 * PER_TOKEN;
    // The live Purple's Gift: the same item in two rows, a crystal, a gem, and itself at 2%
    const TOKENS_PER_OPENING = 1 * 7.5 + 0.1 * 37.5;
    const CRYSTALS_PER_OPENING = 0.1;
    const SELF = 0.02;

    beforeEach(() => {
        mocks.itemDetails[SHOP_CHEST] = { name: 'Large Treasure Chest', isOpenable: true };
        mocks.itemDetails[ARTISAN] = { name: "Large Artisan's Crate", isOpenable: true };
        mocks.itemDetails[CACHE] = { name: 'Large Meteorite Cache', isOpenable: true };
        mocks.itemDetails[GIFT] = { name: "Purple's Gift", isOpenable: true, isTradable: true };
        mocks.itemDetails[TASK_TOKEN] = { name: 'Task Token' };
        mocks.itemDetails[TASK_CRYSTAL] = { name: 'Task Crystal' };
        mocks.itemDetails[BAD_ROW] = { name: 'Unlisted', isTradable: true };
        delete mocks.prices[GIFT];
        mocks.initData = {
            itemDetailMap: {
                [SHOP_CHEST]: { isOpenable: true },
                [ARTISAN]: { isOpenable: true },
                [CACHE]: { isOpenable: true },
            },
            taskShopItemDetailMap: shop(),
            // The other two shop lines have no table of their own here: they stay unpriced and are skipped
            openableLootDropMap: {
                [SHOP_CHEST]: [{ itemHrid: GEM_HRID, dropRate: 1, minCount: 3, maxCount: 3 }],
                [GIFT]: [
                    { itemHrid: TASK_TOKEN, dropRate: 1, minCount: 5, maxCount: 10 },
                    { itemHrid: TASK_TOKEN, dropRate: 0.1, minCount: 25, maxCount: 50 },
                    { itemHrid: TASK_CRYSTAL, dropRate: 0.1, minCount: 1, maxCount: 1 },
                    { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
                    { itemHrid: GIFT, dropRate: SELF, minCount: 1, maxCount: 1 },
                ],
            },
        };
    });

    const GIFT_REST = (TOKENS_PER_OPENING + CRYSTALS_PER_OPENING * 50) * PER_TOKEN + 1000 * (1 - MARKET_TAX);

    test('a token is worth the best Task Shop line per token, net, before the calculator is marked ready', () => {
        expect(expectedValueCalculator.isInitialized).toBe(false);
        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN)).toEqual({
            value: PER_TOKEN,
            source: 'taskShop',
            needsTax: false,
            missingCount: 0,
            estimatedCount: 0,
        });
    });

    test('a shop line resting on value-map prices makes tokens, crystals and the Gift estimates too', () => {
        const ESTIMATED = '/items/estimated_gem';
        mocks.itemDetails[ESTIMATED] = { name: 'Estimated Gem', isTradable: true };
        mocks.prices[ESTIMATED] = 1000;
        mocks.estimatedPrices.add(ESTIMATED);
        mocks.initData.openableLootDropMap[SHOP_CHEST] = [
            { itemHrid: ESTIMATED, dropRate: 1, minCount: 3, maxCount: 3 },
        ];

        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN).estimatedCount).toBe(1);
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL).estimatedCount).toBe(1);
        // The gem in the Gift's own table is a listed price: only the shop's estimate can mark it
        const gift = expectedValueCalculator.calculateContainerValue(GIFT, mocks.initData);
        expect(gift.estimatedCount).toBeGreaterThan(0);
        expect(expectedValueCalculator.getDropBreakdown(GIFT).some((row) => row.estimatedCount > 0)).toBe(true);
    });

    test('a crystal is worth the tokens it costs, and the crystal line itself never wins "best per token"', () => {
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL)).toMatchObject({
            value: CRYSTAL,
            source: 'taskShop',
            needsTax: false,
            missingCount: 0,
        });
        // The crystal is a line of the shop it is valued from: it has no price of its own to win with
        expect(expectedValueCalculator._pricingTaskShop).toBe(false);
        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN).value).toBe(PER_TOKEN);
    });

    test('Purple’s Gift as the game has it (duplicate token rows, a crystal, a self-drop) is fully priced', () => {
        const gift = expectedValueCalculator.calculateContainerValue(GIFT, mocks.initData);
        expect(gift.missingCount).toBe(0);
        expect(gift.isPartial).toBe(false);
        expect(gift.estimatedCount).toBe(0);
        expect(gift.expectedValue).toBeCloseTo(GIFT_REST / (1 - SELF), 6);
    });

    test('the breakdown rows price them too, and the worker price map carries them as net values', () => {
        const rows = expectedValueCalculator.getDropBreakdown(GIFT);
        const tokenRows = rows.filter((r) => r.itemHrid === TASK_TOKEN);
        expect(tokenRows).toHaveLength(2);
        for (const row of tokenRows) expect(row).toMatchObject({ hasPriceData: true, priceEach: PER_TOKEN });
        expect(rows.find((r) => r.itemHrid === TASK_CRYSTAL)).toMatchObject({ hasPriceData: true });
        const map = expectedValueCalculator.buildPriceMap([GIFT], mocks.initData);
        expect(map[TASK_TOKEN]).toMatchObject({ price: PER_TOKEN, canBeSold: false, missingCount: 0 });
        expect(map[TASK_CRYSTAL]).toMatchObject({ price: CRYSTAL, canBeSold: false });
        expect(expectedValueCalculator.countUnpricedDrops(mocks.initData.openableLootDropMap[GIFT], map)).toBe(0);
    });

    test('with no Task Shop data they stay unpriced, so the chest is a floor rather than a firm figure', () => {
        delete mocks.initData.taskShopItemDetailMap;
        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN)).toBeNull();
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL)).toBeNull();
        const gift = expectedValueCalculator.calculateContainerValue(GIFT, mocks.initData);
        // Three unpriced rows: both token rows and the crystal
        expect(gift.missingCount).toBe(3);
        expect(gift.isPartial).toBe(true);
    });

    test('a shop line whose own contents are partly unpriced makes the token, and the chest, a floor', () => {
        mocks.initData.openableLootDropMap[SHOP_CHEST].push({
            itemHrid: BAD_ROW,
            dropRate: 1,
            minCount: 1,
            maxCount: 1,
        });
        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN).missingCount).toBe(1);
        // The crystal rests on the same token value
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL).missingCount).toBe(1);
        const gift = expectedValueCalculator.calculateContainerValue(GIFT, mocks.initData);
        expect(gift.isPartial).toBe(true);
        expect(gift.missingCount).toBe(3);
    });

    test('a market quote for the item still wins over the shop valuation', () => {
        mocks.prices[TASK_CRYSTAL] = 7000;
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL)).toMatchObject({
            value: 7000,
            source: 'market',
        });
    });

    test('a shop chest that itself dropped a token would not send the valuation round in a circle', () => {
        // Not a table the game has today (only the Gift drops task items); the guard is for one that appears
        mocks.initData.openableLootDropMap[SHOP_CHEST].push({
            itemHrid: TASK_TOKEN,
            dropRate: 1,
            minCount: 1,
            maxCount: 1,
        });
        const token = expectedValueCalculator.resolveSellSideValue(TASK_TOKEN);
        expect(token).toMatchObject({ value: PER_TOKEN, missingCount: 1 });
        expect(expectedValueCalculator._pricingTaskShop).toBe(false);
        expect(expectedValueCalculator.resolveSellSideValue(TASK_CRYSTAL)).not.toBeNull();
    });

    test('an Iron Cow character pays no tax on the shop line, and the token is not taxed on top of that', () => {
        mocks.ironCow = true;
        expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN)).toMatchObject({
            value: 3000 / 30,
            needsTax: false,
        });
    });

    describe('under another tax than the live character’s', () => {
        const ctx = (extra) => ({ path: new Set(), truncated: false, ...extra });

        test('a gross (personal-use) pass values the shop line untaxed', () => {
            expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN, 0, ctx({ gross: true })).value).toBeCloseTo(
                3000 / 30,
                6
            );
            const gift = expectedValueCalculator.calculateContainerValue(GIFT, mocks.initData, ctx({ gross: true }));
            const untaxedRest = (TOKENS_PER_OPENING + CRYSTALS_PER_OPENING * 50) * 100 + 1000;
            expect(gift.expectedValue).toBeCloseTo(untaxedRest / (1 - SELF), 6);
            expect(expectedValueCalculator.containerCache.has(GIFT)).toBe(false);
        });

        test('another player’s rate is applied to the shop line, and a rate of zero is untaxed', () => {
            const at = (rate) =>
                expectedValueCalculator.resolveSellSideValue(TASK_TOKEN, 0, ctx({ saleTaxRate: rate })).value;
            expect(at(0.1)).toBeCloseTo((3000 * 0.9) / 30, 6);
            expect(at(0)).toBeCloseTo(3000 / 30, 6);
        });

        test('the live character’s own pass is unchanged by those', () => {
            expect(expectedValueCalculator.resolveSellSideValue(TASK_TOKEN).value).toBe(PER_TOKEN);
        });
    });

    test('nothing else is treated as a Task Shop item', () => {
        expect(expectedValueCalculator.resolveTaskShopDrop(GEM_HRID)).toBeNull();
        expect(expectedValueCalculator.resolveTaskShopDrop('/items/task_badge')).toBeNull();
    });
});

describe('an estimated dungeon token or cowbell is a guess, not a firm drop', () => {
    const TOKEN = '/items/chimerical_token';
    const BAG = '/items/bag_of_10_cowbells';
    const TOKEN_CHEST = '/items/token_chest';

    beforeEach(() => {
        mocks.itemDetails[TOKEN_CHEST] = { name: 'Token Chest', isOpenable: true };
        mocks.dungeonTokenValues[TOKEN] = 1000;
    });

    const setDrops = (drops) => {
        mocks.initData.openableLootDropMap[TOKEN_CHEST] = drops;
    };

    test('a token priced from the value map counts as an estimated drop and is left out of the firm value', () => {
        mocks.estimatedTokens.add(TOKEN);
        setDrops([
            { itemHrid: TOKEN, dropRate: 1, minCount: 3, maxCount: 3 },
            { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
        ]);
        const full = expectedValueCalculator.calculateContainerValue(TOKEN_CHEST);
        expect(full.estimatedCount).toBe(1);
        expect(full.expectedValue).toBeCloseTo(3 * 1000 * (1 - MARKET_TAX) + 100, 6);
        // Coins are firm; the guessed token is dropped from the floor and counted missing
        expect(expectedValueCalculator.calculateFirmContainerValue(TOKEN_CHEST)).toBe(100);
    });

    test('a chest whose only content is an estimated token has a firm value of 0, not null', () => {
        mocks.estimatedTokens.add(TOKEN);
        setDrops([{ itemHrid: TOKEN, dropRate: 1, minCount: 1, maxCount: 1 }]);
        expect(expectedValueCalculator.calculateFirmContainerValue(TOKEN_CHEST)).toBe(0);
        expect(expectedValueCalculator.calculateContainerValue(TOKEN_CHEST).estimatedCount).toBe(1);
    });

    test('a token priced from a real listing stays firm', () => {
        setDrops([{ itemHrid: TOKEN, dropRate: 1, minCount: 2, maxCount: 2 }]);
        expect(expectedValueCalculator.calculateContainerValue(TOKEN_CHEST).estimatedCount).toBe(0);
        expect(expectedValueCalculator.calculateFirmContainerValue(TOKEN_CHEST)).toBeCloseTo(
            2 * 1000 * (1 - MARKET_TAX),
            6
        );
    });

    test('a cowbell priced off an estimated bag is estimated, and a listed bag is firm', () => {
        mocks.prices[BAG] = 1000;
        setDrops([{ itemHrid: '/items/cowbell', dropRate: 1, minCount: 10, maxCount: 10 }]);
        expect(expectedValueCalculator.calculateContainerValue(TOKEN_CHEST).estimatedCount).toBe(0);
        mocks.estimatedPrices.add(BAG);
        expectedValueCalculator.containerEstimatedCounts.clear();
        expect(expectedValueCalculator.calculateContainerValue(TOKEN_CHEST).estimatedCount).toBe(1);
        expect(expectedValueCalculator.calculateFirmContainerValue(TOKEN_CHEST)).toBe(0);
    });

    test('the sell and buy side resolvers both carry the flag', () => {
        mocks.estimatedTokens.add(TOKEN);
        mocks.prices[BAG] = 1000;
        mocks.estimatedPrices.add(BAG);
        expect(expectedValueCalculator.resolveSellSideValue(TOKEN)).toMatchObject({ estimated: true });
        expect(expectedValueCalculator.resolveBuySideValue(TOKEN)).toMatchObject({ estimated: true });
        expect(expectedValueCalculator.resolveSellSideValue('/items/cowbell')).toMatchObject({ estimated: true });
        expect(expectedValueCalculator.resolveBuySideValue('/items/cowbell')).toMatchObject({ estimated: true });
        mocks.estimatedTokens.clear();
        mocks.estimatedPrices.clear();
        expect(expectedValueCalculator.resolveSellSideValue(TOKEN).estimated).toBe(false);
    });

    test('a chest nesting a chest with an estimated token is estimated and its firm value leaves it out', () => {
        mocks.estimatedTokens.add(TOKEN);
        setDrops([{ itemHrid: TOKEN, dropRate: 1, minCount: 1, maxCount: 1 }]);
        const OUTER = '/items/outer_chest';
        mocks.itemDetails[OUTER] = { name: 'Outer', isOpenable: true };
        mocks.initData.openableLootDropMap[OUTER] = [
            { itemHrid: TOKEN_CHEST, dropRate: 1, minCount: 1, maxCount: 1 },
            { itemHrid: GEM_HRID, dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        expect(expectedValueCalculator.calculateContainerValue(OUTER).estimatedCount).toBe(1);
        expect(expectedValueCalculator.calculateFirmContainerValue(OUTER)).toBeCloseTo(1000 * (1 - MARKET_TAX), 6);
    });
});

describe('getContainerCounts', () => {
    test('returns the unpriced and estimated counts recorded with the cached value, 0 for an unknown chest', () => {
        mocks.estimatedPrices.add(GEM_HRID);
        expectedValueCalculator.calculateContainerValue(CHEST_HRID);
        expect(expectedValueCalculator.getContainerCounts(CHEST_HRID)).toEqual({ missingCount: 0, estimatedCount: 1 });
        expect(expectedValueCalculator.getContainerCounts('/items/never_costed')).toEqual({
            missingCount: 0,
            estimatedCount: 0,
        });
    });
});

describe('a chest sold per copy: the game floors the tax on each unit', () => {
    const ONLY = '/items/only_gem_chest';

    const mainThread = (price, count = 1) => {
        mocks.itemDetails[ONLY] = { name: 'Only Gem Chest', isOpenable: true };
        mocks.initData.openableLootDropMap[ONLY] = [
            { itemHrid: GEM_HRID, dropRate: 1, minCount: count, maxCount: count },
        ];
        mocks.prices[GEM_HRID] = price;
        expectedValueCalculator.containerCache.clear();
        return expectedValueCalculator.calculateContainerValue(ONLY, mocks.initData).expectedValue;
    };

    const batch = async (price, count = 1) => {
        const { calculateEVBatch } = await vi.importActual('../../utils/ev-worker-manager.js');
        const [result] = await calculateEVBatch([
            {
                containerHrid: ONLY,
                dropTable: [{ itemHrid: GEM_HRID, dropRate: 1, minCount: count, maxCount: count }],
                priceMap: { [GEM_HRID]: { price, canBeSold: true } },
                COIN_HRID: '/items/coin',
                MARKET_TAX: MARKET_TAX,
            },
        ]);
        return result.ev;
    };

    test('a drop that lists at 10 nets 9 per copy, not 9.6', () => {
        expect(mainThread(10)).toBe(9);
        expect(mainThread(10, 3)).toBe(27);
    });

    test('the startup batch agrees with the calculation of one container', async () => {
        for (const price of [10, 25, 99, 1000, 1_000_000]) {
            expect(await batch(price, 2)).toBe(mainThread(price, 2));
        }
    });

    test('the startup batch answers what the worker script it replaced did', async () => {
        const { calculateEVBatch } = await vi.importActual('../../utils/ev-worker-manager.js');
        const priceMap = {
            '/items/coin': { price: 1, canBeSold: false },
            '/items/a': { price: 1237, canBeSold: true },
            '/items/b': { price: 88.7, canBeSold: true },
            '/items/c': { price: 5000, canBeSold: false },
            '/items/d': { price: null, canBeSold: true },
        };
        const drop = (id, dropRate, minCount, maxCount) => ({ itemHrid: `/items/${id}`, dropRate, minCount, maxCount });
        const shared = { priceMap, COIN_HRID: '/items/coin', MARKET_TAX: 0.04 };
        const dropTable = [
            drop('coin', 1, 1000, 3000),
            drop('a', 0.35, 1, 4),
            drop('a', 0.02, 3, 3),
            drop('b', 0.5, 2, 3),
            drop('c', 0.01, 1, 1),
            drop('d', 1, 5, 5),
            drop('unlisted', 1, 5, 5),
            drop('c', 0, 1, 1),
            drop('c', 1, 0, 0),
        ];
        expect(
            await calculateEVBatch([
                { containerHrid: 'full', dropTable, ...shared },
                { containerHrid: 'empty', dropTable: [], ...shared },
                { containerHrid: 'none', ...shared },
                { containerHrid: 'unpriced', dropTable: [drop('d', 1, 1, 1)], ...shared },
            ])
        ).toEqual([
            { containerHrid: 'full', ev: 3266.095 },
            { containerHrid: 'empty', ev: null },
            { containerHrid: 'none', ev: null },
            { containerHrid: 'unpriced', ev: 0 },
        ]);
    });

    test('a 1,000,000 price is floored without losing a coin to float error', () => {
        expect(mainThread(1_000_000)).toBe(960_000);
    });
});
