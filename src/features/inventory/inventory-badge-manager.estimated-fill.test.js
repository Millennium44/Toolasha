/** @vitest-environment happy-dom */
/**
 * Inventory badges: an item with only one side of the order book is filled from the game's value
 * map, as net worth does (reconcileBook), and carries the estimated (partial) mark. An item with no
 * book and no value stays unpriced.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initData: null,
    inventory: [],
    priceBatch: new Map(),
    settings: {},
    pathCalls: new Map(),
    craftPriceCalls: 0,
    evCalls: 0,
    batchCalls: 0,
    value: 700,
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] ?? false,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        isFeatureEnabled: () => true,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    marketValueFor: () => mocks.value,
    believableValueFor: () => mocks.value,
    reconcileBook: (ask, bid) => {
        const value = mocks.value;
        return {
            ask: ask ?? value,
            bid: bid ?? value,
            askSource: ask ? 'book' : value === null ? null : 'value',
            bidSource: bid ? 'book' : value === null ? null : 'value',
        };
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPricesBatch: () => {
            mocks.batchCalls++;
            return mocks.priceBatch;
        },
        getPrice: () => null,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getInventory: () => mocks.inventory,
        getCurrentCharacterId: () => 'char-1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: (hrid, level) => {
        const key = `${hrid}:${level}`;
        mocks.pathCalls.set(key, (mocks.pathCalls.get(key) || 0) + 1);
        // The shield has no usable path at all (an item nothing prices the inputs of)
        if (hrid === '/items/broken_shield') return null;
        return { optimalStrategy: { totalCost: 1000 * level }, inputsPartial: hrid === '/items/floor_shield' };
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({ enhancingLevel: 100 }) }));
vi.mock('../networth/networth-cache-validation.js', () => ({ validateNetworthCache: () => {} }));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        isInitialized: true,
        calculateExpectedValue: () => {
            mocks.evCalls++;
            return { expectedValue: 500 };
        },
    },
}));
// What net worth carries an unenhanced item at with no market price: nothing here (see the craft-cost suite)
vi.mock('../networth/networth-calculator.js', () => ({
    networthBaseValue: () => ({ price: 0, partial: false }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => {
        mocks.craftPriceCalls++;
        return 10;
    },
}));
vi.mock('../../utils/dungeon-keys.js', () => ({ DUNGEON_CHEST_CHEST_KEYS: {} }));
vi.mock('../../utils/token-valuation.js', () => ({
    DUNGEON_TOKEN_HRIDS: new Set(),
    calculateDungeonTokenValue: () => null,
    LABYRINTH_VALUED_HRIDS: new Set(),
    calculateLabyrinthItemValue: () => null,
}));
vi.mock('../../utils/guild-credit-pricing.js', () => ({ buildGoldPerCredit: () => ({}) }));
vi.mock('../../utils/key-cost.js', () => ({ getKeyUnitCost: () => 0 }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/background-work.js', () => ({ yieldToEventLoop: () => Promise.resolve() }));

const { default: inventoryBadgeManager } = await import('./inventory-badge-manager.js');
const { default: networthCache } = await import('../networth/networth-cache.js');

const INV = '/item_locations/inventory';

/**
 * An inventory tile the way the game draws one: icon sprite, count, and an enhancement level when nonzero.
 * @param {string} hrid
 * @param {number} count
 * @param {number} level
 * @returns {HTMLElement}
 */
function tile(hrid, count, level = 0) {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x';
    const inner = document.createElement('div');
    inner.className = 'Item_item__x';
    el.appendChild(inner);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('xlink:href', `/static/media/items_sprite.svg#${hrid.slice('/items/'.length)}`);
    svg.appendChild(use);
    inner.appendChild(svg);
    const countEl = document.createElement('div');
    countEl.className = 'Item_count__x';
    countEl.textContent = String(count);
    inner.appendChild(countEl);
    const enh = document.createElement('div');
    enh.className = 'Item_enhancementLevel__x';
    enh.textContent = level > 0 ? `+${level}` : '';
    inner.appendChild(enh);
    return el;
}

let tiles;

function setup(items) {
    const itemDetailMap = {};
    const inventory = [];
    const priceBatch = new Map();
    tiles = [];
    for (const [hrid, count, price] of items) {
        itemDetailMap[hrid] = { name: hrid.slice(7) };
        inventory.push({ itemHrid: hrid, itemLocationHrid: INV, count, enhancementLevel: 0 });
        tiles.push(tile(hrid, count, 0));
        if (price) priceBatch.set(`${hrid}:0`, price);
    }
    mocks.initData = { itemDetailMap, actionDetailMap: {} };
    mocks.inventory = inventory;
    mocks.priceBatch = priceBatch;
    mocks.settings = {};
    networthCache.clear();
    const inv = document.createElement('div');
    inv.className = 'Inventory_items__x';
    const grid = document.createElement('div');
    grid.className = 'Inventory_itemGrid__x';
    tiles.forEach((t) => grid.appendChild(t));
    inv.appendChild(grid);
    document.body.innerHTML = '';
    document.body.appendChild(inv);
    inventoryBadgeManager.currentInventoryElem = inv;
    inventoryBadgeManager.providers.clear();
    inventoryBadgeManager.invalidateCache();
    inventoryBadgeManager.lastCalculationTime = 0;
    inventoryBadgeManager.lastRenderTime = 0;
    inventoryBadgeManager.isRendering = false;
    inventoryBadgeManager.isCalculating = false;
    inventoryBadgeManager.rerenderRequested = false;
}

async function pass() {
    inventoryBadgeManager.invalidateCache();
    inventoryBadgeManager.lastCalculationTime = 0;
    inventoryBadgeManager.lastRenderTime = 0;
    await inventoryBadgeManager.renderAllBadges();
}

beforeEach(() => {
    mocks.value = 700;
    setup([
        ['/items/ask_only', 3, { ask: 1000, bid: null }],
        ['/items/bid_only', 2, { ask: null, bid: 400 }],
        ['/items/both', 5, { ask: 1000, bid: 900 }],
    ]);
});

describe('a one-sided order book', () => {
    test('the empty side is filled from the value map and the tile is marked estimated', async () => {
        await pass();
        const askOnly = tiles[0];
        expect(Number(askOnly.dataset.askPrice)).toBe(1000);
        expect(Number(askOnly.dataset.bidPrice)).toBe(700);
        expect(Number(askOnly.dataset.bidValue)).toBe(2100);
        expect(askOnly.dataset.partialValue).toBe('ask_only');
        const bidOnly = tiles[1];
        expect(Number(bidOnly.dataset.askPrice)).toBe(700);
        expect(Number(bidOnly.dataset.bidPrice)).toBe(400);
        expect(bidOnly.dataset.partialValue).toBe('bid_only');
    });

    test('a two-sided book is untouched and unmarked', async () => {
        await pass();
        expect(Number(tiles[2].dataset.askPrice)).toBe(1000);
        expect(Number(tiles[2].dataset.bidPrice)).toBe(900);
        expect(tiles[2].dataset.partialValue).toBeUndefined();
    });

    test('a mark from an earlier pass is cleared once the book has both sides', async () => {
        await pass();
        mocks.priceBatch.set('/items/ask_only:0', { ask: 1000, bid: 800 });
        await pass();
        expect(Number(tiles[0].dataset.bidPrice)).toBe(800);
        expect(tiles[0].dataset.partialValue).toBeUndefined();
    });
});

describe('no book and no value', () => {
    test('stays unpriced and flagged, never a filled zero', async () => {
        mocks.value = null;
        setup([['/items/nothing', 4, null]]);
        await pass();
        expect(Number(tiles[0].dataset.askValue)).toBe(0);
        expect(tiles[0].dataset.partialValue).toBeUndefined();
        expect(tiles[0].dataset.expectPrice).toBe('nothing');
    });

    test('a one-sided book with no value keeps its single side, unmarked', async () => {
        mocks.value = null;
        setup([['/items/ask_only', 3, { ask: 1000, bid: null }]]);
        await pass();
        expect(Number(tiles[0].dataset.askPrice)).toBe(1000);
        expect(Number(tiles[0].dataset.bidPrice)).toBe(0);
        expect(tiles[0].dataset.partialValue).toBeUndefined();
    });
});

describe('an enhancement cost that is a floor', () => {
    const FLOOR = '/items/floor_shield';
    const WHOLE = '/items/whole_shield';

    beforeEach(() => {
        mocks.value = null;
        setup([
            [FLOOR, 1, null],
            [WHOLE, 1, null],
        ]);
        for (const hrid of [FLOOR, WHOLE]) {
            mocks.initData.itemDetailMap[hrid].equipmentDetail = { type: '/equipment_types/off_hand' };
        }
        mocks.inventory.forEach((item) => (item.enhancementLevel = 14));
        document
            .querySelectorAll('[class*="Item_enhancementLevel"]')
            .forEach((element) => (element.textContent = '+14'));
    });

    test.each([
        ['nothing lists the piece', {}],
        ['the high-level cost setting prices it', { networth_highEnhancementUseCost: true }],
    ])('marks the tile when %s, from a fresh path and from the shared cache', async (_name, settings) => {
        mocks.settings = settings;
        for (let round = 0; round < 2; round++) {
            await pass();
            expect(Number(tiles[0].dataset.askValue)).toBe(14000);
            expect(tiles[0].dataset.partialValue).toBe('floor_shield');
            expect(Number(tiles[1].dataset.askValue)).toBe(14000);
            expect(tiles[1].dataset.partialValue).toBeUndefined();
        }
    });

    test('leaves a piece both sides of the book price unmarked', async () => {
        mocks.priceBatch.set(`${FLOOR}:14`, { ask: 9000, bid: 8000 });
        await pass();
        expect(Number(tiles[0].dataset.askValue)).toBe(9000);
        expect(tiles[0].dataset.partialValue).toBeUndefined();
    });
});
