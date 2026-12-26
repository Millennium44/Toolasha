/** @vitest-environment happy-dom */

/**
 * Tests for the Best Items "Self-use materials" box: every output of a Decompose or Transmute valued as a
 * material you keep, at its buy price. The calculator is mocked (its own file's problem), and so are the book
 * prices the valuation reads, so a bid with no ask can be told from a price you could pay.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { formatKMB } from '../../utils/formatters.js';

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
        recordPriceReads: () => marketListeners.recorder?.() ?? { keys: new Set(), wide: false, stop: () => {} },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        // 'alchemy_bestItems' and other gates default to on; keys tests care
        // about (the pricing mode, naming and per-side ticks) read back whatever was written.
        getSetting: (key) => (Object.hasOwn(settings.values, key) ? settings.values[key] : true),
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

// What an output costs to buy: a real ask, or nothing (a bid alone is no price you could pay)
const buy = vi.hoisted(() => ({ asks: {}, containers: {} }));
vi.mock('../market/alchemy-instead-of-buying.js', async (importOriginal) => ({
    ...(await importOriginal()),
    lookupMarketPricing: () => ({
        askOf: (hrid) => buy.asks[hrid] ?? null,
        containerValue: (hrid) => buy.containers[hrid] ?? null,
    }),
}));

const badge = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../utils/calibration-badge.js', () => ({
    appendCalibrationBadge: (...args) => badge.calls.push(args),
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
    capProfitRate: async ({ goldPerHour, sells }) => {
        liquidity.calls.push({ goldPerHour, sells });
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

const { default: config } = await import('../../core/config.js');
const { default: bestItems } = await import('./alchemy-best-items.js');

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
    liquidity.enabled = true;
    liquidity.throttleByItem = {};
    liquidity.calls = [];
    liquidity.hang = false;
    liquidity.pending = [];
    liquidity.failFor = null;
    liquidity.prefetchHook = null;
    calculator.coinify.mockReset().mockReturnValue(profit());
    calculator.decompose.mockReset().mockReturnValue(profit());
    calculator.transmute.mockReset().mockReturnValue(profit());
    buy.asks = {};
    buy.containers = {};
    delete settings.values.alchemy_bestItems_selfUse;
    delete settings.values.alchemy_bestItems_volumeCap;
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

const SELF_USE = 'alchemy_bestItems_selfUse';
const ESSENCE = '/items/alchemy_essence';
const CRATE = '/items/small_artisans_crate';

describe('the Self-use materials box', () => {
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent);
    const box = () => bestItems.modal.querySelector('[data-mwi-self-use]');
    const boxLabel = () => bestItems.modal.querySelector('[data-mwi-self-use-label]');
    const tick = (checked) => {
        box().checked = checked;
        box().dispatchEvent(new Event('change'));
    };
    const rowOf = (name) =>
        [...bestItems.modal.querySelectorAll('tbody tr')].find((tr) => tr.children[1]?.textContent === name);
    const profitCell = (name) => rowOf(name).children[4];
    const settle = () => vi.waitFor(() => expect(bestItems.modal.textContent).not.toContain('checking'));

    // Decompose a hood (bought at 200): two leather and a gem on a success (50%), 100 actions an hour, plus the
    // essence (10 an hour) and the crate (1 an hour) every alchemy action can drop
    const hoodData = (overrides = {}) => ({
        actionType: 'decompose',
        itemHrid: '/items/hood',
        requirementCosts: [{ itemHrid: '/items/hood', count: 1, price: 200, costPerAction: 200 }],
        successRate: 0.5,
        actionsPerHour: 100,
        profitPerHour: 99_000,
        winningCatalystHrid: null,
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        unpricedOutputs: [],
        dropRevenues: [
            {
                itemHrid: '/items/leather',
                dropRate: 1,
                count: 2,
                price: 400,
                revenuePerHour: 38_400,
                dropsPerHour: 100,
            },
            { itemHrid: '/items/gem', dropRate: 1, count: 1, price: 5000, revenuePerHour: 240_000, dropsPerHour: 50 },
            {
                itemHrid: ESSENCE,
                dropRate: 0.1,
                count: 1,
                price: 20,
                isEssence: true,
                revenuePerHour: 192,
                dropsPerHour: 10,
            },
            {
                itemHrid: CRATE,
                dropRate: 0.01,
                count: 1,
                price: 9000,
                isRare: true,
                revenuePerHour: 8640,
                dropsPerHour: 1,
            },
        ],
        ...overrides,
    });
    // Transmute an orb (bought at 100): itself back 10% of the time, 1-3 of a 40% output, a 20% output nobody sells
    const orbData = (overrides = {}) => ({
        actionType: 'transmute',
        itemHrid: '/items/orb',
        requirementCosts: [{ itemHrid: '/items/orb', count: 1, price: 100, costPerAction: 95 }],
        successRate: 0.5,
        actionsPerHour: 200,
        profitPerHour: 8000,
        winningCatalystHrid: null,
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        unpricedOutputs: [],
        dropRevenues: [],
        ...overrides,
    });

    function fixture(extra = {}) {
        const item = (name, alchemyDetail) => ({ name, itemLevel: 50, alchemyDetail });
        game.items = {
            '/items/hood': item('Hood', {
                decomposeItems: [
                    { itemHrid: '/items/leather', count: 2 },
                    { itemHrid: '/items/gem', count: 1 },
                ],
            }),
            '/items/orb': item('Orb', {
                transmuteDropTable: [
                    { itemHrid: '/items/orb', dropRate: 0.1, minCount: 1, maxCount: 1 },
                    { itemHrid: '/items/a', dropRate: 0.4, minCount: 1, maxCount: 3 },
                    { itemHrid: '/items/b', dropRate: 0.2, minCount: 1, maxCount: 1 },
                ],
            }),
            '/items/leather': { name: 'Leather', itemLevel: 1 },
            '/items/gem': { name: 'Gem', itemLevel: 1 },
            '/items/a': { name: 'Orb A', itemLevel: 1 },
            '/items/b': { name: 'Orb B', itemLevel: 1 },
            [ESSENCE]: { name: 'Alchemy Essence', itemLevel: 1 },
            [CRATE]: { name: 'Small Artisan’s Crate', itemLevel: 1 },
            ...extra,
        };
        game.initClientData = { itemDetailMap: game.items, actionDetailMap: {} };
        market.prices['/items/hood'] = 200;
        market.prices['/items/orb'] = 100;
        // Sell prices exist for the gem and orb B; only some have an ask
        market.bids = { '/items/gem': 5000, '/items/b': 300 };
        buy.asks = { '/items/leather': 300, [ESSENCE]: 10, '/items/a': 400 };
        buy.containers = { [CRATE]: { value: 5000, partlyUnpriced: false } };
        calculator.decompose.mockImplementation(() => hoodData());
        calculator.transmute.mockImplementation(() => orbData());
        bestItems.invalidateCache();
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.subscribePricingChanges();
    }
    afterEach(() => bestItems.unsubscribePricingChanges());

    async function open(type) {
        bestItems.currentType = type;
        bestItems.loadRankings(type);
        await settle();
    }

    test('ticking the real box values the outputs at buy price; unticking goes back to selling them', async () => {
        fixture();
        await open('decompose');
        expect(profitCell('Hood').textContent).toBe(formatKMB(99_000));

        tick(true);
        await settle();
        expect(settings.values[SELF_USE]).toBe(true);
        // Per action: 1 leather at 300 + 0.1 essence at 10 + 0.01 crate at its opened 5,000 = 351, less the 200 hood;
        // 151 over 100 actions an hour. The gem has a bid but no ask: out of the figure, never a 0
        expect(profitCell('Hood').textContent).toContain(formatKMB(15_100));
        expect(profitCell('Hood').title).toContain('materials you keep');
        expect(profitCell('Hood').title).toContain(`Selling every output instead: ${formatKMB(99_000)}/hr`);

        tick(false);
        await settle();
        expect(settings.values[SELF_USE]).toBe(false);
        expect(profitCell('Hood').textContent).toBe(formatKMB(99_000));
        expect(profitCell('Hood').title).toBe('');
    });

    test('turning the display-wide volume cap off re-ranks the open table', async () => {
        fixture();
        liquidity.throttleByItem = { '/items/leather': 0.5 };
        await open('decompose');
        expect(profitCell('Hood').textContent).toContain('vol-capped');

        liquidity.enabled = false;
        config.setSettingValue('profitCalc_liquidityCap', false);
        await settle();
        expect(profitCell('Hood').textContent).toBe(formatKMB(99_000));
    });

    test('the selling figure in the hover says it is not volume capped while the other rows are', async () => {
        fixture();
        liquidity.enabled = true;
        await open('decompose');
        tick(true);
        await settle();
        expect(profitCell('Hood').title).toContain('/hr (not capped by market volume)');

        liquidity.enabled = false;
        bestItems.renderTable();
        expect(profitCell('Hood').title).not.toContain('(not capped');
    });

    test('an output with a sell price but no buy price is flagged unpriced and left out of the figure', async () => {
        fixture();
        await open('decompose');
        tick(true);
        await settle();

        const marker = profitCell('Hood').querySelector('[data-mwi-unpriced]');
        expect(marker).not.toBeNull();
        expect(marker.title).toContain('No buy price for Gem');
        const [hood] = bestItems.cachedRankings.decompose;
        expect(hood.profitData.unpricedOutputs).toEqual(['/items/gem']);
        expect(hood.profitData.dropRevenues.map((drop) => drop.itemHrid)).not.toContain('/items/gem');
        expect(hood.profitPerHour).toBeCloseTo(15_100, 6);
    });

    test('the bonus drops are valued too: the essence at its ask and the crate at its opened value', async () => {
        fixture();
        await open('decompose');
        tick(true);
        await settle();

        const { dropRevenues } = bestItems.cachedRankings.decompose[0].profitData;
        const byItem = Object.fromEntries(dropRevenues.map((drop) => [drop.itemHrid, drop]));
        // 100 actions an hour: leather 100 a hour x 300, essence 10 x 10, crate 1 x 5,000
        expect(byItem['/items/leather'].revenuePerHour).toBeCloseTo(30_000, 6);
        expect(byItem[ESSENCE].revenuePerHour).toBeCloseTo(100, 6);
        expect(byItem[ESSENCE].isEssence).toBe(true);
        expect(byItem[CRATE].revenuePerHour).toBeCloseTo(5000, 6);
        expect(byItem[CRATE].isRare).toBe(true);
        // The breakdown draws those lines, and says what it is
        rowOf('Hood').click();
        expect(bestItems.modal.querySelector('[data-mwi-self-use-note]')).not.toBeNull();
        expect(bestItems.modal.querySelector('.mwi-best-items-breakdown').textContent).toContain('Revenue: 35.1K/hr');
    });

    test('a bonus crate with no book value and a partly priced opening is a floor, still flagged', async () => {
        fixture();
        buy.containers = { [CRATE]: { value: 5000, partlyUnpriced: true } };
        await open('decompose');
        tick(true);
        await settle();

        const [hood] = bestItems.cachedRankings.decompose;
        expect(hood.profitData.unpricedOutputs).toContain(CRATE);
        expect(profitCell('Hood').querySelector('[data-mwi-unpriced]')).not.toBeNull();
    });

    test('a row the volume cap bounds is uncapped by the box, and no sale is asked about', async () => {
        fixture();
        liquidity.throttleByItem['/items/leather'] = 0.5;
        await open('decompose');
        expect(profitCell('Hood').textContent).toContain('vol-capped');
        expect(liquidity.calls.length).toBeGreaterThan(0);

        liquidity.calls = [];
        tick(true);
        await settle();
        expect(profitCell('Hood').textContent).not.toContain('vol-capped');
        expect(profitCell('Hood').textContent).not.toContain('checking');
        expect(profitCell('Hood').textContent).toContain(formatKMB(15_100));
        // What goes in still has to be bought, so the row is asked about, but with nothing to sell
        expect(liquidity.calls.every((call) => call.sells.length === 0)).toBe(true);
        // The Volume cap setting itself is not touched: unticking the box brings the cap back
        expect(bestItems.volumeCapOn()).toBe(true);
        tick(false);
        await settle();
        expect(profitCell('Hood').textContent).toContain('vol-capped');
    });

    test('a transmute with several outputs: the self-return is worth the input, an unsold output is unpriced', async () => {
        fixture();
        await open('transmute');
        expect(profitCell('Orb').textContent).toBe(formatKMB(8000));

        tick(true);
        await settle();
        // Per action: itself 0.1 x 0.5 x 100 = 5, output A 0.4 x 2 x 0.5 x 400 = 160, so 165 against the 100 paid;
        // 65 over 200 actions an hour. Output B has a bid and no ask: unpriced
        expect(profitCell('Orb').textContent).toContain(formatKMB(13_000));
        const [orb] = bestItems.cachedRankings.transmute;
        expect(orb.profitData.unpricedOutputs).toEqual(['/items/b']);
        expect(profitCell('Orb').querySelector('[data-mwi-unpriced]').title).toContain('Orb B');
    });

    test('Profit/action follows the box: the net of one action on the outputs you keep', async () => {
        fixture();
        await open('decompose');
        const perAction = () => rowOf('Hood').children[5];
        // The seller's figure: 99,000 over 100 actions an hour
        expect(perAction().textContent).toBe(formatKMB(990));

        tick(true);
        await settle();
        // 351 of materials for a 200 hood
        expect(perAction().textContent).toBe(formatKMB(151));
        expect(perAction().title).toBe('Profit/hr ÷ 100 actions/hr');
    });

    test('a row that cannot be valued (no actions an hour) is left out, never shown at the seller figure', async () => {
        fixture();
        calculator.decompose.mockImplementation((hrid) =>
            hrid === '/items/hood' ? hoodData({ actionsPerHour: 0 }) : null
        );
        await open('decompose');
        expect(names()).toEqual(['Hood']);

        tick(true);
        await settle();
        expect(names()).toEqual([]);
    });

    test('the box is offered on Decompose and Transmute only', async () => {
        fixture();
        await open('coinify');
        expect(boxLabel().style.display).toBe('none');
        // A stored "on" never reaches a Coinify figure
        settings.values[SELF_USE] = true;
        expect(bestItems.selfUseOn('coinify')).toBe(false);
        settings.values[SELF_USE] = false;
        bestItems.currentType = 'decompose';
        bestItems.renderTable();
        expect(boxLabel().style.display).toBe('flex');
        bestItems.currentType = 'transmute';
        bestItems.renderTable();
        expect(boxLabel().style.display).toBe('flex');
    });

    test('it is off unless the setting says true (an unknown setting reads as on in the mocked config)', () => {
        fixture();
        delete settings.values[SELF_USE];
        expect(bestItems.selfUseOn('decompose')).toBe(false);
    });

    test('with Include retransmuting also on, self-use wins and the retransmute box is inert', async () => {
        fixture();
        settings.values.alchemy_retransmute = true;
        settings.values.alchemy_bestItems_retransmute = true;
        await open('transmute');
        expect(bestItems.retransmuteIncluded()).toBe(true);

        tick(true);
        await settle();
        expect(bestItems.retransmuteIncluded()).toBe(false);
        const retransmuteBox = bestItems.modal.querySelector('[data-mwi-include-retransmute]');
        expect(retransmuteBox.disabled).toBe(true);
        expect(bestItems.modal.querySelector('[data-mwi-include-retransmute-label]').textContent).toContain(
            'off while Self-use materials is on'
        );
        expect(bestItems.cachedRankings.transmute[0].retransmute).toBeUndefined();
        expect(profitCell('Orb').title).not.toContain('Counts retransmuting');
    });

    test('a chain sort keeps its figures at market prices and never swaps in its own step for a self-use row', async () => {
        fixture();
        await open('decompose');
        tick(true);
        await settle();

        bestItems.sortMode = 'decomposeChainPerHour';
        const [hood] = bestItems.cachedRankings.decompose;
        bestItems.chainValues.set('/items/hood', 12_345);
        bestItems.chainTops.set('/items/hood', {
            profitPerHour: 777,
            winningCatalystHrid: '/items/prime_catalyst',
            consumableCosts: [],
        });
        expect(bestItems.differentChainStep(hood)).toBeNull();
        expect(bestItems.chainView(hood)).toBe(hood);
        expect(bestItems.rowProfitPerHour(hood)).toBeCloseTo(15_100, 6);
        expect(bestItems.chainHover('/items/hood')).toBe('');
        bestItems.chainDetails.set('/items/hood', {
            net: 1,
            netPerHour: 2,
            seconds: 3,
            terminalValue: 4,
            ownUseCost: 5,
        });
        expect(bestItems.chainHover('/items/hood')).toContain('stays at market prices');
    });

    test('a market update reaches a self-use table whatever item moved (crate contents are in no row)', async () => {
        fixture();
        await open('decompose');
        tick(true);
        await settle();
        expect(bestItems.marketChangeReachesRankings({ full: false, keys: new Set(['/items/unrelated:0']) })).toBe(
            true
        );
    });

    test('the calibration badge, a record of sold-output figures, is not drawn beside a self-use Profit/hr', async () => {
        fixture();
        await open('decompose');
        expect(badge.calls.length).toBeGreaterThan(0);

        badge.calls = [];
        tick(true);
        await settle();
        expect(bestItems.modal.querySelector('thead')).not.toBeNull();
        expect(badge.calls).toEqual([]);
    });
});
