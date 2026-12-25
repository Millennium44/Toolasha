/**
 * What one enhancing attempt costs comes out of the +0 stack. A charm is enhanced with trainee charms, which can be
 * enhanced themselves, and the queue counted every copy held whatever its level.
 *
 * @vitest-environment happy-dom
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: () => () => {},
    },
}));

const game = vi.hoisted(() => ({
    currentActions: [],
    actionDetails: {},
    itemDetails: {},
    inventory: [],
    predictions: null,
    settings: {},
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetails }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [],
        getEquipment: () => [],
        on: () => () => {},
    },
}));

const ACTION_TIME = 10;
vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: ACTION_TIME, totalEfficiency: 0 }),
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key] ?? false,
        getSettingValue: (key, fallback) => game.settings[key] ?? fallback,
        COLOR_TOOLTIP_INFO: '#abc',
        COLOR_TEXT_SECONDARY: '#def',
    },
}));

vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));

vi.mock('./gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => game.predictions }));

const { default: actionTimeDisplay } = await import('./action-time-display.js');

const CHARM = '/items/grandmaster_magic_charm';
const TRAINEE = '/items/trainee_magic_charm';
const COIN = '/items/coin';
const ENHANCE = '/actions/enhancing/enhance';

const PER_ACTION = 10;

/** Inventory rows in the one location the lookup counts */
const stack = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});

const hashFor = (itemHrid, level = 0) => `char1::/item_locations/inventory::${itemHrid}::${level}`;

const row = (itemHrid, level = 0) => ({
    id: 1,
    ordinal: 1,
    actionHrid: ENHANCE,
    primaryItemHash: hashFor(itemHrid, level),
    hasMaxCount: true,
    maxCount: 200,
    currentCount: 0,
    enhancingMaxLevel: 5,
});

const run = (action, inventory) => {
    const lookup = actionTimeDisplay.buildInventoryLookup(inventory);
    const timing = actionTimeDisplay.calculateSingleQueueActionTime(action, game.actionDetails[ENHANCE], lookup, {
        limitCountedByMaterials: true,
    });
    actionTimeDisplay.deductQueueActionMaterials(lookup, game.actionDetails[ENHANCE], action, timing);
    return { timing, lookup };
};

beforeEach(() => {
    game.settings = { actionQueue: true };
    game.actionDetails = { [ENHANCE]: { type: '/action_types/enhancing', hrid: ENHANCE } };
    game.itemDetails = {
        [CHARM]: {
            hrid: CHARM,
            enhancementCosts: [
                { itemHrid: COIN, count: 100 },
                { itemHrid: TRAINEE, count: 2 },
            ],
        },
        [TRAINEE]: { hrid: TRAINEE, enhancementCosts: [{ itemHrid: TRAINEE, count: 1 }] },
        [COIN]: { hrid: COIN },
    };
    game.predictions = { expectedAttempts: 40, expectedAttemptsExact: 40, perActionTime: PER_ACTION };
});

describe('an enhancing row is paid for by the +0 stack', () => {
    test('enhanced copies of a cost item buy no attempts', () => {
        const { timing, lookup } = run(row(CHARM), [
            stack(COIN, 1e6),
            stack(TRAINEE, 6),
            stack(TRAINEE, 30, 1),
            stack(TRAINEE, 1, 7),
        ]);
        expect(timing.count).toBe(3);
        expect(timing.totalTime).toBe(3 * PER_ACTION);
        expect(timing.limitType).toBe(`material:${TRAINEE}`);
        expect(lookup.byEnhancedKey[`${TRAINEE}::0`]).toBe(0);
        expect(lookup.byEnhancedKey[`${TRAINEE}::1`]).toBe(30);
    });

    test('only enhanced copies held: none', () => {
        const { timing } = run(row(CHARM), [stack(COIN, 1e6), stack(TRAINEE, 30, 1)]);
        expect(timing.count).toBe(0);
    });

    test('a charm that costs itself does not count the copy on the bench', () => {
        expect(run(row(TRAINEE), [stack(TRAINEE, 10)]).timing.count).toBe(9);
        expect(run(row(TRAINEE, 2), [stack(TRAINEE, 10), stack(TRAINEE, 1, 2)]).timing.count).toBe(10);
    });

    test('a charm that costs itself and protects itself draws both from one stack', () => {
        game.settings.actionPanel_enhanceMatLimitProtections = true;
        // One protection per four attempts: 1.25 charms an attempt
        Object.assign(game.predictions, { expectedProtections: 10, expectedProtectionsExact: 10 });
        const action = { ...row(TRAINEE, 2), secondaryItemHash: hashFor(TRAINEE), enhancingProtectionMinLevel: 2 };
        const { timing, lookup } = run(action, [stack(TRAINEE, 25), stack(TRAINEE, 1, 2)]);
        expect(timing.count).toBe(20);
        expect(lookup.byEnhancedKey[`${TRAINEE}::0`]).toBeCloseTo(0, 9);
    });
});
