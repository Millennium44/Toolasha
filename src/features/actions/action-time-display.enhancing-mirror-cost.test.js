/**
 * A Philosopher's Mirror step costs a mirror and a copy of the item one level lower, and none of the item's
 * enhancement costs. The queue used to charge the costs as well and never looked for the copies.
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

const BOOTS = '/items/chimerical_boots';
const REFINED = '/items/chimerical_boots_refined';
const ESSENCE = '/items/enhancing_essence';
const COIN = '/items/coin';
const MIRROR = '/items/philosophers_mirror';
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

const row = (extra = {}) => ({
    id: 1,
    ordinal: 1,
    actionHrid: ENHANCE,
    primaryItemHash: hashFor(BOOTS, 3),
    secondaryItemHash: hashFor(MIRROR),
    hasMaxCount: false,
    maxCount: 0,
    currentCount: 0,
    enhancingMaxLevel: 6,
    enhancingProtectionMinLevel: 2,
    ...extra,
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
    const enhancementCosts = [
        { itemHrid: COIN, count: 100 },
        { itemHrid: ESSENCE, count: 2 },
    ];
    game.itemDetails = {
        [BOOTS]: { hrid: BOOTS, enhancementCosts },
        [REFINED]: { hrid: REFINED, enhancementCosts, baseItemHrids: [BOOTS] },
        [ESSENCE]: { hrid: ESSENCE },
        [COIN]: { hrid: COIN },
        [MIRROR]: { hrid: MIRROR },
    };
    game.predictions = { expectedAttempts: 40, expectedAttemptsExact: 40, perActionTime: PER_ACTION };
});

describe('a mirror row costs mirrors and copies, not materials', () => {
    // +3 to +6: copies at +2, +3 and +4, and the +3 stack also holds the one being enhanced
    const copies = [stack(BOOTS, 1, 2), stack(BOOTS, 2, 3), stack(BOOTS, 1, 4)];

    test.each([
        ['endless', {}],
        ['counted', { hasMaxCount: true, maxCount: 50 }],
    ])('%s: runs to the target with no materials held, and spends the copies', (_name, extra) => {
        const { timing, lookup } = run(row(extra), [stack(MIRROR, 5), ...copies]);
        expect(timing.count).toBe(3);
        expect(timing.totalTime).toBe(3 * PER_ACTION);
        // The target ends it, not a material
        expect(timing.limitType).toBeNull();
        expect(lookup.byHrid[MIRROR]).toBe(2);
        expect(lookup.byEnhancedKey[`${BOOTS}::2`]).toBe(0);
        expect(lookup.byEnhancedKey[`${BOOTS}::3`]).toBe(1);
        expect(lookup.byEnhancedKey[`${BOOTS}::4`]).toBe(0);
    });

    test('materials held are left alone', () => {
        const { lookup } = run(row(), [stack(MIRROR, 5), stack(ESSENCE, 100), stack(COIN, 1e6), ...copies]);
        expect(lookup.byHrid[ESSENCE]).toBe(100);
        expect(lookup.byHrid[COIN]).toBe(1e6);
    });

    test('a missing copy ends the row there and is named', () => {
        // Only the bench copy at +3, so the second step has none
        const { timing } = run(row(), [stack(MIRROR, 5), stack(BOOTS, 4, 2), stack(BOOTS, 1, 3), stack(BOOTS, 1, 4)]);
        expect(timing.count).toBe(1);
        expect(timing.limitType).toBe(`material:${BOOTS}`);
    });

    test('no copy one level lower: nothing runs', () => {
        const { timing } = run(row(), [stack(MIRROR, 5), stack(BOOTS, 1, 3), stack(ESSENCE, 1e4), stack(COIN, 1e6)]);
        expect(timing.count).toBe(0);
    });

    test('too few mirrors is named as the mirrors', () => {
        const { timing } = run(row(), [stack(MIRROR, 2), ...copies]);
        expect(timing.count).toBe(2);
        expect(timing.limitType).toBe(`material:${MIRROR}`);
    });

    test('a refined item uses unrefined copies', () => {
        const action = row({ primaryItemHash: hashFor(REFINED, 3) });
        const bag = [stack(MIRROR, 5), stack(REFINED, 1, 3)];
        const { timing } = run(action, [...bag, stack(BOOTS, 1, 2), stack(BOOTS, 1, 3), stack(BOOTS, 1, 4)]);
        expect(timing.count).toBe(3);
        expect(run(action, [...bag, stack(REFINED, 5, 2)]).timing.count).toBe(0);
    });

    test('below Protect From the steps are ordinary attempts that keep the mirror', () => {
        // +3 and +4 are paid in materials (holding a +2 and a second +3), +5 by mirror (spending a +4)
        const action = row({ enhancingProtectionMinLevel: 5 });
        const bag = [stack(MIRROR, 1), stack(BOOTS, 1, 2), stack(BOOTS, 2, 3), stack(BOOTS, 1, 4), stack(COIN, 1e6)];
        const { timing, lookup } = run(action, [...bag, stack(ESSENCE, 10)]);
        expect(timing.count).toBe(3);
        expect(lookup.byHrid[ESSENCE]).toBe(6);
        expect(lookup.byHrid[MIRROR]).toBe(0);
        // Held on the ordinary steps, not spent
        expect(lookup.byEnhancedKey[`${BOOTS}::2`]).toBe(1);
        expect(lookup.byEnhancedKey[`${BOOTS}::3`]).toBe(2);
        expect(lookup.byEnhancedKey[`${BOOTS}::4`]).toBe(0);
        expect(run(action, [...bag, stack(ESSENCE, 3)]).timing).toMatchObject({
            count: 1,
            limitType: `material:${ESSENCE}`,
        });
    });

    test('below Protect From an ordinary step without a held copy does not run', () => {
        const action = row({ enhancingProtectionMinLevel: 5 });
        const { timing } = run(action, [stack(MIRROR, 5), stack(BOOTS, 1, 3), stack(ESSENCE, 100), stack(COIN, 1e6)]);
        expect(timing.count).toBe(0);
        expect(timing.limitType).toBe(`material:${BOOTS}`);
    });

    test.each([
        ['endless', {}],
        ['counted', { hasMaxCount: true, maxCount: 50 }],
    ])('%s: a +0 item never runs, and no material is named as short', (_name, extra) => {
        const action = row({ primaryItemHash: hashFor(BOOTS, 0), ...extra });
        const bag = [stack(MIRROR, 5), stack(BOOTS, 5), stack(ESSENCE, 1e4), stack(COIN, 1e6)];
        const { timing, lookup } = run(action, bag);
        expect(timing.count).toBe(0);
        expect(timing.totalTime).toBe(0);
        // Named, so the queue total and the activity page read the zero as an answer
        expect(timing.limitType).toBe('mirror');
        // Read by the queue tooltip and menu as the row's material limit
        expect(timing.materialLimit).toBe(0);
        expect(lookup.byHrid[ESSENCE]).toBe(1e4);
    });
});

describe("the action bar's line for an unlimited mirror row", () => {
    const line = (inventory) => {
        game.inventory = inventory;
        actionTimeDisplay.displayElement = document.createElement('div');
        actionTimeDisplay.buildEnhancingDisplay(row(), game.actionDetails[ENHANCE], document.createElement('div'));
        return actionTimeDisplay.displayElement.textContent;
    };
    const copies = [stack(BOOTS, 1, 2), stack(BOOTS, 2, 3), stack(BOOTS, 1, 4)];

    test('a row its target stops does not read as running out of materials', () => {
        const text = line([stack(MIRROR, 5), ...copies]);
        expect(text).toContain('(3 actions)');
        expect(text).not.toContain('Mats');
    });

    test('a row the mirrors stop still says so', () => {
        const text = line([stack(MIRROR, 2), ...copies]);
        expect(text).toContain('Mats:');
        expect(text).toContain('(2 actions)');
    });
});
