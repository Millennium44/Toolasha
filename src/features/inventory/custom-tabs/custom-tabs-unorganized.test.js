/**
 * @vitest-environment happy-dom
 *
 * The Unorganized bucket collects every tile no tab claimed. A tile is
 * registered in the tile map under both its base hrid and its enhanced
 * `hrid+level` key, so an unassigned enhanced item is reachable through two keys
 * — and used to be collected through both, double-counting it in the
 * "Unorganized (N)" header and placing it twice. This pins the dedupe (upstream
 * Celasha/Toolasha#627).
 */

import { describe, test, expect, vi } from 'vitest';

// The method under test only reads `this._config` (through the real, pure
// getAssignedItemSet) and each tile's DOM, so the class's heavy singleton
// imports are stubbed just enough for the module to load.
const game = vi.hoisted(() => ({ settings: {}, inventory: [], initClientData: {} }));
vi.mock('../../../core/config.js', () => ({ default: { getSetting: (key) => game.settings[key] } }));
vi.mock('../../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../../core/data-manager.js', () => ({
    default: { getInitClientData: () => game.initClientData, getInventory: () => game.inventory },
}));
vi.mock('../inventory-sort.js', () => ({ default: {} }));
vi.mock('../inventory-badge-manager.js', () => ({ default: {} }));
vi.mock('../../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('../../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
}));

const { default: CustomTabsUI } = await import('./custom-tabs-ui.js');
const { getAssignedItemSet } = await import('./custom-tabs-data.js');

/** A DOM tile carrying an item name and, optionally, an enhancement badge */
function tile(name, level = 0) {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__abc';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', name);
    el.appendChild(svg);
    if (level > 0) {
        const badge = document.createElement('div');
        badge.className = 'Item_enhancementLevel__xyz';
        badge.textContent = `+${level}`;
        el.appendChild(badge);
    }
    return el;
}

/** Invoke the method with a minimal `this` — no full instance needed */
function collect(tileMap, config = { tabs: [] }) {
    return CustomTabsUI.prototype._collectUnassignedTileEntries.call({ _config: config }, tileMap);
}

/**
 * A stand-in for one layout pass: seed the assigned-hrid set the way
 * `_applyLayoutSync` does, let each tab claim in top-to-bottom order, then
 * collect whatever no tab took.
 */
function layout(tileMap, config) {
    const ctx = { _config: config, _assignedHrids: getAssignedItemSet(config) };
    const claimed = new Map();
    const walk = (tabs) => {
        for (const tab of tabs) {
            const tiles = [];
            for (const hrid of tab.items) {
                tiles.push(...CustomTabsUI.prototype._claimTilesForHrid.call(ctx, hrid, tileMap));
            }
            claimed.set(tab.id, tiles);
            walk(tab.children || []);
        }
    };
    walk(config.tabs);
    return { claimed, unorganized: collect(tileMap, config) };
}

describe('_collectUnassignedTileEntries dedupe', () => {
    test('an unassigned enhanced tile registered under both keys is counted once', () => {
        // buildTileMap registers an enhanced tile under its base key first, then
        // its enhanced key — the exact double-registration that was double-counted.
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/sword', [enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);

        const entries = collect(tileMap);
        const total = entries.reduce((sum, e) => sum + e.tiles.length, 0);

        expect(total).toBe(1);
        // It stays grouped under the base key (inserted first)
        expect(entries).toHaveLength(1);
        expect(entries[0].hrid).toBe('/items/sword');
    });

    test('an enhanced copy of an assigned base item belongs to that tab, not Unorganized', () => {
        // `_buildTileMap` registers every enhanced tile under its `+N` key
        // whether or not any tab asked for that level, and the base-hrid claim
        // treated that registration as a reservation by "a tab that specifically
        // requested that level". No tab requested it here, so the +3 sword was
        // withheld from the tab that assigned the base hrid — which is documented
        // to claim all enhancement levels — and shown under Unorganized instead.
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/sword', [enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);
        const cfg = { tabs: [{ id: 'gear', items: ['/items/sword'], children: [] }] };

        const { claimed, unorganized } = layout(tileMap, cfg);

        expect(claimed.get('gear')).toEqual([enhanced]);
        expect(unorganized).toEqual([]);
    });

    test('a tab that names the level still outranks one that names the base', () => {
        // The reservation exists for this: a lower tab asking for +3 by name beats
        // an upper tab asking for the base. That has to keep working.
        const plain = tile('Sword');
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/sword', [plain, enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);
        const cfg = {
            tabs: [
                { id: 'gear', items: ['/items/sword'], children: [] },
                { id: 'boss', items: ['/items/sword+3'], children: [] },
            ],
        };

        const { claimed, unorganized } = layout(tileMap, cfg);

        expect(claimed.get('gear')).toEqual([plain]);
        expect(claimed.get('boss')).toEqual([enhanced]);
        expect(unorganized).toEqual([]);
    });

    test('a tile claimed through its base key is not collected again through its +N key', () => {
        // The enhanced branch drops claimed tiles from the base key; the base
        // branch has to do the mirror image, or the same physical tile is placed
        // once by its tab and once by the Unorganized bucket, which wins on order.
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/sword', [enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);
        const cfg = { tabs: [{ id: 'gear', items: ['/items/sword'], children: [] }] };

        layout(tileMap, cfg);

        expect([...tileMap.keys()]).toEqual([]);
    });

    test('distinct tiles are all kept', () => {
        const plain = tile('Cheese');
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/cheese', [plain]],
            ['/items/sword', [enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);

        const total = collect(tileMap).reduce((sum, e) => sum + e.tiles.length, 0);

        expect(total).toBe(2);
    });
});

describe('a belt kept in a tab under its old hrid', () => {
    test('claims the tiles the inventory lists under the new hrid, base and +N alike; nothing is Unorganized', () => {
        const plain = tile("Orion's Belt");
        const enhanced = tile("Orion's Belt", 4);
        const tileMap = new Map([
            ['/items/orions_belt', [plain, enhanced]],
            ['/items/orions_belt+4', [enhanced]],
        ]);
        const cfg = {
            tabs: [
                { id: 'belts', items: ['/items/large_talisman_belt+4'], children: [] },
                { id: 'rest', items: ['/items/large_talisman_belt'], children: [] },
            ],
        };
        const { claimed, unorganized } = layout(tileMap, cfg);
        expect(claimed.get('belts')).toEqual([enhanced]);
        expect(claimed.get('rest')).toEqual([plain]);
        expect(unorganized).toEqual([]);
        // The stored items are as they were
        expect(cfg.tabs[0].items).toEqual(['/items/large_talisman_belt+4']);
    });

    test('a base tab met first leaves the +N tile its old-hrid level tab asked for', () => {
        const plain = tile("Orion's Belt");
        const enhanced = tile("Orion's Belt", 4);
        const tileMap = new Map([
            ['/items/orions_belt', [plain, enhanced]],
            ['/items/orions_belt+4', [enhanced]],
        ]);
        const cfg = {
            tabs: [
                { id: 'rest', items: ['/items/orions_belt'], children: [] },
                { id: 'belts', items: ['/items/large_talisman_belt+4'], children: [] },
            ],
        };
        const { claimed } = layout(tileMap, cfg);
        expect(claimed.get('rest')).toEqual([plain]);
        expect(claimed.get('belts')).toEqual([enhanced]);
    });

    test('a tab holding both names: the one met first claims the tiles, the other finds none', () => {
        const plain = tile("Orion's Belt");
        const tileMap = new Map([['/items/orions_belt', [plain]]]);
        const cfg = {
            tabs: [{ id: 'belts', items: ['/items/large_talisman_belt', '/items/orions_belt'], children: [] }],
        };
        const { claimed, unorganized } = layout(tileMap, cfg);
        expect(claimed.get('belts')).toEqual([plain]);
        expect(unorganized).toEqual([]);
    });
});

describe('dragging a belt tile whose tab stores its old hrid', () => {
    const OLD = '/items/large_talisman_belt';
    const NEW = '/items/orions_belt';
    const reorder = (items, dragged, target, after) => {
        const ctx = {
            _config: { version: 1, tabs: [{ id: 'belts', name: 'Belts', items, children: [] }] },
            _removeInjectedEls: () => {},
            _applyLayout: () => {},
            _save: async () => {},
        };
        CustomTabsUI.prototype._onTileReorder.call(ctx, 'belts', dragged, target, after);
        return ctx._config.tabs[0].items;
    };

    test('reorders the stored row, by the name its tile shows now, without renaming it', () => {
        expect(reorder(['/items/hat', OLD, '/items/boots'], NEW, '/items/hat', false)).toEqual([
            OLD,
            '/items/hat',
            '/items/boots',
        ]);
        // As a drop target too, and at a level
        expect(reorder([`${OLD}+2`, '/items/hat'], '/items/hat', `${NEW}+2`, false)).toEqual([
            '/items/hat',
            `${OLD}+2`,
        ]);
    });
});

describe('dropping a belt tile whose tab stores its old hrid on another tab', () => {
    test('moves the stored row whole, leaving nothing behind to claim the tile back', async () => {
        const ctx = {
            _config: {
                version: 1,
                tabs: [
                    { id: 'a', name: 'A', items: ['/items/large_talisman_belt', '/items/hat'], children: [] },
                    { id: 'b', name: 'B', items: [], children: [] },
                ],
            },
            _removeInjectedEls: () => {},
            _applyLayout: () => {},
            _save: async () => {},
        };
        await CustomTabsUI.prototype._onTileDropOnTab.call(ctx, '/items/orions_belt', 'a', 'b');
        expect(ctx._config.tabs[0].items).toEqual(['/items/hat']);
        expect(ctx._config.tabs[1].items).toEqual(['/items/large_talisman_belt']);
        expect(Object.keys(ctx._config.removedItems.a)).toEqual(['/items/large_talisman_belt']);
    });
});

describe('a collapsed category holding a belt a tab stores under its old hrid', () => {
    test('is expanded so the tab can claim the tile, with Unorganized hidden', () => {
        game.settings = { inventoryTabs_showUnorganized: false };
        game.inventory = [{ itemHrid: '/items/orions_belt', itemLocationHrid: '/item_locations/inventory', count: 1 }];
        game.initClientData = {
            itemDetailMap: { '/items/orions_belt': { categoryHrid: '/item_categories/equipment' } },
        };
        const cfg = { tabs: [{ id: 'belts', items: ['/items/large_talisman_belt'], children: [] }] };
        const ctx = { _config: cfg, _assignedHrids: getAssignedItemSet(cfg) };
        const missing = CustomTabsUI.prototype._getMissingOwnedCategoryHrids.call(ctx, new Map());
        expect([...missing]).toEqual(['/item_categories/equipment']);
    });
});

describe('the tab editor with a belt the tab stores under its old hrid', () => {
    test('the category button reads as added and removes the stored row', () => {
        const ctx = {
            _config: {
                version: 1,
                tabs: [{ id: 'belts', name: 'Belts', items: ['/items/large_talisman_belt'], children: [] }],
            },
            _getCategories: () => [{ hrid: '/item_categories/equipment', name: 'Equipment' }],
            _getItemsInCategory: () => ['/items/orions_belt'],
            _save: () => {},
            _isActive: false,
        };
        ctx._renderCategoryButtons = CustomTabsUI.prototype._renderCategoryButtons;
        const container = document.createElement('div');
        ctx._renderCategoryButtons(container, 'belts');
        const btn = container.querySelector('.toolasha-ct-cat-btn');
        expect(btn.classList.contains('toolasha-ct-cat-btn--added')).toBe(true);
        btn.click();
        expect(ctx._config.tabs[0].items).toEqual([]);
    });
});

describe('a tab that fills by mark', () => {
    test('a bare key draws the +0 stack alone, and its +N copy is left unclaimed', () => {
        const plain = tile('Sword');
        const enhanced = tile('Sword', 3);
        const tileMap = new Map([
            ['/items/sword', [plain, enhanced]],
            ['/items/sword+3', [enhanced]],
        ]);
        const tab = { id: 'r', name: 'R', open: true, rule: 'craft', items: ['/items/sword'], children: [] };
        const ui = Object.assign(Object.create(CustomTabsUI.prototype), {
            _config: { version: 1, tabs: [tab] },
            _injectedEls: [],
            _headerTotals: [],
            _assignedHrids: new Set(),
            _dragBoundTiles: new WeakSet(),
        });
        ui._injectSectionHeader(document.createElement('div'), tab, 0, tileMap, 0);
        expect(plain.dataset.toolashaTabId).toBe('r');
        expect(enhanced.dataset.toolashaTabId).not.toBe('r');
    });
});
