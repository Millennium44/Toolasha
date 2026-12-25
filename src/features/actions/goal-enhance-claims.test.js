/**
 * A goal reserves what its enhancing run expects to use. The enhancing panel's own readers, against the real
 * ledger, must not count that claim against the player enhancing the same item.
 */
import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import * as mathjs from 'mathjs';

const CAPE = '/items/cape';
const LOG = '/items/log';
const CHARM = '/items/charm';
const world = vi.hoisted(() => ({ bag: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () =>
            Object.entries(world.bag).map(([itemHrid, count]) => ({
                itemHrid,
                count,
                enhancementLevel: 0,
                itemLocationHrid: '/item_locations/inventory',
            })),
        getInitClientData: () => ({
            actionDetailMap: {},
            itemDetailMap: {
                '/items/cape': {
                    name: 'Cape',
                    itemLevel: 10,
                    enhancementCosts: [{ itemHrid: '/items/log', count: 2 }],
                },
                '/items/log': { name: 'Log', isTradable: true },
                '/items/charm': { name: 'Charm', isTradable: true },
            },
        }),
        getItemDetails: () => null,
        getCurrentActions: () => [],
        getCurrentCharacterId: () => 'c',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({ enhancingLevel: 100, toolBonus: 0, speedBonus: 0, teas: {}, guzzlingBonus: 1 }),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    calculateEnhancementPath: () => null,
    getCheapestProtectionPrice: () => ({ price: null, itemHrid: null }),
    compareProtectionCosts: () => null,
}));

const ledger = await import('../../utils/inventory-reservations.js');
const { calculateEnhancementMaterialRequirements } = await import('../../utils/material-calculator.js');
const { planRequirementLines, summarizeBestProtectionPlan } = await import('./best-protection-plan.js');

beforeAll(() => {
    globalThis.math = mathjs;
});

/** Goal "a" as the planner records it: reserved for enhancing the cape, with no planner running afterwards */
const reserveGoal = (enhances = CAPE) =>
    ledger.reserveMany([
        {
            ownerId: 'goal:a',
            enhances,
            lines: [
                { itemHrid: LOG, count: 100 },
                { itemHrid: CHARM, count: 3 },
            ],
        },
    ]);

beforeEach(async () => {
    ledger._resetReservations();
    world.bag = { [LOG]: 100, [CHARM]: 3 };
    await reserveGoal();
});

const ownRoute = () =>
    planRequirementLines(null, {
        itemHrid: CAPE,
        startLevel: 0,
        targetLevel: 5,
        protectionItemHrid: null,
        protectFrom: 0,
        repeatCount: 60,
    });

const MIRROR_PLAN = {
    route: 'mirror',
    itemHrid: CAPE,
    targetLevel: 5,
    leaves: [{ itemHrid: CAPE, level: 0, quantity: 1, attempts: 60, protections: 0 }],
    bill: [{ itemHrid: LOG, kind: 'material', count: 120, unitPrice: 5 }],
};

describe('the enhancing panel’s bill beside a goal for the same item', () => {
    test('counts what the goal reserved for it, and asks only for the rest', () => {
        expect(ownRoute()[0]).toMatchObject({ itemHrid: LOG, required: 120, available: 100, missing: 20 });
    });

    test('another goal’s or plan’s claim still counts', async () => {
        await ledger.reserve('craftingPlan:/items/bow', [{ itemHrid: LOG, count: 30 }]);
        expect(ownRoute()[0]).toMatchObject({ available: 70, missing: 50 });
    });

    test('a mirror route’s bill and summary read the same', () => {
        const lines = planRequirementLines(MIRROR_PLAN, {});
        expect(lines.find((line) => line.itemHrid === LOG)).toMatchObject({ required: 120, missing: 20 });
        const summary = summarizeBestProtectionPlan({ ...MIRROR_PLAN, mirrorCount: 0, protectFrom: 0 });
        expect(summary.buys.find((line) => line.itemHrid === LOG).count).toBe(20);
    });

    test('so does the bill of a run with a mirror in the protection slot', () => {
        // From +2 with protection from +4: +2 to +4 are ordinary attempts at 2 logs each, the rest are mirrored
        const lines = calculateEnhancementMaterialRequirements(
            CAPE,
            2,
            6,
            '/items/philosophers_mirror',
            4,
            undefined,
            'missingMats'
        );
        expect(lines.find((line) => line.itemHrid === LOG)).toMatchObject({ available: 100, missing: 0 });
    });

    test('a goal enhancing another item, or with no item recorded, still counts', async () => {
        await reserveGoal('/items/boots');
        expect(ownRoute()[0]).toMatchObject({ available: 0, missing: 120 });
        await reserveGoal(null);
        expect(ownRoute()[0]).toMatchObject({ available: 0, missing: 120 });
    });

    test('the level of the copy does not matter', () => {
        const lines = planRequirementLines(null, {
            itemHrid: CAPE,
            startLevel: 3,
            targetLevel: 5,
            protectFrom: 0,
            repeatCount: 60,
        });
        expect(lines[0]).toMatchObject({ available: 100, missing: 20 });
    });
});
