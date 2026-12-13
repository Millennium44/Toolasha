/** @vitest-environment happy-dom */

/**
 * The queue snapshot's totalQueueSeconds (what Account, the briefing and the Queue Monitor read) walks the
 * queue with the action bar's own engine, so it agrees with the Queue Time Left tile: a counted row stops at
 * the materials held. The engine is the real one; only the game around it is faked.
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

vi.mock('../../core/connection-state.js', () => ({ default: { isConnected: () => true } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        set: () => {},
        update: async () => null,
        get: async () => undefined,
        getAll: async () => ({}),
        getAllKeys: async () => [],
    },
}));
vi.mock('../../utils/overlay-rows.js', () => ({
    registerRow: (definition) => {
        game.rows[definition.key] = definition;
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.currentActions,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterName: () => 'Me',
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getItemDetails: (hrid) => game.itemDetails[hrid] ?? null,
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.itemDetails }),
        getActionDrinkSlots: () => [],
        getElapsedSecondsInCurrentUnit: () => 0,
        getSkills: () => [{ skillHrid: '/skills/milking', level: 10 }],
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

const { default: queueSnapshot } = await import('./queue-snapshot.js');
game.engine = (await import('../actions/action-time-display.js')).default;

const LOG = '/items/log';
const PLANK = '/items/plank';
const CRAFT_PLANK = '/actions/crafting/plank';
const MILK = '/actions/milking/cow';

const stack = (itemHrid, count) => ({
    itemHrid,
    count,
    enhancementLevel: 0,
    itemLocationHrid: '/item_locations/inventory',
});
const counted = (id, actionHrid, maxCount) => ({
    id,
    ordinal: id,
    actionHrid,
    hasMaxCount: true,
    maxCount,
    currentCount: 0,
    isDone: false,
});

beforeEach(() => {
    game.itemDetails = {
        [LOG]: { itemHrid: LOG, name: 'Log', itemLevel: 1 },
        [PLANK]: { itemHrid: PLANK, name: 'Plank', itemLevel: 1 },
    };
    game.actionDetails = {
        [CRAFT_PLANK]: {
            hrid: CRAFT_PLANK,
            name: 'Plank',
            type: '/action_types/crafting',
            coinCost: 0,
            inputItems: [{ itemHrid: LOG, count: 2 }],
            outputItems: [{ itemHrid: PLANK, count: 1 }],
        },
        [MILK]: { hrid: MILK, name: 'Milk', type: '/action_types/milking', outputItems: [], coinCost: 0 },
    };
    game.inventory = [];
    game.currentActions = [];
});

describe('the snapshot total agrees with the Queue Time Left tile', () => {
    test('a counted row asking for more than the bag pays for is totalled for what it can run', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [counted(1, CRAFT_PLANK, 500)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        // 20 logs buy 10 planks at 10 s, not 500
        expect(snapshot.totalQueueSeconds).toBe(100);
        expect(snapshot.actions[0].estimatedSeconds).toBe(100);
    });

    test('rows that need no materials keep the count arithmetic', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [counted(1, MILK, 3)];

        expect(queueSnapshot._buildSnapshot('char1', 'Me').totalQueueSeconds).toBe(30);
    });

    test('an inventory that has not loaded is not read as an empty bag', () => {
        game.inventory = [];
        game.currentActions = [counted(1, CRAFT_PLANK, 5)];

        // 5 planks at 10 s: the count arithmetic, never a total cut to nothing
        expect(queueSnapshot._buildSnapshot('char1', 'Me').totalQueueSeconds).toBe(50);
    });
});

describe('an unlimited row the materials bound', () => {
    const unlimited = (id, actionHrid) => ({
        id,
        ordinal: id,
        actionHrid,
        hasMaxCount: false,
        maxCount: 0,
        currentCount: 0,
        isDone: false,
    });

    test('is timed to when they run out, is not endless, and leaves the queue behind it reachable', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [unlimited(1, CRAFT_PLANK), counted(2, MILK, 3)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        // 20 logs pay for 10 planks at 10 s, then the 3 milkings run at 10 s each
        expect(snapshot.hasInfiniteAction).toBe(false);
        expect(snapshot.actions[0].isInfinite).toBe(false);
        expect(snapshot.actions[0].estimatedSeconds).toBe(100);
        expect(snapshot.actions[0].endsWithMaterials).toBe(true);
        expect(snapshot.actions[1].estimatedSeconds).toBe(30);
        expect(snapshot.totalQueueSeconds).toBe(130);
    });

    test('stays endless when nothing runs out', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [unlimited(1, MILK), counted(2, MILK, 3)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.actions[0].isInfinite).toBe(true);
        expect(snapshot.actions[0].estimatedSeconds).toBeNull();
        expect(snapshot.totalQueueSeconds).toBe(0);
    });

    test('an inventory that has not loaded is not read as bounding it', () => {
        game.inventory = [];
        game.currentActions = [unlimited(1, CRAFT_PLANK)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.actions[0].isInfinite).toBe(true);
    });

    test('two bounded rows share one bag: the first spends the logs the second would need', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [unlimited(1, CRAFT_PLANK), unlimited(2, CRAFT_PLANK)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        expect(snapshot.actions[0].estimatedSeconds).toBe(100);
        // Nothing left for the second: it ends at once rather than being counted a second time
        expect(snapshot.actions[1].estimatedSeconds).toBe(0);
        expect(snapshot.totalQueueSeconds).toBe(100);
    });

    test('a row behind a truly endless one is not asked and stays behind it', () => {
        game.inventory = [stack(LOG, 20)];
        game.currentActions = [unlimited(1, MILK), unlimited(2, CRAFT_PLANK)];

        const snapshot = queueSnapshot._buildSnapshot('char1', 'Me');

        expect(snapshot.hasInfiniteAction).toBe(true);
        expect(snapshot.actions[1].isInfinite).toBe(true);
        expect(snapshot.totalQueueSeconds).toBe(0);
    });
});
