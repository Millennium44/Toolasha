/** @vitest-environment happy-dom */

/**
 * The Best Items table's two explanations: why a row's Catalyst cell is a dash, and the "volume unknown" mark on a
 * volume-capped table. The volume cap and its measurement are the real modules; only the history host is faked.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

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

/** The pooled volume history: itemHrid -> units traded a day (absent = the host has nothing for it) */
const history = vi.hoisted(() => ({
    enabled: true,
    hasVolume: true,
    perDay: {},
    /** Set to hold every lookup open */
    gate: null,
    currentSource() {
        return { key: 'test', hasVolume: this.hasVolume };
    },
    async fetchHistory(itemHrid) {
        if (this.gate) await this.gate;
        const perDay = this.perDay[itemHrid];
        if (perDay === undefined) return null;
        const now = Math.floor(Date.now() / 1000);
        return [
            { time: now - 86_400, v: perDay, a: 1, b: 1 },
            { time: now, v: perDay, a: 1, b: 1 },
        ];
    },
}));

const marketListeners = vi.hoisted(() => ({ list: [] }));

// The code under test reads the live singleton through the bridge (split build); hand it the mocked module.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const original = await importOriginal();
    const mockedexpectedValueCalculator = await import('../market/expected-value-calculator.js');
    const mockedalchemyProfitCalculator = await import('../market/alchemy-profit-calculator.js');
    return {
        ...original,
        marketHistoryAPI: () => history,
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

const { default: bestItems } = await import('./alchemy-best-items.js');
const { resetLiquidityCache } = await import('../planner/market-liquidity.js');

const CATALYST = '/items/catalyst_of_transmutation';
const HUGE = 1e9;

/** A sale of `perHour` units an hour earning `revenuePerHour` */
const drop = (hrid, revenuePerHour, extra = {}) => ({
    itemHrid: hrid,
    dropsPerHour: 1,
    revenuePerHour,
    dropRate: 1,
    ...extra,
});

/** A calculator result for one transmute */
const result = (overrides = {}) => ({
    successRate: 0.5,
    actionsPerHour: 100,
    profitPerHour: 1000,
    winningCatalystHrid: null,
    unpricedCatalysts: [],
    dropRevenues: [drop('/items/sword', 5000)],
    ...overrides,
});

/** Results by input item: each becomes a transmutable item of the game */
function rank(results, type = 'transmute') {
    const map = {};
    for (const hrid of Object.keys(results)) {
        map[hrid] = {
            name: hrid.split('/').pop(),
            itemLevel: 1,
            alchemyDetail: {
                transmuteDropTable: [{ itemHrid: '/items/sword' }],
                decomposeItems: [{ itemHrid: '/items/sword', count: 1 }],
            },
        };
        game.items[hrid] = map[hrid];
    }
    game.initClientData = { itemDetailMap: map };
    calculator[type].mockImplementation((hrid) => results[hrid] ?? null);
    bestItems.createModal();
    bestItems.modal.style.display = 'flex';
    bestItems.currentType = type;
    return bestItems.loadRankings(type);
}

const rowOf = (name) =>
    Array.from(bestItems.modal.querySelectorAll('tbody tr')).find((tr) => tr.children[1].textContent === name);
const catalystCell = (name) => rowOf(name).children[3];
const profitCell = (name) => rowOf(name).children[bestItems.isChainMode() ? 5 : 4];
const mark = (name) => profitCell(name).querySelector('[data-mwi-volume-unknown]');
const unread = () => bestItems.modal.querySelector('[data-mwi-volume-unread]');

beforeEach(() => {
    resetLiquidityCache();
    history.enabled = true;
    history.hasVolume = true;
    history.perDay = { '/items/sword': HUGE, '/items/bread': HUGE };
    history.gate = null;
    game.items = {
        '/items/sword': { name: 'Sword', isTradable: true },
        '/items/bread': { name: 'Bread', isTradable: true },
        '/items/belt': { name: "Orion's Belt", isTradable: true },
        '/items/essence': { name: 'Essence', isTradable: true },
        // An untradable item may simply omit the field
        '/items/token': { name: 'Token' },
        '/items/coin': { name: 'Coin' },
        '/items/catalyst_of_transmutation': { name: 'Catalyst of Transmutation' },
        ...Object.fromEntries(
            ['one', 'two', 'three', 'four', 'five'].map((n) => [`/items/${n}`, { name: n, isTradable: true }])
        ),
        ...Object.fromEntries(
            ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((n) => [`/items/${n}`, { name: n, isTradable: true }])
        ),
    };
    game.skills = [];
    market.prices = {};
    market.bids = {};
    delete settings.values.profitCalc_liquidityCap;
    delete settings.values.alchemy_bestItems_volumeCap;
    settings.values.alchemy_bestItems_sortMode = 'profit';
    settings.values.alchemyBestItems_prefillLevelFilter = false;
    settings.values.alchemy_bestItems_retransmute = false;
    settings.values.alchemy_bestItems_gearOnly = false;
});

afterEach(() => {
    bestItems.cachedRankings = {};
    bestItems.sortMode = 'profit';
    bestItems.chainValues.clear();
    bestItems.chainTops.clear();
    bestItems.ownStock.clear();
    bestItems.currentType = 'coinify';
    bestItems.modal?.remove();
    bestItems.modal = null;
    bestItems.disable();
    store.data.clear();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('the Catalyst dash says why', () => {
    test('success at 100% needs no catalyst', async () => {
        await rank({ '/items/horn': result({ successRate: 1 }) });
        expect(catalystCell('horn').textContent).toBe('\u2014');
        expect(catalystCell('horn').title).toBe('No catalyst: success is already 100%');
    });

    test('below 100% with every catalyst priced, one costs more than it adds', async () => {
        await rank({ '/items/horn': result({ successRate: 0.96 }) });
        expect(catalystCell('horn').title).toBe('No catalyst: one would cost more than it adds');
    });

    test('an unpriced catalyst is named instead of being judged', async () => {
        await rank({ '/items/horn': result({ unpricedCatalysts: [CATALYST] }) });
        expect(catalystCell('horn').title).toBe(
            'No catalyst: no price for Catalyst of Transmutation, so not every catalyst was compared'
        );
    });

    test('unpriced outputs understate what a catalyst adds, so no reason is given', async () => {
        await rank({ '/items/horn': result({ unpricedOutputs: ['/items/belt'] }) });
        expect(catalystCell('horn').title).toBe('No catalyst on this setup');
    });

    test('no success rate, no hover; a chosen catalyst without a sprite is not called none', async () => {
        await rank({
            '/items/bare': result({ successRate: undefined }),
            '/items/used': result({ winningCatalystHrid: CATALYST }),
        });
        expect(catalystCell('bare').title).toBe('');
        expect(catalystCell('used').title).toBe('');
    });

    test('a retransmute row speaks of the first transmute, and gives no cost verdict below 100%', async () => {
        await rank({ '/items/horn': result({ successRate: 1 }), '/items/other': result() });
        for (const row of bestItems.cachedRankings.transmute) {
            row.retransmute = { policy: [], sells: [], extraHours: 0 };
            row.plainProfitPerHour = 1;
        }
        bestItems.renderTable();
        expect(catalystCell('horn').title).toBe('No catalyst: success is already 100% for the first transmute');
        expect(catalystCell('other').title).toBe('No catalyst on this setup');
    });

    test('a kept-outputs row was chosen on the selling basis, so only 100% is explained', async () => {
        await rank({ '/items/horn': result({ successRate: 1 }), '/items/other': result() });
        for (const row of bestItems.cachedRankings.transmute)
            Object.assign(row, { selfUse: true, marketProfitPerHour: 1 });
        bestItems.renderTable();
        expect(catalystCell('horn').title).toBe('No catalyst: success is already 100%');
        expect(catalystCell('other').title).toBe('No catalyst on this setup');
    });

    test('a chain sort describes the step it shows', async () => {
        await rank({ '/items/horn': result(), '/items/other': result() }, 'decompose');
        bestItems.sortMode = 'decomposeChainPerHour';
        const step = (successRate) =>
            result({ successRate, profitPerHour: 9000, consumableCosts: [{ itemHrid: '/items/tea' }] });
        for (const [hrid, rate] of [
            ['/items/horn', 1],
            ['/items/other', 0.6],
        ]) {
            bestItems.chainValues.set(hrid, 9000);
            bestItems.chainTops.set(hrid, step(rate));
        }
        bestItems.renderTable();
        expect(catalystCell('horn').title).toBe('No catalyst: success is already 100%');
        // The step differs from the row's own winner, so the single-step verdict does not apply to it
        expect(catalystCell('other').title).toBe('No catalyst on this setup');
    });
});

describe('the "volume unknown" mark', () => {
    /** A row selling the measured sword, so the table is known to have a volume source */
    const measuredRow = () => result();
    const unmeasuredRow = (extra = {}) => result({ dropRevenues: [drop('/items/belt', 5000)], ...extra });

    test('a measured output is not marked; an unmeasured one is, and names it', async () => {
        await rank({ '/items/a': measuredRow(), '/items/b': unmeasuredRow() });
        expect(mark('a')).toBeNull();
        expect(mark('b').textContent).toBe('volume unknown');
        expect(mark('b').title).toBe(
            "No market volume for Orion's Belt, so this Profit/hr was not checked against how much the market trades."
        );
        expect(unread()).toBeNull();
    });

    test('a watched item that traded nothing is measured: capped, not unknown', async () => {
        history.perDay['/items/belt'] = 0;
        await rank({ '/items/b': unmeasuredRow() });
        expect(mark('b')).toBeNull();
        expect(profitCell('b').textContent).toContain('vol-capped');
        expect(unread()).toBeNull();
    });

    test('a small unmeasured bonus drop is not marked; at a tenth of the revenue it is', async () => {
        const withBonus = (bonus) =>
            result({ dropRevenues: [drop('/items/sword', 1000 - bonus), drop('/items/essence', bonus)] });
        await rank({ '/items/small': withBonus(99), '/items/large': withBonus(100) });
        expect(mark('small')).toBeNull();
        expect(mark('large').title).toContain('Essence');
    });

    test('coins and untradable outputs are not market sales', async () => {
        await rank({
            '/items/a': measuredRow(),
            '/items/coins': result({ dropRevenues: [drop('/items/coin', 5000)] }),
            '/items/tokens': result({ dropRevenues: [drop('/items/token', 5000), drop('/items/sword', 100)] }),
        });
        expect(mark('coins')).toBeNull();
        expect(mark('tokens')).toBeNull();
    });

    test('unmeasured items are named biggest first, then counted', async () => {
        const hrids = ['one', 'two', 'three', 'four', 'five'].map((n) => `/items/${n}`);
        for (const n of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) history.perDay[`/items/${n}`] = HUGE;
        await rank({
            '/items/a': result({
                dropRevenues: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map((n) => drop(`/items/${n}`, 100)),
            }),
            '/items/b': result({ dropRevenues: [drop(hrids[0], 10), drop(hrids[1], 20)] }),
            '/items/c': result({ dropRevenues: hrids.map((hrid, i) => drop(hrid, 100 - i)) }),
        });
        expect(mark('b').title).toContain('No market volume for two, one,');
        expect(mark('c').title).toContain('No market volume for one, two, three +2 more,');
    });

    test('a limited row keeps only the limit mark, naming what was not checked in its hover', async () => {
        history.perDay['/items/bread'] = 0;
        await rank({ '/items/b': result({ dropRevenues: [drop('/items/bread', 5000), drop('/items/belt', 5000)] }) });
        expect(mark('b')).toBeNull();
        const limit = profitCell('b').querySelector('span');
        expect(limit.textContent).toBe('vol-capped');
        expect(limit.title).toContain("No market volume for Orion's Belt, so that was not checked.");
    });

    test('with market history off, one line above the table names the setting the cap needs', async () => {
        history.hasVolume = false;
        settings.values.market_pooledHistory = false;
        try {
            await rank({ '/items/b': unmeasuredRow() });
            expect(unread().textContent).toContain('Market: Price history panel');
            expect(unread().nextElementSibling.tagName).toBe('TABLE');
        } finally {
            delete settings.values.market_pooledHistory;
        }
    });

    test('a source that answers nothing is said once, not on every row', async () => {
        history.hasVolume = false;
        // Coins and an untradable token are not sales a volume was read for
        const mixed = result({
            dropRevenues: [drop('/items/coin', 10), drop('/items/token', 10), drop('/items/belt', 5000)],
        });
        await rank({ '/items/a': measuredRow(), '/items/b': unmeasuredRow(), '/items/c': mixed });
        expect(bestItems.modal.querySelectorAll('[data-mwi-volume-unknown]')).toHaveLength(0);
        expect(bestItems.modal.querySelectorAll('[data-mwi-volume-unread]')).toHaveLength(1);
        expect(unread().textContent).toBe(
            'Market volume could not be read for most of what this table trades, so Profit/hr here may not be ' +
                'checked against how much the market trades.'
        );
    });

    test('a measured drop shared by every row does not hide that the rest went unanswered', async () => {
        history.perDay = { '/items/essence': HUGE };
        const row = (hrid) => result({ dropRevenues: [drop(hrid, 5000), drop('/items/essence', 1)] });
        await rank({
            '/items/a': row('/items/sword'),
            '/items/b': row('/items/belt'),
            '/items/c': row('/items/bread'),
        });
        expect(bestItems.modal.querySelectorAll('[data-mwi-volume-unknown]')).toHaveLength(0);
        expect(unread()).not.toBeNull();
    });

    test('nothing while the check is still running', async () => {
        let open;
        history.gate = new Promise((resolve) => (open = resolve));
        const load = rank({ '/items/a': measuredRow(), '/items/b': unmeasuredRow() });
        expect(profitCell('b').textContent).toContain('checking');
        expect(mark('b')).toBeNull();
        expect(unread()).toBeNull();
        open();
        await load;
        expect(mark('b')).not.toBeNull();
    });

    test('nothing with the cap off, even on a table bounded before it was turned off', async () => {
        await rank({ '/items/a': measuredRow(), '/items/b': unmeasuredRow() });
        settings.values.alchemy_bestItems_volumeCap = false;
        bestItems.renderTable();
        expect(mark('b')).toBeNull();
        await bestItems.loadRankings('transmute');
        expect(mark('b')).toBeNull();
        expect(unread()).toBeNull();
    });

    test('a chain step of its own setup carries no mark', async () => {
        await rank({ '/items/a': measuredRow(), '/items/b': unmeasuredRow() }, 'decompose');
        bestItems.sortMode = 'decomposeChainPerHour';
        bestItems.chainValues.set('/items/a', 9000);
        bestItems.chainValues.set('/items/b', 9000);
        bestItems.chainTops.set('/items/b', unmeasuredRow({ profitPerHour: 9000, winningCatalystHrid: CATALYST }));
        bestItems.renderTable();
        expect(mark('b')).toBeNull();
    });

    test('retransmuting marks the row by what the whole plan sells', async () => {
        vi.spyOn(bestItems, 'retransmuteIncluded').mockReturnValue(true);
        vi.spyOn(bestItems, 'withRetransmute').mockImplementation((row) => ({
            ...row,
            ...(row.itemHrid !== '/items/a'
                ? {}
                : {
                      profitPerHour: 2000,
                      plainProfitPerHour: row.profitPerHour,
                      retransmute: {
                          policy: [],
                          sells: [{ itemHrid: '/items/belt', unitsPerHour: 1, sellValue: 5000 }],
                          extraHours: 0,
                      },
                  }),
        }));
        await rank({ '/items/a': measuredRow(), '/items/b': measuredRow() });
        expect(mark('a').title).toContain("Orion's Belt");
    });
});
