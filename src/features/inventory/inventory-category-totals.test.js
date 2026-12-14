/** @vitest-environment happy-dom */
/**
 * Inventory Category Totals — freshness after inventory changes.
 *
 * The category-total label is drawn by a badge-manager PROVIDER, which only
 * runs for an item container the manager has not already marked "processed
 * with badges present". Two sibling features (Inventory Sort, Inventory
 * Badge Prices) each listen for `items_updated` and call
 * `inventoryBadgeManager.invalidateCache()` to clear that tracking — but this
 * module used to do neither, so with both of those OFF (a perfectly ordinary
 * combination: nothing requires them) a category total computed once at
 * startup never moved again. A stack growing, shrinking, or gaining/losing
 * items left every container's badges untouched, so the provider was never
 * re-invoked and the label kept showing the first number it ever saw.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const dm = vi.hoisted(() => {
    const listeners = new Map();
    return {
        on: (event, fn) => {
            if (!listeners.has(event)) listeners.set(event, new Set());
            listeners.get(event).add(fn);
        },
        off: (event, fn) => listeners.get(event)?.delete(fn),
        emit: (event, data) => {
            for (const fn of listeners.get(event) || []) fn(data);
        },
        listeners,
    };
});

const badgeManagerMock = vi.hoisted(() => ({
    currentInventoryElem: null,
    providerFn: null,
    /** What `calculatePricesForAllItems` would write, keyed by item hrid */
    prices: new Map(),
    registerProvider: vi.fn((_name, renderFn) => {
        badgeManagerMock.providerFn = renderFn;
    }),
    unregisterProvider: vi.fn(),
    clearProcessedTracking: vi.fn(),
    invalidateCache: vi.fn(),
    invalidateInventoryLookup: vi.fn(),
    // The real one writes `dataset.askValue` on every item container from live
    // prices and inventory counts, then calls each registered provider. Nothing
    // else in the app writes those attributes, which is the whole point of the
    // test below: a totals pass that is not preceded by one of these re-adds
    // the numbers that are already there.
    renderAllBadges: vi.fn(async () => {
        const items = badgeManagerMock.currentInventoryElem?.querySelectorAll('[class*="Item_itemContainer"]') || [];
        for (const item of items) {
            item.dataset.askValue = String(badgeManagerMock.prices.get(item.dataset.hrid) ?? 0);
            badgeManagerMock.providerFn?.(item);
        }
    }),
}));

const configMock = vi.hoisted(() => ({
    settings: { invCategoryTotals: true },
    listeners: new Map(),
    /** @param {string} key - Fire the module's listener for this setting */
    fire: (key) => {
        for (const fn of configMock.listeners.get(key) || []) fn();
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => configMock.settings[key] ?? false,
        getSettingValue: (key, fallback) => configMock.settings[key] ?? fallback,
        onSettingChange: (key, callback) => {
            if (!configMock.listeners.has(key)) configMock.listeners.set(key, new Set());
            configMock.listeners.get(key).add(callback);
            return () => configMock.listeners.get(key)?.delete(callback);
        },
    },
}));
const market = vi.hoisted(() => ({ listeners: new Set() }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        on: (fn) => market.listeners.add(fn),
        off: (fn) => market.listeners.delete(fn),
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: dm }));
vi.mock('./inventory-badge-manager.js', () => ({ default: badgeManagerMock }));
const sortMock = vi.hoisted(() => ({
    currentMode: 'none',
    modeListeners: new Set(),
    onModeChange(fn) {
        this.modeListeners.add(fn);
        return () => this.modeListeners.delete(fn);
    },
}));
vi.mock('./inventory-sort.js', () => ({ default: sortMock }));
vi.mock('../../utils/formatters.js', () => ({ formatKMB: (n) => String(n) }));
vi.mock('../../utils/dom.js', () => ({ addStyles: vi.fn(), removeStyles: vi.fn() }));

const { default: inventoryCategoryTotals } = await import('./inventory-category-totals.js');

beforeEach(() => {
    dm.listeners.clear();
    badgeManagerMock.currentInventoryElem = null;
    badgeManagerMock.registerProvider.mockClear();
    badgeManagerMock.unregisterProvider.mockClear();
    badgeManagerMock.clearProcessedTracking.mockClear();
    badgeManagerMock.invalidateCache.mockClear();
    badgeManagerMock.renderAllBadges.mockClear();
    badgeManagerMock.providerFn = null;
    badgeManagerMock.prices.clear();
    document.body.innerHTML = '';
    configMock.settings = { invCategoryTotals: true };
    configMock.listeners.clear();
    inventoryCategoryTotals.unwatchBadgeMode = null;
    inventoryCategoryTotals.isInitialized = false;
    inventoryCategoryTotals.pendingUpdate = false;
    inventoryCategoryTotals.pendingUpdateTimer = null;
    inventoryCategoryTotals.itemsUpdatedHandler = null;
    inventoryCategoryTotals.itemsUpdatedDebounceTimer = null;
    vi.useFakeTimers();
});

afterEach(() => {
    inventoryCategoryTotals.disable();
    vi.useRealTimers();
});

describe('freshness against items_updated', () => {
    test('initialize subscribes to items_updated', () => {
        inventoryCategoryTotals.initialize();
        expect(dm.listeners.get('items_updated')?.size).toBe(1);
    });

    test('an inventory change invalidates the badge manager cache so every provider re-runs', () => {
        inventoryCategoryTotals.initialize();

        dm.emit('items_updated', {});
        // Debounced, same 300ms window inventorySort/inventoryBadgePrices use
        vi.advanceTimersByTime(300);

        expect(badgeManagerMock.invalidateInventoryLookup).toHaveBeenCalledTimes(1);
    });

    test('rapid repeated updates only invalidate once, after the debounce settles', () => {
        inventoryCategoryTotals.initialize();

        dm.emit('items_updated', {});
        vi.advanceTimersByTime(100);
        dm.emit('items_updated', {});
        vi.advanceTimersByTime(100);
        dm.emit('items_updated', {});
        vi.advanceTimersByTime(300);

        expect(badgeManagerMock.invalidateInventoryLookup).toHaveBeenCalledTimes(1);
    });

    test('the label actually moves: the change is re-priced, not just re-added', async () => {
        // Invalidating the cache and re-summing cannot move a total on their
        // own. `updateAllCategoryTotals` sums `dataset.askValue` off each item
        // container, and only `renderAllBadges()` -> `calculatePricesForAllItems()`
        // ever writes those. With Sort and Badge Prices off nothing else calls
        // it, so a handler that invalidates and re-sums writes the same number
        // back and the total stays stale — the reported bug, intact.
        const inventory = document.createElement('div');
        const category = document.createElement('div');
        category.className = 'Inventory_itemGrid__20YAH';
        const label = document.createElement('div');
        label.className = 'Inventory_label';
        label.textContent = 'Loots';
        const item = document.createElement('div');
        item.className = 'Item_itemContainer';
        item.dataset.hrid = '/items/cheese';
        item.dataset.askValue = '1000';
        category.append(label, item);
        inventory.appendChild(category);
        document.body.appendChild(inventory);
        badgeManagerMock.currentInventoryElem = inventory;

        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(label.textContent).toContain('1000');

        // The player sells most of the stack: same DOM, different holdings
        badgeManagerMock.prices.set('/items/cheese', 250);
        dm.emit('items_updated', {});
        vi.advanceTimersByTime(300);
        await vi.runAllTimersAsync();

        expect(label.textContent).toContain('250');
        expect(label.textContent).not.toContain('1000');
    });

    test('disable() unsubscribes, so a later inventory change does nothing', () => {
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.disable();

        dm.emit('items_updated', {});
        vi.advanceTimersByTime(300);

        expect(badgeManagerMock.invalidateCache).not.toHaveBeenCalled();
        expect(dm.listeners.get('items_updated')?.size ?? 0).toBe(0);
    });
});

describe('following the badge mode', () => {
    /**
     * One category holding one stack, priced on both sides.
     * @returns {HTMLElement} The category label the total is appended to
     */
    function drawInventory() {
        const inventory = document.createElement('div');
        const category = document.createElement('div');
        category.className = 'Inventory_itemGrid__20YAH';
        const label = document.createElement('div');
        label.className = 'Inventory_label';
        label.textContent = 'Loots';
        const item = document.createElement('div');
        item.className = 'Item_itemContainer';
        item.dataset.askValue = '1000';
        item.dataset.bidValue = '900';
        category.append(label, item);
        inventory.appendChild(category);
        document.body.appendChild(inventory);
        badgeManagerMock.currentInventoryElem = inventory;
        return label;
    }

    // With the sort at None every mode but 'alwaysBid' totals the ask side, so
    // switching to it changes this label — but only Inventory Sort listened for
    // the setting, and only while that feature is on. With it off the label kept
    // the side it was first drawn with until something unrelated redrew it.
    test('switching to "always Bid" re-sums the totals on the bid side', () => {
        const label = drawInventory();
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(label.textContent).toContain('1000');

        configMock.settings.inv_valueBadges = 'alwaysBid';
        configMock.fire('inv_valueBadges');
        vi.advanceTimersByTime(1);

        expect(label.textContent).toContain('900');
        expect(label.textContent).not.toContain('1000');
    });

    test('disable() drops the listener, so a later change does nothing', () => {
        drawInventory();
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.disable();

        expect(configMock.listeners.get('inv_valueBadges')?.size ?? 0).toBe(0);
    });

    test('disable() cancels a queued redraw so the removed total cannot return', () => {
        const label = drawInventory();
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(label.querySelector('.mwi-category-total')).not.toBeNull();

        inventoryCategoryTotals.scheduleUpdate();
        inventoryCategoryTotals.disable();
        vi.runAllTimers();

        expect(label.querySelector('.mwi-category-total')).toBeNull();
        expect(inventoryCategoryTotals.pendingUpdate).toBe(false);
    });
});

describe('native inventory tabs DOM (2026-09 patch)', () => {
    /**
     * The real nesting: Inventory_items holds one TabsComponent wrapper, whose panels hold the
     * per-category Inventory_itemGrid (label + tiles as flat siblings). A hidden panel carries
     * stale tiles.
     * @returns {{ root: HTMLElement, labels: Record<string, HTMLElement> }}
     */
    function drawTabbedInventory() {
        const root = document.createElement('div');
        root.className = 'Inventory_items__6SXv0';
        const tabs = document.createElement('div');
        tabs.className = 'TabsComponent_tabPanelsContainer__26mzo';
        const labels = {};

        const grid = (name, tiles) => {
            const g = document.createElement('div');
            g.className = 'Inventory_itemGrid__20YAH';
            const label = document.createElement('div');
            label.className = 'Inventory_label__XEOAx';
            const button = document.createElement('span');
            button.className = 'Inventory_categoryButton__35s1x';
            button.textContent = name;
            label.appendChild(button);
            g.appendChild(label);
            for (const { icon, value } of tiles) {
                const tile = document.createElement('div');
                tile.className = 'Item_itemContainer__x7kH1';
                tile.innerHTML = `<svg><use href="/static/items_sprite.svg#${icon}"></use></svg>`;
                tile.dataset.askValue = String(value);
                g.appendChild(tile);
            }
            labels[name] ??= label;
            return g;
        };

        const visible = document.createElement('div');
        visible.className = 'TabPanel_tabPanel__tXMJF';
        visible.appendChild(grid('Currencies', [{ icon: 'coin', value: 999 }]));
        visible.appendChild(
            grid('Loots', [
                { icon: 'cheese', value: 3000 },
                { icon: 'milk', value: 4000 },
            ])
        );
        const hidden = document.createElement('div');
        hidden.className = 'TabPanel_tabPanel__tXMJF TabPanel_hidden__26UM3';
        const stale = grid('Loots', [{ icon: 'cheese', value: 1 }]);
        hidden.appendChild(stale);
        tabs.append(visible, hidden);
        root.appendChild(tabs);
        document.body.appendChild(root);
        return { root, labels, staleLabel: stale.querySelector('[class*="Inventory_label"]') };
    }

    test('draws a total on each category in the active panel, not on the wrapper', () => {
        const { root, labels, staleLabel } = drawTabbedInventory();
        badgeManagerMock.currentInventoryElem = root;

        inventoryCategoryTotals.updateAllCategoryTotals();

        expect(labels['Loots'].querySelector('.mwi-category-total').textContent).toBe('7000');
        expect(staleLabel.querySelector('.mwi-category-total')).toBeNull();
    });

    test('a redraw over unchanged values rewrites nothing', async () => {
        const { root, labels } = drawTabbedInventory();
        badgeManagerMock.currentInventoryElem = root;
        // One unpriced tile, so the hover title is in play too
        const unpriced = document.createElement('div');
        unpriced.className = 'Item_itemContainer__x7kH1';
        unpriced.innerHTML = '<svg><use href="/static/items_sprite.svg#egg"></use></svg>';
        unpriced.dataset.askValue = '0';
        unpriced.dataset.expectPrice = 'Egg';
        labels['Loots'].parentElement.appendChild(unpriced);
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(labels['Loots'].querySelector('.mwi-category-total').textContent).toBe('≥7000');

        const records = [];
        const observer = new MutationObserver((m) => records.push(...m));
        observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        inventoryCategoryTotals.updateAllCategoryTotals();
        records.push(...observer.takeRecords());
        observer.disconnect();
        expect(records.map((r) => `${r.type}:${r.attributeName ?? ''}`)).toEqual([]);
    });

    /**
     * The live shape of a single-category native tab (measured on Resources, per inventory-sort.js):
     * a selected role=tab in the tab strip and a grid of tiles with no Inventory_label and no
     * Inventory_categoryButton.
     * @param {string} icon - Tile sprite id
     * @param {string|null} [tabIcon] - Selected tab's misc-sprite id; null draws a tab with no icon
     * @returns {{root: HTMLElement, tab: HTMLElement}}
     */
    function drawLabelessTab(icon, tabIcon = 'item_category_resource') {
        const root = document.createElement('div');
        root.className = 'Inventory_items__6SXv0';
        const strip = document.createElement('div');
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-selected', 'true');
        if (tabIcon) tab.innerHTML = `<svg><use href="/static/misc_sprite.hash.svg#${tabIcon}"></use></svg>`;
        const other = document.createElement('button');
        other.setAttribute('role', 'tab');
        other.setAttribute('aria-selected', 'false');
        strip.append(tab, other);
        const panel = document.createElement('div');
        panel.className = 'TabPanel_tabPanel__tXMJF';
        const grid = document.createElement('div');
        grid.className = 'Inventory_itemGrid__20YAH';
        for (const value of [3000, 4000]) {
            const item = document.createElement('div');
            item.className = 'Item_itemContainer__x7kH1';
            item.innerHTML = `<svg><use href="/static/items_sprite.svg#${icon}"></use></svg>`;
            item.dataset.askValue = String(value);
            grid.appendChild(item);
        }
        panel.appendChild(grid);
        root.append(strip, panel);
        document.body.appendChild(root);
        return { root, tab, other };
    }

    test('a label-less single-category tab hosts its total on the selected tab', () => {
        const { root, tab, other } = drawLabelessTab('cheese');
        // A total left on a tab that is no longer selected is dropped
        const stale = document.createElement('span');
        stale.setAttribute('data-mwi-category-total', 'true');
        other.appendChild(stale);
        badgeManagerMock.currentInventoryElem = root;

        inventoryCategoryTotals.updateAllCategoryTotals();

        expect(tab.querySelector('.mwi-category-total').textContent).toBe('7000');
        expect(other.querySelector('[data-mwi-category-total]')).toBeNull();
    });

    test.each(['coin', 'labyrinth_token', 'guild_token'])('a label-less currency tab of %s gets no total', (icon) => {
        const { root, tab } = drawLabelessTab(icon, 'item_category_currency');
        badgeManagerMock.currentInventoryElem = root;
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(tab.querySelector('.mwi-category-total')).toBeNull();
    });

    test.each(['inventory_all', 'favorites_tab'])(
        'a filtered view of only currencies on %s keeps its total',
        (tabIcon) => {
            const { root, tab } = drawLabelessTab('task_token', tabIcon);
            badgeManagerMock.currentInventoryElem = root;
            inventoryCategoryTotals.updateAllCategoryTotals();
            expect(tab.querySelector('.mwi-category-total').textContent).toBe('7000');
        }
    );

    test('a selected tab with no icon falls back to the tile check', () => {
        const { root, tab } = drawLabelessTab('coin', null);
        badgeManagerMock.currentInventoryElem = root;
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(tab.querySelector('.mwi-category-total')).toBeNull();
    });

    test('a native tab click re-totals the newly shown panel without Inventory Sort', async () => {
        const { root, labels } = drawTabbedInventory();
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.innerHTML = '<svg><use href="/static/misc_sprite.svg#anything"></use></svg>';
        root.prepend(tab);
        badgeManagerMock.currentInventoryElem = root;
        inventoryCategoryTotals.initialize();

        // Keep the tiles' values as drawn: the mock render would reprice them from an empty book
        badgeManagerMock.renderAllBadges.mockImplementationOnce(async () => {});
        tab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        vi.advanceTimersByTime(300);
        await vi.runAllTimersAsync();

        expect(badgeManagerMock.invalidateCache).toHaveBeenCalled();
        expect(labels['Loots'].querySelector('.mwi-category-total').textContent).toBe('7000');
    });

    test('a click outside the inventory tabs does nothing, and disable() removes the listener', async () => {
        const { root } = drawTabbedInventory();
        const outside = document.createElement('button');
        outside.setAttribute('role', 'tab');
        document.body.appendChild(outside);
        badgeManagerMock.currentInventoryElem = root;
        inventoryCategoryTotals.initialize();

        outside.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        vi.advanceTimersByTime(300);
        expect(badgeManagerMock.invalidateCache).not.toHaveBeenCalled();

        inventoryCategoryTotals.disable();
        const inside = document.createElement('button');
        inside.setAttribute('role', 'tab');
        root.appendChild(inside);
        inside.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        vi.advanceTimersByTime(300);
        expect(badgeManagerMock.invalidateCache).not.toHaveBeenCalled();
    });

    test('skips Currencies by its coin icon, whatever language the label is in', () => {
        const { root, labels } = drawTabbedInventory();
        labels['Currencies'].querySelector('span').textContent = 'Monedas';
        badgeManagerMock.currentInventoryElem = root;

        inventoryCategoryTotals.updateAllCategoryTotals();

        expect(labels['Currencies'].querySelector('.mwi-category-total')).toBeNull();
    });

    test('recognizes currency tiles whose sprite id is on xlink:href alone', () => {
        const { root, labels } = drawTabbedInventory();
        labels['Currencies'].querySelector('span').textContent = 'Monedas';
        const use = labels['Currencies'].parentElement.querySelector('svg use');
        use.removeAttribute('href');
        use.setAttribute('xlink:href', '/static/items_sprite.svg#coin');
        badgeManagerMock.currentInventoryElem = root;

        inventoryCategoryTotals.updateAllCategoryTotals();

        expect(labels['Currencies'].querySelector('.mwi-category-total')).toBeNull();
    });
});

describe('unpriced items mark the total', () => {
    function drawCategory(tiles) {
        const inventory = document.createElement('div');
        const category = document.createElement('div');
        category.className = 'Inventory_itemGrid__20YAH';
        const label = document.createElement('div');
        label.className = 'Inventory_label';
        label.textContent = 'Loots';
        category.appendChild(label);
        for (const { value, expect: expectName } of tiles) {
            const item = document.createElement('div');
            item.className = 'Item_itemContainer';
            item.dataset.askValue = String(value);
            if (expectName) item.dataset.expectPrice = expectName;
            category.appendChild(item);
        }
        inventory.appendChild(category);
        document.body.appendChild(inventory);
        badgeManagerMock.currentInventoryElem = inventory;
        return label;
    }

    test('one unpriced item puts the mark on the figure and names the item in the hover', () => {
        const label = drawCategory([
            { value: 1000, expect: 'Cheese' },
            { value: 0, expect: 'Rare Thing' },
        ]);
        inventoryCategoryTotals.updateAllCategoryTotals();
        const span = label.querySelector('.mwi-category-total');
        expect(span.textContent).toBe('≥1000');
        expect(span.title).toContain('Rare Thing');
        expect(span.title).not.toContain('Cheese');
    });

    test('only priced items show no mark and no hover', () => {
        const label = drawCategory([
            { value: 1000, expect: 'Cheese' },
            { value: 500, expect: 'Milk' },
        ]);
        inventoryCategoryTotals.updateAllCategoryTotals();
        const span = label.querySelector('.mwi-category-total');
        expect(span.textContent).toBe('1500');
        expect(span.title).toBe('');
    });

    test('a deliberate 0 (no flag, as trainee gear) does not trigger the mark', () => {
        const label = drawCategory([{ value: 1000, expect: 'Cheese' }, { value: 0 }]);
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(label.querySelector('.mwi-category-total').textContent).toBe('1000');
    });

    test('the hover lists ten names and counts the rest', () => {
        const tiles = [{ value: 1000, expect: 'Cheese' }];
        for (let i = 1; i <= 13; i++) tiles.push({ value: 0, expect: `Thing ${i}` });
        const label = drawCategory(tiles);
        inventoryCategoryTotals.updateAllCategoryTotals();
        const title = label.querySelector('.mwi-category-total').title;
        expect(title).toContain('Thing 10');
        expect(title).not.toContain('Thing 11');
        expect(title).toContain('and 3 more');
    });
});

describe('the sorted side', () => {
    test('clearing it re-totals on the unsorted side, and disable() stops listening', async () => {
        document.body.innerHTML = `
            <div class="Inventory_items__x"><div class="Inventory_itemGrid__x">
                <div class="Inventory_label__x">Food</div>
                <div class="Item_itemContainer__x" data-ask-value="900" data-bid-value="500"></div>
            </div></div>`;
        badgeManagerMock.currentInventoryElem = document.querySelector('[class*="Inventory_items"]');
        sortMock.currentMode = 'bid';
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.updateAllCategoryTotals();
        const total = () => document.querySelector('.mwi-category-total')?.textContent;
        expect(total()).toBe('500');

        // Inventory Sort turned off
        sortMock.currentMode = 'none';
        for (const fn of sortMock.modeListeners) fn('none');
        await vi.advanceTimersByTimeAsync(1);
        expect(total()).toBe('900');

        inventoryCategoryTotals.disable();
        expect(sortMock.modeListeners.size).toBe(0);
    });
});

describe('freshness against a moved market price', () => {
    function oneCategory(askValue) {
        const inventory = document.createElement('div');
        const category = document.createElement('div');
        category.className = 'Inventory_itemGrid__20YAH';
        const label = document.createElement('div');
        label.className = 'Inventory_label';
        label.textContent = 'Food';
        const item = document.createElement('div');
        item.className = 'Item_itemContainer';
        item.dataset.hrid = '/items/cheese';
        item.dataset.askValue = String(askValue);
        category.append(label, item);
        inventory.appendChild(category);
        document.body.appendChild(inventory);
        badgeManagerMock.currentInventoryElem = inventory;
        return label;
    }

    afterEach(() => {
        sortMock.isInitialized = false;
    });

    test('with Inventory Sort and the price badges off, a price move reprices the label', async () => {
        const label = oneCategory(1000);
        inventoryCategoryTotals.initialize();
        inventoryCategoryTotals.updateAllCategoryTotals();
        expect(label.textContent).toContain('1000');

        badgeManagerMock.prices.set('/items/cheese', 400);
        for (const fn of market.listeners) fn({ full: false, keys: new Set(['/items/cheese:0']) });
        await vi.advanceTimersByTimeAsync(600);

        expect(label.textContent).toContain('400');
    });

    test('a burst that moved nothing, or one Inventory Sort will answer, renders nothing here', async () => {
        oneCategory(1000);
        inventoryCategoryTotals.initialize();
        for (const fn of market.listeners) fn({ full: false, keys: new Set() });
        await vi.advanceTimersByTimeAsync(600);
        sortMock.isInitialized = true;
        for (const fn of market.listeners) fn({ full: true });
        await vi.advanceTimersByTimeAsync(600);
        expect(badgeManagerMock.renderAllBadges).not.toHaveBeenCalled();
    });

    test('disable() removes the market listener', () => {
        inventoryCategoryTotals.initialize();
        expect(market.listeners.size).toBe(1);
        inventoryCategoryTotals.disable();
        expect(market.listeners.size).toBe(0);
    });
});
