/**
 * A session's success stamp when the same item carries on with another catalyst.
 *
 * A session spans every action on one item, so a restart or the next queued copy with a
 * different catalyst continues the same record. The stamp names the catalyst the run was
 * predicted with, and calibration files every attempt under it, so a session that changed
 * catalyst mid-way must not keep the first catalyst's stamp.
 *
 * The harness is the one in alchemy-history-session-boundaries.test.js. The stamp's rate
 * is faked (the real one needs a whole character), but the catalyst comparison is real.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    items: {},
    prices: {},
    inventory: null,
    actions: [],
    activeSocket: true,
}));
const store = vi.hoisted(() => ({ gate: null, saved: [] }));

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
        isFromActiveSocket: () => game.activeSocket,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (hrid) => (hrid in game.prices ? game.prices[hrid] : null),
    getItemPrices: () => null,
    getItemPriceInfo: (hrid) => {
        const price = hrid in game.prices ? game.prices[hrid] : null;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
}));
vi.mock('./alchemy-session-store.js', () => ({
    createAlchemySessionStore: () => ({
        load: async () => {
            if (store.gate) await store.gate;
            return [];
        },
        save: async (_scope, sessions) => {
            store.saved.push(sessions.map((s) => ({ ...s })));
        },
        clear: async () => {},
        forget: () => {},
    }),
    mergeSessionCopies: (a) => a,
    NO_CHARACTER: 'none',
}));

vi.mock('./alchemy-success-stamp.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        // A rate per catalyst, so a stamp that kept the first one is visible
        predictedSuccessStamp: (_kind, _hrid, now, options = {}) => {
            const catalystHrid = options.catalystHrid || null;
            const rate = catalystHrid === '/items/prime_catalyst' ? 0.75 : catalystHrid ? 0.69 : 0.6;
            return { predictedRate: rate, predictedAt: now, predictedCatalystHrid: catalystHrid };
        },
    };
});

const { transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { decomposeHistoryTracker } = await import('./decompose-history-tracker.js');

const INVENTORY = '/item_locations/inventory';
const COIN = '/items/coin';
const DONUT = '/items/mooberry_donut';
const COOKING_ESSENCE = '/items/cooking_essence';
const GEM = '/items/amber';
const GARNET = '/items/garnet';
const JADE = '/items/jade';
const SWORD = '/items/cheese_sword';
const CHEESE = '/items/cheese';
const ENHANCING_ESSENCE = '/items/enhancing_essence';
const TWIN = '/items/twin_output_item';
const COINIFY_CATALYST = '/items/catalyst_of_coinification';
const PRIME = '/items/prime_catalyst';

const TRANSMUTE = '/actions/alchemy/transmute';
const COINIFY = '/actions/alchemy/coinify';
const DECOMPOSE = '/actions/alchemy/decompose';

/** Coins per coinify success: sellPrice 100 x 5 x bulk 1 */
const COINS_PER_SUCCESS = 500;

/**
 * @param {number} id - Stack id
 * @param {string} itemHrid - Item hrid
 * @param {number} count - The stack's absolute total
 * @returns {Object} An inventory row as the game sends it
 */
function stack(id, itemHrid, count) {
    return { id, characterID: 1, itemLocationHrid: INVENTORY, itemHrid, enhancementLevel: 0, count };
}

/**
 * @param {string|null} hrid - Item hrid
 * @param {number} [level] - Enhancement level
 * @returns {string} The item hash the game puts in an action's item slots
 */
function hash(hrid, level = 0) {
    return hrid ? `char-1::${INVENTORY}::${hrid}::${level}` : '';
}

/**
 * @param {Object} spec - The action's moving parts
 * @returns {Object} An action as the queue carries it
 */
function action({ id, actionHrid, input, level = 0, catalyst = null, currentCount = 0, ordinal = 1 }) {
    return {
        id,
        actionHrid,
        primaryItemHash: hash(input, level),
        secondaryItemHash: hash(catalyst),
        currentCount,
        isDone: false,
        ordinal,
    };
}

/**
 * The queue changed: dataManager has merged it and re-emits.
 * @param {Object} tracker - The tracker under test
 * @param {Array<Object>} actions - The whole queue after the change
 * @returns {Promise<void>}
 */
async function queue(tracker, actions) {
    game.actions = actions;
    await tracker.handleActionsUpdated();
}

/**
 * Apply rows to the inventory as dataManager does.
 * @param {Array<Object>} rows - `endCharacterItems`
 */
function absorb(rows) {
    for (const row of rows) {
        const index = game.inventory.findIndex((held) => held.id === row.id);
        if (index === -1) game.inventory.push({ ...row });
        else game.inventory[index].count = row.count;
    }
}

/**
 * Deliver an action_completed after dataManager has absorbed its rows.
 * @param {Object} tracker - The tracker under test
 * @param {Object} running - The action as the message carries it
 * @param {Array<Object>} rows - `endCharacterItems`
 * @returns {Promise<void>}
 */
async function complete(tracker, running, rows) {
    absorb(rows);
    const index = game.actions.findIndex((queued) => queued.id === running.id);
    if (index !== -1) game.actions[index] = running;
    await tracker.handleActionCompleted({
        type: 'action_completed',
        endCharacterAction: { ...running, maxCount: 0 },
        endCharacterItems: rows,
    });
}

const trackers = [transmuteHistoryTracker, coinifyHistoryTracker, decomposeHistoryTracker];

beforeEach(() => {
    game.items = {
        [DONUT]: {
            name: 'Mooberry Donut',
            itemLevel: 20,
            sellPrice: 100,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: COOKING_ESSENCE, count: 3 }] },
        },
        [GEM]: {
            name: 'Amber',
            itemLevel: 30,
            alchemyDetail: {
                bulkMultiplier: 1,
                transmuteDropTable: [{ itemHrid: GEM }, { itemHrid: GARNET }, { itemHrid: JADE }],
            },
        },
        [SWORD]: {
            name: 'Cheese Sword',
            itemLevel: 10,
            alchemyDetail: { bulkMultiplier: 1, decomposeItems: [{ itemHrid: CHEESE, count: 4 }] },
        },
        [TWIN]: {
            name: 'Twin',
            itemLevel: 10,
            alchemyDetail: {
                bulkMultiplier: 1,
                decomposeItems: [
                    { itemHrid: CHEESE, count: 2 },
                    { itemHrid: COOKING_ESSENCE, count: 1 },
                ],
            },
        },
    };
    game.prices = { [COOKING_ESSENCE]: 40, [GARNET]: 1000, [JADE]: 1000, [CHEESE]: 10, [ENHANCING_ESSENCE]: 5 };
    game.actions = [];
    game.activeSocket = true;
    store.gate = null;
    store.saved = [];
    for (const tracker of trackers) {
        tracker.activeSession = null;
        tracker.characterId = 'char-1';
        tracker.lastCurrentCount = null;
        tracker.trackedActionId = null;
    }
});

describe('a catalyst change inside one session', () => {
    test('decompose: a restart with the prime catalyst drops the no-catalyst stamp', async () => {
        game.inventory = [stack(1, DONUT, 100), stack(4, COOKING_ESSENCE, 0), stack(8, PRIME, 20)];
        const first = { id: 501, actionHrid: DECOMPOSE, input: DONUT };
        await queue(decomposeHistoryTracker, [action(first)]);
        expect(decomposeHistoryTracker.activeSession.predictedRate).toBe(0.6);

        await complete(decomposeHistoryTracker, action({ ...first, currentCount: 3 }), [
            stack(1, DONUT, 97),
            stack(4, COOKING_ESSENCE, 9),
        ]);
        // Same catalyst throughout so far: the stamp stands
        expect(decomposeHistoryTracker.activeSession.predictedRate).toBe(0.6);

        const second = { ...first, id: 502, catalyst: PRIME, ordinal: 2 };
        await queue(decomposeHistoryTracker, [action(second)]);
        await complete(decomposeHistoryTracker, action({ ...second, currentCount: 3 }), [
            stack(1, DONUT, 94),
            stack(4, COOKING_ESSENCE, 15),
            stack(8, PRIME, 18),
        ]);

        const session = decomposeHistoryTracker.activeSession;
        expect(session.totalAttempts).toBe(6);
        expect(session.predictedRate).toBeNull();
        expect(session.predictedAt).toBeNull();
        expect(session.predictedCatalystHrid).toBeNull();
        // The saved copy carries no stamp either
        const saved = store.saved.at(-1).find((s) => s.id === session.id);
        expect(saved.predictedRate).toBeNull();
    });

    test('coinify: the next queued copy without the catalyst drops the catalyst stamp', async () => {
        game.inventory = [stack(1, DONUT, 100), stack(9, COIN, 1_000_000), stack(6, COINIFY_CATALYST, 50)];
        const first = { id: 501, actionHrid: COINIFY, input: DONUT, catalyst: COINIFY_CATALYST };
        await queue(coinifyHistoryTracker, [action(first)]);
        expect(coinifyHistoryTracker.activeSession.predictedCatalystHrid).toBe(COINIFY_CATALYST);

        await complete(coinifyHistoryTracker, action({ ...first, currentCount: 3 }), [
            stack(1, DONUT, 97),
            stack(9, COIN, 1_000_000 + 3 * COINS_PER_SUCCESS),
            stack(6, COINIFY_CATALYST, 47),
        ]);
        expect(coinifyHistoryTracker.activeSession.predictedRate).toBe(0.69);

        const second = { id: 502, actionHrid: COINIFY, input: DONUT, ordinal: 2 };
        await queue(coinifyHistoryTracker, [action(second)]);
        await complete(coinifyHistoryTracker, action({ ...second, currentCount: 3 }), [
            stack(1, DONUT, 94),
            stack(9, COIN, 1_000_000 + 5 * COINS_PER_SUCCESS),
        ]);

        const session = coinifyHistoryTracker.activeSession;
        expect(session.totalAttempts).toBe(6);
        expect(session.predictedRate).toBeNull();
        expect(session.predictedCatalystHrid).toBeNull();
    });

    test('transmute: a restart with the same catalyst keeps the stamp', async () => {
        const TRANSMUTE_CATALYST = '/items/catalyst_of_transmutation';
        game.inventory = [stack(1, GEM, 100), stack(2, GARNET, 0), stack(3, JADE, 0), stack(7, TRANSMUTE_CATALYST, 30)];
        const first = { id: 501, actionHrid: TRANSMUTE, input: GEM, catalyst: TRANSMUTE_CATALYST };
        await queue(transmuteHistoryTracker, [action(first)]);
        await complete(transmuteHistoryTracker, action({ ...first, currentCount: 3 }), [stack(1, GEM, 97)]);

        const second = { ...first, id: 502, ordinal: 2 };
        await queue(transmuteHistoryTracker, [action(second)]);
        await complete(transmuteHistoryTracker, action({ ...second, currentCount: 2 }), [
            stack(1, GEM, 95),
            stack(2, GARNET, 1),
            stack(7, TRANSMUTE_CATALYST, 29),
        ]);

        const session = transmuteHistoryTracker.activeSession;
        expect(session.totalAttempts).toBe(5);
        expect(session.predictedRate).toBe(0.69);
        expect(session.predictedCatalystHrid).toBe(TRANSMUTE_CATALYST);
    });

    test('transmute: a restart with the prime catalyst drops the type catalyst stamp', async () => {
        const TRANSMUTE_CATALYST = '/items/catalyst_of_transmutation';
        game.inventory = [
            stack(1, GEM, 100),
            stack(2, GARNET, 0),
            stack(3, JADE, 0),
            stack(7, TRANSMUTE_CATALYST, 30),
            stack(8, PRIME, 30),
        ];
        const first = { id: 501, actionHrid: TRANSMUTE, input: GEM, catalyst: TRANSMUTE_CATALYST };
        await queue(transmuteHistoryTracker, [action(first)]);
        await complete(transmuteHistoryTracker, action({ ...first, currentCount: 3 }), [stack(1, GEM, 97)]);

        const second = { ...first, id: 502, catalyst: PRIME, ordinal: 2 };
        await queue(transmuteHistoryTracker, [action(second)]);
        await complete(transmuteHistoryTracker, action({ ...second, currentCount: 2 }), [
            stack(1, GEM, 95),
            stack(2, GARNET, 1),
            stack(8, PRIME, 29),
        ]);

        const session = transmuteHistoryTracker.activeSession;
        expect(session.predictedRate).toBeNull();
        expect(session.predictedCatalystHrid).toBeNull();
    });
});
