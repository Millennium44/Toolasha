/** @vitest-environment happy-dom
 *
 * Crafting plans, the guided walk, the merged task walk and the action panel's Missing Mats button on ONE real
 * reservation ledger. Only the game data, storage, navigation and the market prices are doubled: whether a panel
 * counts its own plan's claim against itself, and whether two plans are promised the same item, can only be seen
 * with the real claims.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/** Per action: what it makes and what it eats. `glue` cannot be bought. */
const RECIPES = {
    '/actions/crafting/lumber': ['/items/lumber', { '/items/log': 2 }],
    '/actions/crafting/bow': ['/items/bow', { '/items/lumber': 2, '/items/log': 1, '/items/glue': 1 }],
    '/actions/crafting/crossbow': ['/items/crossbow', { '/items/lumber': 1, '/items/string': 3 }],
    '/actions/crafting/quiver': ['/items/quiver', { '/items/string': 2, '/items/log': 1 }],
};
const ITEMS = ['log', 'lumber', 'glue', 'string', 'bow', 'crossbow', 'quiver'].map((name) => `/items/${name}`);

const world = vi.hoisted(() => ({
    bag: {},
    queue: [],
    settings: {},
    handlers: new Map(),
    panelSubscribers: new Set(),
    refreshSubscribers: new Set(),
    bill: null,
    opened: [],
    stored: new Map(),
}));

vi.mock('../../core/data-manager.js', () => {
    const actionDetailMap = () =>
        Object.fromEntries(
            Object.entries(RECIPES).map(([hrid, [output, inputs]]) => [
                hrid,
                {
                    hrid,
                    type: '/action_types/crafting',
                    inputItems: Object.entries(inputs).map(([itemHrid, count]) => ({ itemHrid, count })),
                    outputItems: [{ itemHrid: output, count: 1 }],
                },
            ])
        );
    const itemDetailMap = () =>
        Object.fromEntries(
            ITEMS.map((hrid) => [
                hrid,
                { hrid, name: hrid.split('/').pop(), ...(hrid === '/items/glue' ? {} : { isTradable: true }) },
            ])
        );
    return {
        default: {
            getInitClientData: () => ({ actionDetailMap: actionDetailMap(), itemDetailMap: itemDetailMap() }),
            getActionDetails: (hrid) => actionDetailMap()[hrid] || null,
            getItemDetails: (hrid) => itemDetailMap()[hrid] || null,
            getInventory: () =>
                Object.entries(world.bag).flatMap(([itemHrid, count]) =>
                    // Two rows and a worn copy: the readers must add the first two and skip the third
                    [
                        { itemHrid, count: Math.floor(count / 2), itemLocationHrid: '/item_locations/inventory' },
                        { itemHrid, count: Math.ceil(count / 2), itemLocationHrid: '/item_locations/inventory' },
                        { itemHrid, count: 1, itemLocationHrid: '/item_locations/back' },
                    ].filter((row) => row.count > 0)
                ),
            getCurrentActions: () => world.queue,
            getCurrentCharacterId: () => 'char1',
            getMarketListings: () => [],
            getSkills: () => [],
            getEquipment: () => new Map(),
            on: (event, handler) => {
                if (!world.handlers.has(event)) world.handlers.set(event, new Set());
                world.handlers.get(event).add(handler);
            },
            off: (event, handler) => world.handlers.get(event)?.delete(handler),
        },
    };
});
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        getSettingValue: (key, fallback) => world.settings[key] ?? fallback,
        getPricingModeDisplayLabel: (mode) => mode,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => world.stored.get(key) ?? fallback,
        tryGet: async (key) =>
            world.stored.has(key)
                ? { found: true, value: structuredClone(world.stored.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            world.stored.set(key, structuredClone(value));
            return true;
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {}, register: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: (panel) => panel?.querySelector('input') || null,
    attachInputListeners: () => () => {},
    performInitialUpdate: (input, callback) => callback(input.value),
    onDetailPanel: (callback) => {
        world.panelSubscribers.add(callback);
        return () => world.panelSubscribers.delete(callback);
    },
    onActionPanelsRefresh: (callback) => {
        world.refreshSubscribers.add(callback);
        return () => world.refreshSubscribers.delete(callback);
    },
    resolveDetailPanel: (panel) => ({ actionHrid: panel?.dataset.action || null }),
}));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToAction: () => true,
    navigateToAlchemyItem: () => ({ opened: false }),
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 1,
    getItemPriceInfo: () => ({ price: 1, source: 'ask', estimated: false }),
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [], itemDetailMap: {} }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [], itemDetailMap: {} }),
}));
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: 1, totalEfficiency: 0 }),
}));
vi.mock('../../utils/artisan-bonus.js', () => ({ artisanBonusFor: () => 0 }));
vi.mock('../../utils/drink-calculator.js', () => ({ artisanTeaShortfall: () => [] }));
vi.mock('../../utils/experience-calculator.js', () => ({ calculateExpPerHour: () => null }));
vi.mock('../../utils/craft-start-eligibility.js', () => ({
    craftPlanEligibility: () => ({ status: 'ready', message: '' }),
    actionStartEligibility: () => ({ status: 'ready' }),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({ default: {} }));
vi.mock('./crafting-plan-calculator.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getGourmetBonus: () => 0,
    computeBestCraftingPlan: (itemHrid, quantity) => planFor(itemHrid, quantity),
}));
vi.mock('../actions/missing-materials-button.js', async (importOriginal) => ({
    ...(await importOriginal()),
    openMaterialsList: async (lines, options) => {
        world.opened.push({ lines, options });
        world.bill = options.ownerId;
        return true;
    },
    openBillOwner: () => world.bill,
}));

/** A plan that crafts everything a recipe makes and buys the rest, one craft per unit */
function planFor(itemHrid, quantity) {
    const recipe = Object.entries(RECIPES).find(([, [output]]) => output === itemHrid);
    const node = { itemHrid, itemName: itemHrid.split('/').pop(), quantity, unitCost: 1, totalCost: quantity };
    if (!recipe) return { ...node, strategy: 'buy', children: [] };
    const [actionHrid, [, inputs]] = recipe;
    return {
        ...node,
        strategy: 'craft',
        actionHrid,
        actionsNeeded: quantity,
        outputCount: 1,
        children: Object.entries(inputs).map(([input, count]) => planFor(input, count * quantity)),
    };
}

const ledger = await import('../../utils/inventory-reservations.js');
const missingMats = await import('../actions/missing-materials-button.js');
const { calculateMaterialRequirements } = await import('../../utils/material-calculator.js');
const { default: craftingPlanDisplay } = await import('./crafting-plan-display.js');
const { default: craftingPlanWalk } = await import('./crafting-plan-walk.js');
const { default: taskCraftingTrain } = await import('./task-crafting-train.js');

/** Let the claims, sweeps and redraws a press set off land */
const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

let panel = null;
/** Close the panel on screen and open one for another craft, as the game does */
async function openPanel(actionHrid, count, { land = true } = {}) {
    closePanel();
    world.bill = null;
    panel = document.createElement('div');
    panel.className = 'SkillActionDetail_skillActionDetail__1jHU4';
    panel.dataset.action = actionHrid;
    panel.innerHTML = `<input value="${count}">`;
    document.body.appendChild(panel);
    for (const subscriber of [...world.panelSubscribers]) subscriber({ panel, actionHrid });
    if (land) await settle();
    return panel;
}
function closePanel() {
    panel?.remove();
    panel = null;
}
const press = async (text) => {
    const button = [...(panel?.querySelectorAll('button') || [])].find((b) => b.textContent === text);
    if (!button) return false;
    button.click();
    await settle();
    return true;
};
const claimsOf = (owner) =>
    Object.fromEntries((ledger.allReservations()[owner]?.lines || []).map((line) => [line.itemHrid, line.count]));
/** The action queue moved, which redraws every open panel */
async function queueMoved() {
    for (const redraw of [...world.refreshSubscribers]) redraw(panel, panel.querySelector('input').value);
    await settle();
}
/** Item to count, off a text naming items as `<name> x<count>` (the button's tooltip, the shopping list's rows) */
const readCounts = (text) =>
    Object.fromEntries(
        [...text.matchAll(/(\w+) [x×]([\d,]+)/g)].map(([, name, count]) => [name, Number(count.replace(/,/g, ''))])
    );
/** What the panel's own Missing Mats button would buy */
const missingToBuy = () => readCounts(panel.querySelector('#mwi-missing-mats-button').title);
/** What the plan section's shopping list says to buy */
const shoppingList = () =>
    Object.assign(
        {},
        ...[...panel.querySelectorAll('[data-mwi-walk-key^="buy:"] > span:first-child')].map((span) =>
            readCounts(span.textContent)
        )
    );

/** The marketplace the Missing Mats button navigates to: its navigation entry and its tab strip */
function mountMarketplace() {
    const market = document.createElement('div');
    market.innerHTML =
        '<div class="NavigationBar_nav__3uuUl"><svg aria-label="navigationBar.marketplace"></svg></div>' +
        '<div class="MuiTabs-flexContainer" role="tablist"><button role="tab">My Listings</button>' +
        '<button role="tab">Market Listings</button></div>';
    document.body.appendChild(market);
    const tabs = market.querySelector('[role="tablist"]');
    Object.defineProperty(tabs, 'offsetParent', { get: () => document.body });
    tabs.getBoundingClientRect = () => ({ width: 100 });
}

beforeEach(async () => {
    world.settings = {
        inventoryReservations: true,
        actionPanel_bestCraftingPlan: true,
        craftingPlan_guidedWalk: true,
        tasks_mergedCraftingWalk: true,
        actions_missingMaterialsButton: true,
        actions_missingMaterialsButton_ignoreQueue: false,
    };
    world.bag = {};
    world.queue = [];
    world.stored.clear();
    world.bill = null;
    world.opened = [];
    ledger._resetReservations();
    missingMats.initialize();
    craftingPlanDisplay.initialize();
    await settle();
});

afterEach(async () => {
    craftingPlanWalk.stop('');
    closePanel();
    document.body.innerHTML = '';
    craftingPlanDisplay.disable();
    taskCraftingTrain.disable();
    missingMats.cleanup();
    await settle();
});

describe('a panel never counts the claim of the plan it is drawn for', () => {
    test('buying for a plan does not make its own Missing Mats button ask for the held part again', async () => {
        world.bag = { '/items/log': 99, '/items/string': 200 };
        await openPanel('/actions/crafting/quiver', 100);
        expect(missingToBuy()).toEqual({ log: 1 });
        expect(await press('Buy Missing Materials')).toBe(true);
        expect(claimsOf('craftingPlan:/items/quiver')['/items/log']).toBe(100);
        await queueMoved();
        expect(missingToBuy()).toEqual({ log: 1 });
        expect(shoppingList()).toEqual({ log: 1 });

        // The same panel for another craft is not that plan's: it is told whose the logs are, until the sweep
        const lines = calculateMaterialRequirements('/actions/crafting/bow', 1, false, { ownerId: 'missingMats' });
        const log = lines.find((line) => line.itemHrid === '/items/log');
        expect(log).toMatchObject({ missing: 1, reserved: 100 });
        expect(log.reservedNote).toContain('Crafting plan: quiver');
    });

    test('a guided walk: every craft it steps through reads the walk’s materials as its own', async () => {
        // 5 bows: 10 lumber (20 logs) and 5 logs, one log short
        world.bag = { '/items/log': 24, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        expect(await press('Start guided walk')).toBe(true);
        expect(claimsOf('craftingPlan:/items/bow')['/items/log']).toBe(25);

        await openPanel('/actions/crafting/lumber', 10);
        expect(missingToBuy()).toEqual({});
        expect(shoppingList()).toEqual({});
        await openPanel('/actions/crafting/bow', 5);
        expect(missingToBuy()).toEqual({ lumber: 10 });
        expect(shoppingList()).toEqual({ log: 1 });

        // A craft that is no part of the walk still leaves the walk its logs
        await openPanel('/actions/crafting/quiver', 10);
        expect(missingToBuy()).toEqual({ string: 20, log: 10 });
        expect(shoppingList()).toEqual({ string: 20, log: 10 });
    });

    test('a merged task walk: the same, for each of its tasks and what they share', async () => {
        const plans = [planFor('/items/bow', 5), planFor('/items/crossbow', 4)];
        world.bag = { '/items/log': 32, '/items/string': 12, '/items/glue': 5 };
        const tasks = plans.map((plan) => ({ plan, target: { label: plan.itemName } }));
        expect(await taskCraftingTrain.startMergedWalk({ tasks })).toBe(true);
        await settle();
        const owner = 'taskWalk:/items/bow+/items/crossbow';
        expect(claimsOf(owner)['/items/log']).toBe(33);

        await openPanel('/actions/crafting/lumber', 14);
        expect(missingToBuy()).toEqual({});
        await openPanel('/actions/crafting/bow', 5);
        expect(shoppingList()).toEqual({});
        await openPanel('/actions/crafting/quiver', 1);
        expect(missingToBuy()).toEqual({ log: 1 });
    });

    test('a claim with no memory of its actions (synced, reloaded) is still known by what its plan makes', async () => {
        world.bag = { '/items/log': 100, '/items/string': 200 };
        for (const owner of ['craftingPlan:/items/quiver', 'taskWalk:/items/bow+/items/quiver']) {
            await openPanel('/actions/crafting/quiver', 100);
            await ledger.reserve(owner, [{ itemHrid: '/items/log', count: 100 }]);
            await settle();
            expect(missingToBuy()).toEqual({});
            expect(shoppingList()).toEqual({});
            await ledger.release(owner);
        }
        // Another plan's, by the same rule: an item whose name only starts the same is not a match
        await ledger.reserve('craftingPlan:/items/quiver_refined', [{ itemHrid: '/items/log', count: 100 }]);
        await settle();
        expect(missingToBuy()).toEqual({ log: 100 });
    });

    test('the Missing Mats bill of a craft is not counted against that craft’s plan', async () => {
        world.bag = { '/items/log': 99, '/items/string': 200 };
        mountMarketplace();
        await openPanel('/actions/crafting/quiver', 100);
        panel.querySelector('#mwi-missing-mats-button').click();
        await vi.waitFor(() => expect(claimsOf('missingMats')['/items/log']).toBe(100));
        await queueMoved();
        expect(shoppingList()).toEqual({ log: 1 });
    });
});

describe('a claim ends with its plan for the panels already drawn', () => {
    test('the next craft’s panel is redrawn once the last plan’s claim is let go', async () => {
        world.bag = { '/items/log': 99, '/items/string': 200 };
        await openPanel('/actions/crafting/quiver', 100);
        await press('Buy Missing Materials');
        await openPanel('/actions/crafting/lumber', 40);
        expect(ledger.allReservations()).toEqual({});
        expect(missingToBuy()).toEqual({});
        expect(shoppingList()).toEqual({});
    });

    test('a walk another surface started does not keep the last plan’s claim', async () => {
        world.bag = { '/items/log': 24, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        craftingPlanWalk.start([{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/crafting/quiver' }], 'other');
        expect(craftingPlanWalk.active).toBe(true);
        await openPanel('/actions/crafting/quiver', 10);
        expect(ledger.allReservations()).toEqual({});
        expect(missingToBuy()).toEqual({ string: 20 });
    });
});
