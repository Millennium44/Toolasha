/** @vitest-environment happy-dom */

/**
 * The Lookup tab's transmute rows through the real modal and the real `computeGetIt`: the transmute calculator
 * (the item dictionary's) costs them, so a transmute row's saving is the dictionary's figure for the same item and
 * amount, and the Lookup's rules (held copies, the keep list and its choices, the Retransmute setting, Iron Cow)
 * carry into it. Harness as in `alchemy-best-items-lookup.retransmute.test.js`; the essence tables are the game's.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ items: {}, owner: 'c1', loaded: true }));
const fakes = vi.hoisted(() => ({
    sources: {},
    actions: {},
    prices: {},
    volumes: {},
    lookups: [],
    keepListWrites: 0,
    keptByList: new Set(),
    inventoryListeners: [],
    reservationListeners: [],
}));
const settings = vi.hoisted(() => ({ values: {}, listeners: {} }));
const books = vi.hoisted(() => ({
    /** The setting's gold rate, which the lookup uses unless the box overrides it */
    settingGold: 10_000,
    /** hrid -> (goldRate) => {sell, retransmute, partial} | null: what the model would answer */
    figures: {},
    asked: [],
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (Object.hasOwn(settings.values, key) ? settings.values[key] : true),
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        setSettingValue: (key, value) => {
            settings.values[key] = value;
        },
        getPricingModeLabel: (mode) => mode,
        getPricingModeDisplayLabel: (mode) => mode,
        onSettingChange: (key, cb) => {
            (settings.listeners[key] ||= []).push(cb);
            return () => {
                settings.listeners[key] = settings.listeners[key].filter((c) => c !== cb);
            };
        },
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => (game.loaded ? { itemDetailMap: game.items } : null),
        getItemDetails: (hrid) => game.items[hrid] || null,
        getSkills: () => [],
        getEquipment: () => new Map(),
        getBuffStateVersion: () => 0,
        getCurrentCharacterId: () => game.owner,
        on: (event, cb) => event === 'items_updated' && fakes.inventoryListeners.push(cb),
        off: (event, cb) => {
            fakes.inventoryListeners = fakes.inventoryListeners.filter((c) => c !== cb);
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {}, lastFetchTimestamp: 1 } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../market/tooltip-prices.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
    withProfitPricingMode: (_mode, fn) => fn(),
    getPricingMode: () => 'ask',
}));
vi.mock('../market/self-use-wanted.js', () => ({
    default: {
        onChange: () => () => {},
        setKept: async () => {
            fakes.keepListWrites += 1;
            return null;
        },
        isMarked: (hrid) => fakes.keptByList.has(hrid) || Boolean(fakes.markedSell?.has(hrid)),
    },
    isKeptForSelfUse: (hrid) => fakes.keptByList.has(hrid),
    keptSignature: () => '',
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    effectiveInventory: (hrid) => fakes.held?.[hrid] ?? 0,
    onReservationsChanged: (cb) => {
        fakes.reservationListeners.push(cb);
        return () => {
            fakes.reservationListeners = fakes.reservationListeners.filter((c) => c !== cb);
        };
    },
}));
vi.mock('../../utils/retransmute-value.js', async (importOriginal) => ({
    ...(await importOriginal()),
    retransmuteBookValue: (hrid, _result, { goldRate }) => {
        books.asked.push([hrid, goldRate]);
        return goldRate > 0 ? (books.figures[hrid]?.(goldRate) ?? null) : null;
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => 'sprite.svg' } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/liquidity-cap.js', () => ({
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    sellsFromProfitData: () => [],
    prefetchLiquidity: async () => {},
    capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    liquidityMarkerHtml: () => '',
    cachedItemVolume: (hrid) => fakes.volumes[hrid] ?? null,
}));

// The live lookup: the real arithmetic over the fixture's prices and setups
vi.mock('../market/alchemy-lookup.js', async (importOriginal) => {
    const real = await importOriginal();
    const priceDeps = () => ({
        getItemDetails: (hrid) => game.items[hrid] ?? null,
        askOf: (hrid) => fakes.prices[hrid]?.ask ?? null,
        sellOf: (hrid) => (fakes.prices[hrid]?.bid != null ? fakes.prices[hrid].bid * 0.9 : null),
        candidatesOf: (_type, hrid) => [fakes.run(hrid)],
    });
    return {
        ...real,
        default: {
            ...real.default,
            defaultGoldRate: () => books.settingGold,
            // The Lookup's real quotes, which the calculator reads too
            bookPrice: (hrid, side) => (side === 'buy' ? fakes.prices[hrid]?.ask : fakes.prices[hrid]?.bid) ?? null,
            initialModeOf: (hrid) => (fakes.keptByList.has(hrid) ? 'keep' : 'sell'),
            resolveItem: (text) =>
                Object.entries(game.items).find(
                    ([, d]) => d.name.toLowerCase() === String(text).trim().toLowerCase()
                )?.[0] ?? null,
            searchItems: (text) =>
                Object.entries(game.items)
                    .filter(([, d]) => text && d.name.toLowerCase().includes(String(text).toLowerCase()))
                    .map(([hrid, d]) => ({ hrid, name: d.name })),
            lookup: async (hrid, opts) => {
                fakes.lookups.push({ hrid, want: opts.want });
                if (!game.loaded) return { status: 'notLoaded', itemHrid: hrid };
                const sources = fakes.sources[hrid] ?? [];
                const goldPerHour = opts.goldPerHour ?? books.settingGold;
                const deps = { ...priceDeps(), modeOf: opts.modeOf, heldOf: opts.heldOf, goldPerHour };
                return {
                    status: 'ok',
                    itemHrid: hrid,
                    getIt: real.computeGetIt(hrid, { ...deps, sources, want: opts.want }),
                    useIt: real.computeUseIt(hrid, { ...deps, actions: fakes.actions[hrid] ?? [] }),
                    sourceCount: sources.length,
                    bonusSourceCount: 0,
                    goldPerHour,
                    retransmuteEnabled: settings.values.alchemy_retransmute !== false,
                };
            },
        },
    };
});

const TARGET = '/items/provoke';
const BOOK = '/items/elusiveness';
const BOOK_B = '/items/vampirism';
const FRENZY = '/items/frenzy';
const SHELL = '/items/spike_shell';
const NOPRICE = '/items/mystery';

const ITEMS = {
    [TARGET]: {
        name: 'Provoke',
        alchemyDetail: {
            transmuteDropTable: [
                { itemHrid: FRENZY, minCount: 1, maxCount: 1, dropRate: 0.5 },
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.5 },
            ],
        },
    },
    // A duplicated Frenzy row, a self-return and an unpriced output
    [BOOK]: {
        name: 'Elusiveness',
        alchemyDetail: {
            transmuteDropTable: [
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.2 },
                { itemHrid: FRENZY, minCount: 1, maxCount: 1, dropRate: 0.15 },
                { itemHrid: FRENZY, minCount: 2, maxCount: 2, dropRate: 0.05 },
                { itemHrid: SHELL, minCount: 1, maxCount: 1, dropRate: 0.3 },
                { itemHrid: BOOK, minCount: 1, maxCount: 1, dropRate: 0.1 },
                { itemHrid: NOPRICE, minCount: 1, maxCount: 1, dropRate: 0.2 },
            ],
        },
    },
    [BOOK_B]: {
        name: 'Vampirism',
        alchemyDetail: {
            transmuteDropTable: [
                { itemHrid: TARGET, minCount: 1, maxCount: 1, dropRate: 0.1 },
                { itemHrid: SHELL, minCount: 1, maxCount: 1, dropRate: 0.9 },
            ],
        },
    },
    [FRENZY]: { name: 'Frenzy' },
    [SHELL]: { name: 'Spike Shell' },
    [NOPRICE]: { name: 'Mystery' },
};

const PRICES = {
    [TARGET]: { ask: 10000, bid: 9000 },
    [BOOK]: { ask: 1000, bid: 800 },
    [BOOK_B]: { ask: 500, bid: 400 },
    [FRENZY]: { ask: 2000, bid: 1800 },
    [SHELL]: { ask: 300, bid: 200 },
};

const { default: bestItems } = await import('./alchemy-best-items.js');

/** Let the lookup's awaits and the resale check settle */
async function settle() {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const q = (selector) => bestItems.modal.querySelector(selector);
const qa = (selector) => [...bestItems.modal.querySelectorAll(selector)];

/** Open the modal on the Lookup tab through its button */
function openLookup() {
    bestItems.createModal();
    bestItems.modal.style.display = 'flex';
    bestItems.currentType = 'coinify';
    q('[data-mwi-panel-tab="lookup"]').click();
}

/** Type an item name and commit it, as picking it from the list does */
async function pick(name) {
    const input = q('[data-mwi-lookup-item]');
    input.value = name;
    input.dispatchEvent(new Event('change'));
    await settle();
}

beforeEach(() => {
    game.items = { ...ITEMS };
    game.owner = 'c1';
    game.loaded = true;
    fakes.sources = { [TARGET]: [{ sourceHrid: BOOK, actionType: 'transmute' }] };
    fakes.actions = { [TARGET]: ['transmute'] };
    fakes.prices = JSON.parse(JSON.stringify(PRICES));
    fakes.volumes = {};
    fakes.lookups = [];
    fakes.keepListWrites = 0;
    fakes.keptByList = new Set();
    fakes.markedSell = new Set();
    fakes.held = {};
    fakes.inventoryListeners = [];
    fakes.reservationListeners = [];
    fakes.run = (itemHrid) => ({
        itemHrid,
        actionsPerHour: 100,
        successRate: 1,
        requirementCosts: [
            { itemHrid, count: 1 },
            { itemHrid: '/items/coin', count: 100, costPerAction: 100 },
        ],
        catalystCostPerHour: 0,
        totalTeaCostPerHour: 0,
        dropRevenues: [],
    });
    settings.values = {};
    books.settingGold = 10_000;
    books.asked = [];
    // Frenzy sells for 1,800 x 0.9 = 1,620; transmuted again it is worth 1,800 less the gold rate / 100 (1,700 at
    // 10k/hr, which wins; 1,500 at 30k/hr, which loses). Spike Shell has no table, and Mystery has no order
    books.figures = {
        [FRENZY]: (goldRate) => ({ sell: 1620, retransmute: 1800 - goldRate / 100, partial: false }),
    };
});

afterEach(() => {
    bestItems.disable();
    document.body.innerHTML = '';
});

const { createTransmuteSection } = await import('../abilities/book-transmute-section.js');
const { formatKMB } = await import('../../utils/formatters.js');

const ABYSSAL = '/items/abyssal_essence';
const GOLEM = '/items/golem_essence';
const TWILIGHT = '/items/twilight_essence';
const ESSENCE_NAMES = ['abyssal_essence', 'golem_essence', 'twilight_essence'];
const essence = (name) => ({
    name,
    alchemyDetail: {
        bulkMultiplier: 10,
        transmuteSuccessRate: 0.7,
        transmuteDropTable: ESSENCE_NAMES.map((n) => ({
            itemHrid: `/items/${n}`,
            dropRate: 0.333333,
            minCount: 1,
            maxCount: 1,
        })),
    },
});

/** The dictionary's figures for the same item and amount, with the Lookup's price reads and choices */
const dictionaryFigure = (want, options = {}) => {
    const panel = bestItems.lookupPanel;
    const section = createTransmuteSection({
        targetHrid: GOLEM,
        mode: 'box',
        priceSource: (hrid, side) => (side === 'buy' ? fakes.prices[hrid]?.ask : fakes.prices[hrid]?.bid) ?? null,
        startMode: (hrid) => panel.modeOf(hrid),
        retransmuteAllowed: () => panel.result?.retransmuteEnabled !== false && panel.result?.goldPerHour > 0,
        keptAtBuyPrice: true,
        goldRate: () => panel.goldOverride,
        ...options,
    });
    document.body.appendChild(section.element);
    section.update(want);
    const fig = section.figures().get(ABYSSAL);
    section.dispose();
    section.element.remove();
    return fig;
};
/** Open the calculator's full table (its fold is remembered between tests) */
const unfoldBox = (box) => {
    const toggle = box.querySelector('.bt-toggle');
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
};
const transmuteRow = () => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Abyssal Essence'));
const cellOf = (row) => row.children[4].textContent;
const signedKMB = (value) => `${value > 0 ? '+' : ''}${formatKMB(value)}`;
async function want(n) {
    const input = q('[data-mwi-lookup-want]');
    input.value = String(n);
    input.dispatchEvent(new Event('input'));
    await new Promise((resolve) => setTimeout(resolve, 350));
    await settle();
}
const openWorse = () =>
    q('[data-mwi-lookup-worse-toggle]')?.textContent.startsWith('▸') && q('[data-mwi-lookup-worse-toggle]').click();

describe('transmute rows through the real lookup', () => {
    beforeEach(() => {
        game.items = {
            [ABYSSAL]: essence('Abyssal Essence'),
            [GOLEM]: essence('Golem Essence'),
            [TWILIGHT]: essence('Twilight Essence'),
        };
        fakes.sources = { [GOLEM]: [{ sourceHrid: ABYSSAL, actionType: 'transmute' }] };
        fakes.actions = { [GOLEM]: ['transmute'] };
        fakes.prices = {
            [ABYSSAL]: { ask: 100, bid: 90 },
            [GOLEM]: { ask: 400, bid: 380 },
            [TWILIGHT]: { ask: 120, bid: 110 },
        };
        books.figures = {};
    });

    test("a transmute row's saving is the dictionary's figure for the same item and amount", async () => {
        openLookup();
        await pick('Golem Essence');
        await want(25);
        openWorse();
        const fig = dictionaryFigure(25);
        expect(fig.saving).not.toBeNull();
        expect(cellOf(transmuteRow())).toBe(signedKMB(fig.saving));
        expect(q('[data-mwi-lookup-transmute] .bt-need-summary').textContent).toMatch(/^Need about [\d,]+ Abyssal/);
    });

    test('copies held are charged at their sell price after tax, as on every other route', async () => {
        fakes.held = { [ABYSSAL]: 30 };
        openLookup();
        await pick('Golem Essence');
        await want(25);
        openWorse();
        const fig = dictionaryFigure(25);
        // 30 held, each worth its bid after tax instead of its ask
        const heldValue = 90 * 0.9;
        const discount = Math.min(30, fig.count) * (100 - heldValue);
        expect(discount).toBeGreaterThan(0);
        expect(cellOf(transmuteRow())).toBe(signedKMB(fig.saving + discount));
    });

    test("the Lookup's Keep / All rows choice and the keep list start the calculator's drop choices", async () => {
        openLookup();
        await pick('Golem Essence');
        await want(25);
        openWorse();
        const before = cellOf(transmuteRow());
        // All rows: Keep in the Lookup; Keep is worth the buy price there, and now in the calculator too
        bestItems.lookupPanel.setAllRows('keep');
        await settle();
        await new Promise((resolve) => setTimeout(resolve, 350));
        await settle();
        openWorse();
        const kept = dictionaryFigure(25);
        expect(cellOf(transmuteRow())).toBe(signedKMB(kept.saving));
        expect(cellOf(transmuteRow())).not.toBe(before);
        const box = q('[data-mwi-lookup-transmute]');
        unfoldBox(box);
        expect(
            box.querySelector(`.bt-mode[data-hrid="${TWILIGHT}"][data-mode="keep"]`).getAttribute('aria-pressed')
        ).toBe('true');
    });

    test('with the Retransmute setting off, the calculator transmutes no drop again', async () => {
        // Twilight sells for almost nothing, so transmuting it again wins wherever it is allowed
        fakes.prices[TWILIGHT] = { ask: 120, bid: 1 };
        // A gold rate (a retransmute figure needs one), low enough that the time is no obstacle
        books.settingGold = 1;
        openLookup();
        await pick('Golem Essence');
        await want(25);
        const box = q('[data-mwi-lookup-transmute]');
        unfoldBox(box);
        const again = () =>
            box
                .querySelector(`.bt-mode[data-hrid="${TWILIGHT}"][data-mode="retransmute"]`)
                ?.getAttribute('aria-pressed');
        expect(again()).toBe('true');
        settings.values.alchemy_retransmute = false;
        settings.listeners.alchemy_retransmute?.forEach((cb) => cb(false));
        await new Promise((resolve) => setTimeout(resolve, 350));
        await settle();
        expect(again()).not.toBe('true');
    });

    test('an Iron Cow reads market value wording in the calculator, never buying', async () => {
        openLookup();
        bestItems.lookupPanel.hooks.canBuy = () => false;
        await pick('Golem Essence');
        await want(25);
        const verdictText = q('[data-mwi-lookup-transmute] .bt-box-verdict').textContent;
        expect(verdictText).toMatch(/market value/);
        expect(verdictText).not.toMatch(/Buying is cheaper|costs under/);
    });
});
