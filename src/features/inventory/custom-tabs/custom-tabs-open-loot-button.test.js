/**
 * @vitest-environment happy-dom
 *
 * The "Open loot" button on a custom tab's header, and its stored field: an older record has none, a sync merge
 * and an import carry it, and the page API answers it.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ inventory: [], walk: null, sort: { currentMode: 'none' } }));

vi.mock('../../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_key, fallback = null) => fallback },
}));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({}),
        getInventory: () => state.inventory,
        getCurrentCharacterId: () => 'c1',
        isItemLocked: () => false,
        isItemFavorite: () => false,
        getItemDetails: (hrid) =>
            ({
                '/items/small_treasure_chest': {
                    name: 'Small Treasure Chest',
                    isOpenable: true,
                    categoryHrid: '/item_categories/loot',
                },
                '/items/seal_of_wisdom': {
                    name: 'Scroll Of Wisdom',
                    isOpenable: true,
                    categoryHrid: '/item_categories/scroll',
                },
            })[hrid] || null,
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: state.sort }));
vi.mock('../inventory-badge-manager.js', () => ({ default: {} }));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    openLootWalk: () => state.walk,
}));

const { default: CustomTabsUI, PANEL_CSS } = await import('./custom-tabs-ui.js');
const data = await import('./custom-tabs-data.js');
const { setRules } = await import('./custom-tabs-rules.js');
const { mergeForKey } = await import('../../../utils/sync-merge-registry.js');

const CHEST = '/items/small_treasure_chest';
const button = (tab) => CustomTabsUI.prototype._openLootButton.call(Object.create(CustomTabsUI.prototype), tab);
const on = { name: 'Loot', openLootButton: true, items: [CHEST] };

beforeEach(() => {
    state.inventory = [CHEST, '/items/seal_of_wisdom'].map((itemHrid) => ({
        itemHrid,
        count: 2,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    }));
    state.walk = { start: vi.fn(() => ({ started: true, message: '' })) };
});

describe('the header button', () => {
    test('only where turned on, the walk is there and something can be opened', () => {
        expect(button(on)?.textContent).toBe('Open loot');
        expect(button({ ...on, openLootButton: undefined })).toBeNull();
        expect(button({ ...on, items: ['/items/seal_of_wisdom'] })).toBeNull();
        state.inventory = [];
        expect(button(on)).toBeNull();
        state.walk = null;
        expect(button(on)).toBeNull();
    });

    test("a press starts the walk on that tab of two, without reaching the header's click", () => {
        const headerClick = vi.fn();
        for (const id of ['a', 'b']) {
            const holder = document.createElement('div');
            holder.addEventListener('click', headerClick);
            const el = button({ ...on, id });
            holder.appendChild(el);
            el.click();
        }
        const FN = expect.any(Function);
        expect(state.walk.start.mock.calls.map(([arg]) => arg)).toEqual([
            { tabId: 'a', anchor: expect.anything(), entries: [CHEST], sorted: false, allows: FN, holds: FN },
            { tabId: 'b', anchor: expect.anything(), entries: [CHEST], sorted: false, allows: FN, holds: FN },
        ]);
        expect(headerClick).not.toHaveBeenCalled();
    });

    test('the header takes it beside the others and gives the name the room left', () => {
        const tab = { id: 't', open: false, children: [], ...on };
        const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
            _config: { version: 1, tabs: [tab] },
            _injectedEls: [],
            _headerTotals: [],
        });
        const container = document.createElement('div');
        ui._injectSectionHeader(container, tab, 0, new Map(), 0);
        const header = container.firstElementChild;
        expect(header.classList.contains('toolasha-ct-section-header--loot')).toBe(true);
        expect(header.querySelector('.toolasha-ct-loot-btn')).not.toBeNull();
        expect(PANEL_CSS).toMatch(/--loot \.toolasha-ct-section-name,[^{]*\{[^}]*position: static;/);
    });
});

describe('the order a press hands over', () => {
    const [A, B, C] = ['/items/a', '/items/b', '/items/c'];
    /** Tiles as the layout leaves them: [hrid, place, level, tab] */
    const shown = (tiles, entries, mode = 'ask') => {
        state.sort.currentMode = mode;
        const container = document.createElement('div');
        for (const [hrid, order, level = 0, tabId = 't'] of tiles) {
            const tile = document.createElement('div');
            tile.className = 'Item_itemContainer__x';
            tile.innerHTML =
                `<svg><use href="/items_sprite.svg#${hrid.split('/').pop()}"></use></svg>` +
                (level ? `<div class="Item_enhancementLevel__x">+${level}</div>` : '');
            tile.style.order = String(order);
            tile.dataset.toolashaTabId = tabId;
            container.appendChild(tile);
        }
        const ui = Object.assign(Object.create(CustomTabsUI.prototype), { _invContainer: container });
        return ui._asShown({ id: 't' }, entries);
    };

    test('the tiles as they stand, whatever order the tab was filled in; no tile goes last', () => {
        const tiles = [
            [A, 7],
            [B, 5],
            [A, 1, 0, 'other'],
        ];
        expect(shown(tiles, [C, A, B])).toEqual({ entries: [B, A, C], sorted: true });
        expect(shown(tiles, [C, A, B], 'none')).toEqual({ entries: [B, A, C], sorted: false });
    });

    test('a level of its own keeps its own place; an entry without one takes its first tile', () => {
        const tiles = [
            [A, 9, 3],
            [B, 5],
            [A, 2, 10],
        ];
        expect(shown(tiles, [B, `${A}+3`, `${A}+10`]).entries).toEqual([`${A}+10`, B, `${A}+3`]);
        expect(shown(tiles, [B, A]).entries).toEqual([A, B]);
    });

    test('a closed tab shows no tile: its entries as saved, not called sorted', () => {
        expect(shown([[A, 1, 0, 'other']], [C, A])).toEqual({ entries: [C, A], sorted: false });
    });
});

describe('the stored field', () => {
    test('a tab from an older version has none; off stores no field', () => {
        const base = data.addTab({ version: 1, tabs: [] }, null, 'Loot');
        expect(Object.hasOwn(base.config.tabs[0], 'openLootButton')).toBe(false);
        const turnedOn = data.setTabOpenLootButton(base.config, base.tabId, true);
        expect(turnedOn.tabs[0].openLootButton).toBe(true);
        const off = data.setTabOpenLootButton(turnedOn, base.tabId, false);
        expect(Object.hasOwn(off.tabs[0], 'openLootButton')).toBe(false);
    });

    test('a sync merge in either order and an import keep it', async () => {
        const base = data.addTab({ version: 1, tabs: [], selectedTabId: null }, null, 'Loot').config;
        const id = base.tabs[0].id;
        const later = () => new Promise((resolve) => setTimeout(resolve, 5));
        await later();
        const turnedOn = data.setTabOpenLootButton(base, id, true);
        // A later item edit on the other device stamps the tab: the button still follows the copy that set it
        await later();
        const itemAdded = data.addItem(base, id, CHEST);
        const fold = mergeForKey('settings', 'c1_inventoryTabs_config').mergeForPull;
        for (const merged of [fold(turnedOn, itemAdded), fold(itemAdded, turnedOn)]) {
            expect(data.findTab(merged, id).tab.openLootButton).toBe(true);
            expect(data.findTab(merged, id).tab.items).toEqual([CHEST]);
        }
        expect(data.sanitizeImportedConfig(turnedOn).tabs[0].openLootButton).toBe(true);
    });
});

describe('on a tab that fills by mark', () => {
    test('the walk gets only marked items, and is refused one whose mark has gone', () => {
        const marks = (...items) => setRules('c1', [{ id: 'craft', label: 'Craft', glyph: 'c', items }]);
        marks(CHEST);
        const tab = { id: 't', open: false, children: [], ...on, items: [], rule: 'craft' };
        const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
            _config: { version: 1, tabs: [tab] },
            _configCharId: 'c1',
            _injectedEls: [],
            _headerTotals: [],
            _isConfigForCurrentCharacter: () => true,
        });
        ui._openLootButton({ ...tab, items: [CHEST] }).click();
        const { entries, allows } = state.walk.start.mock.calls[0][0];
        expect(entries).toEqual([CHEST]);
        expect(allows(CHEST)).toBe(true);
        marks();
        expect(allows(CHEST)).toBe(false);
        setRules('c1', null);
        expect(allows(CHEST)).toBe(false);
    });
});
