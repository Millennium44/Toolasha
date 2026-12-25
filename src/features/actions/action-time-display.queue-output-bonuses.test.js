/**
 * A row fed by an earlier row of the queue counts what that row is really expected to make: the gathering
 * quantity, Processing, Gourmet and find bonuses of the gear and drinks it runs with, not the bare drop table.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));

const game = vi.hoisted(() => ({ actionDetails: {}, itemDetails: {}, drinks: {}, equipment: new Map() }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => [],
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => Object.values(game.drinks).flatMap((slots) => slots.map((d) => ({ ...d, count: 100 }))),
        getInitClientData: () => ({ itemDetailMap: game.itemDetails, actionDetailMap: game.actionDetails }),
        getActionDrinkSlots: (type) => game.drinks[type] ?? [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => ['foraging', 'tailoring', 'brewing'].map((s) => ({ skillHrid: `/skills/${s}`, level: 1 })),
        getEquipment: () => game.equipment,
        getHouseRooms: () => new Map(),
        getHouseRoomLevel: () => 0,
        getCommunityBuffLevel: () => 0,
        getAchievementBuffFlatBoost: () => 0,
        getPersonalBuffFlatBoost: () => 0,
        getSlottedTalismans: () => [],
        isTaskAction: () => false,
        on: () => () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => key === 'actionQueue', getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const COTTON = '/items/cotton';
const FABRIC = '/items/cotton_fabric';
const ESSENCE = '/items/foraging_essence';
const LEAF = '/items/tea_leaf';
const TEA = '/items/foraging_tea';
const GATHER = '/actions/foraging/cotton';
const WEAVE = '/actions/tailoring/cotton_fabric';
const BREW = '/actions/brewing/foraging_tea';

/** A drink in the shape the game's item table gives it */
const drink = (hrid, typeHrid, flatBoost) => ({
    hrid,
    name: hrid,
    consumableDetail: { buffs: [{ uniqueHrid: `${hrid}_buff`, typeHrid, flatBoost, ratioBoost: 0 }] },
});
const slot = (itemHrid) => ({ itemHrid, isActive: true, itemLocationHrid: '/item_locations/inventory' });

const row = (actionHrid, maxCount, extra = {}) => ({
    id: 1,
    ordinal: 1,
    actionHrid,
    hasMaxCount: true,
    maxCount,
    currentCount: 0,
    characterLoadoutID: 0,
    ...extra,
});

/** Run one row of 100 actions through the ledger and return what the bag then holds */
function after(actionHrid, bag = [], options) {
    const lookup = actionTimeDisplay.buildInventoryLookup(
        bag.map(([itemHrid, count]) => ({ itemHrid, count, itemLocationHrid: '/item_locations/inventory' }))
    );
    const action = row(actionHrid, 100);
    actionTimeDisplay.deductQueueActionMaterials(
        lookup,
        game.actionDetails[actionHrid],
        action,
        { count: 100 },
        options
    );
    return lookup;
}

beforeEach(() => {
    game.drinks = {};
    game.equipment = new Map();
    game.itemDetails = {
        [COTTON]: { hrid: COTTON, name: 'Cotton' },
        [FABRIC]: { hrid: FABRIC, name: 'Cotton Fabric' },
        [ESSENCE]: { hrid: ESSENCE, name: 'Foraging Essence' },
        [LEAF]: { hrid: LEAF, name: 'Tea Leaf' },
        [TEA]: { hrid: TEA, name: 'Foraging Tea' },
        '/items/gathering_tea': drink('/items/gathering_tea', '/buff_types/gathering', 0.15),
        '/items/processing_tea': drink('/items/processing_tea', '/buff_types/processing', 0.15),
        '/items/gourmet_tea': drink('/items/gourmet_tea', '/buff_types/gourmet', 0.12),
    };
    const base = { baseTimeCost: 1e10, coinCost: 0 };
    game.actionDetails = {
        [GATHER]: {
            ...base,
            hrid: GATHER,
            type: '/action_types/foraging',
            levelRequirement: { skillHrid: '/skills/foraging', level: 1 },
            dropTable: [{ itemHrid: COTTON, dropRate: 1, minCount: 1, maxCount: 3 }],
            essenceDropTable: [{ itemHrid: ESSENCE, dropRate: 0.1, minCount: 1, maxCount: 1 }],
        },
        [WEAVE]: {
            ...base,
            hrid: WEAVE,
            type: '/action_types/tailoring',
            levelRequirement: { skillHrid: '/skills/tailoring', level: 1 },
            inputItems: [{ itemHrid: COTTON, count: 2 }],
            outputItems: [{ itemHrid: FABRIC, count: 1 }],
        },
        [BREW]: {
            ...base,
            hrid: BREW,
            type: '/action_types/brewing',
            levelRequirement: { skillHrid: '/skills/brewing', level: 1 },
            inputItems: [{ itemHrid: LEAF, count: 1 }],
            outputItems: [{ itemHrid: TEA, count: 4 }],
        },
    };
});

describe('the queue ledger credits the bonuses a row runs with', () => {
    test('no bonuses: the drop table as it is', () => {
        const bag = after(GATHER).byHrid;
        expect(bag[COTTON]).toBeCloseTo(200, 9);
        expect(bag[FABRIC]).toBeUndefined();
        expect(bag[ESSENCE]).toBeCloseTo(10, 9);
    });

    test('gathering quantity raises what is gathered, not the essence', () => {
        game.drinks['/action_types/foraging'] = [slot('/items/gathering_tea')];
        const bag = after(GATHER).byHrid;
        expect(bag[COTTON]).toBeCloseTo(230, 9);
        expect(bag[ESSENCE]).toBeCloseTo(10, 9);
    });

    test('Processing moves its share of the gathered stack into the processed item', () => {
        game.drinks['/action_types/foraging'] = [slot('/items/gathering_tea'), slot('/items/processing_tea')];
        const bag = after(GATHER).byHrid;
        expect(bag[COTTON]).toBeCloseTo(230 * 0.85, 9);
        expect(bag[FABRIC]).toBeCloseTo((230 * 0.15) / 2, 9);
    });

    test('Essence Find gear raises the essence', () => {
        game.itemDetails['/items/ring'] = {
            hrid: '/items/ring',
            equipmentDetail: { type: '/equipment_types/ring', noncombatStats: { skillingEssenceFind: 0.2 } },
        };
        game.equipment = new Map([['/item_locations/ring', { itemHrid: '/items/ring', enhancementLevel: 0 }]]);
        expect(after(GATHER).byHrid[ESSENCE]).toBeCloseTo(12, 9);
    });

    test('Gourmet copies are credited, marked as an estimate', () => {
        game.drinks['/action_types/brewing'] = [slot('/items/gourmet_tea')];
        const lookup = after(BREW, [[LEAF, 100]]);
        expect(lookup.byHrid[TEA]).toBeCloseTo(448, 9);
        expect(lookup.byEnhancedKey[`${TEA}::0`]).toBeCloseTo(448, 9);
        expect(lookup.estimatedHrids.has(TEA)).toBe(true);
    });

    test('a walk that trusts certain outputs only still leaves the free copies out', () => {
        game.drinks['/action_types/brewing'] = [slot('/items/gourmet_tea')];
        const lookup = after(BREW, [[LEAF, 100]], { creditStochastic: false });
        expect(lookup.byHrid[TEA]).toBe(400);
        expect(lookup.estimatedHrids.has(TEA)).toBe(false);
    });

    test('the next row runs on all of it', () => {
        game.drinks['/action_types/foraging'] = [slot('/items/gathering_tea')];
        const lookup = after(GATHER);
        const timing = actionTimeDisplay.calculateSingleQueueActionTime(
            row(WEAVE, 500, { id: 2 }),
            game.actionDetails[WEAVE],
            lookup,
            { limitCountedByMaterials: true }
        );
        expect(timing.count).toBe(115);
        expect(timing.materialLimitIsEstimated).toBe(true);
    });
});
