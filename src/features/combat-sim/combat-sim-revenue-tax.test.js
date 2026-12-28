/**
 * calculateSimRevenue nets the marketplace sale tax off drop value.
 *
 * The sim values a drop at what it sells for, and selling on the market is
 * taxed — so a drop is worth its price *after* tax, not gross. This was missed
 * (the sim valued drops gross), so the 8/13 tax rise never moved sim profit.
 * Coin is not sold and stays whole; cowbell bags carry their own higher rate.
 *
 * The suite's global setup mocks the marketplace-patch gate on, so MARKET_TAX
 * reads 5% here.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

import { MARKET_TAX, COWBELL_BAG_TAX } from '../../utils/profit-constants.js';

const mocks = vi.hoisted(() => ({
    prices: {},
    pricingMode: 'hybrid',
    patientTick: false,
    liveContainerValue: null,
    evRateCalls: [],
    // The game's value map, which `reconcileBook` fills a missing book side from (source 'value', estimated)
    values: {},
    // Dungeon keys whose cost is read as an estimate (crafting materials priced from the value map)
    estimatedKeys: new Set(),
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getItemDetails: (hrid) => ({ name: hrid.split('/').pop() }) },
}));
vi.mock('../../core/storage.js', () => ({ default: {} }));
vi.mock('../../core/config.js', () => ({
    // Default pricing mode → getSellPrice reads the ask
    default: { getSetting: () => null, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => ({}),
    expectedValueCalculator: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: (hrid) => mocks.prices[hrid] || null },
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        getCachedValue: () => mocks.liveContainerValue ?? null,
        calculateSingleContainer: () => null,
        // What the adapter reads: the live character's cached figure, or the contents netted at a given rate
        resolveContainerValue: (hrid, ctx) => {
            if (Number.isFinite(ctx?.saleTaxRate)) {
                mocks.evRateCalls.push([hrid, ctx.saleTaxRate]);
                return { value: 1000 * (1 - ctx.saleTaxRate), missingCount: 0, estimatedCount: 0 };
            }
            return mocks.liveContainerValue
                ? { value: mocks.liveContainerValue, missingCount: 0, estimatedCount: 0 }
                : null;
        },
        calculateContainerValueAtTaxRate: (hrid, rate) => {
            mocks.evRateCalls.push([hrid, rate]);
            return 1000 * (1 - rate);
        },
    },
}));
vi.mock('../../utils/dungeon-level-gap.js', () => ({ partyLevelGaps: () => ({}) }));
// profit-helpers pulls these in at load; stub the ones that touch the live
// market on import. calculatePriceAfterTax itself lives in profit-helpers and
// stays real, so the tax math under test is the real thing.
//
// `getItemPrice` is a small stand-in for the real pricing-mode/patient-tick
// resolution: it reads off `mocks.prices` (the same book `marketAPI.getPrice`
// answers with) rather than always answering 0, since `getSellPrice`/
// `getBuyPrice` now route through it instead of mapping ask/bid themselves.
vi.mock('../../utils/market-data.js', () => {
    const unpriced = { price: null, source: null, estimated: false };
    const bookInfo = (hrid, options = {}) => {
        // A player's custom price of 0 is a real price, unlike a missing one
        if (mocks.zeroPriced?.has(hrid)) return { price: 0, source: 'custom', estimated: false };
        const price = mocks.prices[hrid];
        const value = mocks.values[hrid];
        if (!price && value == null) return unpriced;
        const side = options.side === 'buy' ? 'buy' : 'sell';
        let book;
        switch (mocks.pricingMode) {
            case 'conservative':
                book = side === 'buy' ? 'ask' : 'bid';
                break;
            case 'optimistic':
                book = side === 'buy' ? 'bid' : 'ask';
                break;
            case 'patientBuy':
                book = 'bid';
                break;
            default:
                book = 'ask';
        }
        const raw = price?.[book];
        // A side the book does not have is filled from the value map, as `reconcileBook` does
        if (!(raw > 0)) return value != null ? { price: value, source: 'value', estimated: true } : unpriced;
        // A buy priced at the bid moves up a tick, a sell priced at the ask
        // moves down one — the same patient leg `patientTickPrice` improves.
        const patientLeg = (side === 'buy' && book === 'bid') || (side === 'sell' && book === 'ask');
        if (mocks.patientTick && patientLeg) {
            return { price: side === 'buy' ? raw + 1 : raw - 1, source: 'book', estimated: false };
        }
        return { price: raw, source: 'book', estimated: false };
    };
    // An item in `mocks.estimated` is priced from the game's market value (an empty book)
    const priceInfo = (hrid, options) => {
        const info = bookInfo(hrid, options);
        return mocks.estimated?.has(hrid) && info.price != null ? { ...info, source: 'value', estimated: true } : info;
    };
    return {
        onProfitPriceInputsChange: () => {},
        getItemPriceInfo: priceInfo,
        getItemPrice: (hrid, options) => priceInfo(hrid, options).price,
        getItemPrices: () => ({}),
    };
});
// The real key costing, except that a key in `mocks.estimatedKeys` reads as costed from estimated materials
vi.mock('../../utils/key-cost.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        getKeyCostInfo: (hrid) => {
            const info = real.getKeyCostInfo(hrid);
            return mocks.estimatedKeys.has(hrid) && info.unitCost != null ? { ...info, estimated: true } : info;
        },
    };
});
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('../../utils/enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));

const { calculateSimRevenue, seedSimPriceCache } = await import('./combat-sim-adapter.js');
const { computeMetrics } = await import('./upgrade-advisor.js');

/**
 * A dungeon run whose completion always drops one chimerical chest, which costs
 * one entry key and one chest key.
 */
function simClearingDungeon(completions, chestPrice, keyPrice) {
    mocks.prices['/items/chimerical_chest'] = { ask: chestPrice, bid: chestPrice };
    mocks.prices['/items/chimerical_entry_key'] = { ask: keyPrice, bid: keyPrice };
    mocks.prices['/items/chimerical_chest_key'] = { ask: keyPrice, bid: keyPrice };
    const simResult = {
        deaths: {},
        dropRateMultiplier: { player1: 1 },
        rareFindMultiplier: { player1: 1 },
        combatDropQuantity: { player1: 0 },
        debuffOnLevelGap: { player1: 0 },
        numberOfPlayers: 1,
        difficultyTier: 0,
        isDungeon: true,
        dungeonsCompleted: completions,
        zoneName: '/actions/combat/chimerical_den',
        consumablesUsed: { player1: {} },
    };
    const gameData = {
        combatMonsterDetailMap: {},
        actionDetailMap: {
            '/actions/combat/chimerical_den': {
                combatZoneInfo: {
                    dungeonInfo: {
                        rewardDropTable: [
                            { itemHrid: '/items/chimerical_chest', dropRate: 0.2, minCount: 1, maxCount: 1 },
                        ],
                    },
                },
            },
        },
    };
    return { simResult, gameData };
}

/**
 * A sim where killing one monster always drops exactly one of `itemHrid`, so the
 * expected drop count is the kill count and the revenue math is easy to pin.
 */
function simDropping(itemHrid, kills, price) {
    mocks.prices[itemHrid] = { ask: price, bid: price };
    const simResult = {
        deaths: { '/monsters/rat': kills, player1: 0 },
        dropRateMultiplier: { player1: 1 },
        rareFindMultiplier: { player1: 1 },
        combatDropQuantity: { player1: 0 },
        debuffOnLevelGap: { player1: 0 },
        numberOfPlayers: 1,
        difficultyTier: 0,
        isDungeon: false,
        consumablesUsed: { player1: {} },
    };
    const gameData = {
        combatMonsterDetailMap: {
            '/monsters/rat': {
                dropTable: [{ itemHrid, dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 }],
            },
        },
    };
    return { simResult, gameData };
}

// kills === hours, so (total / hours) is 1 and revenuePerHour is the unit value
const KILLS = 10;
const HOURS = 10;

beforeEach(() => {
    mocks.prices = {};
    mocks.pricingMode = 'hybrid';
    mocks.patientTick = false;
    mocks.liveContainerValue = null;
    mocks.evRateCalls = [];
    mocks.values = {};
});

describe('calculateSimRevenue drop tax', () => {
    test('an ordinary drop is worth its price net of the market tax', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        const { revenuePerHour } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(revenuePerHour).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
        // And it is genuinely lower than the gross the sim used to report
        expect(revenuePerHour).toBeLessThan(1000);
    });

    test('a cowbell bag is taxed at its own higher rate, not the flat market rate', () => {
        const { simResult, gameData } = simDropping('/items/bag_of_10_cowbells', KILLS, 1000);
        const { revenuePerHour } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(revenuePerHour).toBeCloseTo(1000 * (1 - COWBELL_BAG_TAX), 9);
        expect(COWBELL_BAG_TAX).toBeGreaterThan(MARKET_TAX);
    });

    test('coin is not sold, so it is not taxed', () => {
        const { simResult, gameData } = simDropping('/items/coin', KILLS, 1);
        const { revenuePerHour } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        // One coin per kill, valued at 1 apiece, untouched by tax
        expect(revenuePerHour).toBeCloseTo(1, 9);
    });
});

describe('calculateSimRevenue for a player other than the live character', () => {
    test('an Iron Cow (sale tax 0) is credited the whole price, cowbell bags included', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        expect(calculateSimRevenue(simResult, gameData, 'player1', HOURS, { saleTaxRate: 0 }).revenuePerHour).toBe(
            1000
        );
        const bag = simDropping('/items/bag_of_10_cowbells', KILLS, 1000);
        expect(
            calculateSimRevenue(bag.simResult, bag.gameData, 'player1', HOURS, { saleTaxRate: 0 }).revenuePerHour
        ).toBe(1000);
    });

    test('a market player is taxed at the rate given, and a shared price cache keeps the two apart', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        const priceCache = new Map();
        const taxed = calculateSimRevenue(simResult, gameData, 'player1', HOURS, {
            saleTaxRate: MARKET_TAX,
            priceCache,
        });
        const cow = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { saleTaxRate: 0, priceCache });
        expect(taxed.revenuePerHour).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
        expect(cow.revenuePerHour).toBe(1000);
    });

    test('no rate given: the live character’s, as before', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        expect(
            calculateSimRevenue(simResult, gameData, 'player1', HOURS, { saleTaxRate: null }).revenuePerHour
        ).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
    });
});

describe('calculateSimRevenue unpriced containers for another player', () => {
    // An openable with no sell price falls through to its expected value
    const unpriced = () => {
        const sim = simDropping('/items/mystery_crate', KILLS, 0);
        delete mocks.prices['/items/mystery_crate'];
        return sim;
    };

    test('values the contents at the given rate, not the live character’s cached figure', () => {
        mocks.liveContainerValue = 960; // netted at the live character’s tax
        const { simResult, gameData } = unpriced();
        const cow = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { saleTaxRate: 0 });
        const std = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { saleTaxRate: MARKET_TAX });
        expect(cow.revenuePerHour).toBe(1000);
        expect(std.revenuePerHour).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
        expect(mocks.evRateCalls.map((c) => c[1])).toEqual([0, MARKET_TAX]);
    });

    test('no rate given: the live character’s cached figure, unchanged', () => {
        mocks.liveContainerValue = 960;
        const { simResult, gameData } = unpriced();
        expect(calculateSimRevenue(simResult, gameData, 'player1', HOURS).revenuePerHour).toBeCloseTo(960, 9);
        expect(mocks.evRateCalls).toEqual([]);
    });
});

describe('computeMetrics follows the analysed player’s tax', () => {
    test('an unpriced container is valued at the rate given; none given, the live character’s', () => {
        mocks.liveContainerValue = 960;
        const { simResult, gameData } = simDropping('/items/mystery_box', KILLS, 0);
        delete mocks.prices['/items/mystery_box'];
        simResult.simulatedTime = HOURS * 3600 * 1e9;
        const profit = (options) => computeMetrics(simResult, gameData, 'player1', HOURS, options).profitPerHour;

        expect(profit({ saleTaxRate: 0 })).toBe(1000);
        expect(profit({ saleTaxRate: MARKET_TAX })).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
        expect(profit({})).toBeCloseTo(960, 9);
    });

    test('a priced drop is untaxed for an Iron Cow and taxed for a market player', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        simResult.simulatedTime = HOURS * 3600 * 1e9;
        expect(computeMetrics(simResult, gameData, 'player1', HOURS, { saleTaxRate: 0 }).profitPerHour).toBe(1000);
        expect(
            computeMetrics(simResult, gameData, 'player1', HOURS, { saleTaxRate: MARKET_TAX }).profitPerHour
        ).toBeCloseTo(1000 * (1 - MARKET_TAX), 9);
    });
});

describe('calculateSimRevenue unpriced items', () => {
    test('a drop and a consumable with no price are named, not silently free', () => {
        const { simResult, gameData } = simDropping('/items/unlisted_drop', KILLS, 0);
        delete mocks.prices['/items/unlisted_drop'];
        simResult.consumablesUsed = { player1: { '/items/unlisted_tea': 5 } };

        const { unpricedDrops, unpricedConsumables, costPerHour } = calculateSimRevenue(
            simResult,
            gameData,
            'player1',
            HOURS
        );

        expect(unpricedDrops).toEqual(['/items/unlisted_drop']);
        expect(unpricedConsumables).toEqual(['/items/unlisted_tea']);
        expect(costPerHour).toBe(0);
    });

    test('an unpriced consumable carries how much of it the run spends per hour', () => {
        const { simResult, gameData } = simDropping('/items/unlisted_drop', KILLS, 0);
        simResult.consumablesUsed = { player1: { '/items/unlisted_tea': 5 } };

        const { unpricedRates } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(unpricedRates).toEqual({ '/items/unlisted_tea': 5 / HOURS });
    });

    test('a custom price of 0 is a price, not a missing one', () => {
        const { simResult, gameData } = simDropping('/items/free_drop', KILLS, 0);
        delete mocks.prices['/items/free_drop'];
        simResult.consumablesUsed = { player1: { '/items/free_tea': 5 } };
        mocks.zeroPriced = new Set(['/items/free_drop', '/items/free_tea']);
        try {
            const { unpricedDrops, unpricedConsumables } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
            expect(unpricedDrops).toEqual([]);
            expect(unpricedConsumables).toEqual([]);
        } finally {
            mocks.zeroPriced = null;
        }
    });

    test('priced items are not listed', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        const { unpricedDrops, unpricedConsumables } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(unpricedDrops).toEqual([]);
        expect(unpricedConsumables).toEqual([]);
    });
});

describe('calculateSimRevenue estimated running costs (#1293)', () => {
    test('a consumable priced from the official market value is counted and named as an estimate', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        for (const hrid of ['/items/wisdom_coffee', '/items/combat_coffee', '/items/swiftness_coffee']) {
            mocks.prices[hrid] = { ask: 500, bid: 400 };
        }
        // Two coffees with empty books, one of them never drunk; one with a book
        simResult.consumablesUsed = {
            player1: { '/items/wisdom_coffee': 6, '/items/combat_coffee': 0, '/items/swiftness_coffee': 6 },
        };
        mocks.estimated = new Set(['/items/wisdom_coffee', '/items/combat_coffee']);
        const cache = new Map();
        try {
            const first = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache: cache });
            // Counted in the cost like any price, and named, with how much a run drinks per hour
            expect(first.costPerHour).toBeGreaterThan(0);
            expect(first.unpricedConsumables).toEqual([]);
            expect(first.estimatedConsumables).toEqual(['/items/wisdom_coffee']);
            expect(first.estimatedRates).toEqual({ '/items/wisdom_coffee': 6 / HOURS });
            const coffee = first.consumableEntries.find(({ countPerHour }) => countPerHour > 0);
            expect(first.estimatedCosts).toEqual({ '/items/wisdom_coffee': coffee.totalCost });
            // The flag is held with the cached price: a book appearing mid-analysis does not unmark a later result
            mocks.estimated = new Set();
            const later = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache: cache });
            expect(later.estimatedConsumables).toEqual(['/items/wisdom_coffee']);
        } finally {
            mocks.estimated = null;
        }
    });
});

/**
 * #1302: on the test server one 607.5M Blueberry bid with no ask set the game's value map at 672.5M, and that
 * estimate (source 'value') was summed as a sale price: a skunk zone read about 200B/h and every drop-rate upgrade
 * tens of billions. An estimate where the book has no order is not a price the drop sells at: it is left unpriced
 * and named, as the loot log and the Item Finder already treat it.
 */
describe('a drop priced only by the value map (#1302)', () => {
    // Read off the test server for character 30404, optimistic pricing (sell at the ask)
    const BLUEBERRY = '/items/blueberry';
    const blueberryRun = () => {
        const { simResult, gameData } = simDropping(BLUEBERRY, KILLS, 0);
        mocks.prices[BLUEBERRY] = { ask: null, bid: 607_500_000 };
        mocks.values[BLUEBERRY] = 672_500_000;
        // The skunk's real row: rate 0.2, count 1-5
        gameData.combatMonsterDetailMap['/monsters/rat'].dropTable = [
            { itemHrid: BLUEBERRY, dropRate: 0.2, minCount: 1, maxCount: 5, minDifficultyTier: 0 },
        ];
        return { simResult, gameData };
    };

    test('is left unpriced and named, never summed as revenue', () => {
        mocks.pricingMode = 'optimistic';
        const { simResult, gameData } = blueberryRun();

        const revenue = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(revenue.revenuePerHour).toBe(0);
        expect(revenue.unpricedDrops).toEqual([BLUEBERRY]);
        expect(revenue.dropEntries).toEqual([]);
    });

    test('the advisor metrics carry it as unpriced, so its profit reads as a floor', () => {
        mocks.pricingMode = 'optimistic';
        const { simResult, gameData } = blueberryRun();

        const metrics = computeMetrics(simResult, gameData, 'player1', HOURS);

        expect(metrics.profitPerHour).toBe(0);
        expect(metrics.unpriced).toEqual([BLUEBERRY]);
    });

    test('a real book order on the side the mode reads still prices it', () => {
        mocks.pricingMode = 'conservative';
        const { simResult, gameData } = blueberryRun();

        const revenue = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        // 0.2 × avg 3 per kill, one kill per hour, at the bid net of the market tax
        expect(revenue.revenuePerHour).toBeCloseTo(0.6 * 607_500_000 * (1 - MARKET_TAX), 0);
        expect(revenue.unpricedDrops).toEqual([]);
    });
});

/**
 * A dungeon's keys are a cost of running it.
 *
 * Only the Results detail view ever priced them, and it computes its own figure.
 * Every reader of `netPerHour` — the all-zones table that ranks dungeons against
 * zones, the upgrade advisor, the task profit display — was handed a dungeon's
 * revenue with entry and chest keys unpaid.
 */
/**
 * `getSellPrice`/`getBuyPrice` used to map `profitCalc_pricingMode` onto
 * ask/bid themselves, so the patient ticks (`profitCalc_patientTickBuy`/`Sell`) —
 * which only the central `getItemPrice` applied — never reached the sim's
 * drop revenue, consumable cost or dungeon key cost. They now route through
 * `getItemPrice`, so these prove the tick actually moves the numbers, and
 * that it leaves them alone when off.
 */
describe('calculateSimRevenue pricing mode and the patient tick', () => {
    test('an optimistic drop sells one tick below the ask, when the tick is on', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 0);
        mocks.prices['/items/cheese'] = { ask: 100, bid: 90 };
        mocks.pricingMode = 'optimistic';

        mocks.patientTick = false;
        const { revenuePerHour: off } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(off).toBeCloseTo(100 * (1 - MARKET_TAX), 9);

        mocks.patientTick = true;
        const { revenuePerHour: on } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        // The sale is floored per unit, as the game pays it: 99 * 0.96 = 95.04 pays 95
        expect(on).toBeCloseTo(Math.floor(99 * (1 - MARKET_TAX)), 9);
        expect(on).toBeLessThan(off);
    });

    test('a patientBuy consumable buys one tick above the bid, when the tick is on', () => {
        const simResult = {
            deaths: {},
            dropRateMultiplier: { player1: 1 },
            rareFindMultiplier: { player1: 1 },
            combatDropQuantity: { player1: 0 },
            debuffOnLevelGap: { player1: 0 },
            numberOfPlayers: 1,
            difficultyTier: 0,
            isDungeon: false,
            consumablesUsed: { player1: { '/items/wisdom_tea': 5 } },
        };
        const gameData = { combatMonsterDetailMap: {} };
        mocks.prices['/items/wisdom_tea'] = { ask: 220, bid: 200 };
        mocks.pricingMode = 'patientBuy';

        mocks.patientTick = false;
        const { costPerHour: off } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(off).toBeCloseTo((5 / HOURS) * 200, 9);

        mocks.patientTick = true;
        const { costPerHour: on } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(on).toBeCloseTo((5 / HOURS) * 201, 9);
        expect(on).toBeGreaterThan(off);
    });

    test('dungeon key costs follow the key pricing setting, not the general buy side or its patient tick', () => {
        // Keys used to be priced off the same general-buy helper as
        // consumables, so a Patient/bid general setting silently moved the key
        // cost too. `profitCalc_keyPricingMode` defaults to 'ask' and is a
        // side of its own — see `resolveKeyPricing` in key-cost.js — so it
        // must answer the same ask price regardless of the general setting or
        // its patient tick.
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        mocks.prices['/items/chimerical_entry_key'] = { ask: 1100, bid: 1000 };
        mocks.prices['/items/chimerical_chest_key'] = { ask: 1100, bid: 1000 };
        mocks.pricingMode = 'patientBuy';

        mocks.patientTick = false;
        const { keyCostPerHour: off } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(off).toBeCloseTo(0.2 * 2200, 6);

        mocks.patientTick = true;
        const { keyCostPerHour: on } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(on).toBeCloseTo(0.2 * 2200, 6);
        expect(on).toBe(off);
    });
});

describe('calculateSimRevenue dungeon key cost', () => {
    test('entry and chest keys are charged against the run', () => {
        // 10 completions × 0.2 = 2 chests, over 10 hours = 0.2 chests/hr, each
        // owing one entry key and one chest key at 1000 apiece
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        const { keyCostPerHour, costPerHour, revenuePerHour, netPerHour } = calculateSimRevenue(
            simResult,
            gameData,
            'player1',
            HOURS
        );

        expect(keyCostPerHour).toBeCloseTo(0.2 * 2000, 6);
        expect(costPerHour).toBeCloseTo(keyCostPerHour, 6);
        expect(netPerHour).toBeCloseTo(revenuePerHour - keyCostPerHour, 6);
    });

    test('a non-dungeon run is charged nothing', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        const { keyCostPerHour, costPerHour } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(keyCostPerHour).toBe(0);
        expect(costPerHour).toBe(0);
    });
});

describe('calculateSimRevenue price cache', () => {
    test('drop, consumable and key prices are read once and held for every later result', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        simResult.consumablesUsed = { player1: { '/items/wisdom_tea': 5 } };
        mocks.prices['/items/wisdom_tea'] = { ask: 200, bid: 200 };
        const priceCache = new Map();
        const first = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache });

        for (const hrid of Object.keys(mocks.prices)) mocks.prices[hrid] = { ask: 9999, bid: 9999 };
        mocks.pricingMode = 'conservative';
        const held = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache });
        expect(held).toEqual(first);

        const live = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(live.revenuePerHour).not.toBe(first.revenuePerHour);
        expect(live.costPerHour).not.toBe(first.costPerHour);
        expect(live.keyCostPerHour).not.toBe(first.keyCostPerHour);
    });
});

describe('calculateSimRevenue unpriced dungeon keys', () => {
    test('a key nothing can price is named, and counted at zero', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        delete mocks.prices['/items/chimerical_chest_key'];
        const { unpricedKeys, keyCostPerHour } = calculateSimRevenue(simResult, gameData, 'player1', HOURS);
        expect(unpricedKeys).toEqual(['/items/chimerical_chest_key']);
        expect(keyCostPerHour).toBeCloseTo(0.2 * 1000, 6);
    });

    test('priced keys are not listed, and a zone run lists none', () => {
        const dungeon = simClearingDungeon(10, 5000, 1000);
        expect(calculateSimRevenue(dungeon.simResult, dungeon.gameData, 'player1', HOURS).unpricedKeys).toEqual([]);
        const zone = simDropping('/items/cheese', KILLS, 1000);
        expect(calculateSimRevenue(zone.simResult, zone.gameData, 'player1', HOURS).unpricedKeys).toEqual([]);
    });
});

describe('calculateSimRevenue dungeon keys costed from estimated materials', () => {
    const ENTRY = '/items/chimerical_entry_key';
    const CHEST_KEY = '/items/chimerical_chest_key';
    beforeEach(() => mocks.estimatedKeys.clear());

    test('an estimated key is named with the estimated running costs, at its rate, and still charged', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        mocks.estimatedKeys.add(CHEST_KEY);
        const revenue = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(revenue.estimatedConsumables).toEqual([CHEST_KEY]);
        // 10 completions over HOURS, one chest key per chest at 0.2 chests per completion
        expect(revenue.estimatedRates[CHEST_KEY]).toBeCloseTo(0.2, 6);
        // The entry key is the other half of the key cost, at a price of its own
        expect(revenue.estimatedCosts).toEqual({ [CHEST_KEY]: 0.2 * 1000 });
        expect(revenue.keyCostPerHour).toBeCloseTo(0.2 * 2000, 6);
        expect(revenue.unpricedKeys).toEqual([]);
    });

    test('a run with no estimated key, and a zone run, name none', () => {
        const dungeon = simClearingDungeon(10, 5000, 1000);
        expect(calculateSimRevenue(dungeon.simResult, dungeon.gameData, 'player1', HOURS).estimatedConsumables).toEqual(
            []
        );
        mocks.estimatedKeys.add(ENTRY);
        const zone = simDropping('/items/cheese', KILLS, 1000);
        expect(calculateSimRevenue(zone.simResult, zone.gameData, 'player1', HOURS).estimatedConsumables).toEqual([]);
    });

    test('an unpriced key is unpriced, not estimated', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        delete mocks.prices[CHEST_KEY];
        mocks.estimatedKeys.add(CHEST_KEY);
        const revenue = calculateSimRevenue(simResult, gameData, 'player1', HOURS);

        expect(revenue.unpricedKeys).toEqual([CHEST_KEY]);
        expect(revenue.estimatedConsumables).toEqual([]);
    });

    test('the held price cache keeps the estimate with the price, so a later result reads the same', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        mocks.estimatedKeys.add(CHEST_KEY);
        const priceCache = new Map();
        const first = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache });

        mocks.estimatedKeys.clear();
        const held = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache });
        expect(held.estimatedConsumables).toEqual(first.estimatedConsumables);
        expect(held.estimatedConsumables).toEqual([CHEST_KEY]);
    });

    test('a seeded snapshot holds the estimate too', () => {
        const { simResult, gameData } = simClearingDungeon(10, 5000, 1000);
        mocks.estimatedKeys.add(CHEST_KEY);
        const zoneData = {
            ...gameData,
            actionDetailMap: {
                '/actions/combat/chimerical_den': gameData.actionDetailMap['/actions/combat/chimerical_den'],
            },
        };
        const priceCache = seedSimPriceCache(new Map(), zoneData, { zoneHrid: '/actions/combat/chimerical_den' });
        expect(priceCache.get(`keyEstimated|${CHEST_KEY}`)).toBe(true);
        expect(priceCache.get(`keyEstimated|${ENTRY}`)).toBe(false);

        mocks.estimatedKeys.clear();
        const revenue = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache });
        expect(revenue.estimatedConsumables).toEqual([CHEST_KEY]);
    });
});

describe('an analysis price snapshot is taken before any run is valued', () => {
    /** A zone of rats, as the action map describes it, so the seed can read what the zone drops */
    function zoneOf(gameData) {
        return {
            ...gameData,
            actionDetailMap: {
                '/actions/combat/rats': {
                    combatZoneInfo: {
                        fightInfo: { randomSpawnInfo: { spawns: [{ combatMonsterHrid: '/monsters/rat' }] } },
                    },
                },
            },
        };
    }

    test('a coffee only a candidate drinks is valued at the price when the analysis started', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        mocks.prices['/items/wisdom_coffee'] = { ask: 100, bid: 100 };
        const cache = seedSimPriceCache(new Map(), zoneOf(gameData), {
            zoneHrid: '/actions/combat/rats',
            consumableHrids: ['/items/wisdom_coffee'],
        });

        // The baseline drinks nothing; the market moves; then the candidate that drinks it is valued
        calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache: cache });
        mocks.prices['/items/wisdom_coffee'] = { ask: 500, bid: 500 };
        const candidate = { ...simResult, consumablesUsed: { player1: { '/items/wisdom_coffee': HOURS } } };
        const { costPerHour } = calculateSimRevenue(candidate, gameData, 'player1', HOURS, { priceCache: cache });

        expect(costPerHour).toBe(100);
    });

    test('a drop the zone can yield is held at the start price, and an unpriced one stays unpriced', () => {
        const { simResult, gameData } = simDropping('/items/cheese', KILLS, 1000);
        gameData.combatMonsterDetailMap['/monsters/rat'].rareDropTable = [
            { itemHrid: '/items/rat_relic', dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 },
        ];
        const cache = seedSimPriceCache(new Map(), zoneOf(gameData), { zoneHrid: '/actions/combat/rats' });

        mocks.prices['/items/cheese'] = { ask: 5000, bid: 5000 };
        mocks.prices['/items/rat_relic'] = { ask: 9000, bid: 9000 };
        const { revenuePerHour, unpricedDrops } = calculateSimRevenue(simResult, gameData, 'player1', HOURS, {
            priceCache: cache,
        });

        expect(revenuePerHour).toBeCloseTo(1000 * (1 - MARKET_TAX));
        // Nothing priced it when the analysis started: missing, never 0 and never today's price
        expect(unpricedDrops).toContain('/items/rat_relic');
    });

    test('a non-self analysis seeds the keys its rate reads: a drop only a candidate rolls keeps the start price', () => {
        const { gameData } = simDropping('/items/cheese', KILLS, 1000);
        gameData.combatMonsterDetailMap['/monsters/rat'].rareDropTable = [
            { itemHrid: '/items/rat_relic', dropRate: 1, minCount: 1, maxCount: 1, minDifficultyTier: 0 },
        ];
        mocks.prices['/items/rat_relic'] = { ask: 2000, bid: 2000 };
        const cache = seedSimPriceCache(new Map(), zoneOf(gameData), {
            zoneHrid: '/actions/combat/rats',
            saleTaxRate: 0,
        });
        expect(cache.has('drop@0|/items/rat_relic')).toBe(true);
        expect(cache.has('drop|/items/rat_relic')).toBe(false);

        // The market moves, then a candidate that finds the relic is valued at the same rate: cheese 1000 + relic 2000
        mocks.prices['/items/rat_relic'] = { ask: 9000, bid: 9000 };
        const { simResult: relicSim } = simDropping('/items/rat_relic', KILLS, 9000);
        const { revenuePerHour } = calculateSimRevenue(relicSim, gameData, 'player1', HOURS, {
            priceCache: cache,
            saleTaxRate: 0,
        });
        expect(revenuePerHour).toBe(3000);
    });

    test("a dungeon's chest keys are held at the start price too", () => {
        const { simResult, gameData } = simClearingDungeon(10, 1000, 200);
        const cache = seedSimPriceCache(new Map(), gameData, { zoneHrid: '/actions/combat/chimerical_den' });
        const before = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache: new Map(cache) });

        mocks.prices['/items/chimerical_entry_key'] = { ask: 9999, bid: 9999 };
        mocks.prices['/items/chimerical_chest_key'] = { ask: 9999, bid: 9999 };
        const after = calculateSimRevenue(simResult, gameData, 'player1', HOURS, { priceCache: cache });

        expect(after.keyCostPerHour).toBe(before.keyCostPerHour);
        expect(after.keyCostPerHour).toBeGreaterThan(0);
    });
});
