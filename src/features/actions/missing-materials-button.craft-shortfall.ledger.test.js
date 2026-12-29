/** @vitest-environment happy-dom
 *
 * `craftBillShortfall` with the reservation ledger on: a claim held for one of the asked crafts is not in its way.
 * The real ledger and material calculator run; only the game data and storage are doubled.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ inventory: [], gameData: null, saved: new Map() }));

vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPriceInfo: () => ({ price: null, source: null, estimated: false }),
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { myMarketListings: [] },
        getInventory: () => [...state.inventory],
        getMarketListings: () => [],
        getInitClientData: () => state.gameData,
        getActionDetails: (hrid) => state.gameData.actionDetailMap[hrid] || null,
        getItemDetails: (hrid) => state.gameData.itemDetailMap[hrid] || null,
        getActionDrinkSlots: () => [],
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'char1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'inventoryReservations',
        getSettingValue: (key, fallback) => fallback,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => state.saved.get(key) ?? fallback,
        tryGet: async (key) => ({ found: state.saved.has(key), value: structuredClone(state.saved.get(key) ?? null) }),
        set: async (key, value) => {
            state.saved.set(key, structuredClone(value));
            return true;
        },
        update: async (key, mutate) => {
            const next = mutate(structuredClone(state.saved.get(key)), state.saved.has(key));
            if (next !== undefined) state.saved.set(key, structuredClone(next));
            return { written: next !== undefined, value: structuredClone(state.saved.get(key)) };
        },
    },
}));
vi.mock('../../utils/action-context.js', () => ({
    resolveActionContext: () => ({ equipment: new Map(), drinks: [] }),
    resolveLoadoutContext: () => ({ equipment: new Map(), drinks: [] }),
    loadoutDrinks: () => [],
}));
vi.mock('./enhancement-display.js', () => ({
    getProtectionItemFromUI: () => null,
    getProtectFromLevelFromUI: () => 0,
    getCurrentEnhancementLevel: () => 0,
}));
vi.mock('../../utils/enhancement-config.js', () => ({ getEnhancingParams: () => ({}) }));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({ initialize() {}, cleanup() {}, setPendingCalculation() {}, clearQuantity() {} }),
    findQuantityInput: () => null,
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {}, onSocketEvent: () => {} } }));

const { craftBillShortfall } = await import('./missing-materials-button.js');
const { reserve, allReservations, _resetReservations } = await import('../../utils/inventory-reservations.js');

const TABLE = '/actions/crafting/table';
const CHAIR = '/actions/crafting/chair';
const PLANK = '/items/plank';
const TABLE_PLAN = 'craftingPlan:/items/table';
const CHAIR_PLAN = 'craftingPlan:/items/chair';
const BENCH_PLAN = 'craftingPlan:/items/bench';

const claim = (owner, count, actions = []) => reserve(owner, [{ itemHrid: PLANK, count }], { actions });
const planks = (...crafts) => craftBillShortfall(crafts).find((row) => row.itemHrid === PLANK);
const table = { actionHrid: TABLE, numActions: 5 };
const chair = { actionHrid: CHAIR, numActions: 2 };

beforeEach(() => {
    _resetReservations();
    state.saved.clear();
    state.gameData = {
        itemDetailMap: { [PLANK]: { name: 'Plank', isTradable: true } },
        actionDetailMap: {
            [TABLE]: {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: PLANK, count: 4 }],
                outputItems: [{ itemHrid: '/items/table', count: 1 }],
            },
            [CHAIR]: {
                type: '/action_types/crafting',
                inputItems: [{ itemHrid: PLANK, count: 3 }],
                outputItems: [{ itemHrid: '/items/chair', count: 1 }],
            },
        },
    };
    state.inventory = [{ itemHrid: PLANK, count: 30, itemLocationHrid: '/item_locations/inventory' }];
});

describe('craftBillShortfall with the reservation ledger on', () => {
    test.each([
        ['the actions it was made for', 'budget', [TABLE]],
        ['the item its plan makes', TABLE_PLAN, []],
    ])('a claim held for the craft, known by %s, is not counted', async (_by, owner, actions) => {
        await claim(owner, 20, actions);
        expect(planks(table)).toMatchObject({ required: 20, reserved: 0, available: 30, missing: 0 });
    });

    test("another plan's claim is counted", async () => {
        await claim(BENCH_PLAN, 15);
        expect(planks(table)).toMatchObject({ reserved: 15, available: 15, missing: 5 });
    });

    test("with its own claim and another plan's, only the other's is counted", async () => {
        await claim(TABLE_PLAN, 20, [TABLE]);
        await claim(BENCH_PLAN, 15);
        expect(planks(table)).toMatchObject({ reserved: 15, available: 15, missing: 5 });
    });

    test('crafts sharing a material: each asked craft frees its own plan claim and no other', async () => {
        await claim(TABLE_PLAN, 20, [TABLE]);
        await claim(CHAIR_PLAN, 6, [CHAIR]);
        await claim(BENCH_PLAN, 15);
        expect(planks(table, chair)).toMatchObject({ required: 26, reserved: 15, missing: 11 });
        expect(planks(table)).toMatchObject({ required: 20, reserved: 21, missing: 11 });
        // A craft asked for with nothing to run is not being drawn for
        expect(planks(table, { ...chair, numActions: 0 })).toMatchObject({ reserved: 21 });
        expect(Object.keys(allReservations()).sort()).toEqual([BENCH_PLAN, CHAIR_PLAN, TABLE_PLAN]);
    });
});
