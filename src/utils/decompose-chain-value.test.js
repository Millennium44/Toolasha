/**
 * The decompose chain's setup choice: every step's catalyst/tea setup is chosen to
 * maximize the whole chain's gold per hour, (Σ net) / (Σ seconds), not each step's
 * own figure.
 *
 * Item shapes are the game's (`alchemyDetail.decomposeItems`, gear decomposing to
 * lower gear plus materials); calculator results carry only the fields the chain
 * reads. The brute-force checks enumerate every combination of setups and value
 * each with the same chain walk the module reports with.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const engine = vi.hoisted(() => ({
    itemDetails: {},
    bids: {},
    estimated: new Set(),
    candidates: {},
    calculatorCalls: 0,
    /** crate hrid -> openableLootDropMap table */
    crates: {},
    /** hrid -> what the sell-side resolver answers ({value, needsTax}); absent = null */
    sellResolved: {},
    shop: {},
    /** hrid -> ask, read when the pricing mode trades on the ask (absent = no ask) */
    asks: {},
    /** hrid -> the book sides ('ask'|'bid') whose quote is only a value-map estimate */
    estimatedOn: {},
    /** The book side a profit mode trades on for a transaction side, as the real getPricingMode maps it */
    basis(side) {
        const mode = engine.override ?? engine.settings?.profitCalc_pricingMode ?? 'conservative';
        if (mode === 'conservative') return side === 'buy' ? 'ask' : 'bid';
        if (mode === 'optimistic') return side === 'buy' ? 'bid' : 'ask';
        return mode === 'patientBuy' ? 'bid' : 'ask';
    },
    /** The patient tick on a quote: a buy at the bid goes up one, a sell at the ask goes down one */
    tick(side, basis) {
        if (side === 'buy' && basis === 'bid' && engine.settings?.profitCalc_patientTickBuy === true) return 1;
        if (side === 'sell' && basis === 'ask' && engine.settings?.profitCalc_patientTickSell === true) return -1;
        return 0;
    },
}));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('./bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../features/market/expected-value-calculator.js');
    const mockedalchemyProfitCalculator = await import('../features/market/alchemy-profit-calculator.js');
    return {
        ...original,
        expectedValueCalculator: () => original.expectedValueCalculator() || mockedexpectedValueCalculator.default,
        alchemyProfitCalculator: () => original.alchemyProfitCalculator() || mockedalchemyProfitCalculator.default,
    };
});

vi.mock('../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ openableLootDropMap: engine.crates, labyrinthShopItemDetailMap: engine.shop }),
        getItemDetails: (hrid) => engine.itemDetails[hrid] ?? null,
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../core/config.js', () => ({
    default: {
        getSettingValue: (key, fallback) => engine.settings?.[key] ?? fallback,
        // Cowbells count unless a test turns them off
        getSetting: (key) => engine.settings?.[key] ?? (key === 'expectedValue_includeCowbells' ? true : null),
    },
}));
vi.mock('../features/market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCandidateResults: (action, hrid) => {
            engine.calculatorCalls += 1;
            return engine.candidates[hrid] ?? [];
        },
        calculateDecomposeProfit: (hrid) => engine.candidates[hrid]?.[0] ?? null,
    },
}));
vi.mock('../features/market/expected-value-calculator.js', () => ({
    default: {
        resolveSellSideValue: (hrid) => engine.sellResolved[hrid] ?? null,
        get generation() {
            return engine.evGeneration ?? 0;
        },
        get completions() {
            return engine.evCompletions ?? 0;
        },
    },
}));
vi.mock('./profit-helpers.js', () => ({
    calculatePriceAfterTax: (price, rate = 0.04) => price * (1 - rate),
    calculateValueAfterTax: (price, rate = 0.04) => price * (1 - rate),
}));
vi.mock('./market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => engine.bids[hrid] ?? null,
    // The raw book: a custom override (engine.customs) hides nothing, so only engine.rawBids shows through it
    getItemPrices: (hrid) => {
        const bid = engine.rawBids?.[hrid] ?? (engine.customs?.has(hrid) ? null : (engine.bids[hrid] ?? null));
        return bid === null ? null : { ask: null, bid, bidEstimated: engine.estimated.has(hrid) };
    },
    getItemPriceInfo: (hrid, options = {}) => {
        const side = options.side ?? 'sell';
        const basis = engine.basis(side);
        const quote = basis === 'ask' ? engine.asks[hrid] : engine.bids[hrid];
        return {
            price: quote == null ? null : quote + engine.tick(side, basis),
            source: engine.customs?.has(hrid) ? 'custom' : quote != null ? 'book' : null,
            estimated: engine.estimated.has(hrid) || (engine.estimatedOn[hrid] ?? []).includes(basis),
        };
    },
    isPriceEstimated: (hrid, options = {}) =>
        engine.estimated.has(hrid) || (engine.estimatedOn[hrid] ?? []).includes(engine.basis(options.side ?? 'sell')),
    // The raw order on the mode's sell side: a custom override hides nothing, an estimate is no order
    getModeBookSellPrice: (hrid) => {
        const basis = engine.basis('sell');
        if (engine.estimated.has(hrid) || (engine.estimatedOn[hrid] ?? []).includes(basis)) return null;
        const quote =
            basis === 'ask'
                ? engine.asks[hrid]
                : (engine.rawBids?.[hrid] ?? (engine.customs?.has(hrid) ? null : engine.bids[hrid]));
        return quote == null ? null : quote + engine.tick('sell', basis);
    },
    getPricingMode: (context, side) => engine.basis(side),
    // A pinned mode wins over the player's setting for the length of the callback, as the real override does
    withProfitPricingMode: (mode, fn) => {
        const previous = engine.override;
        engine.override = mode;
        try {
            return fn();
        } finally {
            engine.override = previous;
        }
    },
}));
vi.mock('../features/settings/custom-price-overrides.js', () => ({
    getCustomPriceVersion: () => engine.customVersion ?? 0,
    getCustomPrice: () => null,
}));
vi.mock('./game-lookups.js', () => ({ getShopCoinOnlyCost: () => 0, getShopCoinCost: () => 0 }));
vi.mock('../features/enhancement/tooltip-enhancement.js', () => ({ getProductionCost: () => 0 }));
vi.mock('./enhancement-pricing.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getProductionCost: () => 0,
}));

const { decomposeChain, clearDecomposeChainCaches, maximizeChainRatio, describeChainPricing, MAX_RATIO_ITERATIONS } =
    await import('./decompose-chain-value.js');
const { selfUseDecomposeChain } = await import('./self-use-alchemy.js');

/**
 * A decompose calculator answer carrying only what the chain reads.
 * @param {number} ask - The input's ask
 * @param {number} actionsPerHour
 * @param {Object} [extra] - successRate, catalystCostPerHour, dropRevenues, ...
 * @returns {Object}
 */
function setup(ask, actionsPerHour, extra = {}) {
    return {
        actionsPerHour,
        successRate: 1,
        requirementCosts: [{ itemHrid: '/items/x', count: 1, price: ask }],
        dropRevenues: [],
        ...extra,
    };
}

/**
 * @param {Array<Array>} outputs - [itemHrid, count] pairs
 * @returns {Object} Gear details
 */
function gear(outputs) {
    return {
        equipmentDetail: {},
        alchemyDetail: { decomposeItems: outputs.map(([itemHrid, count]) => ({ itemHrid, count })) },
    };
}

/** The chain walk with an explicit setup per gear, priced the way the module prices */
function chainWith(itemHrid, choice, ask) {
    return selfUseDecomposeChain(itemHrid, {
        getDecompose: (h) => choice[h] ?? null,
        getItemDetails: (h) => engine.itemDetails[h] ?? null,
        isChainable: (h) => Boolean(engine.itemDetails[h]?.equipmentDetail),
        priceOf: (h) => (engine.bids[h] === undefined ? null : engine.bids[h] * 0.96),
        ownUseCost: ask,
    });
}

/** The best chain per hour over every combination of setups */
function bruteForce(itemHrid, ask) {
    const gearHrids = Object.keys(engine.candidates);
    let best = -Infinity;
    const recurse = (i, choice) => {
        if (i === gearHrids.length) {
            const value = chainWith(itemHrid, choice, ask)?.netPerHour;
            if (Number.isFinite(value)) best = Math.max(best, value);
            return;
        }
        for (const candidate of engine.candidates[gearHrids[i]]) {
            recurse(i + 1, { ...choice, [gearHrids[i]]: candidate });
        }
    };
    recurse(0, {});
    return best;
}

beforeEach(() => {
    engine.itemDetails = {};
    engine.bids = {};
    engine.estimated = new Set();
    engine.candidates = {};
    engine.calculatorCalls = 0;
    engine.crates = {};
    engine.sellResolved = {};
    engine.shop = {};
    engine.asks = {};
    engine.estimatedOn = {};
    engine.settings = undefined;
    engine.evGeneration = 0;
    engine.evCompletions = 0;
    engine.customVersion = 0;
    clearDecomposeChainCaches();
});

describe('the chain picks setups jointly', () => {
    /**
     * item_a (100 s a unit, ask 1000) -> 1 mid_b -> 2 term_c at a 1000 bid.
     * mid_b runs slow and free (1920 net over 10 s) or fast with a catalyst
     * (1820 net over 1 s). On its own the fast setup is far better per hour, but
     * the chain above it already takes 100 s and earns little, so the extra 100
     * gold beats the 9 s it costs: 920 / 110 s beats 820 / 101 s.
     */
    function slowChildWins() {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/mid_b', 1]]),
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        const slow = setup(300, 360);
        const fast = setup(300, 3600, { catalystCostPerHour: 360_000, winningCatalystHrid: '/items/catalyst' });
        engine.candidates = { '/items/item_a': [setup(1000, 36)], '/items/mid_b': [fast, slow] };
        return { fast };
    }

    test('a child setup that is best on its own but worse in the chain is not taken', () => {
        const { fast } = slowChildWins();
        const greedy = chainWith(
            '/items/item_a',
            { '/items/item_a': engine.candidates['/items/item_a'][0], '/items/mid_b': fast },
            1000
        ).netPerHour;
        expect(greedy).toBeCloseTo((820 * 3600) / 101);

        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeCloseTo((920 * 3600) / 110);
        expect(chain.netPerHour).toBeGreaterThan(greedy);
        expect(chain.netPerHour).toBeCloseTo(bruteForce('/items/item_a', 1000));
        expect(chain.seconds).toBeCloseTo(110);
        expect(chain.steps.map((s) => s.itemHrid)).toEqual(['/items/item_a', '/items/mid_b']);
        expect(chain.topStep).toBe(engine.candidates['/items/item_a'][0]);
    });

    test('the market chain per hour is never below the tooltip-style pick (best setup per item), and can beat it', () => {
        // The item tooltip picks each step for gold per item; Best Items picks every step for gold per hour.
        // mid_b: slow nets 1920 over 10 s, fast nets 1820 over 1 s; the top step takes 1 s
        const { fast } = slowChildWins();
        const slow = engine.candidates['/items/mid_b'][1];
        engine.candidates['/items/item_a'] = [setup(1000, 3600)];
        const top = engine.candidates['/items/item_a'][0];
        const perItem = (child) => chainWith('/items/item_a', { '/items/item_a': top, '/items/mid_b': child }, 1000);
        // Per item the slow setup wins, so the tooltip would take it
        expect(perItem(slow).net).toBeGreaterThan(perItem(fast).net);
        const tooltipStyle = perItem(slow).netPerHour;

        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeGreaterThanOrEqual(tooltipStyle);
        expect(chain.netPerHour).toBeGreaterThan(tooltipStyle);
        expect(chain.netPerHour).toBeCloseTo(perItem(fast).netPerHour);
    });

    test('the top step setup is chosen on the whole chain too, and reported as topStep', () => {
        slowChildWins();
        // A second top setup: twice as fast, 30 gold of tea a unit
        const quickTop = setup(1000, 72, { totalTeaCostPerHour: 72 * 30 });
        engine.candidates['/items/item_a'] = [setup(1000, 36), quickTop];

        const chain = decomposeChain('/items/item_a');
        expect(chain.topStep).toBe(quickTop);
        expect(chain.netPerHour).toBeCloseTo(bruteForce('/items/item_a', 1000));
    });

    test('a child shared by two items takes the setup each item is best with', () => {
        slowChildWins();
        // item_g is fast and cheap above the same mid_b: there the fast child wins
        engine.itemDetails['/items/item_g'] = gear([['/items/mid_b', 1]]);
        engine.candidates['/items/item_g'] = [setup(100, 3600)];

        const a = decomposeChain('/items/item_a');
        const g = decomposeChain('/items/item_g');
        expect(a.netPerHour).toBeCloseTo((920 * 3600) / 110);
        expect(g.netPerHour).toBeCloseTo(((1820 - 100) * 3600) / 2);
        expect(g.netPerHour).toBeCloseTo(bruteForce('/items/item_g', 100));
        // Candidate lists are still asked once per gear across both items
        expect(engine.calculatorCalls).toBe(3);
    });

    test('a success rate above a step weighs the step below it', () => {
        // The top setups differ in success rate, which scales how much of mid_b arrives
        engine.itemDetails = {
            '/items/item_a': gear([
                ['/items/mid_b', 2],
                ['/items/mat_m', 5],
            ]),
            '/items/mid_b': gear([
                ['/items/low_c', 1],
                ['/items/mat_n', 3],
            ]),
            '/items/low_c': gear([['/items/mat_m', 4]]),
            '/items/mat_m': { alchemyDetail: null },
            '/items/mat_n': { alchemyDetail: null },
        };
        engine.bids = { '/items/mat_m': 40, '/items/mat_n': 90, '/items/essence': 300 };
        engine.candidates = {
            '/items/item_a': [
                setup(900, 60, { successRate: 0.6 }),
                setup(900, 40, { successRate: 0.95, catalystCostPerHour: 40 * 60 }),
            ],
            '/items/mid_b': [
                setup(0, 400, { successRate: 0.7 }),
                setup(0, 900, {
                    successRate: 0.9,
                    totalTeaCostPerHour: 900 * 25,
                    // The alchemy-wide essence rolls on every action, per hour
                    dropRevenues: [{ itemHrid: '/items/essence', isEssence: true, dropsPerHour: 90 }],
                }),
                setup(0, 150, { successRate: 1 }),
            ],
            '/items/low_c': [setup(0, 2000, { successRate: 0.8 }), setup(0, 300, { successRate: 1 })],
        };

        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeCloseTo(bruteForce('/items/item_a', 900), 6);
    });

    test('random trees: the pick matches brute force and never falls below any setup combination', () => {
        let seed = 12345;
        const rand = () => {
            seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
            return seed / 2_147_483_648;
        };
        for (let trial = 0; trial < 40; trial++) {
            clearDecomposeChainCaches();
            engine.itemDetails = {
                '/items/t0': gear([
                    ['/items/t1', 1],
                    ['/items/m0', 1 + Math.floor(rand() * 20)],
                ]),
                '/items/t1': gear([
                    ['/items/t2', 1],
                    ['/items/m1', 1 + Math.floor(rand() * 20)],
                ]),
                '/items/t2': gear([['/items/m2', 1 + Math.floor(rand() * 20)]]),
                '/items/m0': { alchemyDetail: null },
                '/items/m1': { alchemyDetail: null },
                '/items/m2': { alchemyDetail: null },
            };
            engine.bids = { '/items/m0': rand() * 200, '/items/m1': rand() * 200, '/items/m2': rand() * 200 };
            const ask = 200 + rand() * 3000;
            engine.candidates = {};
            for (const hrid of ['/items/t0', '/items/t1', '/items/t2']) {
                engine.candidates[hrid] = Array.from({ length: 2 + Math.floor(rand() * 4) }, () => {
                    const actionsPerHour = 50 + rand() * 3000;
                    return setup(ask, actionsPerHour, {
                        successRate: 0.4 + rand() * 0.6,
                        catalystCostPerHour: rand() < 0.5 ? 0 : actionsPerHour * rand() * 100,
                    });
                });
            }
            const chain = decomposeChain('/items/t0');
            expect(chain.netPerHour).toBeCloseTo(bruteForce('/items/t0', ask), 4);
        }
    });
});

describe('fixtures where each step was already best stay as they were', () => {
    test('a two-level chain with one setup a step', () => {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/mid_b', 1]]),
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.candidates = { '/items/item_a': [setup(500, 3600)], '/items/mid_b': [setup(300, 1800)] };
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(1_704_000);
    });

    test('the catalyst child that the greedy pick also took', () => {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/mid_b', 1]]),
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.candidates = {
            '/items/item_a': [setup(500, 3600)],
            '/items/mid_b': [
                setup(300, 1800, { successRate: 0.5 }),
                setup(300, 1800, { successRate: 1, catalystCostPerHour: 180_000 }),
            ],
        };
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(1_584_000);
    });

    test('an output with no bid at all counts at zero, flagged a lower bound, with its top step', () => {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/mid_b', 1]]),
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.candidates = { '/items/item_a': [setup(500, 3600)], '/items/mid_b': [setup(300, 1800)] };
        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeCloseTo(-600_000);
        expect(chain.partial).toBe(true);
        expect(chain.partialItems).toEqual(['/items/term_c']);
        expect(chain.partlyUnpriced).toBe(true);
        expect(chain.topStep).toBe(engine.candidates['/items/item_a'][0]);
    });

    test('an estimated-bid output is not accepted as a price: zero, named, never above the priced chain', () => {
        const fixture = () => {
            engine.itemDetails = {
                '/items/item_a': gear([
                    ['/items/mid_b', 1],
                    ['/items/term_d', 1],
                ]),
                '/items/mid_b': gear([['/items/term_c', 2]]),
                '/items/term_c': { alchemyDetail: null },
                '/items/term_d': { alchemyDetail: null },
            };
            engine.bids = { '/items/term_c': 1000, '/items/term_d': 700 };
            engine.candidates = { '/items/item_a': [setup(500, 3600)], '/items/mid_b': [setup(300, 1800)] };
        };
        fixture();
        const priced = decomposeChain('/items/item_a');
        expect(priced.partial).toBe(false);
        expect(priced.partialItems).toEqual([]);

        clearDecomposeChainCaches();
        fixture();
        engine.estimated.add('/items/term_d');
        const lower = decomposeChain('/items/item_a');
        expect(lower.netPerHour).not.toBeNull();
        expect(lower.partial).toBe(true);
        expect(lower.partialItems).toEqual(['/items/term_d']);
        expect(lower.unpriced).toEqual([]);
        expect(lower.netPerHour).toBeLessThan(priced.netPerHour);
    });

    test('a bonus drop with no real bid counts at zero and marks the chain partial', () => {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.estimated.add('/items/rare');
        engine.candidates = {
            '/items/item_a': [
                setup(500, 3600, { dropRevenues: [{ itemHrid: '/items/rare', isRare: true, dropsPerHour: 36 }] }),
            ],
        };
        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeCloseTo((1920 - 500) * 3600);
        expect(chain.partialItems).toEqual(['/items/rare']);
    });

    test('a pouch that decomposes into coins is not marked partial for them: a coin has no book and needs none', () => {
        engine.itemDetails = {
            '/items/pouch': gear([
                ['/items/coin', 5000],
                ['/items/term_c', 2],
            ]),
            '/items/coin': { alchemyDetail: null },
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.candidates = { '/items/pouch': [setup(500, 3600)] };
        const chain = decomposeChain('/items/pouch');
        expect(chain.netPerHour).toBeCloseTo((5000 + 1920 - 500) * 3600);
        expect(chain.partial).toBe(false);
        expect(chain.partialItems).toEqual([]);
        expect(chain.partlyUnpriced).toBe(false);
    });

    test('a step whose own ask is unknown is still unsolvable', () => {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.estimated.add('/items/item_a');
        engine.candidates = { '/items/item_a': [setup(500, 3600)] };
        expect(decomposeChain('/items/item_a').netPerHour).toBeNull();
    });

    test('a cycle in the gear still walks the way it did', () => {
        engine.itemDetails = {
            '/items/item_a': gear([
                ['/items/mid_b', 1],
                ['/items/term_c', 1],
            ]),
            '/items/mid_b': gear([
                ['/items/item_a', 1],
                ['/items/term_c', 1],
            ]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000, '/items/item_a': 500 };
        engine.candidates = { '/items/item_a': [setup(500, 3600)], '/items/mid_b': [setup(300, 1800)] };
        const chain = decomposeChain('/items/item_a');
        expect(chain.truncated).toBe(true);
        // 960 + 960 + the looped-back item_a at 480, less the 500 ask, over 1 s + 2 s
        expect(chain.netPerHour).toBeCloseTo(((960 * 2 + 480 - 500) * 3600) / 3);
    });
});

describe('the chain follows the player pricing mode', () => {
    const X = '/items/item_x';
    const TERM = '/items/term_c';
    /** item_x costs 500 and decomposes in one second to 2 term_c: a net of 2 x sale x 0.96 - 500 an action */
    function oneStep() {
        engine.itemDetails = { [X]: gear([[TERM, 2]]), [TERM]: { alchemyDetail: null } };
        engine.candidates = { [X]: [setup(500, 3600)] };
        engine.bids = { [TERM]: 1000 };
        engine.asks = { [TERM]: 1500 };
    }
    const perHour = (sale) => (2 * sale * 0.96 - 500) * 3600;

    test.each([
        ['conservative', {}, 1000],
        ['hybrid', {}, 1500],
        ['optimistic', {}, 1500],
        ['patientBuy', {}, 1000],
        ['hybrid', { profitCalc_patientTickSell: true }, 1499],
        ['optimistic', { profitCalc_patientTickSell: true, profitCalc_patientTickBuy: true }, 1499],
        // An instant sale has no queue to jump, so the sell tick leaves it alone
        ['conservative', { profitCalc_patientTickSell: true }, 1000],
        ['patientBuy', { profitCalc_patientTickSell: true }, 1000],
    ])('%s %j sells the output at %d', (mode, ticks, sale) => {
        oneStep();
        engine.settings = { profitCalc_pricingMode: mode, ...ticks };
        const chain = decomposeChain(X);
        expect(chain.netPerHour).toBeCloseTo(perHour(sale));
        expect(chain.partial).toBe(false);
    });

    test('an output estimated on the mode sell side only is zero and a lower bound under that mode only', () => {
        oneStep();
        engine.estimatedOn = { [TERM]: ['ask'] };
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        const instant = decomposeChain(X);
        expect(instant.partial).toBe(false);
        expect(instant.netPerHour).toBeCloseTo(perHour(1000));

        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        const patient = decomposeChain(X);
        expect(patient.partial).toBe(true);
        expect(patient.partialItems).toEqual([TERM]);
        expect(patient.netPerHour).toBeCloseTo(-500 * 3600);
    });

    test('a bid with no ask is an unpriced sale for a patient seller, and the reverse for an instant one', () => {
        oneStep();
        engine.asks = {};
        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        const noAsk = decomposeChain(X);
        expect(noAsk.partial).toBe(true);
        expect(noAsk.netPerHour).toBeCloseTo(-500 * 3600);
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));

        oneStep();
        engine.bids = {};
        const noBid = decomposeChain(X);
        expect(noBid.partial).toBe(true);
        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1500));
    });

    test('the item to buy needs a real order on the mode buy side', () => {
        oneStep();
        // The bid is a value-map estimate; the ask is a real order
        engine.estimatedOn = { [X]: ['bid'] };
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));
        // A patient buyer would pay the bid, which nobody has placed: no figure rather than a guess
        engine.settings = { profitCalc_pricingMode: 'optimistic' };
        expect(decomposeChain(X).netPerHour).toBeNull();
        engine.settings = { profitCalc_pricingMode: 'patientBuy' };
        expect(decomposeChain(X).netPerHour).toBeNull();
        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1500));
    });

    test('a catalyst with no real order on the mode buy side is not a candidate under that mode', () => {
        oneStep();
        const withCatalyst = setup(500, 7200, { winningCatalystHrid: '/items/prime_catalyst' });
        engine.candidates = { [X]: [withCatalyst, setup(500, 3600)] };
        engine.estimatedOn = { '/items/prime_catalyst': ['bid'] };
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        expect(decomposeChain(X).topStep).toBe(withCatalyst);
        engine.settings = { profitCalc_pricingMode: 'patientBuy' };
        expect(decomposeChain(X).topStep).not.toBe(withCatalyst);
    });

    test('the caches do not leak a figure across a mode or tick change', () => {
        oneStep();
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));
        const walks = engine.calculatorCalls;
        // The same mode asks the calculator nothing more
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));
        expect(engine.calculatorCalls).toBe(walks);

        // Nobody clears the caches: the module notices the dropdowns moved
        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1500));
        expect(engine.calculatorCalls).toBeGreaterThan(walks);
        engine.settings = { profitCalc_pricingMode: 'hybrid', profitCalc_patientTickSell: true };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1499));
        engine.settings = { profitCalc_pricingMode: 'conservative', profitCalc_patientTickSell: true };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));
        engine.settings = { profitCalc_pricingMode: 'conservative', profitCalc_patientTickBuy: true };
        expect(decomposeChain(X).netPerHour).toBeCloseTo(perHour(1000));
    });

    test('a bonus crate with partly priced contents is judged on the mode sell side', () => {
        oneStep();
        const CRATE = '/items/artisans_crate';
        engine.candidates = {
            [X]: [setup(500, 3600, { dropRevenues: [{ itemHrid: CRATE, isRare: true, dropsPerHour: 36 }] })],
        };
        engine.crates = {
            [CRATE]: [
                { itemHrid: '/items/gem', dropRate: 1, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/junk', dropRate: 1, minCount: 1, maxCount: 1 },
            ],
        };
        engine.sellResolved = {
            '/items/gem': { value: 400, source: 'market', needsTax: true },
            '/items/junk': { value: 100, source: 'market', needsTax: true },
        };
        // The gem has both orders; junk has a bid only
        engine.bids['/items/gem'] = 400;
        engine.asks['/items/gem'] = 600;
        engine.bids['/items/junk'] = 100;

        engine.settings = { profitCalc_pricingMode: 'conservative' };
        const instant = decomposeChain(X);
        expect(instant.partial).toBe(false);
        expect(instant.netPerHour).toBeCloseTo((perHour(1000) / 3600 + 0.01 * (400 + 100) * 0.96) * 3600);

        engine.settings = { profitCalc_pricingMode: 'hybrid' };
        const patient = decomposeChain(X);
        // Junk has no ask to sell into: the crate counts at its priced part, flagged
        expect(patient.partial).toBe(true);
        expect(patient.partialItems).toEqual([CRATE]);
        expect(patient.netPerHour).toBeCloseTo((perHour(1500) / 3600 + 0.01 * 600 * 0.96) * 3600);
    });

    test('describeChainPricing names the sides and ticks', () => {
        engine.settings = { profitCalc_pricingMode: 'conservative' };
        expect(describeChainPricing()).toMatchObject({ buy: 'ask', sell: 'bid', instantBuy: true, instantSell: true });
        engine.settings = {
            profitCalc_pricingMode: 'optimistic',
            profitCalc_patientTickBuy: true,
            profitCalc_patientTickSell: true,
        };
        expect(describeChainPricing()).toMatchObject({
            buy: 'bid +1 tick',
            sell: 'ask \u22121 tick',
            instantBuy: false,
            instantSell: false,
        });
        // A tick on a side the mode trades instantly changes nothing
        engine.settings = { profitCalc_pricingMode: 'conservative', profitCalc_patientTickBuy: true };
        expect(describeChainPricing().buy).toBe('ask');
    });
});

describe('maximizeChainRatio', () => {
    test('converges within the cap on a long Pareto front', () => {
        // One step with 200 setups on a concave net-vs-time front: the hardest shape
        // for the iteration, every λ lands on a different setup
        const options = Array.from({ length: 200 }, (_, i) => {
            const seconds = 1 + i;
            return { result: { i }, net: 1000 * Math.sqrt(seconds), seconds, children: [] };
        });
        const solved = maximizeChainRatio('/items/r', { termsOf: () => options, rootCost: 900 });
        expect(solved.iterations).toBeLessThanOrEqual(MAX_RATIO_ITERATIONS);
        expect(solved.converged).toBe(true);
        const best = Math.max(...options.map((o) => (o.net - 900) / o.seconds));
        expect(solved.ratio).toBeCloseTo(best, 9);
    });

    test('reaches the optimum in a handful of iterations on a three-level tree', () => {
        const terms = {
            '/items/a': [
                { result: 'a1', net: 0, seconds: 50, children: [{ hrid: '/items/b', multiplier: 1 }] },
                { result: 'a2', net: 0, seconds: 10, children: [{ hrid: '/items/b', multiplier: 0.7 }] },
            ],
            '/items/b': [
                { result: 'b1', net: 500, seconds: 20, children: [{ hrid: '/items/c', multiplier: 2 }] },
                { result: 'b2', net: 450, seconds: 2, children: [{ hrid: '/items/c', multiplier: 2 }] },
            ],
            '/items/c': [
                { result: 'c1', net: 300, seconds: 30, children: [] },
                { result: 'c2', net: 200, seconds: 1, children: [] },
            ],
        };
        const solved = maximizeChainRatio('/items/a', { termsOf: (h) => terms[h], rootCost: 400 });
        expect(solved.converged).toBe(true);
        expect(solved.iterations).toBeLessThanOrEqual(6);
        let best = -Infinity;
        for (const a of terms['/items/a'])
            for (const b of terms['/items/b'])
                for (const c of terms['/items/c']) {
                    const m = a.children[0].multiplier;
                    const net = a.net + m * (b.net + 2 * c.net) - 400;
                    const seconds = a.seconds + m * (b.seconds + 2 * c.seconds);
                    best = Math.max(best, net / seconds);
                }
        expect(solved.ratio).toBeCloseTo(best, 9);
    });

    test('a step with no priced setup leaves the chain unsolved', () => {
        const terms = {
            '/items/a': [{ result: 'a', net: 0, seconds: 1, children: [{ hrid: '/items/b', multiplier: 1 }] }],
            '/items/b': [],
        };
        expect(maximizeChainRatio('/items/a', { termsOf: (h) => terms[h], rootCost: 0 })).toBeNull();
    });
});

describe('chain caches follow what priced them', () => {
    /** item_a decomposes in one hour for `net` coins an action; the calculator's candidate is what gets memoised */
    function chainNet(net) {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/term_c', 1]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = { '/items/term_c': 1000 };
        engine.candidates = { '/items/item_a': [setup(960 - net, 3600)] };
    }
    const perHour = (net) => net * 3600;

    test('a recompute of the expected-value calculator drops the memoised candidates', () => {
        chainNet(100);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(100), -1);
        // Inside the calculator's debounce window its nested crate values moved; the pricing signature did not
        chainNet(300);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(100), -1);
        engine.evGeneration = 1;
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(300), -1);
    });

    test('a chain priced while the calculator cache is empty is repriced once the refill completes', () => {
        chainNet(100);
        // invalidateCache(): generation bumps, the container cache is empty
        engine.evGeneration = 1;
        chainNet(0);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(0), -1);
        // The pass finishes and publishes the refilled cache: generation does not move, completions does
        chainNet(300);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(0), -1);
        engine.evCompletions = 1;
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(300), -1);
    });

    test('a custom-price change drops the memoised candidates', () => {
        chainNet(100);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(100), -1);
        chainNet(300);
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(100), -1);
        engine.customVersion = 1;
        expect(decomposeChain('/items/item_a').netPerHour).toBeCloseTo(perHour(300), -1);
    });
});

describe('a bonus crate', () => {
    const CRATE = '/items/artisans_crate';
    /** item_a -> 2x term_c, plus a rare crate rolling on 1% of actions (36/hr at 3600 actions) */
    function crateFixture({ junkPriced }) {
        engine.itemDetails = {
            '/items/item_a': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        engine.bids = {
            '/items/term_c': 1000,
            '/items/gem': 400,
            ...(junkPriced ? { '/items/junk': 100 } : {}),
        };
        const drops = (dropsPerHour) => [{ itemHrid: CRATE, isRare: true, dropsPerHour }];
        engine.candidates = { '/items/item_a': [setup(500, 3600, { dropRevenues: drops(36) })] };
        engine.crates = {
            [CRATE]: [
                { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
                { itemHrid: '/items/gem', dropRate: 0.5, minCount: 1, maxCount: 1 },
                { itemHrid: '/items/junk', dropRate: 0.5, minCount: 1, maxCount: 1 },
            ],
        };
        // Coin is a non-market source; the gem is an ordinary market item, priced at its real bid
        engine.sellResolved = {
            '/items/coin': { value: 1, source: 'coin', needsTax: false },
            '/items/gem': { value: 400, source: 'market', needsTax: true },
            ...(junkPriced ? { '/items/junk': { value: 100, source: 'market', needsTax: true } } : {}),
        };
    }

    test('prices its contents like the tooltip and counts a partly priced crate as a lower bound', () => {
        crateFixture({ junkPriced: false });
        const chain = decomposeChain('/items/item_a');
        // Coin at face value (100) + gem sold after tax (0.5 x 384); junk has no bid
        const perAction = 0.01 * (100 + 0.5 * 384);
        expect(chain.netPerHour).toBeCloseTo((1920 - 500 + perAction) * 3600);
        expect(chain.partial).toBe(true);
        expect(chain.partialItems).toEqual([CRATE]);
        expect(chain.unpriced).toEqual([]);

        clearDecomposeChainCaches();
        crateFixture({ junkPriced: true });
        const full = decomposeChain('/items/item_a');
        expect(full.partial).toBe(false);
        expect(full.netPerHour).toBeGreaterThan(chain.netPerHour);
    });

    test('a content with only a custom or estimated figure and no real bid still marks the crate partial', () => {
        crateFixture({ junkPriced: false });
        engine.sellResolved['/items/junk'] = { value: 100, source: 'custom', needsTax: true };
        const chain = decomposeChain('/items/item_a');
        expect(chain.partial).toBe(true);
        expect(chain.partialItems).toEqual([CRATE]);
        // Junk adds nothing: the figure is the same lower bound as with junk unpriced
        const perAction = 0.01 * (100 + 0.5 * 384);
        expect(chain.netPerHour).toBeCloseTo((1920 - 500 + perAction) * 3600);
    });

    test('a content with only a custom sell price and no order-book bid still marks the crate partial', () => {
        crateFixture({ junkPriced: true });
        engine.customs = new Set(['/items/junk']);
        delete engine.sellResolved['/items/junk'];
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(true);
            const perAction = 0.01 * (100 + 0.5 * 384);
            expect(chain.netPerHour).toBeCloseTo((1920 - 500 + perAction) * 3600);
        } finally {
            engine.customs = undefined;
        }
    });

    test('a dungeon token in the crate is sold after tax, at its shop conversion bid', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [{ itemHrid: '/items/chimerical_token', dropRate: 1, minCount: 1, maxCount: 1 }];
        // No shop line priced: the token is worth its essence's bid
        engine.bids['/items/chimerical_essence'] = 1000;
        const chain = decomposeChain('/items/item_a');
        expect(chain.partial).toBe(false);
        expect(chain.netPerHour).toBeCloseTo((1920 - 500 + 0.01 * 960) * 3600);
    });

    test('a Labyrinth Token whose shop rewards have only a custom price leaves the crate partial', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [
            { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
            { itemHrid: '/items/labyrinth_token', dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        engine.shop = { a: { itemHrid: '/items/shard', cost: { itemHrid: '/items/labyrinth_token', count: 10 } } };
        engine.bids['/items/shard'] = 500;
        engine.customs = new Set(['/items/shard']);
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(true);
            expect(chain.partialItems).toEqual([CRATE]);
        } finally {
            engine.customs = undefined;
        }
    });

    test('a Labyrinth Token with a book bid on its shop reward is sold after tax', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [{ itemHrid: '/items/labyrinth_token', dropRate: 1, minCount: 1, maxCount: 1 }];
        engine.shop = { a: { itemHrid: '/items/shard', cost: { itemHrid: '/items/labyrinth_token', count: 10 } } };
        engine.bids['/items/shard'] = 500;
        const chain = decomposeChain('/items/item_a');
        expect(chain.partial).toBe(false);
        // 500 gold per 10 tokens = 50 per token, taxed once
        expect(chain.netPerHour).toBeCloseTo((1920 - 500 + 0.01 * 50 * 0.96) * 3600);
    });

    test('Cowbells with the bag on only a custom price leave the crate partial', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [
            { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
            { itemHrid: '/items/cowbell', dropRate: 1, minCount: 1, maxCount: 1 },
        ];
        engine.sellResolved['/items/cowbell'] = { value: 90, source: 'cowbell', needsTax: false };
        engine.bids['/items/bag_of_10_cowbells'] = 1000;
        engine.customs = new Set(['/items/bag_of_10_cowbells']);
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(true);
            expect(chain.partialItems).toEqual([CRATE]);
        } finally {
            engine.customs = undefined;
        }
    });

    test('a custom sell price does not hide a real order-book bid on a crate content', () => {
        crateFixture({ junkPriced: true });
        engine.customs = new Set(['/items/junk']);
        engine.rawBids = { '/items/junk': 100 };
        delete engine.sellResolved['/items/junk'];
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(false);
        } finally {
            engine.customs = undefined;
            engine.rawBids = undefined;
        }
    });

    test('a custom override on the bag does not hide its book bid, even when the resolver gives up', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [{ itemHrid: '/items/cowbell', dropRate: 1, minCount: 1, maxCount: 1 }];
        // A custom 0 on the bag: the resolver answers null, but the book still has a bid
        delete engine.sellResolved['/items/cowbell'];
        engine.customs = new Set(['/items/bag_of_10_cowbells']);
        engine.rawBids = { '/items/bag_of_10_cowbells': 1000 };
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(false);
            expect(chain.netPerHour).toBeCloseTo((1920 - 500 + 0.01 * ((1000 * 0.82) / 10)) * 3600);
        } finally {
            engine.customs = undefined;
            engine.rawBids = undefined;
        }
    });

    test('with Cowbells not counted, they are worth zero and the crate is not partial', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [{ itemHrid: '/items/cowbell', dropRate: 1, minCount: 1, maxCount: 1 }];
        engine.settings = { expectedValue_includeCowbells: false };
        try {
            const chain = decomposeChain('/items/item_a');
            expect(chain.partial).toBe(false);
            expect(chain.netPerHour).toBeCloseTo((1920 - 500) * 3600);
        } finally {
            engine.settings = undefined;
        }
    });

    test('Cowbells with a book bid on the bag are the bag bid after its tax, over ten', () => {
        crateFixture({ junkPriced: true });
        engine.crates[CRATE] = [{ itemHrid: '/items/cowbell', dropRate: 1, minCount: 1, maxCount: 1 }];
        engine.sellResolved['/items/cowbell'] = { value: 12345, source: 'cowbell', needsTax: false };
        engine.bids['/items/bag_of_10_cowbells'] = 1000;
        const chain = decomposeChain('/items/item_a');
        expect(chain.partial).toBe(false);
        expect(chain.netPerHour).toBeCloseTo((1920 - 500 + 0.01 * ((1000 * 0.82) / 10)) * 3600);
    });

    test('a crate with nothing priced counts at zero and keeps the chain as a lower bound', () => {
        crateFixture({ junkPriced: false });
        engine.sellResolved = {};
        delete engine.bids['/items/gem'];
        const chain = decomposeChain('/items/item_a');
        expect(chain.netPerHour).toBeCloseTo((1920 - 500) * 3600);
        expect(chain.partial).toBe(true);
        expect(chain.partialItems).toEqual([CRATE]);
        expect(chain.unpriced).toEqual([]);
    });
});
