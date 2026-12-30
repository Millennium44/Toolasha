/**
 * Networth Calculator — per-item valuation rules and the house/ability
 * category totals. Most tests drive `calculateItemValue`,
 * `calculateAllHousesCost` and `calculateAllAbilitiesCost` directly against a
 * mocked game and market; the last two blocks drive the full `calculateNetworth`
 * sweep, for the two things only the sweep decides — which prices reach the
 * worker, and which items get priced at all.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildPlacedListing, buildFilledBuyUncollected, buildCollectedBuy } from '../../__fixtures__/wire/market.js';

const mocks = vi.hoisted(() => ({
    marketLoaded: true,
    liveSourced: false,
    liveAfterLoad: false,
    settings: {},
    /** What the expected value calculator stand-in answers: `initialized`, and a figure per container hrid */
    ev: { initialized: false, values: {} },
    initData: null,
    itemDetails: {},
    itemPrices: {}, // itemHrid -> {ask, bid}
    enhancementPaths: {}, // `${hrid}:${level}` -> totalCost
    inputsPartialPaths: new Set(),
    partialPaths: new Set(), // keys whose path reports an unpriced material or base
    pathParams: [], // every [hrid, level, params] the path was asked for
    assumedBasePaths: new Set(), // partial keys whose only unpriced input is an untradable cape's assumed base
    taskTokenValue: null,
    dungeonTokenValues: {},
    labyrinthTokenDetail: null, // {value, itemHrid} the labyrinth shop's best line
    guildTokenValuation: null, // what explainGuildTokenValue answers
    guildTokenModes: [], // the pricing modes guild tokens were valued at
    guildTokenTables: [], // the prebuilt goldPerCredit table each guild token valuation was handed, or null
    goldPerCredit: null, // { ask: {creditHrid: gold}, bid: {...} } the rate map buildGoldPerCredit answers
    goldPerCreditModes: [], // the pricing modes credits were valued at
    shopCosts: {},
    unpricedAbilities: new Set(),
    marketValues: null, // { marketValuesVersion, marketItemValues } for getMarketItemValues()
    combinedData: null, // what calculateNetworth sweeps: characterItems, itemDetailMap, ...
    batchPrices: {}, // "hrid:level" -> {ask, bid}, for getPricesBatch
    excluded: new Set(), // "type:value" pairs isExcluded() answers true for
    exclusionsStatus: 'loaded', // what exclusionsStatus() answers
    characterGuildBuffMap: null,
    loadoutSnapshots: [],
    bench: {}, // fields of the simulator's enhancing bench
    artisan: 0.1, // the player's Artisan bonus for any action type
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key],
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getCombinedData: () => mocks.combinedData,
        getItemDetails: (hrid) => mocks.itemDetails[hrid] ?? null,
        getMarketItemValues: () => mocks.marketValues,
        get characterGuildBuffMap() {
            return mocks.characterGuildBuffMap;
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPrice: (hrid) => mocks.itemPrices[hrid] ?? null,
        // The first load settles which server's prices are used, as the real one does
        isLoaded: () => mocks.marketLoaded,
        fetch: async () => {
            mocks.marketLoaded = true;
            mocks.liveSourced = mocks.liveAfterLoad;
            return {};
        },
        get liveSourced() {
            return mocks.liveSourced;
        },
        marketData: {},
        getPricesBatch: (items) => {
            const cache = new Map();
            for (const { itemHrid, enhancementLevel = 0 } of items) {
                const key = `${itemHrid}:${enhancementLevel}`;
                if (cache.has(key)) continue;
                const prices = mocks.batchPrices[key] ?? (enhancementLevel === 0 ? mocks.itemPrices[itemHrid] : null);
                if (prices) cache.set(key, prices);
            }
            return cache;
        },
    },
}));
vi.mock('../../utils/ability-cost-calculator.js', () => ({
    // Null total is "the book has no listing", which the caller must not read as free
    explainAbilityCost: (hrid, level) =>
        mocks.unpricedAbilities.has(hrid) ? { books: 7, total: null } : { books: level, total: level * 1000 },
}));
vi.mock('../../utils/house-cost-calculator.js', () => ({
    calculateHouseBuildCost: (hrid, level) => level * 500,
}));
// The own-bench resolution untradable capes are valued on (alchemy reads the same 'valuation' surface)
vi.mock('../enhancement/enhancement-params-source.js', () => ({
    enhancementParamsFor: (surface, hrid) => ({ bench: 'own', surface, hrid }),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: (hrid, level, params) => {
        mocks.pathParams.push([hrid, level, params]);
        const key = `${hrid}:${level}`;
        return key in mocks.enhancementPaths
            ? {
                  optimalStrategy: { totalCost: mocks.enhancementPaths[key] },
                  pricesPartial: mocks.partialPaths.has(key),
                  // The path's own report of whether an input it SELECTED is a partial crafting bill
                  inputsPartial: mocks.inputsPartialPaths.has(key),
                  pricesPartialOnlyByAssumedBase: mocks.assumedBasePaths.has(key),
              }
            : null;
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({ bench: 'simulator', ...mocks.bench }),
}));
vi.mock('../tasks/task-profit-calculator.js', () => ({
    calculateTaskTokenValue: () => mocks.taskTokenValue,
}));
vi.mock('../../utils/token-valuation.js', () => ({
    SEAL_HRIDS: new Set(),
    calculateLabyrinthTokenValueDetail: () => null,
    DUNGEON_TOKEN_HRIDS: new Set([
        '/items/chimerical_token',
        '/items/sinister_token',
        '/items/enchanted_token',
        '/items/pirate_token',
    ]),
    calculateDungeonTokenValue: (hrid) => mocks.dungeonTokenValues[hrid] ?? null,
    calculateDungeonTokenValueDetail: (hrid) =>
        hrid in mocks.dungeonTokenValues
            ? { value: mocks.dungeonTokenValues[hrid], itemHrid: '/items/dungeon_best', via: 'shop' }
            : null,
    LABYRINTH_VALUED_HRIDS: new Set(['/items/labyrinth_token', '/items/seal_of_gathering', '/items/seal_of_damage']),
    // A seal decomposes into 5 tokens at 60% for 50 coins (the real route is pinned in token-valuation.test.js)
    calculateLabyrinthItemValue: (hrid) => {
        const detail = mocks.labyrinthTokenDetail;
        if (!detail) return null;
        if (hrid === '/items/labyrinth_token') return { value: detail.value, itemHrid: detail.itemHrid, tokens: 1 };
        const value = 5 * 0.6 * detail.value - 50;
        return {
            value,
            itemHrid: detail.itemHrid,
            tokens: 5,
            successRate: 0.6,
            coinCost: 50,
            estimated: detail.estimated,
        };
    },
}));
vi.mock('../guild/guild-token-value.js', () => ({
    isGuildTokenHrid: (hrid) => /guild_token/.test(String(hrid || '')),
    explainGuildTokenValue: (mode, options) => {
        mocks.guildTokenModes.push(mode);
        mocks.guildTokenTables.push(options?.goldPerCredit ?? null);
        return mocks.guildTokenValuation ?? { gold: null, creditItemHrid: null, note: null };
    },
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return mocks.ev.initialized;
        },
        calculateExpectedValue: (hrid) =>
            hrid in mocks.ev.values
                ? {
                      expectedValue: mocks.ev.values[hrid],
                      isPartial: mocks.ev.partial?.[hrid] ?? false,
                      estimatedCount: mocks.ev.estimated?.[hrid] ?? 0,
                  }
                : null,
        calculateFirmContainerValue: (hrid) => mocks.ev.firm?.[hrid] ?? null,
    },
}));
vi.mock('./networth-cache.js', () => ({
    default: { get: () => null, set: () => {}, isPartial: () => false, checkAndInvalidate: () => {} },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid, opts) => {
        const p = mocks.itemPrices[hrid];
        if (!p) return null;
        return opts?.mode === 'bid' ? p.bid : p.ask;
    },
    getItemPrices: (hrid) => mocks.itemPrices[hrid] ?? null,
    getItemPriceInfo: (hrid) => ({ price: mocks.itemPrices[hrid]?.ask ?? null, estimated: false, source: 'market' }),
}));
vi.mock('../../utils/networth-worker-manager.js', () => ({ calculateItemValueBatch: vi.fn() }));
vi.mock('../../utils/artisan-bonus.js', () => ({ getArtisanBonus: () => mocks.artisan }));
vi.mock('../../utils/dungeon-keys.js', () => ({
    DUNGEON_CHEST_CHEST_KEYS: {
        '/items/keyed_crate': '/items/crate_key',
        '/items/enchanted_refinement_chest': '/items/enchanted_chest_key',
        '/items/pirate_refinement_chest': '/items/pirate_chest_key',
        '/items/constellation_refinement_chest': '/items/constellation_chest_key',
    },
}));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getShopCoinCost: (hrid) => mocks.shopCosts[hrid] ?? 0,
}));
vi.mock('./networth-exclusions.js', () => ({
    exclusionsStatus: () => mocks.exclusionsStatus,
    isExcluded: (type, value) => mocks.excluded.has(`${type}:${value}`),
    getExclusions: () =>
        [...mocks.excluded].map((entry) => {
            const split = entry.indexOf(':');
            return { type: entry.slice(0, split), value: entry.slice(split + 1) };
        }),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        getAllSnapshots: () => mocks.loadoutSnapshots,
        resolveEquipment: (snapshot) => snapshot.equipment || [],
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));
// Guild credits are never listed, so their gold value comes from conversions.
// Priced here at a flat rate so the shrine arithmetic is the only thing under test.
vi.mock('../../utils/guild-credit-pricing.js', () => ({
    buildGoldPerCredit: (mode) => {
        mocks.goldPerCreditModes.push(mode);
        return mocks.goldPerCredit
            ? mocks.goldPerCredit[mode] || {}
            : { '/items/guild_credit_1': mode === 'bid' ? 500 : 750 };
    },
    priceGuildCreditCosts: (costs, { goldPerCredit }) => ({
        lines: (costs || []).map(({ itemHrid, count }) => {
            const each = goldPerCredit[itemHrid] ?? null;
            const name = itemHrid.split('/').pop();
            return { itemHrid, name, count, goldEach: each, gold: each === null ? null : each * count };
        }),
        total: null,
        unpriced: [],
    }),
}));

const { calculateItemValueBatch: workerBatch } = await import('../../utils/networth-worker-manager.js');
const {
    calculateNetworth,
    calculateItemValue,
    calculateCraftingCost,
    calculateItemValueDetailed,
    calculateAllHousesCost,
    calculateAllAbilitiesCost,
    calculateGuildShrinesCost,
    isUnpricedCurrency,
    networthCarriedValue,
    networthUnitValue,
    explainTokenValue,
    GUILD_RATE_UNKNOWN_NOTE,
} = await import('./networth-calculator.js');
const { holdingsOf } = await import('./networth-repriced.js');
const { _resetMarketValues, adoptStoredRangeState } = await import('../../utils/market-values.js');

beforeEach(() => {
    mocks.settings = {};
    mocks.ev = { initialized: false, values: {} };
    mocks.initData = { houseRoomDetailMap: {} };
    mocks.itemDetails = {};
    mocks.itemPrices = {};
    mocks.enhancementPaths = {};
    mocks.inputsPartialPaths = new Set();
    mocks.partialPaths = new Set();
    mocks.assumedBasePaths = new Set();
    mocks.pathParams = [];
    mocks.taskTokenValue = null;
    mocks.dungeonTokenValues = {};
    mocks.labyrinthTokenDetail = null;
    mocks.guildTokenValuation = null;
    mocks.guildTokenModes = [];
    mocks.guildTokenTables = [];
    mocks.goldPerCredit = null;
    mocks.goldPerCreditModes = [];
    mocks.shopCosts = {};
    mocks.unpricedAbilities = new Set();
    mocks.marketValues = null;
    mocks.combinedData = null;
    mocks.batchPrices = {};
    mocks.excluded = new Set();
    mocks.exclusionsStatus = 'loaded';
    mocks.characterGuildBuffMap = null;
    mocks.loadoutSnapshots = [];
    mocks.artisan = 0.1;
    mocks.bench = {};
    workerBatch.mockReset();
    _resetMarketValues();
});

describe('calculateItemValue', () => {
    test('an unenhanced item prices at the configured mode, scaled by count', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/wood'] = { ask: 100, bid: 90 };

        const value = await calculateItemValue({ itemHrid: '/items/wood', enhancementLevel: 0, count: 5 });
        expect(value).toBe(500);
    });

    test('coins are worth exactly their count, no market lookup needed', async () => {
        const value = await calculateItemValue({ itemHrid: '/items/coin', enhancementLevel: 0, count: 12345 });
        expect(value).toBe(12345);
    });

    test('a low-enhancement item with a market price uses that price directly', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/sword'] = { ask: 1000, bid: 900 };

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 3, count: 1 });
        expect(value).toBe(1000);
    });

    test('a low-enhancement item with no market data falls back to the enhancement path cost', async () => {
        mocks.enhancementPaths['/items/sword:3'] = 4200;

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 3, count: 2 });
        expect(value).toBe(8400);
    });

    test('a partial enhancement path (unpriced material) is not the value: falls back to the base price', async () => {
        // No +3 quote, so the path is consulted; the base item is the fallback the mock leaves at 0
        mocks.enhancementPaths['/items/sword:3'] = 4200;
        mocks.partialPaths.add('/items/sword:3');

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 3, count: 2 });
        expect(value).toBe(0);
    });

    test('an enhancement level missing from the batch cache is filled from the official value, not costed', async () => {
        mocks.settings.networth_valueSource = 'orderBook';
        mocks.settings.networth_pricingMode = 'ask';
        mocks.enhancementPaths['/items/sword:7'] = 4200;
        mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/sword': { 7: 5000 } } };
        // marketplace.json carries no +7 entry, so getPricesBatch leaves the key out entirely
        const priceCache = new Map([['/items/sword:0', { ask: 1000, bid: 900 }]]);

        // Without a cache, getItemPrices() reconciles the empty book to the value itself
        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 7, count: 1 }, priceCache);
        expect(value).toBe(5000);
    });

    describe('high-enhancement cost rule against the value source', () => {
        // The game stores one array of values per item, indexed by enhancement level
        const swordValues = () => {
            const levels = [];
            levels[15] = 777000;
            return { marketValuesVersion: 1, marketItemValues: { '/items/sword': levels } };
        };

        beforeEach(() => {
            mocks.settings.networth_highEnhancementUseCost = true;
            mocks.settings.networth_highEnhancementMinLevel = 13;
            mocks.itemPrices['/items/sword'] = { ask: 999999999, bid: 1 };
            mocks.enhancementPaths['/items/sword:15'] = 50000;
            mocks.marketValues = swordValues();
        });

        test("officialValue at +15 uses the game's value, not the enhancement cost", async () => {
            mocks.settings.networth_valueSource = 'officialValue';
            const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 15, count: 2 });
            expect(value).toBe(1554000);
        });

        test('officialValue prices both sides of the +12/+13 boundary from the game value', async () => {
            mocks.settings.networth_valueSource = 'officialValue';
            const levels = [];
            levels[12] = 600000;
            levels[13] = 700000;
            mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/sword': levels } };
            mocks.enhancementPaths['/items/sword:12'] = 11111;
            mocks.enhancementPaths['/items/sword:13'] = 22222;
            const at12 = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 12, count: 1 });
            const at13 = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 13, count: 1 });
            expect([at12, at13]).toEqual([600000, 700000]);
        });

        test('orderBook at +15 still uses the enhancement cost', async () => {
            mocks.settings.networth_valueSource = 'orderBook';
            const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 15, count: 1 });
            expect(value).toBe(50000);
        });

        test('officialValue with no value for that level falls back to the enhancement cost', async () => {
            mocks.settings.networth_valueSource = 'officialValue';
            mocks.enhancementPaths['/items/sword:16'] = 90000;
            const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 16, count: 1 });
            expect(value).toBe(90000);
        });

        test('officialValue sweep keeps a valued +15 off the worker and sends an unvalued +16 to it', async () => {
            mocks.settings.networth_valueSource = 'officialValue';
            mocks.settings.networth_pricingMode = 'ask';
            mocks.itemDetails['/items/sword'] = { itemLevel: 10, name: 'Sword' };
            mocks.initData = { houseRoomDetailMap: {}, actionDetailMap: {} };
            mocks.enhancementPaths['/items/sword:16'] = 90000;
            mocks.combinedData = {
                characterItems: [
                    {
                        itemHrid: '/items/sword',
                        enhancementLevel: 15,
                        count: 1,
                        itemLocationHrid: '/item_locations/inventory',
                    },
                    {
                        itemHrid: '/items/sword',
                        enhancementLevel: 16,
                        count: 1,
                        itemLocationHrid: '/item_locations/inventory',
                    },
                ],
                myMarketListings: [],
                characterHouseRoomMap: {},
                characterAbilities: [],
                abilityCombatTriggersMap: {},
                itemDetailMap: mocks.itemDetails,
            };
            workerBatch.mockClear();
            workerBatch.mockResolvedValue([123]);
            await calculateNetworth();

            const workerItems = workerBatch.mock.calls[0][0];
            expect(workerItems.map((i) => i.enhancementLevel)).toEqual([16]);
        });
    });

    test('high-enhancement items use enhancement cost even when a market price exists, once the setting is on', async () => {
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 13;
        mocks.itemPrices['/items/sword'] = { ask: 999999999, bid: 1 };
        mocks.enhancementPaths['/items/sword:15'] = 50000;

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 15, count: 1 });
        expect(value).toBe(50000);
    });

    describe('a +13 and up piece whose enhancement cost cannot be built (an unpriced input)', () => {
        const PIECE = { itemHrid: '/items/sword', enhancementLevel: 14, count: 2 };
        beforeEach(() => {
            mocks.settings.networth_highEnhancementUseCost = true;
            mocks.settings.networth_highEnhancementMinLevel = 13;
            mocks.settings.networth_valueSource = 'orderBook';
            mocks.settings.networth_pricingMode = 'bid';
            mocks.enhancementPaths['/items/sword:14'] = 4200;
            mocks.partialPaths.add('/items/sword:14');
        });
        const base = ['/items/sword:0', { ask: 1000, bid: 900 }];

        test("is worth its own level's price, a whole one, not the +0 price", async () => {
            const cache = new Map([base, ['/items/sword:14', { ask: 9000, bid: 8000 }]]);
            expect(await calculateItemValueDetailed(PIECE, cache)).toEqual({ value: 16000, partial: false });
        });

        test("takes the game's value for a level the order book does not list", async () => {
            mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/sword': { 14: 7000 } } };
            expect(await calculateItemValueDetailed(PIECE, new Map([base]))).toEqual({ value: 14000, partial: false });
        });

        test('keeps the +0 price as a floor when only the other side of its level is quoted', async () => {
            const cache = new Map([base, ['/items/sword:14', { ask: 9000, bid: null }]]);
            expect(await calculateItemValueDetailed(PIECE, cache)).toEqual({ value: 1800, partial: true });
        });

        test('the sweep hands the worker those same own-level prices', async () => {
            mocks.itemDetails['/items/sword'] = { itemLevel: 10, name: 'Sword' };
            mocks.initData = { houseRoomDetailMap: {}, actionDetailMap: {} };
            mocks.batchPrices['/items/sword:14'] = { ask: 9000, bid: 8000 };
            mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/sword': { 16: 7000 } } };
            mocks.combinedData = {
                characterItems: [14, 15, 16].map((enhancementLevel) => ({
                    itemHrid: '/items/sword',
                    enhancementLevel,
                    count: 1,
                    itemLocationHrid: '/item_locations/inventory',
                })),
                myMarketListings: [],
                characterHouseRoomMap: {},
                characterAbilities: [],
                abilityCombatTriggersMap: {},
                itemDetailMap: mocks.itemDetails,
            };
            workerBatch.mockClear();
            workerBatch.mockResolvedValue([1, 2, 3]);
            await calculateNetworth();

            // +15 has no price of its own and is left out, so the worker falls back to the +0 one
            expect(workerBatch.mock.calls[0][2].levelPrices).toEqual({
                '/items/sword:14': 8000,
                '/items/sword:16': 7000,
            });
        });
    });

    test('high-enhancement items stay on market pricing below the configured minimum level', async () => {
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 13;
        mocks.itemPrices['/items/sword'] = { ask: 1000, bid: 900 };

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 10, count: 1 });
        expect(value).toBe(1000);
    });

    test('a cowbell prices as a tenth of the bag when the setting is enabled', async () => {
        mocks.settings.networth_includeCowbells = true;
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/bag_of_10_cowbells'] = { ask: 2_000_000, bid: 1_800_000 };

        const value = await calculateItemValue({ itemHrid: '/items/cowbell', enhancementLevel: 0, count: 10 });
        expect(value).toBe(200_000 * 10);
    });

    test('cowbells are excluded entirely (priced at 0) when the setting is off', async () => {
        mocks.settings.networth_includeCowbells = false;
        mocks.itemPrices['/items/bag_of_10_cowbells'] = { ask: 2_000_000, bid: 1_800_000 };

        const value = await calculateItemValue({ itemHrid: '/items/cowbell', enhancementLevel: 0, count: 10 });
        expect(value).toBe(0);
    });

    // The setting's own help text: "Ignored when the value source above is set to the game's
    // market value." Cowbells and guild shrines used to always price through the order book
    // via networth_pricingMode regardless of the value source, which contradicted that text.
    test("a cowbell prices from the game's market value, ignoring the pricing mode, under officialValue", async () => {
        mocks.settings.networth_includeCowbells = true;
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.settings.networth_pricingMode = 'bid'; // would matter under orderBook; must not here
        mocks.itemPrices['/items/bag_of_10_cowbells'] = { ask: 2_000_000, bid: 1_800_000 }; // order book ignored
        mocks.marketValues = {
            marketValuesVersion: 1,
            marketItemValues: { '/items/bag_of_10_cowbells': { 0: 2_500_000 } },
        };

        const value = await calculateItemValue({ itemHrid: '/items/cowbell', enhancementLevel: 0, count: 10 });
        expect(value).toBe(250_000 * 10);
    });

    test('a cowbell still respects the pricing mode under orderBook', async () => {
        mocks.settings.networth_includeCowbells = true;
        mocks.settings.networth_valueSource = 'orderBook';
        mocks.settings.networth_pricingMode = 'bid';
        mocks.itemPrices['/items/bag_of_10_cowbells'] = { ask: 2_000_000, bid: 1_800_000 };

        const value = await calculateItemValue({ itemHrid: '/items/cowbell', enhancementLevel: 0, count: 10 });
        expect(value).toBe(180_000 * 10);
    });

    test('task tokens use the shop-derived token value when available', async () => {
        mocks.settings.networth_includeTaskTokens = true;
        mocks.taskTokenValue = { tokenValue: 2500 };

        const value = await calculateItemValue({ itemHrid: '/items/task_token', enhancementLevel: 0, count: 4 });
        expect(value).toBe(10000);
    });

    test('task tokens are unvalued, not guessed at, before the shop can be read', async () => {
        // The task shop is what prices a token; until market data arrives there is no
        // honest figure. A stand-in 30,000 apiece put a five-figure phantom in the total
        // that moved on its own and settled somewhere else once prices loaded.
        mocks.settings.networth_includeTaskTokens = true;
        mocks.taskTokenValue = { tokenValue: null, error: 'Market data not loaded' };

        const value = await calculateItemValue({ itemHrid: '/items/task_token', enhancementLevel: 0, count: 400 });
        expect(value).toBe(0);
    });

    test('an openable container with no market price falls back to its expected value net of key cost', async () => {
        // No market data, not high enhancement, level 0 -> should hit crafting/shop fallback path (0 here)
        mocks.itemDetails['/items/crate'] = { isOpenable: true };
        const value = await calculateItemValue({ itemHrid: '/items/crate', enhancementLevel: 0, count: 1 });
        expect(value).toBe(0); // expectedValueCalculator mocked as uninitialized
    });

    // A guard: net worth never read the tooltip setting, only whether the calculator is up. It pins that the
    // figure is the same either way now that the registry starts the calculator whatever the setting says.
    test.each([true, false])(
        'an unpriced container is worth the same with the expected value tooltip setting %s',
        async (tooltipRow) => {
            mocks.settings.itemTooltip_expectedValue = tooltipRow;
            mocks.itemDetails['/items/crate'] = { isOpenable: true };
            mocks.ev = { initialized: true, values: { '/items/crate': 4000 } };

            const value = await calculateItemValue({ itemHrid: '/items/crate', enhancementLevel: 0, count: 3 });

            expect(value).toBe(12000);
        }
    );

    test('a held chest with an estimated content counts its real-priced contents and is flagged partial', async () => {
        mocks.itemDetails['/items/crate'] = { isOpenable: true };
        mocks.ev = {
            initialized: true,
            values: { '/items/crate': 4000 },
            estimated: { '/items/crate': 2 },
            firm: { '/items/crate': 1500 },
        };

        const detail = await calculateItemValueDetailed({ itemHrid: '/items/crate', enhancementLevel: 0, count: 3 });

        expect(detail).toMatchObject({ value: 4500, partial: true });
    });

    test('a key dearer than the real-priced contents leaves a flagged 0, never a negative worth', async () => {
        const chest = '/items/keyed_crate';
        mocks.itemDetails[chest] = { isOpenable: true };
        mocks.itemPrices['/items/crate_key'] = { ask: 2000, bid: 2000 };
        mocks.ev = { initialized: true, values: { [chest]: 4000 }, estimated: { [chest]: 2 }, firm: { [chest]: 1500 } };
        const item = { itemHrid: chest, enhancementLevel: 0, count: 5056 };

        expect(await calculateItemValueDetailed(item)).toMatchObject({ value: 0, partial: true });

        // A cheaper key still comes off
        mocks.itemPrices['/items/crate_key'] = { ask: 500, bid: 500 };
        expect(await calculateItemValueDetailed({ ...item, count: 1 })).toMatchObject({ value: 1000, partial: true });
    });

    // Contents and key as Iron Cow vendor prices give them for each refinement chest
    test.each([
        ['enchanted', 500000],
        ['pirate', 600000],
        ['constellation', 800000],
    ])('a held %s refinement chest worth less than its key is a whole 0, not a loss', async (dungeon, key) => {
        const chest = `/items/${dungeon}_refinement_chest`;
        mocks.itemDetails[chest] = { isOpenable: true };
        mocks.itemPrices[`/items/${dungeon}_chest_key`] = { ask: key, bid: key };
        mocks.ev = { initialized: true, values: { [chest]: 375000 } };

        const detail = await calculateItemValueDetailed({ itemHrid: chest, enhancementLevel: 0, count: 454 });
        expect(detail).toEqual({ value: 0, partial: false });
        expect(networthUnitValue(chest)).toBe(0);
    });

    test('a held chest whose every content is estimated is a flagged 0, not its full expected value', async () => {
        mocks.itemDetails['/items/crate'] = { isOpenable: true };
        mocks.ev = { initialized: true, values: { '/items/crate': 4000 }, estimated: { '/items/crate': 3 } };

        const detail = await calculateItemValueDetailed({ itemHrid: '/items/crate', enhancementLevel: 0, count: 3 });

        expect(detail).toMatchObject({ value: 0, partial: true });
    });

    test('a held chest with an unpriced content keeps its figure and is flagged partial', async () => {
        mocks.itemDetails['/items/crate'] = { isOpenable: true };
        mocks.ev = { initialized: true, values: { '/items/crate': 4000 }, partial: { '/items/crate': true } };

        const detail = await calculateItemValueDetailed({ itemHrid: '/items/crate', enhancementLevel: 0, count: 3 });

        expect(detail).toMatchObject({ value: 12000, partial: true });
    });

    test('what an opened chest is taken off at is what net worth carried, a minimum and a 0 included', () => {
        mocks.itemDetails['/items/keyed_crate'] = { isOpenable: true };
        mocks.itemPrices['/items/crate_key'] = { ask: 1500, bid: 1500 };
        const carried = (ev) => {
            mocks.ev = { initialized: true, ...ev };
            const value = networthCarriedValue('/items/keyed_crate');
            // The same figure the total counts for one
            expect(value?.value ?? 0).toBe(networthUnitValue('/items/keyed_crate'));
            return value;
        };

        expect(carried({ values: { '/items/keyed_crate': 4000 } })).toEqual({ value: 2500, partial: false });
        // Exactly as dear as its key: worth 0, which is not the same as nothing pricing it
        expect(carried({ values: { '/items/keyed_crate': 1500 } })).toEqual({ value: 0, partial: false });
        expect(carried({ values: {} })).toBeNull();
        // Every content is a guess: a flagged 0
        const guessed = { values: { '/items/keyed_crate': 4000 }, estimated: { '/items/keyed_crate': 3 } };
        expect(carried(guessed)).toEqual({ value: 0, partial: true });
        // Still loading
        mocks.ev = { initialized: false, values: { '/items/keyed_crate': 4000 } };
        expect(networthCarriedValue('/items/keyed_crate')).toBeNull();
    });

    test('a container read before the calculator is up stays unpriced, never a made-up figure', async () => {
        mocks.settings.itemTooltip_expectedValue = false;
        mocks.itemDetails['/items/crate'] = { isOpenable: true };
        mocks.ev = { initialized: false, values: { '/items/crate': 4000 } };

        const value = await calculateItemValue({ itemHrid: '/items/crate', enhancementLevel: 0, count: 3 });

        expect(value).toBe(0);
    });

    test('an item with no market data and no craftable recipe falls back to shop cost', async () => {
        mocks.shopCosts['/items/shop_item'] = 250;
        const value = await calculateItemValue({ itemHrid: '/items/shop_item', enhancementLevel: 0, count: 3 });
        expect(value).toBe(750);
    });

    test("value source 'officialValue' prices from the game's market value, ignoring the order book", async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.settings.networth_pricingMode = 'bid';
        mocks.itemPrices['/items/sword'] = { ask: 999, bid: 1 }; // order book ignored
        mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/sword': { 3: 5000 } } };

        const value = await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 3, count: 2 });
        expect(value).toBe(10000);
    });

    test("value source 'orderBook' clamps a stale order-book price into the tradable range", async () => {
        mocks.settings.networth_valueSource = 'orderBook';
        mocks.settings.networth_pricingMode = 'ask';
        // Stale ask five times the value; band max is value * 1.1
        mocks.itemPrices['/items/wood'] = { ask: 5000, bid: 900 };
        mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/wood': { 0: 1000 } } };

        const value = await calculateItemValue({ itemHrid: '/items/wood', enhancementLevel: 0, count: 1 });
        expect(value).toBe(1104); // band max for value 1000 under the increment ladder, not 5000
    });
});

describe('calculateAllHousesCost', () => {
    test('sums build cost across rooms, skipping level-0 rooms', () => {
        mocks.initData.houseRoomDetailMap = {
            '/house_rooms/dojo': { name: 'Dojo' },
            '/house_rooms/kitchen': { name: 'Kitchen' },
        };
        const result = calculateAllHousesCost({
            '/house_rooms/dojo': { level: 4 },
            '/house_rooms/kitchen': { level: 0 },
        });

        expect(result.totalCost).toBe(2000); // 4 * 500
        expect(result.breakdown).toHaveLength(1);
        expect(result.breakdown[0].name).toBe('Dojo');
    });

    test('breakdown is sorted by cost descending', () => {
        mocks.initData.houseRoomDetailMap = {
            '/house_rooms/a': { name: 'A' },
            '/house_rooms/b': { name: 'B' },
        };
        const result = calculateAllHousesCost({
            '/house_rooms/a': { level: 1 },
            '/house_rooms/b': { level: 5 },
        });
        expect(result.breakdown.map((r) => r.name)).toEqual(['B', 'A']);
    });
});

describe('calculateAllAbilitiesCost', () => {
    test('splits total cost into equipped and other, and sums correctly', () => {
        const abilities = [
            { abilityHrid: '/abilities/fireball', level: 3 },
            { abilityHrid: '/abilities/heal', level: 2 },
        ];
        const equipped = { '/abilities/fireball': {} };

        const result = calculateAllAbilitiesCost(abilities, equipped);

        expect(result.totalCost).toBe(3000 + 2000);
        expect(result.equippedCost).toBe(3000);
        expect(result.equippedBreakdown.map((a) => a.hrid)).toEqual(['/abilities/fireball']);
        expect(result.otherBreakdown.map((a) => a.hrid)).toEqual(['/abilities/heal']);
    });

    test('an ability whose book has no listing is marked unpriced, not counted as free', () => {
        mocks.unpricedAbilities.add('/abilities/heal');
        const abilities = [
            { abilityHrid: '/abilities/fireball', level: 3 },
            { abilityHrid: '/abilities/heal', level: 2 },
        ];

        const result = calculateAllAbilitiesCost(abilities, {});

        expect(result.totalCost).toBe(3000);
        const heal = result.breakdown.find((a) => a.hrid === '/abilities/heal');
        expect(heal.unpriced).toBe(true);
        // Still says how many books, which is the part the market cannot answer
        expect(heal.books).toBe(7);
    });

    test('level-0 abilities are skipped entirely', () => {
        const result = calculateAllAbilitiesCost([{ abilityHrid: '/abilities/unlearned', level: 0 }], {});
        expect(result.totalCost).toBe(0);
        expect(result.breakdown).toHaveLength(0);
    });

    test('an empty ability list returns a fully-zeroed structure without throwing', () => {
        const result = calculateAllAbilitiesCost([], {});
        expect(result).toEqual({
            totalCost: 0,
            equippedCost: 0,
            breakdown: [],
            equippedBreakdown: [],
            otherBreakdown: [],
        });
    });
});

describe('calculateGuildShrinesCost', () => {
    const CREDIT = '/items/guild_credit_1';

    beforeEach(() => {
        mocks.initData.guildBuffDetailMap = {
            '/guild_buffs/force_combat': {
                shrineHrid: '/guild_shrines/force',
                isCombat: true,
                levelCosts: {
                    1: { guildTokenCost: 10, creditCosts: [{ itemHrid: CREDIT, count: 10 }] },
                    2: { guildTokenCost: 20, creditCosts: [{ itemHrid: CREDIT, count: 20 }] },
                    3: { guildTokenCost: 30, creditCosts: [{ itemHrid: CREDIT, count: 40 }] },
                },
            },
            '/guild_buffs/scholar_skilling': {
                shrineHrid: '/guild_shrines/scholar',
                isCombat: false,
                levelCosts: { 1: { guildTokenCost: 5, creditCosts: [{ itemHrid: CREDIT, count: 4 }] } },
            },
        };
    });

    /**
     * A shrine map in the shape data-manager holds it.
     * @param {Object} levels - buffHrid → level
     * @returns {Object} characterGuildBuffMap
     */
    function shrines(levels) {
        const map = {};
        for (const [hrid, level] of Object.entries(levels)) map[hrid] = { guildBuffHrid: hrid, level };
        return map;
    }

    test('every level bought so far is charged, not just the current one', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 3 }));

        // levels 1+2+3 = 10+20+40 = 70 credits at 750 gold each
        expect(result.totalCost).toBe(52_500);
        expect(result.tokens).toBe(60);
        expect(result.known).toBe(true);
    });

    test('the pricing mode reaches the credit conversion, like the rest of net worth', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 1 }), 'bid');

        expect(result.totalCost).toBe(5000); // 10 credits at the bid rate of 500
    });

    test('shrines are listed separately, named per buff, sorted by cost', () => {
        const result = calculateGuildShrinesCost(
            shrines({ '/guild_buffs/scholar_skilling': 1, '/guild_buffs/force_combat': 2 })
        );

        expect(result.breakdown.map((r) => r.name)).toEqual(['Force Combat 2', 'Scholar Skilling 1']);
        expect(result.breakdown[0]).toMatchObject({ hrid: '/guild_buffs/force_combat', level: 2, tokens: 30 });
        expect(result.totalCost).toBe(22_500 + 3000);
    });

    test('with no exchange rate the tokens are counted, not valued, and the total says it is a floor', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/scholar_skilling': 1 }));

        expect(result.tokens).toBe(5);
        expect(result.totalCost).toBe(3000); // 4 credits at 750, and nothing for the 5 tokens
        expect(result.tokensUnpriced).toBe(true);
    });

    test('tokens spent are valued at the rule held tokens use, so buying a level does not lower net worth', () => {
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: CREDIT, note: null };

        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 3 }), 'bid');

        // 70 credits at the bid rate of 500, plus 60 tokens at 4,000
        expect(result.totalCost).toBe(35_000 + 240_000);
        expect(result.tokensUnpriced).toBe(false);
        expect(result.breakdown[0]).toMatchObject({ tokens: 60, tokenGold: 240_000, cost: 275_000 });
        // The side is the one held tokens are read at
        expect(mocks.guildTokenModes).toContain('bid');
    });

    test('an assumed rate is refused for spent tokens exactly as for held ones', () => {
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: CREDIT, assumed: true, note: null };

        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/scholar_skilling': 1 }));

        expect(result.totalCost).toBe(3000);
        expect(result.tokensUnpriced).toBe(true);
        expect(result.breakdown[0].tokenGold).toBe(0);
    });

    test('a priced rate that leaves one shrine with no tokens does not flag it', () => {
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: CREDIT, note: null };
        mocks.initData.guildBuffDetailMap['/guild_buffs/force_combat'].levelCosts[1].guildTokenCost = 0;

        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 1 }));

        expect(result.tokensUnpriced).toBe(false);
        expect(result.totalCost).toBe(7500);
    });

    test('a shrine at level 0 contributes no row', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 0 }));

        expect(result.totalCost).toBe(0);
        expect(result.breakdown).toEqual([]);
        expect(result.known).toBe(true);
    });

    test('levels that never reached the client read as unknown, not as zero', () => {
        expect(calculateGuildShrinesCost(undefined).known).toBe(false);
        expect(calculateGuildShrinesCost(null).known).toBe(false);
        expect(calculateGuildShrinesCost({}).known).toBe(false);
        expect(calculateGuildShrinesCost({}).breakdown).toEqual([]);
    });

    test('without the game cost table there is nothing to price, so nothing is claimed', () => {
        mocks.initData.guildBuffDetailMap = undefined;

        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 3 }));

        expect(result).toEqual({ totalCost: 0, tokens: 0, breakdown: [], known: false });
    });

    test('a credit nothing converts into is named, so the total reads as a floor and not as the whole bill', () => {
        mocks.initData.guildBuffDetailMap['/guild_buffs/force_combat'].levelCosts[1].creditCosts.push({
            itemHrid: '/items/guild_credit_unconvertible',
            count: 3,
        });

        const result = calculateGuildShrinesCost(
            shrines({ '/guild_buffs/force_combat': 1, '/guild_buffs/scholar_skilling': 1 })
        );

        // The priced credits still count; the unconvertible one adds nothing and is reported
        expect(result.totalCost).toBe(7500 + 3000);
        expect(result.unpriced).toEqual(['guild_credit_unconvertible']);
        const byHrid = Object.fromEntries(result.breakdown.map((row) => [row.hrid, row]));
        expect(byHrid['/guild_buffs/force_combat'].unpriced).toEqual(['guild_credit_unconvertible']);
        expect(byHrid['/guild_buffs/scholar_skilling'].unpriced).toEqual([]);
    });

    test('a fully priced shrine list reports nothing unpriced', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/force_combat': 3 }));

        expect(result.unpriced).toEqual([]);
    });

    test('a buff the cost table does not know is skipped rather than counted as free', () => {
        const result = calculateGuildShrinesCost(shrines({ '/guild_buffs/mystery_shrine': 5 }));

        expect(result.breakdown).toEqual([]);
        expect(result.totalCost).toBe(0);
    });
});

// Guild shrines are costed through networth_pricingMode via calculateGuildShrinesCost's
// pricingMode argument — that argument is chosen in calculateNetworth itself (not in
// calculateGuildShrinesCost, which just takes whatever mode it is handed), so this drives
// the full sweep the same as the "price map the worker batch is handed" block above.
describe('guild shrines and the net worth pricing mode setting', () => {
    const CREDIT = '/items/guild_credit_1';

    beforeEach(() => {
        mocks.initData = {
            houseRoomDetailMap: {},
            guildBuffDetailMap: {
                '/guild_buffs/force_combat': {
                    shrineHrid: '/guild_shrines/force',
                    isCombat: true,
                    levelCosts: { 1: { guildTokenCost: 10, creditCosts: [{ itemHrid: CREDIT, count: 10 }] } },
                },
            },
        };
        mocks.characterGuildBuffMap = {
            '/guild_buffs/force_combat': { guildBuffHrid: '/guild_buffs/force_combat', level: 1 },
        };
        mocks.combinedData = {
            characterItems: [],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: {},
        };
    });

    test('ask vs bid changes the shrine total under orderBook, matching the credit conversion rate', async () => {
        mocks.settings.networth_valueSource = 'orderBook';

        mocks.settings.networth_pricingMode = 'ask';
        const askResult = await calculateNetworth();

        mocks.settings.networth_pricingMode = 'bid';
        const bidResult = await calculateNetworth();

        // buildGoldPerCredit is mocked to 750/credit on ask, 500/credit on bid (see the
        // module mock above) — 10 credits, so 7500 vs 5000.
        expect(askResult.fixedAssets.guildShrines.totalCost).toBe(7500);
        expect(bidResult.fixedAssets.guildShrines.totalCost).toBe(5000);
        expect(askResult.fixedAssets.guildShrines.totalCost).not.toBe(bidResult.fixedAssets.guildShrines.totalCost);
    });

    test('the result says whether the exclusion list was loaded when it was priced', async () => {
        expect((await calculateNetworth()).exclusionsStatus).toBe('loaded');
        mocks.exclusionsStatus = 'pending';
        expect((await calculateNetworth()).exclusionsStatus).toBe('pending');
        mocks.exclusionsStatus = 'failed';
        expect((await calculateNetworth()).exclusionsStatus).toBe('failed');
    });

    test("ask vs bid no longer changes the shrine total once the value source is the game's market value", async () => {
        mocks.settings.networth_valueSource = 'officialValue';

        mocks.settings.networth_pricingMode = 'ask';
        const askResult = await calculateNetworth();

        mocks.settings.networth_pricingMode = 'bid';
        const bidResult = await calculateNetworth();

        expect(askResult.fixedAssets.guildShrines.totalCost).toBe(bidResult.fixedAssets.guildShrines.totalCost);
        expect(askResult.fixedAssets.guildShrines.totalCost).toBe(7500); // pinned to the 'ask' conversion rate
    });

    test('excluding one shrine keeps the "at least" flag while a counted shrine still spent unpriced tokens', async () => {
        mocks.initData.guildBuffDetailMap['/guild_buffs/scholar_skilling'] = {
            shrineHrid: '/guild_shrines/scholar',
            isCombat: false,
            levelCosts: { 1: { guildTokenCost: 5, creditCosts: [{ itemHrid: CREDIT, count: 4 }] } },
        };
        mocks.characterGuildBuffMap['/guild_buffs/scholar_skilling'] = {
            guildBuffHrid: '/guild_buffs/scholar_skilling',
            level: 1,
        };
        // No token rate: both shrines' tokens are unpriced
        mocks.excluded.add('guildShrine:/guild_buffs/force_combat');

        const result = await calculateNetworth();
        const shrines = result.fixedAssets.guildShrines;
        expect(shrines.breakdown.map((s) => s.hrid)).toEqual(['/guild_buffs/scholar_skilling']);
        expect(shrines.tokens).toBe(5);
        expect(shrines.tokensUnpriced).toBe(true);
    });

    test('excluding the only shrine that spent tokens drops the flag', async () => {
        mocks.initData.guildBuffDetailMap['/guild_buffs/scholar_skilling'] = {
            shrineHrid: '/guild_shrines/scholar',
            isCombat: false,
            levelCosts: { 1: { guildTokenCost: 0, creditCosts: [{ itemHrid: CREDIT, count: 4 }] } },
        };
        mocks.characterGuildBuffMap['/guild_buffs/scholar_skilling'] = {
            guildBuffHrid: '/guild_buffs/scholar_skilling',
            level: 1,
        };
        mocks.excluded.add('guildShrine:/guild_buffs/force_combat');

        const result = await calculateNetworth();
        expect(result.fixedAssets.guildShrines.tokens).toBe(0);
        expect(result.fixedAssets.guildShrines.tokensUnpriced).toBe(false);
    });

    test('spent tokens no exchange rate values mark the whole total as a floor, not just the shrine row', async () => {
        // No token rate read: the 10 tokens of Force Combat 1 count as 0
        const result = await calculateNetworth();

        expect(result.fixedAssets.guildShrines.tokensUnpriced).toBe(true);
        expect(result.partial.count).toBe(1);
        expect(result.partial.names).toEqual(['Force Combat 1 (guild shrine)']);
    });

    test('a credit nothing converts into marks the total as a floor too', async () => {
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: CREDIT, note: null };
        mocks.initData.guildBuffDetailMap['/guild_buffs/force_combat'].levelCosts[1].creditCosts.push({
            itemHrid: '/items/guild_credit_unconvertible',
            count: 3,
        });

        const result = await calculateNetworth();

        expect(result.fixedAssets.guildShrines.tokensUnpriced).toBe(false);
        expect(result.partial.names).toEqual(['Force Combat 1 (guild shrine)']);
    });

    test('a fully priced shrine leaves the total whole', async () => {
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: CREDIT, note: null };

        const result = await calculateNetworth();

        expect(result.fixedAssets.guildShrines.totalCost).toBe(7500 + 40_000);
        expect(result.partial.count).toBe(0);
    });

    test('an excluded shrine, or the whole excluded section, leaves no floor behind', async () => {
        mocks.excluded.add('guildShrine:/guild_buffs/force_combat');
        expect((await calculateNetworth()).partial.count).toBe(0);

        mocks.excluded = new Set(['assetType:guildShrines']);
        expect((await calculateNetworth()).partial.count).toBe(0);
    });

    test('a whole excluded section that nothing prices still drops its rows and its floor', async () => {
        // Neither the credits nor the tokens price: the section is worth 0 and must still leave entirely
        mocks.initData.guildBuffDetailMap['/guild_buffs/force_combat'].levelCosts[1].creditCosts = [
            { itemHrid: '/items/guild_credit_unconvertible', count: 3 },
        ];
        mocks.excluded = new Set(['assetType:guildShrines']);

        const result = await calculateNetworth();

        expect(result.fixedAssets.guildShrines.breakdown).toEqual([]);
        expect(result.fixedAssets.guildShrines.tokensUnpriced).toBeFalsy();
        expect(result.partial.count).toBe(0);
    });
});

describe('isUnpricedCurrency', () => {
    test('task tokens are unpriced while the shop cannot be read', () => {
        mocks.settings.networth_includeTaskTokens = true;
        mocks.taskTokenValue = { tokenValue: null, error: 'Market data not loaded' };

        // 0 and "no figure yet" look identical in a total; only one is worth saying
        expect(isUnpricedCurrency('/items/task_token')).toBe(true);
    });

    test('a token the shop can price is not unpriced', () => {
        mocks.settings.networth_includeTaskTokens = true;
        mocks.taskTokenValue = { tokenValue: 2500 };

        expect(isUnpricedCurrency('/items/task_token')).toBe(false);
    });

    test('tokens the user excluded on purpose are not reported as unpriced', () => {
        mocks.settings.networth_includeTaskTokens = false;
        mocks.taskTokenValue = { tokenValue: null, error: 'Market data not loaded' };

        expect(isUnpricedCurrency('/items/task_token')).toBe(false);
    });

    test('an ordinary item is never a currency', () => {
        expect(isUnpricedCurrency('/items/cheese')).toBe(false);
    });
});

/**
 * The worker computes its own craft-cost fallback from a pruned recipe index,
 * and every difference between its arithmetic and calculateCraftingCost's is a
 * silent valuation split between two items in the same inventory. These drive
 * the real worker source (captured off the Blob the manager builds) against the
 * real main-thread function over the same fixture.
 */
describe('craft-cost parity between the main thread and the worker', () => {
    /**
     * The worker source the manager ships, with its production-cost helper
     * exposed. Built once: the manager memoises its pool, and a memoised pool
     * builds no second Blob.
     */
    let workerProductionCostMemo = null;
    let workerSource = null;
    async function loadWorkerProductionCost() {
        if (workerProductionCostMemo) return workerProductionCostMemo;
        let captured = null;
        vi.stubGlobal(
            'Blob',
            class {
                constructor(parts) {
                    captured = parts[0];
                }
            }
        );
        vi.stubGlobal('navigator', { hardwareConcurrency: 2 });
        // The mock at the top of this file stands in for the manager everywhere
        // else; here the real one is wanted, for the source it generates.
        const manager = await vi.importActual('../../utils/networth-worker-manager.js');
        // No real Worker here, so pool creation throws once the Blob exists
        await manager.calculateItemValueBatch([], {}, {}, { itemDetailMap: {}, actionDetailMap: {} }).catch(() => {});
        vi.unstubAllGlobals();
        expect(captured).toBeTruthy();
        workerSource = captured;
        workerProductionCostMemo = new Function('self', `${captured}\n; return calculateProductionCost;`)({
            postMessage: () => {},
            onmessage: null,
        });
        return workerProductionCostMemo;
    }

    /** The pruned shapes the manager ships, built off the same fixture. */
    function shippedContext() {
        const priceMap = {};
        for (const [hrid, prices] of Object.entries(mocks.itemPrices)) {
            priceMap[`${hrid}:0_ask`] = prices.ask;
            priceMap[`${hrid}:0_bid`] = prices.bid;
            const mode = prices[mocks.settings.networth_pricingMode || 'ask'];
            if (mode > 0) priceMap[`${hrid}:0`] = mode;
        }
        const recipes = {};
        for (const action of Object.values(mocks.initData.actionDetailMap)) {
            for (const output of action.outputItems || []) {
                if (output.itemHrid in recipes) continue;
                recipes[output.itemHrid] = {
                    inputItems: action.inputItems || null,
                    upgradeItemHrid: action.upgradeItemHrid || null,
                    outputCount: output.count || 1,
                    artisanBonus: mocks.artisan,
                };
            }
        }
        return { priceMap, recipes };
    }

    test('a batch recipe costs one item, not the whole batch, on both threads', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/saw_planks': {
                    outputItems: [{ itemHrid: '/items/plank', count: 10 }],
                    inputItems: [{ itemHrid: '/items/log', count: 3 }],
                },
            },
        };
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };

        // 3 logs x 10, Artisan Tea 0.9, split ten ways = 2.7 apiece
        const fromMain = calculateCraftingCost('/items/plank');
        expect(fromMain).toBeCloseTo(2.7, 9);

        const workerProductionCost = await loadWorkerProductionCost();
        const { priceMap, recipes } = shippedContext();
        expect(workerProductionCost('/items/plank', priceMap, recipes)).toBeCloseTo(fromMain, 9);
    });

    describe('the Artisan bonus is the real one', () => {
        const setUp = () => {
            mocks.settings.networth_pricingMode = 'ask';
            mocks.initData = {
                houseRoomDetailMap: {},
                actionDetailMap: {
                    '/actions/saw_planks': {
                        type: '/action_types/woodcutting_craft',
                        outputItems: [{ itemHrid: '/items/plank', count: 10 }],
                        inputItems: [{ itemHrid: '/items/log', count: 3 }],
                    },
                },
            };
            mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };
        };

        test('no Artisan is a factor of 1 on both threads', async () => {
            setUp();
            mocks.artisan = 0;
            const fromMain = calculateCraftingCost('/items/plank');
            expect(fromMain).toBeCloseTo(3, 9); // 3 logs x 10, split ten ways
            const workerProductionCost = await loadWorkerProductionCost();
            const { priceMap, recipes } = shippedContext();
            expect(workerProductionCost('/items/plank', priceMap, recipes)).toBeCloseTo(fromMain, 9);
        });

        test('a known bonus gives the same result on both threads, and a tea change recomputes', async () => {
            setUp();
            mocks.artisan = 0.25;
            const fromMain = calculateCraftingCost('/items/plank');
            expect(fromMain).toBeCloseTo(2.25, 9);
            const workerProductionCost = await loadWorkerProductionCost();
            const { priceMap, recipes } = shippedContext();
            expect(workerProductionCost('/items/plank', priceMap, recipes)).toBeCloseTo(fromMain, 9);

            mocks.artisan = 0;
            expect(calculateCraftingCost('/items/plank')).toBeCloseTo(3, 9);
        });
    });

    test('a by-product is priced by the action that makes it, on both threads', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/smelt_bar': {
                    outputItems: [
                        { itemHrid: '/items/iron_bar', count: 1 },
                        { itemHrid: '/items/slag', count: 2 },
                    ],
                    inputItems: [{ itemHrid: '/items/ore', count: 4 }],
                },
            },
        };
        mocks.itemPrices['/items/ore'] = { ask: 5, bid: 3 };

        // Indexing on the primary output alone left slag with no recipe at all
        // in the worker, so a by-product stack priced at zero there and at 9
        // apiece on the main thread.
        const barFromMain = calculateCraftingCost('/items/iron_bar');
        const slagFromMain = calculateCraftingCost('/items/slag');
        expect(barFromMain).toBeCloseTo(18, 9);
        expect(slagFromMain).toBeCloseTo(9, 9);

        const workerProductionCost = await loadWorkerProductionCost();
        const { priceMap, recipes } = shippedContext();
        expect(workerProductionCost('/items/iron_bar', priceMap, recipes)).toBeCloseTo(barFromMain, 9);
        expect(workerProductionCost('/items/slag', priceMap, recipes)).toBeCloseTo(slagFromMain, 9);
    });

    test('both threads price craft inputs at the configured mode', async () => {
        mocks.settings.networth_pricingMode = 'bid';
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/saw_planks': {
                    outputItems: [{ itemHrid: '/items/plank', count: 2 }],
                    inputItems: [{ itemHrid: '/items/log', count: 3 }],
                },
            },
        };
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };

        // 3 x 6 x 0.9 / 2 = 8.1 — on the ask side it would be 13.5
        const fromMain = calculateCraftingCost('/items/plank');
        expect(fromMain).toBeCloseTo(8.1, 9);

        const workerProductionCost = await loadWorkerProductionCost();
        const { priceMap, recipes } = shippedContext();
        expect(workerProductionCost('/items/plank', priceMap, recipes)).toBeCloseTo(fromMain, 9);
    });

    test('the same partial item in two stacks, or equipped and held, is counted and named once', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };
        mocks.initData = {
            houseRoomDetailMap: {},
            itemDetailMap: { '/items/plank': { name: 'Plank' } },
            actionDetailMap: {
                '/actions/saw_planks': {
                    outputItems: [{ itemHrid: '/items/plank', count: 1 }],
                    inputItems: [
                        { itemHrid: '/items/log', count: 3 },
                        { itemHrid: '/items/mystery_dust', count: 2 },
                    ],
                },
            },
        };
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/plank',
                    itemLocationHrid: '/item_locations/inventory',
                    count: 2,
                    enhancementLevel: 0,
                },
                {
                    itemHrid: '/items/plank',
                    itemLocationHrid: '/item_locations/inventory',
                    count: 7,
                    enhancementLevel: 0,
                },
                {
                    itemHrid: '/items/plank',
                    itemLocationHrid: '/item_locations/main_hand',
                    count: 1,
                    enhancementLevel: 0,
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.initData.itemDetailMap,
        };

        const result = await calculateNetworth();

        expect(result.partial).toEqual({ count: 1, names: ['Plank'] });
    });

    test('an enhanced item whose base or material is a partial bill is flagged on both threads', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };
        const partialRecipe = (out) => ({
            outputItems: [{ itemHrid: out, count: 1 }],
            inputItems: [
                { itemHrid: '/items/log', count: 3 },
                { itemHrid: '/items/mystery_dust', count: 2 },
            ],
        });
        await loadWorkerProductionCost();
        const workerValue = new Function(
            'self',
            `${workerSource}
; return calculateItemValue;`
        )({
            postMessage: () => {},
            onmessage: null,
        });
        const params = { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 };

        // Base item crafted from a partial bill, no market quote; one coin material
        // (the main thread's path is mocked, so only its partial reading is under test)
        const cases = [
            { name: 'base', costs: [], recipeFor: '/items/sword' },
            { name: 'material', costs: [{ itemHrid: '/items/plank', count: 2 }], recipeFor: '/items/plank' },
        ];
        for (const c of cases) {
            mocks.initData = {
                houseRoomDetailMap: {},
                actionDetailMap: { '/actions/make': partialRecipe(c.recipeFor) },
            };
            mocks.itemDetails['/items/sword'] = { name: 'Sword', enhancementCosts: c.costs };
            mocks.enhancementPaths['/items/sword:3'] = 4200;
            mocks.inputsPartialPaths.add('/items/sword:3');
            delete mocks.itemPrices['/items/sword'];

            const fromMain = await calculateItemValueDetailed({ itemHrid: '/items/sword', enhancementLevel: 3 });
            expect(fromMain.value).toBe(4200);
            expect(fromMain.partial, c.name).toBe(true);

            const { priceMap, recipes } = shippedContext();
            const ctx = {
                itemIndex: 0,
                item: { itemHrid: '/items/sword', enhancementLevel: 3, count: 1 },
                // A material case needs a base the worker can start the path from
                priceMap:
                    c.name === 'material'
                        ? {
                              ...priceMap,
                              '/items/sword:0': 1000,
                              '/items/sword:0_ask': 1000,
                              '/items/sword:0_bid': 1000,
                          }
                        : priceMap,
                recipes,
                useHighEnhancementCost: false,
                minLevel: 99,
                enhancementParams: params,
                itemDetails: { itemLevel: 10, enhancementCosts: c.costs, protectionItemHrids: [] },
                shopCosts: {},
            };
            const fromWorker = workerValue(ctx);
            expect(fromWorker.value, c.name).toBeGreaterThan(0);
            expect(fromWorker.partial, c.name).toBe(true);
        }
    });

    test('the worker flags an enhanced piece carried at its +0 price when no enhancement path can be built', async () => {
        await loadWorkerProductionCost();
        const workerValue = new Function(
            'self',
            `${workerSource}
; return calculateItemValue;`
        )({ postMessage: () => {}, onmessage: null });
        const ctx = (level, count) => ({
            itemIndex: 0,
            item: { itemHrid: '/items/sword', enhancementLevel: level, count },
            priceMap: { '/items/sword:0': 1000 },
            recipes: {},
            useHighEnhancementCost: false,
            minLevel: 99,
            enhancementParams: { enhancingLevel: 60, toolBonus: 10, blessedTeaBonus: 0, guzzlingBonus: 1 },
            // Nothing to enhance with: the path cannot be built, so the +0 price stands in
            itemDetails: { itemLevel: 10 },
            shopCosts: {},
        });

        expect(workerValue(ctx(3, 3))).toMatchObject({ value: 3000, partial: true });
        // The same item unenhanced is a plain price
        expect(workerValue(ctx(0, 3))).toMatchObject({ value: 3000, partial: false });
    });

    test('the worker flags a bill with an unpriced input partial, as the main thread does', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/saw_planks': {
                    outputItems: [{ itemHrid: '/items/plank', count: 1 }],
                    inputItems: [
                        { itemHrid: '/items/log', count: 3 },
                        { itemHrid: '/items/mystery_dust', count: 2 },
                    ],
                },
            },
        };
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };
        const fromMain = await calculateItemValueDetailed({ itemHrid: '/items/plank', count: 1 });

        const workerProductionCost = await loadWorkerProductionCost();
        const { priceMap, recipes } = shippedContext();
        const flags = { partial: false };
        expect(workerProductionCost('/items/plank', priceMap, recipes, flags)).toBeCloseTo(fromMain.value, 9);
        expect(fromMain.partial).toBe(true);
        expect(flags.partial).toBe(true);
    });
});

describe('a crafting bill with an unpriced input', () => {
    const recipe = (...inputs) => ({
        houseRoomDetailMap: {},
        itemDetailMap: { '/items/plank': { name: 'Plank' } },
        actionDetailMap: {
            '/actions/saw_planks': {
                outputItems: [{ itemHrid: '/items/plank', count: 1 }],
                inputItems: inputs,
            },
        },
    });

    beforeEach(() => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/log'] = { ask: 10, bid: 6 };
    });

    test('still counts the priced inputs and flags the value partial', async () => {
        mocks.initData = recipe({ itemHrid: '/items/log', count: 3 }, { itemHrid: '/items/mystery_dust', count: 2 });

        const detailed = await calculateItemValueDetailed({ itemHrid: '/items/plank', count: 4 });

        // 3 logs x 10 x 0.9 per plank, the dust adds nothing
        expect(detailed.value).toBeCloseTo(4 * 27, 9);
        expect(detailed.partial).toBe(true);
    });

    test('a fully priced bill is not partial', async () => {
        mocks.initData = recipe({ itemHrid: '/items/log', count: 3 });

        const detailed = await calculateItemValueDetailed({ itemHrid: '/items/plank', count: 1 });

        expect(detailed.value).toBeCloseTo(27, 9);
        expect(detailed.partial).toBe(false);
    });

    test('an input that is itself a partial bill makes the outer bill partial', async () => {
        mocks.initData = {
            ...recipe({ itemHrid: '/items/beam', count: 1 }),
            actionDetailMap: {
                '/actions/saw_planks': {
                    outputItems: [{ itemHrid: '/items/plank', count: 1 }],
                    inputItems: [{ itemHrid: '/items/beam', count: 1 }],
                },
                '/actions/cut_beams': {
                    outputItems: [{ itemHrid: '/items/beam', count: 1 }],
                    inputItems: [
                        { itemHrid: '/items/log', count: 1 },
                        { itemHrid: '/items/mystery_dust', count: 1 },
                    ],
                },
            },
        };

        const detailed = await calculateItemValueDetailed({ itemHrid: '/items/plank', count: 1 });

        expect(detailed.value).toBeGreaterThan(0);
        expect(detailed.partial).toBe(true);
    });

    test('the net worth total carries the flag for a counted item, and not for an excluded one', async () => {
        mocks.initData = recipe({ itemHrid: '/items/log', count: 3 }, { itemHrid: '/items/mystery_dust', count: 2 });
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/plank',
                    itemLocationHrid: '/item_locations/inventory',
                    count: 2,
                    enhancementLevel: 0,
                },
                {
                    itemHrid: '/items/log',
                    itemLocationHrid: '/item_locations/inventory',
                    count: 5,
                    enhancementLevel: 0,
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.initData.itemDetailMap,
        };

        const result = await calculateNetworth();

        expect(result.partial).toEqual({ count: 1, names: ['Plank'] });
        const plank = result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === '/items/plank');
        const log = result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === '/items/log');
        expect(plank.partial).toBe(true);
        expect(plank.value).toBeGreaterThan(0);
        expect(log.partial).toBe(false);
    });
});

describe('a tradable item nothing prices', () => {
    const RELIC = '/items/rare_relic';
    const HELM = '/items/odd_helm';

    beforeEach(() => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemPrices['/items/cheese'] = { ask: 100, bid: 90 };
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {},
            itemDetailMap: {
                [RELIC]: { name: 'Rare Relic', isTradable: true },
                [HELM]: { name: 'Odd Helm', isTradable: true },
                '/items/cheese': { name: 'Cheese', isTradable: true },
                '/items/trainee_sword': { name: 'Trainee Sword', isTradable: false },
            },
        };
    });

    function sweep({ items = [], listings = [] }) {
        mocks.combinedData = {
            characterItems: items,
            myMarketListings: listings,
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.initData.itemDetailMap,
        };
        return calculateNetworth();
    }

    const inInventory = (itemHrid, count) => ({
        itemHrid,
        itemLocationHrid: '/item_locations/inventory',
        count,
        enhancementLevel: 0,
    });

    test('held or worn, it is a missing price that makes the total a floor, not a worthless stack', async () => {
        const result = await sweep({
            items: [
                inInventory(RELIC, 3),
                inInventory('/items/cheese', 5),
                { itemHrid: HELM, itemLocationHrid: '/item_locations/head', count: 1, enhancementLevel: 0 },
            ],
        });

        expect(result.totalNetworth).toBe(500);
        expect(result.partial.names.sort()).toEqual(['Odd Helm', 'Rare Relic']);
        const relic = result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === RELIC);
        expect(relic).toMatchObject({ value: 0, unpriced: true });
        const cheese = result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === '/items/cheese');
        expect(cheese.unpriced).toBe(false);
        expect(result.currentAssets.equipped.breakdown[0]).toMatchObject({ value: 0, partial: false, unpriced: true });
    });

    test('an untradable item at 0 is worth nothing on purpose and leaves the total whole', async () => {
        const result = await sweep({
            items: [
                inInventory('/items/trainee_sword', 1),
                { itemHrid: '/items/trainee_sword', itemLocationHrid: '/item_locations/main_hand', count: 1 },
            ],
        });

        expect(result.partial.count).toBe(0);
    });

    test('an excluded one leaves no floor behind', async () => {
        mocks.excluded.add(`item:${RELIC}`);

        const result = await sweep({ items: [inInventory(RELIC, 3)] });

        expect(result.partial.count).toBe(0);
    });

    test('a seal its include setting leaves out is a 0 chosen on purpose, even if the game marks it tradable', async () => {
        mocks.settings.networth_includeLabyrinthTokens = false;
        mocks.initData.itemDetailMap['/items/seal_of_damage'] = { name: 'Seal of Damage', isTradable: true };

        const result = await sweep({ items: [inInventory('/items/seal_of_damage', 2)] });

        expect(result.currentAssets.inventory.breakdown[0]).toMatchObject({ value: 0, unpriced: false });
        expect(result.partial.count).toBe(0);
    });

    test('on a sell listing still open, or bought and not yet collected, it is a floor too', async () => {
        const result = await sweep({
            listings: [
                buildPlacedListing({ itemHrid: RELIC, orderQuantity: 2 }),
                buildFilledBuyUncollected({ id: 900214, itemHrid: RELIC, unclaimedCoinCount: 0 }),
            ],
        });

        expect(result.currentAssets.listings.breakdown.map((l) => [l.unpriced, l.partial])).toEqual([
            [true, false],
            [true, false],
        ]);
        expect(result.partial.count).toBe(1);
    });

    // The history's total holds what is excluded; a price move in it has to be on some row
    test.each([
        ['nothing', []],
        ['single things', [`item:${HELM}`, 'houseRoom:/house_rooms/dojo', 'ability:/abilities/smite']],
        ['a category and the shrines', ['category:/item_categories/other', 'guildShrine:/guild_buffs/force']],
        ['sections', ['equipped', 'listings', 'houses', 'abilities', 'guildShrines'].map((id) => `assetType:${id}`)],
    ])('the rows and the coins make up the whole total with %s excluded', async (_what, excluded) => {
        for (const id of excluded) mocks.excluded.add(id);
        mocks.itemPrices[HELM] = { ask: 7000, bid: 6000 };
        mocks.initData.guildBuffDetailMap = {
            '/guild_buffs/force': {
                levelCosts: { 1: { creditCosts: [{ itemHrid: '/items/guild_credit_1', count: 2 }] } },
            },
        };
        mocks.characterGuildBuffMap = { '/guild_buffs/force': { level: 1 } };
        mocks.combinedData = {
            characterItems: [
                inInventory('/items/cheese', 5),
                inInventory('/items/coin', 1234),
                { itemHrid: HELM, itemLocationHrid: '/item_locations/head', count: 1, enhancementLevel: 0 },
            ],
            myMarketListings: [
                buildPlacedListing({ orderQuantity: 3, unclaimedCoinCount: 40 }),
                buildFilledBuyUncollected({ itemHrid: '/items/cheese' }),
            ],
            characterHouseRoomMap: { '/house_rooms/dojo': { level: 2 }, '/house_rooms/gym': { level: 1 } },
            characterAbilities: [
                { abilityHrid: '/abilities/smite', level: 3 },
                { abilityHrid: '/abilities/heal', level: 2 },
            ],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.initData.itemDetailMap,
        };

        const result = await calculateNetworth();
        const { rows, coins } = holdingsOf(result);

        const total = result.totalNetworth + result.excluded.total;
        expect(total).toBeGreaterThan(9000);
        expect(Object.values(rows).reduce((sum, row) => sum + row[1], coins)).toBeCloseTo(total, 0);
    });

    test('the stamps move with what a cost is worked out from, and with nothing else', async () => {
        const stamps = async (change) => {
            change();
            return (await sweep({ items: [inInventory('/items/cheese', 1)] })).valuationFacts.stamps;
        };
        const start = await stamps(() => (mocks.bench = { enhancingLevel: 100, toolBonus: 5, speedBonus: 10 }));
        expect(await stamps(() => (mocks.bench = { ...mocks.bench, speedBonus: 40, experienceBonus: 9 }))).toEqual(
            start
        );
        const { artisan, ...rest } = await stamps(() => (mocks.artisan = 0.2));
        expect(artisan).not.toBe(start.artisan);
        expect({ artisan: start.artisan, ...rest }).toEqual(start);
        expect((await stamps(() => (mocks.bench = { ...mocks.bench, toolBonus: 6 }))).bench).not.toBe(start.bench);
        const cowbells = await stamps(() => (mocks.settings.expectedValue_includeCowbells = true));
        expect(cowbells.chests).not.toBe(start.chests);
    });

    test('a row carries its offers, and a listing its items apart from the coins and the fee', async () => {
        const result = await sweep({
            items: [inInventory('/items/cheese', 5), inInventory(RELIC, 1)],
            listings: [
                buildPlacedListing({ orderQuantity: 3, unclaimedCoinCount: 40 }),
                buildPlacedListing({
                    id: 900220,
                    status: '/market_listing_status/cancelled',
                    orderQuantity: 3,
                    unclaimedItemCount: 2,
                }),
                buildFilledBuyUncollected({ itemHrid: '/items/cheese' }),
            ],
        });

        const quoteOf = (hrid) => result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === hrid).quote;
        expect(quoteOf('/items/cheese')).toEqual({ ask: 100, bid: 90 });
        expect(quoteOf(RELIC)?.ask ?? null).toBeNull();
        expect(result.currentAssets.listings.breakdown.map((l) => l.goods)).toEqual(
            expect.arrayContaining([
                { count: 3, gross: 300, net: expect.any(Number), handedBack: false },
                { count: 2, gross: 200, net: 200, handedBack: true },
                { count: 1, gross: 100, net: 100, handedBack: true },
            ])
        );
        const placed = result.currentAssets.listings.breakdown.find((l) => l.goods.count === 3);
        expect(placed.goods.net).toBe(placed.value - 40);
        expect(placed.goods.net).toBeLessThan(300);
    });

    test('a listing with no units left to value is no floor', async () => {
        const result = await sweep({
            listings: [
                buildCollectedBuy({ itemHrid: RELIC }),
                buildPlacedListing({ itemHrid: RELIC, filledQuantity: 1 }),
            ],
        });

        expect(result.partial.count).toBe(0);
    });
});

/**
 * What the worker is actually handed. The worker cannot afford to reconcile
 * prices itself — that is the main thread's `resolveNetworthPrices`, official
 * value map and all — so the manager has to hand it prices that are already
 * reconciled, or the two threads price the same illiquid item differently.
 * These drive the real `calculateNetworth` and read the price map off the
 * (mocked) worker call.
 */
describe('the price map the worker batch is handed', () => {
    /** Run a full sweep over one inventory item and return the shipped price map. */
    async function shippedPriceMap(item) {
        mocks.combinedData = {
            characterItems: [{ ...item, itemLocationHrid: '/item_locations/inventory' }],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
        workerBatch.mockResolvedValue([0]);
        await calculateNetworth();
        expect(workerBatch).toHaveBeenCalled();
        return workerBatch.mock.calls[0][1];
    }

    beforeEach(() => {
        // Always a worker item, so the batch is always built
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 13;
        mocks.settings.networth_pricingMode = 'ask';
        mocks.itemDetails['/items/iron_sword'] = { itemLevel: 10, name: 'Iron Sword' };
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/craft_sword': {
                    outputItems: [{ itemHrid: '/items/iron_sword', count: 1 }],
                    inputItems: [{ itemHrid: '/items/iron_bar', count: 2 }],
                },
            },
        };
    });

    test('a side the order book leaves empty is filled from the official value, as it is on this thread', async () => {
        mocks.settings.networth_valueSource = 'orderBook';
        // Nobody is selling iron bar; the game still publishes a value for it
        mocks.itemPrices['/items/iron_bar'] = { ask: null, bid: 100 };
        mocks.itemPrices['/items/iron_sword'] = { ask: 3000, bid: 2900 };
        mocks.marketValues = {
            marketValuesVersion: 1,
            marketItemValues: { '/items/iron_bar': { 0: 500 } },
        };

        // The main thread already prices the bar at the value, so the craft cost
        // it derives is 2 x 500 x 0.9 = 900
        expect(calculateCraftingCost('/items/iron_sword')).toBeCloseTo(900, 9);

        const priceMap = await shippedPriceMap({ itemHrid: '/items/iron_sword', enhancementLevel: 14, count: 1 });
        // Raw ask stayed raw — the worker's enhancement path mirrors the main
        // thread's, which reads the clamped order book and never reconciles
        expect(priceMap['/items/iron_bar:0_ask']).toBe(null);
        expect(priceMap['/items/iron_bar:0_bid']).toBe(100);
        // ...but the base key, which is what the craft-cost fallback reads, is
        // the reconciled figure and not "no price at all"
        expect(priceMap['/items/iron_bar:0']).toBe(500);
    });

    test("value source 'officialValue' reaches the worker too", async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.itemPrices['/items/iron_bar'] = { ask: 40, bid: 30 };
        mocks.itemPrices['/items/iron_sword'] = { ask: 3000, bid: 2900 };
        mocks.marketValues = {
            marketValuesVersion: 1,
            marketItemValues: { '/items/iron_bar': { 0: 500 } },
        };

        const priceMap = await shippedPriceMap({ itemHrid: '/items/iron_sword', enhancementLevel: 14, count: 1 });
        // The setting says ignore the book, and the worker now hears that
        expect(priceMap['/items/iron_bar:0']).toBe(500);
    });

    test('a stale order-book price ships banded', async () => {
        mocks.settings.networth_valueSource = 'orderBook';
        // Ask parked five times the value: no order could reach it. marketAPI
        // already bands what it caches, so this is belt and braces — but it is
        // the band the main thread applies, and the worker must see the same one.
        mocks.itemPrices['/items/iron_bar'] = { ask: 5000, bid: 900 };
        mocks.itemPrices['/items/iron_sword'] = { ask: 3000, bid: 2900 };
        mocks.marketValues = {
            marketValuesVersion: 1,
            marketItemValues: { '/items/iron_bar': { 0: 1000 } },
        };

        const priceMap = await shippedPriceMap({ itemHrid: '/items/iron_sword', enhancementLevel: 14, count: 1 });
        expect(priceMap['/items/iron_bar:0']).toBe(1104);
    });
});

/**
 * Which items get a live price at all. The batch fetch feeds both threads, but
 * only the worker reaches for enhancement materials and protection items — so
 * anything the sweep forgets to collect is silently absent from the worker's
 * price map, where it reads as "no market data" and drops to sellPrice or
 * production cost.
 */
describe('what the sweep collects prices for', () => {
    beforeEach(() => {
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 13;
        mocks.settings.networth_pricingMode = 'ask';
        mocks.initData = { houseRoomDetailMap: {}, actionDetailMap: {} };
        mocks.itemDetails['/items/iron_sword'] = {
            itemLevel: 10,
            name: 'Iron Sword',
            enhancementCosts: [{ itemHrid: '/items/enhance_stone', count: 1 }],
            protectionItemHrids: ['/items/prot_orb'],
        };
        for (const hrid of [
            '/items/iron_sword',
            '/items/enhance_stone',
            '/items/prot_orb',
            '/items/philosophers_mirror',
            '/items/mirror_of_protection',
        ]) {
            mocks.itemPrices[hrid] = { ask: 100, bid: 90 };
        }
    });

    test('an enhanced item brings its materials, its protection items and both mirrors', async () => {
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/iron_sword',
                    enhancementLevel: 14,
                    count: 1,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
        workerBatch.mockResolvedValue([0]);
        await calculateNetworth();

        const priceMap = workerBatch.mock.calls[0][1];
        // Without these the worker priced the stone off sellPrice and the orb
        // off production cost, while the main thread quoted the market
        expect(priceMap['/items/enhance_stone:0']).toBe(100);
        expect(priceMap['/items/prot_orb:0']).toBe(100);
        expect(priceMap['/items/philosophers_mirror:0']).toBe(100);
        expect(priceMap['/items/mirror_of_protection:0']).toBe(100);
    });

    test('a listing of an enhanced item brings them too', async () => {
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/iron_sword',
                    enhancementLevel: 14,
                    count: 1,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ],
            myMarketListings: [
                {
                    itemHrid: '/items/iron_sword',
                    enhancementLevel: 14,
                    isSell: true,
                    orderQuantity: 1,
                    filledQuantity: 0,
                    unclaimedCoinCount: 0,
                },
            ],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
        workerBatch.mockResolvedValue([0]);
        await calculateNetworth();

        const priceMap = workerBatch.mock.calls[0][1];
        expect(priceMap['/items/enhance_stone:0']).toBe(100);
        expect(priceMap['/items/prot_orb:0']).toBe(100);
    });

    test('a character with nothing enhanced does not pay for the mirrors', async () => {
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/iron_sword',
                    enhancementLevel: 0,
                    count: 1,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
        workerBatch.mockResolvedValue([]);
        const result = await calculateNetworth();

        // Nothing needed a worker, so nothing was batched — and the sweep did
        // not go looking for enhancement inputs it has no use for
        expect(workerBatch).not.toHaveBeenCalled();
        expect(result.totalNetworth).toBe(100);
    });
});

/**
 * What a market listing is holding. Three distinct pots of value — the units
 * still on the market, the coins locked against unfilled buy quantity, and the
 * items or coins already handed back and waiting to be claimed — and the total
 * has to carry all three exactly once.
 */
describe('market listings', () => {
    beforeEach(() => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.initData = { houseRoomDetailMap: {}, itemDetailMap: { '/items/milk': { name: 'Milk' } } };
        mocks.itemPrices['/items/milk'] = { ask: 100, bid: 90 };
    });

    /**
     * Run the sweep over one listing and nothing else.
     * @param {Object} listing - A `myMarketListings` entry
     * @returns {Promise<Object>} The listings section
     */
    const sweepListing = async (listing) => {
        mocks.combinedData = {
            characterItems: [],
            myMarketListings: [listing],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.initData.itemDetailMap,
        };
        const result = await calculateNetworth();
        return result.currentAssets.listings;
    };

    test('a live buy order counts the coins refunded to it, not just the coins still locked', async () => {
        // Half of a 100-unit order filled below the bid price, so the game
        // handed back both the units and the price improvement
        const listings = await sweepListing({
            itemHrid: '/items/milk',
            enhancementLevel: 0,
            isSell: false,
            status: '/market_listing_status/active',
            orderQuantity: 100,
            filledQuantity: 50,
            price: 1000,
            unclaimedItemCount: 50,
            unclaimedCoinCount: 5000,
        });

        // 50 unfilled x 1000 locked + 50 milk at ask + the 5000 refund
        expect(listings.value).toBe(50 * 1000 + 50 * 100 + 5000);
    });

    test('an ended buy order counts its refund exactly once', async () => {
        const listings = await sweepListing({
            itemHrid: '/items/milk',
            enhancementLevel: 0,
            isSell: false,
            status: '/market_listing_status/cancelled',
            orderQuantity: 100,
            filledQuantity: 50,
            price: 1000,
            unclaimedItemCount: 50,
            unclaimedCoinCount: 50_000,
        });

        // Nothing is locked any more: the units came back and so did the coins
        expect(listings.value).toBe(50 * 100 + 50_000);
    });
});

describe('loadout exclusions', () => {
    test('do not exclude an equipped copy at a different enhancement than an exact loadout', async () => {
        mocks.settings.networth_pricingMode = 'ask';
        mocks.excluded.add('loadout:Boss');
        mocks.loadoutSnapshots = [
            {
                name: 'Boss',
                useExactEnhancement: true,
                equipment: [
                    {
                        itemHrid: '/items/cheese_sword',
                        enhancementLevel: 4,
                        itemLocationHrid: '/item_locations/main_hand',
                    },
                ],
            },
        ];
        mocks.itemPrices['/items/cheese_sword'] = { ask: 1000, bid: 900 };
        mocks.batchPrices['/items/cheese_sword:5'] = { ask: 5000, bid: 4500 };
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/cheese_sword',
                    enhancementLevel: 5,
                    count: 1,
                    itemLocationHrid: '/item_locations/main_hand',
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: { '/items/cheese_sword': { name: 'Cheese Sword' } },
        };
        workerBatch.mockResolvedValue([]);

        const result = await calculateNetworth();

        expect(result.currentAssets.equipped.value).toBe(5000);
        expect(result.excluded.items).toEqual([]);
    });
});

/**
 * The header says what is on hand; the history says what counts. Coin is an
 * excludable item like every other, and every field the history records beside
 * gold is post-exclusion — so the two figures have to be reported apart.
 */
describe('the coins reported to the history', () => {
    /** A sweep over an inventory holding `count` coins */
    async function sweepCoins(count) {
        mocks.combinedData = {
            characterItems: [
                {
                    itemHrid: '/items/coin',
                    enhancementLevel: 0,
                    count,
                    itemLocationHrid: '/item_locations/inventory',
                },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: { '/items/coin': { name: 'Coin' } },
        };
        return calculateNetworth();
    }

    test('are the balance on hand when nothing excludes them', async () => {
        const result = await sweepCoins(5000);
        expect(result.coins).toBe(5000);
        expect(result.countedCoins).toBe(5000);
    });

    test('drop to zero when the coin itself is excluded, while the header keeps the balance', async () => {
        mocks.excluded.add('item:/items/coin');

        const result = await sweepCoins(5000);

        expect(result.coins).toBe(5000);
        expect(result.countedCoins).toBe(0);
        // …and the inventory the history records beside it no longer carries them
        expect(result.currentAssets.inventory.value).toBe(0);
    });
});

describe('ability books and the switch that moves them', () => {
    const BOOK = '/items/poke';
    const SWORD = '/items/sword';

    /** Five books at 100 each, plus a sword at 1,000 that no switch touches */
    async function sweep(asInventory) {
        mocks.settings.networth_abilityBooksAsInventory = asInventory;
        mocks.itemDetails[BOOK] = { name: 'Poke', categoryHrid: '/item_categories/ability_book', sellPrice: 100 };
        mocks.itemDetails[SWORD] = { name: 'Sword', categoryHrid: '/item_categories/equipment', sellPrice: 1000 };
        mocks.itemPrices[BOOK] = { ask: 100, bid: 100 };
        mocks.itemPrices[SWORD] = { ask: 1000, bid: 1000 };
        mocks.batchPrices[`${BOOK}:0`] = { ask: 100, bid: 100 };
        mocks.batchPrices[`${SWORD}:0`] = { ask: 1000, bid: 1000 };
        mocks.combinedData = {
            characterItems: [
                { itemHrid: BOOK, enhancementLevel: 0, count: 5, itemLocationHrid: '/item_locations/inventory' },
                { itemHrid: SWORD, enhancementLevel: 0, count: 1, itemLocationHrid: '/item_locations/inventory' },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: { [BOOK]: mocks.itemDetails[BOOK], [SWORD]: mocks.itemDetails[SWORD] },
        };
        return calculateNetworth();
    }

    test('with the asset type excluded, the books are the switch’s to move, on either side of it', async () => {
        mocks.excluded.add('assetType:abilityBooks');
        const off = await sweep(false);
        expect(off.valuationFacts.switchedBooks).toEqual({ value: 500, partial: false });
        expect(off.excluded.total).toBe(500);
        expect(off.totalNetworth).toBe(1000);

        const on = await sweep(true);
        expect(on.valuationFacts.switchedBooks).toEqual({ value: 500, partial: false });
        expect(on.excluded.total).toBe(0);
        // The total the history records is unchanged; the non-excluded line rose by exactly the fact
        expect(on.totalNetworth + on.excluded.total).toBe(off.totalNetworth + off.excluded.total);
        expect(on.totalNetworth - off.totalNetworth).toBe(on.valuationFacts.switchedBooks.value);
    });

    test('without that exclusion the switch only moves them between lines', async () => {
        const off = await sweep(false);
        const on = await sweep(true);
        expect(off.valuationFacts.switchedBooks.value).toBe(0);
        expect(on.valuationFacts.switchedBooks.value).toBe(0);
        expect(on.totalNetworth).toBe(off.totalNetworth);
    });

    test('books excluded by name or by category stay out either way, so the switch moves none of them', async () => {
        mocks.excluded.add('assetType:abilityBooks');
        mocks.excluded.add(`item:${BOOK}`);
        expect((await sweep(true)).valuationFacts.switchedBooks.value).toBe(0);
        mocks.excluded.delete(`item:${BOOK}`);
        mocks.excluded.add('category:/item_categories/ability_book');
        expect((await sweep(false)).valuationFacts.switchedBooks.value).toBe(0);
    });
});

describe('a sweep with nothing to price with', () => {
    test('says so rather than handing back a plain zero', async () => {
        mocks.combinedData = null;

        const result = await calculateNetworth();

        expect(result.totalNetworth).toBe(0);
        expect(result.unavailable).toBe(true);
    });
});

describe('labyrinth and guild tokens', () => {
    test("a labyrinth token is valued at the labyrinth shop's best gold per token", async () => {
        mocks.labyrinthTokenDetail = { value: 7000, itemHrid: '/items/pathseeker_lodestone' };

        const value = await calculateItemValue({ itemHrid: '/items/labyrinth_token', enhancementLevel: 0, count: 30 });
        expect(value).toBe(210_000);
    });

    test('a guild token is valued by the guild token valuation, at the net worth pricing side', async () => {
        mocks.settings.networth_pricingMode = 'bid';
        mocks.guildTokenValuation = {
            gold: 4000,
            creditItemHrid: '/items/guild_credit_1',
            note: 'via credit exchange',
        };

        const value = await calculateItemValue({ itemHrid: '/items/guild_token', enhancementLevel: 0, count: 5 });
        expect(value).toBe(20_000);
        expect(mocks.guildTokenModes).toContain('bid');
    });

    test('guild tokens price their credits at ask under the official value source, as the shrines do', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.settings.networth_pricingMode = 'bid';
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: '/items/guild_credit_1', note: null };

        await calculateItemValue({ itemHrid: '/items/guild_token', enhancementLevel: 0, count: 1 });
        expect(mocks.guildTokenModes).toEqual(['ask']);
    });

    test('a token nothing can price yet is worth 0 and reported unpriced', async () => {
        const value = await calculateItemValue({ itemHrid: '/items/labyrinth_token', enhancementLevel: 0, count: 30 });
        expect(value).toBe(0);
        expect(isUnpricedCurrency('/items/labyrinth_token')).toBe(true);
        expect(isUnpricedCurrency('/items/guild_token')).toBe(true);
    });

    test('guild tokens on an assumed exchange rate count 0 and are reported unpriced with a note', async () => {
        mocks.guildTokenValuation = {
            gold: 4000,
            creditItemHrid: '/items/guild_credit_1',
            assumed: true,
            note: 'via credit exchange, assumed 1 credit/token',
        };

        expect(await calculateItemValue({ itemHrid: '/items/guild_token', count: 5 })).toBe(0);
        expect(networthUnitValue('/items/guild_token')).toBe(0);
        expect(isUnpricedCurrency('/items/guild_token')).toBe(true);
        expect(explainTokenValue('/items/guild_token')).toMatchObject({
            rate: null,
            note: GUILD_RATE_UNKNOWN_NOTE,
        });
    });

    test('guild tokens on a captured exchange rate are valued as before', async () => {
        mocks.guildTokenValuation = {
            gold: 4000,
            creditItemHrid: '/items/guild_credit_1',
            assumed: false,
            note: 'via credit exchange at 10 credits/token',
        };

        expect(await calculateItemValue({ itemHrid: '/items/guild_token', count: 5 })).toBe(20_000);
        expect(isUnpricedCurrency('/items/guild_token')).toBe(false);
    });

    test('turning a token kind off removes it from the value, and it is not reported unpriced', async () => {
        mocks.labyrinthTokenDetail = { value: 7000, itemHrid: '/items/pathseeker_lodestone' };
        mocks.guildTokenValuation = { gold: 4000, creditItemHrid: '/items/guild_credit_1', note: null };
        mocks.settings.networth_includeLabyrinthTokens = false;
        mocks.settings.networth_includeGuildTokens = false;

        expect(await calculateItemValue({ itemHrid: '/items/labyrinth_token', count: 30 })).toBe(0);
        expect(await calculateItemValue({ itemHrid: '/items/guild_token', count: 5 })).toBe(0);
        expect(isUnpricedCurrency('/items/labyrinth_token')).toBe(false);
        expect(isUnpricedCurrency('/items/guild_token')).toBe(false);
    });
});

describe('labyrinth seal scrolls', () => {
    const SEAL = '/items/seal_of_gathering';

    test('a seal is valued at what it decomposes into, behind the labyrinth token switch', async () => {
        mocks.settings.networth_includeLabyrinthTokens = true;
        mocks.labyrinthTokenDetail = { value: 7000, itemHrid: '/items/pathseeker_lodestone' };

        expect(await calculateItemValue({ itemHrid: SEAL, enhancementLevel: 0, count: 2 })).toBe(41_900);
        expect(networthUnitValue(SEAL)).toBe(20_950);
        expect(explainTokenValue(SEAL)).toMatchObject({
            rate: 20_950,
            note: 'decomposes into 5 labyrinth tokens at 60%, after tax, less 50 coins',
        });

        mocks.labyrinthTokenDetail.estimated = true;
        expect(explainTokenValue(SEAL)).toMatchObject({
            estimated: true,
            note: 'decomposes into 5 labyrinth tokens at 60%, after tax, less 50 coins, from an estimated price',
        });
    });

    test('switched off, a seal is worth nothing and not reported unpriced', async () => {
        mocks.settings.networth_includeLabyrinthTokens = false;
        mocks.labyrinthTokenDetail = { value: 7000, itemHrid: '/items/pathseeker_lodestone' };

        expect(await calculateItemValue({ itemHrid: SEAL, enhancementLevel: 0, count: 2 })).toBe(0);
        expect(isUnpricedCurrency(SEAL)).toBe(false);
    });

    test('with no priced shop line a seal is reported unpriced, as the token is', async () => {
        mocks.settings.networth_includeLabyrinthTokens = true;
        expect(await calculateItemValue({ itemHrid: SEAL, enhancementLevel: 0, count: 2 })).toBe(0);
        expect(isUnpricedCurrency(SEAL)).toBe(true);
    });
});

describe('the token breakdown', () => {
    const inv = (itemHrid, count) => ({
        itemHrid,
        enhancementLevel: 0,
        count,
        itemLocationHrid: '/item_locations/inventory',
    });

    test('a task token priced through value-map contents says its rate is from an estimated price', () => {
        mocks.taskTokenValue = { tokenValue: 2500, isEstimated: true };
        expect(explainTokenValue('/items/task_token')).toMatchObject({ rate: 2500, note: 'from an estimated price' });
        mocks.taskTokenValue = { tokenValue: 2500, isEstimated: false };
        expect(explainTokenValue('/items/task_token').note).toBeNull();
    });

    /**
     * A sweep over an inventory of coins, cheese and one of every token kind.
     * @returns {Promise<Object>} networthData
     */
    function sweep() {
        mocks.taskTokenValue = { tokenValue: 2500, bestShopItemHrid: '/items/large_meteorite_cache' };
        mocks.dungeonTokenValues = { '/items/chimerical_token': 300 };
        mocks.labyrinthTokenDetail = { value: 7000, itemHrid: '/items/pathseeker_lodestone' };
        mocks.guildTokenValuation = {
            gold: 4000,
            creditItemHrid: '/items/guild_credit_1',
            note: 'via credit exchange at 10 credits/token',
        };
        mocks.itemPrices['/items/cheese'] = { ask: 100, bid: 90 };
        mocks.combinedData = {
            characterItems: [
                inv('/items/coin', 1000),
                inv('/items/cheese', 10),
                inv('/items/task_token', 4),
                inv('/items/chimerical_token', 10),
                inv('/items/labyrinth_token', 30),
                inv('/items/guild_token', 5),
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: {
                '/items/coin': { name: 'Coin', categoryHrid: '/item_categories/currency' },
                '/items/cheese': { name: 'Cheese', categoryHrid: '/item_categories/food' },
                '/items/task_token': { name: 'Task Token', categoryHrid: '/item_categories/currency' },
                '/items/chimerical_token': { name: 'Chimerical Token', categoryHrid: '/item_categories/currency' },
                '/items/labyrinth_token': { name: 'Labyrinth Token', categoryHrid: '/item_categories/currency' },
                '/items/guild_token': { name: 'Guild Token', categoryHrid: '/item_categories/currency' },
                '/items/pathseeker_lodestone': { name: 'Pathseeker Lodestone' },
                '/items/guild_credit_1': { name: 'Green Guild Credit' },
                '/items/large_meteorite_cache': { name: 'Large Meteorite Cache' },
            },
        };
        return calculateNetworth();
    }

    const row = (result, hrid) => result.tokens.items.find((item) => item.itemHrid === hrid);

    test('an assumed guild exchange rate leaves the guild row unpriced and out of the total', async () => {
        const priced = await sweep();
        mocks.guildTokenValuation = { ...mocks.guildTokenValuation, assumed: true };
        const result = await calculateNetworth();

        expect(row(result, '/items/guild_token')).toMatchObject({
            unpriced: true,
            value: 0,
            note: GUILD_RATE_UNKNOWN_NOTE,
        });
        expect(result.tokens.value).toBe(priced.tokens.value - 20_000);
    });

    test('lists each token with its amount, best rate, the item it converts into, and its total', async () => {
        const result = await sweep();

        expect(row(result, '/items/labyrinth_token')).toMatchObject({
            count: 30,
            rate: 7000,
            value: 210_000,
            bestItemName: 'Pathseeker Lodestone',
            counted: true,
        });
        expect(row(result, '/items/guild_token')).toMatchObject({
            count: 5,
            rate: 4000,
            value: 20_000,
            bestItemName: 'Green Guild Credit',
            note: 'via credit exchange at 10 credits/token',
            counted: true,
        });
        expect(row(result, '/items/task_token')).toMatchObject({
            count: 4,
            rate: 2500,
            value: 10_000,
            bestItemName: 'Large Meteorite Cache',
        });
        expect(row(result, '/items/chimerical_token')).toMatchObject({ count: 10, rate: 300, value: 3000 });
        // Coin and cheese are not tokens
        expect(result.tokens.items).toHaveLength(4);
        expect(result.tokens.value).toBe(243_000);
    });

    test('is a view of the inventory value: the total carries each token exactly once', async () => {
        const result = await sweep();

        // 1,000 coins + 10 cheese at 100 + 243,000 of tokens
        expect(result.currentAssets.inventory.value).toBe(1000 + 1000 + 243_000);
        expect(result.totalNetworth).toBe(result.currentAssets.total + result.fixedAssets.total);
        expect(result.totalNetworth).toBe(245_000);
    });

    test('a token turned off is listed at what it would be worth, not counted, and leaves the total', async () => {
        mocks.settings.networth_includeLabyrinthTokens = false;
        const result = await sweep();

        expect(row(result, '/items/labyrinth_token')).toMatchObject({
            counted: false,
            excludedBy: 'setting',
            rate: 7000,
            value: 210_000,
        });
        expect(result.tokens.value).toBe(33_000);
        expect(result.totalNetworth).toBe(245_000 - 210_000);
    });

    test('each exclusion setting removes only its own tokens', async () => {
        mocks.settings.networth_includeGuildTokens = false;
        let result = await sweep();
        expect(result.totalNetworth).toBe(245_000 - 20_000);
        expect(row(result, '/items/guild_token').counted).toBe(false);
        expect(row(result, '/items/labyrinth_token').counted).toBe(true);

        mocks.settings.networth_includeGuildTokens = true;
        mocks.settings.networth_includeTaskTokens = false;
        result = await sweep();
        expect(result.totalNetworth).toBe(245_000 - 10_000);
        expect(row(result, '/items/task_token')).toMatchObject({ counted: false, excludedBy: 'setting' });
    });

    test('a token excluded by a net worth exclusion is marked not counted, not added back', async () => {
        mocks.excluded.add('item:/items/guild_token');
        const result = await sweep();

        expect(row(result, '/items/guild_token')).toMatchObject({ counted: false, excludedBy: 'exclusion' });
        expect(result.totalNetworth).toBe(245_000 - 20_000);
        expect(result.excluded.total).toBe(20_000);
    });
});

describe('held guild credits', () => {
    const CREDIT = '/items/brown_guild_credit';
    const OTHER = '/items/red_guild_credit';
    const inv = (itemHrid, count) => ({
        itemHrid,
        enhancementLevel: 0,
        count,
        itemLocationHrid: '/item_locations/inventory',
    });

    beforeEach(() => {
        // buildGoldPerCredit already returns the cheapest conversion per credit
        mocks.goldPerCredit = { ask: { [CREDIT]: 1000, [OTHER]: 2500 }, bid: { [CREDIT]: 400 } };
    });

    function sweep() {
        mocks.combinedData = {
            characterItems: [inv('/items/coin', 100), inv(CREDIT, 5), inv(OTHER, 2)],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: {
                '/items/coin': { name: 'Coin', categoryHrid: '/item_categories/currency' },
                [CREDIT]: { name: 'Brown Guild Credit', categoryHrid: '/item_categories/currency' },
                [OTHER]: { name: 'Red Guild Credit', categoryHrid: '/item_categories/currency' },
            },
        };
        return calculateNetworth();
    }

    test('are valued at the cheapest gold per credit', async () => {
        expect(await calculateItemValue({ itemHrid: CREDIT, count: 5 })).toBe(5_000);
        expect(networthUnitValue(CREDIT)).toBe(1000);
        expect(isUnpricedCurrency(CREDIT)).toBe(false);
    });

    test('follow the net worth pricing side, pinned to ask under the official value source', async () => {
        mocks.settings.networth_pricingMode = 'bid';
        expect(await calculateItemValue({ itemHrid: CREDIT, count: 5 })).toBe(2_000);

        mocks.settings.networth_valueSource = 'officialValue';
        mocks.goldPerCreditModes = [];
        expect(await calculateItemValue({ itemHrid: CREDIT, count: 5 })).toBe(5_000);
        expect(mocks.goldPerCreditModes).toEqual(['ask']);
    });

    test('the setting off leaves them worth 0 and not reported as unpriced', async () => {
        mocks.settings.networth_includeGuildCredits = false;
        expect(await calculateItemValue({ itemHrid: CREDIT, count: 5 })).toBe(0);
        expect(isUnpricedCurrency(CREDIT)).toBe(false);
    });

    test('with no known rate they are worth 0 and flagged unpriced, not silently free', async () => {
        expect(await calculateItemValue({ itemHrid: OTHER, count: 5 })).toBe(12_500);
        mocks.goldPerCredit = { ask: {}, bid: {} };
        expect(await calculateItemValue({ itemHrid: CREDIT, count: 5 })).toBe(0);
        expect(isUnpricedCurrency(CREDIT)).toBe(true);
        expect(explainTokenValue(CREDIT)).toMatchObject({ rate: null });
    });

    test('count in the total, the inventory breakdown and the token breakdown', async () => {
        const result = await sweep();
        const total = 100 + 5 * 1000 + 2 * 2500;

        expect(result.totalNetworth).toBe(total);
        expect(result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === CREDIT)).toMatchObject({
            value: 5_000,
            unpriced: false,
        });
        const row = result.tokens.items.find((item) => item.itemHrid === CREDIT);
        expect(row).toMatchObject({ kind: 'credit', count: 5, rate: 1000, value: 5_000, counted: true });
        expect(result.tokens.value).toBe(5_000 + 5_000);
    });

    test('an unpriced credit stack is flagged in the breakdown and adds nothing to the total', async () => {
        mocks.goldPerCredit = { ask: { [OTHER]: 2500 }, bid: {} };
        const result = await sweep();

        expect(result.totalNetworth).toBe(100 + 5_000);
        expect(result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === CREDIT)).toMatchObject({
            value: 0,
            unpriced: true,
        });
        expect(result.tokens.items.find((item) => item.itemHrid === CREDIT)).toMatchObject({ unpriced: true });
    });

    test('the setting off takes them out of the total and lists them as not counted', async () => {
        mocks.settings.networth_includeGuildCredits = false;
        const result = await sweep();

        expect(result.totalNetworth).toBe(100);
        expect(result.tokens.items.find((item) => item.itemHrid === CREDIT)).toMatchObject({
            counted: false,
            excludedBy: 'setting',
        });
    });
});

describe('one gold-per-credit table per net worth run', () => {
    const BROWN = '/items/brown_guild_credit';
    const RED = '/items/red_guild_credit';
    const GREEN = '/items/green_guild_credit'; // no item converts into it: unpriced
    const TOKEN = '/items/guild_token';
    const inv = (itemHrid, count) => ({
        itemHrid,
        enhancementLevel: 0,
        count,
        itemLocationHrid: '/item_locations/inventory',
    });

    beforeEach(() => {
        mocks.goldPerCredit = { ask: { [BROWN]: 1000, [RED]: 2500 }, bid: { [BROWN]: 400, [RED]: 900 } };
        mocks.guildTokenValuation = { gold: 3000, creditItemHrid: RED, note: 'via credit exchange' };
        // Brown credits are held AND spent on the shrine levels: one item in two roles
        mocks.initData = {
            houseRoomDetailMap: {},
            guildBuffDetailMap: {
                '/guild_buffs/force_combat': {
                    shrineHrid: '/guild_shrines/force',
                    isCombat: true,
                    levelCosts: {
                        1: { guildTokenCost: 10, creditCosts: [{ itemHrid: BROWN, count: 10 }] },
                        2: { guildTokenCost: 20, creditCosts: [{ itemHrid: BROWN, count: 20 }] },
                        3: { guildTokenCost: 30, creditCosts: [{ itemHrid: GREEN, count: 5 }] },
                    },
                },
            },
        };
        mocks.characterGuildBuffMap = {
            '/guild_buffs/force_combat': { guildBuffHrid: '/guild_buffs/force_combat', level: 3 },
        };
    });

    function sweep() {
        mocks.combinedData = {
            // Three credit stacks (one of them split across two slots), a guild token stack
            characterItems: [
                inv('/items/coin', 100),
                inv(BROWN, 5),
                inv(BROWN, 3),
                inv(RED, 2),
                inv(GREEN, 7),
                inv(TOKEN, 4),
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: {
                '/items/coin': { name: 'Coin', categoryHrid: '/item_categories/currency' },
                [BROWN]: { name: 'Brown Guild Credit', categoryHrid: '/item_categories/currency' },
                [RED]: { name: 'Red Guild Credit', categoryHrid: '/item_categories/currency' },
                [GREEN]: { name: 'Green Guild Credit', categoryHrid: '/item_categories/currency' },
                [TOKEN]: { name: 'Guild Token', categoryHrid: '/item_categories/currency' },
            },
        };
        return calculateNetworth();
    }

    test('every held credit, the guild tokens, the token breakdown and the shrines share one build', async () => {
        const result = await sweep();

        // HEAD rebuilt it per credit stack, per unpriced check, per breakdown row and per guild token read
        expect(mocks.goldPerCreditModes).toEqual(['ask']);
        // The guild token valuation is handed the run's table instead of building its own
        expect(mocks.guildTokenTables.length).toBeGreaterThan(0);
        for (const table of mocks.guildTokenTables) expect(table).toEqual(mocks.goldPerCredit.ask);

        // The figures are the ones a fresh build gives: 8 brown, 2 red, 7 green (unpriced), 4 tokens
        expect(result.tokens.items.find((i) => i.itemHrid === BROWN)).toMatchObject({ count: 8, rate: 1000 });
        expect(result.tokens.items.find((i) => i.itemHrid === RED)).toMatchObject({ rate: 2500, value: 5000 });
        expect(result.tokens.items.find((i) => i.itemHrid === GREEN)).toMatchObject({ unpriced: true });
        const green = result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === GREEN);
        expect(green).toMatchObject({ value: 0, unpriced: true });
        // Parity with the unshared path: the shrines priced inside the run match a standalone call
        const standalone = calculateGuildShrinesCost(mocks.characterGuildBuffMap, 'ask');
        expect(result.fixedAssets.guildShrines).toMatchObject({
            totalCost: standalone.totalCost,
            tokens: standalone.tokens,
            unpriced: standalone.unpriced,
        });
        // Brown 10 + 20 credits at 1000, green unpriced, 60 tokens at 3000
        expect(standalone.totalCost).toBe(30 * 1000 + 60 * 3000);
        expect(result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === RED)).toMatchObject({
            value: 5000,
        });
        expect(result.currentAssets.inventory.breakdown.find((i) => i.itemHrid === TOKEN)).toMatchObject({
            value: 12_000,
        });
    });

    test('a price change between runs is read by the next run', async () => {
        await sweep();
        mocks.goldPerCredit = { ask: { [BROWN]: 1200, [RED]: 2500, [GREEN]: 50 }, bid: {} };
        mocks.goldPerCreditModes = [];

        const result = await sweep();

        expect(mocks.goldPerCreditModes).toEqual(['ask']);
        expect(result.tokens.items.find((i) => i.itemHrid === BROWN)).toMatchObject({ rate: 1200 });
        // The credit nobody priced last run is priced now, not held at the old table's answer
        expect(result.tokens.items.find((i) => i.itemHrid === GREEN)).toMatchObject({ rate: 50, value: 350 });
    });

    test('a pricing side change between runs builds that side', async () => {
        await sweep();
        mocks.settings.networth_pricingMode = 'bid';
        mocks.goldPerCreditModes = [];
        mocks.guildTokenModes = [];

        const result = await sweep();

        expect(mocks.goldPerCreditModes).toEqual(['bid']);
        expect(mocks.guildTokenModes.every((mode) => mode === 'bid')).toBe(true);
        expect(result.tokens.items.find((i) => i.itemHrid === BROWN)).toMatchObject({ rate: 400 });
    });

    test('a caller outside a run still builds its own table each time', () => {
        explainTokenValue(BROWN);
        explainTokenValue(BROWN);
        expect(mocks.goldPerCreditModes).toEqual(['ask', 'ask']);
        expect(mocks.guildTokenTables).toEqual([]);
    });
});

describe('untradable capes', () => {
    const CAPE = '/items/gatherer_cape';
    const REFINED = '/items/gatherer_cape_refined';
    const MIRROR = '/items/mirror_of_protection';
    const back = { equipmentDetail: { type: '/equipment_types/back' } };

    beforeEach(() => {
        mocks.itemDetails[CAPE] = { ...back };
        mocks.itemDetails[REFINED] = { ...back };
        mocks.itemPrices[MIRROR] = { ask: 1000, bid: 800 };
        mocks.settings.networth_pricingMode = 'ask';
    });

    test('a +0 cape with no listing, recipe or shop price is a flagged floor on the "nothing" setting, not a silent 0', async () => {
        const detail = await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 0, count: 3 });
        expect(detail).toEqual({ value: 0, partial: true });
    });

    test('on the Mirror of Protection setting the cape is worth the mirror at the net worth mode, per copy', async () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 0, count: 3 })).toEqual({
            value: 3000,
            partial: false,
        });
        mocks.settings.networth_pricingMode = 'bid';
        expect(await calculateItemValue({ itemHrid: CAPE, enhancementLevel: 0, count: 1 })).toBe(800);
    });

    test('a mirror that is itself unpriced leaves the cape a flagged floor, not free', async () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        delete mocks.itemPrices[MIRROR];
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 0 })).toEqual({
            value: 0,
            partial: true,
        });
    });

    test('a priced cape (an Iron Cow vendor value in the book) is never overridden by the setting', async () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        mocks.itemPrices[CAPE] = { ask: 100000, bid: 100000 };
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 0, count: 2 })).toEqual({
            value: 200000,
            partial: false,
        });
    });

    test('a tradable back piece, or an untradable item outside the back slot, is untouched', async () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        mocks.itemDetails['/items/cloak'] = { isTradable: true, equipmentDetail: { type: '/equipment_types/back' } };
        mocks.itemDetails['/items/key'] = { equipmentDetail: { type: '/equipment_types/neck' } };
        expect(await calculateItemValueDetailed({ itemHrid: '/items/cloak' })).toEqual({ value: 0, partial: false });
        expect(await calculateItemValueDetailed({ itemHrid: '/items/key' })).toEqual({ value: 0, partial: false });
    });

    test('a refined cape counts its base through the recipe: mirror adds it, nothing is complete, no mirror price is a floor', async () => {
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/tailoring/test_cape_refined': {
                    type: '/action_types/tailoring',
                    retainAllEnhancement: true,
                    outputItems: [{ itemHrid: REFINED, count: 1 }],
                    inputItems: [{ itemHrid: '/items/shard', count: 10 }],
                    upgradeItemHrid: CAPE,
                },
            },
        };
        mocks.itemPrices['/items/shard'] = { ask: 100, bid: 90 };
        mocks.artisan = 0;

        expect(await calculateItemValueDetailed({ itemHrid: REFINED, enhancementLevel: 0 })).toEqual({
            value: 1000,
            partial: false,
        });
        mocks.settings.untradableCapeBaseValue = 'mirror';
        expect(await calculateItemValueDetailed({ itemHrid: REFINED, enhancementLevel: 0 })).toEqual({
            value: 2000,
            partial: false,
        });
        // A mirror setting whose mirror has no price is a missing term, not stones alone
        const mirrorPrice = mocks.itemPrices[MIRROR];
        delete mocks.itemPrices[MIRROR];
        expect(await calculateItemValueDetailed({ itemHrid: REFINED, enhancementLevel: 0 })).toEqual({
            value: 1000,
            partial: true,
        });
        mocks.itemPrices[MIRROR] = mirrorPrice;
        // An unpriced stone is still a flagged floor, never a silent 0
        delete mocks.itemPrices['/items/shard'];
        expect(await calculateItemValueDetailed({ itemHrid: REFINED, enhancementLevel: 0 })).toEqual({
            value: 1000,
            partial: true,
        });
    });

    test('an enhanced cape whose only unpriced input is its assumed 0 base is its enhancement cost, flagged', async () => {
        mocks.enhancementPaths[`${CAPE}:5`] = 3000;
        mocks.partialPaths.add(`${CAPE}:5`);
        mocks.assumedBasePaths.add(`${CAPE}:5`);
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 5, count: 2 })).toEqual({
            value: 6000,
            partial: true,
        });
    });

    test('an enhanced cape with an unpriced material is still not a value, and falls back to the flagged base floor', async () => {
        mocks.enhancementPaths[`${CAPE}:5`] = 3000;
        mocks.partialPaths.add(`${CAPE}:5`);
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 5 })).toEqual({
            value: 0,
            partial: true,
        });
    });

    test('the worker is handed the main thread own fallback bill for a refined cape, base and refinement together', async () => {
        mocks.initData = {
            houseRoomDetailMap: {},
            actionDetailMap: {
                '/actions/tailoring/test_cape_refined': {
                    type: '/action_types/tailoring',
                    retainAllEnhancement: true,
                    outputItems: [{ itemHrid: REFINED, count: 1 }],
                    inputItems: [{ itemHrid: '/items/shard', count: 10 }],
                    upgradeItemHrid: CAPE,
                },
            },
        };
        mocks.itemPrices['/items/shard'] = { ask: 100, bid: 90 };
        mocks.artisan = 0;
        mocks.combinedData = {
            characterItems: [
                { itemHrid: REFINED, enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/inventory' },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };

        for (const [mode, expected] of [
            ['zero', { price: 1000, partial: false }],
            ['mirror', { price: 2000, partial: false }],
        ]) {
            mocks.settings.untradableCapeBaseValue = mode;
            workerBatch.mockReset();
            workerBatch.mockResolvedValue([0]);
            await calculateNetworth();

            const options = workerBatch.mock.calls[0][2];
            expect(options.capeFallbacks).toEqual({ [REFINED]: expected });
            // The same figure the main thread values a +0 of it at
            expect(await calculateItemValueDetailed({ itemHrid: REFINED, enhancementLevel: 0 })).toEqual({
                value: expected.price,
                partial: expected.partial,
            });
        }
    });

    test('a cape is costed on the character own bench, whatever the simulator holds; other items keep the simulator', async () => {
        mocks.enhancementPaths[`${CAPE}:5`] = 4000;
        mocks.enhancementPaths['/items/sword:5'] = 800;
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 3;

        await calculateItemValue({ itemHrid: CAPE, enhancementLevel: 5 });
        await calculateItemValue({ itemHrid: '/items/sword', enhancementLevel: 5 });

        const byItem = Object.fromEntries(mocks.pathParams.map(([hrid, , params]) => [hrid, params]));
        expect(byItem[CAPE]).toEqual({ bench: 'own', surface: 'valuation', hrid: CAPE });
        expect(byItem['/items/sword']).toEqual({ bench: 'simulator' });
    });

    test('a cape is never served from the simulator-keyed enhancement cache', async () => {
        mocks.enhancementPaths[`${CAPE}:5`] = 4000;
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 3;
        await calculateItemValue({ itemHrid: CAPE, enhancementLevel: 5 });
        await calculateItemValue({ itemHrid: CAPE, enhancementLevel: 5 });
        // The cache mock answers null, so both calls ask the path; the point is no write is relied on
        expect(mocks.pathParams.filter(([hrid]) => hrid === CAPE)).toHaveLength(2);
    });

    test('the worker batch carries the own bench for capes beside the simulator one', async () => {
        mocks.initData = { houseRoomDetailMap: {}, actionDetailMap: {} };
        mocks.combinedData = {
            characterItems: [
                { itemHrid: CAPE, enhancementLevel: 5, count: 1, itemLocationHrid: '/item_locations/inventory' },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
        workerBatch.mockReset();
        workerBatch.mockResolvedValue([0]);
        await calculateNetworth();

        const options = workerBatch.mock.calls[0][2];
        expect(options.enhancementParams).toEqual({ bench: 'simulator' });
        expect(options.capeParams).toEqual({ bench: 'own', surface: 'valuation', hrid: CAPE });
    });

    test('an enhanced cape on the mirror setting is the full path, unflagged', async () => {
        mocks.settings.untradableCapeBaseValue = 'mirror';
        mocks.enhancementPaths[`${CAPE}:5`] = 4000;
        expect(await calculateItemValueDetailed({ itemHrid: CAPE, enhancementLevel: 5 })).toEqual({
            value: 4000,
            partial: false,
        });
    });
});

describe('a total never reads as whole when it rests on a missing price', () => {
    const SWORD_HRID = '/items/sword';
    const INV = '/item_locations/inventory';
    const base = () => ({
        myMarketListings: [],
        characterHouseRoomMap: {},
        characterAbilities: [],
        abilityCombatTriggersMap: {},
        itemDetailMap: mocks.initData.itemDetailMap ?? {},
    });

    test('an enhanced item carried at its +0 price because its path is a partial bill is flagged', async () => {
        mocks.itemPrices[SWORD_HRID] = { ask: 1000, bid: 900 };
        mocks.enhancementPaths[`${SWORD_HRID}:3`] = 4200;
        mocks.partialPaths.add(`${SWORD_HRID}:3`);

        // The batch cache holds the +0 book only: no +3 quote exists
        const priceCache = new Map([[`${SWORD_HRID}:0`, { ask: 1000, bid: 900 }]]);

        expect(
            await calculateItemValueDetailed({ itemHrid: SWORD_HRID, enhancementLevel: 3, count: 3 }, priceCache)
        ).toEqual({
            value: 3000,
            partial: true,
        });
    });

    test('the same item above the high-enhancement threshold is flagged too', async () => {
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.settings.networth_highEnhancementMinLevel = 10;
        mocks.itemPrices[SWORD_HRID] = { ask: 1000, bid: 900 };
        mocks.enhancementPaths[`${SWORD_HRID}:12`] = 90000;
        mocks.partialPaths.add(`${SWORD_HRID}:12`);

        // The +0 book only: no +12 quote exists
        const priceCache = new Map([[`${SWORD_HRID}:0`, { ask: 1000, bid: 900 }]]);

        expect(
            await calculateItemValueDetailed({ itemHrid: SWORD_HRID, enhancementLevel: 12, count: 1 }, priceCache)
        ).toEqual({
            value: 1000,
            partial: true,
        });
    });

    test('a priced +N item is not flagged', async () => {
        mocks.itemPrices[SWORD_HRID] = { ask: 1000, bid: 900 };
        const priceCache = new Map([
            [`${SWORD_HRID}:0`, { ask: 1000, bid: 900 }],
            [`${SWORD_HRID}:3`, { ask: 5000, bid: 4000 }],
        ]);

        expect(await calculateItemValueDetailed({ itemHrid: SWORD_HRID, enhancementLevel: 3 }, priceCache)).toEqual({
            value: 5000,
            partial: false,
        });
    });

    test('a sell listing of an unpriced +N item with nothing priced is still named as a floor', async () => {
        mocks.enhancementPaths[`${SWORD_HRID}:3`] = 4200;
        mocks.partialPaths.add(`${SWORD_HRID}:3`);
        mocks.initData = { houseRoomDetailMap: {}, itemDetailMap: { [SWORD_HRID]: { name: 'Sword' } } };
        mocks.combinedData = {
            ...base(),
            characterItems: [],
            myMarketListings: [
                {
                    itemHrid: SWORD_HRID,
                    enhancementLevel: 3,
                    isSell: true,
                    status: '/market_listing_status/active',
                    orderQuantity: 4,
                    filledQuantity: 1,
                    unclaimedCoinCount: 0,
                    unclaimedItemCount: 0,
                },
            ],
        };

        const result = await calculateNetworth();

        expect(result.partial).toEqual({ count: 1, names: ['Sword'] });
    });

    test('an ability nothing prices makes the total a floor', async () => {
        mocks.unpricedAbilities.add('/abilities/heal');
        mocks.combinedData = {
            ...base(),
            characterItems: [],
            characterAbilities: [
                { abilityHrid: '/abilities/fireball', level: 3 },
                { abilityHrid: '/abilities/heal', level: 2 },
            ],
        };

        const result = await calculateNetworth();

        expect(result.fixedAssets.abilities.totalCost).toBe(3000);
        expect(result.partial).toEqual({ count: 1, names: ['Heal 2'] });
    });

    test('an excluded unpriced ability does not make the total a floor', async () => {
        mocks.unpricedAbilities.add('/abilities/heal');
        mocks.excluded.add('ability:/abilities/heal');
        mocks.combinedData = {
            ...base(),
            characterItems: [],
            characterAbilities: [{ abilityHrid: '/abilities/heal', level: 2 }],
        };

        const result = await calculateNetworth();

        expect(result.partial.count).toBe(0);
        // An excluded ability that costs nothing still leaves the list
        expect(result.fixedAssets.abilities.breakdown).toEqual([]);
    });

    test('excluding all abilities keeps unpriced ones from marking the total, even when the section is worth 0', async () => {
        mocks.unpricedAbilities.add('/abilities/heal');
        mocks.excluded.add('assetType:abilities');
        mocks.combinedData = {
            ...base(),
            characterItems: [],
            characterAbilities: [{ abilityHrid: '/abilities/heal', level: 2 }],
        };

        const result = await calculateNetworth();

        expect(result.partial.count).toBe(0);
        expect(result.fixedAssets.abilities.breakdown).toEqual([]);
    });

    test('excluding all listings keeps a floored listing worth 0 from marking the total', async () => {
        mocks.partialPaths.add(`${SWORD_HRID}:3`);
        mocks.excluded.add('assetType:listings');
        mocks.initData = { houseRoomDetailMap: {}, itemDetailMap: { [SWORD_HRID]: { name: 'Sword' } } };
        mocks.combinedData = {
            ...base(),
            characterItems: [],
            myMarketListings: [
                {
                    itemHrid: SWORD_HRID,
                    enhancementLevel: 3,
                    isSell: true,
                    status: '/market_listing_status/active',
                    orderQuantity: 4,
                    filledQuantity: 1,
                    unclaimedCoinCount: 0,
                    unclaimedItemCount: 0,
                },
            ],
        };

        const result = await calculateNetworth();

        expect(result.partial.count).toBe(0);
    });

    test('held task tokens the shop cannot price yet make the total a floor, and priced ones do not', async () => {
        mocks.settings.networth_includeTaskTokens = true;
        mocks.combinedData = {
            ...base(),
            characterItems: [{ itemHrid: '/items/task_token', itemLocationHrid: INV, count: 40, enhancementLevel: 0 }],
        };

        mocks.taskTokenValue = { tokenValue: null, error: 'Market data not loaded' };
        expect((await calculateNetworth()).partial.count).toBe(1);

        mocks.taskTokenValue = { tokenValue: 2500 };
        expect((await calculateNetworth()).partial.count).toBe(0);
    });
});

describe('the market tax the total would owe', () => {
    const SWORD = '/items/tax_sword';
    const TROPHY = '/items/tax_trophy';

    /** Coins, two tradable swords at 1,000, and an untradable trophy priced at 3,000 */
    async function sweep({ swordPrice = 1000, swordCount = 2 } = {}) {
        mocks.itemDetails[SWORD] = { name: 'Sword', isTradable: true, categoryHrid: '/item_categories/equipment' };
        mocks.itemDetails[TROPHY] = { name: 'Trophy', categoryHrid: '/item_categories/equipment' };
        mocks.itemPrices[SWORD] = { ask: swordPrice, bid: swordPrice };
        mocks.itemPrices[TROPHY] = { ask: 3000, bid: 3000 };
        mocks.batchPrices[`${SWORD}:0`] = { ask: swordPrice, bid: swordPrice };
        mocks.batchPrices[`${TROPHY}:0`] = { ask: 3000, bid: 3000 };
        const inventory = '/item_locations/inventory';
        mocks.combinedData = {
            characterItems: [
                { itemHrid: '/items/coin', enhancementLevel: 0, count: 5000, itemLocationHrid: inventory },
                { itemHrid: SWORD, enhancementLevel: 0, count: swordCount, itemLocationHrid: inventory },
                { itemHrid: TROPHY, enhancementLevel: 0, count: 1, itemLocationHrid: inventory },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: {
                '/items/coin': { name: 'Coin' },
                [SWORD]: mocks.itemDetails[SWORD],
                [TROPHY]: mocks.itemDetails[TROPHY],
            },
        };
        return calculateNetworth();
    }

    test('is 4% of the tradable items only: coins and an untradable item owe none', async () => {
        const result = await sweep();
        expect(result.totalNetworth).toBe(5000 + 2000 + 3000);
        expect(result.marketTax).toBe(80);
    });

    test('is taxed per unit: a stack of cheap items owes the per-unit floor, not 4% of the stack', async () => {
        // 10 swords at 6 coins: the game pays floor(6 * 0.96) = 5 each, so each owes 1 (not 0.24)
        const result = await sweep({ swordPrice: 6, swordCount: 10 });
        expect(result.marketTax).toBe(10);
    });

    test('an averaged (non-whole) unit value is taxed at the plain rate, not floored per unit', async () => {
        // 3 swords valued 10 in all: 3.33 each is no listing price, so 4% of 10 = 0.4, not 3 * (3.33 - 3)
        const result = await sweep({ swordPrice: 10 / 3, swordCount: 3 });
        expect(result.marketTax).toBeCloseTo(0.4, 6);
    });

    test('still counts an excluded tradable item, since the history total counts it', async () => {
        mocks.excluded.add(`item:${SWORD}`);
        const result = await sweep();
        expect(result.totalNetworth + result.excluded.total).toBe(10000);
        expect(result.marketTax).toBe(80);
    });
});

describe('the tax the held ability books would owe', () => {
    test('is reported whether or not they count as inventory', async () => {
        const BOOK = '/items/poke_book';
        mocks.itemDetails[BOOK] = {
            name: 'Poke',
            isTradable: true,
            categoryHrid: '/item_categories/ability_book',
            sellPrice: 100,
        };
        mocks.itemPrices[BOOK] = { ask: 100, bid: 100 };
        mocks.batchPrices[`${BOOK}:0`] = { ask: 100, bid: 100 };
        mocks.combinedData = {
            characterItems: [
                { itemHrid: BOOK, enhancementLevel: 0, count: 5, itemLocationHrid: '/item_locations/inventory' },
            ],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: { [BOOK]: mocks.itemDetails[BOOK] },
        };
        mocks.settings.networth_abilityBooksAsInventory = false;
        const off = await calculateNetworth();
        mocks.settings.networth_abilityBooksAsInventory = true;
        const on = await calculateNetworth();
        expect(off.valuationFacts.bookTax).toBeGreaterThan(0);
        expect(on.valuationFacts.bookTax).toBeCloseTo(off.valuationFacts.bookTax, 8);
        // The total's tax is what the switch moves
        expect(on.marketTax - off.marketTax).toBeCloseTo(off.valuationFacts.bookTax, 8);
    });
});

describe('a chest whose key nothing prices', () => {
    const CHEST = '/items/keyed_crate';
    const KEY = '/items/crate_key';

    test('keeps its figure and is named as reading high, until the key prices', async () => {
        mocks.itemDetails[CHEST] = { name: 'Keyed Crate', isOpenable: true };
        mocks.ev = { initialized: true, values: { [CHEST]: 4000 } };
        mocks.combinedData = {
            characterItems: [
                { itemHrid: CHEST, itemLocationHrid: '/item_locations/inventory', count: 2, enhancementLevel: 0 },
            ],
            itemDetailMap: mocks.itemDetails,
        };

        const unpriced = await calculateNetworth();
        expect(unpriced.currentAssets.inventory.breakdown[0]).toMatchObject({ value: 8000, keyUnpriced: true });
        expect(unpriced.keyUnpriced).toEqual({ count: 1, names: ['Keyed Crate'] });

        mocks.itemPrices[KEY] = { ask: 500, bid: 500 };
        const priced = await calculateNetworth();
        expect(priced.currentAssets.inventory.breakdown[0]).toMatchObject({ value: 7000, keyUnpriced: false });
        expect(priced.keyUnpriced.count).toBe(0);
    });
});

describe('a tradable chest valued on its contents owes no second market fee', () => {
    const CRATE = '/items/open_crate';
    const held = { itemHrid: CRATE, itemLocationHrid: '/item_locations/inventory', count: 3, enhancementLevel: 0 };

    beforeEach(() => {
        mocks.itemDetails[CRATE] = { name: 'Open Crate', isOpenable: true, isTradable: true };
        // The contents value is already net of the fee on each content
        mocks.ev = { initialized: true, values: { [CRATE]: 4000 } };
        mocks.combinedData = {
            characterItems: [held],
            myMarketListings: [],
            characterHouseRoomMap: {},
            characterAbilities: [],
            abilityCombatTriggersMap: {},
            itemDetailMap: mocks.itemDetails,
        };
    });

    test('held, listed for sale, handed back and unclaimed stacks are all left untaxed', async () => {
        const listing = { itemHrid: CRATE, enhancementLevel: 0, price: 9000, unclaimedCoinCount: 0 };
        mocks.combinedData.myMarketListings = [
            { ...listing, isSell: true, orderQuantity: 5, filledQuantity: 2, unclaimedItemCount: 0 },
            {
                ...listing,
                isSell: true,
                orderQuantity: 4,
                filledQuantity: 0,
                unclaimedItemCount: 4,
                status: '/market_listing_status/cancelled',
            },
            { ...listing, isSell: false, orderQuantity: 3, filledQuantity: 3, unclaimedItemCount: 3 },
        ];

        const result = await calculateNetworth();

        expect(result.currentAssets.inventory.breakdown[0].value).toBe(12000);
        expect(result.currentAssets.listings.breakdown.map((row) => row.value).sort((a, b) => a - b)).toEqual([
            12000, 12000, 16000,
        ]);
        expect(result.marketTax).toBe(0);
    });

    test('the same chest with a market price still owes the fee on it', async () => {
        mocks.itemPrices[CRATE] = { ask: 5000, bid: 5000 };
        mocks.combinedData.myMarketListings = [
            {
                itemHrid: CRATE,
                enhancementLevel: 0,
                price: 5000,
                isSell: true,
                orderQuantity: 2,
                filledQuantity: 0,
                unclaimedItemCount: 0,
                unclaimedCoinCount: 0,
            },
        ];

        const result = await calculateNetworth();

        expect(result.marketTax).toBeGreaterThan(0);
        expect(result.currentAssets.listings.breakdown[0].value).toBeLessThan(10000);
    });
});

describe('a run made before the game value map arrived says so', () => {
    beforeEach(() => {
        mocks.combinedData = { characterItems: [], itemDetailMap: {} };
        mocks.marketValues = null;
    });
    afterEach(() => vi.unstubAllGlobals());

    test('missing while the game offers a map and has sent none, not once it lands', async () => {
        vi.stubGlobal('localStorageUtil', { getMarketItemValues: () => mocks.marketValues });
        expect((await calculateNetworth()).marketValuesMissing).toBe(true);

        mocks.marketValues = { marketValuesVersion: 1, marketItemValues: { '/items/wood': { 0: 1000 } } };
        _resetMarketValues();
        expect((await calculateNetworth()).marketValuesMissing).toBe(false);
    });

    test('missing while the price ranges are off too, so the history takes no point of it', async () => {
        vi.stubGlobal('localStorageUtil', { getMarketItemValues: () => mocks.marketValues });
        adoptStoredRangeState(true, Date.now());
        expect((await calculateNetworth()).marketValuesMissing).toBe(true);
        _resetMarketValues();
    });

    test('a map in a shape this build cannot read is not waited for', async () => {
        vi.stubGlobal('localStorageUtil', { getMarketItemValues: () => mocks.marketValues });
        mocks.marketValues = { renamed: {} };
        expect((await calculateNetworth()).marketValuesMissing).toBe(false);
    });

    test('a game that offers no map is not waited for', async () => {
        expect((await calculateNetworth()).marketValuesMissing).toBe(false);
    });
});

describe('the price source a run used is part of what it was valued under', () => {
    afterEach(() => {
        Object.assign(mocks, { marketLoaded: true, liveSourced: false, liveAfterLoad: false });
    });

    test('read once the market is loaded, not from the page default before it', async () => {
        mocks.combinedData = { characterItems: [], itemDetailMap: {} };
        expect((await calculateNetworth()).valuation.pricing_useLivePrices).toBe(false);
        Object.assign(mocks, { marketLoaded: false, liveAfterLoad: true });
        expect((await calculateNetworth()).valuation.pricing_useLivePrices).toBe(true);
    });
});
