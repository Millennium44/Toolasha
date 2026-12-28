/**
 * "Instead of buying" and what the market can supply: the hourly figures are cut to what the source
 * trades (plus what is held), and a source that hardly trades ranks below the ones that can be had.
 * The route here uses 890 source copies an hour, the case reported for Watchful Relic.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const HOUR = 60 * 60 * 1000;
const world = vi.hoisted(() => ({
    prices: {},
    pricing: {},
    /** Cached measured volume per source, units a day */
    measured: {},
    capOn: true,
    held: {},
    market: { marketData: null, lastFetchTimestamp: 0 },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => 0, getSettingValue: (id, fallback) => world.pricing[id] ?? fallback },
}));
vi.mock('../../core/data-manager.js', () => {
    const source = (name) => ({
        name,
        alchemyDetail: { decomposeItems: [{ itemHrid: '/items/goblin_essence', count: 10 }] },
    });
    const itemDetailMap = {
        '/items/goblin_essence': { name: 'Goblin Essence' },
        '/items/relic': source('Watchful Relic'),
        '/items/gloves': source('Enchanted Gloves'),
        '/items/goggles': source('Goggles'),
    };
    return {
        default: {
            currentCharacterId: 1,
            getInitClientData: () => ({ itemDetailMap, openableLootDropMap: {} }),
            getItemDetails: (hrid) => itemDetailMap[hrid] ?? null,
            getActionDrinkSlots: () => [],
            getEquipment: () => new Map(),
            on: () => {},
            off: () => {},
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: {
        get lastFetchTimestamp() {
            return world.market.lastFetchTimestamp;
        },
        get marketData() {
            return world.market.marketData;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/liquidity-cap.js', () => ({
    cachedItemVolume: (hrid) =>
        world.measured[hrid] === undefined ? null : { unitsPerDay: world.measured[hrid], known: true },
    liquidityCapEnabled: () => world.capOn,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    // Unclaimed copies by level: only +0 is a source
    effectiveInventory: (hrid, level = 0) => world.held[`${hrid}+${level}`] ?? 0,
}));
vi.mock('./alchemy-profit-calculator.js', () => ({
    default: {
        // 890 actions/hr, 50% success, no coin, catalyst or tea
        calculateCandidateResults: (_type, itemHrid) => [
            {
                actionType: 'decompose',
                itemHrid,
                actionsPerHour: 890,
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

import { liveAlternatives, settleAlternatives, clearInsteadCache, sourceSupply } from './alchemy-instead-of-buying.js';

const ESSENCE = '/items/goblin_essence';
const RELIC = '/items/relic';
const GLOVES = '/items/gloves';
const GOGGLES = '/items/goggles';

/** A market file as the game writes it: an untraded level has no `v` or `p` at all */
const file = (volumes = {}) => {
    const data = { '/items/cheese': { 0: { a: 10, b: 9, p: 10, v: 500 } } };
    for (const hrid of [RELIC, GLOVES, GOGGLES]) {
        data[hrid] = { 0: { a: 600, b: 550 }, 10: { a: 9000, b: 8000, p: 8500, v: 100000 } };
        if (volumes[hrid] !== undefined) data[hrid][0] = { a: 600, b: 550, p: 580, v: volumes[hrid] };
    }
    return data;
};

const hover = () => liveAlternatives(ESSENCE, new Set());
const sourcesShown = () => hover().alternatives.map((alt) => alt.sourceHrid);
const supplyOfRelic = () => hover().alternatives.find((alt) => alt.sourceHrid === RELIC).supply;

beforeEach(() => {
    clearInsteadCache();
    // The relic saves the most per unit, the gloves less
    world.prices = {
        [ESSENCE]: { ask: 300, bid: 280 },
        [RELIC]: { ask: 100, bid: 90 },
        [GLOVES]: { ask: 600, bid: 550 },
    };
    world.pricing = {};
    world.measured = {};
    world.held = {};
    world.capOn = true;
    world.market = { marketData: null, lastFetchTimestamp: Date.now() };
});

describe('a measured daily volume', () => {
    test('a rarely sold source with the higher saving ranks below a supplied one', () => {
        // About 12 a day (56 in 110 hours) against 890 an hour
        world.measured = { [RELIC]: 12, [GLOVES]: 1_000_000 };
        const found = hover();
        expect(found.alternatives.map((alt) => alt.sourceHrid)).toEqual([GLOVES, RELIC]);
        expect(found.alternatives[0].supply).toBeUndefined();
        expect(found.alternatives[1].supply).toMatchObject({ rare: true, label: 'rarely sold' });
        expect(found.alternatives[1].saving).toBeGreaterThan(found.alternatives[0].saving);
    });

    test('a half-supplied source has its pace cut and keeps its rank', () => {
        // A quarter of 42,720 a day is 445 an hour, half of the 890 needed
        world.measured = { [RELIC]: 42_720, [GLOVES]: 1_000_000 };
        expect(sourcesShown()).toEqual([RELIC, GLOVES]);
        const supply = supplyOfRelic();
        expect(supply.rare).toBe(false);
        expect(supply.label).toBe('buy-capped');
        expect(supply.pace).toBeCloseTo(0.5);
    });

    test('it beats one empty hour in the market file', () => {
        world.market.marketData = file();
        world.measured = { [RELIC]: 1_000_000, [GLOVES]: 1_000_000 };
        expect(supplyOfRelic()).toBeUndefined();
    });

    test('one that arrives after the first hover changes the next one', () => {
        expect(sourcesShown()).toEqual([RELIC, GLOVES]);
        expect(supplyOfRelic()).toBeUndefined();
        world.measured = { [RELIC]: 12 };
        expect(sourcesShown()).toEqual([GLOVES, RELIC]);
    });

    test('the background answer carries it too', async () => {
        world.measured = { [RELIC]: 12 };
        hover();
        const found = await settleAlternatives(ESSENCE, new Set());
        expect(found.alternatives.map((alt) => alt.sourceHrid)).toEqual([GLOVES, RELIC]);
    });

    test('a rare source never pushes a supplied third route off the list', () => {
        world.prices[GOGGLES] = { ask: 700, bid: 650 };
        world.measured = { [RELIC]: 12, [GLOVES]: 12 };
        expect(sourcesShown()).toEqual([GOGGLES, RELIC]);
    });
});

describe('the last hour of the market file', () => {
    test('none sold: the level has no `v`, and +10 trades supply nothing', () => {
        world.market.marketData = file({ [GLOVES]: 100_000 });
        expect(sourcesShown()).toEqual([GLOVES, RELIC]);
        expect(supplyOfRelic()).toMatchObject({ rare: true, label: 'none sold last hour' });
    });

    test('a few sold says so', () => {
        world.market.marketData = file({ [RELIC]: 2, [GLOVES]: 100_000 });
        expect(supplyOfRelic()).toMatchObject({ rare: true, label: 'few sold last hour' });
    });

    test.each([
        ['no file', () => {}],
        ['a stale file', () => (world.market = { marketData: file(), lastFetchTimestamp: Date.now() - 7 * HOUR })],
        ['a file with no volumes at all', () => (world.market.marketData = { [RELIC]: { 0: { a: 100, b: 90 } } })],
    ])('%s is unknown: the line is as before', (_name, arrange) => {
        arrange();
        expect(sourcesShown()).toEqual([RELIC, GLOVES]);
        expect(supplyOfRelic()).toBeUndefined();
        expect(hover()).toBe(hover());
    });
});

describe('held copies', () => {
    beforeEach(() => {
        world.measured = { [RELIC]: 12, [GLOVES]: 1_000_000 };
    });

    test('a day of running held lifts the limit', () => {
        world.held = { [`${RELIC}+0`]: 890 * 24 };
        expect(sourcesShown()).toEqual([RELIC, GLOVES]);
        expect(supplyOfRelic()).toBeUndefined();
    });

    test('a smaller stock is a capped rate, not a rare item', () => {
        world.held = { [`${RELIC}+0`]: 2400 };
        const supply = supplyOfRelic();
        expect(supply.rare).toBe(false);
        // 0.125 an hour from the market and 100 from the stock
        expect(supply.pace).toBeCloseTo(100.125 / 890);
        // The Lookup passes the copies it counted: the same answer, not those copies twice
        expect(sourceSupply(RELIC, 890, 2400)).toEqual(supply);
    });

    test('enhanced copies are no source', () => {
        world.held = { [`${RELIC}+10`]: 1_000_000 };
        expect(supplyOfRelic().rare).toBe(true);
    });
});

test('the display cap turned off (and an Iron Cow) leaves the line as before', () => {
    world.capOn = false;
    world.measured = { [RELIC]: 12 };
    expect(sourcesShown()).toEqual([RELIC, GLOVES]);
    expect(supplyOfRelic()).toBeUndefined();
});

test('nothing beating the buy price stays an empty list', () => {
    world.prices[RELIC] = { ask: 90_000, bid: 80_000 };
    world.prices[GLOVES] = { ask: 90_000, bid: 80_000 };
    world.measured = { [RELIC]: 12 };
    const found = hover();
    expect(found.alternatives).toEqual([]);
    expect(found.noCheaperRoute).toBe(true);
});
