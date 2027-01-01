/** @vitest-environment happy-dom */

/**
 * Tests for the Best Items ranking table.
 *
 * The module's own work is a shaping layer: it decides which items a given alchemy action can
 * even be run on, asks the profit calculator about each, turns the calculator's success rate into
 * XP per hour, and then filters and sorts the result. The calculator itself is mocked — what it
 * returns is its own file's problem, and mocking it is what makes the eligibility rules and the
 * XP arithmetic visible.
 *
 * Expected values are hand-computed in comments.
 *
 * Not covered (pure DOM assembly, no decisions): createModal's styling, the tab injection
 * watcher, renderBreakdownContent's line-by-line layout.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { formatKMB, timeReadable } from '../../utils/formatters.js';

const game = vi.hoisted(() => ({
    buffVersion: 0,
    initClientData: null,
    /** itemHrid → item details, for getItemDetails */
    items: {},
    /** Character skills — the ranking reads the alchemy level to flag under-levelled rows */
    skills: [],
}));

const calculator = vi.hoisted(() => ({
    coinify: vi.fn(),
    decompose: vi.fn(),
    transmute: vi.fn(),
}));

const market = vi.hoisted(() => ({
    /** itemHrid → price */
    prices: {},
    /** itemHrid → bid, for the decompose chain (absent = unpriced) */
    bids: {},
    /** itemHrid → ask, read when the pricing mode sells at the ask (absent = the bid) */
    asks: {},
    /** A pricing mode pinned by withProfitPricingMode while its callback runs */
    override: undefined,
    /** hrids whose quote is a value-map estimate, not a book price */
    estimated: new Set(),
    /** itemHrid → decompose results, one per catalyst/tea candidate */
    candidates: {},
    /** hrid -> the sell-side resolver's {value, needsTax}, for crate contents (absent = null) */
    sellResolved: {},
    /** itemHrid -> the calculator's per-attempt transmute terms, for the retransmute sort (absent = null) */
    attemptTerms: {},
}));

const shop = vi.hoisted(() => ({
    /** itemHrid -> {coins, units}: the coin-only offers getShopCoinOnlyCost reports (absent = not sold for coins) */
    offers: {},
}));

const experience = vi.hoisted(() => ({ totalMultiplier: 1 }));

/** A small live config: values, change listeners and settings-loaded listeners */
const settings = vi.hoisted(() => ({
    values: {
        profitCalc_pricingMode: 'hybrid',
        profitCalc_pricingNaming: false,
        profitCalc_patientTickBuy: false,
        profitCalc_patientTickSell: false,
    },
    changeListeners: {},
    loadedListeners: [],
}));

const marketListeners = vi.hoisted(() => ({ list: [] }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../market/expected-value-calculator.js');
    const mockedalchemyProfitCalculator = await import('../market/alchemy-profit-calculator.js');
    return {
        ...original,
        expectedValueCalculator: () => original.expectedValueCalculator() || mockedexpectedValueCalculator.default,
        alchemyProfitCalculator: () => original.alchemyProfitCalculator() || mockedalchemyProfitCalculator.default,
    };
});

vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (cb) => marketListeners.list.push(cb),
        off: (cb) => {
            marketListeners.list = marketListeners.list.filter((c) => c !== cb);
        },
        // A test sets `marketListeners.recorder` to hand back the reads a ranking makes
        getPrice: (hrid) => ({ ask: market.asks[hrid] ?? null, bid: market.bids[hrid] ?? null }),
        recordPriceReads: () => marketListeners.recorder?.() ?? { keys: new Set(), wide: false, stop: () => {} },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        // 'alchemy_bestItems' and other gates default to on; keys tests care
        // about (the pricing mode, naming and per-side ticks) read back whatever was written.
        getSetting: (key) => (Object.hasOwn(settings.values, key) ? settings.values[key] : key !== 'ironCow_enabled'),
        COLOR_ACCENT: '#abcdef',
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        getPricingModeLabel: (mode) => `label:${mode}`,
        getPricingModeDisplayLabel: (mode) => `label:${mode}`,
        setSetting: (key, value) => {
            settings.values[key] = value;
            for (const cb of settings.changeListeners[key] || []) cb(value);
        },
        setSettingValue: (key, value) => {
            settings.values[key] = value;
            for (const cb of settings.changeListeners[key] || []) cb(value);
        },
        onSettingChange: (key, cb) => {
            (settings.changeListeners[key] ||= []).push(cb);
            return () => {
                settings.changeListeners[key] = settings.changeListeners[key].filter((c) => c !== cb);
            };
        },
        onSettingsLoaded: (cb) => {
            settings.loadedListeners.push(cb);
            return () => {
                settings.loadedListeners = settings.loadedListeners.filter((c) => c !== cb);
            };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => game.initClientData,
        getItemDetails: (hrid) => game.items[hrid] || null,
        getSkills: () => game.skills,
        getEquipment: () => new Map(Object.entries(tooltip.worn)),
        getBuffStateVersion: () => game.buffVersion,
        getCurrentCharacterId: () => store.owner,
        on: (event, cb) => event === 'items_updated' && tooltip.inventoryListeners.push(cb),
        off: (event, cb) => {
            tooltip.inventoryListeners = tooltip.inventoryListeners.filter((c) => c !== cb);
        },
    },
}));

vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculateCoinifyProfit: (...args) => calculator.coinify(...args),
        calculateDecomposeProfit: (...args) => calculator.decompose(...args),
        calculateTransmuteProfit: (...args) => calculator.transmute(...args),
        calculateCandidateResults: (action, itemHrid) => market.candidates[itemHrid] ?? [],
        calculateTransmuteAttemptTerms: (itemHrid) => market.attemptTerms[itemHrid] ?? null,
    },
}));

vi.mock('../../utils/game-lookups.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getShopCoinOnlyCost: (hrid) => shop.offers[hrid] ?? { coins: 0, units: 1 },
}));

vi.mock('../market/expected-value-calculator.js', () => ({
    default: { resolveSellSideValue: (hrid) => market.sellResolved[hrid] ?? null },
}));

vi.mock('../../utils/profit-helpers.js', () => ({ calculatePriceAfterTax: (price) => price * 0.96 }));

vi.mock('../../utils/experience-parser.js', () => ({
    calculateExperienceMultiplier: () => ({ totalMultiplier: experience.totalMultiplier }),
}));

/** The book side a profit mode trades on, as the real getPricingMode maps it */
const modeBasis = (side) => {
    const mode = market.override ?? settings.values.profitCalc_pricingMode;
    if (mode === 'conservative') return side === 'buy' ? 'ask' : 'bid';
    if (mode === 'optimistic') return side === 'buy' ? 'bid' : 'ask';
    return mode === 'patientBuy' ? 'bid' : 'ask';
};
const modeSellPrice = (hrid) =>
    modeBasis('sell') === 'ask' ? (market.asks[hrid] ?? market.bids[hrid]) : market.bids[hrid];

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => market.prices[hrid] ?? null,
    getItemPrices: (hrid) => (market.bids[hrid] != null ? { ask: null, bid: market.bids[hrid] } : null),
    getItemPriceInfo: (hrid) => ({
        price: modeSellPrice(hrid) ?? null,
        source: market.customs?.has(hrid) ? 'custom' : market.bids[hrid] != null ? 'book' : null,
        estimated: market.estimated.has(hrid),
    }),
    isPriceEstimated: (hrid) => market.estimated.has(hrid),
    getModeBookSellPrice: (hrid) => modeSellPrice(hrid) ?? null,
    getPricingMode: (context, side) => modeBasis(side),
    // A pinned mode wins over the player's setting while the callback runs, as the real override does
    withProfitPricingMode: (mode, fn) => {
        const previous = market.override;
        market.override = mode;
        try {
            return fn();
        } finally {
            market.override = previous;
        }
    },
}));

/** What the item tooltip's own functions answer, and what the bag holds, for the own-stock sort */
const tooltip = vi.hoisted(() => ({
    held: {},
    chains: {},
    calls: [],
    envCalls: 0,
    gate: null,
    keepListeners: [],
    inventoryListeners: [],
    worn: {},
    reservationListeners: [],
}));

vi.mock('../market/tooltip-prices.js', () => ({
    default: {
        buildSelfUseEnv: async () => {
            tooltip.envCalls += 1;
            return { env: true };
        },
        selfUseChainFor: async (hrid, env) => {
            tooltip.calls.push({ hrid, env });
            if (tooltip.gate) await tooltip.gate;
            return tooltip.chains[hrid] ?? null;
        },
    },
}));

const yielding = vi.hoisted(() => ({ calls: 0, onYield: null }));
vi.mock('../../utils/panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));
vi.mock('../../utils/yield-to-browser.js', () => ({
    yieldToBrowser: async () => {
        yielding.calls += 1;
        if (yielding.onYield) yielding.onYield();
    },
}));

vi.mock('../market/self-use-wanted.js', () => ({
    // The Lookup tab's figures (alchemy-lookup.js) read these; this file never draws that tab
    isKeptForSelfUse: () => false,
    keptSignature: () => '',
    default: {
        onChange: (cb) => {
            tooltip.keepListeners.push(cb);
            return () => {
                tooltip.keepListeners = tooltip.keepListeners.filter((c) => c !== cb);
            };
        },
    },
}));

vi.mock('../../utils/inventory-reservations.js', () => ({
    effectiveInventory: (hrid) => tooltip.held[hrid] ?? 0,
    onReservationsChanged: (cb) => {
        tooltip.reservationListeners.push(cb);
        return () => {
            tooltip.reservationListeners = tooltip.reservationListeners.filter((c) => c !== cb);
        };
    },
}));

vi.mock('../../utils/asset-manifest.js', () => ({
    default: { getSpriteUrl: async () => 'sprite.svg' },
}));

vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: () => () => {},
}));

// Only the navigation is faked; the tab strip helpers are the real ones, so the return tab is the real tab
vi.mock('../../utils/marketplace-tabs.js', async (importOriginal) => ({
    ...(await importOriginal()),
    navigateToMarketplace: vi.fn(() => true),
}));

/** An in-memory storage: key -> value, with the writes kept in order */
const store = vi.hoisted(() => ({ data: new Map(), writes: [], owner: '1', failReads: false }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (store.data.has(key) ? store.data.get(key) : fallback),
        // null = the read itself failed, as the real tryGet reports it
        tryGet: async (key) =>
            store.failReads ? null : { found: store.data.has(key), value: store.data.get(key) ?? null },
        set: async (key, value, _store, _immediate, options = {}) => {
            const next = options.fold ? options.fold(store.data.get(key), value) : value;
            store.writes.push([key, JSON.parse(JSON.stringify(next))]);
            store.data.set(key, JSON.parse(JSON.stringify(next)));
            return true;
        },
    },
}));

/** The transmute calculator the Lookup tab draws: a stand-in recording what it was asked (it has its own tests) */
const boxSections = vi.hoisted(() => ({ made: [], updates: [] }));
vi.mock('../abilities/book-transmute-section.js', () => ({
    createTransmuteSection: ({ targetHrid, mode }) => {
        const element = document.createElement('div');
        element.setAttribute('data-test-section', targetHrid);
        boxSections.made.push([targetHrid, mode]);
        return {
            element,
            update: (n) => boxSections.updates.push([targetHrid, n]),
            refreshDefaults: () => {},
            figures: () => new Map(),
            choose: () => {},
            dispose: () => {},
        };
    },
    loadOpenPref: async () => false,
}));

const nav = vi.hoisted(() => ({ game: null, opened: [], tabSelected: [], dictionary: [] }));
vi.mock('../../utils/item-navigation.js', () => ({
    getGameObject: () => nav.game,
    openItemDictionary: (hrid) => {
        nav.dictionary.push(hrid);
        return true;
    },
}));
vi.mock('../../utils/alchemy-navigation.js', () => ({
    openAlchemyOnItem: (_game, ctx) => {
        nav.opened.push(ctx);
        return true;
    },
    selectAlchemyTab: async (type) => {
        nav.tabSelected.push(type);
    },
}));

/**
 * The market-volume cap, as a per-item throttle map. The real arithmetic lives
 * in utils/liquidity-cap.js and is tested there; what this file has to prove
 * is the wiring — a capped figure reaches the ranking and the drawn cell, and
 * the marker is never dropped.
 */
const liquidity = vi.hoisted(() => ({
    enabled: true,
    throttleByItem: {},
    calls: [],
    // A call that must not settle until the test releases it, so a test can
    // observe several rows' checks in flight at once instead of only ever one
    // at a time (the mock has no real network delay to make that visible
    // otherwise).
    hang: false,
    pending: [],
    // An item whose check throws, to prove one bad row does not sink the rest
    // of a concurrent sweep.
    failFor: null,
    // Runs inside the mocked prefetch with its progress callback, so a test can drive the count
    prefetchHook: null,
}));

function computeCapResult(goldPerHour, sells) {
    for (const sold of sells || []) {
        const throttle = liquidity.throttleByItem[sold.itemHrid];
        if (throttle !== undefined && throttle < 1) {
            return {
                goldPerHour: goldPerHour * throttle,
                capped: true,
                limit: {
                    kind: 'volume',
                    note: 'limited by market volume (~1/week)',
                    detail: `${sold.name || sold.itemHrid} trades ~1/week, and you are not the only seller.`,
                    itemHrid: sold.itemHrid,
                    throttle,
                },
            };
        }
    }
    return { goldPerHour, capped: false, limit: null };
}

vi.mock('../../utils/liquidity-cap.js', () => ({
    liquidityCapEnabled: () => liquidity.enabled,
    hasMeasuredVolume: () => false,
    cachedItemVolume: () => null,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    sellsFromProfitData: (profitData) =>
        (profitData?.dropRevenues || [])
            .filter((drop) => drop?.itemHrid && !drop.isSelfReturn)
            .map((drop) => ({
                itemHrid: drop.itemHrid,
                name: drop.itemName || null,
                unitsPerHour: drop.dropsPerHour || 0,
            })),
    // The real prefetch just warms market-liquidity.js's own cache, which
    // this mock's capProfitRate never consults (it answers straight out of
    // liquidity.throttleByItem) — a no-op here is faithful to that.
    prefetchLiquidity: async (items, onProgress) => {
        if (liquidity.prefetchHook) await liquidity.prefetchHook(onProgress);
    },
    capProfitRate: async ({ goldPerHour, sells, buys }) => {
        liquidity.calls.push({ goldPerHour, sells, buys });
        const itemHrid = sells?.[0]?.itemHrid;
        if (itemHrid && liquidity.failFor === itemHrid) throw new Error('the pool did not answer in time');
        if (liquidity.hang) {
            return new Promise((resolve) => {
                liquidity.pending.push({ sells, resolve: () => resolve(computeCapResult(goldPerHour, sells)) });
            });
        }
        return computeCapResult(goldPerHour, sells);
    },
    liquidityMarkerHtml: (limit, { compact = false } = {}) =>
        limit ? `<span title="${limit.note} — ${limit.detail}">${compact ? 'vol-capped' : limit.note}</span>` : '',
}));

const { default: bestItems, getAlchemyBaseXP, calcXpPerAction } = await import('./alchemy-best-items.js');

/**
 * Build a profit-calculator result with only the fields the ranking reads.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function profit(overrides = {}) {
    return {
        successRate: 1,
        actionsPerHour: 100,
        profitPerHour: 0,
        winningCatalystHrid: null,
        ...overrides,
    };
}

beforeEach(() => {
    game.initClientData = null;
    market.sellResolved = {};
    game.items = {};
    game.skills = [];
    market.prices = {};
    market.bids = {};
    market.asks = {};
    market.estimated = new Set();
    market.candidates = {};
    market.attemptTerms = {};
    delete settings.values.alchemy_retransmute;
    delete settings.values.actionPanel_craftingPlanGoldPerHour;
    shop.offers = {};
    delete settings.values.alchemy_bestItems_shopPrices;
    delete settings.values.alchemy_bestItems_gearOnly;
    settings.values.profitCalc_pricingMode = 'hybrid';
    settings.values.profitCalc_patientTickBuy = false;
    settings.values.profitCalc_patientTickSell = false;
    settings.values.alchemy_bestItems_sortMode = 'profit';
    // The mock answers true for unknown keys; this one defaults off in the schema
    settings.values.alchemyBestItems_prefillLevelFilter = false;
    settings.values.alchemy_bestItems_retransmute = false;
    experience.totalMultiplier = 1;
    liquidity.throttleByItem = {};
    liquidity.calls = [];
    liquidity.hang = false;
    liquidity.pending = [];
    liquidity.failFor = null;
    liquidity.prefetchHook = null;
    calculator.coinify.mockReset().mockReturnValue(profit());
    calculator.decompose.mockReset().mockReturnValue(profit());
    calculator.transmute.mockReset().mockReturnValue(profit());
});

afterEach(() => {
    // The singleton keeps its selections between openings, which is right for a panel
    bestItems.cachedRankings = {};
    bestItems.sortMode = 'profit';
    bestItems.chainValues.clear();
    bestItems.ownStock.clear();
    tooltip.held = {};
    tooltip.chains = {};
    tooltip.calls = [];
    tooltip.envCalls = 0;
    tooltip.gate = null;
    bestItems.currentType = 'coinify';
    bestItems.profitableOnly = false;
    bestItems.searchQuery = '';
    bestItems.filterProfitMin = null;
    bestItems.filterProfitMax = null;
    bestItems.filterPriceMin = null;
    bestItems.filterPriceMax = null;
    bestItems.filterLevelMax = null;
    bestItems.itemsSpriteUrl = null;
    if (bestItems.modal?.parentNode) bestItems.modal.remove();
    bestItems.modal = null;
    bestItems.disable();
    store.data.clear();
    store.writes = [];
    store.owner = '1';
    store.failReads = false;
    nav.game = null;
    nav.opened = [];
    nav.tabSelected = [];
    document.body.innerHTML = '';
});

describe('getAlchemyBaseXP', () => {
    test('coinify is the item level plus ten', () => {
        expect(getAlchemyBaseXP('coinify', 0)).toBe(10);
        expect(getAlchemyBaseXP('coinify', 65)).toBe(75);
    });

    test('decompose scales harder than coinify', () => {
        // 1.4·level + 14
        expect(getAlchemyBaseXP('decompose', 0)).toBeCloseTo(14, 9);
        expect(getAlchemyBaseXP('decompose', 50)).toBeCloseTo(84, 9);
    });

    test('transmute scales hardest', () => {
        // 1.6·level + 16
        expect(getAlchemyBaseXP('transmute', 0)).toBeCloseTo(16, 9);
        expect(getAlchemyBaseXP('transmute', 50)).toBeCloseTo(96, 9);
    });

    test('the three stay in order at every level', () => {
        for (const level of [1, 10, 40, 100]) {
            const coinify = getAlchemyBaseXP('coinify', level);
            const decompose = getAlchemyBaseXP('decompose', level);
            const transmute = getAlchemyBaseXP('transmute', level);
            expect(decompose).toBeGreaterThan(coinify);
            expect(transmute).toBeGreaterThan(decompose);
        }
    });

    test('an action type it does not know awards nothing', () => {
        // Which is what stops an unrecognised tab quoting a plausible-looking XP rate
        expect(getAlchemyBaseXP('enchant', 50)).toBe(0);
        expect(getAlchemyBaseXP(undefined, 50)).toBe(0);
    });
});

describe('calcXpPerAction', () => {
    test('a guaranteed success awards the full XP', () => {
        // coinify at level 65 → base 75, wisdom ×1 → 75
        expect(calcXpPerAction('coinify', 65, 1)).toBeCloseTo(75, 9);
    });

    test('a failure still awards a tenth', () => {
        expect(calcXpPerAction('coinify', 65, 0)).toBeCloseTo(7.5, 9);
    });

    test('a partial success rate blends the two', () => {
        // 0.6·75 + 0.4·7.5 = 45 + 3 = 48
        expect(calcXpPerAction('coinify', 65, 0.6)).toBeCloseTo(48, 9);
    });

    test('the wisdom multiplier scales both branches', () => {
        experience.totalMultiplier = 1.25;
        // base 75 × 1.25 = 93.75 on success, 9.375 on failure
        // 0.6·93.75 + 0.4·9.375 = 56.25 + 3.75 = 60
        expect(calcXpPerAction('coinify', 65, 0.6)).toBeCloseTo(60, 9);
    });

    test('an unknown action type short-circuits before the wisdom lookup', () => {
        expect(calcXpPerAction('enchant', 65, 1)).toBe(0);
    });

    test('XP rises with the success rate, at every action type', () => {
        for (const type of ['coinify', 'decompose', 'transmute']) {
            expect(calcXpPerAction(type, 40, 0.9)).toBeGreaterThan(calcXpPerAction(type, 40, 0.5));
        }
    });
});

describe('calculateRankings eligibility', () => {
    /**
     * @param {Object} alchemyDetail - the eligibility flags the ranking reads
     * @param {Object} [rest] - name / itemLevel overrides
     */
    const item = (alchemyDetail, rest = {}) => ({ name: 'Item', itemLevel: 10, alchemyDetail, ...rest });

    test('no game data yields no rankings rather than throwing', () => {
        game.initClientData = null;
        expect(bestItems.calculateRankings('coinify')).toEqual([]);

        game.initClientData = {};
        expect(bestItems.calculateRankings('coinify')).toEqual([]);
    });

    test('items with no alchemyDetail at all are skipped', () => {
        game.initClientData = {
            itemDetailMap: {
                '/items/coin': { name: 'Coin', itemLevel: 0 },
                '/items/cheese': item({ isCoinifiable: true }),
            },
        };

        const rankings = bestItems.calculateRankings('coinify');
        expect(rankings.map((r) => r.itemHrid)).toEqual(['/items/cheese']);
    });

    test('each action type reads its own eligibility flag', () => {
        game.initClientData = {
            itemDetailMap: {
                '/items/a': item({ isCoinifiable: true }),
                '/items/b': item({ decomposeItems: [{ itemHrid: '/items/x', count: 1 }] }),
                '/items/c': item({ transmuteDropTable: [{ itemHrid: '/items/y' }] }),
            },
        };

        expect(bestItems.calculateRankings('coinify').map((r) => r.itemHrid)).toEqual(['/items/a']);
        expect(bestItems.calculateRankings('decompose').map((r) => r.itemHrid)).toEqual(['/items/b']);
        expect(bestItems.calculateRankings('transmute').map((r) => r.itemHrid)).toEqual(['/items/c']);
    });

    test('an item eligible for two actions appears under both', () => {
        game.initClientData = {
            itemDetailMap: {
                '/items/both': item({ isCoinifiable: true, decomposeItems: [{ itemHrid: '/items/x' }] }),
            },
        };

        expect(bestItems.calculateRankings('coinify')).toHaveLength(1);
        expect(bestItems.calculateRankings('decompose')).toHaveLength(1);
        expect(bestItems.calculateRankings('transmute')).toHaveLength(0);
    });

    test('coinify and decompose are asked about the unenhanced item; transmute takes no level', () => {
        // Ranking every enhancement level would be a different table; +0 is what is comparable
        game.initClientData = {
            itemDetailMap: {
                '/items/a': item({ isCoinifiable: true }),
                '/items/b': item({ decomposeItems: [], transmuteDropTable: null }),
            },
        };
        game.initClientData.itemDetailMap['/items/b'].alchemyDetail.decomposeItems = [{ itemHrid: '/items/x' }];

        bestItems.calculateRankings('coinify');
        expect(calculator.coinify).toHaveBeenCalledWith(
            '/items/a',
            0,
            false,
            null,
            expect.any(Object),
            null,
            expect.any(Function)
        );

        bestItems.calculateRankings('decompose');
        expect(calculator.decompose).toHaveBeenCalledWith(
            '/items/b',
            0,
            false,
            null,
            expect.any(Object),
            null,
            expect.any(Function)
        );
    });

    test('transmute is asked with the hrid and the sweep context and no level', () => {
        game.initClientData = {
            itemDetailMap: { '/items/c': item({ transmuteDropTable: [{ itemHrid: '/items/y' }] }) },
        };

        bestItems.calculateRankings('transmute');
        expect(calculator.transmute).toHaveBeenCalledWith(
            '/items/c',
            false,
            null,
            null,
            expect.any(Object),
            0,
            expect.any(Function)
        );
    });

    test('an item the calculator throws on is dropped, not allowed to sink the table', () => {
        // One unpriceable item used to take the whole ranking down with it
        game.initClientData = {
            itemDetailMap: {
                '/items/bad': item({ isCoinifiable: true }, { name: 'Bad' }),
                '/items/good': item({ isCoinifiable: true }, { name: 'Good' }),
            },
        };
        calculator.coinify.mockImplementation((hrid) => {
            if (hrid === '/items/bad') throw new Error('no price');
            return profit();
        });

        expect(bestItems.calculateRankings('coinify').map((r) => r.name)).toEqual(['Good']);
    });

    test('an item the calculator declines to price is dropped too', () => {
        game.initClientData = {
            itemDetailMap: {
                '/items/null': item({ isCoinifiable: true }, { name: 'Null' }),
                '/items/good': item({ isCoinifiable: true }, { name: 'Good' }),
            },
        };
        calculator.coinify.mockImplementation((hrid) => (hrid === '/items/null' ? null : profit()));

        expect(bestItems.calculateRankings('coinify').map((r) => r.name)).toEqual(['Good']);
    });
});

describe('calculateRankings row shaping', () => {
    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese', itemLevel: 65, alchemyDetail: { isCoinifiable: true } },
            },
        };
    });

    test('XP per hour is the expected XP per action times the action rate', () => {
        // level 65 coinify → base 75; success 0.6 → 0.6·75 + 0.4·7.5 = 48 XP/action
        // 250 actions/hr → 12,000 XP/hr
        calculator.coinify.mockReturnValue(profit({ successRate: 0.6, actionsPerHour: 250 }));

        const [row] = bestItems.calculateRankings('coinify');
        expect(row.xpPerHour).toBeCloseTo(12_000, 6);
    });

    test('the calculator’s profit and catalyst pass straight through', () => {
        calculator.coinify.mockReturnValue(
            profit({ profitPerHour: 123_456, winningCatalystHrid: '/items/prime_catalyst' })
        );

        const [row] = bestItems.calculateRankings('coinify');
        expect(row.profitPerHour).toBe(123_456);
        expect(row.catalyst).toBe('/items/prime_catalyst');
        expect(row.profitData).toBe(calculator.coinify.mock.results[0].value);
    });

    test('no winning catalyst becomes an explicit null, not undefined', () => {
        // The table branches on it to decide between an icon and an em dash
        calculator.coinify.mockReturnValue(profit({ winningCatalystHrid: undefined }));

        expect(bestItems.calculateRankings('coinify')[0].catalyst).toBeNull();
    });

    test('the item price is quoted at the buy side, since that is what a run costs', () => {
        market.prices['/items/cheese'] = 4200;

        expect(bestItems.calculateRankings('coinify')[0].itemPrice).toBe(4200);
    });

    test('an unpriced item shows zero rather than null', () => {
        expect(bestItems.calculateRankings('coinify')[0].itemPrice).toBe(0);
    });

    test('an item with no declared level earns level-0 experience, as on the action panel', () => {
        game.initClientData.itemDetailMap['/items/cheese'].itemLevel = undefined;
        calculator.coinify.mockReturnValue(profit({ successRate: 1, actionsPerHour: 1 }));

        const [row] = bestItems.calculateRankings('coinify');
        expect(row.itemLevel).toBe(1);
        // level 0 coinify → base 10, full success, ×1 wisdom, 1 action/hr
        expect(row.xpPerHour).toBeCloseTo(10, 9);
    });
});

describe('renderTable filtering and sorting', () => {
    /**
     * Put a ready-made ranking into the panel and draw it.
     * @param {Array} rows
     */
    function render(rows) {
        bestItems.createModal();
        bestItems.currentType = 'coinify';
        bestItems.cachedRankings.coinify = rows;
        bestItems.renderTable();
    }

    /** @returns {string[]} item names in the order they were drawn */
    function drawnNames() {
        return Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent ?? '');
    }

    const row = (name, profitPerHour, xpPerHour, itemPrice = 0) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice,
        profitPerHour,
        xpPerHour,
        catalyst: null,
        profitData: null,
    });

    test('a row with an unpriced output says so, as the action panel does', () => {
        const partial = { ...row('partial', 100, 0), profitData: { unpricedOutputs: ['/items/labyrinth_token'] } };
        const full = { ...row('full', 50, 0), profitData: { unpricedOutputs: [] } };
        render([partial, full]);

        const markers = bestItems.modal.querySelectorAll('[data-mwi-unpriced]');
        expect(markers).toHaveLength(1);
        expect(markers[0].title).toContain('No market price for /items/labyrinth_token');
        expect(markers[0].closest('tr').children[1].textContent).toBe('partial');
    });

    test('the default sort is profit descending', () => {
        render([row('low', 100, 0), row('high', 900, 0), row('mid', 500, 0)]);

        expect(drawnNames()).toEqual(['high', 'mid', 'low']);
    });

    test('XP breaks a profit tie, and profit breaks an XP tie', () => {
        // Otherwise two zero-profit items sort by object order, which is the map's, which is
        // whatever the game shipped
        render([row('a', 0, 10), row('b', 0, 90)]);
        expect(drawnNames()).toEqual(['b', 'a']);

        bestItems.sortMode = 'xp';
        bestItems.cachedRankings.coinify = [row('a', 10, 0), row('b', 90, 0)];
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['b', 'a']);
    });

    test('switching to the XP sort reorders by XP', () => {
        render([row('rich', 900, 10), row('wise', 100, 900)]);
        expect(drawnNames()).toEqual(['rich', 'wise']);

        bestItems.sortMode = 'xp';
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['wise', 'rich']);
    });

    test('the profitable-only filter drops zero and negative rows', () => {
        render([row('gain', 10, 0), row('flat', 0, 0), row('loss', -10, 0)]);
        expect(drawnNames()).toHaveLength(3);

        bestItems.profitableOnly = true;
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['gain']);
    });

    test('search matches anywhere in the name, case-insensitively', () => {
        render([row('Blue Cheese', 30, 0), row('Cheddar', 20, 0), row('Bread', 10, 0)]);

        bestItems.searchQuery = 'chee';
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['Blue Cheese']);

        bestItems.searchQuery = 'e';
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['Blue Cheese', 'Cheddar', 'Bread']);
    });

    test('the profit range filter is inclusive at both ends', () => {
        render([row('a', 100, 0), row('b', 500, 0), row('c', 900, 0)]);

        bestItems.filterProfitMin = 100;
        bestItems.filterProfitMax = 500;
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['b', 'a']);
    });

    test('the price range filter reads the item price, not the profit', () => {
        render([row('cheap', 900, 0, 10), row('dear', 100, 0, 10_000)]);

        bestItems.filterPriceMax = 100;
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['cheap']);

        bestItems.filterPriceMax = null;
        bestItems.filterPriceMin = 1000;
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['dear']);
    });

    test('filters stack rather than replacing one another', () => {
        render([row('a', 900, 0, 10), row('b', 900, 0, 10_000), row('c', 50, 0, 10)]);

        bestItems.filterProfitMin = 500;
        bestItems.filterPriceMax = 100;
        bestItems.renderTable();
        expect(drawnNames()).toEqual(['a']);
    });

    test('a filter that matches nothing says so instead of drawing an empty table', () => {
        render([row('a', 10, 0)]);

        bestItems.searchQuery = 'nothing here';
        bestItems.renderTable();
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).toContain('No eligible items found');
        expect(bestItems.modal.querySelector('tbody')).toBeNull();
    });

    test('the table caps at a hundred rows and says how many were held back', () => {
        render(Array.from({ length: 137 }, (_, i) => row(`item${i}`, 1000 - i, 0)));

        expect(drawnNames()).toHaveLength(100);
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).toContain(
            'Showing top 100 of 137 items'
        );
    });

    test('the cap counts filtered rows, not the whole ranking', () => {
        render(Array.from({ length: 137 }, (_, i) => row(`item${i}`, i < 20 ? 1000 : -1, 0)));

        bestItems.profitableOnly = true;
        bestItems.renderTable();
        expect(drawnNames()).toHaveLength(20);
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).not.toContain('Showing top');
    });

    test('rendering does not mutate the cached ranking it was handed', () => {
        // The sort is on a copy; sorting in place would make the cache order depend on which
        // sort mode happened to be selected last
        const rows = [row('low', 100, 0), row('high', 900, 0)];
        render(rows);

        expect(rows.map((r) => r.name)).toEqual(['low', 'high']);
    });

    test('drawing before the panel exists is a no-op, not a crash', () => {
        bestItems.modal = null;
        expect(() => bestItems.renderTable()).not.toThrow();
    });
});

describe('the market-volume cap on the ranking', () => {
    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: {
                '/items/charm': { name: 'Charm', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
                '/items/cheese': { name: 'Cheese', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            },
        };
        calculator.coinify.mockImplementation((hrid) =>
            hrid === '/items/charm'
                ? profit({
                      profitPerHour: 1_000_000_000,
                      dropRevenues: [
                          { itemHrid: '/items/charm', itemName: 'Charm', dropsPerHour: 10, isSelfReturn: true },
                          { itemHrid: '/items/essence', itemName: 'Tailoring Essence', dropsPerHour: 500 },
                      ],
                  })
                : profit({
                      profitPerHour: 500_000,
                      dropRevenues: [{ itemHrid: '/items/milk', itemName: 'Milk', dropsPerHour: 400 }],
                  })
        );
    });

    /** Rank, bound and draw, the way openModal does */
    async function draw() {
        bestItems.cachedRankings.coinify = await bestItems.withLiquidityCaps(bestItems.calculateRankings('coinify'));
        bestItems.createModal();
        bestItems.currentType = 'coinify';
        bestItems.renderTable();
    }

    /** @returns {Array<Element>} the drawn body rows */
    const drawnRows = () => Array.from(bestItems.modal.querySelectorAll('tbody tr'));

    test('a thin-market row is ranked at its capped figure, below an honest one', async () => {
        // 1B/hr through an essence the market takes 1/10,000th of → 100K,
        // which must now lose to the 500K cheese
        liquidity.throttleByItem['/items/essence'] = 0.0001;

        await draw();

        const names = drawnRows().map((tr) => tr.children[1].textContent);
        expect(names).toEqual(['Cheese', 'Charm']);
        // The capped figure is what the cell shows — 1B × 0.0001 = 100K
        expect(drawnRows()[1].children[4].textContent).toContain('100.0K');
    });

    test('and the drawn cell carries the marker, tooltip naming the limiting item', async () => {
        liquidity.throttleByItem['/items/essence'] = 0.0001;

        await draw();

        const cappedCell = drawnRows()[1].children[4];
        expect(cappedCell.innerHTML).toContain('vol-capped');
        expect(cappedCell.querySelector('span[title]').title).toContain('limited by market volume (~1/week)');
        expect(cappedCell.querySelector('span[title]').title).toContain('Tailoring Essence');

        // The liquid row is not accused of anything
        expect(drawnRows()[0].children[4].innerHTML).not.toContain('vol-capped');
    });

    test('the raw figure survives on the row for anything that wants to say both', async () => {
        liquidity.throttleByItem['/items/essence'] = 0.0001;

        const bounded = await bestItems.withLiquidityCaps(bestItems.calculateRankings('coinify'));
        const charm = bounded.find((row) => row.itemHrid === '/items/charm');

        expect(charm.profitPerHour).toBeCloseTo(100_000, 6);
        expect(charm.uncappedProfitPerHour).toBe(1_000_000_000);
        expect(charm.liquidityLimit.itemHrid).toBe('/items/essence');
    });

    test('a liquid market leaves the ranking exactly as calculated, unmarked', async () => {
        await draw();

        const names = drawnRows().map((tr) => tr.children[1].textContent);
        expect(names).toEqual(['Charm', 'Cheese']);
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').innerHTML).not.toContain('vol-capped');
    });

    test('the rows the ranking module handed over are never edited in place', async () => {
        liquidity.throttleByItem['/items/essence'] = 0.0001;

        const raw = bestItems.calculateRankings('coinify');
        await bestItems.withLiquidityCaps(raw);

        expect(raw.find((row) => row.itemHrid === '/items/charm').profitPerHour).toBe(1_000_000_000);
    });
});

describe('the volume cap’s buying side', () => {
    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: { '/items/orb': { name: 'Orb', itemLevel: 10, alchemyDetail: { isCoinifiable: true } } },
        };
        game.items = { '/items/orb': { name: 'Orb', isTradable: true } };
        calculator.coinify.mockReturnValue(
            profit({
                profitPerHour: 5000,
                requirementCosts: [{ itemHrid: '/items/orb', count: 1 }],
                dropRevenues: [{ itemHrid: '/items/coin', dropsPerHour: 5000 }],
            })
        );
    });

    test('a coinify, which sells nothing, is still asked about what it buys', async () => {
        const [row] = await bestItems.withLiquidityCaps(bestItems.calculateRankings('coinify'));

        expect(liquidity.calls[0].buys).toEqual([
            expect.objectContaining({ itemHrid: '/items/orb', unitsPerHour: 100, held: 0 }),
        ]);
        expect(row.volumeCheck.items).toEqual(['/items/orb']);
    });

    test('stock bought while the table is open moves what the last ranking read', () => {
        const rows = bestItems.calculateRankings('coinify');
        const before = bestItems.heldSignature(rows);
        tooltip.held['/items/orb'] = 1200;
        expect(bestItems.heldSignature(rows)).not.toBe(before);
        delete tooltip.held['/items/orb'];
    });
});

describe('loadRankings — painting early, resolving the caps in the background', () => {
    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: {
                '/items/charm': { name: 'Charm', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
                '/items/cheese': { name: 'Cheese', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            },
        };
        calculator.coinify.mockImplementation((hrid) =>
            hrid === '/items/charm'
                ? profit({
                      profitPerHour: 1_000_000_000,
                      dropRevenues: [{ itemHrid: '/items/essence', itemName: 'Tailoring Essence', dropsPerHour: 500 }],
                  })
                : profit({
                      profitPerHour: 500_000,
                      dropRevenues: [{ itemHrid: '/items/milk', itemName: 'Milk', dropsPerHour: 400 }],
                  })
        );
    });

    /** Open the modal the way openModal does, without the async sprite lookup */
    function openOn(type) {
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = type;
    }

    test('the raw ranking paints immediately, every row marked pending rather than blank', () => {
        openOn('coinify');

        bestItems.loadRankings('coinify');

        // Nothing has been awaited yet — this is what is on screen the instant
        // loadRankings returns, before any liquidity check has answered
        const rows = bestItems.cachedRankings.coinify;
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => row.capPending)).toBe(true);
        // The true uncapped figure, never a zero standing in for "not known yet"
        expect(rows.find((row) => row.itemHrid === '/items/charm').profitPerHour).toBe(1_000_000_000);

        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).toContain('checking…');
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').innerHTML).not.toContain('vol-capped');
    });

    test('a pending row settles to its capped figure once the check resolves, and the table repaints', async () => {
        liquidity.throttleByItem['/items/essence'] = 0.0001;
        openOn('coinify');

        await bestItems.loadRankings('coinify');

        const charm = bestItems.cachedRankings.coinify.find((row) => row.itemHrid === '/items/charm');
        expect(charm.capPending).toBeUndefined();
        expect(charm.profitPerHour).toBeCloseTo(100_000, 6);
        expect(charm.liquidityLimit.itemHrid).toBe('/items/essence');

        const cell = Array.from(bestItems.modal.querySelectorAll('tbody tr')).find((tr) =>
            tr.textContent.includes('Charm')
        ).children[4];
        expect(cell.innerHTML).toContain('vol-capped');
        expect(cell.innerHTML).not.toContain('checking…');
    });

    test('a volume-capped row nobody buys from stays under the rest, with both marks', async () => {
        liquidity.throttleByItem['/items/essence'] = 0.01;
        market.asks = { '/items/essence': 1000, '/items/milk': 1000 };
        market.bids = { '/items/essence': 100, '/items/milk': 900 };
        openOn('coinify');
        await bestItems.loadRankings('coinify');

        const rows = [...bestItems.modal.querySelectorAll('[data-mwi-best-table] tbody tr')];
        expect(rows.map((tr) => tr.children[1].textContent)).toEqual(['Cheese', 'Charm']);
        const charm = bestItems.cachedRankings.coinify.find((row) => row.itemHrid === '/items/charm');
        // Still the richer after its cap
        expect(charm.profitPerHour).toBeCloseTo(10_000_000, 6);
        expect(rows[1].children[4].innerHTML).toContain('vol-capped');
        expect(rows[1].children[4].textContent).toContain('buyers pay 500/unit');
    });

    test('every row’s check is outstanding at once, not one row blocking the next', async () => {
        liquidity.hang = true;
        openOn('coinify');

        const loadPromise = bestItems.loadRankings('coinify');

        // Let the synchronous fan-out finish starting its first wave before we look.
        await Promise.resolve();
        await Promise.resolve();

        expect(liquidity.pending.length).toBe(2);

        liquidity.pending.forEach((entry) => entry.resolve());
        liquidity.pending = [];
        liquidity.hang = false;
        await loadPromise;
    });

    test('one row’s check failing does not stop the other from settling', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        liquidity.failFor = '/items/essence';
        openOn('coinify');

        await bestItems.loadRankings('coinify');

        const rows = bestItems.cachedRankings.coinify;
        const charm = rows.find((row) => row.itemHrid === '/items/charm');
        const cheese = rows.find((row) => row.itemHrid === '/items/cheese');

        // The failing row keeps its raw, unbounded figure rather than the whole
        // sweep aborting
        expect(charm.profitPerHour).toBe(1_000_000_000);
        expect(charm.capPending).toBeUndefined();
        expect(cheese.profitPerHour).toBe(500_000);

        vi.restoreAllMocks();
    });

    test('a sweep that rejects outright settles the rows unbounded instead of leaving them checking', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        openOn('coinify');
        const withCapsSpy = vi.spyOn(bestItems, 'withLiquidityCaps').mockRejectedValueOnce(new Error('no volume'));

        await bestItems.loadRankings('coinify');

        const rows = bestItems.cachedRankings.coinify;
        expect(rows).toHaveLength(2);
        expect(rows.some((row) => row.capPending)).toBe(false);
        expect(rows.find((row) => row.itemHrid === '/items/charm').profitPerHour).toBe(1_000_000_000);
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).not.toContain('checking…');

        withCapsSpy.mockRestore();
        vi.restoreAllMocks();
    });

    test('a stale sweep for the same type settling late does not clobber a newer one', async () => {
        openOn('coinify');

        let resolveFirst;
        const withCapsSpy = vi
            .spyOn(bestItems, 'withLiquidityCaps')
            .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)));

        // A first sweep starts and hangs (the modal was opened, say)
        const firstLoad = bestItems.loadRankings('coinify');

        // The type is reopened before the first sweep answers — the second
        // sweep replaces the cached array and finishes first
        withCapsSpy.mockImplementationOnce(async () => [{ itemHrid: '/items/second', profitPerHour: 999 }]);
        await bestItems.loadRankings('coinify');
        const settled = bestItems.cachedRankings.coinify;
        expect(settled).toMatchObject([{ itemHrid: '/items/second', profitPerHour: 999 }]);

        // The first, now-stale sweep finally resolves — it must not overwrite
        // the second sweep's already-settled result
        resolveFirst([{ itemHrid: '/items/stale', profitPerHour: 1 }]);
        await firstLoad;

        expect(bestItems.cachedRankings.coinify).toBe(settled);
        withCapsSpy.mockRestore();
    });
});

describe('loadRankings — the market-volume sweep shows how far it has got', () => {
    const progressText = () => bestItems.modal.querySelector('[data-mwi-check-progress]').textContent;
    const progressShown = () => bestItems.modal.querySelector('[data-mwi-check-progress]').style.display !== 'none';

    beforeEach(() => {
        vi.useFakeTimers();
        game.initClientData = {
            itemDetailMap: {
                '/items/charm': { name: 'Charm', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            },
        };
        calculator.coinify.mockReturnValue(
            profit({
                profitPerHour: 1000,
                dropRevenues: [{ itemHrid: '/items/essence', itemName: 'Essence', dropsPerHour: 5 }],
            })
        );
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'coinify';
    });

    afterEach(() => {
        bestItems.endCheckProgress(null);
        vi.useRealTimers();
    });

    /** A prefetch that waits on gates the test opens one at a time */
    function gatedPrefetch() {
        const gate = { report: null, finish: null };
        liquidity.prefetchHook = (onProgress) =>
            new Promise((resolve) => {
                gate.report = onProgress;
                gate.finish = resolve;
                onProgress(0, 340);
            });
        return gate;
    }

    test('the count appears and advances while the sweep runs, then clears on success', async () => {
        const gate = gatedPrefetch();
        const load = bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 0 / 340');

        gate.report(120, 340);
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 120 / 340');

        gate.finish();
        await load;
        expect(progressText()).toBe('');
        expect(progressShown()).toBe(false);
    });

    test('writes are throttled: a burst of reports makes one write with the latest figure', async () => {
        const gate = gatedPrefetch();
        const load = bestItems.loadRankings('coinify');
        for (let i = 1; i <= 50; i++) gate.report(i, 340);
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 50 / 340');
        gate.finish();
        await load;
    });

    test('a sweep that finishes at once never shows a count', async () => {
        liquidity.prefetchHook = async (onProgress) => {
            onProgress(0, 3);
            onProgress(3, 3);
        };
        await bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(1000);
        expect(progressText()).toBe('');
        expect(progressShown()).toBe(false);
    });

    test('the count clears when the sweep rejects outright', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        let rejectSweep;
        const spy = vi.spyOn(bestItems, 'withLiquidityCaps').mockImplementationOnce((raw, onProgress) => {
            onProgress(40, 340);
            return new Promise((resolve, reject) => (rejectSweep = reject));
        });
        const load = bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 40 / 340');

        rejectSweep(new Error('no volume'));
        await load;
        expect(progressText()).toBe('');
        expect(progressShown()).toBe(false);
        expect(bestItems.cachedRankings.coinify.some((row) => row.capPending)).toBe(false);
        spy.mockRestore();
        vi.restoreAllMocks();
    });

    test('a superseded sweep never writes its count over the newer one', async () => {
        const first = gatedPrefetch();
        const firstLoad = bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 0 / 340');

        const second = gatedPrefetch();
        const secondLoad = bestItems.loadRankings('coinify');
        expect(progressShown()).toBe(false);

        first.report(300, 340);
        second.report(7, 20);
        await vi.advanceTimersByTimeAsync(250);
        expect(progressText()).toBe('Checking market volume… 7 / 20');

        // The old sweep settling must not clear the newer one's count
        first.finish();
        await firstLoad;
        expect(progressText()).toBe('Checking market volume… 7 / 20');

        second.finish();
        await secondLoad;
        expect(progressText()).toBe('');
    });

    test('switching type mid-sweep and closing the modal both clear the count', async () => {
        const gate = gatedPrefetch();
        const load = bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(250);
        expect(progressShown()).toBe(true);

        bestItems.closeModal();
        expect(progressShown()).toBe(false);
        gate.report(5, 340);
        await vi.advanceTimersByTimeAsync(500);
        expect(progressText()).toBe('');
        gate.finish();
        await load;
    });

    test('switching to another type replaces the count', async () => {
        const gate = gatedPrefetch();
        const load = bestItems.loadRankings('coinify');
        await vi.advanceTimersByTimeAsync(250);
        expect(progressShown()).toBe(true);

        liquidity.prefetchHook = async () => {};
        bestItems.currentType = 'decompose';
        await bestItems.loadRankings('decompose');
        expect(progressShown()).toBe(false);
        gate.report(9, 340);
        await vi.advanceTimersByTimeAsync(500);
        expect(progressText()).toBe('');
        gate.finish();
        await load;
    });
});

describe('the Buy / Sell pricing dropdowns in the modal header', () => {
    beforeEach(() => {
        settings.values = {
            profitCalc_pricingMode: 'hybrid',
            profitCalc_pricingNaming: false,
            profitCalc_patientTickBuy: false,
            profitCalc_patientTickSell: false,
            alchemyBestItems_prefillLevelFilter: false,
        };
        settings.changeListeners = {};
        settings.loadedListeners = [];
        game.initClientData = {
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            },
        };
        // The calculator reads the pricing mode live; so does this stand-in
        calculator.coinify.mockImplementation(() =>
            profit({ profitPerHour: settings.values.profitCalc_pricingMode === 'hybrid' ? 1000 : 7000 })
        );
        bestItems.initialize();
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'coinify';
    });

    afterEach(() => {
        bestItems.disable();
    });

    const buySelect = () => bestItems.modal.querySelector('[data-mwi-best-pricing-buy]');
    const sellSelect = () => bestItems.modal.querySelector('[data-mwi-best-pricing-sell]');
    const selectedText = (select) => select.options[select.selectedIndex].textContent;
    const profitCell = () => bestItems.modal.querySelector('tbody tr').children[4].textContent;
    const PRICING_KEYS = [
        'profitCalc_pricingMode',
        'profitCalc_pricingNaming',
        'profitCalc_patientTickBuy',
        'profitCalc_patientTickSell',
    ];
    const AUTO_FILL_KEYS = ['fillMarketOrderPrice', 'market_autoFillBuyStrategy', 'market_autoFillSellStrategy'];

    /** Pick an option the way a player does */
    function choose(select, choice) {
        select.value = choice;
        select.dispatchEvent(new Event('change'));
    }

    /** A write made somewhere else (the Settings panel, the skill toolbar) */
    function writeElsewhere(key, value) {
        settings.values[key] = value;
        for (const cb of settings.changeListeners[key] || []) cb(value);
    }

    test('the header carries Buy and Sell dropdowns in place of the Mode and +1 tick buttons', () => {
        expect(bestItems.modal.querySelector('[data-mwi-best-mode-btn]')).toBeNull();
        expect(bestItems.modal.querySelector('[data-mwi-best-tick-btn]')).toBeNull();

        expect(buySelect().tagName).toBe('SELECT');
        expect(sellSelect().tagName).toBe('SELECT');
        expect(buySelect().nextElementSibling).toBe(sellSelect());
        // Styled like the header's other controls: same radius and font size
        expect(buySelect().style.borderRadius).toBe('4px');
        expect(buySelect().style.fontSize).toBe('0.75rem');

        // hybrid: instant buys, patient sells, in the Ask/Bid naming
        expect(buySelect().value).toBe('instant');
        expect(sellSelect().value).toBe('patient');
        expect(Array.from(buySelect().options).map((o) => o.textContent)).toEqual([
            'Buy: Ask (instant)',
            'Buy: Bid (patient)',
            'Buy: Bid +1 (patient)',
        ]);
        expect(Array.from(sellSelect().options).map((o) => o.textContent)).toEqual([
            'Sell: Bid (instant)',
            'Sell: Ask (patient)',
            'Sell: Ask −1 (patient)',
        ]);
    });

    test('the dropdowns stay hidden while folded, and are not offered in Iron Cow Mode', () => {
        const shown = () => [buySelect(), sellSelect()].map((select) => select.style.display);
        bestItems.minimizeCtl.button.click();
        writeElsewhere('profitCalc_pricingMode', 'optimistic');
        expect(shown()).toEqual(['none', 'none']);

        bestItems.minimizeCtl.button.click();
        expect(shown()).toEqual(['', '']);

        writeElsewhere('ironCow_enabled', true);
        expect(shown()).toEqual(['none', 'none']);
    });

    test('a choice writes the mode and tick, and re-ranks once', async () => {
        await bestItems.loadRankings('coinify');
        expect(profitCell()).toContain('1.0K');
        const loadSpy = vi.spyOn(bestItems, 'loadRankings');

        // Instant → Patient +1 writes the mode and the tick, each with a listener
        choose(buySelect(), 'patientTick');

        expect(settings.values.profitCalc_pricingMode).toBe('optimistic');
        expect(settings.values.profitCalc_patientTickBuy).toBe(true);
        expect(settings.values.profitCalc_patientTickSell).toBe(false);
        expect(loadSpy).toHaveBeenCalledTimes(1);
        expect(profitCell()).toContain('7.0K');
        expect(buySelect().value).toBe('patientTick');
        loadSpy.mockRestore();
    });

    test('every Buy × Sell combination lands on the right settings', () => {
        const MODE_FOR = {
            instant: { instant: 'conservative', patient: 'hybrid', patientTick: 'hybrid' },
            patient: { instant: 'patientBuy', patient: 'optimistic', patientTick: 'optimistic' },
            patientTick: { instant: 'patientBuy', patient: 'optimistic', patientTick: 'optimistic' },
        };
        for (const buy of ['instant', 'patient', 'patientTick']) {
            for (const sell of ['instant', 'patient', 'patientTick']) {
                choose(buySelect(), buy);
                choose(sellSelect(), sell);

                expect(settings.values.profitCalc_pricingMode).toBe(MODE_FOR[buy][sell]);
                expect(settings.values.profitCalc_patientTickBuy).toBe(buy === 'patientTick');
                expect(settings.values.profitCalc_patientTickSell).toBe(sell === 'patientTick');
                expect(buySelect().value).toBe(buy);
                expect(sellSelect().value).toBe(sell);
            }
        }
    });

    test('an external change (Settings, or the skill toolbar) resyncs both dropdowns', () => {
        writeElsewhere('profitCalc_pricingMode', 'patientBuy');
        expect(buySelect().value).toBe('patient');
        expect(sellSelect().value).toBe('instant');

        writeElsewhere('profitCalc_patientTickBuy', true);
        expect(buySelect().value).toBe('patientTick');
    });

    test('a naming change retexts both dropdowns', () => {
        writeElsewhere('profitCalc_pricingNaming', true);

        expect(selectedText(buySelect())).toBe('Buy: Instant (ask)');
        expect(selectedText(sellSelect())).toBe('Sell: Patient (ask)');
    });

    test('changing the setting while open re-ranks the rows and resyncs the dropdowns', async () => {
        await bestItems.loadRankings('coinify');
        expect(profitCell()).toContain('1.0K');

        writeElsewhere('profitCalc_pricingMode', 'conservative');

        expect(sellSelect().value).toBe('instant');
        expect(profitCell()).toContain('7.0K');
    });

    test('a character switch reloading settings re-ranks and resyncs too', async () => {
        await bestItems.loadRankings('coinify');
        settings.values.profitCalc_pricingMode = 'optimistic';
        settings.values.profitCalc_patientTickSell = true;
        for (const cb of settings.loadedListeners) cb();

        expect(buySelect().value).toBe('patient');
        expect(sellSelect().value).toBe('patientTick');
        expect(profitCell()).toContain('7.0K');
    });

    test('a closed modal only drops its cache, it does not re-rank', () => {
        bestItems.cachedRankings.coinify = [{ itemHrid: '/items/old' }];
        bestItems.modal.style.display = 'none';
        calculator.coinify.mockClear();

        writeElsewhere('profitCalc_pricingMode', 'conservative');

        expect(bestItems.cachedRankings).toEqual({});
        expect(calculator.coinify).not.toHaveBeenCalled();
    });

    test('an auto-fill strategy change updates the tooltips live, without re-ranking', async () => {
        settings.values.profitCalc_pricingMode = 'optimistic';
        settings.values.market_autoFillSellStrategy = 'match';
        writeElsewhere('profitCalc_patientTickSell', true);
        await bestItems.loadRankings('coinify');
        expect(sellSelect().title).toMatch(/assumes ask −1, but your listing auto-fill doesn't undercut/);
        calculator.coinify.mockClear();

        writeElsewhere('market_autoFillSellStrategy', 'undercut');
        expect(sellSelect().title).not.toMatch(/auto-fill/);

        writeElsewhere('market_autoFillBuyStrategy', 'outbid');
        expect(buySelect().title).toMatch(/outbids by 1, but profit assumes the plain bid/);

        expect(calculator.coinify).not.toHaveBeenCalled();
        expect(settings.values.profitCalc_patientTickBuy).toBe(false);
    });

    test('every listener is removed on disable', () => {
        for (const key of [...PRICING_KEYS, ...AUTO_FILL_KEYS]) {
            expect(settings.changeListeners[key]).toHaveLength(1);
        }
        expect(settings.loadedListeners).toHaveLength(1);

        bestItems.disable();

        for (const key of [...PRICING_KEYS, ...AUTO_FILL_KEYS]) {
            expect(settings.changeListeners[key]).toHaveLength(0);
        }
        expect(settings.loadedListeners).toHaveLength(0);
    });

    test('initializing twice does not stack listeners', () => {
        bestItems.disable();
        bestItems.initialize();
        bestItems.disable();
        bestItems.initialize();

        expect(settings.changeListeners.profitCalc_pricingMode).toHaveLength(1);
    });
});

describe('detectAlchemyType', () => {
    /**
     * @param {string} label - text of the selected tab
     */
    function selectTab(label) {
        document.body.innerHTML = `
            <div class="AlchemyPanel_tabsComponentContainer__x1">
                <div role="tab" aria-selected="false">Other</div>
                <div role="tab" aria-selected="true">${label}</div>
            </div>`;
    }

    test('it reads the selected tab', () => {
        selectTab('Decompose');
        expect(bestItems.detectAlchemyType()).toBe('decompose');

        selectTab('Transmute');
        expect(bestItems.detectAlchemyType()).toBe('transmute');

        selectTab('Coinify');
        expect(bestItems.detectAlchemyType()).toBe('coinify');
    });

    test('the match survives surrounding text and casing', () => {
        selectTab('  TRANSMUTE 3  ');
        expect(bestItems.detectAlchemyType()).toBe('transmute');
    });

    test('a translated client is read by the position of the selected tab', () => {
        const mount = (selected) => {
            document.body.innerHTML = `
                <div class="AlchemyPanel_tabsComponentContainer__x1">
                    ${['点金', '分解', '转化', '精炼还原', '当前行动']
                        .map((label, i) => `<div role="tab" aria-selected="${i === selected}">${label}</div>`)
                        .join('')}
                </div>`;
        };
        mount(1);
        expect(bestItems.detectAlchemyType()).toBe('decompose');
        mount(2);
        expect(bestItems.detectAlchemyType()).toBe('transmute');
        mount(0);
        expect(bestItems.detectAlchemyType()).toBe('coinify');
        mount(4);
        expect(bestItems.detectAlchemyType()).toBe('coinify');
    });

    test('with no panel on screen it falls back to coinify', () => {
        document.body.innerHTML = '';
        expect(bestItems.detectAlchemyType()).toBe('coinify');
    });
});

describe('the Best Items tab', () => {
    afterEach(() => {
        bestItems.tabWatcher?.disconnect?.();
        bestItems.tabWatcher = null;
        bestItems.alchemyTab = null;
        document.body.innerHTML = '';
    });

    test('an English client gets the tab inside the panel strip', () => {
        document.body.innerHTML = `
            <div role="tablist"><button role="tab">Other</button></div>
            <div class="AlchemyPanel_tabsComponentContainer__x1">
                <div role="tablist">
                    ${['Coinify', 'Decompose', 'Transmute', 'Unrefine', 'Current Action'].map((l) => `<button role="tab">${l}</button>`).join('')}
                </div>
            </div>`;

        bestItems.addAlchemyTab();

        const strip = document.querySelector('.AlchemyPanel_tabsComponentContainer__x1 [role="tablist"]');
        expect(strip.querySelectorAll('[data-mwi-best-items-tab="true"]')).toHaveLength(1);
    });

    test('a translated client gets the tab, found through the panel strip', () => {
        document.body.innerHTML = `
            <div role="tablist"><button role="tab">Other</button></div>
            <div class="AlchemyPanel_tabsComponentContainer__x1">
                <div role="tablist">
                    ${['点金', '分解', '转化', '精炼还原', '当前行动'].map((l) => `<button role="tab">${l}</button>`).join('')}
                </div>
            </div>`;

        bestItems.addAlchemyTab();

        const strip = document.querySelector('.AlchemyPanel_tabsComponentContainer__x1 [role="tablist"]');
        expect(strip.querySelector('[data-mwi-best-items-tab="true"]')).not.toBeNull();
        expect(document.querySelectorAll('[data-mwi-best-items-tab="true"]')).toHaveLength(1);
    });
});

describe('the Best Items window on a phone-width screen', () => {
    // It was `min-width: 500px` under `max-width: 95vw`; a min-width beats a
    // max-width, so on a ~390px phone the window was 540px wide with its padding
    // and the overlay's `align-items: center` hung it 75px off the left edge.
    // happy-dom does no layout, so this pins the declarations; the fit was
    // measured in Firefox, Chromium and WebKit at 360 and 390px wide, and 1280px
    // unchanged.
    test('has no fixed min-width wider than a phone; both bounds leave room for padding', () => {
        bestItems.createModal();
        const content = bestItems.modal.querySelector('.mwi-alchemy-best-items-content');
        expect(content.style.minWidth).toBe('min(500px, calc(100% - 56px))');
        expect(content.style.maxWidth).toBe('min(95vw, calc(100% - 56px))');
        bestItems.modal.remove();
        bestItems.modal = null;
    });
});

describe('the Decompose chain/hr sort', () => {
    /** A decompose calculator answer carrying only what the chain reads */
    const step = (ask, actionsPerHour) => ({
        actionsPerHour,
        successRate: 1,
        requirementCosts: [{ itemHrid: '/items/x', count: 1, price: ask }],
        dropRevenues: [],
    });
    const gear = (outputs) => ({
        equipmentDetail: {},
        alchemyDetail: { decomposeItems: outputs.map(([itemHrid, count]) => ({ itemHrid, count })) },
    });
    const row = (name, profitPerHour) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: null,
    });
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent);
    const chainCells = () =>
        Array.from(bestItems.modal.querySelectorAll('[data-mwi-chain]')).map((td) => td.textContent);

    /** The marketplace sort's own fixture: item_a -> mid_b -> 2x term_c, item_d -> 2x term_c */
    function fixture() {
        // The chain's step caches are module-level: start each fixture from empty ones
        bestItems.invalidateCache();
        game.items = {
            '/items/item_a': gear([['/items/mid_b', 1]]),
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
            '/items/item_d': gear([['/items/term_c', 2]]),
            '/items/item_u': gear([['/items/term_c', 2]]),
        };
        market.candidates = {
            '/items/item_a': [step(500, 3600)],
            '/items/mid_b': [step(300, 1800)],
            '/items/item_d': [step(500, 360)],
            '/items/item_u': [step(500, 360)],
        };
        market.bids = { '/items/term_c': 1000 };
    }

    function open(rows, type = 'decompose') {
        bestItems.createModal();
        bestItems.currentType = type;
        bestItems.cachedRankings[type] = rows;
        bestItems.renderTable();
    }

    test('the mode is offered as a button', () => {
        bestItems.createModal();
        const labels = Array.from(bestItems.modal.querySelectorAll('[data-mwi-sort-btn]')).map((b) => b.textContent);
        expect(labels).toEqual(['Profit/hr', 'XP/hr', 'Decompose chain/hr', 'Chain/hr (own stock)']);
    });

    test('ranks by the same chain value the marketplace sort computes, whatever the profit column says', () => {
        fixture();
        bestItems.sortMode = 'decomposeChainPerHour';
        // Profit/hr order is the reverse of the chain order on purpose
        open([row('item_d', 900), row('item_a', 1)]);

        expect(names()).toEqual(['item_a', 'item_d']);
        // market-sort.test.js: item_a 1,704,000/hr and item_d 511,200/hr from this fixture
        expect(bestItems.chainPerHour('/items/item_a')).toBeCloseTo(1_704_000);
        expect(bestItems.chainPerHour('/items/item_d')).toBeCloseTo(511_200);
        expect(chainCells()).toHaveLength(2);
    });

    test('an unpriced chain sorts last and shows a dash', () => {
        fixture();
        // item_u's own ask is an estimate, so it has no buy price and no figure
        market.estimated.add('/items/item_u');
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_u', 9000), row('item_d', 1)]);

        expect(names()).toEqual(['item_d', 'item_u']);
        expect(chainCells()[1]).toBe('\u2014');
    });

    /** item_a and item_d each roll a bonus crate holding Coin, a priced gem and a bid-less item */
    function crateFixture() {
        fixture();
        const crate = '/items/artisans_crate';
        const withCrate = (ask, actionsPerHour) => ({
            ...step(ask, actionsPerHour),
            dropRevenues: [{ itemHrid: crate, isRare: true, dropsPerHour: actionsPerHour / 100 }],
        });
        market.candidates['/items/item_a'] = [withCrate(500, 3600)];
        market.candidates['/items/item_d'] = [withCrate(500, 360)];
        game.initClientData = {
            openableLootDropMap: {
                [crate]: [
                    { itemHrid: '/items/coin', dropRate: 1, minCount: 100, maxCount: 100 },
                    { itemHrid: '/items/gem', dropRate: 0.5, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/junk', dropRate: 0.5, minCount: 1, maxCount: 1 },
                ],
            },
        };
        // Coin is a non-market source; the gem is an ordinary item sold at its real bid
        market.sellResolved = {
            '/items/coin': { value: 1, source: 'coin', needsTax: false },
            '/items/gem': { value: 400, source: 'market', needsTax: true },
        };
        market.bids['/items/gem'] = 400;
    }

    test('a bonus crate with some contents unpriced leaves a lower-bound figure, not a dash', () => {
        crateFixture();
        bestItems.sortMode = 'decomposeChainPerHour';
        // Profit/hr order is the reverse of the chain order on purpose
        open([row('item_d', 900), row('item_a', 1)]);

        expect(chainCells().every((text) => text !== '—')).toBe(true);
        expect(chainCells().every((text) => text.startsWith('≥'))).toBe(true);
        expect(names()).toEqual(['item_a', 'item_d']);
        expect(bestItems.chainPerHour('/items/item_a')).toBeGreaterThan(bestItems.chainPerHour('/items/item_d'));
        const titles = Array.from(bestItems.modal.querySelectorAll('[data-mwi-chain]')).map((td) => td.title);
        expect(titles[0]).toContain('lower bound');
    });

    test('changing the Cowbell valuation setting drops the memoised chains', async () => {
        crateFixture();
        bestItems.subscribePricingChanges();
        try {
            bestItems.chainValues.set('/items/item_a', 'stale');
            const { default: config } = await import('../../core/config.js');
            config.setSettingValue('expectedValue_includeCowbells', false);
            expect(bestItems.chainValues.has('/items/item_a')).toBe(false);
        } finally {
            bestItems.unsubscribePricingChanges();
        }
    });

    test('an output with no bid at all counts at zero, shows ≥ and names the item in its title', () => {
        fixture();
        // The terminal has no bid at all, so it is counted at zero
        market.bids = {};
        bestItems.sortMode = 'decomposeChainPerHour';
        game.items['/items/term_c'] = { name: 'Term C', alchemyDetail: null };
        open([row('item_d', 1)]);
        const cell = bestItems.modal.querySelector('[data-mwi-chain]');
        expect(cell.textContent.startsWith('≥')).toBe(true);
        expect(cell.title).toContain('lower bound');
        expect(cell.title).toContain('Term C');
    });

    test('the column header says it follows the Buy/Sell dropdowns', () => {
        fixture();
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 1)]);
        const header = Array.from(bestItems.modal.querySelectorAll('th')).find((th) =>
            th.textContent.startsWith('Chain/hr')
        );
        expect(header.title).toContain('Follows the Buy/Sell price dropdowns');
        expect(header.title).not.toContain('whatever the');
    });

    test('an estimated terminal bid counts at zero and marks every chain a lower bound', () => {
        fixture();
        market.estimated.add('/items/term_c');
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_a', 5), row('item_d', 1)]);
        expect(chainCells().every((text) => text.startsWith('≥'))).toBe(true);
    });

    test('shows the catalyst the chain picked, not the single-step profit winner', () => {
        fixture();
        const slow = { ...step(500, 360), winningCatalystHrid: '/items/prime_catalyst' };
        const fast = { ...step(500, 3600), winningCatalystHrid: '/items/catalyst_of_decomposition' };
        market.candidates['/items/item_d'] = [slow, fast];
        bestItems.itemsSpriteUrl = 'sprite.svg';
        bestItems.sortMode = 'decomposeChainPerHour';
        // The profit table's winner for this item is the slow Prime setup
        open([{ ...row('item_d', 900), catalyst: '/items/prime_catalyst' }]);

        const catalystCell = bestItems.modal.querySelector('tbody tr').children[3];
        expect(catalystCell.title).toBe('Decompose');
    });

    test("the Profit/hr cell shows the chain's first step, the figure its breakdown adds up to", () => {
        fixture();
        // The chain picks the fast setup for item_d; the profit table's winner (and its 900 figure) is the slow one
        const slow = { ...step(500, 360), profitPerHour: 900 };
        const fast = {
            ...step(500, 3600),
            profitPerHour: 777_000,
            winningCatalystHrid: '/items/catalyst_of_decomposition',
        };
        market.candidates['/items/item_d'] = [slow, fast];
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 900)]);

        const cells = bestItems.modal.querySelector('tbody tr').children;
        expect(cells[5].textContent).toBe(formatKMB(777_000));
        // Off the chain sorts the cell is the row's own figure again
        bestItems.sortMode = 'profit';
        bestItems.renderTable();
        expect(bestItems.modal.querySelector('tbody tr').children[4].textContent).toBe(formatKMB(900));
    });

    test("a chain top that is the row's own winner keeps the capped figure, its marker and its pending note", () => {
        fixture();
        const winner = { ...step(500, 360), profitPerHour: 2000 };
        market.candidates['/items/item_d'] = [winner];
        bestItems.sortMode = 'decomposeChainPerHour';
        const capped = {
            ...row('item_d', 500),
            profitData: winner,
            uncappedProfitPerHour: 2000,
            liquidityLimit: { note: 'Volume-capped', detail: 'sells slowly' },
        };
        open([capped]);
        let cell = bestItems.modal.querySelector('tbody tr').children[5];
        expect(cell.textContent).toContain(formatKMB(500));
        expect(cell.textContent).toContain('vol-capped');
        expect(cell.title).toBe('');

        // Still awaiting its liquidity check: the note stays, the raw figure is not shown as final
        bestItems.cachedRankings.decompose = [{ ...capped, liquidityLimit: undefined, capPending: true }];
        bestItems.renderTable();
        cell = bestItems.modal.querySelector('tbody tr').children[5];
        expect(cell.textContent).toContain('checking');

        // Same figure, no profitData to compare setups by: the uncapped figure identifies the winner
        bestItems.cachedRankings.decompose = [{ ...capped, profitData: null }];
        bestItems.renderTable();
        expect(bestItems.modal.querySelector('tbody tr').children[5].textContent).toContain(formatKMB(500));
        // The tie-break follows the cell
        expect(bestItems.rowProfitPerHour(capped)).toBe(500);
    });

    test("a chain that picked another setup shows that step's figure, says it was not volume-checked, and sorts on it", () => {
        fixture();
        const fast = { ...step(500, 3600), profitPerHour: 777_000, winningCatalystHrid: '/items/prime_catalyst' };
        market.candidates['/items/item_d'] = [fast];
        bestItems.sortMode = 'decomposeChainPerHour';
        const own = { ...step(500, 360), profitPerHour: 900, winningCatalystHrid: null };
        const capped = {
            ...row('item_d', 400),
            profitData: own,
            uncappedProfitPerHour: 900,
            liquidityLimit: { note: 'Volume-capped', detail: 'x' },
        };
        open([capped]);
        const cell = bestItems.modal.querySelector('tbody tr').children[5];
        expect(cell.textContent).toBe(formatKMB(777_000));
        expect(cell.title).toContain('not volume-checked');
        expect(bestItems.rowProfitPerHour(capped)).toBe(777_000);
    });

    test("XP/hr is the chain step's own when the cell beside it shows that step, and sorts on it", () => {
        fixture();
        const fast = { ...step(500, 3600), profitPerHour: 777_000, winningCatalystHrid: '/items/prime_catalyst' };
        market.candidates['/items/item_d'] = [fast];
        bestItems.sortMode = 'decomposeChainPerHour';
        const own = { ...step(500, 360), profitPerHour: 900, winningCatalystHrid: null };
        const other = { ...row('item_u', 1), xpPerHour: 5000 };
        open([{ ...row('item_d', 900), profitData: own, xpPerHour: 100 }, other]);
        const xpOf = (name) =>
            Array.from(bestItems.modal.querySelectorAll('tbody tr')).find((tr) => tr.children[1].textContent === name)
                .lastElementChild.textContent;
        // 3600 actions an hour at item level 0 (the fixture's gear has none), not the winner's 100
        const stepXp = 3600 * calcXpPerAction('decompose', 0, 1);
        expect(xpOf('item_d')).toBe(formatKMB(Math.round(stepXp)));

        bestItems.modal.querySelector('th[data-mwi-col="XP/hr"]').click();
        expect(names()).toEqual(['item_d', 'item_u']);
    });

    test('a chain top step with no figure of its own leaves the row profit in the cell', () => {
        fixture();
        market.candidates['/items/item_d'] = [step(500, 360)];
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 900)]);
        expect(bestItems.modal.querySelector('tbody tr').children[5].textContent).toBe(formatKMB(900));
    });

    test('Gear only hides non-gear Decompose rows before any chain is worked out', () => {
        fixture();
        game.items['/items/cheese'] = {
            alchemyDetail: { decomposeItems: [{ itemHrid: '/items/term_c', count: 2 }] },
        };
        market.candidates['/items/cheese'] = [step(500, 360)];
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 900), row('cheese', 2000)]);
        expect(names()).toEqual(['cheese', 'item_d']);

        const box = bestItems.modal.querySelector('[data-mwi-gear-only]');
        expect(box.checked).toBe(false);
        bestItems.chainValues.clear();
        settings.values.alchemy_bestItems_gearOnly = true;
        bestItems.renderTable();
        expect(names()).toEqual(['item_d']);
        expect(box.checked).toBe(true);
        // The hidden row was never priced
        expect(bestItems.chainValues.has('/items/cheese')).toBe(false);
        expect(bestItems.chainValues.has('/items/item_d')).toBe(true);
    });

    test('Gear only is offered on the Decompose tab only, persists as a setting, and is off by default', () => {
        fixture();
        open([row('item_d', 900)]);
        const label = bestItems.modal.querySelector('[data-mwi-gear-only-label]');
        expect(label.style.display).toBe('flex');
        expect(label.title).toContain('Hide every item that is not gear');
        bestItems.currentType = 'coinify';
        bestItems.cachedRankings.coinify = [row('item_d', 900)];
        game.items['/items/item_d'] = { alchemyDetail: null };
        // On another tab the option does not hide anything, even when it is on
        settings.values.alchemy_bestItems_gearOnly = true;
        bestItems.renderTable();
        expect(label.style.display).toBe('none');
        expect(names()).toEqual(['item_d']);

        bestItems.currentType = 'decompose';
        const box = bestItems.modal.querySelector('[data-mwi-gear-only]');
        delete settings.values.alchemy_bestItems_gearOnly;
        box.checked = true;
        box.dispatchEvent(new Event('change'));
        expect(settings.values.alchemy_bestItems_gearOnly).toBe(true);
    });

    test('falls back to profit on the other tabs and keeps the stored choice', () => {
        fixture();
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 900), row('item_a', 1)], 'coinify');

        expect(names()).toEqual(['item_d', 'item_a']);
        expect(chainCells()).toEqual([]);
        expect(bestItems.sortMode).toBe('decomposeChainPerHour');
    });

    test('profitable-only judges the chain figure while the chain is the sort', () => {
        fixture();
        market.bids = { '/items/term_c': 100 };
        bestItems.sortMode = 'decomposeChainPerHour';
        bestItems.profitableOnly = true;
        // 2 x 96 - 500 < 0: the chain loses even though the profit column is positive
        open([row('item_d', 900)]);
        expect(names()).toEqual([]);
    });

    test('choosing the mode persists it, and an unknown stored value falls back to profit', () => {
        bestItems.createModal();
        bestItems.chooseSortMode('decomposeChainPerHour');
        expect(settings.values.alchemy_bestItems_sortMode).toBe('decomposeChainPerHour');

        settings.values.alchemy_bestItems_sortMode = 'decomposeChainPerHour';
        bestItems.isInitialized = false;
        bestItems.initialize();
        expect(bestItems.sortMode).toBe('decomposeChainPerHour');
        bestItems.disable();

        settings.values.alchemy_bestItems_sortMode = 'nonsense';
        bestItems.initialize();
        expect(bestItems.sortMode).toBe('profit');
        bestItems.disable();
    });

    test('a sort change made in Settings applies to the running table', () => {
        settings.values.alchemy_bestItems_sortMode = 'profit';
        bestItems.isInitialized = false;
        bestItems.initialize();
        expect(bestItems.sortMode).toBe('profit');
        settings.values.alchemy_bestItems_sortMode = 'decomposeChainPerHour';
        for (const cb of settings.changeListeners.alchemy_bestItems_sortMode || []) cb('decomposeChainPerHour');
        expect(bestItems.sortMode).toBe('decomposeChainPerHour');
        bestItems.disable();
    });

    test('a market update re-prices an open chain table and cleanup unsubscribes', () => {
        fixture();
        bestItems.isInitialized = false;
        // Shared pricing modules subscribe once when first imported, and stay
        const already = marketListeners.list.length;
        bestItems.initialize();
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 900), row('item_a', 1)]);
        expect(chainCells()[0]).not.toBe('—');
        const before = bestItems.chainPerHour('/items/item_a');

        // The terminal bid doubles; the open panel must follow without a reopen
        market.bids = { '/items/term_c': 2000 };
        for (const cb of [...marketListeners.list]) cb();
        expect(bestItems.chainPerHour('/items/item_a')).toBeGreaterThan(before);

        bestItems.disable();
        expect(marketListeners.list).toHaveLength(already);
    });

    test('the hover names the sides the dropdowns trade on, ticks included', () => {
        fixture();
        market.asks = { '/items/term_c': 1500 };
        settings.values.profitCalc_pricingMode = 'optimistic';
        settings.values.profitCalc_patientTickBuy = true;
        settings.values.profitCalc_patientTickSell = true;
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_d', 1)]);
        const hover = bestItems.modal.querySelector('[data-mwi-chain]').title;
        expect(hover).toContain('bought at the bid +1 tick');
        expect(hover).toContain('sold at the ask \u22121 tick after market tax');
        expect(hover).toContain('buys at the bid +1 tick, sells outputs at the ask \u22121 tick');
    });

    test('a pricing-mode change re-prices the chain instead of serving the old mode', () => {
        fixture();
        market.asks = { '/items/term_c': 2000 };
        settings.values.profitCalc_pricingMode = 'conservative';
        bestItems.isInitialized = false;
        bestItems.initialize();
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_a', 1)]);
        const instant = bestItems.chainPerHour('/items/item_a');

        // Selling at the ask now: the terminal is worth twice as much, and the open panel follows
        settings.values.profitCalc_pricingMode = 'optimistic';
        for (const cb of settings.changeListeners.profitCalc_pricingMode) cb('optimistic');
        expect(bestItems.chainPerHour('/items/item_a')).toBeGreaterThan(instant);
        // 2 x 2,000 after the 4% tax = 3,840 against the 500 asked: 3,340 over 3 s
        expect(bestItems.chainPerHour('/items/item_a')).toBeCloseTo(((3840 - 500) / 3) * 3600, 0);

        // Back to the bid: the earlier figure again, not the ask's leftover
        settings.values.profitCalc_pricingMode = 'conservative';
        for (const cb of settings.changeListeners.profitCalc_pricingMode) cb('conservative');
        expect(bestItems.chainPerHour('/items/item_a')).toBeCloseTo(instant, 6);
        bestItems.disable();
    });

    test('a patient-tick change alone drops the chain figures and walks the chain again', () => {
        fixture();
        settings.values.profitCalc_pricingMode = 'conservative';
        bestItems.isInitialized = false;
        bestItems.initialize();
        bestItems.sortMode = 'decomposeChainPerHour';
        open([row('item_a', 1)]);
        const before = bestItems.chainPerHour('/items/item_a');
        const cleared = vi.spyOn(bestItems, 'clearChainCaches');
        settings.values.profitCalc_patientTickSell = true;
        for (const cb of settings.changeListeners.profitCalc_patientTickSell) cb(true);
        expect(cleared).toHaveBeenCalled();
        // The stand-in book does not tick and the sell side is the bid: the same figure, from a fresh walk
        expect(bestItems.chainValues.has('/items/item_a')).toBe(false);
        expect(bestItems.chainPerHour('/items/item_a')).toBeCloseTo(before, 6);
        cleared.mockRestore();
        bestItems.disable();
    });

    test('the profit range is named for the figure it filters in chain mode', () => {
        fixture();
        open([row('item_d', 900)]);
        const label = () =>
            bestItems.modal.querySelector('input[placeholder="Min"]').parentElement.firstChild.textContent;
        expect(label()).toBe('Profit/hr:');
        bestItems.chooseSortMode('decomposeChainPerHour');
        expect(label()).toBe('Chain/hr:');
    });
});

describe('the Max level filter and level preview', () => {
    const row = (name, itemLevel, profitPerHour = 100) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: null,
    });
    const rows = () => [row('low', 10, 300), row('mid', 40, 200), row('high', 80, 900)];
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent);
    const levelInput = () => bestItems.modal.querySelector('[data-mwi-level-max]');
    const lookaheadInput = () => bestItems.modal.querySelector('[data-mwi-lookahead]');
    const levelColors = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[2].style.color);

    function open(type = 'coinify') {
        game.skills = [{ skillHrid: '/skills/alchemy', level: 40 }];
        bestItems.createModal();
        bestItems.currentType = type;
        bestItems.cachedRankings[type] = rows();
        bestItems.renderTable();
    }

    function type(input, value) {
        input.value = value;
        input.dispatchEvent(new Event('change'));
    }

    test('the filter is shown but starts empty: every item is ranked', () => {
        open();
        expect(levelInput().value).toBe('');
        expect(names()).toEqual(['high', 'low', 'mid']);
    });

    test('the pre-fill setting fills the filter with the alchemy level', () => {
        settings.values.alchemyBestItems_prefillLevelFilter = true;
        open();
        expect(levelInput().value).toBe('40');
        expect(names()).toEqual(['low', 'mid']);
    });

    test('a reopened modal re-fills the pre-filled level with the level the player has now', async () => {
        settings.values.alchemyBestItems_prefillLevelFilter = true;
        open();
        game.skills = [{ skillHrid: '/skills/alchemy', level: 85 }];
        bestItems.itemsSpriteUrl = 'sprite';
        const load = vi.spyOn(bestItems, 'loadRankings').mockImplementation(() => {});
        const detect = vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await bestItems.openModal();
        expect(levelInput().value).toBe('85');
        expect(bestItems.filterLevelMax).toBe(85);
        load.mockRestore();
        detect.mockRestore();
    });

    test('a rebuilt modal (character switch) does not keep the old range or search behind blank boxes', () => {
        open();
        const profitMin = bestItems.modal.querySelectorAll('input[placeholder="Min"]')[0];
        type(profitMin, '250');
        const search = bestItems.modal.querySelector('[data-mwi-best-search]');
        search.value = 'zzz';
        search.dispatchEvent(new Event('input'));
        expect(names()).toEqual([]);
        // The feature is torn down on a switch and starts again: the modal is built anew
        bestItems.disable();
        bestItems.modal = null;
        open();
        expect(bestItems.modal.querySelector('[data-mwi-best-search]').value).toBe('');
        expect(names()).toEqual(['high', 'low', 'mid']);
    });

    test('a typed max level drops higher-level items, and clearing it brings them back', () => {
        open();
        type(levelInput(), '40');
        expect(names()).toEqual(['low', 'mid']);
        type(levelInput(), '');
        expect(names()).toEqual(['high', 'low', 'mid']);
    });

    test('previewing N levels ahead raises the ceiling from the real level', () => {
        open();
        type(lookaheadInput(), '45');
        expect(levelInput().value).toBe('85');
        expect(names()).toEqual(['high', 'low', 'mid']);
        type(lookaheadInput(), '0');
        expect(names()).toEqual(['low', 'mid']);
    });

    test('the Level column is green when unlocked and red when not, whatever the filter says', () => {
        open();
        // Ranked high, low, mid: levels 80, 10, 40 against an alchemy level of 40
        expect(levelColors()).toEqual(['#f87171', '#4ade80', '#4ade80']);
    });

    test('the filter applies on every tab', () => {
        for (const tab of ['coinify', 'decompose', 'transmute']) {
            open(tab);
            type(levelInput(), '40');
            expect(names()).toEqual(['low', 'mid']);
            bestItems.modal.remove();
            bestItems.modal = null;
        }
    });

    test('the filter applies under the XP sort', () => {
        open();
        bestItems.sortMode = 'xp';
        type(levelInput(), '40');
        expect(names()).toHaveLength(2);
        expect(names()).not.toContain('high');
    });

    test('under the chain sort, filtered-out items are never priced or ranked', () => {
        open('decompose');
        bestItems.sortMode = 'decomposeChainPerHour';
        const chain = vi.spyOn(bestItems, 'chainPerHour').mockReturnValue(1000);
        type(levelInput(), '40');
        expect(names()).toEqual(expect.not.arrayContaining(['high']));
        expect(names()).toHaveLength(2);
        const pricedHrids = new Set(chain.mock.calls.map(([hrid]) => hrid));
        expect(pricedHrids.has('/items/high')).toBe(false);
        chain.mockRestore();
    });
});

describe('the Chain/hr hover', () => {
    const gear = (outputs) => ({
        equipmentDetail: {},
        alchemyDetail: { decomposeItems: outputs.map(([itemHrid, count]) => ({ itemHrid, count })) },
    });

    test('says what the root costs, what the outputs net, per item, per chain and per hour', () => {
        bestItems.invalidateCache();
        game.items = {
            '/items/item_a': { ...gear([['/items/mid_b', 1]]), name: 'Item A' },
            '/items/mid_b': gear([['/items/term_c', 2]]),
            '/items/term_c': { alchemyDetail: null },
        };
        const step = (ask, actionsPerHour) => ({
            actionsPerHour,
            successRate: 1,
            requirementCosts: [{ itemHrid: '/items/x', count: 1, price: ask }],
            dropRevenues: [],
        });
        market.candidates = { '/items/item_a': [step(500, 3600)], '/items/mid_b': [step(300, 1800)] };
        market.bids = { '/items/term_c': 1000 };
        settings.values.profitCalc_pricingMode = 'conservative';
        bestItems.sortMode = 'decomposeChainPerHour';
        bestItems.createModal();
        bestItems.currentType = 'decompose';
        bestItems.cachedRankings.decompose = [
            { itemHrid: '/items/item_a', name: 'Item A', itemLevel: 10, itemPrice: 0, profitPerHour: 1, xpPerHour: 0 },
        ];
        bestItems.renderTable();

        const hover = bestItems.modal.querySelector('[data-mwi-chain]').title;
        // 2 x 1,000 at bid after the 4% tax = 1,920 against a 500 ask: 1,420 a chain, 3 s, 1.704M an hour
        expect(hover).toContain(`Bought at the ask: ${formatKMB(500)}`);
        expect(hover).toContain(`Outputs: ${formatKMB(1920)}, sold at the bid after market tax`);
        expect(hover).toContain(`Net per item: ${formatKMB(1420)}, over ${timeReadable(3)} per chain`);
        expect(hover).toContain(`${formatKMB(1_704_000)}/hr`);
        expect(hover).toContain('Follows your Buy/Sell dropdowns: buys at the ask, sells outputs at the bid');
        expect(hover).not.toContain('whatever the');
        expect(hover).not.toContain('shop price');
        // A row whose single-step price came from the NPC shop is told the chain does not use it
        bestItems.cachedRankings.decompose[0].shopPriced = true;
        bestItems.renderTable();
        expect(bestItems.modal.querySelector('[data-mwi-chain]').title).toContain('shop price is not used here');
    });
});

describe('the Chain/hr (own stock) sort', () => {
    const row = (name, profitPerHour) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: null,
    });
    /** What selfUseDecomposeChain hands back, cut to what the panel reads */
    const chain = (netPerHour, extra = {}) => ({
        net: netPerHour / 360,
        netPerHour,
        terminalValue: 5_000_000,
        ownUseCost: 4_800_000,
        overheadCost: 0,
        seconds: 10,
        partial: false,
        partialItems: [],
        unpriced: [],
        topStep: { winningCatalystHrid: '/items/prime_catalyst' },
        ...extra,
    });
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.firstChild?.textContent);
    const cells = () => Array.from(bestItems.modal.querySelectorAll('[data-mwi-chain]'));

    async function open(rows) {
        bestItems.createModal();
        bestItems.currentType = 'decompose';
        bestItems.cachedRankings.decompose = rows;
        bestItems.sortMode = 'chainOwnStock';
        await bestItems.refreshOwnStock();
        bestItems.renderTable();
    }

    test('ranks only items the player holds, with the count beside the name', async () => {
        tooltip.held = { '/items/redwood_shield': 3, '/items/oak_bow': 12 };
        tooltip.chains = {
            '/items/redwood_shield': chain(5_500_000),
            '/items/oak_bow': chain(900_000),
            '/items/pine_staff': chain(99_000_000),
        };
        // The unheld staff has the best chain of all and must not appear
        await open([row('pine_staff', 5), row('oak_bow', 9), row('redwood_shield', 1)]);
        expect(names()).toEqual(['redwood_shield', 'oak_bow']);
        const held = Array.from(bestItems.modal.querySelectorAll('[data-mwi-held]')).map((el) => el.textContent.trim());
        expect(held).toEqual(['×3', '×12']);
        expect(tooltip.calls.map((c) => c.hrid).sort()).toEqual(['/items/oak_bow', '/items/redwood_shield']);
    });

    test('shows exactly the figure the item tooltip functions return, and says how it is valued', async () => {
        tooltip.held = { '/items/redwood_shield': 1 };
        tooltip.chains = { '/items/redwood_shield': chain(5_512_345) };
        await open([row('redwood_shield', 1)]);
        const cell = cells()[0];
        expect(cell.textContent).toBe(formatKMB(5_512_345));
        expect(cell.title).toContain('valued as stock you hold');
        expect(cell.title).toContain('own-use cost');
        expect(cell.title).toContain('at your sell pricing');
        expect(cell.title).toContain(`${formatKMB(5_512_345)}/hr`);
        // The catalyst shown is the one the tooltip's chain settled on
        expect(bestItems.chainView(row('redwood_shield', 1)).catalyst).toBe('/items/prime_catalyst');
    });

    test("the Profit/hr cell is the tooltip chain's first step, or the row's own when that has no figure", async () => {
        tooltip.held = { '/items/a': 1, '/items/b': 1 };
        tooltip.chains = {
            '/items/a': chain(5000, { topStep: { winningCatalystHrid: null, profitPerHour: 123_000 } }),
            '/items/b': chain(4000),
        };
        await open([row('a', 900), row('b', 800)]);
        const profitCell = (name) => {
            const tr = Array.from(bestItems.modal.querySelectorAll('tbody tr')).find(
                (r) => r.children[1]?.firstChild?.textContent === name
            );
            return tr.children[5].textContent;
        };
        expect(profitCell('a')).toBe(formatKMB(123_000));
        // The top step carries no profitPerHour: the row's own figure stays
        expect(profitCell('b')).toBe(formatKMB(800));
    });

    test('profitable-only judges the own-stock figure', async () => {
        tooltip.held = { '/items/a': 1, '/items/b': 1 };
        tooltip.chains = { '/items/a': chain(-4000), '/items/b': chain(2000) };
        bestItems.profitableOnly = true;
        await open([row('a', 900), row('b', 1)]);
        expect(names()).toEqual(['b']);
    });

    test('an unpriced held chain sorts last with a dash, and an item with none left is not held', async () => {
        tooltip.held = { '/items/a': 1, '/items/b': 2, '/items/c': 0 };
        tooltip.chains = { '/items/b': chain(10) };
        await open([row('a', 1), row('b', 1), row('c', 1)]);
        expect(names()).toEqual(['b', 'a']);
        expect(cells()[1].textContent).toBe('—');
    });

    test('a shop-priced row gets no shop tag in own-stock mode', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100) };
        const shopRow = { ...row('a', 1), shopPriced: true, shopPrice: 50, marketPrice: 80 };
        await open([shopRow]);
        expect(bestItems.modal.querySelector('[data-mwi-shop-tag]')).toBeNull();
        expect(cells()[0].title).not.toContain('shop price');
    });

    test('stock gained while the table is open gets its figure instead of a permanent ellipsis', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100), '/items/b': chain(7000) };
        await open([row('a', 1), row('b', 1)]);
        expect(names()).toEqual(['a']);
        tooltip.held = { '/items/a': 1, '/items/b': 4 };
        bestItems.modal.style.display = 'flex';
        bestItems.renderTable();
        expect(cells().map((c) => c.textContent)).toContain('…');
        await vi.waitFor(() => expect(bestItems.ownStock.has('/items/b')).toBe(true));
        expect(names()).toEqual(['b', 'a']);
        expect(cells()[0].textContent).toBe(formatKMB(7000));
        // And it settles: no further sweeps once every held row has a figure
        const calls = tooltip.calls.length;
        bestItems.renderTable();
        expect(tooltip.calls.length).toBe(calls);
    });

    test('stock gained during a sweep is picked up by the next pass, not left as an ellipsis', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100), '/items/b': chain(7000) };
        let release;
        tooltip.gate = new Promise((resolve) => (release = resolve));
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'decompose';
        bestItems.cachedRankings.decompose = [row('a', 1), row('b', 1)];
        bestItems.sortMode = 'chainOwnStock';
        const sweep = bestItems.refreshOwnStock();
        // b arrives while a's chain is still being worked out
        tooltip.held = { '/items/a': 1, '/items/b': 2 };
        tooltip.gate = null;
        release();
        await sweep;
        await vi.waitFor(() => expect(bestItems.ownStock.has('/items/b')).toBe(true));
        expect(cells().map((c) => c.textContent)).not.toContain('…');
    });

    test('a re-sweep works out only the held items that have no figure yet', async () => {
        tooltip.held = { '/items/a': 1, '/items/b': 2, '/items/c': 3 };
        tooltip.chains = { '/items/a': chain(100), '/items/b': chain(200), '/items/c': chain(300) };
        await open([row('a', 1), row('b', 1), row('c', 1)]);
        expect(tooltip.calls).toHaveLength(3);
        // Back into the sort with every figure present: nothing to work out, no pricing env built
        tooltip.calls.length = 0;
        tooltip.envCalls = 0;
        await bestItems.refreshOwnStock();
        expect(tooltip.calls).toHaveLength(0);
        expect(tooltip.envCalls).toBe(0);
        // One figure missing (stock gained): only that one is worked out, the others keep theirs
        bestItems.ownStock.delete('/items/b');
        await bestItems.refreshOwnStock();
        expect(tooltip.calls.map((c) => c.hrid)).toEqual(['/items/b']);
        expect(bestItems.ownStock.get('/items/a').value).toBe(100);
        expect(bestItems.ownStock.get('/items/b').value).toBe(200);
    });

    test('a row whose chain could not be built is retried on the next sweep; a built chain is kept', async () => {
        tooltip.held = { '/items/a': 1, '/items/b': 2 };
        // b's chain is not ready on the first sweep
        tooltip.chains = { '/items/a': chain(100) };
        await open([row('a', 1), row('b', 1)]);
        expect(bestItems.ownStock.get('/items/b').value).toBeNull();
        tooltip.chains = { '/items/a': chain(100), '/items/b': chain(200) };
        tooltip.calls.length = 0;
        await bestItems.refreshOwnStock();
        expect(tooltip.calls.map((c) => c.hrid)).toEqual(['/items/b']);
        expect(bestItems.ownStock.get('/items/b').value).toBe(200);
    });

    test('a long sweep hands the browser a frame, and a sweep superseded during the yield writes nothing more', async () => {
        const hrids = Array.from({ length: 6 }, (_, i) => `/items/i${i}`);
        tooltip.held = Object.fromEntries(hrids.map((h) => [h, 2]));
        tooltip.chains = Object.fromEntries(hrids.map((h) => [h, chain(50)]));
        let now = 0;
        const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => (now += 11));
        yielding.calls = 0;
        try {
            await open(hrids.map((h) => row(h.slice(7), 1)));
            expect(yielding.calls).toBe(6);

            // Superseded during the first yield: the stale sweep must not store the rest
            bestItems.ownStock.clear();
            tooltip.calls.length = 0;
            yielding.onYield = () => {
                // What every real supersede path does (see clearChainCaches)
                bestItems.ownStockSweep += 1;
                bestItems.ownStockRunning = false;
                bestItems.ownStockPromise = null;
                yielding.onYield = null;
            };
            await bestItems.refreshOwnStock();
            expect(tooltip.calls).toHaveLength(1);
            expect(bestItems.ownStock.size).toBe(1);
        } finally {
            nowSpy.mockRestore();
            yielding.onYield = null;
        }
    });

    test('switching into own-stock mode runs one sweep, not two', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100) };
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'decompose';
        bestItems.cachedRankings.decompose = [row('a', 1)];
        bestItems.chooseSortMode('chainOwnStock');
        await bestItems.refreshOwnStock();
        await vi.waitFor(() => expect(bestItems.ownStock.has('/items/a')).toBe(true));
        expect(tooltip.envCalls).toBe(1);
        expect(tooltip.calls).toHaveLength(1);
    });

    test('a keep-list or mark-meaning change re-prices the open own-stock table', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100) };
        await open([row('a', 1)]);
        bestItems.modal.style.display = 'flex';
        bestItems.subscribePricingChanges();
        expect(cells()[0].textContent).toBe(formatKMB(100));
        tooltip.chains = { '/items/a': chain(900) };
        for (const cb of tooltip.keepListeners) cb();
        await vi.waitFor(() => expect(cells()[0].textContent).toBe(formatKMB(900)));
        tooltip.chains = { '/items/a': chain(2000) };
        for (const cb of settings.changeListeners.selfUse_markMeaning || []) cb('keep');
        await vi.waitFor(() => expect(cells()[0].textContent).toBe(formatKMB(2000)));
        bestItems.unsubscribePricingChanges();
        expect(tooltip.keepListeners).toHaveLength(0);
        expect(tooltip.inventoryListeners).toHaveLength(0);
    });

    test('an inventory update redraws the open own-stock table: used-up stock leaves, new stock arrives', async () => {
        vi.useFakeTimers();
        try {
            tooltip.held = { '/items/a': 1 };
            tooltip.chains = { '/items/a': chain(100), '/items/b': chain(7000) };
            await open([row('a', 1), row('b', 1)]);
            bestItems.modal.style.display = 'flex';
            bestItems.subscribePricingChanges();
            expect(names()).toEqual(['a']);
            tooltip.held = { '/items/b': 3 };
            for (const cb of tooltip.inventoryListeners) cb();
            // Debounced: nothing yet, and a burst collapses into one redraw
            for (const cb of tooltip.inventoryListeners) cb();
            expect(names()).toEqual(['a']);
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(0);
            expect(names()).toEqual(['b']);
            expect(cells()[0].textContent).toBe(formatKMB(7000));
            bestItems.unsubscribePricingChanges();
        } finally {
            vi.useRealTimers();
        }
    });

    test('an equipment change re-sweeps the open own-stock table; a plain inventory change does not', async () => {
        vi.useFakeTimers();
        try {
            tooltip.worn = { '/item_locations/main_hand': { itemHrid: '/items/hammer', enhancementLevel: 3 } };
            tooltip.held = { '/items/a': 1 };
            tooltip.chains = { '/items/a': chain(100) };
            await open([row('a', 1)]);
            bestItems.modal.style.display = 'flex';
            bestItems.subscribePricingChanges();
            expect(cells()[0].textContent).toBe(formatKMB(100));
            const sweeps = tooltip.envCalls;

            // Bag moved, gear did not: the figures stand
            tooltip.held = { '/items/a': 2 };
            for (const cb of tooltip.inventoryListeners) cb();
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(0);
            expect(tooltip.envCalls).toBe(sweeps);

            // The hammer was enhanced: every chain is worked out again under the new gear
            tooltip.worn = { '/item_locations/main_hand': { itemHrid: '/items/hammer', enhancementLevel: 4 } };
            tooltip.chains = { '/items/a': chain(900) };
            for (const cb of tooltip.inventoryListeners) cb();
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(0);
            expect(tooltip.envCalls).toBe(sweeps + 1);
            expect(cells()[0].textContent).toBe(formatKMB(900));
            bestItems.unsubscribePricingChanges();
        } finally {
            vi.useRealTimers();
        }
    });

    test('a reservation change redraws the open own-stock table, with no items_updated', async () => {
        vi.useFakeTimers();
        try {
            tooltip.held = { '/items/a': 3, '/items/b': 2 };
            tooltip.chains = { '/items/a': chain(100), '/items/b': chain(7000) };
            await open([row('a', 1), row('b', 1)]);
            bestItems.modal.style.display = 'flex';
            bestItems.subscribePricingChanges();
            expect(names().sort()).toEqual(['a', 'b']);

            // A plan claimed every copy of b
            tooltip.held = { '/items/a': 3 };
            for (const cb of tooltip.reservationListeners) cb();
            await vi.advanceTimersByTimeAsync(500);
            await vi.advanceTimersByTimeAsync(0);
            expect(names()).toEqual(['a']);

            bestItems.unsubscribePricingChanges();
            expect(tooltip.reservationListeners).toHaveLength(0);
        } finally {
            vi.useRealTimers();
        }
    });

    test('the hover words kept outputs as valued at what you would pay', async () => {
        tooltip.held = { '/items/a': 1 };
        tooltip.chains = { '/items/a': chain(100, { kept: ['/items/frenzy'] }) };
        game.items['/items/frenzy'] = { name: 'Frenzy' };
        await open([row('a', 1)]);
        const title = cells()[0].title;
        expect(title).toContain('(Frenzy kept at what you would pay, the rest at your sell pricing)');
        expect(title).toContain('the rest at your sell pricing');
    });

    test('is remembered like the other sorts, and falls back to profit off the Decompose tab', () => {
        bestItems.createModal();
        bestItems.chooseSortMode('chainOwnStock');
        expect(settings.values.alchemy_bestItems_sortMode).toBe('chainOwnStock');
        expect(bestItems.effectiveSortMode()).toBe('profit');
        bestItems.currentType = 'decompose';
        expect(bestItems.effectiveSortMode()).toBe('chainOwnStock');
        settings.values.alchemy_bestItems_sortMode = 'profit';
        bestItems.handleSortSettingChange();
        expect(bestItems.sortMode).toBe('profit');
    });
});

describe('Include shop prices', () => {
    const KEY = 'alchemy_bestItems_shopPrices';

    beforeEach(() => {
        game.initClientData = {
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese', itemLevel: 10, alchemyDetail: { isCoinifiable: true } },
            },
        };
        market.prices['/items/cheese'] = 200;
        shop.offers['/items/cheese'] = { coins: 80, units: 1 };
        // The calculator pays whatever the ranking told it to; the stand-in reads the override as the real one does
        calculator.coinify.mockImplementation((hrid, _level, _live, _tea, _ctx, _catalyst, inputBuyOverride) => {
            const override = inputBuyOverride?.(hrid);
            return profit({ profitPerHour: 1000 - (override ?? 200) });
        });
    });

    test('is on by default: the cheaper shop price is the row price and carries the shop tag', async () => {
        const [row] = bestItems.calculateRankings('coinify');

        expect(row.itemPrice).toBe(80);
        expect(row.shopPriced).toBe(true);
        expect(row.profitPerHour).toBe(920);
    });

    test('off restores the market price and the old figures', async () => {
        settings.values[KEY] = false;
        const [row] = bestItems.calculateRankings('coinify');

        expect(row.itemPrice).toBe(200);
        expect(row.shopPriced).toBe(false);
        expect(row.profitPerHour).toBe(800);
    });

    test('the item price filter and the Profitable only filter read the same shop price', () => {
        bestItems.createModal();
        bestItems.currentType = 'coinify';
        bestItems.cachedRankings.coinify = bestItems.calculateRankings('coinify');
        const names = () => [...bestItems.modal.querySelectorAll('tbody tr')].map((tr) => tr.children[1].textContent);

        bestItems.filterPriceMax = 100;
        bestItems.renderTable();
        expect(names()).toEqual(['Cheeseshop']);

        bestItems.filterPriceMax = null;
        bestItems.filterPriceMin = 100;
        bestItems.renderTable();
        expect(names()).toEqual([]);
    });

    test('the table says "shop" beside a shop-priced row and offers the checkbox, which writes the setting', () => {
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'coinify';
        bestItems.subscribePricingChanges();
        bestItems.cachedRankings.coinify = bestItems.calculateRankings('coinify');
        bestItems.renderTable();

        const tag = bestItems.modal.querySelector('[data-mwi-shop-tag]');
        expect(tag.textContent).toBe('shop');
        expect(tag.title).toContain('80');

        const box = bestItems.modal.querySelector('[data-mwi-shop-prices]');
        expect(box.checked).toBe(true);
        box.checked = false;
        box.dispatchEvent(new Event('change'));

        expect(settings.values[KEY]).toBe(false);
        bestItems.unsubscribePricingChanges();
    });
});

describe('untradable capes in the table', () => {
    const CAPE = '/items/gatherer_cape';
    const entry = (itemHrid, name) => ({
        itemHrid,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour: 1,
        xpPerHour: 0,
    });

    function draw(rows) {
        bestItems.createModal();
        bestItems.currentType = 'coinify';
        bestItems.cachedRankings.coinify = rows;
        bestItems.renderTable();
    }

    beforeEach(() => {
        game.items = {
            [CAPE]: { name: 'Gatherer Cape', equipmentDetail: { type: '/equipment_types/back' } },
            [`${CAPE}_refined`]: {
                name: 'Gatherer Cape (Refined)',
                equipmentDetail: { type: '/equipment_types/back' },
            },
            '/items/cheese': { name: 'Cheese', isTradable: true },
        };
    });

    test('a cape row is marked as an assumed value; an ordinary row is not', () => {
        draw([entry(CAPE, 'Gatherer Cape'), entry('/items/cheese', 'Cheese')]);

        const marks = bestItems.modal.querySelectorAll('[data-mwi-assumed-value]');
        expect(marks).toHaveLength(1);
        expect(marks[0].textContent).toBe('*');
        expect(marks[0].closest('tr').textContent).toContain('Gatherer Cape');
        expect(marks[0].title).toContain('floor');
    });

    test('the marker is worded by the setting: refined on nothing is complete, mirror with no mirror price is a floor', () => {
        draw([entry(CAPE, 'Gatherer Cape'), entry(`${CAPE}_refined`, 'Gatherer Cape (Refined)')]);
        let [plain, refined] = [...bestItems.modal.querySelectorAll('[data-mwi-assumed-value]')];
        expect(plain.title).toContain('floor');
        expect(refined.title).toContain('counts as nothing');
        expect(refined.title).not.toContain('floor');

        settings.values.untradableCapeBaseValue = 'mirror';
        delete market.prices['/items/mirror_of_protection'];
        draw([entry(CAPE, 'Gatherer Cape'), entry(`${CAPE}_refined`, 'Gatherer Cape (Refined)')]);
        [plain, refined] = [...bestItems.modal.querySelectorAll('[data-mwi-assumed-value]')];
        for (const mark of [plain, refined]) {
            expect(mark.title).toContain('Mirror of Protection, which has no price, so this is a floor');
            expect(mark.title).not.toContain('counts as nothing');
        }
        delete settings.values.untradableCapeBaseValue;
    });

    test('on the mirror setting the marker names the base value it assumed, and a refined cape still gets one', () => {
        settings.values.untradableCapeBaseValue = 'mirror';
        market.prices['/items/mirror_of_protection'] = 5_000_000;
        draw([entry(CAPE, 'Gatherer Cape'), entry(`${CAPE}_refined`, 'Gatherer Cape (Refined)')]);

        const marks = [...bestItems.modal.querySelectorAll('[data-mwi-assumed-value]')];
        expect(marks).toHaveLength(2);
        expect(marks[0].title).toContain('5,000,000');
        expect(marks[0].title).not.toContain('floor');
        delete settings.values.untradableCapeBaseValue;
    });
});

describe('equipmentSignature and talismans', () => {
    test('moves with the buff state version even when the worn items are the same', () => {
        const before = bestItems.equipmentSignature();
        game.buffVersion += 1;
        expect(bestItems.equipmentSignature()).not.toBe(before);
    });
});

describe('remembering the place and hiding rows', () => {
    const row = (name, profitPerHour) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: null,
    });

    /** Open the modal the way a click on the Best Items tab does, with the rankings stubbed in */
    async function open(options) {
        vi.spyOn(bestItems, 'loadRankings').mockImplementation((type) => {
            bestItems.cachedRankings[type] = [row('a', 300), row('b', 200), row('c', 100)];
            bestItems.renderTable();
        });
        bestItems.itemsSpriteUrl = 'sprite';
        await bestItems.openModal(options);
    }

    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1].textContent);
    const ranks = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map(
            (tr) => tr.querySelector('[data-mwi-best-rank]').textContent
        );
    const hiddenKey = (owner = '1') => `alchemyBestItems_hidden_${owner}`;
    // The lists only: the hide/unhide times beside them are checked in alchemy-best-items-hidden.test.js
    const storedLists = (key) => {
        const { __events, ...lists } = store.data.get(key) || {};
        return lists;
    };
    const typeKey = (owner = '1') => `alchemyBestItems_lastType_${owner}`;
    const toggle = () => bestItems.modal.querySelector('[data-mwi-hidden-toggle]');
    const hide = (index) => bestItems.modal.querySelectorAll('[data-mwi-best-hide]')[index].click();
    const pickType = (type) => bestItems.modal.querySelector(`[data-mwi-type-tab="${type}"]`).click();

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('with nothing saved it opens on the alchemy tab the game is on', async () => {
        const detect = vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('transmute');
        await open();
        expect(bestItems.currentType).toBe('transmute');
        expect(detect).toHaveBeenCalled();
    });

    test('a type chosen in the modal is saved and reopened on, whatever tab the game shows', async () => {
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        pickType('decompose');
        expect(store.data.get(typeKey())).toBe('decompose');

        bestItems.closeModal();
        await bestItems.openModal();
        expect(bestItems.currentType).toBe('decompose');
    });

    test('opening does not save the type the game suggested', async () => {
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('transmute');
        await open();
        expect(store.writes).toEqual([]);
    });

    test('a saved value that is not a known type is ignored', async () => {
        store.data.set(typeKey(), 'unrefine-all');
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('transmute');
        await open();
        expect(bestItems.currentType).toBe('transmute');
    });

    test("another character's saved type and hidden list do not leak in", async () => {
        store.data.set(typeKey('1'), 'decompose');
        store.data.set(hiddenKey('1'), { decompose: ['/items/a'] });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        expect(bestItems.currentType).toBe('decompose');
        expect(bestItems.isHidden('decompose', '/items/a')).toBe(true);

        store.owner = '2';
        await bestItems.openModal();
        expect(bestItems.currentType).toBe('coinify');
        expect(bestItems.isHidden('decompose', '/items/a')).toBe(false);
        // A hide made now lands under the new character only, and the first one's list is untouched
        pickType('decompose');
        hide(0);
        expect(storedLists(hiddenKey('2'))).toEqual({ decompose: ['/items/a'] });
        expect(storedLists(hiddenKey('1'))).toEqual({ decompose: ['/items/a'] });

        // A character whose list has not been read yet cannot be written to from another's memory
        store.owner = '3';
        expect(bestItems.isHidden('decompose', '/items/a')).toBe(false);
        bestItems.setHidden('decompose', '/items/b', true);
        expect(store.data.has(hiddenKey('3'))).toBe(false);
    });

    test('a hide is per alchemy type', async () => {
        await open();
        pickType('coinify');
        hide(0);
        expect(names()).toEqual(['b', 'c']);
        pickType('decompose');
        expect(names()).toEqual(['a', 'b', 'c']);
        expect(storedLists(hiddenKey())).toEqual({ coinify: ['/items/a'] });
        // A tab click never rewrites the hidden list
        expect(store.writes.filter(([key]) => key === hiddenKey())).toHaveLength(1);
    });

    test('hidden rows do not count in the rank numbers, and "Show hidden (N)" counts them', async () => {
        await open();
        pickType('coinify');
        expect(toggle().style.display).toBe('none');
        hide(0);
        expect(ranks()).toEqual(['1', '2']);
        expect(toggle().style.display).toBe('');
        expect(toggle().textContent).toBe('Show hidden (1)');
        hide(0);
        expect(toggle().textContent).toBe('Show hidden (2)');
    });

    test('Show hidden draws them dimmed where they would rank, unranked, with a control to unhide', async () => {
        await open();
        pickType('coinify');
        hide(1);
        toggle().click();
        expect(names()).toEqual(['a', 'b', 'c']);
        expect(ranks()).toEqual(['1', '', '2']);
        const hiddenRow = bestItems.modal.querySelector('[data-mwi-best-hidden-row]');
        expect(hiddenRow.style.opacity).toBe('0.5');
        expect(toggle().textContent).toBe('Hide hidden (1)');

        hiddenRow.querySelector('[data-mwi-best-unhide]').click();
        expect(names()).toEqual(['a', 'b', 'c']);
        expect(storedLists(hiddenKey())).toEqual({ coinify: [] });
        // Nothing left hidden: the toggle goes and the reveal switches itself off
        expect(toggle().style.display).toBe('none');
        expect(bestItems.showHidden).toBe(false);
    });

    test('Show hidden brings rows back even when the ranked list is at its 100-row cap', async () => {
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        store.data.set(hiddenKey(), { coinify: ['/items/r5', '/items/r150'] });
        vi.spyOn(bestItems, 'loadRankings').mockImplementation((type) => {
            bestItems.cachedRankings[type] = Array.from({ length: 160 }, (_, i) => row(`r${i}`, 1000 - i));
            bestItems.renderTable();
        });
        bestItems.itemsSpriteUrl = 'sprite';
        await bestItems.openModal();
        expect(names()).not.toContain('r5');
        toggle().click();
        // The hidden rows are drawn in their sorted place: one inside the top 100, one past it, both visible
        const drawn = names();
        expect(drawn[5]).toBe('r5');
        expect(drawn).toContain('r150');
        expect(bestItems.modal.querySelectorAll('[data-mwi-best-hidden-row]')).toHaveLength(2);
        expect(ranks()[6]).toBe('6');

        // Unhide from the shown row persists
        bestItems.modal.querySelector('[data-mwi-best-unhide]').click();
        expect(storedLists(hiddenKey())).toEqual({ coinify: ['/items/r150'] });
    });

    test('the toggle says how many hidden items the other filters let through', async () => {
        store.data.set(hiddenKey(), { coinify: ['/items/a', '/items/b'] });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        expect(toggle().textContent).toBe('Show hidden (2)');
        bestItems.searchQuery = 'a';
        bestItems.renderTable();
        expect(toggle().textContent).toBe('Show hidden (1 of 2)');
        expect(toggle().title).toContain('2 items are hidden');
    });

    test('hiding every row says so rather than claiming nothing is eligible', async () => {
        await open();
        pickType('coinify');
        hide(0);
        hide(0);
        hide(0);
        const text = bestItems.modal.querySelector('[data-mwi-best-table]').textContent;
        expect(text).toContain('Every matching item is hidden');
        expect(toggle().textContent).toBe('Show hidden (3)');
    });

    test('clicking the hide control does not open the row breakdown', async () => {
        await open();
        pickType('coinify');
        const toggled = vi.spyOn(bestItems, 'toggleBreakdown');
        hide(0);
        expect(toggled).not.toHaveBeenCalled();
    });

    test('a hidden list read from storage is applied on opening, and junk in it is dropped', async () => {
        store.data.set(hiddenKey(), { coinify: ['/items/b', 7], bogus: ['/items/a'] });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        expect(names()).toEqual(['a', 'c']);
        expect(bestItems.hidden.coinify).toEqual(['/items/b']);
    });

    test('a failed read of the hidden list refuses hides instead of writing over the saved list', async () => {
        store.data.set(hiddenKey(), { coinify: ['/items/b', '/items/c'] });
        store.failReads = true;
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        expect(bestItems.prefsOwner).toBeNull();
        hide(0);
        expect(store.writes).toEqual([]);
        expect(storedLists(hiddenKey())).toEqual({ coinify: ['/items/b', '/items/c'] });

        // Once a read works the list loads and hiding is allowed again
        store.failReads = false;
        await bestItems.openModal();
        expect(names()).toEqual(['a']);
        hide(0);
        expect(storedLists(hiddenKey())).toEqual({ coinify: ['/items/b', '/items/c', '/items/a'] });
    });

    test('a hide keeps what another tab or a sync pull stored behind the open modal', async () => {
        store.data.set(hiddenKey(), { coinify: ['/items/c'] });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        store.data.set(hiddenKey(), { coinify: ['/items/c', '/items/b'], decompose: ['/items/z'] });
        hide(0);
        expect(storedLists(hiddenKey())).toEqual({
            coinify: ['/items/c', '/items/b', '/items/a'],
            decompose: ['/items/z'],
        });
        // Memory follows what was stored
        await vi.waitFor(() => expect(bestItems.isHidden('coinify', '/items/b')).toBe(true));
    });

    test('a hide and an unhide each record when they happened, beside an old-shape list', async () => {
        store.data.set(hiddenKey(), { coinify: ['/items/c'] });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        hide(0);
        const afterHide = store.data.get(hiddenKey());
        expect(afterHide.coinify).toEqual(['/items/c', '/items/a']);
        expect(afterHide.__events.coinify['/items/a']).toEqual({ t: expect.any(Number), h: 1 });
        // The item the old-shape list already held has no time yet: it is not invented
        expect(afterHide.__events.coinify['/items/c']).toBeUndefined();

        bestItems.modal.querySelector('[data-mwi-hidden-toggle]').click();
        bestItems.modal.querySelector('[data-mwi-best-unhide]').click();
        await vi.waitFor(() => expect(store.data.get(hiddenKey()).__events.coinify['/items/a'].h).toBe(0));
        expect(store.data.get(hiddenKey()).coinify).not.toContain('/items/a');
    });

    test('lists for types this build does not know are written back untouched', async () => {
        store.data.set(hiddenKey(), { coinify: [], unrefine: ['/items/q'], future: 'x' });
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        hide(0);
        expect(storedLists(hiddenKey())).toEqual({ coinify: ['/items/a'], unrefine: ['/items/q'], future: 'x' });
    });

    test('a hide made while the saved list was being read is not undone by the read', async () => {
        vi.spyOn(bestItems, 'detectAlchemyType').mockReturnValue('coinify');
        await open();
        pickType('coinify');
        const load = bestItems.loadPrefs();
        hide(0);
        await load;
        expect(bestItems.isHidden('coinify', '/items/a')).toBe(true);
    });

    describe('the return control on the marketplace', () => {
        const marketplace = () => {
            document.body.insertAdjacentHTML(
                'beforeend',
                `<div class="MuiTabs-flexContainer" role="tablist">
                    <button role="tab">Market Listings</button><button role="tab">My Listings</button>
                </div>`
            );
            const strip = document.querySelector('.MuiTabs-flexContainer');
            // happy-dom does no layout: say the strip is on screen
            Object.defineProperty(strip, 'offsetParent', { value: document.body });
            strip.getBoundingClientRect = () => ({ width: 400 });
            return strip;
        };
        const returnTab = () => document.querySelector('[data-mwi-best-items-return]');
        const link = () => bestItems.modal.querySelector('tbody tr td:nth-child(2) span');

        test('a row click that navigates arms a tab, and pressing it reopens the same type', async () => {
            nav.game = { id: 'game' };
            bestItems.isInitialized = true;
            await open();
            pickType('transmute');
            marketplace();
            link().click();
            // Closed so the market page is in view
            expect(bestItems.modal.style.display).toBe('none');
            await vi.waitFor(() => expect(returnTab()).not.toBeNull());
            expect(returnTab().textContent).toContain('Best Items');
            expect(returnTab().textContent).toContain('Transmute');

            bestItems.currentType = 'coinify';
            returnTab().click();
            await vi.waitFor(() => expect(bestItems.modal.style.display).toBe('flex'));
            expect(nav.opened).toEqual([{ itemHrid: null, actionType: 'transmute' }]);
            expect(nav.tabSelected).toEqual(['transmute']);
            expect(bestItems.currentType).toBe('transmute');
            // Pressing it spends it
            expect(returnTab()).toBeNull();
        });

        test('the tab is still armed on a client whose tabs are not in English', async () => {
            await open();
            pickType('decompose');
            // The strip is found by where it sits, inside the marketplace panel
            const strip = marketplace();
            strip.innerHTML = '<button role="tab">市场</button><button role="tab">我的挂单</button>';
            const panel = document.createElement('div');
            panel.className = 'MarketplacePanel_marketplacePanel__x1';
            strip.replaceWith(panel);
            panel.appendChild(strip);
            link().click();
            await vi.waitFor(() => expect(returnTab()).not.toBeNull());
            expect(returnTab().textContent).toContain('Decompose');
        });

        test('no tab is armed when the game refused the navigation', async () => {
            const tabs = await import('../../utils/marketplace-tabs.js');
            tabs.navigateToMarketplace.mockReturnValueOnce(false);
            await open();
            marketplace();
            link().click();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(returnTab()).toBeNull();
            // Nowhere to go, so the window stays where the player was
            expect(bestItems.modal.style.display).toBe('flex');
        });

        test('a second click replaces the tab rather than adding another', async () => {
            await open();
            pickType('coinify');
            marketplace();
            link().click();
            await vi.waitFor(() => expect(returnTab()).not.toBeNull());
            link().click();
            await vi.waitFor(() => expect(document.querySelectorAll('[data-mwi-best-items-return]')).toHaveLength(1));
        });

        test('disable() removes the tab and cancels one still waiting for the strip', async () => {
            await open();
            pickType('coinify');
            marketplace();
            link().click();
            await vi.waitFor(() => expect(returnTab()).not.toBeNull());
            bestItems.disable();
            expect(returnTab()).toBeNull();
            expect(bestItems.returnTab.armed).toBe(false);

            // A tab still waiting on a strip that never came is cancelled too
            document.body.innerHTML = '';
            await open();
            pickType('coinify');
            link().click();
            bestItems.disable();
            marketplace();
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(returnTab()).toBeNull();
        });

        test('the scroll spot is put back on the redraw after a return, and a type switch forgets it', async () => {
            await open();
            pickType('decompose');
            await bestItems.openModal({ type: 'decompose', scrollTop: 240 });
            bestItems.renderTable();
            expect(bestItems.modal.firstElementChild.scrollTop).toBe(240);
            pickType('coinify');
            expect(bestItems.pendingScroll).toBeNull();
        });
    });
});

describe('the Include retransmuting box', () => {
    // The real ability-book family: every book drops all eight at 0.125, success 0.5. After the mock's 4% tax a
    // sell value is 0.96 x the bid, so the bids below are the after-tax figures of the hand calculation
    // (revive 10, insanity 1000, the rest 20) divided by 0.96. With 10,000 gold/hr over 1000 attempts/hr an extra
    // attempt costs 10: the seven cheap books retransmute at x = 52.5 / 0.5625 = 93.33, insanity is sold, and the
    // first attempt gains 0.5 x 0.125 x ((x - 10) + 6 x (x - 20)) x 1000 = 32,708 an hour over the plain 5,000.
    const BOOKS = ['revive', 'insanity', 'invincible', 'speed_aura', 'guardian_aura', 'fierce_aura', 'critical_aura']
        .concat('mystic_aura')
        .map((name) => `/items/${name}`);
    const GOLD_RATE = 'actionPanel_craftingPlanGoldPerHour';
    const ADJUSTED = 5000 + 0.5 * 0.125 * (93.3333333333 - 10 + 6 * (93.3333333333 - 20)) * 1000;
    // Per hour of the clock: that hour of first attempts takes 1.77778 hours, whose extra time was charged at 10,000.
    // The same seven books still go back in with the time charged at this figure instead
    const EXTRA_HOURS = 0.7777777778;
    const CLOCK = (ADJUSTED + 10_000 * EXTRA_HOURS) / (1 + EXTRA_HOURS);

    const plain = (hrid, profitPerHour) => ({
        actionType: 'transmute',
        itemHrid: hrid,
        enhancementLevel: 0,
        requirementCosts: [{ itemHrid: hrid, count: 1, price: 20 }],
        successRate: 0.5,
        actionsPerHour: 1000,
        netProfitPerAttempt: 5,
        profitPerHour,
        winningCatalystHrid: null,
        winningTeaUsed: false,
    });
    const row = (hrid, profitPerHour) => ({
        itemHrid: hrid,
        name: hrid.split('/').pop(),
        itemLevel: 10,
        itemPrice: 20,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: plain(hrid, profitPerHour),
    });
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent);
    const box = () => bestItems.modal.querySelector('[data-mwi-include-retransmute]');
    const boxLabel = () => bestItems.modal.querySelector('[data-mwi-include-retransmute-label]');
    const tick = (checked) => {
        box().checked = checked;
        box().dispatchEvent(new Event('change'));
    };
    /** The Profit/hr cell of a row, by item */
    const profitCell = (name) =>
        [...bestItems.modal.querySelectorAll('tbody tr')].find((tr) => tr.children[1]?.textContent === name)
            .children[4];

    function fixture() {
        bestItems.invalidateCache();
        game.items = {};
        market.bids = {};
        for (const hrid of BOOKS) {
            game.items[hrid] = {
                alchemyDetail: {
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: BOOKS.map((book) => ({
                        itemHrid: book,
                        dropRate: 0.125,
                        minCount: 1,
                        maxCount: 1,
                    })),
                },
            };
            market.attemptTerms[hrid] = {
                successRate: 0.5,
                actionsPerHour: 1000,
                catalystCostPerAttempt: 0,
                coinCost: 0,
                bulkMultiplier: 1,
            };
            market.bids[hrid] = 20 / 0.96;
        }
        market.bids['/items/revive'] = 10 / 0.96;
        market.bids['/items/insanity'] = 1000 / 0.96;
        // A transmute whose outputs have no table of their own: nothing to retransmute
        game.items['/items/dud'] = {
            alchemyDetail: {
                transmuteSuccessRate: 0.5,
                transmuteDropTable: [{ itemHrid: '/items/dust', dropRate: 1, minCount: 1, maxCount: 1 }],
            },
        };
        game.items['/items/dust'] = { alchemyDetail: null };
        market.bids['/items/dust'] = 1;
        settings.values[GOLD_RATE] = 10_000;
        bestItems.createModal();
        // Open, as the live handlers require
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'transmute';
        // Profit/hr order puts the plain winner first
        bestItems.cachedRankings.transmute = [row('/items/dud', 9000), row('/items/invincible', 5000)];
        bestItems.renderTable();
    }

    /** The real ranking path over the same items: game data, the calculator, the cap and the box's own listener */
    function ranked() {
        fixture();
        for (const [hrid, item] of Object.entries(game.items)) {
            game.items[hrid] = { ...item, name: hrid.split('/').pop(), itemLevel: 10 };
        }
        game.initClientData = { itemDetailMap: game.items, actionDetailMap: {} };
        calculator.transmute.mockImplementation((hrid) =>
            hrid === '/items/dud' || hrid === '/items/invincible'
                ? {
                      ...plain(hrid, hrid === '/items/dud' ? 9000 : 5000),
                      dropRevenues: (hrid === '/items/dud' ? ['/items/dust'] : BOOKS).map((drop) => ({
                          itemHrid: drop,
                          dropsPerHour: 62.5,
                          revenuePerHour: 1,
                          dropRate: 0.125,
                          isSelfReturn: drop === hrid,
                      })),
                  }
                : null
        );
        bestItems.subscribePricingChanges();
    }
    const settle = () => vi.waitFor(() => expect(bestItems.modal.textContent).not.toContain('checking'));
    afterEach(() => bestItems.unsubscribePricingChanges());

    test('ticking it makes Profit/hr count retransmuting, in the order and the hover too; unticking goes back', async () => {
        ranked();
        bestItems.loadRankings('transmute');
        await settle();
        expect(names()).toEqual(['dud', 'invincible']);
        expect(profitCell('invincible').textContent).toBe(formatKMB(5000));
        expect(profitCell('invincible').title).toBe('');

        tick(true);
        await settle();
        expect(settings.values.alchemy_bestItems_retransmute).toBe(true);
        expect(names()).toEqual(['invincible', 'dud']);
        expect(profitCell('invincible').textContent).toBe(formatKMB(Math.round(CLOCK)));
        expect(profitCell('invincible').title).toContain(`Selling every output instead: ${formatKMB(5000)}/hr`);
        expect(profitCell('invincible').title).toContain('Sold: insanity');
        expect(profitCell('invincible').title).toContain('Retransmuted: revive');
        expect(profitCell('invincible').title).not.toContain('Not capped');
        // Nothing to retransmute: the plain figure, with nothing said about it
        expect(profitCell('dud').textContent).toBe(formatKMB(9000));
        expect(profitCell('dud').title).toBe('');
        // No column of its own
        expect([...bestItems.modal.querySelectorAll('thead th')].map((th) => th.firstChild.textContent)).toEqual([
            '#',
            'Item',
            'Lvl',
            'Catalyst',
            'Profit/hr',
            'Profit/action',
            'XP/hr',
        ]);
        bestItems.modal.querySelector('tbody tr').click();
        expect(bestItems.modal.querySelector('[data-mwi-retransmute-note]')).not.toBeNull();

        tick(false);
        await settle();
        expect(names().filter((name) => name === 'dud' || name === 'invincible')).toEqual(['dud', 'invincible']);
        expect(profitCell('invincible').textContent).toBe(formatKMB(5000));
    });

    test('a transmute that pays more than its outputs would going round again keeps its plain figure and place', async () => {
        ranked();
        // At 10,000 gold an hour every cheap book still beats selling, but an hour of first
        // attempts now earns far more than an hour of retransmuting
        calculator.transmute.mockImplementation((hrid) =>
            hrid === '/items/dud' || hrid === '/items/invincible'
                ? { ...plain(hrid, hrid === '/items/dud' ? 900_000 : 800_000), dropRevenues: [] }
                : null
        );
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        expect(names()).toEqual(['dud', 'invincible']);
        expect(profitCell('invincible').textContent).toBe(formatKMB(800_000));
        expect(profitCell('invincible').title).toBe('');
        expect(bestItems.cachedRankings.transmute.some((entry) => entry.retransmute)).toBe(false);
    });

    test('the volume cap is worked out on what the retransmuting plan sells, over the time it takes', async () => {
        ranked();
        liquidity.throttleByItem['/items/insanity'] = 0.5;
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        const call = liquidity.calls.find(({ goldPerHour }) => Math.round(goldPerHour) === Math.round(CLOCK));
        // Only insanity is sold: 62.5 an hour from the first attempts, and 0.0625 from each of 777.78 extra ones
        expect(call.sells.map((sold) => sold.itemHrid)).toEqual(['/items/insanity']);
        expect(call.sells[0].unitsPerHour).toBeCloseTo((62.5 + 777.7778 * 0.0625) / 1.7777778, 4);
        expect(profitCell('invincible').textContent).toBe(`${formatKMB(Math.round(CLOCK / 2))}vol-capped`);
    });

    test('each sale of the plan carries what it earns, and first-attempt finds are added once', () => {
        fixture();
        const counted = bestItems.withRetransmute(row('/items/invincible', 5000));
        const plainSale = bestItems.rowSells(counted);
        expect(plainSale).toHaveLength(1);
        // 62.5 first copies and 777.78 x 0.0625 more, each worth 1,000 after tax, over the 1.7778 hours they take
        expect(plainSale[0].revenuePerHour).toBeCloseTo(((62.5 + 777.7778 * 0.0625) * 1000) / 1.7777778, 0);
        // What it sells and Profit/hr are of the same hour: an attempt costs nothing here but the plain figure's spend
        const plainSales = 0.5 * 0.125 * 1000 * (1000 + 10 + 6 * 20);
        expect(plainSale[0].revenuePerHour - counted.profitPerHour).toBeCloseTo((plainSales - 5000) / 1.7777778, 0);

        counted.profitData.dropRevenues = [
            { itemHrid: '/items/alchemy_essence', dropsPerHour: 16, revenuePerHour: 320, isEssence: true },
            { itemHrid: '/items/crate', dropsPerHour: 0, revenuePerHour: 0, isRare: true },
        ];
        const withFinds = bestItems.rowSells(counted);
        expect(withFinds.map((sale) => sale.itemHrid)).toEqual(['/items/insanity', '/items/alchemy_essence']);
        expect(withFinds[1].unitsPerHour).toBeCloseTo(16 / 1.7777778, 5);
        expect(withFinds[1].revenuePerHour).toBeCloseTo(320 / 1.7777778, 5);
    });

    test('the Volume cap box shows full figures while off, caps again when ticked, and hides with the main setting', async () => {
        ranked();
        liquidity.throttleByItem['/items/dust'] = 0.5;
        bestItems.loadRankings('transmute');
        await settle();
        const volumeLabel = () => bestItems.modal.querySelector('[data-mwi-volume-cap-label]');
        const volumeBox = () => bestItems.modal.querySelector('[data-mwi-volume-cap]');
        expect(volumeBox().checked).toBe(true);
        expect(profitCell('dud').textContent).toBe(`${formatKMB(4500)}vol-capped`);

        volumeBox().checked = false;
        volumeBox().dispatchEvent(new Event('change'));
        await settle();
        expect(settings.values.alchemy_bestItems_volumeCap).toBe(false);
        expect(profitCell('dud').textContent).toBe(formatKMB(9000));

        volumeBox().checked = true;
        volumeBox().dispatchEvent(new Event('change'));
        await settle();
        expect(profitCell('dud').textContent).toBe(`${formatKMB(4500)}vol-capped`);

        liquidity.enabled = false;
        bestItems.renderTable();
        expect(volumeLabel().style.display).toBe('none');
        liquidity.enabled = true;
    });

    test('the rows paint plain at once, the figure follows in slices, and a ranking replaced meanwhile never lands', async () => {
        ranked();
        settings.values.alchemy_bestItems_retransmute = true;
        // Every row ends its slice
        let now = 1_000_000;
        const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
        try {
            const first = bestItems.loadRankings('transmute');
            expect(profitCell('invincible').textContent).toBe(`${formatKMB(5000)}checking…`);
            const second = bestItems.loadRankings('transmute');
            const calls = liquidity.calls.length;
            await first;
            expect(liquidity.calls.length - calls).toBeLessThanOrEqual(5);
            await second;
        } finally {
            clock.mockRestore();
        }
        expect(profitCell('invincible').textContent).toBe(formatKMB(Math.round(CLOCK)));
    });

    test('where the cap leaves retransmuting worth less than selling, the row sells and says so', async () => {
        ranked();
        // The mock's plain list starts with revive, so insanity binds the retransmuting plan alone
        liquidity.throttleByItem['/items/insanity'] = 0.01;
        const cap = bestItems.rowSells.bind(bestItems);
        const sells = vi
            .spyOn(bestItems, 'rowSells')
            .mockImplementation((entry) => (entry.retransmute ? cap(entry) : cap(entry).slice(0, 1)));
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        sells.mockRestore();
        expect(profitCell('invincible').textContent).toBe(formatKMB(5000));
        expect(profitCell('invincible').title).toContain('Sells every output');
    });

    test('with no gold rate the box says to set one and the rows stay plain; setting one re-ranks', async () => {
        ranked();
        settings.values[GOLD_RATE] = 0;
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        expect(boxLabel().textContent).toBe('Include retransmuting (set your gold rate)');
        expect(names()).toEqual(['dud', 'invincible']);

        const { default: config } = await import('../../core/config.js');
        config.setSettingValue(GOLD_RATE, 10_000);
        await settle();
        expect(boxLabel().textContent).toBe('Include retransmuting');
        expect(names()).toEqual(['invincible', 'dud']);
    });

    test('an unpriced book makes the figure a lower bound with a leading ≥', async () => {
        ranked();
        delete market.bids['/items/mystic_aura'];
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        expect(profitCell('invincible').textContent.startsWith('≥')).toBe(true);
        expect(profitCell('invincible').title).toContain('Left out, no real sell order: mystic_aura');
        expect(bestItems.topRow.unpriced).toBe(true);
    });

    test('the box shows on the Transmute tab alone, and goes with the retransmute setting', async () => {
        ranked();
        settings.values.alchemy_bestItems_retransmute = true;
        bestItems.loadRankings('transmute');
        await settle();
        expect(boxLabel().style.display).toBe('flex');
        expect(box().checked).toBe(true);

        const { default: config } = await import('../../core/config.js');
        config.setSettingValue('alchemy_retransmute', false);
        await settle();
        expect(boxLabel().style.display).toBe('none');
        expect(names()).toEqual(['dud', 'invincible']);

        settings.values.alchemy_retransmute = true;
        bestItems.currentType = 'decompose';
        bestItems.cachedRankings.decompose = [];
        bestItems.renderTable();
        expect(boxLabel().style.display).toBe('none');
        expect(bestItems.retransmuteIncluded()).toBe(false);
    });

    test('a saved Retransmute/hr sort from an older version becomes the box and the profit sort', () => {
        settings.values.alchemy_bestItems_sortMode = 'retransmutePerHour';
        bestItems.handleSortSettingChange();
        expect(settings.values.alchemy_bestItems_sortMode).toBe('profit');
        expect(settings.values.alchemy_bestItems_retransmute).toBe(true);
        expect(bestItems.sortMode).toBe('profit');
    });

    describe('clicking a column heading', () => {
        const heading = (name) =>
            [...bestItems.modal.querySelectorAll('thead th')].find((th) => th.textContent.startsWith(name));
        const arrows = () =>
            [...bestItems.modal.querySelectorAll('[data-mwi-sort-arrow]')].map((arrow) => [
                arrow.parentElement.firstChild.textContent,
                arrow.getAttribute('data-mwi-sort-arrow'),
            ]);
        const CATALYST = '/items/catalyst_of_transmutation';
        // Levels, catalysts, XP and profits that tie
        const many = () => {
            fixture();
            bestItems.cachedRankings.transmute = [
                { ...row('/items/dud', 9000), itemLevel: 60, xpPerHour: 5 },
                { ...row('/items/invincible', 5000), itemLevel: 40, xpPerHour: 9, catalyst: CATALYST },
                { ...row('/items/apple', 5000), itemLevel: 40, xpPerHour: 7 },
                { ...row('/items/cheese', -20), itemLevel: 90, xpPerHour: 7, catalyst: CATALYST },
            ];
            bestItems.renderTable();
        };

        test('sorts by that column, and a second click reverses it; the saved sort is the button’s', () => {
            many();
            expect(arrows()).toEqual([['Profit/hr', 'desc']]);
            heading('Profit/hr').click();
            expect(arrows()).toEqual([['Profit/hr', 'asc']]);
            // invincible and apple tie and stay in the ranking's order
            expect(names()).toEqual(['cheese', 'invincible', 'apple', 'dud']);
            heading('XP/hr').click();
            expect(names()).toEqual(['invincible', 'apple', 'cheese', 'dud']);
            expect(settings.values.alchemy_bestItems_sortMode).toBe('profit');
        });

        test('level, item and catalyst sort too, and rows without a catalyst go last both ways', () => {
            many();
            heading('Lvl').click();
            expect(names()).toEqual(['cheese', 'dud', 'invincible', 'apple']);
            heading('Item').click();
            expect(names()).toEqual(['apple', 'cheese', 'dud', 'invincible']);
            heading('Catalyst').click();
            expect(names().slice(2)).toEqual(['dud', 'apple']);
            heading('Catalyst').click();
            expect(names().slice(2)).toEqual(['dud', 'apple']);
        });

        test('# and a sort button each go back to the ranking', () => {
            many();
            heading('Lvl').click();
            heading('#').click();
            expect(names()).toEqual(['dud', 'invincible', 'apple', 'cheese']);
            heading('Lvl').click();
            bestItems.modal.querySelector('[data-mwi-sort-btn="xp"]').click();
            expect(names()[0]).toBe('invincible');
            expect(arrows()).toEqual([['XP/hr', 'desc']]);
        });

        test('a redraw keeps the clicked order, another tab starts from its own, and the folded header names the best', () => {
            many();
            heading('Lvl').click();
            bestItems.renderTable();
            expect(names()[0]).toBe('cheese');
            expect(bestItems.topRow.name).toBe('dud');
            bestItems.modal.querySelector('[data-mwi-type-tab="coinify"]').click();
            expect(bestItems.columnSort).toBeNull();
        });
    });

    describe('a market update', () => {
        let reload;
        beforeEach(() => {
            vi.useFakeTimers();
            fixture();
            reload = vi.spyOn(bestItems, 'loadRankings').mockImplementation(() => Promise.resolve());
        });
        afterEach(() => {
            reload.mockRestore();
            vi.useRealTimers();
        });
        const wide = () => bestItems._onMarketUpdate();
        const moved = (...keys) => bestItems._onMarketUpdate({ full: false, keys: new Set(keys) });

        test('re-ranks an open table that counts retransmuting once the burst settles', () => {
            settings.values.alchemy_bestItems_retransmute = true;
            wide();
            expect(reload).not.toHaveBeenCalled();
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledWith('transmute');
        });

        test('re-ranks an open table in a plain sort too, so its rows are not priced on old figures', () => {
            moved('/items/invincible:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledWith('transmute');
        });

        test('a burst of updates is one re-rank', () => {
            moved('/items/invincible:0');
            vi.advanceTimersByTime(600);
            moved('/items/dud:0');
            vi.advanceTimersByTime(600);
            expect(reload).not.toHaveBeenCalled();
            vi.advanceTimersByTime(400);
            expect(reload).toHaveBeenCalledTimes(1);
        });

        test('an item no shown row prices does not re-rank a plain table', () => {
            moved('/items/something_else:0');
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();
        });

        test('a price the ranking read that no row lists (a rejected catalyst or tea) re-ranks a plain table (#1290)', () => {
            reload.mockRestore();
            const stop = vi.fn();
            marketListeners.recorder = () => ({ keys: new Set(['/items/rejected_catalyst:0']), wide: false, stop });
            try {
                bestItems.loadRankings(bestItems.currentType);
            } finally {
                marketListeners.recorder = null;
            }
            expect(stop).toHaveBeenCalledTimes(1);
            const type = bestItems.currentType;
            const ranked = bestItems.cachedRankings[type];
            reload = vi.spyOn(bestItems, 'loadRankings').mockImplementation(() => {
                // The re-rank this stands in for fills the table again
                bestItems.cachedRankings[type] = ranked;
                return Promise.resolve();
            });
            moved('/items/something_else:0');
            vi.advanceTimersByTime(1000);
            expect(reload).not.toHaveBeenCalled();
            moved('/items/rejected_catalyst:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(1);
            // Reads a memo answered unrecorded: anything may have moved the ranking
            bestItems.rankingReads[type] = { hrids: new Set(), wide: true };
            moved('/items/something_else:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(2);
        });

        test('a quote arriving for an output a row left out for want of a price re-ranks a plain table', () => {
            const base = bestItems.cachedRankings.transmute[0];
            bestItems.cachedRankings.transmute[0] = {
                ...base,
                profitData: {
                    ...base.profitData,
                    unpricedOutputs: ['/items/unquoted_drop'],
                    shopValuedOutputs: [{ itemHrid: '/items/token', sourceItemHrid: '/items/shop_source' }],
                },
            };
            moved('/items/unquoted_drop:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(1);
            moved('/items/shop_source:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(2);
        });

        test("a buy offer for any item of the token's shop re-ranks a table that sells tokens", () => {
            bestItems.rankingReads = {};
            game.initClientData = { labyrinthShopItemDetailMap: { other: { itemHrid: '/items/shop_other' } } };
            moved('/items/shop_other:0');
            vi.advanceTimersByTime(1000);
            expect(reload).not.toHaveBeenCalled();
            const base = bestItems.cachedRankings.transmute[0];
            const shopValuedOutputs = [{ itemHrid: '/items/token', sourceItemHrid: '/items/shop_source' }];
            bestItems.cachedRankings.transmute[0] = { ...base, profitData: { ...base.profitData, shopValuedOutputs } };
            moved('/items/shop_other:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(1);
            game.initClientData = null;
        });

        test('a quote for an item left out of the ranking for want of its own price re-ranks a plain table', () => {
            // The last ranking dropped it: the calculator had no price for the item itself
            bestItems.unpricedEligible = { transmute: new Set(['/items/unquoted_input']) };
            moved('/items/unquoted_input:0');
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(1);
        });

        test('a quote for an eligible item the ranking never dropped for want of a price does not re-rank', () => {
            // An earlier test leaves a wide read set behind; this one is about the unpriced set alone
            bestItems.rankingReads = {};
            // Eligible on this tab, but left out for another reason (or never left out at all)
            game.items['/items/eligible_other'] = {
                alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [{ itemHrid: '/items/revive' }] },
            };
            bestItems.unpricedEligible = { transmute: new Set(['/items/unquoted_input']) };
            moved('/items/eligible_other:0');
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();
            bestItems.unpricedEligible = {};
            moved('/items/unquoted_input:0');
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();
        });

        test('a quote for an item dropped from another tab does not re-rank', () => {
            // An earlier test leaves a wide read set behind; this one is about the unpriced set alone
            bestItems.rankingReads = {};
            game.items['/items/coin_only'] = {
                alchemyDetail: {
                    isCoinifiable: true,
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [{ itemHrid: '/items/revive' }],
                },
            };
            bestItems.unpricedEligible = { coinify: new Set(['/items/coin_only']), transmute: new Set() };
            moved('/items/coin_only:0');
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();
        });

        test('a change without a key list is wide and re-ranks', () => {
            bestItems._onMarketUpdate({ full: true });
            vi.advanceTimersByTime(1000);
            expect(reload).toHaveBeenCalledTimes(1);
        });

        test('does no work while the modal is closed, and closing cancels a pending re-rank', () => {
            wide();
            bestItems.closeModal();
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();

            const render = vi.spyOn(bestItems, 'renderTable');
            wide();
            vi.advanceTimersByTime(5000);
            expect(reload).not.toHaveBeenCalled();
            expect(render).not.toHaveBeenCalled();
            render.mockRestore();
        });

        test('the breakdown prints the after-tax unit price its total is built from, and a self-return its worth', () => {
            const base = bestItems.cachedRankings.transmute[0];
            const drop = (itemHrid, price, revenuePerHour, extra = {}) => ({
                itemHrid,
                count: 1,
                dropRate: 0.5,
                effectiveDropRate: 0.5,
                price,
                isEssence: false,
                isRare: false,
                revenuePerHour,
                dropsPerHour: 10,
                ...extra,
            });
            bestItems.cachedRankings.transmute[0] = {
                ...base,
                profitData: {
                    ...base.profitData,
                    dropRevenues: [
                        drop('/items/revive', 1000, 9600),
                        drop('/items/insanity', 500, 0, { isSelfReturn: true }),
                    ],
                },
            };
            bestItems.renderTable();
            bestItems.modal.querySelector('tbody tr').click();

            const text = bestItems.modal.querySelector('.mwi-best-items-breakdown').textContent;
            expect(text).toContain('@ 960 →');
            expect(text).not.toContain('@ 1,000');
            expect(text).toContain('@ 500 →');
        });

        test('an output some item transmutes into gets a how-many link that opens it in the Lookup tab', () => {
            const base = bestItems.cachedRankings.transmute[0];
            const drop = (itemHrid) => ({
                itemHrid,
                count: 1,
                dropRate: 0.5,
                effectiveDropRate: 0.5,
                price: 1000,
                isEssence: false,
                isRare: false,
                revenuePerHour: 100,
                dropsPerHour: 10,
            });
            const saved = game.initClientData;
            game.initClientData = {
                itemDetailMap: {
                    '/items/frenzy': { name: 'Frenzy', abilityBookDetail: { experienceGain: 10 } },
                    '/items/puncture': { name: 'Puncture', abilityBookDetail: { experienceGain: 10 } },
                    '/items/revive': { name: 'Revive' },
                    '/items/golem_essence': { name: 'Golem Essence' },
                    '/items/vampirism': {
                        name: 'Vampirism',
                        alchemyDetail: {
                            transmuteSuccessRate: 0.5,
                            transmuteDropTable: [
                                { itemHrid: '/items/frenzy', dropRate: 0.2, minCount: 1, maxCount: 1 },
                                { itemHrid: '/items/vampirism', dropRate: 0.4, minCount: 1, maxCount: 1 },
                            ],
                        },
                    },
                    '/items/abyssal_essence': {
                        name: 'Abyssal Essence',
                        alchemyDetail: {
                            transmuteSuccessRate: 0.7,
                            bulkMultiplier: 10,
                            transmuteDropTable: [
                                { itemHrid: '/items/golem_essence', dropRate: 0.333333, minCount: 1, maxCount: 1 },
                            ],
                        },
                    },
                },
            };
            bestItems.cachedRankings.transmute[0] = {
                ...base,
                profitData: {
                    ...base.profitData,
                    dropRevenues: [
                        drop('/items/frenzy'),
                        drop('/items/puncture'),
                        drop('/items/revive'),
                        drop('/items/golem_essence'),
                        // A self return is never offered, though something makes it
                        { ...drop('/items/vampirism'), isSelfReturn: true },
                    ],
                },
            };
            bestItems.renderTable();
            bestItems.modal.querySelector('tbody tr').click();

            // Any output some other item transmutes into, book or not; not a book nothing makes, not a plain item
            const links = bestItems.modal.querySelectorAll('[data-mwi-transmute-calc]');
            expect([...links].map((l) => l.getAttribute('data-mwi-transmute-calc'))).toEqual([
                '/items/frenzy',
                '/items/golem_essence',
            ]);
            expect(links[1].textContent).toBe('how many?');

            // The real click: the Lookup tab opens on that output, keeps its amount, and is scrolled to
            const scrolledTo = [];
            const realScroll = Element.prototype.scrollIntoView;
            Element.prototype.scrollIntoView = function () {
                scrolledTo.push(this);
            };
            nav.dictionary.length = 0;
            try {
                links[1].click();
            } finally {
                Element.prototype.scrollIntoView = realScroll;
            }
            expect(bestItems.panel).toBe('lookup');
            const lookup = bestItems.modal.querySelector('[data-mwi-lookup]');
            // The name as this file's data stand-in gives it
            expect(lookup.querySelector('[data-mwi-lookup-item]').value).toMatch(/golem.essence/i);
            expect(lookup.querySelector('[data-mwi-lookup-want]').value).toBe('1');
            expect(scrolledTo).toEqual([lookup]);
            // Nothing leaves the modal for the dictionary, and no box sits above the ranking
            expect(nav.dictionary).toEqual([]);
            expect(bestItems.modal.style.display).not.toBe('none');
            expect(bestItems.modal.querySelector('[data-mwi-transmute-box]')).toBeNull();
            expect([...store.data.keys()].some((key) => key.startsWith('toolasha_local_transmuteBox_'))).toBe(false);
            bestItems.showRanking();

            // The book calculator's setting does not matter here: the link is the panel's own
            settings.values.skillbook = false;
            bestItems.renderTable();
            expect(bestItems.modal.querySelectorAll('[data-mwi-transmute-calc]')).toHaveLength(2);
            delete settings.values.skillbook;
            game.initClientData = saved;
        });

        test('a redraw keeps the open breakdown row open, and a second click still closes it', () => {
            bestItems.modal.querySelector('tbody tr').click();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(1);

            bestItems.renderTable();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(1);

            bestItems.modal.querySelector('tbody tr').click();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(0);
            bestItems.renderTable();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(0);
        });

        test('closing the modal or switching the type forgets the open breakdown (#1290)', () => {
            bestItems.modal.querySelector('tbody tr').click();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(1);
            bestItems.closeModal();
            bestItems.modal.style.display = '';
            bestItems.renderTable();
            expect(bestItems.modal.querySelectorAll('.mwi-best-items-breakdown')).toHaveLength(0);

            bestItems.modal.querySelector('tbody tr').click();
            expect(bestItems.openBreakdownKey).not.toBeNull();
            const type = bestItems.currentType;
            const other = bestItems.modal.querySelector(`[data-mwi-type-tab]:not([data-mwi-type-tab="${type}"])`);
            other.click();
            expect(bestItems.openBreakdownKey).toBeNull();
        });
    });
});

describe('the folded dialog header on a ranking tab', () => {
    const line = () => bestItems.modal.querySelector('.toolasha-minimize-summary');
    const row = (name, profitPerHour) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 1,
        catalyst: null,
        profitData: null,
    });

    function draw(rows) {
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = 'coinify';
        bestItems.cachedRankings.coinify = rows;
        bestItems.renderTable();
    }

    test('names the tab and the top row, only while folded', () => {
        draw([row('donut', 1_200_000), row('cake', 3_400_000)]);
        expect(line().style.display).toBe('none');
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Coinify: cake \u00b7 3.4M/hr');
        bestItems.minimizeCtl.setCollapsed(false);
        expect(line().style.display).toBe('none');
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').textContent).not.toContain('could not be drawn');
    });

    test('a top row with unpriced outputs is a floor, as the table marks it', () => {
        const flagged = { ...row('cake', 3_400_000), profitData: { unpricedOutputs: ['/items/cake'] } };
        draw([row('donut', 1_200_000), flagged]);
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Coinify: cake \u00b7 \u22653.4M/hr (some outputs unpriced)');
    });

    test('a chain sort shows the figure the Profit/hr column shows, not the single-step winner', () => {
        draw([row('cake', 3_400_000)]);
        bestItems.differentChainStep = () => ({ figure: 9_000_000 });
        try {
            bestItems.renderTable();
            bestItems.minimizeCtl.setCollapsed(true);
            expect(line().textContent).toBe('Coinify: cake \u00b7 9.0M/hr');
        } finally {
            delete bestItems.differentChainStep;
        }
    });

    test('an empty ranking says no items, and a redraw while folded leaves the body folded', () => {
        draw([]);
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Coinify: no items');
        bestItems.cachedRankings.coinify = [row('donut', 5)];
        bestItems.renderTable();
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').style.display).toBe('none');
        bestItems.minimizeCtl.setCollapsed(false);
        expect(bestItems.modal.querySelectorAll('tbody tr').length).toBe(1);
    });

    test('a ranking that moves while folded moves the line with it, and the body stays folded', () => {
        draw([row('donut', 1_200_000)]);
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Coinify: donut \u00b7 1.2M/hr');
        bestItems.cachedRankings.coinify = [row('donut', 1_200_000), row('cake', 3_400_000)];
        bestItems.renderTable();
        expect(line().textContent).toBe('Coinify: cake \u00b7 3.4M/hr');
        expect(bestItems.modal.querySelector('[data-mwi-best-table]').style.display).toBe('none');
        // Another character's market: the old top row must not outlive the ranking it came from
        bestItems.cachedRankings.coinify = [];
        bestItems.renderTable();
        expect(line().textContent).toBe('Coinify: no items');
    });

    test('a closed dialog and a throwing read show nothing', () => {
        draw([row('donut', 5)]);
        bestItems.modal.style.display = 'none';
        expect(bestItems.minimizedSummary()).toBeNull();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        bestItems.modal.style.display = 'flex';
        vi.spyOn(bestItems, 'minimizedSummary').mockImplementation(() => {
            throw new Error('boom');
        });
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().style.display).toBe('none');
        errors.mockRestore();
    });
});

describe('the folded Best Items dialog leaves the game usable', () => {
    test('backdrop goes transparent and click-through, dropdowns hide, status line follows the title', () => {
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        const content = bestItems.modal.firstElementChild;
        const title = bestItems.modal.querySelector('[data-mwi-best-title]');
        const buy = bestItems.modal.querySelector('[data-mwi-best-pricing-buy]');
        const before = bestItems.modal.style.background;
        expect(title.nextElementSibling.className).toBe('toolasha-minimize-summary');
        bestItems.minimizeCtl.setCollapsed(true);
        expect(bestItems.modal.style.background).toBe('transparent');
        expect(bestItems.modal.style.pointerEvents).toBe('none');
        expect(content.style.pointerEvents).toBe('auto');
        expect(buy.style.display).toBe('none');
        bestItems.minimizeCtl.setCollapsed(false);
        expect(bestItems.modal.style.background).toBe(before);
        expect(bestItems.modal.style.pointerEvents).toBe('');
        expect(buy.style.display).toBe('');
    });
});
