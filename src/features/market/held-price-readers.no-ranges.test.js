/** @vitest-environment happy-dom
 *
 * Who reads a price that is held at the usual one, because the only offer is far from it, while the game has its
 * price ranges off. With the real market API and band module: such a price is an estimate, never an order.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildOrderBooksNoRanges } from '../../__fixtures__/wire/market.js';

const SILLY = '/items/silly_ask';
const SLIVER = '/items/sliver_bid';
const FAIR = '/items/fair';
const BOOK = '/items/fireball';
const game = vi.hoisted(() => ({ handlers: new Map(), settings: {} }));

vi.mock('../../core/connection-state.js', () => ({
    default: { isConnected: () => true, on: () => {}, off: () => {} },
}));
vi.mock('./network-alert.js', () => ({ default: { hide: () => {}, show: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'market_priceChecks',
        isFeatureEnabled: () => false,
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_k, _s, fallback = null) => fallback,
        getJSON: async (_k, _s, fallback) => fallback,
        set: async () => {},
        setJSON: async () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const value = { 0: 1000, 5: 1000 };
    return {
        default: {
            on: (event, handler) => game.handlers.set(event, handler),
            off: () => {},
            getMarketItemValues: () => ({
                marketValuesVersion: 1,
                marketItemValues: {
                    '/items/silly_ask': value,
                    '/items/sliver_bid': value,
                    '/items/fair': value,
                    '/items/fireball': value,
                },
            }),
            getItemDetails: (hrid) => ({ name: hrid }),
            getInitClientData: () => ({
                itemDetailMap: {},
                actionDetailMap: {},
                levelExperienceTable: [0, 0, 500, 1000],
            }),
            getCurrentCharacterId: () => 'char',
            getCurrentCharacterGameMode: () => 'standard',
            getInventory: () => [],
            getMarketListings: () => [],
        },
    };
});

const bands = await import('../../utils/market-values.js');
globalThis.window.Toolasha = { Utils: { marketValues: bands } };
const { default: marketAPI } = await import('../../api/marketplace.js');
const marketData = await import('../../utils/market-data.js');
const { getKeyCostInfo, describeKeyCost } = await import('../../utils/key-cost.js');
const { explainAbilityLevelUpCost } = await import('../../utils/ability-cost-calculator.js');
const { valueOfLoot, calculateIncomeItems, calculateConsumableCosts } =
    await import('../combat-stats/combat-stats-calculator.js');
const { estimateRestockCost } = await import('../combat/labyrinth-supplies.js');
const { default: shopPrices } = await import('../combat/labyrinth-shop-prices.js');
const { PhiloCalculator } = await import('./philo-calculator.js');

beforeEach(() => {
    game.settings = { profitCalc_pricingMode: 'hybrid' };
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.marketData = {
        [SILLY]: { 0: { a: 1e9, b: 990, p: 0, v: 0 } },
        [SLIVER]: { 0: { a: 1050, b: 2, p: 1000, v: 50 } },
        [FAIR]: { 0: { a: 1050, b: 990, p: 1000, v: 50 } },
        [BOOK]: { 0: { a: 1e9, b: -1, p: 0, v: 0 } },
    };
    game.handlers.get('market_item_order_books_updated')(buildOrderBooksNoRanges());
});
afterEach(() => {
    marketAPI.marketData = null;
});

describe('a side held at the usual price', () => {
    test('is marked by getPrice, and only then', () => {
        expect(marketAPI.getPrice(SILLY)).toEqual({ ask: 1808, bid: 990, askEstimated: true });
        expect(marketAPI.getPrice(SLIVER)).toEqual({ ask: 1050, bid: 552, bidEstimated: true });
        expect(marketAPI.getPrice(FAIR)).toEqual({ ask: 1050, bid: 990 });
    });

    test('stays an estimate through every shared price reader', () => {
        const info = (hrid, mode) => marketData.getItemPriceInfo(hrid, { mode });
        expect(info(SILLY, 'ask')).toEqual({ price: 1808, source: 'value', estimated: true });
        expect(info(SILLY, 'bid')).toEqual({ price: 990, source: 'book', estimated: false });
        expect(info(SILLY, 'average').estimated).toBe(true);
        expect(marketData.getItemPrices(SLIVER)).toMatchObject({ askEstimated: false, bidEstimated: true });
    });

    test('is no order anyone can sell into', () => {
        game.settings.profitCalc_pricingMode = 'conservative';
        expect(marketData.getModeBookSellPrice(SLIVER)).toBeNull();
        expect(marketData.getModeBookSellPrice(SILLY)).toBe(990);
        game.settings.profitCalc_pricingMode = 'hybrid';
        expect(marketData.getModeBookSellPrice(SILLY)).toBeNull();
        expect(marketData.getModeBookSellPrice(SLIVER)).toBe(1050);
    });

    test('takes no patient tick', () => {
        game.settings.profitCalc_patientTickSell = true;
        const price = (hrid) => marketData.getItemPriceInfo(hrid, { context: 'profit', side: 'sell' }).price;
        expect(price(SILLY)).toBe(1808);
        expect(price(FAIR)).toBeLessThan(1050);
    });

    test('a key bought at it is an estimate; one with a real offer is not', () => {
        game.settings.profitCalc_keyPricingMode = 'ask';
        expect(describeKeyCost(SILLY, { mode: 'ask' })).toMatchObject({ unitCost: 1808, estimated: true });
        expect(describeKeyCost(SILLY, { mode: 'bid' })).toMatchObject({ unitCost: 990, estimated: false });
        expect(getKeyCostInfo(FAIR).estimated).toBe(false);
    });

    test('ability books priced by it say so', () => {
        const cost = (options) => explainAbilityLevelUpCost('/abilities/fireball', 0, 0, 2, options);
        expect(cost()).toMatchObject({ bookPrice: 1808, estimated: true });
        marketAPI.marketData[BOOK][0] = { a: 1050, b: 2, p: 0, v: 0 };
        expect(cost({ side: 'ask' }).estimated).toBeUndefined();
        expect(cost().estimated).toBe(true);
        // A held bid standing in for a missing ask is what the book is priced at
        marketAPI.marketData[BOOK][0] = { a: -1, b: 2, p: 0, v: 0 };
        expect(cost({ side: 'ask' })).toMatchObject({ bookPrice: 552, estimated: true });
    });

    test('combat loot and supplies leave it out, flagged as unpriced', () => {
        // The real bid counts, net of the sale tax
        const drop = { itemHrid: SILLY, count: 2 };
        expect(valueOfLoot(drop)).toMatchObject({ ask: 0, bid: 1900, value: 0 });
        expect(calculateIncomeItems({ drop })[0].unpriced).toEqual({ ask: true, bid: false, value: true });

        const eaten = { itemHrid: SILLY, consumed: 3, consumedPerDay: 3 };
        const [row] = calculateConsumableCosts([eaten], 3600).breakdown;
        expect(row).toMatchObject({ pricePerItem: null, totalCost: 0, priceBid: 990 });
    });

    test('a restock figure and the labyrinth shop mark it', () => {
        expect(estimateRestockCost(2, [SILLY], marketAPI)).toMatchObject({ total: 3616, estimated: true });
        expect(estimateRestockCost(2, [FAIR], marketAPI)).not.toHaveProperty('estimated');
        const tile = document.createElement('div');
        shopPrices.injectPrice(tile, marketAPI.getPrice(SILLY));
        expect(tile.textContent).toBe('~1.8K / 990');
        shopPrices.injectPrice(tile, marketAPI.getPrice(FAIR));
        expect(tile.textContent).not.toContain('~');
    });

    test('the philosopher table reads it as an empty side', () => {
        const table = new PhiloCalculator();
        expect(table.bookFor(SILLY)).toEqual({ ask: null, bid: 990 });
        expect(table.bookFor(SLIVER)).toEqual({ ask: 1050, bid: null });
        expect(table.bookFor(FAIR)).toEqual({ ask: 1050, bid: 990 });
        expect(table.bookFor('/items/none')).toBeNull();
    });
});
