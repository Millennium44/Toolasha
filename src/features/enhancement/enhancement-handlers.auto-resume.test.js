/**
 * Auto-resume, end to end through the real tracker and session code: a run that stopped short of
 * its target, followed by a new run of the same item, target and protection that starts at exactly
 * the level the last one ended at, continues the old session instead of opening a new one.
 *
 * The messages are shaped as the game sends them: the queue row (actions_updated) carries the
 * item hash with the level the run starts from, and each action_completed carries the level the
 * attempt ended at.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({
    handlers: {},
    actions: [],
    settings: { enhancementTracker: true, enhancementTracker_autoResume: true },
    prediction: null,
    /** What a level of the item trades at, once the market is loaded */
    market: null,
}));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            state.handlers[type] = fn;
        },
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: (key) => state.settings[key] } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/holy_spatula': {
                    name: 'Holy Spatula',
                    enhancementCosts: [
                        { itemHrid: '/items/holy_cheese', count: 6 },
                        { itemHrid: '/items/coin', count: 1500 },
                    ],
                },
                '/items/mirror_of_protection': { name: 'Mirror of Protection', sellPrice: 1250 },
                '/items/holy_brush': { name: 'Holy Brush', sellPrice: 700 },
            },
        }),
        getCurrentActions: () => state.actions,
        getCurrentCharacterId: () => 'c1',
        characterData: { character: { id: 'c1' } },
        on: (type, fn) => {
            state.handlers[type] = fn;
        },
        off: () => {},
    },
}));
vi.mock('./enhancement-storage.js', () => ({
    loadSessions: async () => ({}),
    loadCurrentSessionId: async () => null,
    sessionsLoaded: () => true,
    saveSessions: async () => {},
    saveCurrentSessionId: async () => {},
}));
vi.mock('../insights/enhancement-calibration.js', () => ({ default: { recordCompletion: async () => {} } }));
// A protection with no market quote is unpriced (0), so the brush the per-item test swaps in is quoted
vi.mock('../../api/marketplace.js', () => ({
    default: {
        isLoaded: () => state.market !== null,
        getPriceTimestamp: () => Date.now(),
        getPrice: (hrid, level) =>
            hrid === '/items/holy_brush' ? { ask: 700, bid: 650 } : (state.market?.[level] ?? null),
    },
}));
vi.mock('../../utils/ironcow-valuation.js', () => ({ ironCowBook: () => null, getIronCowValue: () => null }));
vi.mock('./enhancement-xp.js', () => ({
    calculateSuccessXP: () => 10,
    calculateFailureXP: () => 1,
    calculateAdjustedAttemptCount: () => 1,
    calculateEnhancementPredictions: () => state.prediction,
}));
vi.mock('./tooltip-enhancement.js', () => ({ getEnhancementMaterialPrice: () => 0 }));
vi.mock('../../utils/enhancement-input-pricing.js', () => {
    const answer = (quote) => {
        const price = quote?.ask > 0 ? quote.ask : quote?.bid > 0 ? quote.bid : 0;
        return price > 0
            ? { price, unpriced: false, estimated: false }
            : { price: null, unpriced: true, estimated: false };
    };
    const book = (hrid) => (hrid === '/items/holy_brush' ? { ask: 700, bid: 650 } : null);
    return {
        priceAtLevel: (hrid) => answer(book(hrid)),
        priceGuarded: (hrid) => answer(book(hrid)),
        priceMirror: () => answer(null),
        priceMaterial: (hrid) => answer(book(hrid)),
    };
});
vi.mock('./enhancement-ui.js', () => ({ default: { switchToSession: () => {}, scheduleUpdate: () => {} } }));

const { setupEnhancementHandlers, cleanupEnhancementHandlers } = await import('./enhancement-handlers.js');
const { default: tracker } = await import('./enhancement-tracker.js');
const { savedSalePrices } = await import('./enhancement-sale-prices.js');
const { getSessionDuration, getCurrentLegCounters, SessionState } = await import('./enhancement-session.js');

const SPATULA = '/items/holy_spatula';
const hash = (level) => `30404::/item_locations/inventory::${SPATULA}::${level}`;

/** The enhance row as the queue holds it */
const row = (id, level, currentCount, extra = {}) => ({
    id,
    actionHrid: '/actions/enhancing/enhance',
    isDone: false,
    ordinal: 1,
    currentCount,
    primaryItemHash: hash(level),
    secondaryItemHash: '30404::/item_locations/inventory::/items/mirror_of_protection::0',
    enhancingMaxLevel: 8,
    enhancingProtectionMinLevel: 5,
    ...extra,
});

/** A new run comes to the front of the queue */
async function queueRun(action) {
    state.actions = [action];
    await state.handlers.actions_updated({ endCharacterActions: [action] });
}

/** The running row is gone: stopped, or out of materials */
async function stopRun(action) {
    state.actions = [];
    await state.handlers.actions_updated({ endCharacterActions: [{ ...action, isDone: true }] });
}

/** One attempt on the running action, ending at `level` */
async function attempt(action, level, currentCount) {
    const done = { ...action, currentCount, primaryItemHash: hash(level) };
    state.actions = [done];
    await state.handlers.action_completed({ endCharacterAction: done });
}

let now;
const advance = (ms) => {
    now += ms;
    vi.setSystemTime(now);
};

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    now = Date.UTC(2026, 9, 6, 12, 0, 0);
    vi.setSystemTime(now);
    state.handlers = {};
    state.actions = [];
    state.prediction = null;
    state.market = null;
    state.settings = { enhancementTracker: true, enhancementTracker_autoResume: true };
    tracker.isInitialized = false;
    tracker.sessions = {};
    tracker.currentSessionId = null;
    tracker.pendingSessionStart = false;
    await tracker.initialize();
    setupEnhancementHandlers();
});

afterEach(() => {
    cleanupEnhancementHandlers();
    vi.useRealTimers();
});

/** Session #7: +0 → +4 → +3 (protected failure), then the run stops. Ends at +3. */
async function firstRunEndingAtThree() {
    const a1 = row('a1', 0, 0);
    await queueRun(a1);
    let level = 0;
    for (let count = 1; count <= 4; count++) {
        advance(10_000);
        level += 1;
        await attempt(a1, level, count);
    }
    advance(10_000);
    await attempt(a1, 3, 5);
    advance(60_000);
    await stopRun(a1);
    const [session] = Object.values(tracker.sessions);
    return session;
}

describe('the sale prices a run saves', () => {
    test('one at its start, one with each attempt, and the first one stays when it is picked up again', async () => {
        state.market = { 0: { ask: 100, bid: 90 }, 3: { ask: 300, bid: null } };
        const session = await firstRunEndingAtThree();
        const start = { level: 0, at: Date.UTC(2026, 9, 6, 12, 0, 10), ask: 100, bid: 90 };
        const end = { level: 3, at: Date.UTC(2026, 9, 6, 12, 0, 50), ask: 300, bid: null };
        // As of the last attempt, not of the minute later the run was closed
        expect(session.salePrices).toEqual({ start, end });

        advance(600_000);
        state.market = { 0: { ask: 1, bid: 1 }, 4: null };
        const a2 = row('a2', 3, 0);
        await queueRun(a2);
        await attempt(a2, 4, 1);
        // Nobody buys or sells a +4: said as such, never 0
        expect(session.salePrices).toEqual({ start, end: { level: 4, at: now, ask: null, bid: null } });
        expect(savedSalePrices(session)).toEqual(session.salePrices);

        // Market gone (a failed load): the price of an earlier attempt is not this one's
        state.market = null;
        advance(120_000);
        await attempt(a2, 4, 2);
        expect(savedSalePrices(session)).toBeNull();
    });

    test('an attempt with no known start saves one too, and a run going on from before has no start', async () => {
        state.market = { 5: { ask: 500, bid: 450 } };
        const first = await firstRunEndingAtThree();
        delete first.salePrices;
        const a2 = row('a2', 3, 0);
        await queueRun(a2);
        await attempt(a2, 4, 1);
        // Two attempts unseen: the next is not scored, but where the item stands is known
        await attempt(a2, 5, 4);
        expect(first).toMatchObject({ currentLevel: 5, gapAttempts: 2 });
        expect(first.salePrices).toMatchObject({ start: null, end: { level: 5, ask: 500, bid: 450 } });
        expect(savedSalePrices(first)).toBeNull();
    });
});

describe('auto-resume', () => {
    test('a new run starting exactly where the last one ended continues it', async () => {
        const first = await firstRunEndingAtThree();
        expect(first.state).toBe(SessionState.COMPLETED);
        expect(first.currentLevel).toBe(3);
        expect(first.totalAttempts).toBe(5);
        // The run's configured protection item, read off the action, whether or not one was used
        expect(first.lastAttempt.protectionItemHrid).toBe('/items/mirror_of_protection');
        const activeBefore = getSessionDuration(first);

        // Ten minutes away, then a new queue action for the same spatula at +3
        advance(600_000);
        const a2 = row('a2', 3, 0);
        await queueRun(a2);
        advance(10_000);
        await attempt(a2, 4, 1);

        const sessions = Object.values(tracker.sessions);
        expect(sessions).toHaveLength(1);
        const resumed = sessions[0];
        expect(resumed.id).toBe(first.id);
        expect(tracker.currentSessionId).toBe(first.id);
        expect(resumed.state).toBe(SessionState.TRACKING);
        expect(resumed.endTime).toBeNull();
        expect(resumed.totalAttempts).toBe(6);
        // Scored from the queue row's level, the one the session ended at (+3 had one success before)
        expect(resumed.attemptsPerLevel[3].success).toBe(2);
        expect(resumed.attemptsPerLevel[4].fail).toBe(1);
        expect(resumed.currentLevel).toBe(4);
        // The ten minutes away are not enhancing time; the first resumed attempt's own ten seconds,
        // from the queue row to the result, are
        expect(getSessionDuration(resumed)).toBe(activeBefore + 10);
        advance(10_000);
        await attempt(a2, 5, 2);
        expect(getSessionDuration(resumed)).toBe(activeBefore + 20);
    });

    test('a new run first seen several attempts in is not resumed, even at the ended level', async () => {
        // The page comes up on run a2 already five attempts in, its copy back at +3: that +3 is
        // where the sixth attempt starts, not where the run started
        const first = await firstRunEndingAtThree();
        advance(600_000);
        const a2 = row('a2', 3, 5);
        await queueRun(a2);
        advance(10_000);
        await attempt(a2, 4, 6);

        expect(Object.keys(tracker.sessions)).toHaveLength(2);
        expect(first.state).toBe(SessionState.COMPLETED);
        expect(first.totalAttempts).toBe(5);
        expect(tracker.currentSessionId).not.toBe(first.id);
    });

    test('the same pickup through the login snapshot is not resumed either', async () => {
        const first = await firstRunEndingAtThree();
        advance(600_000);
        // A reload: the handlers come up with a2 already running, five attempts in
        cleanupEnhancementHandlers();
        state.actions = [row('a2', 3, 5)];
        setupEnhancementHandlers();
        advance(10_000);
        await attempt(row('a2', 3, 5), 4, 6);

        expect(Object.keys(tracker.sessions)).toHaveLength(2);
        expect(first.totalAttempts).toBe(5);
    });

    test('a run starting at a different level starts a new session', async () => {
        const first = await firstRunEndingAtThree();
        advance(600_000);
        const a2 = row('a2', 0, 0);
        await queueRun(a2);
        advance(10_000);
        await attempt(a2, 1, 1);

        expect(Object.keys(tracker.sessions)).toHaveLength(2);
        expect(first.state).toBe(SessionState.COMPLETED);
        expect(tracker.currentSessionId).not.toBe(first.id);
    });

    test('a different target or protection starts a new session', async () => {
        await firstRunEndingAtThree();
        advance(600_000);
        const a2 = row('a2', 3, 0, { enhancingMaxLevel: 10 });
        await queueRun(a2);
        advance(10_000);
        await attempt(a2, 4, 1);
        expect(Object.keys(tracker.sessions)).toHaveLength(2);

        advance(60_000);
        await stopRun(a2);
        advance(600_000);
        const a3 = row('a3', 4, 0, { enhancingMaxLevel: 10, enhancingProtectionMinLevel: 6 });
        await queueRun(a3);
        advance(10_000);
        await attempt(a3, 5, 1);
        expect(Object.keys(tracker.sessions)).toHaveLength(3);
    });

    describe('a run that loads a different protection item', () => {
        const BRUSH = '/items/holy_brush';
        const brushRow = (id, level, count, extra = {}) =>
            row(id, level, count, { secondaryItemHash: `30404::/item_locations/inventory::${BRUSH}::0`, ...extra });

        /** From the +3 the first run ended at: up to +5, then a protected failure back to +4 */
        async function secondRunWithBrush() {
            advance(600_000);
            const a2 = brushRow('a2', 3, 0);
            await queueRun(a2);
            advance(10_000);
            await attempt(a2, 4, 1);
            advance(10_000);
            await attempt(a2, 5, 2);
            advance(10_000);
            await attempt(a2, 4, 3);
            return a2;
        }

        test('continues the session, which then keeps the protection per item', async () => {
            const first = await firstRunEndingAtThree();
            const mirrorsBefore = first.protectionCount;
            await secondRunWithBrush();

            expect(Object.keys(tracker.sessions)).toHaveLength(1);
            expect(tracker.currentSessionId).toBe(first.id);
            expect(first.totalAttempts).toBe(8);
            expect(first.protectionBreakdown['/items/mirror_of_protection'].count).toBe(mirrorsBefore);
            expect(first.protectionBreakdown[BRUSH]).toEqual({ count: 1, totalCost: 700 });
            expect(first.protectionCount).toBe(mirrorsBefore + 1);
            expect(first.lastAttempt.protectionItemHrid).toBe(BRUSH);
        });

        test('is a new session with the combine setting off, while same-item auto-resume still works', async () => {
            state.settings.enhancementTracker_autoCombine = false;
            const first = await firstRunEndingAtThree();
            await secondRunWithBrush();
            expect(Object.keys(tracker.sessions)).toHaveLength(2);
            expect(first.totalAttempts).toBe(5);
        });

        test('is a new session when the auto-resume setting is off, whatever the combine setting says', async () => {
            state.settings.enhancementTracker_autoResume = false;
            state.settings.enhancementTracker_autoCombine = true;
            await firstRunEndingAtThree();
            await secondRunWithBrush();
            expect(Object.keys(tracker.sessions)).toHaveLength(2);
        });

        test('is a new session when the protect-from level or target differs', async () => {
            await firstRunEndingAtThree();
            advance(600_000);
            const a2 = brushRow('a2', 3, 0, { enhancingProtectionMinLevel: 6 });
            await queueRun(a2);
            advance(10_000);
            await attempt(a2, 4, 1);
            expect(Object.keys(tracker.sessions)).toHaveLength(2);
        });
    });

    test('with the setting off (the default), every new run is its own session', async () => {
        state.settings.enhancementTracker_autoResume = false;
        await firstRunEndingAtThree();
        advance(600_000);
        const a2 = row('a2', 3, 0);
        await queueRun(a2);
        advance(10_000);
        await attempt(a2, 4, 1);
        expect(Object.keys(tracker.sessions)).toHaveLength(2);
    });

    test('single-attempt runs resumed back to back stay one predicted leg, with all their time', async () => {
        // The prediction for +0 → +8, the same each time the stats are read
        const prediction = { expectedAttempts: 2, expectedAttemptsExact: 1.88, expectedProtections: 0 };
        state.prediction = prediction;

        // Run 1: one attempt, a failure at +0
        const a1 = row('a1', 0, 0, { enhancingMaxLevel: 1 });
        await queueRun(a1);
        advance(3_000);
        await attempt(a1, 0, 1);
        advance(1_000);
        await stopRun(a1);
        const [session] = Object.values(tracker.sessions);
        expect(session.predictions).toEqual(prediction);

        // Runs 2 and 3 pick it up at +0: a failure, then the success
        for (const [id, level] of [
            ['a2', 0],
            ['a3', 1],
        ]) {
            advance(60_000);
            const next = row(id, 0, 0, { enhancingMaxLevel: 1 });
            await queueRun(next);
            advance(3_000);
            await attempt(next, level, 1);
            if (level === 0) {
                advance(1_000);
                await stopRun(next);
            }
        }

        expect(Object.keys(tracker.sessions)).toHaveLength(1);
        expect(session.totalAttempts).toBe(3);
        // One leg: the prediction is kept and none is banked, so the whole run is read against it
        expect(session.predictions).toEqual(prediction);
        expect(session.legPredictions).toBeUndefined();
        expect(getCurrentLegCounters(session).attempts).toBe(3);
        // 1 s (run 1 ended a second after its attempt) + 3 s + 1 s (run 2) + 3 s (run 3, still
        // running); the minutes between runs are not counted
        expect(getSessionDuration(session)).toBe(8);
    });

    test('a resumed run under changed stats is a new leg with its own prediction', async () => {
        state.prediction = { expectedAttempts: 2, expectedAttemptsExact: 1.88, expectedProtections: 0 };
        const a1 = row('a1', 0, 0, { enhancingMaxLevel: 1 });
        await queueRun(a1);
        advance(3_000);
        await attempt(a1, 0, 1);
        advance(1_000);
        await stopRun(a1);
        const [session] = Object.values(tracker.sessions);

        state.prediction = { expectedAttempts: 3, expectedAttemptsExact: 2.5, expectedProtections: 0 };
        advance(60_000);
        const a2 = row('a2', 0, 0, { enhancingMaxLevel: 1 });
        await queueRun(a2);
        advance(3_000);
        await attempt(a2, 0, 1);

        expect(session.legPredictions).toHaveLength(1);
        expect(session.predictions.expectedAttempts).toBe(3);
        expect(getCurrentLegCounters(session).attempts).toBe(1);
    });
});
