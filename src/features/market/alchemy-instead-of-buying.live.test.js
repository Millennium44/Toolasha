/**
 * "Instead of buying" — the live wiring: which prices count as tradable, and
 * when the cached routes are dropped.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

/** `{hrid: {ask, bid, source?}}` — source defaults to the order book */
const world = vi.hoisted(() => ({
    prices: {},
    listeners: [],
    dataListeners: new Map(),
    /** The player's profit pricing settings */
    pricing: {},
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => 0, getSettingValue: (id, fallback) => world.pricing[id] ?? fallback },
}));
vi.mock('../../core/data-manager.js', () => {
    const itemDetailMap = {
        '/items/goblin_essence': { name: 'Goblin Essence' },
        '/items/gobo_boomstick': {
            name: 'Gobo Boomstick',
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/goblin_essence', count: 10 }] },
        },
    };
    return {
        default: {
            currentCharacterId: 1,
            getInitClientData: () => ({ itemDetailMap, openableLootDropMap: {} }),
            getItemDetails: (hrid) => itemDetailMap[hrid] ?? null,
            getActionDrinkSlots: () => [],
            getInventory: () => [],
            getEquipment: () => new Map(),
            on: (event, callback) => {
                const list = world.dataListeners.get(event) ?? [];
                list.push(callback);
                world.dataListeners.set(event, list);
            },
            off: (event, callback) => {
                const list = world.dataListeners.get(event) ?? [];
                world.dataListeners.set(
                    event,
                    list.filter((cb) => cb !== callback)
                );
            },
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        lastFetchTimestamp: 1,
        on: (callback) => world.listeners.push(callback),
        off: (callback) => {
            world.listeners = world.listeners.filter((cb) => cb !== callback);
        },
    },
}));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        // 100 actions/hr, 50% success, no coin, catalyst or tea
        calculateCandidateResults: (_type, itemHrid) => [
            {
                actionType: 'decompose',
                itemHrid,
                actionsPerHour: 100,
                successRate: 0.5,
                requirementCosts: [{ itemHrid, count: 1, price: 0 }],
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
                dropRevenues: [],
            },
        ],
    },
}));
vi.mock('./expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: (hrid, options) => {
        const entry = world.prices[hrid];
        // Profit context, no mode: the buy side is the ask and the sell side the bid
        // The player's mode picks the book side; a buy-side tick moves a bid quote up by one
        const sides = world.pricing.profitCalc_pricingMode === 'optimistic' ? ['bid', 'ask'] : ['ask', 'bid'];
        const bookSide = options?.mode ?? sides[options?.side === 'buy' ? 0 : 1];
        const base = entry?.[bookSide];
        const price =
            base != null && !options?.mode && options?.side === 'buy' && bookSide === 'bid'
                ? base + (world.pricing.profitCalc_patientTickBuy ? 1 : 0)
                : base;
        if (price == null) return { price: null, source: null, estimated: false };
        const source = entry.source ?? 'book';
        return { price, source, estimated: source === 'value' };
    },
    withProfitPricingMode: (_mode, fn) => fn(),
}));
vi.mock('../../utils/profit-helpers.js', () => ({
    calculatePriceAfterTax: (price) => price * 0.9,
    calculateActionsPerHour: () => 0,
    calculateTeaCostsPerHour: () => ({ totalCostPerHour: 0 }),
}));

import { liveAlternatives, clearInsteadCache, stopInsteadListeners } from './alchemy-instead-of-buying.js';

const ESSENCE = '/items/goblin_essence';
const BOOMSTICK = '/items/gobo_boomstick';

beforeEach(() => {
    clearInsteadCache();
    world.prices = { [ESSENCE]: { ask: 300, bid: 280 }, [BOOMSTICK]: { ask: 600, bid: 550 } };
    world.pricing = {};
});

describe('tradable prices only', () => {
    test('an order-book source makes a route', () => {
        // 600 / 5 essence = 120 each against an ask of 300
        const { alternatives } = liveAlternatives(ESSENCE, new Set());
        expect(alternatives.map((a) => a.sourceHrid)).toEqual([BOOMSTICK]);
        expect(alternatives[0].costPerUnit).toBeCloseTo(120);
    });

    test("a player's custom price on the source is no ask to buy at", () => {
        world.prices[BOOMSTICK] = { ask: 600, bid: 550, source: 'custom' };
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toEqual([]);
    });

    test("a player's custom price on the target is nothing to compare against", () => {
        world.prices[ESSENCE] = { ask: 300, bid: 280, source: 'custom' };
        const found = liveAlternatives(ESSENCE, new Set());
        expect(found.targetAsk).toBeNull();
        expect(found.alternatives).toEqual([]);
    });
});

describe('the cache follows the market', () => {
    test('a price update from the market drops the cached routes', () => {
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toHaveLength(1);
        // A fresher order book: the boomstick now costs more than its essence is worth
        world.prices[BOOMSTICK] = { ask: 2000, bid: 1900 };
        for (const listener of world.listeners) listener();
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toEqual([]);
    });

    test('a pushed value-map refresh drops the cached routes too', () => {
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toHaveLength(1);
        // The hourly band push moves the clamped ask without any market notification
        world.prices[BOOMSTICK] = { ask: 2000, bid: 1900 };
        for (const listener of world.dataListeners.get('market_item_values_updated') ?? []) listener({});
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toEqual([]);
    });

    test('routes cached before a teardown are not served after it', () => {
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toHaveLength(1);
        stopInsteadListeners();
        // Moved while nothing was listening: no notification will ever say so
        world.prices[BOOMSTICK] = { ask: 2000, bid: 1900 };
        expect(liveAlternatives(ESSENCE, new Set()).alternatives).toEqual([]);
        stopInsteadListeners();
    });

    test('teardown unsubscribes, and the next lookup subscribes again', () => {
        // The price-map module's own listener, there from its import on
        const others = (world.dataListeners.get('market_item_values_updated') ?? []).length;
        liveAlternatives(ESSENCE, new Set());
        expect(world.dataListeners.get('market_item_values_updated')).toHaveLength(others + 1);
        stopInsteadListeners();
        expect(world.listeners).toHaveLength(0);
        expect(world.dataListeners.get('market_item_values_updated') ?? []).toHaveLength(others);
        liveAlternatives(ESSENCE, new Set());
        expect(world.listeners).toHaveLength(1);
        expect(world.dataListeners.get('market_item_values_updated')).toHaveLength(others + 1);
        stopInsteadListeners();
    });
});

describe("the player's pricing mode", () => {
    test('the default mode prices the target and source at the ask', () => {
        const found = liveAlternatives(ESSENCE, new Set());
        expect(found.targetAsk).toBe(300);
        expect(found.alternatives[0].costPerUnit).toBeCloseTo(120);
    });

    test('a patient +1 buy prices the target and source at the bid plus one tick', () => {
        world.pricing = { profitCalc_pricingMode: 'optimistic', profitCalc_patientTickBuy: true };
        const found = liveAlternatives(ESSENCE, new Set());
        expect(found.targetAsk).toBe(281);
        // 551 for the source over five essence
        expect(found.alternatives[0].costPerUnit).toBeCloseTo(551 / 5);
    });

    test('changing the pricing mode misses the cache, with the market itself unmoved', () => {
        expect(liveAlternatives(ESSENCE, new Set()).targetAsk).toBe(300);
        world.pricing = { profitCalc_pricingMode: 'optimistic', profitCalc_patientTickBuy: true };
        expect(liveAlternatives(ESSENCE, new Set()).targetAsk).toBe(281);
        world.pricing = {};
        expect(liveAlternatives(ESSENCE, new Set()).targetAsk).toBe(300);
    });
});
