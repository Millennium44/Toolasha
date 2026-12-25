/**
 * One alchemy run across a page reload.
 *
 * Reproduces the live coinify run: Mooberry Donut, Prime Catalyst, repeat, one
 * queue action id throughout. Truth from the inventory was 51 attempts, 46
 * successes, 9200 coins, 46 prime. The page before the reload recorded counts
 * up to 18; the batch 18→21 completed while the page was reloading, so no
 * message for it was ever delivered, and the new page's snapshot said 21. The
 * history showed two rows, 18/16 and 30/27, with that batch in neither.
 *
 * Every message is delivered the way the page sees it: dataManager has already
 * written its rows into the inventory, and the cached action, when the tracker
 * reads it.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    items: {},
    inventory: null,
    actions: [],
    login: null,
    closed: [],
    socket: { open: true },
}));
const store = vi.hoisted(() => ({ sessions: [], reading: null }));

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
        get characterData() {
            return game.login;
        },
        getOfflineHourCap: () => 20,
        // The real rule once a connection is bound: a message with no context is not from it
        isFromActiveSocket: (context) => context?.socket === game.socket,
        get characterItems() {
            return game.inventory;
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: () => 10,
    getItemPrices: () => null,
    getItemPriceInfo: () => {
        const price = 10;
        return { price, source: price === null ? null : 'book', estimated: false };
    },
}));
// What is on disk survives the reload; the page's objects do not
vi.mock('./alchemy-session-store.js', () => ({
    createAlchemySessionStore: () => ({
        load: async () => {
            if (store.reading) await store.reading;
            return structuredClone(store.sessions);
        },
        save: async (_scope, sessions) => {
            store.sessions = structuredClone(sessions);
        },
        clear: async () => {},
        forget: () => {},
    }),
    mergeSessionCopies: (a) => a,
    NO_CHARACTER: 'none',
}));

const { coinifyHistoryTracker } = await import('./coinify-history-tracker.js');
const { transmuteHistoryTracker } = await import('./transmute-history-tracker.js');
const { MAX_RESUME_GAP_MS } = await import('./alchemy-session-resume.js');

const INVENTORY = '/item_locations/inventory';
const COIN = '/items/coin';
const DONUT = '/items/mooberry_donut';
const PRIME = '/items/prime_catalyst';
const GEM = '/items/amber';
const GARNET = '/items/garnet';
const COINIFY = '/actions/alchemy/coinify';
const TRANSMUTE = '/actions/alchemy/transmute';
const ACTION_ID = 24022273;

/** sellPrice 40 x 5 x bulk 1 */
const COINS_PER_SUCCESS = 200;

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
 * @returns {string} The item hash the game puts in an action's item slots
 */
function hash(hrid) {
    return hrid ? `char-1::${INVENTORY}::${hrid}::0` : '';
}

/**
 * @param {number} currentCount - The action's count
 * @param {Object} [spec] - Overrides
 * @returns {Object} The coinify action as the queue carries it
 */
function coinifyAction(currentCount, { id = ACTION_ID } = {}) {
    return {
        id,
        actionHrid: COINIFY,
        primaryItemHash: hash(DONUT),
        secondaryItemHash: hash(PRIME),
        currentCount,
        isDone: false,
        ordinal: 1,
        hasMaxCount: false,
    };
}

/** The game's side of the run: totals it moves, whether or not a page is listening. */
const world = { count: 0, donut: 0, coin: 0, prime: 0 };

/**
 * The game plays one batch of three attempts.
 * @param {number} successes - How many of the three succeeded
 * @returns {Array<Object>} The batch's `endCharacterItems`, already in the inventory
 */
function playBatch(successes) {
    world.count += 3;
    world.donut -= 3;
    world.coin += successes * COINS_PER_SUCCESS;
    world.prime -= successes;
    const rows = [stack(1, DONUT, world.donut), stack(6, PRIME, world.prime)];
    if (successes > 0) rows.push(stack(9, COIN, world.coin));
    for (const row of rows) game.inventory.find((held) => held.id === row.id).count = row.count;
    game.actions = [coinifyAction(world.count)];
    return rows;
}

/**
 * A batch the page receives.
 * @param {number} successes - How many of the three succeeded
 * @returns {Promise<void>}
 */
async function deliver(successes) {
    const rows = playBatch(successes);
    await coinifyHistoryTracker.handleActionCompleted(
        {
            type: 'action_completed',
            endCharacterAction: { ...coinifyAction(world.count), maxCount: 0 },
            endCharacterItems: rows,
        },
        { socket: game.socket }
    );
}

/** The page goes away: nothing in memory survives. */
function unloadPage() {
    game.closed = structuredClone(game.inventory);
    for (const tracker of [coinifyHistoryTracker, transmuteHistoryTracker]) {
        tracker.activeSession = null;
        tracker.isInitialized = false;
        tracker.itemCounts.reset();
        tracker.seededHrids = new Set();
        tracker.lastCurrentCount = null;
        tracker.trackedActionId = null;
    }
}

/**
 * A fresh page loads from the login snapshot and the tracker initializes.
 * @param {Object} tracker - The tracker under test
 * @returns {Promise<void>}
 */
async function loadPage(tracker) {
    tracker.isInitialized = false;
    tracker.initialize();
    await vi.waitFor(() => expect(tracker.activeSession).not.toBeNull());
}

beforeEach(() => {
    game.items = {
        [DONUT]: { name: 'Mooberry Donut', itemLevel: 20, sellPrice: 40, alchemyDetail: { bulkMultiplier: 1 } },
        [GEM]: {
            name: 'Amber',
            itemLevel: 30,
            alchemyDetail: { bulkMultiplier: 1, transmuteDropTable: [{ itemHrid: GEM }, { itemHrid: GARNET }] },
        },
    };
    Object.assign(world, { count: 0, donut: 1_248_631_860, coin: 13_116_900_123_473, prime: 97_815_973 });
    game.inventory = [stack(1, DONUT, world.donut), stack(9, COIN, world.coin), stack(6, PRIME, world.prime)];
    game.actions = [coinifyAction(0)];
    store.sessions = [];
    store.reading = null;
    game.login = null;
    unloadPage();
    coinifyHistoryTracker.characterId = 'char-1';
    transmuteHistoryTracker.characterId = 'char-1';
});

describe('coinify across a reload', () => {
    test('one row, with the batch that completed during the reload counted', async () => {
        await loadPage(coinifyHistoryTracker);

        // Before the reload: counts 3..18, sixteen successes
        for (const successes of [3, 3, 2, 3, 3, 2]) await deliver(successes);
        unloadPage();

        // During the reload the game plays 18→21 with nobody listening
        playBatch(3);

        // The new page starts from the snapshot at 21, then the run goes on to 51
        await loadPage(coinifyHistoryTracker);
        for (const successes of [3, 3, 3, 3, 3, 3, 3, 2, 2, 2]) await deliver(successes);

        expect(store.sessions).toHaveLength(1);
        const [session] = store.sessions;
        expect(session.totalAttempts).toBe(51);
        expect(session.totalSuccesses).toBe(46);
        expect(session.totalCoinsEarned).toBe(9200);
        expect(session.primeCatalystUsed).toBe(46);
        expect(session.catalystsUsed[PRIME]).toBe(46);
    });

    test('a reload with no batch in the gap resumes without adding anything', async () => {
        await loadPage(coinifyHistoryTracker);
        for (const successes of [3, 2]) await deliver(successes);
        unloadPage();

        await loadPage(coinifyHistoryTracker);
        await deliver(1);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(9);
        expect(store.sessions[0].totalSuccesses).toBe(6);
    });

    test('a different queue action for the same item starts a new session', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();

        game.actions = [coinifyAction(0, { id: ACTION_ID + 1 })];
        world.count = 0;
        await loadPage(coinifyHistoryTracker);

        expect(coinifyHistoryTracker.activeSession.totalAttempts).toBe(0);
        expect(coinifyHistoryTracker.activeSession.id).not.toBe(store.sessions[0].id);
    });

    test('a session last active too long ago is not resumed', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();

        // The tab was closed long enough for anything to have happened
        store.sessions[0].lastActivityTime -= MAX_RESUME_GAP_MS + 1000;
        playBatch(3);
        await loadPage(coinifyHistoryTracker);

        expect(coinifyHistoryTracker.activeSession.totalAttempts).toBe(0);
        expect(store.sessions[0].totalAttempts).toBe(3);
    });
});

describe('transmute across a reload', () => {
    test('the gap batch reads its outputs and self-returns against the stored point', async () => {
        game.inventory = [stack(11, GEM, 100), stack(12, GARNET, 0)];
        const action = (currentCount) => ({
            id: 77,
            actionHrid: TRANSMUTE,
            primaryItemHash: hash(GEM),
            secondaryItemHash: '',
            currentCount,
            isDone: false,
            ordinal: 1,
        });
        game.actions = [action(0)];
        await loadPage(transmuteHistoryTracker);

        // Three attempts: one garnet, one self-return, one failure
        game.inventory[0].count = 98;
        game.inventory[1].count = 1;
        game.actions = [action(3)];
        await transmuteHistoryTracker.handleActionCompleted(
            {
                type: 'action_completed',
                endCharacterAction: action(3),
                endCharacterItems: [stack(11, GEM, 98), stack(12, GARNET, 1)],
            },
            { socket: game.socket }
        );
        unloadPage();

        // During the reload: three attempts, two garnets and one self-return
        game.inventory[0].count = 96;
        game.inventory[1].count = 3;
        game.actions = [action(6)];
        await loadPage(transmuteHistoryTracker);

        const session = transmuteHistoryTracker.activeSession;
        expect(store.sessions).toHaveLength(1);
        expect(session.totalAttempts).toBe(6);
        expect(session.totalSuccesses).toBe(5);
        expect(session.results[GARNET].count).toBe(3);
        expect(session.results[GEM].count).toBe(2);
    });
});

const HOUR = 60 * 60 * 1000;

/**
 * The game was closed for a while: what the page stored is that much older, and the login message says when the
 * character went offline and came back.
 * @param {number} awayMs - How long ago the last message arrived
 * @param {number} [offlineAfterMs] - How long after that message the character went offline
 */
function comeBackAfter(awayMs, offlineAfterMs = 4000) {
    const now = Date.now();
    const [session] = store.sessions;
    session.startTime = now - awayMs - 60_000;
    session.lastActivityTime = now - awayMs;
    game.login = {
        character: { lastOfflineTime: new Date(now - awayMs + offlineAfterMs).toISOString() },
        currentTimestamp: new Date(now).toISOString(),
        // As sent: each changed stack at its total now, with its change since going offline
        offlineItems: game.inventory
            .map((row) => {
                const before = game.closed.find((held) => held.id === row.id)?.count ?? 0;
                return { ...row, offlineCount: row.count - before };
            })
            .filter((row) => row.offlineCount !== 0),
    };
}

describe('coinify after the game was closed for hours', () => {
    /** Three attempts recorded, then the page closes and the game plays two more batches */
    async function closeMidRun() {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();
        playBatch(2);
        playBatch(3);
    }

    test('the attempts made while it was closed are counted in the same session', async () => {
        await closeMidRun();
        comeBackAfter(8 * HOUR);
        await loadPage(coinifyHistoryTracker);
        await deliver(1);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(12);
        expect(store.sessions[0].totalSuccesses).toBe(9);
        expect(store.sessions[0].totalCoinsEarned).toBe(9 * COINS_PER_SUCCESS);
    });

    test('what the closed hours added is noted under the login that counted it, and only that', async () => {
        await closeMidRun();
        comeBackAfter(8 * HOUR);
        const { character, currentTimestamp } = game.login;
        await loadPage(coinifyHistoryTracker);
        await deliver(1);

        const gap = {
            from: Date.parse(character.lastOfflineTime),
            to: Date.parse(currentTimestamp),
            totalAttempts: 6,
            totalCoinsEarned: 5 * COINS_PER_SUCCESS,
            results: {},
            catalystsUsed: { [PRIME]: 5 },
        };
        expect(store.sessions[0].offlineGaps).toEqual([gap]);

        // Closed a second time: its own entry, holding only its own attempts
        unloadPage();
        playBatch(3);
        comeBackAfter(3 * HOUR);
        await loadPage(coinifyHistoryTracker);
        expect(store.sessions[0].offlineGaps).toHaveLength(2);
        expect(store.sessions[0].offlineGaps[1]).toMatchObject({ totalAttempts: 3, catalystsUsed: { [PRIME]: 3 } });
    });

    test.each([
        ['with successes', [3, 2, 3, 3]],
        ['that all failed', [0, 0]],
    ])('attempts made on another device before going offline, %s, are not noted as offline', async (_name, live) => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();
        // Eight minutes on a phone, one offline: short enough to resume without looking at the stacks
        for (const successes of live) playBatch(successes);
        game.closed = structuredClone(game.inventory);
        playBatch(2);
        comeBackAfter(9 * 60_000, 8 * 60_000);
        await loadPage(coinifyHistoryTracker);

        expect(store.sessions[0].totalAttempts).toBe(6 + 3 * live.length);
        expect(store.sessions[0].offlineGaps).toBeUndefined();
    });

    test('a plain reload notes nothing', async () => {
        await closeMidRun();
        await loadPage(coinifyHistoryTracker);
        expect(store.sessions[0].totalAttempts).toBe(9);
        expect(store.sessions[0].offlineGaps).toBeUndefined();
    });

    test('past the offline limit the run ends where the game stopped, and a new session goes on', async () => {
        await closeMidRun();
        comeBackAfter(25 * HOUR, 0);
        const back = Date.now();
        await loadPage(coinifyHistoryTracker);
        await deliver(1);

        const [closed, next] = store.sessions;
        expect(closed.totalAttempts).toBe(9);
        expect(closed.totalSuccesses).toBe(8);
        expect(Math.abs(back - 5 * HOUR - closed.lastActivityTime)).toBeLessThan(1000);
        expect(closed.resumePoint).toBeUndefined();
        expect(next.startTime).toBeGreaterThanOrEqual(back);
        expect(next.totalAttempts).toBe(3);
        expect(next.totalSuccesses).toBe(1);
    });

    test('a character that was online elsewhere since is not resumed', async () => {
        await closeMidRun();
        // Went offline three hours after this page last heard from it: played on another device until then
        comeBackAfter(8 * HOUR, 3 * HOUR);
        await loadPage(coinifyHistoryTracker);

        expect(coinifyHistoryTracker.activeSession.totalAttempts).toBe(0);
        expect(store.sessions[0].totalAttempts).toBe(3);
    });

    test('an offline stamp from before the session says nothing about the gap', async () => {
        await closeMidRun();
        comeBackAfter(8 * HOUR, -HOUR);
        await loadPage(coinifyHistoryTracker);

        expect(coinifyHistoryTracker.activeSession.totalAttempts).toBe(0);
    });
});

describe('coinify messages that arrive while the history is being read', () => {
    /** Deliver a batch the way the socket does: through the registered handler */
    function push(successes) {
        const rows = playBatch(successes);
        return coinifyHistoryTracker.handlers.actionCompleted(
            {
                type: 'action_completed',
                endCharacterAction: { ...coinifyAction(world.count), maxCount: 0 },
                endCharacterItems: rows,
            },
            { socket: game.socket }
        );
    }

    /** @returns {Function} Lets the read finish */
    function holdRead() {
        let finish;
        store.reading = new Promise((resolve) => {
            finish = resolve;
        });
        return () => {
            store.reading = null;
            finish();
        };
    }

    test('are counted once with the gap when the session resumes', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();
        playBatch(2);

        const finish = holdRead();
        coinifyHistoryTracker.initialize();
        const held = [push(3), push(1)];
        finish();
        await Promise.all(held);
        await push(2);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(15);
        expect(store.sessions[0].totalSuccesses).toBe(11);
        expect(store.sessions[0].totalCoinsEarned).toBe(11 * COINS_PER_SUCCESS);
    });

    test('are measured in full when nothing happened in the gap', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();

        const finish = holdRead();
        coinifyHistoryTracker.initialize();
        const held = push(2);
        finish();
        await held;

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(6);
        expect(store.sessions[0].totalSuccesses).toBe(5);
        expect(store.sessions[0].totalCoinsEarned).toBe(5 * COINS_PER_SUCCESS);
    });

    test('an action change and its first batch are each read at their own moment', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();
        playBatch(0);

        const finish = holdRead();
        coinifyHistoryTracker.initialize();
        // The next queued copy of the same item starts and completes a batch before the read ends
        world.count = 0;
        game.actions = [{ ...coinifyAction(0), id: ACTION_ID + 1 }];
        const changed = coinifyHistoryTracker.handlers.actionsUpdated({}, { socket: game.socket });
        const rows = playBatch(2);
        game.actions = [{ ...coinifyAction(world.count), id: ACTION_ID + 1 }];
        const completed = coinifyHistoryTracker.handlers.actionCompleted(
            { type: 'action_completed', endCharacterAction: game.actions[0], endCharacterItems: rows },
            { socket: game.socket }
        );
        finish();
        await Promise.all([changed, completed]);

        const total = (field) => store.sessions.reduce((sum, session) => sum + session[field], 0);
        expect(total('totalAttempts')).toBe(9);
        expect(total('totalSuccesses')).toBe(5);
    });

    test('coins collected from a listing during the read are not successes', async () => {
        await loadPage(coinifyHistoryTracker);
        await deliver(3);
        unloadPage();
        playBatch(0);

        const finish = holdRead();
        coinifyHistoryTracker.initialize();
        world.coin += 600;
        game.inventory.find((row) => row.itemHrid === COIN).count = world.coin;
        const collected = coinifyHistoryTracker.handlers.itemsUpdated(
            { endCharacterItems: [stack(9, COIN, world.coin)] },
            { socket: game.socket }
        );
        const held = push(1);
        finish();
        await Promise.all([collected, held]);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(9);
        expect(store.sessions[0].totalSuccesses).toBe(4);
        expect(store.sessions[0].totalCoinsEarned).toBe(4 * COINS_PER_SUCCESS);
    });

    test('are measured in full when there is nothing to resume', async () => {
        const finish = holdRead();
        coinifyHistoryTracker.initialize();
        const held = [push(3), push(1)];
        finish();
        await Promise.all(held);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(6);
        expect(store.sessions[0].totalSuccesses).toBe(4);
        expect(store.sessions[0].primeCatalystUsed).toBe(4);
    });
});

describe('transmute after a long close', () => {
    const action = (currentCount, id = 77) => ({
        id,
        actionHrid: TRANSMUTE,
        primaryItemHash: hash(GEM),
        secondaryItemHash: '',
        currentCount,
        isDone: false,
        ordinal: 1,
    });

    /** The inventory and queue move on to these totals */
    function play(currentCount, gem, garnet, id = 77) {
        game.inventory[0].count = gem;
        game.inventory[1].count = garnet;
        game.actions = [action(currentCount, id)];
    }

    /** The game moves on to these totals and the page hears of it */
    function push(currentCount, gem, garnet, id = 77) {
        play(currentCount, gem, garnet, id);
        const [gemRow, garnetRow] = game.inventory;
        return transmuteHistoryTracker.handlers.actionCompleted(
            {
                type: 'action_completed',
                endCharacterAction: action(currentCount, id),
                endCharacterItems: [stack(gemRow.id, GEM, gem), stack(garnetRow.id, GARNET, garnet)],
            },
            { socket: game.socket }
        );
    }

    /** A run of three attempts: one garnet, one self-return, one failure */
    async function startRun() {
        await loadPage(transmuteHistoryTracker);
        await push(3, 9998, 1);
    }

    /** @returns {Object} The session now open */
    const open = () => transmuteHistoryTracker.activeSession;

    beforeEach(() => {
        game.inventory = [stack(11, GEM, 10_000), stack(12, GARNET, 0)];
        game.actions = [action(0)];
    });

    test('a fresh run measures a message held during the read, self-returns included', async () => {
        transmuteHistoryTracker.initialize();
        await push(3, 9998, 1);

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(3);
        expect(store.sessions[0].totalSuccesses).toBe(2);
        expect(store.sessions[0].results[GEM].count).toBe(1);
    });

    test('the closed hours and a held batch land in the stored session', async () => {
        await startRun();
        unloadPage();
        // While closed: 300 attempts, 100 garnets, 50 self-returns
        play(303, 9748, 101);
        comeBackAfter(9 * HOUR);
        transmuteHistoryTracker.initialize();
        await push(306, 9746, 103);

        expect(open().totalAttempts).toBe(306);
        expect(open().results[GARNET].count).toBe(103);
        expect(open().results[GEM].count).toBe(52);
        expect(open().totalSuccesses).toBe(155);
        // The closed hours alone, without the batch before them or the one held during the read
        const [{ totalAttempts, results }] = open().offlineGaps;
        expect(totalAttempts).toBe(300);
        expect(results[GARNET].count).toBe(100);
        expect(results[GEM].count).toBe(50);
    });

    test('a listing collected while the history is read is not output', async () => {
        await startRun();
        unloadPage();
        play(6, 9996, 1);
        transmuteHistoryTracker.initialize();
        game.inventory[1].count = 401;
        const collected = transmuteHistoryTracker.handlers.itemsUpdated(
            { endCharacterItems: [stack(12, GARNET, 401)] },
            { socket: game.socket }
        );
        await Promise.all([collected, push(9, 9994, 402)]);

        expect(store.sessions).toHaveLength(1);
        expect(open().totalAttempts).toBe(9);
        expect(open().results[GARNET].count).toBe(2);
    });

    test('a run that leaves the front of the queue during the read keeps its gap and ends', async () => {
        await startRun();
        unloadPage();
        play(6, 9996, 2);
        transmuteHistoryTracker.initialize();
        game.actions = [];
        await transmuteHistoryTracker.handlers.actionsUpdated({}, { socket: game.socket });

        expect(store.sessions).toHaveLength(1);
        expect(store.sessions[0].totalAttempts).toBe(6);
        expect(open()).toBeNull();
    });

    test('a listing collected before closing is not read as output', async () => {
        await startRun();
        game.inventory[1].count = 401;
        transmuteHistoryTracker.handlers.itemsUpdated(
            { endCharacterItems: [stack(12, GARNET, 401)] },
            { socket: game.socket }
        );
        await vi.waitFor(() => expect(store.sessions[0].resumePoint.stacks[1].count).toBe(401));
        unloadPage();
        play(303, 9748, 501);
        comeBackAfter(9 * HOUR);
        await loadPage(transmuteHistoryTracker);

        expect(open().totalAttempts).toBe(303);
        expect(open().results[GARNET].count).toBe(101);
    });

    test('stacks that moved with nobody recording it refuse the gap', async () => {
        await startRun();
        // Traded within the minutes before going offline, on another device
        game.inventory[1].count = 401;
        unloadPage();
        play(303, 9748, 501);
        comeBackAfter(9 * HOUR);
        await loadPage(transmuteHistoryTracker);

        expect(open().totalAttempts).toBe(0);
        expect(store.sessions[0].totalAttempts).toBe(3);
    });

    test('minutes played elsewhere before going offline refuse the gap, though no stack moved', async () => {
        await startRun();
        unloadPage();
        // Another device put a fight in front before the next batch, then closed; the transmute came back after
        play(303, 9748, 501);
        comeBackAfter(9 * HOUR, 5 * 60 * 1000);
        await loadPage(transmuteHistoryTracker);

        expect(open().totalAttempts).toBe(0);
    });

    test('taking over from another device, with an old stamp and empty lists, refuses the gap', async () => {
        await startRun();
        unloadPage();
        play(303, 9748, 501);
        comeBackAfter(9 * HOUR);
        game.login.offlineItems = [];
        await loadPage(transmuteHistoryTracker);

        expect(open().totalAttempts).toBe(0);
    });

    test('a run something else was started in front of is not resumed when it comes back', async () => {
        await startRun();
        game.actions = [
            { id: 90, actionHrid: '/actions/combat/fly', ordinal: 0, currentCount: 0, isDone: false },
            { ...action(3), ordinal: 5 },
        ];
        await transmuteHistoryTracker.handlers.actionsUpdated();
        unloadPage();
        // The fight ran for hours, dropping garnets, then the transmute came back under its own id
        play(303, 9748, 501);
        comeBackAfter(9 * HOUR);
        await loadPage(transmuteHistoryTracker);

        expect(open().totalAttempts).toBe(0);
        expect(store.sessions[0].results[GARNET].count).toBe(1);
    });

    test('the next queued copy drops the point of the one before it', async () => {
        await startRun();
        game.actions = [action(0, 78), { ...action(3), ordinal: 5 }];
        await transmuteHistoryTracker.handlers.actionsUpdated();

        expect(store.sessions[0].resumePoint).toBeUndefined();
    });

    test('a lost connection keeps the point, so the same run carries on', async () => {
        await startRun();
        game.closed = structuredClone(game.inventory);
        await transmuteHistoryTracker.handlers.initCharacterData();
        play(303, 9748, 101);
        comeBackAfter(9 * HOUR);
        await transmuteHistoryTracker.handlers.characterInitialized();

        expect(open().totalAttempts).toBe(303);
        expect(open().results[GARNET].count).toBe(101);
    });

    test.each([
        ['turned off and on', () => transmuteHistoryTracker.disable()],
        ['switched character', () => transmuteHistoryTracker.handlers.characterSwitched({ newId: 'char-2' })],
    ])('a read still going when the tracker is %s starts nothing for the old character', async (_name, leave) => {
        let finish;
        store.reading = new Promise((resolve) => {
            finish = resolve;
        });
        transmuteHistoryTracker.initialize();
        const held = push(3, 9998, 1);
        await leave();

        game.inventory = [stack(511, GEM, 7000), stack(512, GARNET, 5000)];
        game.actions = [action(50, 99)];
        if (transmuteHistoryTracker.isInitialized) transmuteHistoryTracker.handlers.characterInitialized();
        else transmuteHistoryTracker.initialize();
        store.reading = null;
        finish();
        await held;
        await vi.waitFor(() => expect(open()).not.toBeNull());
        await push(53, 6997, 5001, 99);

        expect(open().totalAttempts).toBe(3);
        expect(open().results[GARNET].count).toBe(1);
        expect(store.sessions).toHaveLength(1);
    });

    test('a held message keeps its own counts when the next one changes the stack', async () => {
        game.inventory = [stack(11, GEM, 10_000)];
        let finish;
        store.reading = new Promise((resolve) => {
            finish = resolve;
        });
        transmuteHistoryTracker.initialize();

        // dataManager files a new stack's own row, then counts it up in place
        const garnet = stack(12, GARNET, 1);
        const send = (count, rows) =>
            transmuteHistoryTracker.handlers.actionCompleted(
                { type: 'action_completed', endCharacterAction: action(count), endCharacterItems: rows },
                { socket: game.socket }
            );
        const first = send(1, [stack(11, GEM, 9999), garnet]);
        garnet.count = 2;
        const second = send(2, [stack(11, GEM, 9998), stack(12, GARNET, 2)]);
        finish();
        await Promise.all([first, second]);

        expect(open().totalAttempts).toBe(2);
        expect(open().results[GARNET].count).toBe(2);
    });
});
