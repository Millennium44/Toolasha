/**
 * @vitest-environment happy-dom
 *
 * A custom tab sorted by alchemy profit, through the real layout pass: it stands in the order its own "Queue
 * alchemy" walk (the real one, pressed from the header) queues it.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildCharacterPanel, buildNewInventory, el, tile } from './custom-tabs-inventory.fixture.js';

const state = vi.hoisted(() => ({
    charId: 'char',
    gameMode: 'standard',
    inventory: [],
    details: {},
    profits: {},
    calls: 0,
    priceVersion: 1,
    alchemyLevel: 50,
    settings: {},
    anySetting: new Set(),
    walk: null,
    ev: null,
    stored: {},
    priced: 1,
    priceListeners: new Set(),
    book: {},
    equipment: new Map(),
    drinks: [],
    rooms: new Map(),
    personal: {},
    characterData: {},
}));
const sort = vi.hoisted(() => ({ onModeChange: () => () => {}, currentMode: 'none' }));
const calculator = vi.hoisted(() => ({
    baseSuccessRateFor: () => 0.5,
    getUnderLevelPenalty: (itemLevel) => (itemLevel > 100 ? -2 : 0),
    calculateSuccessRateBreakdown: (base, _c, _t, penalty) => ({ total: Math.max(0, base * (1 + penalty)) }),
    calculateAllProfits: (hrid) => {
        state.calls += 1;
        return state.profits[hrid] || {};
    },
}));

vi.mock('../../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => state.stored[key] ?? fallback,
        tryGet: async (key) => ({ found: key in state.stored, value: state.stored[key] ?? null }),
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => state.charId,
        getCurrentCharacterGameMode: () => state.gameMode,
        getInitClientData: () => ({ actionDetailMap: {} }),
        getItemDetails: (hrid) => state.details[hrid] || null,
        getInventory: () => state.inventory,
        getCurrentActions: () => [],
        getSkills: () => [{ skillHrid: '/skills/alchemy', level: state.alchemyLevel }],
        getEquipment: () => state.equipment,
        getActionDrinkSlots: () => state.drinks,
        getHouseRooms: () => state.rooms,
        get personalActionTypeBuffsMap() {
            return state.personal;
        },
        get characterData() {
            return state.characterData;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key] ?? false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
        onAnySettingChange: (fn) => {
            state.anySetting.add(fn);
            return () => state.anySetting.delete(fn);
        },
        Z_FLOATING_PANEL: 1100,
    },
}));
vi.mock('../../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../../../api/marketplace.js', () => ({
    default: {
        get priceVersion() {
            return state.priceVersion;
        },
        get lastFetchTimestamp() {
            return state.priced;
        },
        getPrice: (hrid) => state.book[hrid] ?? null,
        on: (listener) => state.priceListeners.add(listener),
        off: (listener) => state.priceListeners.delete(listener),
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: sort }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { isRendering: false, isCalculating: false, renderAllBadges: async () => {}, onRepriced: () => () => {} },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: {
        snapshots: {},
        onUpdate: vi.fn(),
        offUpdate: vi.fn(),
        updateEnhancementLevel: vi.fn(),
        getSnapshotForSkill: () => null,
        getSnapshotDrinksForSkill: () => null,
    },
}));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    transmuteQueueWalk: () => state.walk,
    alchemyProfitCalculator: () => calculator,
    expectedValueCalculator: () => state.ev,
}));
// What the walk loads beyond the above
vi.mock('../../market/expected-value-calculator.js', () => ({
    default: { isInitialized: true, initialize: () => {} },
}));
vi.mock('../../market/alchemy-profit-calculator.js', () => ({ default: calculator }));
vi.mock('../../crafting-plan/crafting-plan-walk.js', () => ({ default: { active: false } }));
vi.mock('../../alchemy/alchemy-action-protection.js', () => ({ default: { protectedCategoryFor: () => null } }));
vi.mock('../../alchemy/alchemy-catalyst-mark.js', async (importOriginal) => ({
    ...(await importOriginal()),
    computeCatalystAnswer: () => null,
    requestExpectedValue: async () => {},
}));
vi.mock('../../../utils/item-navigation.js', () => ({ navigateToAlchemyItem: () => ({ opened: false }) }));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const {
    LINEBREAK_HRID,
    setTabAlchemySort,
    setTabTransmuteButton,
    findTab,
    reorderItem,
    renameTab,
    setTabColor,
    setTabSellButton,
    addTab,
    removeTab,
    moveTab,
    addItem,
    removeItem,
    sanitizeImportedConfig,
} = await import('./custom-tabs-data.js');
const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');
const { default: walk } = await import('../../alchemy/transmute-queue-walk.js');

const INV = '/item_locations/inventory';
/** A complete figure; `extra` marks it partial */
const pays = (profitPerHour, extra = {}) => ({ profitPerHour, ...extra });
const ITEMS = {
    low: { decompose: pays(10) },
    high: { coinify: pays(5), transmute: pays(900) },
    loss: { coinify: pays(-50) },
    worse: { coinify: pays(-500) },
    tie_a: { transmute: pays(100) },
    tie_b: { decompose: pays(100) },
    partial: { transmute: pays(5000, { hasMissingPrices: true }) },
    floor: { transmute: pays(2000, { unpricedOutputs: ['x'] }) },
    nofigure: { transmute: pays(null) },
    locked: { transmute: pays(99999) },
    inert: null,
};
/** Stored order, scrambled on purpose */
const STORED = [
    'inert',
    'loss',
    'low',
    'nofigure',
    'tie_b',
    'high+2',
    'partial',
    'worse',
    'locked',
    'tie_a',
    'floor',
    'high',
].map((name) => `/items/${name}`);
const BEST_FIRST = [
    'floor',
    'high',
    'tie_b',
    'tie_a',
    'low',
    'loss',
    'worse',
    'partial',
    // Not rankable: their stored order
    'inert',
    'nofigure',
    'high+2',
    'locked',
];

/** A character record holding one alchemy buff in the named map */
const buffMap = (name) => ({ [name]: { '/action_types/alchemy': [{ flatBoost: 1 }] } });

function install() {
    state.details = {};
    state.profits = {};
    for (const [name, profits] of Object.entries(ITEMS)) {
        const hrid = `/items/${name}`;
        state.details[hrid] = {
            name,
            itemLevel: name === 'locked' ? 200 : 1,
            ...(profits
                ? { alchemyDetail: { isCoinifiable: true, decomposeItems: [{}], transmuteDropTable: [{}] } }
                : {}),
        };
        if (profits) state.profits[hrid] = profits;
    }
    state.inventory = STORED.map((entry) => {
        const [itemHrid, level] = entry.split('+');
        return { itemHrid, itemLocationHrid: INV, enhancementLevel: Number(level || 0), count: 3 };
    });
}

let inv;
let ui;

/** One game tile per stored entry, in bag order; `ask` is the badge's value */
function bag(asks = {}, entries = STORED.filter((entry) => !entry.endsWith('+2'))) {
    document.body.replaceChildren();
    ({ inv } = buildNewInventory(buildCharacterPanel().inventoryPanel, 'inventory_all'));
    const grid = inv.querySelector('[class*="Inventory_itemGrid"]');
    for (const old of inv.querySelectorAll('[class*="Item_itemContainer"]')) old.remove();
    for (const entry of entries) {
        const [hrid, level] = entry.split('+');
        const node = tile(hrid.split('/').pop());
        if (level) {
            const badge = el('div', 'Item_enhancementLevel__x');
            badge.textContent = `+${level}`;
            node.appendChild(badge);
        }
        node.dataset.askValue = String(asks[entry] ?? 1);
        node.dataset.name = entry.split('/').pop();
        grid.appendChild(node);
    }
}

const tab = (id, items, extra = {}) => ({
    id,
    name: id,
    open: true,
    items,
    children: [],
    transmuteButton: true,
    alchemySort: true,
    ...extra,
});

function open(tabs) {
    ui = new CustomTabsUI();
    ui._config = { tabs };
    ui._configCharId = state.charId;
    ui._isActive = true;
    return ui;
}

/** The names a tab's tiles stand in on screen */
const shown = (tabId) =>
    [...inv.querySelectorAll('[class*="Item_itemContainer"]')]
        .filter((node) => node.dataset.toolashaTabId === tabId)
        .sort((a, b) => Number(a.style.order) - Number(b.style.order))
        .map((node) => node.dataset.name);

/** Press the tab's own "Queue alchemy" and read the order the real walk built */
function walkOrder(tabId) {
    inv.querySelector(`.toolasha-ct-section-header[data-tab-id="${tabId}"] .toolasha-ct-transmute-btn`).click();
    const names = walk.steps.map((step) => step.hrid.split('/').pop());
    walk.reset();
    return names;
}

beforeEach(() => {
    install();
    state.charId = 'char';
    state.gameMode = 'standard';
    state.calls = 0;
    state.priceVersion = 1;
    state.alchemyLevel = 50;
    state.settings = {};
    state.walk = walk;
    state.ev = null;
    state.stored = {};
    state.priced = 1;
    state.equipment = new Map();
    state.drinks = [];
    state.rooms = new Map();
    state.personal = {};
    state.characterData = {};
    state.book = {};
    sort.currentMode = 'none';
    bag();
});

afterEach(() => {
    walk.reset();
    ui?.cleanup();
    ui = null;
    // A failed test must not leave its clock or calculator stand-ins to the next
    vi.restoreAllMocks();
});

describe('a tab sorted by alchemy profit', () => {
    test('stands in the order its walk queues: best first, losses in rank, ties stored, the rest last', async () => {
        bag({}, STORED);
        await open([tab('a', [...STORED])])._applyLayout();
        expect(shown('a')).toEqual(BEST_FIRST);
        const queued = walkOrder('a');
        // Every item it queues stands in its order; the others (no action, level too low, +N) it never queues
        expect(queued).toHaveLength(9);
        expect(shown('a').filter((name) => queued.includes(name))).toEqual(queued);
        // The stored order is the player's still
        expect(ui._config.tabs[0].items).toEqual(STORED);
    });

    test('all losing is still ranked, the smallest loss first', async () => {
        await open([tab('a', ['/items/worse', '/items/loss'])])._applyLayout();
        expect(shown('a')).toEqual(['loss', 'worse']);
        expect(walkOrder('a')).toEqual(['loss', 'worse']);
    });

    test('turning it off gives the stored order back, and on again sorts', async () => {
        bag({}, STORED);
        await open([tab('a', [...STORED])])._applyLayout();
        ui._config = setTabAlchemySort(ui._config, 'a', false);
        expect(Object.hasOwn(findTab(ui._config, 'a').tab, 'alchemySort')).toBe(false);
        await ui._applyLayout();
        expect(shown('a')).toEqual(STORED.map((entry) => entry.split('/').pop()));
        ui._config = setTabAlchemySort(ui._config, 'a', true);
        await ui._applyLayout();
        expect(shown('a')).toEqual(BEST_FIRST);
    });

    test('off without the field (an older record), and while Queue alchemy is off', async () => {
        const stored = ['/items/low', '/items/high'];
        for (const extra of [{ alchemySort: undefined }, { transmuteButton: false }]) {
            bag();
            await open([tab('a', stored, extra)])._applyLayout();
            expect(shown('a')).toEqual(['low', 'high']);
            ui.cleanup();
        }
        expect(state.calls).toBe(0);
    });

    test('a section with line breaks keeps its arrangement, as under the value sort', async () => {
        await open([tab('a', ['/items/low', LINEBREAK_HRID, '/items/high'])])._applyLayout();
        expect(shown('a')).toEqual(['low', 'high']);
    });

    test('a subtab sorts only with its own option, over its own items', async () => {
        const child = tab('c', ['/items/loss', '/items/tie_a']);
        const plain = tab('p', ['/items/worse', '/items/tie_b'], { alchemySort: false });
        await open([tab('a', ['/items/low', '/items/high'], { children: [child, plain] })])._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
        expect(shown('c')).toEqual(['tie_a', 'loss']);
        expect(shown('p')).toEqual(['worse', 'tie_b']);
    });

    test('wins over the Ask sort for its tab only, and the layout settles', async () => {
        sort.currentMode = 'ask';
        bag({ '/items/loss': 9, '/items/low': 5, '/items/high': 2, '/items/worse': 1, '/items/inert': 7 });
        const sorted = tab('a', ['/items/low', '/items/high', '/items/nofigure', '/items/inert']);
        const other = tab('b', ['/items/worse', '/items/loss'], { alchemySort: false });
        await open([sorted, other])._applyLayout();
        // The unranked keep the Ask order among themselves
        expect(shown('a')).toEqual(['high', 'low', 'inert', 'nofigure']);
        expect(shown('b')).toEqual(['loss', 'worse']);
        expect(ui._layoutUnchanged(inv)).toBe(true);
    });

    test('a repeat pass asks the calculator nothing; a price move reorders at the next pass', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        const first = state.calls;
        expect(first).toBe(2);
        await ui._applyLayout();
        await ui._applyLayout({ ifUnchanged: true });
        expect(state.calls).toBe(first);

        state.profits['/items/low'] = { decompose: pays(5000) };
        state.priceVersion += 1;
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['low', 'high']);
    });

    test('holds still under the pointer and during a drag, then reorders', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.priceVersion += 1;
        const hover = vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['high', 'low']);
        hover.mockRestore();
        ui._tileDragData = { hrid: '/items/low', sourceTabId: 'a' };
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
        ui._tileDragData = null;
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['low', 'high']);
    });

    test('a character switch and a setting change work the figures out again', async () => {
        ui = open([tab('a', ['/items/low', '/items/high'])]);
        ui._alchemyPicks.listen();
        await ui._applyLayout();
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.gameMode = 'ironcow';
        for (const moved of state.anySetting) moved('ironcow_valuation');
        await ui._applyLayout();
        expect(shown('a')).toEqual(['low', 'high']);

        state.profits['/items/low'] = { decompose: pays(1) };
        state.charId = ui._configCharId = 'other';
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
    });

    test('a character switch is not held by a resting pointer', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.stored.other_inventoryTabs_config = {
            version: 1,
            tabs: [tab('a', ['/items/low', '/items/high'])],
        };
        state.charId = 'other';
        await ui._reloadForCurrentCharacter();
        await vi.waitFor(() => expect(shown('a')).toEqual(['low', 'high']));
    });

    const SIX = ['low', 'high', 'loss', 'worse', 'tie_a', 'tie_b'].map((name) => `/items/${name}`);
    const tileOf = (name) => inv.querySelector(`[data-name="${name}"]`);
    /** A drag of one tile onto another of its tab, as the browser fires it: a drop only where dragover allowed it */
    function drag(from, to) {
        const moved = { dropEffect: 'none' };
        const fire = (node, type, dataTransfer) => {
            const event = new Event(type, { cancelable: true });
            Object.assign(event, { clientX: -1, dataTransfer });
            node.dispatchEvent(event);
            return event.defaultPrevented;
        };
        let data = '';
        const transfer = { setData: (_type, value) => (data = value), getData: () => data };
        fire(tileOf(from), 'dragstart', transfer);
        const allowed = fire(tileOf(to), 'dragover', moved);
        if (allowed) fire(tileOf(to), 'drop', transfer);
        fire(tileOf(from), 'dragend', moved);
        return allowed;
    }

    test('a drag within a sorted tab is refused and says why; under Ask alone it still reorders', async () => {
        await open([tab('a', SIX)])._applyLayout();
        const ranked = shown('a');
        expect(drag('worse', 'high')).toBe(false);
        expect(document.body.textContent).toContain('sorted by alchemy profit');
        await ui._onTileReorder('a', '/items/worse', '/items/high', false);
        expect(findTab(ui._config, 'a').tab.items).toEqual(SIX);
        expect(shown('a')).toEqual(ranked);

        ui._config = setTabAlchemySort(ui._config, 'a', false);
        sort.currentMode = 'ask';
        await ui._applyLayout();
        expect(drag('worse', 'high')).toBe(true);
        expect(findTab(ui._config, 'a').tab.items).toEqual(
            ['low', 'worse', 'high', 'loss', 'tie_a', 'tie_b'].map((name) => `/items/${name}`)
        );
    });

    test('a drag that passes over its own tab and lands on another tab moves the item, with no note', async () => {
        await open([tab('a', ['/items/low', '/items/high']), tab('b', [])])._applyLayout();
        const header = inv.querySelector('.toolasha-ct-section-header[data-tab-id="b"]');
        const transfer = { values: {}, dropEffect: 'none' };
        transfer.setData = (type, value) => (transfer.values[type] = value);
        transfer.getData = (type) => transfer.values[type] ?? '';
        const fire = (node, type) => {
            const event = new Event(type, { cancelable: true });
            Object.assign(event, { clientX: -1, dataTransfer: transfer });
            node.dispatchEvent(event);
        };
        fire(tileOf('low'), 'dragstart');
        fire(tileOf('high'), 'dragover');
        fire(header, 'dragover');
        fire(header, 'drop');
        // Even a browser that reports 'none' here has had its drop taken
        transfer.dropEffect = 'none';
        fire(tileOf('low'), 'dragend');
        expect(findTab(ui._config, 'b').tab.items).toEqual(['/items/low']);
        expect(document.body.textContent).not.toContain('sorted by alchemy profit');
    });

    test('a price snapshot landing lays a sorted tab out, and nothing does once the feature is off', async () => {
        ui = new CustomTabsUI();
        await ui.initialize();
        ui._isActive = true;
        ui._config = { version: 1, selectedTabId: null, tabs: [tab('a', ['/items/low'])] };
        const passes = vi.spyOn(ui, '_applyLayout').mockImplementation(async () => {});
        const emit = (change) => [...state.priceListeners].forEach((listener) => listener(change));
        emit({ full: false });
        expect(passes).not.toHaveBeenCalled();
        emit({ full: true });
        expect(passes).toHaveBeenCalledTimes(1);
        ui.cleanup();
        passes.mockClear();
        emit({ full: true });
        expect(passes).not.toHaveBeenCalled();
        ui = null;
    });

    test('an item looted into a ranked tab during a slow re-rank is placed, not the whole tab unsorted', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clock);
        const rank = calculator.calculateAllProfits;
        const slow = vi.spyOn(calculator, 'calculateAllProfits').mockImplementation((hrid) => {
            clock += 20;
            return rank(hrid);
        });
        state.priceVersion += 1;
        ui._config.tabs[0].items.push('/items/loss');
        bag({}, ['/items/low', '/items/high', '/items/loss']);
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'low', 'loss']);
        slow.mockRestore();
    });

    test('a drag put straight back down says nothing, also after passing over another tile', async () => {
        await open([tab('a', SIX)])._applyLayout();
        expect(drag('worse', 'worse')).toBe(false);
        const transfer = { setData: () => {}, getData: () => '' };
        const fire = (node, type) => {
            const event = new Event(type, { cancelable: true });
            Object.assign(event, { clientX: -1, dataTransfer: transfer });
            node.dispatchEvent(event);
        };
        fire(tileOf('worse'), 'dragstart');
        fire(tileOf('high'), 'dragover');
        fire(tileOf('worse'), 'dragover');
        fire(tileOf('worse'), 'dragend');
        expect(document.body.textContent).not.toContain('sorted by alchemy profit');
    });

    test('a price move under a resting mouse keeps the ranking while many figureless items are tried again', async () => {
        const many = ['low', 'high', 'loss', 'worse', 'tie_a', 'tie_b', 'floor'].map((name) => `/items/${name}`);
        const all = state.profits;
        state.profits = { '/items/low': all['/items/low'], '/items/high': all['/items/high'] };
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clock);
        await open([tab('a', many)])._applyLayout();
        const ranked = shown('a');
        expect(ranked.slice(0, 2)).toEqual(['high', 'low']);
        const rank = calculator.calculateAllProfits;
        const slow = vi.spyOn(calculator, 'calculateAllProfits').mockImplementation((hrid) => {
            clock += 20;
            return rank(hrid);
        });
        vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.priceVersion += 1;
        await ui._applyLayout();
        expect(shown('a')).toEqual(ranked);
        slow.mockRestore();
    });

    test('a ranking that waited out a resting mouse is laid out when the mouse leaves, once', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        const hover = vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.priceVersion += 1;
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
        hover.mockRestore();
        const passes = vi.spyOn(ui, '_applyLayout');
        inv.dispatchEvent(new Event('mouseleave'));
        inv.dispatchEvent(new Event('mouseleave'));
        await vi.waitFor(() => expect(shown('a')).toEqual(['low', 'high']));
        expect(passes).toHaveBeenCalledTimes(1);
    });

    test('a sorted tab with line breaks still takes a drag within it', async () => {
        await open([tab('a', ['/items/low', LINEBREAK_HRID, '/items/high'])])._applyLayout();
        expect(drag('high', 'low')).toBe(true);
        expect(findTab(ui._config, 'a').tab.items).toEqual(['/items/high', '/items/low', LINEBREAK_HRID]);
    });

    test('a finger tap, whose hover sticks, holds nothing', async () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.priceVersion += 1;
        await ui._applyLayout();
        vi.unstubAllGlobals();
        expect(shown('a')).toEqual(['low', 'high']);
    });

    const worn = (itemHrid) => new Map([['/item_locations/tool', { itemHrid, enhancementLevel: 0 }]]);
    test.each([
        ['gear', () => (state.equipment = worn('/items/tool'))],
        [
            'drinks',
            () => {
                state.drinks = [{ itemHrid: '/items/tea' }];
                state.inventory.push({ itemHrid: '/items/tea', itemLocationHrid: INV, count: 1 });
            },
        ],
        ['a house room', () => (state.rooms = new Map([['r', { houseRoomHrid: 'r', level: 1 }]]))],
        ['a community buff', () => (state.characterData = { communityBuffs: [{ hrid: 'c', level: 1 }] })],
        ['a personal buff', () => (state.personal = { '/action_types/alchemy': [{ flatBoost: 1 }] })],
        ['an achievement buff', () => (state.characterData = buffMap('achievementActionTypeBuffsMap'))],
        ['a guild buff', () => (state.characterData = buffMap('guildActionTypeBuffsMap'))],
        ['a MooPass buff', () => (state.characterData = buffMap('mooPassActionTypeBuffsMap'))],
    ])('%s moving ranks the items again', async (_name, move) => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        state.profits['/items/low'] = { decompose: pays(5000) };
        move();
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['low', 'high']);
    });

    test('a slow ranking runs off the layout pass and lays out once at the end', async () => {
        let clock = 0;
        vi.spyOn(performance, 'now').mockImplementation(() => clock);
        const rank = calculator.calculateAllProfits;
        const slow = vi.spyOn(calculator, 'calculateAllProfits').mockImplementation((hrid) => {
            clock += 5;
            return rank(hrid);
        });
        const many = ['low', 'loss', 'high', 'worse', 'tie_a', 'tie_b'].map((name) => `/items/${name}`);
        await open([tab('a', many)])._applyLayout();
        // Two items fill the slice: the tab keeps its own order until the third is in
        expect(state.calls).toBe(2);
        expect(shown('a')).toEqual(many.map((hrid) => hrid.slice(7)));
        const passes = vi.spyOn(ui, '_applyLayout');
        await vi.waitFor(() => expect(shown('a').slice(0, 2)).toEqual(['high', 'tie_a']));
        expect(passes).toHaveBeenCalledTimes(1);

        // A price moves: the old ranking stays up until the new one is whole
        state.profits['/items/loss'] = { decompose: pays(5000) };
        state.priceVersion += 1;
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a').slice(0, 2)).toEqual(['high', 'tie_a']);
        await vi.waitFor(() => expect(shown('a')[0]).toBe('loss'));
        slow.mockRestore();
    });

    test('figures that arrive under a resting mouse are not held back', async () => {
        state.priced = 0;
        // What the calculator answers with no prices: figures, but partial ones
        const unpriced = { hasMissingPrices: true };
        state.profits = {
            '/items/high': { transmute: pays(1, unpriced) },
            '/items/low': { decompose: pays(2, unpriced) },
        };
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        expect(shown('a')).toEqual(['low', 'high']);
        vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.profits = { '/items/high': ITEMS.high, '/items/low': ITEMS.low };
        state.priced = 1;
        state.priceVersion += 1;
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['high', 'low']);
    });

    test('an item with no figure yet is tried again while the others are held', async () => {
        delete state.profits['/items/high'];
        await open([tab('a', ['/items/high', '/items/low'])])._applyLayout();
        expect(shown('a')).toEqual(['low', 'high']);
        vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        state.profits['/items/high'] = ITEMS.high;
        state.priceVersion += 1;
        await ui._applyLayout({ ifUnchanged: true });
        expect(shown('a')).toEqual(['high', 'low']);
    });

    test('the running feature hears settings, and turning it off drops the listener and the picks', async () => {
        ui = new CustomTabsUI();
        const forgot = vi.spyOn(ui._alchemyPicks, 'reset');
        // Modules imported above listen for good; these are the running feature's own
        const before = state.anySetting.size;
        await ui.initialize();
        expect(state.anySetting.size).toBe(before + 1);
        ui.cleanup();
        expect(state.anySetting.size).toBe(before);
        expect(forgot).toHaveBeenCalled();
        ui = null;
    });

    test('its tiles are not handed to the other walks as value-sorted', async () => {
        sort.currentMode = 'ask';
        const sorted = tab('a', ['/items/low', '/items/high']);
        await open([sorted])._applyLayout();
        expect(ui._asShown(sorted, sorted.items)).toEqual({
            entries: ['/items/high', '/items/low'],
            sorted: false,
        });
    });

    test('starts the expected values itself and redraws when they arrive', async () => {
        let arrive;
        state.ev = {
            isInitialized: false,
            completions: 0,
            initialize: vi.fn(() => new Promise((resolve) => (arrive = resolve))),
        };
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
        state.profits['/items/low'] = { decompose: pays(5000) };
        state.ev.completions = 1;
        state.ev.isInitialized = true;
        arrive();
        await vi.waitFor(() => expect(shown('a')).toEqual(['low', 'high']));
        expect(state.ev.initialize).toHaveBeenCalledTimes(1);
    });

    test('the editor offers it under Queue alchemy, only while that is on', () => {
        open([tab('a', ['/items/low'], { transmuteButton: false, alchemySort: false })]);
        ui._openEditor('a');
        const row = () => document.querySelector('.toolasha-ct-alchsort-opt');
        const check = (selector) => {
            const box = document.querySelector(selector);
            box.checked = true;
            box.dispatchEvent(new Event('change'));
        };
        expect(row().style.display).toBe('none');
        check('.toolasha-ct-transmute-cb');
        expect(row().style.display).toBe('');
        check('.toolasha-ct-alchsort-cb');
        expect(findTab(ui._config, 'a').tab.alchemySort).toBe(true);
    });
});

describe('the saved field', () => {
    const merge = mergeForKey('settings', 'char_inventoryTabs_config');
    const record = (extra) => ({ version: 1, tabs: [{ id: 'a', name: 'A', items: [], children: [], ...extra }] });

    test('a newer toggle beats another device in both directions, keeping the other fields', () => {
        const base = record({ transmuteButton: true, updatedAt: 10 });
        const on = setTabAlchemySort(base, 'a', true);
        const child = record({ transmuteButton: true, sellButton: true, updatedAt: on.tabs[0].updatedAt + 1000 });
        child.tabs[0].ownUpdatedAt = 10;
        child.tabs[0].ownStampBase = child.tabs[0].updatedAt;
        for (const merged of [merge.mergeForPull(on, child), merge.mergeForPull(child, on)]) {
            expect(merged.tabs[0].alchemySort).toBe(true);
            expect(merged.tabs[0].transmuteButton).toBe(true);
        }
    });

    test.each([
        ['alchemy sort', setTabAlchemySort],
        ['Queue alchemy', setTabTransmuteButton],
    ])('an %s switch on one device keeps a reorder synced from another', (_name, flip) => {
        const items = ['/items/low', '/items/high', '/items/loss'];
        const base = record({ items: [...items], transmuteButton: true, updatedAt: 10, itemsUpdatedAt: 10 });
        const reordered = reorderItem(base, 'a', 2, 0);
        const switched = flip(base, 'a', flip === setTabAlchemySort);
        // The switch is the later edit
        switched.tabs[0].updatedAt = reordered.tabs[0].updatedAt + 1000;
        switched.tabs[0].ownUpdatedAt = switched.tabs[0].ownStampBase = switched.tabs[0].updatedAt;
        switched.tabs[0].itemOrderBase = switched.tabs[0].updatedAt;
        for (const merged of [merge.mergeForPull(reordered, switched), merge.mergeForPull(switched, reordered)]) {
            expect(merged.tabs[0].items).toEqual(['/items/loss', '/items/low', '/items/high']);
            expect(merged.tabs[0].alchemySort).toBe(switched.tabs[0].alchemySort);
            expect(merged.tabs[0].transmuteButton).toBe(switched.tabs[0].transmuteButton);
            // And a third copy of the old order folded in later does not undo it
            expect(merge.mergeForPull(merged, base).tabs[0].items).toEqual(merged.tabs[0].items);
        }
    });

    test('the switching device taking the merged copy back gets the later list order', () => {
        const base = record({ items: ['/items/x', '/items/y'], transmuteButton: true, updatedAt: 10 });
        const reordered = reorderItem(base, 'a', 1, 0);
        const switched = setTabAlchemySort(base, 'a', true);
        const own = switched.tabs[0];
        own.updatedAt = own.ownUpdatedAt = own.ownStampBase = own.itemOrderBase = reordered.tabs[0].updatedAt + 1000;
        const merged = merge.mergeForPull(reordered, switched);
        for (const again of [merge.mergeForPull(switched, merged), merge.mergeForPull(merged, switched)]) {
            expect(again.tabs[0].items).toEqual(['/items/y', '/items/x']);
            expect(again.tabs[0].alchemySort).toBe(true);
        }
    });

    test.each([
        ['removes and reorders first', 1000, 2000],
        ['removes and reorders last', 2000, 1000],
    ])('a switch never brings back or loses an item: one side %s, the other adds', (_name, removeAt, addAt) => {
        vi.useFakeTimers();
        const items = ['x', 'y', 'z', LINEBREAK_HRID, 'w'];
        const base = record({ items: [...items], transmuteButton: true, updatedAt: 10 });
        vi.setSystemTime(removeAt * 1000);
        const removed = reorderItem(removeItem(base, 'a', 'y'), 'a', 3, 0);
        vi.setSystemTime(addAt * 1000);
        let added = addItem(base, 'a', 'v');
        vi.setSystemTime(3000 * 1000);
        added = setTabAlchemySort(added, 'a', true);
        for (const merged of [merge.mergeForPull(removed, added), merge.mergeForPull(added, removed)]) {
            // Which items survive is the merge's existing rule; the order is the later list edit's
            const order =
                removeAt > addAt
                    ? ['w', 'x', 'z', LINEBREAK_HRID, 'y', 'v']
                    : ['x', 'y', 'z', LINEBREAK_HRID, 'w', 'v'];
            expect(merged.tabs[0].items).toEqual(order);
            expect(merged.tabs[0].alchemySort).toBe(true);
        }
        vi.useRealTimers();
    });

    test('devices that only rename, color, switch or work in subtabs never undo another reorder', () => {
        vi.useFakeTimers();
        let seed = 7;
        const rand = (n) => (seed = (seed * 48271) % 2147483647) % n;
        const items = ['v', 'w', 'x', 'y', 'z'].map((name) => `/items/${name}`);
        const sub = (id) => ({ id, name: id, items: [], children: [], updatedAt: 10 });
        const base = record({ items, transmuteButton: true, updatedAt: 10, children: [sub('s'), sub('t')] });
        const others = [
            (c, n) => renameTab(c, 'a', `n${n}`),
            (c, n) => setTabColor(c, 'a', `#${n}`),
            (c) => setTabAlchemySort(c, 'a', true),
            (c) => setTabTransmuteButton(c, 'a', false),
            (c) => setTabSellButton(c, 'a', true),
            (c, n) => addTab(c, 'a', `k${n}`).config,
            (c) => removeTab(c, 's'),
            (c) => moveTab(c, 't', 0),
            (c, n) => renameTab(c, 't', `n${n}`),
            (c, n) => addItem(c, 't', `/items/sub${n}`),
        ];
        let lost = 0;
        for (let run = 0; run < 150; run++) {
            const devices = [base, base, base];
            let wanted = items;
            let clock = 1000;
            for (let step = 0; step < 8; step++) {
                vi.setSystemTime((clock += 1000));
                const who = rand(3);
                if (who === 0) {
                    devices[0] = reorderItem(devices[0], 'a', rand(5), rand(5));
                    wanted = findTab(devices[0], 'a').tab.items;
                } else devices[who] = others[rand(others.length)](devices[who], step);
                if (rand(3) === 0) {
                    const to = rand(3);
                    devices[to] = merge.mergeForPull(devices[to], devices[(to + 1 + rand(2)) % 3]);
                }
            }
            for (let round = 0; round < 2; round++) {
                for (let to = 0; to < 3; to++) {
                    for (let from = 0; from < 3; from++) devices[to] = merge.mergeForPull(devices[to], devices[from]);
                }
            }
            for (const device of devices) {
                if (findTab(device, 'a').tab.items.join() !== wanted.join()) lost += 1;
            }
        }
        expect(lost).toBe(0);
        vi.useRealTimers();
    });

    test('a later stamp by a build without the order date counts as before', () => {
        const items = ['/items/low', '/items/high'];
        const switched = record({ items, updatedAt: 50, itemOrderAt: 10, itemOrderBase: 40 });
        const other = record({ items: [...items].reverse(), updatedAt: 20 });
        expect(merge.mergeForPull(other, switched).tabs[0].items).toEqual(items);
        expect(sanitizeImportedConfig(switched).tabs[0].itemOrderAt).toBeUndefined();
    });

    test('import keeps it, and the queue button toggle leaves it', () => {
        const config = record({ transmuteButton: true, alchemySort: true });
        expect(sanitizeImportedConfig(config).tabs[0].alchemySort).toBe(true);
        expect(setTabTransmuteButton(config, 'a', false).tabs[0].alchemySort).toBe(true);
    });
});

describe('real buyers', () => {
    /** A figure for an item whose one output lists at 1,000 and has this buy offer */
    const sells = (name, perHour, bid) => {
        state.book[`/items/${name}_out`] = { ask: 1000, bid };
        state.profits[`/items/${name}`] = {
            transmute: pays(perHour, {
                actionType: 'transmute',
                itemHrid: `/items/${name}`,
                actionsPerHour: 100,
                requirementCosts: [{ itemHrid: `/items/${name}`, count: 1 }],
                dropRevenues: [{ itemHrid: `/items/${name}_out`, dropsPerHour: 100 }],
            }),
        };
    };
    const TAB = ['high', 'tie_a', 'low', 'tie_b'].map((name) => `/items/${name}`);

    test('a richer item nobody buys from stands under the rest, as the walk queues it, until an offer comes', async () => {
        sells('high', 90000, null);
        sells('tie_b', 50, 300);
        sells('low', 5, 900);
        bag({}, TAB);
        await open([tab('a', [...TAB])])._applyLayout();
        // The two nobody pays near the asking price for follow, the richer first
        expect(shown('a')).toEqual(['tie_a', 'low', 'high', 'tie_b']);
        expect(walkOrder('a')).toEqual(shown('a'));
        state.book['/items/high_out'].bid = 900;
        state.priceVersion += 1;
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'tie_a', 'low', 'tie_b']);
    });
});
