/**
 * @vitest-environment happy-dom
 *
 * A layout pass writes only the tiles that differ. Every loot drop runs one, and rewriting each tile restyled the
 * whole inventory (measured 2026-12-22: 120-190 ms a drop). The result must be what a pass from scratch gives.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { buildCharacterPanel, buildNewInventory, el, stackTile, tile } from './custom-tabs-inventory.fixture.js';

const cfg = vi.hoisted(() => ({ settings: {} }));
const sort = vi.hoisted(() => ({ onModeChange: () => () => {}, currentMode: 'none' }));
const ITEMS = vi.hoisted(() => ['coin', 'cheese', 'milk', 'sword', 'shield', 'log', 'plank']);

vi.mock('../../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({
            itemDetailMap: Object.fromEntries(
                ITEMS.map((id, i) => [`/items/${id}`, { sortIndex: 50 - i, categoryHrid: `/c/${i % 3}` }])
            ),
            itemCategoryDetailMap: { '/c/0': { sortIndex: 3 }, '/c/1': { sortIndex: 1 }, '/c/2': { sortIndex: 2 } },
        }),
        getInventory: () => cfg.inv || [],
        on: () => {},
        off: () => {},
    },
}));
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
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { LINEBREAK_HRID } = await import('./custom-tabs-data.js');
const { liveRules, setRules } = await import('./custom-tabs-rules.js');

const uis = [];
afterEach(() => {
    for (const ui of uis.splice(0)) ui.cleanup();
});

/** Small repeatable generator, so a failing round can be rerun */
function random(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

/** The game's inventory holding `stacks`, each `{id, level, value}`; one tile per stack */
function inventory(stacks) {
    document.body.replaceChildren();
    const { inv } = buildNewInventory(buildCharacterPanel().inventoryPanel, 'inventory_all');
    const grid = inv.querySelector('[class*="Inventory_itemGrid"]');
    for (const old of inv.querySelectorAll('[class*="Item_itemContainer"]')) old.remove();
    const tiles = stacks.map(({ id, level, value }) => {
        const node = tile(id);
        if (level) {
            const badge = el('div', 'Item_enhancementLevel__x');
            badge.textContent = `+${level}`;
            node.appendChild(badge);
        }
        node.dataset.askValue = String(value);
        grid.appendChild(node);
        return node;
    });
    return { inv, tiles };
}

function open(config) {
    const ui = new CustomTabsUI();
    uis.push(ui);
    ui._config = config;
    ui._configCharId = 'char';
    ui._isActive = true;
    return ui;
}

const drawn = (inv, tiles) => ({
    tiles: tiles.map((t) => [
        t.classList.contains('toolasha-ct-visible'),
        t.style.order,
        Boolean(t.draggable),
        t.dataset.toolashaTabId,
    ]),
    headers: [...inv.querySelectorAll('.toolasha-ct-section-header, .toolasha-ct-unorg-header')].map((h) => [
        h.style.order,
        h.textContent,
        [...h.querySelectorAll('.toolasha-ct-section-value')].map((v) => v.title),
    ]),
});

/** Every attribute write on a tile while `run` is awaited */
async function writes(tiles, run) {
    const seen = [];
    const observer = new MutationObserver((records) => seen.push(...records));
    for (const t of tiles) observer.observe(t, { attributes: true });
    await run();
    seen.push(...observer.takeRecords());
    observer.disconnect();
    return seen;
}

describe('a layout pass writes only what changed', () => {
    test('a pass with nothing new writes no tile, and one moved item touches only the tiles it moves', async () => {
        cfg.settings = { inventoryTabs_showUnorganized: true, invCategoryTotals: true };
        const { tiles } = inventory(ITEMS.map((id) => ({ id, level: 0, value: 100 })));
        const tab = { id: 'a', name: 'A', open: true, items: ['/items/cheese', '/items/milk'], children: [] };
        const ui = open({ tabs: [tab] });
        await ui._applyLayout();
        expect(await writes(tiles, () => ui._applyLayout())).toEqual([]);

        tab.items = ['/items/milk', '/items/cheese'];
        const touched = new Set((await writes(tiles, () => ui._applyLayout())).map((record) => record.target));
        expect([...touched].sort()).toEqual([tiles[1], tiles[2]].sort());
    });

    test('a tile no tab shows any more is cleared, and drop markers always go', async () => {
        cfg.settings = {};
        const { tiles } = inventory([
            { id: 'cheese', level: 0, value: 1 },
            { id: 'milk', level: 0, value: 1 },
        ]);
        const tab = { id: 'a', name: 'A', open: true, items: ['/items/cheese', '/items/milk'], children: [] };
        const ui = open({ tabs: [tab] });
        await ui._applyLayout();
        for (const t of tiles) t.classList.add('toolasha-ct-drop-before');
        tab.items = ['/items/milk'];
        await ui._applyLayout();
        expect(tiles.some((t) => t.classList.contains('toolasha-ct-drop-before'))).toBe(false);
        expect(tiles.map((t) => t.classList.contains('toolasha-ct-visible'))).toEqual([false, true]);
        expect([tiles[0].style.order, Boolean(tiles[0].draggable), tiles[0].dataset.toolashaTabId]).toEqual([
            '',
            false,
            undefined,
        ]);
    });

    test('after values, sorts and settings move, the view equals one drawn from scratch', async () => {
        const next = random(20261222);
        const pick = (list) => list[Math.floor(next() * list.length)];
        const hrid = () => `/items/${pick(ITEMS)}${next() < 0.3 ? `+${1 + Math.floor(next() * 3)}` : ''}`;
        const makeTab = (depth) => ({
            id: `t${Math.floor(next() * 1e9)}`,
            name: 'T',
            open: next() < 0.7,
            items: Array.from({ length: Math.floor(next() * 5) }, () => (next() < 0.15 ? LINEBREAK_HRID : hrid())),
            children: depth < 2 && next() < 0.4 ? [makeTab(depth + 1)] : [],
        });
        for (let round = 0; round < 60; round += 1) {
            cfg.settings = {
                inventoryTabs_showUnorganized: next() < 0.7,
                inventoryTabs_topTabPriority: next() < 0.5,
                invCategoryTotals: next() < 0.8,
            };
            sort.currentMode = pick(['none', 'ask']);
            const stacks = ITEMS.flatMap((id) =>
                [0, 1, 2]
                    .filter(() => next() < 0.6)
                    .map((level) => ({ id, level, value: 1 + Math.floor(next() * 9e5) }))
            );
            const { inv, tiles } = inventory(stacks);
            const config = { tabs: Array.from({ length: 1 + Math.floor(next() * 3) }, () => makeTab(0)) };
            const ui = open(config);
            await ui._applyLayout();
            // A drop: some stacks change value, and the badge render that follows writes it
            for (const t of tiles) {
                if (next() < 0.3) t.dataset.askValue = String(Math.floor(next() * 9e5));
                if (next() < 0.1) t.dataset.expectPrice = 'Rare Thing';
            }
            await ui._applyLayout();
            await ui._applyLayout();
            const incremental = drawn(inv, tiles);

            ui._removeInjectedEls();
            for (const t of tiles) {
                t.classList.remove('toolasha-ct-visible');
                t.style.order = '';
                t.draggable = false;
                delete t.dataset.toolashaTabId;
            }
            await ui._applyLayout();
            expect(incremental, `round ${round}`).toEqual(drawn(inv, tiles));
        }
    });
});

describe('a tab that fills by mark', () => {
    afterEach(() => setRules('char', null));

    test('is drawn from the marks, holds still under a finger, and moves once the finger is gone', async () => {
        cfg.settings = { inventoryTabs_showUnorganized: true };
        const { tiles } = inventory(['cheese', 'milk'].map((id) => ({ id, level: 0, value: 1 })));
        const marks = (...items) => setRules('char', [{ id: 'craft', label: 'Craft', glyph: 'c', items }]);
        const tab = { id: 'r', name: 'R', open: true, rule: 'craft', items: ['/items/milk'], children: [] };
        const ui = open({ tabs: [tab] });
        const held = () => tiles.map((t) => t.dataset.toolashaTabId === 'r');

        marks('/items/cheese');
        await ui._applyLayout();
        // The stored milk is not in the tab; the marked cheese is, and not in Unorganized
        expect(held()).toEqual([true, false]);

        ui._touching = true;
        marks('/items/milk');
        await ui._applyLayout({ ifUnchanged: true });
        expect(held()).toEqual([true, false]);
        expect(ui._walkEntries(tab)).toEqual([]);

        ui._touching = false;
        await ui._applyLayout({ ifUnchanged: true });
        expect(held()).toEqual([false, true]);
        expect(ui._walkEntries(tab)).toEqual(['/items/milk']);
    });
});

describe('the header of a tab that fills by mark', () => {
    afterEach(() => {
        setRules('char', null);
        delete window.Toolasha;
        vi.restoreAllMocks();
    });
    const marks = (...items) => setRules('char', [{ id: 'craft', label: 'Craft', glyph: 'c', items }]);
    const stacks = [{ itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 1 }];
    const tab = { id: 'r', name: 'R', open: true, rule: 'craft', sellButton: true, items: [], children: [] };

    test('keeps its Bulk sell button after marks left and came back under the pointer, counting the bag', async () => {
        cfg.settings = {};
        cfg.inv = stacks;
        window.Toolasha = {
            Market: {
                bulkSellAssistant: {
                    isReady: () => true,
                    hasSellableItem: () => Boolean(liveRules()?.get('craft')?.items.length),
                },
            },
        };
        const { inv, tiles } = inventory([{ id: 'cheese', level: 0, value: 1 }]);
        const ui = open({ tabs: [tab] });
        const button = () => inv.querySelector('.toolasha-ct-sell-btn');
        marks('/items/cheese', '/items/milk');
        await ui._applyLayout();
        expect(inv.querySelector('.toolasha-ct-section-count').textContent).toBe('(1)');

        const hover = vi.spyOn(inv, 'matches').mockImplementation((selector) => selector === ':hover');
        setRules('char', null);
        ui._removeInjectedEls();
        await ui._applyLayout();
        expect(button()).toBeNull();
        marks('/items/cheese', '/items/milk');
        // The leave ends the hold even while `:hover` still reads true
        inv.dispatchEvent(new Event('mouseleave'));
        await vi.waitFor(() => expect(button()).not.toBeNull());
        expect(tiles[0].dataset.toolashaTabId).toBe('r');
        hover.mockRestore();
        cfg.inv = undefined;
    });
});

describe('a divided stack', () => {
    const RING = '/items/sword';
    const copies = (count) => [
        { itemHrid: RING, count, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' },
    ];
    const tab = (id, extra) => ({ id, name: id, open: true, items: [], children: [], ...extra });
    const config = {
        tabs: [tab('Flips', { rule: 'flips' }), tab('Loadouts', { items: [RING] })],
    };
    const mark = (n) =>
        setRules('char', [{ id: 'flips', label: 'to resell', glyph: '', items: [RING], counts: { [RING]: n } }]);

    afterEach(() => {
        setRules('char', null);
        cfg.inv = [];
        vi.useRealTimers();
    });

    async function draw() {
        cfg.settings = { invCategoryTotals: true, inventoryTabs_topTabPriority: true };
        cfg.inv = copies(6);
        const { inv, tiles } = inventory([]);
        const real = stackTile('sword', 6);
        real.dataset.askValue = '600';
        inv.querySelector('[class*="Inventory_itemGrid"]').appendChild(real);
        tiles.push(real);
        mark(5);
        const ui = open(structuredClone(config));
        await ui._applyLayout();
        return { inv, real, ui };
    }
    const part = (inv) => inv.querySelector('.toolasha-ct-share');
    const count = (node) => node.querySelector('[class*="Item_count"]');
    const totals = (inv) => [...inv.querySelectorAll('.toolasha-ct-section-value')].map((v) => v.textContent);

    test('each tab shows and totals its part, and no reader counts the pile twice', async () => {
        const { inv, real, ui } = await draw();
        expect(count(part(inv)).textContent).toBe('5');
        expect(part(inv).dataset.tabId).toBe('Flips');
        expect(part(inv).title).toBe('5 of 6: to resell; the rest is in Loadouts');
        expect(real.dataset.toolashaTabId).toBe('Loadouts');
        expect(count(real).textContent).toBe('6');
        expect(count(real).dataset.toolashaCtCount).toBe('1');
        expect(inv.querySelectorAll('[class*="Item_itemContainer"]')).toHaveLength(1);
        expect(totals(inv)).toEqual(['500', '100']);
        ui._clearLayout();
        expect(part(inv)).toBeNull();
        expect(count(real).dataset.toolashaCtCount).toBeUndefined();
    });

    test('a drawn part is styled by the rules the game gives its own tiles', async () => {
        const game = document.head.appendChild(document.createElement('style'));
        game.textContent = '.Item_itemContainer__x1 .Item_item__x2 { width: 60px; } .Other__x { width: 9px; }';
        const sheets = () => [...document.querySelectorAll('style')].map((each) => each.textContent);
        const { ui } = await draw();
        const own = sheets().filter((css) => /\.toolasha-ct-share \.Item_item__x2/.test(css));
        expect(own).toHaveLength(1);
        expect(own[0]).toContain('width: 60px');
        expect(own[0]).not.toContain('Other__x');
        ui.cleanup();
        game.remove();
        expect(sheets().some((css) => css.includes('.Item_item__x2'))).toBe(false);
    });

    test('a press on the drawn part presses the game tile once, on the next task', async () => {
        vi.useFakeTimers();
        const { inv, real } = await draw();
        const pressed = vi.fn();
        real.querySelector('[class*="Item_item__"]').addEventListener('click', pressed);
        part(inv).click();
        expect(pressed).not.toHaveBeenCalled();
        vi.runAllTimers();
        expect(pressed).toHaveBeenCalledTimes(1);

        // The game's menu stands by the part pressed until a press outside it
        const inner = real.querySelector('[class*="Item_item__"]');
        part(inv).getBoundingClientRect = () => 'drawn';
        expect(inner.getBoundingClientRect()).toBe('drawn');
        document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        expect(inner.getBoundingClientRect()).not.toBe('drawn');
    });

    test('the parts follow the count, the bag and the marks, and go with them', async () => {
        const { inv, real, ui } = await draw();
        // React writes the count again on its own node: the cover stays and the next pass moves it
        count(real).textContent = '8';
        cfg.inv = copies(8);
        await ui._applyLayout({ ifUnchanged: true });
        expect(count(real).textContent).toBe('8');
        expect(count(real).dataset.toolashaCtCount).toBe('3');
        mark(2);
        await ui._applyLayout({ ifUnchanged: true });
        expect(count(part(inv)).textContent).toBe('2');
        expect(inv.querySelectorAll('.toolasha-ct-share')).toHaveLength(1);
        setRules('char', null);
        await ui._applyLayout({ ifUnchanged: true });
        expect(part(inv)).toBeNull();
        expect(count(real).dataset.toolashaCtCount).toBeUndefined();
    });

    test('a part of a partly priced stack marks its total as the whole one does, until it is priced', async () => {
        const { inv, real, ui } = await draw();
        real.dataset.partialValue = 'Sword';
        ui._refreshStaleHeaderTotals(inv);
        const marked = totals(inv);
        expect(marked[0]).not.toBe('500');
        expect(marked[0].replace('500', '')).toBe(marked[1].replace('100', ''));
        delete real.dataset.partialValue;
        ui._refreshStaleHeaderTotals(inv);
        expect(totals(inv)).toEqual(['500', '100']);
    });

    test('a collapsed mark tab draws nothing and the other still shows only the rest', async () => {
        const { inv, real, ui } = await draw();
        ui._config.tabs[0].open = false;
        await ui._applyLayout();
        expect(part(inv)).toBeNull();
        expect(count(real).dataset.toolashaCtCount).toBe('1');
        expect(totals(inv)).toEqual(['500', '100']);

        // Prices that arrive after the layout reach the closed tab's total too
        real.dataset.askValue = '900';
        ui._refreshStaleHeaderTotals(inv);
        expect(totals(inv)).toEqual(['750', '150']);
    });

    test('what no tab takes is shown in Unorganized at the rest of the count', async () => {
        const { real, ui } = await draw();
        cfg.settings.inventoryTabs_showUnorganized = true;
        ui._config.tabs.splice(1, 1);
        await ui._applyLayout();
        expect(real.dataset.toolashaTabId).toBe('');
        expect(real.classList.contains('toolasha-ct-visible')).toBe(true);
        expect(count(real).dataset.toolashaCtCount).toBe('1');
    });
});
