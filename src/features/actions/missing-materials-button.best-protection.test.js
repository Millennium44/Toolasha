/** @vitest-environment happy-dom
 *
 * "Plan for the best protection when none is set": the Missing Mats bill and the E button resolve an
 * empty protection slot (or a Protect From of 0) through the same plan, so they describe one route.
 * Both are driven through their real callers: the bill by the panel observer path, E by a real click.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const SETTING = 'enhanceSim_planBestProtection';
const state = vi.hoisted(() => ({
    settings: {},
    items: {},
    path: null,
    cheapest: { price: null, itemHrid: null },
    protItem: null,
    protFrom: 0,
    current: 0,
    target: 16,
    billCalls: [],
    writes: [],
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => [],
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
// A whole-attempts figure that depends on the protect-from level it is asked for, so a bill and a count
// built on different plans cannot agree by accident
vi.mock('../../utils/material-calculator.js', async (importOriginal) => ({
    mergeMaterialsByItem: (await importOriginal()).mergeMaterialsByItem,
    calculateMaterialRequirements: () => [],
    calculateEnhancementMaterialRequirements: (...args) => {
        state.billCalls.push(args);
        return [];
    },
    calculateEnhancementWholeAttempts: (_item, start, target, protectFrom) => 1000 * (target - start) + protectFrom,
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
    getCheapestProtectionPrice: () => state.cheapest,
    compareProtectionCosts: () => null,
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
    setReactInputValue: (_input, value) => state.writes.push(value),
}));
const ledgerListeners = vi.hoisted(() => []);
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: (listener) => {
        ledgerListeners.push(listener);
        return () => {};
    },
    INVENTORY_LOCATION: '/item_locations/inventory',
    reservedElsewhere: () => 0,
    effectiveInventory: (_h, _l, { held } = {}) => held,
    shortfallNote: () => '',
    reserve: async () => true,
    release: async () => true,
}));

const missingMaterials = await import('./missing-materials-button.js');
const { syncExpectedActionsButton, EXPECTED_ACTIONS_BUTTON_CLASS } =
    await import('./enhance-expected-actions-button.js');

const BOW = '/items/cursed_bow';
const PLAN = (extra = {}) => ({
    optimalStrategy: {
        protectFrom: 12,
        protectionItemHrid: '/items/mirror_of_protection',
        protectionCount: 3,
        expectedAttempts: 500,
        usedMirror: false,
        ...extra,
    },
});

let panel;

/** Open the enhancing panel with the setup and read what the bill was asked for and what E fills */
async function run({ repeat = '∞' } = {}) {
    document.body.innerHTML =
        `<div class="SkillActionDetail_enhancingComponent__17bOx" data-mwi-item-hrid="${BOW}">` +
        `<div><span>Target Level</span><input type="number" value="${state.target}"></div>` +
        `<div class="SkillActionDetail_maxActionCountInput__g"><span>Repeat</span>` +
        `<input type="text" value="${repeat}"><button>1</button><button>∞</button></div></div>`;
    panel = document.querySelector('.SkillActionDetail_enhancingComponent__17bOx');
    state.billCalls = [];
    state.writes = [];
    missingMaterials.initialize();
    await vi.advanceTimersByTimeAsync(600);
    syncExpectedActionsButton(panel, BOW);
    const bill = state.billCalls.at(-1);
    const eButton = panel.querySelector(`.${EXPECTED_ACTIONS_BUTTON_CLASS}`);
    eButton.click();
    return {
        bill,
        item: bill?.[3],
        protectFrom: bill?.[4],
        attempts: bill?.[5],
        mmTitle: panel.querySelector('#mwi-missing-mats-button')?.title,
        eTitle: eButton.title,
        eFilled: state.writes.at(-1),
        wholeAttempts: bill ? 1000 * (state.target - state.current) + bill[4] : null,
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    state.settings = { actions_missingMaterialsButton: true, enhanceSim_expectedActionsButton: true, [SETTING]: true };
    state.items = {
        [BOW]: { name: 'Cursed Bow', itemLevel: 80, isTradable: true },
        '/items/mirror_of_protection': { name: 'Mirror of Protection', isTradable: true },
    };
    state.path = PLAN();
    state.cheapest = { price: null, itemHrid: null };
    state.protItem = null;
    state.protFrom = 0;
    state.current = 0;
    state.target = 16;
});

afterEach(() => {
    missingMaterials.cleanup?.();
    vi.useRealTimers();
});

describe('setting on, protection not set', () => {
    test('the bill asks for the plan item and level, E fills the same attempts, E says what it assumed', async () => {
        const r = await run();
        expect(r.item).toBe('/items/mirror_of_protection');
        expect(r.protectFrom).toBe(12);
        expect(r.eFilled).toBe(r.wholeAttempts);
        expect(r.eTitle).toContain(
            'Assumes protection from +12 with Mirror of Protection (best plan; the slot is empty)'
        );
    });

    test('a Protect From of 0 with an item in the slot is also unset', async () => {
        state.protItem = '/items/cheese_sword';
        state.protFrom = 0;
        const r = await run();
        expect(r.item).toBe('/items/mirror_of_protection');
        expect(r.eFilled).toBe(r.wholeAttempts);
        expect(r.eTitle).toContain('Protect From is 0');
    });

    test('a plan that needs no protection is counted with none, by both', async () => {
        state.path = PLAN({ protectFrom: 0, protectionItemHrid: null });
        const r = await run();
        expect(r.protectFrom).toBe(0);
        expect(r.eFilled).toBe(r.wholeAttempts);
        expect(r.eTitle).toContain('Assumes no protection');
    });

    test("a Philosopher's Mirror plan: both use the best route without mirrors, with the cheapest item", async () => {
        state.path = PLAN({ usedMirror: true, protectionItemHrid: null, protectionCount: 0 });
        state.cheapest = { price: 50, itemHrid: '/items/mirror_of_protection' };
        const r = await run();
        expect(r.item).toBe('/items/mirror_of_protection');
        expect(r.protectFrom).toBe(12);
        expect(r.eFilled).toBe(r.wholeAttempts);
        expect(r.eTitle).toContain("Philosopher's Mirrors");
    });

    test('a plan with protection but no item to protect with is planned as unprotected by both', async () => {
        state.path = PLAN({ protectionItemHrid: null });
        state.cheapest = { price: null, itemHrid: null };
        const r = await run();
        expect(r.protectFrom).toBe(0);
        // E falls back to the panel's own unprotected count (the real calculator), with no plan wording
        expect(r.eTitle).not.toContain('Assumes');
        expect(r.eFilled).toBeGreaterThan(r.wholeAttempts);
    });
});

describe('setting off, protection not set', () => {
    test('both plan for the unprotected route and never name a protection item', async () => {
        state.settings[SETTING] = false;
        const r = await run();
        expect(r.protectFrom).toBe(0);
        expect(r.item).toBeNull();
        expect(r.eFilled).not.toBe(1000 * 16 + 12);
        expect(r.eTitle).not.toContain('Assumes');
        expect(r.mmTitle ?? '').not.toContain('Assumes');
    });

    test('an item with Protect From 0 is unprotected, not planned, in the bill', async () => {
        state.settings[SETTING] = false;
        state.protItem = '/items/cheese_sword';
        const r = await run();
        expect(r.protectFrom).toBe(0);
        expect(r.eTitle).not.toContain('Assumes');
    });
});

describe('the player set the protection', () => {
    test('their item and level win with the setting on, in the bill and in E', async () => {
        state.protItem = '/items/cheese_sword';
        state.protFrom = 6;
        const r = await run();
        expect(r.item).toBe('/items/cheese_sword');
        expect(r.protectFrom).toBe(6);
        expect(r.eTitle).not.toContain('Assumes');
    });

    test("a Philosopher's Mirror in the slot is the player's own route and is not replaced", async () => {
        state.protItem = '/items/philosophers_mirror';
        state.protFrom = 0;
        const r = await run();
        expect(r.item).toBe('/items/philosophers_mirror');
        expect(r.protectFrom).toBe(0);
    });
});

describe('Repeat is set', () => {
    test('the bill is for the typed repeat, and the plan still names its protection', async () => {
        const r = await run({ repeat: '250' });
        expect(r.attempts).toBe(250);
        expect(r.item).toBe('/items/mirror_of_protection');
    });
});

test('an enhancing panel’s bill is worked out again when the reservations change', async () => {
    vi.useFakeTimers();
    try {
        ledgerListeners.length = 0;
        await run();
        const before = state.billCalls.length;
        for (const listener of ledgerListeners) listener();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.billCalls.length).toBeGreaterThan(before);
    } finally {
        vi.useRealTimers();
    }
});
