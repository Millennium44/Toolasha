/**
 * Purdora's Boxes against the game's own tables (test server, 2026-12-22): tokens, seals, the four skilling capes and
 * Explorer's Compass count at what they can be sold or decomposed into.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import gameData from './__fixtures__/purdoras-box.json';

const state = vi.hoisted(() => ({
    settings: {},
    settingListeners: new Map(),
    prices: {},
    estimated: new Set(),
    priceListeners: new Set(),
    events: new Map(),
    level: 100,
    gameMode: 'standard',
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, fallback) => state.settings[key] ?? fallback,
        onSettingChange: (key, callback) => {
            if (!state.settingListeners.has(key)) state.settingListeners.set(key, new Set());
            state.settingListeners.get(key).add(callback);
            return () => state.settingListeners.get(key).delete(callback);
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => gameData,
        getItemDetails: (hrid) => gameData.itemDetailMap[hrid] ?? null,
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: state.level }],
        getCurrentCharacterGameMode: () => state.gameMode,
        on: (event, handler) => {
            if (!state.events.has(event)) state.events.set(event, new Set());
            state.events.get(event).add(handler);
        },
        off: (event, handler) => state.events.get(event)?.delete(handler),
        emit: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => true,
        fetch: async () => null,
        on: (handler) => state.priceListeners.add(handler),
        off: (handler) => state.priceListeners.delete(handler),
    },
}));
vi.mock('../../utils/market-data.js', () => {
    const price = (hrid) => state.prices[hrid] ?? null;
    return {
        onProfitPriceInputsChange: () => {},
        getPricingMode: () => 'ask',
        isPriceEstimated: (hrid) => state.estimated.has(hrid),
        getItemPrice: (hrid) => price(hrid),
        getItemPriceInfo: (hrid) => ({
            price: price(hrid),
            source: price(hrid) === null ? null : 'book',
            estimated: state.estimated.has(hrid),
        }),
        getItemPrices: (hrid) => (price(hrid) === null ? null : { ask: price(hrid), bid: price(hrid) }),
        getModeBookSellPrice: (hrid) => price(hrid),
    };
});
vi.mock('../settings/custom-price-overrides.js', () => ({
    getCustomPrice: () => null,
    getCustomPriceVersion: () => 0,
}));
// Forces the main-thread fallback, which walks the same resolver the worker's price map is built from
vi.mock('../../utils/ev-worker-manager.js', () => ({
    calculateEVBatch: vi.fn(async () => {
        throw new Error('no workers here');
    }),
    terminateEVWorkerPool: () => {},
}));

const { default: calculator } = await import('./expected-value-calculator.js');
const { MARKET_TAX } = await import('../../utils/profit-constants.js');
const { lootPriceFrom } = await import('../combat/labyrinth-beacon-payoff.js');

const COMBAT = '/items/purdoras_box_combat';
const SKILLING = '/items/purdoras_box_skilling';
const ESSENCE = '/items/labyrinth_essence';
const SHARD = '/items/labyrinth_refinement_shard';
const COMPASS = '/items/explorers_compass';
const LAB = 'networth_includeLabyrinthTokens';
const LODESTONES = ['pathbreaker', 'pathfinder', 'pathseeker'].map((name) => `/items/${name}_lodestone`);

/** Per box, off the tables: 75 essence, 1.75 tokens, 0.9 seals */
const ESSENCE_PER_BOX = 75;
const TOKENS_PER_BOX = 1.75;
const SEALS_PER_BOX = 0.9;
const CAPES_PER_BOX = 4 * 0.002;
const COMPASS_PER_BOX = 0.02;

const net = (gross, rate = MARKET_TAX) => gross * (1 - rate);
/** Essence is a market sale, so the tax is floored on each unit */
const essenceAt = (rate) => Math.floor(net(618, rate));
/** The token is 6,300 gross through the refinement shard (500 tokens); essence alone would give 6,180 */
const sealAt = (rate) => 5 * net(6300, rate) * 0.6 - 50;
const capeAt = (rate) => 2000 * essenceAt(rate) * 0.6 - 450;
const compassAt = (rate) => 3000 * essenceAt(rate) * 0.6 - 550;

const combatAt = (rate) =>
    ESSENCE_PER_BOX * essenceAt(rate) +
    TOKENS_PER_BOX * net(6300, rate) +
    SEALS_PER_BOX * sealAt(rate) +
    3 * 0.01 * net(5_000_000, rate);
const skillingAt = (rate) =>
    ESSENCE_PER_BOX * essenceAt(rate) +
    TOKENS_PER_BOX * net(6300, rate) +
    SEALS_PER_BOX * sealAt(rate) +
    CAPES_PER_BOX * capeAt(rate) +
    COMPASS_PER_BOX * compassAt(rate);

const box = (hrid) => calculator.calculateContainerValue(hrid);

beforeEach(() => {
    state.settings = {
        [LAB]: true,
        profitCalc_pricingMode: 'hybrid',
        expectedValue_respectPricingMode: true,
        untradableCapeBaseValue: 'zero',
    };
    state.prices = { [ESSENCE]: 618, [SHARD]: 3_150_000 };
    for (const hrid of LODESTONES) state.prices[hrid] = 5_000_000;
    state.estimated = new Set();
    state.level = 100;
    state.gameMode = 'standard';
});

afterEach(() => {
    calculator.cleanup();
    vi.useRealTimers();
});

describe('the beacon payoff prices a box in full whatever the labyrinth switch says', () => {
    test.each([true, false])('switch %s', async (on) => {
        state.settings[LAB] = on;
        await calculator.initialize();
        const near = (hrid, value) => {
            const price = lootPriceFrom(hrid, calculator);
            expect(price).toMatchObject({ atLeast: false, estimated: false });
            expect(price.value).toBeCloseTo(value, 4);
        };
        near(COMBAT, combatAt(MARKET_TAX));
        near(SKILLING, skillingAt(MARKET_TAX));
        near('/items/labyrinth_token', net(6300));
    });

    test('contents nothing prices leave it a lower figure, and a token with no shop price has none', async () => {
        delete state.prices[ESSENCE];
        state.settings[LAB] = false;
        await calculator.initialize();
        expect(lootPriceFrom(COMBAT, calculator).atLeast).toBe(true);
        state.estimated = new Set([SHARD, ...LODESTONES]);
        expect(lootPriceFrom('/items/labyrinth_token', calculator).estimated).toBe(true);
        expect(lootPriceFrom(COMBAT, calculator).estimated).toBe(true);
        state.prices = {};
        expect(lootPriceFrom('/items/labyrinth_token', calculator)).toBeNull();
        expect(lootPriceFrom(COMBAT, calculator)).toBeNull();
        expect(lootPriceFrom(COMBAT, null)).toBeNull();
    });
});

describe('with the labyrinth switch on', () => {
    test('the box totals at these prices', () => {
        // Lodestones at 5,000,000: 144,000 of the combat box
        expect(box(COMBAT).expectedValue).toBeCloseTo(215_343.6, 1);
        expect(box(SKILLING).expectedValue).toBeCloseTo(98_369.8, 1);
    });

    test.each([
        [COMBAT, combatAt(MARKET_TAX)],
        [SKILLING, skillingAt(MARKET_TAX)],
    ])('%s is fully priced, with nothing estimated', async (hrid, expected) => {
        await calculator.initialize();

        const data = calculator.calculateExpectedValue(hrid);
        expect(data).toMatchObject({ missingCount: 0, isPartial: false, estimatedCount: 0, isEstimated: false });
        expect(data.expectedValue).toBeCloseTo(expected, 4);
        expect(calculator.getCachedValue(hrid)).toBeCloseTo(expected, 4);
        expect(calculator.getContainerCounts(hrid)).toEqual({ missingCount: 0, estimatedCount: 0 });
    });

    test("the worker's price map carries the same net figures, untaxed a second time", () => {
        const map = calculator.buildPriceMap([COMBAT, SKILLING], gameData);

        expect(map['/items/labyrinth_token']).toMatchObject({ price: net(6300), canBeSold: false });
        expect(map['/items/seal_of_damage']).toMatchObject({ price: sealAt(MARKET_TAX), canBeSold: false });
        expect(map['/items/gatherer_cape']).toMatchObject({ price: capeAt(MARKET_TAX), canBeSold: false });
        expect(map[COMPASS]).toMatchObject({ price: compassAt(MARKET_TAX), canBeSold: false, estimated: false });
    });

    test('a gross pass and a 0% rate are untaxed, another rate is applied as given', () => {
        expect(calculator.calculateGrossContainerValue(SKILLING)).toBeCloseTo(skillingAt(0), 4);
        expect(calculator.calculateContainerValueAtTaxRate(SKILLING, 0)).toBeCloseTo(skillingAt(0), 4);
        expect(calculator.calculateContainerValueAtTaxRate(SKILLING, 0.1)).toBeCloseTo(skillingAt(0.1), 4);
        expect(calculator.calculateContainerValueAtTaxRate(COMBAT, 0.1)).toBeCloseTo(combatAt(0.1), 4);
    });

    test('an Iron Cow pays no tax', () => {
        state.gameMode = 'ironcow';
        expect(box(SKILLING).expectedValue).toBeCloseTo(skillingAt(0), 4);
    });

    test('with no priced shop line, tokens and seals are missing rather than worth nothing', () => {
        state.prices = {};

        expect(calculator.resolveSellSideValue('/items/labyrinth_token')).toBeNull();
        expect(calculator.resolveSellSideValue('/items/seal_of_damage')).toBeNull();
        // Token, 7 seals, 2 essence rows, 3 lodestones
        expect(box(COMBAT).missingCount).toBe(13);
    });

    test('a best shop line priced only by the value map makes the token and every seal an estimate', () => {
        state.estimated = new Set([SHARD, ESSENCE, ...LODESTONES]);
        expect(calculator.resolveSellSideValue('/items/labyrinth_token').estimated).toBe(true);
        expect(calculator.resolveSellSideValue('/items/seal_of_damage').estimated).toBe(true);
    });

    test('a shop line with only an estimate never sets the rate while another has a real price', () => {
        // The unlisted compass would pay far more per token than anything with a listing
        state.prices[COMPASS] = 900_000_000;
        state.estimated = new Set([COMPASS]);
        expect(calculator.resolveSellSideValue('/items/labyrinth_token')).toMatchObject({
            value: net(6300),
            estimated: false,
        });
        expect(calculator.resolveSellSideValue('/items/seal_of_damage').value).toBeCloseTo(sealAt(MARKET_TAX));
    });

    test('a seal is the same in a box as held', async () => {
        const { calculateLabyrinthItemValue } = await import('../../utils/token-valuation.js');
        expect(calculateLabyrinthItemValue('/items/seal_of_damage').value).toBe(
            calculator.resolveSellSideValue('/items/seal_of_damage').value
        );
    });
});

describe('with the labyrinth switch off', () => {
    test.each([COMBAT, SKILLING])('%s still counts the token and seals as missing', (hrid) => {
        state.settings[LAB] = false;
        expect(box(hrid)).toMatchObject({ missingCount: 8, estimatedCount: 0 });
    });

    test('capes and the compass do not depend on it', () => {
        state.settings[LAB] = false;
        const without = TOKENS_PER_BOX * net(6300) + SEALS_PER_BOX * sealAt(MARKET_TAX);
        expect(box(SKILLING).expectedValue).toBeCloseTo(skillingAt(MARKET_TAX) - without, 4);
    });
});

describe('capes and the compass', () => {
    test.each(['zero', 'mirror', 'decompose'])('a cape in a box is its decompose route on the %s setting', (mode) => {
        state.settings.untradableCapeBaseValue = mode;
        state.prices['/items/mirror_of_protection'] = 9_000_000;
        expect(calculator.resolveDropValue('/items/chance_cape')).toMatchObject({
            value: capeAt(MARKET_TAX),
            estimated: false,
        });
    });

    test('a held cape keeps the cape setting', () => {
        expect(calculator.resolveSellSideValue('/items/chance_cape')).toBeNull();
    });

    test('a listed compass keeps its market price', () => {
        state.prices[COMPASS] = 9_000_000;
        expect(calculator.resolveDropValue(COMPASS)).toMatchObject({ value: 9_000_000, source: 'market' });
    });

    test('a compass with only a value-map estimate is its decompose route', () => {
        state.prices[COMPASS] = 9_000_000;
        state.estimated = new Set([COMPASS]);
        expect(calculator.resolveDropValue(COMPASS)).toMatchObject({ source: 'decompose', estimated: false });
    });

    test('a compass with an estimate and no essence price keeps the estimate', () => {
        state.prices = { [COMPASS]: 9_000_000 };
        state.estimated = new Set([COMPASS]);
        expect(calculator.resolveDropValue(COMPASS)).toMatchObject({ value: 9_000_000, estimated: true });
    });

    test('with no essence price a cape is missing, never 0', () => {
        delete state.prices[ESSENCE];
        expect(calculator.resolveDropValue('/items/chance_cape')).toBeNull();
    });
});

describe('lodestones, the other essence pieces the shop sells', () => {
    const LODESTONE = '/items/pathbreaker_lodestone';
    /** What the game data says it decomposes into, at its level */
    const essence = gameData.itemDetailMap[LODESTONE].alchemyDetail.decomposeItems[0].count;

    test('unlisted, they count at their decompose value and the combat box stays fully priced', () => {
        for (const hrid of LODESTONES) delete state.prices[hrid];
        expect(box(COMBAT)).toMatchObject({ missingCount: 0, estimatedCount: 0 });
        const resolved = calculator.resolveDropValue(LODESTONE);
        expect(resolved).toMatchObject({ source: 'decompose', estimated: false });
        expect(resolved.value).toBeGreaterThan(0);
        expect(resolved.value).toBeLessThan(essence * essenceAt(MARKET_TAX));
    });

    test('a value-map estimate gives way to the decompose value', () => {
        state.estimated = new Set([LODESTONE]);
        expect(calculator.resolveDropValue(LODESTONE)).toMatchObject({ source: 'decompose', estimated: false });
    });
});

describe('the refinement shard', () => {
    test('keeps its market rule, so a refinement chest is what it was', () => {
        // Estimated, or unlisted, it would have taken the essence route under the shop piece rule
        state.estimated = new Set([SHARD]);
        expect(calculator.resolveDropValue(SHARD)).toEqual(calculator.resolveSellSideValue(SHARD));
        delete state.prices[SHARD];
        expect(calculator.resolveDropValue(SHARD)).toBeNull();
    });
});

describe('a cached value follows its inputs', () => {
    const fireSetting = (key) => state.settingListeners.get(key)?.forEach((callback) => callback());

    const settle = async () => {
        await vi.advanceTimersByTimeAsync(400);
        await calculator.initialize();
    };

    beforeEach(async () => {
        vi.useFakeTimers();
        await calculator.initialize();
    });

    test('the switch flipping', async () => {
        state.settings[LAB] = false;
        fireSetting(LAB);
        await settle();
        expect(calculator.getContainerCounts(COMBAT).missingCount).toBe(8);
    });

    test("a price moving on a shop line that is not in the box (the token's best)", async () => {
        const before = calculator.getCachedValue(COMBAT);
        state.prices[SHARD] = 4_000_000;
        state.priceListeners.forEach((handler) => handler({ full: false, keys: new Set([SHARD]) }));
        await settle();
        expect(calculator.getCachedValue(COMBAT)).toBeGreaterThan(before);
    });

    test('the alchemy level changing below the cape and compass levels', async () => {
        const before = calculator.getCachedValue(SKILLING);
        state.level = 40;
        state.events.get('action_completed').forEach((handler) => handler({}));
        await settle();
        expect(calculator.getCachedValue(SKILLING)).toBeLessThan(before);
    });

    test('a finished action at the same level recomputes nothing', async () => {
        const { generation } = calculator;
        state.events.get('action_completed').forEach((handler) => handler({}));
        await vi.advanceTimersByTimeAsync(400);
        expect(calculator.generation).toBe(generation);
    });
});
