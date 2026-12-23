/**
 * Transmute drops that hand over many items per success.
 *
 * A Mirror of Protection's star fragment drop is 800 fragments, a Sunstone's is 10. The tracker read each
 * item as a success of its own and capped them at the attempts, so 800 fragments were recorded as one, a
 * self-return in the same batch was squeezed out, and the input was charged for it. Item data is the game's
 * own (`philosophers-stone-items.js`).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ items: {}, prices: {}, inventory: [], actions: [], stored: [] }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_id, fallback) => fallback },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: () => {}, off: () => {}, onSocketEvent: () => {}, offSocketEvent: () => {} },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getItemDetails: (hrid) => game.items[hrid] ?? null,
        getCurrentCharacterId: () => 'char-1',
        getCurrentActions: () => game.actions,
        get characterItems() {
            return game.inventory;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getPricingMode: () => 'ask',
    getItemPrice: (hrid) => game.prices[hrid] ?? null,
    getItemPrices: () => null,
    getItemPriceInfo: (hrid) => {
        const price = game.prices[hrid] ?? null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
}));
vi.mock('./alchemy-session-store.js', () => ({
    createAlchemySessionStore: () => ({
        load: async () => structuredClone(game.stored),
        save: async (_scope, sessions) => {
            game.stored = structuredClone(sessions);
        },
        forget: () => {},
    }),
    NO_CHARACTER: 'none',
}));

const { PHILOSOPHERS_STONE_ITEMS } = await import('../../__fixtures__/philosophers-stone-items.js');
const { transmuteHistoryTracker: tracker } = await import('./transmute-history-tracker.js');
const { transmuteHistoryViewer } = await import('./transmute-history-viewer.js');
const { planSessionRepair } = await import('./transmute-session-repair.js');

const TRANSMUTE = '/actions/alchemy/transmute';
const MIRROR = '/items/mirror_of_protection';
const SUNSTONE = '/items/sunstone';
const FRAGMENT = '/items/star_fragment';

const stack = (id, itemHrid, count) => ({
    id,
    itemLocationHrid: '/item_locations/inventory',
    itemHrid,
    enhancementLevel: 0,
    count,
});
const action = (input, currentCount, id = 1) => ({
    id,
    actionHrid: TRANSMUTE,
    primaryItemHash: `char-1::/item_locations/inventory::${input}::0`,
    secondaryItemHash: '',
    currentCount,
    ordinal: 1,
    isDone: false,
});

/** Start a session from the queue holding these stacks. */
async function start(input, inventory) {
    game.inventory = inventory;
    game.actions = [action(input, 0)];
    await tracker.handleActionsUpdated();
}
const complete = (input, currentCount, rows, id) =>
    tracker.handleActionCompleted({ endCharacterAction: action(input, currentCount, id), endCharacterItems: rows });

beforeEach(() => {
    game.items = PHILOSOPHERS_STONE_ITEMS;
    game.prices = { [MIRROR]: 10_000_000, [FRAGMENT]: 5_000, [SUNSTONE]: 400_000 };
    game.stored = [];
    tracker.activeSession = null;
    tracker.characterId = 'char-1';
});

describe('a transmute drop of many items', () => {
    test('one success records every item it handed over', async () => {
        await start(MIRROR, [stack('m', MIRROR, 10), stack('f', FRAGMENT, 100)]);
        await complete(MIRROR, 1, [stack('m', MIRROR, 9), stack('f', FRAGMENT, 900)]);

        const session = tracker.activeSession;
        expect(session.totalAttempts).toBe(1);
        expect(session.totalSuccesses).toBe(1);
        expect(session.results[FRAGMENT]).toMatchObject({ count: 800, totalValue: 4_000_000 });
    });

    test('a batch keeps its self-return and charges only the inputs used up', async () => {
        await start(MIRROR, [stack('m', MIRROR, 10), stack('f', FRAGMENT, 100), stack('s', SUNSTONE, 5)]);
        // Three attempts: one fragment drop, one sunstone, one mirror handed back
        await complete(MIRROR, 3, [stack('m', MIRROR, 8), stack('f', FRAGMENT, 900), stack('s', SUNSTONE, 6)]);

        const session = tracker.activeSession;
        expect(session.totalSuccesses).toBe(3);
        expect(session.results[MIRROR]).toMatchObject({ count: 1, isSelfReturn: true });
        expect(session.results[FRAGMENT].count).toBe(800);
        expect(session.results[SUNSTONE].count).toBe(1);
        expect(session.costs.input).toMatchObject({ units: 2, cost: 20_000_000 });
    });

    test('a failure in the batch is not read as a success', async () => {
        await start(SUNSTONE, [stack('s', SUNSTONE, 50), stack('f', FRAGMENT, 1)]);
        await complete(SUNSTONE, 5, [stack('s', SUNSTONE, 45), stack('f', FRAGMENT, 21)]);

        const session = tracker.activeSession;
        expect(session.totalAttempts).toBe(5);
        expect(session.totalSuccesses).toBe(2);
        expect(session.results[FRAGMENT].count).toBe(20);
    });

    test('a first message with no count to measure from is one attempt, not one per item', async () => {
        await start(MIRROR, [stack('m', MIRROR, 10), stack('f', FRAGMENT, 100)]);
        // The next queued copy reports before the queue update does
        await complete(MIRROR, 1, [stack('m', MIRROR, 9), stack('f', FRAGMENT, 900)], 2);

        expect(tracker.activeSession.totalAttempts).toBe(1);
        expect(tracker.activeSession.results[FRAGMENT].count).toBe(800);
    });

    test('a run begun before the update and resumed after it stays one row and counts each drop once', async () => {
        await start(MIRROR, [stack('m', MIRROR, 10), stack('f', FRAGMENT, 100)]);
        // The inventory holds a message's rows before the tracker hears of it
        game.inventory = [stack('m', MIRROR, 8), stack('f', FRAGMENT, 900)];
        await complete(MIRROR, 2, game.inventory);
        // As version 5 stored it: the 800 fragments as one
        game.stored[0].trackerVersion = 5;
        game.stored[0].results[FRAGMENT].count = 1;
        // The page reloads into the new version; a second fragment drop landed meanwhile
        tracker.activeSession = null;
        game.inventory = [stack('m', MIRROR, 6), stack('f', FRAGMENT, 1700)];
        game.actions = [action(MIRROR, 4)];
        await tracker.seedFromQueue();

        expect(game.stored).toHaveLength(1);
        const [session] = game.stored;
        expect(session).toMatchObject({ trackerVersion: 5, totalAttempts: 4, totalSuccesses: 2 });
        expect(session.results[FRAGMENT].count).toBe(801);
        expect(transmuteHistoryViewer.computeSessionProfit(session)).toMatchObject({
            netConsumed: 4,
            nonSelfReturnOutputs: 2,
        });
    });

    test('the old self-return repair leaves the session alone', async () => {
        await start(MIRROR, [stack('m', MIRROR, 10), stack('f', FRAGMENT, 100)]);
        await complete(MIRROR, 2, [stack('m', MIRROR, 9), stack('f', FRAGMENT, 900)]);

        const session = tracker.activeSession;
        expect(session.results[MIRROR].count).toBe(1);
        expect(planSessionRepair(session)).toEqual({ action: 'none' });
    });
});
