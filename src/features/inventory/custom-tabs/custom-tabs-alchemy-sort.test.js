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
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: sort }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: { isRendering: false, isCalculating: false, renderAllBadges: async () => {}, onRepriced: () => () => {} },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: { snapshots: {}, onUpdate: vi.fn(), offUpdate: vi.fn(), updateEnhancementLevel: vi.fn() },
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
const { LINEBREAK_HRID, setTabAlchemySort, setTabTransmuteButton, findTab, sanitizeImportedConfig } =
    await import('./custom-tabs-data.js');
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
    sort.currentMode = 'none';
    bag();
});

afterEach(() => {
    walk.reset();
    ui?.cleanup();
    ui = null;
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

    test('a drop inside a sorted tab moves the stored order, as under Ask, and the view stays ranked', async () => {
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
        const tileOf = (name) => inv.querySelector(`[data-name="${name}"]`);
        const data = JSON.stringify({ hrid: '/items/high', sourceTabId: 'a' });
        const drop = new Event('drop', { cancelable: true });
        Object.assign(drop, { clientX: -1, dataTransfer: { getData: () => data } });
        tileOf('low').dispatchEvent(drop);
        expect(findTab(ui._config, 'a').tab.items).toEqual(['/items/high', '/items/low']);
        await ui._applyLayout();
        expect(shown('a')).toEqual(['high', 'low']);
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
        state.ev = {
            isInitialized: false,
            completions: 0,
            initialize: vi.fn(async () => {
                state.profits['/items/low'] = { decompose: pays(5000) };
                state.ev.completions = 1;
                state.ev.isInitialized = true;
            }),
        };
        await open([tab('a', ['/items/low', '/items/high'])])._applyLayout();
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

    test('import keeps it, and the queue button toggle leaves it', () => {
        const config = record({ transmuteButton: true, alchemySort: true });
        expect(sanitizeImportedConfig(config).tabs[0].alchemySort).toBe(true);
        expect(setTabTransmuteButton(config, 'a', false).tabs[0].alchemySort).toBe(true);
    });
});
