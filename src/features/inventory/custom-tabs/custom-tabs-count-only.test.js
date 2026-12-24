/**
 * @vitest-environment happy-dom
 *
 * An items_updated that only moved counts must not run the layout again (56-105 ms of script per action on a large
 * inventory). Whatever it does instead has to leave the same view a full pass would draw.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildCharacterPanel, buildNewInventory, el, tile } from './custom-tabs-inventory.fixture.js';

const cfg = vi.hoisted(() => ({ settings: {} }));
const sort = vi.hoisted(() => ({ onModeChange: () => () => {}, currentMode: 'none' }));
const game = vi.hoisted(() => ({ stacks: [], handlers: {}, snapshots: {} }));
const ITEMS = vi.hoisted(() => ['coin', 'cheese', 'milk', 'sword', 'shield', 'log', 'plank']);

vi.mock('../../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
        update: async () => true,
    },
}));
vi.mock('../../../core/data-manager.js', () => {
    const itemDetailMap = Object.fromEntries(
        ITEMS.map((id, i) => [`/items/${id}`, { sortIndex: i, categoryHrid: '/c/0' }])
    );
    const data = { itemDetailMap, itemCategoryDetailMap: {} };
    return {
        default: {
            getCurrentCharacterId: () => 'char',
            getCurrentCharacterGameMode: () => 'standard',
            getInitClientData: () => data,
            getInventory: () =>
                game.stacks.map((s) => ({
                    itemHrid: `/items/${s.id}`,
                    enhancementLevel: s.level,
                    count: s.count,
                    itemLocationHrid: '/item_locations/inventory',
                })),
            get characterItems() {
                return this.getInventory();
            },
            on: (event, handler) => {
                game.handlers[event] = handler;
            },
            off: () => {},
        },
    };
});
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (key) => cfg.settings[key] ?? false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: { onClass: () => () => {}, onReady: () => () => {} },
}));
vi.mock('../inventory-sort.js', () => ({ default: sort }));
// The badge pass writes each tile's value from the count it shows, as the real one does
vi.mock('../inventory-badge-manager.js', () => ({
    default: {
        isRendering: false,
        isCalculating: false,
        renderAllBadges: async () => {
            for (const node of document.querySelectorAll('[class*="Item_itemContainer"]')) {
                const count = Number(node.querySelector('[class*="Item_count"]')?.textContent ?? 1);
                node.dataset.askValue = String(count * Number(node.dataset.price ?? 1));
            }
        },
        onRepriced: () => () => {},
    },
}));
vi.mock('../../combat/loadout-snapshot.js', () => ({
    default: { snapshots: game.snapshots, onUpdate: vi.fn(), offUpdate: vi.fn(), updateEnhancementLevel: vi.fn() },
}));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');

let frames = [];
let ui;
let inv;
let grid;

beforeEach(() => {
    frames = [];
    vi.stubGlobal('requestAnimationFrame', (callback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', (id) => {
        frames[id - 1] = null;
    });
    cfg.settings = { inventoryTabs_showUnorganized: true, invCategoryTotals: true };
    sort.currentMode = 'none';
    game.stacks = [];
});

afterEach(() => {
    ui?.cleanup();
    ui = null;
    vi.unstubAllGlobals();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Add one stack and its tile, the way the game draws it */
function add(id, { level = 0, count = 5, price = 10 } = {}) {
    const node = tile(id);
    if (level) {
        const badge = el('div', 'Item_enhancementLevel__x');
        badge.textContent = `+${level}`;
        node.appendChild(badge);
    }
    const counted = el('div', 'Item_count__x');
    counted.textContent = String(count);
    node.appendChild(counted);
    node.dataset.price = String(price);
    grid.appendChild(node);
    const stack = { id, level, count, node };
    game.stacks.push(stack);
    return stack;
}

function setCount(stack, count) {
    stack.count = count;
    stack.node.querySelector('[class*="Item_count"]').textContent = String(count);
}

function use(stack) {
    stack.node.remove();
    game.stacks.splice(game.stacks.indexOf(stack), 1);
}

const tab = (id, items, extra = {}) => ({
    id,
    name: id,
    open: true,
    items: items.map((item) => `/items/${item}`),
    children: [],
    ...extra,
});

/** The view opened on `tabs`, listening as the feature does */
async function open(tabs, stacks = [['cheese'], ['milk'], ['log']]) {
    document.body.replaceChildren();
    ({ inv } = buildNewInventory(buildCharacterPanel().inventoryPanel, 'inventory_all'));
    grid = inv.querySelector('[class*="Inventory_itemGrid"]');
    for (const old of inv.querySelectorAll('[class*="Item_itemContainer"]')) old.remove();
    const made = stacks.map(([id, options]) => add(id, options));
    ui = new CustomTabsUI();
    await ui.initialize();
    ui._config = { tabs };
    ui._isActive = true;
    await ui._applyLayout();
    await settle();
    return made;
}

/** The game's message, the frame it schedules and the badge refresh behind it */
async function itemsUpdated(changed = []) {
    game.handlers.items_updated({ endCharacterItems: changed });
    // A pass that hands off to a game re-render asks for another frame
    while (frames.some(Boolean)) {
        for (const callback of frames.splice(0)) callback?.();
        await settle();
    }
    await settle();
}

const view = () => ({
    tiles: [...inv.querySelectorAll('[class*="Item_itemContainer"]')].map((node) => [
        node.querySelector('use').getAttribute('href').split('#')[1],
        node.classList.contains('toolasha-ct-visible'),
        node.style.order,
        Boolean(node.draggable),
        node.dataset.toolashaTabId,
    ]),
    headers: [...inv.querySelectorAll('.toolasha-ct-section-header, .toolasha-ct-unorg-header')].map((header) => [
        header.style.order,
        header.textContent,
        [...header.querySelectorAll('.toolasha-ct-section-value')].map((value) => value.title),
    ]),
});

/** What is drawn, against what a pass from nothing draws */
async function expectAsFullPass() {
    const incremental = view();
    ui._removeInjectedEls();
    for (const node of inv.querySelectorAll('[class*="Item_itemContainer"]')) {
        node.classList.remove('toolasha-ct-visible');
        node.style.order = '';
        node.draggable = false;
        delete node.dataset.toolashaTabId;
    }
    await ui._applyLayout();
    await settle();
    expect(incremental).toEqual(view());
}

const fullPasses = () => vi.spyOn(ui, '_applyLayoutSync');

describe('a count change leaves the layout alone', () => {
    test('no full pass, and the changed section total follows the count', async () => {
        const [cheese] = await open([tab('a', ['cheese']), tab('b', ['milk'])]);
        const totals = () => [...inv.querySelectorAll('.toolasha-ct-section-value')].map((node) => node.textContent);
        const before = totals();
        const passes = fullPasses();
        setCount(cheese, 900);
        await itemsUpdated();
        expect(passes).not.toHaveBeenCalled();
        expect(totals()[0]).not.toBe(before[0]);
        expect(totals().slice(1)).toEqual(before.slice(1));
        await expectAsFullPass();
    });

    test('a value sort whose order holds, ties included, needs no full pass', async () => {
        sort.currentMode = 'ask';
        const [cheese] = await open(
            [tab('a', ['cheese', 'milk', 'log'])],
            [
                ['cheese', { count: 9 }],
                ['milk', { count: 5 }],
                ['log', { count: 5 }],
            ]
        );
        const passes = fullPasses();
        setCount(cheese, 12);
        await itemsUpdated();
        expect(passes).not.toHaveBeenCalled();
        await expectAsFullPass();
    });

    test('a count change that moves a value sort reorders', async () => {
        sort.currentMode = 'ask';
        const [cheese] = await open([tab('a', ['cheese', 'milk'])], [['cheese', { count: 9 }], ['milk'], ['log']]);
        const before = cheese.node.style.order;
        setCount(cheese, 1);
        await itemsUpdated();
        expect(cheese.node.style.order).not.toBe(before);
        await expectAsFullPass();
    });
});

describe('totals outside an open tab follow a count', () => {
    const totals = () => [...inv.querySelectorAll('.toolasha-ct-section-value')].map((node) => node.textContent);
    async function follows(config) {
        const [cheese] = await open(config);
        const before = totals();
        const passes = fullPasses();
        setCount(cheese, 900);
        await itemsUpdated();
        expect(passes).not.toHaveBeenCalled();
        expect(totals()).not.toEqual(before);
        await expectAsFullPass();
    }

    test("a collapsed parent's rollup of its subtab", () =>
        follows([tab('a', ['milk'], { open: false, children: [tab('sub', ['cheese'])] })]));
    test('Unorganized', () => follows([tab('a', ['milk'])]));
});

describe('anything else still runs the full pass', () => {
    const tabs = () => [tab('a', ['cheese', 'sword']), tab('b', ['milk'])];
    async function changed(mutate, stacks, config = tabs()) {
        const made = await open(config, stacks);
        const passes = fullPasses();
        mutate(made);
        await itemsUpdated();
        expect(passes).toHaveBeenCalled();
        await expectAsFullPass();
    }

    test('a new item', () => changed(() => add('sword')));
    test('the last of a stack used up', () => changed(([cheese]) => use(cheese)));
    test('one used up as another arrives, the tile count unchanged', () =>
        changed(([cheese]) => {
            use(cheese);
            add('sword');
        }));
    test('a tile React reused for another item', () =>
        changed(([cheese]) => {
            cheese.node.querySelector('use').setAttribute('href', '/static/media/sprites.abc.svg#sword');
            cheese.id = 'sword';
        }));
    test('an enhancement level that changed, the element swapped', () =>
        changed(
            ([sword]) => {
                use(sword);
                add('sword', { level: 4 });
            },
            [['sword', { level: 3 }], ['milk']]
        ));
    test('one of two copies at different levels used up', () =>
        changed(
            ([, high]) => use(high),
            [['sword', { level: 1 }], ['sword', { level: 2 }], ['milk']],
            [{ ...tab('a', []), items: ['/items/sword+2'] }, tab('b', ['sword'])]
        ));
    // The game re-renders the tiles for the tab clicked; the pass clicks "All" again
    test('another native tab selected', () => changed(() => inv.querySelectorAll('[role="tab"]')[3].click()));
    test('a setting toggled', () => changed(() => (cfg.settings.inventoryTabs_showUnorganized = false)));
    test('section totals turned off', () => changed(() => (cfg.settings.invCategoryTotals = false)));
    test('a tab closed', () => changed(() => (ui._config.tabs[0].open = false)));
    test('a re-render that rewrote a tile class', () =>
        changed(([cheese]) => cheese.node.classList.remove('toolasha-ct-visible')));
    test('a re-render that dropped what was injected', () => changed(() => ui._injectedEls[0].remove()));

    test('game re-render replacing tiles with no message, then a count change', async () => {
        const [cheese] = await open(tabs());
        const copy = cheese.node.cloneNode(true);
        copy.className = 'Item_itemContainer__x1';
        copy.removeAttribute('style');
        cheese.node.replaceWith(copy);
        cheese.node = copy;
        await settle();
        setCount(cheese, 77);
        await itemsUpdated();
        await expectAsFullPass();
    });

    test('a bound item enhanced', async () => {
        game.snapshots.one = { name: 'Main', equipment: [{ itemHrid: '/items/sword', enhancementLevel: 4 }] };
        const bound = tab('a', [], { loadoutBindings: { Main: ['/items/sword+3'] } });
        bound.items = ['/items/sword+3'];
        const [sword] = await open([bound], [['sword', { level: 3 }], ['milk']]);
        use(sword);
        add('sword', { level: 4 });
        await itemsUpdated([{ itemHrid: '/items/sword' }]);
        expect(bound.items).toEqual(['/items/sword+4']);
        await expectAsFullPass();
        delete game.snapshots.one;
    });

    // A collapsed native category: owned, with no tile to show for it
    test('a stack gained that has no tile', () => changed(() => game.stacks.push({ id: 'plank', level: 0, count: 3 })));

    test('an update that arrived while the browser tab was hidden', async () => {
        const [cheese] = await open(tabs());
        const passes = fullPasses();
        const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        setCount(cheese, 6);
        game.handlers.items_updated({});
        state.mockReturnValue('visible');
        // The one frame runs on return
        for (const callback of frames.splice(0)) callback?.();
        await settle();
        state.mockRestore();
        expect(passes).toHaveBeenCalled();
        await expectAsFullPass();
        passes.mockClear();
        setCount(cheese, 7);
        await itemsUpdated();
        expect(passes).not.toHaveBeenCalled();
    });

    test('a new item followed by a count change before the frame', async () => {
        const [cheese] = await open(tabs());
        add('sword');
        game.handlers.items_updated({});
        setCount(cheese, 6);
        await itemsUpdated();
        await expectAsFullPass();
    });
});

describe('a view in a hidden panel', () => {
    test('waits, then draws in full when the panel shows', async () => {
        const [cheese] = await open([tab('a', ['cheese', 'sword'])]);
        ui._invTabBtn = el('button');
        const panel = inv.closest('[class*="TabPanel_tabPanel"]');
        panel.classList.add('TabPanel_hidden__26UM3');
        const passes = fullPasses();
        const sword = add('sword');
        sword.node.remove();
        grid.appendChild(sword.node);
        await settle();
        passes.mockClear();
        setCount(cheese, 6);
        await itemsUpdated();
        expect(passes).not.toHaveBeenCalled();
        panel.classList.remove('TabPanel_hidden__26UM3');
        await settle();
        expect(passes).toHaveBeenCalledTimes(1);
        ui._invTabBtn = null;
        await expectAsFullPass();
    });
});
