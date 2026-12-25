/**
 * Protection items are a channel of an enhancing row's bill.
 *
 * A queued row is capped by the materials it can actually pay for, and the queue's ledger
 * spends what each row performs. For enhancing, the only channel either side counted was
 * `enhancementCosts` on the item being enhanced. A protection item — `mirror_of_protection`
 * and friends, or the Philosopher's Mirror on the mirror path — is consumed too, so a row
 * with materials for 500 attempts but protections for 3 was displayed, and charged, for 500.
 *
 * It was left out on purpose while only one side could count it: binding the display on
 * protections while the ledger ignored them would recreate the contradiction the capping
 * work exists to close. Both sides now read one helper, `getEnhancingProtectionDraw`, so
 * they cannot disagree.
 *
 * A protection is spent only on a failed attempt, so its per-attempt cost is an expectation
 * (`expectedProtections / expectedAttempts` from the enhancement prediction), and every
 * figure resting on it carries the `~` estimate marker. The Philosopher's Mirror is the one
 * exception: it is spent on every attempt, so it is exact (its full bill has its own suite,
 * action-time-display.enhancing-mirror-cost.test.js).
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
const PROTECTION = '/items/mirror_of_protection';
const PHILOSOPHERS_MIRROR = '/items/philosophers_mirror';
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

/**
 * One enhancing row for the sword.
 * @param {Object} [opts] - maxCount (absent = Repeat ∞), protectionItemHrid, protectFrom
 */
function enhancingRow({ maxCount, protectionItemHrid = null, protectFrom = 5 } = {}) {
    return {
        id: 1,
        ordinal: 1,
        actionHrid: ENHANCE,
        primaryItemHash: hashFor(SWORD, 1),
        hasMaxCount: maxCount !== undefined,
        maxCount: maxCount ?? 0,
        currentCount: 0,
        enhancingMaxLevel: 16,
        enhancingProtectionMinLevel: protectionItemHrid ? protectFrom : 0,
        enhancingProtectionItemHrid: protectionItemHrid,
    };
}

const details = () => game.actionDetails[ENHANCE];

beforeEach(() => {
    game.settings = { actionQueue: true, actionPanel_enhanceMatLimitProtections: true };
    game.actionDetails = { [ENHANCE]: { type: '/action_types/enhancing', hrid: ENHANCE } };
    game.itemDetails = {
        [SWORD]: { hrid: SWORD, enhancementCosts: [{ itemHrid: ESSENCE, count: 1 }] },
        [ESSENCE]: { hrid: ESSENCE },
        [PROTECTION]: { hrid: PROTECTION },
        [PHILOSOPHERS_MIRROR]: { hrid: PHILOSOPHERS_MIRROR },
    };
    // One protection expected per ten attempts, so 3 protections buy 30 attempts.
    game.predictions = {
        expectedAttempts: 1000,
        expectedProtections: 100,
        perActionTime: PER_ACTION,
        successMultiplier: 1,
    };
    game.inventory = [stack(ESSENCE, 500), stack(PROTECTION, 3)];
});

describe('the limit counts the protection draw', () => {
    test('a row with materials for 500 attempts but protections for 30 is capped at 30', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(
            details(),
            lookup,
            0,
            enhancingRow({ protectionItemHrid: PROTECTION })
        );

        expect(limit.maxActions).toBe(30);
        expect(limit.limitType).toBe(`material:${PROTECTION}`);
        // The draw is an expectation, so the figure must never present as exact
        expect(limit.isEstimated).toBe(true);
    });

    test('the capped row displays the estimate marker and the ledger spends what it displays', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ maxCount: 500, protectionItemHrid: PROTECTION });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });

        expect(result.count).toBe(30);
        expect(result.materialLimitIsEstimated).toBe(true);

        // The same row, charged against the same lookup: display and ledger in one assertion
        const performed = actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, result);
        expect(performed).toBe(result.count);
        expect(lookup.byHrid[ESSENCE]).toBe(470);
        expect(lookup.byHrid[PROTECTION]).toBeCloseTo(0, 10);
    });

    test('no count reaching a display or the ledger is Infinity, NaN or negative', () => {
        game.inventory = [stack(ESSENCE, 500)];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ maxCount: 500, protectionItemHrid: PROTECTION });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });

        expect(Number.isFinite(result.count)).toBe(true);
        expect(result.count).toBe(0);
        expect(actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, result)).toBe(0);
    });
});

describe('the draw is read from the unrounded forecast', () => {
    const limitFor = (predictions) => {
        game.predictions = { ...game.predictions, ...predictions };
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        return actionTimeDisplay.calculateMaterialLimit(
            details(),
            lookup,
            0,
            enhancingRow({ protectionItemHrid: PROTECTION })
        );
    };

    test('1.4 expected protections do not count as 1', () => {
        // 3 held at 1.4 in 100 attempts buy 214, not the 300 the rounded forecast gave
        const limit = limitFor({
            expectedAttempts: 100,
            expectedProtections: 1,
            expectedAttemptsExact: 100,
            expectedProtectionsExact: 1.4,
        });
        expect(limit).toEqual({ maxActions: 214, limitType: `material:${PROTECTION}`, isEstimated: true });
    });

    test('a forecast of under half a protection still limits the row', () => {
        // Rounded to 0 it read as unknown and capped nothing: 500 from the essence
        const limit = limitFor({
            expectedAttempts: 40,
            expectedProtections: 0,
            expectedAttemptsExact: 40,
            expectedProtectionsExact: 0.4,
        });
        expect(limit).toEqual({ maxActions: 300, limitType: `material:${PROTECTION}`, isEstimated: true });
    });
});

describe('a run with no protection configured is unchanged', () => {
    test('Protect From 1 with a protection item loaded never protects: the material limit, exact', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(
            details(),
            lookup,
            0,
            enhancingRow({ protectionItemHrid: PROTECTION, protectFrom: 1 })
        );

        expect(limit).toEqual({ maxActions: 500, limitType: `material:${ESSENCE}`, isEstimated: false });
    });

    test('the limit is the material limit, exact and unmarked', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, enhancingRow({}));

        expect(limit).toEqual({ maxActions: 500, limitType: `material:${ESSENCE}`, isEstimated: false });
    });

    test('the ledger spends only enhancement costs', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ maxCount: 40 });
        const performed = actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, { count: 40 });

        expect(performed).toBe(40);
        expect(lookup.byHrid[ESSENCE]).toBe(460);
        expect(lookup.byHrid[PROTECTION]).toBe(3);
    });

    test('turning the setting off restores the unprotected figures exactly', () => {
        game.settings.actionPanel_enhanceMatLimitProtections = false;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(
            details(),
            lookup,
            0,
            enhancingRow({ protectionItemHrid: PROTECTION })
        );

        expect(limit).toEqual({ maxActions: 500, limitType: `material:${ESSENCE}`, isEstimated: false });
    });
});

/** The +1 on the bench and a copy at every level a mirror step from it could use */
const COPIES = Array.from({ length: 15 }, (_, level) => stack(SWORD, level === 1 ? 2 : 1, level));

describe('the mirror path behaves like the plain path', () => {
    test('a Philosopher’s Mirror row is capped by the mirrors held, exactly', () => {
        game.inventory = [stack(ESSENCE, 500), stack(PHILOSOPHERS_MIRROR, 7), ...COPIES];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: PHILOSOPHERS_MIRROR, protectFrom: 0 });

        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, action);
        expect(limit.maxActions).toBe(7);
        expect(limit.limitType).toBe(`material:${PHILOSOPHERS_MIRROR}`);
        // One mirror per attempt is a flat cost, not an expectation
        expect(limit.isEstimated).toBe(false);
    });

    test('an infinite mirror row displays the mirrors it has and spends them', () => {
        game.inventory = [stack(ESSENCE, 500), stack(PHILOSOPHERS_MIRROR, 7), ...COPIES];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: PHILOSOPHERS_MIRROR, protectFrom: 0 });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });
        // 16 - 1 = 15 guaranteed successes wanted, but only 7 mirrors to pay for them
        expect(result.count).toBe(7);

        const performed = actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, result);
        expect(performed).toBe(7);
        expect(lookup.byHrid[PHILOSOPHERS_MIRROR]).toBe(0);
        // A mirror step costs a mirror and a copy one level lower, not the enhancement costs
        expect(lookup.byHrid[ESSENCE]).toBe(500);
        expect(lookup.byHrid[SWORD]).toBe(COPIES.length + 1 - 7);
    });
});

// A Repeat ∞ enhancing row is bounded in reality — by its per-attempt bill, or by the target
// level it is enhancing towards — but only the counted shape ever named the channel that bound
// it, so the queue drew a bare `[time]` bracket with no `mat:` and no `~` for a row the bag was
// plainly stopping.
describe('an uncounted row names the channel that bound it', () => {
    test('a Repeat ∞ row the bag stops carries the channel and the estimate marker', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: PROTECTION });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });

        // 3 protections at one per ten attempts is 30, well short of the 1000 expected attempts
        expect(result.count).toBe(30);
        expect(result.materialLimit).toBe(30);
        expect(result.limitType).toBe(`material:${PROTECTION}`);
        expect(result.materialLimitIsEstimated).toBe(true);
    });

    test('a Repeat ∞ row that reaches its target level first names nothing', () => {
        // Materials for 500 attempts, no protection channel, and only 80 attempts expected:
        // the enhancement is what ends this row, not the bag, and labelling it `mat:` would
        // say the player ran out of something they did not
        game.predictions = { ...game.predictions, expectedAttempts: 80, expectedProtections: 0 };
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);

        const result = actionTimeDisplay.calculateSingleQueueActionTime(enhancingRow({}), details(), lookup, {
            limitCountedByMaterials: true,
        });

        expect(result.count).toBe(80);
        expect(result.materialLimit).toBeNull();
        expect(result.limitType).toBeNull();
    });

    test('an uncounted mirror row names the mirrors, exactly', () => {
        game.inventory = [stack(ESSENCE, 500), stack(PHILOSOPHERS_MIRROR, 7), ...COPIES];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: PHILOSOPHERS_MIRROR, protectFrom: 0 });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });

        expect(result.materialLimit).toBe(7);
        expect(result.limitType).toBe(`material:${PHILOSOPHERS_MIRROR}`);
        // One mirror per attempt is a flat cost, so the figure is exact
        expect(result.materialLimitIsEstimated).toBe(false);
    });

    test('a counted row is untouched: it is still capped, and by its own cap', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ maxCount: 500, protectionItemHrid: PROTECTION });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup, {
            limitCountedByMaterials: true,
        });

        expect(result.count).toBe(30);
        expect(result.limitType).toBe(`material:${PROTECTION}`);
        expect(result.materialLimitIsEstimated).toBe(true);
    });

    test('a counted row inside its materials still names nothing', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);

        const result = actionTimeDisplay.calculateSingleQueueActionTime(
            enhancingRow({ maxCount: 10 }),
            details(),
            lookup,
            { limitCountedByMaterials: true }
        );

        expect(result.count).toBe(10);
        expect(result.limitType).toBeNull();
    });
});

describe('a protection that cannot be quantified', () => {
    // Decision: a configured protection the calculation cannot quantify neither caps the row
    // at zero nor passes as unlimited protection — the row keeps its material limit and is
    // marked as an estimate, so it never presents as an exact promise.
    test('an unknown protection item leaves the material limit standing, marked', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: '/items/not_a_real_item' });
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, action);

        expect(limit.maxActions).toBe(500);
        expect(limit.limitType).toBe(`material:${ESSENCE}`);
        expect(limit.isEstimated).toBe(true);
    });

    test('a prediction that cannot be computed does the same', () => {
        game.predictions = null;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ protectionItemHrid: PROTECTION });
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, action);

        expect(limit.maxActions).toBe(500);
        expect(limit.isEstimated).toBe(true);
    });
});

describe('the single-action basis is untouched', () => {
    test('an unqueued enhancing action is shown for what it asked, against the whole bag', () => {
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = enhancingRow({ maxCount: 500, protectionItemHrid: PROTECTION });

        const result = actionTimeDisplay.calculateSingleQueueActionTime(action, details(), lookup);

        expect(result.count).toBe(500);
        expect(result.materialLimit).toBe(null);
        // and nothing was spent
        expect(lookup.byHrid[PROTECTION]).toBe(3);
        expect(lookup.byHrid[ESSENCE]).toBe(500);
    });
});

describe('a different protection item counts only the stack the run draws from', () => {
    test('a +3 stack of 5 bounds the limit even with 1000 copies at +0', () => {
        game.inventory = [stack(ESSENCE, 5000), stack(PROTECTION, 1000, 0), stack(PROTECTION, 5, 3)];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const row = { ...enhancingRow({ protectionItemHrid: PROTECTION }), secondaryItemHash: hashFor(PROTECTION, 3) };
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, row);

        // 5 protections at one per ten attempts
        expect(limit.maxActions).toBe(50);
        expect(limit.limitType).toBe(`material:${PROTECTION}`);
    });
});

describe('an item that protects itself keeps its spares back', () => {
    // 3 protections buy 30 attempts, so protections held == limit / 10
    const selfRow = (stackLevel = 0) => ({
        ...enhancingRow({ protectionItemHrid: SWORD }),
        secondaryItemHash: hashFor(SWORD, stackLevel),
    });
    const bag = [stack(ESSENCE, 5000), stack(SWORD, 5, 0), stack(SWORD, 1, 3), stack(SWORD, 1, 5)];

    test('counts the +0 stack less the reserve, not copies at every level', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 2;
        game.inventory = bag;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, selfRow());

        // The bench is the +1 copy (not in the +0 stack): 5 at +0, 2 kept, 3 spent
        expect(limit.maxActions).toBe(30);
        expect(limit.limitType).toBe(`material:${SWORD}`);
    });

    test('the copy being enhanced at the protection stock level cannot protect itself', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 2;
        game.inventory = bag;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const row = { ...selfRow(), primaryItemHash: hashFor(SWORD, 0) };
        // 5 at +0, one is the bench, 2 kept: 2 spare
        expect(actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, row).maxActions).toBe(20);
    });

    test('a selected enhanced stack is the one counted', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 0;
        game.inventory = bag;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        expect(actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, selfRow(3)).maxActions).toBe(10);
    });

    test('with the stock setting off the reserve is not applied', () => {
        game.settings.enhanceSim_protectStockReserve = 2;
        game.inventory = bag;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        expect(actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, selfRow()).maxActions).toBe(50);
    });

    test('the ledger spends from the stack the limit counted', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 2;
        game.inventory = bag;
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const action = { ...selfRow(), maxCount: 30 };
        const performed = actionTimeDisplay.deductQueueActionMaterials(lookup, details(), action, { count: 30 });
        expect(performed).toBe(30);
        expect(lookup.byEnhancedKey[`${SWORD}::0`]).toBeCloseTo(2, 10);
        expect(lookup.byEnhancedKey[`${SWORD}::3`]).toBe(1);
    });

    test('a Mirror of Protection is unaffected by the reserve', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 2;
        game.inventory = [stack(ESSENCE, 5000), stack(PROTECTION, 5)];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);
        const limit = actionTimeDisplay.calculateMaterialLimit(
            details(),
            lookup,
            0,
            enhancingRow({ protectionItemHrid: PROTECTION })
        );
        expect(limit.maxActions).toBe(50);
    });
});

describe('a protection item drawn from an enhanced stack leaves that stack in the ledger', () => {
    test('an earlier row spending item B at +3 empties B::3 for a later row that protects with it', () => {
        game.settings.enhanceSim_protectFromStock = true;
        game.settings.enhanceSim_protectStockReserve = 0;
        game.inventory = [stack(ESSENCE, 5000), stack(PROTECTION, 3, 3)];
        const lookup = actionTimeDisplay.buildInventoryLookup(game.inventory);

        // Row 1 enhances the sword, protected by the +3 mirror stack (30 attempts, 3 mirrors)
        const first = {
            ...enhancingRow({ protectionItemHrid: PROTECTION, maxCount: 30 }),
            secondaryItemHash: hashFor(PROTECTION, 3),
        };
        expect(actionTimeDisplay.deductQueueActionMaterials(lookup, details(), first, { count: 30 })).toBe(30);
        expect(lookup.byHrid[PROTECTION]).toBeCloseTo(0, 10);
        expect(lookup.byEnhancedKey[`${PROTECTION}::3`]).toBeCloseTo(0, 10);

        // Row 2 enhances item B itself, protecting with B::3, which row 1 has already used up
        const second = {
            ...enhancingRow({ protectionItemHrid: PROTECTION }),
            primaryItemHash: hashFor(PROTECTION, 1),
            secondaryItemHash: hashFor(PROTECTION, 3),
        };
        const limit = actionTimeDisplay.calculateMaterialLimit(details(), lookup, 0, second);
        expect(limit.maxActions).toBe(0);
    });
});
