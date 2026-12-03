/** @vitest-environment happy-dom
 *
 * "Plan for the best protection" with a Philosopher's Mirror route: the bill, the E fill and the summary box.
 * The buttons and the box are driven through their real callers (the Missing Mats panel path, a real E click,
 * the box's sync), on fixtures with several copy levels, quantities of three, held copies and a refined item.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const SETTING = 'enhanceSim_planBestProtection';
const state = vi.hoisted(() => ({
    settings: {},
    items: {},
    inventory: [],
    path: null,
    protItem: null,
    protFrom: 0,
    current: 0,
    target: 16,
    writes: [],
    compare: null,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => state.inventory,
        getInitClientData: () => ({ itemDetailMap: state.items, actionDetailMap: {} }),
        getActionDetails: () => null,
        getItemDetails: (hrid) => state.items[hrid] || null,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'char1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => state.settings[key] ?? false },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
// The bill's coin total prices through market-data, whose real module wants a socket at load
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: (panel) => panel.querySelector('[class*="maxActionCountInput"] input'),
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
// Attempts that depend on the level and the Protect From asked for, so a fill built on another copy cannot match
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    mergeMaterialsByItem: (await importOriginal()).mergeMaterialsByItem,
    calculateMaterialRequirements: () => [],
    calculateEnhancementMaterialRequirements: () => [],
    calculateEnhancementWholeAttempts: (_item, start, target, protectFrom) => 100 * (target - start) + protectFrom,
    calculateQueuedMaterialsForAction: () => new Map(),
    unclaimedBoughtCount: () => 0,
}));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: vi.fn(),
        cleanup: vi.fn(),
        setPendingCalculation: vi.fn(),
        clearQuantity: vi.fn(),
    }),
    findQuantityInput: () => null,
}));
vi.mock('./enhancement-display.js', () => ({
    getProtectionItemFromUI: () => state.protItem,
    getProtectFromLevelFromUI: () => state.protFrom,
    getCurrentEnhancementLevel: () => state.current,
    getTargetLevelFromUI: () => state.target,
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () => state.path,
    getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
    compareProtectionCosts: () => state.compare,
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({
        enhancingLevel: 120,
        houseLevel: 8,
        toolBonus: 12,
        speedBonus: 0,
        teas: { blessed: false },
        guzzlingBonus: 1,
        blessedTeaBonus: 0.01,
        conservation: 0,
    }),
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/game-lookups.js', () => ({
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerShopCoinCost: () => 0,
    testerGearPrice: () => null,
    MIRROR_HRID: '/items/philosophers_mirror',
}));
vi.mock('../../utils/react-input.js', () => ({
    setReactInputValue: (input, value) => {
        state.writes.push(value);
        input.value = String(value);
    },
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservedElsewhere: () => 0,
    effectiveInventory: (_h, _l, { held } = {}) => held,
    shortfallNote: () => '',
    reserve: async () => true,
    release: async () => true,
}));

const plan = await import('./best-protection-plan.js');
const missingMaterials = await import('./missing-materials-button.js');
const { syncExpectedActionsButton, EXPECTED_ACTIONS_BUTTON_CLASS } =
    await import('./enhance-expected-actions-button.js');
const { syncPlanSummaryBox, removePlanSummaryBox, PLAN_BOX_ID } = await import('./plan-summary-box.js');

const REFINED = '/items/refined_bow';
const BASE = '/items/cursed_bow';
const CHEESE = '/items/holy_cheese';
const PROT = '/items/mirror_of_protection';
const MIRROR = '/items/philosophers_mirror';

/** A refined item's mirror route: primary +8 x1, plain copies +8 x3 and +6 x2, 7 mirrors, protection from +5 / +3 */
function mirrorStrategy({ mirrorPrice = 1000000, protPartial = false, protectionLine = true } = {}) {
    const consumedItems = [
        { level: 8, quantity: 1, itemHrid: REFINED, primary: true, protectFrom: 5, attempts: 500, protections: 4 },
        { level: 8, quantity: 3, itemHrid: BASE, primary: false, protectFrom: 5, attempts: 500, protections: 4 },
        { level: 6, quantity: 2, itemHrid: BASE, primary: false, protectFrom: 3, attempts: 120, protections: 1 },
    ];
    const bill = [
        { itemHrid: CHEESE, name: 'Holy Cheese', count: 2240 * 2, unitPrice: 100, totalCost: 0, kind: 'material' },
        ...(protectionLine
            ? [
                  {
                      itemHrid: PROT,
                      name: 'Mirror of Protection',
                      count: 4 + 12 + 2,
                      unitPrice: 5000,
                      totalCost: 0,
                      kind: 'protection',
                      ...(protPartial ? { partial: true } : {}),
                  },
              ]
            : []),
        {
            itemHrid: MIRROR,
            name: "Philosopher's Mirror",
            count: 7,
            unitPrice: mirrorPrice,
            totalCost: 0,
            kind: 'mirror',
        },
        { itemHrid: REFINED, name: 'Refined Bow', count: 1, unitPrice: 3000, totalCost: 0, kind: 'base' },
        { itemHrid: BASE, name: 'Cursed Bow', count: 5, unitPrice: 200, totalCost: 0, kind: 'base' },
    ];
    return {
        optimalStrategy: {
            protectFrom: 5,
            protectionItemHrid: null,
            usedMirror: true,
            mirrorCount: 7,
            copyItemHrid: BASE,
            consumedItems,
            materialBill: bill,
        },
    };
}

function singleStrategy(extra = {}) {
    return {
        optimalStrategy: {
            protectFrom: 12,
            protectionItemHrid: PROT,
            protectionAskPrice: 5000,
            usedMirror: false,
            materialBill: [
                { itemHrid: CHEESE, name: 'Holy Cheese', count: 1000, unitPrice: 100, kind: 'material' },
                { itemHrid: PROT, name: 'Mirror of Protection', count: 3, unitPrice: 5000, kind: 'protection' },
            ],
            ...extra,
        },
    };
}

const hold = (itemHrid, enhancementLevel, count) => ({ itemHrid, enhancementLevel, count });

let panel;

function mountPanel(repeat = '∞') {
    document.body.innerHTML =
        `<div class="SkillActionDetail_enhancingComponent__17bOx" data-mwi-item-hrid="${REFINED}">` +
        `<div class="game-input"><span>Target Level</span><input type="number" value="${state.target}"></div>` +
        `<div class="SkillActionDetail_maxActionCountInput__g"><span>Repeat</span>` +
        `<input type="text" value="${repeat}"><button>1</button><button>∞</button></div>` +
        `<div class="right-column"><div class="costs">Costs</div></div></div>`;
    panel = document.querySelector('.SkillActionDetail_enhancingComponent__17bOx');
    return panel;
}

/** A stand-in for the Missing Mats button, for the tests that drive the box on its own */
function addStandInButton() {
    const button = document.createElement('button');
    button.id = 'mwi-missing-mats-button';
    panel.querySelector('.right-column').appendChild(button);
    return button;
}

async function openMissingMats() {
    missingMaterials.initialize();
    await vi.advanceTimersByTimeAsync(600);
}

const boxText = () => document.getElementById(PLAN_BOX_ID)?.textContent ?? null;
const mmButton = () => panel.querySelector('#mwi-missing-mats-button');

beforeEach(() => {
    vi.useFakeTimers();
    state.settings = { actions_missingMaterialsButton: true, enhanceSim_expectedActionsButton: true, [SETTING]: true };
    state.items = {
        [REFINED]: { name: 'Refined Bow', itemLevel: 80, isTradable: true },
        [BASE]: { name: 'Cursed Bow', itemLevel: 80, isTradable: true },
        [CHEESE]: { name: 'Holy Cheese', isTradable: true },
        [PROT]: { name: 'Mirror of Protection', isTradable: true },
        [MIRROR]: { name: "Philosopher's Mirror", isTradable: true },
    };
    state.inventory = [];
    state.path = mirrorStrategy();
    state.protItem = null;
    state.protFrom = 0;
    state.current = 0;
    state.target = 16;
    state.writes = [];
    state.compare = null;
});

afterEach(() => {
    missingMaterials.cleanup?.();
    removePlanSummaryBox(panel);
    vi.useRealTimers();
});

describe('the plan', () => {
    test('a mirror route is planned for real, with each copy built its own way', () => {
        const p = plan.resolveBestProtectionPlan(REFINED, 16);
        expect(p.route).toBe('mirror');
        expect(p.protectionItemHrid).toBe(PROT);
        expect(p.mirrorCount).toBe(7);
        expect(p.leaves.map((l) => [l.level, l.quantity, l.protectFrom])).toEqual([
            [8, 1, 5],
            [8, 3, 5],
            [6, 2, 3],
        ]);
    });

    test('the setting off plans nothing', () => {
        state.settings[SETTING] = false;
        expect(plan.resolveBestProtectionPlan(REFINED, 16)).toBeNull();
    });

    test("a Philosopher's Mirror in the slot is the player's own route and is never replaced", () => {
        expect(plan.isProtectionUnset(MIRROR, 0)).toBe(false);
        expect(plan.isProtectionUnset(MIRROR, 7)).toBe(false);
    });

    test('an item above +0 falls back to the best route without mirrors, and says so', () => {
        const p = plan.resolveBestProtectionPlan(REFINED, 16, { startLevel: 3 });
        expect(p.route).toBe('single');
        expect(p.mirrorSkipped).toBe(true);
        expect(plan.describeBestProtectionPlan(p, true)).toContain('above +0');
    });

    test('protections spent with no protection line to buy them are not planned', () => {
        state.path = mirrorStrategy({ protectionLine: false });
        expect(plan.resolveBestProtectionPlan(REFINED, 16)).toBeNull();
    });

    test('a plan with no mirrors keeps the single-item shape', () => {
        state.path = singleStrategy();
        const p = plan.resolveBestProtectionPlan(REFINED, 16);
        expect(p).toMatchObject({ route: 'single', protectFrom: 12, protectionItemHrid: PROT, mirrorSkipped: false });
    });
});

describe('the bill of a mirror route', () => {
    const lines = (held = []) => {
        state.inventory = held;
        return plan.mirrorRouteRequirements(plan.resolveBestProtectionPlan(REFINED, 16));
    };
    const byHrid = (rows, hrid) => rows.find((l) => l.itemHrid === hrid);

    test('with nothing held, everything the route needs is missing: materials, protection, mirrors, both +0 lineages', () => {
        const rows = lines();
        expect(byHrid(rows, CHEESE)).toMatchObject({ required: 4480, missing: 4480 });
        expect(byHrid(rows, PROT)).toMatchObject({ required: 18, missing: 18 });
        expect(byHrid(rows, MIRROR)).toMatchObject({ required: 7, missing: 7 });
        expect(byHrid(rows, REFINED)).toMatchObject({ required: 1, missing: 1 });
        expect(byHrid(rows, BASE)).toMatchObject({ required: 5, missing: 5 });
    });

    test('held copies at a leaf exact level cover that leaf: its materials, protection and +0 copy', () => {
        // Two of the three plain +8 copies and the refined +8 held
        const rows = lines([hold(BASE, 8, 2), hold(REFINED, 8, 1)]);
        // Left to build: one plain +8 (500 attempts, 4 prot) and two +6 (240 attempts, 2 prot) of 2240 attempts, 18 prot
        expect(byHrid(rows, CHEESE).required).toBe(Math.ceil((4480 * 740) / 2240 - 1e-9));
        expect(byHrid(rows, PROT).required).toBe(6);
        expect(byHrid(rows, REFINED)).toBeUndefined();
        expect(byHrid(rows, BASE).required).toBe(3);
        // The mirrors are all still needed
        expect(byHrid(rows, MIRROR).required).toBe(7);
    });

    test('a copy at the wrong level covers nothing', () => {
        const rows = lines([hold(BASE, 7, 5), hold(BASE, 9, 5), hold(REFINED, 6, 1)]);
        expect(byHrid(rows, PROT).required).toBe(18);
    });

    test('plain +0 copies held come off the +0 need, and an enhanced one in the bag is not a +0', () => {
        const rows = lines([hold(BASE, 0, 4), hold(BASE, 8, 0)]);
        expect(byHrid(rows, BASE)).toMatchObject({ required: 5, have: 4, missing: 1 });
    });

    test('with every copy held only the mirrors are left to buy', () => {
        const rows = lines([hold(REFINED, 8, 1), hold(BASE, 8, 3), hold(BASE, 6, 2)]);
        expect(rows.map((l) => l.itemHrid)).toEqual([MIRROR]);
    });

    test('Copies scales the route, and what is held counts once', () => {
        state.inventory = [hold(BASE, 6, 2)];
        const rows = plan.mirrorRouteRequirements(plan.resolveBestProtectionPlan(REFINED, 16), { copies: 3 });
        expect(byHrid(rows, MIRROR).required).toBe(21);
        // 3 x two +6 copies needed, two held
        expect(
            plan.mirrorRouteSteps(plan.resolveBestProtectionPlan(REFINED, 16), undefined, 3).find((s) => s.level === 6)
        ).toMatchObject({
            needed: 6,
            held: 2,
            toBuildWhole: 4,
        });
    });

    test('an unrefined item shares one pool of held copies between its primary and its copies', () => {
        const unrefined = {
            route: 'mirror',
            itemHrid: BASE,
            targetLevel: 12,
            protectFrom: 5,
            protectionItemHrid: PROT,
            mirrorCount: 4,
            leaves: [
                { level: 8, quantity: 1, itemHrid: BASE, primary: true, protectFrom: 5, attempts: 10, protections: 1 },
                { level: 8, quantity: 3, itemHrid: BASE, primary: false, protectFrom: 5, attempts: 10, protections: 1 },
            ],
            bill: [{ itemHrid: BASE, name: 'Cursed Bow', count: 4, unitPrice: 200, kind: 'base' }],
            unitPrices: {},
        };
        const steps = plan.mirrorRouteSteps(unrefined, () => 2);
        expect(steps.map((s) => [s.primary, s.needed, s.held, s.toBuildWhole])).toEqual([
            [true, 1, 1, 0],
            [false, 3, 1, 2],
        ]);
    });
});

describe('the summary', () => {
    const summarize = (held = [], options = {}) => {
        state.inventory = held;
        return plan.summarizeBestProtectionPlan(plan.resolveBestProtectionPlan(REFINED, 16), undefined, options);
    };

    test('a mirror route lists its steps, what it buys with a coin total, and the next copy', () => {
        const s = summarize();
        expect(s.route).toBe('mirror');
        expect(s.mirrorsNeeded).toBe(7);
        expect(s.steps.map((x) => [x.level, x.needed, x.held, x.toBuild, x.protectFrom])).toEqual([
            [6, 2, 0, 2, 3],
            [8, 1, 0, 1, 5],
            [8, 3, 0, 3, 5],
        ]);
        expect(s.buys.map((b) => [b.itemHrid, b.count])).toEqual([
            [CHEESE, 4480],
            [PROT, 18],
            [MIRROR, 7],
            [BASE, 5],
            [REFINED, 1],
        ]);
        expect(s.total).toEqual({
            coins: 4480 * 100 + 18 * 5000 + 7 * 1000000 + 3000 + 5 * 200,
            unpriced: false,
            estimated: false,
            lowerBound: false,
        });
        // The next copy is the lowest uncovered one, built with its own Protect From
        expect(s.next).toMatchObject({ kind: 'build', level: 6, protectFrom: 3, attempts: 603 });
        expect(s.lines[0]).toContain('build 2× +6 Cursed Bow (prot from +3, Mirror of Protection), 1× +8 Refined Bow');
        expect(s.lines[0]).toContain("7 Philosopher's Mirrors to +16");
        expect(s.lines[1]).toContain('Buys:');
        expect(s.lines[1]).toContain('≈');
        expect(s.lines[2]).toBe('Next: build a +6 copy (E fills 603 attempts)');
        expect(s.text).toContain('buys');
    });

    test('an unpriced mirror is never 0: the total is a floor and says so', () => {
        state.path = mirrorStrategy({ mirrorPrice: 0 });
        const s = summarize();
        expect(s.buys.find((b) => b.itemHrid === MIRROR)).toMatchObject({ unpriced: true, totalCost: 0 });
        expect(s.total).toMatchObject({ unpriced: true, lowerBound: true });
        expect(s.lines[1]).toContain('≥');
        expect(s.lines[1]).toContain('⚠');
    });

    test('a bill with no price on any line says so instead of showing a zero floor', () => {
        const s = plan.summarizeBestProtectionPlan(
            {
                route: 'single',
                itemHrid: BASE,
                targetLevel: 5,
                protectFrom: 3,
                protectionItemHrid: PROT,
                unitPrices: {},
            },
            undefined,
            {
                requirements: [
                    { itemHrid: PROT, itemName: 'Mirror of Protection', missing: 4, isTradeable: true, unitPrice: 0 },
                ],
            }
        );
        expect(s.total).toMatchObject({ coins: 0, unpriced: true, lowerBound: true });
        expect(s.text).toContain('no price');
        expect(s.text).not.toMatch(/≥ 0/);
    });

    test('a protection price that is only an estimate marks the total', () => {
        state.path = mirrorStrategy({ protPartial: true });
        const s = summarize();
        expect(s.total).toMatchObject({ unpriced: false, estimated: true, lowerBound: true });
    });

    test('some leaves held: they show as held, and the next copy is the first one not covered', () => {
        const s = summarize([hold(BASE, 6, 2)]);
        expect(s.steps[0]).toMatchObject({ level: 6, needed: 2, held: 2, toBuild: 0 });
        expect(s.next).toMatchObject({ kind: 'build', level: 8, primary: true, protectFrom: 5, attempts: 805 });
        expect(s.lines[0]).toContain('2 held');
    });

    test('every leaf held: the next step is the mirror combines, one action per mirror', () => {
        const s = summarize([hold(REFINED, 8, 1), hold(BASE, 8, 3), hold(BASE, 6, 2)]);
        expect(s.next).toEqual({ kind: 'combine', mirrors: 7 });
        expect(s.buys.map((b) => b.itemHrid)).toEqual([MIRROR]);
        expect(s.lines[2]).toContain('combine');
    });

    test('a single-item plan summarizes in one line from the lines it is given', () => {
        state.path = singleStrategy();
        const p = plan.resolveBestProtectionPlan(REFINED, 16);
        const s = plan.summarizeBestProtectionPlan(p, undefined, {
            requirements: [
                { itemHrid: PROT, itemName: 'Mirror of Protection', missing: 40, isTradeable: true },
                { itemHrid: CHEESE, itemName: 'Holy Cheese', missing: 0, isTradeable: true },
            ],
        });
        expect(s.lines).toHaveLength(1);
        expect(s.lines[0]).toContain('protect from +12 with Mirror of Protection');
        expect(s.lines[0]).toContain('40 Mirror of Protection');
        expect(s.total.coins).toBe(200000);
    });

    test('a single-item plan without lines does not invent a total', () => {
        state.path = singleStrategy();
        const s = plan.summarizeBestProtectionPlan(plan.resolveBestProtectionPlan(REFINED, 16));
        expect(s.buys).toBeNull();
        expect(s.total).toBeNull();
    });
});

describe('through the buttons and the box', () => {
    test('the Missing Mats button buys the whole route, E fills the next copy, the box shows both', async () => {
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        syncPlanSummaryBox(panel, REFINED);

        const title = mmButton().title;
        expect(mmButton().textContent).toContain('5 items');
        expect(title).toContain("Philosopher's Mirror ×7");
        expect(title).toContain('Cursed Bow ×5');

        panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`).click();
        expect(state.writes.at(-1)).toBe(603);

        const text = boxText();
        expect(text).toContain('Mirror route');
        expect(text).toContain('Next: build a +6 copy (E fills 603 attempts)');
        // The box is its own element, right before the Missing Mats button
        expect(document.getElementById(PLAN_BOX_ID).nextElementSibling).toBe(mmButton());
    });

    test('holding every copy: the bill buys only mirrors and E fills the mirror combines', async () => {
        state.inventory = [hold(REFINED, 8, 1), hold(BASE, 8, 3), hold(BASE, 6, 2)];
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);

        expect(mmButton().textContent).toContain('1 item');
        expect(mmButton().title).toContain("Philosopher's Mirror ×7");
        const e = panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
        e.click();
        expect(state.writes.at(-1)).toBe(7);
        expect(e.title).toContain('mirror combines');
    });

    test('the box lines match what Missing Mats buys', async () => {
        state.inventory = [hold(BASE, 8, 3), hold(REFINED, 8, 1)];
        mountPanel();
        await openMissingMats();
        syncPlanSummaryBox(panel, REFINED);
        const buys = boxText();
        const names = mmButton().title.match(/Will buy: ([^\n]*)/)[1];
        // Every item the button lists is in the box's Buys line, and the ones held are in neither
        for (const entry of names.split(', ')) expect(buys).toContain(entry.split(' ×')[0]);
        expect(buys).not.toContain('Refined Bow ×');
    });

    test('a plan with no mirrors keeps its old behavior: one line in the box, the bill and E on one route', async () => {
        state.path = singleStrategy();
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`).click();
        expect(state.writes.at(-1)).toBe(100 * 16 + 12);
        expect(document.getElementById(PLAN_BOX_ID).children).toHaveLength(1);
        expect(boxText()).toContain('Best plan: protect from +12');
    });

    test('the box rides with the Missing Mats button: no button, no box; it survives the button being redrawn', async () => {
        mountPanel();
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();

        await openMissingMats();
        const box = document.getElementById(PLAN_BOX_ID);
        expect(box).not.toBeNull();
        expect(box.nextElementSibling).toBe(mmButton());
        // The button is drawn again: one box, still right before the new button
        missingMaterials.cleanup?.();
        missingMaterials.initialize();
        await vi.advanceTimersByTimeAsync(600);
        expect(document.querySelectorAll(`#${PLAN_BOX_ID}`)).toHaveLength(1);
        expect(document.getElementById(PLAN_BOX_ID).nextElementSibling).toBe(mmButton());
    });

    test('the box goes when the player fills the slot, and comes back when it is emptied', async () => {
        mountPanel();
        addStandInButton();
        await openMissingMats();
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).not.toBeNull();

        state.protItem = '/items/cheese_sword';
        state.protFrom = 6;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();

        // An item in the slot with Protect From 0 is still unset
        state.protFrom = 0;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).not.toBeNull();

        state.protItem = MIRROR;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test('the box goes with the setting, with the target, and with the item', async () => {
        mountPanel();
        addStandInButton();
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).not.toBeNull();

        state.target = 0;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
        state.target = 16;

        syncPlanSummaryBox(panel, REFINED);
        syncPlanSummaryBox(panel, null);
        expect(boxText()).toBeNull();

        syncPlanSummaryBox(panel, REFINED);
        state.settings[SETTING] = false;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test('with the setting off the bill is unchanged and has no box', async () => {
        state.settings[SETTING] = false;
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        expect(boxText()).toBeNull();
        expect(mmButton().title ?? '').not.toContain("Philosopher's Mirror");
    });

    test('syncing twice leaves one box and does not rewrite it', () => {
        mountPanel();
        addStandInButton();
        syncPlanSummaryBox(panel, REFINED);
        const first = document.getElementById(PLAN_BOX_ID);
        const firstRow = first.firstElementChild;
        syncPlanSummaryBox(panel, REFINED);
        expect(document.querySelectorAll(`#${PLAN_BOX_ID}`)).toHaveLength(1);
        expect(document.getElementById(PLAN_BOX_ID)).toBe(first);
        expect(first.firstElementChild).toBe(firstRow);
    });

    test('an item above +0 is billed on the route without mirrors, by the bill, E and the box alike', async () => {
        state.current = 4;
        state.path = { optimalStrategy: { ...mirrorStrategy().optimalStrategy, protectionItemHrid: PROT } };
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        expect(boxText()).toContain('Best plan: protect from +5');
        expect(mmButton().title ?? '').not.toContain("Philosopher's Mirror ×");
    });
});

describe("the compare line, when the player's own protection is set", () => {
    const GRIFFIN = '/items/griffin_bulwark_15';
    const cost = (extra = {}) => ({ cost: 1.1e9, unpriced: false, estimated: false, ...extra });
    const best = (extra = {}) => ({
        cost: 1.06e9,
        kind: 'mirror',
        protectFrom: 0,
        protectionItemHrid: null,
        unpriced: false,
        estimated: false,
        ...extra,
    });

    beforeEach(() => {
        state.items[GRIFFIN] = { name: 'Griffin Bulwark +15', isTradable: true };
        state.protItem = GRIFFIN;
        state.protFrom = 2;
        state.compare = { own: cost(), best: best() };
    });

    test('a dearer own plan shows one line with both figures and the saving, no Buys or Next lines', async () => {
        mountPanel();
        await openMissingMats();
        const box = document.getElementById(PLAN_BOX_ID);
        expect(box.nextElementSibling).toBe(mmButton());
        expect(box.children).toHaveLength(1);
        expect(boxText()).toBe(
            'Your plan: prot from +2 with Griffin Bulwark +15 ≈ 1.10B · Best: mirror route ≈ 1.06B (saves ≈ 40.00M)'
        );
        expect(boxText()).not.toContain('Buys');
        expect(boxText()).not.toContain('Next');
    });

    test('Missing Mats and E keep following the own setting', async () => {
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        const e = panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
        expect(e.title).not.toContain('Assumes');
        expect(mmButton().title ?? '').not.toContain("Philosopher's Mirror");
    });

    test('hidden when the own plan costs the same or less', async () => {
        mountPanel();
        addStandInButton();
        state.compare = { own: cost({ cost: 1.06e9 }), best: best() };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
        state.compare = { own: cost({ cost: 0.9e9 }), best: best() };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test('hidden when the best plan is the own plan', () => {
        mountPanel();
        addStandInButton();
        state.compare = {
            own: cost(),
            best: best({ kind: 'single', protectFrom: 2, protectionItemHrid: GRIFFIN, cost: 1.1e9 }),
        };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test("hidden when the slot holds a Philosopher's Mirror", () => {
        mountPanel();
        addStandInButton();
        state.protItem = MIRROR;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test('hidden when Protect From is below 2, and with the setting off', () => {
        mountPanel();
        addStandInButton();
        state.protFrom = 1;
        syncPlanSummaryBox(panel, REFINED);
        // 1 means never protect (the player's own choice): no compare line either
        expect(boxText()).toBeNull();
        state.protFrom = 2;
        state.settings[SETTING] = false;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toBeNull();
    });

    test('a partial best figure never claims a saving', () => {
        mountPanel();
        addStandInButton();
        state.compare = { own: cost(), best: best({ estimated: true }) };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toContain('Best: mirror route (prices missing)');
        expect(boxText()).not.toContain('saves');
    });

    test('a partial own figure is a floor with a warning, and claims no saving either', () => {
        mountPanel();
        addStandInButton();
        state.compare = { own: cost({ unpriced: true }), best: best() };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toContain('≥ 1.10B ⚠');
        expect(boxText()).toContain('(prices missing)');
        expect(boxText()).not.toContain('saves');
    });

    test('an own protection nobody prices has no figure at all', () => {
        mountPanel();
        addStandInButton();
        state.compare = { own: { cost: null, unpriced: true, estimated: false }, best: best() };
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toContain('Your plan: prot from +2 with Griffin Bulwark +15 (prices missing)');
    });

    test('the line goes when the player empties the slot, and the plan box comes back', () => {
        mountPanel();
        addStandInButton();
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toContain('Your plan');
        state.protItem = null;
        syncPlanSummaryBox(panel, REFINED);
        expect(boxText()).toContain('Mirror route');
    });
});

describe('the route wording', () => {
    const leaf = (level, quantity, primary, itemHrid, protectFrom = 7) => ({
        level,
        quantity,
        itemHrid,
        primary,
        protectFrom,
        attempts: 10,
        protections: 1,
    });
    const route = (leaves, extra = {}) => ({
        route: 'mirror',
        itemHrid: BASE,
        targetLevel: 20,
        protectFrom: 7,
        protectionItemHrid: PROT,
        mirrorCount: 33,
        leaves,
        bill: [],
        unitPrices: {},
        ...extra,
    });
    const line = (p, holdings) => plan.summarizeBestProtectionPlan(p, holdings, { requirements: [] }).lines[0];

    test('steps of one item and level merge, and a shared Protect From is said once', () => {
        const p = route([leaf(12, 13, true, BASE), leaf(13, 1, true, BASE), leaf(13, 20, false, BASE)]);
        expect(line(p, () => 0)).toBe(
            "Mirror route: build 13× +12 and 21× +13 copies (prot from +7, Mirror of Protection), then 33 Philosopher's Mirrors to +20"
        );
    });

    test('a single copy reads in the singular', () => {
        const p = route([leaf(13, 1, true, BASE)], { mirrorCount: 1 });
        expect(line(p, () => 0)).toBe(
            "Mirror route: build 1× +13 copy (prot from +7, Mirror of Protection), then 1 Philosopher's Mirror to +20"
        );
    });

    test('different Protect From levels keep their own notes', () => {
        const p = route([leaf(6, 2, false, BASE, 3), leaf(8, 1, true, BASE, 5)]);
        expect(line(p, () => 0)).toContain(
            'build 2× +6 copies (prot from +3, Mirror of Protection) and 1× +8 copy (prot from +5, Mirror of Protection)'
        );
    });

    test("a refined piece's plain copies stay apart from it and are named", () => {
        const p = route([leaf(13, 1, true, REFINED), leaf(13, 20, false, BASE)]);
        expect(line(p, () => 0)).toContain(
            'build 1× +13 Refined Bow and 20× +13 Cursed Bow (prot from +7, Mirror of Protection)'
        );
    });

    test('held copies show once per merged step, and the E hover carries the same wording', () => {
        const p = route([leaf(13, 1, true, BASE), leaf(13, 20, false, BASE)]);
        const summary = plan.summarizeBestProtectionPlan(p, (hrid, level) => (level === 13 ? 5 : 0), {
            requirements: [],
        });
        expect(summary.lines[0]).toContain('21× +13 copies (5 held) (prot from +7, Mirror of Protection)');
        expect(plan.describeBestProtectionPlan(p, true, summary)).toContain('21× +13 copies (5 held)');
    });
});

describe('held counts in the route wording', () => {
    const leaf = (itemHrid, level, quantity, primary) => ({
        level,
        quantity,
        itemHrid,
        primary,
        protectFrom: 7,
        attempts: 10,
        protections: 1,
    });
    const route = (leaves) => ({
        route: 'mirror',
        itemHrid: BASE,
        targetLevel: 20,
        protectFrom: 7,
        protectionItemHrid: PROT,
        mirrorCount: 3,
        leaves,
        bill: [],
        unitPrices: {},
    });
    const line = (p, held) => plan.summarizeBestProtectionPlan(p, () => held, { requirements: [] }).lines[0];

    test('a single held copy reads "1× +13 copy (1 held)"', () => {
        expect(line(route([leaf(BASE, 13, 1, true)]), 1)).toContain('1× +13 copy (1 held) (prot from +7');
    });

    test('a named step puts its held count after the item name', () => {
        const p = route([leaf(REFINED, 13, 1, true), leaf(BASE, 13, 20, false)]);
        expect(line(p, 5)).toContain('1× +13 Refined Bow (1 held) and 20× +13 Cursed Bow (5 held) (prot');
    });

    test('differing Protect From levels keep held inside each step note, after the noun', () => {
        const p = route([{ ...leaf(BASE, 6, 2, false), protectFrom: 3 }, leaf(BASE, 8, 1, true)]);
        expect(line(p, 1)).toContain('2× +6 copies (1 held; prot from +3');
    });
});

describe('review round: partial inputs and Copies', () => {
    const withPartials = (inputPartials) => ({ ...mirrorStrategy(), inputPartials });
    const summaryFor = () => plan.summarizeBestProtectionPlan(plan.resolveBestProtectionPlan(REFINED, 16));

    test.each([
        ['the primary +0 (a craft cost missing an ingredient)', { base: true }],
        ['the plain copies', { copy: true }],
        ['the materials', { materials: true }],
        ['the mirror', { mirror: true }],
    ])('a partial price on %s makes the total a floor with a warning', (_name, partials) => {
        state.path = withPartials(partials);
        const s = summaryFor();
        expect(s.total.estimated).toBe(true);
        expect(s.total.lowerBound).toBe(true);
        expect(s.lines[1]).toContain('≥');
        expect(s.lines[1]).toContain('⚠');
    });

    test('with no partial input the total is a whole price', () => {
        state.path = withPartials({});
        expect(summaryFor().total.estimated).toBe(false);
    });

    test('a partial base that is held, so not bought, does not mark the total', () => {
        state.path = withPartials({ base: true });
        state.inventory = [hold(REFINED, 0, 5), hold(REFINED, 8, 1)];
        const s = summaryFor();
        expect(s.buys.some((b) => b.itemHrid === REFINED)).toBe(false);
        expect(s.total.estimated).toBe(false);
    });

    test('E, the box and the bill all plan the Copies the Missing Mats bill is for', async () => {
        // Held: everything one finished item needs
        state.inventory = [hold(REFINED, 8, 1), hold(BASE, 8, 3), hold(BASE, 6, 2)];
        mountPanel();
        await openMissingMats();
        syncExpectedActionsButton(panel, REFINED);
        const e = panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
        e.click();
        expect(state.writes.at(-1)).toBe(7);

        // Two copies wanted: the held leaves cover only one finished item, so the next step is a build
        const input = panel.querySelector('[data-mwi-adjust="copies"]');
        input.value = '2';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        syncExpectedActionsButton(panel, REFINED);
        e.click();
        expect(state.writes.at(-1)).toBe(603);
        expect(boxText()).toContain('Next: build a +6 copy');
        expect(e.title).toContain('+6');
        // The bill buys for two: 14 mirrors
        expect(mmButton().title).toContain("Philosopher's Mirror ×14");
    });
});

describe('review round: a partial protection price', () => {
    test('a mirror route whose protection is a lower bound shows a floor, from the path flag alone', () => {
        state.path = { ...mirrorStrategy(), inputPartials: { protection: true } };
        const s = plan.summarizeBestProtectionPlan(plan.resolveBestProtectionPlan(REFINED, 16));
        expect(s.buys.find((b) => b.itemHrid === PROT).partial).toBe(true);
        expect(s.total).toMatchObject({ estimated: true, lowerBound: true });
        expect(s.lines[1]).toContain('⚠');
    });

    test('a single-item plan whose protection is a lower bound shows a floor too', () => {
        state.path = { ...singleStrategy(), inputPartials: { protection: true } };
        const p = plan.resolveBestProtectionPlan(REFINED, 16);
        const s = plan.summarizeBestProtectionPlan(p, undefined, {
            requirements: [{ itemHrid: PROT, itemName: 'Mirror of Protection', missing: 40, isTradeable: true }],
        });
        expect(s.total).toMatchObject({ estimated: true, lowerBound: true });
        expect(s.lines[0]).toContain('≥');
    });

    test('a single-item plan with no protection bought stays a whole price', () => {
        state.path = { ...singleStrategy(), inputPartials: { protection: true } };
        const p = plan.resolveBestProtectionPlan(REFINED, 16);
        const s = plan.summarizeBestProtectionPlan(p, undefined, {
            requirements: [{ itemHrid: CHEESE, itemName: 'Holy Cheese', missing: 10, isTradeable: true }],
        });
        expect(s.total.estimated).toBe(false);
    });
});

describe('review round: Copies survive a Repeat change on a mirror route', () => {
    test('pressing E (which fills Repeat) leaves Copies and the bill as they were', async () => {
        mountPanel();
        await openMissingMats();
        const copies = () => panel.querySelector('[data-mwi-adjust="copies"]');
        copies().value = '2';
        copies().dispatchEvent(new Event('input', { bubbles: true }));
        expect(mmButton().title).toContain("Philosopher's Mirror ×14");

        syncExpectedActionsButton(panel, REFINED);
        panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`).click();
        // E wrote the Repeat field; the panel then redraws the bill
        expect(panel.querySelector('[class*="maxActionCountInput"] input').value).not.toBe('∞');
        missingMaterials.cleanup();
        missingMaterials.initialize();
        await vi.advanceTimersByTimeAsync(600);

        expect(copies().value).toBe('2');
        expect(mmButton().title).toContain("Philosopher's Mirror ×14");
    });
});
