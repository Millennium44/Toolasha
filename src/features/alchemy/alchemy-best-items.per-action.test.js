/** @vitest-environment happy-dom */

/**
 * Tests for the Best Items Profit/action column: the Profit/hr figure a row shows divided by the actions an hour
 * it was worked out on, a dash where the figure is over other actions. Rows are put in the panel ready-made.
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
    liquidity.throttleByItem = {};
    liquidity.calls = [];
    liquidity.hang = false;
    liquidity.pending = [];
    liquidity.failFor = null;
    liquidity.prefetchHook = null;
    calculator.coinify.mockReset().mockReturnValue(profit());
    calculator.decompose.mockReset().mockReturnValue(profit());
    calculator.transmute.mockReset().mockReturnValue(profit());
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

describe('the Profit/action column', () => {
    const row = (name, profitPerHour, actionsPerHour, extra = {}) => ({
        itemHrid: `/items/${name}`,
        name,
        itemLevel: 10,
        itemPrice: 0,
        profitPerHour,
        xpPerHour: 0,
        catalyst: null,
        profitData: actionsPerHour === undefined ? null : { actionsPerHour, dropRevenues: [] },
        ...extra,
    });
    function render(rows, type = 'decompose') {
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        bestItems.currentType = type;
        bestItems.cachedRankings[type] = rows;
        bestItems.renderTable();
    }
    const names = () =>
        Array.from(bestItems.modal.querySelectorAll('tbody tr')).map((tr) => tr.children[1]?.textContent);
    const cells = (name) => {
        const tr = [...bestItems.modal.querySelectorAll('tbody tr')].find((r) => r.children[1]?.textContent === name);
        const at = (col) =>
            tr.children[
                [...bestItems.modal.querySelectorAll('thead th')].findIndex(
                    (th) => th.getAttribute('data-mwi-col') === col
                )
            ];
        return { profit: at('Profit/hr'), perAction: at('Profit/action'), xp: at('XP/hr') };
    };
    const header = () => bestItems.modal.querySelector('[data-mwi-col="Profit/action"]');
    afterEach(() => {
        bestItems.columnSort = null;
        delete window.matchMedia;
    });

    test("it sits right after Profit/hr and divides that figure by the row's own actions an hour", () => {
        render([row('hood', 30_000, 100), row('cloak', 9_000, 150.5)]);
        expect([...bestItems.modal.querySelectorAll('thead th')].map((th) => th.getAttribute('data-mwi-col'))).toEqual([
            '#',
            'Item',
            'Lvl',
            'Catalyst',
            'Profit/hr',
            'Profit/action',
            'XP/hr',
        ]);
        expect(cells('hood').perAction.textContent).toBe(formatKMB(300));
        expect(cells('hood').perAction.title).toBe('Profit/hr ÷ 100 actions/hr');
        // Efficiency is inside the rate the calculator reports: 150.5 actions an hour
        expect(cells('cloak').perAction.textContent).toBe(formatKMB(Math.round(9000 / 150.5)));
        expect(cells('cloak').perAction.title).toBe('Profit/hr ÷ 150.5 actions/hr');
        expect(cells('hood').xp.textContent).toBe(formatKMB(0));
    });

    test('a loss is colored like the Profit/hr cell beside it', () => {
        render([row('loss', -5000, 100), row('gain', 5000, 100)]);
        expect(cells('loss').perAction.textContent).toBe(formatKMB(-50));
        expect(cells('loss').perAction.style.color).toBe(cells('loss').profit.style.color);
        expect(cells('gain').perAction.style.color).toBe(cells('gain').profit.style.color);
        expect(cells('loss').perAction.style.color).not.toBe(cells('gain').perAction.style.color);
    });

    test('a volume-capped row divides its uncapped figure, and says so', () => {
        render([
            row('capped', 10_000, 100, {
                uncappedProfitPerHour: 40_000,
                liquidityLimit: { kind: 'volume', note: 'n', detail: 'd' },
            }),
        ]);
        expect(cells('capped').perAction.textContent).toBe(formatKMB(400));
        expect(cells('capped').perAction.title).toContain('before the volume cap');
    });

    test('a row with no actions an hour, or no breakdown, shows a dash and sorts last whichever way', () => {
        render([row('none', 5000, 0), row('missing', 5000, undefined), row('small', 100, 100), row('big', 9000, 100)]);
        expect(cells('none').perAction.textContent).toBe('\u2014');
        expect(cells('none').perAction.title).toBe('No actions per hour for this row.');
        expect(cells('missing').perAction.textContent).toBe('\u2014');

        header().click();
        expect(names().slice(0, 2)).toEqual(['big', 'small']);
        expect(names().slice(2).sort()).toEqual(['missing', 'none']);
        // The same heading again flips it; a dash still sorts last
        header().click();
        expect(names().slice(0, 2)).toEqual(['small', 'big']);
        expect(names().slice(2).sort()).toEqual(['missing', 'none']);
        expect(header().getAttribute('aria-sort')).toBe('ascending');
    });

    test('a retransmute row has no per-action figure: its Profit/hr counts the extra attempts', () => {
        const counted = row('book', 50_000, 100, {
            retransmute: { sells: [], extraHours: 1, policy: [] },
            plainProfitPerHour: 5000,
        });
        render([counted], 'transmute');
        expect(cells('book').perAction.textContent).toBe('\u2014');
        expect(cells('book').perAction.title).toContain('retransmuting');
        expect(bestItems.rowProfitPerAction(counted)).toBeNull();
    });

    test("a chain sort's own-step figure is over other actions, so it shows a dash (not the winner's rate)", () => {
        const hood = row('hood', 10_000, 100, {
            profitData: { actionsPerHour: 100, winningCatalystHrid: null, consumableCosts: [], dropRevenues: [] },
        });
        bestItems.sortMode = 'decomposeChainPerHour';
        bestItems.chainValues.set('/items/hood', 12_345);
        bestItems.chainTops.set('/items/hood', {
            profitPerHour: 777,
            actionsPerHour: 40,
            winningCatalystHrid: '/items/prime_catalyst',
            consumableCosts: [],
        });
        render([hood]);
        // The Profit/hr cell shows the chain's step figure, and the per-action cell does not divide it by 100
        expect(cells('hood').profit.textContent).toBe(formatKMB(777));
        expect(cells('hood').perAction.textContent).toBe('\u2014');
        expect(cells('hood').perAction.title).toContain('chain');
        // A chain that kept the row's own setup shows the row's figure, so it reconciles
        bestItems.chainTops.set('/items/hood', {
            profitPerHour: 10_000,
            winningCatalystHrid: null,
            consumableCosts: [],
        });
        bestItems.renderTable();
        expect(cells('hood').perAction.textContent).toBe(formatKMB(100));
        // The chain table has eight columns: the breakdown spans all of them
        bestItems.modal.querySelector('tbody tr').click();
        expect(bestItems.modal.querySelector('.mwi-best-items-breakdown td').getAttribute('colspan')).toBe('8');
    });

    test('the breakdown spans the seven columns of a plain table', () => {
        render([row('hood', 30_000, 100, { profitData: { actionsPerHour: 100, dropRevenues: [], successRate: 1 } })]);
        bestItems.modal.querySelector('tbody tr').click();
        expect(bestItems.modal.querySelector('.mwi-best-items-breakdown td').getAttribute('colspan')).toBe('7');
    });

    test('on a phone every column gives up side padding, so the seventh fits', () => {
        const paddings = () => {
            render([row('a', 100, 100), row('b', 900, 100)]);
            const of = (selector) => [...bestItems.modal.querySelectorAll(selector)].map((cell) => cell.style.padding);
            return { heads: new Set(of('thead th')), cells: new Set(of('tbody td')) };
        };
        expect(paddings()).toEqual({ heads: new Set(['6px 8px']), cells: new Set(['4px 8px']) });
        window.matchMedia = () => ({ matches: true });
        expect(paddings()).toEqual({ heads: new Set(['6px 4px']), cells: new Set(['4px']) });
    });

    test('on a phone the heading is shortened but sorts under its full name', () => {
        window.matchMedia = () => ({ matches: true });
        render([row('a', 100, 100), row('b', 900, 100)]);
        expect(header().textContent.startsWith('Profit/act')).toBe(true);
        expect(header().textContent).not.toContain('Profit/action');
        expect(header().title).toContain('Profit per action');
        header().click();
        expect(bestItems.columnSort).toEqual({ column: 'Profit/action', descending: true });
        expect(names()).toEqual(['b', 'a']);
    });
});
