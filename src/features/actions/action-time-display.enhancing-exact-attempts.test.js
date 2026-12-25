/**
 * A queued enhancing row is timed and charged for the expected number of attempts as worked out, not for that
 * number rounded to a whole one for display. A short climb expects one or two attempts, where rounding moved the
 * queue's times and its material ledger by up to 13%.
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

const SWORD = '/items/cheese_sword';
const ESSENCE = '/items/enhancing_essence';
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
    primaryItemHash: hashFor(SWORD),
    hasMaxCount: false,
    maxCount: 0,
    currentCount: 0,
    enhancingMaxLevel: 1,
    ...extra,
});

const details = () => game.actionDetails[ENHANCE];
const time = (action, lookup) =>
    actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, { limitCountedByMaterials: true });

beforeEach(() => {
    game.settings = { actionQueue: true };
    game.actionDetails = { [ENHANCE]: { type: '/action_types/enhancing', hrid: ENHANCE } };
    game.itemDetails = {
        [SWORD]: { hrid: SWORD, enhancementCosts: [{ itemHrid: ESSENCE, count: 5 }] },
        [ESSENCE]: { hrid: ESSENCE },
    };
    // +0 to +1 at a 70% success rate: 1.43 attempts, shown as 1
    game.predictions = { expectedAttempts: 1, expectedAttemptsExact: 1 / 0.7, perActionTime: PER_ACTION };
});

describe('an enhancing row rests on the unrounded expected attempts', () => {
    test.each([
        ['endless', {}],
        ['counted', { hasMaxCount: true, maxCount: 50 }],
    ])('%s row: time and count', (_name, extra) => {
        const timing = time(row(extra), actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 500)]));
        expect(timing.count).toBeCloseTo(1 / 0.7, 9);
        expect(timing.totalTime).toBeCloseTo(PER_ACTION / 0.7, 9);
        expect(timing.limitType).toBeNull();
    });

    test('three rows in a queue spend the materials of the attempts they are timed for', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 100)]);
        for (let i = 0; i < 3; i++) {
            const action = row({ id: i + 1 });
            actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, time(action, lookup));
        }
        expect(lookup.byHrid[ESSENCE]).toBeCloseTo(100 - (3 * 5) / 0.7, 9);
    });

    test('materials for fewer whole attempts still bind', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 9)]);
        const timing = time(row({ hasMaxCount: true, maxCount: 50 }), lookup);
        expect(timing.count).toBe(1);
        expect(timing.limitType).toBe(`material:${ESSENCE}`);
    });

    test('a prediction without the unrounded figure keeps the whole one', () => {
        game.predictions = { expectedAttempts: 8, perActionTime: PER_ACTION };
        const timing = time(row(), actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 500)]));
        expect(timing.count).toBe(8);
    });

    describe('a row that may stop before its target is timed for the average run within that limit', () => {
        // The average within n attempts at a 10% success rate, where a full run averages 10
        const within = (most) => 10 * (1 - 0.9 ** most);
        beforeEach(() => {
            game.predictions = {
                expectedAttempts: 10,
                expectedAttemptsExact: 10,
                expectedAttemptsWithin: (most) => (Number.isFinite(most) ? within(most) : null),
                perActionTime: PER_ACTION,
            };
        });
        const lots = () => actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 5000)]);

        test.each([1, 4, 10, 30])('%i queued attempts', (maxCount) => {
            const timing = time(row({ hasMaxCount: true, maxCount }), lots());
            expect(timing.count).toBeCloseTo(within(maxCount), 9);
            expect(timing.totalTime).toBeCloseTo(PER_ACTION * within(maxCount), 9);
            expect(timing.limitType).toBeNull();
            if (maxCount > 1) expect(timing.longestSeconds).toBeCloseTo(PER_ACTION * maxCount, 9);
        });

        test.each([
            ['endless', {}],
            ['counted', { hasMaxCount: true, maxCount: 50 }],
        ])('%s row with materials for 6: timed for the average, labeled with the 6', (_name, extra) => {
            const lookup = actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 34)]);
            const timing = time(row(extra), lookup);
            expect(timing.count).toBeCloseTo(within(6), 9);
            expect(timing.limitType).toBe(`material:${ESSENCE}`);
            expect(timing.materialLimit).toBe(6);
        });

        test('materials for more than the average run still cut the long ones short, with no label', () => {
            const lookup = actionTimeDisplay.buildInventoryLookup([stack(ESSENCE, 60)]);
            const timing = time(row({ hasMaxCount: true, maxCount: 50 }), lookup);
            expect(timing.count).toBeCloseTo(within(12), 9);
            expect(timing.limitType).toBeNull();
        });

        test('nothing affordable is zero, and no limit at all is the plain average', () => {
            expect(
                time(row({ hasMaxCount: true, maxCount: 5 }), actionTimeDisplay.buildInventoryLookup([])).count
            ).toBe(0);
            game.itemDetails[SWORD].enhancementCosts = [];
            expect(time(row(), actionTimeDisplay.buildInventoryLookup([])).count).toBe(10);
        });
    });
});
