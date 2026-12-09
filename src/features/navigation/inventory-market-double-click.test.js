/** @vitest-environment happy-dom */
/**
 * Inventory double-click to Marketplace, driven through the real document listener with real dblclick events.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    enabled: true,
    goTo: vi.fn(),
    items: {
        '/items/cheese': { hrid: '/items/cheese', isTradable: true },
        '/items/bound_ring': { hrid: '/items/bound_ring', isTradable: false },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => state.enabled, onSettingChange: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => state.items[hrid] || null,
        getInitClientData: () => ({ itemDetailMap: state.items }),
        getInventory: () => [],
    },
}));

const { default: feature } = await import('./inventory-market-double-click.js');

const SVG = 'http://www.w3.org/2000/svg';

/**
 * @param {string} hrid - Item hrid
 * @param {{container?: string, level?: string, xlink?: boolean}} [opts]
 * @returns {HTMLElement} The tile
 */
function tile(slug, { container = 'Inventory_items__1', level = '', xlink = false } = {}) {
    const root = document.createElement('div');
    root.className = container;
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    const svg = document.createElementNS(SVG, 'svg');
    const use = document.createElementNS(SVG, 'use');
    use.setAttribute(xlink ? 'xlink:href' : 'href', `/static/items_sprite.svg#${slug}`);
    svg.appendChild(use);
    el.appendChild(svg);
    if (level) {
        const badge = document.createElement('div');
        badge.className = 'Item_enhancementLevel__y';
        badge.textContent = level;
        el.appendChild(badge);
    }
    root.appendChild(el);
    document.body.appendChild(root);
    return el;
}

function dbl(target, init = {}) {
    const event = new MouseEvent('dblclick', { bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(event);
    return event;
}

beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    // The game object is found by walking the React root's fiber tree
    const root = document.createElement('div');
    root.id = 'root';
    root._reactRootContainer = { current: { stateNode: { handleGoToMarketplace: state.goTo } } };
    document.body.appendChild(root);
    state.enabled = true;
    state.goTo.mockClear();
    feature.initialize();
});

afterEach(() => {
    feature.disable();
    vi.useRealTimers();
});

describe('inventory double-click to marketplace', () => {
    test('a tradable inventory item opens its marketplace page at its enhancement level', () => {
        const el = tile('cheese', { level: '+5', xlink: true });
        const event = dbl(el);
        expect(state.goTo).toHaveBeenCalledWith('/items/cheese', 5);
        expect(event.defaultPrevented).toBe(true);
    });

    test('an untradable item does not navigate', () => {
        dbl(tile('bound_ring'));
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test('an item inside a modal is ignored', () => {
        const el = tile('cheese');
        const modal = document.createElement('div');
        modal.className = 'Modal_modalContainer__z';
        el.closest('[class*="Inventory_items"]').after(modal);
        modal.appendChild(el.closest('[class*="Inventory_items"]'));
        dbl(el);
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test('a double-click on the item menu, even inside a tile, is ignored', () => {
        const el = tile('cheese');
        const menu = document.createElement('div');
        menu.className = 'Item_actionMenu__m';
        const button = document.createElement('button');
        menu.appendChild(button);
        el.appendChild(menu);
        dbl(button);
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test('a tile outside the inventory panel is ignored', () => {
        dbl(tile('cheese', { container: 'MarketplacePanel_marketItems__1' }));
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test.each(['altKey', 'ctrlKey', 'shiftKey', 'metaKey'])('%s held is ignored', (key) => {
        dbl(tile('cheese'), { [key]: true });
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test('setting off is ignored, and disable removes the listener', () => {
        const el = tile('cheese');
        state.enabled = false;
        dbl(el);
        expect(state.goTo).not.toHaveBeenCalled();
        state.enabled = true;
        feature.disable();
        dbl(el);
        expect(state.goTo).not.toHaveBeenCalled();
    });

    test('the item menu is closed with Escape only if it stayed open', () => {
        const keys = [];
        document.addEventListener('keydown', (e) => keys.push(e.key));
        dbl(tile('cheese'));
        vi.runAllTimers();
        expect(keys).toEqual([]);

        const menu = document.createElement('div');
        menu.className = 'Item_actionMenu__q';
        document.body.appendChild(menu);
        dbl(tile('cheese'));
        vi.runAllTimers();
        expect(keys).toEqual(['Escape']);
    });
});
