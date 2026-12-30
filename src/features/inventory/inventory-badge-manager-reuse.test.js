/** @vitest-environment happy-dom */
/**
 * Inventory Badge Manager: a pass reuses the prices the last one wrote when nothing they were read
 * from has moved.
 *
 * One items_updated used to buy two full pricing passes (custom tabs forces one from its layout
 * pass, then Inventory Sort, the badge prices and the category totals ask for another), and an item
 * popper bought two more (one on open, one on close) though neither moves a price. A tile the last
 * pass priced, still showing the same sprite, count and level, priced from the same market version,
 * settings, inventory, value map and container values, keeps its figures; anything else is priced.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initData: null,
    inventory: [],
    priceBatch: new Map(),
    settings: {},
    priceVersion: 1,
    evGeneration: 0,
    dataListeners: {},
    anySetting: null,
    settingsLoaded: null,
    valuesEpoch: 0,
    customVersion: 0,
    popper: null,
    evReady: true,
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] ?? false,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        isFeatureEnabled: (key) => mocks.settings[key] ?? true,
        onSettingChange: () => () => {},
        onSettingsLoaded: (cb) => {
            mocks.settingsLoaded = cb;
            return () => {
                mocks.settingsLoaded = null;
            };
        },
        onAnySettingChange: (cb) => {
            mocks.anySetting = cb;
            return () => {
                mocks.anySetting = null;
            };
        },
    },
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    marketValueFor: () => null,
    believableValueFor: () => null,
    getMarketValuesEpoch: () => mocks.valuesEpoch,
    reconcileBook: (ask, bid) => ({ ask, bid }),
}));
vi.mock('../settings/custom-price-overrides.js', () => ({ getCustomPriceVersion: () => mocks.customVersion }));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPricesBatch: () => mocks.priceBatch,
        getPrice: () => null,
        get priceVersion() {
            return mocks.priceVersion;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getInventory: () => mocks.inventory,
        getCurrentCharacterId: () => 'char-1',
        on: (event, cb) => {
            mocks.dataListeners[event] = cb;
        },
        off: (event, cb) => {
            if (mocks.dataListeners[event] === cb) delete mocks.dataListeners[event];
        },
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: (hrid, level) => ({ optimalStrategy: { totalCost: 1000 * level } }),
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({ enhancingLevel: 100 }) }));
vi.mock('../networth/networth-cache-validation.js', () => ({ validateNetworthCache: () => {} }));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return mocks.evReady;
        },
        get generation() {
            return mocks.evGeneration;
        },
        calculateExpectedValue: () => ({ expectedValue: 500 }),
    },
}));
// What net worth carries an unenhanced item at with no market price: nothing here (see the craft-cost suite)
vi.mock('../networth/networth-calculator.js', () => ({
    networthBaseValue: () => ({ price: 0, partial: false }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 10,
}));
vi.mock('../../utils/number-parser.js', () => ({
    parseItemCount: (text) => {
        const [, digits, suffix] = String(text).match(/^\s*([\d.]+)\s*([kmbt])?/i) ?? [];
        return Math.floor(Number(digits || 0) * ({ k: 1e3, m: 1e6, b: 1e9, t: 1e12 }[suffix?.toLowerCase()] ?? 1));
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
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: (_target, cb) => {
        mocks.popper = cb;
        return () => {};
    },
}));
vi.mock('../../utils/background-work.js', () => ({ yieldToEventLoop: () => Promise.resolve() }));

const { default: inventoryBadgeManager } = await import('./inventory-badge-manager.js');
const { default: networthCache } = await import('../networth/networth-cache.js');

const INV = '/item_locations/inventory';

/**
 * An inventory tile the way the game draws one: icon sprite, count, and an enhancement level.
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
let grid;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 30, 12, 0, 0));
    const itemDetailMap = {};
    const inventory = [];
    const priceBatch = new Map();
    tiles = [];
    const add = (hrid, count, level, details, price) => {
        itemDetailMap[hrid] = { name: hrid.slice(7), ...details };
        inventory.push({ itemHrid: hrid, itemLocationHrid: INV, count, enhancementLevel: level });
        tiles.push(tile(hrid, count, level));
        if (price) priceBatch.set(`${hrid}:${level}`, price);
    };
    // Three tiles of one +15 piece (a stack listed once), a chest, an unpriced resource, priced ones
    for (let i = 0; i < 3; i++)
        add('/items/holy_sword', 1, 15, { equipmentDetail: { type: '/equipment_types/main_hand' } });
    inventory.splice(-2, 2);
    add('/items/purple_chest', 3, 0, { isOpenable: true }, null);
    add('/items/unpriced_thing', 4, 0, {}, null);
    for (let i = 0; i < 6; i++) add(`/items/res_${i}`, 10 + i, 0, {}, { ask: 100 + i, bid: 90 + i });

    mocks.initData = { itemDetailMap, actionDetailMap: {} };
    mocks.inventory = inventory;
    mocks.priceBatch = priceBatch;
    mocks.settings = { networth_highEnhancementUseCost: true, networth_highEnhancementMinLevel: 13 };
    mocks.priceVersion = 1;
    mocks.evGeneration = 0;
    mocks.valuesEpoch = 0;
    mocks.customVersion = 0;
    mocks.evReady = true;
    networthCache.clear();

    const inv = document.createElement('div');
    inv.className = 'Inventory_items__x';
    grid = document.createElement('div');
    grid.className = 'Inventory_itemGrid__x';
    tiles.forEach((t) => grid.appendChild(t));
    inv.appendChild(grid);
    document.body.replaceChildren(inv);
    inventoryBadgeManager.initialize();
    inventoryBadgeManager.currentInventoryElem = inv;
    inventoryBadgeManager._lastPricing = null;
    // The lookup a previous test built is not this test's inventory
    inventoryBadgeManager.invalidateCache();
    inventoryBadgeManager.lastCalculationTime = 0;
    inventoryBadgeManager.lastRenderTime = 0;
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

/** Run one pricing pass past the cooldown, the way custom tabs forces one; count the tiles priced */
async function pricedTiles() {
    const spy = vi.spyOn(inventoryBadgeManager, 'getItemHridFromContainer');
    inventoryBadgeManager.lastCalculationTime = 0;
    await inventoryBadgeManager.calculatePricesForAllItems();
    const n = spy.mock.calls.length;
    spy.mockRestore();
    return n;
}

describe('a pass over unchanged inputs', () => {
    test('a forced pass right after a full one (custom tabs after the sort) prices no tile', async () => {
        expect(await pricedTiles()).toBe(tiles.length);
        const before = tiles.map((t) => ({ ...t.dataset }));
        expect(await pricedTiles()).toBe(0);
        // Every figure the first pass wrote stands
        expect(tiles.map((t) => ({ ...t.dataset }))).toEqual(before);
        expect(tiles[0].dataset.askValue).toBe('15000');
    });

    test('an items_updated that moved no stack prices no tile', async () => {
        await pricedTiles();
        mocks.dataListeners.items_updated();
        expect(await pricedTiles()).toBe(0);
    });

    test('an items_updated prices only the stacks that changed, by exact count', async () => {
        // res_0 is a big stack: the tile text a player sees is cut ("100K") and does not move when it grows
        const cut = tiles[5];
        cut.querySelector('[class*="Item_count"]').textContent = '100K';
        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/res_0' ? { ...item, count: 100_000 } : item
        );
        await pricedTiles();
        expect(cut.dataset.askValue).toBe(String(100 * 100_000));

        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/res_0' ? { ...item, count: 100_500 } : item
        );
        mocks.dataListeners.items_updated();
        expect(await pricedTiles()).toBe(1);
        expect(cut.dataset.askValue).toBe(String(100 * 100_500));
        expect(await pricedTiles()).toBe(0);
    });

    test('a stack sold to nothing, or a new enhancement level, is priced again', async () => {
        await pricedTiles();
        mocks.inventory = mocks.inventory.filter((item) => item.itemHrid !== '/items/res_1');
        mocks.dataListeners.items_updated();
        expect(await pricedTiles()).toBe(1);

        // The +15 piece becomes a +16 (the tile is redrawn by the game with the new level)
        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/holy_sword' ? { ...item, enhancementLevel: 16 } : item
        );
        tiles[0].querySelector('[class*="Item_enhancementLevel"]').textContent = '+16';
        mocks.dataListeners.items_updated();
        expect(await pricedTiles()).toBeGreaterThanOrEqual(1);
        expect(tiles[0].dataset.askValue).toBe(String(16000));
    });

    test('an items_updated invalidation keeps the badge mark of a tile it did not reprice', async () => {
        await pricedTiles();
        for (const t of tiles) inventoryBadgeManager.processedItems.add(t);
        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/res_0' ? { ...item, count: item.count + 1 } : item
        );
        mocks.dataListeners.items_updated();
        inventoryBadgeManager.invalidateInventoryLookup();
        expect(await pricedTiles()).toBe(1);
        expect(inventoryBadgeManager.processedItems.has(tiles[5])).toBe(false);
        expect(inventoryBadgeManager.processedItems.has(tiles[6])).toBe(true);
    });

    test('a price refresh and a pricing-mode change still price every tile after an items_updated', async () => {
        await pricedTiles();
        mocks.dataListeners.items_updated();
        mocks.priceVersion += 1;
        expect(await pricedTiles()).toBe(tiles.length);
        mocks.dataListeners.items_updated();
        mocks.settings.networth_pricingMode = 'bid';
        mocks.anySetting('networth_pricingMode', 'bid');
        expect(await pricedTiles()).toBe(tiles.length);
    });

    test('a pass right after an items_updated matches tiles against the new inventory', async () => {
        await pricedTiles();
        // The stack grows; the layout pass reacting to it runs before anything calls invalidateCache()
        mocks.inventory = mocks.inventory.map((item) =>
            item.itemHrid === '/items/holy_sword' ? { ...item, count: 2 } : item
        );
        for (const t of tiles.slice(0, 3)) t.querySelector('[class*="Item_count"]').textContent = '2';
        mocks.dataListeners.items_updated?.();
        await pricedTiles();
        expect(tiles[0].dataset.askValue).toBe(String(2 * 15000));
    });

    test('a tile whose count changed, or that React replaced, is priced; the rest are reused', async () => {
        await pricedTiles();
        tiles[4].querySelector('[class*="Item_count"]').textContent = '99';
        const replacement = tile('/items/res_3', 13, 0);
        grid.replaceChild(replacement, tiles[7]);
        expect(await pricedTiles()).toBe(2);
        expect(replacement.dataset.askValue).toBe(String(103 * 13));
    });

    test('a moved price, any setting, a reprice or new container values price every tile', async () => {
        await pricedTiles();
        mocks.priceVersion += 1;
        expect(await pricedTiles()).toBe(tiles.length);

        mocks.anySetting('invSort_netOfTax', true);
        expect(await pricedTiles()).toBe(tiles.length);

        // The game's value map reprices through its own forced pass
        const spy = vi.spyOn(inventoryBadgeManager, 'getItemHridFromContainer');
        inventoryBadgeManager.lastRenderTime = 0;
        mocks.dataListeners.market_item_values_updated();
        await vi.advanceTimersByTimeAsync(0);
        expect(spy.mock.calls.length).toBe(tiles.length);
        spy.mockRestore();

        mocks.evGeneration += 1;
        expect(await pricedTiles()).toBe(tiles.length);
        expect(await pricedTiles()).toBe(0);
    });

    test.each([
        [
            'a settings load (sync pull, import, copy, mirror restore), which fires no any-setting event',
            () => mocks.settingsLoaded(),
        ],
        ['a pricing setting that changed under a settings load', () => (mocks.settings.networth_pricingMode = 'bid')],
        ['the net-worth +N valuation setting', () => (mocks.settings.networth_highEnhancementUseCost = false)],
        ['the +N minimum level setting', () => (mocks.settings.networth_highEnhancementMinLevel = 15)],
        ['the base-item crafting setting', () => (mocks.settings.enhanceSim_baseItemCraftingCost = false)],
        ['the Iron Cow valuation setting', () => (mocks.settings.profitCalc_ironCowValuation = 'vendor')],
        ['the game value map swapping silently', () => (mocks.valuesEpoch += 1)],
        [
            'a custom price edit, which moves its own version without a market notification',
            () => (mocks.customVersion += 1),
        ],
    ])('%s prices every tile again', async (_name, move) => {
        await pricedTiles();
        move();
        expect(await pricedTiles()).toBe(tiles.length);
        expect(await pricedTiles()).toBe(0);
    });

    test('past the backstop every tile is priced again', async () => {
        await pricedTiles();
        vi.advanceTimersByTime(29_000);
        expect(await pricedTiles()).toBe(0);
        vi.advanceTimersByTime(2_000);
        expect(await pricedTiles()).toBe(tiles.length);
    });

    test('a pass that failed leaves nothing to reuse', async () => {
        await pricedTiles();
        mocks.priceVersion += 1;
        const spy = vi.spyOn(inventoryBadgeManager, 'enhancementCostFor').mockImplementation(() => {
            throw new Error('boom');
        });
        await expect(inventoryBadgeManager.calculatePricesForAllItems(true)).rejects.toThrow('boom');
        spy.mockRestore();
        expect(await pricedTiles()).toBe(tiles.length);
    });

    test('a pass that priced nothing (game data not in yet) leaves nothing to reuse', async () => {
        await pricedTiles();
        mocks.priceVersion += 1;
        const held = mocks.initData;
        mocks.initData = null;
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await pricedTiles()).toBe(0);
        mocks.initData = held;
        // The tiles still carry the old version's values: every one is priced
        expect(await pricedTiles()).toBe(tiles.length);
    });

    test('a market without a version is never trusted', async () => {
        await pricedTiles();
        mocks.priceVersion = undefined;
        expect(await pricedTiles()).toBe(tiles.length);
        expect(await pricedTiles()).toBe(tiles.length);
    });
});

describe('item popper', () => {
    test('an open and a close together are one render, and it prices nothing', async () => {
        await pricedTiles();
        const render = vi.spyOn(inventoryBadgeManager, 'renderAllBadges');
        const priced = vi.spyOn(inventoryBadgeManager, 'getItemHridFromContainer');
        const popper = document.createElement('div');
        popper.className = 'MuiTooltip-popperInteractive';
        mocks.popper([{ addedNodes: [popper], removedNodes: [] }]);
        mocks.popper([{ addedNodes: [], removedNodes: [popper] }]);
        inventoryBadgeManager.lastRenderTime = 0;
        await vi.advanceTimersByTimeAsync(60);
        expect(render).toHaveBeenCalledTimes(1);
        expect(priced).not.toHaveBeenCalled();
    });

    test('the render waits for the close to settle, counting from the last event', async () => {
        await pricedTiles();
        const render = vi.spyOn(inventoryBadgeManager, 'renderAllBadges');
        const popper = document.createElement('div');
        popper.className = 'MuiTooltip-popperInteractive';
        mocks.popper([{ addedNodes: [popper], removedNodes: [] }]);
        await vi.advanceTimersByTimeAsync(40);
        mocks.popper([{ addedNodes: [], removedNodes: [popper] }]);
        // 70 ms after the open, 30 ms after the close: the open's own timer would have fired by now
        await vi.advanceTimersByTimeAsync(30);
        expect(render).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(25);
        expect(render).toHaveBeenCalledTimes(1);
    });
});

describe('disable', () => {
    test('a re-enable never reuses tiles priced before the disable', async () => {
        expect(await pricedTiles()).toBe(tiles.length);
        expect(await pricedTiles()).toBe(0);
        const inv = inventoryBadgeManager.currentInventoryElem;
        inventoryBadgeManager.disable();
        inventoryBadgeManager.initialize();
        inventoryBadgeManager.currentInventoryElem = inv;
        expect(inventoryBadgeManager._lastPricing).toBeNull();
        expect(await pricedTiles()).toBe(tiles.length);
    });
});

describe('a badge already drawn', () => {
    test('is redrawn when a moved price reprices its tile', async () => {
        // A stack badge, the way the sort's provider draws one, reading the tile's value
        const drawn = [];
        inventoryBadgeManager.registerProvider('test-stack', (itemElem) => {
            let badge = itemElem.querySelector('.mwi-stack-price');
            if (!badge) {
                badge = document.createElement('div');
                badge.className = 'mwi-stack-price';
                itemElem.querySelector('[class*="Item_item"]').appendChild(badge);
            }
            badge.textContent = itemElem.dataset.askValue;
            drawn.push(itemElem);
        });
        try {
            await inventoryBadgeManager.renderAllBadges();
            const res0 = tiles[5];
            expect(res0.querySelector('.mwi-stack-price').textContent).toBe(String(100 * 10));

            // The market moves (a price update): no items_updated, no invalidateCache
            mocks.priceBatch.set('/items/res_0:0', { ask: 200, bid: 90 });
            mocks.priceVersion += 1;
            drawn.length = 0;
            inventoryBadgeManager.lastRenderTime = 0;
            inventoryBadgeManager.lastCalculationTime = 0;
            await inventoryBadgeManager.renderAllBadges();

            expect(res0.dataset.askValue).toBe(String(200 * 10));
            expect(drawn).toContain(res0);
            expect(res0.querySelector('.mwi-stack-price').textContent).toBe(String(200 * 10));
        } finally {
            inventoryBadgeManager.unregisterProvider('test-stack');
        }
    });

    test('a pass that reuses every tile redraws nothing', async () => {
        const drawn = [];
        inventoryBadgeManager.registerProvider('test-stack', (itemElem) => {
            if (!itemElem.querySelector('.mwi-stack-price')) {
                const badge = document.createElement('div');
                badge.className = 'mwi-stack-price';
                itemElem.querySelector('[class*="Item_item"]').appendChild(badge);
            }
            drawn.push(itemElem);
        });
        try {
            await inventoryBadgeManager.renderAllBadges();
            drawn.length = 0;
            inventoryBadgeManager.lastRenderTime = 0;
            inventoryBadgeManager.lastCalculationTime = 0;
            await inventoryBadgeManager.renderAllBadges();
            expect(drawn).toHaveLength(0);
        } finally {
            inventoryBadgeManager.unregisterProvider('test-stack');
        }
    });
});

describe('an enhanced tile whose count the inventory no longer matches', () => {
    test('is priced at the level it shows, never at +0', async () => {
        // A +5 piece below the cost-rule level, so the order book prices it per level
        mocks.initData.itemDetailMap['/items/iron_sword'] = {
            name: 'iron_sword',
            equipmentDetail: { type: '/equipment_types/main_hand' },
        };
        mocks.priceBatch.set('/items/iron_sword:0', { ask: 100, bid: 90 });
        mocks.priceBatch.set('/items/iron_sword:5', { ask: 5000, bid: 4500 });
        // The inventory already holds 2; the tile still reads 1 (a pass before React redraws it)
        mocks.inventory.push({ itemHrid: '/items/iron_sword', itemLocationHrid: INV, count: 2, enhancementLevel: 5 });
        const sword = tile('/items/iron_sword', 1, 5);
        grid.appendChild(sword);

        await pricedTiles();

        expect(sword.dataset.askPrice).toBe('5000');
        expect(sword.dataset.bidPrice).toBe('4500');
    });
});

describe('expected values that finish after the first pass', () => {
    test('a chest tile priced before they were ready is priced when they are', async () => {
        const chest = () => tiles[3];
        mocks.evReady = false;
        await pricedTiles();
        expect(chest().dataset.askValue).toBe('0');

        mocks.evReady = true;
        mocks.evGeneration += 1;
        inventoryBadgeManager.lastCalculationTime = 0;
        inventoryBadgeManager.lastRenderTime = 0;
        mocks.dataListeners.expected_value_initialized?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(chest().dataset.askValue).toBe(String(500 * 3));
    });
});

describe('the badge check over tiles', () => {
    test('asks once per already drawn tile, and not at all for a tile about to be drawn', async () => {
        inventoryBadgeManager.clearProcessedTracking();
        const check = vi.spyOn(inventoryBadgeManager, 'itemHasBadges');
        inventoryBadgeManager.lastRenderTime = 0;
        await inventoryBadgeManager.renderAllBadges();
        expect(check).not.toHaveBeenCalled();

        inventoryBadgeManager.lastRenderTime = 0;
        await inventoryBadgeManager.renderAllBadges();
        expect(check.mock.calls.length).toBe(document.querySelectorAll('[class*="Item_itemContainer"]').length);
        check.mockRestore();
    });
});
