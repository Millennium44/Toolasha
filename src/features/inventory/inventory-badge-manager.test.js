/** @vitest-environment happy-dom */
/**
 * Inventory Badge Manager — the name→HRID reverse lookup (including the
 * ★ ↔ (R) refined-item aliasing) and which rule prices a tile. What an item with no market
 * price falls back on is pinned in inventory-badge-manager-craft-cost.test.js. Badge rendering/provider orchestration is DOM
 * glue and not exercised here, except `itemHasBadges`, which is a one-line
 * DOM query worth pinning against real elements.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    initData: null,
    inventory: [],
    priceBatch: new Map(),
    yieldSpy: null,
    settings: {},
    networthEnabled: false,
    officialValues: {},
    settingListeners: {},
    dataListeners: {},
    enhancementCost: null,
    chestKeys: {},
    keyCost: 0,
    tokenValues: {},
    labyrinthValues: {},
    goldPerCredit: { ask: {}, bid: {} },
    goldPerCreditCalls: 0,
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, onReady: () => () => {} } }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => mocks.settings[key] ?? false,
        getSettingValue: (key, fallback) => mocks.settings[key] ?? fallback,
        isFeatureEnabled: () => mocks.networthEnabled,
        onSettingChange: (key, cb) => {
            mocks.settingListeners[key] = cb;
            return () => {
                delete mocks.settingListeners[key];
            };
        },
    },
}));
vi.mock('../../utils/market-values.js', () => ({
    absurdAsksHeld: () => false,
    withAbsurdAsksHeld: (fn) => fn(),
    refreshMarketValues: () => {},
    marketValueFor: (hrid, level) => mocks.officialValues[`${hrid}:${level}`] ?? null,
    believableValueFor: (hrid, level) => mocks.officialValues[`${hrid}:${level}`] ?? null,
    reconcileBook: (ask, bid) => ({ ask, bid }),
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { getPricesBatch: () => mocks.priceBatch, getPrice: () => null },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => mocks.initData,
        getInventory: () => mocks.inventory,
        on: (event, cb) => {
            mocks.dataListeners[event] = cb;
        },
        off: (event, cb) => {
            if (mocks.dataListeners[event] === cb) delete mocks.dataListeners[event];
        },
    },
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () =>
        mocks.enhancementCost === null ? null : { optimalStrategy: { totalCost: mocks.enhancementCost } },
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../networth/networth-cache.js', () => ({
    default: { get: () => null, set: () => {}, isPartial: () => false },
}));
const validation = vi.hoisted(() => ({ calls: [] }));
vi.mock('../networth/networth-cache-validation.js', () => ({
    validateNetworthCache: (options) => validation.calls.push(options),
}));
vi.mock('../market/expected-value-calculator.js', () => ({
    default: {
        get isInitialized() {
            return mocks.evReady === true;
        },
        calculateExpectedValue: (hrid) =>
            mocks.ev?.[hrid] ? { expectedValue: mocks.ev[hrid], estimatedCount: mocks.evEstimated?.[hrid] ?? 0 } : null,
        calculateFirmContainerValue: (hrid) => mocks.evFirm?.[hrid] ?? null,
    },
}));
// What net worth carries an unenhanced item at with no market price: nothing here (see the craft-cost suite)
vi.mock('../networth/networth-calculator.js', () => ({
    networthBaseValue: () => ({ price: 0, partial: false }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => null,
}));
vi.mock('../../utils/number-parser.js', () => ({
    parseItemCount: (text) => parseInt(text, 10) || 0,
    parseShorthandAmount: (text) => parseInt(text, 10) || null,
    MAGNITUDE_SUFFIXES: { k: 1e3, m: 1e6, b: 1e9, t: 1e12, q: 1e15 },
}));
vi.mock('../../utils/dungeon-keys.js', () => ({ DUNGEON_CHEST_CHEST_KEYS: mocks.chestKeys }));
vi.mock('../../utils/token-valuation.js', () => ({
    DUNGEON_TOKEN_HRIDS: new Set(['/items/chimerical_token', '/items/pirate_token']),
    calculateDungeonTokenValue: (hrid) => mocks.tokenValues[hrid] ?? null,
    LABYRINTH_VALUED_HRIDS: new Set(['/items/labyrinth_token', '/items/seal_of_gathering']),
    calculateLabyrinthItemValue: (hrid) =>
        mocks.labyrinthValues[hrid] > 0
            ? { value: mocks.labyrinthValues[hrid], itemHrid: '/items/x', tokens: 1 }
            : null,
}));
vi.mock('../../utils/guild-credit-pricing.js', () => ({
    buildGoldPerCredit: (mode) => {
        mocks.goldPerCreditCalls++;
        return mocks.goldPerCredit[mode] || {};
    },
}));
vi.mock('../../utils/key-cost.js', () => ({ getKeyUnitCost: () => mocks.keyCost }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/background-work.js', () => ({
    yieldToEventLoop: (mocks.yieldSpy = vi.fn(() => Promise.resolve())),
}));

const { default: inventoryBadgeManager } = await import('./inventory-badge-manager.js');

beforeEach(() => {
    mocks.initData = { itemDetailMap: {} };
    mocks.inventory = [];
    mocks.priceBatch = new Map();
    mocks.settings = {};
    mocks.networthEnabled = false;
    mocks.officialValues = {};
    mocks.settingListeners = {};
    mocks.enhancementCost = null;
    for (const k of Object.keys(mocks.chestKeys)) delete mocks.chestKeys[k];
    mocks.keyCost = 0;
    mocks.tokenValues = {};
    mocks.labyrinthValues = {};
    mocks.goldPerCredit = { ask: {}, bid: {} };
    mocks.goldPerCreditCalls = 0;
    mocks.yieldSpy.mockClear();
    inventoryBadgeManager.nameToHridMap = null;
});

describe('buildNameToHridMap / findItemHrid', () => {
    test('finds an item by its exact display name', () => {
        const gameData = { itemDetailMap: { '/items/cheese': { name: 'Cheese' } } };
        expect(inventoryBadgeManager.findItemHrid('Cheese', gameData)).toBe('/items/cheese');
    });

    test('a (R) refined name also resolves via the ★ alias, and vice versa', () => {
        const gameData = {
            itemDetailMap: {
                '/items/cheese_refined': { name: 'Cheese (R)' },
            },
        };
        expect(inventoryBadgeManager.findItemHrid('Cheese ★', gameData)).toBe('/items/cheese_refined');
        expect(inventoryBadgeManager.findItemHrid('Cheese (R)', gameData)).toBe('/items/cheese_refined');
    });

    test('a ★ name in game data aliases back to (R)', () => {
        const gameData = { itemDetailMap: { '/items/gem_refined': { name: 'Gem ★' } } };
        expect(inventoryBadgeManager.findItemHrid('Gem (R)', gameData)).toBe('/items/gem_refined');
    });

    test('an unknown name returns null rather than throwing', () => {
        expect(inventoryBadgeManager.findItemHrid('Nonexistent Item', { itemDetailMap: {} })).toBeNull();
    });

    test('the map is built once per copy of the game data and reused on subsequent lookups', () => {
        const gameData = { itemDetailMap: { '/items/a': { name: 'A' } } };
        inventoryBadgeManager.findItemHrid('A', gameData);
        const built = inventoryBadgeManager.nameToHridMap;
        expect(built.size).toBeGreaterThan(0);

        expect(inventoryBadgeManager.findItemHrid('A', gameData)).toBe('/items/a');
        expect(inventoryBadgeManager.nameToHridMap).toBe(built);
    });

    test('a new copy of the game data (a game patch) is read, not the names cached from the old one', () => {
        inventoryBadgeManager.findItemHrid('A', { itemDetailMap: { '/items/a': { name: 'A' } } });

        const patched = {
            itemDetailMap: { '/items/a': { name: 'A' }, '/items/dragon_scale_coffee': { name: 'Dragon Scale Coffee' } },
        };
        expect(inventoryBadgeManager.findItemHrid('Dragon Scale Coffee', patched)).toBe('/items/dragon_scale_coffee');
    });

    test('missing itemDetailMap does not throw and leaves the map empty', () => {
        inventoryBadgeManager.buildNameToHridMap(null);
        expect(inventoryBadgeManager.nameToHridMap.size).toBe(0);
    });
});

describe('renderAllBadges cooldown/concurrency', () => {
    afterEach(() => {
        inventoryBadgeManager.currentInventoryElem = null;
        inventoryBadgeManager.isRendering = false;
        inventoryBadgeManager.lastRenderTime = 0;
        inventoryBadgeManager.rerenderRequested = false;
        inventoryBadgeManager._rerenderDeferred = null;
        vi.restoreAllMocks();
    });

    test('a call that bails because a render is already in flight does not consume the cooldown', () => {
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;
        inventoryBadgeManager.isRendering = true;

        // Not awaited: this call now shares a promise with the eventual coalesced rerun (see
        // below), which nothing here ever triggers, so awaiting it would hang. Everything this
        // test checks happens synchronously before that promise is even created.
        inventoryBadgeManager.renderAllBadges();

        // Bailing on a concurrent render must not itself count as a render — a
        // burst of triggers while one is in flight would otherwise keep pushing
        // `lastRenderTime` forward, and the first REAL render after the
        // in-flight one finishes would then find itself still inside a
        // cooldown that was never actually spent rendering anything.
        expect(inventoryBadgeManager.lastRenderTime).toBe(0);
    });

    /**
     * Codex P1: a render requested while one is already in flight used to just return, silently,
     * as if the work were done. Live symptom: switch native tabs while the initial render is still
     * pricing the previous tab's tiles — the switch's own request is dropped, the in-flight render
     * keeps pricing tiles the game has since removed from the document, and the new tab's tiles
     * are never priced by anyone until an unrelated later event happens to trigger a refresh.
     *
     * `calculatePricesForAllItems` is stubbed here (its own internals are covered elsewhere) so
     * the test can hold a "render" open on demand and observe whether a second one actually runs.
     */
    test('disable() mid-render does not let the next character start a render alongside it', async () => {
        // A character switch disables the manager while a render is still pricing. Clearing the
        // render guard there let the arriving character render at once — skipping calculation,
        // which the old run still held — and dropped the correction pass for the new tiles.
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;
        let releaseFirstCalc;
        const firstCalc = new Promise((resolve) => {
            releaseFirstCalc = resolve;
        });
        const calcSpy = vi.spyOn(inventoryBadgeManager, 'calculatePricesForAllItems');
        calcSpy.mockImplementationOnce(() => firstCalc);
        calcSpy.mockImplementation(async () => {});

        const firstRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve();

        inventoryBadgeManager.disable();
        // The arriving character's inventory mounts and asks for badges
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        const secondRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve();
        expect(calcSpy).toHaveBeenCalledTimes(1); // queued, not run alongside

        releaseFirstCalc();
        await firstRender;
        await secondRender;
        // ...and the queued pass then prices the new character's tiles
        expect(calcSpy).toHaveBeenCalledTimes(2);
        expect(inventoryBadgeManager.isRendering).toBe(false);
    });

    test('a call that arrives mid-render is coalesced into a rerun, not dropped', async () => {
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;

        let releaseFirstCalc;
        const firstCalc = new Promise((resolve) => {
            releaseFirstCalc = resolve;
        });
        const calcSpy = vi.spyOn(inventoryBadgeManager, 'calculatePricesForAllItems');
        calcSpy.mockImplementationOnce(() => firstCalc); // the "in flight" render, held open
        calcSpy.mockImplementation(async () => {}); // the coalesced rerun resolves right away

        const firstRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve(); // let it reach the held-open await; isRendering is now true

        // A second request arrives while the first is still pricing. Not dropped: it is recorded
        // instead, and must not itself start a second concurrent pricing pass.
        // Deliberately inside the cooldown window of the in-flight render: that is exactly when a
        // popper-close refresh arrives, and the cooldown must not drop it before it is queued
        const secondCall = inventoryBadgeManager.renderAllBadges();
        expect(inventoryBadgeManager.rerenderRequested).toBe(true);
        expect(calcSpy).toHaveBeenCalledTimes(1);

        releaseFirstCalc();
        await firstRender;
        await secondCall; // must have settled too by now (see the P1-round-two test below)

        // The coalesced rerun ran once the first pass finished, pricing whatever is current then
        // — not dropped, and not looping forever either (called exactly twice: once for the
        // original request, once for the one that arrived mid-render).
        expect(calcSpy).toHaveBeenCalledTimes(2);
        expect(inventoryBadgeManager.rerenderRequested).toBe(false);
        expect(inventoryBadgeManager.isRendering).toBe(false);
    });

    /**
     * Codex P1, round two: the fix above still resolved a coalesced caller's own promise
     * immediately, before the rerun it asked for had priced anything. Inventory Sort's background
     * price refresh awaits `renderAllBadges()` and reapplies tile order once it resolves, so a
     * caller who coalesced into a queued rerun getting an "it's done" signal before the rerun ran
     * means the sort corrects the order from *stale* data — exactly the bug this whole chain
     * exists to fix, just one layer further out.
     */
    test("a coalesced caller's promise does not settle before the queued rerun actually finishes", async () => {
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;

        let releaseFirstCalc;
        let releaseRerunCalc;
        const firstCalc = new Promise((resolve) => {
            releaseFirstCalc = resolve;
        });
        const rerunCalc = new Promise((resolve) => {
            releaseRerunCalc = resolve;
        });
        const calcSpy = vi.spyOn(inventoryBadgeManager, 'calculatePricesForAllItems');
        calcSpy.mockImplementationOnce(() => firstCalc);
        calcSpy.mockImplementationOnce(() => rerunCalc);

        const firstRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve();

        const secondCall = inventoryBadgeManager.renderAllBadges();
        let secondSettled = false;
        secondCall.then(() => {
            secondSettled = true;
        });

        // The ORIGINAL caller's own promise also waits for the rerun it triggers (unchanged from
        // the first coalescing fix), so it is not awaited here — doing so would hang on the same
        // still-pending rerun this test is about to inspect.
        releaseFirstCalc();

        // Give the drain enough microtask ticks to reach the rerun's own (still-pending) await.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(calcSpy).toHaveBeenCalledTimes(2);
        expect(secondSettled).toBe(false);

        releaseRerunCalc();
        await firstRender;
        await secondCall;

        expect(secondSettled).toBe(true);
    });

    /**
     * Codex P2: the coalesced rerun must still price the tiles it exists to price even when it
     * lands inside `calculatePricesForAllItems`'s own 250ms cooldown — measured from the render
     * that just finished moments ago, so an un-forced rerun would otherwise silently skip pricing
     * entirely, same shape as the isRendering-drops-the-request bug this whole fix addresses.
     */
    test('the coalesced rerun bypasses the calculation cooldown, not just the render one', async () => {
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;

        let releaseFirstCalc;
        const firstCalc = new Promise((resolve) => {
            releaseFirstCalc = resolve;
        });
        const calcSpy = vi.spyOn(inventoryBadgeManager, 'calculatePricesForAllItems');
        calcSpy.mockImplementationOnce(() => firstCalc);
        calcSpy.mockImplementation(async () => {});

        const firstRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve();
        inventoryBadgeManager.renderAllBadges(); // coalesces into a rerun

        releaseFirstCalc();
        await firstRender;

        // The rerun landed well inside calculatePricesForAllItems's own 250ms cooldown (this
        // whole test runs in a few ms), so it must have been called with force=true.
        expect(calcSpy).toHaveBeenCalledTimes(2);
        expect(calcSpy.mock.calls[1][0]).toBe(true);
    });

    /**
     * Codex P2: the original code let a pricing failure propagate straight out of the try/finally,
     * skipping the `rerenderRequested` drain entirely — a request that had coalesced while this
     * pass was failing was lost along with the error, and the rerun that would have corrected the
     * still-live tiles never ran. The drain must run either way, and the two outcomes must not be
     * mixed up: the caller of the pass that actually failed still needs to see that failure, while
     * whoever coalesced into the rerun gets the rerun's own (successful) outcome instead.
     */
    test('a calculation failure still drains a coalesced rerun, without masking the original failure', async () => {
        inventoryBadgeManager.currentInventoryElem = document.createElement('div');
        inventoryBadgeManager.lastRenderTime = 0;

        const failure = new Error('pricing boom');
        let releaseFirstCalc;
        const firstCalc = new Promise((_resolve, reject) => {
            releaseFirstCalc = () => reject(failure);
        });
        const calcSpy = vi.spyOn(inventoryBadgeManager, 'calculatePricesForAllItems');
        calcSpy.mockImplementationOnce(() => firstCalc);
        calcSpy.mockImplementation(async () => {}); // the rerun succeeds

        const firstRender = inventoryBadgeManager.renderAllBadges();
        await Promise.resolve();
        const secondCall = inventoryBadgeManager.renderAllBadges();

        releaseFirstCalc();

        await expect(firstRender).rejects.toThrow('pricing boom');
        await expect(secondCall).resolves.toBeUndefined();
        expect(calcSpy).toHaveBeenCalledTimes(2); // the rerun still ran despite the failure
        expect(inventoryBadgeManager.isRendering).toBe(false);
        expect(inventoryBadgeManager.rerenderRequested).toBe(false);
    });
});

describe('itemHasBadges', () => {
    test('detects a bid price badge', () => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="mwi-badge-price-bid"></div>';
        expect(inventoryBadgeManager.itemHasBadges(el)).toBe(true);
    });

    test('detects an ask price badge', () => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="mwi-badge-price-ask"></div>';
        expect(inventoryBadgeManager.itemHasBadges(el)).toBe(true);
    });

    test('detects a stack price badge', () => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="mwi-stack-price"></div>';
        expect(inventoryBadgeManager.itemHasBadges(el)).toBe(true);
    });

    test('an element with none of the badge classes reports false', () => {
        const el = document.createElement('div');
        el.innerHTML = '<div class="something-else"></div>';
        expect(inventoryBadgeManager.itemHasBadges(el)).toBe(false);
    });
});

describe('calculateItemPrices time-slicing', () => {
    /**
     * A single inventory item element shaped the way the pricing loop reads it:
     * an SVG carrying the item's display name and a stack-count node.
     * @param {string} name - Display name matched back to an HRID
     * @param {number} count - Stack size
     * @returns {HTMLElement} The item container
     */
    function itemEl(name, count) {
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        const svg = document.createElement('svg');
        svg.setAttribute('aria-label', name);
        el.appendChild(svg);
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = String(count);
        el.appendChild(countEl);
        return el;
    }

    beforeEach(() => {
        mocks.initData = { itemDetailMap: { '/items/cheese': { name: 'Cheese' } } };
        mocks.inventory = [
            { itemHrid: '/items/cheese', itemLocationHrid: '/item_locations/inventory', count: 5, enhancementLevel: 0 },
        ];
        mocks.priceBatch = new Map([['/items/cheese:0', { ask: 100, bid: 90 }]]);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    test('prices every item and hands the thread back once per slice that runs long', async () => {
        // Force every iteration over the budget so the loop yields deterministically
        vi.spyOn(performance, 'now').mockImplementation(
            (() => {
                let t = 0;
                return () => (t += 100);
            })()
        );

        const items = [itemEl('Cheese', 5), itemEl('Cheese', 5), itemEl('Cheese', 5)];
        await inventoryBadgeManager.calculateItemPrices(items, mocks.inventory, new Map());

        // Every item still gets its full dataset — the work is spread, not skipped
        for (const el of items) {
            expect(el.dataset.askPrice).toBe('100');
            expect(el.dataset.bidPrice).toBe('90');
            expect(el.dataset.askValue).toBe('500');
            expect(el.dataset.bidValue).toBe('450');
        }

        // One yield per item, since each slice was forced over budget
        expect(mocks.yieldSpy).toHaveBeenCalledTimes(items.length);
    });

    test('does not yield when the whole loop fits inside one budget', async () => {
        // A clock that never advances: no slice ever exceeds the budget
        vi.spyOn(performance, 'now').mockReturnValue(0);

        const items = [itemEl('Cheese', 5), itemEl('Cheese', 5)];
        await inventoryBadgeManager.calculateItemPrices(items, mocks.inventory, new Map());

        expect(items[0].dataset.askValue).toBe('500');
        expect(mocks.yieldSpy).not.toHaveBeenCalled();
    });
});

describe('high-enhancement equipment follows the net worth value source', () => {
    const HRID = '/items/sword';

    /**
     * An inventory tile for a +N piece of equipment, shaped the way the pricing loop reads it.
     * @param {number} level - Enhancement level
     * @returns {HTMLElement} The item container
     */
    function enhancedEl(level) {
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        el.appendChild(document.createElement('svg')).setAttribute('aria-label', 'Sword');
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = '1';
        el.appendChild(countEl);
        const enh = document.createElement('div');
        enh.className = 'Item_enhancementLevel';
        enh.textContent = `+${level}`;
        el.appendChild(enh);
        return el;
    }

    beforeEach(() => {
        mocks.initData = { itemDetailMap: { [HRID]: { name: 'Sword', equipmentDetail: {} } } };
        mocks.inventory = [
            { itemHrid: HRID, itemLocationHrid: '/item_locations/inventory', count: 1, enhancementLevel: 14 },
        ];
        mocks.priceBatch = new Map([[`${HRID}:14`, { ask: 777, bid: 700 }]]);
        mocks.networthEnabled = true;
        mocks.settings = { networth_highEnhancementUseCost: true, networth_highEnhancementMinLevel: 13 };
        mocks.enhancementCost = 5000;
    });

    async function price() {
        const el = enhancedEl(14);
        const lookup = new Map([[`${HRID}|1|14`, mocks.inventory[0]]]);
        await inventoryBadgeManager.calculateItemPrices([el], mocks.inventory, lookup);
        return el.dataset;
    }

    test('the cost cache is validated before it is read, the same way net worth validates it', async () => {
        validation.calls.length = 0;
        await price();
        expect(validation.calls.length).toBeGreaterThan(0);
        expect(validation.calls[0]).toEqual({ force: false });
    });

    test('official-value mode: a +14 piece is priced by the official value', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.officialValues[`${HRID}:14`] = 9000;
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['9000', '9000']);
    });

    test('official-value mode with no official value falls back to the cost rule', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['5000', '5000']);
    });

    test('official-value mode with the cost rule off still prices by the official value', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.settings.networth_highEnhancementUseCost = false;
        mocks.officialValues[`${HRID}:14`] = 9000;
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['9000', '9000']);
    });

    test('official-value mode below the cost-rule level prices by the official value, not the book', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.settings.networth_highEnhancementMinLevel = 15;
        mocks.officialValues[`${HRID}:14`] = 9000;
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['9000', '9000']);
    });

    test('official-value mode prices an openable container by its official value, not its expected value', async () => {
        const CHEST = '/items/chimerical_chest';
        mocks.initData = { itemDetailMap: { [CHEST]: { name: 'Chest', isOpenable: true } } };
        mocks.inventory = [
            { itemHrid: CHEST, itemLocationHrid: '/item_locations/inventory', count: 1, enhancementLevel: 0 },
        ];
        mocks.settings.networth_valueSource = 'officialValue';
        mocks.officialValues[`${CHEST}:0`] = 1234;
        mocks.evReady = true;
        mocks.ev = { [CHEST]: 99999 };
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        el.appendChild(document.createElement('svg')).setAttribute('aria-label', 'Chest');
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = '1';
        el.appendChild(countEl);
        try {
            await inventoryBadgeManager.calculateItemPrices(
                [el],
                mocks.inventory,
                new Map([[`${CHEST}|1|0`, mocks.inventory[0]]])
            );
            expect([el.dataset.askPrice, el.dataset.bidPrice]).toEqual(['1234', '1234']);
        } finally {
            mocks.evReady = false;
            mocks.ev = null;
        }
    });

    test('an unlisted +N piece below the cost-rule level, or with the cost rule off, is priced at its enhancement cost like net worth', async () => {
        mocks.settings.networth_highEnhancementUseCost = false;
        mocks.priceBatch = new Map([[`${HRID}:14`, { ask: 0, bid: 0 }]]);
        const d = await price();
        expect([d.askPrice, d.bidPrice, d.askValue, d.bidValue]).toEqual(['5000', '5000', '5000', '5000']);
    });

    test('a listed +N piece keeps its market price when the cost rule is off', async () => {
        mocks.settings.networth_highEnhancementUseCost = false;
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['777', '700']);
    });

    test('with Net Worth switched off an unlisted +N piece is not simulated at all', async () => {
        mocks.settings.networth_highEnhancementUseCost = false;
        mocks.networthEnabled = false;
        mocks.priceBatch = new Map([[`${HRID}:14`, { ask: 0, bid: 0 }]]);
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['0', '0']);
    });

    test('order-book mode is unchanged: cost rule even when an official value exists', async () => {
        mocks.officialValues[`${HRID}:14`] = 9000;
        const d = await price();
        expect([d.askPrice, d.bidPrice]).toEqual(['5000', '5000']);
    });

    describe('openable containers price by market first, like net worth', () => {
        const CHEST = '/items/chimerical_chest';
        const KEYED = '/items/chimerical_chest_dungeon';

        async function priceChest(hrid, count = 2, tile = null) {
            mocks.initData = { itemDetailMap: { [hrid]: { name: 'Chest', isOpenable: true } } };
            mocks.inventory = [
                { itemHrid: hrid, itemLocationHrid: '/item_locations/inventory', count, enhancementLevel: 0 },
            ];
            mocks.evReady = true;
            const el = tile ?? document.createElement('div');
            if (!tile) {
                el.className = 'Item_itemContainer';
                el.appendChild(document.createElement('svg')).setAttribute('aria-label', 'Chest');
                const countEl = document.createElement('div');
                countEl.className = 'Item_count';
                countEl.textContent = String(count);
                el.appendChild(countEl);
            }
            priceChest.tile = el;
            try {
                await inventoryBadgeManager.calculateItemPrices(
                    [el],
                    mocks.inventory,
                    new Map([[`${hrid}|${count}|0`, mocks.inventory[0]]])
                );
            } finally {
                mocks.evReady = false;
                mocks.ev = null;
            }
            return el.dataset;
        }

        test('a chest with a market price uses it, not its expected value', async () => {
            mocks.priceBatch = new Map([[`${CHEST}:0`, { ask: 800, bid: 600 }]]);
            mocks.ev = { [CHEST]: 99999 };
            const d = await priceChest(CHEST);
            expect([d.askPrice, d.bidPrice, d.askValue, d.bidValue]).toEqual(['800', '600', '1600', '1200']);
        });

        test('a Bag of 10 Cowbells taxed net takes its own tax rate, not the market rate', async () => {
            const { COWBELL_BAG_HRID, COWBELL_BAG_TAX } = await import('../../utils/profit-constants.js');
            mocks.settings.invSort_netOfTax = true;
            mocks.priceBatch = new Map([[`${COWBELL_BAG_HRID}:0`, { ask: 1000, bid: 1000 }]]);
            mocks.ev = { [COWBELL_BAG_HRID]: 1 };
            try {
                const d = await priceChest(COWBELL_BAG_HRID);
                expect(Number(d.askPrice)).toBeCloseTo(1000 * (1 - COWBELL_BAG_TAX));
            } finally {
                mocks.settings.invSort_netOfTax = false;
            }
        });

        test('a chest with no market price uses its expected value', async () => {
            mocks.ev = { [CHEST]: 5000 };
            const d = await priceChest(CHEST);
            expect([d.askPrice, d.bidPrice, d.askValue]).toEqual(['5000', '5000', '10000']);
        });

        test('a chest with an estimated content shows the real-priced floor and flags the tile partial', async () => {
            mocks.ev = { [CHEST]: 5000 };
            mocks.evEstimated = { [CHEST]: 2 };
            mocks.evFirm = { [CHEST]: 1500 };
            try {
                const d = await priceChest(CHEST);
                expect([d.askPrice, d.bidPrice, d.askValue]).toEqual(['1500', '1500', '3000']);
                expect(d.partialValue).toBe('Chest');
            } finally {
                mocks.evEstimated = null;
                mocks.evFirm = null;
            }
        });

        test('a chest with every content really priced keeps its figure and gets no partial flag', async () => {
            mocks.ev = { [CHEST]: 5000 };
            const d = await priceChest(CHEST);
            expect(d.askPrice).toBe('5000');
            expect(d.partialValue).toBeUndefined();
        });

        test('a dungeon chest with no market price uses its expected value less the key cost', async () => {
            mocks.chestKeys[KEYED] = '/items/chimerical_chest_key';
            mocks.keyCost = 1500;
            mocks.ev = { [KEYED]: 5000 };
            const d = await priceChest(KEYED);
            expect([d.askPrice, d.bidPrice]).toEqual(['3500', '3500']);
        });

        test('a dungeon chest worth less than its key is worth 0, and is not listed as having no price', async () => {
            mocks.chestKeys[KEYED] = '/items/chimerical_chest_key';
            mocks.keyCost = 6000;
            mocks.ev = { [KEYED]: 5000 };
            const d = await priceChest(KEYED);
            expect([d.askValue, d.bidValue]).toEqual(['0', '0']);
            expect(d.expectPrice).toBeUndefined();

            // Contents that are only a floor may hold more than the key costs: still named
            mocks.ev = { [KEYED]: 5000 };
            mocks.evEstimated = { [KEYED]: 1 };
            mocks.evFirm = { [KEYED]: 5000 };
            try {
                expect((await priceChest(KEYED)).expectPrice).toBe('Chest');
            } finally {
                mocks.evEstimated = null;
                mocks.evFirm = null;
            }
        });

        test('a dungeon chest whose key has no price is flagged, and the flag clears when the key prices', async () => {
            mocks.chestKeys[KEYED] = '/items/chimerical_chest_key';
            mocks.keyCost = null;
            mocks.ev = { [KEYED]: 5000 };
            const d = await priceChest(KEYED);
            expect([d.askPrice, d.keyUnpricedAsk, d.keyUnpricedBid]).toEqual(['5000', 'Chest', 'Chest']);

            mocks.keyCost = 1500;
            mocks.ev = { [KEYED]: 5000 };
            // The same tile priced again, as a market update does
            inventoryBadgeManager._pricedTiles = new WeakMap();
            const priced = await priceChest(KEYED, 2, priceChest.tile);
            expect(priced.askPrice).toBe('3500');
            expect([priced.keyUnpricedAsk, priced.keyUnpricedBid]).toEqual([undefined, undefined]);
        });

        test('a dungeon chest with a market price ignores the key cost', async () => {
            mocks.chestKeys[KEYED] = '/items/chimerical_chest_key';
            mocks.keyCost = 1500;
            mocks.priceBatch = new Map([[`${KEYED}:0`, { ask: 4000, bid: 3000 }]]);
            mocks.ev = { [KEYED]: 5000 };
            const d = await priceChest(KEYED);
            expect([d.askPrice, d.bidPrice]).toEqual(['4000', '3000']);
        });

        test('a side the market cannot price falls back to the expected value on that side only', async () => {
            mocks.priceBatch = new Map([[`${CHEST}:0`, { ask: 800, bid: -1 }]]);
            mocks.ev = { [CHEST]: 5000 };
            const d = await priceChest(CHEST, 1);
            expect([d.askPrice, d.bidPrice]).toEqual(['800', '5000']);
        });
    });

    test('changing the value source reprices the tiles', async () => {
        inventoryBadgeManager.initialize();
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockResolvedValue();
        inventoryBadgeManager.lastCalculationTime = Date.now();
        mocks.settingListeners.networth_valueSource();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(inventoryBadgeManager.lastCalculationTime).toBe(0);
        inventoryBadgeManager.disable();
        expect(mocks.settingListeners.networth_valueSource).toBeUndefined();
        spy.mockRestore();
    });

    test('changing how keys are priced reprices the chest tiles', () => {
        inventoryBadgeManager.initialize();
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockResolvedValue();
        mocks.settingListeners.profitCalc_keyPricingMode?.();
        expect(spy).toHaveBeenCalledTimes(1);
        inventoryBadgeManager.disable();
        spy.mockRestore();
    });

    test('changing how an iron cow values items reprices the tiles', () => {
        inventoryBadgeManager.initialize();
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockResolvedValue();
        mocks.settingListeners.profitCalc_ironCowValuation?.();
        expect(spy).toHaveBeenCalledTimes(1);
        inventoryBadgeManager.disable();
        spy.mockRestore();
    });

    test('a forced reprice tells its listeners once the render has finished', async () => {
        inventoryBadgeManager.initialize();
        const order = [];
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockImplementation(async () => {
            order.push('render');
        });
        const off = inventoryBadgeManager.onRepriced(() => order.push('listener'));
        await mocks.dataListeners.market_item_values_updated();
        expect(order).toEqual(['render', 'listener']);
        off();
        await mocks.dataListeners.market_item_values_updated();
        expect(order).toEqual(['render', 'listener', 'render']);
        inventoryBadgeManager.disable();
        spy.mockRestore();
    });

    test("the game's hourly value refresh reprices the tiles, and disable stops listening", async () => {
        inventoryBadgeManager.initialize();
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockResolvedValue();
        inventoryBadgeManager.lastCalculationTime = Date.now();
        mocks.dataListeners.market_item_values_updated();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(inventoryBadgeManager.lastCalculationTime).toBe(0);
        inventoryBadgeManager.disable();
        expect(mocks.dataListeners.market_item_values_updated).toBeUndefined();
        spy.mockRestore();
    });
});

describe('dungeon tokens', () => {
    /**
     * A token tile the way the pricing loop reads it: the item sprite href and a stack count.
     * @param {string} spriteId - Sprite id after the `#`
     * @param {number} count - Stack size
     * @returns {HTMLElement} The item container
     */
    function tokenEl(spriteId, count) {
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        el.innerHTML = `<svg><use href="/static/items_sprite.svg#${spriteId}"></use></svg>`;
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = String(count);
        el.appendChild(countEl);
        return el;
    }

    beforeEach(() => {
        mocks.initData = {
            itemDetailMap: {
                '/items/chimerical_token': { name: 'Chimerical Token' },
                '/items/cowbell': { name: 'Cowbell' },
            },
        };
    });

    test('are valued at their best shop gold per token instead of zeroed', async () => {
        mocks.tokenValues['/items/chimerical_token'] = 1500;
        const el = tokenEl('chimerical_token', 10);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());

        expect(el.dataset.askPrice).toBe('1500');
        expect(el.dataset.bidPrice).toBe('1500');
        expect(el.dataset.askValue).toBe('15000');
        expect(el.dataset.bidValue).toBe('15000');
    });

    test('a cheap item taxed net keeps whole coins per unit, as the game pays', async () => {
        mocks.settings.invSort_netOfTax = true;
        mocks.priceBatch = new Map([['/items/cheese:0', { ask: 20, bid: 6 }]]);
        mocks.initData.itemDetailMap['/items/cheese'] = { name: 'Cheese', isTradable: true };
        try {
            const el = tokenEl('cheese', 13755);
            await inventoryBadgeManager.calculateItemPrices([el], [], mocks.priceBatch);
            expect([el.dataset.askPrice, el.dataset.bidPrice]).toEqual(['19', '5']);
            expect(Number(el.dataset.askValue)).toBe(19 * 13755);
        } finally {
            mocks.settings.invSort_netOfTax = false;
        }
    });

    test('net-of-tax mode takes nothing off an item the market does not trade', async () => {
        mocks.settings.invSort_netOfTax = true;
        mocks.settings.networth_highEnhancementUseCost = true;
        mocks.networthEnabled = true;
        mocks.enhancementCost = 1_000_000;
        const equipmentDetail = { type: '/equipment_types/trinket' };
        // The game leaves the field out for what it does not trade
        mocks.initData.itemDetailMap['/items/basic_task_badge'] = { name: 'Basic Task Badge', equipmentDetail };
        mocks.initData.itemDetailMap['/items/sword'] = { name: 'Sword', equipmentDetail, isTradable: true };
        const tiles = ['basic_task_badge', 'sword'].map((id) => {
            const el = tokenEl(id, 1);
            const level = document.createElement('div');
            level.className = 'Item_enhancementLevel__x';
            level.textContent = '+13';
            el.appendChild(level);
            return el;
        });
        await inventoryBadgeManager.calculateItemPrices(tiles, [], new Map());
        expect(tiles.map((el) => Number(el.dataset.askValue))).toEqual([1_000_000, 960_000]);
    });

    test('net-of-tax mode takes the market cut off a token too', async () => {
        const { MARKET_TAX } = await import('../../utils/profit-constants.js');
        mocks.settings.invSort_netOfTax = true;
        mocks.tokenValues['/items/chimerical_token'] = 1000;
        const el = tokenEl('chimerical_token', 10);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(Number(el.dataset.askPrice)).toBeCloseTo(1000 * (1 - MARKET_TAX));
        expect(Number(el.dataset.bidValue)).toBeCloseTo(10000 * (1 - MARKET_TAX));
    });

    test.each([
        'profitCalc_pricingMode',
        'expectedValue_respectPricingMode',
        'invSort_netOfTax',
        'profitCalc_patientTickBuy',
        'profitCalc_patientTickSell',
        'networth_includeGuildCredits',
        'networth_includeLabyrinthTokens',
    ])('changing %s reprices the tiles', async (key) => {
        inventoryBadgeManager.initialize();
        const spy = vi.spyOn(inventoryBadgeManager, 'renderAllBadges').mockResolvedValue();
        mocks.settingListeners[key]();
        expect(spy).toHaveBeenCalledTimes(1);
        inventoryBadgeManager.disable();
        expect(mocks.settingListeners[key]).toBeUndefined();
        spy.mockRestore();
    });

    describe('labyrinth tokens and seal scrolls', () => {
        beforeEach(() => {
            mocks.settings.networth_includeLabyrinthTokens = true;
            mocks.initData.itemDetailMap['/items/labyrinth_token'] = { name: 'Labyrinth Token' };
            mocks.initData.itemDetailMap['/items/seal_of_gathering'] = { name: 'Seal of Gathering' };
        });

        test('are valued through the labyrinth shop, a seal at its tokens', async () => {
            mocks.labyrinthValues['/items/labyrinth_token'] = 7000;
            mocks.labyrinthValues['/items/seal_of_gathering'] = 210_000;
            const token = tokenEl('labyrinth_token', 30);
            const seal = tokenEl('seal_of_gathering', 2);
            await inventoryBadgeManager.calculateItemPrices([token, seal], [], new Map());

            expect(token.dataset.askValue).toBe('210000');
            expect(token.dataset.bidValue).toBe('210000');
            expect(seal.dataset.askPrice).toBe('210000');
            expect(seal.dataset.askValue).toBe('420000');
        });

        test('are already after tax, so net-of-tax mode takes no second cut from a seal', async () => {
            mocks.settings.invSort_netOfTax = true;
            mocks.labyrinthValues['/items/seal_of_gathering'] = 100_000;
            const seal = tokenEl('seal_of_gathering', 2);
            await inventoryBadgeManager.calculateItemPrices([seal], [], new Map());
            expect(Number(seal.dataset.askValue)).toBeCloseTo(200_000);
        });

        test('with no priced shop line stay at zero and are flagged unpriced, not a whole value', async () => {
            const seal = tokenEl('seal_of_gathering', 2);
            await inventoryBadgeManager.calculateItemPrices([seal], [], new Map());
            expect(seal.dataset.askValue).toBe('0');
            expect(seal.dataset.expectPrice).toBe('Seal of Gathering');
        });

        test('are left to ordinary pricing when the switch is off', async () => {
            mocks.settings.networth_includeLabyrinthTokens = false;
            mocks.labyrinthValues['/items/seal_of_gathering'] = 210_000;
            const seal = tokenEl('seal_of_gathering', 2);
            await inventoryBadgeManager.calculateItemPrices([seal], [], new Map());
            expect(seal.dataset.askValue).toBe('0');
        });
    });

    test('a token with no derivable value stays at zero', async () => {
        const el = tokenEl('chimerical_token', 10);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.askValue).toBe('0');
    });

    test('real currencies stay at zero', async () => {
        const el = tokenEl('cowbell', 10);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.askValue).toBe('0');
    });
});

describe('Task Crystals', () => {
    test.each([
        ['left out by the task token switch: no missing price', false, undefined],
        ['counted, with no token value yet: a missing price', true, 'Task Crystal'],
    ])('%s', async (_name, on, expectPrice) => {
        mocks.initData = { itemDetailMap: { '/items/task_crystal': { name: 'Task Crystal' } } };
        mocks.settings.networth_includeTaskTokens = on;
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        el.innerHTML =
            '<svg><use href="/static/items_sprite.svg#task_crystal"></use></svg><div class="Item_count">31</div>';
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect([el.dataset.askValue, el.dataset.expectPrice]).toEqual(['0', expectPrice]);
    });
});

describe('guild credits', () => {
    const CREDIT = '/items/brown_guild_credit';

    function creditEl(count) {
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        el.innerHTML = '<svg><use href="/static/items_sprite.svg#brown_guild_credit"></use></svg>';
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = String(count);
        el.appendChild(countEl);
        return el;
    }

    beforeEach(() => {
        mocks.initData = { itemDetailMap: { [CREDIT]: { name: 'Brown Guild Credit' } } };
        mocks.settings.networth_includeGuildCredits = true;
        mocks.goldPerCredit = { ask: { [CREDIT]: 1000 }, bid: { [CREDIT]: 400 } };
    });

    test('a stack counts toward the ask total at the ask rate and the bid total at the bid rate', async () => {
        const el = creditEl(42);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());

        expect(el.dataset.askPrice).toBe('1000');
        expect(el.dataset.bidPrice).toBe('400');
        expect(el.dataset.askValue).toBe(String(1000 * 42));
        expect(el.dataset.bidValue).toBe(String(400 * 42));
    });

    test('takes no sales tax even in net-of-tax mode (a credit is bought, not sold)', async () => {
        mocks.settings.invSort_netOfTax = true;
        const el = creditEl(2);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.askValue).toBe('2000');
    });

    test('the rate map is built once per pass, not per tile', async () => {
        await inventoryBadgeManager.calculateItemPrices([creditEl(1), creditEl(2), creditEl(3)], [], new Map());
        expect(mocks.goldPerCreditCalls).toBe(2);
    });

    test('under the official value source both totals use the ask-based rate, as net worth does', async () => {
        mocks.settings.networth_valueSource = 'officialValue';
        const el = creditEl(42);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());

        expect(el.dataset.askValue).toBe(String(1000 * 42));
        expect(el.dataset.bidValue).toBe(String(1000 * 42));
        expect(el.dataset.bidPrice).toBe('1000');
        expect(mocks.goldPerCreditCalls).toBe(1);
    });

    test('with no known rate the stack counts 0', async () => {
        mocks.goldPerCredit = { ask: {}, bid: {} };
        const el = creditEl(42);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.askValue).toBe('0');
        expect(el.dataset.bidValue).toBe('0');
    });

    test('the setting off leaves credits out of the totals', async () => {
        mocks.settings.networth_includeGuildCredits = false;
        const el = creditEl(42);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(mocks.goldPerCreditCalls).toBe(0);
        expect(el.dataset.askValue).not.toBe(String(1000 * 42));
    });

    test('credits left out by the setting are not flagged as unpriced', async () => {
        mocks.settings.networth_includeGuildCredits = false;
        const el = creditEl(42);
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.expectPrice).toBeUndefined();
    });
});

describe('icon-first identity on a translated, xlink-only tile', () => {
    test('prices a tile whose icon carries only xlink:href and whose label is not English', async () => {
        mocks.initData = { itemDetailMap: { '/items/radiant_fiber': { name: 'Radiant Fiber' } } };
        mocks.inventory = [
            { itemLocationHrid: '/item_locations/inventory', itemHrid: '/items/radiant_fiber', count: 5 },
        ];
        mocks.priceBatch = new Map([['/items/radiant_fiber:0', { ask: 100, bid: 80 }]]);
        document.body.innerHTML = `
            <div class="Item_itemContainer__q">
                <svg aria-label="Fibre radieuse"><use xlink:href="/static/media/items_sprite.abc.svg#radiant_fiber"></use></svg>
                <div class="Item_count__q">5</div>
            </div>`;
        const el = document.querySelector('[class*="Item_itemContainer"]');
        await inventoryBadgeManager.calculateItemPrices([el], mocks.inventory, new Map());
        expect([el.dataset.askValue, el.dataset.bidValue]).toEqual(['500', '400']);
    });
});

describe('items expected to carry a price (unpriced mark)', () => {
    function itemEl(name, count) {
        const el = document.createElement('div');
        el.className = 'Item_itemContainer';
        const svg = document.createElement('svg');
        svg.setAttribute('aria-label', name);
        el.appendChild(svg);
        const countEl = document.createElement('div');
        countEl.className = 'Item_count';
        countEl.textContent = String(count);
        el.appendChild(countEl);
        return el;
    }

    beforeEach(() => {
        mocks.initData = {
            itemDetailMap: {
                '/items/cheese': { name: 'Cheese' },
                '/items/rare_thing': { name: 'Rare Thing' },
                '/items/trainee_sword': {
                    name: 'Trainee Sword',
                    equipmentDetail: { type: '/equipment_types/main_hand' },
                },
                // The game's coin hrid (not /items/gold_coin, which no game message carries)
                '/items/coin': { name: 'Coin', categoryHrid: '/item_categories/currency' },
            },
        };
        mocks.priceBatch = new Map([['/items/cheese:0', { ask: 100, bid: 90 }]]);
    });

    test('an item with no price at all is flagged by name, a priced one has a value', async () => {
        const unpriced = itemEl('Rare Thing', 3);
        const priced = itemEl('Cheese', 5);
        await inventoryBadgeManager.calculateItemPrices([unpriced, priced], [], new Map());

        expect(unpriced.dataset.askValue).toBe('0');
        expect(unpriced.dataset.expectPrice).toBe('Rare Thing');
        expect(priced.dataset.askValue).toBe('500');
    });

    test('trainee gear and coins are deliberately 0 and carry no flag', async () => {
        const trainee = itemEl('Trainee Sword', 1);
        const coin = itemEl('Coin', 100);
        await inventoryBadgeManager.calculateItemPrices([trainee, coin], [], new Map());

        expect(trainee.dataset.askValue).toBe('0');
        expect(trainee.dataset.expectPrice).toBeUndefined();
        expect(coin.dataset.expectPrice).toBeUndefined();
    });

    test('the coin tile, found by its sprite, stays 0 with no flag even when the book quotes it', async () => {
        mocks.priceBatch.set('/items/coin:0', { ask: 1, bid: 1 });
        const coin = itemEl('Coin', 52_000);
        const use = document.createElement('use');
        use.setAttribute('href', '/static/media/items_sprite.abc.svg#coin');
        coin.querySelector('svg').appendChild(use);
        await inventoryBadgeManager.calculateItemPrices([coin], [], new Map());

        expect([coin.dataset.askValue, coin.dataset.bidValue]).toEqual(['0', '0']);
        expect(coin.dataset.expectPrice).toBeUndefined();
    });

    test('a labyrinth seal left out by its setting, and a guild token, are deliberately 0 with no flag', async () => {
        mocks.settings.networth_includeLabyrinthTokens = false;
        mocks.initData.itemDetailMap['/items/seal_of_gathering'] = { name: 'Seal of Gathering' };
        mocks.initData.itemDetailMap['/items/guild_token'] = {
            name: 'Guild Token',
            categoryHrid: '/item_categories/currency',
        };
        const seal = itemEl('Seal of Gathering', 2);
        const token = itemEl('Guild Token', 40);
        await inventoryBadgeManager.calculateItemPrices([seal, token], [], new Map());

        expect([seal.dataset.askValue, token.dataset.askValue]).toEqual(['0', '0']);
        expect(seal.dataset.expectPrice).toBeUndefined();
        expect(token.dataset.expectPrice).toBeUndefined();
    });

    test('a flag left by an earlier pass is cleared when the tile becomes deliberately 0', async () => {
        const el = itemEl('Trainee Sword', 1);
        el.dataset.expectPrice = 'Stale';
        await inventoryBadgeManager.calculateItemPrices([el], [], new Map());
        expect(el.dataset.expectPrice).toBeUndefined();
    });
});
