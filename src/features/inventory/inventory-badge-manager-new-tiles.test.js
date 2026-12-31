/** @vitest-environment happy-dom */
/**
 * Tiles the game draws inside an inventory that is already open. Unfolding a category or clearing the
 * filter box mounts tiles under a heading that never leaves the page, and no other trigger hears it: the
 * inventory did not change, no native tab was pressed, and no heading was added. The real DOM observer,
 * badge manager, Inventory Sort and price badges run here; only the game and the prices are stand-ins.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ settings: {}, inventory: [], prices: new Map(), details: {}, listeners: {} }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] ?? false,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        isFeatureEnabled: () => false,
        onSettingChange: (key, callback) => {
            (mocks.listeners[key] ??= []).push(callback);
            return () => {};
        },
        onAnySettingChange: () => () => {},
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ itemDetailMap: mocks.details, actionDetailMap: {} }),
        getItemDetails: (hrid) => mocks.details[hrid] ?? null,
        getInventory: () => mocks.inventory,
        getCurrentCharacterId: () => 'char-1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: {
        getPricesBatch: () => mocks.prices,
        getPrice: () => null,
        priceVersion: 1,
        isLoaded: () => true,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    readScoped: async () => ({ mode: 'ask' }),
    writeScoped: () => {},
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    marketValueFor: () => null,
    believableValueFor: () => null,
    getMarketValuesEpoch: () => 0,
    reconcileBook: (ask, bid) => ({ ask, bid }),
}));
vi.mock('../settings/custom-price-overrides.js', () => ({ getCustomPriceVersion: () => 0 }));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: () => null }));
vi.mock('../networth/networth-cache-validation.js', () => ({ validateNetworthCache: () => {} }));
vi.mock('../networth/networth-calculator.js', () => ({ networthBaseValue: () => ({ price: 0, partial: false }) }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: { isInitialized: true, generation: 0 } }));
vi.mock('../../utils/market-data.js', () => ({ onProfitPriceInputsChange: () => {}, getItemPrice: () => null }));
vi.mock('../../utils/token-valuation.js', () => ({
    DUNGEON_TOKEN_HRIDS: new Set(),
    calculateDungeonTokenValue: () => null,
    LABYRINTH_VALUED_HRIDS: new Set(),
    calculateLabyrinthItemValue: () => null,
}));
vi.mock('../../utils/guild-credit-pricing.js', () => ({ buildGoldPerCredit: () => ({}) }));
vi.mock('../../utils/key-cost.js', () => ({ getKeyUnitCost: () => 0 }));

const { default: domObserver } = await import('../../core/dom-observer.js');
const { default: badgeManager } = await import('./inventory-badge-manager.js');
const { default: inventorySort } = await import('./inventory-sort.js');
const { default: badgePrices } = await import('./inventory-badge-prices.js');

const XLINK = 'http://www.w3.org/1999/xlink';
const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
// Each test starts an hour on, so no pass of the one before it looks recent
let clock = Date.now();

/** A tile as the game's Item component draws it: the icon names its sprite on href and on xlink:href */
function tile(id, count) {
    const el = document.createElement('div');
    el.className = 'Item_itemContainer__x7kH1';
    el.innerHTML =
        `<div><div class="Item_item__2De2O Item_clickable__3viV6"><div class="Item_iconContainer__5z7j4">` +
        `<svg aria-label="${id}"><use></use></svg></div><div class="Item_count__1HVvv">${count}</div></div></div>`;
    const use = el.querySelector('use');
    use.setAttribute('href', `/static/media/items_sprite.svg#${id}`);
    use.setAttributeNS(XLINK, 'xlink:href', `/static/media/items_sprite.svg#${id}`);
    return el;
}

let grid;
const shown = (selector) =>
    [...grid.querySelectorAll('[class*="Item_itemContainer"]')].map(
        (el) => el.querySelector(selector)?.textContent ?? null
    );

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime((clock += 3_600_000));
    for (const [id, ask] of [
        ['log', 10],
        ['ore', 5000],
        ['gem', 700],
    ]) {
        mocks.details[`/items/${id}`] = { name: id, categoryHrid: '/item_categories/resource' };
        mocks.inventory.push({ itemHrid: `/items/${id}`, itemLocationHrid: '/item_locations/inventory', count: 1 });
        mocks.prices.set(`/items/${id}:0`, { ask, bid: ask });
    }
    document.body.innerHTML =
        '<div class="Inventory_items__6SXv0"><div class="Inventory_category__x"><div class="Inventory_itemGrid__20YAH">' +
        '<div class="Inventory_label__XEOAx"><span class="Inventory_categoryButton__35s1x">+ Resources (3)</span></div>' +
        '</div></div></div>';
    grid = document.querySelector('[class*="Inventory_itemGrid"]');
    domObserver.start();
});

afterEach(() => {
    badgePrices.disable();
    inventorySort.disable();
    badgeManager.disable();
    document.body.innerHTML = '';
    mocks.inventory.length = 0;
    vi.useRealTimers();
});

/** What a press on the folded heading does: the same span reads the plain name, and tiles are added */
async function unfold() {
    await wait(400); // the opening passes are over
    grid.querySelector('span').textContent = 'Resources';
    grid.append(tile('log', 1), tile('ore', 1), tile('gem', 1));
    await wait(700);
}

describe('an inventory already open when the features start', () => {
    test('price badges started by the settings load, ahead of the manager, still draw', async () => {
        mocks.settings = { invSort: false, inv_valueBadges: 'prices' };
        grid.append(tile('log', 1), tile('ore', 1), tile('gem', 1));
        // What config.loadSettings() does at startup for a stored value that differs from the default
        mocks.listeners.inv_valueBadges.forEach((callback) => callback('prices'));
        await wait(50);
        // Then the feature registry, in its order
        badgeManager.initialize();
        badgePrices.initialize();
        await wait(500);
        expect(shown('.mwi-badge-price-ask')).toEqual(['10', '5K', '700']);
    });
});

describe('tiles drawn in an inventory that stays open', () => {
    test('an unfolded category is sorted and carries its stack badges', async () => {
        mocks.settings = { invSort: true, inv_valueBadges: 'sorting' };
        badgeManager.initialize();
        await inventorySort.initialize();
        await unfold();
        expect(shown('.mwi-stack-price')).toEqual(['10', '5K', '700']);
        expect([...grid.querySelectorAll('[class*="Item_itemContainer"]')].map((el) => el.style.order)).toEqual([
            '2',
            '0',
            '1',
        ]);
    });

    test('an unfolded category carries its ask and bid badges with Inventory Sort off', async () => {
        mocks.settings = { invSort: false, inv_valueBadges: 'prices' };
        badgeManager.initialize();
        badgePrices.initialize();
        await unfold();
        expect(shown('.mwi-badge-price-ask')).toEqual(['10', '5K', '700']);
    });

    test('tiles drawn just after another pass are priced all the same', async () => {
        mocks.settings = { invSort: false, inv_valueBadges: 'prices' };
        badgeManager.initialize();
        badgePrices.initialize();
        await wait(400);
        grid.append(tile('log', 1)); // arms the wait for new tiles
        await wait(150);
        badgeManager.lastRenderTime = 0;
        badgeManager.lastCalculationTime = 0;
        await badgeManager.renderAllBadges(); // another feature's pass, inside that wait
        grid.append(tile('ore', 1)); // a second batch, which that pass never saw
        await wait(600);
        expect(shown('.mwi-badge-price-ask')).toEqual(['10', '5K']);
    });

    test('a pass that already priced the new tiles is not repeated, and nothing runs once off', async () => {
        mocks.settings = { invSort: false, inv_valueBadges: 'prices' };
        badgeManager.initialize();
        badgePrices.initialize();
        await wait(400);
        const render = vi.spyOn(badgeManager, 'renderAllBadges');
        grid.append(tile('log', 1));
        badgeManager.lastRenderTime = 0;
        await badgeManager.renderAllBadges();
        await wait(500);
        expect(render).toHaveBeenCalledTimes(1);

        grid.append(tile('ore', 1));
        await wait(50);
        badgePrices.disable();
        badgeManager.disable();
        await wait(400);
        expect(render).toHaveBeenCalledTimes(1);
        render.mockRestore();
    });

    test('a native tab switch, which the sort answers itself, still buys one pass', async () => {
        mocks.settings = { invSort: true, inv_valueBadges: 'sorting' };
        badgeManager.initialize();
        await inventorySort.initialize();
        const tab = document.createElement('div');
        tab.setAttribute('role', 'tab');
        document.querySelector('[class*="Inventory_items"]').prepend(tab);
        await wait(400);
        const pass = vi.spyOn(badgeManager, 'calculatePricesForAllItems');
        tab.click();
        for (let i = 0; i < 400; i++) grid.append(tile(['log', 'ore', 'gem'][i % 3], 1));
        await wait(1200);
        expect(pass).toHaveBeenCalledTimes(1);
        expect(shown('.mwi-stack-price').slice(0, 3)).toEqual(['10', '5K', '700']);
        pass.mockRestore();
    });
});
