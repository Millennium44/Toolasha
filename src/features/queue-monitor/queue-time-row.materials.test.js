/** @vitest-environment happy-dom */

/**
 * The Queue Time Left tile walks the queue with the action bar's own engine: a row stops at the materials
 * held, an unlimited row is bounded by them, two rows sharing a material split it, a row fed by an earlier
 * row's output counts that output, and alchemy rows follow their item. The engine is the real one; only the
 * game around it is faked (the style of character-activity-projection.test.js).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    rows: {},
    currentActions: [],
    actionDetails: {},
    itemDetails: {},
    inventory: [],
    engine: null,
}));

vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => {
        game.rows[definition.key] = definition;
    },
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
        getEquipment: () => new Map(),
        on: () => () => {},
    },
}));

vi.mock('../../utils/action-calculator.js', () => ({
    calculateActionStats: () => ({ actionTime: 10, totalEfficiency: 0 }),
}));

vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    actionTimeDisplay: () => game.engine,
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
        baseSuccessRateFor: () => 0,
        catalystSuccessBonus: () => 0,
        getUnderLevelPenalty: () => 0,
        calculateSuccessRateBreakdown: (base) => ({ total: base }),
    },
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({ calculateEnhancementPredictions: () => null }));

const { queueTimeLeft } = await import('./queue-time-row.js');
game.engine = (await import('../actions/action-time-display.js')).default;

const CHEESE = '/items/cheese';
const LOG = '/items/log';
const PLANK = '/items/plank';
const COINIFY = '/actions/alchemy/coinify';
const CRAFT_PLANK = '/actions/crafting/plank';
const CRAFT_BOW = '/actions/crafting/bow';
const MILK = '/actions/milking/cow';

const stack = (itemHrid, count) => ({
    itemHrid,
    count,
    enhancementLevel: 0,
    itemLocationHrid: '/item_locations/inventory',
});

function action(id, actionHrid, extra = {}) {
    return { id, ordinal: id, actionHrid, hasMaxCount: false, maxCount: 0, currentCount: 0, isDone: false, ...extra };
}
const counted = (id, actionHrid, maxCount, extra = {}) =>
    action(id, actionHrid, { hasMaxCount: true, maxCount, ...extra });
const coinify = (id, extra = {}) =>
    action(id, COINIFY, { primaryItemHash: `char1::/item_locations/inventory::${CHEESE}::0`, ...extra });

const craft = (hrid, input, count, output) => ({
    hrid,
    name: hrid,
    type: '/action_types/crafting',
    coinCost: 0,
    inputItems: [{ itemHrid: input, count }],
    outputItems: [{ itemHrid: output, count: 1 }],
});

beforeEach(() => {
    game.itemDetails = {
        [CHEESE]: { itemHrid: CHEESE, name: 'Cheese', itemLevel: 10, alchemyDetail: { bulkMultiplier: 1 } },
        [LOG]: { itemHrid: LOG, name: 'Log', itemLevel: 1 },
        [PLANK]: { itemHrid: PLANK, name: 'Plank', itemLevel: 1 },
    };
    game.actionDetails = {
        [COINIFY]: { hrid: COINIFY, name: 'Coinify', type: '/action_types/alchemy', coinCost: 0 },
        [CRAFT_PLANK]: craft(CRAFT_PLANK, LOG, 2, PLANK),
        [CRAFT_BOW]: craft(CRAFT_BOW, PLANK, 3, '/items/bow'),
        [MILK]: { hrid: MILK, name: 'Milk', type: '/action_types/milking', outputItems: [], coinCost: 0 },
    };
    game.inventory = [];
    game.currentActions = [];
});

describe('the tile stops at the materials held', () => {
    test('a counted row asking for more than the bag pays for is timed for what it can run', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [counted(1, CRAFT_PLANK, 500)];

        // 20 logs buy 10 planks at 10 s, not 500
        expect(queueTimeLeft()).toMatchObject({ seconds: 100, finite: 1, infinite: false, unknown: false });
    });

    test('an unlimited row with materials is bounded by them, and the rows after it still count', () => {
        game.inventory = [stack(LOG, 60)];
        game.currentActions = [action(1, CRAFT_PLANK), counted(2, MILK, 3)];

        // 30 planks (300 s), then 3 milking actions (30 s)
        expect(queueTimeLeft()).toMatchObject({ seconds: 330, finite: 2, infinite: false });
    });

    test('an unlimited row with nothing to bound it is still infinite', () => {
        game.currentActions = [counted(1, MILK, 3), action(2, MILK)];

        expect(queueTimeLeft()).toMatchObject({ seconds: 30, finite: 1, infinite: true });
    });

    test('two rows sharing one material split it', () => {
        game.inventory = [stack(CHEESE, 5)];
        game.currentActions = [coinify(1), coinify(2)];

        // 5 cheese run once: the second row inherits nothing
        expect(queueTimeLeft()).toMatchObject({ seconds: 50, queued: 2, infinite: false });
    });

    test("a row fed by an earlier row's output is costed on that output", () => {
        game.inventory = [stack(LOG, 60)];
        game.currentActions = [action(1, CRAFT_PLANK), action(2, CRAFT_BOW)];

        // 60 logs -> 30 planks (300 s) -> 10 bows (100 s)
        expect(queueTimeLeft()).toMatchObject({ seconds: 400, finite: 2 });
    });

    test('an alchemy row runs as long as the item it alchemizes', () => {
        game.inventory = [stack(CHEESE, 7)];
        game.currentActions = [coinify(1)];

        expect(queueTimeLeft()).toMatchObject({ seconds: 70, finite: 1, infinite: false });
    });

    test('an empty bag under a counted row reads as nothing left to run, not as the asked count', () => {
        game.inventory = [];
        game.currentActions = [counted(1, CRAFT_PLANK, 500)];

        expect(queueTimeLeft()).toMatchObject({ seconds: 0, finite: 1 });
    });
});
