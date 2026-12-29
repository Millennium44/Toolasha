/** @vitest-environment happy-dom */

/**
 * The Lookup tab's Retransmute choice, driven through the real modal and its real buttons: which output
 * offers it, what it starts on, what pressing each button does to the figures, the lookup's own gold rate
 * and every way it can end. The figures are the real `computeGetIt` / `computeUseIt`; the retransmute
 * model itself (covered by `retransmute-value.books.test.js` and `alchemy-lookup.retransmute.test.js`) is
 * replaced by a table of per-book figures that depends on the gold rate it is asked at.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ items: {}, owner: 'c1', loaded: true }));
const fakes = vi.hoisted(() => ({
    sources: {},
    actions: {},
    prices: {},
    volumes: {},
    /** What the market can supply of an item used, as `sourceSupply` answers; null supplies it */
    supply: null,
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
                const deps = { ...priceDeps(), modeOf: opts.modeOf, heldOf: opts.heldOf, goldPerHour };
                return {
                    status: 'ok',
                    itemHrid: hrid,
                    getIt: real.computeGetIt(hrid, { ...deps, sources, want: opts.want }),
                    useIt: real.computeUseIt(hrid, {
                        ...deps,
                        actions: fakes.actions[hrid] ?? [],
                        supplyOf: () => fakes.supply,
                    }),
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
const infoText = () => q('[data-mwi-lookup-getit-info]')?.title ?? '';
const qa = (selector) => [...bestItems.modal.querySelectorAll(selector)];
const panelText = () => q('[data-mwi-lookup]')?.textContent ?? '';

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

/** Type a gold rate into the lookup's own box and wait for the debounced lookup to run */
async function typeGold(text) {
    const input = q('[data-mwi-lookup-gold]');
    input.value = text;
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(350);
    await settle();
}

const sourceRow = () => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Elusiveness'));
const line = (hrid) => qa(`[data-mwi-lookup-line="${hrid}"]`).find((l) => l.querySelector('[data-mwi-lookup-mode]'));
const pressed = (hrid) => line(hrid).querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode');
const press = async (hrid, mode) => {
    line(hrid).querySelector(`[data-mwi-lookup-mode="${mode}"]`).click();
    await settle();
};
const buttons = (hrid) =>
    [...line(hrid).querySelectorAll('[data-mwi-lookup-mode]')].map((b) => b.getAttribute('data-mwi-lookup-mode'));
/** The "Your choices /action" and "/hr" cells of the Transmute row in USE IT */
const choices = () => q('[data-mwi-lookup-use="transmute"]').children[3].textContent;
const choicesPerHour = () => q('[data-mwi-lookup-use="transmute"]').children[4].textContent;
/** Open the row's outputs, unless a redraw kept them open */
const expand = () => {
    if (!q('[data-mwi-lookup-outputs]')) sourceRow().click();
};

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
    fakes.supply = null;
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
    vi.useRealTimers();
});

describe('the Retransmute choice on the Lookup tab', () => {
    test('an output worth more transmuted again starts on Retransmute; the real buttons flip it and back', async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(buttons(FRENZY)).toEqual(['keep', 'sell', 'ignore', 'retransmute']);
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(line(FRENZY).textContent).toContain('↻');
        expect(line(FRENZY).textContent).toContain('retransmute →');
        const again = sourceRow().children[4].textContent;

        await press(FRENZY, 'sell');
        expect(pressed(FRENZY)).toBe('sell');
        expect(line(FRENZY).textContent).toContain('sell, after tax');
        expect(sourceRow().children[4].textContent).not.toBe(again);

        await press(FRENZY, 'retransmute');
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(sourceRow().children[4].textContent).toBe(again);
        expect(fakes.keepListWrites).toBe(0);
        expect(panelText()).not.toContain('could not be drawn');
    });

    test('an output with no transmute table has no Retransmute button; the self-return row has no buttons', async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(buttons(SHELL)).toEqual(['keep', 'sell', 'ignore']);
        expect(pressed(SHELL)).toBe('sell');
        const self = qa(`[data-mwi-lookup-line="${BOOK}"]`)[0];
        expect(self.textContent).toContain('returned, at its input price');
        expect(self.querySelector('[data-mwi-lookup-mode]')).toBeNull();
    });

    test('a saved Keep still wins by default, with Retransmute one press away', async () => {
        fakes.keptByList = new Set([FRENZY]);
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('keep');
        expect(buttons(FRENZY)).toContain('retransmute');
        await press(FRENZY, 'retransmute');
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(fakes.keepListWrites).toBe(0);
    });

    test("the lookup's own gold rate, not the setting's, decides the default and charges the figure", async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(books.asked.every(([, rate]) => rate === 10_000)).toBe(true);

        // 30k/hr in the box: the setting still says 10k, and retransmuting now loses to selling
        books.asked = [];
        await typeGold('30k');
        expect(books.asked.length).toBeGreaterThan(0);
        expect(books.asked.every(([, rate]) => rate === 30_000)).toBe(true);
        expand();
        expect(pressed(FRENZY)).toBe('sell');
        expect(buttons(FRENZY)).toContain('retransmute');
    });

    test('a forced Retransmute where it loses is worth less than selling, and shows below it', async () => {
        openLookup();
        await pick('Provoke');
        await typeGold('30k');
        sourceRow().click();
        const soldAt = sourceRow().children[4].textContent;
        await press(FRENZY, 'retransmute');
        expect(pressed(FRENZY)).toBe('retransmute');
        // 1,500 each against 1,620 sold: the extras are worth less, so the net saved is lower
        expect(line(FRENZY).textContent).toContain('1.5K retransmute');
        const forced = sourceRow().children[4].textContent;
        expect(forced).not.toBe(soldAt);
        expect(parseFloat(forced.replace(/[^\d.-]/g, ''))).toBeLessThan(parseFloat(soldAt.replace(/[^\d.-]/g, '')));
    });

    test('USE IT follows the choice in its Your choices column', async () => {
        openLookup();
        await pick('Provoke');
        const start = choicesPerHour();
        q('[data-mwi-lookup-use="transmute"]').click();
        await press(FRENZY, 'sell');
        expect(choicesPerHour()).not.toBe(start);
        await press(FRENZY, 'retransmute');
        expect(choicesPerHour()).toBe(start);
    });

    test('the Your choices figures say what each counts only while an output is retransmuted', async () => {
        openLookup();
        await pick('Provoke');
        q('[data-mwi-lookup-use="transmute"]').click();
        const titles = () => [
            ...[...q('[data-mwi-lookup-use="transmute"]').children].map((cell) => cell.title),
            q('[data-mwi-lookup-choices-line]').title,
        ];
        await press(FRENZY, 'retransmute');
        const said = titles()[3];
        expect(said).toContain("Per action: the extra attempts' time is charged at this lookup's gold rate.");
        expect(said).toContain('that time is part of the hour');
        expect(titles()).toEqual(['', '', '', said, said, said]);
        await press(FRENZY, 'sell');
        expect(titles()).toEqual(['', '', '', '', '', '']);
        expect(infoText()).toContain('USE IT starts those on Sell when selling them all earns more an hour');
    });

    test.each([
        ['cut to the supply', { pace: 0.5, rare: false, label: 'buy-capped' }],
        ['rarely sold', { pace: 0.001, rare: true, label: 'rarely sold' }],
    ])('an item %s with a retransmuted output carries both hovers', async (_name, supply) => {
        fakes.supply = { ...supply, detail: 'limited by buying: x' };
        // Cheap enough that both ways of using it earn: the supply holds back a gain only
        fakes.prices[TARGET] = { ask: 1000, bid: 900 };
        openLookup();
        await pick('Provoke');
        q('[data-mwi-lookup-use="transmute"]').click();
        await press(FRENZY, 'retransmute');
        const cells = () => [...q('[data-mwi-lookup-use="transmute"]').children].map((cell) => cell.title);
        const headline = () => q('[data-mwi-lookup-choices-line]');
        const again = cells()[3];
        expect(again).toContain('that time is part of the hour');
        const both = `limited by buying: x\n${again}`;
        expect(cells()).toEqual(['', '', 'limited by buying: x', again, both]);
        expect(headline().title).toBe(both);
        expect(headline().textContent).toContain(supply.label);
        expect(headline().textContent.includes('/hr')).toBe(!supply.rare);
        // Nothing retransmuted: the supply is still said, on both
        await press(FRENZY, 'sell');
        expect(cells()).toEqual(['', '', 'limited by buying: x', '', 'limited by buying: x']);
        expect(headline().title).toBe('limited by buying: x');
        expect(panelText()).not.toContain('could not be drawn');
    });

    test('a gold rate of 0 offers no Retransmute, defaults as today and says it needs a rate', async () => {
        books.settingGold = 0;
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(buttons(FRENZY)).toEqual(['keep', 'sell', 'ignore']);
        expect(pressed(FRENZY)).toBe('sell');
        expect(infoText()).toContain('Retransmute needs a gold rate');
        expect(books.asked).toEqual([]);

        // A rate typed into the box brings it back, and the note goes
        await typeGold('10k');
        expand();
        expect(infoText()).not.toContain('Retransmute needs a gold rate');
        expect(buttons(FRENZY)).toContain('retransmute');
    });

    test('a Retransmute pinned before the gold rate went to 0 shows Sell, and pressing Sell takes it back', async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        await press(FRENZY, 'retransmute');
        expect(bestItems.lookupPanel.modes.get(FRENZY)).toBe('retransmute');

        await typeGold('0');
        expand();
        expect(buttons(FRENZY)).toEqual(['keep', 'sell', 'ignore']);
        expect(pressed(FRENZY)).toBe('sell');
        await press(FRENZY, 'sell');
        expect(bestItems.lookupPanel.modes.get(FRENZY)).toBe('sell');
    });

    test('with the setting off there is no Retransmute: defaults as before, a stored choice is a sale, the note says why', async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        await press(FRENZY, 'retransmute');
        expect(bestItems.lookupPanel.modes.get(FRENZY)).toBe('retransmute');

        // Turned off from the settings while the tab is open: the lookup runs again by itself
        settings.values.alchemy_retransmute = false;
        for (const cb of settings.listeners.alchemy_retransmute ?? []) cb();
        await vi.advanceTimersByTimeAsync(350);
        await settle();
        expand();
        expect(buttons(FRENZY)).toEqual(['keep', 'sell', 'ignore']);
        expect(pressed(FRENZY)).toBe('sell');
        expect(line(FRENZY).textContent).not.toContain('↻');
        expect(infoText()).toContain('Retransmute is turned off in settings (Alchemy panel: Retransmute figure');

        // And a fresh lookup defaults exactly as it did before: Sell
        await pick('Vampirism');
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('sell');

        // Flipped on again mid-lookup: the button comes back and Frenzy starts on Retransmute
        settings.values.alchemy_retransmute = true;
        for (const cb of settings.listeners.alchemy_retransmute ?? []) cb();
        await vi.advanceTimersByTimeAsync(350);
        await settle();
        expand();
        expect(buttons(FRENZY)).toContain('retransmute');
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(panelText()).not.toContain('turned off in settings');
    });

    test('leaving the Lookup tab stops the setting listener; coming back re-arms it', async () => {
        openLookup();
        await pick('Provoke');
        expect(settings.listeners.alchemy_retransmute).toHaveLength(1);
        q('[data-mwi-type-tab="coinify"]').click();
        expect(settings.listeners.alchemy_retransmute).toHaveLength(0);

        const before = fakes.lookups.length;
        settings.values.alchemy_retransmute = false;
        for (const cb of settings.listeners.alchemy_retransmute ?? []) cb();
        await vi.advanceTimersByTimeAsync(350);
        expect(fakes.lookups.length).toBe(before);

        q('[data-mwi-panel-tab="lookup"]').click();
        expect(settings.listeners.alchemy_retransmute).toHaveLength(1);
    });

    test('closing the tab drops the setting listener', async () => {
        openLookup();
        expect(settings.listeners.alchemy_retransmute).toHaveLength(1);
        bestItems.lookupPanel.unmount();
        expect(settings.listeners.alchemy_retransmute).toHaveLength(0);
    });

    test('only an explicit Keep wins: a mark that means sell starts on Sell, an unmarked output on the better of the two', async () => {
        fakes.markedSell = new Set([FRENZY]);
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        // Retransmuting pays more, but the player marked Frenzy to sell
        expect(pressed(FRENZY)).toBe('sell');
        expect(buttons(FRENZY)).toContain('retransmute');
        expect(infoText()).toContain('starts on Keep only if you marked it to keep');
    });

    const allRows = (choice) => q(`[data-mwi-lookup-allrows-choice="${choice}"]`);
    const allRowsPressed = () =>
        q('[data-mwi-lookup-allrows] [aria-pressed="true"]').getAttribute('data-mwi-lookup-allrows-choice');
    const pressAll = async (choice) => {
        allRows(choice).click();
        await settle();
        expand();
    };

    test('All rows sets every row to Sell, Retransmute, Keep or Best, clears row presses and reaches GET IT', async () => {
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(allRowsPressed()).toBe('best');
        const best = sourceRow().children[4].textContent;
        await press(FRENZY, 'keep');
        expect(bestItems.lookupPanel.modes.size).toBe(1);

        await pressAll('sell');
        expect(allRowsPressed()).toBe('sell');
        expect(bestItems.lookupPanel.modes.size).toBe(0);
        expect(pressed(FRENZY)).toBe('sell');
        expect(pressed(SHELL)).toBe('sell');
        const sold = sourceRow().children[4].textContent;
        expect(sold).not.toBe(best);

        await pressAll('retransmute');
        expect(pressed(FRENZY)).toBe('retransmute');
        // A row that does not offer it falls back to Best (Sell here)
        expect(pressed(SHELL)).toBe('sell');
        expect(sourceRow().children[4].textContent).toBe(best);

        await pressAll('keep');
        expect(pressed(FRENZY)).toBe('keep');
        expect(pressed(SHELL)).toBe('keep');
        expect(sourceRow().children[4].textContent).not.toBe(best);

        await pressAll('best');
        expect(allRowsPressed()).toBe('best');
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(sourceRow().children[4].textContent).toBe(best);
        expect(fakes.keepListWrites).toBe(0);
    });

    test('All rows Retransmute keeps a row marked Keep on Keep when it cannot retransmute, and an item change resets it', async () => {
        fakes.keptByList = new Set([SHELL]);
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        await pressAll('retransmute');
        expect(pressed(SHELL)).toBe('keep');
        expect(pressed(FRENZY)).toBe('retransmute');
        await pick('Vampirism');
        expect(bestItems.lookupPanel.allRows).toBe('best');
    });

    test('Reset puts row presses, the All rows choice and the gold-rate box back', async () => {
        openLookup();
        await pick('Provoke');
        await typeGold('30k');
        expand();
        await pressAll('sell');
        await press(FRENZY, 'retransmute');
        expect(q('[data-mwi-lookup-gold]').value).toBe('30k');

        q('[data-mwi-lookup-reset]').click();
        await settle();
        expand();
        expect(q('[data-mwi-lookup-gold]').value).toBe('');
        expect(bestItems.lookupPanel.goldOverride).toBeNull();
        expect(bestItems.lookupPanel.modes.size).toBe(0);
        expect(allRowsPressed()).toBe('best');
        // Back at the setting's 10k/hr, retransmuting wins again by default
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(books.asked.at(-1)[1]).toBe(10_000);
    });

    test('with no gold rate All rows offers no Retransmute', async () => {
        books.settingGold = 0;
        openLookup();
        await pick('Provoke');
        expect(allRows('retransmute')).toBeNull();
        expect(allRows('sell')).not.toBeNull();
    });

    test('a retransmute figure that leaves a book out is a lower bound, marked wherever it shows', async () => {
        books.figures[FRENZY] = (goldRate) => ({ sell: 1620, retransmute: 1800 - goldRate / 100, partial: true });
        openLookup();
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(line(FRENZY).textContent).toContain('≥');
        expect(line(FRENZY).textContent).toContain('(part priced)');
        // GET IT's Extras and Net saved carry the bound, as USE IT's figure does
        expect(sourceRow().children[6].textContent).toContain('≥');
        expect(sourceRow().children[4].textContent).toContain('≥');
        expect(choices()).toContain('≥');
    });

    test('the choice is per lookup: it starts again when the item changes, and the header names all four', async () => {
        openLookup();
        await pick('Provoke');
        expect(infoText()).toContain('Keep, Sell, Retransmute or Ignore');
        sourceRow().click();
        await press(FRENZY, 'sell');
        expect(bestItems.lookupPanel.modes.get(FRENZY)).toBe('sell');
        await pick('Vampirism');
        expect(bestItems.lookupPanel.modes.size).toBe(0);
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(qa('[data-mwi-lookup-source]')[0].title).toContain('Retransmute');
    });

    test('a retransmuted output is not a sale: it is left out of the market-volume check', async () => {
        fakes.volumes[FRENZY] = { known: true, unitsPerDay: 1 };
        openLookup();
        q('[data-mwi-lookup-want]').value = '200';
        q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
        await pick('Provoke');
        sourceRow().click();
        expect(pressed(FRENZY)).toBe('retransmute');
        expect(line(FRENZY).querySelector('[data-mwi-lookup-resale]')).toBeNull();
        await press(FRENZY, 'sell');
        expect(line(FRENZY).querySelector('[data-mwi-lookup-resale]').getAttribute('data-mwi-lookup-resale')).toBe(
            'flagged'
        );
    });
});
