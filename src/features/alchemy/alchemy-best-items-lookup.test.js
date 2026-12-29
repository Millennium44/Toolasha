/** @vitest-environment happy-dom */

/**
 * The Best Items modal's Lookup tab, driven through the real modal and its real buttons: the tab
 * button, the item box, the row that expands, and the Keep / Sell / Ignore buttons. The figures are
 * the real `computeGetIt` / `computeUseIt` over plain price tables; only the live part of the
 * lookup (the calculator runs and the market) is replaced.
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
    /** What the market can supply of an item used, as `sourceSupply` answers; null supplies it */
    supply: null,
    /** The same for a GET IT source, by hrid */
    sourceSupply: {},
    choices: {},
    inventoryListeners: [],
    reservationListeners: [],
    nav: [],
    fill: true,
    toasts: [],
    shopping: [],
    mode: 'standard',
    /** When set, a lookup waits on it before answering */
    gate: null,
}));
const settings = vi.hoisted(() => ({ values: {}, listeners: {} }));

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
        getCurrentCharacterGameMode: () => fakes.mode,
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
        isMarked: (hrid) => fakes.keptByList.has(hrid),
        loadChoices: async () => ({}),
        getChoice: (hrid) => fakes.choices[hrid] ?? null,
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
vi.mock('../../utils/item-navigation.js', () => ({ getGameObject: () => ({}), navigateToMarketplace: () => true }));
vi.mock('../../utils/alchemy-navigation.js', () => ({
    openAlchemyOnItem: (_game, ctx) => {
        fakes.nav.push({ step: 'open', ...ctx });
        return true;
    },
    selectAlchemyTab: async (type) => {
        fakes.nav.push({ step: 'tab', type });
    },
    fillAlchemyCount: async (itemHrid, count) => {
        fakes.nav.push({ step: 'fill', itemHrid, count });
        return fakes.fill;
    },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: (message, options) => fakes.toasts.push({ message, options }) }));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => fakes.shopping.push({ items, options }),
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => 'sprite.svg' } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/liquidity-cap.js', () => ({
    liquidityCapEnabled: () => true,
    capProfitRateCached: ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    sellsFromProfitData: () => [],
    prefetchLiquidity: async (items) => {
        fakes.asked?.push(...items.map((item) => item.itemHrid));
    },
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
            defaultGoldRate: () => 0,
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
                if (fakes.gate) await fakes.gate(hrid);
                if (!game.loaded) return { status: 'notLoaded', itemHrid: hrid };
                const sources = fakes.sources[hrid] ?? [];
                const deps = {
                    ...priceDeps(),
                    modeOf: opts.modeOf,
                    selfModeOf: opts.selfModeOf,
                    heldOf: opts.heldOf,
                    goldPerHour: 0,
                };
                return {
                    status: 'ok',
                    itemHrid: hrid,
                    getIt: real.computeGetIt(hrid, {
                        ...deps,
                        sources,
                        want: opts.want,
                        supplyOf: (source) => fakes.sourceSupply[source] ?? null,
                    }),
                    useIt: real.computeUseIt(hrid, {
                        ...deps,
                        actions: fakes.actions[hrid] ?? [],
                        supplyOf: () => fakes.supply,
                    }),
                    sourceCount: sources.length,
                    bonusSourceCount: 0,
                    goldPerHour: 0,
                };
            },
        },
    };
});

const TARGET = '/items/provoke';
const BOOK = '/items/elusiveness';
const BOOK_B = '/items/vampirism';
vi.mock('../../utils/panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));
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

/** A run yields between its steps: move the clock under it, then wait for it */
async function onClock(pending) {
    await vi.advanceTimersByTimeAsync(20);
    return pending;
}

/** Let the lookup's awaits and the resale check settle */
async function settle() {
    for (let i = 0; i < 5; i += 1) await vi.advanceTimersByTimeAsync(1);
}

const q = (selector) => bestItems.modal.querySelector(selector);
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

beforeEach(() => {
    // The debounces and the chunked draws run on the fake clock; Date stays real
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    game.items = { ...ITEMS };
    game.owner = 'c1';
    game.loaded = true;
    fakes.sources = {
        [TARGET]: [
            { sourceHrid: BOOK, actionType: 'transmute' },
            { sourceHrid: BOOK_B, actionType: 'transmute' },
        ],
    };
    fakes.actions = { [TARGET]: ['transmute'] };
    fakes.prices = JSON.parse(JSON.stringify(PRICES));
    fakes.supply = null;
    fakes.sourceSupply = {};
    fakes.volumes = {};
    fakes.lookups = [];
    fakes.gate = null;
    fakes.nav = [];
    fakes.fill = true;
    fakes.toasts = [];
    fakes.shopping = [];
    fakes.mode = 'standard';
    fakes.keepListWrites = 0;
    fakes.keptByList = new Set();
    fakes.choices = {};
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
});

afterEach(() => {
    bestItems.disable();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

describe('the Lookup tab', () => {
    test('the tab button swaps the ranking for the lookup, and a type tab swaps it back', async () => {
        openLookup();
        expect(q('[data-mwi-lookup]')).not.toBeNull();
        expect(q('[data-mwi-best-table]').style.display).toBe('none');
        expect(q('[data-mwi-best-search]').parentElement.style.display).toBe('none');
        expect(q('[data-mwi-best-title]').textContent).toContain('Lookup');
        expect(panelText()).toContain('Type an item');
        expect(bestItems.cachedRankings.coinify).toBeUndefined();

        // A pricing change or a redraw while the Lookup tab is open ranks nothing
        bestItems.renderTable();
        bestItems.loadRankings('coinify');
        expect(bestItems.cachedRankings.coinify).toBeUndefined();

        q('[data-mwi-type-tab="coinify"]').click();
        expect(q('[data-mwi-best-panel]').style.display).toBe('none');
        expect(q('[data-mwi-best-table]').style.display).toBe('');
        expect(q('[data-mwi-best-title]').textContent).toContain('Coinify');
        // The rows get their own layout back, not a blank display
        expect(q('[data-mwi-best-search]').parentElement.style.display).toBe('flex');
        expect(q('[data-mwi-shop-prices]').parentElement.style.display).toBe('flex');
    });

    test('an item name draws GET IT for the amount wanted and USE IT, nothing failing to draw', async () => {
        openLookup();
        q('[data-mwi-lookup-want]').value = '20';
        q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
        await pick('provoke');
        const text = panelText();
        expect(text).not.toContain('could not be drawn');
        expect(text).toContain('buying 20 at your Buy price');
        const rows = qa('[data-mwi-lookup-source]').map((row) => row.getAttribute('data-mwi-lookup-source'));
        expect(rows).toEqual([`transmute|${BOOK}`, `transmute|${BOOK_B}`]);
        // An unpriced output makes the cost an upper bound, marked as such
        expect(qa('[data-mwi-lookup-source]')[0].textContent).toContain('≤');
        expect(q('[data-mwi-lookup-use="transmute"]')).not.toBeNull();
        expect(fakes.lookups.at(-1)).toEqual({ hrid: TARGET, want: 20 });
    });

    test('a rarely sold source is marked and is not the Best one while another route saves', async () => {
        fakes.sourceSupply = { [BOOK]: { pace: 0.01, rare: true, label: 'rarely sold', detail: 'few trade' } };
        openLookup();
        await pick('Provoke');
        const rows = qa('[data-mwi-lookup-source]');
        expect(rows.map((row) => row.getAttribute('data-mwi-lookup-source'))).toEqual([
            `transmute|${BOOK_B}`,
            `transmute|${BOOK}`,
        ]);
        const mark = rows[1].querySelector('[data-mwi-lookup-supply]');
        expect(mark.textContent).toBe('rarely sold');
        expect(mark.title).toBe('few trade');
        expect(q('[data-mwi-lookup-verdict]').textContent).not.toContain('Elusiveness');
    });

    describe('the tidied GET IT table', () => {
        const verdict = () => q('[data-mwi-lookup-verdict]')?.textContent ?? '';
        const sourceKeys = () => qa('[data-mwi-lookup-source]').map((r) => r.getAttribute('data-mwi-lookup-source'));

        test('a winning option is named above GET IT with the ranking figure, and the columns are merged', async () => {
            openLookup();
            await pick('Provoke');
            expect(panelText()).not.toContain('could not be drawn');
            const best = bestItems.lookupPanel.result.getIt.rows[0];
            expect(best.netSaved).toBeGreaterThan(0);
            expect(verdict()).toMatch(/^Best: Transmute Elusiveness → saves ≥?[\d.]+K? vs buying at 10\.0K \(/);
            expect(verdict()).toContain('5 runs');
            // The verdict sits above the GET IT header
            const host = q('[data-mwi-lookup-verdict]').parentElement;
            expect(host.firstChild).toBe(q('[data-mwi-lookup-verdict]'));

            const headers =
                qa('[data-mwi-lookup-source]')[0].closest('table').querySelectorAll('th').length &&
                [...qa('[data-mwi-lookup-source]')[0].closest('table').querySelectorAll('th')].map(
                    (th) => th.textContent
                );
            expect(headers).toEqual([
                '#',
                'Source',
                'Action',
                'Cost/ea',
                'Saves vs buying',
                'Runs · time',
                'Side outputs',
                '',
            ]);
            const row = qa('[data-mwi-lookup-source]')[0];
            expect(row.children).toHaveLength(8);
            expect(row.children[5].textContent).toMatch(/^5 runs · /);
            expect(row.children[4].textContent).toMatch(/^≥?\+/);
            // The per-unit figure and the held discount are in the hover
            expect(row.children[4].title).toContain('Per unit:');
            expect([...row.closest('table').querySelectorAll('th')][6].title).toContain('other drops');
        });

        test('the long paragraph moved into the info tooltip, text kept', async () => {
            fakes.held = { [BOOK]: 3 };
            openLookup();
            await pick('Provoke');
            const info = q('[data-mwi-lookup-getit-info]');
            expect(info.title).toContain('You hold 0');
            expect(info.title).toContain('Buying cost is the best listing');
            expect(panelText()).not.toContain('Buying cost is the best listing');
        });

        test('own stock is a small badge on the source, not text in the name', async () => {
            fakes.held = { [BOOK_B]: 50 };
            openLookup();
            await pick('Provoke');
            const row = qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Vampirism'));
            expect(row.querySelector('[data-mwi-lookup-own]').textContent).toBe('own 50');
            expect(row.textContent).not.toContain('(hold');
            const other = qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Elusiveness'));
            expect(other.querySelector('[data-mwi-lookup-own]')).toBeNull();
        });

        test('losing options fold under a toggle, collapsed by default, and the state outlives an item change', async () => {
            fakes.prices[BOOK_B].ask = 5000;
            openLookup();
            await pick('Provoke');
            const result = bestItems.lookupPanel.result.getIt;
            expect(result.rows.filter((r) => r.netSaved < 0)).toHaveLength(1);
            expect(sourceKeys()).toEqual([`transmute|${BOOK}`]);
            const toggle = () => q('[data-mwi-lookup-worse-toggle]');
            expect(toggle().textContent).toBe('▸ 1 worse option');

            toggle().click();
            expect(sourceKeys()).toEqual([`transmute|${BOOK}`, `transmute|${BOOK_B}`]);
            expect(toggle().textContent).toBe('▾ 1 worse option');
            const loser = qa('[data-mwi-lookup-source]')[1];
            expect(loser.style.opacity).toBe('0.55');
            expect(qa('[data-mwi-lookup-source]')[0].style.opacity).toBe('');
            // A folded row still expands like any other
            loser.click();
            expect(q('[data-mwi-lookup-outputs]')).not.toBeNull();

            // The fold stays open for the panel's session
            await pick('Provoke');
            expect(toggle().textContent).toBe('▾ 1 worse option');
            toggle().click();
            expect(sourceKeys()).toEqual([`transmute|${BOOK}`]);
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('picking an item asks no volume for a folded-away source until its toggle is opened', async () => {
            fakes.prices[BOOK_B].ask = 5000;
            fakes.asked = [];
            openLookup();
            await pick('Provoke');
            expect(fakes.asked).toContain(BOOK);
            expect(fakes.asked).not.toContain(BOOK_B);
            q('[data-mwi-lookup-worse-toggle]').click();
            await settle();
            expect(fakes.asked).toContain(BOOK_B);
            fakes.asked = undefined;
        });

        test('with an unpriced side output, "buy it" is not declared and that row is not folded as worse', async () => {
            // Elusiveness drops the unpriced Mystery: its saving is only a lower bound
            fakes.prices[BOOK].ask = 5000;
            fakes.prices[BOOK_B].ask = 5000;
            openLookup();
            await pick('Provoke');
            expect(verdict()).toContain('Buying looks best on priced outputs; some side outputs are unpriced');
            expect(sourceKeys()).toEqual([`transmute|${BOOK}`]);
            expect(q('[data-mwi-lookup-worse-toggle]').textContent).toBe('▸ 1 worse option');
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('no option beats buying: the verdict says to buy it, and the toggle counts every loser', async () => {
            fakes.prices[BOOK].ask = 5000;
            fakes.prices[BOOK_B].ask = 5000;
            // Every output priced: nothing is left to add to the savings
            game.items = {
                ...ITEMS,
                [BOOK]: {
                    ...ITEMS[BOOK],
                    alchemyDetail: {
                        transmuteDropTable: ITEMS[BOOK].alchemyDetail.transmuteDropTable.filter(
                            (drop) => drop.itemHrid !== NOPRICE
                        ),
                    },
                },
            };
            openLookup();
            await pick('Provoke');
            expect(verdict()).toMatch(/^Best: buy it at 10\.0K/);
            expect(sourceKeys()).toEqual([]);
            expect(q('[data-mwi-lookup-worse-toggle]').textContent).toBe('▸ 2 worse options');
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('no real buy price: no verdict and no fold, the saving is a dash', async () => {
            delete fakes.prices[TARGET];
            openLookup();
            await pick('Provoke');
            expect(q('[data-mwi-lookup-verdict]')).toBeNull();
            expect(q('[data-mwi-lookup-worse-toggle]')).toBeNull();
            expect(qa('[data-mwi-lookup-source]')[0].children[4].textContent).toBe('—');
        });
    });

    describe('USE IT: the returned copy and the result line', () => {
        const useRow = () => q('[data-mwi-lookup-use="transmute"]');
        const selfLine = () => q(`[data-mwi-lookup-use="transmute"] + tr [data-mwi-lookup-line="${TARGET}"]`);
        const modeOfSelf = () => selfLine().querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode');
        const choicesCell = () => useRow().children[3].textContent;
        const resultLine = () => q('[data-mwi-lookup-choices-line]');

        test('the returned item has the four choices, starts on Keep and its value follows the press', async () => {
            openLookup();
            await pick('Provoke');
            const before = choicesCell();
            useRow().click();
            expect(selfLine().textContent).toContain('returned, at its input price');
            expect(modeOfSelf()).toBe('keep');
            const modes = [...selfLine().querySelectorAll('[data-mwi-lookup-mode]')].map((b) =>
                b.getAttribute('data-mwi-lookup-mode')
            );
            expect(modes).toEqual(expect.arrayContaining(['keep', 'sell', 'ignore']));
            const keepValue = selfLine().textContent;

            selfLine().querySelector('[data-mwi-lookup-mode="sell"]').click();
            await settle();
            expect(modeOfSelf()).toBe('sell');
            expect(selfLine().textContent).toContain('sell, after tax');
            expect(choicesCell()).not.toBe(before);

            selfLine().querySelector('[data-mwi-lookup-mode="ignore"]').click();
            await settle();
            expect(selfLine().textContent).toContain('ignored (0)');
            expect(choicesCell()).not.toBe(before);

            selfLine().querySelector('[data-mwi-lookup-mode="keep"]').click();
            await settle();
            expect(selfLine().textContent).toBe(keepValue);
            expect(choicesCell()).toBe(before);
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('All rows applies to the returned copy too, and Best leaves it on Keep', async () => {
            openLookup();
            await pick('Provoke');
            const before = choicesCell();
            await onClock(bestItems.lookupPanel.setAllRows('sell'));
            useRow().click();
            expect(modeOfSelf()).toBe('sell');
            expect(choicesCell()).not.toBe(before);
            const sold = choicesCell();
            await onClock(bestItems.lookupPanel.setAllRows('keep'));
            expect(modeOfSelf()).toBe('keep');
            // A press on the returned copy wins over the bulk choice
            await onClock(bestItems.lookupPanel.setAllRows('sell'));
            selfLine().querySelector('[data-mwi-lookup-mode="keep"]').click();
            await settle();
            expect(modeOfSelf()).toBe('keep');
            await onClock(bestItems.lookupPanel.setAllRows('best'));
            expect(modeOfSelf()).toBe('keep');
            expect(sold).not.toBe(before);
        });

        test('an untouched lookup values the returned copy exactly as before the choices existed', async () => {
            openLookup();
            await pick('Provoke');
            const { actions } = bestItems.lookupPanel.result.useIt;
            const line = actions[0].choices.lines.find((l) => l.role === 'self');
            expect(line.kept).toBe(true);
            expect(line.value).toBeCloseTo(line.qty * actions[0].choices.inputPrice, 6);
        });

        test('a rarely sold item says so in place of the hourly figures', async () => {
            fakes.supply = { pace: 0.001, rare: true, label: 'rarely sold', detail: 'limited by buying: x' };
            // Cheap enough that using it pays, so there is an hourly gain to hold back
            fakes.prices[TARGET] = { ask: 1, bid: 1 };
            openLookup();
            await pick('Provoke');
            useRow().click();
            expect(useRow().children[2].textContent).toBe('rarely sold');
            expect(useRow().children[4].textContent).toBe('rarely sold');
            expect(useRow().children[4].title).toBe('limited by buying: x');
            expect(resultLine().textContent).toContain('/action · rarely sold');
            expect(resultLine().textContent).not.toContain('/hr');
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('the result line repeats the Your choices figures and follows each press', async () => {
            openLookup();
            await pick('Provoke');
            useRow().click();
            const sameFigures = () => {
                const [perAction, perHour] = [useRow().children[3].textContent, useRow().children[4].textContent];
                const text = resultLine().textContent;
                expect(text).toContain(`With your choices: ${perAction} /action`);
                expect(text).toContain(`${perHour.replace(' (below your gold rate)', '')} /hr`);
            };
            sameFigures();
            const first = resultLine().textContent;
            selfLine().querySelector('[data-mwi-lookup-mode="ignore"]').click();
            await settle();
            expect(resultLine().textContent).not.toBe(first);
            sameFigures();
        });
    });

    describe('Set up and Buy on GET IT rows', () => {
        const verdict = () => q('[data-mwi-lookup-verdict]')?.textContent ?? '';
        const verdictGain = () => q('[data-mwi-lookup-verdict]').textContent.match(/(?:saves|worth) (≥?[\d.]+K?)/)[1];
        const rowFor = (name) => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes(name));

        test('Set up navigates to the source on its tab and fills the runs, never pressing anything else', async () => {
            fakes.held[BOOK] = 5;
            openLookup();
            q('[data-mwi-lookup-want]').value = '20';
            q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
            await pick('Provoke');
            const row = bestItems.lookupPanel.result.getIt.rows.find((r) => r.sourceHrid === BOOK);
            rowFor('Elusiveness').querySelector('[data-mwi-lookup-setup]').click();
            await settle();
            expect(fakes.nav).toEqual([
                { step: 'open', itemHrid: BOOK, actionType: 'transmute' },
                { step: 'tab', type: 'transmute' },
                { step: 'fill', itemHrid: BOOK, count: Math.ceil(row.runs - 1e-9) },
            ]);
            // The modal gets out of the way, and the row click did not also expand it
            expect(bestItems.modal.style.display).toBe('none');
        });

        test('a source you hold none of offers "Buy N, then set up", which only opens the buy', async () => {
            openLookup();
            q('[data-mwi-lookup-want]').value = '20';
            q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
            await pick('Provoke');
            const bookRow = bestItems.lookupPanel.result.getIt.rows.find((r) => r.sourceHrid === BOOK);
            const need = Math.ceil(bookRow.runs - 1e-9) * bookRow.inputBulk;
            const row = rowFor('Elusiveness');
            expect(row.querySelector('[data-mwi-lookup-setup]')).toBeNull();
            const button = row.querySelector('[data-mwi-lookup-buy]');
            expect(button.textContent).toBe(`Buy ${need}, then set up`);
            expect(button.title).toContain('Nothing is set up afterwards');
            button.click();
            expect(fakes.shopping[0].items).toEqual([{ itemHrid: BOOK, name: 'Elusiveness', count: need }]);
            expect(fakes.nav).toEqual([]);
        });

        test('the shortfall covers the whole runs Set up fills, not the fractional need', async () => {
            // Ten per action: Provoke at 2 a run means 1 wanted is half a run, but Repeat 1 needs 10 books in hand (9 net)
            fakes.run = (itemHrid) => ({
                itemHrid,
                actionsPerHour: 100,
                successRate: 1,
                requirementCosts: [
                    { itemHrid, count: 10 },
                    { itemHrid: '/items/coin', count: 100, costPerAction: 100 },
                ],
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
                dropRevenues: [],
            });
            openLookup();
            await pick('Provoke');
            const row = bestItems.lookupPanel.result.getIt.rows.find((r) => r.sourceHrid === BOOK);
            // Half a run is one whole run: the runs and the copies they use are whole
            expect(row.runs).toBe(1);
            expect(row.inputUnits).toBe(row.inputPerRun);
            // Net consumption (9) is for valuation; what the player must hold is the gross 10
            expect(row.inputPerRun).toBeLessThan(row.inputBulk);
            const need = 10;
            expect(rowFor('Elusiveness').querySelector('[data-mwi-lookup-buy]').textContent).toBe(
                `Buy ${need}, then set up`
            );
            fakes.held[BOOK] = 3;
            bestItems.subscribePricingChanges();
            for (const cb of fakes.inventoryListeners) cb();
            await vi.advanceTimersByTimeAsync(900);
            await settle();
            expect(rowFor('Elusiveness').querySelector('[data-mwi-lookup-buy]').textContent).toBe(`Buy ${need - 3}`);
            bestItems.unsubscribePricingChanges();
        });

        test('one wanted shows whole runs in the cell and says the cost is for all they make', async () => {
            fakes.run = (itemHrid) => ({
                itemHrid,
                actionsPerHour: 100,
                successRate: 1,
                requirementCosts: [
                    { itemHrid, count: 10 },
                    { itemHrid: '/items/coin', count: 100, costPerAction: 100 },
                ],
                catalystCostPerHour: 0,
                totalTeaCostPerHour: 0,
                dropRevenues: [],
            });
            openLookup();
            await pick('Provoke');
            const data = bestItems.lookupPanel.result.getIt.rows.find((r) => r.sourceHrid === BOOK);
            // Half a run is one whole run, and it makes more than the one wanted
            expect(data.runs).toBe(1);
            expect(data.made).toBeGreaterThan(1);
            const row = rowFor('Elusiveness');
            expect(row.children[5].textContent).toMatch(/^1 runs/);
            expect(row.children[4].title).toContain('Whole runs make');
            expect(row.children[4].title).toContain('the spare ones count at their sell price');
        });

        test('with no stock and no buying (Iron Cow) Set up is disabled and says why', async () => {
            fakes.mode = 'ironcow';
            openLookup();
            await pick('Provoke');
            const row = rowFor('Elusiveness');
            const button = row.querySelector('[data-mwi-lookup-setup]');
            expect(button.disabled).toBe(true);
            expect(button.title).toBe('You hold none of Elusiveness; get some first');
            button.click();
            expect(fakes.nav).toEqual([]);
            expect(row.querySelector('[data-mwi-lookup-buy]')).toBeNull();
        });

        test('a held set-up that cannot select the item says so in a toast', async () => {
            fakes.held[BOOK] = 5;
            fakes.fill = false;
            openLookup();
            await pick('Provoke');
            rowFor('Elusiveness').querySelector('[data-mwi-lookup-setup]').click();
            await settle();
            expect(fakes.toasts).toEqual([
                { message: "Couldn't select Elusiveness in Alchemy — pick it yourself", options: { kind: 'warn' } },
            ]);
        });

        test('Buy offers only the shortfall, through the shopping list, and goes when the bag covers it', async () => {
            bestItems.subscribePricingChanges();
            openLookup();
            q('[data-mwi-lookup-want]').value = '20';
            q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
            await pick('Provoke');
            const getRow = () => bestItems.lookupPanel.result.getIt.rows.find((r) => r.sourceHrid === BOOK);
            const need = Math.ceil(getRow().runs - 1e-9) * getRow().inputBulk;
            expect(need).toBeGreaterThan(1);
            const button = rowFor('Elusiveness').querySelector('[data-mwi-lookup-buy]');
            expect(button.textContent).toBe(`Buy ${need}, then set up`);
            button.click();
            expect(fakes.shopping).toEqual([
                {
                    items: [{ itemHrid: BOOK, name: 'Elusiveness', count: need }],
                    options: { heading: 'Alchemy: Provoke' },
                },
            ]);

            // Holding some lowers the shortfall; holding all of it removes the button
            // Buy closed the modal; look again
            openLookup();
            await pick('Provoke');
            const moveBag = async (count) => {
                fakes.held[BOOK] = count;
                for (const cb of fakes.inventoryListeners) cb();
                await vi.advanceTimersByTimeAsync(900);
                await settle();
            };
            await moveBag(3);
            expect(rowFor('Elusiveness').querySelector('[data-mwi-lookup-buy]').textContent).toBe(`Buy ${need - 3}`);
            await moveBag(1000);
            expect(rowFor('Elusiveness').querySelector('[data-mwi-lookup-buy]')).toBeNull();
            bestItems.unsubscribePricingChanges();
            expect(rowFor('Elusiveness').querySelector('[data-mwi-lookup-setup]')).not.toBeNull();
        });

        test('an Iron Cow character reads market value, not buying, with the same figures', async () => {
            openLookup();
            await pick('Provoke');
            const normal = bestItems.lookupPanel.result.getIt.rows[0].netSaved;
            const gain = verdictGain();
            expect(verdict()).toContain('vs buying at');
            fakes.mode = 'ironcow';
            await pick('Vampirism');
            await pick('Provoke');
            expect(verdict()).toMatch(
                /^Best: Transmute Elusiveness → worth ≥?[\d.]+K? more than its market value of 10\.0K/
            );
            expect(verdict()).not.toContain('buying');
            expect(verdictGain()).toBe(gain);
            expect(panelText()).toContain('valued at the market price: 10.0K ea');
            expect(panelText()).not.toContain('at your Buy price');
            const heads = [...qa('[data-mwi-lookup-source]')[0].closest('table').querySelectorAll('th')].map(
                (th) => th.textContent
            );
            expect(heads).toContain('Saves vs market value');
            expect(heads).not.toContain('Saves vs buying');
            const savesHead = [...qa('[data-mwi-lookup-source]')[0].closest('table').querySelectorAll('th')][4];
            expect(savesHead.title).toContain('against its market value');
            expect(savesHead.title).not.toContain('buying');
            expect(bestItems.lookupPanel.result.getIt.rows[0].netSaved).toBe(normal);
            expect(panelText()).not.toContain('could not be drawn');
        });

        test('the fold toggle title follows the wording too', async () => {
            fakes.prices[BOOK_B].ask = 5000;
            openLookup();
            await pick('Provoke');
            expect(q('[data-mwi-lookup-worse-toggle]').title).toBe('Sources that cost more than buying it');
            fakes.mode = 'ironcow';
            await pick('Vampirism');
            await pick('Provoke');
            expect(q('[data-mwi-lookup-worse-toggle]').title).toBe('Sources that are worth less than its market value');
        });

        test('an Iron Cow character is not told it buys: the info tooltip and the USE IT basis say market value', async () => {
            fakes.mode = 'ironcow';
            openLookup();
            await pick('Provoke');
            const info = q('[data-mwi-lookup-getit-info]');
            expect(info.title).toContain('Market value is the best listing');
            expect(info.title).not.toContain('Buying cost');
            expect(q('[data-mwi-lookup-useit]').textContent).not.toContain('bought at');
        });

        test('an Iron Cow character gets no Buy button anywhere', async () => {
            fakes.mode = 'ironcow';
            openLookup();
            q('[data-mwi-lookup-want]').value = '20';
            q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
            await pick('Provoke');
            expect(q('[data-mwi-lookup-buy]')).toBeNull();
            expect(q('[data-mwi-lookup-setup]')).not.toBeNull();
            fakes.prices[BOOK].ask = 5000;
            fakes.prices[BOOK_B].ask = 5000;
            await pick('Provoke');
            expect(q('[data-mwi-lookup-buy-target]')).toBeNull();
        });

        test('the "buy it" verdict carries a Buy for the target itself, net of what is held', async () => {
            fakes.prices[BOOK].ask = 5000;
            fakes.prices[BOOK_B].ask = 5000;
            openLookup();
            q('[data-mwi-lookup-want]').value = '5';
            q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
            fakes.held[TARGET] = 2;
            await pick('Provoke');
            const button = q('[data-mwi-lookup-buy-target]');
            expect(button.textContent).toBe('Buy 3');
            button.click();
            expect(fakes.shopping[0].items).toEqual([{ itemHrid: TARGET, name: 'Provoke', count: 3 }]);
            expect(fakes.shopping[0].options).toEqual({ heading: 'Alchemy: Provoke' });
        });
    });

    describe('saved Retransmute / Ignore choices seed the outputs', () => {
        const startOf = (hrid) => bestItems.lookupPanel.modeOf(hrid);

        test('a saved Ignore starts the output on Ignore, with its buttons showing it', async () => {
            fakes.choices = { [FRENZY]: 'ignore' };
            openLookup();
            await pick('Provoke');
            expect(startOf(FRENZY)).toBe('ignore');
            qa('[data-mwi-lookup-source]')
                .find((r) => r.textContent.includes('Elusiveness'))
                .click();
            const line = q(`[data-mwi-lookup-line="${FRENZY}"]`);
            expect(line.querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode')).toBe('ignore');
            expect(line.textContent).toContain('ignored (0)');
            // A press on this screen is this screen's own, and the saved choice is not written
            line.querySelector('[data-mwi-lookup-mode="sell"]').click();
            await settle();
            expect(startOf(FRENZY)).toBe('sell');
            expect(fakes.keepListWrites).toBe(0);
        });

        test('All rows Retransmute over a saved Ignore ignores the output where no retransmute applies', async () => {
            fakes.choices = { [FRENZY]: 'ignore' };
            openLookup();
            await pick('Provoke');
            await onClock(bestItems.lookupPanel.setAllRows('retransmute'));
            expect(startOf(FRENZY)).toBe('retransmute-else:ignore');
            qa('[data-mwi-lookup-source]')
                .find((r) => r.textContent.includes('Elusiveness'))
                .click();
            const line = q(`[data-mwi-lookup-line="${FRENZY}"]`);
            expect(line.textContent).toContain('ignored (0)');
            expect(line.querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode')).toBe('ignore');
        });

        test('a saved Retransmute starts there only for an item that can be transmuted, else the mark decides', async () => {
            fakes.choices = { [FRENZY]: 'retransmute', [SHELL]: 'retransmute' };
            game.items = {
                ...ITEMS,
                [SHELL]: {
                    name: 'Spike Shell',
                    alchemyDetail: {
                        transmuteSuccessRate: 0.5,
                        transmuteDropTable: [{ itemHrid: FRENZY, minCount: 1, maxCount: 1, dropRate: 1 }],
                    },
                },
            };
            openLookup();
            await pick('Provoke');
            expect(startOf(SHELL)).toBe('retransmute');
            expect(startOf(FRENZY)).toBe('auto');
            // All rows: Retransmute keeps a saved Retransmute as it is rather than nesting it
            await onClock(bestItems.lookupPanel.setAllRows('retransmute'));
            expect(startOf(SHELL)).toBe('retransmute');
            expect(startOf(FRENZY)).toBe(`${'retransmute-else:'}auto`);
            // Keep marked in the saved list still wins over nothing: no entry, a mark that means keep
            fakes.choices = {};
            fakes.keptByList = new Set([FRENZY]);
            await onClock(bestItems.lookupPanel.setAllRows('best'));
            expect(startOf(FRENZY)).toBe('keep');
        });
    });

    test('Ignore and Keep, pressed on the real buttons, recompute the row and never write the keep list', async () => {
        openLookup();
        await pick('Provoke');
        const row = () => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Elusiveness'));
        const costText = () => row().children[3].textContent;
        row().click();
        const frenzyLine = () =>
            qa(`[data-mwi-lookup-line="${FRENZY}"]`).find((line) => line.querySelector('[data-mwi-lookup-mode]'));
        // The duplicated Frenzy rows are one line with one set of toggles
        expect(qa(`[data-mwi-lookup-line="${FRENZY}"]`)).toHaveLength(1);
        expect(frenzyLine().querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode')).toBe('sell');
        const sold = costText();

        frenzyLine().querySelector('[data-mwi-lookup-mode="ignore"]').click();
        await settle();
        expect(frenzyLine().textContent).toContain('ignored (0)');
        expect(costText()).not.toBe(sold);

        frenzyLine().querySelector('[data-mwi-lookup-mode="keep"]').click();
        await settle();
        expect(frenzyLine().querySelector('[aria-pressed="true"]').getAttribute('data-mwi-lookup-mode')).toBe('keep');
        expect(frenzyLine().textContent).toContain('buy');
        expect(fakes.keepListWrites).toBe(0);
        expect(panelText()).not.toContain('could not be drawn');
    });

    test('the toggles start from the saved keep list and start again when the item changes', async () => {
        fakes.keptByList = new Set([FRENZY]);
        openLookup();
        await pick('Provoke');
        qa('[data-mwi-lookup-source]')[0].click();
        const mode = () =>
            q(`[data-mwi-lookup-line="${FRENZY}"] [aria-pressed="true"]`).getAttribute('data-mwi-lookup-mode');
        expect(mode()).toBe('keep');
        q(`[data-mwi-lookup-line="${FRENZY}"] [data-mwi-lookup-mode="sell"]`).click();
        await settle();
        expect(mode()).toBe('sell');

        await pick('Vampirism');
        expect(bestItems.lookupPanel.modes.size).toBe(0);
        await pick('Provoke');
        qa('[data-mwi-lookup-source]')[0].click();
        expect(mode()).toBe('keep');
    });

    test('an extra that would take more than a day of volume to sell is flagged; unknown volume says so', async () => {
        fakes.volumes[SHELL] = { known: true, unitsPerDay: 1 };
        openLookup();
        q('[data-mwi-lookup-want]').value = '20';
        q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
        await pick('Provoke');
        qa('[data-mwi-lookup-source]')[0].click();
        expect(
            q(`[data-mwi-lookup-line="${SHELL}"] [data-mwi-lookup-resale]`).getAttribute('data-mwi-lookup-resale')
        ).toBe('flagged');
        expect(q(`[data-mwi-lookup-line="${FRENZY}"]`).textContent).toContain('volume unknown');
    });

    test('every way a lookup ends says what it is', async () => {
        openLookup();
        // Unknown item
        await pick('Not An Item');
        expect(panelText()).toContain('No item is called "Not An Item"');

        // No source at all
        fakes.sources[FRENZY] = [];
        await pick('Frenzy');
        expect(q('[data-mwi-lookup-getit-empty]').textContent).toContain('No alchemy action yields');
        expect(panelText()).toContain('has no alchemy action');

        // Sources priced only by an estimate (no real price)
        fakes.prices[BOOK] = {};
        fakes.prices[BOOK_B] = {};
        await pick('Provoke');
        expect(q('[data-mwi-lookup-getit-empty]').textContent).toContain('2 source(s) have no real price');

        // No real buy price for the target: costs shown, no saving
        fakes.prices = JSON.parse(JSON.stringify(PRICES));
        fakes.prices[TARGET] = {};
        await pick('Elusiveness');
        await pick('Provoke');
        expect(panelText()).toContain('no real buy price');
        expect(qa('[data-mwi-lookup-source]')[0].children[4].textContent).toBe('—');
        expect(panelText()).toContain('No real price for the item');

        // Want empty or 0
        q('[data-mwi-lookup-want]').value = '';
        q('[data-mwi-lookup-want]').dispatchEvent(new Event('input'));
        await onClock(bestItems.lookupPanel.run());
        await settle();
        expect(panelText()).toContain('enter how many you want');

        // Not loaded
        game.loaded = false;
        await onClock(bestItems.lookupPanel.run());
        await settle();
        expect(panelText()).toContain('not loaded');
        expect(panelText()).not.toContain('could not be drawn');
    });

    test('a lookup overtaken by a newer one never draws, and closing the modal stops it', async () => {
        openLookup();
        const input = q('[data-mwi-lookup-item]');
        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        input.value = 'Vampirism';
        input.dispatchEvent(new Event('change'));
        await settle();
        expect(bestItems.lookupPanel.result.itemHrid).toBe(BOOK_B);

        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        bestItems.closeModal();
        await settle();
        expect(bestItems.lookupPanel.result.itemHrid).toBe(BOOK_B);
    });

    test('bag and reservation changes rework the open lookup with the new held counts', async () => {
        bestItems.subscribePricingChanges();
        openLookup();
        await pick('Provoke');
        const bookRow = () => qa('[data-mwi-lookup-source]').find((r) => r.textContent.includes('Vampirism'));
        expect(bookRow().textContent).not.toContain('own ');
        const before = bookRow().children[4].textContent;

        // The bag moves (items_updated), under the default Profit sort
        fakes.held[BOOK_B] = 50;
        for (const cb of fakes.inventoryListeners) cb();
        await vi.advanceTimersByTimeAsync(900);
        await settle();
        expect(bookRow().textContent).toContain('own 50');
        expect(bookRow().children[4].textContent).not.toBe(before);

        // A plan claims them (no items_updated)
        fakes.held[BOOK_B] = 0;
        for (const cb of fakes.reservationListeners) cb();
        await vi.advanceTimersByTimeAsync(900);
        await settle();
        expect(bookRow().textContent).not.toContain('own ');
        bestItems.unsubscribePricingChanges();
    });

    test('coming back to the Lookup tab works the open lookup out again (a keep-list edit on the way)', async () => {
        openLookup();
        await pick('Provoke');
        const lookups = fakes.lookups.length;
        q('[data-mwi-panel-tab="keeplist"]').click();
        // Frenzy is set to Keep in the saved list while the Lookup tab is away
        fakes.keptByList = new Set([FRENZY]);
        q('[data-mwi-panel-tab="lookup"]').click();
        await vi.advanceTimersByTimeAsync(400);
        await settle();
        expect(fakes.lookups.length).toBeGreaterThan(lookups);
        qa('[data-mwi-lookup-source]')[0].click();
        expect(q(`[data-mwi-lookup-line="${FRENZY}"] [aria-pressed="true"]`).getAttribute('data-mwi-lookup-mode')).toBe(
            'keep'
        );
        expect(panelText()).not.toContain('Working it out');
    });

    test('typing waits for the input to settle before looking up', async () => {
        vi.useFakeTimers();
        try {
            openLookup();
            const input = q('[data-mwi-lookup-item]');
            for (const partial of ['Pro', 'Provo', 'Provoke']) {
                input.value = partial;
                input.dispatchEvent(new Event('input'));
            }
            expect(fakes.lookups).toHaveLength(0);
            expect(q('[data-mwi-lookup-suggestions]').children.length).toBe(1);
            await vi.advanceTimersByTimeAsync(400);
            expect(fakes.lookups).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('a long GET IT list', () => {
    // One timer: one slice of the list
    const tick = () => vi.advanceTimersToNextTimerAsync();
    const rows = (n) =>
        Array.from({ length: n }, (_, i) => ({
            actionType: 'decompose',
            sourceHrid: TARGET,
            netSaved: 1000 - i,
            savingPerUnit: 200 - i,
            effectiveCost: 800,
            runs: 5,
            seconds: 60,
            extrasValue: 0,
            partlyUnpriced: false,
            lines: [],
            held: 0,
            result: {},
            inputUnits: 5,
        }));
    const drawn = () => bestItems.lookupPanel.getItEl.querySelectorAll('[data-mwi-lookup-source]').length;
    const draw = (n) => {
        const panel = bestItems.lookupPanel;
        panel.getItEl.replaceChildren();
        panel.drawGetIt({ itemHrid: TARGET, getIt: { want: 5, targetAsk: 1000, buyCost: 5000, rows: rows(n) } });
    };

    test('draws its first rows at once and the rest a slice a task, in order', async () => {
        openLookup();
        await pick('provoke');
        draw(30);
        expect(drawn()).toBe(12);
        await tick();
        expect(drawn()).toBe(24);
        await tick();
        expect(drawn()).toBe(30);
        const numbers = [...bestItems.lookupPanel.getItEl.querySelectorAll('[data-mwi-lookup-source]')].map(
            (tr) => tr.firstChild.textContent
        );
        expect(numbers).toEqual(Array.from({ length: 30 }, (_, i) => `▸ ${i + 1}`));
    });

    test('a redraw of the same item keeps the list height until its last slice is in', async () => {
        openLookup();
        await pick('provoke');
        const panel = bestItems.lookupPanel;
        const host = panel.getItEl;
        // happy-dom has no layout: the height the list had before the redraw
        Object.defineProperty(host, 'offsetHeight', { configurable: true, get: () => 900 });
        panel.render();
        delete host.offsetHeight;
        panel.getItEl.replaceChildren();
        panel.drawGetIt({ itemHrid: TARGET, getIt: { want: 5, targetAsk: 1000, buyCost: 5000, rows: rows(30) } });
        expect(host.style.minHeight).toBe('900px');
        await tick();
        expect(host.style.minHeight).toBe('900px');
        await tick();
        expect(host.style.minHeight).toBe('');
    });

    test('volumes are asked for the rows on screen; worse options once their toggle is opened', async () => {
        openLookup();
        await pick('provoke');
        const panel = bestItems.lookupPanel;
        const all = rows(23).map((row, i) => ({
            ...row,
            sourceHrid: `/items/source_${i}`,
            netSaved: i < 3 ? 1000 - i : -1 - i,
            savingPerUnit: i < 3 ? 1 : -1,
        }));
        panel.result = { itemHrid: TARGET, getIt: { want: 5, targetAsk: 1000, buyCost: 5000, rows: all } };
        panel.result.useIt = { actions: [] };
        panel.getItEl.replaceChildren();
        panel.drawGetIt(panel.result);
        const sources = async () => {
            fakes.asked = [];
            await panel.checkResale(panel.token);
            return fakes.asked.filter((hrid) => hrid.startsWith('/items/source_')).length;
        };
        expect(await sources()).toBe(3);
        panel.worseOpen = true;
        panel.drawGetIt(panel.result);
        expect(await sources()).toBe(23);
        panel.worseOpen = false;
        fakes.asked = undefined;
    });

    test('a newer draw stops the slices of the one it replaced', async () => {
        openLookup();
        await pick('provoke');
        draw(30);
        draw(14);
        for (let i = 0; i < 4; i++) await tick();
        expect(drawn()).toBe(14);
    });
});

describe('the folded dialog header', () => {
    const line = () => q('.toolasha-minimize-summary');

    test('names the Lookup tab and its item while folded, and says so before an item is chosen', async () => {
        openLookup();
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toBe('Lookup: no item chosen');
        bestItems.minimizeCtl.setCollapsed(false);
        expect(line().style.display).toBe('none');
        await pick('provoke');
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().textContent).toMatch(/^Lookup: Provoke \u2014 (best saves|buy it at|no buy price)/);
        expect(panelText()).not.toContain('could not be drawn');
    });
    test('a best saving built on a partly unpriced route keeps its floor mark; buying says so when routes are partly unpriced', async () => {
        openLookup();
        await pick('provoke');
        const panel = bestItems.lookupPanel;
        const row = (netSaved, partlyUnpriced) => ({ netSaved, partlyUnpriced, sources: [] });
        const draw = (rows) => {
            panel.getItEl.replaceChildren();
            try {
                panel.drawGetIt({ itemHrid: TARGET, getIt: { want: 5, targetAsk: 1000, buyCost: 5000, rows } });
            } catch {
                // The table below the summary is not what this checks
            }
            return panel.summaryText;
        };
        expect(draw([row(100, false), row(900, true)])).toBe('Provoke \u2014 best saves \u2265+900 for 5');
        expect(draw([row(900, false), row(100, true)])).toBe('Provoke \u2014 best saves +900 for 5');
        expect(draw([row(null, true)])).toBe('Provoke \u2014 buy it at 1.0K (some routes partly unpriced)');
        expect(draw([row(null, false)])).toBe('Provoke \u2014 buy it at 1.0K');
    });
    test('a route that saves per unit but loses on whole runs is not the best saving', async () => {
        openLookup();
        await pick('provoke');
        const panel = bestItems.lookupPanel;
        const draw = (want, rows) => {
            panel.getItEl.replaceChildren();
            try {
                panel.drawGetIt({ itemHrid: TARGET, getIt: { want, targetAsk: 100, buyCost: 100 * want, rows } });
            } catch {
                // The table below the summary is not what this checks
            }
            return panel.summaryText;
        };
        // A 500-coin run making ten, with one wanted
        const losing = { savingPerUnit: 50, netSaved: -310, sources: [] };
        expect(draw(1, [losing])).toBe('Provoke \u2014 buy it at 100');
        expect(draw(1, [losing, { savingPerUnit: 20, netSaved: 20, sources: [] }])).toBe(
            'Provoke \u2014 best saves +20 for 1'
        );
        expect(draw(0, [losing])).toBe('Provoke \u2014 enter how many you want');
    });
    test('the folded header never names a route with an unpriced spend or a losing one as the best saving', async () => {
        openLookup();
        await pick('provoke');
        const panel = bestItems.lookupPanel;
        const row = (netSaved, extra = {}) => ({ netSaved, partlyUnpriced: false, sources: [], ...extra });
        const draw = (rows) => {
            panel.getItEl.replaceChildren();
            try {
                panel.drawGetIt({ itemHrid: TARGET, getIt: { want: 5, targetAsk: 1000, buyCost: 5000, rows } });
            } catch {
                // The table below the summary is not what this checks
            }
            return panel.summaryText;
        };
        // The table ranks the full route first; the header names the same one, not the higher ceiling
        expect(draw([row(900, { spendIncomplete: ['/items/x'] }), row(100)])).toBe(
            'Provoke \u2014 best saves +100 for 5'
        );
        // Only a ceiling left: it is named, marked as one
        expect(draw([row(900, { spendIncomplete: ['/items/x'] })])).toBe('Provoke \u2014 best saves \u2264+900 for 5');
        // Every route loses: buying is the best, not a negative saving
        expect(draw([row(-50), row(-200)])).toBe('Provoke \u2014 buy it at 1.0K');
    });
});

describe('a lookup under way while prices keep arriving', () => {
    const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
    /** A gate that holds each lookup until its release is called */
    const holdLookups = () => {
        const held = [];
        fakes.gate = (hrid) => new Promise((resolve) => held.push({ hrid, release: resolve }));
        return held;
    };

    test('price updates do not restart it: it finishes and shows, then one more run follows', async () => {
        const held = holdLookups();
        openLookup();
        const input = q('[data-mwi-lookup-item]');
        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        await settle();
        expect(held).toHaveLength(1);
        // A burst of market updates, each landing before the run is done and past the debounce
        for (let i = 0; i < 3; i += 1) {
            bestItems.refreshPanel();
            await wait(150);
        }
        await wait(400);
        // Still the one run: not cancelled and started again
        expect(fakes.lookups).toHaveLength(1);
        expect(panelText()).toContain('Working it out…');
        held[0].release();
        await settle();
        expect(panelText()).not.toContain('Working it out…');
        expect(bestItems.lookupPanel.result?.itemHrid).toBe(TARGET);
        // The updates that came during it are worked out once
        await wait(400);
        expect(fakes.lookups).toHaveLength(2);
        held[1].release();
        await settle();
        await wait(400);
        expect(fakes.lookups).toHaveLength(2);
    });

    test('a changed Retransmute setting is an input change: it does restart the run', async () => {
        const held = holdLookups();
        openLookup();
        const input = q('[data-mwi-lookup-item]');
        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        await settle();
        expect(settings.listeners.alchemy_retransmute).toHaveLength(1);
        settings.listeners.alchemy_retransmute.forEach((cb) => cb());
        await wait(400);
        expect(fakes.lookups.length).toBeGreaterThan(1);
        held.forEach((entry) => entry.release());
        await settle();
    });

    test('a result for another item or after the tab closes is never shown', async () => {
        const held = holdLookups();
        openLookup();
        const input = q('[data-mwi-lookup-item]');
        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        await settle();
        input.value = 'Elusiveness';
        input.dispatchEvent(new Event('change'));
        await settle();
        expect(held.map((entry) => entry.hrid)).toEqual([TARGET, BOOK]);
        // The first answers last: nothing of it is drawn
        held[1].release();
        await settle();
        held[0].release();
        await settle();
        expect(bestItems.lookupPanel.result?.itemHrid).toBe(BOOK);

        bestItems.lookupPanel.run();
        await settle();
        bestItems.lookupPanel.dispose();
        const before = bestItems.lookupPanel.result;
        held.slice(2).forEach((entry) => entry.release());
        await settle();
        expect(bestItems.lookupPanel.result).toBe(before);
    });

    test('a character switch under a run drops its result and works the new character out', async () => {
        const held = holdLookups();
        openLookup();
        const input = q('[data-mwi-lookup-item]');
        input.value = 'Provoke';
        input.dispatchEvent(new Event('change'));
        await settle();
        game.owner = 'c2';
        held[0].release();
        await settle();
        // Nothing of the first character's figures is on screen
        expect(bestItems.lookupPanel.result).toBeNull();
        await wait(400);
        expect(fakes.lookups).toHaveLength(2);
        held[1].release();
        await settle();
        expect(bestItems.lookupPanel.result?.itemHrid).toBe(TARGET);
    });
});
