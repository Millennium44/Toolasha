/**
 * @vitest-environment happy-dom
 *
 * The marketplace item tile badge shows how many of that item the current
 * character owns. The marketplace panel is not scoped to any one character,
 * so a browser running several characters in the same tab (1 main + 3
 * ironcow, say) that leaves the panel open across a character switch used to
 * keep showing the previous character's counts: the module only listened for
 * `items_updated`, and a character switch fires `character_switched` (before
 * the new character's inventory has even loaded) and `character_initialized`
 * (once it has) — neither of which is `items_updated`. The tile itself is
 * already on screen, so no childList mutation happens either.
 *
 * This drives the module purely through a `character_initialized` event with
 * a different inventory behind it, proving the badge refreshes.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const bus = vi.hoisted(() => ({ handlers: {} }));
const state = vi.hoisted(() => ({ inventory: [], equipment: new Map(), includeEquipped: false }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            key === 'market_visibleItemCount' ||
            (key === 'market_visibleItemCountIncludeEquipped' && state.includeEquipped),
        getSettingValue: (key, fallback) => fallback,
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getEquipment: () => state.equipment,
        on: (event, handler) => {
            (bus.handlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            bus.handlers[event] = (bus.handlers[event] || []).filter((h) => h !== handler);
        },
        emit: (event, payload) => {
            for (const handler of bus.handlers[event] || []) handler(payload);
        },
    },
}));

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
        // Mirrors the real DOMObserver.onReady in its already-attached steady state
        onReady: (name, callback) => {
            callback();
            return () => {};
        },
    },
}));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('item count display — refresh on character switch', () => {
    let itemCountDisplay;
    let tile;

    beforeEach(async () => {
        vi.resetModules();
        bus.handlers = {};
        document.body.innerHTML = '';

        state.inventory = [{ itemHrid: '/items/sword', itemLocationHrid: '/item_locations/inventory', count: 2 }];

        const container = document.createElement('div');
        container.className = 'MarketplacePanel_marketItems';
        tile = document.createElement('div');
        tile.className = 'Item_clickable';
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        const use = document.createElementNS(svgNS, 'use');
        use.setAttribute('href', 'items_sprite.svg#sword');
        svg.appendChild(use);
        tile.appendChild(svg);
        container.appendChild(tile);
        document.body.appendChild(container);

        ({ default: itemCountDisplay } = await import('./item-count-display.js'));
        itemCountDisplay.initialize();
    });

    afterEach(() => {
        itemCountDisplay.disable();
        document.body.innerHTML = '';
    });

    test("shows the current character's count on the tile", () => {
        expect(tile.querySelector('.mwi-item-count')?.textContent).toBe('2');
    });

    test('refreshes after switching to a character with a different inventory', async () => {
        // A different character's data lands — the marketplace tile itself
        // (and the DOM around it) is untouched, only the inventory data changes.
        state.inventory = [{ itemHrid: '/items/sword', itemLocationHrid: '/item_locations/inventory', count: 9 }];
        bus.handlers['character_initialized']?.forEach((h) => h({}));

        await wait(350);

        expect(tile.querySelector('.mwi-item-count')?.textContent).toBe('9');
    });
});

describe('item count display — counts per enhancement level', () => {
    const INV = '/item_locations/inventory';
    let itemCountDisplay;

    /** A tile for `sword`, with an optional "+N" badge */
    function tileFor(badge = '') {
        const tile = document.createElement('div');
        tile.className = 'Item_clickable';
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        const use = document.createElementNS(svgNS, 'use');
        use.setAttribute('href', 'items_sprite.svg#sword');
        svg.appendChild(use);
        tile.appendChild(svg);
        if (badge) {
            const el = document.createElement('div');
            el.className = 'Item_enhancementLevel__x';
            el.textContent = badge;
            tile.appendChild(el);
        }
        return tile;
    }

    beforeEach(async () => {
        vi.resetModules();
        bus.handlers = {};
        document.body.innerHTML = '';
        ({ default: itemCountDisplay } = await import('./item-count-display.js'));
    });

    test('a +5 sword does not un-dim the plain sword tile', () => {
        state.inventory = [{ itemHrid: '/items/sword', itemLocationHrid: INV, count: 1, enhancementLevel: 5 }];
        const tile = tileFor();
        itemCountDisplay.updateSingleItem(tile, itemCountDisplay.buildItemCountMap());

        expect(tile.style.opacity).toBe('0.25');
        expect(tile.querySelector('.mwi-item-count').textContent).toBe('');
    });

    test('an equipped +5 counts for the +5 tile only', () => {
        state.includeEquipped = true;
        state.equipment = new Map([['/item_locations/main_hand', { itemHrid: '/items/sword', enhancementLevel: 5 }]]);
        state.inventory = [];
        const map = itemCountDisplay.buildItemCountMap();
        const plain = tileFor();
        const plus5 = tileFor('+5');
        itemCountDisplay.updateSingleItem(plain, map);
        itemCountDisplay.updateSingleItem(plus5, map);
        state.includeEquipped = false;
        state.equipment = new Map();

        expect(plain.querySelector('.mwi-item-count').textContent).toBe('');
        expect(plus5.querySelector('.mwi-item-count').textContent).toBe('1');
    });

    test('stacks at one level are summed and other levels stay out of the count', () => {
        state.inventory = [
            { itemHrid: '/items/sword', itemLocationHrid: INV, count: 2, enhancementLevel: 0 },
            { itemHrid: '/items/sword', itemLocationHrid: INV, count: 1 },
            { itemHrid: '/items/sword', itemLocationHrid: INV, count: 3, enhancementLevel: 5 },
            { itemHrid: '/items/sword', itemLocationHrid: '/item_locations/main_hand', count: 1 },
        ];
        const map = itemCountDisplay.buildItemCountMap();
        const plain = tileFor();
        const plus5 = tileFor('+5');
        itemCountDisplay.updateSingleItem(plain, map);
        itemCountDisplay.updateSingleItem(plus5, map);

        expect(plain.querySelector('.mwi-item-count').textContent).toBe('3');
        expect(plus5.querySelector('.mwi-item-count').textContent).toBe('3');
        expect(plus5.style.opacity).toBe('1.0');
    });
});
