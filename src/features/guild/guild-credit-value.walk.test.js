/**
 * @vitest-environment happy-dom
 *
 * The shrine planner's "Next step" walker and its pop-out, driven through the planner itself: the walker walks the
 * plan the planner just drew, the ⧉ button opens the same planner in a movable, resizable panel, and an edit in one
 * copy redraws the other. The press against the game's exchange window has its own tests in guild-shrine-walk.test.js.
 *
 * The mocks are this folder's guild-credit-value.test.js's, plus the panel geometry store.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: {},
    clientData: null,
    prices: {},
    /** Custom price overrides by hrid and transaction side, which beat the book like the real resolver */
    custom: {},
    /** hrid -> { ask?: true, bid?: true }: sides priced off the value map, with no listing behind them */
    estimated: {},
    observers: {},
    buildingLevels: {},
    buffLevels: {},
    inventory: [],
    rates: {},
    storage: {},
    writes: 0,
    listeners: {},
    // Which character the scoped-storage mocks key against. Only the
    // character-switch reset test moves this off 'char1' — every other test
    // in this file relies on the '_char1' suffix it has always had.
    currentCharId: 'char1',
    // itemHrid -> { asks, bids }, the cached order book the advisor walks
    books: {},
    settingCallbacks: {},
}));

// The persisted order-book cache the advisor values a batch against. Reached
// through the bundle bridge in production (the tracker is a market-bundle
// singleton), so the bridge is what a test stands in for; `game.books` empty
// is the ordinary case of an item nobody has browsed.
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    estimatedListingAge: () =>
        Object.keys(game.books).length === 0
            ? null
            : {
                  cachedBookSide: (itemHrid, level, isSell) => {
                      const key = level > 0 ? `${itemHrid}:${level}` : itemHrid;
                      const book = game.books[key];
                      const listings = isSell ? book?.asks : book?.bids;
                      return listings?.length ? { listings, lastUpdated: Date.now() } : null;
                  },
              },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        // Setting-change callbacks, by key, so a test can turn the planner off the way the settings panel does
        onSettingChange: (key, callback) => {
            (game.settingCallbacks[key] ||= []).push(callback);
            return () => {
                game.settingCallbacks[key] = (game.settingCallbacks[key] || []).filter((fn) => fn !== callback);
            };
        },
    },
}));
/**
 * The client data with the Guild Shop's rates published the way the game does: on the guild token item's
 * `guildCreditConversions`. `game.rates` is what the shop says, one entry per credit color; a color missing
 * from it is one the game does not publish.
 */
function withPublishedRates(clientData) {
    const rates = Object.values(game.rates || {});
    if (!clientData || rates.length === 0) return clientData;
    return {
        ...clientData,
        itemDetailMap: {
            ...clientData.itemDetailMap,
            '/items/guild_token': {
                name: 'Guild Token',
                guildCreditConversions: rates.map((rate) => {
                    const itemCount = rate.tokensPerExchange ?? 1;
                    return {
                        creditItemHrid: rate.creditItemHrid,
                        itemCount,
                        creditCount: rate.creditsPerExchange ?? rate.creditsPerToken * itemCount,
                    };
                }),
            },
        },
    };
}
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => withPublishedRates(game.clientData),
        getInventory: () => game.inventory,
        getGuildBuildingLevel: (hrid) => game.buildingLevels[hrid] ?? 0,
        getCharacterGuildBuffLevel: (hrid) => game.buffLevels[hrid] ?? 0,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => game.gameMode ?? 'standard',
        // The event side, for the shrine block's `items_updated` hook: a real
        // listener list, so a test can both fire it and check it was released.
        on: (event, handler) => {
            (game.listeners[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            game.listeners[event] = (game.listeners[event] || []).filter((fn) => fn !== handler);
        },
    },
}));
// An in-memory stand-in for IndexedDB: the shrine planner's saved plan is the
// only thing this file reads or writes through it, and a round-trip needs a
// store that survives the record being reset between "modal openings".
vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: async (key, store = 'settings') => {
            const k = `${store}:${key}`;
            return { found: k in game.storage, value: game.storage[k] };
        },
        get: async (key, store = 'settings', fallback = null) => {
            const k = `${store}:${key}`;
            return k in game.storage ? game.storage[k] : fallback;
        },
        // A write's fold runs against what is stored, as IndexedDB does inside the write's own transaction
        set: async (key, value, store = 'settings', _immediate = false, options = {}) => {
            game.writes += 1;
            const k = `${store}:${key}`;
            const stored = k in game.storage ? JSON.parse(JSON.stringify(game.storage[k])) : undefined;
            const next = options.fold ? options.fold(stored, value) : value;
            game.storage[k] = JSON.parse(JSON.stringify(next ?? value));
            return true;
        },
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_${game.currentCharId}`,
    readScoped: async (base, store = 'settings', fallback = null) => {
        const k = `${store}:${base}_${game.currentCharId}`;
        return k in game.storage ? game.storage[k] : fallback;
    },
    writeScoped: async (base, value, store = 'settings') => {
        game.writes += 1;
        game.storage[`${store}:${base}_${game.currentCharId}`] = JSON.parse(JSON.stringify(value));
        return true;
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (id, className, callback) => {
            game.observers[className] = callback;
            return () => delete game.observers[className];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    // The walker's buy press reads both sides at once
    getItemPrices: (itemHrid) => game.prices[itemHrid] || null,
    // `game.prices` holds the level-0 price under the bare hrid, the way every
    // pre-existing test already sets it up. A level > 0 looks under
    // `${itemHrid}:${enhancementLevel}` instead of falling back to the base
    // price — a level with nothing stored there is a level the market has no
    // data for, and must read as unpriced rather than quietly inherit the
    // +0 figure the picker-level-pricing tests exist to prove it does not.
    getItemPrice: (itemHrid, { mode, side, enhancementLevel = 0 } = {}) => {
        const custom = game.custom[itemHrid]?.[side ?? 'sell'];
        if (custom !== undefined && enhancementLevel === 0) return custom;
        if (enhancementLevel > 0) return game.prices[`${itemHrid}:${enhancementLevel}`]?.[mode] ?? 0;
        return game.prices[itemHrid]?.[mode] ?? 0;
    },
    // The same answer as getItemPrice, with where it came from: `game.estimated[hrid][mode]` marks a side whose
    // book is empty, priced off the official value map the way the real resolver prices it
    getItemPriceInfo: (itemHrid, { mode, side, enhancementLevel = 0 } = {}) => {
        const custom = game.custom[itemHrid]?.[side ?? 'sell'];
        if (custom !== undefined && enhancementLevel === 0) return { price: custom, estimated: false };
        const key = enhancementLevel > 0 ? `${itemHrid}:${enhancementLevel}` : itemHrid;
        return { price: game.prices[key]?.[mode] ?? 0, estimated: game.estimated[key]?.[mode] === true };
    },
}));
// `tabsContainer` is a mutable hook rather than a fixed `null`: the poll tests
// need to make the marketplace tablist "appear" partway through the handler's
// polling loop, the way a slow marketplace mount does in the real game.
const marketplaceTabs = vi.hoisted(() => ({
    tabsContainer: null,
    createdTabs: [],
    removeShrineCalls: 0,
    removeMaterialCalls: 0,
    navigateToMarketListingsCalls: 0,
}));
vi.mock('../../utils/marketplace-tabs.js', () => ({
    insertTabInOrder: (container, tab) => container.appendChild(tab),
    navigateToMarketplace: (itemHrid) => (game.navigations ||= []).push(itemHrid),
    createMaterialTab: (mat, referenceTab, onClick) => {
        marketplaceTabs.createdTabs.push(mat);
        const btn = document.createElement('button');
        btn.addEventListener('click', (e) => onClick(e, mat));
        return btn;
    },
    // Mirrors the real control closely enough to exercise the shrine "clear
    // all" wiring: tagged the same way, clicking it fires `onClearAll`.
    createClearAllTabsControl: (referenceTab, onClearAll) => {
        const control = document.createElement('button');
        control.setAttribute('data-mwi-clear-all-tab', 'true');
        control.addEventListener('click', () => onClearAll());
        return control;
    },
    // Tracked, not just stubbed: the point of the test below is that this is
    // never called from the shrine block — shrine tabs opt out of the owner
    // system entirely, so an owner-scoped sweep can never match any of them.
    removeMaterialTabs: () => {
        marketplaceTabs.removeMaterialCalls += 1;
    },
    removeShrineMarketTabs: () => {
        marketplaceTabs.removeShrineCalls += 1;
    },
    navigateToMarketListingsTab: () => {
        marketplaceTabs.navigateToMarketListingsCalls += 1;
    },
    updateTabBadge: () => {},
    visibleTabsContainer: () => marketplaceTabs.tabsContainer,
}));
const autofill = vi.hoisted(() => ({ cleanup: vi.fn(), clearQuantity: vi.fn() }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: () => {},
        setPendingCalculation: () => {},
        clearQuantity: autofill.clearQuantity,
        cleanup: autofill.cleanup,
    }),
}));
// The marketplace hand-off. What matters here is which items the planner sends
// and under what heading, not what the marketplace does when it gets them —
// the shared list has its own tests for that.
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ items, options }),
    clearShoppingList: () => {},
}));
const geometry = vi.hoisted(() => ({ saved: [], cleared: [], clearedSize: [], restored: [] }));
vi.mock('../../utils/panel-geometry.js', () => ({
    saveGeometry: async (key, value) => geometry.saved.push({ key, value }),
    clearGeometry: async (key) => geometry.cleared.push(key),
    clearSize: async (key) => geometry.clearedSize.push(key),
    restoreGeometry: async (panel, key) => geometry.restored.push(key),
    markPanelInteracted: () => {},
    clampPanelToViewport: () => {},
}));
const creditValueModule = await import('./guild-credit-value.js');
const guildCreditValue = creditValueModule.default;
const { shrinePlanRecord } = creditValueModule;
const { registeredCommands } = await import('../../utils/command-registry.js');

const FORCE = '/guild_buffs/force_combat';
const TEMPO = '/guild_buffs/tempo_skilling';
const TRADE = '/items/guild_credit_1';
const IRON = '/items/iron_bar';

function costs(max, at = {}) {
    const out = {};
    for (let lvl = 1; lvl <= max; lvl++) out[String(lvl)] = at[lvl] || { guildTokenCost: 1000, creditCosts: [] };
    return out;
}

function planClientData() {
    return {
        itemDetailMap: {
            [TRADE]: { name: 'Trade Credit', guildCreditConversions: [] },
            '/items/guild_token': { name: 'Guild Token', guildCreditConversions: [] },
            '/items/bronze_bar': {
                name: 'Bronze Bar',
                guildCreditConversions: [{ creditItemHrid: TRADE, itemCount: 10, creditCount: 1 }],
            },
            [IRON]: {
                name: 'Iron Bar',
                guildCreditConversions: [{ creditItemHrid: TRADE, itemCount: 5, creditCount: 1 }],
            },
        },
        guildBuffDetailMap: {
            [FORCE]: {
                shrineHrid: '/guild_shrines/force',
                isCombat: true,
                levelCosts: costs(10, {
                    3: { guildTokenCost: 0, creditCosts: [{ itemHrid: TRADE, count: 50 }] },
                    4: { guildTokenCost: 0, creditCosts: [{ itemHrid: TRADE, count: 20 }] },
                }),
            },
            [TEMPO]: { shrineHrid: '/guild_shrines/tempo', isCombat: false, levelCosts: costs(10) },
        },
    };
}

/** The exchange window as the tests in guild-credit-value.test.js build it, with the game's class on it */
function openModal() {
    document.body.innerHTML = '';
    const modal = document.createElement('div');
    modal.className = 'GuildPanel_exchangeModalContent__x';
    const header = document.createElement('div');
    header.className = 'GuildPanel_header_x';
    header.textContent = 'Trade Credit';
    modal.appendChild(header);
    modal.appendChild(document.createElement('button'));
    document.body.appendChild(modal);
    game.observers['GuildPanel_exchangeModalContent'](modal);
    return modal;
}

function setTarget(scope, buffHrid, level) {
    const input = scope.querySelector(`.mwi-shrine-planner input[data-buff-hrid="${buffHrid}"]`);
    input.value = String(level);
    input.dispatchEvent(new Event('input'));
}

const popout = () => document.querySelector('.mwi-shrine-planner-popout');
const walkOf = (scope) => scope.querySelector('.mwi-shrine-walk');
const barOf = (scope) => scope.querySelector('.mwi-shrine-walk-bar');

describe('shrine planner walker and pop-out', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        game.settings = { guildCreditValue: true, guildCreditExchangeAdvisor: false, guildShrineUpgradePlanner: true };
        game.observers = {};
        game.prices = { '/items/bronze_bar': { ask: 100, bid: 90 }, [IRON]: { ask: 30, bid: 25 } };
        shopping.calls = [];
        game.buildingLevels = { '/guild_shrines/force': 10, '/guild_shrines/tempo': 10 };
        game.buffLevels = { [FORCE]: 2, [TEMPO]: 0 };
        game.inventory = [];
        game.rates = {};
        game.storage = {};
        game.settingCallbacks = {};
        game.clientData = planClientData();
        geometry.saved = [];
        geometry.cleared = [];
        geometry.clearedSize = [];
        geometry.restored = [];
        shrinePlanRecord.reset();
        guildCreditValue.cleanup();
        guildCreditValue.initialize();
    });

    afterEach(async () => {
        guildCreditValue.cleanup();
        await shrinePlanRecord.flushed();
        vi.useRealTimers();
        shrinePlanRecord.reset();
        game.storage = {};
        game.inventory = [];
    });

    test('with no targets the walker draws nothing', () => {
        const modal = openModal();
        expect(walkOf(modal).textContent).toBe('');
        expect(barOf(modal).style.display).toBe('none');
    });

    test('the Next step button and status sit at the top of the planner, kept in view', () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        const body = barOf(modal).parentElement;
        expect(body.firstElementChild).toBe(barOf(modal));
        expect(barOf(modal).style.position).toBe('sticky');
        expect(barOf(modal).querySelector('.mwi-shrine-walk-next')).not.toBeNull();
        expect(barOf(modal).querySelector('.mwi-shrine-walk-status').textContent).toContain('buy 250 Iron Bar');
    });

    test('the walker boxes have a solid fill and its button is the blue of the game', () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        // Solid, since the rows of the planner scroll under the bar
        for (const box of [barOf(modal), walkOf(modal)]) {
            expect(box.style.background).toContain('--color-midnight-500');
            expect(box.outerHTML).not.toMatch(/c4b5fd|196, ?181, ?253|6b7280|9ca3af/);
        }
        const next = barOf(modal).querySelector('.mwi-shrine-walk-next');
        expect(next.style.background).toContain('--color-primary');
        expect(next.style.cursor).toBe('pointer');
    });

    test('the walk starts with the shopping list the planner drew, one item per press', () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        const walk = walkOf(modal);
        // 50 Trade credits at 5 Iron Bars each
        expect(walk.querySelector('[data-state="next"]').textContent).toContain('buy 250 Iron Bar');
        expect(walk.querySelector(`[data-step-id="exchange:${TRADE}:${IRON}"]`).dataset.state).toBe('blocked');

        barOf(modal).querySelector('.mwi-shrine-walk-next').click();
        expect(shopping.calls).toEqual([
            { items: [{ itemHrid: IRON, name: 'Iron Bar', count: 250 }], options: { heading: 'Shrine plan' } },
        ]);
    });

    test('once the materials are held the next step is the exchange, and the inventory redraw ticks the buy', () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        barOf(modal).querySelector('.mwi-shrine-walk-next').click();

        game.inventory = [{ itemHrid: IRON, itemLocationHrid: '/item_locations/inventory', count: 250 }];
        for (const handler of game.listeners.items_updated || []) handler();
        vi.advanceTimersByTime(100);

        const walk = walkOf(modal);
        expect(walk.querySelector('.mwi-shrine-walk-done').textContent).toBe('✓ Bought 250 Iron Bar');
        expect(walk.querySelector('[data-state="next"]').textContent).toContain('exchange 250 Iron Bar → 50 Trade');
    });

    test('⧉ opens the planner in a resizable panel; the window keeps its copy', () => {
        const modal = openModal();
        modal.querySelector('.mwi-shrine-popout-btn').click();

        const panel = popout();
        expect(panel).not.toBeNull();
        expect(panel.querySelector('.mwi-shrine-planner')).not.toBeNull();
        expect(modal.querySelector('.mwi-shrine-planner')).not.toBeNull();
        expect(panel.querySelector('.toolasha-resize-grip')).not.toBeNull();
        expect(panel.style.resize || '').toBe('');
        expect(geometry.restored).toEqual(['guildShrinePlannerPopout']);

        // Double-clicking the grip forgets the size and keeps the position
        panel.querySelector('.toolasha-resize-grip').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        expect(geometry.clearedSize).toEqual(['guildShrinePlannerPopout']);
        expect(geometry.cleared).toEqual([]);

        // A second press raises the open one rather than opening another
        modal.querySelector('.mwi-shrine-popout-btn').click();
        expect(document.querySelectorAll('.mwi-shrine-planner-popout')).toHaveLength(1);
    });

    test('in the pop-out, nothing between the bar and the panel body scrolls, so the bar stays in view', () => {
        const modal = openModal();
        modal.querySelector('.mwi-shrine-popout-btn').click();
        setTarget(popout(), FORCE, 3);
        const scroller = popout().querySelector('.mwi-shrine-popout-body');
        for (let el = barOf(popout()).parentElement; el && el !== scroller; el = el.parentElement) {
            const { overflow, overflowX, overflowY } = el.style;
            expect([overflow, overflowX, overflowY].filter((v) => v && v !== 'visible')).toEqual([]);
        }
        expect(barOf(popout()).style.position).toBe('sticky');
    });

    test('an edit in one copy redraws the other', () => {
        const modal = openModal();
        modal.querySelector('.mwi-shrine-popout-btn').click();
        setTarget(popout(), FORCE, 4);
        vi.advanceTimersByTime(100);
        expect(modal.querySelector(`.mwi-shrine-planner input[data-buff-hrid="${FORCE}"]`).value).toBe('4');

        setTarget(modal, FORCE, 3);
        vi.advanceTimersByTime(100);
        expect(popout().querySelector(`.mwi-shrine-planner input[data-buff-hrid="${FORCE}"]`).value).toBe('3');
    });

    test('with its exchange window gone, the pop-out walker offers the way through the Guild Shop', () => {
        game.inventory = [{ itemHrid: IRON, itemLocationHrid: '/item_locations/inventory', count: 250 }];
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        modal.querySelector('.mwi-shrine-popout-btn').click();
        expect(walkOf(popout()).querySelector('[data-state="next"]').textContent).toContain('exchange 250 Iron Bar');

        // The window closes (as it does after every exchange); the next redraw offers to open the shop
        modal.remove();
        for (const handler of game.listeners.items_updated || []) handler();
        vi.advanceTimersByTime(100);
        const bar = barOf(popout());
        expect(bar.querySelector('.mwi-shrine-walk-next').disabled).toBe(false);
        expect(bar.querySelector('.mwi-shrine-walk-status').textContent).toContain(
            'open the Guild Shop, then exchange 250 Iron Bar'
        );
    });

    test('back on Guild → Shop after the marketplace, the walker redraws for the tile on screen', () => {
        game.inventory = [{ itemHrid: IRON, itemLocationHrid: '/item_locations/inventory', count: 250 }];
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        modal.querySelector('.mwi-shrine-popout-btn').click();
        modal.remove();
        for (const handler of game.listeners.items_updated || []) handler();
        vi.advanceTimersByTime(100);
        const next = () => barOf(popout()).querySelector('.mwi-shrine-walk-next');
        expect(barOf(popout()).textContent).toContain('open the Guild Shop, then');

        // The shop tab renders, then its credits grid (the game's tile keyed by the credit hrid)
        const root = document.createElement('div');
        root.id = 'root';
        document.body.appendChild(root);
        const shop = document.createElement('div');
        shop.className = 'GuildPanel_shopTab__18dJW';
        document.body.appendChild(shop);
        game.observers.GuildPanel_shopTab(shop);
        const grid = document.createElement('div');
        grid.className = 'GuildPanel_tileGrid__21UWA';
        grid.innerHTML =
            '<div class="GuildPanel_sectionHeader___R6-d"><div class="GuildPanel_sectionLabelRow__1T5JJ">' +
            '<div class="GuildPanel_sectionLabel__3YKEf">Guild Credits</div></div></div>' +
            '<div class="GuildPanel_guildTile__2zFmu"></div>';
        shop.appendChild(grid);
        const tile = grid.querySelector('[class*="GuildPanel_guildTile"]');
        const node = (stateNode, extra = {}) => ({
            stateNode,
            memoizedProps: {},
            child: null,
            sibling: null,
            ...extra,
        });
        const tileFiber = node(tile, { key: TRADE, memoizedProps: { onClick: () => {} } });
        const gridFiber = node(grid, { child: tileFiber });
        const shopFiber = node(shop, { child: gridFiber });
        root._reactRootContainer = { current: node(null, { child: shopFiber }) };
        game.observers.GuildPanel_sectionLabelRow(grid.querySelector('[class*="GuildPanel_sectionLabelRow"]'));

        expect(next().disabled).toBe(false);
        expect(barOf(popout()).querySelector('.mwi-shrine-walk-status').textContent).toContain(
            'open the Trade exchange, then exchange 250 Iron Bar'
        );
    });

    test('closing the pop-out, or turning the feature off, releases its panel and listeners', () => {
        const modal = openModal();
        const before = (game.listeners.items_updated || []).length;
        modal.querySelector('.mwi-shrine-popout-btn').click();
        expect((game.listeners.items_updated || []).length).toBe(before + 1);

        popout().querySelector('.mwi-shrine-popout-close').click();
        expect(popout()).toBeNull();
        expect((game.listeners.items_updated || []).length).toBe(before);

        modal.querySelector('.mwi-shrine-popout-btn').click();
        guildCreditValue.cleanup();
        expect(popout()).toBeNull();
        expect(game.listeners.items_updated || []).toEqual([]);
    });

    test('turning the planner off closes the pop-out and releases its listeners', () => {
        const modal = openModal();
        const before = (game.listeners.items_updated || []).length;
        modal.querySelector('.mwi-shrine-popout-btn').click();
        game.settings.guildShrineUpgradePlanner = false;
        for (const callback of game.settingCallbacks.guildShrineUpgradePlanner || []) callback(false);
        expect(popout()).toBeNull();
        expect((game.listeners.items_updated || []).length).toBe(before);
    });

    // The module keeps running with its switch off (the registry's customCheck), so the switch itself has to stop
    // the pop-out and the walk. Turned off the way config.setSetting does: the value, then the key's listeners
    const turnOff = (key) => {
        game.settings[key] = false;
        for (const callback of [...(game.settingCallbacks[key] || [])]) callback(false);
    };

    test('turning the credit table off closes the pop-out and stops the walk', () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        modal.querySelector('.mwi-shrine-popout-btn').click();
        expect(popout()).not.toBeNull();

        turnOff('guildCreditValue');
        expect(popout()).toBeNull();
        expect(barOf(modal).querySelector('.mwi-shrine-walk-next')).toBeNull();
    });

    test('with the credit table off, a press on a copy still drawn does nothing', async () => {
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        const next = barOf(modal).querySelector('.mwi-shrine-walk-next');
        turnOff('guildCreditValue');
        next.click();
        await vi.advanceTimersByTimeAsync(50);
        expect(shopping.calls).toEqual([]);
    });

    /** The Guild Shop tab as the game draws it: credits grid first (heading, then tiles), buffs grid second */
    function shopTab() {
        const shop = document.createElement('div');
        shop.className = 'GuildPanel_shopTab__18dJW';
        for (const label of ['Guild Credits', 'Guild Buffs']) {
            const grid = document.createElement('div');
            grid.className = 'GuildPanel_tileGrid__21UWA';
            grid.innerHTML =
                '<div class="GuildPanel_sectionHeader___R6-d"><div class="GuildPanel_sectionLabelRow__1T5JJ">' +
                `<div class="GuildPanel_sectionLabel__3YKEf">${label}</div></div></div>` +
                '<div class="GuildPanel_guildTile__2zFmu"></div>';
            shop.appendChild(grid);
        }
        document.body.appendChild(shop);
        game.observers.GuildPanel_shopTab(shop);
        return shop;
    }
    const shopButtons = () => document.querySelectorAll('.mwi-shrine-shop-btn');

    test('Guild Shop: one planner button right of the credits heading, opening the pop-out', () => {
        for (const old of document.querySelectorAll('[class*="GuildPanel_shopTab"]')) old.remove();
        const shop = shopTab();
        expect(shopButtons()).toHaveLength(1);
        const row = shop.querySelector('[class*="GuildPanel_sectionLabelRow"]');
        expect(row.lastElementChild).toBe(shopButtons()[0]);
        expect(row.firstElementChild.className).toContain('GuildPanel_sectionLabel');

        // The tab seen again (a re-render, a second observer pass): still one
        game.observers.GuildPanel_shopTab(shop);
        expect(shopButtons()).toHaveLength(1);

        shopButtons()[0].click();
        expect(popout()).not.toBeNull();
    });

    test('Guild Shop: a credits grid drawn after the tab still gets its one button', () => {
        for (const old of document.querySelectorAll('[class*="GuildPanel_shopTab"]')) old.remove();
        const shop = document.createElement('div');
        shop.className = 'GuildPanel_shopTab__18dJW';
        document.body.appendChild(shop);
        game.observers.GuildPanel_shopTab(shop);
        expect(shopButtons()).toHaveLength(0);

        const grid = document.createElement('div');
        grid.className = 'GuildPanel_tileGrid__21UWA';
        grid.innerHTML =
            '<div class="GuildPanel_sectionHeader___R6-d"><div class="GuildPanel_sectionLabelRow__1T5JJ">' +
            '<div class="GuildPanel_sectionLabel__3YKEf">Guild Credits</div></div></div>';
        shop.appendChild(grid);
        const row = grid.querySelector('[class*="GuildPanel_sectionLabelRow"]');
        game.observers.GuildPanel_sectionLabelRow(row);
        expect(shopButtons()).toHaveLength(1);
        expect(row.lastElementChild).toBe(shopButtons()[0]);
        game.observers.GuildPanel_sectionLabelRow(row);
        game.observers.GuildPanel_shopTab(shop);
        expect(shopButtons()).toHaveLength(1);
    });

    test('Guild Shop: a shop already on screen when the feature starts gets its button', () => {
        for (const old of document.querySelectorAll('[class*="GuildPanel_shopTab"]')) old.remove();
        const shop = shopTab();
        guildCreditValue.cleanup();
        expect(shopButtons()).toHaveLength(0);
        guildCreditValue.initialize();
        expect(shop.querySelectorAll('.mwi-shrine-shop-btn')).toHaveLength(1);
    });

    test('Guild Shop button: gone on disable and with either setting off, back when turned on', () => {
        for (const old of document.querySelectorAll('[class*="GuildPanel_shopTab"]')) old.remove();
        shopTab();
        turnOff('guildShrineUpgradePlanner');
        expect(shopButtons()).toHaveLength(0);
        game.settings.guildShrineUpgradePlanner = true;
        for (const callback of game.settingCallbacks.guildShrineUpgradePlanner || []) callback(true);
        expect(shopButtons()).toHaveLength(1);

        turnOff('guildCreditValue');
        expect(shopButtons()).toHaveLength(0);
        // Off: a fresh shop tab gets none
        shopTab();
        expect(shopButtons()).toHaveLength(0);
        game.settings.guildCreditValue = true;

        shopTab();
        expect(shopButtons().length).toBeGreaterThan(0);
        guildCreditValue.cleanup();
        expect(shopButtons()).toHaveLength(0);
    });

    test('a buy that leaves the plan without a purchase is not ticked as bought', () => {
        // Trade credits at one token each, and tokens enough to cover them
        game.rates = { [TRADE]: { creditItemHrid: TRADE, tokensPerExchange: 1, creditsPerExchange: 1 } };
        game.inventory = [
            { itemHrid: '/items/guild_token', itemLocationHrid: '/item_locations/inventory', count: 500 },
        ];
        const modal = openModal();
        setTarget(modal, FORCE, 3);
        modal.querySelector('.mwi-shrine-spend-mode-btn[data-mode="gold"]').click();
        const walk = () => walkOf(modal);
        expect(walk().querySelector('[data-state="next"]').textContent).toContain('buy 250 Iron Bar');
        barOf(modal).querySelector('.mwi-shrine-walk-next').click();

        // Settled with tokens instead: the buy goes, nothing was bought, and the token exchange is next
        modal.querySelector('.mwi-shrine-spend-mode-btn[data-mode="tokens"]').click();
        expect(walk().querySelectorAll('.mwi-shrine-walk-done')).toHaveLength(0);
        expect(walk().querySelector('[data-state="next"]').textContent).toContain('exchange 50 Guild Token → 50 Trade');
    });

    test('a level the walker saw confirmed redraws both copies from it while the stored map lags', () => {
        const modal = openModal();
        modal.querySelector('.mwi-shrine-popout-btn').click();
        expect(modal.textContent).toContain('Combat (lvl 2)');
        creditValueModule.shrineWalkerForTests()._confirmLevel(FORCE, 3);
        const fresh = document.querySelector('[class*="GuildPanel_exchangeModalContent"]');
        expect(fresh.textContent).toContain('Combat (lvl 3)');
        expect(popout().textContent).toContain('Combat (lvl 3)');
        // The planned levels reach the walker
        setTarget(fresh, FORCE, 5);
        expect(walkOf(fresh).textContent).toContain('upgrade Force Combat to level 4 (target 5)');
    });

    test('with the recommended-form setting on, Next step opens the buy form itself and keeps the walk in the pop-out', async () => {
        game.settings.market_consumableBuyOpenRecommended = true;
        game.navigations = [];
        const presses = [];
        const before = window.Toolasha;
        window.Toolasha = {
            Market: {
                marketplaceShortcuts: {
                    clickInstantActionButton: async (text) => presses.push(text),
                    clickListingButton: async (text) => presses.push(text),
                },
            },
        };
        try {
            const modal = openModal();
            setTarget(modal, FORCE, 3);
            barOf(modal).querySelector('.mwi-shrine-walk-next').click();
            expect(shopping.calls).toEqual([]);
            expect(game.navigations).toEqual([IRON]);
            // The marketplace takes the window away; the pop-out carries the confirm press
            expect(popout()).not.toBeNull();
            await vi.advanceTimersByTimeAsync(500);
            // Iron Bar at 30 ask / 25 bid is a wide spread: a buy order, as the Consumables walk would choose
            expect(presses).toEqual(['+ New Buy Listing']);
            expect(popout().querySelector('.mwi-shrine-walk-next').textContent).toContain('Iron Bar');
        } finally {
            window.Toolasha = before;
        }
    });

    test("a plan short only of the levels' own tokens is not called covered", () => {
        const modal = openModal();
        setTarget(modal, TEMPO, 1);
        const status = barOf(modal).querySelector('.mwi-shrine-walk-status').textContent;
        expect(status).toContain('the levels need 1,000 more guild tokens');
        expect(status).not.toContain('covered');
    });

    test('Ctrl+K offers the planner while the feature is on, and opens the pop-out', () => {
        const command = registeredCommands().find((c) => c.name === 'Shrine Upgrade Planner');
        expect(command).toBeTruthy();
        command.run();
        expect(popout().querySelector('.mwi-shrine-planner')).not.toBeNull();
        guildCreditValue.cleanup();
        expect(registeredCommands().some((c) => c.name === 'Shrine Upgrade Planner')).toBe(false);
    });
});
