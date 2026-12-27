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
    settingHandlers: new Map(),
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
        onSettingChange: (key, handler) => {
            world.settingHandlers.set(handler, key);
            return () => world.settingHandlers.delete(handler);
        },
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        getJSON: async (_key, _store, fallback = null) => fallback,
        get: async (key, _store, fallback = null) => world.stored.get(key) ?? fallback,
        tryGet: async (key) =>
            world.stored.has(key)
                ? { found: true, value: structuredClone(world.stored.get(key)) }
                : { found: false, value: null },
        set: async (key, value) => {
            world.stored.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(structuredClone(world.stored.get(key)), world.stored.has(key));
            if (next !== undefined) world.stored.set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(world.stored.get(key)) };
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
// A walk fills its step's count into that craft's panel a moment later; here a panel keeps the count it opened with
vi.mock('../../utils/react-input.js', () => ({ setReactInputValue: () => {} }));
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
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null, on: () => {}, off: () => {} } }));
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
const { unitsKeptForPlans } = await import('../market/bulk-sell-assistant.js');
const { calculateQueuedMaterialsForAction } = await import('../../utils/material-calculator.js');
const { default: craftingPlanDisplay } = await import('./crafting-plan-display.js');
const { default: craftingPlanWalk } = await import('./crafting-plan-walk.js');
const { default: taskCraftingTrain } = await import('./task-crafting-train.js');
const { default: craftingPlan } = await import('./index.js');

/** Let the claims, sweeps and redraws a press set off land */
const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

let panel = null;
/** Close the panel on screen and open one for another craft, as the game does */
async function openPanel(actionHrid, count, { land = true, trip = null } = {}) {
    closePanel();
    world.bill = trip;
    panel = document.createElement('div');
    panel.className = 'SkillActionDetail_skillActionDetail__1jHU4';
    panel.dataset.action = actionHrid;
    panel.innerHTML = `<input value="${count}">`;
    document.body.appendChild(panel);
    for (const subscriber of [...world.panelSubscribers]) subscriber({ panel, actionHrid });
    if (land) await settle();
    return panel;
}
/** The same, with the marketplace trip a plan sent the player on still open */
async function openPanelKeepingTrip(actionHrid, count, trip) {
    await openPanel(actionHrid, count, { trip });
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
        expect(missingToBuy()).toEqual({ string: 2, log: 1 });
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

describe('a plan claims all it needs, so no other plan is promised the same item', () => {
    const BOW = 'craftingPlan:/items/bow';

    test('materials held in full, and ones no market sells, are claimed with the rest', async () => {
        // 5 bows: 10 lumber (4 held, 6 from 12 logs) and 5 logs, glue; everything but one log in the bag
        world.bag = { '/items/log': 16, '/items/lumber': 4, '/items/glue': 50 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Buy Missing Materials');
        expect(claimsOf(BOW)).toEqual({ '/items/log': 17, '/items/lumber': 4, '/items/glue': 5 });
        expect(world.opened.at(-1).lines).toEqual([{ itemHrid: '/items/log', count: 17 }]);
    });

    test('only an unsellable material short: the plan still claims, and no shopping trip opens', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 4 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Buy Missing Materials');
        expect(claimsOf(BOW)).toEqual({ '/items/log': 25, '/items/glue': 5 });
        expect(world.opened).toEqual([]);
    });

    test('a walk with nothing to buy claims it all, and keeps it when a craft step is done', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        expect(claimsOf(BOW)).toEqual({ '/items/log': 25, '/items/glue': 5 });
        // The lumber is made: 20 logs gone, 10 lumber landed, both still this walk's
        world.bag = { '/items/log': 5, '/items/lumber': 10, '/items/glue': 5 };
        craftingPlanWalk.skip();
        await settle();
        expect(craftingPlanWalk.currentStep().actionHrid).toBe('/actions/crafting/bow');
        expect(claimsOf(BOW)).toEqual({ '/items/log': 5, '/items/lumber': 10, '/items/glue': 5 });
        await openPanel('/actions/crafting/quiver', 3);
        expect(shoppingList()).toEqual({ string: 6, log: 3 });
    });
});

describe('a shopping list does not take a plan’s queued step off the bag on top of that plan’s claim', () => {
    const QUIVER = 'craftingPlan:/items/quiver';
    const LOG = '/items/log';
    const LUMBER = '/actions/crafting/lumber';
    const QUIVERS = '/actions/crafting/quiver';
    const BOW = '/actions/crafting/bow';
    const queue = (...entries) => {
        world.queue = entries.map(([actionHrid, maxCount]) => ({
            actionHrid,
            hasMaxCount: true,
            maxCount,
            currentCount: 0,
        }));
    };
    const claim = (owner, count, actions) => ledger.reserve(owner, [{ itemHrid: LOG, count }], { actions });
    /** Logs an unrelated craft's Missing Mats button is told to buy, wanting every log in the bag */
    const freeToCrossbow = async () => {
        // The lumber panel is drawn for 500 (1,000 logs): what it lacks is what is not free to it
        await openPanel(LUMBER, 500);
        return 1000 - (missingToBuy().log || 0);
    };

    beforeEach(() => {
        world.bag = { [LOG]: 1000, '/items/string': 5000, '/items/glue': 5000 };
        world.bill = null;
    });

    test.each([
        ['less than the claim', 200, 500],
        ['equal to the claim', 500, 500],
        ['more than the claim', 700, 300],
        ['nothing', 0, 500],
    ])('queued %s: %i quivers queued on a 500 log claim leave %i free', async (_name, queued, free) => {
        world.bag['/items/string'] = 0;
        await openPanel(QUIVERS, 500);
        await press('Buy Missing Materials');
        expect(claimsOf(QUIVER)[LOG]).toBe(500);
        const billed = world.bill;
        if (queued) queue([QUIVERS, queued]);
        // The trip for the quivers is still open, so its claim stands
        closePanel();
        await openPanelKeepingTrip(LUMBER, 500, billed);
        expect(1000 - (missingToBuy().log || 0)).toBe(free);
        // Selling is another matter: the queued quivers may be for something else than the claim
        expect(unitsKeptForPlans(LOG)).toBe(500 + queued);
    });

    test('one craft queued for one thing and planned for another: nothing of either is offered for sale', async () => {
        world.bag[LOG] = 1000;
        await claim('craftingPlan:/items/quiver', 500, [QUIVERS]);
        queue([QUIVERS, 500]);
        expect(unitsKeptForPlans(LOG)).toBe(1000);
    });

    test('an action no plan has, and a claim no plan of the queued action made, both count', async () => {
        await claim('goal:1', 300, []);
        await claim('elsewhere', 200, [QUIVERS]);
        queue([BOW, 100]);
        expect(await freeToCrossbow()).toBe(400);
        expect(unitsKeptForPlans(LOG)).toBe(600);
    });

    test('two plans sharing a queued step still each keep their own logs', async () => {
        await claim('a', 300, [QUIVERS, BOW]);
        await claim('b', 300, [QUIVERS]);
        for (const [queued, kept] of [
            [200, 600],
            [600, 600],
            [700, 700],
        ]) {
            queue([QUIVERS, queued]);
            expect(await freeToCrossbow()).toBe(1000 - kept);
        }
        // The shared step covers b, which has no other, and a’s own step covers a, whichever is queued first
        for (const order of [
            [
                [QUIVERS, 300],
                [BOW, 300],
            ],
            [
                [BOW, 300],
                [QUIVERS, 300],
            ],
        ]) {
            queue(...order);
            expect(await freeToCrossbow()).toBe(400);
        }
    });

    test('the asker’s own plan: its claim is not counted, so its queued step is, once', async () => {
        await claim('mine', 500, [LUMBER, QUIVERS]);
        queue([QUIVERS, 300]);
        expect(await freeToCrossbow()).toBe(700);
    });

    test('a reader that leaves the queue out still takes the whole claim off', async () => {
        await claim('a', 500, [QUIVERS]);
        queue([QUIVERS, 500]);
        const [log] = calculateMaterialRequirements(LUMBER, 500, false, { ownerId: 'missingMats' });
        expect(log).toMatchObject({ queued: 0, reserved: 500, available: 500 });
        world.settings.actions_missingMaterialsButton_ignoreQueue = true;
        expect(await freeToCrossbow()).toBe(500);
        expect(shoppingList()).toEqual({ log: 500 });
    });

    test('the shortfall note names only what the claim takes beyond the queue', async () => {
        await claim('a', 500, [QUIVERS]);
        queue([QUIVERS, 200]);
        const [log] = calculateMaterialRequirements(LUMBER, 400, true, { ownerId: 'missingMats' });
        expect(log).toMatchObject({ queued: 200, reserved: 300, available: 500, missing: 300 });
        expect(log.reservedNote).toContain('300 reserved');
        queue([QUIVERS, 500]);
        const [covered] = calculateMaterialRequirements(LUMBER, 400, true, { ownerId: 'missingMats' });
        expect(covered).toMatchObject({ queued: 500, available: 500, missing: 300 });
        expect(covered.reserved).toBeUndefined();
    });

    test('a craft bill and an alchemy bill deduct them once too', async () => {
        const toBuy = () => document.querySelector(`[data-item-hrid="${LOG}"]`)?.getAttribute('data-missing-quantity');
        await claim('a', 500, [QUIVERS]);
        queue([QUIVERS, 500]);
        mountMarketplace();
        await missingMats.openCraftBill([{ actionHrid: LUMBER, numActions: 400 }]);
        await vi.waitFor(() => expect(toBuy()).toBe('300'));
        missingMats.cleanup();
        document.body.innerHTML = '';
        missingMats.initialize();
        mountMarketplace();
        await missingMats.openAlchemyMissingMaterials(LOG, 'coinify', 800);
        await vi.waitFor(() => expect(toBuy()).toBe('300'));
    });
});

describe('random plans, bags, queues, walks and reloads', () => {
    /** Seeded, so a failure is the same run every time */
    const randomFrom = (seed) => () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const ACTIONS = Object.keys(RECIPES);
    const outputOf = (action) => RECIPES[action][0];
    const actionsOf = (action) => [
        action,
        ...Object.keys(RECIPES[action][1]).flatMap((input) => ACTIONS.filter((a) => outputOf(a) === input)),
    ];
    const bagOf = (item) => world.bag[item] || 0;
    /** All a set of crafts uses out of a bag, bought or held: the lumber it has, then logs for the rest */
    function needOf(jobs, free) {
        const need = {};
        for (const [action, count] of jobs) {
            for (const [item, per] of Object.entries(RECIPES[action][1])) need[item] = (need[item] || 0) + per * count;
        }
        const lumber = need['/items/lumber'] || 0;
        const held = Math.min(lumber, free('/items/lumber'));
        need['/items/lumber'] = held;
        need['/items/log'] = (need['/items/log'] || 0) + 2 * (lumber - held);
        return Object.fromEntries(Object.entries(need).filter(([, count]) => count > 0));
    }
    const short = (item) => item.split('/').pop();

    test(
        'nothing is promised twice, and a plan asks only for its need less what is free to it',
        { timeout: 30_000 },
        async () => {
            const random = randomFrom(20261224);
            const roll = (max) => Math.floor(random() * max);
            /** Owner to the crafts its claim is for */
            const jobs = new Map();
            let shown = null;
            let compared = 0;
            let shared = 0;
            let sharedByTwo = 0;
            const freeTo = (actions) => (item) => {
                let left = bagOf(item);
                for (const [owner, claim] of Object.entries(ledger.allReservations())) {
                    if (jobs.get(owner).some((action) => actions.includes(action))) continue;
                    left -= claim.lines.find((line) => line.itemHrid === item)?.count || 0;
                }
                return Math.max(0, left);
            };
            /**
             * Units the queue and the plans hold back from a craft of these actions: all the queue will use, all the
             * other plans claim, less the most that can be the same units. That most is a cut: whichever queued
             * steps are left whole, the rest can cover no more than the plans that have one of them claim.
             */
            const heldBack = (item, actions) => {
                const queued = new Map();
                for (const { actionHrid, maxCount } of world.queue) {
                    const units = (RECIPES[actionHrid][1][item] || 0) * maxCount;
                    if (units) queued.set(actionHrid, (queued.get(actionHrid) || 0) + units);
                }
                const claims = Object.entries(ledger.allReservations())
                    .filter(([owner]) => !jobs.get(owner).some((action) => actions.includes(action)))
                    .map(([owner, { lines }]) => [
                        jobs.get(owner),
                        lines.find((line) => line.itemHrid === item)?.count || 0,
                    ]);
                const sum = (list) => list.reduce((total, units) => total + units, 0);
                const steps = [...queued.keys()];
                let same = Infinity;
                for (let cut = 0; cut < 2 ** steps.length; cut++) {
                    const whole = steps.filter((_, i) => cut & (1 << i));
                    const rest = steps.filter((step) => !whole.includes(step));
                    const covered = claims.filter(([job]) => rest.some((step) => job.includes(step)));
                    same = Math.min(
                        same,
                        sum(whole.map((step) => queued.get(step))) + sum(covered.map(([, units]) => units))
                    );
                }
                if (same > 0) shared++;
                if (same > 0 && claims.filter(([, units]) => units).length > 1) sharedByTwo++;
                return sum([...queued.values()]) + sum(claims.map(([, units]) => units)) - same;
            };
            const checkClaim = (owner, crafts) =>
                expect(claimsOf(owner)).toEqual(needOf(crafts, freeTo(crafts.map(([action]) => action))));

            const checkPanel = () => {
                if (!shown || !panel) return;
                const [action, count] = shown;
                const free = freeTo([action]);
                const need = needOf([shown], free);
                const buys = shoppingList();
                for (const [item, total] of Object.entries(need)) {
                    const toBuy = Math.max(0, total - free(item));
                    expect([item, buys[short(item)] || 0]).toEqual([item, toBuy]);
                    compared++;
                }
                const button = missingToBuy();
                for (const [item, per] of Object.entries(RECIPES[action][1])) {
                    if (item === '/items/glue') continue;
                    const taken = heldBack(item, [action]);
                    const toBuy = Math.max(0, per * count - Math.max(0, bagOf(item) - taken));
                    expect([item, button[short(item)] || 0]).toEqual([item, toBuy]);
                    compared++;
                }
                for (const item of ITEMS.slice(0, 4)) {
                    // Selling keeps every queued unit and every claimed one
                    const queued = world.queue.reduce(
                        (sum, entry) => sum + (RECIPES[entry.actionHrid][1][item] || 0) * entry.maxCount,
                        0
                    );
                    const claimed = Object.values(ledger.allReservations())
                        .flatMap((claim) => claim.lines)
                        .reduce((sum, line) => sum + (line.itemHrid === item ? line.count : 0), 0);
                    expect([item, unitsKeptForPlans(item)]).toEqual([item, queued + claimed]);
                    // The ledger's matching, over every claim at once
                    const queuedBy = calculateQueuedMaterialsForAction(null).byAction(item);
                    const beyond = ledger.reservedElsewhere(item, 0, { queuedBy });
                    expect([item, queued + beyond]).toEqual([item, heldBack(item, [])]);
                    compared++;
                }
            };

            let walking = null;
            for (let step = 0; step < 80; step++) {
                const op = roll(9);
                if (op === 0) {
                    for (const item of ITEMS.slice(0, 4)) world.bag[item] = roll(4) ? roll(60) : 0;
                    world.handlers.get('items_updated')?.forEach((handler) => handler());
                } else if (op === 1 || !panel) {
                    shown = [ACTIONS[roll(ACTIONS.length)], 1 + roll(12)];
                    await openPanel(...shown);
                } else if (op === 2 || op === 3) {
                    const owner = `craftingPlan:${outputOf(shown[0])}`;
                    jobs.set(owner, actionsOf(shown[0]));
                    if (await press('Buy Missing Materials')) checkClaim(owner, [shown]);
                } else if (op === 4) {
                    const owner = `craftingPlan:${outputOf(shown[0])}`;
                    jobs.set(owner, actionsOf(shown[0]));
                    if (await press('Start guided walk')) {
                        walking = { owner, crafts: [shown] };
                        checkClaim(owner, [shown]);
                    }
                } else if (op === 5) {
                    const crafts = ['/actions/crafting/crossbow', '/actions/crafting/bow'].map((a) => [a, 1 + roll(6)]);
                    const plans = crafts.map(([action, count]) => planFor(outputOf(action), count));
                    const owner = 'taskWalk:/items/bow+/items/crossbow';
                    jobs.set(owner, [...new Set(crafts.flatMap(([action]) => actionsOf(action)))]);
                    const tasks = plans.map((plan) => ({ plan, target: { label: plan.itemName } }));
                    if (await taskCraftingTrain.startMergedWalk({ tasks })) {
                        walking = { owner, crafts };
                        await settle();
                        checkClaim(owner, crafts);
                    }
                } else if (op === 6 && walking && craftingPlanWalk.active) {
                    const done = craftingPlanWalk.currentStep();
                    const inputs = done.kind === 'craft' ? Object.entries(RECIPES[done.actionHrid][1]) : [];
                    const lands = inputs.length && inputs.every(([item, per]) => bagOf(item) >= per * done.actions);
                    if (lands) {
                        for (const [item, per] of inputs) world.bag[item] -= per * done.actions;
                        world.bag[done.itemHrid] = bagOf(done.itemHrid) + done.actions;
                    }
                    craftingPlanWalk.skip();
                    await settle();
                    if (done.kind === 'craft' && craftingPlanWalk.active) checkClaim(walking.owner, walking.crafts);
                } else if (op === 7) {
                    world.queue = Array.from({ length: roll(5) }, () => ({
                        actionHrid: ACTIONS[roll(ACTIONS.length)],
                        hasMaxCount: true,
                        maxCount: 1 + roll(8),
                        currentCount: 0,
                    }));
                } else if (op === 8) {
                    // The page is reloaded: what storage holds stays, everything on screen goes
                    const stored = structuredClone([...world.stored]);
                    craftingPlanWalk.stop('');
                    closePanel();
                    shown = null;
                    craftingPlanDisplay.disable();
                    missingMats.cleanup();
                    await settle();
                    world.stored = new Map(stored);
                    ledger._resetReservations();
                    await ledger.loadReservations();
                    missingMats.initialize();
                    craftingPlanDisplay.initialize();
                    taskCraftingTrain.disable();
                    await settle();
                    expect(ledger.allReservations()).toEqual({});
                }
                // Stands for the merged walk's own five second check that its walk is still running
                taskCraftingTrain._checkWalkLive();
                await settle();
                if (panel) await queueMoved();
                checkPanel();
            }
            expect(compared).toBeGreaterThan(200);
            // Queued steps of a plan must have come up, not only queued steps of nothing
            expect(shared).toBeGreaterThan(20);
            expect(sharedByTwo).toBeGreaterThan(5);
        }
    );
});

describe('a walk’s claim follows the bag while the walk runs', () => {
    const BOW = 'craftingPlan:/items/bow';
    const bagMoved = () => world.handlers.get('items_updated')?.forEach((handler) => handler());
    /** The press that queues the current step, as the server answers it */
    let ids = 0;
    function queueStep() {
        const { actionHrid, actions } = craftingPlanWalk.currentStep();
        const row = { id: ++ids, actionHrid, hasMaxCount: true, maxCount: actions, currentCount: 0 };
        world.queue = [...world.queue, row];
        craftingPlanWalk._onActionsUpdated({ endCharacterActions: [row] });
    }

    test('queue, Next, then the output lands: it is held at once and the spent logs are let go', async () => {
        world.bag = { '/items/log': 1000, '/items/glue': 500 };
        await openPanel('/actions/crafting/bow', 100);
        await press('Start guided walk');
        expect(claimsOf(BOW)['/items/log']).toBe(500);

        queueStep();
        craftingPlanWalk.next();
        await settle();
        // Nothing has landed yet; now all 200 lumber do
        world.bag = { '/items/log': 600, '/items/lumber': 200, '/items/glue': 500 };
        world.queue = [];
        bagMoved();
        // Read with no await: a sell press cannot wait
        expect(unitsKeptForPlans('/items/lumber')).toBe(200);
        expect(unitsKeptForPlans('/items/log')).toBe(100);
        await settle();
        expect(world.stored.size).toBe(1);
    });

    test('the claim ends with the walk, though the plan’s panel is still on screen', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        craftingPlanWalk.stop('');
        await settle();
        expect(ledger.allReservations()).toEqual({});
    });

    test('a walk another one replaced lets its claim go', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        craftingPlanWalk.start([{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/crafting/quiver' }], 'other');
        await settle();
        expect(ledger.allReservations()).toEqual({});
    });

    describe('the plan is switched off while the guided walk setting stays on', () => {
        beforeEach(() => craftingPlan.initialize());
        afterEach(() => craftingPlan.disable());
        const switchPlan = async (on) => {
            world.settings.actionPanel_bestCraftingPlan = on;
            for (const [handler, key] of [...world.settingHandlers]) {
                if (key === 'actionPanel_bestCraftingPlan') handler(on);
            }
            await settle();
        };

        test('the plan leaves the panel, and its own walk ends with the claim', async () => {
            world.bag = { '/items/log': 25, '/items/glue': 5 };
            await openPanel('/actions/crafting/bow', 5);
            await press('Start guided walk');
            await switchPlan(false);
            expect(panel.querySelector('#mwi-crafting-plan')).toBeNull();
            expect(panel.textContent).not.toContain('Start guided walk');
            expect(craftingPlanWalk.active).toBe(false);
            expect(ledger.allReservations()).toEqual({});

            // Back on: the open panel gets its plan, and its walk starts again
            await switchPlan(true);
            expect(await press('Start guided walk')).toBe(true);
            expect(craftingPlanWalk.active).toBe(true);
        });

        test('a merged task walk goes on, with its claim', async () => {
            world.bag = { '/items/log': 100, '/items/string': 12, '/items/glue': 5 };
            const plans = [planFor('/items/bow', 5), planFor('/items/crossbow', 4)];
            taskCraftingTrain.initialize();
            await taskCraftingTrain.startMergedWalk({ tasks: plans.map((plan) => ({ plan, target: { label: 'x' } })) });
            const owner = 'taskWalk:/items/bow+/items/crossbow';
            const claimed = claimsOf(owner);
            await switchPlan(false);
            expect(craftingPlanWalk.active).toBe(true);
            expect(claimsOf(owner)).toEqual(claimed);
            expect(claimed['/items/log']).toBeGreaterThan(0);
        });
    });

    test('the merged task walk restates and releases the same way', async () => {
        world.bag = { '/items/log': 100, '/items/string': 12, '/items/glue': 5 };
        const plans = [planFor('/items/bow', 5), planFor('/items/crossbow', 4)];
        taskCraftingTrain.initialize();
        await taskCraftingTrain.startMergedWalk({ tasks: plans.map((plan) => ({ plan, target: { label: 'x' } })) });
        const owner = 'taskWalk:/items/bow+/items/crossbow';
        world.bag = { '/items/log': 72, '/items/lumber': 14, '/items/string': 12, '/items/glue': 5 };
        bagMoved();
        expect(claimsOf(owner)['/items/lumber']).toBe(14);
        expect(claimsOf(owner)['/items/log']).toBe(5);
        craftingPlanWalk.stop('');
        await settle();
        expect(ledger.allReservations()).toEqual({});
    });

    test('a walk waiting on a queued craft does not end of idleness, and one nobody touches does', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        vi.useFakeTimers();
        try {
            craftingPlanWalk.start([
                { key: 'craft:l', kind: 'craft', actionHrid: '/actions/crafting/lumber', actions: 10, itemName: 'x' },
                { key: 'craft:b', kind: 'craft', actionHrid: '/actions/crafting/bow', actions: 5, itemName: 'y' },
            ]);
            queueStep();
            await vi.advanceTimersByTimeAsync(40 * 60_000);
            expect(craftingPlanWalk.active).toBe(true);
            world.queue = [];
            await vi.advanceTimersByTimeAsync(16 * 60_000);
            expect(craftingPlanWalk.active).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

test('a shopping bill’s claim left by a closed page is let go when the feature starts', async () => {
    missingMats.cleanup();
    await ledger.reserve('missingMats', [{ itemHrid: '/items/log', count: 100 }]);
    missingMats.initialize();
    await settle();
    expect(ledger.allReservations()).toEqual({});
});

describe('a walk at its two ends', () => {
    const bagMoved = () => world.handlers.get('items_updated')?.forEach((handler) => handler());
    let ids = 100;
    function queueStep() {
        const { actionHrid, actions } = craftingPlanWalk.currentStep();
        const row = { id: ++ids, actionHrid, hasMaxCount: true, maxCount: actions, currentCount: 0 };
        world.queue = [...world.queue, row];
        craftingPlanWalk._onActionsUpdated({ endCharacterActions: [row] });
    }

    test('once the last step is queued the queue itself holds what is still to be spent', async () => {
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        queueStep();
        craftingPlanWalk.next();
        await settle();
        queueStep();
        await settle();
        expect(craftingPlanWalk.active).toBe(false);
        expect(ledger.allReservations()).toEqual({});
        expect(unitsKeptForPlans('/items/log')).toBe(25);
        world.bag = { '/items/lumber': 10, '/items/glue': 5 };
        world.queue = world.queue.slice(1);
        bagMoved();
        expect(unitsKeptForPlans('/items/lumber')).toBe(10);
        expect(unitsKeptForPlans('/items/glue')).toBe(5);
    });

    test('a walk that opens on a buy step holds what was bought as it lands', async () => {
        world.bag = {};
        await openPanel('/actions/crafting/bow', 5);
        await press('Start guided walk');
        expect(craftingPlanWalk.currentStep().kind).toBe('buy');
        world.bag = { '/items/log': 25, '/items/glue': 5 };
        bagMoved();
        expect(unitsKeptForPlans('/items/log')).toBe(25);
        craftingPlanWalk.stop('');
        await settle();
    });
});
