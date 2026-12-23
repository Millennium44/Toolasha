/**
 * Decompose tables that name an output twice, or name Enhancing Essence themselves.
 *
 * A charm's table lists the charm a tier below it twice (its upgrade materials, then its base), and the
 * tracker kept only the last row's count: one success of nine charms read as nine. An enhanced enhancer's
 * top yields essence from the table and from its level, and only the table's part was recorded.
 * Tables are the game's own (`initClientData`, 2026-11-28).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({ items: {}, prices: {}, inventory: [], actions: [] }));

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
    createAlchemySessionStore: () => ({ load: async () => [], save: async () => {}, forget: () => {} }),
    NO_CHARACTER: 'none',
}));

const { decomposeHistoryTracker: tracker } = await import('./decompose-history-tracker.js');

const CHARM = '/items/advanced_alchemy_charm';
const BASIC = '/items/basic_alchemy_charm';
const TOP = '/items/enhancers_top';
const THREAD = '/items/thread_of_expertise';
const ESSENCE = '/items/enhancing_essence';

const stack = (id, itemHrid, count) => ({
    id,
    itemLocationHrid: '/item_locations/inventory',
    itemHrid,
    enhancementLevel: 0,
    count,
});
const action = (input, level, currentCount) => ({
    id: 1,
    actionHrid: '/actions/alchemy/decompose',
    primaryItemHash: `char-1::/item_locations/inventory::${input}::${level}`,
    secondaryItemHash: '',
    currentCount,
    ordinal: 1,
    isDone: false,
});

/** Start a session from the queue holding these stacks. */
async function start(input, level, inventory) {
    game.inventory = inventory;
    game.actions = [action(input, level, 0)];
    await tracker.handleActionsUpdated();
}
const complete = (input, level, currentCount, rows) =>
    tracker.handleActionCompleted({ endCharacterAction: action(input, level, currentCount), endCharacterItems: rows });

beforeEach(() => {
    game.items = {
        [CHARM]: {
            itemLevel: 1,
            alchemyDetail: {
                bulkMultiplier: 1,
                decomposeItems: [
                    { itemHrid: BASIC, count: 8 },
                    { itemHrid: BASIC, count: 1 },
                ],
            },
        },
        [TOP]: {
            itemLevel: 80,
            alchemyDetail: {
                bulkMultiplier: 1,
                decomposeItems: [
                    { itemHrid: THREAD, count: 8 },
                    { itemHrid: ESSENCE, count: 140000 },
                ],
            },
        },
    };
    game.prices = { [CHARM]: 9000, [BASIC]: 1000, [TOP]: 1, [THREAD]: 100, [ESSENCE]: 10 };
    tracker.activeSession = null;
    tracker.characterId = 'char-1';
});

describe('an output the table lists twice', () => {
    test('one success in a batch of three is one success', async () => {
        await start(CHARM, 0, [stack('c', CHARM, 10), stack('b', BASIC, 100)]);
        await complete(CHARM, 0, 3, [stack('c', CHARM, 7), stack('b', BASIC, 109)]);

        const session = tracker.activeSession;
        expect(session.totalAttempts).toBe(3);
        expect(session.totalSuccesses).toBe(1);
        expect(session.results[BASIC]).toMatchObject({ count: 9, totalValue: 9000 });
    });
});

describe('Enhancing Essence from the table and from the level', () => {
    test('an enhanced item records all of it, and a failure stays a failure', async () => {
        await start(TOP, 14, [stack('p', TOP, 2), stack('t', THREAD, 0), stack('e', ESSENCE, 1000)]);
        // Two attempts, one success: 140,000 from the table and 180,000 more from the level
        await complete(TOP, 14, 2, [stack('p', TOP, 0), stack('t', THREAD, 8), stack('e', ESSENCE, 321000)]);

        const session = tracker.activeSession;
        expect(session.totalSuccesses).toBe(1);
        expect(session.results[THREAD].count).toBe(8);
        expect(session.results[ESSENCE].count).toBe(320000);
    });

    test('at +0 the table alone is counted', async () => {
        await start(TOP, 0, [stack('p', TOP, 2), stack('t', THREAD, 0), stack('e', ESSENCE, 1000)]);
        await complete(TOP, 0, 2, [stack('p', TOP, 0), stack('t', THREAD, 8), stack('e', ESSENCE, 141000)]);

        const session = tracker.activeSession;
        expect(session.totalSuccesses).toBe(1);
        expect(session.results[ESSENCE].count).toBe(140000);
    });

    test('with no baseline for the essence stack the table count is recorded once', async () => {
        game.inventory = null;
        game.actions = [action(TOP, 5, 0)];
        await tracker.handleActionsUpdated();
        await complete(TOP, 5, 1, [stack('t', THREAD, 8), stack('e', ESSENCE, 141000)]);

        expect(tracker.activeSession.results[ESSENCE].count).toBe(140000);
    });
});
