/**
 * @vitest-environment happy-dom
 *
 * Section header totals are summed from tile datasets when the headers are built, but the badge
 * render that writes those datasets runs after the layout. A header built before prices arrived
 * (or changed) stayed stale until a collapse and reopen rebuilt it; the post-render check redraws it.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { buildCharacterPanel, buildNewInventory } from './custom-tabs-inventory.fixture.js';

const cfg = vi.hoisted(() => ({
    settings: { invCategoryTotals: true, inventoryTabs_showUnorganized: true },
    listeners: new Map(),
}));
const sortMock = vi.hoisted(() => ({ onModeChange: () => () => {}, currentMode: 'none' }));
const badgeMock = vi.hoisted(() => ({ renderAllBadges: vi.fn(async () => {}) }));

const storageMock = vi.hoisted(() => ({
    get: vi.fn(async (_key, _store, fallback = null) => fallback),
    tryGet: vi.fn(async () => ({ found: false, value: null })),
    set: vi.fn(async () => true),
    delete: vi.fn(async () => true),
    getAllKeys: vi.fn(async () => []),
}));

const dm = vi.hoisted(() => ({
    getCurrentCharacterId: () => 'char',
    getCurrentCharacterGameMode: () => 'standard',
    getInitClientData: () => ({}),
    characterItems: [],
    getInventory: () => [],
    on: () => {},
    off: () => {},
}));

vi.mock('../../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../../core/data-manager.js', () => ({ default: dm }));
vi.mock('../../../core/config.js', () => ({
    default: {
        getSetting: (key) => cfg.settings[key] ?? false,
        getSettingValue: (_key, fallback) => fallback,
        onSettingChange: (key, fn) => {
            cfg.listeners.set(key, fn);
            return () => cfg.listeners.delete(key);
        },
    },
}));
vi.mock('../../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));
vi.mock('../inventory-sort.js', () => ({ default: sortMock }));
vi.mock('../inventory-badge-manager.js', () => ({
    default: {
        currentInventoryElem: null,
        isRendering: false,
        isCalculating: false,
        renderAllBadges: badgeMock.renderAllBadges,
        onRepriced: () => () => {},
    },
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
vi.mock('../../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async (id) => id,
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { default: CustomTabsUI, rollupTiles } = await import('./custom-tabs-ui.js');
const { summarizeTileValues } = await import('../inventory-unpriced.js');

let ui;

afterEach(() => {
    cfg.settings.invCategoryTotals = true;
    sortMock.currentMode = 'none';
    ui?.cleanup();
    ui = null;
});

function makeTile(hrid) {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    el.dataset.hrid = hrid;
    return el;
}

/**
 * An active UI over a game-shaped inventory (see custom-tabs-inventory.fixture.js), laid out by the real
 * `_applyLayout`: a Resources section holding the cheese and milk tiles, the coin tile left Unorganized.
 * `layout` only watches the real pass.
 */
async function setup() {
    document.body.replaceChildren();
    const { inventoryPanel } = buildCharacterPanel();
    const { inv } = buildNewInventory(inventoryPanel, 'inventory_all');
    const tileFor = (name) =>
        [...inv.querySelectorAll('[class*="Item_itemContainer"]')].find(
            (tile) => tile.querySelector('use').getAttribute('href').split('#')[1] === name
        );
    const tiles = [tileFor('cheese'), tileFor('milk')];

    ui = new CustomTabsUI();
    ui._config = {
        tabs: [
            {
                id: 'res',
                name: 'Resources',
                open: true,
                items: ['/items/cheese', '/items/milk'],
                children: [],
            },
        ],
    };
    ui._configCharId = dm.getCurrentCharacterId();
    ui._isActive = true;
    const layout = vi.spyOn(ui, '_applyLayout');
    const total = () => inv.querySelector('.toolasha-ct-section-value')?.textContent ?? null;
    return { container: inv, tiles, layout, total };
}

describe('section header totals after the prices arrive', () => {
    test('redraws a total built before the badge render wrote the tile values', async () => {
        const { container, tiles, layout, total } = await setup();
        await ui._applyLayout();
        expect(total()).toBeNull();
        layout.mockClear();

        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            tiles[0].dataset.askValue = '2000000';
            tiles[1].dataset.askValue = '1000000';
        });
        const header = container.querySelector('.toolasha-ct-section-header');
        await ui._refreshBadgesWhenSettled(container);

        expect(total()).toBe('3.00M');
        // Only the figure is written: the header the player may be dragging or hovering stays
        expect(layout).not.toHaveBeenCalled();
        expect(container.querySelector('.toolasha-ct-section-header')).toBe(header);
    });

    test('redraws a total that changed when a price moved, without a collapse', async () => {
        const { container, tiles, layout, total } = await setup();
        tiles[0].dataset.askValue = '1000';
        tiles[1].dataset.askValue = '1000';
        await ui._applyLayout();
        expect(total()).toBe('2.00K');

        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            tiles[0].dataset.askValue = '5000';
        });
        await ui._refreshBadgesWhenSettled(container);

        expect(total()).toBe('6.00K');
        expect(layout).toHaveBeenCalledTimes(1);
    });

    test('redraws when two tiles change by opposite amounts, leaving the overall sum alone', async () => {
        const { container, tiles, total } = await setup();
        ui._config.tabs[0].items = ['/items/cheese'];
        ui._config.tabs.push({ id: 'milk', name: 'Milk', open: false, items: ['/items/milk'], children: [] });
        tiles[0].dataset.askValue = '3000';
        tiles[1].dataset.askValue = '1000';
        await ui._applyLayout();

        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            tiles[0].dataset.askValue = '1000';
            tiles[1].dataset.askValue = '3000';
        });
        await ui._refreshBadgesWhenSettled(container);

        expect(total()).toBe('1.00K');
        const milk = container.querySelector('[data-tab-id="milk"] .toolasha-ct-section-value');
        expect(milk.textContent).toBe('3.00K');
    });

    test('one item swapped for another in a tab moves the totals with it', async () => {
        const { container, tiles, total } = await setup();
        ui._config.tabs[0].items = ['/items/cheese'];
        tiles[0].dataset.askValue = '1000';
        tiles[1].dataset.askValue = '5000';
        await ui._applyLayout();
        expect(total()).toBe('1.00K');

        // A loadout bound to the tab was saved with one piece replaced: as many tiles and items as before
        ui._config.tabs[0].items = ['/items/milk'];
        await ui._applyLayout();
        expect(total()).toBe('5.00K');
        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            tiles[0].dataset.askValue = '2000';
        });
        await ui._refreshBadgesWhenSettled(container);
        expect(total()).toBe('5.00K');
    });

    test('turning Unorganized off takes its header away on the next pass', async () => {
        const { container } = await setup();
        await ui._applyLayout();
        expect(container.querySelector('.toolasha-ct-unorg-header')).not.toBeNull();
        cfg.settings.inventoryTabs_showUnorganized = false;
        await ui._applyLayout();
        cfg.settings.inventoryTabs_showUnorganized = true;
        expect(container.querySelector('.toolasha-ct-unorg-header')).toBeNull();
    });

    test('a value-sorted view is put back in order, and a total that falls to nothing goes away', async () => {
        const { container, tiles, total } = await setup();
        sortMock.currentMode = 'ask';
        tiles[0].dataset.askValue = '3000';
        tiles[1].dataset.askValue = '1000';
        await ui._applyLayout();
        expect(Number(tiles[0].style.order)).toBeLessThan(Number(tiles[1].style.order));

        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            tiles[1].dataset.askValue = '9000';
        });
        await ui._refreshBadgesWhenSettled(container);
        expect(Number(tiles[1].style.order)).toBeLessThan(Number(tiles[0].style.order));

        badgeMock.renderAllBadges.mockImplementationOnce(async () => {
            for (const tile of tiles) tile.dataset.askValue = '0';
        });
        await ui._refreshBadgesWhenSettled(container);
        expect(total()).toBeNull();
    });

    test('a container swapped in while a render runs gets its headers checked', async () => {
        const { container, layout } = await setup();
        await ui._applyLayout();
        layout.mockClear();

        // The game replaces the whole inventory grid mid-render, tiles and all; its own refresh request is
        // folded in
        const host = container.parentElement;
        container.remove();
        const fresh = buildNewInventory(host, 'inventory_all').inv;
        const freshCheese = [...fresh.querySelectorAll('[class*="Item_itemContainer"]')].find(
            (tile) => tile.querySelector('use').getAttribute('href').split('#')[1] === 'cheese'
        );
        let firstRender = true;
        badgeMock.renderAllBadges.mockImplementation(async () => {
            if (firstRender) {
                firstRender = false;
                ui._invContainer = fresh;
                ui._refreshBadgesWhenSettled(fresh);
            }
            freshCheese.dataset.askValue = '2000000';
        });
        await ui._refreshBadgesWhenSettled(container);
        badgeMock.renderAllBadges.mockReset();

        expect(layout).toHaveBeenCalled();
        expect(fresh.querySelector('.toolasha-ct-section-value')?.textContent).toBe('2.00M');
    });

    test('redraws when a tile is replaced by a different item of the same value', async () => {
        const { container, tiles, layout } = await setup();
        tiles[0].dataset.askValue = '1000';
        tiles[1].dataset.askValue = '1000';
        await ui._applyLayout();
        layout.mockClear();
        const baseHrid = vi.spyOn(ui, '_tileBaseHrid');
        baseHrid.mockImplementation((tile) => (tile === tiles[0] ? '/items/egg' : tile.dataset.hrid));

        await ui._refreshBadgesWhenSettled(container);
        baseHrid.mockRestore();

        expect(layout).toHaveBeenCalledTimes(1);
    });

    test('does not redraw when the render left the values alone, so the refresh settles', async () => {
        const { container, tiles, layout } = await setup();
        tiles[0].dataset.askValue = '1000';
        await ui._applyLayout();
        layout.mockClear();

        await ui._refreshBadgesWhenSettled(container);

        expect(layout).not.toHaveBeenCalled();
    });
});

describe('section totals mark unpriced items', () => {
    test('an expanded section with an unpriced item shows the mark and names it; priced-only shows none', async () => {
        const { tiles, total, container } = await setup();
        tiles[0].dataset.askValue = '1000';
        tiles[1].dataset.askValue = '0';
        tiles[1].dataset.expectPrice = 'Rare Thing';
        await ui._applyLayout();
        expect(total()).toBe('≥1.00K');
        expect(container.querySelector('.toolasha-ct-section-value').title).toContain('Rare Thing');

        container.querySelector('.toolasha-ct-section-value').remove();
        tiles[1].dataset.askValue = '500';
        await ui._applyLayout();
        expect(total()).toBe('1.50K');
        expect(container.querySelector('.toolasha-ct-section-value').title).not.toContain('Not included');
    });

    test('a deliberate 0 (no flag) does not mark the section', async () => {
        const { tiles, total } = await setup();
        tiles[0].dataset.askValue = '1000';
        tiles[1].dataset.askValue = '0';
        await ui._applyLayout();
        expect(total()).toBe('1.00K');
    });

    test('the collapsed rollup marks and names unpriced items across descendants', () => {
        const priced = makeTile('/items/cheese');
        priced.dataset.askValue = '2000';
        const unpriced = makeTile('/items/rare');
        unpriced.dataset.askValue = '0';
        unpriced.dataset.expectPrice = 'Rare Thing';
        const tab = {
            items: ['/items/cheese'],
            children: [{ items: ['/items/rare'], children: [] }],
        };
        const map = new Map([
            ['/items/cheese', [priced]],
            ['/items/rare', [unpriced]],
        ]);
        expect(summarizeTileValues(rollupTiles(tab, map), 'askValue')).toEqual({
            total: 2000,
            unpriced: ['Rare Thing'],
        });
    });
});

describe('Unorganized total and the category totals setting', () => {
    const unorgTotal = (container) => container.querySelector('.toolasha-ct-unorg-header .toolasha-ct-section-value');
    const coinTile = (container) =>
        [...container.querySelectorAll('[class*="Item_itemContainer"]')].find(
            (tile) => tile.querySelector('use').getAttribute('href').split('#')[1] === 'coin'
        );

    test('the Unorganized header carries a value total in the section style', async () => {
        const { container, tiles } = await setup();
        tiles[0].dataset.askValue = '1000';
        coinTile(container).dataset.askValue = '4000';
        await ui._applyLayout();

        expect(unorgTotal(container)?.textContent).toBe('4.00K');
        expect(container.querySelector('.toolasha-ct-unorg-header').textContent).toContain('Unorganized (');
    });

    test('an unpriced Unorganized item marks the total as a floor and names the item', async () => {
        const { container, tiles } = await setup();
        // Only cheese stays in the tab, so milk and coin are both Unorganized
        ui._config.tabs[0].items = ['/items/cheese'];
        tiles[1].dataset.askValue = '500';
        const coin = coinTile(container);
        coin.dataset.askValue = '0';
        coin.dataset.expectPrice = 'Rare Thing';
        await ui._applyLayout();

        expect(unorgTotal(container).textContent).toBe('≥500');
        expect(unorgTotal(container).title).toContain('Rare Thing');
    });

    test('the totals vanish when "Show category totals" is off, and a live change redraws them', async () => {
        const { container, tiles } = await setup();
        tiles[0].dataset.askValue = '1000';
        coinTile(container).dataset.askValue = '4000';
        cfg.settings.invCategoryTotals = false;
        await ui._applyLayout();
        expect(container.querySelector('.toolasha-ct-section-value')).toBeNull();

        cfg.settings.invCategoryTotals = true;
        await ui._onCategoryTotalsChange();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(container.querySelector('.toolasha-ct-section-value')?.textContent).toBe('1.00K');
        expect(unorgTotal(container)?.textContent).toBe('4.00K');
    });
});
