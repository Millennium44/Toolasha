/** @vitest-environment happy-dom */

/**
 * A goal on an item already held at a high level, when the from-scratch plan is a Philosopher's Mirror plan:
 * the held copy is the primary item of the mirror chain, so the plan costs what is left, not a new +0.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const bench = vi.hoisted(() => ({
    params: {
        enhancingLevel: 130,
        houseLevel: 0,
        toolBonus: 5,
        speedBonus: 40,
        experienceBonus: 0,
        guzzlingBonus: 1,
        blessedTeaBonus: 0.01,
        conservation: 0,
        epiphany: 0,
        teas: { blessed: false },
        paramsSource: 'auto',
    },
}));
vi.mock('../../utils/enhancement-config.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getEnhancingParams: () => bench.params,
    getAutoDetectedParams: () => bench.params,
    getProRatesParams: () => bench.params,
}));

import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import { calculateEnhancementPath } from '../enhancement/tooltip-enhancement.js';
import { buildPlannerContext } from './goal-planner-context.js';
import { planGoal } from './goal-planner.js';

const RING = '/items/big_ring';
const REFINED = '/items/big_ring_refined';
const MIRROR = '/items/philosophers_mirror';
const PROTECTION = '/items/mirror_of_protection';
const ORB = '/items/orb';

const PRICES = { [RING]: 400_000_000, [REFINED]: 900_000_000, [MIRROR]: 500_000_000, [PROTECTION]: 20_000_000 };
PRICES[ORB] = 2_000_000;

function gear(hrid, name) {
    return {
        hrid,
        name,
        itemLevel: 90,
        isTradable: true,
        categoryHrid: '/item_categories/equipment',
        equipmentDetail: { type: '/equipment_types/ring', combatStats: {}, noncombatStats: {} },
        enhancementCosts: [
            { itemHrid: ORB, count: 2 },
            { itemHrid: '/items/coin', count: 50_000 },
        ],
        protectionItemHrids: [],
    };
}

/** What the optimiser says a level costs from +0, base item in */
const fromScratch = (hrid, level) => calculateEnhancementPath(hrid, level, bench.params).optimalStrategy;
/** The coins of a plan's enhance step */
async function enhanceStep(itemHrid, owned, target) {
    const context = await buildPlannerContext({ measureRates: false });
    context.ownedEnhancementLevel = () => owned;
    const plan = planGoal({ id: 'g', type: 'equipment', itemHrid, enhancementLevel: target }, context);
    return plan.steps.find((step) => step.id === 'enhance');
}

beforeEach(() => {
    dataManager.initClientData = {
        itemDetailMap: {
            [RING]: gear(RING, 'Big Ring'),
            [REFINED]: gear(REFINED, 'Big Ring (R)'),
            [MIRROR]: { hrid: MIRROR, name: "Philosopher's Mirror", isTradable: true },
            [PROTECTION]: { hrid: PROTECTION, name: 'Mirror of Protection', isTradable: true },
            [ORB]: { hrid: ORB, name: 'Orb', isTradable: true },
            '/items/coin': { hrid: '/items/coin', name: 'Coin' },
        },
        actionDetailMap: {},
        houseRoomDetailMap: {},
        levelExperienceTable: [0, 0, 100],
    };
    dataManager.characterItems = [];
    dataManager.characterEquipment = new Map();
    marketAPI.marketData = Object.fromEntries(
        Object.entries(PRICES).map(([hrid, price]) => [hrid, { 0: { a: price, b: price, p: price, v: 100 } }])
    );
    marketAPI.lastFetchTimestamp = Date.now();
    marketAPI.priceVersion++;
    bench.params.teas = { blessed: false };
});

describe('a mirror goal on a copy already partly enhanced', () => {
    test('one level short of the target costs one mirror and one copy two levels down', async () => {
        expect(fromScratch(RING, 15).usedMirror).toBe(true);
        const step = await enhanceStep(RING, 14, 15);
        const copy = fromScratch(RING, 13);

        expect(-step.goldDelta).toBeCloseTo(PRICES[MIRROR] + copy.totalCost, -3);
        expect(step.details.attempts).toBeCloseTo(copy.expectedAttempts + 1, 6);
        const bought = Object.fromEntries(step.details.shoppingList.map((line) => [line.itemHrid, line.count]));
        const copyBill = (hrid) => copy.materialBill.find((line) => line.itemHrid === hrid)?.count ?? 0;
        expect(bought[MIRROR]).toBe(Math.ceil(1 + copyBill(MIRROR)));
        // Every +0 copy the consumed +13 is built from is bought; the held ring is not
        expect(bought[RING]).toBe(Math.ceil(copyBill(RING)));
    });

    test('a refined piece is mirrored with plain copies, the held one at no cost', async () => {
        const step = await enhanceStep(REFINED, 14, 15);
        expect(-step.goldDelta).toBeCloseTo(PRICES[MIRROR] + fromScratch(RING, 13).totalCost, -3);
        expect(step.details.shoppingList.some((line) => line.itemHrid === REFINED)).toBe(false);
    });

    test('the higher the held copy, the less is left to pay, and never more than starting over', async () => {
        for (const blessed of [false, true]) {
            bench.params.teas = { blessed };
            const scratch = fromScratch(RING, 15).totalCost - PRICES[RING];
            let last = scratch * 1.0001;
            for (const owned of [1, 5, 9, 12, 13, 14]) {
                const cost = -(await enhanceStep(RING, owned, 15)).goldDelta;
                expect(cost).toBeGreaterThan(0);
                expect(cost).toBeLessThanOrEqual(last);
                last = cost;
            }
            expect(last).toBeLessThan(scratch * 0.6);
        }
    });

    test('a mirror goal with an unpriced material is left unknown', async () => {
        delete marketAPI.marketData[ORB];
        marketAPI.priceVersion++;
        expect((await enhanceStep(RING, 14, 15)).costKnown).toBe(false);
    });
});
