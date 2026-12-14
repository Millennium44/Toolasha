/**
 * `computeLiveProjection` walks the queue sequentially — in materials as well as in time.
 *
 * The walk built the inventory lookup once and handed the same unchanged object to every
 * queued action, so each action was costed against the full starting bag. A queue of three
 * Coinify actions over one stack of cheese projected three full runs, and the alt-readiness
 * line told the player the character was busy for hours after the materials had run out.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    currentActions: [],
    actionDetails: {},
    itemDetails: {},
    inventory: [],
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
    default: { getSetting: () => false, getSettingValue: (_k, fallback) => fallback },
}));

vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/tooltip-observer.js', () => ({
    default: { subscribe: () => {}, unsubscribe: () => {}, register: () => () => {} },
}));
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => true, getPrice: () => null, on: () => () => {} },
}));
vi.mock('../actions/gathering-profit.js', () => ({ calculateGatheringProfit: async () => null }));
vi.mock('../market/profit-calculator.js', () => ({ default: { calculate: async () => null } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({
    default: {
        calculate: async () => null,
        baseSuccessRateFor: (type, item) => (type === 'transmute' ? item?.alchemyDetail?.transmuteSuccessRate || 0 : 0),
        catalystSuccessBonus: () => 0,
        getUnderLevelPenalty: () => 0,
        calculateSuccessRateBreakdown: (base) => ({ total: base }),
    },
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));

const { computeLiveProjection } = await import('./character-activity-projection.js');

const CHEESE = '/items/cheese';
const COINIFY = '/actions/alchemy/coinify';
const NOW = 1_700_000_000_000;

function stack(itemHrid, count) {
    return { itemHrid, count, enhancementLevel: 0, itemLocationHrid: '/item_locations/inventory' };
}

/** An "infinite" (uncounted) Coinify action, whose length is exactly its material limit. */
function coinifyAction(id) {
    return {
        id,
        ordinal: id,
        actionHrid: COINIFY,
        primaryItemHash: `char1::/item_locations/inventory::${CHEESE}::0`,
        hasMaxCount: false,
        maxCount: 0,
        currentCount: 0,
        isDone: false,
    };
}

beforeEach(() => {
    game.itemDetails = {
        [CHEESE]: { itemHrid: CHEESE, name: 'Cheese', itemLevel: 10, alchemyDetail: { bulkMultiplier: 1 } },
    };
    game.actionDetails = {
        [COINIFY]: { hrid: COINIFY, name: 'Coinify', type: '/action_types/alchemy', coinCost: 0 },
    };
    game.inventory = [stack(CHEESE, 5)];
    game.currentActions = [coinifyAction(1), coinifyAction(2)];
});

describe('computeLiveProjection material ledger', () => {
    test('the queue ends where the materials do, not where an unspent bag implies', () => {
        const projection = computeLiveProjection(NOW);

        // 5 cheese buys 5 actions at 10s; the second action inherits nothing
        expect(projection.segments.map((s) => s.endAt)).toEqual([NOW + 50_000, NOW + 50_000]);
        expect(projection.terminalAt).toBe(NOW + 50_000);
        expect(projection.terminalCause).toBe('materials');
        expect(projection.certainty).toBe('trustworthy');
    });

    test('a bag covering both actions still projects both in full', () => {
        // The first action is counted, so it takes only the 5 it asked for and leaves the
        // rest; the uncounted second action then runs on what remains
        game.inventory = [stack(CHEESE, 10)];
        game.currentActions[0] = { ...coinifyAction(1), hasMaxCount: true, maxCount: 5 };

        const projection = computeLiveProjection(NOW);

        expect(projection.segments.map((s) => s.endAt)).toEqual([NOW + 50_000, NOW + 100_000]);
        expect(projection.terminalAt).toBe(NOW + 100_000);
    });
});

/**
 * The projection takes deterministic credit only.
 *
 * Its job is telling the player when an alt goes idle, and it is deliberately stricter than
 * the tooltip: a false early warning beats telling the player an alt is safe when it might
 * not be. A crafted intermediate is as good as stock in hand, so it counts; an expected
 * alchemy yield is a projection, so it does not.
 */
describe('computeLiveProjection output credit', () => {
    const LOG = '/items/log';
    const PLANK = '/items/plank';
    const ESSENCE = '/items/foraging_essence';
    const COIN = '/items/coin';
    const CRAFT_PLANK = '/actions/crafting/plank';
    const CRAFT_BOW = '/actions/crafting/bow';
    const DECOMPOSE = '/actions/alchemy/decompose';

    /** An uncounted queued action, whose length is exactly its material limit. */
    function uncounted(id, actionHrid, primaryItemHrid = null) {
        return {
            id,
            ordinal: id,
            actionHrid,
            primaryItemHash: primaryItemHrid ? `char1::/item_locations/inventory::${primaryItemHrid}::0` : null,
            hasMaxCount: false,
            maxCount: 0,
            currentCount: 0,
            isDone: false,
        };
    }

    test('a crafted intermediate is credited to the row that consumes it', () => {
        game.itemDetails[LOG] = { itemHrid: LOG, name: 'Log', itemLevel: 1 };
        game.itemDetails[PLANK] = { itemHrid: PLANK, name: 'Plank', itemLevel: 1 };
        game.actionDetails[CRAFT_PLANK] = {
            hrid: CRAFT_PLANK,
            name: 'Plank',
            type: '/action_types/crafting',
            coinCost: 0,
            inputItems: [{ itemHrid: LOG, count: 2 }],
            outputItems: [{ itemHrid: PLANK, count: 1 }],
        };
        game.actionDetails[CRAFT_BOW] = {
            hrid: CRAFT_BOW,
            name: 'Bow',
            type: '/action_types/crafting',
            coinCost: 0,
            inputItems: [{ itemHrid: PLANK, count: 3 }],
            outputItems: [{ itemHrid: '/items/bow', count: 1 }],
        };
        game.inventory = [stack(LOG, 60)];
        game.currentActions = [uncounted(1, CRAFT_PLANK), uncounted(2, CRAFT_BOW)];

        const projection = computeLiveProjection(NOW);

        // 60 logs → 30 planks (300s) → 10 bows (100s)
        expect(projection.segments.map((s) => s.endAt)).toEqual([NOW + 300_000, NOW + 400_000]);
    });

    test('an expected alchemy yield credits nothing, leaving the terminal estimate conservative', () => {
        game.itemDetails[CHEESE].alchemyDetail.decomposeItems = [{ itemHrid: ESSENCE, count: 1 }];
        game.itemDetails[ESSENCE] = {
            itemHrid: ESSENCE,
            name: 'Foraging Essence',
            itemLevel: 1,
            sellPrice: 100,
            alchemyDetail: { bulkMultiplier: 1, isCoinifiable: true },
        };
        game.actionDetails[DECOMPOSE] = {
            hrid: DECOMPOSE,
            name: 'Decompose',
            type: '/action_types/alchemy',
            coinCost: 0,
        };
        // Decompose bills (10 + itemLevel 10) × 5 = 100 coins per action, so the purse must
        // not be what stops it
        game.inventory = [stack(CHEESE, 5), stack(COIN, 100_000)];
        game.currentActions = [uncounted(1, DECOMPOSE, CHEESE), coinifyAction(2)];

        const projection = computeLiveProjection(NOW);

        // The 5 decomposes yield essence, but coinify runs on cheese and there is none left;
        // either way nothing stochastic may extend the projection past the decompose
        expect(projection.segments.map((s) => s.endAt)).toEqual([NOW + 50_000, NOW + 50_000]);
        expect(projection.terminalAt).toBe(NOW + 50_000);
    });
});

/**
 * Infinite regular-zone combat never ends on its own, so a queue that ends in it shows the offline
 * limit rather than "uncertain". A dungeon and a counted combat run stay uncertain.
 */
describe('computeLiveProjection combat', () => {
    const ZONE = '/actions/combat/aqua_planet';
    const DUNGEON = '/actions/combat/chimerical_den';

    function combat(id, actionHrid, extra = {}) {
        return {
            id,
            ordinal: id,
            actionHrid,
            hasMaxCount: false,
            maxCount: 0,
            currentCount: 0,
            isDone: false,
            ...extra,
        };
    }

    beforeEach(() => {
        game.actionDetails[ZONE] = { hrid: ZONE, name: 'Aqua Planet', type: '/action_types/combat' };
        game.actionDetails[DUNGEON] = {
            hrid: DUNGEON,
            name: 'Chimerical Den',
            type: '/action_types/combat',
            combatZoneInfo: { isDungeon: true },
        };
    });

    test('infinite zone combat as the only action is an infinite tail', () => {
        game.currentActions = [combat(1, ZONE)];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalCause).toBe('infinite');
        expect(projection.terminalAt).toBeNull();
        expect(projection.certainty).toBe('trustworthy');
        expect(projection.segments).toHaveLength(1);
        expect(projection.segments[0].stopCause).toBe('infinite');
    });

    test('infinite zone combat queued behind a finite action keeps the finite prefix', () => {
        game.currentActions = [{ ...coinifyAction(1), hasMaxCount: true, maxCount: 3 }, combat(2, ZONE)];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalCause).toBe('infinite');
        expect(projection.segments).toHaveLength(2);
        expect(projection.segments[0].endAt).toBe(NOW + 30_000);
        expect(projection.segments[1].startAt).toBe(NOW + 30_000);
        expect(projection.segments[1].stopCause).toBe('infinite');
    });

    test('a dungeon stays uncertain', () => {
        game.currentActions = [combat(1, DUNGEON)];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalCause).toBe('unknown');
        expect(projection.certainty).toBe('uncertain');
        expect(projection.segments[0].stopCause).toBe('unknown');
    });

    test('a counted combat run stays uncertain', () => {
        game.currentActions = [combat(1, ZONE, { hasMaxCount: true, maxCount: 10 })];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalCause).toBe('unknown');
        expect(projection.certainty).toBe('uncertain');
    });

    test('missing action details stay uncertain', () => {
        game.currentActions = [combat(1, '/actions/combat/unknown_zone')];

        expect(computeLiveProjection(NOW).terminalCause).toBe('unknown');
    });
});

describe('computeLiveProjection transmute self-returns', () => {
    const CAPE = '/items/gatherer_cape_refined';
    const TRANSMUTE = '/actions/alchemy/transmute';
    const COIN = '/items/coin';

    test('the idle deadline does not lean on random self-returns', () => {
        game.itemDetails = {
            [CAPE]: {
                itemHrid: CAPE,
                name: 'Gatherer Cape',
                itemLevel: 100,
                alchemyDetail: {
                    bulkMultiplier: 1,
                    transmuteSuccessRate: 0.5,
                    transmuteDropTable: [{ itemHrid: CAPE, dropRate: 0.25, minCount: 1, maxCount: 1 }],
                },
            },
        };
        game.actionDetails = {
            [TRANSMUTE]: { hrid: TRANSMUTE, name: 'Transmute', type: '/action_types/alchemy', coinCost: 0 },
        };
        game.inventory = [stack(CAPE, 100), stack(COIN, 1e12)];
        game.currentActions = [
            {
                id: 1,
                ordinal: 1,
                actionHrid: TRANSMUTE,
                primaryItemHash: `char1::/item_locations/inventory::${CAPE}::0`,
                secondaryItemHash: '',
                hasMaxCount: false,
                maxCount: 0,
                currentCount: 0,
                isDone: false,
            },
        ];

        const projection = computeLiveProjection(NOW);

        // 100 capes at 10 s: 1,000 s, not the 1,140 s an expected self-return would stretch it to
        expect(projection.terminalAt).toBe(NOW + 1_000_000);
        expect(projection.certainty).toBe('trustworthy');
    });
});

/**
 * A row stopped short by its upgrade item or by coins ran out of something it spends, the same as
 * one stopped by an input. Only `material:` limits were read as that, so these two said the queue
 * (or the action) ended, as if the row had run the count it asked for.
 */
describe('computeLiveProjection stop cause', () => {
    const BAR = '/items/bar';
    const SWORD = '/items/sword';
    const COIN = '/items/coin';
    const FORGE = '/actions/cheesesmithing/big_sword';
    const PAID = '/actions/crafting/paid_thing';

    function counted(id, actionHrid, maxCount) {
        return { id, ordinal: id, actionHrid, hasMaxCount: true, maxCount, currentCount: 0, isDone: false };
    }

    beforeEach(() => {
        game.itemDetails = {};
        game.actionDetails = {
            [FORGE]: {
                hrid: FORGE,
                name: 'Big Sword',
                type: '/action_types/cheesesmithing',
                coinCost: 0,
                inputItems: [{ itemHrid: BAR, count: 2 }],
                upgradeItemHrid: SWORD,
                outputItems: [{ itemHrid: '/items/big_sword', count: 1 }],
            },
            [PAID]: {
                hrid: PAID,
                name: 'Paid Thing',
                type: '/action_types/crafting',
                coinCost: 100,
                inputItems: [{ itemHrid: BAR, count: 1 }],
                outputItems: [{ itemHrid: '/items/thing', count: 1 }],
            },
        };
    });

    test('a counted craft that runs out of its upgrade item ends on materials', () => {
        // Bars for 50, swords for 3: the row asked for 10 and runs 3. A +2 sword is not the +0 stack.
        game.inventory = [stack(BAR, 100), stack(SWORD, 3), { ...stack(SWORD, 9), enhancementLevel: 2 }];
        game.currentActions = [counted(1, FORGE, 10)];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalAt).toBe(NOW + 30_000);
        expect(projection.segments[0].stopCause).toBe('materials');
        expect(projection.terminalCause).toBe('materials');
    });

    test('a counted craft that runs out of coins ends on materials', () => {
        game.inventory = [stack(BAR, 100), stack(COIN, 250)];
        game.currentActions = [counted(1, PAID, 10)];

        const projection = computeLiveProjection(NOW);

        expect(projection.terminalAt).toBe(NOW + 20_000);
        expect(projection.terminalCause).toBe('materials');
    });

    test('a row inside its materials still ends on its count', () => {
        game.inventory = [stack(BAR, 100), stack(SWORD, 3), stack(COIN, 250)];
        game.currentActions = [counted(1, FORGE, 3), counted(2, PAID, 2)];

        const projection = computeLiveProjection(NOW);

        expect(projection.segments.map((s) => s.stopCause)).toEqual(['count', 'count']);
        expect(projection.terminalAt).toBe(NOW + 50_000);
        expect(projection.terminalCause).toBe('queue');
    });
});
