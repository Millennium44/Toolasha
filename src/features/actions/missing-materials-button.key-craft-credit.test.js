/** @vitest-environment happy-dom
 *
 * Issue #1135: the Consumables panel's craft route for dungeon keys. The craft count was netted by the key's
 * own open buy orders and then frozen, so cancelling the order left the bill without those keys' materials.
 * The bill now re-derives the crafts from the key's live stock and the order credit (order-credit.js).
 * Opened through `openCraftBill` (the real caller), recounted by the same websocket message that moves it.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    inventory: [],
    items: {},
    unclaimed: {},
    listings: [],
    enhancementMaterials: [],
    enhancementCalls: [],
    wholeAttempts: 7,
    settingsEnabled: false,
    // What `calculateMaterialRequirements` hands back to the click handlers —
    // a test sets this before driving `openMissingMaterials`.
    actionMaterials: [],
    calcCalls: [],
    autofill: {
        initialize: vi.fn(),
        cleanup: vi.fn(),
        setPendingCalculation: vi.fn(),
        clearQuantity: vi.fn(),
    },
    wsOn: vi.fn(),
    wsOff: vi.fn(),
    // Off unless a test asks for the Tester shop hand-off
    testerShop: false,
    // The action queue, the production-input part of it, and dataManager listeners
    currentActions: [],
    queuedInputs: new Map(),
    dataListeners: [],
    ignoreQueue: false,
    characterId: 'char1',
    recipes: {},
}));

// The bill's coin total prices through market-data, whose real module wants a socket at load
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getMarketListings: () => state.listings,
        getInitClientData: () => ({ itemDetailMap: state.items, actionDetailMap: {} }),
        getActionDetails: () => null,
        getItemDetails: (hrid) => state.items[hrid] || null,
        getCurrentActions: () => state.currentActions,
        getCurrentCharacterId: () => state.characterId,
        on: (event, handler) => state.dataListeners.push({ event, handler }),
        off: (event, handler) => {
            state.dataListeners = state.dataListeners.filter((l) => !(l.event === event && l.handler === handler));
        },
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) =>
            key === 'actions_missingMaterialsButton_ignoreQueue'
                ? state.ignoreQueue
                : key === 'actions_missingMaterialsButton_countOrders'
                  ? state.countOrders !== false
                  : state.settingsEnabled,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (...args) => state.wsOn(...args), off: (...args) => state.wsOff(...args) },
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: () => null,
    attachInputListeners: () => {},
    performInitialUpdate: () => {},
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({
        panel: null,
        nameElement: null,
        actionName: '',
        actionHrid: null,
        actionDetails: null,
    }),
}));
vi.mock('../../utils/material-calculator.js', () => ({
    mergeMaterialsByItem: (materials) => materials,
    calculateMaterialRequirements: (...args) => {
        state.calcCalls.push(args);
        // Per action inputs by recipe, so the count scales with the crafts asked for
        return (state.recipes[args[0]] || []).map((r) => ({ itemHrid: r.itemHrid, required: r.perAction * args[1] }));
    },
    calculateEnhancementMaterialRequirements: (...args) => {
        state.enhancementCalls.push(args);
        return state.enhancementMaterials;
    },
    calculateEnhancementWholeAttempts: () => state.wholeAttempts,
    calculateQueuedMaterialsForAction: () => state.queuedInputs,
    unclaimedBoughtCount: (itemHrid) => state.unclaimed?.[itemHrid] || 0,
}));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => state.autofill,
    findQuantityInput: (modal) => modal?.querySelector?.('input') ?? null,
}));
// marketplace-tabs.js itself is NOT mocked — its tab creation, dismiss button,
// and clear-all control are exercised for real, the same way lab-sim-ui.test.js
// drives it, so this file is testing the actual DOM the player sees rather than
// a stand-in for it.
vi.mock('./enhancement-display.js', () => ({
    getProtectionItemFromUI: () => null,
    getProtectFromLevelFromUI: () => 0,
    getCurrentEnhancementLevel: () => 0,
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: () => null }));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => state.testerShop,
    // Every line of the test bill is sold, so the whole bill takes the shop path
    testerShopCoinCost: () => (state.testerShop ? 100 : 0),
}));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (...args) => globalThis.__repeatWrites?.(...args),
}));

/**
 * The reservation ledger, doubled at the seam. Its arithmetic belongs to
 * `utils/inventory-reservations.test.js`; what matters here is that the bill
 * nets off other owners and never itself, that the open tabs claim what they
 * are asking for and give it back on the way out, and that a bill built with
 * no owner at all is the bill this file has always asserted.
 */
const ledger = vi.hoisted(() => ({ claims: {}, reserved: [], released: [], listeners: new Set() }));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: (listener) => {
        ledger.listeners.add(listener);
        return () => ledger.listeners.delete(listener);
    },
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservedElsewhere: (itemHrid, level, { excludeOwner } = {}) => {
        let total = 0;
        for (const [owner, byKey] of Object.entries(ledger.claims)) {
            if (owner === excludeOwner) continue;
            total += byKey[`${itemHrid}|${level}`] || 0;
        }
        return total;
    },
    effectiveInventory: (itemHrid, level, { excludeOwner, held } = {}) => {
        let total = 0;
        for (const [owner, byKey] of Object.entries(ledger.claims)) {
            if (owner === excludeOwner) continue;
            total += byKey[`${itemHrid}|${level}`] || 0;
        }
        return Math.max(0, held - total);
    },
    shortfallNote: (short) => `${short} short — reserved by "Goal: Cheese sword"`,
    reserve: async (ownerId, lines) => {
        ledger.reserved.push({ ownerId, lines });
        ledger.claims[ownerId] = Object.fromEntries(
            lines.map((line) => [`${line.itemHrid}|${line.enhancementLevel || 0}`, line.count])
        );
        return true;
    },
    release: (ownerId) => {
        ledger.released.push(ownerId);
        delete ledger.claims[ownerId];
        return Promise.resolve(true);
    },
}));

const missingMaterials = await import('./missing-materials-button.js');
/** The open waits on timers (the marketplace's 200 ms beat): run them on the fake clock */
async function onFakeClock(pending) {
    await vi.advanceTimersByTimeAsync(350);
    return pending;
}
const openCraftBill = (...args) => onFakeClock(missingMaterials.openCraftBill(...args));

const LUMBER = '/items/lumber';
const CHEESE = '/items/cheese';
const ENTRY = '/items/chimerical_entry_key';
const CHEST = '/items/chimerical_chest_key';
const MAKE_ENTRY = '/actions/crafting/chimerical_entry_key';
const MAKE_CHEST = '/actions/crafting/chimerical_chest_key';
const ACTIVE = '/market_listing_status/active';
const FILLED = '/market_listing_status/filled';

/** The real marketplace tab strip, as in missing-materials-button.test.js */
function buildMarketplaceDom() {
    document.body.innerHTML = '';
    const nav = document.createElement('div');
    nav.className = 'NavigationBar_nav__3uuUl';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', 'navigationBar.marketplace');
    nav.appendChild(svg);
    document.body.appendChild(nav);

    const container = document.createElement('div');
    container.className = 'MuiTabs-flexContainer';
    container.setAttribute('role', 'tablist');
    for (const label of ['My Listings', 'Market Listings']) {
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        const badge = document.createElement('span');
        badge.className = 'TabsComponent_badge';
        tab.appendChild(badge);
        container.appendChild(tab);
    }
    document.body.appendChild(container);
    Object.defineProperty(container, 'offsetParent', { get: () => document.body, configurable: true });
    Object.defineProperty(container, 'getBoundingClientRect', { value: () => ({ width: 100 }), configurable: true });

    const root = document.createElement('div');
    root.id = 'root';
    root._reactRootContainer = {
        current: { stateNode: { handleGoToMarketplace: vi.fn() }, child: null, sibling: null },
    };
    document.body.appendChild(root);
    return container;
}

/** One resting buy order for a key, the way `getMarketListings()` holds it */
function order(id, overrides = {}) {
    return {
        id,
        characterID: 7001,
        isSell: false,
        itemHrid: ENTRY,
        enhancementLevel: 0,
        status: ACTIVE,
        orderQuantity: 40,
        filledQuantity: 0,
        unclaimedItemCount: 0,
        ...overrides,
    };
}

const missingNow = (container, hrid = LUMBER) =>
    Number(container.querySelector(`[data-item-hrid="${hrid}"]`)?.getAttribute('data-missing-quantity'));

/** The game's message, in order: the stock changes, the listing follows, then the tabs recount */
async function fire(change) {
    change();
    const handler = state.wsOn.mock.calls.findLast(([event]) => event === '*')[1];
    handler({ type: 'market_listings_updated' });
    await vi.advanceTimersByTimeAsync(350);
}

/** The listings the data manager holds, and the unclaimed units the calculator reads off them */
function setListings(rows) {
    state.listings = rows;
    state.unclaimed = {};
    for (const l of rows) {
        if (l.isSell || l.enhancementLevel > 0) continue;
        state.unclaimed[l.itemHrid] = (state.unclaimed[l.itemHrid] || 0) + l.unclaimedItemCount;
    }
}

const setBag = (counts) => {
    state.inventory = Object.entries(counts).map(([itemHrid, count]) => ({ itemHrid, enhancementLevel: 0, count }));
};

/** What the Consumables panel hands over for a key row: 100 wanted, 40 on order, so 60 short */
const entryCraft = (overrides = {}) => ({
    actionHrid: MAKE_ENTRY,
    numActions: 60,
    keyHrid: ENTRY,
    perCraft: 1,
    count: 60,
    onOrder: 40,
    ...overrides,
});

describe('a key craft bill opened with the key on order (#1135)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        state.items = {
            [LUMBER]: { name: 'Lumber', isTradable: true },
            [CHEESE]: { name: 'Cheese', isTradable: true },
        };
        state.recipes = {
            [MAKE_ENTRY]: [{ itemHrid: LUMBER, perAction: 2 }],
            [MAKE_CHEST]: [
                { itemHrid: LUMBER, perAction: 5 },
                { itemHrid: CHEESE, perAction: 1 },
            ],
        };
        state.inventory = [];
        state.settingsEnabled = false;
        state.queuedInputs = new Map();
        setListings([order(501)]);
    });

    afterEach(() => {
        missingMaterials.cleanup?.();
        vi.useRealTimers();
        state.listings = [];
        state.unclaimed = {};
        state.recipes = {};
    });

    test('opens at the crafts for what is short, the order netted off', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        expect(missingNow(container)).toBe(120);
    });

    test('with open orders not counted, the key order is not netted off the crafts', async () => {
        state.countOrders = false;
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        expect(missingNow(container)).toBe(200);
        state.countOrders = true;
    });

    test('the order resting unfilled changes nothing', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([order(501)]));
        expect(missingNow(container)).toBe(120);
    });

    test('a part fill while the order is open changes nothing', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([order(501, { filledQuantity: 15, unclaimedItemCount: 15 })]));
        expect(missingNow(container)).toBe(120);
    });

    test('a filled order not yet collected changes nothing', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([order(501, { status: FILLED, filledQuantity: 40, unclaimedItemCount: 40 })]));
        expect(missingNow(container)).toBe(120);
    });

    test('a filled order collected into the bag changes nothing (no over-buy)', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([order(501, { status: FILLED, filledQuantity: 40, unclaimedItemCount: 40 })]));
        await fire(() => {
            setBag({ [ENTRY]: 40 });
            setListings([]);
        });
        expect(missingNow(container)).toBe(120);
    });

    // An order not yet synced reads the same way, as ended: that over-estimate is accepted
    test('an order cancelled with nothing filled brings back the crafts for its keys', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([]));
        expect(missingNow(container)).toBe(200);
    });

    test('an order cancelled after a part fill brings back only the undelivered keys', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        await fire(() => setListings([order(501, { filledQuantity: 15, unclaimedItemCount: 15 })]));
        await fire(() => {
            setBag({ [ENTRY]: 15 });
            setListings([]);
        });
        // 100 keys wanted, 15 in the bag: 85 to craft
        expect(missingNow(container)).toBe(170);
    });

    test('two credited orders on one key: one cancelled, the other still open', async () => {
        setListings([order(501, { orderQuantity: 25 }), order(502, { orderQuantity: 15 })]);
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft()]);
        expect(missingNow(container)).toBe(120);
        await fire(() => setListings([order(502, { orderQuantity: 15, filledQuantity: 5, unclaimedItemCount: 5 })]));
        // 501's 25 are a shortfall again; 502's 5 fills are held but were never bought
        expect(missingNow(container)).toBe(170);
    });

    test('perCraft above 1 rounds the crafts up', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft({ perCraft: 3, numActions: 20 })]);
        // ceil(60 / 3) = 20 crafts
        expect(missingNow(container)).toBe(40);
        await fire(() => setListings([]));
        // ceil(100 / 3) = 34 crafts
        expect(missingNow(container)).toBe(68);
    });

    test('an entry key and a chest key sharing a material aggregate into one line, credited once each', async () => {
        setListings([order(501), order(601, { itemHrid: CHEST, orderQuantity: 10 })]);
        const container = buildMarketplaceDom();
        await openCraftBill([
            entryCraft(),
            { actionHrid: MAKE_CHEST, numActions: 30, keyHrid: CHEST, perCraft: 1, count: 30, onOrder: 10 },
        ]);
        expect(missingNow(container)).toBe(120 + 150);
        expect(missingNow(container, CHEESE)).toBe(30);
        // The entry order is cancelled; the chest order is untouched
        await fire(() => setListings([order(601, { itemHrid: CHEST, orderQuantity: 10 })]));
        expect(missingNow(container)).toBe(200 + 150);
        expect(missingNow(container, CHEESE)).toBe(30);
        // The chest order fills and is collected: its units are in the bag, no extra crafts
        await fire(() => {
            setBag({ [CHEST]: 10 });
            setListings([]);
        });
        // The chest order ended (collected): its 10 are held, so the chest crafts stay at 30
        expect(missingNow(container)).toBe(200 + 150);
        expect(missingNow(container, CHEESE)).toBe(30);
    });

    test('a key with no order is unchanged by listings, and keys bought while it is open lower the crafts', async () => {
        setListings([]);
        const container = buildMarketplaceDom();
        await openCraftBill([entryCraft({ count: 100, numActions: 100, onOrder: 0 })]);
        expect(missingNow(container)).toBe(200);
        await fire(() => setListings([]));
        expect(missingNow(container)).toBe(200);
        await fire(() => setBag({ [ENTRY]: 30 }));
        expect(missingNow(container)).toBe(140);
        // Bought up to the whole count: nothing left to craft, and the tab says so rather than keeping the old figure
        await fire(() => setBag({ [ENTRY]: 100 }));
        expect(missingNow(container)).toBe(0);
    });

    test('keys already held and uncollected at the open stay netted once', async () => {
        setBag({ [ENTRY]: 10 });
        setListings([order(501, { status: FILLED, filledQuantity: 40, orderQuantity: 40, unclaimedItemCount: 20 })]);
        const container = buildMarketplaceDom();
        // wanted 100, bag 10, unclaimed 20, nothing on order: 70 short
        await openCraftBill([entryCraft({ count: 70, numActions: 70, onOrder: 0 })]);
        expect(missingNow(container)).toBe(140);
        await fire(() => {
            setBag({ [ENTRY]: 30 });
            setListings([]);
        });
        expect(missingNow(container)).toBe(140);
    });

    test('a craft with no key is the fixed number of actions it was opened with', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([{ actionHrid: MAKE_ENTRY, numActions: 7 }]);
        expect(missingNow(container)).toBe(14);
        await fire(() => setBag({ [ENTRY]: 50 }));
        expect(missingNow(container)).toBe(14);
    });
});

describe('a key its open order covers at the open (#1139)', () => {
    const ORE = '/items/ore';
    const claimed = (hrid) => ledger.claims.missingMats?.[`${hrid}|0`];
    const tabFor = (container, hrid) => container.querySelector(`[data-item-hrid="${hrid}"]`);
    /** The entry key is covered by a resting order for all 100; the chest key is short 30 and opens the bill */
    const covered = () => entryCraft({ count: 0, numActions: 0, onOrder: 100 });
    const chestCraft = () => ({
        actionHrid: MAKE_CHEST,
        numActions: 30,
        keyHrid: CHEST,
        perCraft: 1,
        count: 30,
        onOrder: 0,
    });
    const rest = (extra = {}) => order(501, { orderQuantity: 100, ...extra });

    beforeEach(() => {
        vi.useFakeTimers();
        state.items = {
            [ORE]: { name: 'Ore', isTradable: true },
            [CHEESE]: { name: 'Cheese', isTradable: true },
        };
        state.recipes = {
            [MAKE_ENTRY]: [{ itemHrid: ORE, perAction: 2 }],
            [MAKE_CHEST]: [{ itemHrid: CHEESE, perAction: 1 }],
        };
        state.inventory = [];
        state.settingsEnabled = false;
        state.queuedInputs = new Map();
        ledger.claims = {};
        setListings([rest()]);
    });

    afterEach(() => {
        missingMaterials.cleanup?.();
        vi.useRealTimers();
        state.listings = [];
        state.unclaimed = {};
        state.recipes = {};
        ledger.claims = {};
    });

    test('opens with no tab and no claim for the covered key', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        expect(missingNow(container, CHEESE)).toBe(30);
        expect(tabFor(container, ORE)).toBeNull();
        expect(claimed(ORE)).toBeUndefined();
    });

    test('the order still open, even part filled, adds no tab', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        await fire(() => setListings([rest({ filledQuantity: 20, unclaimedItemCount: 20 })]));
        expect(tabFor(container, ORE)).toBeNull();
        expect(claimed(ORE)).toBeUndefined();
    });

    test('the order cancelled adds the tab, with the crafts for all its keys, and claims it', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        await fire(() => setListings([]));
        expect(missingNow(container, ORE)).toBe(200);
        expect(claimed(ORE)).toBe(200);
        expect(missingNow(container, CHEESE)).toBe(30);
        // The tab is an open one in every way: it keeps counting, once
        await fire(() => setBag({ [ENTRY]: 40 }));
        expect(missingNow(container, ORE)).toBe(120);
        expect(claimed(ORE)).toBe(120);
        expect(container.querySelectorAll(`[data-item-hrid="${ORE}"]`)).toHaveLength(1);
    });

    test('an order bigger than the need brings back only the credited keys when cancelled', async () => {
        // The target needs 10 keys and a 100-key order covers them: only 10 were credited
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), entryCraft({ count: 0, numActions: 0, onOrder: 10 })]);
        await fire(() => setListings([]));
        expect(missingNow(container, ORE)).toBe(20);
        expect(claimed(ORE)).toBe(20);
    });

    test('two orders covering a need with surplus: cancelling the small one brings back nothing, both brings back the need', async () => {
        // 10 keys needed, 5 + 95 on order: 10 credited
        setListings([order(501, { orderQuantity: 5 }), order(502, { orderQuantity: 95 })]);
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), entryCraft({ count: 0, numActions: 0, onOrder: 10 })]);
        await fire(() => setListings([order(502, { orderQuantity: 95 })]));
        expect(tabFor(container, ORE)).toBeNull();
        // Then the 95 is cancelled too: nothing left on order, the whole 10-key need comes back
        await fire(() => setListings([]));
        expect(missingNow(container, ORE)).toBe(20);
    });

    test('two orders with surplus: cancelling the big one leaves the small one short of the need', async () => {
        setListings([order(501, { orderQuantity: 5 }), order(502, { orderQuantity: 95 })]);
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), entryCraft({ count: 0, numActions: 0, onOrder: 10 })]);
        await fire(() => setListings([order(501, { orderQuantity: 5 })]));
        // 5 still on order for a 10-key need: 5 keys to craft, 2 ore each
        expect(missingNow(container, ORE)).toBe(10);
    });

    test('a surplus order part filled past the need, then cancelled, brings back nothing', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), entryCraft({ count: 0, numActions: 0, onOrder: 10 })]);
        await fire(() => {
            setBag({ [ENTRY]: 50 });
            setListings([]);
        });
        expect(tabFor(container, ORE)).toBeNull();
    });

    test('cancelled after a part fill: only the undelivered keys come back', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        await fire(() => setListings([rest({ filledQuantity: 15, unclaimedItemCount: 15 })]));
        await fire(() => {
            setBag({ [ENTRY]: 15 });
            setListings([]);
        });
        expect(missingNow(container, ORE)).toBe(170);
    });

    test('filled and collected adds no tab and no claim', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        await fire(() => setListings([rest({ status: FILLED, filledQuantity: 100, unclaimedItemCount: 100 })]));
        await fire(() => {
            setBag({ [ENTRY]: 100 });
            setListings([]);
        });
        expect(tabFor(container, ORE)).toBeNull();
        expect(claimed(ORE)).toBeUndefined();
    });

    test('a covered key alone never opens a bill', async () => {
        const container = buildMarketplaceDom();
        expect(await openCraftBill([covered()])).toBe(false);
        expect(tabFor(container, ORE)).toBeNull();
    });

    test('a stack that is not short gets no tab and no claim', async () => {
        const container = buildMarketplaceDom();
        await openCraftBill([chestCraft(), covered()]);
        setBag({ [ORE]: 500 });
        await fire(() => setListings([]));
        expect(tabFor(container, ORE)).toBeNull();
        expect(claimed(ORE)).toBeUndefined();
    });
});
