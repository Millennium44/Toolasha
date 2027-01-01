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
        getSetting: (key) => (Object.hasOwn(settings.values, key) ? settings.values[key] : key !== 'ironCow_enabled'),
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
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        lastFetchTimestamp: 1,
        getPrice: (hrid) => {
            if (fakes.noOffers?.has(hrid)) return { ask: null, bid: null };
            const entry = fakes.prices?.[hrid] ?? null;
            return entry && fakes.offers?.[hrid] ? { ...entry, bid: fakes.offers[hrid] } : entry;
        },
    },
}));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../market/tooltip-prices.js', () => ({ default: {} }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // The same book quotes the lookup's own price reads use, so the calculator (the dictionary's) and the other routes
    // stand on one table
    getItemPriceInfo: (hrid, options) => {
        const quote = fakes.prices?.[hrid]?.[options?.side === 'sell' ? 'bid' : 'ask'];
        if (quote == null) return { price: null, source: null, estimated: false };
        // An item in `fakes.estimated` is priced by an estimate in the calculator's reads
        return { price: quote, source: 'book', estimated: Boolean(fakes.estimated?.has(hrid)) };
    },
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
    liquidityCapEnabled: () => true,
    capProfitRateCached: ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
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
    const { saleBuyers } = await import('../../utils/alchemy-buyers.js');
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
                const deps = {
                    ...priceDeps(),
                    modeOf: opts.modeOf,
                    heldOf: opts.heldOf,
                    goldPerHour,
                    buyers: saleBuyers(),
                };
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
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1);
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
    // The debounces and the chunked draws run on the fake clock; Date stays real
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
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
    fakes.noOffers = new Set();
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
    vi.useRealTimers();
});

const { createTransmuteSection, loadOpenPref, rangeSimulator } = await import('../abilities/book-transmute-section.js');
const { formatKMB } = await import('../../utils/formatters.js');

// The ranges asserted here are seeded: a busy machine (CI) must not cut them short, as in
// book-transmute-section.test.js. The cap left a CI run with no "10th to 90th percentile" line.
const simulateRange = rangeSimulator.run;
rangeSimulator.run = (input) => simulateRange({ ...input, timeLimitMs: Infinity });

const ABYSSAL = '/items/abyssal_essence';
const GOLEM = '/items/golem_essence';
const TWILIGHT = '/items/twilight_essence';
const ESSENCE_NAMES = ['abyssal_essence', 'golem_essence', 'twilight_essence'];
// The game's essence transmute table: three essences, a third each, ten to an action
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

/** The item dictionary's calculator for the same item and amount, mounted as the dictionary mounts it */
const dictionaryFigure = async (want) => {
    // Its fold preference is read before it draws, as the dictionary page waits for it
    await loadOpenPref('dictionary');
    const section = createTransmuteSection({ targetHrid: GOLEM, mode: 'dictionary' });
    document.body.appendChild(section.element);
    section.update(want);
    const fig = section.figures().get(ABYSSAL);
    section.dispose();
    section.element.remove();
    return fig;
};
const box = () => q('[data-mwi-lookup-transmute]');
/** The Lookup's own calculator's figure for the source */
const lookupFigure = () => bestItems.lookupPanel.transmute.section.figures().get(ABYSSAL);
const transmuteRow = () => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Abyssal Essence'));
// The fixture's alchemy calculator has no attempt terms, so every transmute route's catalyst and tea spend is unknown
// and its saving is marked a ceiling (≤): these tests are about the figure itself
const cellOf = (row) => row.children[4].textContent.replace(/^≤/, '');
const signedKMB = (value) => `${value > 0 ? '+' : ''}${formatKMB(value)}`;
const pressedMode = (hrid) =>
    box().querySelector(`.bt-mode[data-hrid="${hrid}"][aria-pressed="true"]`)?.getAttribute('data-mode') ?? null;
async function redrawn() {
    await settle();
    await vi.advanceTimersByTimeAsync(350);
    await settle();
}
async function want(n) {
    const input = q('[data-mwi-lookup-want]');
    input.value = String(n);
    input.dispatchEvent(new Event('input'));
    await redrawn();
}
/** Open the worse-options fold, where a route that loses to buying is listed */
const openWorse = () => {
    const toggle = q('[data-mwi-lookup-worse-toggle]');
    if (toggle?.textContent.startsWith('▸')) toggle.click();
};
/** Open the calculator's full table (its fold is remembered between tests) */
const unfoldBox = () => {
    const toggle = box().querySelector('.bt-toggle');
    if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
};
async function openGolem() {
    openLookup();
    await pick('Golem Essence');
    await want(25);
    openWorse();
}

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

    test("a transmute row's saving is the item dictionary's figure for the same item and amount", async () => {
        await openGolem();
        const fig = await dictionaryFigure(25);
        expect(fig.saving).not.toBeNull();
        expect(cellOf(transmuteRow())).toBe(signedKMB(fig.saving));
        expect(box().querySelector('.bt-need-summary').textContent).toMatch(/^Need about [\d,]+ Abyssal/);
    });

    test('copies held are charged at their sell price after tax, as on every other route', async () => {
        fakes.held = { [ABYSSAL]: 30 };
        await openGolem();
        const fig = await dictionaryFigure(25);
        // 30 held, each charged at its bid after tax (floor(90 x 0.96) = 86) instead of its 100 ask, over the copies
        // 25 use on average (more than 30)
        expect(lookupFigure().count).toBeGreaterThan(30);
        const discount = 30 * (100 - 86);
        expect(lookupFigure().heldDiscount).toBe(discount);
        // The dictionary counts the same copies held: one figure
        expect(fig.heldDiscount).toBe(discount);
        expect(cellOf(transmuteRow())).toBe(signedKMB(fig.saving));
        expect(fig.saving).toBe(lookupFigure().saving);
        await vi.advanceTimersByTimeAsync(1);
        // The calculator under it says the same
        expect(box().querySelector('.bt-box-verdict').textContent).toContain(
            `${formatKMB(Math.round(Math.abs(fig.saving)))} total for 25`
        );
    });

    test("the calculator's source is a route in the list even when the lookup's own sums had no row for it", async () => {
        // The lookup costs no transmute setup for Golem Essence (no row from its own sums)
        fakes.sources = { [GOLEM]: [] };
        await openGolem();
        const row = transmuteRow();
        expect(row).toBeTruthy();
        expect(cellOf(row)).toBe(signedKMB(lookupFigure().saving));
        await vi.advanceTimersByTimeAsync(1);
        expect(box().querySelector('.bt-best').textContent).toContain('Abyssal Essence');
    });

    describe('the dictionary and the Lookup say the same for one item, amount and choices', () => {
        const squash = (text) => text.replace(/\s+/g, ' ').trim();
        const coinsOf = (text) => text.match(/earns ~[\d.,]+[KMB]?|~[\d.,]+[KMB]? coins/)?.[0] ?? null;
        /** The dictionary's own section for the item, mounted as the dictionary mounts it */
        async function dictionary(want) {
            await loadOpenPref('dictionary');
            const section = createTransmuteSection({ targetHrid: GOLEM });
            document.body.appendChild(section.element);
            section.update(want);
            return section;
        }
        async function compare() {
            await openGolem();
            unfoldBox();
            await vi.advanceTimersByTimeAsync(1);
            const dict = await dictionary(25);
            const dictVerdict = squash(dict.element.querySelector('.bt-verdict').textContent);
            const boxVerdict = squash(box().querySelector('.bt-box-verdict').textContent);
            expect(boxVerdict).not.toBe('');
            // Headline and breakeven, word for word
            expect(dictVerdict.startsWith(boxVerdict)).toBe(true);
            // The coins for the order
            const dictCoins = coinsOf(dict.element.querySelector('.bt-need').textContent);
            expect(dictCoins).not.toBeNull();
            expect(dictCoins).toBe(coinsOf(box().querySelector('.bt-need-summary').textContent));
            // Each source's net figure in the table
            for (const hrid of [ABYSSAL, TWILIGHT]) {
                const cell = (root) => root.querySelector(`.bt-row[data-hrid="${hrid}"]`)?.children[4]?.textContent;
                expect(cell(dict.element)).toBe(cell(box()));
            }
            expect(dict.figures().get(ABYSSAL).saving).toBe(lookupFigure().saving);
            dict.dispose();
            dict.element.remove();
        }

        test('with copies held', async () => {
            fakes.held = { [ABYSSAL]: 30 };
            await compare();
        });

        test('with an output on the keep list', async () => {
            fakes.keptByList = new Set([TWILIGHT]);
            await compare();
        });
    });

    test("the Lookup's All rows Keep starts the calculator's drops on Keep, counted at their buy price", async () => {
        await openGolem();
        const before = fakeNumber(cellOf(transmuteRow()));
        bestItems.lookupPanel.setAllRows('keep');
        await redrawn();
        openWorse();
        unfoldBox();
        expect(pressedMode(TWILIGHT)).toBe('keep');
        // Kept drops count at their buy price (the Lookup's Keep), not as nothing; spare Golems kept count nothing
        expect(lookupFigure().sideValue).toBeGreaterThan(0);
        expect(fakeNumber(cellOf(transmuteRow()))).not.toBe(before);
        expect(cellOf(transmuteRow())).toBe(signedKMB(lookupFigure().saving));
    });

    test("an output on the saved keep list starts on Keep in the calculator; the calculator's own press still wins", async () => {
        fakes.keptByList = new Set([TWILIGHT]);
        await openGolem();
        unfoldBox();
        expect(pressedMode(TWILIGHT)).toBe('keep');
        const kept = cellOf(transmuteRow());
        box().querySelector(`.bt-mode[data-hrid="${TWILIGHT}"][data-mode="sell"]`).click();
        await redrawn();
        openWorse();
        expect(pressedMode(TWILIGHT)).toBe('sell');
        expect(cellOf(transmuteRow())).not.toBe(kept);
        expect(cellOf(transmuteRow())).toBe(signedKMB(lookupFigure().saving));
    });

    test('with the Retransmute setting off, the calculator transmutes no drop again', async () => {
        // Twilight sells for almost nothing, so transmuting it again wins wherever it is allowed; the gold rate is low
        // enough that time is no obstacle
        fakes.prices[TWILIGHT] = { ask: 120, bid: 1 };
        books.settingGold = 1;
        await openGolem();
        unfoldBox();
        expect(pressedMode(TWILIGHT)).toBe('retransmute');
        settings.values.alchemy_retransmute = false;
        settings.listeners.alchemy_retransmute?.forEach((cb) => cb(false));
        await redrawn();
        expect(pressedMode(TWILIGHT)).toBe('sell');
    });

    test('Set up fills Repeat with the actions on the source alone; the retransmutes of another output are named', async () => {
        fakes.prices[TWILIGHT] = { ask: 120, bid: 1 };
        books.settingGold = 1;
        fakes.held = { [ABYSSAL]: 10_000 };
        // Dear enough to buy that the route is the best, so the line above the table names it
        fakes.prices[GOLEM] = { ask: 100_000, bid: 380 };
        await openGolem();
        const setUps = [];
        bestItems.lookupPanel.hooks.setUp = (info) => setUps.push(info);
        unfoldBox();
        expect(pressedMode(TWILIGHT)).toBe('retransmute');
        bestItems.lookupPanel.render();
        openWorse();
        const fig = lookupFigure();
        // Twilight copies are transmuted again: the order's actions are more than the ones on Abyssal Essence
        expect(fig.runs).toBeGreaterThan(fig.sourceRuns + 1);
        expect(fig.retransmutes.map((entry) => entry.itemHrid)).toContain(TWILIGHT);
        const button = transmuteRow().querySelector('[data-mwi-lookup-setup]');
        expect(button.title).toContain('Retransmutes follow, set up separately');
        expect(button.title).toContain('Twilight Essence');
        button.click();
        expect(setUps).toHaveLength(1);
        expect(setUps[0]).toMatchObject({ itemHrid: ABYSSAL, runs: Math.ceil(fig.sourceRuns - 1e-9) });
        expect(transmuteRow().children[5].textContent).toMatch(/runs \+ retransmutes/);
        // The line above the table counts the same runs the row and Set up do
        const cell = transmuteRow().children[5].textContent.split(' \u00b7 ')[0];
        expect(qa('[data-mwi-lookup-verdict]')[0].textContent).toContain(`(${cell} \u00b7 `);
    });

    describe('the route and the calculator name the same input', () => {
        // Twilight is the second source: a little dearer per Golem than Abyssal on its own
        beforeEach(() => {
            fakes.sources = {
                [GOLEM]: [
                    { sourceHrid: ABYSSAL, actionType: 'transmute' },
                    { sourceHrid: TWILIGHT, actionType: 'transmute' },
                ],
            };
            fakes.prices[TWILIGHT] = { ask: 104, bid: 60 };
            fakes.estimated = new Set();
        });
        afterEach(() => {
            fakes.estimated = new Set();
        });
        const topTransmute = () =>
            qa('[data-mwi-lookup-source]').find((r) => /Abyssal Essence|Twilight Essence/.test(r.textContent));
        const shownName = () => box().querySelector('.bt-best').textContent;
        const check = (name) => {
            expect(topTransmute().textContent).toContain(name);
            expect(shownName()).toContain(name);
            expect(cellOf(topTransmute())).toBe(signedKMB(lookupFigure().saving));
            const total = formatKMB(Math.round(Math.abs(lookupFigure().saving)));
            expect(box().querySelector('.bt-box-verdict').textContent).toContain(`${total} total for 25`);
        };
        const lookupFigure = () => {
            const name = /Twilight/.test(topTransmute().textContent) ? TWILIGHT : ABYSSAL;
            return bestItems.lookupPanel.transmute.section.figures().get(name);
        };

        test('held copies that make the dearer source the cheaper one move both', async () => {
            await openGolem();
            console.log(
                'ROWS',
                qa('[data-mwi-lookup-source]')
                    .map((r) => r.getAttribute('data-mwi-lookup-source') + ' ' + r.textContent)
                    .join(' | '),
                shownName()
            );
            check('Abyssal Essence');
            // Twilight held: charged at 57 (60 after tax) instead of 104, it now costs less than Abyssal for 25
            fakes.held = { [TWILIGHT]: 1000 };
            await want(26);
            await want(25);
            openWorse();
            check('Twilight Essence');
        });

        test('a source priced only by an estimate never leads over one with a real quote (Codex review)', async () => {
            // Twilight much cheaper, but its buy price is only an estimate (no seller): it is never named Best over
            // Abyssal's real quote, its figures are marked approximate and it has no Buy
            fakes.prices[TWILIGHT] = { ask: 20, bid: 15 };
            fakes.estimated = new Set([TWILIGHT]);
            await openGolem();
            expect(shownName()).toMatch(/^Best: transmute Abyssal Essence/);
            const verdict = qa('[data-mwi-lookup-verdict]')[0].textContent;
            expect(verdict).not.toContain('Twilight');
            const twilight = qa(`[data-mwi-lookup-source="transmute|${TWILIGHT}"]`)[0];
            expect(twilight.children[3].textContent.startsWith('~')).toBe(true);
            expect(twilight.children[4].textContent.startsWith('~')).toBe(true);
            expect(twilight.querySelector('[data-mwi-lookup-buy]')).toBeNull();
        });

        test('a source the player picks in the calculator stays shown, as Chosen', async () => {
            await openGolem();
            bestItems.lookupPanel.transmute.section.choose(TWILIGHT);
            await redrawn();
            expect(shownName()).toMatch(/^Chosen: transmute Twilight Essence/);
        });
    });

    describe('work per amount change', () => {
        const known = { unitsPerDay: 1000, days: 7, known: true };
        afterEach(() => {
            vi.restoreAllMocks();
        });

        test('with every volume already measured, the page draws once', async () => {
            fakes.volumes = { [ABYSSAL]: known, [GOLEM]: known, [TWILIGHT]: known };
            await openGolem();
            const panel = bestItems.lookupPanel;
            const render = vi.spyOn(panel, 'render');
            await want(30);
            await vi.advanceTimersByTimeAsync(50);
            expect(render).toHaveBeenCalledTimes(1);
        });

        test('the calculator draws in a task after the page, on the figures the page already shows', async () => {
            await openGolem();
            const panel = bestItems.lookupPanel;
            const need = () => box().querySelector('.bt-need-summary').textContent;
            const before = need();
            panel.want = 60;
            await panel.run();
            // The page is drawn with the calculator's figures for 60; the calculator's own lines wait for their task
            expect(need()).toBe(before);
            expect(cellOf(transmuteRow())).toBe(signedKMB(lookupFigure().saving));
            await vi.advanceTimersByTimeAsync(1);
            expect(need()).not.toBe(before);
        });

        test('the range is simulated only while Details is open', async () => {
            // A one-at-a-time input, which the range covers (a ten-at-a-time essence has none)
            const GEM = '/items/moonstone';
            const STAR = '/items/star_fragment';
            game.items = {
                [GEM]: {
                    name: 'Moonstone',
                    alchemyDetail: {
                        bulkMultiplier: 1,
                        transmuteSuccessRate: 0.8,
                        transmuteDropTable: [
                            { itemHrid: STAR, dropRate: 0.1, minCount: 1, maxCount: 1 },
                            { itemHrid: GEM, dropRate: 0.9, minCount: 1, maxCount: 1 },
                        ],
                    },
                },
                [STAR]: { name: 'Star Fragment' },
            };
            fakes.sources = { [STAR]: [{ sourceHrid: GEM, actionType: 'transmute' }] };
            fakes.actions = { [STAR]: [] };
            fakes.prices = { [GEM]: { ask: 100, bid: 90 }, [STAR]: { ask: 5000, bid: 4800 } };
            const runs = vi.spyOn(rangeSimulator, 'run');
            openLookup();
            await pick('Star Fragment');
            await want(20);
            unfoldBox();
            await want(21);
            await vi.advanceTimersByTimeAsync(1);
            expect(runs).not.toHaveBeenCalled();
            const details = box().querySelector('.bt-details');
            details.open = true;
            details.dispatchEvent(new Event('toggle'));
            expect(runs).toHaveBeenCalledTimes(1);
            expect(box().querySelector('.bt-plan').textContent).toContain('10th to 90th percentile');
            details.open = false;
            details.dispatchEvent(new Event('toggle'));
        });
    });

    test("50 Star Fragment from one Philosopher's Stone: the whole stone, less the spare fragments by their choice", async () => {
        // The game's own entries for the stone and every item its tables reach (a checked-in copy of initClientData:
        // the unquoted Sunstone and Mirror are valued through their own tables), and the test server's quotes for the
        // stone and a fragment. It once read a file only one machine has, and in CI the order had no figure
        const STONE = '/items/philosophers_stone';
        const STAR = '/items/star_fragment';
        const { PHILOSOPHERS_STONE_ITEMS: table } = await import('../../__fixtures__/philosophers-stone-items.js');
        game.items = table;
        fakes.sources = { [STAR]: [{ sourceHrid: STONE, actionType: 'transmute' }] };
        fakes.actions = { [STAR]: [] };
        // The stone's quotes; a fragment at 14,800 (740,000 for 50); sunstone and mirrors unpriced
        fakes.prices = { [STONE]: { ask: 11_640_000, bid: 10_000_000 }, [STAR]: { ask: 14_800, bid: 14_000 } };
        const stoneRow = () =>
            qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes("Philosopher's Stone"));
        const stoneFigure = () => bestItems.lookupPanel.transmute.section.figures().get(STONE);
        openLookup();
        await pick('Star Fragment');
        await want(50);
        openWorse();
        // Sold once at floor(14,000 x 0.96) = 13,440 each, the spares make the stone pay
        const sold = stoneFigure();
        expect(sold.count).toBe(1);
        expect(sold.spareTargets).toBeGreaterThan(10_000);
        const soldCost = 740_000 - sold.saving;
        expect(cellOf(stoneRow())).toBe(signedKMB(sold.saving));
        await vi.advanceTimersByTimeAsync(1);
        expect(box().querySelector('.bt-need-summary').textContent).toMatch(/\(leaves ~[\d,]+ spare Star Fragment\)/);

        // Kept spares count nothing: the cost is the whole stone and its run, and buying the 50 wins
        fakes.keptByList = new Set([STAR]);
        bestItems.lookupPanel.setAllRows('best');
        await redrawn();
        openWorse();
        const kept = stoneFigure();
        const keptCost = 740_000 - kept.saving;
        expect(keptCost).toBeGreaterThanOrEqual(11_640_000);
        expect(keptCost - soldCost).toBeCloseTo(kept.spareTargets * 13_440, 0);
        expect(kept.saving).toBeLessThan(0);
        expect(cellOf(stoneRow())).toBe(signedKMB(kept.saving));
        await vi.advanceTimersByTimeAsync(1);
        expect(box().querySelector('.bt-box-verdict').textContent).toContain('Buying is cheaper');
    });

    test('an Iron Cow reads market value in the calculator, never buying', async () => {
        openLookup();
        bestItems.lookupPanel.hooks.canBuy = () => false;
        await pick('Golem Essence');
        await want(25);
        unfoldBox();
        const text = box().textContent + [...box().querySelectorAll('[title]')].map((n) => n.title).join(' ');
        expect(text).toMatch(/market value/);
        expect(text).not.toMatch(/buying|bought|Buy prices/i);
    });
});

/** A signed K/M/B cell back to a number, for comparing two figures */
function fakeNumber(text) {
    const match = /^([+-]?)([\d.,]+)([KMB]?)$/.exec(text.trim());
    if (!match) throw new Error(`not a figure: ${text}`);
    const scale = { '': 1, K: 1e3, M: 1e6, B: 1e9 }[match[3]];
    return (match[1] === '-' ? -1 : 1) * Number(match[2].replace(/,/g, '')) * scale;
}

describe('real buyers', () => {
    const GEM = '/items/gem';
    const LUMP = '/items/lump';
    const GEODE = '/items/geode';
    const verdict = () => q('[data-mwi-lookup-verdict]');
    const rows = () => qa('[data-mwi-lookup-source]').map((row) => row.getAttribute('data-mwi-lookup-source'));
    const row = (key) => q(`[data-mwi-lookup-source="${key}"]`);
    const note = (el) => el.querySelector('[data-mwi-buyers-note]')?.textContent ?? null;
    const lookUp = async () => {
        await pick('Provoke');
        await want(10);
    };
    const single = (name, ...drops) => ({
        name,
        alchemyDetail: {
            bulkMultiplier: 1,
            transmuteSuccessRate: 1,
            transmuteDropTable: drops.map(([itemHrid, dropRate]) => ({ itemHrid, dropRate, minCount: 1, maxCount: 1 })),
        },
    });

    beforeEach(() => {
        settings.values.alchemy_retransmute = false;
        books.settingGold = 0;
        fakes.offers = {};
        // Two transmutes to the target: Geode's side output is worth far more, and nobody buys it
        game.items = {
            [TARGET]: single('Provoke', [FRENZY, 1]),
            [GEODE]: single('Geode', [TARGET, 0.5], [GEM, 0.5]),
            [LUMP]: single('Lump', [TARGET, 0.5], [SHELL, 0.5]),
            [GEM]: { name: 'Gem' },
            [SHELL]: { name: 'Spike Shell' },
            [FRENZY]: { name: 'Frenzy' },
        };
        fakes.prices = {
            [TARGET]: { ask: 10_000, bid: 9000 },
            [GEODE]: { ask: 1000, bid: 900 },
            [LUMP]: { ask: 1000, bid: 900 },
            [GEM]: { ask: 60_000, bid: 50_000 },
            [SHELL]: { ask: 300, bid: 200 },
            [FRENZY]: { ask: 20_000, bid: 18_000 },
        };
        fakes.sources = { [TARGET]: [GEODE, LUMP].map((sourceHrid) => ({ sourceHrid, actionType: 'transmute' })) };
        fakes.actions = { [TARGET]: ['transmute'] };
    });

    test("GET IT ranks and names the best route with buyers; the other stands under it, gray, with the calculator's figure", async () => {
        openLookup();
        await lookUp();
        expect(rows()[0]).toBe(`transmute|${GEODE}`);
        const saving = row(`transmute|${GEODE}`).children[4].textContent;
        expect(verdict().textContent).toContain('Transmute Geode');

        fakes.noOffers.add(GEM);
        await lookUp();
        expect(rows()).toEqual([`transmute|${LUMP}`, `transmute|${GEODE}`]);
        expect(verdict().textContent).toContain('Best: Transmute Lump');
        expect(verdict().textContent).not.toContain('buy offers');
        const geode = row(`transmute|${GEODE}`);
        expect(note(geode)).toBe('no buy offers');
        expect(geode.children[4].textContent).toBe(saving);
        expect(note(row(`transmute|${LUMP}`))).toBeNull();
        expect(geode.children[4].style.color).not.toBe(row(`transmute|${LUMP}`).children[4].style.color);
        expect(bestItems.minimizedSummary()).not.toContain('buy offers');
    });

    test('only routes nobody buys from: the best of them is named, and says so', async () => {
        fakes.sources[TARGET].pop();
        delete game.items[LUMP];
        fakes.noOffers.add(GEM);
        openLookup();
        await lookUp();
        expect(verdict().textContent).toMatch(/^Best: Transmute Geode .*, at the asking price: no buy offers$/);
        expect(bestItems.minimizedSummary()).toContain('(no buy offers)');
    });

    test('a route short of enough buyers is still named when it saves more sold straight to them', async () => {
        // Gem sells at 50,000 here; with the books wanted, 67% of what the route is worth has buyers
        fakes.offers = { [GEM]: 30_000 };
        openLookup();
        await lookUp();
        // The list keeps its order: the route with buyers first
        expect(rows()).toEqual([`transmute|${LUMP}`, `transmute|${GEODE}`]);
        expect(verdict().textContent).toMatch(/^Best: Transmute Geode .*at the asking price: buyers pay/);
        expect(bestItems.minimizedSummary()).toContain('559.0K');
        fakes.offers = { [GEM]: 100 };
        await lookUp();
        expect(verdict().textContent).toContain('Best: Transmute Lump');
        expect(bestItems.minimizedSummary()).toContain('80.9K');
    });

    test('an output sold at a price nobody pays is marked in the outputs, its worth unchanged', async () => {
        openLookup();
        await lookUp();
        q('[data-mwi-lookup-use="transmute"]').click();
        const worth = () => q(`[data-mwi-lookup-outputs] [data-mwi-lookup-line="${FRENZY}"]`).children[3];
        const before = worth().textContent;
        expect(note(worth())).toBeNull();
        fakes.noOffers.add(FRENZY);
        await lookUp();
        expect(note(worth())).toBe('no buy offers');
        expect(worth().textContent).toBe(`${before}no buy offers`);
    });

    test('USE IT marks both figures of an action nobody buys from', async () => {
        fakes.noOffers.add(FRENZY);
        openLookup();
        await lookUp();
        const action = q('[data-mwi-lookup-use="transmute"]');
        expect([...action.children].map((cell) => note(cell))).toEqual([
            null,
            null,
            'no buy offers',
            null,
            'no buy offers',
        ]);
        fakes.noOffers.clear();
        await lookUp();
        expect(note(q('[data-mwi-lookup-use="transmute"]'))).toBeNull();
    });
});
