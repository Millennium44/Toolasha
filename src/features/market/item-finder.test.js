/**
 * @vitest-environment happy-dom
 *
 * The Item Finder panel: picking an item, the quantity and owned count, filters and sort, every end
 * state, and the Seek handoff. Searching, editing the quantity, filtering and sorting never start a
 * combat simulation; only "Simulate in Seek" reaches the Combat Sim, and it only opens the tab.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
    gameData: null,
    characterItems: [],
    characterId: 'c1',
    result: null,
    builds: 0,
    commands: new Map(),
    sim: null,
    handlers: {},
    settingHandlers: {},
    marketListeners: [],
    pricesFrom: null,
    /** dataManager's buff state version: bumped by an equip, a drink swap, a talisman edit */
    buffVersion: 0,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, handler) => {
            state.settingHandlers[key] = handler;
            return () => delete state.settingHandlers[key];
        },
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        get lastFetchTimestamp() {
            return state.pricesFrom;
        },
        on: (listener) => state.marketListeners.push(listener),
        off: (listener) => {
            state.marketListeners = state.marketListeners.filter((l) => l !== listener);
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => state.gameData,
        getItemDetails: (hrid) => state.gameData?.itemDetailMap?.[hrid] || null,
        getCurrentCharacterId: () => state.characterId,
        getBuffStateVersion: () => state.buffVersion,
        get characterItems() {
            return state.characterItems;
        },
        on: (event, handler) => {
            state.handlers[event] = handler;
        },
        off: (event, handler) => {
            if (state.handlers[event] === handler) delete state.handlers[event];
        },
    },
}));
vi.mock('../../utils/simple-panel.js', () => ({
    createPanel: ({ draw }) => {
        const body = document.createElement('div');
        document.body.appendChild(body);
        let open = false;
        const panel = {
            body,
            render: () => {
                body.replaceChildren();
                draw(body);
            },
            show: () => {
                open = true;
                panel.render();
            },
            hide: () => {
                open = false;
            },
            isOpen: () => open,
            destroy: () => body.remove(),
        };
        state.panel = panel;
        return panel;
    },
}));
vi.mock('../../utils/command-registry.js', () => ({
    registerCommand: (command) => state.commands.set(command.name, command),
    unregisterCommand: (name) => state.commands.delete(name),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    combatSimUI: () => state.sim,
}));
vi.mock('../../utils/item-navigation.js', () => ({ navigateToAction: vi.fn() }));
vi.mock('../../utils/marketplace-tabs.js', () => ({ navigateToMarketplace: vi.fn() }));
vi.mock('../../utils/market-data.js', () => ({
    getPriceAgeString: (ageMs) => (ageMs === null ? null : `prices ${ageMs / 60_000}m old`),
}));
vi.mock('./item-finder-routes.js', async (importOriginal) => {
    const real = await importOriginal();
    return {
        ...real,
        createFinderQuote: () => null,
        findItemRoutes: async () => {
            state.builds++;
            return state.result;
        },
    };
});

import itemFinder from './item-finder.js';

const CHEESE = '/items/cheese';
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const body = () => state.panel.body;
const text = () => body().textContent;
const rowKinds = () => [...body().querySelectorAll('[data-finder-row]')].map((row) => row.dataset.finderRow);

function makeSim() {
    return { openSeek: vi.fn(() => true), simulateZoneRate: vi.fn(), runSimulation: vi.fn() };
}

beforeEach(() => {
    state.gameData = {
        itemDetailMap: {
            '/items/coin': { name: 'Coin' },
            [CHEESE]: { name: 'Cheese' },
            '/items/cheese_sword': { name: 'Cheese Sword' },
        },
    };
    state.characterItems = [
        { itemHrid: CHEESE, count: 4, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' },
    ];
    state.builds = 0;
    state.buffVersion = 0;
    state.handlers = {};
    state.marketListeners = [];
    state.pricesFrom = null;
    state.settingHandlers = {};
    state.sim = makeSim();
    state.result = {
        ironCow: false,
        tradable: true,
        rows: [
            { kind: 'buy', label: 'Market', perItem: { gross: 100, credit: 0, net: 100 }, secondsPerItem: 0 },
            {
                kind: 'craft',
                label: 'Cheese',
                actionHrid: '/actions/cheesesmithing/cheese',
                perItem: { gross: 60, credit: 0, net: 60 },
                secondsPerItem: 36,
            },
            {
                kind: 'container',
                label: 'Open Crate',
                incomplete: 'Crate is not for sale',
                perItem: null,
                secondsPerItem: 0,
            },
            {
                kind: 'gather',
                label: 'Dragon',
                locked: 'needs level 90 (you: 10)',
                perItem: null,
                secondsPerItem: null,
            },
        ],
        combat: [{ zoneHrid: '/actions/combat/farm', name: 'Farm', tiers: [1, 2], isDungeon: false }],
    };
    itemFinder.initialize();
    state.commands.get('Item Finder').run();
});

afterEach(() => {
    itemFinder.disable();
    // Nothing a test started survives the teardown
    expect(state.marketListeners).toHaveLength(0);
    document.body.replaceChildren();
});

function noSimulation() {
    expect(state.sim.openSeek).not.toHaveBeenCalled();
    expect(state.sim.simulateZoneRate).not.toHaveBeenCalled();
    expect(state.sim.runSimulation).not.toHaveBeenCalled();
}

describe('Item Finder panel', () => {
    test('opens from Ctrl+K with a search prompt', () => {
        expect(text()).toContain('Search for an item');
    });

    test('searching suggests items; picking one lists its routes cheapest first, incomplete and locked last', async () => {
        const search = body().querySelector('[data-panel-control="item-finder-search"]');
        search.value = 'chee';
        search.dispatchEvent(new Event('input'));
        const suggestions = [...body().querySelectorAll('[data-finder-suggestion]')].map(
            (s) => s.dataset.finderSuggestion
        );
        expect(suggestions).toEqual([CHEESE, '/items/cheese_sword']);
        body().querySelector(`[data-finder-suggestion="${CHEESE}"]`).click();
        await flush();
        expect(rowKinds()).toEqual(['craft', 'buy', 'container', 'gather', 'combat']);
        expect(text()).toContain('own 4 · need 0');
        expect(text()).toContain('You already have enough');
        expect(text()).toContain('not simulated');
        noSimulation();
    });

    test('the quantity sets the totals from what is still needed', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        const qty = body().querySelector('[data-panel-control="item-finder-qty"]');
        qty.value = '10';
        qty.dispatchEvent(new Event('input'));
        // need 10 - 4 owned = 6: craft 60 × 6, market 100 × 6
        expect(text()).toContain('360 for 6');
        expect(text()).toContain('600 for 6');
        expect(state.builds).toBe(1);
        noSimulation();
    });

    test('filters and the time sort only re-read the routes', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        const qty = body().querySelector('[data-panel-control="item-finder-qty"]');
        qty.value = '10';
        qty.dispatchEvent(new Event('input'));
        body().querySelector('[data-finder-kind="combat"]').click();
        expect(rowKinds()).not.toContain('combat');
        body().querySelector('[data-finder-kind="buy"]').click();
        expect(rowKinds()).not.toContain('buy');
        [...body().querySelectorAll('button')].find((b) => b.textContent === 'Time').click();
        // The priced craft first; the crate that cannot be bought is not "fastest" for opening now
        expect(rowKinds()).toEqual(['craft', 'container', 'gather']);
        expect(state.builds).toBe(1);
        noSimulation();
    });

    test('Simulate in Seek opens the Seek tab on the item and nothing else', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        [...body().querySelectorAll('button')].find((b) => b.textContent === 'Simulate in Seek').click();
        expect(state.sim.openSeek).toHaveBeenCalledWith(CHEESE);
        expect(state.sim.simulateZoneRate).not.toHaveBeenCalled();
        expect(state.sim.runSimulation).not.toHaveBeenCalled();
    });

    test('with the Combat Sim off, the Seek button is disabled', async () => {
        state.sim = null;
        itemFinder.pick(CHEESE);
        await flush();
        const seek = [...body().querySelectorAll('button')].find((b) => b.textContent === 'Simulate in Seek');
        expect(seek.disabled).toBe(true);
    });

    test('a row whose credit leaves out an unquoted item says its net is an upper bound', async () => {
        state.result = {
            ...state.result,
            rows: [
                {
                    kind: 'gather',
                    label: 'Cow',
                    unquotedCredit: true,
                    perItem: { gross: 20, credit: 5, net: 15 },
                    secondsPerItem: 36,
                },
                { kind: 'craft', label: 'Cheese', perItem: { gross: 60, credit: 0, net: 60 }, secondsPerItem: 36 },
            ],
        };
        itemFinder.pick(CHEESE);
        await flush();
        const rows = [...body().querySelectorAll('[data-finder-row]')];
        expect(rows[0].textContent).toContain('net is an upper bound');
        expect(rows[1].textContent).not.toContain('upper bound');
    });

    test('no source at all says so, apart from every route filtered out', async () => {
        state.result = { ironCow: false, tradable: true, rows: [], combat: [] };
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('No source found');
    });

    test('Iron Cow and untradable items say why there is no market route', async () => {
        state.result = { ...state.result, ironCow: true, rows: [] };
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('Iron Cow');
        state.result = { ...state.result, ironCow: false, tradable: false };
        itemFinder.build();
        await flush();
        expect(text()).toContain('Not tradable');
    });

    test('an Iron Cow with no valuation sees no credit and no market pricing note', async () => {
        state.result = {
            ...state.result,
            ironCow: true,
            ironCowValuation: 'market',
            rows: [
                {
                    kind: 'alchemy',
                    label: 'Decompose Cheese Brush',
                    sourceHrid: '/items/cheese_brush',
                    detail: '0.14 per Cheese Brush (shop)',
                    partialCredit: true,
                    noMarketCredit: true,
                    perItem: { gross: 702, credit: 0, net: 702 },
                    secondsPerItem: 5,
                },
            ],
        };
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('Other outputs carry no credit');
        expect(text()).toContain('other outputs carry no credit (no market)');
        expect(text()).not.toContain('credited after tax');
        expect(text()).not.toContain('Buy side per your pricing mode');
        expect(text()).not.toContain('credit partial');
        expect(text()).not.toContain('credit 0');
    });

    test('an Iron Cow with a valuation sees credits at that valuation, untaxed', async () => {
        state.result = {
            ...state.result,
            ironCow: true,
            ironCowValuation: 'best',
            rows: [
                {
                    kind: 'alchemy',
                    label: 'Transmute Gem',
                    partialCredit: true,
                    perItem: { gross: 540, credit: 16, net: 524 },
                    secondsPerItem: 5,
                },
            ],
        };
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('else your Iron Cow valuation');
        expect(text()).not.toContain('credited after tax');
        expect(text()).toContain('credit 16');
        expect(text()).toContain('some outputs unpriced: credit partial');
    });

    test('the Iron Cow notes name the custom price, so a credit through one is not denied', async () => {
        state.result = { ...state.result, ironCow: true, ironCowValuation: 'market', rows: [] };
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('unless you set a custom price');
        state.result = { ...state.result, ironCowValuation: 'vendor' };
        itemFinder.build();
        await flush();
        expect(text()).toContain('credited at a custom price if you set one');
    });

    test('a Standard character still sees the Buy side and after-tax credit note', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        expect(text()).toContain('Buy side per your pricing mode; other outputs credited after tax.');
        expect(text()).not.toContain('Iron Cow');
    });

    test('game data not loaded yet', () => {
        state.gameData = null;
        state.panel.render();
        expect(text()).toContain('Game data is not loaded');
    });

    test('a build that finishes after a character switch is dropped and redone', async () => {
        itemFinder.pick(CHEESE);
        state.characterId = 'c2';
        state.handlers.character_switched();
        await flush();
        await flush();
        expect(state.builds).toBe(2);
        expect(rowKinds()).toContain('craft');
    });

    test('a pricing-mode change or a market refresh rebuilds the routes once, after the burst', async () => {
        vi.useFakeTimers();
        try {
            itemFinder.pick(CHEESE);
            await vi.advanceTimersByTimeAsync(0);
            expect(state.builds).toBe(1);
            state.settingHandlers.profitCalc_pricingMode();
            state.marketListeners.forEach((listener) => listener());
            await vi.advanceTimersByTimeAsync(1500);
            expect(state.builds).toBe(2);
            expect(text()).toContain('Priced at');
        } finally {
            vi.useRealTimers();
        }
    });

    test('the price age is that of the prices the routes were built from, not of newer ones', async () => {
        vi.useFakeTimers();
        try {
            state.pricesFrom = Date.now() - 50 * 60_000;
            itemFinder.pick(CHEESE);
            await vi.advanceTimersByTimeAsync(0);
            expect(text()).toContain('(prices 50m old)');

            // New prices land; until the routes are rebuilt a redraw still shows the old figures
            state.pricesFrom = Date.now();
            state.panel.render();
            expect(text()).toContain('(prices 50m old)');
            state.marketListeners.forEach((listener) => listener());
            await vi.advanceTimersByTimeAsync(1500);
            expect(text()).not.toContain('50m old');
        } finally {
            vi.useRealTimers();
        }
    });

    test('ingredients in the bag are used first: the total is cash, and the row says what it uses', async () => {
        state.result.rows[1].inputs = [{ itemHrid: '/items/milk', unitsPerItem: 2, unitPrice: 10 }];
        state.gameData.itemDetailMap['/items/milk'] = { name: 'Milk' };
        state.characterItems.push({
            itemHrid: '/items/milk',
            count: 6,
            enhancementLevel: 0,
            itemLocationHrid: '/item_locations/inventory',
        });
        itemFinder.pick(CHEESE);
        await flush();
        itemFinder.quantity = 10;
        itemFinder.drawResults();
        // need 6: 60 a cheese is 360, less 6 held milk at 10
        expect(text()).toContain('300 for 6');
        expect(text()).toContain('uses 6 Milk held (60 at your Buy side, not in the total)');
    });

    test.each([
        'profitCalc_ironCowValuation',
        'profitCalc_craftUpgradeItems',
        'itemTooltip_detailedProfitFlat',
        'expectedValue_respectPricingMode',
    ])('a change to %s rebuilds the routes, and disable drops its listener', async (key) => {
        vi.useFakeTimers();
        try {
            itemFinder.pick(CHEESE);
            await vi.advanceTimersByTimeAsync(0);
            expect(state.builds).toBe(1);
            state.settingHandlers[key]();
            await vi.advanceTimersByTimeAsync(1500);
            expect(state.builds).toBe(2);
            itemFinder.disable();
            expect(state.settingHandlers[key]).toBeUndefined();
            itemFinder.initialize();
            expect(state.settingHandlers[key]).toBeTypeOf('function');
        } finally {
            vi.useRealTimers();
        }
    });

    test('a price change while closed rebuilds on the next open', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        state.panel.hide();
        state.marketListeners.forEach((listener) => listener());
        expect(state.builds).toBe(1);
        state.panel.show();
        await flush();
        expect(state.builds).toBe(2);
    });

    describe('a gear or drink swap rebuilds the routes', () => {
        const LOADOUT_EVENTS = ['items_updated', 'consumables_updated', 'talismans_updated', 'actions_updated'];

        test.each(LOADOUT_EVENTS)('%s with a new buff state rebuilds once, after the debounce', async (event) => {
            vi.useFakeTimers();
            try {
                itemFinder.pick(CHEESE);
                await vi.advanceTimersByTimeAsync(0);
                expect(state.builds).toBe(1);
                state.buffVersion++;
                state.handlers[event]();
                state.handlers[event]();
                await vi.advanceTimersByTimeAsync(1500);
                expect(state.builds).toBe(2);
            } finally {
                vi.useRealTimers();
            }
        });

        test('an inventory change that moves no gear or drink does not rebuild', async () => {
            vi.useFakeTimers();
            try {
                itemFinder.pick(CHEESE);
                await vi.advanceTimersByTimeAsync(0);
                state.handlers.items_updated();
                state.handlers.consumables_updated();
                await vi.advanceTimersByTimeAsync(1500);
                expect(state.builds).toBe(1);
            } finally {
                vi.useRealTimers();
            }
        });

        test('a swap while closed rebuilds on the next open, even with no event heard', async () => {
            itemFinder.pick(CHEESE);
            await flush();
            state.panel.hide();
            state.buffVersion++;
            expect(state.builds).toBe(1);
            state.panel.show();
            await flush();
            expect(state.builds).toBe(2);
        });

        test('disable drops every listener, and a re-enable adds them back', () => {
            for (const event of LOADOUT_EVENTS) expect(state.handlers[event]).toBeTypeOf('function');
            itemFinder.disable();
            for (const event of LOADOUT_EVENTS) expect(state.handlers[event]).toBeUndefined();
            itemFinder.initialize();
            for (const event of LOADOUT_EVENTS) expect(state.handlers[event]).toBeTypeOf('function');
        });
    });

    test('disable drops the price listeners', () => {
        itemFinder.disable();
        expect(state.marketListeners).toHaveLength(0);
        expect(state.settingHandlers.profitCalc_pricingMode).toBeUndefined();
    });

    test('disable forgets the filters, sort and quantity', async () => {
        itemFinder.pick(CHEESE);
        await flush();
        body().querySelector('[data-finder-kind="combat"]').click();
        itemFinder.disable();
        itemFinder.initialize();
        expect(itemFinder.hidden.size).toBe(0);
        expect(itemFinder.sort).toBe('cost');
        expect(itemFinder.quantity).toBe(1);
    });

    test('disable removes the command and the panel', () => {
        itemFinder.disable();
        expect(state.commands.has('Item Finder')).toBe(false);
        expect(document.body.contains(state.panel.body)).toBe(false);
    });
});
