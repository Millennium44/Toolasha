/** @vitest-environment happy-dom
 *
 * The "Buy Missing Materials" button routes through the shared missing-mats
 * mechanism (openMaterialsList), the same one the "Missing Mats Marketplace"
 * button uses, so its tabs get live inventory tracking instead of a frozen
 * shortfall that re-arms the full amount on every buy.
 *
 * What is worth asserting here is the contract at the seam: the button hands
 * the shared path the REQUIRED totals (openMaterialsList subtracts inventory
 * and tracks the shortfall itself), one line per tradeable material — never the
 * bespoke createCraftingPlanTabs the panel used to call.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
    inventory: [],
    characterId: 'charA',
    eligibility: { status: 'unknown', message: 'Craft availability unknown' },
    gameListeners: {},
    loadoutListeners: new Set(),
    plan: null,
    missing: [],
    useActualMissing: false,
    openMaterialsList: vi.fn(async () => true),
    openBillOwner: null,
    billListeners: new Set(),
    settings: {},
    settingListeners: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            actionDetailMap: {
                '/actions/crafting/wooden_bow': {
                    type: '/action_types/crafting',
                    outputItems: [{ itemHrid: '/items/wooden_bow', count: 1 }],
                },
                '/actions/crafting/oak_bow': {
                    type: '/action_types/crafting',
                    outputItems: [{ itemHrid: '/items/oak_bow', count: 1 }],
                },
                '/actions/crafting/crushed_amber': {
                    type: '/action_types/crafting',
                    actionTime: 6,
                    outputItems: [{ itemHrid: '/items/crushed_amber', count: 15 }],
                },
                '/actions/brewing/advanced_tea_crate': {
                    type: '/action_types/brewing',
                    outputItems: [{ itemHrid: '/items/advanced_tea_crate', count: 1 }],
                },
                '/actions/brewing/super_cooking_tea': {
                    type: '/action_types/brewing',
                    outputItems: [{ itemHrid: '/items/super_cooking_tea', count: 1 }],
                },
            },
            itemDetailMap: {},
        }),
        getInventory: () => state.inventory,
        getCurrentCharacterId: () => state.characterId,
        on: (event, handler) => {
            (state.gameListeners[event] ||= new Set()).add(handler);
        },
        off: (event, handler) => state.gameListeners[event]?.delete(handler),
        getItemDetails: () => ({ isTradable: true }),
        getSkills: () => ({}),
        getEquipment: () => ({}),
    },
}));
vi.mock('../../utils/craft-start-eligibility.js', () => ({ craftPlanEligibility: () => state.eligibility }));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: {
        onUpdate: (handler) => state.loadoutListeners.add(handler),
        offUpdate: (handler) => state.loadoutListeners.delete(handler),
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => state.settings[key],
        getSettingValue: (key, def) => state.settings[key] ?? def,
        setSetting: (key, value) => {
            state.settings[key] = value;
        },
        getPricingModeDisplayLabel: (mode) => `label:${mode}`,
        onSettingChange: (key, cb) => {
            (state.settingListeners[key] ??= []).push(cb);
            return () => {
                state.settingListeners[key] = (state.settingListeners[key] || []).filter((c) => c !== cb);
            };
        },
    },
}));
vi.mock('./crafting-plan-calculator.js', async () => {
    const actual = await vi.importActual('./crafting-plan-calculator.js');
    return {
        getGourmetBonus: () => 0,
        invigorationTimeFactor: actual.invigorationTimeFactor,
        // `planFor`, when a test sets it, builds a plan from the quantity the
        // display actually asked for — the seam the count-scaling tests need.
        // Every other test leaves it unset and gets the fixed `state.plan`, as before.
        computeBestCraftingPlan: (itemHrid, quantity, ...rest) => {
            state.planArgs = rest;
            return state.planFor ? state.planFor(quantity) : state.plan;
        },
        collectMissingMaterials: (...args) =>
            state.useActualMissing ? actual.collectMissingMaterials(...args) : state.missing,
    };
});
vi.mock('../actions/missing-materials-button.js', () => ({
    openMaterialsList: (...args) => state.openMaterialsList(...args),
    openBillOwner: () => state.openBillOwner,
    onBillClosed: (listener) => {
        state.billListeners.add(listener);
        return () => state.billListeners.delete(listener);
    },
}));
const panels = vi.hoisted(() => ({
    subscriber: null,
    refreshSubscriber: null,
    inputValue: '2',
    // When set, overrides what `resolveDetailPanel` reports — the seam the
    // "panel reused for a different action" tests drive.
    resolvedActionHrid: null,
    attachCalls: [],
}));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: () => (panels.inputValue === null ? null : { value: panels.inputValue }),
    attachInputListeners: (panel, input, callback) => {
        const record = { panel, input, callback };
        panels.attachCalls.push(record);
        return () => {
            const index = panels.attachCalls.indexOf(record);
            if (index > -1) panels.attachCalls.splice(index, 1);
        };
    },
    onDetailPanel: (callback) => {
        panels.subscriber = callback;
        return () => {
            panels.subscriber = null;
        };
    },
    onActionPanelsRefresh: (callback) => {
        panels.refreshSubscriber = callback;
        return () => {
            panels.refreshSubscriber = null;
        };
    },
    resolveDetailPanel: () => ({ actionHrid: panels.resolvedActionHrid }),
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: state.skillGear, drinks: [] }),
}));
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: (action, options) => {
        // Twice as slow without the community buff, four times in the wrong gear
        const slow = state.checkSetup
            ? (options.includeCommunityBuff ? 1 : 2) * (options.equipment === state.skillGear ? 1 : 4)
            : 1;
        return { actionTime: (action.actionTime || 0) * slow, totalEfficiency: 0 };
    },
}));
vi.mock('../../utils/efficiency.js', () => ({ gourmetBonusFor: () => 0, calculateEfficiencyMultiplier: () => 1 }));
// This suite's concern is the reservation ledger and the guided walk, not the
// artisan-tea-runs-dry warning (drink-calculator.test.js owns that arithmetic).
vi.mock('../../utils/drink-calculator.js', () => ({ artisanTeaShortfall: () => [] }));
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateExpPerHour: (actionHrid) =>
        actionHrid === '/actions/crafting/crushed_amber'
            ? { expPerHour: 1000, actionsPerHour: 500 }
            : { expPerHour: 0, actionsPerHour: 0 },
}));

/**
 * The reservation ledger, doubled at the seam. What matters at this join is
 * that the panel excludes ITS OWN owner id from what it deducts, claims the
 * required totals when the player commits, and says who took the stock when
 * that is the only reason it is buying — never the ledger's own arithmetic,
 * which `utils/inventory-reservations.test.js` owns.
 */
const ledger = vi.hoisted(() => ({
    enabled: false,
    held: 0,
    claimedElsewhere: 0,
    // Units the doubled effectiveInventoryRows takes off the rows (other owners' claims)
    rowsClaimed: 0,
    rowsCalls: [],
    reserveCalls: [],
    reserveGate: null,
    releaseCalls: [],
    // A stand-in for the stored ledger, so a sweep can be asserted by what is
    // left holding stock rather than only by the call that was made
    owners: new Set(),
    releaseMissingCalls: [],
    // Off by default so the existing Buy-button tests below (which never flip
    // `enabled`) keep recording every reserve() the way they always have — the
    // ledger's own gating is `utils/inventory-reservations.test.js`'s to own.
    // The guided-walk tests turn this on to check display.js's contract that it
    // calls `reserve()` unconditionally and leaves the on/off decision to the
    // ledger, which this flag then actually enforces for those tests.
    simulateGating: false,
}));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservationsEnabled: () => ledger.enabled,
    heldInInventory: () => ledger.held,
    effectiveInventory: (hrid, level, { held } = {}) => Math.max(0, held - ledger.claimedElsewhere),
    effectiveInventoryRows: (rows, options) => {
        ledger.rowsCalls.push(options);
        if (!(ledger.rowsClaimed > 0)) return rows;
        // Other owners' claims come off the first rows that can pay them, as the real ledger does
        let left = ledger.rowsClaimed;
        return rows.map((row) => {
            const taken = Math.min(left, row.count || 0);
            left -= taken;
            return { ...row, count: (row.count || 0) - taken };
        });
    },
    reserve: async (ownerId, lines, options) => {
        if (ledger.simulateGating && !ledger.enabled) return false;
        ledger.reserveCalls.push({ ownerId, lines, options });
        if (ledger.reserveGate) return ledger.reserveGate;
        return true;
    },
    restate: () => false,
    release: async (ownerId) => {
        ledger.releaseCalls.push(ownerId);
        ledger.owners.delete(ownerId);
        return true;
    },
    releaseMissing: async (prefix, liveIds) => {
        const live = new Set(liveIds || []);
        ledger.releaseMissingCalls.push({ prefix, live: [...live] });
        let dropped = 0;
        for (const id of [...ledger.owners]) {
            if (!id.startsWith(prefix) || live.has(id)) continue;
            ledger.owners.delete(id);
            dropped += 1;
        }
        return dropped;
    },
    reservationNote: () =>
        ledger.claimedElsewhere > 0 ? `${ledger.claimedElsewhere} reserved by "Goal: Cheese sword"` : '',
    shortfallNote: (short) =>
        ledger.claimedElsewhere > 0
            ? `${short} short — ${ledger.claimedElsewhere} reserved by "Goal: Cheese sword"`
            : '',
}));

/**
 * The guided walk, doubled at the seam. `crafting-plan-walk.js` pulls in
 * websocket/game-navigation machinery this file has no reason to set up —
 * what matters here is only what `crafting-plan-display.js` hands it: the
 * steps, and the `onStepAboutToRun` hook it wires for shrinking the claim.
 */
const walk = vi.hoisted(() => ({
    instance: {
        start: vi.fn(() => true),
        stop: vi.fn(),
        refuseStart: vi.fn(() => false),
        onStepAboutToRun: null,
        active: false,
        onEnd: () => () => {},
    },
    steps: [],
    useActualBuilder: false,
}));
vi.mock('./crafting-plan-walk.js', async () => {
    const actual = await vi.importActual('./crafting-plan-walk.js');
    return {
        ...actual,
        default: walk.instance,
        buildWalkSteps: (plan, options) => {
            if (walk.useActualBuilder) return actual.buildWalkSteps(plan, options);
            return walk.steps;
        },
    };
});

const {
    buildPlanUI,
    calculateCraftingSavings,
    calculateSavingsPerHour,
    default: craftingPlanDisplay,
} = await import('./crafting-plan-display.js');
const { mergedMissingRoot } = await import('./task-crafting-train.js');

// Reset the shared doubles that are new to this file (the count-listener and
// hrid-resolution seams) before every test, root-level so it runs ahead of
// each describe's own beforeEach. The pre-existing doubles (state, ledger,
// walk) keep their own per-describe resets below, unchanged.
beforeEach(() => {
    state.characterId = 'charA';
    ledger.reserveGate = null;
    state.eligibility = { status: 'unknown', message: 'Craft availability unknown' };
    panels.inputValue = '2';
    panels.resolvedActionHrid = null;
    panels.attachCalls = [];
    state.planFor = undefined;
    state.useActualMissing = false;
});

/** A craft-strategy plan whose one leaf is a market buy, so the shopping list
 *  (and its Buy button) renders. The root has no actionHrid, so no craft-step
 *  section is drawn — keeping the fixture to the button under test. */
function craftPlanBuying(itemHrid, itemName, quantity) {
    return {
        strategy: 'craft',
        actionHrid: null,
        craftCost: 1000,
        buyPrice: 2000,
        unitCost: 5,
        children: [
            {
                strategy: 'buy',
                itemHrid,
                itemName,
                quantity,
                unitCost: 5,
                totalCost: quantity * 5,
                children: [],
            },
        ],
    };
}

function findBuyButton(section) {
    return [...section.querySelectorAll('button')].find((b) => b.textContent === 'Buy Missing Materials');
}

/** The "Pricing:" mode-toggle button — the label span's next sibling. */
function findPricingButton(section) {
    const label = [...section.querySelectorAll('span')].find((el) => el.textContent === 'Pricing:');
    return label?.nextElementSibling ?? null;
}

describe('the pricing mode toggle', () => {
    beforeEach(() => {
        state.inventory = [];
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [];
        state.settings = {};
    });

    test('with nothing stored, the button reads the hybrid default, not ask/Conservative', () => {
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(findPricingButton(section).textContent).toBe('label:hybrid');
    });

    test('each rebuild picks the next mode up from the freshly stored setting, in PRICING_MODE_CYCLE order', () => {
        let section = buildPlanUI('/actions/crafting/wooden_bow');
        findPricingButton(section).click();
        expect(state.settings['profitCalc_pricingMode']).toBe('conservative');

        // Re-render (as onToggle would trigger) picks up the stored mode and cycles from there
        section = buildPlanUI('/actions/crafting/wooden_bow');
        findPricingButton(section).click();
        expect(state.settings['profitCalc_pricingMode']).toBe('optimistic');

        section = buildPlanUI('/actions/crafting/wooden_bow');
        findPricingButton(section).click();
        expect(state.settings['profitCalc_pricingMode']).toBe('patientBuy');

        section = buildPlanUI('/actions/crafting/wooden_bow');
        findPricingButton(section).click();
        expect(state.settings['profitCalc_pricingMode']).toBe('hybrid');
    });

    test('calls onToggle after cycling the mode', () => {
        const onToggle = vi.fn();
        const section = buildPlanUI('/actions/crafting/wooden_bow', onToggle);

        findPricingButton(section).click();

        expect(onToggle).toHaveBeenCalledTimes(1);
    });
});

describe('the Buy Missing Materials button', () => {
    beforeEach(() => {
        state.inventory = [];
        state.settings = {};
        state.openMaterialsList.mockClear();
        ledger.enabled = false;
        ledger.held = 0;
        ledger.claimedElsewhere = 0;
        ledger.rowsCalls = [];
        ledger.reserveCalls = [];
        ledger.releaseCalls = [];
        ledger.simulateGating = false;
    });

    test('hands the shared path the required totals, one line per tradeable material', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        // 200 needed in total, 40 already held: the shared path is given 200 and
        // subtracts the 40 itself, rather than the panel pre-subtracting to 160.
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 160, required: 200, isTradeable: true }];

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        const button = findBuyButton(section);
        expect(button).toBeTruthy();

        button.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(state.openMaterialsList).toHaveBeenCalledTimes(1);
        expect(state.openMaterialsList).toHaveBeenCalledWith([{ itemHrid: '/items/wood', count: 200 }], {
            ownerId: 'craftingPlan:/items/wooden_bow',
            forAction: '/actions/crafting/wooden_bow',
        });
    });

    test('actual inventory-aware requirements reach the shared path before it nets the bag', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.inventory = [{ itemHrid: '/items/wood', count: 40, itemLocationHrid: '/item_locations/inventory' }];
        state.useActualMissing = true;

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserveCalls[0].lines).toEqual([{ itemHrid: '/items/wood', count: 100 }]);
        expect(state.openMaterialsList).toHaveBeenCalledWith([{ itemHrid: '/items/wood', count: 100 }], {
            ownerId: 'craftingPlan:/items/wooden_bow',
            forAction: '/actions/crafting/wooden_bow',
        });
    });

    test('untradeable materials are left off the bill', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [
            { itemHrid: '/items/wood', itemName: 'Wood', missing: 10, required: 10, isTradeable: true },
            { itemHrid: '/items/bound_soul', itemName: 'Bound Soul', missing: 3, required: 3, isTradeable: false },
        ];

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(state.openMaterialsList).toHaveBeenCalledWith([{ itemHrid: '/items/wood', count: 10 }], {
            ownerId: 'craftingPlan:/items/wooden_bow',
            forAction: '/actions/crafting/wooden_bow',
        });
    });

    test('does not open the marketplace when nothing is missing', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [];

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(state.openMaterialsList).not.toHaveBeenCalled();
    });

    const pressBuy = async (section) => {
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
    };
    const notes = (section) =>
        [...section.querySelectorAll('.mwi-crafting-plan-buy-note')].map((note) => note.textContent);
    const line = (itemHrid, missing, isTradeable = true) => ({
        itemHrid,
        itemName: itemHrid,
        missing,
        required: 10,
        isTradeable,
    });

    test('says so beside the button when nothing is missing any more, once however often pressed', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [line('/items/wood', 0)];

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(notes(section)).toEqual([]);
        await pressBuy(section);
        await pressBuy(section);

        expect(notes(section)).toEqual(['Nothing to buy: you have it all']);
        expect(findBuyButton(section).nextElementSibling.className).toBe('mwi-crafting-plan-buy-note');
    });

    test('tells missing-but-unsold apart from having it all', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [line('/items/wood', 0), line('/items/bound_soul', 3, false)];

        const section = buildPlanUI('/actions/crafting/wooden_bow');
        await pressBuy(section);

        expect(notes(section)).toEqual(["Nothing to buy: what's missing isn't sold on the market"]);
        expect(state.openMaterialsList).not.toHaveBeenCalled();
    });

    test('takes the line away once a press opens the shopping trip, unsold lines or not', async () => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [];
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        await pressBuy(section);
        expect(notes(section)).toHaveLength(1);

        state.missing = [line('/items/wood', 5), line('/items/bound_soul', 3, false)];
        await pressBuy(section);

        expect(notes(section)).toEqual([]);
        expect(state.openMaterialsList).toHaveBeenCalledTimes(1);
    });
});

describe('the crafting plan and the reservation ledger', () => {
    beforeEach(() => {
        state.inventory = [];
        state.settings = {};
        state.openMaterialsList.mockClear();
        ledger.enabled = false;
        ledger.held = 0;
        ledger.claimedElsewhere = 0;
        ledger.rowsCalls = [];
        ledger.reserveCalls = [];
        ledger.releaseCalls = [];
        ledger.simulateGating = false;
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 160, required: 200, isTradeable: true }];
    });

    test('the plan nets off other owners’ claims, never its own', async () => {
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.rowsCalls).toEqual([
            { excludeOwner: 'craftingPlan:/items/wooden_bow', forAction: '/actions/crafting/wooden_bow' },
            { excludeOwner: 'craftingPlan:/items/wooden_bow', forAction: '/actions/crafting/wooden_bow' },
        ]);
    });

    test('committing to the plan claims the required totals under its own owner', async () => {
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserveCalls).toHaveLength(1);
        expect(ledger.reserveCalls[0].ownerId).toBe('craftingPlan:/items/wooden_bow');
        expect(ledger.reserveCalls[0].lines).toEqual([{ itemHrid: '/items/wood', count: 200 }]);
    });

    test('with the ledger off the panel draws no reservation line at all', () => {
        ledger.enabled = false;
        ledger.held = 500;
        ledger.claimedElsewhere = 450;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(section.querySelector('.mwi-crafting-plan-reserved')).toBeNull();
    });

    test('stock another plan has claimed is named, without a shortfall of its own', () => {
        ledger.enabled = true;
        ledger.held = 500;
        ledger.claimedElsewhere = 450;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        // No "N short" here on purpose: this section's list is the ONE-unit
        // plan, and the number it used to quote was a per-unit shortfall
        // standing beside the marketplace strip's whole-run one.
        expect(section.querySelector('.mwi-crafting-plan-reserved').textContent).toBe(
            'Wood: 450 reserved by "Goal: Cheese sword"'
        );
    });

    test('an empty bag — nobody’s claim is why the plan is buying — says nothing', () => {
        ledger.enabled = true;
        ledger.held = 0;
        ledger.claimedElsewhere = 450;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(section.querySelector('.mwi-crafting-plan-reserved')).toBeNull();
    });

    test('the shopping list carries no per-unit qualifier once it is sized to the run', () => {
        const panel = document.createElement('div');
        panels.inputValue = '5';
        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel);
        const headings = [...section.querySelectorAll('div')].map((d) => d.textContent);
        expect(headings).toContain('Shopping List');
        expect(headings.some((h) => h.includes('per 1'))).toBe(false);
    });

    test('without a count to read, the heading says so and the plan quietly falls back to one unit', () => {
        // No panel at all — the shape a section built before it is attached
        // would be in, and also what an unreadable input looks like.
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        const headings = [...section.querySelectorAll('div')].map((d) => d.textContent);
        expect(headings).toContain('Shopping List (count unreadable — showing 1 wooden_bow)');
    });
});

describe('a plan claims what the bag already holds for it, not only what it is short', () => {
    const twoMaterials = () => ({
        ...craftPlanBuying('/items/wood', 'Wood', 100),
        children: ['wood', 'glue', 'string'].map((name) => ({
            strategy: 'buy',
            itemHrid: `/items/${name}`,
            itemName: name,
            quantity: 100,
            unitCost: 2,
            totalCost: 200,
            children: [],
        })),
    });
    const bag = (counts) =>
        Object.entries(counts).map(([name, count]) => ({
            itemHrid: `/items/${name}`,
            count,
            itemLocationHrid: '/item_locations/inventory',
        }));

    test('buying: a material held in full is claimed too, and gets no marketplace tab', async () => {
        state.useActualMissing = true;
        state.plan = twoMaterials();
        // Wood held in two rows and more than needed, glue one short, no string
        state.inventory = [...bag({ wood: 60, glue: 99 }), ...bag({ wood: 80 })];
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(ledger.reserveCalls.at(-1).lines).toEqual([
            { itemHrid: '/items/glue', count: 100 },
            { itemHrid: '/items/string', count: 100 },
            { itemHrid: '/items/wood', count: 100 },
        ]);
        expect(state.openMaterialsList.mock.calls.at(-1)[0]).toEqual([
            { itemHrid: '/items/glue', count: 100 },
            { itemHrid: '/items/string', count: 100 },
        ]);
    });
});

describe('the shopping list and its total credit the stock held, as the other readers do', () => {
    const bag = (count) => ({
        itemHrid: '/items/wood',
        count,
        enhancementLevel: 0,
        itemLocationHrid: '/item_locations/inventory',
    });

    beforeEach(() => {
        state.settings = {};
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.useActualMissing = true;
        state.openMaterialsList.mockClear();
        ledger.enabled = false;
        ledger.held = 0;
        ledger.claimedElsewhere = 0;
        ledger.rowsClaimed = 0;
    });

    afterEach(() => {
        ledger.rowsClaimed = 0;
        ledger.enabled = false;
    });

    test('forty held of a hundred: the list is sixty, its total is sixty, and Buy Missing agrees', async () => {
        state.inventory = [bag(40)];
        const section = buildPlanUI('/actions/crafting/wooden_bow');

        expect(section.textContent).toContain('Wood x60');
        expect(section.textContent).not.toContain('Wood x100');
        expect(section.textContent).toContain('Total still to buy300');
        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        // The marketplace path gets the required total and nets the bag itself: 60 still short
        const { collectMissingMaterials } = await vi.importActual('./crafting-plan-calculator.js');
        expect(collectMissingMaterials(state.plan, state.inventory).map((m) => m.missing)).toEqual([60]);
        expect(state.openMaterialsList.mock.calls[0][0]).toEqual([{ itemHrid: '/items/wood', count: 100 }]);
    });

    test('with the reservation ledger on, stock another plan claimed is not credited', () => {
        ledger.enabled = true;
        state.inventory = [bag(40)];
        ledger.held = 40;
        ledger.rowsClaimed = 30;
        const section = buildPlanUI('/actions/crafting/wooden_bow');

        // 40 held, 30 claimed elsewhere: only 10 are this plan's to use
        expect(section.textContent).toContain('Wood x90');
        expect(section.textContent).toContain('Total still to buy450');
    });

    test('a bag that covers every material says so instead of dropping the list', () => {
        state.inventory = [bag(500)];
        const section = buildPlanUI('/actions/crafting/wooden_bow');

        expect(section.textContent).toContain('Shopping List');
        expect(section.textContent).toContain('Nothing to buy');
        expect(findBuyButton(section)).toBeUndefined();
    });

    test('an empty bag lists the whole plan', () => {
        state.inventory = [];
        const section = buildPlanUI('/actions/crafting/wooden_bow');

        expect(section.textContent).toContain('Wood x100');
        expect(section.textContent).toContain('Total still to buy500');
    });

    test('a material nobody sells reads as unpriced, never as Infinity, and stays out of the total', () => {
        state.inventory = [];
        const plan = craftPlanBuying('/items/wood', 'Wood', 100);
        plan.children.push({
            strategy: 'buy',
            itemHrid: '/items/dragon_scale',
            itemName: 'Dragon Scale',
            quantity: 3,
            unitCost: Infinity,
            totalCost: Infinity,
            children: [],
        });
        state.plan = plan;
        const section = buildPlanUI('/actions/crafting/wooden_bow');

        expect(section.textContent).toContain('Dragon Scale x3no price');
        expect(section.textContent).toContain('Wood x100');
        expect(section.textContent).toContain('Total still to buy500 + unpriced');
        expect(section.textContent).not.toMatch(/Infinity|∞/);
    });
});

describe('the panel is sized to the run, not one unit', () => {
    beforeEach(() => {
        state.inventory = [];
        state.settings = {};
        state.openMaterialsList.mockClear();
        ledger.enabled = false;
        ledger.claimedElsewhere = 0;
        // A plan built from the quantity the display actually asks for, so the
        // rendered totals can be checked against the count that produced them.
        state.planFor = (quantity) => craftPlanBuying('/items/wood', 'Wood', quantity);
        state.missing = [];
    });

    function shoppingRow(section) {
        return [...section.querySelectorAll('div')].find((d) => /^Wood x/.test(d.textContent))?.textContent;
    }

    test('the shopping list, cost, time and XP scale with the entered count', () => {
        const panel = document.createElement('div');
        panels.inputValue = '4';
        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel);
        // quantity = actions(4) × outputCount(1) = 4, so the one buy leaf reads
        // 4 units at 20 total (5/ea)
        expect(shoppingRow(section)).toBe('Wood x420 (5/ea)');
    });

    test('a larger count produces a proportionally larger list', () => {
        const panel = document.createElement('div');
        panels.inputValue = '4';
        const four = shoppingRow(buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel));
        panels.inputValue = '8';
        const eight = shoppingRow(buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel));
        expect(four).toBe('Wood x420 (5/ea)');
        expect(eight).toBe('Wood x840 (5/ea)');
    });

    test('shared multi-output crafts count once in displayed steps, time, and XP', () => {
        state.plan = {
            strategy: 'craft',
            itemHrid: '/items/advanced_tea_crate',
            itemName: 'Advanced Tea Crate',
            quantity: 1,
            actionHrid: '/actions/brewing/advanced_tea_crate',
            actionsNeeded: 1,
            outputCount: 1,
            craftCost: 1000,
            buyPrice: 2000,
            unitCost: 1000,
            children: [
                ...Array.from({ length: 4 }, () => ({
                    strategy: 'craft',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 10,
                    actionHrid: '/actions/crafting/crushed_amber',
                    actionsNeeded: 1,
                    outputCount: 15,
                    children: [
                        {
                            strategy: 'buy',
                            itemHrid: '/items/amber',
                            itemName: 'Amber',
                            quantity: 1,
                            unitCost: 1000,
                            totalCost: 1000,
                            children: [],
                        },
                    ],
                })),
                {
                    strategy: 'buy',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 5,
                    unitCost: 2000,
                    totalCost: 10000,
                    children: [],
                },
            ],
        };
        state.planFor = undefined;

        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, true);
        const rows = [...section.querySelectorAll('div')].map((element) => element.textContent.trim());

        expect(
            rows.some((row) => row.startsWith('1. Crushed Amber') && row.includes('x40') && row.includes('18s'))
        ).toBe(true);
        expect(rows.some((row) => row.startsWith('Amber x3'))).toBe(true);
        expect(rows.some((row) => row.startsWith('Crushed Amber x0'))).toBe(false);
        expect(rows).toContain('Total craft time18s');
        expect(rows).toContain('Total XP6');
    });

    test('craft-step collector preserves normalized actions on a grouped recipe tree', () => {
        // This unit test injects the real mergedMissingRoot(taskPlans) tree at
        // the mocked calculator seam to exercise the generic craft-step
        // collector math. Its zero-quantity task roots leave their dependency
        // trees intact. The three captured Super Tea task recipes each use one
        // Crushed Amber; needs 7/6/7 at ask depth 6 yield craft/buy/craft.
        // mergedMissingRoot is a reservation input, not a normal
        // buildPlanUI calculator result; this does not assert a reachable
        // selected-recipe display case.
        const buy = (itemHrid, itemName, quantity) => ({
            strategy: 'buy',
            itemHrid,
            itemName,
            quantity,
            children: [],
        });
        const crushedAmber = (strategy, quantity) =>
            strategy === 'buy'
                ? buy('/items/crushed_amber', 'Crushed Amber', quantity)
                : {
                      strategy: 'craft',
                      itemHrid: '/items/crushed_amber',
                      itemName: 'Crushed Amber',
                      quantity,
                      actionHrid: '/actions/crafting/crushed_amber',
                      actionsNeeded: 1,
                      outputCount: 15,
                      children: [buy('/items/amber', 'Amber', 1)],
                  };
        const superTea = (itemHrid, baseHrid, fruitHrid, essenceHrid, quantity, crushedStrategy) => ({
            strategy: 'craft',
            itemHrid,
            itemName: itemHrid.split('/').pop(),
            quantity,
            actionHrid: `/actions/brewing/${itemHrid.split('/').pop()}`,
            actionsNeeded: quantity,
            outputCount: 1,
            children: [
                buy(baseHrid, baseHrid.split('/').pop(), quantity),
                buy('/items/red_tea_leaf', 'Red Tea Leaf', quantity),
                buy(fruitHrid, fruitHrid.split('/').pop(), quantity),
                buy(essenceHrid, essenceHrid.split('/').pop(), quantity * 2),
                crushedAmber(crushedStrategy, quantity),
            ],
        });
        const taskPlans = [
            superTea(
                '/items/super_cooking_tea',
                '/items/cooking_tea',
                '/items/peach',
                '/items/cooking_essence',
                7,
                'craft'
            ),
            superTea(
                '/items/super_brewing_tea',
                '/items/brewing_tea',
                '/items/dragon_fruit',
                '/items/brewing_essence',
                6,
                'buy'
            ),
            superTea(
                '/items/super_alchemy_tea',
                '/items/alchemy_tea',
                '/items/star_fruit',
                '/items/alchemy_essence',
                7,
                'craft'
            ),
        ];
        state.plan = mergedMissingRoot(taskPlans);
        state.planFor = undefined;

        const section = buildPlanUI('/actions/brewing/super_cooking_tea');
        const rows = [...section.querySelectorAll('div')].map((element) => element.textContent.trim());

        expect(
            rows.some((row) => row.startsWith('1. Crushed Amber') && row.includes('x14') && row.includes('12s'))
        ).toBe(true);
        expect(rows.some((row) => row.startsWith('Amber x2'))).toBe(true);
        expect(rows).toContain('Total craft time12s');
        expect(rows).toContain('Total XP4');
    });

    test('craft-step stats use the same bag stock that reduces walk actions', () => {
        // Captured Super Cooking and Super Brewing Tea each need ten Crushed
        // Amber, and one Amber yields fifteen. Five Crushed Amber in the bag
        // leaves fifteen to craft across the grouped task roots.
        state.inventory = [
            { itemHrid: '/items/crushed_amber', count: 5, itemLocationHrid: '/item_locations/inventory' },
        ];
        const taskPlans = [
            {
                strategy: 'craft',
                itemHrid: '/items/super_cooking_tea',
                itemName: 'Super Cooking Tea',
                quantity: 10,
                actionHrid: '/actions/brewing/super_cooking_tea',
                actionsNeeded: 10,
                outputCount: 1,
                children: [
                    {
                        strategy: 'craft',
                        itemHrid: '/items/crushed_amber',
                        itemName: 'Crushed Amber',
                        quantity: 10,
                        actionHrid: '/actions/crafting/crushed_amber',
                        actionsNeeded: 1,
                        outputCount: 15,
                        children: [
                            { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                        ],
                    },
                ],
            },
            {
                strategy: 'craft',
                itemHrid: '/items/super_brewing_tea',
                itemName: 'Super Brewing Tea',
                quantity: 10,
                actionHrid: '/actions/brewing/super_brewing_tea',
                actionsNeeded: 10,
                outputCount: 1,
                children: [
                    {
                        strategy: 'craft',
                        itemHrid: '/items/crushed_amber',
                        itemName: 'Crushed Amber',
                        quantity: 10,
                        actionHrid: '/actions/crafting/crushed_amber',
                        actionsNeeded: 1,
                        outputCount: 15,
                        children: [
                            { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                        ],
                    },
                ],
            },
        ];
        state.plan = mergedMissingRoot(taskPlans);
        state.planFor = undefined;

        const section = buildPlanUI('/actions/brewing/super_cooking_tea');
        const rows = [...section.querySelectorAll('div')].map((element) => element.textContent.trim());

        expect(
            rows.some((row) => row.startsWith('1. Crushed Amber') && row.includes('x20') && row.includes('6s'))
        ).toBe(true);
        expect(rows).toContain('Total craft time6s');
        expect(rows).toContain('Total XP2');
    });

    test('fully held Crushed Amber is omitted from displayed craft steps', () => {
        state.inventory = [
            { itemHrid: '/items/crushed_amber', count: 20, itemLocationHrid: '/item_locations/inventory' },
        ];
        const taskPlans = [
            {
                strategy: 'craft',
                itemHrid: '/items/super_cooking_tea',
                itemName: 'Super Cooking Tea',
                quantity: 10,
                actionHrid: '/actions/brewing/super_cooking_tea',
                actionsNeeded: 10,
                outputCount: 1,
                children: [
                    {
                        strategy: 'craft',
                        itemHrid: '/items/crushed_amber',
                        itemName: 'Crushed Amber',
                        quantity: 10,
                        actionHrid: '/actions/crafting/crushed_amber',
                        actionsNeeded: 1,
                        outputCount: 15,
                        children: [
                            { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                        ],
                    },
                ],
            },
            {
                strategy: 'craft',
                itemHrid: '/items/super_brewing_tea',
                itemName: 'Super Brewing Tea',
                quantity: 10,
                actionHrid: '/actions/brewing/super_brewing_tea',
                actionsNeeded: 10,
                outputCount: 1,
                children: [
                    {
                        strategy: 'craft',
                        itemHrid: '/items/crushed_amber',
                        itemName: 'Crushed Amber',
                        quantity: 10,
                        actionHrid: '/actions/crafting/crushed_amber',
                        actionsNeeded: 1,
                        outputCount: 15,
                        children: [
                            { strategy: 'buy', itemHrid: '/items/amber', itemName: 'Amber', quantity: 1, children: [] },
                        ],
                    },
                ],
            },
        ];
        state.plan = mergedMissingRoot(taskPlans);
        state.planFor = undefined;

        const section = buildPlanUI('/actions/brewing/super_cooking_tea');
        const rows = [...section.querySelectorAll('div')].map((element) => element.textContent.trim());

        expect(rows.some((row) => row.startsWith('1. Crushed Amber'))).toBe(false);
    });

    test('an unreadable count is not treated as a request for that many units', () => {
        const panel = document.createElement('div');
        panels.inputValue = 'not a number';
        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel);
        // Falls back to 1 × outputCount, not NaN or 0
        expect(shoppingRow(section)).toBe('Wood x15 (5/ea)');
    });

    test('a zero count is not treated as a request for zero units', () => {
        const panel = document.createElement('div');
        panels.inputValue = '0';
        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel);
        expect(shoppingRow(section)).toBe('Wood x15 (5/ea)');
    });

    test('the Buy Missing Materials button commits to exactly the plan the section renders', async () => {
        const panel = document.createElement('div');
        panels.inputValue = '4';
        const calls = [];
        const originalPlanFor = state.planFor;
        state.planFor = (quantity) => {
            calls.push(quantity);
            return originalPlanFor(quantity);
        };
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 4, required: 4, isTradeable: true }];
        const section = buildPlanUI('/actions/crafting/wooden_bow', undefined, false, panel);
        expect(calls).toEqual([4]);

        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        // No second computeBestCraftingPlan call at click time — the button
        // buys for the plan already on screen, not a freshly re-planned one
        // that could disagree with it.
        expect(calls).toEqual([4]);
        expect(state.openMaterialsList).toHaveBeenCalledWith([{ itemHrid: '/items/wood', count: 4 }], {
            ownerId: 'craftingPlan:/items/wooden_bow',
            forAction: '/actions/crafting/wooden_bow',
        });
    });
});

/**
 * A plan whose root is itself a craft step (so "Crafting Steps" — and the
 * "Start guided walk" button gated on it — renders) with one buy leaf (so the
 * shopping list the reservation lines are drawn from is not empty).
 */
function craftPlanWithWalk(itemHrid, itemName, quantity) {
    return {
        strategy: 'craft',
        actionHrid: '/actions/crafting/wooden_bow',
        itemName: 'Wooden Bow',
        quantity: 2,
        actionsNeeded: 2,
        craftCost: 1000,
        buyPrice: 2000,
        unitCost: 5,
        children: [
            {
                strategy: 'buy',
                itemHrid,
                itemName,
                quantity,
                unitCost: 5,
                totalCost: quantity * 5,
                children: [],
            },
        ],
    };
}

function findWalkButton(section) {
    return [...section.querySelectorAll('button')].find((b) => b.textContent === 'Start guided walk');
}

describe('starting the guided walk and the reservation ledger', () => {
    beforeEach(() => {
        state.inventory = [];
        state.settings = { craftingPlan_guidedWalk: true };
        state.openMaterialsList.mockClear();
        ledger.enabled = false;
        ledger.held = 0;
        ledger.claimedElsewhere = 0;
        ledger.rowsCalls = [];
        ledger.reserveCalls = [];
        ledger.releaseCalls = [];
        ledger.simulateGating = false;
        walk.instance.start.mockClear();
        walk.instance.stop.mockClear();
        walk.useActualBuilder = false;
        walk.instance.onStepAboutToRun = null;
        walk.steps = [
            {
                key: 'craft:/actions/crafting/wooden_bow',
                kind: 'craft',
                itemHrid: '/items/wooden_bow',
                itemName: 'Wooden Bow',
                actionHrid: '/actions/crafting/wooden_bow',
                count: 2,
                actions: 2,
            },
            {
                key: 'buy:/items/wood',
                kind: 'buy',
                itemHrid: '/items/wood',
                itemName: 'Wood',
                actionHrid: null,
                count: 200,
                actions: 0,
            },
        ];
        state.plan = craftPlanWithWalk('/items/wood', 'Wood', 100);
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 160, required: 200, isTradeable: true }];
    });

    test('starting the walk reserves the plan lines under craftingPlan:<hrid>', async () => {
        ledger.enabled = true;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        const button = findWalkButton(section);
        expect(button).toBeTruthy();

        button.click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserveCalls).toHaveLength(1);
        expect(ledger.reserveCalls[0].ownerId).toBe('craftingPlan:/items/wooden_bow');
        expect(ledger.reserveCalls[0].lines).toEqual([{ itemHrid: '/items/wood', count: 200 }]);
        expect(walk.instance.start).toHaveBeenCalledWith(walk.steps);
    });

    test('later production does not shrink the display, walk, or reservation buy count', async () => {
        // This hand-built plan fragment uses the captured Crushed Amber action
        // (one Amber → 15 Crushed Amber). The earlier 6-unit buy leg and later
        // 10-unit craft leg represent distinct parents with per-leg thin-market
        // choices; a later craft cannot satisfy a buy that is already planned.
        walk.useActualBuilder = true;
        ledger.enabled = true;
        state.useActualMissing = true;
        state.plan = {
            strategy: 'craft',
            itemHrid: '/items/advanced_tea_crate',
            itemName: 'Advanced Tea Crate',
            quantity: 1,
            actionHrid: '/actions/brewing/advanced_tea_crate',
            actionsNeeded: 1,
            outputCount: 1,
            children: [
                {
                    strategy: 'buy',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 6,
                    unitCost: 2,
                    totalCost: 12,
                    children: [],
                },
                {
                    strategy: 'craft',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 10,
                    actionHrid: '/actions/crafting/crushed_amber',
                    actionsNeeded: 1,
                    outputCount: 15,
                    children: [
                        {
                            strategy: 'buy',
                            itemHrid: '/items/amber',
                            itemName: 'Amber',
                            quantity: 1,
                            unitCost: 5,
                            totalCost: 5,
                            children: [],
                        },
                    ],
                },
            ],
        };
        const section = buildPlanUI('/actions/brewing/advanced_tea_crate');
        expect([...section.querySelectorAll('div')].some((row) => row.textContent.includes('Crushed Amber x6'))).toBe(
            true
        );

        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(state.openMaterialsList).toHaveBeenCalledWith(
            [
                { itemHrid: '/items/crushed_amber', count: 6 },
                { itemHrid: '/items/amber', count: 1 },
            ],
            { ownerId: 'craftingPlan:/items/advanced_tea_crate', forAction: '/actions/brewing/advanced_tea_crate' }
        );
        expect(ledger.reserveCalls[0].lines).toEqual([
            { itemHrid: '/items/crushed_amber', count: 6 },
            { itemHrid: '/items/amber', count: 1 },
        ]);

        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        const steps = walk.instance.start.mock.calls.at(-1)[0];
        expect(steps.find((step) => step.itemHrid === '/items/crushed_amber' && step.kind === 'buy').count).toBe(6);
        expect(ledger.reserveCalls.at(-1).lines).toEqual([
            { itemHrid: '/items/crushed_amber', count: 6 },
            { itemHrid: '/items/amber', count: 1 },
        ]);
    });

    test('an earlier craft surplus is applied once to the later buy leg', async () => {
        walk.useActualBuilder = true;
        ledger.enabled = true;
        state.useActualMissing = true;
        state.plan = {
            strategy: 'craft',
            itemHrid: '/items/advanced_tea_crate',
            itemName: 'Advanced Tea Crate',
            quantity: 1,
            actionHrid: '/actions/brewing/advanced_tea_crate',
            actionsNeeded: 1,
            outputCount: 1,
            children: [
                {
                    strategy: 'craft',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 10,
                    actionHrid: '/actions/crafting/crushed_amber',
                    actionsNeeded: 1,
                    outputCount: 15,
                    children: [
                        {
                            strategy: 'buy',
                            itemHrid: '/items/amber',
                            itemName: 'Amber',
                            quantity: 1,
                            unitCost: 5,
                            totalCost: 5,
                            children: [],
                        },
                    ],
                },
                {
                    strategy: 'buy',
                    itemHrid: '/items/crushed_amber',
                    itemName: 'Crushed Amber',
                    quantity: 6,
                    unitCost: 2,
                    totalCost: 12,
                    children: [],
                },
            ],
        };

        const section = buildPlanUI('/actions/brewing/advanced_tea_crate');
        expect([...section.querySelectorAll('div')].some((row) => row.textContent.includes('Crushed Amber x1'))).toBe(
            true
        );

        findBuyButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(state.openMaterialsList).toHaveBeenCalledWith(
            [
                { itemHrid: '/items/amber', count: 1 },
                { itemHrid: '/items/crushed_amber', count: 1 },
            ],
            { ownerId: 'craftingPlan:/items/advanced_tea_crate', forAction: '/actions/brewing/advanced_tea_crate' }
        );
        expect(ledger.reserveCalls[0].lines).toEqual([
            { itemHrid: '/items/amber', count: 1 },
            { itemHrid: '/items/crushed_amber', count: 1 },
        ]);

        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        const steps = walk.instance.start.mock.calls.at(-1)[0];
        expect(steps.find((step) => step.itemHrid === '/items/crushed_amber' && step.kind === 'buy').count).toBe(1);
        expect(ledger.reserveCalls.at(-1).lines).toEqual([
            { itemHrid: '/items/amber', count: 1 },
            { itemHrid: '/items/crushed_amber', count: 1 },
        ]);
    });

    test('with the setting off, starting the walk reserves nothing', async () => {
        ledger.enabled = false;
        ledger.simulateGating = true;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();

        expect(ledger.reserveCalls).toHaveLength(0);
        // The walk itself is unaffected — display.js hands the ledger the
        // decision rather than gating the walk on it.
        expect(walk.instance.start).toHaveBeenCalledWith(walk.steps);
    });

    test('turned down for another walk, it reserves nothing and starts nothing', async () => {
        ledger.enabled = true;
        walk.instance.start.mockClear();
        walk.instance.refuseStart.mockReturnValueOnce(true);
        findWalkButton(buildPlanUI('/actions/crafting/wooden_bow')).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(0);
        expect(walk.instance.start).not.toHaveBeenCalled();
    });

    test('stopping the walk does not release the claim', async () => {
        ledger.enabled = true;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(1);

        // The strip's own Stop button calls this on the real module. A claim's
        // lifetime is tied to the plan panel, not to the walk, so a Stop click
        // releases nothing by itself — the next sweep does, once the walk is no
        // longer running to keep the owner alive.
        walk.instance.stop('');

        expect(ledger.releaseCalls).toHaveLength(0);
    });

    test('a completed craft step shrinks the claim to what live inventory says is left', async () => {
        ledger.enabled = true;
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(1);
        expect(ledger.reserveCalls[0].lines).toEqual([{ itemHrid: '/items/wood', count: 200 }]);

        // Before any step has run, the hook fires for the first step with no
        // "previous" step yet — nothing to shrink from.
        walk.instance.onStepAboutToRun(walk.steps[0]);
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(1);

        // The craft step (steps[0]) has now actually run in the game: the
        // wooden bow is held, the wood it took is gone, so a live re-read of
        // the plan needs less wood than it started with.
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 60, required: 120, isTradeable: true }];
        walk.instance.onStepAboutToRun(walk.steps[1]);
        await Promise.resolve();

        expect(ledger.reserveCalls).toHaveLength(2);
        expect(ledger.reserveCalls[1].lines).toEqual([{ itemHrid: '/items/wood', count: 120 }]);
    });

    test('a completed buy step does not trigger a re-reserve', async () => {
        ledger.enabled = true;
        walk.steps = [...walk.steps, { ...walk.steps[0], key: 'craft:extra' }];
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        findWalkButton(section).click();
        await Promise.resolve();
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(1);

        walk.instance.onStepAboutToRun(walk.steps[0]); // no previous step yet
        walk.instance.onStepAboutToRun(walk.steps[1]); // previous was craft: shrinks
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(2);

        walk.instance.onStepAboutToRun(walk.steps[2]); // previous (steps[1]) was a buy
        await Promise.resolve();
        expect(ledger.reserveCalls).toHaveLength(2);
    });
});

describe('crafting-plan reservation continuations belong to their starting session', () => {
    beforeEach(() => {
        craftingPlanDisplay.disable();
        state.settings = { actionPanel_bestCraftingPlan: true, craftingPlan_guidedWalk: true };
        state.plan = craftPlanWithWalk('/items/wood', 'Wood', 100);
        state.missing = [{ itemHrid: '/items/wood', required: 200, missing: 200, isTradeable: true }];
        state.inventory = [];
        state.openMaterialsList.mockClear();
        ledger.reserveCalls = [];
        ledger.simulateGating = false;
        walk.instance.start.mockClear();
        walk.instance.onStepAboutToRun = null;
        walk.useActualBuilder = false;
        walk.steps = [
            { kind: 'craft', actionHrid: '/actions/crafting/wooden_bow', actions: 2 },
            { kind: 'buy', itemHrid: '/items/wood', count: 200 },
        ];
        craftingPlanDisplay.initialize();
    });

    afterEach(() => {
        craftingPlanDisplay.disable();
    });

    const buttonFor = (section, action) => (action === 'buy' ? findBuyButton(section) : findWalkButton(section));
    const drain = async () => {
        for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    const leaveSession = (change) => {
        if (change === 'different character') state.characterId = 'charB';
        else if (change === 'setting off') state.settings.actionPanel_bestCraftingPlan = false;
        else {
            craftingPlanDisplay.disable();
            if (change === 'round trip') {
                state.characterId = 'charB';
                craftingPlanDisplay.initialize();
                craftingPlanDisplay.disable();
                state.characterId = 'charA';
            }
            if (change !== 'disable') craftingPlanDisplay.initialize();
        }
    };

    test.each(['buy', 'walk'])('%s does not continue a delayed claim in a different character', async (action) => {
        let complete;
        ledger.reserveGate = new Promise((resolve) => {
            complete = resolve;
        });
        buttonFor(buildPlanUI('/actions/crafting/wooden_bow'), action).click();
        expect(ledger.reserveCalls).toHaveLength(1);
        leaveSession('different character');
        complete(false);
        await drain();
        expect(state.openMaterialsList).not.toHaveBeenCalled();
        expect(walk.instance.start).not.toHaveBeenCalled();
        expect(walk.instance.onStepAboutToRun).toBeNull();
    });

    test.each([
        ['buy', 'disable'],
        ['walk', 'disable'],
        ['buy', 'setting off'],
        ['walk', 'setting off'],
        ['buy', 're-enable'],
        ['walk', 're-enable'],
        ['buy', 'round trip'],
        ['walk', 'round trip'],
    ])('%s does not revive after %s while its claim is pending', async (action, change) => {
        let complete;
        ledger.reserveGate = new Promise((resolve) => {
            complete = resolve;
        });
        buttonFor(buildPlanUI('/actions/crafting/wooden_bow'), action).click();
        leaveSession(change);
        complete(true);
        await drain();
        expect(state.openMaterialsList).not.toHaveBeenCalled();
        expect(walk.instance.start).not.toHaveBeenCalled();
        expect(walk.instance.onStepAboutToRun).toBeNull();
    });

    test.each(['buy', 'walk'])('%s rejects an old character button before claiming anything', async (action) => {
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        state.characterId = 'charB';
        buttonFor(section, action).click();
        await drain();
        expect(ledger.reserveCalls).toHaveLength(0);
        expect(state.openMaterialsList).not.toHaveBeenCalled();
        expect(walk.instance.start).not.toHaveBeenCalled();
    });

    test('turning guided walks off during the claim cannot start one afterward', async () => {
        let complete;
        ledger.reserveGate = new Promise((resolve) => {
            complete = resolve;
        });
        findWalkButton(buildPlanUI('/actions/crafting/wooden_bow')).click();
        state.settings.craftingPlan_guidedWalk = false;
        complete(true);
        await drain();
        expect(walk.instance.start).not.toHaveBeenCalled();
        expect(walk.instance.onStepAboutToRun).toBeNull();
    });

    test.each(['different character', 're-enable'])(
        'the old walk hook cannot reserve again after %s',
        async (change) => {
            findWalkButton(buildPlanUI('/actions/crafting/wooden_bow')).click();
            await drain();
            const hook = walk.instance.onStepAboutToRun;
            hook(walk.steps[0]);
            leaveSession(change);
            hook(walk.steps[1]);
            await drain();
            expect(ledger.reserveCalls).toHaveLength(1);
        }
    );

    test.each(['buy', 'walk'])('%s still proceeds in the current session when reservations are off', async (action) => {
        ledger.enabled = false;
        ledger.simulateGating = true;
        buttonFor(buildPlanUI('/actions/crafting/wooden_bow'), action).click();
        await drain();
        if (action === 'buy') expect(state.openMaterialsList).toHaveBeenCalledTimes(1);
        else expect(walk.instance.start).toHaveBeenCalledWith(walk.steps);
    });
});

/**
 * A crafting plan's claim lasts exactly as long as the plan does.
 *
 * Nothing used to end one. A player who opened a plan, clicked Buy Missing
 * Materials and walked away left `craftingPlan:<item>` holding that item's
 * whole requirement for seven days, and every later plan — and the marketplace
 * strip — read those materials as taken by a plan that no longer existed. That
 * is the "nothing queued, but it says resources are reserved" report.
 */
describe('the lifetime of a plan’s claim', () => {
    /** A detail panel in the document, of the shape `_attachToPanel` expects */
    function mountPanel() {
        const panel = document.createElement('div');
        panel.className = 'SkillActionDetail_skillActionDetail__abc';
        document.body.appendChild(panel);
        return panel;
    }

    /** Let a MutationObserver's callback run */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        document.body.innerHTML = '';
        state.inventory = [];
        state.settings = { actionPanel_bestCraftingPlan: true };
        state.openBillOwner = null;
        state.openMaterialsList.mockClear();
        ledger.enabled = true;
        ledger.held = 0;
        ledger.claimedElsewhere = 0;
        ledger.rowsCalls = [];
        ledger.reserveCalls = [];
        ledger.releaseCalls = [];
        ledger.simulateGating = false;
        walk.instance.active = false;
        walk.instance.onStepAboutToRun = null;
        walk.instance.start.mockClear();
        panels.subscriber = null;
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [{ itemHrid: '/items/wood', itemName: 'Wood', missing: 160, required: 200, isTradeable: true }];
        // A panel left over from a previous test would still count as live
        craftingPlanDisplay.disable();
        ledger.releaseMissingCalls = [];
        ledger.owners = new Set();
    });

    afterEach(() => {
        craftingPlanDisplay.disable();
        document.body.innerHTML = '';
    });

    test('a session that starts with orphaned plan owners clears them', () => {
        // What a player is carrying right now: plans from days ago, still
        // holding their materials, with nothing of theirs on screen.
        ledger.owners = new Set([
            'craftingPlan:/items/holy_bulwark',
            'craftingPlan:/items/holy_plate_legs',
            'goal:cheese_sword',
            'taskWalk:/items/holy_cheese',
        ]);

        craftingPlanDisplay.initialize();

        expect(ledger.releaseMissingCalls[0]).toEqual({ prefix: 'craftingPlan:', live: [] });
        // Only this feature's owners — a goal and a merged task walk claim under
        // prefixes of their own and are none of the sweep's business
        expect([...ledger.owners]).toEqual(['goal:cheese_sword', 'taskWalk:/items/holy_cheese']);
    });

    test('the plan on screen keeps its claim while every other plan’s is dropped', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow', 'craftingPlan:/items/holy_bulwark']);

        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        expect([...ledger.owners]).toEqual(['craftingPlan:/items/wooden_bow']);
    });

    test('switched on with a plan panel already open, that panel gets its plan', () => {
        const panel = mountPanel();
        panels.resolvedActionHrid = '/actions/crafting/wooden_bow';

        craftingPlanDisplay.initialize();

        // Nothing dispatched to the new subscriber, yet the open panel is attached
        expect(panels.attachCalls.map((call) => call.panel)).toContain(panel);
    });

    describe('what Buy Missing Materials said, once the press redraws the panel', () => {
        const unsold = (missing = 3) => [
            { itemHrid: '/items/badge', itemName: 'Expert Task Badge', missing, required: missing, isTradeable: false },
        ];
        const says = (panel) => panel.querySelector('.mwi-crafting-plan-buy-note')?.textContent ?? '';
        const buy = (panel) =>
            [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Buy Missing Materials');
        const redraw = () => craftingPlanDisplay._scheduleRebuildAll();
        const NOTE = "Nothing to buy: what's missing isn't sold on the market";

        async function pressed() {
            craftingPlanDisplay.initialize();
            const panel = mountPanel();
            state.missing = unsold();
            panels.resolvedActionHrid = '/actions/crafting/wooden_bow';
            panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
            const button = buy(panel);
            button.click();
            await redraw();
            expect(buy(panel)).not.toBe(button);
            return panel;
        }

        test('stays through every redraw while it is still true, once', async () => {
            const panel = await pressed();
            expect(says(panel)).toBe(NOTE);
            await redraw();
            await redraw();
            expect(says(panel)).toBe(NOTE);
            expect(panel.querySelectorAll('.mwi-crafting-plan-buy-note')).toHaveLength(1);
        });

        test('goes for good when what is missing changes', async () => {
            const panel = await pressed();
            state.missing = unsold(5);
            await redraw();
            expect(says(panel)).toBe('');
            state.missing = unsold();
            await redraw();
            expect(says(panel)).toBe('');
        });

        test('is not said of another item the game puts in the same panel', async () => {
            const panel = await pressed();
            panels.resolvedActionHrid = '/actions/crafting/oak_bow';
            await redraw();
            expect(says(panel)).toBe('');
        });

        test('does not outlive the feature being switched off and on', async () => {
            const panel = await pressed();
            craftingPlanDisplay.disable();
            craftingPlanDisplay.initialize();
            await redraw();
            expect(buy(panel)).toBeTruthy();
            expect(says(panel)).toBe('');
        });
    });

    test('moving to another item’s plan leaves no claim behind for the first', async () => {
        craftingPlanDisplay.initialize();
        const first = mountPanel();
        panels.subscriber({ panel: first, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);

        // The game swaps one detail panel for another
        first.remove();
        const second = mountPanel();
        panels.subscriber({ panel: second, actionHrid: '/actions/crafting/oak_bow' });
        await settle();

        expect([...ledger.owners]).toEqual([]);
    });

    test('closing the panel releases its claim', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);

        panel.remove();
        await settle();

        expect([...ledger.owners]).toEqual([]);
    });

    test('a running guided walk keeps its plan’s claim after the panel is gone', async () => {
        state.settings.craftingPlan_guidedWalk = true;
        state.plan = craftPlanWithWalk('/items/wood', 'Wood', 100);
        walk.steps = [{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/crafting/wooden_bow' }];
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        findWalkButton(panel.querySelector('#mwi-crafting-plan')).click();
        await Promise.resolve();
        await Promise.resolve();
        walk.instance.active = true;
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);

        // The walk navigates away from the panel that started it on its first step
        panel.remove();
        await settle();
        expect([...ledger.owners]).toEqual(['craftingPlan:/items/wooden_bow']);

        // …and the claim goes as soon as the walk is no longer running
        walk.instance.active = false;
        panels.subscriber({ panel: mountPanel(), actionHrid: '/actions/crafting/oak_bow' });
        expect([...ledger.owners]).toEqual([]);
    });

    test('a walk that ends with its Buy trip open lets the claim go when the trip closes', async () => {
        state.settings.craftingPlan_guidedWalk = true;
        state.plan = craftPlanWithWalk('/items/wood', 'Wood', 100);
        walk.steps = [{ key: 'craft:x', kind: 'craft', actionHrid: '/actions/crafting/wooden_bow' }];
        const ends = new Set();
        const { onEnd } = walk.instance;
        walk.instance.onEnd = (listener) => {
            ends.add(listener);
            return () => ends.delete(listener);
        };
        try {
            craftingPlanDisplay.initialize();
            const panel = mountPanel();
            panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
            findWalkButton(panel.querySelector('#mwi-crafting-plan')).click();
            await Promise.resolve();
            await Promise.resolve();
            walk.instance.active = true;
            ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);
            state.openBillOwner = 'craftingPlan:/items/wooden_bow';
            panel.remove();
            await settle();

            walk.instance.active = false;
            for (const listener of ends) listener();
            expect([...ledger.owners]).toEqual(['craftingPlan:/items/wooden_bow']);

            state.openBillOwner = null;
            for (const listener of state.billListeners) listener();
            await settle();
            expect([...ledger.owners]).toEqual([]);
        } finally {
            walk.instance.onEnd = onEnd;
            state.openBillOwner = null;
        }
    });

    test('an open marketplace bill keeps the plan’s claim while the trip lasts', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);

        // Buy Missing Materials navigates to the marketplace, unmounting the panel
        state.openBillOwner = 'craftingPlan:/items/wooden_bow';
        panel.remove();
        await settle();
        expect([...ledger.owners]).toEqual(['craftingPlan:/items/wooden_bow']);

        // Leaving the marketplace tears the bill down; the next sweep lets it go
        state.openBillOwner = null;
        panels.subscriber({ panel: mountPanel(), actionHrid: '/actions/crafting/oak_bow' });
        expect([...ledger.owners]).toEqual([]);
    });

    test('tearing the feature down — a character switch, or the setting going off — releases every plan', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow', 'craftingPlan:/items/holy_bulwark']);

        craftingPlanDisplay.disable();

        expect(ledger.releaseMissingCalls.at(-1)).toEqual({ prefix: 'craftingPlan:', live: [] });
        expect([...ledger.owners]).toEqual([]);
    });

    /**
     * `resolveDetailPanel`'s own docs say it exists "for input handlers that
     * run after the title may have changed" — the game can reuse a persisting
     * detail-panel node for a different action. A panel that trusted the hrid
     * it was first attached under forever would keep showing (and claiming
     * materials for) an item the panel no longer names.
     */
    test('a panel reused for a different action shows the new item’s plan and drops the old claim', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.resolvedActionHrid = '/actions/crafting/wooden_bow';
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);
        expect(panel.querySelector('[data-mwi-plan-owner]').getAttribute('data-mwi-plan-owner')).toBe(
            'craftingPlan:/items/wooden_bow'
        );

        // The game reuses this exact node for a different action — no removal,
        // no new `onDetailPanel` dispatch, just the title changing under it.
        // The shared actions_updated refresh is what notices, the same way
        // `missing-materials-button.js` does for its own button.
        panels.resolvedActionHrid = '/actions/crafting/oak_bow';
        panels.refreshSubscriber(panel);

        expect(panel.querySelector('[data-mwi-plan-owner]').getAttribute('data-mwi-plan-owner')).toBe(
            'craftingPlan:/items/oak_bow'
        );
        // The old item's claim is not on screen anywhere any more
        expect([...ledger.owners]).toEqual([]);
    });

    test('the last item’s plan never comes back when another feature clears the section', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        panels.resolvedActionHrid = '/actions/crafting/oak_bow';
        panels.refreshSubscriber(panel);

        // The quick inputs remove every section before drawing their own
        panel.querySelector('[data-mwi-plan-owner]').remove();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(
            [...panel.querySelectorAll('[data-mwi-plan-owner]')].map((el) => el.getAttribute('data-mwi-plan-owner'))
        ).toEqual(['craftingPlan:/items/oak_bow']);
    });

    test('a panel opened on an action with no plan attaches in full when switched to one that has', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/milking/cow' });
        expect(panel.querySelector('[data-mwi-plan-owner]')).toBeNull();
        const listeners = panels.attachCalls.length;

        panels.resolvedActionHrid = '/actions/crafting/oak_bow';
        panels.subscriber({ panel, actionHrid: '/actions/crafting/oak_bow', reused: true });
        panels.refreshSubscriber(panel);

        expect(panel.querySelectorAll('[data-mwi-plan-owner]')).toHaveLength(1);
        expect(panels.attachCalls).toHaveLength(listeners + 1);
    });

    test('a panel reused for the same action’s node changes nothing and sweeps no claim', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.resolvedActionHrid = '/actions/crafting/wooden_bow';
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        ledger.owners = new Set(['craftingPlan:/items/wooden_bow']);
        ledger.releaseMissingCalls = [];

        // A refresh with nothing having changed — the common case, most
        // actions_updated events are not an action swap
        panels.refreshSubscriber(panel);

        expect(ledger.releaseMissingCalls).toEqual([]);
        expect([...ledger.owners]).toEqual(['craftingPlan:/items/wooden_bow']);
    });
});

/**
 * There was no listener on the Produce/count input at all — only the toggles
 * called `rebuild`. Typing a new count did nothing until some other click
 * happened to fire it. `attachInputListeners` is the same helper
 * `missing-materials-button.js` and `quick-input-buttons.js` already use to
 * watch this exact field.
 */
describe('the count-input listener', () => {
    function mountPanel() {
        const panel = document.createElement('div');
        panel.className = 'SkillActionDetail_skillActionDetail__abc';
        document.body.appendChild(panel);
        return panel;
    }

    /** Let a MutationObserver's callback run */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    beforeEach(() => {
        document.body.innerHTML = '';
        state.inventory = [];
        state.settings = { actionPanel_bestCraftingPlan: true };
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [];
        ledger.enabled = false;
        ledger.owners = new Set();
        ledger.releaseMissingCalls = [];
        panels.subscriber = null;
        panels.refreshSubscriber = null;
        panels.attachCalls = [];
        // A panel left over from a previous test would still count as attached
        craftingPlanDisplay.disable();
    });

    afterEach(() => {
        craftingPlanDisplay.disable();
        document.body.innerHTML = '';
        vi.useRealTimers();
    });

    test('attaches to the panel’s own count input when the panel appears', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        expect(panels.attachCalls).toHaveLength(1);
        expect(panels.attachCalls[0].panel).toBe(panel);
    });

    test('a burst of count changes rebuilds once, after the debounce window — not per keystroke', () => {
        vi.useFakeTimers();
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        let rebuilds = 0;
        state.planFor = (quantity) => {
            rebuilds += 1;
            return craftPlanBuying('/items/wood', 'Wood', quantity);
        };

        // Three events for one intent — typing "1", then "10", then "100"
        const onCountEvent = panels.attachCalls[0].callback;
        onCountEvent();
        onCountEvent();
        onCountEvent();

        // The debounce window itself (350ms) is an implementation detail; what
        // matters here is that it exists at all — nothing fires immediately,
        // and the whole burst still collapses to one rebuild.
        vi.advanceTimersByTime(300);
        expect(rebuilds).toBe(0);

        vi.advanceTimersByTime(400);
        expect(rebuilds).toBe(1);
    });

    test('the listener is removed when the panel closes', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        expect(panels.attachCalls).toHaveLength(1);

        panel.remove();
        await settle();

        expect(panels.attachCalls).toHaveLength(0);
    });

    test('every listener is removed on a full teardown', () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        expect(panels.attachCalls).toHaveLength(1);

        craftingPlanDisplay.disable();

        expect(panels.attachCalls).toHaveLength(0);
    });
});

describe('a half-typed gold/hr figure', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        state.inventory = [];
        state.settings = { actionPanel_bestCraftingPlan: true, actionPanel_craftingPlanTimeCost: true };
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.planFor = null;
        state.missing = [];
        craftingPlanDisplay.disable();
    });
    afterEach(() => {
        craftingPlanDisplay.disable();
        document.body.innerHTML = '';
    });

    test('survives the rebuild an action completion asks for, and is read on commit', async () => {
        craftingPlanDisplay.initialize();
        const panel = document.createElement('div');
        document.body.appendChild(panel);
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        const box = () => panel.querySelector('input[type="text"]');
        const typed = box();
        typed.focus();
        typed.value = '3m';

        for (const handler of state.gameListeners.items_updated) handler();
        await craftingPlanDisplay._pendingPricingRebuild;
        panels.refreshSubscriber(panel);

        expect(box()).toBe(typed);
        expect(box().value).toBe('3m');

        typed.dispatchEvent(new Event('change'));
        expect(state.settings.actionPanel_craftingPlanGoldPerHour).toBe(3000000);
        expect(box()).not.toBe(typed);
    });

    test('is not redrawn away by the click that focused it, but a changed count still redraws', () => {
        vi.useFakeTimers();
        craftingPlanDisplay.initialize();
        const panel = document.createElement('div');
        document.body.appendChild(panel);
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        const countListener = panels.attachCalls[0].callback;
        const box = panel.querySelector('input[type="text"]');
        box.focus();

        countListener();
        vi.advanceTimersByTime(500);
        expect(panel.querySelector('input[type="text"]')).toBe(box);

        panels.attachCalls[0].input.value = '7';
        countListener();
        vi.advanceTimersByTime(500);
        expect(panel.querySelector('input[type="text"]')).not.toBe(box);
        panels.inputValue = '2';
        vi.useRealTimers();
    });

    test('a focused box with nothing typed still follows the inventory', async () => {
        craftingPlanDisplay.initialize();
        const panel = document.createElement('div');
        document.body.appendChild(panel);
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        const before = panel.querySelector('input[type="text"]');
        before.focus();

        for (const handler of state.gameListeners.items_updated) handler();
        await craftingPlanDisplay._pendingPricingRebuild;

        expect(panel.querySelector('input[type="text"]')).not.toBe(before);
    });
});

/**
 * The panel used to rebuild only on `actions_updated` or its own Mode button —
 * a pricing-mode or tick change made anywhere else (the Settings panel, the
 * skill toolbar's Buy/Sell dropdowns, the alchemy Best Items header) left an
 * open plan showing stale prices and a stale mode label until something else
 * happened to trigger a rebuild.
 */
describe('rebuilding on a pricing change made elsewhere', () => {
    function mountPanel() {
        const panel = document.createElement('div');
        panel.className = 'SkillActionDetail_skillActionDetail__abc';
        document.body.appendChild(panel);
        return panel;
    }

    /** Let a MutationObserver's callback (panel-close) run */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    /** A microtask turn — where the coalesced rebuild-all is queued */
    const microtask = () => Promise.resolve();

    beforeEach(() => {
        document.body.innerHTML = '';
        state.inventory = [];
        state.settings = { actionPanel_bestCraftingPlan: true };
        state.settingListeners = {};
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);
        state.missing = [];
        ledger.enabled = false;
        ledger.owners = new Set();
        ledger.releaseMissingCalls = [];
        panels.subscriber = null;
        panels.refreshSubscriber = null;
        craftingPlanDisplay.disable();
    });

    afterEach(() => {
        craftingPlanDisplay.disable();
        document.body.innerHTML = '';
    });

    test('a pricing-mode change from outside rebuilds the open plan panel', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        expect(findPricingButton(panel.querySelector('#mwi-crafting-plan')).textContent).toBe('label:hybrid');

        state.settings.profitCalc_pricingMode = 'optimistic';
        for (const cb of state.settingListeners.profitCalc_pricingMode || []) cb();
        await microtask();

        expect(findPricingButton(panel.querySelector('#mwi-crafting-plan')).textContent).toBe('label:optimistic');
    });

    test('a patient-tick change from outside rebuilds it too', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        const before = panel.querySelector('#mwi-crafting-plan');

        for (const cb of state.settingListeners.profitCalc_patientTickBuy || []) cb();
        await microtask();

        // A fresh section was built in place of the old one
        expect(panel.querySelector('#mwi-crafting-plan')).not.toBe(before);
    });

    test.each(['profitCalc_ironCowValuation', 'ironCow_enabled'])('%s changing rebuilds it too', async (key) => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });
        const before = panel.querySelector('#mwi-crafting-plan');

        for (const cb of state.settingListeners[key] || []) cb();
        await microtask();

        expect(panel.querySelector('#mwi-crafting-plan')).not.toBe(before);
    });

    test('several pricing settings changing in one synchronous turn rebuild the panel once, not once per key', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        let rebuilds = 0;
        state.planFor = (quantity) => {
            rebuilds += 1;
            return craftPlanBuying('/items/wood', 'Wood', quantity);
        };

        for (const cb of state.settingListeners.profitCalc_pricingMode || []) cb();
        for (const cb of state.settingListeners.profitCalc_patientTickBuy || []) cb();
        for (const cb of state.settingListeners.profitCalc_patientTickSell || []) cb();
        for (const cb of state.settingListeners.profitCalc_pricingNaming || []) cb();
        // Nothing has run yet — it is queued for the next microtask
        expect(rebuilds).toBe(0);

        await microtask();
        expect(rebuilds).toBe(1);
    });

    test('a change while no plan panel is open rebuilds nothing there is nothing to rebuild', async () => {
        craftingPlanDisplay.initialize();

        for (const cb of state.settingListeners.profitCalc_pricingMode || []) cb();
        // No panel ever registered — nothing throws, nothing is drawn
        await microtask();
        expect(document.querySelector('#mwi-crafting-plan')).toBeNull();
    });

    test('a closed panel is dropped from the rebuild set and is not touched again', async () => {
        craftingPlanDisplay.initialize();
        const panel = mountPanel();
        panels.subscriber({ panel, actionHrid: '/actions/crafting/wooden_bow' });

        panel.remove();
        await settle();

        let rebuilds = 0;
        state.planFor = (quantity) => {
            rebuilds += 1;
            return craftPlanBuying('/items/wood', 'Wood', quantity);
        };
        for (const cb of state.settingListeners.profitCalc_pricingMode || []) cb();
        await microtask();

        expect(rebuilds).toBe(0);
    });

    test('disable() unregisters the pricing listeners, so a stray write after teardown does nothing', () => {
        craftingPlanDisplay.initialize();
        expect(state.settingListeners.profitCalc_pricingMode.length).toBeGreaterThan(0);

        craftingPlanDisplay.disable();

        expect(state.settingListeners.profitCalc_pricingMode).toHaveLength(0);
        expect(state.settingListeners.profitCalc_patientTickBuy).toHaveLength(0);
        expect(state.settingListeners.profitCalc_patientTickSell).toHaveLength(0);
        expect(state.settingListeners.profitCalc_pricingNaming).toHaveLength(0);
        expect(state.settingListeners.profitCalc_ironCowValuation).toHaveLength(0);
    });

    test('a character-switch cycle (disable + initialize) does not stack listeners', () => {
        for (let i = 0; i < 3; i++) {
            craftingPlanDisplay.disable();
            craftingPlanDisplay.initialize();
        }

        expect(state.settingListeners.profitCalc_pricingMode).toHaveLength(1);
        expect(state.settingListeners.profitCalc_patientTickBuy).toHaveLength(1);
    });
});

describe('craft availability warnings', () => {
    beforeEach(() => {
        state.plan = craftPlanBuying('/items/wood', 'Wood', 3);
        state.settings = {};
    });
    afterEach(() => {
        craftingPlanDisplay.disable();
    });
    test('labels a blocked recursive craft as hypothetical rather than an executable optimum', () => {
        state.eligibility = { status: 'blocked', message: 'Intermediate needs crafting 90; selected setup has 80' };
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(section.textContent).toContain('Hypothetical craft');
        expect(section.querySelector('[data-craft-availability="blocked"]').textContent).toContain(
            'Intermediate needs crafting 90'
        );
    });
    test('keeps missing skill or tea data distinct from a blocked craft', () => {
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        expect(section.querySelector('[data-craft-availability="unknown"]').textContent).toBe(
            'Craft availability unknown'
        );
    });
    test('subscribes once and removes skill, inventory and tea refresh listeners on disable', async () => {
        state.settings.actionPanel_bestCraftingPlan = true;
        const events = ['skills_updated', 'consumables_updated', 'items_updated', 'buffs_updated'];
        const before = Object.fromEntries(events.map((event) => [event, state.gameListeners[event]?.size || 0]));
        craftingPlanDisplay.initialize();
        craftingPlanDisplay.initialize();
        const panel = document.createElement('div');
        const rebuild = vi.fn();
        craftingPlanDisplay.activePanels.add(panel);
        craftingPlanDisplay.rebuildFns.set(panel, rebuild);
        for (const event of ['skills_updated', 'consumables_updated', 'items_updated', 'buffs_updated']) {
            expect(state.gameListeners[event].size).toBe(before[event] + 1);
            for (const handler of state.gameListeners[event]) handler();
        }
        expect(state.loadoutListeners.size).toBe(1);
        for (const handler of state.loadoutListeners) handler();
        for (const handler of state.settingListeners.loadoutSnapshot || []) handler();
        await craftingPlanDisplay._pendingPricingRebuild;
        expect(rebuild).toHaveBeenCalledTimes(1);
        craftingPlanDisplay.disable();
        for (const event of events) expect(state.gameListeners[event].size).toBe(before[event]);
        expect(state.loadoutListeners.size).toBe(0);
    });
});

describe('savings vs buying', () => {
    const craftPlan = (overrides = {}) => ({
        strategy: 'craft',
        itemHrid: '/items/crushed_amber',
        itemName: 'Crushed Amber',
        quantity: 10,
        buyPrice: 1000,
        totalCost: 7000,
        unitCost: 700,
        craftCost: 700,
        actionHrid: '/actions/crafting/crushed_amber',
        actionsNeeded: 2,
        outputCount: 15,
        children: [
            {
                strategy: 'buy',
                itemHrid: '/items/wood',
                itemName: 'Wood',
                quantity: 5,
                unitCost: 5,
                totalCost: 25,
                children: [],
            },
        ],
        ...overrides,
    });

    test('compares the buy price of the whole quantity with the plan total', () => {
        expect(calculateCraftingSavings(craftPlan())).toEqual({
            status: 'ok',
            buyTotal: 10000,
            craftTotal: 7000,
            saving: 3000,
            percent: 0.3,
        });
        expect(calculateCraftingSavings(craftPlan({ totalCost: 12000 })).saving).toBe(-2000);
    });

    test('is null when buying is the best plan, and unpriced when either side has no price', () => {
        expect(calculateCraftingSavings(craftPlan({ strategy: 'buy' }))).toBeNull();
        expect(calculateCraftingSavings(craftPlan({ buyPrice: null }))).toMatchObject({
            status: 'unpriced',
            productUnpriced: true,
            inputsUnpriced: false,
        });
        expect(calculateCraftingSavings(craftPlan({ totalCost: Infinity }))).toMatchObject({
            status: 'unpriced',
            productUnpriced: false,
            inputsUnpriced: true,
        });
    });

    test('per hour divides by the craft time and is null with none', () => {
        expect(calculateSavingsPerHour(3000, 1800)).toBe(6000);
        expect(calculateSavingsPerHour(-500, 900)).toBe(-2000);
        expect(calculateSavingsPerHour(3000, 0)).toBeNull();
        expect(calculateSavingsPerHour(Infinity, 3600)).toBeNull();
    });

    function savingsText(section) {
        return section.querySelector('.mwi-crafting-plan-savings')?.textContent;
    }

    beforeEach(() => {
        state.inventory = [];
        state.settings = {};
        state.missing = [];
        state.planFor = undefined;
        ledger.enabled = false;
        ledger.claimedElsewhere = 0;
    });

    test('the panel shows the buy price, craft cost, saving and the saving per hour of crafting', () => {
        state.plan = craftPlan();
        const text = savingsText(buildPlanUI('/actions/crafting/wooden_bow'));
        // 2 actions x 6s = 12s, so 3000 saved is 900.0K an hour
        expect(text).toContain('Savings vs buying (×10)');
        expect(text).toContain('Buy it from the market10,000');
        expect(text).toContain('Craft it yourself7,000');
        expect(text).toContain('You save3,000 (30.0%)');
        expect(text).toContain('Per hour of crafting900.0K/hr');
    });

    test('craft time uses the community buff and the gear the skill equips', () => {
        state.checkSetup = true;
        state.skillGear = new Map();
        state.plan = craftPlan();
        const section = buildPlanUI('/actions/crafting/wooden_bow');
        // Both the savings row and the crafting step: 2 actions x 6s
        expect(savingsText(section)).toContain('Per hour of crafting900.0K/hr');
        expect(section.textContent).toContain('(12s');
        state.checkSetup = false;
    });

    test('a loss is labelled as one', () => {
        state.plan = craftPlan({ totalCost: 12000 });
        const text = savingsText(buildPlanUI('/actions/crafting/wooden_bow'));
        expect(text).toContain('You lose-2,000');
        expect(text).toContain('-');
    });

    test('a material nobody sells reads as an unknown cost with its name, never ∞ or ?/ea', () => {
        state.plan = craftPlan({
            unitCost: Infinity,
            totalCost: Infinity,
            craftCost: Infinity,
            buyPrice: null,
            unpriced: ['Holy Sprout'],
            children: [
                {
                    strategy: 'buy',
                    itemHrid: '/items/holy_sprout',
                    itemName: 'Holy Sprout',
                    quantity: 5,
                    unitCost: Infinity,
                    totalCost: Infinity,
                    children: [],
                },
            ],
        });
        const text = buildPlanUI('/actions/crafting/wooden_bow').textContent;
        expect(text).toContain('Craft cost: unknown');
        expect(text).toContain('Craft cost is unknown: no price for Holy Sprout.');
        expect(text).toContain('Total still to buyunknown');
        expect(text).not.toMatch(/∞|\?\/ea|Optimal:/);
    });

    test('an unpriced product or input says so and never shows a partial figure', () => {
        state.plan = craftPlan({ buyPrice: null });
        let text = savingsText(buildPlanUI('/actions/crafting/wooden_bow'));
        expect(text).toContain('Cannot compare crafting with buying: the product has no buy price.');
        expect(text).not.toContain('You save');

        state.plan = craftPlan({ totalCost: Infinity });
        text = savingsText(buildPlanUI('/actions/crafting/wooden_bow'));
        expect(text).toContain('an input has no price');
        expect(text).not.toContain('You lose');
    });
});

describe('Iron Cow Mode: the plan says nothing about buying', () => {
    test.each([
        [false, ['Shopping List', 'Total still to buy', 'Buy Missing Materials', 'Market buy:', 'Pricing:']],
        [true, ['Materials to gather or get', 'Wood x100Get']],
    ])('mode %s', (ironCow, shown) => {
        state.inventory = [];
        state.missing = [];
        state.settings = { ironCow_enabled: ironCow };
        state.plan = craftPlanBuying('/items/wood', 'Wood', 100);

        const text = buildPlanUI('/actions/crafting/wooden_bow').textContent;

        for (const words of shown) expect(text).toContain(words);
        // buyRawOnly: every recipe is crafted, whatever the market price
        expect(Boolean(state.planArgs[5])).toBe(ironCow);
        if (ironCow) expect(text).not.toMatch(/buy|Pricing|market|\/ea/i);
    });
});
