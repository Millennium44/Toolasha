/**
 * Enhancing attempts made while no page was open, end to end: the login's item changes go into the Offline
 * row whole (materials, protections and the enhanced item's own level change), so the Enhancing row must
 * not count that stretch again. The real handlers, tracker and session code record the run; the real
 * offline valuation and `attributeGoldSources` read it back.
 *
 * The offline item rows and the two login times are as the test server sent them on 2026-12-25 (Cheese
 * Brush, higher target, no protection). The queue row (id, counts, hash) is built in the game's shape.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const BRUSH = '/items/cheese_brush';
const MIRROR = '/items/mirror_of_protection';

const state = vi.hoisted(() => ({ handlers: {}, actions: [], characterData: null, prices: {}, noPrice: new Set() }));
const priceOf = vi.hoisted(() => (hrid, level = 0) => {
    const key = `${hrid}:${level || 0}`;
    return state.noPrice.has(key) ? null : (state.prices[key] ?? null);
});

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, fn) => {
            state.handlers[type] = fn;
        },
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: (key) => key === 'enhancementTracker' } }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/cheese_brush': {
                    name: 'Cheese Brush',
                    // 7 attempts took 21 cheese, 14 logs and 84 coins
                    enhancementCosts: [
                        { itemHrid: '/items/cheese', count: 3 },
                        { itemHrid: '/items/log', count: 2 },
                        { itemHrid: '/items/coin', count: 12 },
                    ],
                },
            },
        }),
        getItemDetails: () => ({ isTradable: true }),
        getCurrentActions: () => state.actions,
        getCurrentCharacterId: () => '32326',
        get characterData() {
            return state.characterData;
        },
        on: (type, fn) => {
            state.handlers[type] = fn;
        },
        off: () => {},
    },
}));
vi.mock('../enhancement/enhancement-storage.js', () => ({
    loadSessions: async () => ({}),
    loadCurrentSessionId: async () => null,
    sessionsLoaded: () => true,
    saveSessions: async () => {},
    saveCurrentSessionId: async () => {},
}));
vi.mock('../insights/enhancement-calibration.js', () => ({ default: { recordCompletion: async () => {} } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => null } }));
vi.mock('../../utils/ironcow-valuation.js', async (importOriginal) => ({
    ...(await importOriginal()),
    ironCowBook: () => null,
}));
vi.mock('../enhancement/enhancement-xp.js', () => ({
    calculateSuccessXP: () => 10,
    calculateFailureXP: () => 1,
    calculateAdjustedAttemptCount: () => 1,
    calculateEnhancementPredictions: () => null,
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({
    getEnhancementMaterialPrice: (hrid) => priceOf(hrid) ?? 0,
}));
vi.mock('../../utils/enhancement-input-pricing.js', () => {
    const answer = (price) => ({ price, unpriced: price === null, estimated: false });
    return {
        priceAtLevel: (hrid, level) => answer(priceOf(hrid, level)),
        priceGuarded: (hrid) => answer(priceOf(hrid)),
        priceMirror: () => answer(null),
        priceMaterial: (hrid) => answer(priceOf(hrid)),
    };
});
vi.mock('../enhancement/enhancement-ui.js', () => ({
    default: { switchToSession: () => {}, scheduleUpdate: () => {} },
}));
vi.mock('../tasks/task-profit-calculator.js', () => ({ calculateTaskTokenValue: () => ({ error: 'none' }) }));
// Untaxed on both sides, so the rows can be summed against the items exactly
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => {
    const resolve = (hrid, level) => {
        const value = hrid === '/items/coin' ? 1 : priceOf(hrid, level);
        return value === null ? null : { value, source: 'market', needsTax: false };
    };
    return {
        ...(await importOriginal()),
        expectedValueCalculator: () => ({ resolveSellSideValue: resolve, resolveBuySideValue: resolve }),
    };
});

const { setupEnhancementHandlers, cleanupEnhancementHandlers } = await import('../enhancement/enhancement-handlers.js');
const { default: tracker } = await import('../enhancement/enhancement-tracker.js');
const { extendSession, foldSessions, finalizeSession, getOfflineGaps, planSessionMerge } =
    await import('../enhancement/enhancement-session.js');
const { calculateOfflineEconomics } = await import('../../utils/offline-economics-calculator.js');
const { attributeGoldSources, localDayId, dayStart } = await import('./gold-sources.js');

/** What one attempt's cheese, logs and coins cost */
const ATTEMPT = 3 * 100 + 2 * 10 + 12;

/** The item rows the server sent, as captured */
const CAPTURED_ITEMS = [
    { itemHrid: '/items/cheese', enhancementLevel: 0, count: 111, offlineCount: -21 },
    { itemHrid: BRUSH, enhancementLevel: 2, count: 0, offlineCount: -1 },
    { itemHrid: BRUSH, enhancementLevel: 0, count: 1, offlineCount: 1 },
    { itemHrid: '/items/coin', enhancementLevel: 0, count: 17698881, offlineCount: -84 },
    { itemHrid: '/items/log', enhancementLevel: 0, count: 5483, offlineCount: -14 },
];
const CAPTURED_OFFLINE = '2026-12-25T04:04:59.7Z';
const CAPTURED_LOGIN = '2026-12-25T04:05:39.4Z';

/** Offline item rows for a gap of `attempts` that took the brush from one level to another */
const offlineRows = (attempts, from, to, extra = []) => [
    { itemHrid: '/items/cheese', enhancementLevel: 0, count: 500, offlineCount: -3 * attempts },
    { itemHrid: '/items/log', enhancementLevel: 0, count: 500, offlineCount: -2 * attempts },
    { itemHrid: '/items/coin', enhancementLevel: 0, count: 90000, offlineCount: -12 * attempts },
    ...(from === to
        ? []
        : [
              { itemHrid: BRUSH, enhancementLevel: from, count: 0, offlineCount: -1 },
              { itemHrid: BRUSH, enhancementLevel: to, count: 1, offlineCount: 1 },
          ]),
    ...extra,
];

let protectFrom;
const row = (level, currentCount, id = 'a1') => ({
    id,
    actionHrid: '/actions/enhancing/enhance',
    isDone: false,
    ordinal: 1,
    currentCount,
    primaryItemHash: `32326::/item_locations/inventory::${BRUSH}::${level}`,
    secondaryItemHash: protectFrom ? `32326::/item_locations/inventory::${MIRROR}::0` : '',
    enhancingMaxLevel: 10,
    enhancingProtectionMinLevel: protectFrom,
});

const at = (time) => vi.setSystemTime(typeof time === 'string' ? Date.parse(time) : time);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function startRun(level, currentCount = 0) {
    state.actions = [row(level, currentCount)];
    await state.handlers.actions_updated({ endCharacterActions: state.actions });
}

async function live(level, currentCount) {
    state.actions = [row(level, currentCount)];
    await state.handlers.action_completed({ endCharacterAction: state.actions[0] });
}

/** Every login the page has made, which the Offline row booked */
let logins;

/**
 * The page is closed at `offline` and comes back at `online` to this queue row.
 * @param {Object} login - `{ offline, online, items, action, running }`; `running`: the queue row by the time
 *   the tracker starts, when an attempt has finished since the login. `samePage`: only the connection dropped.
 *   `unseen`: the tracker is off
 */
async function reload({ offline, online, items, action, running = action, samePage = false, unseen = false }) {
    if (!samePage) cleanupEnhancementHandlers();
    at(online);
    state.characterData = {
        character: { id: '32326', lastOfflineTime: new Date(offline).toISOString() },
        currentTimestamp: new Date(online).toISOString(),
        offlineItems: items,
        characterActions: action ? [action] : [],
    };
    state.actions = running ? [running] : [];
    if (samePage) state.handlers.character_initialized?.(state.characterData);
    else if (!unseen) setupEnhancementHandlers();
    await settle();
    const { lastOfflineTime } = state.characterData.character;
    const { currentTimestamp } = state.characterData;
    logins.push({
        offline: Date.parse(lastOfflineTime),
        online: Date.parse(currentTimestamp),
        id: `${lastOfflineTime}|${currentTimestamp}`,
        items,
        // Valued at the login and kept, as the recorder does
        economics: calculateOfflineEconomics({ offlineItems: items, lastOfflineTime, currentTimestamp }),
    });
}

const session = () => Object.values(tracker.sessions)[0];
const value = (level) => priceOf(BRUSH, level);

/** The two rows over the days these tests run on; `booked: false` is a login the Offline row never recorded */
function rows({ booked = true, levels = true, sessions = Object.values(tracker.sessions), days = null } = {}) {
    const recorded = booked ? logins.filter((login) => login.items.length > 0) : [];
    const result = attributeGoldSources({
        from: Date.parse('2026-12-23T00:00:00Z'),
        to: Date.parse('2026-12-28T00:00:00Z'),
        price: priceOf,
        marketTax: 0,
        actionType: () => null,
        series: [],
        // Stored and read back, as the panel gets them
        enhancementSessions: structuredClone(sessions),
        combatLootDays: recorded.map(({ offline, online }) => ({
            d: localDayId(online),
            offline: [[offline, online]],
        })),
        productionDays: recorded.map(({ online, id, economics }) => ({
            d: localDayId(online),
            offlineProfit: economics.profit,
            offlineSessions: { [id]: economics.profit },
            ...(levels ? { offlineLevels: { [id]: economics.countedLevels } } : {}),
        })),
    });
    if (days) return result.days.map((day) => [day.day, day.sources.enhancement]).filter(([, amount]) => amount !== 0);
    const { enhancement, offline } = result.totals.sources;
    return {
        enhancing: enhancement,
        offline,
        both: enhancement + offline,
        unvalued: result.unpricedEnhancementSessions + result.partlyPricedEnhancementSessions,
    };
}

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at('2026-12-25T04:00:00Z');
    protectFrom = 0;
    logins = [];
    state.handlers = {};
    state.actions = [];
    state.characterData = null;
    state.noPrice = new Set();
    state.prices = {
        '/items/cheese:0': 100,
        '/items/log:0': 10,
        [`${MIRROR}:0`]: 700,
        [`${BRUSH}:0`]: 1000,
        [`${BRUSH}:1`]: 1200,
        [`${BRUSH}:2`]: 1500,
        [`${BRUSH}:3`]: 2200,
        [`${BRUSH}:4`]: 4000,
        [`${BRUSH}:5`]: 9000,
    };
    Object.assign(tracker, {
        isInitialized: false,
        sessions: {},
        currentSessionId: null,
        pendingSessionStart: false,
    });
    await tracker.initialize();
    setupEnhancementHandlers();
});

afterEach(() => {
    cleanupEnhancementHandlers();
    vi.useRealTimers();
});

/** +0 → +1 → +2 with the page open, then the captured reload: seven attempts that leave it at +0 */
async function capturedReload() {
    await startRun(0);
    await live(1, 1);
    at('2026-12-25T04:04:50Z');
    await live(2, 2);
    await reload({
        offline: CAPTURED_OFFLINE,
        online: CAPTURED_LOGIN,
        items: CAPTURED_ITEMS,
        action: row(0, 9),
    });
}

describe('enhancing attempts made while the page was closed', () => {
    test('the captured login: its seven attempts and level change are the Offline row’s alone', async () => {
        await capturedReload();
        const offline = value(0) - value(2) - 7 * ATTEMPT;
        // Before anything lands live, and after
        expect(rows()).toMatchObject({ enhancing: value(2) - value(0) - 2 * ATTEMPT, offline });

        at('2026-12-25T04:06:00Z');
        await live(1, 10);
        expect(session().totalAttempts).toBe(3);
        expect(rows()).toEqual({
            enhancing: value(2) - value(0) + (value(1) - value(0)) - 3 * ATTEMPT,
            offline,
            // Everything that moved: +0 to +1 for ten attempts
            both: value(1) - value(0) - 10 * ATTEMPT,
            unvalued: 0,
        });
    });

    test('a level with no price is left out of the Offline row whole and stays with the run', async () => {
        state.noPrice.add(`${BRUSH}:2`);
        await capturedReload();
        await live(1, 10);
        expect(rows()).toEqual({
            enhancing: value(1) - value(0) - 3 * ATTEMPT,
            offline: -7 * ATTEMPT,
            both: value(1) - value(0) - 10 * ATTEMPT,
            unvalued: 0,
        });
    });

    describe('a level that gained or lost its price since the login', () => {
        const everything = () => value(1) - value(0) - 10 * ATTEMPT;

        test('unpriced then and priced now: the run keeps the change the Offline row left out', async () => {
            state.noPrice.add(`${BRUSH}:2`);
            await capturedReload();
            await live(1, 10);
            state.noPrice.clear();
            expect(rows().both).toBe(everything());
            // A login recorded before the levels were kept is read at today's prices
            expect(rows({ levels: false }).both).toBe(everything() + value(2) - value(0));
        });

        test('priced then and unpriced now: the run gives up what the Offline row counted', async () => {
            await capturedReload();
            await live(1, 10);
            const both = everything();
            state.noPrice.add(`${BRUSH}:2`);
            expect(rows()).toMatchObject({ both, unvalued: 0 });
            const old = structuredClone(session());
            old.pastActiveSpans = [{ start: old.startTime - 7200_000, end: old.startTime - 3600_000 }];
            expect(rows({ sessions: [old] }).both).toBeCloseTo(both, 6);
        });
    });

    test('a quick refresh with no offline items after it changes nothing', async () => {
        await capturedReload();
        const before = rows();
        await reload({
            offline: CAPTURED_OFFLINE,
            online: '2026-12-25T04:07:19Z',
            items: [],
            action: row(0, 9),
        });
        expect(getOfflineGaps(session())).toHaveLength(1);
        expect(rows()).toEqual(before);
    });

    test('one attempt in the gap, which the tracker scores and charges itself', async () => {
        await startRun(0);
        await live(1, 1);
        await reload({
            offline: '2026-12-25T04:10:00Z',
            online: '2026-12-25T04:10:30Z',
            items: offlineRows(1, 1, 2),
            action: row(2, 2),
        });
        expect(session().totalAttempts).toBe(2);
        expect(rows().both).toBe(value(2) - value(0) - 2 * ATTEMPT);
        await live(3, 3);
        expect(rows()).toMatchObject({ both: value(3) - value(0) - 3 * ATTEMPT, unvalued: 0 });
    });

    test.each([
        ['used', [{ itemHrid: MIRROR, enhancementLevel: 0, count: 4, offlineCount: -1 }], 700],
        ['kept', [], 0],
    ])('one protected failure in the gap, protection %s', async (_, extra, spent) => {
        protectFrom = 2;
        await startRun(0);
        await live(2, 1);
        await live(3, 2);
        await reload({
            offline: '2026-12-25T04:10:00Z',
            online: '2026-12-25T04:10:30Z',
            items: offlineRows(1, 3, 2, extra),
            action: row(2, 3),
        });
        // The tracker cannot see whether the protection was kept and charges it; the items say
        expect(session().protectionCount).toBe(1);
        await live(3, 4);
        expect(rows().both).toBe(value(3) - value(0) - 4 * ATTEMPT - spent);
    });

    test('an attempt that finished between the login and the tracker starting stays with the run', async () => {
        await startRun(0);
        await live(1, 1);
        // The login came back at the same count; the attempt after it is not in the offline items
        await reload({
            offline: '2026-12-25T04:10:00Z',
            online: '2026-12-25T04:10:30Z',
            items: [{ itemHrid: '/items/cheese', enhancementLevel: 0, count: 9, offlineCount: 2 }],
            action: row(1, 1),
            running: row(2, 2),
        });
        expect(getOfflineGaps(session())).toEqual([]);
        expect(rows()).toMatchObject({ enhancing: value(2) - value(0) - 2 * ATTEMPT, offline: 200 });

        // Three offline (+2 to +1), and one more (+1 to +3) before the tracker starts
        await reload({
            offline: '2026-12-25T05:10:00Z',
            online: '2026-12-25T05:10:30Z',
            items: offlineRows(3, 2, 1),
            action: row(1, 5),
            running: row(3, 6),
        });
        await live(4, 7);
        // The one attempt seen by nobody costs an unexplained rest, as before; no level is counted twice
        expect(rows().both).toBe(200 + value(4) - value(0) - 6 * ATTEMPT);
    });

    test('a connection dropped in an open page is counted once too', async () => {
        await startRun(0);
        await live(2, 1);
        const drop = (hour, items, action) =>
            reload({
                offline: `2026-12-25T0${hour}:00:00Z`,
                online: `2026-12-25T0${hour}:30:00Z`,
                items,
                action,
                samePage: true,
            });
        await drop(5, offlineRows(7, 2, 5), row(5, 8));
        expect(rows().both).toBe(value(5) - value(0) - 8 * ATTEMPT);
        // Twice more, the second for a single attempt, before anything lands live
        await drop(6, offlineRows(3, 5, 1), row(1, 11));
        await live(2, 12);
        await drop(7, offlineRows(1, 2, 3), row(3, 13));
        await live(4, 14);
        expect(rows()).toMatchObject({ both: value(4) - value(0) - 14 * ATTEMPT, unvalued: 0 });
        // The attempts after a drop are scored from the level the login gave
        expect(session().attemptsPerLevel[1].success).toBe(1);
        expect(getOfflineGaps(session())).toHaveLength(3);
    });

    test('a run that ended while the connection was down is closed at its last attempt, not by the next run', async () => {
        await startRun(0);
        const last = Date.parse('2026-12-25T04:10:00Z');
        at(last);
        await live(3, 1);
        await reload({
            offline: '2026-12-25T04:20:00Z',
            online: '2026-12-25T06:20:00Z',
            items: offlineRows(6, 3, 5),
            action: null,
            samePage: true,
        });
        expect(session()).toMatchObject({ state: 'completed', endTime: last });

        // Two days on, another run of the same item
        at('2026-12-27T04:00:00Z');
        state.actions = [row(0, 0, 'a2')];
        await state.handlers.actions_updated({ endCharacterActions: state.actions });
        await state.handlers.action_completed({ endCharacterAction: row(1, 1, 'a2') });
        const [first, second] = Object.values(tracker.sessions);
        expect(first.endTime).toBe(last);
        expect(second).toMatchObject({ startLevel: 0, currentLevel: 1, totalAttempts: 1 });
        expect(rows({ sessions: [first], days: true })).toEqual([[localDayId(last), value(3) - value(0) - ATTEMPT]]);
    });

    test.each([
        ['a new run is already going', 'a2'],
        ['the run is still going', 'a1'],
    ])('after a drop the next attempt lands on the right session: %s', async (_, id) => {
        await startRun(0);
        await live(3, 1);
        await reload({
            offline: '2026-12-25T04:20:00Z',
            online: '2026-12-25T06:20:00Z',
            items: offlineRows(6, 3, 1),
            action: row(1, 7, id),
            samePage: true,
        });
        await state.handlers.action_completed({ endCharacterAction: row(2, 8, id) });
        const sessions = Object.values(tracker.sessions);
        expect(sessions).toHaveLength(id === 'a1' ? 1 : 2);
        expect(sessions.at(-1).attemptsPerLevel[1].success).toBe(1);
    });

    test('a login that switches character is left to the setup that follows it', async () => {
        await startRun(0);
        await live(2, 1);
        state.actions = [row(5, 8)];
        state.characterData = {
            _isCharacterSwitch: true,
            character: { lastOfflineTime: CAPTURED_OFFLINE },
            currentTimestamp: CAPTURED_LOGIN,
            offlineItems: offlineRows(7, 2, 5),
            characterActions: state.actions,
        };
        state.handlers.character_initialized(state.characterData);
        await settle();
        expect(getOfflineGaps(session())).toEqual([]);
        expect(session().gapAttempts).toBe(0);
    });

    describe('a login the Offline row recorded with the tracker off', () => {
        /** The tracker sees nothing of this login; the recorder books it */
        const unseen = async (login) => {
            await reload({ ...login, action: null, unseen: true });
            cleanupEnhancementHandlers();
        };
        const missedLogin = { offline: '2026-12-25T05:00:00Z', online: '2026-12-25T05:30:00Z' };

        beforeEach(async () => {
            await startRun(0);
            at('2026-12-25T04:10:00Z');
            await live(1, 1);
        });

        test('is not counted again by the login after it', async () => {
            await unseen({ ...missedLogin, items: offlineRows(5, 1, 4) });
            await reload({
                offline: '2026-12-25T06:00:00Z',
                online: '2026-12-25T06:30:00Z',
                items: offlineRows(2, 4, 3),
                action: row(3, 8),
            });
            expect(rows()).toMatchObject({ enhancing: value(1) - value(0) - ATTEMPT, unvalued: 0 });
            await live(4, 9);
            expect(rows()).toMatchObject({ both: value(4) - value(0) - 9 * ATTEMPT, unvalued: 0 });
            // A login recorded without its levels is read as before
            expect(rows({ levels: false }).both).toBe(value(4) - value(0) - 9 * ATTEMPT + value(4) - value(1));
        });

        test('nor by the attempts after a quick refresh, at a level unpriced since or from old stretches', async () => {
            await unseen({ ...missedLogin, items: offlineRows(5, 1, 4) });
            await reload({
                offline: missedLogin.offline,
                online: '2026-12-25T05:32:00Z',
                items: [],
                action: row(4, 6),
            });
            // Nothing seen since: the run stands where it was last seen, and the change is not in it
            expect(rows().both).toBe(value(4) - value(0) - 6 * ATTEMPT);
            await live(3, 7);
            const both = value(3) - value(0) - 7 * ATTEMPT;
            expect(rows()).toMatchObject({ both, unvalued: 0 });

            const old = structuredClone(session());
            old.pastActiveSpans = [{ start: old.startTime - 7200_000, end: old.startTime - 3600_000 }];
            expect(rows({ sessions: [old] }).both).toBeCloseTo(both, 6);
            state.noPrice.add(`${BRUSH}:4`);
            expect(rows()).toMatchObject({ both, unvalued: 0 });
        });

        test('when it ended the run it is not in the run, however late that is closed', async () => {
            await unseen({ ...missedLogin, items: offlineRows(5, 1, 4) });
            at('2026-12-27T04:00:00Z');
            await tracker.finalizeCurrentSession();
            expect(rows().both).toBe(value(4) - value(0) - 6 * ATTEMPT);
        });

        test('and once when the next login does not say what level it started at', async () => {
            await unseen({ ...missedLogin, items: offlineRows(5, 1, 4) });
            await reload({
                offline: '2026-12-25T06:00:00Z',
                online: '2026-12-25T06:30:00Z',
                items: offlineRows(2, 4, 3, [{ itemHrid: BRUSH, enhancementLevel: 0, count: 3, offlineCount: -1 }]),
                action: row(3, 8),
            });
            await live(4, 9);
            expect(rows().enhancing).toBe(value(1) - value(0) + value(4) - value(3) - 2 * ATTEMPT);
        });
    });

    test('a run carried on from another device before the absence is cut at the level it left at', async () => {
        await startRun(0);
        await live(2, 1);
        // Attempts 2 to 6 were made on a phone (+2 to +4), and only 7 to 9 offline (+4 to +1)
        await reload({
            offline: '2026-12-25T05:10:00Z',
            online: '2026-12-25T05:40:00Z',
            items: offlineRows(3, 4, 1),
            action: row(1, 9),
        });
        // The phone's five attempts are an unexplained cost; no level is lost or counted twice
        expect(rows()).toMatchObject({
            enhancing: value(4) - value(0) - ATTEMPT,
            offline: value(1) - value(4) - 3 * ATTEMPT,
        });

        // Then +1 to +3 on the phone, and an absence that ends where it began
        await reload({
            offline: '2026-12-25T06:10:00Z',
            online: '2026-12-25T06:40:00Z',
            items: offlineRows(2, 3, 3),
            action: row(3, 14),
        });
        await live(4, 15);
        expect(rows().both).toBe(value(4) - value(0) - 7 * ATTEMPT);
    });

    test.each([
        ['copies used as protections', { itemHrid: BRUSH, enhancementLevel: 0, count: 3, offlineCount: -2 }],
        ['a second copy taken out', { itemHrid: BRUSH, enhancementLevel: 4, count: 0, offlineCount: -1 }],
    ])('the last level seen stands in when the items do not say: %s', async (_, extra) => {
        await startRun(0);
        await live(3, 1);
        await reload({
            offline: '2026-12-25T05:10:00Z',
            online: '2026-12-25T05:40:00Z',
            items: offlineRows(4, 3, 2, [extra]),
            action: row(2, 5),
        });
        expect(getOfflineGaps(session())[0]).toMatchObject({ startLevel: 3, endLevel: 2 });
        expect(getOfflineGaps(session())[0]).not.toHaveProperty('levelKnown');
        expect(rows().enhancing).toBe(value(3) - value(0) - ATTEMPT);
    });

    test('two gaps with no attempt between them, and a third after one', async () => {
        await startRun(0);
        await live(2, 1);
        const login = (hour, items, action) =>
            reload({ offline: `2026-12-25T0${hour}:00:00Z`, online: `2026-12-25T0${hour}:30:00Z`, items, action });
        await login(5, offlineRows(4, 2, 4), row(4, 5));
        await login(6, offlineRows(3, 4, 1), row(1, 8));
        expect(rows().both).toBe(value(1) - value(0) - 8 * ATTEMPT);
        await live(2, 9);
        await login(7, offlineRows(2, 2, 3), row(3, 11));
        await live(4, 12);
        expect(rows()).toMatchObject({ both: value(4) - value(0) - 12 * ATTEMPT, unvalued: 0 });
    });

    test('a gap that ends the run leaves the run at its last recorded attempt', async () => {
        await startRun(0);
        await live(2, 1);
        await live(3, 2);
        await reload({
            offline: '2026-12-25T04:10:00Z',
            online: '2026-12-25T06:10:00Z',
            items: offlineRows(6, 3, 5),
            action: null,
        });
        expect(session().state).toBe('completed');
        expect(rows().both).toBe(value(5) - value(0) - 8 * ATTEMPT);
    });

    test('a run closed by hand right after the login is not read at its old level', async () => {
        await startRun(0);
        await live(3, 1);
        await reload({
            offline: '2026-12-25T04:10:00Z',
            online: '2026-12-25T06:10:00Z',
            items: offlineRows(6, 3, 0),
            action: row(0, 7),
        });
        at('2026-12-25T06:20:00Z');
        await tracker.finalizeCurrentSession();
        expect(rows().both).toBe(-7 * ATTEMPT);
    });

    test('a gap over midnight leaves each day what was done on it', async () => {
        const midnight = dayStart('2026-12-25');
        at(midnight - 2 * 3600_000);
        await startRun(0);
        at(midnight - 3600_000);
        await live(3, 1);
        await reload({
            offline: midnight - 1800_000,
            online: midnight + 7 * 3600_000,
            items: offlineRows(50, 3, 1),
            action: row(1, 51),
        });
        at(midnight + 8 * 3600_000);
        await live(2, 52);
        expect(rows({ days: true })).toEqual([
            ['2026-12-24', value(3) - value(0) - ATTEMPT],
            ['2026-12-25', value(2) - value(1) - ATTEMPT],
        ]);
        expect(rows().both).toBe(value(2) - value(0) - 52 * ATTEMPT);
    });

    test('a login the Offline row never recorded stays with the run, as does a session from before the gaps were kept', async () => {
        await capturedReload();
        await live(1, 10);
        const whole = { enhancing: value(1) - value(0) - 3 * ATTEMPT, offline: 0 };
        expect(rows({ booked: false })).toMatchObject(whole);

        delete session().offlineGaps;
        expect(rows({ levels: false })).toMatchObject({ enhancing: whole.enhancing });
        // With the login's levels kept, the change comes off the run without its gap
        expect(rows().both).toBe(value(1) - value(0) - 10 * ATTEMPT);
    });

    test('an extension or a merge after the gap keeps the levels it left', async () => {
        const HOUR = 3600_000;
        const after = async () => {
            await startRun(0);
            await live(2, 1);
            await reload({
                offline: '2026-12-25T04:10:00Z',
                online: '2026-12-25T06:10:00Z',
                items: offlineRows(6, 2, 3),
                action: row(3, 7),
            });
            finalizeSession(session());
            return session();
        };
        const run = await after();
        const extended = structuredClone(run);
        const later = Date.now() + HOUR;
        extendSession(extended, 12, later);
        Object.assign(extended, { currentLevel: 4, lastUpdateTime: later + HOUR });
        extended.totalCost += 2 * ATTEMPT;
        expect(rows({ sessions: [extended] }).both).toBe(value(4) - value(0) - 9 * ATTEMPT);

        // Merged into a later run: the gap goes with the stretch it was in
        const next = {
            ...structuredClone(run),
            id: 'session_next',
            startTime: later,
            lastUpdateTime: later + HOUR,
            endTime: later + HOUR,
            startLevel: run.currentLevel,
            currentLevel: 4,
            lastAttempt: { level: 4, timestamp: later + HOUR, actionId: 'a2', currentCount: 3 },
            offlineGaps: undefined,
        };
        const merged = foldSessions(planSessionMerge([run, next]).ordered);
        expect(getOfflineGaps(merged)).toHaveLength(1);
        // The later run is one attempt from +2 to +4 of its own
        expect(rows({ sessions: [merged] }).both).toBe(
            value(3) - value(0) - 7 * ATTEMPT + (value(4) - value(2) - ATTEMPT)
        );
    });

    test('a session whose old stretches kept no levels still leaves the gap out', async () => {
        const old = () => {
            const copy = structuredClone(session());
            // A stretch from a build that stored only its times
            copy.pastActiveSpans = [{ start: copy.startTime - 7200_000, end: copy.startTime - 3600_000 }];
            return { sessions: [copy] };
        };
        await capturedReload();
        expect(rows(old()).both).toBeCloseTo(-9 * ATTEMPT, 6);
        await live(1, 10);
        expect(rows(old()).both).toBeCloseTo(value(1) - value(0) - 10 * ATTEMPT, 6);
    });

    test.each([
        ['with the level read off its login', true],
        ['with only the level it last saw', false],
    ])('a second device’s gap that overlaps the first counts from where the first ended, %s', async (_, known) => {
        await startRun(0, 79);
        await live(3, 80);
        await reload({
            offline: '2026-12-25T05:00:00Z',
            online: '2026-12-25T05:30:00Z',
            items: offlineRows(70, 3, 4),
            action: row(4, 150),
        });
        await reload({
            offline: '2026-12-25T06:00:00Z',
            online: '2026-12-25T06:30:00Z',
            items: offlineRows(150, 4, 1),
            action: row(1, 300),
        });
        await live(2, 301);
        const both = value(2) - value(0) - 222 * ATTEMPT;
        expect(rows().both).toBe(both);

        // The second login was another device's, which last saw the run at attempt 100, at +2
        const [first, second] = getOfflineGaps(session());
        const theirs = { ...second, startCount: 100, spent: 0 };
        if (!known) {
            delete theirs.levelKnown;
            theirs.startLevel = 2;
        }
        for (const offlineGaps of [
            [first, theirs],
            [theirs, first],
        ]) {
            const merged = { ...structuredClone(session()), offlineGaps };
            expect(rows({ sessions: [merged] })).toMatchObject({ both, unvalued: 0 });
        }
    });

    test('two tabs’ copies of one gap leave it out once', async () => {
        await capturedReload();
        await live(1, 10);
        const before = rows();
        const [gap] = getOfflineGaps(session());
        session().offlineGaps.push({ ...gap, to: gap.to + 5000 });
        logins.push({ ...logins[0], online: gap.to + 5000, economics: { profit: 0, countedLevels: {} } });
        expect(rows().enhancing).toBe(before.enhancing);
    });
});
