/** @vitest-environment happy-dom */

/**
 * The trial panel, over a faked game.
 *
 * Driven the way `guild-credit-value.test.js` is driven: build the markup the
 * game renders, let the feature's DOM observer callback fire, read the injected
 * block back out. The clock is driven rather than allowed to run, because a rate
 * needs two readings and waiting five real seconds for the second one turns a
 * millisecond test into a five-second one.
 *
 * What is worth asserting here, rather than in the math tests: that the panel
 * survives a card it does not understand, that it says "measuring" instead of
 * inventing a rate off one reading, and that an unknown building bonus reaches
 * the screen as a caption rather than as a silently-zero multiplier.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { openTrialInputCapture } from './guild-trial-input-capture.js';
import { announceSyncPullApplied, isLiveSafeKey } from '../../utils/sync-merge-registry.js';

const game = vi.hoisted(() => ({
    settings: { guildTrialsInfo: true },
    /** Listeners registered through `config.onSettingChange`, by key */
    settingListeners: {},
    settingValues: {},
    clientData: {},
    prices: {},
    buildingLevels: {},
    store: {},
    /** key → promise a `storage.tryGet` of it waits on */
    holds: {},
    observers: {},
    wsHandlers: {},
    guildName: 'Milky Way',
    currentWeek: '2026-07-31T00:00:00Z',
    members: [],
    characterId: null,
    characterData: null,
    dmHandlers: {},
    trialNames: [],
    alerts: { status: [], payouts: [], reset: 0, started: 0, stopped: 0 },
    recorder: { recording: false, activity: [], lifecycle: [], downloads: [], startedBy: null, endedBy: null },
    scoreboardToggles: 0,
    scoreboardOpens: 0,
    scoreboardOpen: false,
    breakdown: {},
    scoreboardContext: null,
    skilling: {},
    skillingEnded: {},
    skillingResets: 0,
    traceStatus: null,
    testServer: false,
}));

vi.mock('../../utils/game-server.js', () => ({
    isTestServer: () => game.testServer === true,
    liveGameOrigin: (o) => o,
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => (key in game.settingValues ? game.settingValues[key] : fallback),
        onSettingChange: (key, callback) => {
            (game.settingListeners[key] ||= []).push(callback);
            return () => {
                game.settingListeners[key] = (game.settingListeners[key] || []).filter((cb) => cb !== callback);
            };
        },
    },
}));

/**
 * Flip a setting the way `config.setSetting` does: the value changes and
 * everyone watching that key hears about it.
 * @param {string} key - Setting key
 * @param {*} value - Its new value
 */
function flipSetting(key, value) {
    game.settings[key] = value;
    for (const callback of game.settingListeners[key] || []) callback(value);
}
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        // The feature watches several class names now, because the trials tab's
        // own container class is unverified — so the mock has to accept a list
        onClass: (id, classNames, callback) => {
            const names = Array.isArray(classNames) ? classNames : [classNames];
            for (const name of names) game.observers[name] = callback;
            return () => {
                for (const name of names) delete game.observers[name];
            };
        },
    },
}));
// Prices books through the market, which this suite has no part of; it has its own suite
const tmAbilities = vi.hoisted(() => ({ initialize: vi.fn(), refresh: vi.fn(), remove: vi.fn(), cleanup: vi.fn() }));
vi.mock('./guild-trial-tm-abilities.js', () => ({ default: tmAbilities }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.wsHandlers[type] = handler;
        },
        off: (type) => delete game.wsHandlers[type],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get guildBuildingLevelMap() {
            return game.buildingLevels;
        },
        getInitClientData: () => game.clientData,
        getCurrentCharacterId: () => game.characterId,
        get characterData() {
            return game.characterData;
        },
        on: (event, handler) => {
            (game.dmHandlers[event] ||= []).push(handler);
        },
        off: (event, handler) => {
            game.dmHandlers[event] = (game.dmHandlers[event] || []).filter((entry) => entry !== handler);
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (key in game.store ? game.store[key] : fallback),
        tryGet: async (key) => {
            // A read a test can hold open, for the switch-mid-read cases
            if (game.holds?.[key]) await game.holds[key];
            if (game.unavailable) return null;
            return key in game.store
                ? { found: true, value: structuredClone(game.store[key]) }
                : { found: false, value: null };
        },
        set: async (key, value, _store, _immediate, options) => {
            // A write that lands later than it was asked for: a sync pull storing a value in between
            const intervening = game.beforeSet;
            game.beforeSet = null;
            intervening?.();
            // A folding write is handed what is stored when it lands, as the real one is
            game.store[key] = options?.fold ? (options.fold(game.store[key], value) ?? value) : value;
            return true;
        },
        // Panel geometry, reached when a test opens the abilities panel
        getJSON: async (_key, _store, fallback = null) => fallback,
        setJSON: async () => true,
        delete: async (key) => {
            delete game.store[key];
            return true;
        },
        getAllKeys: async () => Object.keys(game.store),
        // The page-close path: one read-merge-write, opened before it returns
        update: (key, mutate) => {
            const found = key in game.store;
            const value = mutate(found ? game.store[key] : undefined, found);
            if (value !== undefined) game.store[key] = value;
            return Promise.resolve({ written: value !== undefined, value });
        },
        onBeforeTeardown: (listener) => {
            (game.teardown ||= []).push(listener);
            return () => (game.teardown = game.teardown.filter((entry) => entry !== listener));
        },
    },
}));
// Token payouts are valued through the credit exchange, which prices items —
// mocked here so the real marketplace client is never pulled into this file
vi.mock('../../utils/market-data.js', () => ({
    onProfitPriceInputsChange: () => {},
    getItemPrice: (itemHrid, { mode } = {}) => game.prices[itemHrid]?.[mode] ?? 0,
    getItemPriceInfo: (itemHrid, { mode, side = 'sell' } = {}) => {
        // A custom price override, which is stated per transaction side
        const custom = game.prices[itemHrid]?.custom?.[side];
        const price = custom ?? game.prices[itemHrid]?.[mode] ?? 0;
        return { price, source: price > 0 ? 'book' : null, estimated: false };
    },
}));
// `encounterOf` is a pure name-matcher and the feature now routes the spectated
// pool through it, so the real one is kept rather than stubbed
vi.mock('./guild-trial-damage.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: {
        initialize: vi.fn(),
        cleanup: vi.fn(),
        reset: vi.fn(),
        setTrialNames: (names) => (game.trialNames = names),
        breakdown: () => ({ measured: false, reason: 'no trial fight seen yet', players: [], ...game.breakdown }),
    },
}));
vi.mock('./guild-trial-recorder.js', () => ({
    default: {
        initialize: vi.fn(),
        cleanup: vi.fn(),
        setGuildName: vi.fn(),
        beginGuildAdoption: () => {
            game.recorder.adopting = true;
            return 1;
        },
        endGuildAdoption: () => {
            game.recorder.adopting = false;
        },
        forget: () => {
            game.recorder.recording = false;
            game.recorder.forgotten = true;
        },
        noteActivity: (kind) => game.recorder.activity.push(kind),
        noteLifecycle: (phase) => game.recorder.lifecycle.push(phase),
        start: (reason) => {
            game.recorder.recording = true;
            game.recorder.startedBy = reason;
        },
        stop: (reason) => {
            game.recorder.recording = false;
            game.recorder.endedBy = reason;
        },
        get recording() {
            return game.recorder.recording;
        },
        // The finished-trial readout reads the split off the recorder's
        // persisted session — the open one first, the stored one otherwise
        get session() {
            return game.recorder.session ?? null;
        },
        loadSession: async () => game.recorder.session ?? null,
    },
    buildTrialExport: async () => {
        if (game.recorder.adopting) throw new Error('Guild or character changed during export.');
        return game.recorder.bundle ?? { exportedAt: 'now', bundle: true };
    },
    downloadTrialExport: (bundle) => {
        game.recorder.downloads.push(bundle);
        // Undefined unless a test says otherwise, so the default is "it worked".
        // Strictly undefined, because null is the real failure signal
        return game.recorder.downloadName === undefined
            ? 'toolasha-trial-2026-08-30T00-00-00-000Z.json'
            : game.recorder.downloadName;
    },
    trialExportIsEmpty: (bundle) => !bundle?.session && !Object.keys(bundle?.record?.tiles || {}).length,
}));
vi.mock('../notifications/guild-trial-alerts.js', () => ({
    default: {
        initialize: () => (game.alerts.started += 1),
        cleanup: () => (game.alerts.stopped += 1),
        noteTrialStatus: (status) => game.alerts.status.push(status),
        notePayout: (payout) => game.alerts.payouts.push(payout),
        reset: () => (game.alerts.reset += 1),
    },
}));
vi.mock('./guild-trial-skilling.js', () => ({
    default: {
        initialize: vi.fn(),
        cleanup: vi.fn(),
        // A real reset wipes `updates`/`ended`; this fake holds them on the
        // shared `game` object, so a reset here clears exactly what the real
        // one would — the cache a stale character or guild left behind
        reset: () => {
            game.skillingResets += 1;
            game.skilling = {};
            game.skillingEnded = {};
        },
        forTrial: (name) => game.skilling[String(name).toLowerCase()] || null,
        endedFor: (name) => game.skillingEnded[String(name).toLowerCase()] || null,
        participating: (name, id) => {
            const ids = game.skilling[String(name).toLowerCase()]?.participantIds;
            return Array.isArray(ids) ? ids.includes(Number(id)) : null;
        },
        snapshot: () => ({ updates: game.skilling, ended: game.skillingEnded }),
    },
}));
vi.mock('./guild-trial-boss-debuffs-ui.js', () => ({
    default: { initialize: vi.fn(), cleanup: vi.fn() },
}));
vi.mock('./guild-trial-unit-grid.js', () => ({
    default: { initialize: vi.fn(), cleanup: vi.fn() },
}));
vi.mock('./guild-trial-scoreboard.js', () => ({
    default: {
        toggle: () => {
            game.scoreboardToggles += 1;
            game.scoreboardOpen = !game.scoreboardOpen;
        },
        open: () => {
            game.scoreboardOpens += 1;
            game.scoreboardOpen = true;
        },
        close: () => (game.scoreboardOpen = false),
        get isOpen() {
            return game.scoreboardOpen;
        },
        noteForecast: vi.fn(),
        noteContext: (context) => (game.scoreboardContext = context),
    },
}));
// Saved trials read storage on a timer; what this file tests is the feature's own panel
vi.mock('./trial-history.js', () => ({
    default: { start: vi.fn(), stop: vi.fn(), flush: vi.fn(), sample: vi.fn() },
}));
// Real wording, driven status: `describeTraceStatus` is what the Trace button's
// tooltip carries, and the singleton behind it otherwise reads a live stream
vi.mock('./guild-trial-trace.js', async (importOriginal) => ({
    ...(await importOriginal()),
    default: { status: () => game.traceStatus, initialize: () => {}, cleanup: () => {}, exportTrace: async () => {} },
}));
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getOwnGuildName: () => game.guildName,
        getCurrentWeekStartAt: () => game.currentWeek,
        getMemberList: () => game.members,
        getMemberMeta: (id) => game.members.find((member) => member.characterID === id) || null,
    },
}));

const {
    analyseTrial,
    blockNearAnchor,
    compactTrialHtml,
    breakdownFor,
    guildTrials,
    lastTrialPlayerRows,
    mergeWaveTiles,
    ownParticipation,
    participantCounts,
    placeTrialBlock,
    restoreFightGrids,
    renderTrialBlock,
    renderTrialPlayers,
    skillingRowNarrow,
    tokenPayoutLine,
    withScrollKept,
} = await import('./guild-trials.js');
const trialsFeature = (await import('./guild-trials.js')).default;
const { registeredCommands, resetCommands } = await import('../../utils/command-registry.js');
// Real, not mocked: the Abilities button feeds it, and the guard under test is
// about what the button must NOT feed it after the fight is torn down
const guildTrialAbilities = (await import('./guild-trial-abilities.js')).default;

// Real, not mocked: the leak under test is in whether this module's own cache
// is reset on a guild/character switch, which a mock would paper over
const guildTrialStatsModal = (await import('./guild-trial-stats-modal.js')).default;

// Real, not mocked: what is under test is whether this feature's teardown
// reaches the sub-module its initialize() started, and a mock is exactly the
// thing that would report a call without proving the listener went away
const guildMemberSkills = (await import('./guild-member-skills.js')).default;

const { NOTICE_BOARD_NAME } = await import('./guild-notice-board.fixture.js');
const { CURRENT_TRIALS_DATA_SKILLING } = await import('./guild-trial-messages.fixture.js');
const { forecastTrial } = await import('./guild-trial-forecast.js');
const { tierTimingAsForecast, tierTimingForecast } = await import('./guild-trial-tier-timing.js');
const { badgeText } = await import('./guild-trial-tier-badge.js');
const { parseCurrentTrialsData, tierPoolWork, trialWeekStart } = await import('./guild-trials-math.js');
const { trialResultsOf } = await import('./guild-trial-results.js');
const {
    emptyRecord,
    saveTrialRecord,
    tilePersonalStats,
    WEEK_ROLLOVER_REASON,
    archiveEarlierCycles: archiveEarlierCyclesOf,
    mergeTrialRecords: mergeTrialRecordsOf,
    recordTileSample: recordTileSampleOf,
    rollRecordToWeek: rollRecordToWeekOf,
} = await import('./guild-trials-store.js');
const { buildGuildUpdated } = await import('../../__fixtures__/wire/guild-trial.js');
const { TRIAL_GAME_DATA } = await import('../combat-sim/engine/guild-trial-game-data.fixture.js');

const now = Date.parse('2026-08-04T12:00:00Z');

/**
 * Put the feature's singleton back to what a page load hands it.
 *
 * `cleanup()` deliberately keeps most of this — disabling the feature from the
 * settings and enabling it again must not lose the week's record, the guild the
 * record is keyed by, or the save cadence — and `initialize()` recomputes only
 * some of it. That is right in the browser, where the alternative to `cleanup()`
 * is a reload; in one test process it means the previous test decides this one.
 *
 * Three of these have been caught doing exactly that: `lastRecordSaveAt` left a
 * few seconds in the past throttles the save this test is about into never
 * happening; `awaitingCharacter` left `true` by a switch test makes
 * `_resolveGuildName()` answer null forever, so no guild name is ever adopted;
 * and a `record` left in hand is read as this test's own.
 */
function resetTrialsSingleton() {
    guildTrials.record = null;
    guildTrials.recordUnread = false;
    guildTrials.rereading = false;
    guildTrials.lastRecordSaveAt = 0;
    guildTrials.savedSignature = null;
    guildTrials.lastSampleSaveAt = 0;
    guildTrials._clearPointsHold?.();
    guildTrials.guildName = null;
    guildTrials.socketGuildName = null;
    guildTrials.characterId = null;
    guildTrials.awaitingCharacter = false;
    guildTrials.adopting = false;
    guildTrials.currentTrials = null;
    guildTrials.serverTierClears = null;
    guildTrials.serverClockOffsetMs = null;
    guildTrials.socketPhase = null;
    guildTrials.phase = null;
    guildTrials.lastForecast = null;
    guildTrials.workBases = {};
    guildTrials.watchedPool = null;
    guildTrials.contextRank = 0;
    guildTrials.lastTickAt = 0;
    guildTrials.lastSession = null;
    guildTrials.lastSessionChecked = false;
    guildTrials.blockHtml.clear();
    guildTrials._autoOpenedTrialKey = null;
    guildTrials._autoOpenLoaded = false;
    guildTrials._scoreboardTabButton = null;
}

/**
 * The hoisted `game` object stands in for every module this file mocks, and the
 * describes below only put back the fields they set themselves. `breakdown` is
 * the spectator stream's last word, and a pool left in it is fresh-dated
 * against whatever `now` the next test sets: the Trials-tab describe, which
 * asserts a barless combat card is never sampled, read a previous describe's
 * Chameleon pool as its own live reading. Put the whole of it back before every
 * test — a describe that wants one sets it in its own hook, which runs after
 * this one.
 */
beforeEach(() => {
    game.breakdown = {};
    game.scoreboardContext = null;
    game.skilling = {};
    game.skillingEnded = {};
    game.traceStatus = null;
});

/**
 * A stored tile record.
 * @param {Object} overrides - Fields to override
 * @returns {Object} Record
 */
function record(overrides = {}) {
    return {
        name: 'Trial Chameleon',
        kind: 'combat',
        level: 140,
        tier: 5,
        // A trial that has banked something: the card's points are what say a
        // badge counts finished tiers rather than the one in progress
        pointsByTier: { 5: 1200 },
        samples: [],
        tiers: [],
        ...overrides,
    };
}

describe('analyseTrial', () => {
    test('a combat trial reads its DPS off the falling bar', () => {
        const analysis = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
                tiers: [{ tier: 5, total: 618_000 }],
            }),
            { participants: 21, timeLeftMs: 30 * 60_000 }
        );

        expect(analysis.kind).toBe('combat');
        expect(analysis.rate).toBeCloseTo(10, 9); // 100,000 damage over 10s
        expect(analysis.remaining).toBe(518_000);
        expect(analysis.etaMs).toBeCloseTo(51_800, 6);
        // The badge counts what is banked; the tier being fought is one past it
        expect(analysis.tiersClearedSoFar).toBe(5);
    });

    test('a skilling trial reads its fill rate off the rising bar', () => {
        const analysis = analyseTrial(
            record({
                name: 'Trial Milking',
                kind: 'skilling',
                level: 110,
                tier: 2,
                samples: [
                    { t: now, readings: [{ current: 1_000_000, max: 4_000_000 }] },
                    { t: now + 20_000, readings: [{ current: 1_400_000, max: 4_000_000 }] },
                ],
            }),
            { timeLeftMs: 30 * 60_000 }
        );

        expect(analysis.rate).toBeCloseTo(20, 9); // 400,000 over 20s
        expect(analysis.remaining).toBe(2_600_000);
        expect(analysis.etaMs).toBeCloseTo(130_000, 6);
        expect(analysis.tiersClearedSoFar).toBe(2);
    });

    test('a skilling bar read again tiers later is timed off its current tier only', () => {
        // Left for forty minutes and back three tiers on: the new tier's pool
        // happened to read higher than the old one's last, so nothing fell and
        // the monotonic run reached back across the gap and every tier in it
        const analysis = analyseTrial(
            record({
                name: 'Trial Milking',
                kind: 'skilling',
                level: 110,
                tier: 2,
                samples: [
                    { t: now, readings: [{ current: 1_000_000, max: 4_000_000 }] },
                    { t: now + 20_000, readings: [{ current: 1_400_000, max: 4_000_000 }] },
                    { t: now + 2_420_000, readings: [{ current: 2_000_000, max: 5_200_000 }] },
                    { t: now + 2_440_000, readings: [{ current: 2_400_000, max: 5_200_000 }] },
                ],
            }),
            { timeLeftMs: 10 * 60_000 }
        );

        expect(analysis.rate).toBeCloseTo(20, 9); // 400,000 over 20s, this tier's
        expect(analysis.remaining).toBe(2_800_000);
    });

    test('one sample is not a rate', () => {
        const analysis = analyseTrial(
            record({ samples: [{ t: now, readings: [{ current: 618_000, max: 618_000 }] }] }),
            { timeLeftMs: 60_000 }
        );

        expect(analysis.rate).toBeNull();
        expect(analysis.etaMs).toBeNull();
        expect(analysis.pace).toBeNull();
    });

    test('the pace projection climbs the exact ladder, anchored on the bar in hand', () => {
        // The party does 1,000 damage a millisecond with 100,000 left of the
        // tier in progress (T6, on a 600,000 bar). Combat boss health scales
        // with 100 + 10 × tier, so from that anchor T7 is 600,000 × 170/160 =
        // 637,500 and T8 is 675,000. In 900s: 100s + 637.5s fit, T8 does not.
        // The geometric fit this replaces would have priced T7 at 864,000.
        const analysis = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 200_000, max: 600_000 }] },
                    { t: now + 100_000, readings: [{ current: 100_000, max: 600_000 }] },
                ],
                tiers: [
                    { tier: 4, total: 500_000 },
                    { tier: 5, total: 600_000 },
                ],
            }),
            { participants: 20, timeLeftMs: 900_000 }
        );

        expect(analysis.rate).toBeCloseTo(1, 9);
        expect(analysis.pace.clears.map((clear) => clear.tier)).toEqual([6, 7]);
        expect(analysis.pace.tiersCleared).toBe(7); // five banked plus two projected
        // The fit is still reported — it is simply no longer what the walk runs on
        expect(analysis.growthPerTier).toBeCloseTo(1.2, 9);
    });

    test('the next tier is previewed with the party penalty spelled out', () => {
        const analysis = analyseTrial(
            record({
                samples: [{ t: now, readings: [{ current: 600_000, max: 600_000 }] }],
                tiers: [
                    { tier: 4, total: 500_000 },
                    { tier: 5, total: 600_000 },
                ],
            }),
            { participants: 21, timeLeftMs: 900_000 }
        );

        expect(analysis.next).toMatchObject({ tier: 7, level: 160 });
        // The exact combat ladder from the bar in hand — the T6 boss at
        // 600,000 — not the ×1.2 geometric fit, which said 864,000
        expect(analysis.next.total).toBeCloseTo(600_000 * (170 / 160), 3);
        expect(analysis.next.participantPenalty).toBeCloseTo(0.21, 12);
    });

    test('the first bar of a combat card is the boss, before anything has moved', () => {
        // This used to wait for one of the two bars to fall before deciding
        // which was which, and a combat card's pair is health then mana — the
        // second never falls for a reason the party controls, and across a tier
        // clear neither of them falls at all. So a live trial's card was left
        // permanently unclassified. Position is the confirmed fact here.
        const readings = [
            { current: 5, max: 10 },
            { current: 7, max: 20 },
        ];
        const analysis = analyseTrial(record({ samples: [{ t: now, readings }] }), { timeLeftMs: 60_000 });

        // One sample is still not a rate
        expect(analysis.rate).toBeNull();
        expect(analysis.remaining).toBe(5);
        expect(analysis.total).toBe(10);
    });

    test('a reading nothing has refreshed times no kill, and paces from where it stood', () => {
        // Same fight as the pace test above, read ten minutes after its newest
        // sample with 15 minutes on the clock: the ETA off that sample is a
        // figure from ten minutes ago, and walking the old position against the
        // clock now would leave out the ten minutes the party kept fighting
        const stale = record({
            samples: [
                { t: now, readings: [{ current: 200_000, max: 600_000 }] },
                { t: now + 100_000, readings: [{ current: 100_000, max: 600_000 }] },
            ],
            tiers: [
                { tier: 4, total: 500_000 },
                { tier: 5, total: 600_000 },
            ],
        });
        const later = now + 100_000 + 10 * 60_000;
        const analysis = analyseTrial(stale, { participants: 20, timeLeftMs: 900_000, now: later });

        expect(analysis.readingStale).toBe(true);
        expect(analysis.readingAgeMs).toBe(10 * 60_000);
        expect(analysis.rate).toBeCloseTo(1, 9);
        expect(analysis.etaMs).toBeNull();
        // 25 minutes from the reading: 100s + 637.5s + 675s fit, T9's 712.5s does not
        expect(analysis.pace.clears.map((clear) => clear.tier)).toEqual([6, 7, 8]);

        const fresh = analyseTrial(stale, { participants: 20, timeLeftMs: 900_000, now: now + 100_000 });
        expect(fresh.readingStale).toBe(false);
        expect(fresh.etaMs).toBeCloseTo(100_000, 6);
        expect(fresh.pace.clears.map((clear) => clear.tier)).toEqual([6, 7]);
    });

    test('a fight watched, left, and watched again tiers later is timed off the watched stretches', () => {
        const analysis = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 600_000, max: 669_500 }] },
                    { t: now + 120_000, readings: [{ current: 480_000, max: 669_500 }] },
                    { t: now + 2_520_000, readings: [{ current: 800_000, max: 927_000 }] },
                    { t: now + 2_640_000, readings: [{ current: 680_000, max: 927_000 }] },
                ],
                tiers: [
                    { tier: 3, total: 669_500 },
                    { tier: 4, total: 721_000 },
                ],
            }),
            { participants: 3, timeLeftMs: 10 * 60_000, now: now + 2_640_000 }
        );

        expect(analysis.rate).toBeCloseTo(1, 9);
        expect(analysis.etaMs).toBeCloseTo(680_000, 6);
        expect(analysis.rateNote).toContain('watched only');
    });

    test('a stale reading of a tier since cleared anchors and paces nothing', () => {
        // The bar was last read on T3; the guild payload has since stated eight
        // banked. Pairing the fresh tier with the old pool priced T9's ladder off
        // T3's target and walked the pace from a position the party left long ago
        const base = 40_000;
        const t3 = tierPoolWork({ baseWork: base, tier: 3, participants: 10 });
        const read = now + 100_000;
        const skilling = {
            name: 'Milking',
            kind: 'skilling',
            samples: [
                { t: now, readings: [{ current: 10_000, max: t3 }] },
                { t: read, readings: [{ current: 20_000, max: t3 }] },
            ],
            tiers: [{ tier: 3, total: t3 }],
            pointsByTier: {},
            serverTier: 8,
            serverTierAt: read + 9 * 60_000,
        };
        const later = read + 10 * 60_000;
        const analysis = analyseTrial(skilling, {
            participants: 10,
            timeLeftMs: 30 * 60_000,
            workBase: base,
            phase: 'live',
            now: later,
        });

        expect(analysis).toMatchObject({ tier: 9, tierSource: 'server', readingStale: true, readingSuperseded: true });
        expect(analysis.pace).toBeNull();
        // The next tier off the ladder's own rule from T3's observation, not T3's pool relabelled T9
        expect(analysis.next.total).toBeCloseTo(tierPoolWork({ baseWork: base, tier: 10, participants: 10 }), 6);

        // Fresh, the same record's reading is simply behind the payload for a
        // moment, and is not second-guessed
        expect(analyseTrial(skilling, { participants: 10, workBase: base, now: read }).readingSuperseded).toBe(false);
    });

    test('a tier banked after a stale reading supersedes it where the bar cannot place itself', () => {
        const stale = record({
            samples: [
                { t: now, readings: [{ current: 200_000, max: 600_000 }] },
                { t: now + 100_000, readings: [{ current: 100_000, max: 600_000 }] },
            ],
            tierSeenAt: { 6: now + 5 * 60_000 },
        });
        const later = now + 100_000 + 10 * 60_000;
        const analysis = analyseTrial(stale, { participants: 20, timeLeftMs: 900_000, now: later });
        expect(analysis.readingSuperseded).toBe(true);
        expect(analysis.pace).toBeNull();
    });

    test('an alt’s stale rate on a trial this character did not join gives way to the clears', () => {
        const stale = record({
            name: 'Milking',
            kind: 'skilling',
            samples: [
                { t: now, readings: [{ current: 10_000, max: 60_000 }] },
                { t: now + 100_000, readings: [{ current: 20_000, max: 60_000 }] },
            ],
            tierSeenAt: { 5: now - 200_000, 6: now + 200_000 },
        });
        const later = now + 100_000 + 10 * 60_000;
        const analysis = analyseTrial(stale, { participants: 10, timeLeftMs: 20 * 60_000, now: later });
        const timing = tierTimingForecast(stale, { timeLeftMs: 20 * 60_000, now: later, bankedTiers: 6 });
        expect(Number.isFinite(analysis.rate)).toBe(true);

        const html = renderTrialBlock(analysis, 10, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });
        expect(html).toContain('Next tier in');
        expect(html).not.toContain('Fill rate');
    });

    test('an empty record analyses to nothing rather than throwing', () => {
        const analysis = analyseTrial({}, {});
        expect(analysis.rate).toBeNull();
        expect(analysis.tiersClearedSoFar).toBe(0);
        expect(analysis.samples).toBe(0);
    });
});

describe('a trial you did not join, read off its tier-clear timings', () => {
    const now = 1_700_000_000_000;

    /** A Trials-tab card: a level, a badge, a running total and no bar at all */
    const carded = (overrides = {}) => ({
        name: 'Milking',
        kind: 'skilling',
        level: 250,
        tier: 16,
        points: 2278,
        samples: [],
        tiers: [],
        pointsByTier: { 16: 2278 },
        ...overrides,
    });

    test('with one tier badge timed the block says it is measuring, not a rate', () => {
        const record = carded({ tierSeenAt: { 17: now } });
        const timing = tierTimingForecast(record, { timeLeftMs: 20 * 60_000, now: now + 60_000 });
        const html = renderTrialBlock(analyseTrial(record, { timeLeftMs: 20 * 60_000 }), 40, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
        });

        expect(html).toContain('needs two tier clears');
        // …and nothing pretending to be a measurement
        expect(html).not.toContain('pts/s');
        expect(html).not.toContain('work/s');
    });

    test('two timed tier badges give a work rate, an ETA and an expected tier', () => {
        // T16 banked, then T17 at five minutes and T18 five and a bit later.
        const record = carded({ tierSeenAt: { 17: now, 18: now + 320_000 } });
        const timing = tierTimingForecast(record, {
            timeLeftMs: 30 * 60_000,
            now: now + 320_000,
            participants: 40,
            workBase: 40_000,
        });
        const analysis = analyseTrial(record, { timeLeftMs: 30 * 60_000, participants: 40 });
        const html = renderTrialBlock(analysis, 40, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });

        // The rate is work, not points: the stated points are a step function
        expect(html).toContain('Est. fill');
        expect(html).toContain('work/s');
        expect(html).not.toContain('pts/s');
        expect(html).toContain('Next tier in');
        expect(html).toContain('Before it ends');

        // …and the expected tier is back, which is what an unjoined card lost
        expect(html).toContain('Expected');
        expect(html).not.toContain('not projectable');
        // Two timed badges at T18+: 13 tiers done settles it to a narrow range
        expect(timing.range).toMatchObject({ state: 'settled' });
        expect(html).toContain(`~T${timing.range.low}–${timing.range.high}`);
        expect(timing.range.low).toBeLessThanOrEqual(timing.expectedTier);
        expect(timing.range.high).toBeGreaterThanOrEqual(timing.expectedTier);
        expect(timing.expectedTier).toBeGreaterThan(18);
    });

    test('the Expected row does not need a pace to draw', () => {
        // An unjoined card has no bar, so `analysis.pace` is null — and the
        // tooltip's flat-rate comparison used to read it unguarded, which threw
        // the whole block away the moment an expected tier came back.
        const record = carded({ tierSeenAt: { 17: now, 18: now + 300_000, 19: now + 640_000 } });
        const timing = tierTimingForecast(record, { timeLeftMs: 30 * 60_000, now: now + 640_000 });
        const analysis = analyseTrial(record, { timeLeftMs: 30 * 60_000 });
        expect(analysis.pace).toBeNull();

        const html = renderTrialBlock(analysis, 40, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });
        expect(html).toContain('Expected');
        expect(html).toContain('falling');
    });

    test('a trial that has banked the last tier forecasts nothing above it', () => {
        // T21 is the end of the ladder. The reported card read "Next tier in ~a
        // few seconds", "Before it ends ~0 more tiers" and "Expected ~T21" — all
        // of them about a T22 that does not exist.
        const record = carded({
            level: 300,
            tier: 21,
            pointsByTier: { 21: 2278 },
            tierSeenAt: { 20: now, 21: now + 320_000 },
        });
        const timing = tierTimingForecast(record, {
            timeLeftMs: 30 * 60_000,
            now: now + 320_000,
            participants: 40,
            workBase: 40_000,
            bankedTiers: 21,
        });
        expect(timing.atFinalTier).toBe(true);
        expect(timing.etaMsToNextTier).toBeNull();
        expect(timing.tiersBeforeEnd).toBeNull();

        const analysis = analyseTrial(record, { timeLeftMs: 30 * 60_000, participants: 40 });
        expect(analysis.tiersClearedSoFar).toBe(21);

        const html = renderTrialBlock(analysis, 40, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });

        expect(html).toContain('Final tier');
        expect(html).toContain('nothing above it');
        expect(html).not.toContain('Next tier in');
        expect(html).not.toContain('Before it ends');
        expect(html).not.toContain('Next tier work');
        expect(html).not.toContain('Expected');

        // The rate is a real measurement and stays, as does what it banked
        expect(html).toContain('Est. fill');
        expect(html).toContain('Banked');
    });

    test('a trial still fighting the last tier keeps every forecast row', () => {
        // Banked 20, fighting T21 — reaching the top of the ladder is a genuine
        // forecast and must not be suppressed with the finished case
        const record = carded({ level: 300, tier: 20, pointsByTier: { 20: 2278 } });
        record.tierSeenAt = { 19: now, 20: now + 320_000 };
        const timing = tierTimingForecast(record, {
            timeLeftMs: 30 * 60_000,
            now: now + 320_000,
            participants: 40,
            workBase: 40_000,
            bankedTiers: 20,
        });
        expect(timing.atFinalTier).toBeFalsy();
        expect(timing.currentTier).toBe(21);

        const html = renderTrialBlock(
            analyseTrial(record, { timeLeftMs: 30 * 60_000, participants: 40 }),
            40,
            undefined,
            {
                participating: false,
                phase: 'live',
                looseForecast: timing,
                forecast: tierTimingAsForecast(timing),
            }
        );
        expect(html).toContain('Next tier in');
        expect(html).toContain('Expected');
        expect(html).not.toContain('Final tier');
    });

    test('the live Milking card: its last tier took 520 s, so the next is minutes away, not hours', async () => {
        // Drawn as "Est. fill ~13 work/s (falling ~1925%/tier) · Next tier in
        // ~2h 59m · Before it ends ~0 more tiers · Expected ~T18" with 26m51s left
        const { RENDERED_AT, SIGNED_UP, TILES, TIME_LEFT_AT_RENDER_MS } =
            await import('./guild-trial-tier-clears.fixture.js');
        const record = carded({ level: 270, tier: 18, pointsByTier: {}, ...TILES.milking });
        const options = { timeLeftMs: TIME_LEFT_AT_RENDER_MS, participants: SIGNED_UP.milking, now: RENDERED_AT };
        const analysis = analyseTrial(record, options);
        expect(analysis.tiersClearedSoFar).toBe(18);
        const timing = tierTimingForecast(record, {
            ...options,
            workBase: 40_000,
            bankedTiers: analysis.tiersClearedSoFar,
        });
        const html = renderTrialBlock(analysis, SIGNED_UP.milking, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });
        const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

        expect(text).toContain('Last tier T18 took 8m 45s');
        expect(text).toMatch(/Next tier in ~1[12]m/);
        // Four timed intervals, the rate falling: the range is ±1 around the T19 the walk reaches
        expect(text).toContain('Before it ends ~0–2 more tiers');
        expect(text).toContain('Expected ~T18–20');
        const falling = Number(text.match(/falling ~(\d+)%\/tier/)?.[1]);
        expect(falling).toBeGreaterThan(0);
        expect(falling).toBeLessThanOrEqual(50);
        expect(text).not.toContain('2h');
    });

    test('a card whose rate has no work base to price it still states the tier it timed', () => {
        const record = carded({ tierSeenAt: { 16: now, 17: now + 300_000, 18: now + 640_000 } });
        const timing = tierTimingForecast(record, { timeLeftMs: 30 * 60_000, now: now + 640_000 });
        expect(timing.workPerSecond).toBeNull();
        const html = renderTrialBlock(analyseTrial(record, { timeLeftMs: 30 * 60_000 }), 40, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
        });

        expect(html).not.toContain('Est. fill');
        expect(html).toContain('Last tier');
        expect(html).toContain('T18 took 5m 45s (rate falling');
    });
});

describe('the tier badge a card wears beside its level', () => {
    test('a level identifies the tier, on the pairs read off live cards', () => {
        expect(badgeText({ level: 250 })).toBe('T16');
        expect(badgeText({ level: 260 })).toBe('T17');
        expect(badgeText({ level: 290 })).toBe('T20');
    });

    test('at the level cap the badge reads the last tier, with no "+" promising one above it', () => {
        // T21 is the last trial tier there is, so Lv.300 is T21 exactly — the
        // "+" used to advertise a ladder the game does not have
        expect(badgeText({ level: 300 })).toBe('T21');
        expect(badgeText({ level: 300 })).not.toContain('+');
    });

    test('a banked count above the ladder is clamped rather than drawn as a tier', () => {
        // Nothing can bank 24 tiers when there are 21; a miscount must not put
        // "T24" on a card
        expect(badgeText({ level: 300, bankedTiers: 24 })).toBe('T21');
    });

    test('a badge never reads below what is banked', () => {
        expect(badgeText({ level: 250, bankedTiers: 18 })).toBe('T18');
    });

    test('a level below the first trial level is not a trial tier', () => {
        // A guild *building*'s "Lv. 10 / 20" shares the tile-summary class
        expect(badgeText({ level: 20 })).toBeNull();
        expect(badgeText({ level: null })).toBeNull();
    });
});

describe('participantCounts', () => {
    const tracker = (members, week = '2026-07-31T00:00:00Z') => ({
        getCurrentWeekStartAt: () => week,
        getMemberList: () => members,
        getMemberMeta: (id) => members.find((member) => member.characterID === id) || null,
    });

    test('counts sign-ups made for the current week, per trial', () => {
        const counts = participantCounts(
            tracker([
                {
                    characterID: '1',
                    signupWeekStartAt: '2026-07-31T00:00:00Z',
                    signedUpSkillingTrialHrid: '/guild_trials/milking',
                    signedUpCombatTrialHrid: '/guild_trials/chameleon',
                },
                {
                    characterID: '2',
                    signupWeekStartAt: '2026-07-31T00:00:00Z',
                    signedUpSkillingTrialHrid: '/guild_trials/milking',
                    signedUpCombatTrialHrid: '',
                },
            ])
        );

        expect(counts).toEqual({ '/guild_trials/milking': 2, '/guild_trials/chameleon': 1 });
    });

    test('a sign-up from last week does not inflate the current penalty', () => {
        const counts = participantCounts(
            tracker([
                {
                    characterID: '1',
                    signupWeekStartAt: '2026-07-24T00:00:00Z',
                    signedUpCombatTrialHrid: '/guild_trials/chameleon',
                },
            ])
        );

        expect(counts).toEqual({});
    });

    test('no tracker at all is no counts', () => {
        expect(participantCounts({})).toEqual({});
    });
});

describe('renderTrialBlock', () => {
    test('says it is measuring before there is a second reading', () => {
        const html = renderTrialBlock(analyseTrial(record({ samples: [] })), 0);
        expect(html).toContain('measuring');
    });

    test('names the rate and the ETA once there is one', () => {
        const analysis = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
            }),
            { timeLeftMs: 30 * 60_000 }
        );
        const html = renderTrialBlock(analysis, 21);

        expect(html).toContain('Party DPS');
        expect(html).toContain('Kill in');
        expect(html).toContain('Banked');
    });

    test('a skilling trial is captioned as a fill, not as damage', () => {
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                samples: [
                    { t: now, readings: [{ current: 0, max: 1000 }] },
                    { t: now + 1000, readings: [{ current: 100, max: 1000 }] },
                ],
            }),
            { timeLeftMs: 60_000 }
        );

        expect(renderTrialBlock(analysis, 3)).toContain('Fill rate');
    });
});

describe('tokenPayoutLine', () => {
    beforeEach(() => {
        game.clientData = {};
        game.prices = {};
        game.settingValues = {};
    });

    test('an unpriceable token payout is left as the bare count it always was', () => {
        const row = tokenPayoutLine(500, 'Half the base points.');

        expect(row.value).toBe('500');
        expect(row.title).toBe('Half the base points.');
    });

    test('a priceable one carries the gold value and says it is derived', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
                '/items/bronze_bar': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };
        game.prices = { '/items/bronze_bar': { ask: 100 } };

        const row = tokenPayoutLine(500, 'Half the base points.');

        // Both halves in full: 500 tokens, and the gold they convert to
        expect(row.value).toContain('500 (');
        expect(row.value).toContain('≈1,000,000g');
        expect(row.value).toContain('via credit exchange');
        expect(row.title).toContain('Half the base points.');
    });

    test('a token is valued at what the materials cost to buy, whatever a custom sell price says', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
                '/items/bronze_bar': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };
        game.prices = { '/items/bronze_bar': { ask: 100, custom: { buy: 100, sell: 900 } } };

        expect(tokenPayoutLine(500, 'Half the base points.').value).toContain('≈1,000,000g');
    });

    test('showGold:false keeps the count and drops the gold, even when priceable', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
                '/items/bronze_bar': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };
        game.prices = { '/items/bronze_bar': { ask: 100 } };

        const row = tokenPayoutLine(500, 'Half the base points.', { showGold: false });

        expect(row.value).toBe('500');
        expect(row.value).not.toContain('via credit exchange');
        expect(row.title).toBe('Half the base points.');
    });
});

describe('ownParticipation', () => {
    // Confirmed by the user: the In Progress tab only ever shows the trials this
    // character signed up for, so a card for anybody else's trial can never
    // receive a reading. Knowing which is which is what lets the block say that
    // instead of promising a measurement that cannot arrive.
    const tracker = (meta) => ({
        getMemberMeta: (id) => (String(id) === '30404' ? meta : null),
        getCurrentWeekStartAt: () => '2026-07-31T00:00:00Z',
    });

    test('signed up for this trial, this week', () => {
        const meta = {
            signedUpCombatTrialHrid: '/guild_trials/trial_chameleon',
            signedUpSkillingTrialHrid: '',
            signupWeekStartAt: '2026-07-31T00:00:00Z',
        };
        expect(ownParticipation('Trial Chameleon', { tracker: tracker(meta), characterId: 30404 })).toBe(true);
        expect(ownParticipation('Alchemy', { tracker: tracker(meta), characterId: 30404 })).toBe(false);
    });

    test('an id that arrived as a number and is asked for as a string is the same member', () => {
        const meta = {
            signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            signupWeekStartAt: '2026-07-31T00:00:00Z',
        };
        expect(ownParticipation('Alchemy', { tracker: tracker(meta), characterId: '30404' })).toBe(true);
    });

    test('last week’s sign-up is not this week’s', () => {
        const meta = {
            signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            signupWeekStartAt: '2026-07-24T00:00:00Z',
        };
        expect(ownParticipation('Alchemy', { tracker: tracker(meta), characterId: 30404 })).toBe(false);
    });

    test('signed up for nothing is not in it', () => {
        const meta = { signedUpSkillingTrialHrid: '', signedUpCombatTrialHrid: '' };
        expect(ownParticipation('Alchemy', { tracker: tracker(meta), characterId: 30404 })).toBe(false);
    });

    test('no sign-up sheet at all is unknown, not an accusation', () => {
        expect(ownParticipation('Alchemy', { tracker: tracker(null), characterId: 30404 })).toBeNull();
        expect(ownParticipation('Alchemy', { tracker: tracker({}), characterId: null })).toBeNull();
    });
});

describe('withScrollKept', () => {
    test('puts every scrolled ancestor back where it was', () => {
        document.body.innerHTML = '<div id="outer"><div id="inner"><div id="leaf"></div></div></div>';
        const outer = document.getElementById('outer');
        const inner = document.getElementById('inner');
        const leaf = document.getElementById('leaf');
        Object.defineProperty(outer, 'scrollTop', { value: 120, writable: true, configurable: true });
        Object.defineProperty(inner, 'scrollTop', { value: 40, writable: true, configurable: true });

        withScrollKept(leaf, () => {
            // What a browser does when the content it is scrolling changes height
            outer.scrollTop = 0;
            inner.scrollTop = 0;
        });

        expect(outer.scrollTop).toBe(120);
        expect(inner.scrollTop).toBe(40);
    });

    test('a page nobody has scrolled is left alone, and the return value passes through', () => {
        document.body.innerHTML = '<div id="leaf"></div>';
        const leaf = document.getElementById('leaf');

        expect(withScrollKept(leaf, () => 'done')).toBe('done');
    });

    test('a throwing change still restores the scroll', () => {
        document.body.innerHTML = '<div id="outer"><div id="leaf"></div></div>';
        const outer = document.getElementById('outer');
        const leaf = document.getElementById('leaf');
        Object.defineProperty(outer, 'scrollTop', { value: 80, writable: true, configurable: true });

        expect(() =>
            withScrollKept(leaf, () => {
                outer.scrollTop = 0;
                throw new Error('nope');
            })
        ).toThrow('nope');
        expect(outer.scrollTop).toBe(80);
    });
});

describe('mergeWaveTiles', () => {
    const tile = (name, kind, readings, extra = {}) => ({
        element: { id: `${name}-${readings?.[0]?.current ?? 'x'}` },
        name,
        kind,
        readings: readings || [],
        completed: false,
        level: null,
        tier: null,
        ...extra,
    });

    test('two same-named enemy cards fold into one wave with summed health', () => {
        const badgers = [
            tile('Trial Badger', 'combat', [
                { current: 430235, max: 479895 },
                { current: 448475, max: 448500 },
            ]),
            tile('Trial Badger', 'combat', [
                { current: 473164, max: 479895 },
                { current: 448475, max: 448500 },
            ]),
        ];

        const merged = mergeWaveTiles(badgers);
        expect(merged).toHaveLength(1);
        // Health (index 0) and mana (index 1) each summed across both cards
        expect(merged[0].readings).toEqual([
            { current: 903399, max: 959790 },
            { current: 896950, max: 897000 },
        ]);
        expect(merged[0].waveSize).toBe(2);
        expect(merged[0].name).toBe('Trial Badger');
    });

    test('different trials are left alone, in document order', () => {
        const tiles = [
            tile('Woodcutting', 'skilling', [{ current: 10, max: 100 }]),
            tile('Trial Jellyfish', 'combat', [{ current: 5, max: 50 }]),
        ];
        expect(mergeWaveTiles(tiles)).toEqual(tiles);
    });

    test('a wave is completed only once every enemy in it is down', () => {
        const one = mergeWaveTiles([
            tile('Trial Badger', 'combat', [{ current: 0, max: 100 }], { completed: true }),
            tile('Trial Badger', 'combat', [{ current: 40, max: 100 }], { completed: false }),
        ]);
        expect(one[0].completed).toBe(false);

        const both = mergeWaveTiles([
            tile('Trial Badger', 'combat', [{ current: 0, max: 100 }], { completed: true }),
            tile('Trial Badger', 'combat', [{ current: 0, max: 100 }], { completed: true }),
        ]);
        expect(both[0].completed).toBe(true);
    });

    test('a lone card, an empty list, or nothing passes straight through', () => {
        const solo = [tile('Trial Badger', 'combat', [{ current: 1, max: 2 }])];
        expect(mergeWaveTiles(solo)).toBe(solo);
        expect(mergeWaveTiles([])).toEqual([]);
        expect(mergeWaveTiles(null)).toEqual([]);
    });
});

describe('placeTrialBlock', () => {
    // Devtools, from the tab the user actually has: our block measured 126 ×
    // 152.8 as a *Grid Item* — one cell of a four-column grid, not the full-width
    // row `grid-column: 1 / -1` was supposed to give it — while the "Combat
    // Trial" section label beside it is a 525.6-wide *Flex Item* of an outer box.
    // Two different layouts in one panel, which is why this measures rather than
    // assumes.
    /**
     * A container holding two cards.
     * @param {string} css - Inline style for the container
     * @returns {{root: Element, container: Element, card: Element}} The pieces
     */
    function layout(css) {
        document.body.innerHTML =
            `<div class="GuildPanel_guildPanel__r"><div id="grid" style="${css}">` +
            '<div id="card" class="GuildPanel_tile__a">Trial Chameleon</div>' +
            '<div class="GuildPanel_tile__b">Alchemy</div></div>' +
            '<div class="GuildPanel_sectionLabel__s">Combat Trial</div></div>';
        return {
            root: document.querySelector('[class*="GuildPanel_guildPanel"]'),
            container: document.getElementById('grid'),
            card: document.getElementById('card'),
        };
    }

    /** @returns {Element} A fresh block */
    const newBlock = () => {
        const block = document.createElement('div');
        block.className = 'mwi-trial-info';
        block.innerHTML = '<div>Banked 3 tiers</div>';
        return block;
    };

    /**
     * The In Progress combat view, as the game draws it.
     * @param {number} bosses - How many boss cards the wave has
     * @returns {{root: Element, monsters: Element, grid: Element, cards: Element[]}} The pieces
     */
    function fightLayout(bosses) {
        const bossCards = Array.from(
            { length: bosses },
            (_, index) => `<div id="boss${index + 1}" class="BattlePanel_combatUnit__z">Trial Badger</div>`
        ).join('');
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r"><div class="GuildPanel_inProgressTab__i">' +
            '<div class="BattlePanel_battlePanel__p">' +
            '<div class="BattlePanel_battleArea__x" style="display:flex">' +
            '<div id="monsters" class="BattlePanel_monstersArea__y">' +
            '<div id="grid" class="BattlePanel_combatUnitGrid__g" ' +
            'style="display:grid; grid-template-columns:176px 176px 176px 176px">' +
            '<div id="payout" class="mwi-trial-info" data-mwi-block="payout">Trial payout</div>' +
            `${bossCards}</div></div></div></div></div></div>`;
        return {
            root: document.querySelector('[class*="GuildPanel_guildPanel"]'),
            monsters: document.getElementById('monsters'),
            grid: document.getElementById('grid'),
            cards: Array.from({ length: bosses }, (_, index) => document.getElementById(`boss${index + 1}`)),
        };
    }

    describe('the combat readout under the bosses', () => {
        const setWidth = (el, prop, value) => Object.defineProperty(el, prop, { value, configurable: true });
        const bossCountsAndWidths = [1, 2, 4].map((bosses) => [bosses, 704]);

        for (const [bosses, width] of bossCountsAndWidths) {
            test(`${bosses} boss(es) in a ${width}px grid: the block is the last item, below the cards, never in the payout's place`, () => {
                const { root, grid, cards } = fightLayout(bosses);
                setWidth(grid, 'clientWidth', width);
                const block = newBlock();
                expect(placeTrialBlock(root, cards[0], block, 'Trial Badger')).toBe('fight-below');
                expect(grid.lastElementChild).toBe(block);
                expect(block.previousElementSibling).toBe(cards[bosses - 1]);
                expect(grid.firstElementChild).toBe(document.getElementById('payout'));
                // nothing on the game's grid was rewritten
                expect(grid.style.gridTemplateColumns).toBe('176px 176px 176px 176px');
                expect(blockNearAnchor(block, cards[0], root)).toBe(true);
            });
        }

        describe('on a phone-sized fight', () => {
            /** The fight panel with the consumables and ability pieces the game draws beside the battle area */
            function phoneFight(bosses, width) {
                const fight = fightLayout(bosses);
                setWidth(fight.grid, 'clientWidth', width);
                const panel = document.querySelector('[class*="BattlePanel_battlePanel"]');
                panel.insertAdjacentHTML(
                    'beforeend',
                    '<div id="consumables" class="BattlePanel_combatConsumables__c" style="display:flex">c</div>' +
                        '<div id="abilities" class="BattlePanel_combatAbilities__a" style="width:50%; flex:0 0 auto">' +
                        '<div id="abilityGrid" class="BattlePanel_combatAbilityGrid__g" ' +
                        'style="grid-template-columns:repeat(4, 40px)">' +
                        '<i></i><i></i><i></i><i></i><i></i></div></div>'
                );
                return {
                    ...fight,
                    battle: document.querySelector('[class*="BattlePanel_battleArea"]'),
                    consumables: document.getElementById('consumables'),
                    abilities: document.getElementById('abilities'),
                    abilityGrid: document.getElementById('abilityGrid'),
                };
            }

            for (const bosses of [1, 2, 4]) {
                test(`${bosses} boss(es): the readout follows the battle area and the panel is flattened`, () => {
                    const { root, grid, cards, battle, consumables, abilities, abilityGrid } = phoneFight(bosses, 300);
                    const block = newBlock();
                    expect(placeTrialBlock(root, cards[0], block, 'Trial Badger')).toBe('fight-phone');
                    expect(battle.nextElementSibling).toBe(block);
                    expect(grid.contains(block)).toBe(false);
                    expect(consumables.style.display).toBe('none');
                    expect(abilityGrid.style.gridTemplateColumns).toBe('repeat(5, 31.5px)');
                    expect(abilityGrid.style.gridAutoFlow).toBe('column');
                    expect(abilities.style.width).toBe('auto');
                    expect(abilities.style.flex).toContain('1 1 auto');
                    expect(blockNearAnchor(block, cards[0], root)).toBe(true);
                });
            }

            test('a wide trial fight is left as it was', () => {
                const { root, grid, cards, consumables, abilities, abilityGrid } = phoneFight(2, 704);
                const block = newBlock();
                expect(placeTrialBlock(root, cards[0], block, 'Trial Badger')).toBe('fight-below');
                expect(grid.lastElementChild).toBe(block);
                expect(consumables.style.display).toBe('flex');
                expect(abilityGrid.style.gridTemplateColumns).toBe('repeat(4, 40px)');
                expect(abilities.style.width).toBe('50%');
            });

            test('a fight with no trial readout is never touched', () => {
                const { consumables, abilities, abilityGrid } = phoneFight(2, 300);
                restoreFightGrids(document);
                expect(consumables.style.display).toBe('flex');
                expect(abilityGrid.style.gridTemplateColumns).toBe('repeat(4, 40px)');
                expect(abilities.style.width).toBe('50%');
            });

            test('taking the readout down restores every style the game had', () => {
                const { root, cards, consumables, abilities, abilityGrid } = phoneFight(2, 300);
                const block = newBlock();
                placeTrialBlock(root, cards[0], block, 'Trial Badger');
                placeTrialBlock(root, cards[0], block, 'Trial Badger');
                block.remove();
                restoreFightGrids(document);
                expect(consumables.style.display).toBe('flex');
                expect(abilityGrid.style.gridTemplateColumns).toBe('repeat(4, 40px)');
                expect(abilityGrid.style.gridAutoFlow).toBe('');
                expect(abilities.style.width).toBe('50%');
                expect(abilities.style.flex).toContain('0 0 auto');
                expect(document.querySelector('[data-mwi-phone]')).toBeNull();
            });

            test('leaving narrow mode moves the readout back under the bosses and restores the panel', () => {
                const { root, grid, cards, battle, consumables, abilityGrid } = phoneFight(2, 300);
                const block = newBlock();
                placeTrialBlock(root, cards[0], block, 'Trial Badger');
                setWidth(grid, 'clientWidth', 704);
                expect(blockNearAnchor(block, cards[0], root)).toBe(false);
                expect(placeTrialBlock(root, cards[0], block, 'Trial Badger')).toBe('fight-below');
                expect(grid.lastElementChild).toBe(block);
                expect(battle.nextElementSibling).not.toBe(block);
                expect(consumables.style.display).toBe('flex');
                expect(abilityGrid.style.gridTemplateColumns).toBe('repeat(4, 40px)');
                expect(blockNearAnchor(block, cards[0], root)).toBe(true);
            });

            test('the payout still sits above the battle area', () => {
                const { root, cards, battle, monsters } = phoneFight(2, 300);
                document.getElementById('payout').remove();
                placeTrialBlock(root, cards[0], newBlock(), 'Trial Badger');
                guildTrials.sectionFolds = {};
                guildTrials._renderPayout(
                    root,
                    [{ name: 'Trial Badger', type: 'combat', banked: 3, projected: 15, tierKnown: true }],
                    cards[0],
                    {
                        buildersHall: { bonus: 0.2, level: 5, rules: null, source: 'test' },
                        treasury: { bonus: 0.3, level: 5 },
                    }
                );
                const payout = document.querySelector('[data-mwi-block="payout"]');
                expect(monsters.contains(payout)).toBe(false);
                expect(payout.nextElementSibling).toBe(battle);
            });
        });

        test('a wave remount that changes the boss count puts the readout back on its own last row, once', () => {
            const { root, grid, cards } = fightLayout(2);
            let placed = 0;
            const opts = {
                html: '<div>x</div>',
                style: 'grid-column:1 / -1; grid-row:auto;',
                anchored: (b) => blockNearAnchor(b, cards[0], root),
                place: (b) => {
                    placed += 1;
                    return placeTrialBlock(root, cards[0], b, 'Trial Badger');
                },
            };
            const block = guildTrials._placeBlock(root, 'tile:wave', opts);
            guildTrials._placeBlock(root, 'tile:wave', opts);
            expect(placed).toBe(1);
            // the wave ends and four swarm bosses mount after the block
            for (let i = 0; i < 4; i += 1) {
                const boss = document.createElement('div');
                boss.className = 'BattlePanel_combatUnit__z';
                grid.appendChild(boss);
            }
            guildTrials._placeBlock(root, 'tile:wave', opts);
            expect(placed).toBe(2);
            expect(grid.lastElementChild).toBe(block);
            guildTrials._placeBlock(root, 'tile:wave', opts);
            expect(placed).toBe(2);
        });

        test('the payout is never placed inside the monsters area', () => {
            const { root, monsters, grid, cards } = fightLayout(2);
            document.getElementById('payout').remove();
            const block = newBlock();
            placeTrialBlock(root, cards[0], block, 'Trial Badger');
            guildTrials.sectionFolds = {};
            guildTrials._renderPayout(
                root,
                [{ name: 'Trial Badger', type: 'combat', banked: 3, projected: 15, tierKnown: true }],
                cards[0],
                {
                    buildersHall: { bonus: 0.2, level: 5, rules: null, source: 'test' },
                    treasury: { bonus: 0.3, level: 5 },
                }
            );
            const payout = document.querySelector('[data-mwi-block="payout"]');
            expect(payout).toBeTruthy();
            expect(monsters.contains(payout)).toBe(false);
            expect(grid.contains(payout)).toBe(false);
            expect(payout.nextElementSibling).toBe(document.querySelector('[class*="BattlePanel_battleArea"]'));
        });
    });

    test('a composite wave anchored on the monsters area finds the grid beneath it', () => {
        // Trial Swarm has no card of its own, so the tile stands on the monsters
        // area itself — the grid is below the anchor rather than above it.
        const { root, monsters, grid, cards } = fightLayout(4);
        const block = newBlock();

        expect(placeTrialBlock(root, monsters, block, 'Trial Swarm')).toBe('fight-below');
        expect(grid.lastElementChild).toBe(block);
        expect(block.previousElementSibling).toBe(cards[3]);
    });

    test('a placed sidecar reads as anchored, and a boss mounting after it does not', () => {
        // Anchored on the first boss but living after the last: an adjacency test
        // would call every correctly placed sidecar displaced and yank it out on
        // every five-second pass.
        const { root, grid, cards } = fightLayout(4);
        const block = newBlock();
        placeTrialBlock(root, cards[0], block, 'Trial Badger');

        expect(blockNearAnchor(block, cards[0], root)).toBe(true);

        // A wave boundary remounts the bosses after the block; it has to move back
        const late = document.createElement('div');
        late.className = 'BattlePanel_combatUnit__z';
        grid.appendChild(late);
        expect(blockNearAnchor(block, cards[0], root)).toBe(false);
    });

    test('a multi-enemy fight grid places its box below the grid, like a single boss', () => {
        // The In Progress enemy grid is not a tile grid: a two-badger wave must
        // not gather its box into a narrow mirrored cell, but place it full-width
        // below the grid — the same path a single boss (a one-column grid) takes.
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div class="BattlePanel_battleArea__x" style="display:flex">' +
            '<div id="monsters" class="BattlePanel_monstersArea__y">' +
            '<div id="grid" style="display:grid; grid-template-columns:176px 176px 176px 176px">' +
            '<div id="card" class="BattlePanel_combatUnit__z">Trial Badger</div>' +
            '</div></div></div></div>';
        const root = document.querySelector('[class*="GuildPanel_guildPanel"]');
        const monsters = document.getElementById('monsters');
        const grid = document.getElementById('grid');
        const card = document.getElementById('card');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Trial Badger')).toBe('after-container');
        // Below the enemy grid, in the monsters area — not a mirrored grid row,
        // and not absolutely positioned over the panel (which caused a scrollbar)
        expect(grid.querySelector('.mwi-trial-box-row')).toBeNull();
        expect(monsters.contains(block)).toBe(true);
        expect(grid.nextElementSibling).toBe(block);
        expect(block.style.width).toBe('100%');
    });

    test('a grid gathers its boxes into one full-width row beneath the tiles', () => {
        const { root, container, card } = layout('display:grid; grid-template-columns:126px 126px 126px 126px');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Trial Chameleon')).toBe('row');
        // A single shared row, spanning every column and deferred past the tiles,
        // and mirroring the tile grid's own columns so the boxes line up under them
        const row = container.querySelector('.mwi-trial-box-row');
        expect(row).not.toBeNull();
        expect(row.style.gridColumn).toBe('1 / span 4');
        expect(row.style.order).toBe('1');
        expect(row.style.display).toBe('grid');
        expect(row.style.gridTemplateColumns).toBe('126px 126px 126px 126px');
        expect(row.contains(block)).toBe(true);
    });

    test('on a phone the row puts each value under its label, through one page style', () => {
        const { root, container } = layout('display:grid; grid-template-columns:80px 80px 80px 80px');
        document.getElementById('mwi-trial-box-row-style')?.remove();
        placeTrialBlock(root, container.children[0], newBlock(), 'Trial Chameleon');
        placeTrialBlock(root, container.children[1], newBlock(), 'Alchemy');

        const styles = document.querySelectorAll('#mwi-trial-box-row-style');
        expect(styles).toHaveLength(1);
        expect(styles[0].textContent).toContain('@media (max-width: 600px)');
        expect(styles[0].textContent).toMatch(
            /\.mwi-trial-box-row \[data-mwi-row\] \{ grid-template-columns: minmax\(0, 1fr\)/
        );
    });

    test('every box in the grid joins the same row, in order', () => {
        const { root, container } = layout('display:grid; grid-template-columns:126px 126px 126px 126px');
        // Two tiles, two boxes: they must share one row, not fill the cells beside the tiles
        const first = newBlock();
        const second = newBlock();
        placeTrialBlock(root, container.children[0], first, 'Trial Chameleon');
        placeTrialBlock(root, container.children[1], second, 'Alchemy');

        const rows = container.querySelectorAll('.mwi-trial-box-row');
        expect(rows).toHaveLength(1);
        expect([...rows[0].children]).toEqual([first, second]);
    });

    test('a tile nested in the tab grid joins the outer grid row, not the one-cell tile', () => {
        // The live shape: each trial tile is its own single-column grid, sitting
        // inside the tab's four-column tile grid. Anchored to the inner tile, the
        // box must land in the shared row on the *outer* grid — otherwise it fills
        // the next cell beside the tile, not the row beneath.
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div id="tabgrid" style="display:grid; grid-template-columns:126px 126px 126px 126px">' +
            '<div id="tile" style="display:grid; grid-template-columns:126px">' +
            '<div id="card" class="GuildPanel_tileBottom__t">Tailoring</div></div>' +
            '<div id="tile2" style="display:grid; grid-template-columns:126px">Brewing</div>' +
            '</div></div>';
        const root = document.querySelector('[class*="GuildPanel_guildPanel"]');
        const card = document.getElementById('card');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Tailoring')).toBe('row');
        const row = document.getElementById('tabgrid').querySelector('.mwi-trial-box-row');
        expect(row).not.toBeNull();
        expect(row.style.gridColumn).toBe('1 / span 4');
        expect(row.contains(block)).toBe(true);
    });

    test('a grid that declares no columns is left alone and the block goes after it', () => {
        // This is the reported case. `-1` resolves against the explicit grid, so
        // on a container with implicit columns `1 / -1` is a single cell — 126px
        // wide, exactly as devtools measured it.
        const { root, container, card } = layout('display:grid');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Trial Chameleon')).toBe('after-container');
        expect(container.contains(block)).toBe(false);
        expect(block.previousElementSibling).toBe(container);
        // Away from its card, so it says which card it is
        expect(block.textContent).toContain('Trial Chameleon');
        // And before the next section's label, which it used to collide with
        expect(block.nextElementSibling.className).toContain('GuildPanel_sectionLabel');
    });

    test('a wrapping flex row gives it a line of its own', () => {
        const { root, card } = layout('display:flex; flex-wrap:wrap');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Trial Chameleon')).toBe('after-card');
        expect(block.style.flexBasis).toBe('100%');
        expect(block.previousElementSibling).toBe(card);
    });

    test('a flex row that does not wrap would squash the cards, so it goes after', () => {
        const { root, container, card } = layout('display:flex');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Trial Chameleon')).toBe('after-container');
        expect(container.contains(block)).toBe(false);
    });

    test('a card two non-wrapping rows deep escapes both, not just one', () => {
        // The skilling In Progress panel: a column holds a battleArea row, which
        // holds the roster and a challengeArea row, which holds the card. Escaping
        // one row leaves the block in the battleArea, still squashing the roster and
        // card to 44px — it has to climb out of both to the column.
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div id="col" style="display:flex; flex-direction:column">' +
            '<div id="battle" style="display:flex; flex-direction:row">' +
            '<div id="roster">roster</div>' +
            '<div id="challenge" style="display:flex; flex-direction:row">' +
            '<div id="card" class="GuildPanel_tile__a">Cheesesmithing</div>' +
            '</div></div>' +
            '<div id="info">info</div>' +
            '</div></div>';
        const root = document.querySelector('[class*="GuildPanel_guildPanel"]');
        const card = document.getElementById('card');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block, 'Cheesesmithing')).toBe('after-container');
        // Out of both rows
        expect(document.getElementById('challenge').contains(block)).toBe(false);
        expect(document.getElementById('battle').contains(block)).toBe(false);
        // Landed in the column, right after the battle row, on its own full line
        expect(block.parentElement).toBe(document.getElementById('col'));
        expect(block.previousElementSibling).toBe(document.getElementById('battle'));
        expect(block.style.flexBasis).toBe('100%');
    });

    test('ordinary flow needs nothing but being a block', () => {
        const { root, card } = layout('');
        const block = newBlock();

        expect(placeTrialBlock(root, card, block)).toBe('after-card');
        expect(block.previousElementSibling).toBe(card);
        expect(block.style.gridColumn).toBe('');
    });

    test('a card inside a dialog is refused, not decorated', () => {
        // The boss's stat popup is headed with a trial name over a level, which
        // is what a card is recognised by — so placement is the last point at
        // which "this is not the guild panel" can still be said
        document.body.innerHTML =
            '<div id="root"><div class="Modal_modalContainer__m" role="dialog">' +
            '<div class="GuildPanel_tile__a" id="popup-card">Trial Chameleon Lv.110</div>' +
            '</div></div>';
        const block = newBlock();
        const card = document.getElementById('popup-card');

        expect(placeTrialBlock(document.getElementById('root'), card, block, 'Trial Chameleon')).toBe('refused');
        expect(card.contains(block)).toBe(false);
        expect(document.body.contains(block)).toBe(false);
    });

    test('a card with nothing around it keeps the block inside itself', () => {
        document.body.innerHTML = '<div id="lone" class="GuildPanel_tile__a">Alchemy</div>';
        const card = document.getElementById('lone');
        const block = newBlock();

        expect(placeTrialBlock(card, card, block)).toBe('after-card');
        expect(card.contains(block)).toBe(true);
    });
});

describe('the skilling readout under the card', () => {
    const setWidth = (el, prop, value) => Object.defineProperty(el, prop, { value, configurable: true });
    function layout(rowWidth) {
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r"><div id="col" style="display:flex; flex-direction:column">' +
            '<div id="battle" class="SkillingInstancePanel_battleArea__b" style="display:flex; flex-direction:row">' +
            '<div id="roster">roster</div>' +
            '<div id="challenge" class="SkillingInstancePanel_challengeArea__c" ' +
            'style="display:flex; flex-direction:row; justify-content:center">' +
            '<div id="card" class="SkillingInstancePanel_skillingUnit__u">Tailoring</div>' +
            '</div></div></div></div>';
        const card = document.getElementById('card');
        const challenge = document.getElementById('challenge');
        setWidth(challenge, 'clientWidth', rowWidth);
        setWidth(card, 'offsetWidth', 77);
        return {
            root: document.querySelector('[class*="GuildPanel_guildPanel"]'),
            card,
            challenge,
            battle: document.getElementById('battle'),
            block: Object.assign(document.createElement('div'), { className: 'mwi-trial-info' }),
        };
    }

    for (const [label, width] of [
        ['narrow', 187],
        ['wide', 715],
        ['unmeasured', 0],
    ]) {
        test(`a ${label} row is stacked: column, card centered, readout right after it`, () => {
            const { root, card, challenge, battle, block } = layout(width);
            expect(placeTrialBlock(root, card, block, 'Tailoring')).toBe('row-stacked');
            expect(card.nextElementSibling).toBe(block);
            expect(challenge.contains(block)).toBe(true);
            expect(challenge.style.flexDirection).toBe('column');
            expect(challenge.style.justifyContent).toBe('flex-start');
            expect(challenge.style.paddingTop).toBe('6px');
            expect(challenge.style.paddingBottom).toBe('4px');
            expect(card.style.marginTop).toBe('auto');
            expect(card.style.marginBottom).toBe('auto');
            expect(battle.nextElementSibling).toBeNull();
            expect(blockNearAnchor(block, card, root)).toBe(true);
        });
    }

    // Codex P2 on #1009: the breakpoint was card + 170, so a ~300 px row passed as wide and its
    // three 170 px columns clipped. Stacked, the row needs the three columns and their gaps.
    for (const [width, narrow] of [
        [300, true],
        [573, true],
        [574, false],
        [715, false],
        [0, false],
    ]) {
        test(`a ${width || 'unmeasured'} px row ${narrow ? 'is' : 'is not'} narrow for the three-column readout`, () => {
            const { card } = layout(width);
            expect(skillingRowNarrow(card)).toBe(narrow);
        });
    }

    test('a re-render keeps the placement stable, and a width change moves nothing', () => {
        const { root, card, challenge } = layout(715);
        let placed = 0;
        const opts = {
            html: '<div>x</div>',
            style: 'width:100%;',
            anchored: (b) => blockNearAnchor(b, card, root),
            place: (b) => {
                placed += 1;
                return placeTrialBlock(root, card, b, 'Tailoring');
            },
        };
        const block = guildTrials._placeBlock(root, 'tile:flip', opts);
        setWidth(challenge, 'clientWidth', 187);
        guildTrials._placeBlock(root, 'tile:flip', opts);
        setWidth(challenge, 'clientWidth', 715);
        guildTrials._placeBlock(root, 'tile:flip', opts);
        expect(placed).toBe(1);
        expect(card.nextElementSibling).toBe(block);
        expect(challenge.style.flexDirection).toBe('column');
    });

    test('a wide row draws the readout as three columns that clip rather than overflow', () => {
        const html = compactTrialHtml(
            '<div data-mwi-row="1"><span data-mwi-value="1" style="color:red;">~T21</span></div><p>note</p>',
            true
        );
        expect(html).toContain('white-space:nowrap');
        expect(html).toContain('text-overflow:ellipsis');
        expect(html).toContain('grid-column: 1 / -1');
        const narrow = compactTrialHtml(
            '<div data-mwi-row="1"><span data-mwi-value="1" style="color:red;">x</span></div>',
            false
        );
        expect(narrow).toContain('white-space:nowrap');
        expect(narrow).not.toContain('ellipsis');
    });

    for (const width of [187, 715]) {
        test(`the payout stays above the battle area on a ${width}px row, never inside the challenge column`, () => {
            const { root, card, challenge, battle, block } = layout(width);
            placeTrialBlock(root, card, block, 'Tailoring');
            expect(challenge.dataset.mwiStacked).toBe('1');
            const wrapper = document.createElement('div');
            document.body.append(wrapper);
            wrapper.append(document.getElementById('col'));
            guildTrials.sectionFolds = {};
            guildTrials._renderPayout(
                wrapper,
                [{ name: 'Tailoring', type: 'skilling', banked: 3, projected: 15, tierKnown: true }],
                card,
                {
                    buildersHall: { bonus: 0.2, level: 5, rules: null, source: 'test' },
                    treasury: { bonus: 0.3, level: 5 },
                }
            );
            const payout = document.querySelector('[data-mwi-block="payout"]');
            expect(payout).toBeTruthy();
            expect(challenge.contains(payout)).toBe(false);
            expect(battle.contains(payout)).toBe(false);
            expect(payout.nextElementSibling).toBe(battle);
            root.remove();
        });
    }

    test('the challenge card grows to fit its progress text, the roster card is untouched, and both restore', () => {
        const { root, card, challenge, block } = layout(715);
        card.innerHTML = '<div class="ProgressBar_text__t">145,408 / 154,560</div>';
        card.style.width = '77px';
        const rosterCard = document.createElement('div');
        rosterCard.className = 'SkillingInstancePanel_skillingUnit__u';
        rosterCard.innerHTML = '<div class="ProgressBar_text__t">x</div>';
        document.getElementById('roster').append(rosterCard);
        placeTrialBlock(root, card, block, 'Tailoring');
        expect(card.style.width).toBe('max-content');
        expect(card.style.minWidth).toBe('77px');
        expect(card.querySelector('[class*="ProgressBar_text"]').style.whiteSpace).toBe('nowrap');
        expect(rosterCard.style.width).toBe('');
        expect(rosterCard.style.minWidth).toBe('');
        expect(rosterCard.querySelector('[class*="ProgressBar_text"]').style.whiteSpace).toBe('');
        // a second placement keeps the original, not the grown width
        placeTrialBlock(root, card, block, 'Tailoring');
        block.remove();
        restoreFightGrids(document);
        expect(card.style.width).toBe('77px');
        expect(card.style.minWidth).toBe('');
        expect(card.querySelector('[class*="ProgressBar_text"]').style.whiteSpace).toBe('');
        expect(challenge.dataset.mwiStacked).toBeUndefined();
    });

    test('a card nested one level inside the row is restored too', () => {
        const { root, card, challenge, block } = layout(715);
        const wrapper = document.createElement('div');
        challenge.append(wrapper);
        wrapper.append(card);
        card.style.width = '77px';
        card.style.marginTop = '3px';
        card.innerHTML = '<div class="ProgressBar_text__t">1 / 2</div>';
        placeTrialBlock(root, card, block, 'Tailoring');
        expect(card.style.width).toBe('max-content');
        block.remove();
        restoreFightGrids(document);
        expect(card.style.width).toBe('77px');
        expect(card.style.minWidth).toBe('');
        expect(card.style.marginTop).toBe('3px');
        expect(card.style.marginBottom).toBe('');
        expect(card.querySelector('[class*="ProgressBar_text"]').style.whiteSpace).toBe('');
        expect(challenge.dataset.mwiStacked).toBeUndefined();
    });

    test('the row and the card are restored when the readout comes down', () => {
        const { root, card, challenge, block } = layout(715);
        card.style.marginTop = '3px';
        placeTrialBlock(root, card, block, 'Tailoring');
        block.dataset.mwiBlock = 'tile:x';
        block.remove();
        restoreFightGrids(document);
        expect(challenge.style.flexDirection).toBe('row');
        expect(challenge.style.justifyContent).toBe('center');
        expect(challenge.style.paddingTop).toBe('');
        expect(card.style.marginTop).toBe('3px');
        expect(card.style.marginBottom).toBe('');
        expect(challenge.dataset.mwiStacked).toBeUndefined();
    });
});

describe('_placeBlock re-homes a block stuck in a squashing row', () => {
    // The skilling In Progress layout: a column holds a battleArea row, which
    // holds a challengeArea row, which holds the unit card. A block placed by the
    // pre-styles fallback lands inside that row and squashes the unit; the guard
    // must lift it out on the next pass whatever the block's own anchor test says.
    function skillingLayout() {
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div id="col" style="display:flex; flex-direction:column">' +
            '<div id="battle" style="display:flex; flex-direction:row">' +
            '<div id="challenge" style="display:flex; flex-direction:row">' +
            '<div id="card">Tailoring</div>' +
            '</div></div></div></div>';
        return {
            root: document.querySelector('[class*="GuildPanel_guildPanel"]'),
            col: document.getElementById('col'),
            challenge: document.getElementById('challenge'),
        };
    }

    test('a block left inside a non-wrapping flex row is re-placed out of it', () => {
        const { root, col, challenge } = skillingLayout();
        // First placement drops the block beside the card, inside the row (the
        // pre-styles fallback); the second, styles up, would land it in the column.
        let placeCount = 0;
        const place = (block) => {
            placeCount += 1;
            if (placeCount === 1) challenge.appendChild(block);
            else col.appendChild(block);
        };
        const opts = { html: '<div>x</div>', style: '', place };

        const block = guildTrials._placeBlock(root, 'tile:squash-test', opts);
        expect(block.parentElement).toBe(challenge);

        // Next pass finds it stuck in the row and re-places it, no anchor test needed.
        guildTrials._placeBlock(root, 'tile:squash-test', opts);
        expect(placeCount).toBe(2);
        expect(block.parentElement).toBe(col);
    });

    test('a block already out in the column is left alone', () => {
        const { root, col } = skillingLayout();
        let placeCount = 0;
        const place = (block) => {
            placeCount += 1;
            col.appendChild(block);
        };
        const opts = { html: '<div>x</div>', style: '', place };

        guildTrials._placeBlock(root, 'tile:column-test', opts);
        guildTrials._placeBlock(root, 'tile:column-test', opts);
        expect(placeCount).toBe(1); // never re-placed
    });
});

describe('the panel, end to end', () => {
    /**
     * The In Progress tab, as markup.
     * @param {Array<Object>} cards - Cards to render
     * @returns {Element} The trials-content element
     */
    function buildTab(cards, statusText = 'In progress — 42:15 remaining') {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';

        const status = document.createElement('div');
        status.className = 'GuildPanel_eventStatusRow__b';
        status.textContent = statusText;
        root.appendChild(status);

        for (const card of cards) {
            const tile = document.createElement('div');
            tile.className = 'GuildPanel_tile__c';
            tile.innerHTML =
                `<div class="GuildPanel_tileName__d">${card.name}</div>` +
                `<div class="GuildPanel_tileSummary__e">Lv.${card.level}</div>` +
                // A card states points once it has banked a tier, and that is
                // what tells a badge counting finished tiers from one naming the
                // tier in progress
                (Number.isFinite(card.points) ? `<div class="Card_points__p">${card.points} pts</div>` : '') +
                // The card's own decoration, which outranks the header's kind
                (card.completed ? '<div class="GuildPanel_status__q">Completed</div>' : '') +
                `<div class="ProgressBar_text__f">${card.bar}</div>`;
            root.appendChild(tile);
        }

        document.body.appendChild(root);
        return root;
    }

    /**
     * A Trials-tab card, which is where points and tiers come from.
     * @param {string} name - Trial name
     * @param {number} level - Its level
     * @param {number} points - What the card states
     * @returns {Element} The tab
     */
    function buildTrialsTabFor(name, level, points) {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        const tile = document.createElement('div');
        tile.className = 'GuildPanel_tile__c';
        tile.innerHTML =
            `<div class="GuildPanel_tileName__d">${name}</div>` +
            `<div class="GuildPanel_tileSummary__e">Lv.${level}</div>` +
            `<div class="Card_points__g">${points} pts</div>`;
        root.appendChild(tile);
        document.body.appendChild(root);
        return root;
    }

    // The callback takes no element: it finds the root itself, so that a tab
    // whose container is called something else is still read
    const fire = () => game.observers['GuildPanel_']();
    const text = () => document.body.textContent;

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        game.settings = { guildTrialsInfo: true };
        game.settingListeners = {};
        game.settingValues = {};
        game.clientData = {};
        game.prices = {};
        game.buildingLevels = {};
        game.store = {};
        game.holds = {};
        game.unavailable = false;
        game.members = [];
        game.characterId = null;
        game.characterData = null;
        game.dmHandlers = {};
        game.trialNames = [];
        game.alerts = { status: [], payouts: [], reset: 0 };
        game.recorder = {
            recording: false,
            activity: [],
            lifecycle: [],
            downloads: [],
            startedBy: null,
            endedBy: null,
        };
        game.scoreboardToggles = 0;
        game.scoreboardOpens = 0;
        game.scoreboardOpen = false;
        game.breakdown = {};
        game.scoreboardContext = null;
        game.skilling = {};
        game.skillingEnded = {};
        resetTrialsSingleton();
        await trialsFeature.initialize();
    });

    afterEach(() => {
        trialsFeature.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('the login payload seeds the trial status, and a character arriving later seeds its own', async () => {
        const { INIT_CHARACTER_DATA } = await import('./guild-trial-tier-clears.fixture.js');
        guildTrials.currentTrials = null;
        game.characterId = 30404;
        for (const handler of game.dmHandlers.character_initialized || []) handler(INIT_CHARACTER_DATA);
        expect(guildTrials.currentTrials?.source).toBe('init');
        expect(guildTrials.currentTrials.skilling.trials['/guild_skilling/alchemy'].highestTier).toBe(18);
        game.characterId = null;
    });

    test('a redraw that banks nothing new leaves the card’s published count untouched', () => {
        // A same-value attribute write still queues a mutation record for every observer of the game's card
        const root = buildTrialsTabFor('Alchemy', 170, 1260);
        fire();
        const card = root.querySelector('.GuildPanel_tile__c');
        expect(card.dataset.mwiTrialBanked).toBeDefined();
        const observer = new MutationObserver(() => {});
        observer.observe(card, { attributes: true, attributeFilter: ['data-mwi-trial-banked'] });
        vi.setSystemTime(now + 5_000);
        fire();
        const records = observer.takeRecords();
        observer.disconnect();
        expect(records).toHaveLength(0);
    });

    describe('point samples are saved at most once a minute', () => {
        // Timers are faked in this file: let the storage promises land by microtask
        const settle = async () => {
            for (let i = 0; i < 20; i += 1) await Promise.resolve();
        };
        const stored = () =>
            Object.values(game.store).find((value) => value?.tiles?.['skilling::alchemy'])?.tiles['skilling::alchemy'];
        const held = () => guildTrials.record.tiles['skilling::alchemy'];
        /** A first pass, saved at once, then a pass five seconds on that only adds a point sample */
        const heldPass = async () => {
            buildTrialsTabFor('Alchemy', 170, 1260);
            fire();
            await settle();
            const first = stored().pointSamples.length;
            vi.setSystemTime(now + 5_000);
            fire();
            await settle();
            expect(held().pointSamples).toHaveLength(first + 1);
            // Held: storage is a sample behind memory
            expect(stored().pointSamples).toHaveLength(first);
            return first;
        };

        test('a pass that only added a point sample is held; one that changed anything else saves at once', async () => {
            const first = await heldPass();
            expect(stored().pointSamples).toHaveLength(first);

            // The card's points move: saved on this pass, held samples with it
            vi.setSystemTime(now + 10_000);
            buildTrialsTabFor('Alchemy', 170, 1300);
            fire();
            await settle();
            expect(stored().points).toBe(1300);
            expect(stored().pointSamples).toHaveLength(held().pointSamples.length);
        });

        test('the held samples land within the minute, without another pass', async () => {
            const first = await heldPass();
            game.observers = {};
            await vi.advanceTimersByTimeAsync(60_000);
            await settle();
            // The sampler kept running meanwhile, so memory may be a few samples further on again
            expect(stored().pointSamples.length).toBeGreaterThan(first + 1);
        });

        test('a character switch saves the leaving character’s held samples under their own key', async () => {
            const first = await heldPass();
            const key = Object.keys(game.store).find((name) => game.store[name]?.tiles?.['skilling::alchemy']);
            guildTrials._forgetCharacter(4242);
            await settle();
            expect(game.store[key].tiles['skilling::alchemy'].pointSamples).toHaveLength(first + 1);
        });

        test('a switch saves them for the leaving character even when its stored copy was never read', async () => {
            const first = await heldPass();
            const key = Object.keys(game.store).find((name) => game.store[name]?.tiles?.['skilling::alchemy']);
            // A load that failed: the next ordinary save re-reads first, and by then the tab is the arriving one's
            guildTrials.recordUnread = true;
            guildTrials._forgetCharacter(4242);
            await settle();
            expect(game.store[key].tiles['skilling::alchemy'].pointSamples).toHaveLength(first + 1);
            // Never filed under anyone else
            expect(
                Object.keys(game.store).filter((name) => name !== key && game.store[name]?.tiles?.['skilling::alchemy'])
            ).toEqual([]);
        });

        test('switching the feature off saves them', async () => {
            const first = await heldPass();
            trialsFeature.cleanup();
            await settle();
            expect(stored().pointSamples).toHaveLength(first + 1);
        });

        test('the page closing saves them before its first await', async () => {
            const first = await heldPass();
            for (const listener of game.teardown || []) listener('pagehide');
            // No settle: only what the listener starts before returning lands on a closing page
            expect(stored().pointSamples).toHaveLength(first + 1);
        });
    });

    describe('the guild payload is recorded with the Trials tab shut', () => {
        const KEY = 'guildTrials_Milky Way';
        /**
         * The test server's `currentTrialsData` (four skilling parties, as sent), moved onto this test's clock:
         * every party banked a few seconds before `at`, the hour began twenty minutes before it.
         * @param {number} at - When the message arrives, client ms
         * @param {Object} [edit] - `(payload) => void`, to change it
         * @returns {Object} A `guild_updated` payload
         */
        const message = (at, edit = null) => {
            const payload = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
            for (const party of Object.values(payload.skilling.parties)) {
                party.tierStartedAtMs = at - 2_000;
                party.highestTierReachedAtMs = at - 2_000;
                party.budgetRemainingMs = 40 * 60_000;
            }
            edit?.(payload);
            return { guild: { name: 'Milky Way', currentTrialsData: JSON.stringify(payload) } };
        };
        const hear = (data) => game.wsHandlers.guild_updated(data);

        beforeEach(async () => {
            // Awaited: its `initialized = false` lands after the trace flush
            await trialsFeature.cleanup();
            game.guildName = 'Milky Way';
            game.characterId = null;
            game.testServer = false;
            document.body.innerHTML = '';
            resetTrialsSingleton();
            await trialsFeature.initialize();
        });

        afterEach(() => {
            game.testServer = false;
        });

        test('every party’s banked tier is filed and saved, with no trial tab on screen', async () => {
            hear(message(now));
            await vi.advanceTimersByTimeAsync(10);

            const tiles = guildTrials.record.tiles;
            expect(Object.keys(tiles).sort()).toEqual([
                'skilling::alchemy',
                'skilling::brewing',
                'skilling::cooking',
                'skilling::milking',
            ]);
            expect(tiles['skilling::alchemy']).toMatchObject({ name: 'Alchemy', kind: 'skilling', serverTier: 6 });
            expect(tiles['skilling::milking'].serverTier).toBe(7);
            // Nothing a card states is invented
            expect(tiles['skilling::alchemy'].tier).toBeUndefined();
            expect(tiles['skilling::alchemy'].points).toBeUndefined();
            expect(game.store[KEY].tiles['skilling::alchemy']).toMatchObject({ serverTier: 6 });
        });

        test('a card read afterwards joins the same tile; a lower server tier never replaces its own', async () => {
            hear(message(now));
            vi.setSystemTime(now + 5_000);
            buildTrialsTabFor('Alchemy', 170, 1260);
            fire();
            const tile = guildTrials.record.tiles['skilling::alchemy'];
            expect(Object.keys(guildTrials.record.tiles).filter((key) => key.includes('alchemy'))).toEqual([
                'skilling::alchemy',
            ]);
            expect(tile).toMatchObject({ tier: 8, points: 1260, serverTier: 6 });
        });

        test('a payload older than a trial’s hour files nothing', async () => {
            const { INIT_CHARACTER_DATA } = await import('./guild-trial-tier-clears.fixture.js');
            game.characterId = 30404;
            guildTrials.characterId = 30404;
            // Read back three hours after it was sent
            vi.setSystemTime(Date.parse(INIT_CHARACTER_DATA.currentTimestamp) + 3 * 60 * 60_000);
            guildTrials.record = emptyRecord(trialWeekStart(Date.now()), { guildName: 'Milky Way' });
            guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);
            expect(guildTrials.record.tiles).toEqual({});
            game.characterId = null;
        });

        test('a login snapshot taken after the cycle ended files nothing', () => {
            hear(message(now, (payload) => (payload.skilling.status = 'completed')));
            expect(guildTrials.record.tiles).toEqual({});
        });

        test('a record that belongs to another guild is not written into', () => {
            guildTrials.record = { ...emptyRecord(trialWeekStart(now), { guildName: 'Other Guild' }) };
            hear(message(now));
            expect(guildTrials.record.tiles).toEqual({});
        });

        test('mid character switch nothing is filed until the arriving character’s record is in hand', async () => {
            guildTrials._forgetCharacter(999);
            hear(message(now));
            expect(guildTrials.record).toBeNull();
            await vi.advanceTimersByTimeAsync(10);
            // The arriving character's own record, read back; the ids have not agreed yet
            expect(guildTrials.awaitingCharacter).toBe(true);
            expect(guildTrials.record.tiles).toEqual({});
        });

        test('a late message for the departing character’s guild is never filed for the arriving one', async () => {
            guildTrials._forgetCharacter(999);
            // The guild just left sends one more update before the arriving character's data lands
            hear(message(now));
            expect(guildTrials.currentTrials).toBeNull();

            // The arriving character's guild has no trial running
            game.characterId = 999;
            for (const handler of game.dmHandlers.character_initialized || []) {
                handler({
                    character: { id: 999 },
                    currentTimestamp: new Date(now).toISOString(),
                    guild: { name: 'Andromeda' },
                });
            }
            await vi.advanceTimersByTimeAsync(10);
            expect(guildTrials.currentTrials).toBeNull();
            expect(guildTrials.record.tiles).toEqual({});
            game.characterId = null;
        });

        test('a login payload with no trial data drops what was held', () => {
            hear(message(now));
            expect(guildTrials.currentTrials).not.toBeNull();
            guildTrials._noteInitialTrials({
                currentTimestamp: new Date(now).toISOString(),
                guild: { name: 'Milky Way' },
            });
            expect(guildTrials.currentTrials).toBeNull();
        });

        test('a guild change without a reload does not file the left guild’s snapshot into the joined guild’s record', async () => {
            // Milky Way's trial snapshot is fresh in hand: Alchemy banked T9
            hear(
                message(now, (payload) => {
                    payload.skilling.parties['/guild_skilling/alchemy'].highestTier = 9;
                })
            );
            await vi.advanceTimersByTimeAsync(10);
            expect(guildTrials.record.tiles['skilling::alchemy']).toMatchObject({ serverTier: 9 });

            // The character joins Andromeda; its first message carries no readable trial data
            game.guildName = 'Andromeda';
            vi.setSystemTime(now + 60_000);
            hear({ guild: { name: 'Andromeda' } });
            await vi.advanceTimersByTimeAsync(10);

            expect(guildTrials.guildName).toBe('Andromeda');
            expect(guildTrials.currentTrials).toBeNull();
            expect(guildTrials.record.tiles).toEqual({});
            expect(game.store['guildTrials_Andromeda']?.tiles ?? {}).toEqual({});
            game.guildName = 'Milky Way';
        });

        test('a guild change whose message carries the joined guild’s trials keeps and files them', async () => {
            hear(message(now));
            await vi.advanceTimersByTimeAsync(10);
            game.guildName = 'Andromeda';
            vi.setSystemTime(now + 60_000);
            const joined = message(now + 60_000, (payload) => {
                payload.skilling.parties = {
                    '/guild_skilling/cooking': payload.skilling.parties['/guild_skilling/cooking'],
                };
            });
            joined.guild.name = 'Andromeda';
            hear(joined);
            await vi.advanceTimersByTimeAsync(10);

            expect(guildTrials.currentTrials?.guildName).toBe('Andromeda');
            expect(Object.keys(guildTrials.record.tiles)).toEqual(['skilling::cooking']);
            game.guildName = 'Milky Way';
        });

        test('a held snapshot is never filed into a record of another guild', () => {
            hear(message(now));
            guildTrials.record = emptyRecord(trialWeekStart(now), { guildName: 'Andromeda' });
            guildTrials.guildName = 'Andromeda';
            expect(guildTrials._fileServerTrials(now)).toBe(false);
            expect(guildTrials.record.tiles).toEqual({});
        });

        test('a message naming another guild than the character’s own is not noted', () => {
            game.characterData = { guild: { id: 'g-own', name: 'Milky Way' } };
            const stray = message(now);
            stray.guild.id = 'g-other';
            hear(stray);
            expect(guildTrials.currentTrials).toBeNull();
            game.characterData = null;
        });

        test('after a character switch the arriving character’s login payload is filed without another message', async () => {
            const loginPayload = {
                character: { id: 999, name: 'Arriving' },
                currentTimestamp: new Date(now).toISOString(),
                guild: message(now).guild,
            };
            guildTrials._forgetCharacter(999);
            // The arriving character's data lands: the ids agree, and its login payload is noted
            game.characterId = 999;
            for (const handler of game.dmHandlers.character_initialized || []) handler(loginPayload);
            await vi.advanceTimersByTimeAsync(10);

            expect(guildTrials.awaitingCharacter).toBe(false);
            expect(guildTrials.record.tiles['skilling::alchemy']).toMatchObject({ serverTier: 6 });
            game.characterId = null;
        });

        test('the message that names the guild is filed once the record has moved onto the guild key', async () => {
            // Started before anything had said which guild: the record is on the fallback key
            await trialsFeature.cleanup();
            game.guildName = null;
            resetTrialsSingleton();
            await trialsFeature.initialize();
            expect(guildTrials.guildName).toBeNull();

            // The first guild message names it, and starts the adoption before it is noted
            hear(message(now));
            expect(guildTrials.adopting).toBe(true);
            await vi.advanceTimersByTimeAsync(10);

            expect(guildTrials.guildName).toBe('Milky Way');
            expect(guildTrials.record.tiles['skilling::alchemy']).toMatchObject({ serverTier: 6 });
            expect(game.store[KEY].tiles['skilling::alchemy']).toMatchObject({ serverTier: 6 });
        });

        describe('a live week rolling over', () => {
            const WEEK = 7 * 24 * 60 * 60_000;
            /** Last week as this tab left it: a Badger card read, Alchemy filed off the payload alone */
            const lastWeeksRecord = (weekStart) => ({
                ...emptyRecord(weekStart, { guildName: 'Milky Way' }),
                tiles: {
                    'combat::trial badger': {
                        name: 'Trial Badger',
                        kind: 'combat',
                        level: 150,
                        tier: 6,
                        points: 2240,
                        pointsByTier: { 6: 2240 },
                        samples: [{ t: weekStart + 60_000, readings: [{ current: 5, max: 10 }] }],
                        tiers: [],
                    },
                    'skilling::alchemy': {
                        name: 'Alchemy',
                        kind: 'skilling',
                        samples: [],
                        tiers: [],
                        pointsByTier: {},
                        tierSeenAt: {},
                        serverTier: 9,
                        serverTierAt: weekStart + 120_000,
                        serverDone: true,
                    },
                },
            });

            test('with the tab shut, the finished week is archived and shows in Past weeks', async () => {
                guildTrials.record = lastWeeksRecord(trialWeekStart(now) - WEEK);
                hear(message(now));
                await vi.advanceTimersByTimeAsync(10);

                expect(guildTrials.record.weekStart).toBe(trialWeekStart(now));
                const [archived] = guildTrials.record.history;
                expect(archived).toMatchObject({
                    reason: 'the week rolled over',
                    weekStart: trialWeekStart(now) - WEEK,
                });
                // This week's trials start on their own tiles
                expect(guildTrials.record.tiles['skilling::alchemy']).toMatchObject({ serverTier: 6 });
                expect(guildTrials.record.tiles['combat::trial badger']).toBeUndefined();

                const [summary] = guildTrials._pastWeekSummaries(now);
                expect(summary).toMatchObject({ when: 'last week', combatTier: 6, skillingTier: 9 });
                // …and each trial's tier history is read off the same archive
                const rows = guildTrials._trialHistory(now).rows;
                expect(rows.map((row) => [row.name, row.weeks[0].tier])).toEqual([
                    ['Trial Badger', 6],
                    ['Alchemy', 9],
                ]);
                expect(game.store[KEY].trialResults.map((r) => r.trial).sort()).toEqual(['alchemy', 'badger']);
                expect(game.store[KEY].history).toHaveLength(1);
            });

            test('with the tab open, the render rolls the week the same way, once', async () => {
                guildTrials.record = lastWeeksRecord(trialWeekStart(now) - WEEK);
                buildTrialsTabFor('Alchemy', 120, 300);
                fire();
                vi.setSystemTime(now + 5_000);
                fire();
                await vi.advanceTimersByTimeAsync(10);

                expect(guildTrials.record.history).toHaveLength(1);
                expect(guildTrials.record.history[0].reason).toBe('the week rolled over');
                expect(guildTrials.record.tiles['skilling::alchemy']).toMatchObject({ tier: 3 });
                expect(game.store[KEY].history).toHaveLength(1);
            });

            test('a payload of an hour that began before the rollover is filed into the archived week', async () => {
                const weekStart = trialWeekStart(now);
                // Five minutes into the new week, from an hour that began fifteen minutes before it
                vi.setSystemTime(weekStart + 5 * 60_000);
                guildTrials.record = lastWeeksRecord(weekStart - WEEK);
                hear(
                    message(weekStart + 5 * 60_000, (payload) => {
                        payload.skilling.parties['/guild_skilling/alchemy'].highestTier = 11;
                    })
                );
                await vi.advanceTimersByTimeAsync(10);

                expect(guildTrials.record.weekStart).toBe(weekStart);
                expect(guildTrials.record.tiles).toEqual({});
                expect(guildTrials.record.history[0].tiles['skilling::alchemy']).toMatchObject({ serverTier: 11 });
            });
        });

        test('on the test server, an earlier cycle is put away and keeps its server tier, tab shut', async () => {
            game.testServer = true;
            const earlier = now - 3 * 60 * 60_000;
            guildTrials.record = {
                ...emptyRecord(trialWeekStart(now), { guildName: 'Milky Way' }),
                tiles: {
                    'skilling::milking': {
                        name: 'Milking',
                        kind: 'skilling',
                        samples: [],
                        tiers: [],
                        pointsByTier: {},
                        tierSeenAt: { 9: earlier },
                        serverTier: 9,
                        serverTierAt: earlier,
                        serverDone: true,
                    },
                },
            };
            hear(message(now));
            await vi.advanceTimersByTimeAsync(10);

            const [archived] = guildTrials.record.history;
            expect(archived.reason).toBe('an earlier cycle of this week');
            expect(archived.tiles['skilling::milking']).toMatchObject({ serverTier: 9 });
            // The new cycle's statement is on the live tile, not in the archive
            expect(guildTrials.record.tiles['skilling::milking']).toMatchObject({ serverTier: 7 });
            const [summary] = guildTrials._pastWeekSummaries(now);
            expect(summary.skillingTier).toBe(9);
        });
    });

    test('draws a block on each card and a payout block above them', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(2);
        expect(text()).toContain('Banked');
        expect(text()).toContain('measuring');
    });

    test('a tab whose container is called something else is still read', () => {
        // The reported bug, in one test. Everything hung off one unverified
        // class name, and if the game does not spell it `GuildPanel_trialsContent`
        // then the observer never fires, the interval never matches, no reading
        // is ever taken, and the panel block and the overlay tile are both dark
        // during a live trial — with nothing logged anywhere.
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        root.className = 'GuildPanel_whateverTheyCallItNow__z';
        fire();

        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
        expect(text()).toContain('Banked');
    });

    test('a card with no progress bar is identity, not a reading', () => {
        // The Trials tab's cards carry the tier and the sign-ups and no bar at
        // all. They are worth recording and must not push a sample: a sample
        // with no readings in it puts a hole in the series a rate is fitted to.
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        root.querySelector('[class*="ProgressBar_text"]').textContent = 'Sign up';
        fire();

        const record = guildTrials.record.tiles['combat::trial chameleon'];
        expect(record.tier).toBe(5);
        expect(record.samples).toHaveLength(0);
        expect(text()).toContain('Banked');
    });

    describe('beside another script’s fold button on the Trials tab', () => {
        // Its button stands before the game's first row and holds a copy of the status row (folded). Folded,
        // that row is hidden by its styles, and it moves the button back when anything comes between the two
        let content;
        let firstRow;

        const payout = () => document.querySelector('[data-mwi-block="payout"]');

        function realTab() {
            content = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
            const grid = () => {
                const row = document.createElement('div');
                row.className = 'SkillActionGrid_skillActionGrid__s';
                return row;
            };
            const tiles = grid();
            tiles.appendChild(content.querySelector('[class*="GuildPanel_tile__"]'));
            firstRow = grid();
            firstRow.appendChild(content.querySelector('[class*="GuildPanel_eventStatusRow"]'));
            content.append(firstRow, tiles);
        }

        function addIntro(state) {
            const intro = document.createElement('button');
            intro.id = 'tm-trials-intro';
            if (state === 'closed') intro.appendChild(firstRow.firstElementChild.cloneNode(true));
            content.dataset.tmIntro = state;
            firstRow.before(intro);
            return intro;
        }

        test.each(['closed', 'open'])('with the intro %s the payout stands directly above it', (state) => {
            realTab();
            const intro = addIntro(state);
            fire();

            expect(intro.contains(payout())).toBe(false);
            expect(intro.nextElementSibling).toBe(firstRow);
            expect(payout().parentElement).toBe(content);
            expect(intro.previousElementSibling).toBe(payout());

            const moved = vi.spyOn(intro, 'before');
            vi.setSystemTime(now + 5000);
            fire();
            expect(moved).not.toHaveBeenCalled();
        });

        test('a sign-up list drawn before the button joins the payout above it, as wide as the button', async () => {
            realTab();
            const signups = Object.assign(document.createElement('div'), { className: 'mwi-trial-signups' });
            firstRow.firstElementChild.after(signups);
            const intro = addIntro('closed');
            intro.style.width = '584px';
            intro.style.marginLeft = '58px';
            fire();

            expect([...content.children].slice(0, 4)).toEqual([signups, payout(), intro, firstRow]);
            expect([signups.style.width, signups.style.marginLeft]).toEqual(['584px', '58px']);

            intro.style.width = '320px';
            await vi.advanceTimersByTimeAsync(20);
            expect([signups.style.width, payout().style.width]).toEqual(['320px', '320px']);
        });

        test('folding and unfolding leaves the payout where it is, and the button on its row', () => {
            realTab();
            const description = document.createElement('div');
            description.className = 'SkillActionGrid_skillActionGrid__s';
            description.textContent = 'Each character can sign up for one skilling and one combat trial.';
            firstRow.before(description);
            const intro = document.createElement('button');
            intro.id = 'tm-trials-intro';
            content.dataset.tmIntro = 'open';
            description.before(intro);
            fire();

            expect(intro.previousElementSibling).toBe(payout());
            expect(intro.nextElementSibling).toBe(description);

            intro.appendChild(firstRow.firstElementChild.cloneNode(true));
            content.dataset.tmIntro = 'closed';
            vi.setSystemTime(now + 5000);
            fire();
            expect(intro.previousElementSibling).toBe(payout());
            expect(intro.nextElementSibling).toBe(description);
        });

        test('it takes the button’s width and left edge, and follows them', async () => {
            realTab();
            const intro = addIntro('closed');
            intro.style.width = '584px';
            intro.style.marginLeft = '58px';
            fire();

            const box = () => [payout().style.width, payout().style.marginLeft, payout().style.boxSizing];
            expect(box()).toEqual(['584px', '58px', 'border-box']);
            expect(payout().style.maxWidth).toContain('58px');

            intro.style.width = '320px';
            intro.style.marginLeft = '4px';
            await vi.advanceTimersByTimeAsync(20);
            expect(box()).toEqual(['320px', '4px', 'border-box']);
        });

        test('its projection is not saved as the card’s tier or points', () => {
            realTab();
            fire();
            const saved = () => {
                const { tier, pointsByTier, level } = guildTrials.record.tiles['combat::trial chameleon'];
                return { tier, level, pointsByTier: { ...pointsByTier } };
            };
            const before = saved();

            content
                .querySelector('[class*="GuildPanel_tileSummary"]')
                .insertAdjacentHTML(
                    'afterend',
                    '<div class="tm-proj"><div>Projected T21</div><div>L300 9,999 pts</div></div>'
                );
            vi.setSystemTime(now + 5000);
            fire();

            expect(saved()).toEqual(before);
        });

        test('without it the payout stays inside the first row, and it moves when the button comes and goes', () => {
            realTab();
            fire();
            expect(payout().parentElement).toBe(firstRow);

            const intro = addIntro('closed');
            fire();
            expect(intro.previousElementSibling).toBe(payout());

            intro.remove();
            fire();
            expect(payout().parentElement).toBe(firstRow);
        });
    });

    test('the payout block sits above the cards when there is no status row to hang it on', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        root.querySelector('[class*="GuildPanel_eventStatusRow"]').remove();
        fire();

        const payout = [...document.querySelectorAll('.mwi-trial-info')].find((el) => el.dataset.mwiBlock === 'payout');
        const card = document.querySelector('[class*="GuildPanel_tile__"]');
        expect(payout.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    test('a second reading five seconds later produces a rate', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);

        root.querySelector('[class*="ProgressBar_text"]').textContent = '568,000 / 618,000';
        vi.setSystemTime(now + 10_000);
        fire(root);

        expect(text()).toContain('Party DPS');
        expect(text()).not.toContain('measuring');
    });

    test('a combat card measures damage across a tier clear', () => {
        // The recorded trial: the boss bar does not fall between these two
        // readings, it jumps to a bigger boss. Nothing fell, so nothing was
        // classified, so the card showed no DPS for the whole hour.
        const root = buildTab([{ name: 'Trial Chameleon', level: 120, bar: '23,031 / 618,000' }]);
        const bar = root.querySelector('[class*="ProgressBar_text"]');
        fire(root);

        bar.textContent = '506,273 / 669,500';
        vi.setSystemTime(now + 414_667);
        fire(root);

        expect(text()).toContain('Party DPS');
        // A non-breaking space: the unit must never be left on its own line
        expect(text()).toContain('449\u00a0dmg/s');
        // The card's own level puts both readings at tier 3, so there is no
        // second tier to fit a growth curve to and the boundary cannot be shown
        // to be a single step — said outright rather than quietly under-counted
        expect(document.body.innerHTML).toContain('lower bound');
    });

    test('the mana bar beside it is not mistaken for anything', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 120, bar: '600,000 / 618,000' }]);
        const bar = root.querySelector('[class*="ProgressBar_text"]');
        bar.textContent = '600,000 / 618,000';
        const mana = document.createElement('div');
        mana.className = 'ProgressBar_text__m';
        mana.textContent = '582,560 / 600,000';
        bar.parentElement.appendChild(mana);
        fire(root);

        bar.textContent = '500,000 / 618,000';
        mana.textContent = '644,395 / 600,000';
        vi.setSystemTime(now + 10_000);
        fire(root);

        // 100,000 off the boss in ten seconds, and not a number from the mana bar
        expect(text()).toContain('10.0K\u00a0dmg/s');
    });

    test('four tiers banked at tier 5 reach the payout block', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, bar: '618,000 / 618,000' }]);
        fire(root);

        // A card badged T5 has banked five: 400 + 200 × 4 = 1,200 base points
        // → 600 tokens for every eligible member, 900 for a participant
        expect(text()).toContain('Banked1,200');
        expect(text()).toContain('Tokens600');
        expect(text()).toContain('If you joined900');
    });

    test('a token payout carries an approximate gold value when the exchange can be priced', () => {
        // 1 token → 2 credits, and a credit costs 10 bronze bars at 100 each,
        // so a token is worth 2,000 gold and 500 of them are worth 1M
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    name: 'Guild Token',
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
                '/items/bronze_bar': {
                    name: 'Bronze Bar',
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };
        game.prices = { '/items/bronze_bar': { ask: 100 } };

        fire(buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, bar: '618,000 / 618,000' }]));

        expect(text()).toContain('Tokens600 (≈1,200,000g');
        expect(text()).toContain('via credit exchange');
    });

    test('the In Progress tab drops the token gold value and the Treasury nag, keeps the count', () => {
        game.clientData = {
            itemDetailMap: {
                '/items/guild_token': {
                    guildCreditConversions: [{ creditItemHrid: '/items/guild_credit_1', itemCount: 1, creditCount: 2 }],
                },
                '/items/bronze_bar': {
                    guildCreditConversions: [
                        { creditItemHrid: '/items/guild_credit_1', itemCount: 10, creditCount: 1 },
                    ],
                },
            },
        };
        game.prices = { '/items/bronze_bar': { ask: 100 } };

        const root = buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, bar: '618,000 / 618,000' }]);
        root.className = 'GuildPanel_inProgressTab__a';
        fire();

        // The token count still shows; its gold valuation and the Treasury nag do not
        expect(text()).toContain('Tokens600');
        expect(text()).not.toContain('via credit exchange');
        expect(text()).not.toContain('Treasury');
        // And the roster button is offered
        expect([...document.querySelectorAll('button')].some((b) => b.textContent.includes('Roster'))).toBe(true);
    });

    test('the Abilities button keeps the last roster once the fight is torn down', () => {
        // After the trial ends the damage breakdown has nobody in it, and the
        // button used to feed that empty list in — blanking the panel's
        // completed view of the roster it had just finished capturing
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        guildTrialAbilities.setRoster(['Alice', 'Bob']);
        guildTrialAbilities.setTier(4);
        game.breakdown = { roster: {}, tier: null };

        const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('Abilities'));
        button.click();

        expect(guildTrialAbilities.roster.map((member) => member.name)).toEqual(['Alice', 'Bob']);
        expect(guildTrialAbilities.currentTier).toBe(4);

        // The module is a real singleton; leave it as the other tests expect it
        guildTrialAbilities.roster = [];
        guildTrialAbilities.session = null;
        guildTrialAbilities.currentTier = null;
    });

    test('a trial going live starts a fresh capture session; a page opened onto one does not', () => {
        // The capture session used to begin at whichever capture happened to be
        // first, so its sixty-five-minute clock could run out in the middle of
        // the next trial — or keep the last trial's kits alive through it
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        guildTrials.phase = null;
        guildTrialAbilities.setRoster(['Alice']);
        guildTrialAbilities.recordCapture(
            {
                name: 'Alice',
                characterId: 1,
                abilities: [],
                abilitiesAuthoritative: true,
                source: 'battle_unit_fetched',
            },
            { at: now, now }
        );

        // A page opened onto a trial already running keeps what it restored:
        // the session in hand is this trial's
        guildTrials._noteLifecycle({ phase: 'live' }, [], now + 1000);
        expect(Object.keys(guildTrialAbilities.session.players)).toEqual(['id:1']);

        // A trial *beginning* is the deterministic reset
        guildTrials._noteLifecycle({ phase: 'scheduled' }, [], now + 10 * 60_000);
        guildTrials._noteLifecycle({ phase: 'live' }, [], now + 20 * 60_000);
        expect(guildTrialAbilities.session.players).toEqual({});
        expect(guildTrialAbilities.session.startedAt).toBe(now + 20 * 60_000);

        guildTrials.phase = null;
        guildTrialAbilities.roster = [];
        guildTrialAbilities.session = null;
    });

    test('with nothing to price the token payout against, the bare count is all that shows', () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, bar: '618,000 / 618,000' }]));

        expect(text()).toContain('Tokens600');
        expect(text()).not.toContain('via credit exchange');
    });

    test('an unknown building bonus is captioned, not silently treated as zero', () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));

        expect(text()).toContain('level seen');
        expect(text()).toContain('Builder’s Hall');
        expect(text()).toContain('each level adds 2%');
        // Treasury only prices tokens and adds nothing at 0 levels — no longer nagged
        expect(text()).not.toContain('No Treasury level seen');
    });

    test('a resolvable bonus drops the caption', () => {
        game.buildingLevels = { '/guild_buildings/builders_hall': 2, '/guild_buildings/treasury': 2 };
        game.clientData = {
            guildBuildingDetailMap: {
                '/guild_buildings/builders_hall': { bonusPerLevel: 0.05 },
                '/guild_buildings/treasury': { bonusPerLevel: 0.05 },
            },
        };
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));

        expect(text()).not.toContain('Base figures');
    });

    test('redrawing does not stack blocks', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);
        fire(root);
        fire(root);

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(2);
    });

    test('a tab with no trial cards draws nothing', () => {
        document.body.innerHTML = '<div class="GuildPanel_trialsContent__a">No trials in progress</div>';
        fire(document.querySelector('[class*="GuildPanel_trialsContent"]'));

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
    });

    test('a skilling card and a combat card are both handled on one tab', () => {
        fire(
            buildTab([
                { name: 'Trial Milking', level: 110, bar: '1,000 / 4,000' },
                { name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' },
            ])
        );

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(3);
    });

    test('cleanup removes everything it drew', () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        trialsFeature.cleanup();

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
        expect(game.observers['GuildPanel_trialsContent']).toBeUndefined();
        expect(game.wsHandlers['guild_trial_signup_updated']).toBeUndefined();
    });

    test('switching it off mid-session takes what it drew off the page', () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);

        // `_render` returns early on this setting and takes nothing down, so
        // without a listener the blocks sat there over a checkbox saying off
        flipSetting('guildTrialsInfo', false);

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
    });

    test('switching it off mid-session takes the Damage button away and stops listening', async () => {
        const recorder = (await import('./guild-trial-recorder.js')).default;
        const cleanedUp = vi.spyOn(recorder, 'cleanup');
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__z"><div class="TabsComponent_tabsContainer__t">' +
            '<div role="tablist" class="MuiTabs-flexContainer"><button role="tab">Overview</button></div></div></div>';
        guildTrials._ensureScoreboardTabButton();
        const button = () => document.querySelector('[data-mwi-scoreboard-tab]');
        expect(button()).not.toBeNull();

        flipSetting('guildTrialsInfo', false);

        expect(button()).toBeNull();
        expect(game.wsHandlers['guild_updated']).toBeUndefined();
        expect(game.wsHandlers['guild_trial_signup_updated']).toBeUndefined();
        expect(guildTrials.samplerId).toBeNull();
        expect(cleanedUp).toHaveBeenCalledTimes(1);

        // Notified "off" again (a settings resave): the loadout capture's owner count is handed back once
        flipSetting('guildTrialsInfo', false);
        expect(cleanedUp).toHaveBeenCalledTimes(1);
        cleanedUp.mockRestore();
    });

    test("the guild roster's hold on the loadout capture outlives the setting going off and a registry cleanup", async () => {
        const capture = (await import('./guild-loadout-capture.js')).default;
        // The roster claims the capture too, beside the trials feature already running
        await capture.initialize();
        const owners = capture.owners;
        expect(owners).toBeGreaterThan(1);

        flipSetting('guildTrialsInfo', false);
        await trialsFeature.cleanup();
        await trialsFeature.cleanup();

        expect(capture.owners).toBe(owners - 1);
        expect(capture.initialized).toBe(true);
        capture.cleanup();
    });

    test('off and on again at once ends with one running feature', async () => {
        const trace = (await import('./guild-trial-trace.js')).default;
        let finish;
        trace.disable = vi.fn(() => new Promise((resolve) => (finish = resolve)));
        const started = vi.spyOn(trace, 'initialize');
        try {
            flipSetting('guildTrialsInfo', false);
            flipSetting('guildTrialsInfo', true);
            await Promise.resolve();
            // The trace still standing down would wipe one started under it
            expect(started).not.toHaveBeenCalled();
            finish();
            await vi.waitFor(() => expect(guildTrials.initialized).toBe(true));
            expect(started).toHaveBeenCalledTimes(1);
            expect(game.wsHandlers['guild_updated']).toBeDefined();
        } finally {
            delete trace.disable;
            started.mockRestore();
        }
    });

    test('switching it back on draws again without a reload', async () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        flipSetting('guildTrialsInfo', false);

        flipSetting('guildTrialsInfo', true);
        await vi.waitFor(() => expect(guildTrials.initialized).toBe(true));
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));

        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
    });

    test('the feature stays out of the way when it is switched off', async () => {
        trialsFeature.cleanup();
        game.settings = { guildTrialsInfo: false };
        await trialsFeature.initialize();

        expect(game.observers['GuildPanel_trialsContent']).toBeUndefined();
        expect(guildTrials.initialized).toBe(false);
    });

    test('switching trial tracking off stops the trial meter, closing the open recording first', async () => {
        const damage = (await import('./guild-trial-damage.js')).default;
        damage.cleanup.mockClear();
        game.recorder.recording = true;

        flipSetting('guildTrialTracking', false);

        expect(game.recorder.endedBy).toBe('trial tracking switched off');
        expect(damage.cleanup).toHaveBeenCalledTimes(1);
    });

    test('switching trial tracking back on listens again without a reload', async () => {
        const damage = (await import('./guild-trial-damage.js')).default;
        flipSetting('guildTrialTracking', false);
        damage.initialize.mockClear();
        game.trialNames = null;

        flipSetting('guildTrialTracking', true);

        expect(damage.initialize).toHaveBeenCalledTimes(1);
        // Re-armed with this week's encounters
        expect(game.trialNames).toEqual([]);
    });

    test('trial tracking off at start never starts the meter, and its watcher goes with cleanup', async () => {
        const damage = (await import('./guild-trial-damage.js')).default;
        trialsFeature.cleanup();
        game.settings = { guildTrialsInfo: true, guildTrialTracking: false };
        damage.initialize.mockClear();

        await trialsFeature.initialize();
        expect(damage.initialize).not.toHaveBeenCalled();

        trialsFeature.cleanup();
        expect(game.settingListeners.guildTrialTracking || []).toEqual([]);
    });

    test('an open tab is sampled every five seconds, not whenever the DOM churns', () => {
        // The reported recording: two samples in forty minutes of a live trial
        // with the tab open and the pool ticking every second. A rate cannot be
        // fitted to that, and the tile said "measuring…" for the whole event.
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        const bar = root.querySelector('[class*="ProgressBar_text"]');

        for (let step = 1; step <= 6; step += 1) {
            bar.textContent = `${18_850 + step * 100} / 65,280`;
            vi.setSystemTime(now + step * 5000);
            vi.advanceTimersByTime(5000);
        }

        const samples = guildTrials.record.tiles['skilling::alchemy'].samples;
        expect(samples).toHaveLength(6);
        expect(samples[5].readings[0].current).toBe(19_450);
    });

    test('the sampler is running before the record has finished loading', async () => {
        // The ordering that made the above possible: everything below the first
        // `await` only exists once every promise above it settles, and the
        // sampler was below all of them. A tick that beats the load writes into
        // a fresh record, and the load merges into it rather than replacing it.
        trialsFeature.cleanup();
        game.store = {};

        const pending = trialsFeature.initialize();
        buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        vi.advanceTimersByTime(5000);

        expect(guildTrials.record.tiles['skilling::alchemy'].samples).toHaveLength(1);
        await pending;
        expect(guildTrials.record.tiles['skilling::alchemy'].samples).toHaveLength(1);
    });

    test('a trial view already on screen is drawn by initialize itself, without waiting for a tick', async () => {
        // The startup delay: the observer only fires on nodes that mount or change after it
        // was registered, so a Guild panel that was already open stayed bare until the next
        // sampler tick. The timers are fake and never advanced, so only initialize can draw.
        await trialsFeature.cleanup();
        resetTrialsSingleton();
        game.store = {};
        buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);

        const pending = trialsFeature.initialize();
        // Before the record load has settled
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
        expect(text()).toContain('Banked');
        // The first pass saves nothing: the stored record has not been read yet
        expect(Object.keys(game.store)).toEqual([]);

        await pending;
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
    });

    test('the pre-load draw records nothing: no sample, no first-tier guess, no footer stats', async () => {
        // The stored record and the learned work bases are not in yet, so a card with no badge and
        // no socket reading would be filed under tier 1 and merged into saved history by the load
        await trialsFeature.cleanup();
        resetTrialsSingleton();
        game.store = {};
        buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);

        const pending = trialsFeature.initialize();
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
        expect(Object.keys(guildTrials.record?.tiles || {})).toEqual([]);

        await pending;
        // Only the post-load draw records
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeTruthy();
    });

    test('the draw after the record load shows what was stored, not only this session', async () => {
        await trialsFeature.cleanup();
        resetTrialsSingleton();
        game.store = {};
        buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);

        await trialsFeature.initialize();

        // Redrawn after the load, so the record it drew from is the merged one
        expect(guildTrials.record).toBeTruthy();
        expect(guildTrials.record.tiles['skilling::alchemy'].samples.length).toBeGreaterThan(0);
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);
        expect(guildTrials._suppressSave).toBe(false);
    });

    test('with the feature off, initialize draws nothing even over a mounted trial view', async () => {
        await trialsFeature.cleanup();
        resetTrialsSingleton();
        game.settings = { guildTrialsInfo: false };
        buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);

        await trialsFeature.initialize();

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
        expect(guildTrials.record).toBeNull();
    });

    test('a sampler that has stopped is started again by the next tab event', () => {
        buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        vi.advanceTimersByTime(5000);
        expect(guildTrials.record.tiles['skilling::alchemy'].samples).toHaveLength(1);

        // Whatever killed it — a cleanup racing a re-initialisation, a
        // throttled background tab — the panel being drawn is proof it should
        // be running
        clearInterval(guildTrials.samplerId);
        vi.setSystemTime(now + 60_000);
        fire();

        vi.setSystemTime(now + 65_000);
        vi.advanceTimersByTime(5000);
        expect(guildTrials.record.tiles['skilling::alchemy'].samples.length).toBeGreaterThan(2);
    });

    test('the controls sit on the payout block and drive the recorder', () => {
        // The console command is no longer the only way in. The button calls the
        // same builder, so the two cannot drift apart.
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));

        const buttons = [...document.querySelectorAll('button')];
        const record = buttons.find((button) => button.textContent.includes('Record trial'));
        expect(record).toBeTruthy();

        record.click();
        expect(game.recorder.recording).toBe(true);
        expect(game.recorder.startedBy).toBe('button');

        // Redrawn, the same button is now the way to stop
        const stop = [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Stop'));
        expect(stop).toBeTruthy();
        stop.click();
        expect(game.recorder.recording).toBe(false);
    });

    test('the export button downloads the same bundle the console helper returns', async () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));

        [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Export')).click();
        await vi.advanceTimersByTimeAsync(0);

        expect(game.recorder.downloads).toEqual([{ exportedAt: 'now', bundle: true }]);
    });
    test('a failed download is shown on the export button so the user can retry', async () => {
        game.recorder.downloadName = null;
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        const control = [...document.querySelectorAll('button')].find((button) =>
            button.textContent.includes('Export')
        );
        control.click();
        await vi.advanceTimersByTimeAsync(0);
        expect(control.textContent).toContain('Export failed');
        expect(control.title).toContain('download');
    });

    test('the per-player button opens the panel', () => {
        fire(buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]));
        [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Per-player')).click();

        expect(game.scoreboardToggles).toBe(1);
    });

    test('a live reading tells the recorder a trial is running', () => {
        fire(buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]));
        expect(game.recorder.activity).toContain('tab-reading');
    });

    test('the tab’s own footer stats are kept with the trial that produced them', () => {
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        const footer = document.createElement('div');
        footer.innerHTML = '<div>Work Time</div><div>3.14s</div><div>Success Rate</div><div>60.8%</div>';
        root.appendChild(footer);
        fire(root);

        expect(
            tilePersonalStats(guildTrials.record.tiles['skilling::alchemy'], game.characterId).personal
        ).toMatchObject({
            'Work Time': '3.14s',
            'Success Rate': '60.8%',
        });
    });

    test('an unchanged redraw does not touch the page', () => {
        // The reported "keeps scrolling to the top": the sampler redraws every
        // five seconds and the observer redraws on every React burst, and each
        // one used to tear the blocks out and put them back. A container whose
        // content changes height while you are partway down it gets scrolled
        // back to the top, every few seconds, forever.
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        // Two passes to settle: the second reading is what turns "measuring…"
        // into a rate, so the markup legitimately changes once
        fire(root);
        vi.setSystemTime(now + 5000);
        fire(root);

        const block = document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]');
        const payout = document.querySelector('.mwi-trial-info[data-mwi-block="payout"]');
        const firstChild = block.firstElementChild;
        const payoutChild = payout.firstElementChild;

        // Two more passes with nothing whatsoever changed
        fire(root);
        fire(root);

        // The very same elements, and the very same nodes inside them: an
        // assignment to `innerHTML` rebuilds the subtree even when the markup is
        // identical, and rebuilding is what moves the scroll
        expect(document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]')).toBe(block);
        expect(document.querySelector('.mwi-trial-info[data-mwi-block="payout"]')).toBe(payout);
        expect(block.firstElementChild).toBe(firstChild);
        expect(payout.firstElementChild).toBe(payoutChild);
    });

    test('a reading that has moved updates in place rather than being replaced', () => {
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        fire(root);
        const block = document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]');

        root.querySelector('[class*="ProgressBar_text"]').textContent = '28,850 / 65,280';
        vi.setSystemTime(now + 10_000);
        fire(root);

        // Same element — the reader's place in the page is not disturbed — with
        // new figures in it
        expect(document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]')).toBe(block);
        expect(block.textContent).toContain('Fill rate');
    });

    test('the scroll position survives a block being inserted', () => {
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        // A scrolling container around the cards, which is what the guild panel is
        root.style.cssText = 'height:80px; overflow-y:auto;';
        Object.defineProperty(root, 'scrollTop', { value: 40, writable: true, configurable: true });

        fire(root);

        expect(root.scrollTop).toBe(40);
    });

    test('a trial that leaves the tab takes its block with it', () => {
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        fire(root);
        expect(document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]')).toHaveLength(1);

        // The player switches to a tab with a different trial on it
        const swapped = buildTab([{ name: 'Milking', level: 130, bar: '1,000 / 65,280' }]);
        fire(swapped);

        const keys = [...document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]')].map(
            (block) => block.dataset.mwiBlock
        );
        expect(keys).toEqual(['tile:skilling::milking']);
    });

    test('neither boss card wears the other fight’s per-player rows — because neither wears any', () => {
        // Originally reported as: Trial Hedgehog's panel — "0 pts, not
        // started" — showed "Per player · 2 fights · watched" with the
        // Chameleon fight's exact rows. One measurement, two combat cards,
        // and it landed on both. The boss-side block no longer renders the
        // per-player split at all (it moved to the dedicated Per-player
        // popup), so this now simply asserts neither card shows it — the
        // scoping itself is `breakdownFor`'s own test, below.
        game.breakdown = {
            measured: true,
            source: 'spectated',
            encounter: 'chameleon',
            bossName: 'Trial Chameleon',
            fights: 2,
            seconds: 100,
            partyDps: 2756,
            totalDamage: 275_600,
            players: [
                {
                    index: 'NPD',
                    name: 'NPD',
                    damage: 93_000,
                    dps: 930,
                    share: 34,
                    hits: 10,
                    crits: 1,
                    misses: 0,
                    accuracy: 1,
                    critRate: 0.1,
                    deaths: 0,
                    measured: true,
                },
            ],
            support: { players: [], unattributedHealing: 0 },
        };
        const root = buildTab(
            [
                { name: 'Trial Chameleon', level: 110, bar: '476,238 / 572,000' },
                { name: 'Trial Hedgehog', level: 100, points: 0, bar: '' },
            ],
            'Combat Trial - In Progress — 42:15 remaining'
        );
        root.querySelectorAll('[class*="GuildPanel_tile"]')[1]
            .querySelectorAll('[class*="ProgressBar_text"]')
            .forEach((el) => el.remove());
        fire(root);

        const blocks = [...document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]')];
        const chameleon = blocks.find((block) => block.dataset.mwiBlock.includes('chameleon'));
        const hedgehog = blocks.find((block) => block.dataset.mwiBlock.includes('hedgehog'));

        expect(chameleon.textContent).not.toContain('NPD');
        expect(chameleon.textContent).not.toContain('2 fights');
        expect(hedgehog.textContent).not.toContain('NPD');
        expect(hedgehog.textContent).not.toContain('2 fights');
    });

    test('breakdownFor scopes the measurement, and keeps an unidentified one whole', () => {
        const measured = {
            measured: true,
            source: 'spectated',
            encounter: 'chameleon',
            bossName: 'Trial Chameleon',
            partyDps: 2756,
            players: [{ name: 'NPD' }],
            support: { players: [{ name: 'NPD' }], unattributedHealing: 5 },
        };

        expect(breakdownFor('Trial Chameleon', measured)).toBe(measured);

        const scoped = breakdownFor('Trial Hedgehog', measured);
        expect(scoped.measured).toBe(false);
        expect(scoped.players).toEqual([]);
        expect(scoped.partyDps).toBeNull();
        expect(scoped.support.players).toEqual([]);
        expect(scoped.support.unattributedHealing).toBe(5);
        expect(scoped.reason).toContain('Trial Chameleon');

        // A skilling tile never wears a fight's figures either — its fill
        // rate must not be compared against a combat DPS
        expect(breakdownFor('Crafting', measured).measured).toBe(false);

        // Unidentified measurements pass through: "click the boss to
        // identify" is already the honest caption for those
        const unnamed = { ...measured, encounter: null };
        expect(breakdownFor('Trial Hedgehog', unnamed)).toBe(unnamed);
    });

    test('a block stranded by a React re-parent follows its card', () => {
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);
        const card = root.querySelector('[class*="GuildPanel_tile__"]');
        const block = document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]');
        expect(block.previousElementSibling).toBe(card);

        // The game re-parents the card into a late-mounted column, leaving
        // the block where the card's first home was — the "detached block
        // below the payout" first-render screenshot
        const column = document.createElement('div');
        column.className = 'GuildPanel_sideColumn__x';
        root.appendChild(column);
        column.appendChild(card);
        expect(block.previousElementSibling).not.toBe(card);

        fire(root);
        expect(document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]')).toBe(block);
        expect(block.previousElementSibling).toBe(card);
    });

    test('a boss card remounting after a tier clear does not flip the panel order', () => {
        // Reported: after a tier cleared the view read [payout][DPS][boss
        // card] — the game tore the CombatUnit down and remounted it after
        // the blocks that were placed beside its predecessor
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);
        const oldCard = root.querySelector('[class*="GuildPanel_tile__"]');
        const block = document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]');
        const payout = document.querySelector('.mwi-trial-info[data-mwi-block="payout"]');

        // The remount: same trial, fresh node, appended after everything
        const fresh = oldCard.cloneNode(true);
        oldCard.remove();
        root.appendChild(fresh);
        expect(block.previousElementSibling).not.toBe(fresh);

        fire(root);

        // [payout] … [boss card] [per-player block], in that document order
        expect(block.previousElementSibling).toBe(fresh);
        const following = payout.compareDocumentPosition(fresh) & Node.DOCUMENT_POSITION_FOLLOWING;
        expect(following).toBeTruthy();
    });

    test('the card block is a block of its own, never inside the card', () => {
        // Appended into the card it sat on top of the game's own footer —
        // "Completed", "1/28 signed up" — because a card places its last rows
        // against its bottom edge rather than after whatever it contains
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);

        const card = root.querySelector('[class*="GuildPanel_tile__"]');
        const block = document.querySelector('.mwi-trial-info[data-mwi-block^="tile:"]');

        expect(card.contains(block)).toBe(false);
        expect(block.previousElementSibling).toBe(card);
        expect(block.style.position).toBe('static');
    });

    test('a record the panel contradicts is archived, without anyone clearing anything', async () => {
        // The reported failure after the keying fix: the poisoned record was
        // already on disk under the *new* guild's own key, so nothing about
        // provenance could reach it. The page could — it was saying "Scheduled"
        // with every card at 0 pts while the block above claimed banked tiers.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'New Guild';
        game.store = {};
        await trialsFeature.initialize();

        // A cycle's worth of readings, as an older build would have left them
        guildTrials.record = {
            weekStart: guildTrials.record.weekStart,
            tiles: {
                'skilling::milking': {
                    name: 'Milking',
                    kind: 'skilling',
                    tier: 6,
                    pointsByTier: { 6: 840 },
                    samples: [{ t: now - 60_000, readings: [{ current: 100, max: 200 }] }],
                    tiers: [],
                },
            },
        };

        // The panel the user actually has: scheduled, and every card at nothing
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Scheduled Wed 04:00 PM 2h 24m</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Milking</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.130</div><div>0 pts</div>' +
            '<div>1/22 signed up</div></div>';
        document.body.appendChild(root);
        fire();

        // The phantom cycle is gone from the record and from the screen — and
        // kept, because the figures were real when they were taken
        // The old cycle's tier and its 840 are gone; what is left is what this
        // cycle's card actually states, which is nothing yet
        expect(guildTrials.record.tiles['skilling::milking']?.pointsByTier?.[6]).toBeUndefined();
        expect(guildTrials.record.tiles['skilling::milking']?.samples).toEqual([]);
        expect(guildTrials.record.history).toHaveLength(1);
        expect(guildTrials.record.history[0].tiles['skilling::milking'].pointsByTier).toEqual({ 6: 840 });
        expect(text()).not.toContain('840');
        expect(text()).not.toContain('Banked5 tiers');
    });

    test('this week’s own finished cycle is kept while the header says the next one is scheduled', async () => {
        // The live report: the combat trial had just ended mid-week, the header
        // read "Scheduled" for next week's cycle and the cards were zeroed. The
        // record — stamped as this guild's, for this week — was archived as a
        // stale copy, and the zeroed cards sampled back in were archived again
        // on each pass, until four empty "This week" lines filled the history.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'New Guild';
        game.store = {};
        await trialsFeature.initialize();
        guildTrials.guildName = 'New Guild';

        guildTrials.record = {
            weekStart: guildTrials.record.weekStart,
            guildName: 'New Guild',
            tiles: {
                'skilling::milking': {
                    name: 'Milking',
                    kind: 'skilling',
                    tier: 19,
                    pointsByTier: { 19: 6072 },
                    samples: [{ t: now - 60_000, readings: [{ current: 100, max: 200 }] }],
                    tiers: [],
                },
            },
            history: [],
        };

        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Scheduled Wed 04:00 PM 2h 24m</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Milking</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.130</div><div>0 pts</div>' +
            '<div>1/22 signed up</div></div>';
        document.body.appendChild(root);

        for (let pass = 0; pass < 4; pass += 1) {
            vi.setSystemTime(now + pass * 5000);
            fire();
        }

        expect(guildTrials.record.history || []).toHaveLength(0);
        expect(guildTrials.record.tiles['skilling::milking'].pointsByTier[19]).toBe(6072);
        expect(text()).not.toContain('This week');
    });

    describe('the record cannot be wiped by a failed read or a stale copy', () => {
        const KEY = 'guildTrials_Milky Way';
        const sample = (t) => ({ t, readings: [{ current: t % 1000, max: 4000 }] });
        const storedRecord = (times) => ({
            weekStart: trialWeekStart(now),
            guildName: 'Milky Way',
            tiles: {
                'skilling::milking': {
                    name: 'Milking',
                    kind: 'skilling',
                    tier: 2,
                    samples: times.map(sample),
                    tiers: [],
                },
            },
        });
        const storedTimes = () => (game.store[KEY]?.tiles['skilling::milking']?.samples || []).map((s) => s.t);
        const memoryTimes = () => (guildTrials.record?.tiles['skilling::milking']?.samples || []).map((s) => s.t);

        beforeEach(async () => {
            // The guild name is a fixture field earlier tests move; this block
            // is about one guild's record under its own key
            trialsFeature.cleanup();
            game.guildName = 'Milky Way';
            game.characterId = null;
            resetTrialsSingleton();
            await trialsFeature.initialize();
        });

        test('a load while storage is unavailable keeps the record in hand rather than starting the week over', async () => {
            trialsFeature.cleanup();
            game.store[KEY] = storedRecord([now - 20_000]);
            game.unavailable = true;
            await trialsFeature.initialize();

            // Nothing could be read, and nothing in hand: no fresh week invented
            // that a save could write back over the stored one
            expect(guildTrials.record).toBeNull();
            expect(guildTrials.recordUnread).toBe(true);

            // A tick records, and its save is refused while storage is dark
            buildTab([{ name: 'Milking', level: 110, bar: '1,000 / 4,000' }]);
            fire();
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).toEqual([now]);
            expect(storedTimes()).toEqual([now - 20_000]);
        });

        test('a save merges what is stored under the record in hand, so another writer’s samples survive', async () => {
            // Samples this tab never loaded: another tab's, written in between
            game.store[KEY] = storedRecord([now - 20_000]);
            guildTrials.record = storedRecord([now - 10_000]);

            // The singleton remembers its last save across tests; this one is due
            guildTrials.lastRecordSaveAt = 0;
            buildTab([{ name: 'Milking', level: 110, bar: '1,000 / 4,000' }]);
            fire();
            await vi.advanceTimersByTimeAsync(10);

            expect(storedTimes()).toEqual([now - 20_000, now - 10_000, now]);
        });

        test('trial records are live-safe, so a pull that combines one does not latch it', () => {
            expect(isLiveSafeKey('guildHistory', KEY)).toBe(true);
            expect(isLiveSafeKey('guildHistory', 'guildTrials_char_7')).toBe(true);
        });

        test('a pull carrying another device’s clear drops the pre-clear samples held in memory, not the later ones', async () => {
            const clearedAt = now - 15_000;
            guildTrials.record = storedRecord([now - 20_000, now - 5_000]);
            game.store[KEY] = { weekStart: null, tiles: {}, history: [], trialResults: [], clearedAt };
            announceSyncPullApplied({ guildHistory: [KEY] });
            await vi.advanceTimersByTimeAsync(10);

            expect(memoryTimes()).toEqual([now - 5_000]);
            // The cutoff belongs to the stored key and is not copied onto memory
            expect(guildTrials.record).not.toHaveProperty('clearedAt');
        });

        test('a sync pull that wrote the record folds it into the one in hand, and the next save keeps both', async () => {
            guildTrials.record = storedRecord([now - 10_000]);
            // What the pull wrote: another device's sample this tab never saw
            game.store[KEY] = storedRecord([now - 20_000]);
            announceSyncPullApplied({ guildHistory: [KEY] });
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).toEqual([now - 20_000, now - 10_000]);

            guildTrials.lastRecordSaveAt = 0;
            buildTab([{ name: 'Milking', level: 110, bar: '1,000 / 4,000' }]);
            const sampledAt = Date.now();
            fire();
            await vi.advanceTimersByTimeAsync(10);
            expect(storedTimes()).toEqual([now - 20_000, now - 10_000, sampledAt]);
        });

        test("a pull of another guild's record, or one that cannot be read, leaves the record in hand alone", async () => {
            guildTrials.record = storedRecord([now - 10_000]);
            game.store[KEY] = storedRecord([now - 20_000]);
            announceSyncPullApplied({ guildHistory: ['guildTrials_Other Guild'] });
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).toEqual([now - 10_000]);

            game.unavailable = true;
            announceSyncPullApplied({ guildHistory: [KEY] });
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).toEqual([now - 10_000]);
            expect(guildTrials.recordUnread).toBe(false);
            game.unavailable = false;
        });

        test('a pull read still in flight when the feature is cleaned up is not taken in', async () => {
            guildTrials.record = storedRecord([now - 10_000]);
            game.store[KEY] = storedRecord([now - 20_000]);
            let release;
            game.holds = { [KEY]: new Promise((resolve) => (release = resolve)) };
            announceSyncPullApplied({ guildHistory: [KEY] });
            await vi.advanceTimersByTimeAsync(1);
            trialsFeature.cleanup();
            release();
            game.holds = {};
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).toEqual([now - 10_000]);
        });

        test('a pull that lands after cleanup is not taken in', async () => {
            guildTrials.record = storedRecord([now - 10_000]);
            trialsFeature.cleanup();
            game.store[KEY] = storedRecord([now - 20_000]);
            announceSyncPullApplied({ guildHistory: [KEY] });
            await vi.advanceTimersByTimeAsync(10);
            expect(memoryTimes()).not.toContain(now - 20_000);
        });

        test('once storage is back, the next save folds the stored record in and lands everything', async () => {
            trialsFeature.cleanup();
            game.store[KEY] = storedRecord([now - 20_000]);
            game.unavailable = true;
            await trialsFeature.initialize();
            buildTab([{ name: 'Milking', level: 110, bar: '1,000 / 4,000' }]);
            fire();
            await vi.advanceTimersByTimeAsync(10);
            expect(storedTimes()).toEqual([now - 20_000]);

            game.unavailable = false;
            vi.setSystemTime(now + 5_000);
            fire();
            await vi.advanceTimersByTimeAsync(10);

            expect(storedTimes()).toEqual([now - 20_000, now, now + 5_000]);
            // And the record in hand has learned what was on disk all along
            expect(memoryTimes()).toEqual([now - 20_000, now, now + 5_000]);
            expect(guildTrials.recordUnread).toBe(false);
        });

        test('archiving a cycle is the one save that may lose tiles, and a stale copy cannot bring them back', async () => {
            // A record with no provenance stamp: the one kind the header's
            // "Scheduled" still archives this week (a record stamped as this
            // guild's is this week's own finished cycle, and is kept)
            guildTrials.record = { ...storedRecord([now - 20_000]), guildName: null };
            guildTrials.lastRecordSaveAt = 0;
            game.store[KEY] = storedRecord([now - 20_000]);

            document.body.innerHTML = '';
            const root = document.createElement('div');
            root.className = 'GuildPanel_trialsContent__a';
            root.innerHTML =
                '<div class="GuildPanel_eventStatusRow__b">Scheduled Wed 04:00 PM 2h 24m</div>' +
                '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Milking</div>' +
                '<div class="GuildPanel_tileSummary__e">Lv.130</div><div>0 pts</div></div>';
            document.body.appendChild(root);
            fire();
            await vi.advanceTimersByTimeAsync(10);

            expect(game.store[KEY].tiles['skilling::milking']).toBeUndefined();
            expect(game.store[KEY].history).toHaveLength(1);

            // A tab that never archived writes its copy: the tile stays archived
            await saveTrialRecord('Milky Way', storedRecord([now - 20_000]));
            expect(game.store[KEY].tiles['skilling::milking']).toBeUndefined();
            expect(game.store[KEY].history).toHaveLength(1);
        });
    });

    test('nothing is drawn on the guild Overview tab', () => {
        // Reported from the user's main guild: the payout block and a side block
        // sat over the Overview tab's notice board, on a page with no trial
        // cards at all
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div class="TabsComponent_tab__x TabsComponent_selected__y">Overview</div>' +
            '<div class="GuildPanel_notice__n">Welcome! We are milking at Level 90 if anyone wants to join.</div>' +
            '<div class="GuildPanel_dataBlock__d"><div>Exp to Next Level</div><div>4,120 / 20,000</div></div>' +
            '</div>';
        fire();

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
        expect(text()).not.toContain('Banked');
    });

    test('blocks drawn on the trials tab do not survive the switch away from it', () => {
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        fire(root);
        expect(document.querySelectorAll('.mwi-trial-info').length).toBeGreaterThan(0);

        // The player clicks Overview. The root finder now answers with a
        // different element, so a block left under the old one would never be
        // looked at again — it would simply stay on screen
        document.body.innerHTML =
            '<div class="GuildPanel_guildPanel__r">' +
            '<div class="TabsComponent_tab__x TabsComponent_selected__y">Overview</div>' +
            '<div class="GuildPanel_dataBlock__d"><div>Exp to Next Level</div><div>4,120 / 20,000</div></div></div>';
        fire();

        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
    });

    test('a reading on a tab with no header of its own still arms the recorder', () => {
        // The live failure: the status header is on the Trials tab and the
        // readings are on the In Progress one, so requiring both meant
        // auto-record never armed and the user pressed Record by hand
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        root.querySelector('[class*="GuildPanel_eventStatusRow"]')?.remove();
        fire(root);

        expect(game.recorder.activity).toContain('tab-reading');
    });

    test('during the skilling hour a combat card waits rather than pretending to run', () => {
        // Reported: the Trial Chameleon card rendered "Rate: measuring…" and
        // "Banked: nothing yet — tier 1 in progress" during the skilling hour.
        // The header says which kind it is about.
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress Thu 04:00 PM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Foraging</div>' +
            '<div class="ProgressBar_text__f">876 / 40,800</div></div>' +
            '<div class="GuildPanel_tile__d"><div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.100</div></div>';
        document.body.appendChild(root);
        fire();

        const blocks = [...document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]')];
        const chameleon = blocks.find((block) => block.dataset.mwiBlock.includes('chameleon'));
        const foraging = blocks.find((block) => block.dataset.mwiBlock.includes('foraging'));

        expect(chameleon.textContent).toContain('scheduled');
        expect(chameleon.textContent).not.toContain('measuring');
        expect(chameleon.textContent).not.toContain('nothing yet');
        // …while the kind that is running is live as ever
        expect(foraging.textContent).toContain('Rate');
    });

    test('before the cycle starts no card gets a block, and one that was drawn is taken away', () => {
        // The panel's own row already says Scheduled, and when; a box under every card only repeated it
        const root = buildTab([
            { name: 'Alchemy', level: 130, bar: '18,850 / 65,280' },
            { name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' },
        ]);
        fire(root);
        const tileBlocks = () => document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]');
        expect(tileBlocks()).toHaveLength(2);

        root.querySelector('[class*="GuildPanel_eventStatusRow"]').textContent = 'Scheduled Wed 04:00 PM 2h 24m';
        fire(root);

        expect(tileBlocks()).toHaveLength(0);
        expect(document.querySelectorAll('.mwi-trial-box-row')).toHaveLength(0);
        expect(document.querySelector('.mwi-trial-info[data-mwi-block="payout"]')).not.toBeNull();
    });

    test('a combat card that has not started claims no banked tier', () => {
        // Reported from the new build: both combat cards read "Banked: 1 tier"
        // during the skilling hour, on cards stating 0 pts. A card at its own
        // base level with nothing stated has banked nothing.
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress Thu 04:00 PM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Foraging</div>' +
            '<div class="ProgressBar_text__f">876 / 40,800</div></div>' +
            '<div class="GuildPanel_tile__d"><div class="GuildPanel_tileName__d">Trial Chameleon</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.100</div><div>0 pts</div></div>';
        document.body.appendChild(root);
        fire();

        const chameleon = [...document.querySelectorAll('.mwi-trial-info[data-mwi-block^="tile:"]')].find((block) =>
            block.dataset.mwiBlock.includes('chameleon')
        );

        expect(chameleon.textContent).not.toContain('Banked');
        expect(chameleon.textContent).not.toContain('measuring');
        expect(chameleon.textContent).toContain('scheduled');

        // …and it contributes nothing to the payout either
        expect(text()).toContain('Banked');
        expect(text()).not.toContain('Banked400');
    });

    test('the payout is the week’s, whichever tab is open', () => {
        // Reported: the Trials tab read "banked 2,714" while the In Progress tab
        // read "banked 472" at the same moment, because each summed the cards it
        // could see
        const trialsTab = buildTrialsTabFor('Alchemy', 170, 1080);
        fire(trialsTab);
        const fromTrialsTab = text().match(/Banked([\d,]+)/)?.[1];
        expect(fromTrialsTab).toBeTruthy();

        // Now the In Progress tab, which shows only the running pool
        document.body.innerHTML = '';
        const live = document.createElement('div');
        live.className = 'GuildPanel_trialsContent__a';
        live.innerHTML =
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Alchemy</div>' +
            '<div class="ProgressBar_text__f">18,850 / 65,280</div></div>';
        document.body.appendChild(live);
        vi.setSystemTime(now + 5000);
        fire();

        expect(text().match(/Banked([\d,]+)/)?.[1]).toBe(fromTrialsTab);
    });

    test('the live pool files under the tier being fought, not the badge', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress Thu 04:00 PM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Foraging</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.110</div><div>354 pts</div>' +
            '<div class="ProgressBar_text__f">24,382 / 48,960</div></div>';
        document.body.appendChild(root);
        fire();

        const tile = guildTrials.record.tiles['skilling::foraging'];
        // Lv.110 badges T2, so 48,960 is T3's pool
        expect(tile.tier).toBe(2);
        expect(tile.tiers).toEqual([{ tier: 3, total: 48_960 }]);
    });

    test('the first pool of a live trial is filed under tier one', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress Thu 04:00 PM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Foraging</div>' +
            '<div class="ProgressBar_text__f">876 / 40,800</div></div>';
        document.body.appendChild(root);
        fire();

        const tile = guildTrials.record.tiles['skilling::foraging'];
        // No badge yet, so the reading is the first tier's
        expect(tile.tiers).toEqual([{ tier: 1, total: 40_800 }]);
    });

    test('a panel that says the cycle is over vetoes it', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - Completed Thu 09:00 AM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Alchemy</div>' +
            '<div class="ProgressBar_text__f">18,850 / 65,280</div></div>';
        document.body.appendChild(root);
        fire();

        expect(game.recorder.activity).not.toContain('tab-reading');
    });

    test('a reading on a running trial does start one', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">In Progress — 42:15 remaining</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Alchemy</div>' +
            '<div class="ProgressBar_text__f">18,850 / 65,280</div></div>';
        document.body.appendChild(root);
        fire();

        expect(game.recorder.activity).toContain('tab-reading');
        expect(game.recorder.lifecycle).toContain('live');
    });

    test('the legacy shared bucket is purged at startup', async () => {
        trialsFeature.cleanup();
        game.store = { guildTrials_default: { weekStart: 1, tiles: { a: {} } } };
        await trialsFeature.initialize();
        await vi.advanceTimersByTimeAsync(0);

        // One bucket for every character in the tab is what poisoned a guild's
        // record in the first place
        expect(game.store.guildTrials_default).toBeUndefined();
    });

    test('a live trial whose cards are still at zero is not mistaken for a stale record', () => {
        // The guard on the guard: a running trial routinely shows 0 pts before
        // the first tier clears, so "0 pts" alone must not throw anything away
        const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        fire(root);
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeTruthy();

        vi.setSystemTime(now + 5000);
        fire(root);

        expect(guildTrials.record.tiles['skilling::alchemy'].samples.length).toBeGreaterThan(1);
        expect(guildTrials.record.history || []).toHaveLength(0);
    });

    /**
     * An archived cycle, as `archiveCycle` leaves one in `record.history`.
     * @param {Object} overrides - Fields to override
     * @returns {Object} The cycle
     */
    const archivedWeek = (overrides = {}) => ({
        archivedAt: now - 5 * 24 * 60 * 60 * 1000,
        reason: 'a new cycle is scheduled',
        weekStart: trialWeekStart(now) - 7 * 24 * 60 * 60 * 1000,
        tiles: {
            'combat::trial chameleon': {
                name: 'Trial Chameleon',
                kind: 'combat',
                tier: 5,
                points: 960,
                pointsByTier: { 5: 960 },
                completed: true,
                samples: [],
                tiers: [],
            },
            'skilling::milking': {
                name: 'Milking',
                kind: 'skilling',
                tier: 6,
                points: 840,
                pointsByTier: { 6: 840 },
                completed: true,
                samples: [],
                tiers: [],
            },
        },
        ...overrides,
    });

    describe('Trial history', () => {
        const weekAgo = (n) => trialWeekStart(now) - n * 7 * 24 * 60 * 60 * 1000;
        const alchemy = (tier, points) => ({
            name: 'Alchemy',
            kind: 'skilling',
            tier,
            points,
            pointsByTier: { [tier]: points },
            completed: true,
            samples: [],
            tiers: [],
        });

        /** The Trial history table's cells: the header's, or one trial's row */
        const historyCells = (name = null) => {
            const block = document.querySelector('[data-mwi-block="trial-history"]');
            const rows = [...block.children].filter((node) => node.style.display === 'grid');
            const row = name === null ? rows[0] : rows.find((node) => node.children[0].textContent === name);
            return row ? [...row.children].map((cell) => cell.textContent) : null;
        };

        test('the name column is never narrower than the longest skill name', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [archivedWeek({ weekStart: weekAgo(1), tiles: { 'skilling::alchemy': alchemy(20, 1200) } })],
            };
            fire(root);
            const block = document.querySelector('[data-mwi-block="trial-history"]');
            const row = block.querySelector('[data-history-row]');

            expect(row.getAttribute('style')).toContain('grid-template-columns:minmax(7.5em,2fr)');
        });

        test('the cell and the Best column carry the percent reached; a cycle kept without one shows the tier', () => {
            // T20, not T21: the last tier carries no percent
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            const bar = (current, max) => [{ t: 5, readings: [{ current, max }] }];
            guildTrials.record = {
                ...guildTrials.record,
                history: [
                    // The finished card read "Lv.290 +48%"; its bar reading (a running 99%) is not the result
                    archivedWeek({
                        weekStart: weekAgo(1),
                        tiles: {
                            'skilling::alchemy': {
                                ...alchemy(20, 1200),
                                samples: bar(64_900, 65_280),
                                levelProgress: { level: 290, pct: 48, at: 6 },
                            },
                        },
                    }),
                    // An older archive has a bar reading and no finished card's figure: the tier alone
                    archivedWeek({
                        weekStart: weekAgo(2),
                        tiles: { 'skilling::alchemy': { ...alchemy(20, 1200), samples: bar(31_360, 65_280) } },
                    }),
                    // A combat card that finished T5 reading "Lv.140 +75%"
                    archivedWeek({
                        weekStart: weekAgo(3),
                        tiles: {
                            'combat::trial chameleon': {
                                name: 'Trial Chameleon',
                                kind: 'combat',
                                tier: 5,
                                points: 960,
                                pointsByTier: { 5: 960 },
                                completed: false,
                                samples: bar(900, 1000),
                                levelProgress: { level: 140, pct: 75, at: 6 },
                                tiers: [],
                            },
                        },
                    }),
                ],
            };
            fire(root);
            expect(historyCells('Alchemy')).toEqual(['Alchemy', 'T20 48%', 'T20', '—', 'T20 48%']);
            expect(historyCells('Trial Chameleon')).toEqual(['Trial Chameleon', '—', '—', 'T5 75%', 'T5 75%']);
        });

        test('a one-line key under the table explains the percent, the dash and the blank', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = { ...guildTrials.record, history: [archivedWeek({ weekStart: weekAgo(1) })] };
            fire(root);
            const key = document.querySelector('[data-mwi-block="trial-history"] [data-history-key]');
            expect(key.textContent).toContain(
                'T15 63% = tier and progress reached · — = not tracked · blank = didn’t run'
            );
        });

        test('every other trial row is shaded, the first is not, and the header and sums never are', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [
                    archivedWeek({
                        weekStart: weekAgo(1),
                        tiles: {
                            'skilling::alchemy': alchemy(5, 600),
                            'skilling::brewing': { ...alchemy(6, 700), name: 'Brewing' },
                            'skilling::cooking': { ...alchemy(7, 800), name: 'Cooking' },
                        },
                    }),
                ],
            };
            fire(root);
            const shade = (node) => node.style.background || node.style.backgroundColor;
            const rows = [...document.querySelectorAll('[data-mwi-block="trial-history"] [data-history-row]')];
            expect(rows.map((row) => row.children[0].textContent)).toEqual(['Alchemy', 'Brewing', 'Cooking']);
            expect(rows.map((row) => Boolean(shade(row)))).toEqual([false, true, false]);
            expect(shade(rows[1])).toMatch(/rgba\(255, ?255, ?255, ?0\.04\)/);
            const block = document.querySelector('[data-mwi-block="trial-history"]');
            const header = [...block.children].find((node) => node.style.display === 'grid');
            expect(header.hasAttribute('data-history-row')).toBe(false);
            expect(shade(header)).toBeFalsy();
            expect(shade(document.querySelector('[data-history-summary="Guild Points"]'))).toBeFalsy();
            // The hover rule reaches this block's rows and nothing else
            const style = document.querySelector('[data-mwi-block="trial-history"] style');
            expect(style.textContent).toMatch(/^\[data-mwi-block="trial-history"\] \[data-history-row\]:hover/);

            // A redraw stripes by the new order
            fire(root);
            const again = [...document.querySelectorAll('[data-mwi-block="trial-history"] [data-history-row]')];
            expect(again.map((row) => Boolean(shade(row)))).toEqual([false, true, false]);

            // The weekly reset rebuilds the tab and puts the game's content back after the block: the next pass
            // moves the history back below it rather than leaving it at the top of the page
            const gameContent = document.createElement('div');
            gameContent.textContent = 'Each character can sign up for one skilling and one combat trial.';
            block.insertAdjacentElement('afterend', gameContent);
            fire(root);
            const placed = document.querySelector('[data-mwi-block="trial-history"]');
            expect(placed.compareDocumentPosition(gameContent) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

            // Another script keeps its roster list last in the tab; the history stays where it is above it
            const theirs = document.createElement('div');
            theirs.className = 'tm-trial-check-wrap';
            placed.insertAdjacentElement('afterend', theirs);
            fire(root);
            expect(placed.nextElementSibling).toBe(theirs);
        });

        /** A summary row of the Trial history table, by its label */
        const summaryCells = (label) => {
            const row = document.querySelector(`[data-history-summary="${label}"]`);
            return row ? [...row.children].map((cell) => cell.textContent) : null;
        };

        test('the Past weeks fold is gone; its figures are two rows under the table, one cell per cycle', () => {
            game.buildingLevels = { '/guild_buildings/builders_hall': 10, '/guild_buildings/treasury': 5 };
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [
                    archivedWeek({ weekStart: weekAgo(2), tiles: { 'skilling::alchemy': alchemy(9, 1500) } }),
                    archivedWeek({ weekStart: weekAgo(1) }),
                ],
            };
            fire(root);

            expect(text()).not.toContain('Past weeks');
            expect(document.querySelector('[data-fold="history"]')).toBeNull();
            expect(document.querySelector('[data-mwi-block="history"]')).toBeNull();
            // Columns are newest first: last week, then 2 weeks ago; the Best cell is blank
            expect(historyCells()).toEqual(['', 'Last week', '2 weeks ago', 'Best']);
            // 1,800 stated ÷ 1.2 is 1,500 base; half of it at +10% Treasury is 825
            expect(summaryCells('Guild Points')).toEqual(['Guild Points', '1,800', '1,500', '']);
            expect(summaryCells('Tokens each')[1]).toBe('~825');
            expect(summaryCells('Tokens each')[3]).toBe('');
        });

        test('with no building level seen the tokens are a dash, not a zero', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = { ...guildTrials.record, history: [archivedWeek({ weekStart: weekAgo(1) })] };
            fire(root);
            expect(summaryCells('Guild Points')).toEqual(['Guild Points', '1,800', '']);
            expect(summaryCells('Tokens each')).toEqual(['Tokens each', '—', '']);
        });

        test('a cycle with no archived summary shows a dash in both rows', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [],
                trialResults: [
                    {
                        weekStart: weekAgo(10),
                        cycleFrom: null,
                        archivedAt: weekAgo(9),
                        trial: 'alchemy',
                        kind: 'skilling',
                        name: 'Alchemy',
                        cardTier: 11,
                        points: 2000,
                        completed: true,
                        serverTier: null,
                        serverTierAt: null,
                    },
                ],
            };
            fire(root);
            expect(summaryCells('Guild Points')).toEqual(['Guild Points', '—', '']);
            expect(summaryCells('Tokens each')).toEqual(['Tokens each', '—', '']);
        });

        test('a summary finds its column by cycle, not by position', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [archivedWeek({ weekStart: weekAgo(2), tiles: { 'skilling::alchemy': alchemy(9, 1500) } })],
                trialResults: [
                    {
                        weekStart: weekAgo(1),
                        cycleFrom: null,
                        archivedAt: weekAgo(0.5),
                        trial: 'alchemy',
                        kind: 'skilling',
                        name: 'Alchemy',
                        cardTier: 4,
                        points: 700,
                        completed: true,
                        serverTier: null,
                        serverTierAt: null,
                    },
                ],
            };
            fire(root);
            // Last week has a result but no archived summary; 2 weeks ago has both
            expect(historyCells()).toEqual(['', 'Last week', '2 weeks ago', 'Best']);
            expect(summaryCells('Guild Points')).toEqual(['Guild Points', '—', '1,500', '']);
        });

        test('one table row per trial, newest week first, a dash for a week it has no result, and its best', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [
                    archivedWeek({ weekStart: weekAgo(3), tiles: { 'skilling::alchemy': alchemy(9, 1500) } }),
                    archivedWeek({ weekStart: weekAgo(2), tiles: archivedWeek().tiles }),
                    archivedWeek({ weekStart: weekAgo(1), tiles: { 'skilling::alchemy': alchemy(7, 1200) } }),
                ],
            };
            fire(root);

            expect(text()).toContain('Trial history');
            // A header naming the cycles, then a name, one cell per cycle, and the best
            expect(historyCells()).toEqual(['', 'Last week', '2 weeks ago', '3 weeks ago', 'Best']);
            expect(historyCells('Alchemy')).toEqual(['Alchemy', 'T7', '—', 'T9', 'T9']);
            expect(historyCells('Trial Chameleon')).toEqual(['Trial Chameleon', '—', 'T5', '—', 'T5']);
            // Below Past weeks
            expect(text().indexOf('Past weeks')).toBeLessThan(text().indexOf('Trial history'));
            // The card carries no row of its own for it: the best rides on Banked, with no date
            const banked = [...document.querySelectorAll('[data-mwi-block^="tile:"] [title]')].find(
                (node) => node.firstElementChild?.textContent === 'Banked'
            );
            expect(text()).not.toContain('Past tiers');
            expect(banked.lastElementChild.textContent).toMatch(/ · Best T9$/);
            expect(banked.lastElementChild.textContent).not.toMatch(/week|ago|AM|PM/);
            // …and the cycles, with their points and the best's date, are in its hover
            expect(banked.getAttribute('title')).toContain('Past tiers: T7 · — · T9');
            expect(banked.getAttribute('title')).toContain('3 weeks ago: T9 · 1,500 pts');
            expect(banked.getAttribute('title')).toContain('Best: T9, 3 weeks ago.');
            expect(text()).not.toContain('could not be drawn');
        });

        test('a trial the game’s list left off a cycle is blank; one with no list to go on keeps its dash', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            const at = weekAgo(1) + 2 * 24 * 60 * 60 * 1000;
            guildTrials.record = {
                ...guildTrials.record,
                history: [
                    archivedWeek({ weekStart: weekAgo(3), tiles: { 'skilling::alchemy': alchemy(9, 1500) } }),
                    archivedWeek({ weekStart: weekAgo(2), tiles: archivedWeek().tiles }),
                    // Last week's cycle: the game ran Alchemy and the Badger only
                    archivedWeek({
                        weekStart: weekAgo(1),
                        tiles: { 'skilling::alchemy': alchemy(7, 1200) },
                        scheduled: {
                            skilling: { trials: ['alchemy'], at },
                            combat: { trials: ['badger'], at: at + 60 * 60 * 1000 },
                        },
                    }),
                ],
            };
            fire(root);

            expect(historyCells('Alchemy')).toEqual(['Alchemy', 'T7', '—', 'T9', 'T9']);
            expect(historyCells('Milking')).toEqual(['Milking', '', 'T6', '—', 'T6']);
            expect(historyCells('Trial Chameleon')).toEqual(['Trial Chameleon', '', 'T5', '—', 'T5']);
            const block = document.querySelector('[data-mwi-block="trial-history"]');
            const milkingRow = [...block.children].find((node) => node.children[0]?.textContent === 'Milking');
            expect(milkingRow.children[1].getAttribute('title')).toBe('The game did not run this trial that cycle');
            expect(milkingRow.children[3].getAttribute('title')).toBeNull();
            expect(milkingRow.getAttribute('title')).toContain('Last week: did not run');
            expect(text()).not.toContain('could not be drawn');
        });

        test('no finished cycle yet: no block and no card line', () => {
            fire(buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]));
            expect(text()).not.toContain('Trial history');
            expect(text()).not.toContain('Past tiers');
        });

        describe('folding the sections', () => {
            // Timers are faked in this file: let the storage promises land by microtask
            const settle = async () => {
                for (let i = 0; i < 10; i += 1) await Promise.resolve();
            };
            const drawn = () => {
                const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
                guildTrials.record = {
                    ...guildTrials.record,
                    history: [
                        archivedWeek({ weekStart: weekAgo(1), tiles: { 'skilling::alchemy': alchemy(7, 1200) } }),
                    ],
                };
                fire(root);
                return root;
            };
            const heading = (key) => document.querySelector(`[data-fold="${key}"]`);

            beforeEach(() => {
                guildTrials.sectionFolds = {};
                guildTrials.foldsHydration = null;
                delete game.store.guildTrialSectionFolds;
            });

            test('a section nobody has touched is expanded, and its heading is a button', () => {
                drawn();
                expect(heading('trial-history').tagName).toBe('BUTTON');
                expect(heading('trial-history').getAttribute('aria-expanded')).toBe('true');
                expect(historyCells('Alchemy')).not.toBeNull();
            });

            test('clicking a heading folds only its section, and a redraw does not reopen it', async () => {
                const root = drawn();
                await settle();
                heading('trial-history').click();
                expect(heading('trial-history').getAttribute('aria-expanded')).toBe('false');
                expect(document.querySelector('[data-mwi-block="trial-history"]').children).toHaveLength(1);
                // The live trial redraws the tab every pass
                fire(root);
                fire(root);
                expect(heading('trial-history').getAttribute('aria-expanded')).toBe('false');
                expect(document.querySelector('[data-mwi-block="trial-history"]').children).toHaveLength(1);

                heading('trial-history').click();
                expect(heading('trial-history').getAttribute('aria-expanded')).toBe('true');
                expect(historyCells('Alchemy')).not.toBeNull();
            });

            test('a fold is written down and read back on the next load', async () => {
                drawn();
                await settle();
                heading('trial-history').click();
                await settle();
                expect(game.store.guildTrialSectionFolds).toEqual({ 'trial-history': true });

                document.body.innerHTML = '';
                guildTrials.sectionFolds = {};
                guildTrials.foldsHydration = null;
                drawn();
                await settle();
                expect(heading('trial-history').getAttribute('aria-expanded')).toBe('false');
            });

            test('a section with nothing to show has no heading to fold', () => {
                fire(buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]));
                expect(heading('trial-history')).toBeNull();
            });
        });

        test('weeks the four-cycle archive has dropped still show, from the kept results', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [],
                trialResults: [
                    {
                        weekStart: weekAgo(10),
                        cycleFrom: null,
                        archivedAt: weekAgo(9),
                        trial: 'alchemy',
                        kind: 'skilling',
                        name: 'Alchemy',
                        cardTier: 11,
                        points: 2000,
                        completed: true,
                        serverTier: null,
                        serverTierAt: null,
                    },
                ],
            };
            fire(root);
            expect(historyCells('Alchemy')).toEqual(['Alchemy', 'T11', 'T11']);
        });

        test('a week archived off another guild’s record is never in it', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [archivedWeek({ reason: 'belongs to another guild' })],
            };
            fire(root);
            expect(text()).not.toContain('Trial history');
            expect(text()).not.toContain('Past tiers');
        });

        test('a record healed off as another guild’s takes its results with it', () => {
            guildTrials.guildName = 'New Guild';
            guildTrials.record = {
                weekStart: trialWeekStart(now),
                guildName: 'Old Guild',
                tiles: { 'skilling::alchemy': { ...alchemy(4, 600), completed: false } },
                // The left guild's weeks, already folded off its own archive
                history: [archivedWeek({ weekStart: weekAgo(1), tiles: { 'skilling::alchemy': alchemy(9, 1500) } })],
            };
            guildTrials.record.trialResults = trialResultsOf(guildTrials.record);
            expect(guildTrials._trialHistory(now).rows).toHaveLength(1);

            guildTrials._healStaleRecord({ phase: 'live' }, [], now);

            expect(guildTrials.record.history.at(-1).reason).toBe('belongs to another guild');
            expect(guildTrials.record.trialResults).toEqual([]);
            expect(guildTrials._trialHistory(now).rows).toEqual([]);
        });

        test('the record that stands after another guild’s is put away is this guild’s, and keeps what it samples', () => {
            guildTrials.guildName = 'New Guild';
            guildTrials.record = {
                weekStart: trialWeekStart(now),
                guildName: 'Old Guild',
                tiles: { 'skilling::alchemy': { ...alchemy(4, 600), completed: false } },
                history: [],
            };

            guildTrials._healStaleRecord({ phase: 'live' }, [], now);
            expect(guildTrials.record.tiles).toEqual({});
            // Still named for the guild left, every save would be judged against that name: this guild's own
            // stored week read as another's and was written over
            expect(guildTrials.record.guildName).toBe('New Guild');

            // The next sample of the new guild's trial is not put away as the old guild's again
            guildTrials.record = { ...guildTrials.record, tiles: { 'skilling::alchemy': alchemy(1, 100) } };
            guildTrials._healStaleRecord({ phase: 'live' }, [], now);
            expect(Object.keys(guildTrials.record.tiles)).toEqual(['skilling::alchemy']);
        });

        test('a trial history row with no name is dropped rather than stopping the panel', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            const result = (trial, name) => ({
                weekStart: weekAgo(2),
                cycleFrom: null,
                archivedAt: weekAgo(1),
                trial,
                kind: 'skilling',
                name,
                cardTier: 5,
                points: 900,
                completed: true,
                serverTier: null,
                serverTierAt: null,
            });
            guildTrials.record = {
                ...guildTrials.record,
                history: [],
                trialResults: [result('alchemy', 'Alchemy'), result('milking', null)],
            };
            fire(root);
            expect(historyCells('Alchemy')).toEqual(['Alchemy', 'T5', 'T5']);
        });

        test('a trial finished this week leads the table; its totals stay blank and nothing is stored', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = {
                ...guildTrials.record,
                history: [archivedWeek()],
                tiles: {
                    ...(guildTrials.record?.tiles || {}),
                    // Finished this week, off screen: the card read T7 and the payload stated the party done
                    'combat::trial chameleon': {
                        name: 'Trial Chameleon',
                        kind: 'combat',
                        tier: 7,
                        points: 1300,
                        pointsByTier: { 7: 1300 },
                        completed: true,
                        samples: [],
                        tiers: [],
                        serverProgress: { tier: 7, pct: 40, at: now - 60_000 },
                    },
                },
            };
            fire(root);
            expect(historyCells()).toEqual(['', 'This week', 'Last week', 'Best']);
            expect(historyCells('Trial Chameleon')).toEqual(['Trial Chameleon', 'T7 40%', 'T5', 'T7 40%']);
            // Milking did not finish this week (it is not on this week's record): blank, not "—"
            expect(historyCells('Milking')).toEqual(['Milking', '', 'T6', 'T6']);
            const summary = (label) =>
                [...document.querySelector(`[data-history-summary="${label}"]`).children].map((c) => c.textContent);
            expect(summary('Guild Points')[1]).toBe('');
            expect(summary('Guild Points')[2]).not.toBe('');
            expect(summary('Tokens each')[1]).toBe('');
            // The stored results are the archive's alone
            expect(
                [...(guildTrials.record.trialResults || []), ...trialResultsOf(guildTrials.record)].every(
                    (result) => result.weekStart < trialWeekStart(now)
                )
            ).toBe(true);
        });

        test('the results are folded once a render pass, for the cards and the block alike', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = { ...guildTrials.record, history: [archivedWeek()] };
            const fold = vi.spyOn(guildTrials, '_trialHistory');
            try {
                fire(root);
                expect(text()).toContain('Trial history');
                // Once for the cards (finished cycles only), once for the block (with the running cycle), and the
                // stored results are folded once and handed to both
                expect(fold).toHaveBeenCalledTimes(2);
                const [cards, block] = fold.mock.calls.map((call) => call[2]);
                expect(cards.live).toBeFalsy();
                expect(block.live).toBe(true);
                expect(Array.isArray(cards.results)).toBe(true);
                expect(block.results).toBe(cards.results);
            } finally {
                fold.mockRestore();
            }
        });

        test('on the test server the hover states that server’s cap', () => {
            game.testServer = true;
            try {
                const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
                guildTrials.record = { ...guildTrials.record, history: [archivedWeek()] };
                fire(root);
                const header = document.querySelector('[data-fold="trial-history"]');
                expect(header.getAttribute('title')).toContain('the last 120 cycles');
            } finally {
                game.testServer = false;
            }
        });

        test('the history block’s hover states the cap for the server it is on', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            guildTrials.record = { ...guildTrials.record, history: [archivedWeek()] };
            fire(root);
            const header = document.querySelector('[data-fold="trial-history"]');
            expect(header.getAttribute('title')).toContain('52 weeks');
            expect(header.getAttribute('title')).not.toContain('test server');
        });

        test('the In Progress view draws no trial history block', () => {
            const root = buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
            const challenge = document.createElement('div');
            challenge.className = 'SkillingInstancePanel_challengeArea__x';
            root.appendChild(challenge);
            guildTrials.record = { ...guildTrials.record, history: [archivedWeek()] };
            fire(root);
            expect(text()).not.toContain('Trial history');
        });
    });

    test('a finished cycle stops projecting a future', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Completed Thu 09:00 AM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Alchemy</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.170</div>' +
            '<div class="ProgressBar_text__f">18,850 / 65,280</div></div>';
        document.body.appendChild(root);

        fire();
        root.querySelector('[class*="ProgressBar_text"]').textContent = '28,850 / 65,280';
        vi.setSystemTime(now + 10_000);
        fire();

        // The rate is still shown — it happened — but nothing is projected from it
        expect(text()).toContain('Final fill rate');
        expect(text()).not.toContain('Tier clears in');
        expect(text()).not.toContain('On pace for');
    });

    test('the lifecycle is passed to the alerts', () => {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Scheduled Wed 04:00 PM 2h 24m</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Milking</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.130</div><div>0 pts</div></div>';
        document.body.appendChild(root);
        fire();

        expect(game.alerts.status.at(-1)).toMatchObject({
            phase: 'scheduled',
            startsInMs: 2 * 3600_000 + 24 * 60_000,
        });
    });

    test('switching character in the same tab leaves nothing of the old one behind', async () => {
        // Live-tested and reported: a fresh character in a different guild was
        // shown the previous guild's finished trial — "Guild Points banked
        // 2,880" beside a header reading 0, and a warning that judged the old
        // record's 840 pts against the new guild's Builder's Hall level.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Old Guild';
        game.store = {};
        await trialsFeature.initialize();

        fire(buildTab([{ name: 'Alchemy', level: 170, bar: '18,850 / 65,280' }]));
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeTruthy();
        expect(game.trialNames).toBeDefined();

        // The switch message arrives before the arriving character's own data,
        // so every source of a guild name still answers with the old one
        game.characterId = 111;
        game.dmHandlers.character_switching.forEach((handler) => handler({ oldId: 111, newId: 222 }));
        await vi.advanceTimersByTimeAsync(0);

        // Nothing of the old character's survives, on screen or in hand
        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
        expect(guildTrials.guildName).toBeNull();
        expect(guildTrials.record?.tiles?.['skilling::alchemy']).toBeUndefined();
        expect(game.trialNames).toEqual([]);
        expect(game.recorder.forgotten).toBe(true);

        // And the old guild's name is not adopted while the ids still disagree
        expect(guildTrials._resolveGuildName()).toBeNull();

        // Once the arriving character's data lands, it is their own guild
        game.characterId = 222;
        game.guildName = 'New Guild';
        expect(guildTrials._resolveGuildName()).toBe('New Guild');
    });

    test('a character switch clears the skilling socket cache, so the arriving guild’s bar cannot bounce against the departing one’s', async () => {
        // Reported live: "Fill rate" and the bar's own current/max flipped
        // between two values, repeatedly, over a long session running several
        // alts — and a page refresh cured it. `guild-trial-skilling.js` keeps
        // its last `guild_skilling_updated` reading per trial *name only* —
        // no guild or character scoping — and `_withSocketSkilling` grafts
        // that cached reading onto any card whose own bar the DOM has not
        // drawn yet (a card that has just mounted, or one caught between
        // renders). Without a reset on the switch, the departing character's
        // guild's own "Alchemy" pool — a completely different trial, at a
        // completely different size — kept answering for up to fifteen
        // seconds after the arriving character's, so a render that caught the
        // bar-less moment drew the old guild's number, and the very next
        // render, once the DOM had painted, drew the real one: two figures
        // for the one card, alternating.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Old Guild';
        game.store = {};
        await trialsFeature.initialize();

        // Old Guild's own Alchemy trial, mid-run and nothing like New Guild's
        game.skilling.alchemy = {
            trial: { kind: 'skilling', key: 'alchemy', name: 'Alchemy' },
            tier: 9,
            reading: { current: 120_000, max: 400_000 },
            personal: {},
            participantIds: [111],
            at: now,
        };
        fire(buildTab([{ name: 'Alchemy', level: 170, bar: '120,000 / 400,000' }]));
        expect(guildTrials.record.tiles['skilling::alchemy'].samples.at(-1).readings[0]).toEqual({
            current: 120_000,
            max: 400_000,
        });

        game.dmHandlers.character_switching.forEach((handler) => handler({ oldId: 111, newId: 222 }));
        await vi.advanceTimersByTimeAsync(0);
        game.characterId = 222;
        game.guildName = 'New Guild';

        // The cache is gone the moment the old character leaves — proof the
        // reset ran rather than an accident of timing
        expect(game.skillingResets).toBeGreaterThan(0);
        expect(game.skilling.alchemy).toBeUndefined();

        // New Guild's own Alchemy card, caught before its bar has painted —
        // exactly the moment `_withSocketSkilling` is free to fill in from
        // the cache
        const root = buildTab([{ name: 'Alchemy', level: 40, bar: '' }]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        // Nothing of Old Guild's pool reached the new character's card
        const tile = guildTrials.record.tiles['skilling::alchemy'];
        const reading = tile?.samples?.at(-1)?.readings?.[0];
        expect(reading).not.toEqual({ current: 120_000, max: 400_000 });
    });

    test('a guild switch clears the captured Trial Stats modal, so a same-named trial cannot inherit the old guild’s member figures', async () => {
        // Same class of leak as the skilling socket cache: guild-trial-stats-modal.js
        // keys its capture of the game's own post-trial "Combat Trial Stats" modal
        // by trial NAME alone ("Trial Chameleon"), with no guild or character
        // scoping. Two guilds running the same combat trial in the same week is
        // routine, and the scoreboard's reconciliation reads straight off this
        // cache by trial name — so a guild switch that leaves it standing hands
        // the new guild's scoreboard the old guild's captured member totals under
        // names that mean nothing there.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Testmaxxing';
        game.store = {};
        await trialsFeature.initialize();

        guildTrialStatsModal.statsByTrial.set('Trial Chameleon', {
            kind: 'combat',
            columns: ['damage', 'healing', 'damageTaken'],
            members: [{ name: 'OldGuildMember', values: { damage: 999, healing: 0, damageTaken: 0 } }],
            at: now,
        });

        game.guildName = 'SuperMoo';
        fire(buildTab([{ name: 'Milking', level: 130, bar: '0 / 65,280' }]));
        await vi.advanceTimersByTimeAsync(0);

        expect(guildTrials.guildName).toBe('SuperMoo');
        expect(guildTrialStatsModal.getStats('Trial Chameleon')).toBeNull();
    });

    test('a character switch clears the captured Trial Stats modal cache', async () => {
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Old Guild';
        game.store = {};
        await trialsFeature.initialize();

        guildTrialStatsModal.statsByTrial.set('Trial Chameleon', {
            kind: 'combat',
            columns: ['damage', 'healing', 'damageTaken'],
            members: [{ name: 'OldGuildMember', values: { damage: 999, healing: 0, damageTaken: 0 } }],
            at: now,
        });

        game.dmHandlers.character_switching.forEach((handler) => handler({ oldId: 111, newId: 222 }));
        await vi.advanceTimersByTimeAsync(0);
        game.characterId = 222;
        game.guildName = 'New Guild';

        expect(guildTrialStatsModal.getStats('Trial Chameleon')).toBeNull();
    });

    test('the fresh character draws its own empty state, not the last one’s', async () => {
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = null;
        game.store = {};
        await trialsFeature.initialize();

        // Character A banks a trial
        buildTrialsTabFor('Alchemy', 170, 1080);
        fire();
        expect(text()).toContain('Banked');

        game.dmHandlers.character_switching.forEach((handler) => handler({ oldId: 111, newId: 222 }));
        game.characterId = 222;
        await vi.advanceTimersByTimeAsync(0);

        // Character B's guild has run nothing: its cards state nothing, and the
        // panel must say nothing rather than the previous guild's total
        buildTrialsTabFor('Milking', 130, 0);
        fire();

        expect(text()).not.toContain('1,080');
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeUndefined();
    });

    test('the guild name is taken off a guild message when the XP tracker never saw one', async () => {
        // Reported: every session filed its samples under `guildTrials_default`
        // because the tracker answered null all the way through — it can be
        // switched off, and it only ever learns the name from traffic it may not
        // have received.
        trialsFeature.cleanup();
        game.guildName = null;
        game.store = {};
        await trialsFeature.initialize();

        buildTab([{ name: 'Alchemy', level: 130, bar: '18,850 / 65,280' }]);
        game.wsHandlers.guild_updated({ guild: { name: 'Milky Way', experience: 10 } });
        await vi.advanceTimersByTimeAsync(0);

        expect(guildTrials.guildName).toBe('Milky Way');
        expect(Object.keys(game.store)).toContain('guildTrials_Milky Way');
        game.guildName = 'Milky Way';
    });

    test('changing guild without changing character does not carry the tiles across', async () => {
        // The same leak as the loadouts one, one module over: `_adoptGuildName`
        // merged whatever was in hand onto the arriving guild's key, and its
        // only guard was that the name had changed — which is exactly what a
        // guild switch is
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Testmaxxing';
        game.store = {};
        await trialsFeature.initialize();

        fire(buildTab([{ name: 'Alchemy', level: 170, bar: '18,850 / 65,280' }]));
        await vi.advanceTimersByTimeAsync(0);
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeTruthy();

        game.guildName = 'SuperMoo';
        fire(buildTab([{ name: 'Milking', level: 130, bar: '0 / 65,280' }]));
        await vi.advanceTimersByTimeAsync(0);

        expect(guildTrials.guildName).toBe('SuperMoo');
        expect(guildTrials.record.tiles['skilling::alchemy']).toBeUndefined();
        expect(game.store['guildTrials_SuperMoo']?.tiles?.['skilling::alchemy']).toBeUndefined();
    });

    test('export is unavailable while the new guild history is still loading', async () => {
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Old Guild';
        game.store = {};
        await trialsFeature.initialize();
        const root = buildTab([{ name: 'Milking', level: 130, bar: '0 / 65,280' }]);
        fire(root);

        let release;
        game.holds['guildTrials_New Guild'] = new Promise((resolve) => {
            release = resolve;
        });
        game.guildName = 'New Guild';
        const adopting = guildTrials._adoptGuildName();
        try {
            root.querySelector('[data-action="export"]').click();
            await Promise.resolve();
            await Promise.resolve();
            expect(game.recorder.downloads).toEqual([]);
            expect(root.textContent).toContain('Export failed — try again');
        } finally {
            release();
            await adopting;
        }
        expect(game.recorder.adopting).toBe(false);
    });

    test('the boxes and buttons on the tab wear the look of the game’s own tiles', async () => {
        await trialsFeature.initialize();
        const root = buildTab([{ name: 'Milking', level: 130, bar: '0 / 65,280' }]);
        fire(root);

        const boxes = [...root.querySelectorAll('[data-mwi-block]')];
        expect(boxes.map((box) => box.dataset.mwiBlock)).toContain('payout');
        for (const box of boxes) {
            expect(box.style.background, box.dataset.mwiBlock).toContain('--color-midnight-500');
            expect(box.style.borderRadius, box.dataset.mwiBlock).toContain('--radius-sm');
        }

        const buttons = [...root.querySelectorAll('[data-mwi-controls] button')];
        expect(buttons.length).toBeGreaterThan(3);
        for (const button of buttons) {
            const name = button.dataset.action;
            // The game's own blue, but its darker one under Record's green, which the brighter would drown
            const fill = name === 'record' ? '--color-space-800' : '--color-primary';
            expect(button.style.background, name).toContain(fill);
            expect(button.getAttribute('style'), name).toContain('border:0');
            // Record stays green; every other label is the game's own text color
            if (name === 'record') expect(button.style.color).toBe('#4ade80');
            else expect(button.style.color, name).toContain('--color-text-dark-mode');
        }
    });

    test('guild adoption starts from the socket while the Guild panel is closed', async () => {
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = 'Old Guild';
        game.store = {};
        document.body.replaceChildren();
        await trialsFeature.initialize();
        let release;
        game.holds['guildTrials_New Guild'] = new Promise((resolve) => {
            release = resolve;
        });
        game.guildName = 'New Guild';
        game.wsHandlers.guild_updated({ guild: { name: 'New Guild' } });
        try {
            expect(game.recorder.adopting).toBe(true);
        } finally {
            release();
            await vi.advanceTimersByTimeAsync(0);
        }
        expect(guildTrials.guildName).toBe('New Guild');
        expect(game.recorder.adopting).toBe(false);
    });

    test('a character switch during the guild adoption read does not merge one guild into another', async () => {
        // `_adoptGuildName`'s read is a storage round trip and it had no
        // re-check on the far side. A switch landing inside it folded the
        // departing character's guild record into the arriving character's —
        // and stamped it with the departing guild's name, which is what the
        // `foreign` provenance check on the next load reads as "own", so
        // nothing downstream ever discards it again.
        trialsFeature.cleanup();
        game.characterId = 111;
        game.guildName = null;
        game.store = {};
        await trialsFeature.initialize();

        game.store['guildTrials_Testmaxxing'] = {
            weekStart: trialWeekStart(now),
            guildName: 'Testmaxxing',
            tiles: { 'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', samples: [] } },
        };
        game.guildName = 'Testmaxxing';

        let release;
        game.holds['guildTrials_Testmaxxing'] = new Promise((resolve) => {
            release = resolve;
        });

        const adopting = guildTrials._adoptGuildName();
        await Promise.resolve();

        game.characterId = 222;
        game.guildName = null;
        guildTrials._forgetCharacter(222);

        release();
        await adopting;
        await vi.advanceTimersByTimeAsync(0);

        expect(guildTrials.guildName).toBeNull();
        expect(guildTrials.record?.tiles?.['skilling::alchemy']).toBeUndefined();
    });

    test('a character switch drops the departing guild’s socket reading of its trials', async () => {
        // `currentTrialsData` off `guild_updated` is the one trial signal that
        // does not need the panel open, and `_trialBudgetMs` counts its stated
        // budget down from when it arrived. Carried across a switch it is the
        // guild that has just been left: the arriving character's card draws
        // that guild's hour ticking away, and stops only once the hour it
        // stated would have elapsed. `socketPhase` says a trial is live for as
        // long as the page says nothing to the contrary.
        guildTrials.currentTrials = { combat: { inProgress: true, budgetRemainingMs: 600_000 }, at: now };
        guildTrials.socketPhase = 'live';
        guildTrials.lastForecast = { tier: 3, points: 900 };

        guildTrials._forgetCharacter(222);

        expect(guildTrials.currentTrials).toBeNull();
        expect(guildTrials.socketPhase).toBeNull();
        expect(guildTrials.lastForecast).toBeNull();
        expect(guildTrials._trialBudgetMs('combat', now)).toBeNull();
    });

    test('a character switch closes the input checklist before delayed tracker metadata arrives', () => {
        openTrialInputCapture();
        expect(document.getElementById('toolasha-trialInputCapture-panel')).not.toBeNull();
        guildTrials._forgetCharacter(222);
        expect(document.getElementById('toolasha-trialInputCapture-panel')).toBeNull();
    });

    test('a watched fight feeds the pool to a card the game draws no bar on', async () => {
        // The Trials tab's combat card carries a level and no bar at all, so
        // every projection said "measuring…" for the whole hour. The spectator
        // stream states the same pool to the unit, and the tier with it
        game.breakdown = { pool: { current: 454_807, max: 618_000, tier: 2, at: now, encounter: 'chameleon' } };
        const root = buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]);
        root.querySelector('[class*="ProgressBar_text"]').remove();
        fire(root);

        game.breakdown = {
            pool: { current: 453_402, max: 618_000, tier: 2, at: now + 10_000, encounter: 'chameleon' },
        };
        vi.setSystemTime(now + 10_000);
        fire(root);

        const record = guildTrials.record.tiles['combat::trial chameleon'];
        expect(record.samples.length).toBeGreaterThan(1);
        // The tier is the stream's own, not the badge plus one
        expect(record.tiers.some((entry) => entry.tier === 2 && entry.total === 618_000)).toBe(true);
        expect(text()).toContain('Party DPS');
    });

    test('a composite fight (Trial Swarm) with no card of its own stands a tile in over the monsters area', () => {
        // Trial Swarm draws four separately named monster cards, none a trial
        // name, so the In Progress tab has no Swarm card. A watched swarm pool
        // plus the fight view's monsters area is enough to stand one in.
        game.breakdown = {
            pool: { current: 246_735, max: 270_400, tier: 3, at: now, encounter: 'swarm' },
            trialNames: ['Trial Swarm'],
        };
        const root = buildTab([]);
        const monsters = document.createElement('div');
        monsters.className = 'BattlePanel_monstersArea__x';
        root.appendChild(monsters);

        fire();

        // The stand-in records the swarm fight the same way the Trials tab would,
        // and a panel is drawn over the monsters area.
        expect(guildTrials.record.tiles['combat::trial swarm']?.samples.length).toBeGreaterThan(0);
        expect(document.querySelector('.mwi-trial-info')).not.toBeNull();
    });

    test('a stale pool stops standing in, rather than reading as a rate of zero', async () => {
        game.breakdown = {
            pool: { current: 454_807, max: 618_000, tier: 2, at: now - 60_000, encounter: 'chameleon' },
        };
        const root = buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]);
        root.querySelector('[class*="ProgressBar_text"]').remove();
        fire(root);

        const record = guildTrials.record.tiles['combat::trial chameleon'];
        expect(record.samples).toHaveLength(0);
    });

    test('a watched fight whose view has shut stops projecting a kill time off its last reading', async () => {
        // Watched for ten seconds, then the fight view shut: the Trials card has
        // no bar, so the record's newest sample stays the last one the stream
        // gave. Every later pass re-derived "Kill in ~54m" from it — the same
        // figure ten minutes on, never counting down, on a fight that had moved
        game.breakdown = { pool: { current: 454_807, max: 618_000, tier: 2, at: now, encounter: 'chameleon' } };
        const root = buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]);
        root.querySelector('[class*="ProgressBar_text"]').remove();
        fire(root);

        game.breakdown = {
            pool: { current: 453_402, max: 618_000, tier: 2, at: now + 10_000, encounter: 'chameleon' },
        };
        vi.setSystemTime(now + 10_000);
        fire(root);
        expect(text()).toContain('Kill in');
        expect(text()).toContain('54m');

        vi.setSystemTime(now + 10 * 60_000);
        fire(root);

        expect(guildTrials.record.tiles['combat::trial chameleon'].samples).toHaveLength(2);
        expect(text()).toContain('Kill in');
        expect(text()).not.toContain('54m');
    });

    test('a card the game is drawing a bar on keeps its own numbers', async () => {
        // Two sources must never disagree on screen
        game.breakdown = { pool: { current: 1, max: 618_000, tier: 2, at: now, encounter: 'chameleon' } };
        const root = buildTab([{ name: 'Trial Chameleon', level: 140, bar: '618,000 / 618,000' }]);
        fire(root);

        const record = guildTrials.record.tiles['combat::trial chameleon'];
        expect(record.samples[0].readings[0]).toMatchObject({ current: 618_000 });
    });

    test('with two combat trials the watched pool goes to one card, not both', async () => {
        // Reported: a week with two combat trials, both cards barless, and the
        // Chameleon fight's pool was injected into the Hedgehog card too — so
        // the guild report read "Trial Hedgehog — cleared 0 tiers … 490,871 of
        // 721,000 HP left" about a fight nobody had with a hedgehog
        game.breakdown = { pool: { current: 490_871, max: 721_000, tier: 3, at: now, encounter: 'chameleon' } };
        const root = buildTab([
            { name: 'Trial Chameleon', level: 120, points: 944, bar: '' },
            { name: 'Trial Hedgehog', level: 100, points: 0, bar: '' },
        ]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        const chameleon = guildTrials.record.tiles['combat::trial chameleon'];
        const hedgehog = guildTrials.record.tiles['combat::trial hedgehog'];

        expect(chameleon.samples.length).toBeGreaterThan(0);
        expect(chameleon.tiers.some((entry) => entry.tier === 3 && entry.total === 721_000)).toBe(true);
        // And the trial nobody watched stays empty rather than inheriting it
        expect(hedgehog.samples).toHaveLength(0);
        expect(hedgehog.tiers).toEqual([]);
    });

    test('an unidentified fight attaches to no card at all', async () => {
        // Better "no data" on both than the right number on the wrong trial
        game.breakdown = { pool: { current: 490_871, max: 721_000, tier: 3, at: now, encounter: null } };
        const root = buildTab([
            { name: 'Trial Chameleon', level: 120, points: 944, bar: '' },
            { name: 'Trial Hedgehog', level: 100, points: 0, bar: '' },
        ]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        expect(guildTrials.record.tiles['combat::trial chameleon'].samples).toHaveLength(0);
        expect(guildTrials.record.tiles['combat::trial hedgehog'].samples).toHaveLength(0);
    });

    test('the guild report is about the trial that was watched', async () => {
        game.breakdown = {
            source: 'spectated',
            pool: { current: 490_871, max: 721_000, tier: 3, at: now, encounter: 'chameleon' },
        };
        const root = buildTab([
            // Chameleon has banked two tiers; Hedgehog has banked nothing and
            // sorts later, so it used to win the context by being last
            { name: 'Trial Chameleon', level: 110, points: 708, bar: '' },
            { name: 'Trial Hedgehog', level: 100, points: 0, bar: '' },
        ]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        expect(game.scoreboardContext?.trialName).toBe('Trial Chameleon');
        expect(game.scoreboardContext?.tiersCleared).toBe(2);
    });

    /**
     * The In Progress tab: a bar, and the footer of stats beneath it.
     * @param {boolean} [live] - Whether the card still carries a bar
     * @returns {Element} The tab
     */
    function buildInProgress(live = true) {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress 42:15 remaining</div>' +
            '<div class="GuildPanel_tile__c">' +
            '<div class="GuildPanel_tileName__d">Foraging</div>' +
            // Between tiers the bar is gone and the card is a name and its points
            (live
                ? '<div class="ProgressBar_text__f">20,500 / 57,120</div>'
                : '<div class="Card_points__p">590 pts</div>') +
            '</div>' +
            '<div class="GuildPanel_footer__g">' +
            '<div>Work Power</div><div>146</div>' +
            '<div>Success Rate</div><div>49.6%</div>' +
            // The per-minute session log the game draws beside them
            '<div>59m</div><div>5s</div>' +
            '<div>1m</div><div>3s</div>' +
            '<div>Time</div><div>1s</div>' +
            '</div>';
        document.body.appendChild(root);
        return root;
    }

    /** Seed the record as the Trials tab would have left it */
    function seedForaging(extra = {}) {
        guildTrials.record.tiles['skilling::foraging'] = {
            name: 'Foraging',
            kind: 'skilling',
            level: 130,
            tier: 4,
            points: 590,
            pointsByTier: { 1: 236, 2: 354, 3: 472, 4: 590 },
            samples: [],
            tiers: [],
            ...extra,
        };
    }

    test('a stats read during a tier lands under that tier', async () => {
        // Reported from two exports: `personal` had 61 entries and
        // `personalByTier` was empty for the whole trial, so the success-decline
        // model — which is built from exactly this — had nothing to fit
        const root = buildInProgress();
        seedForaging();
        fire(root);

        const tile = tilePersonalStats(guildTrials.record.tiles['skilling::foraging'], game.characterId);
        // Four banked, so the readings are the fifth tier's
        expect(tile.personalByTier['5']).toMatchObject({ 'Success Rate': '49.6%' });
        expect(tile.personal['Success Rate']).toBe('49.6%');
    });

    test('a stats read on a card with no bar still lands under the banked tier', async () => {
        // The join used to ride on the *reading's* tier, which is null the
        // moment a card stops being live — so a footer read between tiers, or
        // after the hour, went nowhere
        const root = buildInProgress(false);
        seedForaging();
        fire(root);

        const tile = tilePersonalStats(guildTrials.record.tiles['skilling::foraging'], game.characterId);
        expect(tile.personalByTier['4']).toMatchObject({ 'Success Rate': '49.6%' });
    });

    test('the per-minute time list is not a stat sheet', async () => {
        // The exact junk from the export: "59m": "5s" … "1m": "3s", "Time": "1s"
        const root = buildInProgress();
        seedForaging();
        fire(root);

        const tile = tilePersonalStats(guildTrials.record.tiles['skilling::foraging'], game.characterId);
        expect(Object.keys(tile.personal)).toEqual(['Work Power', 'Success Rate']);
        expect(tile.personal['59m']).toBeUndefined();
        expect(tile.personal['1m']).toBeUndefined();
        expect(tile.personal.Time).toBeUndefined();
    });

    test('a completed card that banked nothing says so as a result', async () => {
        // The Hedgehog party wiped before clearing tier one, so its card read
        // Completed with no points and no badge — and the block said "nothing
        // yet — tier 1 in progress" under a trial that was over
        const root = buildTab(
            [{ name: 'Trial Hedgehog', level: 100, points: 0, bar: '721,000 / 721,000', completed: true }],
            'Combat Trial - Completed'
        );
        fire(root);

        expect(text()).toMatch(/Banked0 · fell before T1/);
        expect(text()).not.toContain('in progress');
        expect(text()).not.toContain('Banked—');
    });

    test('a guild notice board makes no tile, no stats and no recording', async () => {
        // The whole failure, end to end. On a live 106-member guild the notice
        // became a tile: two Discord channel ids in it read as a progress bar,
        // the Overview tab's guild statistics were attached to it as the
        // player's own action stats, and it was live enough to start the
        // recorder — that session reads `startedBy: "tab-reading"`
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        const tile = document.createElement('div');
        tile.className = 'GuildPanel_tile__c';
        tile.innerHTML =
            `<div class="GuildPanel_tileName__d">${NOTICE_BOARD_NAME.replace(/</g, '')}</div>` +
            '<div class="ProgressBar_text__f">' +
            'https://discord.com/channels/1234500000000000001/1525000000000000321</div>' +
            '<div>Guild Level</div><div>127</div>' +
            '<div>Guild Members</div><div>106</div>';
        root.appendChild(tile);
        document.body.appendChild(root);
        fire(root);

        expect(Object.keys(guildTrials.record.tiles)).toEqual([]);
        expect(game.recorder.activity).toEqual([]);
        expect(game.recorder.recording).toBe(false);
        // And no block was drawn over somebody's notice board
        expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
    });

    test('the socket fills a skilling card the DOM has nothing on', async () => {
        // `guild_skilling_updated` states the pool, the tier and the player's own
        // action figures — every one of which was otherwise scraped off a tab
        // that has to be open, and each of which has had its own bug
        game.skilling.crafting = {
            trial: { kind: 'skilling', key: 'crafting', name: 'Crafting' },
            tier: 10,
            reading: { current: 21_608, max: 88_920 },
            personal: { 'Success Rate': '8.0%', 'Work Power': '161' },
            participantIds: [910007],
            at: now,
        };
        const root = buildTab([{ name: 'Crafting', level: 190, points: 1100, bar: '' }]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        const tile = guildTrials.record.tiles['skilling::crafting'];
        expect(tile.samples).toHaveLength(1);
        expect(tile.samples[0].readings[0]).toEqual({ current: 21_608, max: 88_920 });
        // The tier is the payload's own, not a badge plus an assumption
        expect(tile.tiers).toContainEqual({ tier: 10, total: 88_920 });
        expect(tilePersonalStats(tile, game.characterId).personalByTier['10']).toMatchObject({
            'Success Rate': '8.0%',
        });
    });

    test('the socket-stated tier reaches the panel, not only the observation filing', async () => {
        // The four-minute "tier not known yet" over a stream stating the tier:
        // `socketTier` fed `readingTier` and stopped there — the record never
        // kept it, so the analysis derived its tier from a badge that was not
        // on screen. It is persisted as `liveTier` now, and the block says the
        // tier and the tiers banked below it straight off the socket.
        game.skilling.crafting = {
            trial: { kind: 'skilling', key: 'crafting', name: 'Crafting' },
            tier: 3,
            reading: { current: 3_741, max: 49_920 },
            personal: {},
            participantIds: [1, 2, 3, 4],
            at: now,
        };
        const root = buildTab([{ name: 'Crafting', level: '', bar: '' }]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        expect(guildTrials.record.tiles['skilling::crafting'].liveTier).toBe(3);
        // …paired with the pool it was stated for, so it can expire when the
        // bar's target moves on to the next tier's
        expect(guildTrials.record.tiles['skilling::crafting'].liveTierTarget).toBe(49_920);
        expect(text()).not.toContain('Banked—');
        expect(text()).toMatch(/Banked2(\D|$)/);
    });

    test('a spectated combat trial’s stated tier persists the same way', async () => {
        // `new_battle.tier` rides on the watched pool; it used to reach only
        // the observation filing, and the combat card said "tier not seen yet"
        // through a fight whose tier was on the wire
        game.breakdown = {
            pool: { current: 476_238, max: 572_000, tier: 2, at: now, encounter: 'chameleon' },
        };
        const root = buildTab([{ name: 'Trial Chameleon', level: '', bar: '' }]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        const tile = guildTrials.record.tiles['combat::trial chameleon'];
        expect(tile.liveTier).toBe(2);
        expect(tile.liveTierTarget).toBe(572_000);
        expect(text()).not.toContain('Banked—');
        expect(text()).toMatch(/Banked1(\D|$)/);
    });

    test('a card the game is drawing a bar on keeps its own numbers', async () => {
        game.skilling.crafting = {
            trial: { kind: 'skilling', key: 'crafting', name: 'Crafting' },
            tier: 10,
            reading: { current: 1, max: 88_920 },
            personal: {},
            participantIds: [],
            at: now,
        };
        const root = buildTab([{ name: 'Crafting', level: 190, points: 1100, bar: '21,608 / 88,920' }]);
        fire(root);

        expect(guildTrials.record.tiles['skilling::crafting'].samples[0].readings[0].current).toBe(21_608);
    });

    test('the end message stamps the card completed at the tier it banked', async () => {
        // `end_guild_skilling` states tier 9 while tier 10 is in progress — the
        // game's own confirmation that a stated tier counts what is finished
        game.skillingEnded.crafting = { tier: 9, at: now };
        const root = buildTab([{ name: 'Crafting', level: 190, points: 1100, bar: '' }]);
        root.querySelectorAll('[class*="ProgressBar_text"]').forEach((el) => el.remove());
        fire(root);

        const tile = guildTrials.record.tiles['skilling::crafting'];
        expect(tile.completed).toBe(true);
        expect(tile.tier).toBe(9);
    });

    test('the game declaring a trial over ends the recording, certainly', async () => {
        // The only lifecycle signal this feature has ever had that is certain.
        // Everything else is a phase inferred from a header that may name the
        // other kind, or from a badge that may not have been redrawn
        game.skillingEnded.crafting = { tier: 9, at: now };
        const root = buildTab([{ name: 'Crafting', level: 190, points: 1100, bar: '21,608 / 88,920' }]);
        fire(root);

        expect(game.recorder.lifecycle).toContain('completed');
    });

    test('one kind ending is not the hour ending', async () => {
        // A guild runs the two kinds one after the other, so the skilling half
        // finishing while a combat trial is still live is not the end of anything
        game.skillingEnded.crafting = { tier: 9, at: now };
        const root = buildTab([
            { name: 'Crafting', level: 190, points: 1100, bar: '21,608 / 88,920' },
            { name: 'Trial Badger', level: 100, points: 400, bar: '429,000 / 429,000' },
        ]);
        fire(root);

        expect(game.recorder.lifecycle).not.toContain('completed');
    });

    test('a card wearing a Completed badge shows results, whatever the header says', async () => {
        // Reported: the header read "Combat Trial - In Progress" while the
        // skilling cards below it were decorated "Completed" — and the Foraging
        // block went on drawing a fill rate, a pace and a tier-clears-in for an
        // hour that had ended. The card's own badge is the per-card signal.
        const live = 'Combat Trial - In Progress — 42:15 remaining';
        const root = buildTab(
            [{ name: 'Trial Foraging', level: 130, points: 590, bar: '30,000 / 57,120', completed: true }],
            live
        );
        fire(root);

        // A second reading, so there is a rate to report as final
        root.querySelector('[class*="ProgressBar_text"]').textContent = '30,500 / 57,120';
        vi.setSystemTime(now + 10_000);
        fire(root);

        // The payout block is one of these too, so take the card's own
        const block = [...document.querySelectorAll('.mwi-trial-info')].find((el) => el.dataset.mwiBlock !== 'payout');
        expect(block).toBeTruthy();
        const body = block.textContent;

        // Results, not a forecast and not a waiting room
        expect(body).toContain('Final fill rate');
        expect(body).toContain('Banked');
        expect(body).not.toContain('On pace for');
        expect(body).not.toContain('Tier clears in');
        expect(body).not.toContain('scheduled');
    });

    describe('a multi-monster wave read from two sources under one card', () => {
        const BADGER = 485_760;
        const fmt = (value) => value.toLocaleString('en-US');

        /** The In Progress fight view: one DOM card per Badger on screen */
        const inProgress = (bars) =>
            buildTab(
                bars.map((current) => ({ name: 'Trial Badger', level: 100, bar: `${fmt(current)} / ${fmt(BADGER)}` }))
            );

        /** The Trials tab: the combat card carries no bar, so the stream's pool is grafted */
        const trialsTab = () => {
            const root = buildTab([{ name: 'Trial Badger', level: 100, bar: '' }]);
            root.querySelector('[class*="ProgressBar_text"]').remove();
            return root;
        };

        const stream = (current, slots) => {
            game.breakdown = {
                pool: { current, max: slots * BADGER, slots, tier: 1, at: Date.now(), encounter: 'badger' },
            };
        };

        let clock;
        const step = () => {
            clock += 5_000;
            vi.setSystemTime(clock);
        };

        beforeEach(() => {
            game.clientData = TRIAL_GAME_DATA;
            clock = now;
        });

        test('the DOM cards and the grafted pool alternate on one key without a phantom clear', () => {
            // Both Badger cards (folded into one wave reading), the Trials tab's
            // graft of the same wave, a moment with only one card mounted, a
            // refresh-style one-slot pool, then both again
            stream(785_760, 2);
            fire(inProgress([300_000, BADGER]));
            step();
            stream(784_760, 2);
            fire(trialsTab());
            step();
            stream(784_760, 2);
            fire(inProgress([300_000]));
            step();
            stream(299_000, 1);
            fire(trialsTab());
            step();
            stream(783_760, 2);
            fire(inProgress([299_000, 484_760]));
            step();
            stream(782_760, 2);
            fire(trialsTab());

            const record = guildTrials.record.tiles['combat::trial badger'];
            const scales = record.samples.map((sample) => sample.readings[0]);
            // The one-slot pool was not grafted as the wave, and every reading
            // says what it summed
            expect(scales.map((reading) => `${reading.source}:${reading.slots}`)).toEqual([
                'cards:2',
                'pool:2',
                'cards:1',
                'cards:2',
                'pool:2',
            ]);
            expect(scales.every((reading) => reading.waveCount === 2)).toBe(true);

            const analysis = analyseTrial(record, {
                participants: 47,
                phase: 'live',
                workBase: guildTrials._workBase(record),
                now: clock,
            });
            // The wave's pool lost 2,000 over the twenty seconds between its two
            // grafts; nothing was paired across a switch of source
            expect(analysis.rate * 1000).toBeCloseTo(100, 6);
            expect(analysis.tier).toBe(1);
            expect(analysis.tiersClearedSoFar).toBe(0);
            // Every reading was filed under the stream's tier, never a derived 12
            expect(record.tiers.every((entry) => entry.tier === 1)).toBe(true);
        });

        test('a Trial Swarm pool that fills slot by slot is not a tier clear', () => {
            // After a refresh the stream names the Swarm's four monsters one at a
            // time, so the published pool grows 1 → 4 slots within one wave
            const swarm = (current, max, slots) => {
                game.breakdown = {
                    pool: { current, max, slots, tier: 3, at: Date.now(), encounter: 'swarm' },
                    trialNames: ['Trial Swarm'],
                };
                const root = buildTab([]);
                const monsters = document.createElement('div');
                monsters.className = 'BattlePanel_monstersArea__x';
                root.appendChild(monsters);
                fire(root);
            };

            swarm(60_000, 67_600, 1);
            step();
            swarm(246_735, 270_400, 4);
            step();
            swarm(245_735, 270_400, 4);

            const record = guildTrials.record.tiles['combat::trial swarm'];
            expect(record.samples.map((sample) => sample.readings[0].slots)).toEqual([4, 4]);
            const analysis = analyseTrial(record, { participants: 0, phase: 'live', now: clock });
            expect(analysis.rate * 1000).toBeCloseTo(200, 6);
        });

        test('a one-slot pool on a two-Badger wave teaches no work base', () => {
            const tile = { name: 'Trial Badger', kind: 'combat' };
            const record = {
                ...tile,
                samples: [
                    { t: now, readings: [{ current: 480_000, max: BADGER, source: 'pool', slots: 1, waveCount: 2 }] },
                ],
            };
            const analysis = { tierSource: 'socket', tier: 1, total: BADGER };

            guildTrials._learnWorkBase(tile, record, analysis, 47, now);
            expect(guildTrials.workBases['trial badger']).toBeUndefined();

            // The whole wave teaches one Badger's base, tagged as such
            const whole = {
                ...tile,
                samples: [
                    {
                        t: now,
                        readings: [{ current: 960_000, max: 2 * BADGER, source: 'pool', slots: 2, waveCount: 2 }],
                    },
                ],
            };
            guildTrials._learnWorkBase(tile, whole, { ...analysis, total: 2 * BADGER }, 47, now);
            expect(guildTrials.workBases['trial badger']).toMatchObject({ scale: 'monster', version: 2, monsters: 2 });
            expect(guildTrials.workBases['trial badger'].baseWork).toBeCloseTo(BADGER / 1.47, 6);
        });

        test('an old tier’s pool under an advanced floor neither relearns nor persists a base', async () => {
            // T1's whole wave is grafted; T2 opens and the stream's first pool
            // names one Badger, which is refused — so the newest pool sample is
            // still T1's while the stream's floor already says T2
            const held = { baseWork: BADGER / 1.47, scale: 'monster', version: 2, learnedAt: 1 };
            guildTrials.workBases = { 'trial badger': { ...held } };
            game.store.guildTrialsWorkBases = { 'trial badger': { ...held } };

            stream(785_760, 2);
            fire(trialsTab());
            step();
            game.breakdown = {
                pool: { current: 529_000, max: 529_920, slots: 1, tier: 2, at: Date.now(), encounter: 'badger' },
            };
            fire(trialsTab());

            const record = guildTrials.record.tiles['combat::trial badger'];
            expect(record.samples).toHaveLength(1);
            expect(record.samples[0].readings[0]).toMatchObject({ source: 'pool', slots: 2, tier: 1 });

            const tile = { name: 'Trial Badger', kind: 'combat' };
            const analysis = analyseTrial(record, {
                participants: 47,
                phase: 'live',
                workBase: guildTrials._workBase(record),
                liveTierFloor: guildTrials._liveTierFloor(record),
                waveCount: 2,
                now: clock,
            });
            expect(analysis.tier).toBe(2);

            guildTrials._learnWorkBase(tile, record, analysis, 47, clock);
            await vi.advanceTimersByTimeAsync(0);
            expect(guildTrials.workBases['trial badger']).toEqual(held);
            expect(game.store.guildTrialsWorkBases['trial badger']).toEqual(held);
        });

        test('a held base that contradicts the stream’s fresh tier is relearned', () => {
            const tile = { name: 'Trial Badger', kind: 'combat' };
            // Half a Badger: it explains one Badger's 485,760 as T12, the same
            // ratio of two that the report's base put on the whole wave
            guildTrials.workBases = {
                'trial badger': { baseWork: BADGER / 1.47 / 2, scale: 'monster', version: 2 },
            };
            const record = {
                ...tile,
                samples: [
                    {
                        t: now,
                        // The graft states the tier the stream gave with it
                        readings: [
                            { current: 960_000, max: 2 * BADGER, source: 'pool', slots: 2, waveCount: 2, tier: 1 },
                        ],
                    },
                ],
            };
            guildTrials._learnWorkBase(tile, record, { tierSource: 'socket', tier: 1, total: 2 * BADGER }, 47, now);
            expect(guildTrials.workBases['trial badger'].baseWork).toBeCloseTo(BADGER / 1.47, 6);
            expect(guildTrials.workBases['trial badger'].learnedAt).toBe(now);
        });

        test('a tier clear seen first by the stream neither relearns the base nor files a wrong observation', () => {
            // Trial Chameleon, 4 in, held base 550,000. The stream's new_battle
            // has moved to T2 (624,000) while the DOM bar still shows T1's
            // 572,000 — both inside the learn window
            game.clientData = TRIAL_GAME_DATA;
            guildTrials.workBases = {
                'trial chameleon': { baseWork: 550_000, scale: 'monster', version: 2, learnedAt: 1 },
            };
            const tile = { name: 'Trial Chameleon', kind: 'combat' };
            const record = {
                ...tile,
                tier: null,
                samples: [
                    {
                        t: now,
                        readings: [{ current: 500_000, max: 572_000, source: 'cards', slots: 1, waveCount: 1 }],
                    },
                ],
                tiers: [],
            };
            const analysis = analyseTrial(record, {
                participants: 4,
                phase: 'live',
                workBase: 550_000,
                liveTierFloor: 2,
                now,
            });
            expect(analysis.tier).toBe(2);

            guildTrials._learnWorkBase(tile, record, analysis, 4, now);
            expect(guildTrials.workBases['trial chameleon']).toMatchObject({ baseWork: 550_000, learnedAt: 1 });

            // And the sampler files the bar under the tier its own pool bar
            // names, not the stream's T2
            game.breakdown = {
                pool: { current: 620_000, max: 624_000, slots: 1, tier: 2, at: Date.now(), encounter: 'chameleon' },
            };
            const root = buildTab([{ name: 'Trial Chameleon', level: 100, bar: '500,000 / 572,000' }]);
            const poolBar = document.createElement('div');
            poolBar.className = 'ProgressBar_text__f';
            poolBar.textContent = '547,970 / 550,000';
            root.querySelector('.GuildPanel_tile__c').appendChild(poolBar);
            fire(root);

            const tiers = guildTrials.record.tiles['combat::trial chameleon'].tiers;
            expect(tiers.some((entry) => entry.tier === 2)).toBe(false);
            expect(tiers.some((entry) => entry.tier === 1 && entry.total === 572_000)).toBe(true);
        });

        test('old untagged tier observations on a multi-monster wave are dropped on load and on disk', async () => {
            const weekStart = trialWeekStart(now);
            const poisoned = {
                weekStart,
                tiles: {
                    'combat::trial badger': {
                        name: 'Trial Badger',
                        kind: 'combat',
                        samples: [],
                        tiers: [
                            { tier: 12, total: 971_520 },
                            { tier: 1, total: 971_520, source: 'pool' },
                        ],
                    },
                    'combat::trial chameleon': {
                        name: 'Trial Chameleon',
                        kind: 'combat',
                        samples: [],
                        tiers: [{ tier: 2, total: 618_000 }],
                    },
                    'skilling::alchemy': {
                        name: 'Alchemy',
                        kind: 'skilling',
                        samples: [],
                        tiers: [{ tier: 7, total: 65_280 }],
                    },
                },
            };
            // Stored under the key this session's saves use
            await saveTrialRecord(guildTrials.guildName, structuredClone(poisoned), guildTrials.characterId, {
                guildId: guildTrials._guildId(),
            });
            const keysBefore = Object.keys(game.store);
            guildTrials.record = null;
            guildTrials._adoptStored(structuredClone(poisoned));

            const tiles = guildTrials.record.tiles;
            expect(tiles['combat::trial badger'].tiers).toEqual([{ tier: 1, total: 971_520, source: 'pool' }]);
            expect(tiles['combat::trial chameleon'].tiers).toEqual([{ tier: 2, total: 618_000 }]);
            expect(tiles['skilling::alchemy'].tiers).toEqual([{ tier: 7, total: 65_280 }]);

            await guildTrials._persistRecord();
            const holding = Object.keys(game.store).filter((key) => game.store[key]?.tiles?.['combat::trial badger']);
            expect(holding).toHaveLength(1);
            expect(keysBefore).toContain(holding[0]);
            const stored = game.store[holding[0]];
            expect(stored.tiles['combat::trial badger'].tiers).toEqual([{ tier: 1, total: 971_520, source: 'pool' }]);
            expect(stored.tiles['combat::trial chameleon'].tiers).toEqual([{ tier: 2, total: 618_000 }]);
        });

        test('a record and bases adopted before the game data arrived are scrubbed once it does', () => {
            const poisoned = {
                weekStart: trialWeekStart(now),
                tiles: {
                    'combat::trial badger': {
                        name: 'Trial Badger',
                        kind: 'combat',
                        samples: [],
                        tiers: [
                            { tier: 12, total: 971_520 },
                            { tier: 1, total: 971_520, source: 'pool' },
                        ],
                    },
                    'combat::trial chameleon': {
                        name: 'Trial Chameleon',
                        kind: 'combat',
                        samples: [],
                        tiers: [{ tier: 2, total: 618_000 }],
                    },
                },
            };
            game.clientData = {};
            guildTrials.gameDataScrubbed = false;
            guildTrials.record = null;
            guildTrials.workBases = {
                'trial badger': { baseWork: BADGER / 1.47 },
                'trial chameleon': { baseWork: 550_000 },
            };
            guildTrials._adoptStored(structuredClone(poisoned));
            guildTrials._purgeWorkBases();

            // Nothing can be placed yet, so the scrubs were no-ops
            expect(guildTrials.record.tiles['combat::trial badger'].tiers).toHaveLength(2);
            expect(Object.keys(guildTrials.workBases)).toHaveLength(2);
            guildTrials._tick();
            expect(guildTrials.record.tiles['combat::trial badger'].tiers).toHaveLength(2);
            expect(guildTrials.gameDataScrubbed).toBe(false);

            game.clientData = TRIAL_GAME_DATA;
            guildTrials._tick();
            expect(guildTrials.record.tiles['combat::trial badger'].tiers).toEqual([
                { tier: 1, total: 971_520, source: 'pool' },
            ]);
            // A single-boss wave's untagged observation is untouched
            expect(guildTrials.record.tiles['combat::trial chameleon'].tiers).toEqual([{ tier: 2, total: 618_000 }]);
            expect(Object.keys(guildTrials.workBases)).toEqual(['trial chameleon']);
            expect(guildTrials.gameDataScrubbed).toBe(true);
        });

        test('an untagged base on a multi-monster wave is dropped on load, a single boss’s is kept', async () => {
            trialsFeature.cleanup();
            game.store = {
                guildTrialsWorkBases: {
                    'trial badger': {
                        baseWork: BADGER / 1.47,
                        tier: 1,
                        target: BADGER,
                        participants: 47,
                        learnedAt: 1,
                    },
                    'trial swarm': { baseWork: 200_000, tier: 3, target: 270_400, participants: 0, learnedAt: 1 },
                    'trial chameleon': { baseWork: 550_000, tier: 1, target: 572_000, participants: 4, learnedAt: 1 },
                    crafting: { baseWork: 40_000 },
                },
            };
            await trialsFeature.initialize();
            await vi.advanceTimersByTimeAsync(0);

            expect(Object.keys(guildTrials.workBases).sort()).toEqual(['crafting', 'trial chameleon']);
            expect(Object.keys(game.store.guildTrialsWorkBases).sort()).toEqual(['crafting', 'trial chameleon']);
            // The seeded one-Badger base answers in its place
            expect(guildTrials._workBase({ name: 'Trial Badger', kind: 'combat' })).toBe(330_000);
        });

        test('an untagged multi-monster base is ignored once the game data can place it', async () => {
            trialsFeature.cleanup();
            game.clientData = {};
            game.store = { guildTrialsWorkBases: { 'trial badger': { baseWork: BADGER / 1.47 } } };
            await trialsFeature.initialize();
            expect(guildTrials._workBase({ name: 'Trial Badger', kind: 'combat' })).toBeCloseTo(BADGER / 1.47, 6);

            game.clientData = TRIAL_GAME_DATA;
            expect(guildTrials._workBase({ name: 'Trial Badger', kind: 'combat' })).toBe(330_000);
        });
    });

    describe('the finished trial outlives its cards', () => {
        /** Sample a live combat trial twice, so the record holds a rate and points */
        const runTrial = () => {
            const root = buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, bar: '618,000 / 618,000' }]);
            fire(root);
            root.querySelector('[class*="ProgressBar_text"]').textContent = '518,000 / 618,000';
            vi.setSystemTime(now + 10_000);
            fire(root);
        };

        /** The game tears the cards down: the tab is a trials tab with nothing on it */
        const tearDown = (at = now + 60_000) => {
            document.body.innerHTML = '<div class="GuildPanel_trialsContent__a">No trials in progress</div>';
            vi.setSystemTime(at);
            fire();
        };

        test('the readouts survive the cards being torn down', () => {
            runTrial();
            tearDown();

            // The final readings, from the record — headed as finished business
            expect(text()).toContain('Last trial');
            expect(text()).toContain('Final party DPS');
            expect(text()).toContain('Trial Chameleon');
            expect(text()).toContain('Banked');
            expect(text()).toContain('ago');
            // The payout strip survives too, with the stated points intact
            expect(text()).toContain('Banked');
            expect(text()).toContain('Banked1,200');
            // And nothing pretends to be live
            expect(text()).not.toContain('On pace for');
            expect(text()).not.toContain('measuring');
        });

        test('a completed-phase render writes no new samples', () => {
            runTrial();
            const record = guildTrials.record.tiles['combat::trial chameleon'];
            const samples = record.samples.length;
            const pointSamples = record.pointSamples.length;

            tearDown();
            tearDown(now + 120_000);

            const after = guildTrials.record.tiles['combat::trial chameleon'];
            expect(after.samples).toHaveLength(samples);
            expect(after.pointSamples).toHaveLength(pointSamples);
        });

        test('the next trial’s cards replace the summary', () => {
            runTrial();
            tearDown();
            expect(text()).toContain('Last trial');

            vi.setSystemTime(now + 120_000);
            fire(buildTab([{ name: 'Milking', level: 110, bar: '1,000 / 4,000' }]));

            expect(text()).not.toContain('Last trial');
            expect(text()).toContain('Banked');
        });

        test('an empty record still draws nothing on an empty tab', () => {
            tearDown();
            expect(document.querySelectorAll('.mwi-trial-info')).toHaveLength(0);
        });

        test('the per-player split comes back from the recorder session', () => {
            game.recorder.session = {
                weekStart: trialWeekStart(now),
                startedAt: now,
                endedAt: now + 50_000,
                snapshots: [
                    {
                        t: now + 50_000,
                        seconds: 100,
                        totalDamage: 120_000,
                        players: [
                            { name: 'Orven', damage: 90_000, deaths: 0 },
                            { name: 'MillenniumTest', damage: 30_000, deaths: 1 },
                        ],
                    },
                ],
            };
            runTrial();
            tearDown();

            expect(text()).toContain('Per player · final');
            expect(text()).toContain('Orven');
            expect(text()).toContain('75%');
            expect(text()).toContain('MillenniumTest');
            expect(text()).toContain('1✝');
        });

        test('another week’s session is not borrowed for the split', () => {
            game.recorder.session = {
                weekStart: trialWeekStart(now) - 7 * 24 * 3600_000,
                snapshots: [{ t: now, seconds: 10, totalDamage: 100, players: [{ name: 'Ghost', damage: 100 }] }],
            };
            runTrial();
            tearDown();

            expect(text()).toContain('Last trial');
            expect(text()).not.toContain('Per player · final');
            expect(text()).not.toContain('Ghost');
        });
    });

    describe('auto-opening the scoreboard when a trial fight starts being watched', () => {
        /**
         * A fresh fight's identity, as `guildTrialDamage.breakdown()` states it.
         * @param {Object} overrides - Fields to override
         * @returns {Object} `breakdown()`-shaped fields
         */
        function watchedFight(overrides = {}) {
            return {
                pool: { current: 400_000, max: 600_000, tier: 2, at: now, encounter: 'chameleon' },
                guildBattleId: 42,
                fightStartMs: now,
                fightSeenAt: now,
                endedAt: null,
                ...overrides,
            };
        }

        // Turned on: what is under test is what it does when it is
        beforeEach(() => {
            game.settings.guildTrialAutoOpenScoreboard = true;
        });

        test('opens once, and not again while the same fight keeps ticking', () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);

            vi.setSystemTime(now + 5000);
            game.breakdown = watchedFight({ pool: { ...watchedFight().pool, at: now + 5000 } });
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
        });

        test('does not reopen after the user closes it during the same trial', () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);

            // The user closes it by hand; the fight is still the same one
            game.scoreboardOpen = false;
            vi.setSystemTime(now + 5000);
            game.breakdown = watchedFight({ pool: { ...watchedFight().pool, at: now + 5000 } });
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));

            expect(game.scoreboardOpens).toBe(1);
            expect(game.scoreboardOpen).toBe(false);
        });

        test('a "new fight" restamp inside the same trial does not reopen a board closed by hand', () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            game.scoreboardOpen = false;

            // The damage module decided a new fight began: `fightSeenAt` restamped. The guild
            // battle id is always 1 on the wire, so it says nothing either way
            vi.setSystemTime(now + 60_000);
            game.breakdown = watchedFight({
                guildBattleId: 1,
                fightStartMs: now + 60_000,
                fightSeenAt: now + 60_000,
                pool: { ...watchedFight().pool, at: now + 60_000, tier: 3 },
            });
            fire(buildTab([{ name: 'Trial Chameleon', level: 120, points: 800, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            expect(game.scoreboardOpen).toBe(false);
        });

        test('a different trial opens it once', () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);

            vi.setSystemTime(now + 60_000);
            const pool = { ...watchedFight().pool, at: now + 60_000, encounter: 'badger' };
            game.breakdown = watchedFight({ fightSeenAt: now + 60_000, pool });
            fire(buildTab([{ name: 'Trial Badger', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(2);

            vi.setSystemTime(now + 65_000);
            game.breakdown = watchedFight({ fightSeenAt: now + 60_000, pool: { ...pool, at: now + 65_000 } });
            fire(buildTab([{ name: 'Trial Badger', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(2);
        });

        test('a board closed by hand stays closed after a reload mid-trial', async () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            game.scoreboardOpen = false;
            await vi.advanceTimersByTimeAsync(10);

            // A reload: the feature starts over with nothing in memory, the fight still on screen
            await trialsFeature.cleanup();
            resetTrialsSingleton();
            vi.setSystemTime(now + 30_000);
            game.breakdown = watchedFight({
                fightSeenAt: now + 30_000,
                pool: { ...watchedFight().pool, at: now + 30_000 },
            });
            buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]);

            await trialsFeature.initialize();
            fire();
            expect(game.scoreboardOpens).toBe(1);
            expect(game.scoreboardOpen).toBe(false);
        });

        test('on the test server the same cycle is one key whether or not the skilling hour was seen', async () => {
            game.testServer = true;
            try {
                // The combat hour, as `guild_updated` states it: begun ten minutes ago
                const combatHour = () => ({
                    ...parseCurrentTrialsData(
                        JSON.stringify({
                            skilling: { status: '', parties: null },
                            combat: {
                                status: 'in_progress',
                                parties: {
                                    '/guild_combat/chameleon': {
                                        highestTier: 1,
                                        budgetRemainingMs: 50 * 60_000,
                                        tierStartedAtMs: now,
                                        highestTierReachedAtMs: now,
                                        done: false,
                                    },
                                },
                            },
                        })
                    ),
                    at: now,
                    source: 'socket',
                });
                guildTrials.currentTrials = combatHour();
                guildTrials.serverClockOffsetMs = 0;
                // This session watched the skilling hour start an hour before
                guildTrials.cycleStartMs = now - 70 * 60_000;
                game.breakdown = watchedFight();
                fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
                expect(game.scoreboardOpens).toBe(1);
                game.scoreboardOpen = false;
                await vi.advanceTimersByTimeAsync(10);

                // A reload mid combat hour: no skilling start seen this time
                await trialsFeature.cleanup();
                resetTrialsSingleton();
                guildTrials.cycleStartMs = null;
                vi.setSystemTime(now + 30_000);
                await trialsFeature.initialize();
                guildTrials.currentTrials = combatHour();
                guildTrials.serverClockOffsetMs = 0;
                game.breakdown = watchedFight({ pool: { ...watchedFight().pool, at: now + 30_000 } });
                fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
                expect(game.scoreboardOpens).toBe(1);

                // …and a reload where the clock offset is known only on one side keys the same cycle too
                await trialsFeature.cleanup();
                resetTrialsSingleton();
                guildTrials.cycleStartMs = now - 70 * 60_000;
                vi.setSystemTime(now + 60_000);
                await trialsFeature.initialize();
                guildTrials.currentTrials = combatHour();
                guildTrials.serverClockOffsetMs = null;
                game.breakdown = watchedFight({ pool: { ...watchedFight().pool, at: now + 60_000 } });
                fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
                expect(game.scoreboardOpens).toBe(1);
            } finally {
                game.testServer = false;
                guildTrials.cycleStartMs = null;
            }
        });

        test('on the test server nothing auto-opens until the guild payload states the combat hour', () => {
            game.testServer = true;
            try {
                guildTrials.currentTrials = null;
                guildTrials.cycleStartMs = now - 70 * 60_000;
                game.breakdown = watchedFight();
                fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
                expect(game.scoreboardOpens).toBe(0);
            } finally {
                game.testServer = false;
                guildTrials.cycleStartMs = null;
            }
        });

        test('nothing opens before the saved trial has been read', () => {
            guildTrials._autoOpenLoaded = false;
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(0);
        });

        test('a fight first watched mid-tier does not reopen when its next tier states the start', () => {
            // Ticks alone: no tier opening yet, so no `fightStartMs`
            game.breakdown = watchedFight({ fightStartMs: null });
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            game.scoreboardOpen = false;

            vi.setSystemTime(now + 90_000);
            game.breakdown = watchedFight({
                fightStartMs: now + 85_000,
                pool: { ...watchedFight().pool, at: now + 90_000, tier: 3 },
            });
            fire(buildTab([{ name: 'Trial Chameleon', level: 120, points: 800, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            expect(game.scoreboardOpen).toBe(false);
        });

        test('never opens it when the setting was never saved: off is the default', () => {
            delete game.settings.guildTrialAutoOpenScoreboard;
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(0);
        });

        test('never opens it when the setting is off', () => {
            game.settings.guildTrialAutoOpenScoreboard = false;
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(0);
        });

        test('a character switch landing on a finished trial does not pop it open', () => {
            game.breakdown = watchedFight({ endedAt: now - 1000 });
            fire(buildTab([{ name: 'Trial Chameleon', level: 140, points: 1200, completed: true, bar: '' }]));
            expect(game.scoreboardOpens).toBe(0);
        });

        test('a character switch hands the arriving character their own memory of the trial', async () => {
            game.breakdown = watchedFight();
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            await vi.advanceTimersByTimeAsync(10);

            // Character 999 closed this same trial's board on an earlier visit
            game.store['toolasha_local_guildTrialBoardAutoOpened_999'] = guildTrials._autoOpenedTrialKey;
            game.characterId = 999;
            guildTrials._forgetCharacter(999);
            // Not until their own key has been read
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);
            await vi.advanceTimersByTimeAsync(10);
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(1);

            // A character who never saw it gets it once
            game.characterId = 998;
            guildTrials._forgetCharacter(998);
            await vi.advanceTimersByTimeAsync(10);
            fire(buildTab([{ name: 'Trial Chameleon', level: 110, points: 400, bar: '' }]));
            expect(game.scoreboardOpens).toBe(2);
            expect(game.store['toolasha_local_guildTrialBoardAutoOpened_998']).toBe(guildTrials._autoOpenedTrialKey);
        });
    });

    describe('the tab-bar toggle button', () => {
        /**
         * One MUI tab strip as the game's shared Tabs component renders it: a
         * `TabsComponent_tabsContainer` wrapper around the MUI scroller, whose
         * flex container is the `role="tablist"` holding the tab buttons.
         * @param {string[]} names - Tab labels
         * @param {number} [selected] - Which tab is selected
         * @returns {string} Markup
         */
        const stripHTML = (names, selected = 0) =>
            '<div class="TabsComponent_tabsContainer__t"><div class="MuiTabs-root"><div class="MuiTabs-scroller">' +
            '<div class="MuiTabs-flexContainer" role="tablist">' +
            names
                .map(
                    (name, index) =>
                        `<button class="MuiButtonBase-root MuiTab-root${index === selected ? ' Mui-selected' : ''}" ` +
                        `role="tab" aria-selected="${index === selected}" tabindex="${index === selected ? 0 : -1}">` +
                        `<span class="MuiBadge-root TabsComponent_badge__b">${name}</span></button>`
                )
                .join('') +
            '</div><span class="MuiTabs-indicator"></span></div></div></div>';

        const GUILD_TABS = ['Overview', 'Members', 'Trials', 'Buildings', 'Shop', 'Icons'];

        /**
         * The guild panel: its own strip, then the panels container, whose Trials
         * content carries a strip of its own.
         * @returns {Element} The panel
         */
        function buildGuildPanel() {
            document.body.innerHTML =
                '<div class="GuildPanel_guildPanel__z"><div class="TabsComponent_tabsComponent__c">' +
                stripHTML(GUILD_TABS) +
                '<div class="TabsComponent_tabPanelsContainer__p"><div class="TabPanel_tabPanel__q">' +
                stripHTML(['Trials', 'In Progress']) +
                '</div></div></div></div>';
            return document.querySelector('.GuildPanel_guildPanel__z');
        }

        /** @returns {Element} The guild panel's own tablist */
        const guildList = () => document.querySelector('[role="tablist"]');
        /** @returns {string[]} The labels of a tablist's children, in order */
        const labels = (list) => [...list.children].map((el) => el.textContent.trim());
        /** @returns {Element[]} Every injected toggle */
        const injected = () => [...document.querySelectorAll('[data-mwi-scoreboard-tab]')];

        test('sits after the game’s own tabs, and never copies or relabels one of them', () => {
            buildGuildPanel();
            guildTrials._ensureScoreboardTabButton();

            // One strip of guild tabs with the toggle at its end — not a second
            // row whose first tab reads "⚔ Damage", which is what cloning the
            // strip's wrapper put on screen
            expect(labels(guildList())).toEqual([...GUILD_TABS, '⚔ Damage']);
            expect(document.querySelectorAll('[role="tablist"]')).toHaveLength(2);
            expect(document.querySelectorAll('.TabsComponent_tabsContainer__t')).toHaveLength(2);
            expect([...document.querySelectorAll('button')].filter((b) => b.textContent === 'Overview')).toHaveLength(
                1
            );

            // The game's selected tab keeps its selection; the toggle claims none
            const [overview] = guildList().children;
            expect(overview.classList.contains('Mui-selected')).toBe(true);
            expect(overview.getAttribute('aria-selected')).toBe('true');
            const [button] = injected();
            expect(button.classList.contains('Mui-selected')).toBe(false);
            expect(button.hasAttribute('aria-selected')).toBe(false);
            expect(button.getAttribute('role')).toBe('button');

            // The Trials tab's own Trials / In Progress strip is left alone
            const nested = document.querySelectorAll('[role="tablist"]')[1];
            expect(labels(nested)).toEqual(['Trials', 'In Progress']);
        });

        test('toggles the board on click, and dims to say it is shut', () => {
            buildGuildPanel();
            guildTrials._ensureScoreboardTabButton();
            const [button] = injected();

            game.scoreboardOpen = false;
            button.click();
            expect(game.scoreboardToggles).toBe(1);
            expect(button.style.opacity).toBe('1');

            button.click();
            expect(game.scoreboardToggles).toBe(2);
            expect(button.style.opacity).toBe('0.6');
        });

        test('every guild-panel mutation calls it, and it never stacks a second copy', () => {
            buildGuildPanel();
            for (let pass = 0; pass < 5; pass += 1) guildTrials._ensureScoreboardTabButton();
            expect(injected()).toHaveLength(1);
            expect(labels(guildList())).toEqual([...GUILD_TABS, '⚔ Damage']);
        });

        test('follows a strip React rebuilt, leaving no copy behind in the old one', () => {
            const panel = buildGuildPanel();
            guildTrials._ensureScoreboardTabButton();
            const old = injected()[0];

            // React stands a fresh strip up in place of the old one…
            const wrapper = panel.querySelector('.TabsComponent_tabsContainer__t');
            const fresh = document.createElement('div');
            fresh.innerHTML = stripHTML(GUILD_TABS, 2);
            wrapper.replaceWith(fresh.firstElementChild);
            // …while a stale reference to the detached copy is still held
            guildTrials._ensureScoreboardTabButton();

            expect(injected()).toHaveLength(1);
            expect(injected()[0]).not.toBe(old);
            expect(labels(guildList())).toEqual([...GUILD_TABS, '⚔ Damage']);
            expect(guildList().children[2].classList.contains('Mui-selected')).toBe(true);
        });

        test('a copy left anywhere else — such as a whole cloned strip — is cleared away', () => {
            const panel = buildGuildPanel();
            const leftover = document.createElement('div');
            leftover.setAttribute('data-mwi-scoreboard-tab', '');
            panel.appendChild(leftover);

            guildTrials._ensureScoreboardTabButton();

            expect(panel.contains(leftover)).toBe(false);
            expect(injected()).toHaveLength(1);
        });

        test('ignores a tab strip inside a floating dialog, such as the trial stats modal', () => {
            document.body.innerHTML =
                '<div class="GuildPanel_guildPanel__z"><div class="Modal_modalContainer__x">' +
                stripHTML(['Member 1', 'Member 2']) +
                '</div></div>';

            guildTrials._ensureScoreboardTabButton();

            expect(injected()).toHaveLength(0);
            expect(labels(document.querySelector('[role="tablist"]'))).toEqual(['Member 1', 'Member 2']);
        });

        test('teardown takes it away', () => {
            buildGuildPanel();
            guildTrials._ensureScoreboardTabButton();
            expect(injected()).toHaveLength(1);

            trialsFeature.cleanup();

            expect(injected()).toHaveLength(0);
            expect(labels(guildList())).toEqual(GUILD_TABS);
        });
    });
});

/**
 * The two tabs as the live client actually draws them.
 *
 * Transcribed from screenshots of a running trial, which is the only reason this
 * file knows any of it. The shapes matter more than the exact strings: the
 * Trials tab has cards with no progress bar and the In Progress tab has a bar
 * with no level, so anything that requires both on one card records nothing on
 * either tab — which is what shipped, twice.
 */
describe('the two trial tabs, as the game draws them', () => {
    /**
     * The Trials tab: the setup cards, their sign-ups, and a countdown.
     * @returns {Element} The guild panel
     */
    function buildTrialsTab() {
        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.className = 'GuildPanel_guildPanel__root';
        panel.innerHTML = `
            <div class="GuildPanel_header__h">Skilling Trial - In Progress Thu 09:00 AM</div>
            <div class="GuildPanel_setTime__s">Set Time</div>
            <div class="GuildPanel_tile__a">
                <div class="GuildPanel_tileName__n">Milking</div>
                <div class="GuildPanel_tileSummary__s">Lv.130<span class="mwi-trial-tier">T4</span></div>
                <div class="GuildPanel_points__p">600 pts</div>
                <div class="GuildPanel_signups__u">1/28 signed up</div>
                <div class="GuildPanel_clock__c">20m 53s</div>
            </div>
            <div class="GuildPanel_tile__b">
                <div class="GuildPanel_tileName__n">Foraging</div>
                <div class="GuildPanel_points__p">0 pts</div>
                <div class="GuildPanel_signups__u">0/28 signed up</div>
            </div>
            <div class="GuildPanel_tile__c">
                <div class="GuildPanel_tileName__n">Alchemy</div>
                <div class="GuildPanel_tileSummary__s">Lv.150<span class="mwi-trial-tier">T6</span></div>
                <div class="GuildPanel_points__p">840 pts</div>
                <div class="GuildPanel_signups__u">2/28 signed up</div>
                <div class="GuildPanel_clock__c">20m 53s</div>
            </div>
            <div class="GuildPanel_tile__d">
                <div class="GuildPanel_tileName__n">Trial Chameleon</div>
                <div class="GuildPanel_points__p">0 pts</div>
                <div class="GuildPanel_signups__u">Signed Up 3/56</div>
            </div>`;
        document.body.appendChild(panel);
        return panel;
    }

    /**
     * The In Progress tab: one card with the pool reading, and the footer.
     * @param {string} [reading] - What the bar says
     * @returns {Element} The guild panel
     */
    function buildInProgressTab(reading = '18,850 / 65,280') {
        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.className = 'GuildPanel_guildPanel__root';
        panel.innerHTML = `
            <div class="GuildPanel_card__a">
                <div class="GuildPanel_cardName__n">Alchemy</div>
                <div class="ProgressBar_text__t">${reading}</div>
            </div>
            <div class="GuildPanel_member__m"><div>MillenniumTest</div><div>Working</div></div>
            <div class="GuildPanel_footer__f">
                <div>Work Power 229</div>
                <div>Work Time 3.14s</div>
                <div>Success Rate 60.8%</div>
                <div>Time: 20m 37s</div>
            </div>`;
        document.body.appendChild(panel);
        return panel;
    }

    const fire = () => game.observers['GuildPanel_']();

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        game.settings = { guildTrialsInfo: true };
        game.settingListeners = {};
        game.settingValues = {};
        game.clientData = {};
        game.prices = {};
        game.buildingLevels = {};
        game.store = {};
        game.holds = {};
        game.unavailable = false;
        game.members = [];
        game.characterId = null;
        game.characterData = null;
        game.dmHandlers = {};
        game.trialNames = [];
        game.alerts = { status: [], payouts: [], reset: 0 };
        game.recorder = {
            recording: false,
            activity: [],
            lifecycle: [],
            downloads: [],
            startedBy: null,
            endedBy: null,
        };
        game.scoreboardToggles = 0;
        game.scoreboardOpens = 0;
        game.scoreboardOpen = false;
        resetTrialsSingleton();
        await trialsFeature.initialize();
    });

    afterEach(() => {
        trialsFeature.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('the Trials tab gives the tier, the points and the sign-ups, and no samples', () => {
        buildTrialsTab();
        fire();

        const milking = guildTrials.record.tiles['skilling::milking'];
        expect(milking).toMatchObject({ level: 130, tier: 4, points: 600 });
        expect(milking.signups).toEqual({ signed: 1, total: 28 });
        // Nothing on this tab moves, so nothing here is a reading
        expect(milking.samples).toHaveLength(0);
    });

    test('the tier survives this script having written a badge into the level line', () => {
        // `guild-credit-value.js` appends `T4` inside the very element holding
        // "Lv.130", and a leaf-element text walk drops any element that has
        // acquired a child — so the level vanished from every card the moment
        // this script annotated it
        buildTrialsTab();
        fire();

        expect(guildTrials.record.tiles['skilling::alchemy'].tier).toBe(6);
    });

    test('a sign-up ratio is never sampled as a progress bar', () => {
        // "1/28 signed up" and "Signed Up 3/56" have exactly the shape of a
        // reading, and a pool that fills and empties as members join would be
        // measured as a rate
        buildTrialsTab();
        fire();

        for (const tile of Object.values(guildTrials.record.tiles)) {
            expect(tile.samples).toHaveLength(0);
        }
    });

    test('a combat card written "Signed Up 3/56" is read the other way round too', () => {
        buildTrialsTab();
        fire();

        expect(guildTrials.record.tiles['combat::trial chameleon'].signups).toEqual({ signed: 3, total: 56 });
    });

    test('the In Progress tab gives the reading, from a card with no level on it', () => {
        buildInProgressTab();
        fire();

        const alchemy = guildTrials.record.tiles['skilling::alchemy'];
        expect(alchemy.samples).toHaveLength(1);
        expect(alchemy.samples[0].readings).toEqual([{ current: 18_850, max: 65_280 }]);
    });

    test('neither the members nor the footer is mistaken for a trial', () => {
        buildInProgressTab();
        fire();

        expect(Object.keys(guildTrials.record.tiles)).toEqual(['skilling::alchemy']);
    });

    test('the two tabs join into one trial: tier from Trials, rate from In Progress', () => {
        // The whole point. Neither tab is sufficient and the name is the join.
        buildTrialsTab();
        fire();

        buildInProgressTab('18,850 / 65,280');
        fire();

        vi.setSystemTime(now + 60_000);
        buildInProgressTab('28,850 / 65,280');
        fire();

        const alchemy = guildTrials.record.tiles['skilling::alchemy'];
        expect(alchemy.tier).toBe(6);
        expect(alchemy.samples).toHaveLength(2);

        const analysis = analyseTrial(alchemy, { timeLeftMs: 20 * 60_000 });
        expect(analysis.rate).toBeCloseTo(10_000 / 60_000, 9);
        // The badge counts what is banked, so a T6 card has six behind it
        expect(analysis.tiersClearedSoFar).toBe(6);
        expect(analysis.tier).toBe(7);
    });

    test('the countdown is read off either tab, and the footer stats are not clocks', () => {
        // "Work Time 3.14s" is a decimal, "Success Rate 60.8%" is a percentage,
        // and "Thu 09:00 AM" is a time of day that reads as nine minutes
        buildInProgressTab();
        fire();
        expect(guildTrials._timeLeftMs(document.querySelector('[class*="GuildPanel"]'))).toBe(20 * 60_000 + 37_000);

        buildTrialsTab();
        expect(guildTrials._timeLeftMs(document.querySelector('[class*="GuildPanel"]'))).toBe(20 * 60_000 + 53_000);
    });

    test('the pace block appears once a rate and a clock are both in hand', () => {
        buildTrialsTab();
        fire();
        buildInProgressTab('18,850 / 65,280');
        fire();
        vi.setSystemTime(now + 60_000);
        buildInProgressTab('28,850 / 65,280');
        fire();

        expect(document.body.textContent).toContain('On pace for');
        expect(document.body.textContent).not.toContain('no clock visible');
    });

    test('a tier observation needs both tabs, and is recorded from both', () => {
        // The total comes off the In Progress bar and the tier off the Trials
        // card. Requiring one card to carry both means the ladder is never
        // anchored and "Next tier work" never appears. The badge counts tiers
        // *finished* — Alchemy's T6 has 840 pts banked behind it — so the pool
        // on the In Progress tab is T7's, and that is the tier it files under:
        // 65,280 is exactly 40,800 × 1.6, the seventh rung of a 40,800 ladder.
        buildTrialsTab();
        fire();
        buildInProgressTab();
        fire();

        expect(guildTrials.record.tiles['skilling::alchemy'].tiers).toContainEqual({ tier: 7, total: 65_280 });
    });

    test('the sign-up count off the card is what the panel counts as participants', () => {
        buildTrialsTab();
        fire();
        buildInProgressTab();
        fire();

        // Two members signed up for Alchemy on the Trials tab, and no socket
        // sign-up traffic has been seen at all — the old count would be zero
        expect(participantCounts()).toEqual({});
        expect(guildTrials.record.tiles['skilling::alchemy'].signups.signed).toBe(2);
        expect(document.body.textContent).toContain('Banked');
    });

    test('the skill’s base work is learned the moment tier, target and party line up', async () => {
        // Trials tab: Alchemy T6 banked (840 pts), 2 signed up. In Progress:
        // the T7 pool at 65,280 — which is 40,000 × 1.6 × 1.02, so the base
        // falls out exactly, and is written down for every later trial
        buildTrialsTab();
        fire();
        buildInProgressTab();
        fire();

        expect(guildTrials.workBases.alchemy?.baseWork).toBeCloseTo(40_000, 6);
        // The write re-reads storage first, so it lands a few microtasks later
        await vi.advanceTimersByTimeAsync(0);
        expect(game.store.guildTrialsWorkBases?.alchemy?.baseWork).toBeCloseTo(40_000, 6);
    });

    test('a learned base lets the In Progress tab alone state the tier', async () => {
        // The user's explicit goal: the live view must know the tier RIGHT
        // AWAY, without a Trials tab visit. The bar's target is on screen the
        // whole time, and with the base learned it identifies the tier alone.
        trialsFeature.cleanup();
        game.store = {
            guildTrialsWorkBases: {
                alchemy: { baseWork: 40_000, tier: 7, target: 65_280, participants: 2, learnedAt: now },
            },
        };
        // The participant count comes from the sign-up sheet when no card has
        // stated one — the In Progress tab carries none
        game.members = [
            {
                characterID: '1',
                signupWeekStartAt: game.currentWeek,
                signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            },
            {
                characterID: '2',
                signupWeekStartAt: game.currentWeek,
                signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            },
        ];
        await trialsFeature.initialize();

        buildInProgressTab();
        fire();

        // The reading files under the tier the target identifies, and the
        // panel states the tier instead of "tier not seen yet"
        expect(guildTrials.record.tiles['skilling::alchemy'].tiers).toContainEqual({ tier: 7, total: 65_280 });
        expect(document.body.textContent).not.toContain('Banked—');
        expect(document.body.textContent).toMatch(/Banked6(\D|$)/);
    });

    test('a seeded base serves a completely cold store — the second character’s first look', async () => {
        // A second account in a second browser profile shares no IndexedDB
        // with the first, so nothing learned ever reaches it. The seeded
        // crafting base plus the joint (tier, participants) solve make the In
        // Progress tab knowable with an empty store, no sign-up sheet and no
        // Trials-tab visit — the exact live state that read "tier not known
        // yet" over a bar only T3-with-7 produces.
        trialsFeature.cleanup();
        game.store = {};
        game.members = [];
        await trialsFeature.initialize();

        document.body.innerHTML = '';
        const panel = document.createElement('div');
        panel.className = 'GuildPanel_guildPanel__root';
        panel.innerHTML =
            '<div class="GuildPanel_card__a"><div class="GuildPanel_cardName__n">Crafting</div>' +
            '<div class="ProgressBar_text__t">8,276 / 51,360</div></div>' +
            '<div class="GuildPanel_footer__f"><div>Time: 20m 37s</div></div>';
        document.body.appendChild(panel);
        fire();

        expect(guildTrials.record.tiles['skilling::crafting'].tiers).toContainEqual({ tier: 3, total: 51_360 });
        expect(document.body.textContent).not.toContain('Banked—');
        expect(document.body.textContent).toMatch(/Banked2(\D|$)/);
    });

    test('the In Progress tab stays correct on its own as tiers clear under it', async () => {
        // The user's requirement, verbatim: correct continuously, with no
        // Trials-tab visit — including after a tier clears while the tab sits
        // open. The bar's target moving from T14's to T15's is the whole
        // signal, and it is enough.
        trialsFeature.cleanup();
        game.store = {
            guildTrialsWorkBases: {
                alchemy: { baseWork: 40_000, tier: 7, target: 65_280, participants: 2, learnedAt: now },
            },
        };
        game.members = [
            {
                characterID: '1',
                signupWeekStartAt: game.currentWeek,
                signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            },
            {
                characterID: '2',
                signupWeekStartAt: game.currentWeek,
                signedUpSkillingTrialHrid: '/guild_trials/alchemy',
            },
        ];
        await trialsFeature.initialize();

        // T14's pool with 2 signed up: 40,000 × 2.3 × 1.02
        buildInProgressTab('90,000 / 93,840');
        fire();
        expect(document.body.textContent).toMatch(/Banked13(\D|$)/);

        // The tier clears while the tab sits open: the bar resets onto T15's
        // target, 40,000 × 2.4 × 1.02
        vi.setSystemTime(now + 5_000);
        buildInProgressTab('1,200 / 97,920');
        fire();

        expect(document.body.textContent).toMatch(/Banked14(\D|$)/);
        expect(document.body.textContent).not.toMatch(/Banked13(\D|$)/);
        // And both pools were filed under the tier their own target names
        expect(guildTrials.record.tiles['skilling::alchemy'].tiers).toContainEqual({ tier: 14, total: 93_840 });
        expect(guildTrials.record.tiles['skilling::alchemy'].tiers).toContainEqual({ tier: 15, total: 97_920 });
    });

    test('a status row carrying a time of day is not a nine-minute countdown', () => {
        // "Skilling Trial - In Progress Thu 09:00 AM" — 09:00 read as a clock
        // gave the Trials tab a nine-minute deadline against a tile clock of
        // 5m53s, and the pace walked one tier further than the hour allowed:
        // "15 tiers → T15" there against a correct "14 tiers → T14" on the
        // refreshed In Progress view, at the same moment.
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        root.innerHTML =
            '<div class="GuildPanel_eventStatusRow__b">Skilling Trial - In Progress Thu 09:00 AM</div>' +
            '<div class="GuildPanel_tile__c"><div class="GuildPanel_tileName__d">Crafting</div>' +
            '<div class="GuildPanel_tileSummary__e">Lv.230</div><div class="GuildPanel_clock__f">5m 53s</div></div>';
        document.body.appendChild(root);

        expect(guildTrials._timeLeftMs(root)).toBe(5 * 60_000 + 53_000);
    });
});

describe('zero is a claim, and usually the wrong one', () => {
    /**
     * A record from the In Progress tab alone: a reading, and no tier anywhere.
     * @returns {Object} A tile record
     */
    const inProgressOnly = () => ({
        name: 'Alchemy',
        kind: 'skilling',
        level: null,
        tier: null,
        samples: [
            { t: now, readings: [{ current: 18_850, max: 65_280 }] },
            { t: now + 10_000, readings: [{ current: 28_850, max: 65_280 }] },
        ],
        tiers: [],
    });

    test('a tier that was never on screen is unknown, not nought banked', () => {
        const analysis = analyseTrial(inProgressOnly(), { timeLeftMs: 20 * 60_000 });

        expect(analysis.tierKnown).toBe(false);
        expect(analysis.tiersClearedSoFar).toBe(0);

        const html = renderTrialBlock(analysis, 0, { measured: false, reason: 'nothing' });
        expect(html).toMatch(/>Banked<\/span><span[^>]*>—<\/span>/);
        expect(html).not.toContain('0 · ');
    });

    test('a live spectator tier floors the count past a stale badge (In Progress after refresh)', () => {
        // The reported case: mid-trial refresh with the fight view open. The
        // persisted badge is a scrape behind (T1, 0 pts → earned false), the
        // encounter is unseeded so the work ladder is blind, and the card read
        // "tier 1, banked nothing" until a Trials-tab visit. The stream is stating
        // tier 2 this instant — that floors both the tier and the banked count.
        const record = {
            name: 'Trial Hedgehog',
            kind: 'combat',
            tier: 1,
            points: 0,
            samples: [
                {
                    t: now,
                    readings: [
                        { current: 300_000, max: 494_400 },
                        { current: 400_000, max: 480_000 },
                    ],
                },
            ],
            tiers: [],
        };

        const stale = analyseTrial(record, { timeLeftMs: 20 * 60_000 });
        expect(stale.tier).toBe(1);
        expect(stale.tiersClearedSoFar).toBe(0);

        const live = analyseTrial(record, { timeLeftMs: 20 * 60_000, liveTierFloor: 2 });
        expect(live.tier).toBe(2);
        expect(live.tierSource).toBe('socket');
        expect(live.tiersClearedSoFar).toBe(1);
    });

    test('the live tier floor only raises, never lowers, the tier', () => {
        // A card already reading T5 is not dragged down by a lagging stream tier.
        const record = {
            name: 'Trial Hedgehog',
            kind: 'combat',
            tier: 5,
            points: 4_000,
            samples: [{ t: now, readings: [{ current: 300_000, max: 900_000 }] }],
            tiers: [],
        };
        const analysis = analyseTrial(record, { timeLeftMs: 20 * 60_000, liveTierFloor: 2 });
        expect(analysis.tier).toBeGreaterThanOrEqual(5);
    });

    test('the first tier in progress says so rather than reading as a failure', () => {
        // Pre-badge: a trial on its first tier has banked nothing, and the badge
        // that would say otherwise has not appeared yet
        const analysis = analyseTrial(
            {
                name: 'Alchemy',
                kind: 'skilling',
                tier: null,
                samples: [{ t: now, readings: [{ current: 10, max: 100 }] }],
                tiers: [],
            },
            { timeLeftMs: 60_000, phase: 'live' }
        );

        expect(analysis.tier).toBe(1);
        expect(renderTrialBlock(analysis, 0)).toContain('0 · on T1');
    });

    test('a pace that cannot be projected says which of the four things is missing', () => {
        // No clock
        expect(renderTrialBlock(analyseTrial(inProgressOnly(), {}), 0)).toContain('no clock visible');

        // A clock, but no tier to walk the ladder from
        expect(renderTrialBlock(analyseTrial(inProgressOnly(), { timeLeftMs: 60_000 }), 0)).toContain(
            'tier not known yet'
        );

        // A clock and a tier, and one reading
        const oneSample = analyseTrial(
            { name: 'Alchemy', kind: 'skilling', tier: 3, samples: [{ t: now, readings: [{ current: 1, max: 10 }] }] },
            { timeLeftMs: 60_000 }
        );
        expect(renderTrialBlock(oneSample, 0)).toContain('measuring');
    });
});

/** A readout row: label and value on the one two-column grid */
const GRID_ROW = /display:grid; grid-template-columns:minmax\(0,45%\) minmax\(0,1fr\)/;

describe('the side block’s shape', () => {
    // Reported from a screenshot: the two-column rows wrapped badly on a narrow
    // card — "Rate | no data — only trials you join can be measured" became a
    // tall ragged column, and "Next tier | needs a second tier to fit the curve"
    // broke mid-phrase. A caption is a sentence, not a value.
    test('a sentence gets the full width, under its label', () => {
        const analysis = analyseTrial(record({ tier: 6, samples: [] }), {});
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { participating: false });

        // Not squeezed into a right-hand column
        expect(html).not.toMatch(
            /justify-content:space-between[^>]*>\s*<span[^>]*>Rate<\/span>\s*<span[^>]*>only trials/
        );
        expect(html).toContain('only trials you join');
    });

    test('a real figure stays a two-column row', () => {
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                samples: [
                    { t: now, readings: [{ current: 1000, max: 65_280 }] },
                    { t: now + 10_000, readings: [{ current: 2060, max: 65_280 }] },
                ],
            }),
            {}
        );
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' });

        expect(html).toMatch(GRID_ROW);
        expect(html).toContain('Fill rate');
        expect(html).toContain('\u00a0work/s');
    });
});

describe('the first tier of a running trial', () => {
    // Live evidence: a trial visibly on its first tier (0 pts everywhere, first
    // pool 876/40,800) reported "tier not known yet", "On pace for: tier not
    // known yet" and "Expected: not projectable" for the whole hour. Every
    // trial starts at tier 1; the In Progress tab simply never says so.
    const running = (extra = {}) => ({
        name: 'Foraging',
        kind: 'skilling',
        samples: [
            { t: now, readings: [{ current: 876, max: 40_800 }] },
            { t: now + 10_000, readings: [{ current: 1756, max: 40_800 }] },
        ],
        tiers: [],
        ...extra,
    });

    test('a live trial with nothing banked is on tier one', () => {
        const analysis = analyseTrial(running(), { phase: 'live', timeLeftMs: 40 * 60_000 });

        expect(analysis.tier).toBe(1);
        expect(analysis.tierKnown).toBe(true);
        expect(analysis.tierSource).toBe('first-tier-rule');
        expect(analysis.tiersClearedSoFar).toBe(0);
    });

    test('and a pace can be walked from the start of it', () => {
        const analysis = analyseTrial(running({ tiers: [{ tier: 1, total: 40_800 }] }), {
            phase: 'live',
            timeLeftMs: 40 * 60_000,
        });

        expect(analysis.pace).not.toBeNull();
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).not.toContain('tier not known yet');
        expect(html).not.toMatch(/>Banked<\/span><span[^>]*>—<\/span>/);
    });

    test('a card that already states points is not assumed to be on tier one', () => {
        // Joining midway: the trial has banked something and the tier badge is
        // the only thing that can say which one
        const analysis = analyseTrial(running({ pointsByTier: { 5: 840 } }), {
            phase: 'live',
            timeLeftMs: 40 * 60_000,
        });

        expect(analysis.tier).toBeNull();
        expect(analysis.tierKnown).toBe(false);
    });

    test('a scheduled or unknown phase assumes nothing', () => {
        expect(analyseTrial(running(), { phase: 'scheduled' }).tier).toBeNull();
        expect(analyseTrial(running(), {}).tier).toBeNull();
    });

    test('the card’s own tier always wins over the rule', () => {
        // A badge with points behind it counts banked tiers, so the one being
        // fought is the next
        const banked = analyseTrial(running({ tier: 6, pointsByTier: { 6: 700 } }), { phase: 'live' });
        expect(banked.tier).toBe(7);
        expect(banked.tiersClearedSoFar).toBe(6);

        // A badge with no points behind it is the tier in progress, banking nothing
        const started = analyseTrial(running({ tier: 6 }), { phase: 'live' });
        expect(started.tier).toBe(6);
        expect(started.tiersClearedSoFar).toBe(0);
        expect(banked.tierSource).toBe('card');
    });
});

describe('the tier from the bar alone', () => {
    // The live trial this was built from: a mid-trial join with the In
    // Progress view open the whole time — target 49,920 on screen throughout —
    // and the panel said "tier not known yet" for four minutes, until the
    // Trials tab was visited. The target identifies the tier by itself once
    // the skill's base work is known.
    const midJoin = (max, readings = null) => ({
        name: 'Crafting',
        kind: 'skilling',
        tier: null,
        samples: readings || [
            { t: now, readings: [{ current: 1_000, max }] },
            { t: now + 10_000, readings: [{ current: 5_050, max }] },
        ],
        tiers: [],
    });

    test('a learned base and the bar’s target state the tier, and the tiers banked below it', () => {
        const analysis = analyseTrial(midJoin(49_920), { participants: 4, phase: 'live', workBase: 40_000 });

        expect(analysis.tier).toBe(3);
        expect(analysis.tierKnown).toBe(true);
        expect(analysis.tierSource).toBe('work-ladder');
        // A trial climbs one tier at a time, so T3 in progress banks two
        expect(analysis.tiersClearedSoFar).toBe(2);
    });

    test('the second confirmed guild: 17 participants at T10, same base', () => {
        const analysis = analyseTrial(midJoin(88_920), { participants: 17, phase: 'live', workBase: 40_000 });

        expect(analysis.tier).toBe(10);
        expect(analysis.tiersClearedSoFar).toBe(9);
    });

    test('a target the ladder cannot place stays unknown — and mutes the first-tier rule', () => {
        // The rule would claim T1, but a known base and a target that fits no
        // tier is evidence against it, not an absence of evidence
        const analysis = analyseTrial(midJoin(51_000), { participants: 4, phase: 'live', workBase: 40_000 });

        expect(analysis.tier).toBeNull();
        expect(analysis.tierKnown).toBe(false);
    });

    test('without a learned base the first-tier rule stands as before', () => {
        const analysis = analyseTrial(midJoin(49_920), { participants: 4, phase: 'live' });

        expect(analysis.tier).toBe(1);
        expect(analysis.tierSource).toBe('first-tier-rule');
    });

    test('an unknown party size is solved jointly — the second character’s mid-join', () => {
        // MillenniumTestIC, a different guild, In Progress only: the tab
        // states no sign-up count, and the bar read 8,276/51,360 — which is
        // 40,000 × 1.2 × 1.07, tier 3 with 7 signed up, and no other (t, p)
        // produces it. "tier not known yet" was the panel's answer.
        const analysis = analyseTrial(
            midJoin(51_360, [
                { t: now, readings: [{ current: 4_066, max: 51_360 }] },
                { t: now + 10_000, readings: [{ current: 8_276, max: 51_360 }] },
            ]),
            { participants: 0, phase: 'live', workBase: 40_000 }
        );

        expect(analysis.tier).toBe(3);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(2);
    });

    test('ten signed up at T1 is not read as T2 when the sign-up sheet has not been seen', () => {
        // 44,000 = 40,000 × 1.1: T1 with ten people, and what T2 would need with none
        const analysis = analyseTrial({ ...midJoin(44_000), tier: 1 }, { phase: 'live', workBase: 40_000 });
        expect(analysis.tier).toBe(1);
        expect(analysis.tiersClearedSoFar).toBe(0);
        // …nor filed as T2 in the card's record
        const tile = { name: 'Crafting', kind: 'skilling', readings: [{ current: 1_000, max: 44_000 }] };
        expect(guildTrials._workLadderTier(tile, null, {})).toBe(1);
    });

    test('a target that factors two ways stays unknown even with the base in hand', () => {
        // 65,280 with no count is T7 with 2 signed *and* T3 with 36 — the
        // joint search refuses to pick, and the panel stays honest
        const analysis = analyseTrial(midJoin(65_280), { participants: 0, phase: 'live', workBase: 40_000 });

        expect(analysis.tier).toBeNull();
        expect(analysis.tierKnown).toBe(false);
    });

    test('a socket-stated tier reaches the analysis, and outranks the derived rung', () => {
        // `guild_skilling_updated.tier` states the tier in progress outright;
        // the store keeps it as `liveTier`. It used to feed only the
        // observation filing, never the analysis — the "tier not known yet"
        // panel over a stream stating the tier every second.
        const analysis = analyseTrial(
            { ...midJoin(49_920), liveTier: 3 },
            { participants: 4, phase: 'live', timeLeftMs: 30 * 60_000 }
        );

        expect(analysis.tier).toBe(3);
        expect(analysis.tierSource).toBe('socket');
        expect(analysis.tiersClearedSoFar).toBe(2);
    });

    test('the banked caption says the tier was derived from the work total', () => {
        const analysis = analyseTrial(midJoin(49_920), { participants: 4, phase: 'live', workBase: 40_000 });
        const html = renderTrialBlock(analysis, 4, { measured: false, reason: 'none' }, { phase: 'live' });

        expect(html).toContain('derived from the tier’s work total');
        expect(html).not.toMatch(/>Banked<\/span><span[^>]*>—<\/span>/);
    });

    test('the observed trial end to end: known at once, and paced far past T3', () => {
        // The fixture as the screen showed it 90 seconds before the tier
        // cleared: 41,385 / 49,920, filling at 405 work/s, 54m45s left
        const analysis = analyseTrial(
            midJoin(49_920, [
                { t: now, readings: [{ current: 37_335, max: 49_920 }] },
                { t: now + 10_000, readings: [{ current: 41_385, max: 49_920 }] },
            ]),
            { participants: 4, phase: 'live', timeLeftMs: 54.75 * 60_000, workBase: 40_000 }
        );

        expect(analysis.tier).toBe(3);
        expect(analysis.tiersClearedSoFar).toBe(2);
        expect(analysis.rate * 1000).toBeCloseTo(405, 9);
        // The exact ladder from the bar in hand: T4 is 49,920 × 1.3 / 1.2 —
        // not the 59.0K a misfiled observation once produced
        expect(analysis.next.total).toBeCloseTo(54_080, 6);
        // The walk clears most of the ladder instead of stopping at T3
        expect(analysis.pace.limitedBy).toBe('time');
        expect(analysis.pace.tiersCleared).toBe(18);
        expect(analysis.pace.finalTier).toBe(18);

        const html = renderTrialBlock(analysis, 4, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).toContain('18 tiers → T18 (Lv.270)');
        expect(html).toContain('Next T4 work');
        expect(html).toContain('54.1K');
        expect(html).toMatch(/>Banked<\/span><span[^>]*>2<\/span>/);
    });

    test('a walk still cut short by an unknown ladder reads “at least”, never a verdict', () => {
        const analysis = analyseTrial(
            midJoin(49_920, [
                { t: now, readings: [{ current: 37_335, max: 49_920 }] },
                { t: now + 10_000, readings: [{ current: 41_385, max: 49_920 }] },
            ]),
            { participants: 4, phase: 'live', timeLeftMs: 54.75 * 60_000, workBase: 40_000 }
        );
        analysis.pace.limitedBy = 'unknown-next-tier';
        analysis.pace.tiersCleared = 3;
        const html = renderTrialBlock(analysis, 4, { measured: false, reason: 'none' }, { phase: 'live' });

        expect(html).toContain('at least 3 tiers → T3');
        expect(html).toContain('ladder past that tier is not known');
    });
});

describe('the rungs go stale at different speeds', () => {
    // Live evidence, one moment, two tabs: the In Progress bar read
    // 17,353/99,840 — a target only T15 produces — while the panel said
    // "Banked 8 tiers", "Next tier work (T10)" and a payout of 1,080 against a
    // Trials tab stating T14, 1,800 pts and "Banked 14 tiers". A liveTier of 9
    // and a badge of 8, both true earlier in the hour, outranked the bar in
    // front of the player until a Trials-tab visit rewrote the badge.
    const staleRecord = (extra = {}) => ({
        name: 'Crafting',
        kind: 'skilling',
        tier: null,
        samples: [
            { t: now, readings: [{ current: 15_613, max: 99_840 }] },
            { t: now + 10_000, readings: [{ current: 17_353, max: 99_840 }] },
        ],
        tiers: [],
        ...extra,
    });

    test('a socket tier is only believed for the pool it was stated with', () => {
        // liveTier 9 arrived with T9's 74,880; the bar has since moved on
        const analysis = analyseTrial(
            staleRecord({ liveTier: 9, liveTierTarget: 74_880, tiers: [{ tier: 9, total: 74_880 }] }),
            { participants: 4, phase: 'live', workBase: 40_000 }
        );

        expect(analysis.tier).toBe(15);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(14);
    });

    test('and still believed while the target matches', () => {
        const analysis = analyseTrial(
            {
                ...staleRecord({ liveTier: 9, liveTierTarget: 74_880 }),
                samples: [{ t: now, readings: [{ current: 10_000, max: 74_880 }] }],
            },
            { participants: 4, phase: 'live' }
        );

        expect(analysis.tier).toBe(9);
        expect(analysis.tierSource).toBe('socket');
    });

    test('the live regression, end to end: badge, socket and payout all heal off the bar', () => {
        const analysis = analyseTrial(
            staleRecord({
                tier: 8,
                points: 1080,
                pointsByTier: { 8: 1080 },
                liveTier: 9,
                liveTierTarget: 74_880,
                tiers: [{ tier: 9, total: 74_880 }],
            }),
            {
                participants: 4,
                phase: 'live',
                timeLeftMs: 4 * 60_000 + 12_000,
                buildersHallBonus: 0.2,
                workBase: 40_000,
            }
        );

        // The bar wins: 99,840 = 40,000 × 2.4 × 1.04 is T15 and nothing else
        expect(analysis.tier).toBe(15);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(14);
        // The payout heals with it: the T8 card topped up six ladder steps
        expect(analysis.points.basePoints).toBeCloseTo(1_500, 9);
        expect(analysis.points.guildPoints).toBeCloseTo(1_800, 9);
        // And the next tier states T16 off the live anchor: 99,840 × 2.5/2.4
        expect(analysis.next.tier).toBe(16);
        expect(analysis.next.total).toBeCloseTo(104_000, 6);
        // 82,487 left at 174 work/s is 7.9 minutes against 4m12s: no clear
        // fits, so the pace is the fourteen banked — as the corrected view read
        expect(analysis.rate * 1000).toBeCloseTo(174, 9);
        expect(analysis.pace.tiersCleared).toBe(14);

        const html = renderTrialBlock(analysis, 4, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).toContain('14 tiers');
        expect(html).not.toContain('8 tiers');
    });

    test('the record’s own observations recover the base when the store has none', () => {
        const analysis = analyseTrial(staleRecord({ tiers: [{ tier: 9, total: 74_880 }] }), {
            participants: 4,
            phase: 'live',
        });

        expect(analysis.tier).toBe(15);
        expect(analysis.tierSource).toBe('work-ladder');
    });

    test('a tier-1 observation cannot smuggle the first-tier rule in as arithmetic', () => {
        // The first-tier rule files (1, target); a base derived from that very
        // observation would "confirm" tier 1 by construction
        const analysis = analyseTrial(
            {
                ...staleRecord({ tiers: [{ tier: 1, total: 49_920 }] }),
                samples: [{ t: now, readings: [{ current: 1_000, max: 49_920 }] }],
            },
            { participants: 4, phase: 'live' }
        );

        expect(analysis.tierSource).toBe('first-tier-rule');
        expect(analysis.tier).toBe(1);
    });

    test('a fresh badge agreeing with the ladder keeps its label', () => {
        const analysis = analyseTrial(staleRecord({ tier: 14, points: 1800, pointsByTier: { 14: 1800 } }), {
            participants: 4,
            phase: 'live',
            buildersHallBonus: 0.2,
            workBase: 40_000,
        });

        expect(analysis.tier).toBe(15);
        expect(analysis.tierSource).toBe('card');
    });
});

describe('the ladder only climbs — the IC screen, in full', () => {
    // One live screenshot, three provable inconsistencies: bar 68,419/85,600
    // filling at 409 work/s, badge banked-9 from a stale Trials visit, 35m29s
    // on the clock — and the panel said "Next tier work (T11) 77.3K" (below
    // the bar's own target), "On pace for 10 tiers → T10" (the walk never left
    // the current tier), "Banked 9 tiers". The bar factors uniquely: 85,600 =
    // 40,000 × 2.0 × 1.07 is T11 with 7 signed up and nothing else.
    const screen = () => ({
        name: 'Crafting',
        kind: 'skilling',
        tier: 9,
        points: 1_500,
        pointsByTier: { 9: 1_500 },
        samples: [
            { t: now, readings: [{ current: 64_329, max: 85_600 }] },
            { t: now + 10_000, readings: [{ current: 68_419, max: 85_600 }] },
        ],
        // The observations as a stale badge files them: real targets pinned a
        // tier or two low, including one landing exactly on a tier the
        // projection will ask about — a T9 target (77,040) filed at T11
        tiers: [
            { tier: 9, total: 81_320 },
            { tier: 10, total: 85_600 },
            { tier: 11, total: 77_040 },
        ],
    });
    const options = { participants: 7, phase: 'live', timeLeftMs: 35 * 60_000 + 29_000, workBase: 40_000 };

    test('the work ladder outvotes the stale badge — T11, not T10', () => {
        const analysis = analyseTrial(screen(), options);

        expect(analysis.rate * 1000).toBeCloseTo(409, 9);
        expect(analysis.tier).toBe(11);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(10);
    });

    test('…and with no participant count at all, the joint solve reads the same bar', () => {
        const analysis = analyseTrial(screen(), { ...options, participants: 0 });
        expect(analysis.tier).toBe(11);
    });

    test('the next tier is never priced below the bar in hand', () => {
        // 77.3K under an 85,600 bar was a misfiled observation outvoting the
        // live anchor through the nearest-anchor rule; the live bar now
        // anchors alone, and T12 is 85,600 × 2.1/2.0
        const analysis = analyseTrial(screen(), options);

        expect(analysis.next.tier).toBe(12);
        expect(analysis.next.total).toBeCloseTo(89_880, 6);
        expect(analysis.next.total).toBeGreaterThan(analysis.total);
    });

    test('the pace walks the half hour, not one tier', () => {
        // 17,181 left of T11 at 409 work/s, then 89,880 / 94,160 / … per the
        // exact ladder: the 870,761 work the clock buys clears T11 through T19
        const analysis = analyseTrial(screen(), options);

        expect(analysis.pace.limitedBy).toBe('time');
        expect(analysis.pace.finalTier).toBe(19);
        expect(analysis.pace.tiersCleared).toBe(19);

        const html = renderTrialBlock(analysis, 7, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).toContain('19 tiers → T19');
        expect(html).not.toContain('→ T10');
        expect(html).toMatch(/>Banked<\/span><span[^>]*>10<\/span>/);
    });
});

describe('the forecast walks the same ladder as the pace', () => {
    // The second IC screen, both tabs at once: banked 12 (the Lv.210 card,
    // whose 1,664 pts is the twelve-tier base at +28% exactly), bar
    // 67,158/94,160 filling at 316 work/s, 26m44s left — and both tabs read
    // "On pace for 13 tiers → T13". The forecast row *replaces* the pace row
    // whenever a forecast exists, and the forecast had starved: it read
    // `analysis.tiers`, a field the analysis never carried, found no ladder
    // past the current tier, and its one-tier walk rendered as the hour's
    // verdict with no "at least" — that caption belongs to the pace row it
    // was suppressing.
    const screen = (extra = {}) => ({
        ...extra,
        name: 'Crafting',
        kind: 'skilling',
        tier: 12,
        points: 1_664,
        pointsByTier: { 12: 1_664 },
        samples: [
            { t: now, readings: [{ current: 63_998, max: 94_160 }] },
            { t: now + 10_000, readings: [{ current: 67_158, max: 94_160 }] },
        ],
        tiers: [],
    });
    const options = { participants: 7, phase: 'live', timeLeftMs: 26 * 60_000 + 44_000, workBase: 40_000 };

    test('the rendered block projects T17 — and both tabs share this exact path', () => {
        const analysis = analyseTrial(screen(), options);
        expect(analysis.tier).toBe(13);
        expect(analysis.rate * 1000).toBeCloseTo(316, 9);
        expect(analysis.next.total).toBeCloseTo(98_440, 6);

        // The analysis now carries what the forecast reads off it
        expect(analysis.tiers).toEqual([]);
        expect(analysis.personalByTier).toEqual({});

        // 85s finishes T13; 98,440 / 102,720 / 107,000 / 111,280 fit in the
        // remaining ~25 minutes and T18's 115,560 does not — seventeen tiers
        const forecast = forecastTrial({ analysis, participants: 7 });
        expect(forecast.tiersCleared).toBe(17);
        expect(forecast.limitedBy).toBe('time');
        // …and the two walks, now on one anchor, agree to the tier
        expect(analysis.pace.tiersCleared).toBe(17);

        const html = renderTrialBlock(analysis, 7, { measured: false, reason: 'none' }, { phase: 'live', forecast });
        expect(html).toContain('17 tiers → T17');
        expect(html).not.toContain('13 tiers');
    });

    test('the personal figures the analysis carries are the reading character’s', () => {
        // The record is the guild's and both alts write to it; the footer's
        // figures are the reader's own, and a decline fitted across two
        // characters' readings is a curve through two different players
        const shared = screen({
            personalByCharacter: {
                111: { personal: {}, personalByTier: { 13: { 'Success Rate': '49.6%' } } },
                222: { personal: {}, personalByTier: { 13: { 'Success Rate': '8.0%' } } },
            },
        });

        expect(analyseTrial(shared, { ...options, characterId: 111 }).personalByTier).toEqual({
            13: { 'Success Rate': '49.6%' },
        });
        expect(analyseTrial(shared, { ...options, characterId: 222 }).personalByTier).toEqual({
            13: { 'Success Rate': '8.0%' },
        });
        expect(analyseTrial(shared, { ...options, characterId: 333 }).personalByTier).toEqual({});
    });
});

describe('the combat tier from the card alone', () => {
    // The spectated Trial Chameleon that never learned its tier: the fight
    // view's bars read 476,238/572,000 (boss health, participant-scaled) and
    // 547,970/550,000 (the tier's own pool, level-scaled only) while the card
    // said "tier not seen yet" throughout.
    const fight = (extra = {}) => ({
        name: 'Trial Chameleon',
        kind: 'combat',
        tier: null,
        samples: [
            {
                t: now,
                readings: [
                    { current: 500_000, max: 572_000 },
                    { current: 547_000, max: 550_000 },
                ],
            },
            {
                t: now + 10_000,
                readings: [
                    { current: 476_238, max: 572_000 },
                    { current: 547_970, max: 550_000 },
                ],
            },
        ],
        tiers: [],
        ...extra,
    });

    test('the pool bar identifies the tier with no participant count needed', () => {
        // A wrong participant count is handed in on purpose: the second bar
        // carries no participant factor, so it cannot be led astray by one
        const analysis = analyseTrial(fight(), { participants: 17, phase: 'live', workBase: 550_000 });

        expect(analysis.tier).toBe(1);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(0);
    });

    test('the boss health anchors it too, when the pool bar is absent', () => {
        const oneBar = {
            ...fight(),
            samples: [{ t: now, readings: [{ current: 476_238, max: 572_000 }] }],
        };
        const analysis = analyseTrial(oneBar, { participants: 4, phase: 'live', workBase: 550_000 });

        expect(analysis.tier).toBe(1);
        expect(analysis.tierSource).toBe('work-ladder');
    });

    test('the spectated stream’s stated tier persists like the skilling socket’s', () => {
        const analysis = analyseTrial(fight({ liveTier: 2, liveTierTarget: 572_000 }), {
            participants: 4,
            phase: 'live',
        });

        // 572,000 is still the bar in hand, so the statement holds
        expect(analysis.tier).toBe(2);
        expect(analysis.tierSource).toBe('socket');
        expect(analysis.tiersClearedSoFar).toBe(1);
    });

    test('a reading of one monster of a four-monster wave does not drop the stated tier', () => {
        // Swarm's four monsters: the statement was for the whole wave, the bar read one of them
        const partial = { current: 200_000, max: 250_000, source: 'pool', slots: 1, waveCount: 4 };
        const record = {
            ...fight({ liveTier: 2, liveTierTarget: 1_000_000 }),
            samples: [
                { t: Date.now() - 10_000, readings: [{ ...partial, current: 210_000 }] },
                { t: Date.now(), readings: [partial] },
            ],
        };
        const analysis = analyseTrial(record, { participants: 4, phase: 'live' });
        expect(analysis.tier).toBe(2);
        expect(analysis.tierSource).toBe('socket');

        // …but a part of a wave larger than the stated tier's is the tier having moved on, though one
        // monster of four sits far under the old whole-wave target, and nothing else contradicts it
        const later = { current: 300_000, max: 325_600, source: 'pool', slots: 1, waveCount: 4 };
        const stale = {
            ...record,
            samples: [
                { t: Date.now() - 10_000, readings: [{ ...later, current: 310_000 }] },
                { t: Date.now(), readings: [later] },
            ],
        };
        expect(analyseTrial(stale, { participants: 4, phase: 'live' }).tierSource).not.toBe('socket');

        // Two monsters of four, stated for the same wave, agree
        const two = { current: 450_000, max: 500_000, source: 'pool', slots: 2, waveCount: 4 };
        const half = {
            ...record,
            samples: [
                { t: Date.now() - 10_000, readings: [{ ...two, current: 460_000 }] },
                { t: Date.now(), readings: [two] },
            ],
        };
        expect(analyseTrial(half, { participants: 4, phase: 'live' }).tierSource).toBe('socket');

        // …and a whole-wave reading that disagrees still drops it: the tier has moved on
        const whole = { current: 1_900_000, max: 2_000_000, source: 'pool', slots: 4, waveCount: 4 };
        const moved = {
            ...record,
            samples: [
                { t: Date.now() - 10_000, readings: [{ ...whole, current: 1_950_000 }] },
                { t: Date.now(), readings: [whole] },
            ],
        };
        expect(analyseTrial(moved, { participants: 4, phase: 'live' }).tierSource).not.toBe('socket');
    });

    test('the combat caption names the boss’s health rather than a work total', () => {
        const analysis = analyseTrial(fight(), { participants: 4, phase: 'live', workBase: 550_000 });
        const html = renderTrialBlock(analysis, 4, { measured: false, reason: 'none' }, { phase: 'live' });

        expect(html).toContain('derived from the boss’s full health');
        expect(html).not.toMatch(/>Banked<\/span><span[^>]*>—<\/span>/);
    });
});

describe('a two-Badger wave on one Badger’s base', () => {
    // The reported fight: Trial Badger, two Badgers at 485,760 each with 47 in
    // the trial, the party barely through its first tier. The panel read "On
    // pace for 12 tiers → T12", "Banked 11 tiers" and "Next tier HP (T13)
    // 1.0M": the 971,520 wave read against a one-Badger base is a ratio of two,
    // and the combat inverse puts that at T12 — which then outranked the
    // stream's fresh "tier 1" because the largest rung won.
    const badgerFight = (
        readings = [
            { current: 520_000, max: 971_520 },
            { current: 500_000, max: 971_520 },
        ]
    ) => ({
        name: 'Trial Badger',
        kind: 'combat',
        tier: null,
        liveTier: 1,
        liveTierTarget: 971_520,
        samples: [
            { t: now - 10_000, readings: [readings[0]] },
            { t: now, readings: [readings[1]] },
        ],
        tiers: [],
    });

    test.each([
        ['a base learned off one Badger', 485_760 / 1.47],
        ['the seeded one-Badger base', 330_000],
    ])('a fresh stated tier 1 is not outranked by the work ladder — %s', (_label, workBase) => {
        const analysis = analyseTrial(badgerFight(), {
            participants: 47,
            phase: 'live',
            workBase,
            liveTierFloor: 1,
            now,
            timeLeftMs: 6.8 * 60_000,
        });

        expect(analysis.tier).toBe(1);
        expect(analysis.tierSource).toBe('socket');
        expect(analysis.tiersClearedSoFar).toBe(0);
        // The next tier is priced off T1's wave, not a T12 that never was
        expect(analysis.next?.tier).toBe(2);
    });

    test('with nothing stating a tier, a whole-wave reading is read on the wave’s scale', () => {
        // T3 with 47 in: two Badgers × 330,000 × 130/110 × 1.47
        const t3 = Math.round(2 * 330_000 * (130 / 110) * 1.47);
        const wave = (current) => ({ current, max: t3, source: 'pool', slots: 2, waveCount: 2 });
        const record = { ...badgerFight([wave(t3 - 1_000), wave(t3 - 2_000)]), liveTier: null, liveTierTarget: null };
        const analysis = analyseTrial(record, { participants: 47, phase: 'live', workBase: 330_000, now });

        expect(analysis.tier).toBe(3);
        expect(analysis.tierSource).toBe('work-ladder');
        expect(analysis.tiersClearedSoFar).toBe(2);

        // Both Badger cards folded by `mergeWaveTiles` are the same wave
        const cards = {
            ...record,
            samples: record.samples.map((sample) => ({
                ...sample,
                readings: [{ ...sample.readings[0], source: 'cards' }],
            })),
        };
        expect(analyseTrial(cards, { participants: 47, phase: 'live', workBase: 330_000, now }).tier).toBe(3);
    });

    test('a folded wave’s summed second bar is no single-boss pool anchor', () => {
        // Both Badger cards folded: health 971,520 (T1 with 47 in) and the two
        // mana bars summed. Read against one Badger's base with no participant
        // factor, a summed second bar of 420,000 lands exactly on T4
        const folded = (current) => [
            { current, max: 971_520, source: 'cards', slots: 2, waveCount: 2 },
            { current: 1, max: 420_000 },
        ];
        const record = {
            ...badgerFight(),
            liveTier: null,
            liveTierTarget: null,
            samples: [
                { t: now - 10_000, readings: folded(900_000) },
                { t: now, readings: folded(899_000) },
            ],
        };
        const analysis = analyseTrial(record, { participants: 47, phase: 'live', workBase: 330_000, now });

        expect(analysis.tier).toBe(1);
        expect(analysis.tiersClearedSoFar).toBe(0);
    });

    test('a single boss keeps its rate history across the upgrade that tagged its readings', () => {
        // Readings filed before the tag carry none; the first one after it says
        // `cards:1`. On a one-monster encounter they are the same bar
        const old = (t, current) => ({ t, readings: [{ current, max: 572_000 }] });
        const record = {
            name: 'Trial Chameleon',
            kind: 'combat',
            tier: null,
            samples: [
                old(now - 20_000, 500_000),
                old(now - 10_000, 490_000),
                {
                    t: now,
                    readings: [{ current: 480_000, max: 572_000, source: 'cards', slots: 1, waveCount: 1 }],
                },
            ],
            tiers: [],
        };
        const analysis = analyseTrial(record, { participants: 4, phase: 'live', workBase: 550_000, now });

        expect(analysis.rate * 1000).toBeCloseTo(1_000, 6);
    });

    test('one Badger card of two anchors no ladder, even under a stated tier', () => {
        // The stream states T1 and the badge agrees, but the only card mounted
        // is one Badger's 485,760 — half the wave. Anchoring T1 to it priced
        // the next tier and the pace at half the wave
        const lone = (current) => ({ current, max: 485_760, source: 'cards', slots: 1, waveCount: 2 });
        const record = {
            ...badgerFight([lone(400_000), lone(399_000)]),
            liveTier: null,
            liveTierTarget: null,
        };
        const analysis = analyseTrial(record, {
            participants: 47,
            phase: 'live',
            workBase: 330_000,
            liveTierFloor: 1,
            timeLeftMs: 30 * 60_000,
            now,
        });

        expect(analysis.tier).toBe(1);
        expect(analysis.next).toBeNull();
        expect(analysis.pace).toBeNull();
        // Its own rate, on its own scale, still stands
        expect(analysis.rate * 1000).toBeCloseTo(100, 6);
    });

    test('one Badger card tagged before the game data arrived is still read as part of the wave', () => {
        // `cards`, one slot, no `waveCount` of its own: the caller's game-data
        // count says the wave is two, so it anchors and identifies nothing
        const early = (current) => ({ current, max: 485_760, source: 'cards', slots: 1 });
        const record = { ...badgerFight([early(400_000), early(399_000)]), liveTier: null, liveTierTarget: null };
        const options = { participants: 47, phase: 'live', workBase: 330_000, timeLeftMs: 30 * 60_000, now };

        const floored = analyseTrial(record, { ...options, liveTierFloor: 1, waveCount: 2 });
        expect(floored.tier).toBe(1);
        expect(floored.next).toBeNull();
        expect(floored.pace).toBeNull();

        // With nothing stating a tier, the half-wave identifies none either
        const bare = analyseTrial(record, { ...options, waveCount: 2 });
        expect(bare.tierSource).not.toBe('work-ladder');
    });

    test('a reading of part of the wave identifies no tier', () => {
        // One Badger card mounted, or one stream slot named after a refresh
        const lone = (current) => ({ current, max: 485_760, source: 'cards', slots: 1, waveCount: 2 });
        const record = { ...badgerFight([lone(400_000), lone(399_000)]), liveTier: null, liveTierTarget: null };
        const analysis = analyseTrial(record, { participants: 47, phase: 'live', workBase: 330_000, now });

        expect(analysis.tierSource).not.toBe('work-ladder');
        expect(analysis.tier).toBeNull();
    });

    test('the damage rate is measured on the newest reading’s scale only', () => {
        const record = {
            ...badgerFight(),
            samples: [
                { t: now - 15_000, readings: [{ current: 785_760, max: 971_520, source: 'pool', slots: 2 }] },
                { t: now - 10_000, readings: [{ current: 300_000, max: 485_760, source: 'cards', slots: 1 }] },
                { t: now - 5_000, readings: [{ current: 784_760, max: 971_520, source: 'pool', slots: 2 }] },
                { t: now, readings: [{ current: 299_000, max: 485_760, source: 'cards', slots: 1 }] },
            ],
        };
        const analysis = analyseTrial(record, { participants: 47, phase: 'live', liveTierFloor: 1, now });

        // One Badger's 1,000 over ten seconds; nothing paired across the switch
        expect(analysis.rate * 1000).toBeCloseTo(100, 6);
    });

    test('a one-monster trial’s card bar and stream graft stay one scale across a tab switch', () => {
        // Trial Chameleon is one boss: its In Progress bar and the stream's pool
        // grafted onto the Trials card are the same health, as they were paired
        // before readings were tagged. A tab switch must not reset the rate
        const max = 1_000_000;
        const card = (current) => ({ current, max, source: 'cards', slots: 1, waveCount: 1 });
        const graft = (current) => ({ current, max, source: 'pool', slots: 1, waveCount: 1, tier: 3 });
        const record = {
            name: 'Trial Chameleon',
            kind: 'combat',
            tier: null,
            liveTier: null,
            liveTierTarget: null,
            samples: [
                { t: now - 20_000, readings: [card(900_000)] },
                { t: now - 10_000, readings: [card(890_000)] },
                { t: now, readings: [graft(880_000)] },
            ],
            tiers: [],
        };
        const analysis = analyseTrial(record, { participants: 20, phase: 'live', liveTierFloor: 3, now, waveCount: 1 });

        // 20,000 over twenty seconds, the switch included
        expect(analysis.rate * 1000).toBeCloseTo(1_000, 6);
    });
});

describe('a trial that banked nothing', () => {
    test('a stated zero outranks the completed badge', () => {
        // The wipe case: "Lv.100, 0 pts, Completed" is a party that fell before
        // clearing tier one, not a party that finished the tier it was fighting
        const analysis = analyseTrial(
            record({ kind: 'combat', tier: 1, level: 100, points: 0, pointsByTier: { 1: 0 }, completed: true }),
            {}
        );

        expect(analysis.tiersClearedSoFar).toBe(0);
        expect(analysis.tier).toBe(1);
        expect(analysis.points.basePoints).toBe(0);
    });

    test('a completed card whose points were never seen is unchanged', () => {
        // Absent is not zero, and a card read only on the In Progress tab has
        // never stated its points at all
        const analysis = analyseTrial(record({ kind: 'combat', tier: 3, completed: true, points: undefined }), {});
        expect(analysis.tiersClearedSoFar).toBe(3);
    });

    test('and it contributes nothing to the payout rather than a tier’s worth', () => {
        const wiped = analyseTrial(
            record({ kind: 'combat', tier: 1, level: 100, points: 0, pointsByTier: { 1: 0 }, completed: true }),
            {}
        );
        expect(wiped.points.basePoints).toBe(0);

        const banked = analyseTrial(
            record({ kind: 'combat', tier: 1, level: 100, points: 400, pointsByTier: { 1: 400 }, completed: true }),
            {}
        );
        expect(banked.points.basePoints).toBeGreaterThan(0);
    });
});

describe('the badge counts what is banked', () => {
    // The live sequence that settled it: after the first clear the card read
    // "Lv.100, 236 pts, T1"; after the second, "Lv.110, 354 pts, T2" — while the
    // pool on the In Progress tab was visibly the third one. So the badge is
    // tiers finished and the tier being fought is one past it.
    test('a T2 badge means two banked and the third in progress', () => {
        const analysis = analyseTrial(record({ kind: 'skilling', tier: 2 }), { phase: 'live' });

        expect(analysis.tiersClearedSoFar).toBe(2);
        expect(analysis.tier).toBe(3);
    });

    test('a finished card is what it reached, with nothing in progress', () => {
        const analysis = analyseTrial(record({ kind: 'combat', tier: 3, completed: true }), { phase: 'completed' });

        expect(analysis.tiersClearedSoFar).toBe(3);
        expect(analysis.tier).toBe(3);
    });

    test('the block says two banked under a T2 badge, not one', () => {
        const analysis = analyseTrial(record({ kind: 'skilling', tier: 2 }), { phase: 'live' });
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { phase: 'live' });

        expect(html).toMatch(/>Banked<\/span><span[^>]*>2<\/span>/);
    });
});

describe('the narrow block beside a card', () => {
    // The reported screenshot, row for row: labels ellipsized to stubs — "C… |
    // 0 tiers → T1 (Lv.100)", "Expe… | not projectable", "Ban… | tier not seen
    // yet" — in the ~250px block that sits beside a 126px card. A label cut to
    // one letter is worse than a wrapped one.
    const rowsOf = (html) => html.split('</div>').filter((part) => part.includes('span'));

    test('no label is ever cut off', () => {
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                tier: null,
                samples: [
                    { t: now, readings: [{ current: 876, max: 40_800 }] },
                    { t: now + 10_000, readings: [{ current: 1756, max: 40_800 }] },
                ],
            }),
            { phase: 'live', timeLeftMs: 40 * 60_000 }
        );
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { phase: 'live' });

        // Nothing truncates, and nothing breaks inside a word: "Expecte / d"
        // with an orphan letter under it was the reported result of the last fix
        expect(html).not.toContain('text-overflow:ellipsis');
        expect(html).not.toContain('overflow-wrap:anywhere');
        expect(html).toMatch(GRID_ROW);
        for (const row of rowsOf(html)) expect(row).not.toMatch(/white-space:nowrap;">[^<]{1,4}…/);

        // And the labels are whole words
        expect(html).toContain('On pace for');
        expect(html).toContain('Banked');
    });

    test('a long value takes the full width with its label above it', () => {
        // "0 tiers → T1 (Lv.100)" has no business sharing a line with a label in
        // a block this narrow — it is the row the screenshot showed as "C… | 0
        // tiers → T1 (Lv.100)"
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                tier: 1,
                tiers: [
                    { tier: 1, total: 40_800 },
                    { tier: 2, total: 44_880 },
                ],
                samples: [
                    { t: now, readings: [{ current: 876, max: 40_800 }] },
                    { t: now + 10_000, readings: [{ current: 1756, max: 40_800 }] },
                ],
            }),
            { phase: 'live', timeLeftMs: 40 * 60_000 }
        );
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { phase: 'live' });

        const pace = html.split('</div>').find((part) => part.includes('→'));
        expect(pace).toBeTruthy();
        // Stacked: the value is its own full-width line, not a squeezed column
        // Same two-column row as a short figure: the value wraps inside its own
        // column and never takes another layout, so the rows line up on every card
        expect(pace).toMatch(GRID_ROW);
        expect(html).toMatch(/>On pace for<\/span><span[^>]*>5 tiers/);
    });

    test('a short figure still sits beside its label', () => {
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                samples: [
                    { t: now, readings: [{ current: 1000, max: 65_280 }] },
                    { t: now + 10_000, readings: [{ current: 1880, max: 65_280 }] },
                ],
            }),
            { phase: 'live' }
        );
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { phase: 'live' });

        const rate = html.split('</div>').find((part) => part.includes('Fill rate'));
        expect(rate).toMatch(GRID_ROW);
        expect(rate).toContain('\u00a0work/s');
    });
});

describe('one row set per phase', () => {
    /** Nothing attributed, which is the usual case for a trial nobody joined */
    const breakdown = { measured: false, reason: 'no trial fight seen yet', players: [] };

    // Reported from two screenshots. A scheduled card stacked three rows all
    // saying variations of "nothing yet"; a finished card offered to fit a
    // growth curve for a tier that will never be fought, and told a player who
    // was not in the trial that its rate was "not measured".
    const combat = (extra = {}) => analyseTrial(record({ kind: 'combat', tier: 4, completed: true, ...extra }), {});

    test('a scheduled card is one line, with the countdown', () => {
        const html = renderTrialBlock(analyseTrial(record({ tier: 6 }), {}), 3, breakdown, {
            phase: 'scheduled',
            startsInMs: 2 * 3600_000 + 24 * 60_000,
        });

        expect(html).toContain('scheduled');
        expect(html).toContain('2h');
        // And none of the three rows that used to sit under it
        expect(html).not.toContain('Banked');
        expect(html).not.toContain('Per player');
        expect(html).not.toContain('Next tier');
    });

    test('a scheduled card with no countdown still says only that', () => {
        const html = renderTrialBlock(analyseTrial(record({ tier: 6 }), {}), 3, breakdown, { phase: 'scheduled' });
        expect(html).toContain('scheduled');
        expect(html).not.toContain('Banked');
    });

    test('a completed card is results only', () => {
        const analysis = combat({
            samples: [
                { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
            ],
        });
        const html = renderTrialBlock(analysis, 3, breakdown, { phase: 'completed' });

        expect(html).toContain('Final party DPS');
        expect(html).toContain('Banked');
        // Nothing about a future that is not coming
        expect(html).not.toContain('Next tier');
        expect(html).not.toContain('On pace for');
        expect(html).not.toContain('Kill in');
        expect(html).not.toContain('Per player');
    });

    test('a completed trial nobody joined shows the facts and no absences', () => {
        // "Final fill rate | not measured" beside "no trial fight seen here" is
        // two ways of saying the same nothing
        const html = renderTrialBlock(
            analyseTrial(record({ kind: 'combat', tier: 4, completed: true }), {}),
            3,
            breakdown,
            {
                phase: 'completed',
                participating: false,
            }
        );

        expect(html).not.toContain('not measured');
        expect(html).not.toContain('Per player');
        expect(html).not.toContain('only trials you join');
        // What is known is still shown
        expect(html).toContain('Banked');
        expect(html).toMatch(/>Banked<\/span><span[^>]*>4 · finished<\/span>/);
    });

    test('a live card keeps the full set', () => {
        const analysis = analyseTrial(
            record({
                kind: 'skilling',
                samples: [
                    { t: now, readings: [{ current: 1000, max: 65_280 }] },
                    { t: now + 10_000, readings: [{ current: 2060, max: 65_280 }] },
                ],
            }),
            { timeLeftMs: 20 * 60_000 }
        );
        const html = renderTrialBlock(analysis, 3, breakdown, { phase: 'live' });

        expect(html).toContain('Fill rate');
        expect(html).toContain('Banked');
        expect(html).toContain('On pace for');
    });

    test('a value never gives up its unit', () => {
        const analysis = analyseTrial(
            record({
                kind: 'combat',
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
            }),
            {}
        );
        const html = renderTrialBlock(analysis, 3, breakdown, { phase: 'live' });

        // Non-breaking space between the number and its unit, and a value
        // column that does not wrap or shrink
        expect(html).toContain('\u00a0dmg/s');
        // Joined to its figure by a no-break space, so a wrap never strands it
        expect(html).not.toMatch(/dmg\/s[^<]*\s[^<]*<\/span>/);
    });
});

describe('the arrow points at the count', () => {
    /** Nothing attributed */
    const breakdown = { measured: false, reason: 'no trial fight seen yet', players: [] };

    /**
     * A skilling trial four tiers deep, part way into a fifth.
     * @param {number} timeLeftMs - What is left of the hour
     * @returns {Object} The analysis
     */
    const atBoundary = (timeLeftMs) =>
        analyseTrial(
            record({
                name: 'Trial Foraging',
                kind: 'skilling',
                level: 130,
                // The badge counts what is banked: four, with the fifth running
                tier: 4,
                pointsByTier: { 4: 590 },
                tiers: [
                    { tier: 4, total: 53_040 },
                    { tier: 5, total: 57_120 },
                ],
                samples: [
                    { t: now, readings: [{ current: 20_000, max: 57_120 }] },
                    // 500 work in ten seconds — 50 a second
                    { t: now + 10_000, readings: [{ current: 20_500, max: 57_120 }] },
                ],
            }),
            { participants: 2, timeLeftMs, phase: 'live' }
        );

    test('a tier entered and not finished does not move the target', () => {
        // 36,620 work left at 50/s is twelve minutes, and there are five. So
        // four tiers are banked and four is where this ends — the panel used to
        // draw "4 tiers → T5" here, pointing at the tier being worked on
        const analysis = atBoundary(5 * 60_000);
        expect(analysis.tier).toBe(5);
        expect(analysis.tiersClearedSoFar).toBe(4);
        expect(analysis.pace.tiersCleared).toBe(4);

        const html = renderTrialBlock(analysis, 2, breakdown, { phase: 'live' });
        expect(html).toContain('4 tiers → T4 (Lv.130)');
        expect(html).not.toContain('→ T5');
    });

    test('once the fifth fits, both numbers move together', () => {
        const analysis = atBoundary(20 * 60_000);
        expect(analysis.pace.tiersCleared).toBe(5);

        const html = renderTrialBlock(analysis, 2, breakdown, { phase: 'live' });
        expect(html).toContain('5 tiers → T5 (Lv.140)');
        expect(html).not.toContain('→ T4');
    });
});

describe('the expected-tier row', () => {
    /** Nothing attributed */
    const breakdown = { measured: false, reason: 'no trial fight seen yet', players: [] };

    test('with no measured slowdown there is one prediction, not two', () => {
        // "On pace for 4 tiers → T4" beside "Expected ~T3" is two bare numbers
        // disagreeing; a reader cannot tell which to believe
        const html = renderTrialBlock(analyseTrial(record({ tier: 2 }), {}), 3, breakdown, {
            phase: 'live',
            forecast: { tier: 4, tiersCleared: 4, source: 'measured', limitedBy: 'time', coverage: null },
        });

        expect(html).toContain('On pace for');
        expect(html).toContain('4 tiers → T4');
        expect(html).not.toContain('Expected');
        expect(html).toContain('derived from the game');
    });

    test('a measured slowdown shows only the Expected row, flat number in its tooltip', () => {
        const html = renderTrialBlock(
            analyseTrial(
                record({
                    kind: 'skilling',
                    tier: 2,
                    tiers: [
                        { tier: 2, total: 44_880 },
                        { tier: 3, total: 48_960 },
                    ],
                    samples: [
                        { t: now, readings: [{ current: 1000, max: 44_880 }] },
                        { t: now + 10_000, readings: [{ current: 2000, max: 44_880 }] },
                    ],
                }),
                { timeLeftMs: 40 * 60_000, phase: 'live' }
            ),
            3,
            breakdown,
            {
                phase: 'live',
                forecast: {
                    tier: 4,
                    tiersCleared: 4,
                    source: 'measured',
                    limitedBy: 'time',
                    decline: { perTier: -0.08, rate: 0.576, atTier: 3, observations: 3 },
                },
            }
        );

        // Only the realistic row is shown; the flat projection is not printed as a
        // second figure, but its number survives in the Expected row's tooltip
        expect(html).not.toContain('On pace (flat)');
        expect(html).not.toContain('Expected (slowing)');
        expect(html).toContain('Expected');
        expect(html).toContain('8.0 points a tier');
        expect(html).toContain('held flat, ignoring the slowdown');
    });

    test('a long fight is reported as enraged, not as impossible', () => {
        // Enrage is a stacking buff — one stack a minute to ten, +10% accuracy
        // and +10% damage each — so a fight past ten minutes is dangerous
        // rather than unwinnable. The projection keeps its tier and says what
        // it cannot model: the deaths.
        const html = renderTrialBlock(analyseTrial(record({ tier: 2 }), {}), 3, breakdown, {
            phase: 'live',
            forecast: {
                tier: 5,
                tiersCleared: 5,
                source: 'measured',
                limitedBy: 'time',
                enragedFrom: 4,
                coverage: null,
            },
        });

        expect(html).toContain('fully enraged');
        expect(html).toContain('→ T5');
        expect(html).toContain('+100% damage and +100% accuracy');
        expect(html).toContain('expect deaths to slow this');
        expect(html).not.toContain('wall');
    });

    test('a fight inside ten minutes says nothing about enrage', () => {
        const html = renderTrialBlock(analyseTrial(record({ tier: 2 }), {}), 3, breakdown, {
            phase: 'live',
            forecast: { tier: 4, tiersCleared: 4, source: 'measured', limitedBy: 'time', enragedFrom: null },
        });

        expect(html).not.toContain('enrage');
    });

    test('nothing to project says which kind of nothing', () => {
        const html = renderTrialBlock(analyseTrial(record({ tier: 2 }), {}), 3, breakdown, {
            phase: 'live',
            forecast: { tier: null, source: 'none', reason: 'no clock on the tab' },
        });

        expect(html).toContain('not projectable');
        expect(html).toContain('no clock on the tab');
    });

    test('a finished or scheduled card does not carry one at all', () => {
        const forecast = { tier: 6, source: 'measured', limitedBy: 'time' };
        expect(
            renderTrialBlock(analyseTrial(record({ tier: 2 }), {}), 3, breakdown, {
                phase: 'scheduled',
                forecast,
            })
        ).not.toContain('Expected');
        expect(
            renderTrialBlock(analyseTrial(record({ tier: 2, completed: true }), {}), 3, breakdown, {
                phase: 'completed',
                forecast,
            })
        ).not.toContain('Expected');
    });
});

describe('renderTrialPlayers', () => {
    const breakdown = {
        measured: true,
        fights: 3,
        players: [
            {
                name: 'Tib',
                damage: 750_000,
                dps: 5000,
                share: 75,
                hits: 120,
                crits: 12,
                misses: 5,
                accuracy: 0.96,
                critRate: 0.1,
                deaths: 0,
            },
            {
                name: 'Moo',
                damage: 250_000,
                dps: 1600,
                share: 25,
                hits: 60,
                crits: 0,
                misses: 40,
                accuracy: 0.6,
                critRate: 0,
                deaths: 2,
            },
        ],
    };

    test('a line per player, with the share and the deaths', () => {
        const html = renderTrialPlayers(breakdown).join('');

        expect(html).toContain('Tib');
        expect(html).toContain('75%');
        expect(html).toContain('Moo');
        expect(html).toContain('2✝');
        expect(html).toContain('3 fights');
    });

    test('a partial split says how much of the party it covers', () => {
        // The spectated Chameleon export: seven on the roster, two with a damage
        // row because the stream carried no other player's counters. The header
        // must say "2 of 7" and the caption must scope the shares, or the two
        // names summing to 100% read as a claim the party is two people
        const partial = {
            ...breakdown,
            source: 'spectated',
            participants: 7,
            roster: { 0: {}, 1: {}, 2: {}, 3: {}, 4: {}, 5: {}, 6: {} },
        };
        const html = renderTrialPlayers(partial).join('');

        expect(html).toContain('2 of 7');
        expect(html).toContain('shares of the 2 attributed');
        expect(html).toContain('5 not yet split out');
    });

    test('a fully covered party gets no coverage annotation', () => {
        const full = { ...breakdown, source: 'spectated', participants: 2 };
        const html = renderTrialPlayers(full).join('');

        expect(html).toContain('3 fights');
        expect(html).not.toContain('of 2');
        expect(html).not.toContain('not yet split out');
    });

    test('the row spends its pixels on the name, not on a unit', () => {
        // In a 108px fight-view cell "B… 1.5K dmg/s · 36%" was the reported
        // result of spending them on a unit the header already implies. The
        // name is guaranteed a readable minimum; the tooltip has it all.
        const html = renderTrialPlayers(breakdown).join('');

        expect(html).toContain('5.0K/s');
        expect(html).not.toContain('dmg/s');
        expect(html).toContain('min-width:5ch');
    });

    test('a long name shares its row with its figures instead of pushing them off it', () => {
        // Reported from a fight-view screenshot: "Orven 273 dmg/s · 38%" held
        // one line while "MillenniumTest" dropped its figures onto a second —
        // the row builder stacked any name longer than a label. The injected
        // panel can be as narrow as a 108px combat-unit cell, so the name
        // ellipsizes on its own row rather than stacking, and the full name
        // moves into the tooltip where a cut one can be read back.
        const longName = {
            ...breakdown,
            players: [{ ...breakdown.players[0], name: 'MillenniumTest' }],
        };
        const html = renderTrialPlayers(longName).join('');
        const row = html.split('</div>').find((part) => part.includes('MillenniumTest'));

        // A flex pair, never the stacked caption form
        expect(row).toContain('justify-content:space-between');
        expect(row).toContain('text-overflow:ellipsis');
        // The full name survives in the tooltip even when the row cuts it
        expect(html).toMatch(/title="MillenniumTest — /);
    });

    test('nothing measured is an instruction, not an apology', () => {
        // "no trial fight seen here" reads as a fight that could have been seen
        // and was not, and was reported as a bug twice on that basis. The fight
        // is real and streams to whoever opens the In Progress fight view
        const html = renderTrialPlayers({ measured: false, reason: 'the monsters are not this week’s trial' }).join('');

        expect(html).toContain('Per player');
        expect(html).toContain('open the fight view');
        expect(html).toContain('fills from the trial');
        expect(html).not.toContain('no trial fight seen here');
    });

    test('a watched fight with nothing attributed yet says exactly that', () => {
        const html = renderTrialPlayers({
            measured: false,
            source: 'spectated',
            reason: 'watched',
            pool: { encounter: 'chameleon' },
        }).join('');

        expect(html).toContain('watched, nothing attributed yet');
        expect(html).toContain('fills in as hits land');
        // The support figures did arrive, and the line must not imply otherwise
        expect(html).toContain('Damage taken, healing and mana come through');
    });

    test('a watched fight nothing has identified asks for one click', () => {
        // No card may claim it until it is named — better "no data" on both
        // combat cards than the right number on the wrong trial
        const html = renderTrialPlayers({
            measured: false,
            source: 'spectated',
            reason: 'watched',
            pool: { encounter: null },
        }).join('');

        expect(html).toContain('click the boss to identify');
        expect(html).toContain('attach to none');
    });

    test('a measured split says it was watched', () => {
        const html = renderTrialPlayers({
            measured: true,
            source: 'spectated',
            fights: 2,
            players: [
                {
                    name: 'ICMeow',
                    damage: 1000,
                    dps: 100,
                    share: 100,
                    hits: 4,
                    crits: 1,
                    accuracy: 1,
                    critRate: 0.25,
                    deaths: 0,
                },
            ],
        }).join('');

        expect(html).toContain('2 fights · watched');
        expect(html).toContain('ICMeow');
    });

    test('a stale trial says it is the last one', () => {
        const html = renderTrialPlayers({ measured: false, stale: true, reason: 'old' }).join('');
        expect(html).toContain('last trial, not this one');
    });

    test('no breakdown at all draws nothing rather than throwing', () => {
        expect(renderTrialPlayers(null)).toEqual([]);
    });

    test('the two ways of measuring party DPS are checked against each other', () => {
        // The bar says one thing and the battle feed says another. They measure
        // the same quantity by different routes, so a large gap means one of
        // them is watching the wrong fight — worth a line rather than two
        // numbers on screen that quietly differ.
        const combat = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
            }),
            {}
        );
        expect(combat.rate * 1000).toBeCloseTo(10_000, 6);

        const disagreeing = renderTrialBlock(combat, 0, { ...breakdown, partyDps: 1000 });
        expect(disagreeing).toContain('Split disagrees');

        const agreeing = renderTrialBlock(combat, 0, { ...breakdown, partyDps: 9500 });
        expect(agreeing).not.toContain('Split disagrees');

        // Nothing attributed is nothing to check against
        expect(renderTrialBlock(combat, 0, { measured: false, reason: 'none' })).not.toContain('Split disagrees');
    });

    test('a trial this character is not in says so, instead of measuring forever', () => {
        // Reported: cards for other people's trials sat on "measuring…" and
        // "tier not known yet" all week. No reading can ever arrive for them —
        // the In Progress tab shows only this character's own trials.
        const analysis = analyseTrial(record({ tier: 6, samples: [] }), {});
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { participating: false });

        expect(html).toContain('only trials you join');
        expect(html).not.toContain('measuring…');
        expect(html).not.toContain('On pace for');
        // What the Trials tab does say about it is still shown
        expect(html).toContain('Banked');
    });

    test('not knowing whether they are in it keeps the older wording', () => {
        const analysis = analyseTrial(record({ tier: 6, samples: [] }), {});
        const unknown = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { participating: null });

        expect(unknown).toContain('measuring…');
        expect(unknown).not.toContain('only trials you join');
    });

    test('a trial they are in that has a reading is measured as ever', () => {
        const analysis = analyseTrial(
            record({
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
            }),
            {}
        );
        const html = renderTrialBlock(analysis, 3, { measured: false, reason: 'none' }, { participating: true });

        expect(html).toContain('Party DPS');
        expect(html).not.toContain('only trials you join');
    });

    test('the completed card makes the banked count exact', () => {
        // The settled question. Trial Chameleon finished reading "Lv.120, 960
        // pts, T3", and 960 is the ladder's three-tier total at +20% — so on a
        // finished card the badge is the tiers earned, and "Banked 2 tiers"
        // beside it was one short.
        const finished = analyseTrial(
            record({ kind: 'combat', level: 120, tier: 3, completed: true, pointsByTier: { 3: 960 } }),
            { buildersHallBonus: 0.2 }
        );

        expect(finished.tiersClearedSoFar).toBe(3);
        expect(finished.points.guildPoints).toBe(960);
        expect(finished.points.basePoints).toBeCloseTo(800, 6);
        expect(renderTrialBlock(finished, 3, { measured: false, reason: 'none' })).toMatch(
            />Banked<\/span><span[^>]*>3 · finished<\/span>/
        );

        // Still an inference while the trial runs, and it does not claim the
        // tier the party is currently fighting
        const running = analyseTrial(record({ kind: 'combat', level: 120, tier: 3, completed: false }), {});
        expect(running.tiersClearedSoFar).toBe(3);
        expect(renderTrialBlock(running, 3, { measured: false, reason: 'none' })).not.toContain('· finished');
    });

    test('neither a combat block nor a skilling one carries the per-player split', () => {
        // The boss-side block is a summary — Party DPS / Kill in / On pace /
        // Banked — and stays that way even with a measured breakdown in hand;
        // the per-player detail lives only in the dedicated Per-player popup
        // (`guild-trial-scoreboard.js`), reached through its own button.
        const combat = analyseTrial(record({ samples: [{ t: now, readings: [{ current: 1, max: 2 }] }] }), {});
        expect(renderTrialBlock(combat, 0, breakdown)).not.toContain('Per player');

        const skilling = analyseTrial(
            record({ kind: 'skilling', samples: [{ t: now, readings: [{ current: 1, max: 2 }] }] }),
            {}
        );
        expect(renderTrialBlock(skilling, 0, breakdown)).not.toContain('Per player');
    });
});

describe('lastTrialPlayerRows', () => {
    test('rows come off the snapshot, damage-sorted, shares of its own total', () => {
        const rows = lastTrialPlayerRows({
            t: now,
            seconds: 200,
            totalDamage: 100_000,
            players: [
                { name: 'Mill', damage: 25_000, deaths: 2 },
                { name: 'Orven', damage: 75_000, deaths: 0 },
            ],
        });

        const html = rows.join('');
        expect(html).toContain('Per player · final');
        // Sorted by damage, not input order
        expect(html.indexOf('Orven')).toBeLessThan(html.indexOf('Mill'));
        // Shares of the snapshot's own attributed total
        expect(html).toContain('75%');
        expect(html).toContain('25%');
        // Damage over the snapshot's seconds, and deaths marked
        expect(html).toContain('375/s');
        expect(html).toContain('2✝');
    });

    test('nothing persisted is no rows, never a header over nothing', () => {
        expect(lastTrialPlayerRows(null)).toEqual([]);
        expect(lastTrialPlayerRows({ players: [] })).toEqual([]);
        // A roster of zeroes is an absence, not a leaderboard of nothing
        expect(lastTrialPlayerRows({ seconds: 10, players: [{ name: 'Idle', damage: 0, deaths: 0 }] })).toEqual([]);
    });

    test('a snapshot carrying the game’s whole-trial totals states them rather than a rate over the watched seconds', () => {
        const html = lastTrialPlayerRows({
            seconds: 100,
            basis: 'game',
            players: [{ name: 'Orven', damage: 12_345, deaths: 0 }],
        }).join('');
        expect(html).toContain('12.3K');
        expect(html).not.toMatch(/[\dK]\/s/);
    });

    test('a snapshot with no clock still states the damage', () => {
        const html = lastTrialPlayerRows({ players: [{ name: 'Orven', damage: 12_345, deaths: 0 }] }).join('');
        expect(html).toContain('Orven');
        expect(html).toContain('12.3K');
        expect(html).toContain('100%');
    });

    test('the tooltip says whose figure it is: the recorded session, or the game’s whole trial', () => {
        const streamHtml = lastTrialPlayerRows({
            seconds: 100,
            players: [{ name: 'Orven', damage: 12_345, deaths: 0 }],
        }).join('');
        expect(streamHtml).toContain('damage across the recorded session');
        expect(streamHtml).not.toContain('whole-trial total');

        const gameHtml = lastTrialPlayerRows({
            seconds: 100,
            basis: 'game',
            players: [{ name: 'Orven', damage: 12_345, deaths: 0 }],
        }).join('');
        expect(gameHtml).toContain("the game's own whole-trial total, not just the stretch the recorder watched");
        expect(gameHtml).not.toContain('across the recorded session');
    });
});

describe('the payout block, audited', () => {
    /**
     * The Trials tab, whose cards carry a tier, a points line and sign-ups and
     * no progress bar at all.
     * @param {...Object} cards - Each `{name, level, points, signups}`
     * @returns {Element} The tab
     */
    function buildTrialsTab(...cards) {
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';

        for (const card of cards) {
            const tile = document.createElement('div');
            tile.className = 'GuildPanel_tile__c';
            tile.innerHTML =
                `<div class="GuildPanel_tileName__d">${card.name}</div>` +
                `<div class="GuildPanel_tileSummary__e">Lv.${card.level}</div>` +
                `<div class="Card_points__g">${card.points} pts</div>` +
                `<div class="Card_signups__h">${card.signups} signed up</div>` +
                (card.completed ? '<div class="Card_state__j">Completed</div>' : '') +
                '<div class="Card_clock__i">20m 53s</div>';
            root.appendChild(tile);
        }

        document.body.appendChild(root);
        return root;
    }

    const fire = () => game.observers['GuildPanel_']();
    const text = () => document.body.textContent;

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(now);
        game.settings = { guildTrialsInfo: true };
        game.settingListeners = {};
        game.settingValues = {};
        game.clientData = {};
        game.prices = {};
        game.buildingLevels = {};
        game.store = {};
        game.holds = {};
        game.unavailable = false;
        game.members = [];
        game.characterId = null;
        game.characterData = null;
        game.dmHandlers = {};
        game.trialNames = [];
        game.alerts = { status: [], payouts: [], reset: 0 };
        game.recorder = {
            recording: false,
            activity: [],
            lifecycle: [],
            downloads: [],
            startedBy: null,
            endedBy: null,
        };
        game.scoreboardToggles = 0;
        game.scoreboardOpens = 0;
        game.scoreboardOpen = false;
        game.breakdown = {};
        game.scoreboardContext = null;
        game.skilling = {};
        game.skillingEnded = {};
        resetTrialsSingleton();
        await trialsFeature.initialize();
    });

    afterEach(() => {
        trialsFeature.cleanup();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('an In Progress card alone says the banked figure is unknown, not zero', () => {
        // The reported screenshot: joined the alchemy trial midway, opened only
        // the In Progress tab, and every payout line read 0
        document.body.innerHTML = '';
        const root = document.createElement('div');
        root.className = 'GuildPanel_trialsContent__a';
        const tile = document.createElement('div');
        tile.className = 'GuildPanel_tile__c';
        tile.innerHTML =
            '<div class="GuildPanel_tileName__d">Alchemy</div>' +
            '<div class="ProgressBar_text__f">18,850 / 65,280</div>';
        root.appendChild(tile);
        document.body.appendChild(root);

        fire();

        expect(text()).toContain('Banked–');
        expect(document.body.innerHTML).toContain('Guild Points banked: not known yet.');
        // The remedy is in the tooltip, where a caption this long belongs
        expect(document.body.innerHTML).toContain('Open the Trials tab');
    });

    test('the cards’ own points are what the guild is paid', () => {
        // The day this was calibrated on. The guild's chat announced "2880
        // Guild Points earned" and the three cards read 840, 1,080 and 960 —
        // the sum, exactly. The panel used to report 2.4K, because it looked
        // each figure up under its own inference about how many tiers were
        // banked, missed by one tier on every trial, and fell through to the
        // ladder.
        game.buildingLevels = { '/guild_buildings/builders_hall': 10, '/guild_buildings/treasury': 5 };

        buildTrialsTab(
            { name: 'Alchemy', level: 170, points: 1080, signups: '3/56' },
            { name: 'Trial Chameleon', level: 120, points: 960, signups: '3/56' }
        );
        fire();

        expect(guildTrials.record.tiles['skilling::alchemy'].pointsByTier).toEqual({ 8: 1080 });
        expect(guildTrials.record.tiles['combat::trial chameleon'].pointsByTier).toEqual({ 3: 960 });

        // 1,080 + 960 = 2,040 Guild Points banked; base 1,700 at the Builder's
        // Hall's +20%, and half of that at the Treasury's +10% is 935 tokens
        expect(text()).toContain('Banked2,040');
        expect(text()).toContain('Tokens935');
        expect(text()).toContain('If you joined1,403');
        expect(text()).not.toContain('needs checking');
    });

    test('a finished card banks the tier it names, and the block says so', () => {
        // End to end on the settled question: the completed Trial Chameleon
        // read "Lv.120, 960 pts, T3, Completed", and 960 is exactly the
        // ladder's three-tier total once the Builder's Hall +20% is off it
        game.buildingLevels = { '/guild_buildings/builders_hall': 10, '/guild_buildings/treasury': 5 };

        buildTrialsTab({
            name: 'Trial Chameleon',
            level: 120,
            points: 960,
            signups: '3/56',
            completed: true,
        });
        fire();

        expect(guildTrials.record.tiles['combat::trial chameleon'].completed).toBe(true);
        expect(text()).toContain('Banked3 · finished');
        expect(text()).toContain('Banked960');
        // 800 of base, half of it at the Treasury's +10%
        expect(text()).toContain('Tokens440');
    });

    test('a card the ladder cannot explain even after the bonus is reported', () => {
        // 1,337 at combat T5 is 1,114 of base against a +20% Builder's Hall,
        // and the ladder says 1,200 cumulative or 200 marginal. That is a real
        // disagreement — unlike every card of every week, which is what the
        // warning this replaces was firing on
        game.buildingLevels = { '/guild_buildings/builders_hall': 10, '/guild_buildings/treasury': 5 };
        buildTrialsTab({ name: 'Trial Chameleon', level: 140, points: 1337, signups: '3/56' });
        fire();

        expect(text()).toContain('neither the running total');
        expect(text()).toContain('needs checking');
    });

    test('a card banked across a Hall upgrade says so, rather than blaming the ladder', () => {
        // MilkMaxxing's own T10 Milking card. The guild levelled its Builder's
        // Hall 5 → 6 during the skilling hour, and points bank live: 500 of base
        // at +10% and 600 at +12% is 1,222 exactly. Today's +12% alone predicts
        // 1,232, so the card divides cleanly by neither bonus
        game.buildingLevels = { '/guild_buildings/builders_hall': 6, '/guild_buildings/treasury': 5 };
        buildTrialsTab({ name: 'Milking', level: 190, points: 1222, signups: '12/106' });
        fire();

        expect(text()).toContain('consistent with a Builder’s Hall upgrade during the trial');
        expect(text()).toContain('Points bank live');
        expect(text()).toContain('used exactly as stated');
        // And it is not the warning about a figure nothing can explain
        expect(text()).not.toContain('neither the running total');
        expect(text()).not.toContain('needs checking');
        // The card is what the guild is paid, unchanged
        expect(text()).toContain('Banked1,222');
        // …but the tokens are paid on *base*, and dividing 1,222 by today's
        // +12% recovers 1,091 where the tier actually banked 1,100. Half of
        // 1,100 at the Treasury's +10% is 605; the division would have said 600
        expect(text()).toContain('Tokens605');
        // And the banked row's tooltip says where the base came from
        expect(document.body.innerHTML).toContain('banked across a Builder’s Hall upgrade');
    });

    test('the mid-trial-upgrade explainer is Trials-tab prose; In Progress keeps only the figures', () => {
        // The same MilkMaxxing card, seen from the In Progress tab: the payout
        // numbers are wanted at a glance there, the three sentences of ladder
        // provenance are not
        game.buildingLevels = { '/guild_buildings/builders_hall': 6, '/guild_buildings/treasury': 5 };
        const root = buildTrialsTab({ name: 'Milking', level: 190, points: 1222, signups: '12/106' });
        root.className = 'GuildPanel_inProgressTab__a';
        fire();

        expect(text()).not.toContain('consistent with a Builder’s Hall upgrade during the trial');
        expect(text()).not.toContain('used exactly as stated');
        // The figures the prose explained are untouched
        expect(text()).toContain('Banked1,222');
        expect(text()).toContain('Tokens605');
    });

    test('switching tabs with the payout already drawn re-gates the explainer both ways', () => {
        // The gate reads the tab off the root's class on every pass, and the
        // block is only replaced when its markup moved — so the case worth
        // pinning is the one the initial-draw test cannot reach: a block
        // already on screen when the reader changes tab
        game.buildingLevels = { '/guild_buildings/builders_hall': 6, '/guild_buildings/treasury': 5 };
        const root = buildTrialsTab({ name: 'Milking', level: 190, points: 1222, signups: '12/106' });
        fire();
        expect(text()).toContain('used exactly as stated');

        root.className = 'GuildPanel_inProgressTab__a';
        fire();
        expect(text()).not.toContain('used exactly as stated');
        expect(text()).toContain('Banked1,222');

        root.className = 'GuildPanel_trialsContent__a';
        fire();
        expect(text()).toContain('used exactly as stated');
    });

    test('with no building level anywhere, the bonus is read back out of the cards', () => {
        // No Buildings tab has been opened and no guild traffic has carried a
        // level, but three cards state Guild Points for tiers whose base the
        // ladder knows — and 840/700, 1,080/900 and 960/800 are all 1.2, which
        // is the Builder's Hall at level 10 recovered from the cards themselves
        game.buildingLevels = {};
        buildTrialsTab(
            { name: 'Milking', level: 150, points: 840, signups: '3/56' },
            { name: 'Alchemy', level: 170, points: 1080, signups: '3/56' }
        );
        fire();

        expect(text()).toContain('Builder’s Hall read as level 10');
        expect(text()).toContain('+20%');
        // Treasury is no longer nagged about — a guild with no levels is right at 0
        expect(text()).not.toContain('No Treasury level seen');
    });
});

describe('the guild message says a trial is running', () => {
    const now = new Date('2026-08-19T12:00:00Z').getTime();

    const message = (over = {}) => ({
        guild: {
            currentTrialsData: JSON.stringify({
                combat: {
                    status: 'in_progress',
                    budgetRemainingMs: 1_800_000,
                    parties: { '/guild_combat/badger': { done: false } },
                    ...over,
                },
            }),
        },
    });

    beforeEach(() => {
        guildTrials.currentTrials = null;
        guildTrials.serverTierClears = null;
        guildTrials.serverClockOffsetMs = null;
        guildTrials.socketPhase = null;
    });

    test('a combat trial in progress is read off the payload', () => {
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials(message());

        expect(guildTrials.currentTrials.combat.inProgress).toBe(true);
        expect(guildTrials.socketPhase).toBe('live');
        expect(guildTrials._trialBudgetMs('combat', now)).toBe(1_800_000);
    });

    test('the deadline counts down from when it was stated', () => {
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials(message());

        expect(guildTrials._trialBudgetMs('combat', now + 60_000)).toBe(1_740_000);
        // Older than the budget it stated: that trial is over, and counting
        // down past zero says nothing
        expect(guildTrials._trialBudgetMs('combat', now + 40 * 60_000)).toBeNull();
    });

    test('every party done ends it, and so does the status leaving in_progress', () => {
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials(message());
        guildTrials._noteCurrentTrials(message({ parties: { '/guild_combat/badger': { done: true } } }));
        expect(guildTrials.socketPhase).toBe('completed');

        guildTrials.socketPhase = null;
        guildTrials._noteCurrentTrials(message());
        guildTrials._noteCurrentTrials(message({ status: '' }));
        expect(guildTrials.socketPhase).toBe('scheduled');
    });

    test('a skilling trial’s deadline is its own party’s, as the game sends it', () => {
        // The live payload carries no kind-level countdown at all: each party
        // has its own, and reading only the kind drew no deadline for any trial
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });

        // Alchemy cleared as the message went out, so its countdown is as of now
        expect(guildTrials._trialBudgetMs('skilling', now + 60_000, 'Alchemy')).toBe(3_467_059 - 60_000);
        // Brewing's is as of its own clear, 9.5 s earlier — counted from the
        // message it ran 9.5 s long
        expect(guildTrials._trialBudgetMs('skilling', now + 60_000, 'Brewing')).toBe(
            1_790_715_739_702 + 3_476_737 - 1_790_715_749_189 - 60_000
        );
        // A trial with no party of its own on the payload has no countdown to borrow
        expect(guildTrials._trialBudgetMs('skilling', now, 'Foraging')).toBeNull();
        expect(guildTrials._trialBudgetMs('combat', now, 'Trial Badger')).toBeNull();
    });

    test('every party of the live capture runs out at the same moment', () => {
        // The four parties' countdowns, each stamped at its own last clear, sum
        // to one instant within 0.7 s. Counted from the message instead, they
        // would spread across the ten seconds between their clears
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });

        const later = now + 5 * 60_000;
        const left = ['Alchemy', 'Brewing', 'Cooking', 'Milking'].map((name) =>
            guildTrials._trialBudgetMs('skilling', later, name)
        );
        expect(Math.max(...left) - Math.min(...left)).toBeLessThan(700);
        // …and it is Alchemy's, the party that cleared as the message went out
        for (const each of left) expect(Math.abs(each - (3_467_059 - 5 * 60_000))).toBeLessThan(700);

        // Past the stated end there is nothing left to draw
        expect(guildTrials._trialBudgetMs('skilling', now + 3_467_059 + 1_000, 'Alchemy')).toBeNull();
    });

    test('a party countdown with no stamp is counted from the message', () => {
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials({
            guild: {
                currentTrialsData: JSON.stringify({
                    skilling: {
                        status: 'in_progress',
                        parties: { '/guild_skilling/alchemy': { highestTier: 3, budgetRemainingMs: 1_000_000 } },
                    },
                }),
            },
        });
        expect(guildTrials._trialBudgetMs('skilling', now + 60_000, 'Alchemy')).toBe(940_000);
    });

    test('the payout paces only the trial that is running', () => {
        // The combat hour, on the In Progress tab (no header). The skilling
        // trial ended an hour's clock ago but its card was never on screen to
        // say Completed, so its record is not marked — and it was paced on the
        // combat trial's clock and paid for tiers it can no longer reach
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials({
            guild: {
                currentTrialsData: JSON.stringify({
                    // The kind not running, in the shape the live payload gives it
                    skilling: { status: '', parties: null },
                    combat: {
                        status: 'in_progress',
                        budgetRemainingMs: 1_800_000,
                        parties: { '/guild_combat/badger': { done: false } },
                    },
                }),
            },
        });
        guildTrials.record = {
            weekStart: 0,
            tiles: {
                'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', samples: [], tiers: [] },
                'combat::trial badger': { name: 'Trial Badger', kind: 'combat', samples: [], tiers: [] },
            },
        };
        const analysisFor = () => ({ tiersClearedSoFar: 8, pace: { tiersCleared: 12, partialFraction: 0.5 } });

        const trials = guildTrials._payoutTrials({ phase: null }, {}, analysisFor);
        const alchemy = trials.find((trial) => trial.name === 'Alchemy');
        const badger = trials.find((trial) => trial.name === 'Trial Badger');

        expect(alchemy).toMatchObject({ banked: 8, projected: 8, partialFraction: 0 });
        expect(badger).toMatchObject({ banked: 8, projected: 12, partialFraction: 0.5 });
    });

    test('a malformed payload is survived and changes nothing', () => {
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: '{broken' } });
        guildTrials._noteCurrentTrials({ guild: {} });
        guildTrials._noteCurrentTrials(undefined);

        expect(guildTrials.currentTrials).toBeNull();
        expect(guildTrials.socketPhase).toBeNull();
        expect(guildTrials._trialBudgetMs('combat', now)).toBeNull();
    });

    test('the page beats the parse, and the parse fills a silent page', () => {
        vi.setSystemTime(now);
        guildTrials._noteCurrentTrials(message());

        // Nothing on the tab: the socket's own answer is used
        guildTrials.phase = null;
        guildTrials._noteLifecycle({ phase: null }, [], now);
        expect(guildTrials.phase).toBe('live');

        // The tab says otherwise: what is on screen wins
        guildTrials._noteLifecycle({ phase: 'completed' }, [], now + 1000);
        expect(guildTrials.phase).toBe('completed');
    });

    test('the block draws no Deadline row, and warns when the projection runs past the deadline', () => {
        const analysis = analyseTrial(
            {
                name: 'Trial Badger',
                kind: 'combat',
                tier: 2,
                samples: [
                    { t: now, readings: [{ current: 618_000, max: 618_000 }] },
                    { t: now + 10_000, readings: [{ current: 518_000, max: 618_000 }] },
                ],
                tiers: [],
                pointsByTier: {},
            },
            { timeLeftMs: 20 * 60_000 }
        );
        const roomy = renderTrialBlock(analysis, 5, undefined, {
            participating: true,
            phase: 'live',
            deadlineMs: 30 * 60_000,
        });
        expect(roomy).not.toContain('Deadline');
        expect(roomy).not.toContain('does not clear in time');

        const tight = renderTrialBlock(analysis, 5, undefined, {
            participating: true,
            phase: 'live',
            deadlineMs: 1000,
        });
        expect(tight).toContain('does not clear in time');
    });
});

describe('a combat trial only mates joined', () => {
    // The live combat hour at 5:02 PM: Trial Badger, mates only, banked T7 with
    // T7 taking 30 s; the card read "Est. fill ~28.7K dmg/s" and, from the
    // loadout estimate, "On pace for 7 tiers → T7 · fully enraged" beside
    // "Before it ends ~14 more tiers"
    const now = 1_790_719_360_000;
    const badger = () => ({
        name: 'Trial Badger',
        kind: 'combat',
        level: 160,
        tier: 7,
        samples: [],
        tiers: [],
        pointsByTier: {},
        tierSeenAt: { 5: now - 62_000, 6: now - 34_000, 7: now - 4_000 },
        serverTier: 7,
        serverTierAt: now - 4_000,
        serverDone: false,
    });
    const clientData = {
        guildTrialDetailMap: {
            '/guild_combat/badger': {
                name: 'Trial Badger',
                monsterHrids: ['/monsters/trial_badger', '/monsters/trial_badger'],
            },
        },
        combatMonsterDetailMap: {
            '/monsters/trial_badger': { name: 'Trial Badger', combatDetails: { maxHitpoints: 330_000 } },
        },
    };

    afterEach(() => {
        game.clientData = {};
        vi.restoreAllMocks();
    });

    test('its rate is a DPS priced on the whole wave’s health', () => {
        game.clientData = clientData;
        expect(guildTrials._timingBase({ kind: 'combat', name: 'Trial Badger' })).toBe(660_000);
        game.clientData = {};
        expect(guildTrials._timingBase({ kind: 'combat', name: 'Trial Badger' })).toBeNull();

        const record = badger();
        const analysis = analyseTrial(record, { phase: 'live', participants: 36, timeLeftMs: 57 * 60_000, now });
        const priced = tierTimingForecast(record, {
            kind: 'combat',
            participants: 36,
            workBase: 660_000,
            timeLeftMs: 57 * 60_000,
            now,
        });
        const html = renderTrialBlock(analysis, 36, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: priced,
        });
        expect(html).toContain('Est. DPS');
        expect(html).not.toContain('Est. fill');
        expect(html).toContain('dmg/s');

        // No wave known: tier times only, never a damage rate priced on a guess
        const unpriced = tierTimingForecast(record, { kind: 'combat', participants: 36, timeLeftMs: 57 * 60_000, now });
        const bare = renderTrialBlock(analysis, 36, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: unpriced,
        });
        expect(bare).not.toContain('dmg/s');
        expect(bare).toContain('Last tier');
    });

    test('a fight nobody here measured is walked from its clears, captured loadouts or not', async () => {
        game.clientData = clientData;
        const capture = (await import('./guild-loadout-capture.js')).default;
        vi.spyOn(capture, 'seen').mockReturnValue([
            { name: 'Mate', stats: { attackInterval: 2_966_101_694, autoAttackDamage: 0.6912 } },
        ]);
        const record = badger();
        const analysis = analyseTrial(record, { phase: 'live', participants: 36, timeLeftMs: 57 * 60_000, now });
        const timing = tierTimingForecast(record, {
            kind: 'combat',
            participants: 36,
            workBase: 660_000,
            timeLeftMs: 57 * 60_000,
            now,
            bankedTiers: 7,
        });
        const forecast = guildTrials._forecast({ name: 'Trial Badger', kind: 'combat' }, analysis, 36, 'live', timing);

        expect(forecast.source).toBe('tier-timing');
        expect(forecast.tier).toBe(timing.expectedTier);
        expect(forecast.tier).toBe(7 + timing.tiersBeforeEnd);

        const html = renderTrialBlock(analysis, 36, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast,
        });
        expect(html).not.toContain('On pace for');
        expect(html).toContain(`Expected`);
        // Two timed clears at a flat rate: stated as the range it can end in, with the point inside it
        expect(timing.range.high).toBeGreaterThan(timing.range.low);
        expect(html).toContain(`~T${timing.range.low}–${timing.range.high}`);
        expect(timing.range.low).toBeLessThanOrEqual(timing.expectedTier);
        expect(timing.range.high).toBeGreaterThanOrEqual(timing.expectedTier);
    });

    test('a fight nobody measured says it is not projectable, not that it ends where it stands', async () => {
        game.clientData = clientData;
        const capture = (await import('./guild-loadout-capture.js')).default;
        const seen = vi
            .spyOn(capture, 'seen')
            .mockReturnValue([{ name: 'Mate', stats: { attackInterval: 2_966_101_694, autoAttackDamage: 0.6912 } }]);
        try {
            const analysis = analyseTrial(badger(), { phase: 'live', participants: 36, timeLeftMs: 57 * 60_000, now });
            const forecast = guildTrials._forecast(
                { name: 'Trial Badger', kind: 'combat' },
                analysis,
                36,
                'live',
                null
            );
            const html = renderTrialBlock(analysis, 36, undefined, { phase: 'live', forecast });
            expect(html).not.toContain('~T7');
            expect(html).toContain('not projectable');
            expect(html).toContain('no party damage measured yet');
        } finally {
            seen.mockRestore();
        }
    });

    test('a scheduled fight has one line, even with last cycle’s damage still on its record', () => {
        game.clientData = clientData;
        const scheduled = { ...analyseTrial(badger(), { phase: 'scheduled', participants: 36, now }), rate: 50 };
        const tile = { name: 'Trial Badger', kind: 'combat' };
        const forecast = guildTrials._forecast(tile, scheduled, 36, 'scheduled', null);
        expect(forecast.tier).toBeNull();
        const html = renderTrialBlock(scheduled, 36, undefined, { phase: 'scheduled', forecast });
        expect(html).toContain('scheduled');
        expect(html).not.toContain('If it started now');
    });

    test('a scheduled trial is not forecast from the last cycle’s clears', () => {
        game.clientData = clientData;
        const record = badger();
        const timing = tierTimingForecast(record, {
            kind: 'combat',
            participants: 36,
            workBase: 660_000,
            timeLeftMs: 57 * 60_000,
            now,
            bankedTiers: 7,
        });
        const tile = { name: 'Trial Badger', kind: 'combat' };
        const scheduledAnalysis = analyseTrial(record, { phase: 'scheduled', participants: 36, now });

        const withTiming = guildTrials._forecast(tile, scheduledAnalysis, 36, 'scheduled', timing);
        const withoutTiming = guildTrials._forecast(tile, scheduledAnalysis, 36, 'scheduled', null);
        expect(withTiming?.source).not.toBe('tier-timing');
        expect(withTiming).toEqual(withoutTiming);

        const liveAnalysis = analyseTrial(record, { phase: 'live', participants: 36, timeLeftMs: 57 * 60_000, now });
        expect(guildTrials._forecast(tile, liveAnalysis, 36, 'live', timing).source).toBe('tier-timing');
    });
});

describe('after a reload, before any guild message', () => {
    const SKEW = 3_000;
    const TRIP = 200;

    beforeEach(() => {
        guildTrials.currentTrials = null;
        guildTrials.serverTierClears = null;
        guildTrials.serverClockOffsetMs = null;
        guildTrials.socketPhase = null;
        game.characterId = 30404;
    });

    afterEach(() => {
        game.characterId = null;
        vi.useRealTimers();
    });

    const load = async () => {
        const { INIT_CHARACTER_DATA } = await import('./guild-trial-tier-clears.fixture.js');
        const sentAt = Date.parse(INIT_CHARACTER_DATA.currentTimestamp);
        vi.useFakeTimers();
        vi.setSystemTime(sentAt + SKEW + TRIP);
        return { INIT_CHARACTER_DATA, sentAt, receivedAt: sentAt + SKEW + TRIP };
    };

    test('the login payload’s trial status draws the deadline and the server tier at once', async () => {
        const { INIT_CHARACTER_DATA, receivedAt } = await load();
        guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);

        // Bounded by the payload's own send time, not only its party stamps
        expect(guildTrials.serverClockOffsetMs).toBe(SKEW + TRIP);
        const deadline = 1790718710224 + 506121 + SKEW + TRIP;
        expect(guildTrials._trialBudgetMs('skilling', receivedAt, 'Alchemy')).toBe(deadline - receivedAt);

        const record = guildTrials._recordServerTiers(
            { weekStart: 0, tiles: { 'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', samples: [] } } },
            receivedAt
        );
        expect(record.tiles['skilling::alchemy']).toMatchObject({
            serverTier: 18,
            serverTierAt: 1790718710224 + SKEW + TRIP,
        });
        // Seeding arms nothing: that is the live message's to do
        expect(guildTrials.socketPhase).toBeNull();
    });

    test('a guild message outranks it, and it never replaces one', async () => {
        const { INIT_CHARACTER_DATA, receivedAt } = await load();
        guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });
        expect(guildTrials.currentTrials.source).toBe('socket');

        vi.setSystemTime(receivedAt + 1_000);
        guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);
        expect(guildTrials.currentTrials.source).toBe('socket');
        expect(guildTrials.currentTrials.at).toBe(receivedAt);
    });

    test('a reconnect’s login payload sent after the socket copy replaces it; an older one still does not', async () => {
        const { INIT_CHARACTER_DATA, sentAt, receivedAt } = await load();
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });
        expect(guildTrials.currentTrials.source).toBe('socket');
        expect(guildTrials.currentTrials.at).toBe(receivedAt);

        // The tab reconnects ten minutes on: the login payload was sent then, and states tier 18
        const later = 10 * 60_000;
        vi.setSystemTime(receivedAt + later);
        const reconnect = { ...INIT_CHARACTER_DATA, currentTimestamp: new Date(sentAt + later).toISOString() };
        guildTrials._noteInitialTrials(reconnect);
        expect(guildTrials.currentTrials.source).toBe('init');
        expect(guildTrials.currentTrials.skilling.trials['/guild_skilling/alchemy'].highestTier).toBe(18);

        // And the control: a login payload sent before the socket copy arrived never replaces it
        guildTrials.currentTrials = null;
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });
        const held = guildTrials.currentTrials;
        const old = { ...INIT_CHARACTER_DATA, currentTimestamp: new Date(sentAt - 60_000).toISOString() };
        guildTrials._noteInitialTrials(old);
        expect(guildTrials.currentTrials).toBe(held);
    });

    test('with no clock offset known, a login payload is accepted instead of compared across clocks', async () => {
        const { INIT_CHARACTER_DATA, sentAt } = await load();
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });
        expect(guildTrials.currentTrials.source).toBe('socket');

        // A login payload stamped before the socket copy would be refused on a known offset; without one
        // the server and local clocks cannot be compared, so it is taken
        guildTrials.serverClockOffsetMs = null;
        const stamped = { ...INIT_CHARACTER_DATA, currentTimestamp: new Date(sentAt - 60_000).toISOString() };
        guildTrials._noteInitialTrials(stamped);
        expect(guildTrials.currentTrials.source).toBe('init');
    });

    test('a payload read back hours after login is dated when it was sent and bounds nothing', async () => {
        // A late start reads the login payload off the data manager. Taken as
        // received now, it bounded the offset at three hours and drew the
        // deadline and server tier from a trial long over
        const { INIT_CHARACTER_DATA, sentAt } = await load();
        const now = sentAt + 3 * 60 * 60_000;
        vi.setSystemTime(now);
        guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);

        expect(guildTrials.serverClockOffsetMs).toBeNull();
        expect(guildTrials.currentTrials.at).toBe(sentAt);
        expect(guildTrials._trialBudgetMs('skilling', now, 'Alchemy')).toBeNull();
        const record = {
            weekStart: 0,
            tiles: { 'skilling::alchemy': { name: 'Alchemy', kind: 'skilling', samples: [] } },
        };
        expect(guildTrials._recordServerTiers(record, now)).toBe(record);
    });

    test('another character’s payload is not this one’s guild', async () => {
        const { INIT_CHARACTER_DATA } = await load();
        game.characterId = 111;
        guildTrials._noteInitialTrials(INIT_CHARACTER_DATA);
        expect(guildTrials.currentTrials).toBeNull();
        expect(guildTrials.serverClockOffsetMs).toBeNull();
    });
});

describe('a fight you are in: the pace is a range until the damage rate has shown what it does', () => {
    const HOUR = 3_600_000;
    /** The shape of a combat tier's health, as the rate evidence is built from it */
    const shape = (tier) => 1 + 0.1 * (tier - 1);

    /**
     * Stamps for tiers `from`..: each interval's rate is `factor` times a base rate.
     * @param {number} from - First stamped tier
     * @param {number[]} factors - One per later tier
     * @returns {Object} `{tier: ms}`
     */
    const stamps = (from, factors) => {
        const seen = { [from]: now - HOUR };
        let at = now - HOUR;
        factors.forEach((factor, i) => {
            at += Math.round((shape(from + 1 + i) * 1e9) / (3e5 * factor));
            seen[from + 1 + i] = at;
        });
        return seen;
    };

    /** A Trial Chameleon fight with `banked` tiers behind it, killing at a steady rate */
    const fight = (banked, extra = {}) =>
        analyseTrial(
            record({
                name: 'Trial Chameleon',
                kind: 'combat',
                tier: banked,
                pointsByTier: { [banked]: 1200 },
                samples: [
                    { t: now - 10_000, readings: [{ current: 640_000, max: 643_500 }] },
                    { t: now, readings: [{ current: 440_000, max: 643_500 }] },
                ],
                ...extra,
            }),
            { participants: 17, phase: 'live', timeLeftMs: 56 * 60_000, workBase: 550_000, now }
        );

    test('the reported fight: T4 with 56 minutes left no longer reads as a sure T21', () => {
        const analysis = fight(3);
        expect(analysis.pace.tiersCleared).toBe(21);
        // One reading of the rate and no clear stamps: six tiers either side
        expect(analysis.paceRange).toMatchObject({ state: 'one-interval', halfWidth: 6, low: 15, high: 21 });
        const html = renderTrialBlock(analysis, 17, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).toContain('~T15–21');
        expect(html).not.toContain('21 tiers → T21');
        expect(html).toContain('could end anywhere from T15 to T21');
        // The banked count is real and does not widen
        expect(analysis.tiersClearedSoFar).toBe(3);
        expect(html).toMatch(/>Banked<\/span><span[^>]*>3</);
    });

    test('too few tiers done is plain early wording, with the flat walk in the hover as the most it could be', () => {
        const analysis = fight(1);
        expect(analysis.paceRange.early).toBe(true);
        const html = renderTrialBlock(analysis, 17, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).toContain('too early to say');
        expect(html).toContain('would reach T21');
        expect(html).not.toContain('→ T21');
    });

    test('a damage rate that has stayed flat across timed tiers is three tiers either side', () => {
        const analysis = fight(5, { tierSeenAt: stamps(1, [1, 1, 1, 1]) });
        expect(analysis.rangeEvidence).toEqual({ intervals: 4, falling: 0 });
        expect(analysis.paceRange).toMatchObject({ state: 'flat', halfWidth: 3, low: 18, high: 21 });
    });

    test('a rate that has fallen for three intervals narrows to one tier either side', () => {
        const slow = fight(5, { tierSeenAt: stamps(1, [1, 0.8, 0.6, 0.45]) });
        expect(slow.rangeEvidence.falling).toBe(3);
        expect(slow.paceRange).toMatchObject({ state: 'settled', halfWidth: 1 });
        expect(slow.paceRange.high - slow.paceRange.low).toBeLessThanOrEqual(2);
    });

    test('thirteen tiers done settles it whatever the stamps say', () => {
        expect(fight(13).paceRange).toMatchObject({ state: 'settled', halfWidth: 1 });
    });

    test('the last tier: fighting T21 spans the banked 20 to 21, and a finished ladder states no range', () => {
        expect(fight(20).paceRange).toMatchObject({ low: 20, high: 21 });
        expect(fight(21).paceRange).toBeNull();
    });

    test('kill time unknown: no movement in the bar, no pace and no range', () => {
        const analysis = fight(3, {
            samples: [
                { t: now - 10_000, readings: [{ current: 600_000, max: 643_500 }] },
                { t: now, readings: [{ current: 600_000, max: 643_500 }] },
            ],
        });
        expect(analysis.pace).toBeNull();
        expect(analysis.paceRange).toBeNull();
        const html = renderTrialBlock(analysis, 17, { measured: false, reason: 'none' }, { phase: 'live' });
        expect(html).not.toContain('→ T');
        expect(html).not.toContain('~T');
    });

    test('a skilling fight of your own is untouched: no range on a joined skilling pace', () => {
        const analysis = analyseTrial(
            record({
                name: 'Foraging',
                kind: 'skilling',
                tier: 4,
                pointsByTier: { 4: 590 },
                tiers: [{ tier: 5, total: 57_120 }],
                samples: [
                    { t: now, readings: [{ current: 20_000, max: 57_120 }] },
                    { t: now + 10_000, readings: [{ current: 20_500, max: 57_120 }] },
                ],
            }),
            { participants: 2, timeLeftMs: 20 * 60_000, phase: 'live' }
        );
        expect(analysis.paceRange).toBeNull();
    });

    describe('the forecast row for a fight with a measured party damage', () => {
        const forecastWith = (range) => ({
            tier: 21,
            tiersCleared: 21,
            source: 'measured',
            limitedBy: 'time',
            clears: [],
            enragedFrom: null,
            range,
        });
        const draw = (range) =>
            renderTrialBlock(
                fight(3),
                17,
                { measured: false, reason: 'none' },
                { phase: 'live', forecast: forecastWith(range) }
            );

        test('a wide range replaces the confident count, with the hover saying why', () => {
            const html = draw({ low: 15, high: 21, point: 21, halfWidth: 6, state: 'one-interval', early: false });
            expect(html).toContain('~T15–21');
            expect(html).not.toContain('21 tiers → T21');
            expect(html).toContain('could end anywhere from T15 to T21');
        });

        test('too early reads as plain wording', () => {
            const html = draw({ low: 3, high: 21, point: 21, halfWidth: 6, state: 'one-interval', early: true });
            expect(html).toContain('too early to say');
            expect(html).not.toContain('21 tiers → T21');
        });

        test('no range keeps the point, as a forecast with none always did', () => {
            expect(draw(null)).toContain('21 tiers → T21');
        });
    });

    describe('folding the Trial payout panel', () => {
        const bonuses = {
            buildersHall: { bonus: 0.2, level: 5, rules: null, source: 'test' },
            treasury: { bonus: 0.3, level: 5 },
        };
        const settle = async () => {
            for (let i = 0; i < 10; i += 1) await Promise.resolve();
        };
        let root;
        const trial = (extra = {}) => ({
            name: 'Trial Chameleon',
            type: 'combat',
            banked: 3,
            projected: 15,
            tierKnown: true,
            ...extra,
        });
        const draw = (trials) => {
            guildTrials._renderPayout(root, trials, null, bonuses);
        };
        const heading = () => root.querySelector('[data-fold="payout"]');
        const block = () => root.querySelector('[data-mwi-block="payout"]');
        const actions = () => [...block().querySelectorAll('[data-action]')].map((el) => el.dataset.action);

        beforeEach(() => {
            guildTrials.sectionFolds = {};
            guildTrials.foldsHydration = null;
            delete game.store.guildTrialSectionFolds;
            root = document.createElement('div');
            document.body.append(root);
        });
        afterEach(() => {
            delete game.store.guildTrialSectionFolds;
            root.remove();
            guildTrials.sectionFolds = {};
            guildTrials.foldsHydration = null;
        });

        test('open by default: a button heading, the figures, the note rows and the buttons', () => {
            draw([trial()]);
            expect(heading().tagName).toBe('BUTTON');
            expect(heading().getAttribute('aria-expanded')).toBe('true');
            expect(heading().textContent).not.toContain('on pace');
            expect(block().textContent).toContain('On pace');
            expect(actions()).toContain('record');
            expect(block().textContent).not.toContain('could not be drawn');
        });

        test('open: the toggle leads the same row as the figures, and no label can break', () => {
            draw([trial()]);
            const row = block().querySelector('[data-payout-figures]');
            expect(row.contains(heading())).toBe(true);
            const pairs = [...row.querySelectorAll('[data-payout-pair]')];
            expect(pairs).toHaveLength(4);
            expect(heading().nextElementSibling).toBe(pairs[0]);
            expect(heading().textContent).toBe('▾Payout');
            expect(row.style.flexWrap).toBe('wrap');
            for (const one of pairs) {
                // the label and value are one flex item, so the pair wraps whole
                expect(one.children[0].style.whiteSpace).toBe('nowrap');
                expect(one.children).toHaveLength(2);
            }
            expect(row.contains(block().querySelector('[data-action]'))).toBe(false);
        });

        test('folded: the figures, the summary and the buttons all go', async () => {
            draw([trial()]);
            await settle();
            heading().click();
            expect(heading().getAttribute('aria-expanded')).toBe('false');
            expect(block().textContent).not.toContain('On pace');
            expect(block().textContent).not.toContain('If you joined');
            expect(heading().textContent).toBe('▸Payout');
            expect(block().textContent).not.toContain('pts on pace');
            expect(block().querySelector('[data-mwi-controls]')).toBeNull();
            expect(actions()).toEqual([]);
            expect(block().style.padding).toBe('2px 10px');
            expect(block().textContent).not.toContain('could not be drawn');
        });

        test('a redraw does not reopen it, and opening again restores the figures', async () => {
            draw([trial()]);
            await settle();
            heading().click();
            draw([trial()]);
            draw([trial()]);
            expect(heading().getAttribute('aria-expanded')).toBe('false');
            expect(block().textContent).not.toContain('On pace');
            heading().click();
            expect(heading().getAttribute('aria-expanded')).toBe('true');
            expect(block().textContent).toContain('On pace');
        });

        test('the fold is written down and read back', async () => {
            draw([trial()]);
            await settle();
            heading().click();
            await settle();
            expect(game.store.guildTrialSectionFolds).toEqual({ payout: true });
            root.remove();
            guildTrials.sectionFolds = {};
            guildTrials.foldsHydration = null;
            root = document.createElement('div');
            document.body.append(root);
            draw([trial()]);
            await settle();
            expect(guildTrials.sectionFolds.payout).toBe(true);
        });
    });

    describe('the payout that follows the pace', () => {
        const bonuses = {
            buildersHall: { bonus: 0.2, level: 5, rules: null, source: 'test' },
            treasury: { bonus: 0.3, level: 5 },
        };
        const payoutText = (analysis) => {
            guildTrials.record = {
                weekStart: 0,
                tiles: {
                    'combat::trial chameleon': { name: 'Trial Chameleon', kind: 'combat', samples: [], tiers: [] },
                },
            };
            vi.setSystemTime(now);
            guildTrials._noteCurrentTrials({
                guild: {
                    currentTrialsData: JSON.stringify({
                        skilling: { status: '', parties: null },
                        combat: {
                            status: 'in_progress',
                            budgetRemainingMs: 1_800_000,
                            parties: { '/guild_combat/chameleon': { done: false } },
                        },
                    }),
                },
            });
            const trials = guildTrials._payoutTrials({ phase: null }, {}, () => analysis);
            const root = document.createElement('div');
            document.body.append(root);
            guildTrials._renderPayout(root, trials, null, bonuses);
            const text = root.textContent;
            root.remove();
            vi.useRealTimers();
            return { trials, text };
        };

        test('a wide pace pays a range, with no confident point or gold beside it; banked stays exact', () => {
            const analysis = { ...fight(3), tiersClearedSoFar: 3 };
            const { trials, text } = payoutText(analysis);
            expect(trials[0].projectedRange).toEqual({ low: 15, high: 21 });
            expect(text).toMatch(/On pace~[\d,]+–[\d,]+/);
            expect(text).toMatch(/Tokens~[\d,]+–[\d,]+/);
            expect(text).not.toMatch(/Tokens[\d,]+\s*\(/);
            expect(text).toMatch(/Banked[\d,]+/);
            expect(text).not.toMatch(/Banked~/);
        });

        test('the range holds the point: a high end capped at the point keeps its part-tier credit', () => {
            const wide = fight(3);
            const pace = { ...wide.pace, tiersCleared: 15, partialFraction: 0.8 };
            const figure = (text) => text.match(/On pace~?([\d,]+)(?:–([\d,]+))?/);
            const num = (value) => Number(value.replace(/,/g, ''));
            const point = figure(payoutText({ ...wide, tiersClearedSoFar: 3, pace, paceRange: null }).text);
            const ranged = figure(
                payoutText({
                    ...wide,
                    tiersClearedSoFar: 3,
                    pace,
                    paceRange: { low: 12, high: 15, point: 15, early: false },
                }).text
            );
            expect(point[2]).toBeUndefined();
            expect(num(ranged[2])).toBeGreaterThanOrEqual(num(point[1]));
            expect(num(ranged[1])).toBeLessThanOrEqual(num(point[1]));
        });

        test('an early pace pays from what is banked up to the flat walk', () => {
            const { trials } = payoutText(fight(1));
            expect(trials[0].projectedRange).toEqual({ low: 1, high: 21 });
        });

        test('a settled pace with no spread keeps a point payout', () => {
            const analysis = { ...fight(13), paceRange: { low: 21, high: 21, point: 21, early: false } };
            const { trials, text } = payoutText(analysis);
            expect(trials[0].projectedRange).toBeNull();
            expect(text).not.toMatch(/On pace~/);
        });
    });
});

describe('how a trial ended and who signed up, kept with the panel shut', () => {
    const base = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
    const milking = base.skilling.parties['/guild_skilling/milking'];
    const newestStamp = base.skilling.parties['/guild_skilling/alchemy'].highestTierReachedAtMs;
    const deadline = milking.tierStartedAtMs + milking.budgetRemainingMs;
    const SKEW = 5_000;
    const TRIP = 300;
    const key = 'skilling::milking';
    const HRID = '/guild_skilling/milking';

    const message = (party) => {
        const payload = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
        payload.skilling.parties[HRID] = { ...milking, ...party };
        return { guild: { id: 'g-own', currentTrialsData: JSON.stringify(payload) } };
    };
    const hear = (data, serverAt) => {
        vi.setSystemTime(serverAt + SKEW + TRIP);
        guildTrials._noteCurrentTrials(data);
    };
    const tile = () => ({
        name: 'Milking',
        kind: 'skilling',
        level: 170,
        tier: 7,
        samples: [],
        tiers: [],
        pointsByTier: {},
        tierSeenAt: {},
    });
    const record = () => ({ weekStart: 0, tiles: { [key]: tile() } });
    let savedWeek = null;
    const file = (held) => guildTrials._recordServerTiers(held, Date.now());

    beforeEach(() => {
        vi.useFakeTimers();
        guildTrials.currentTrials = null;
        guildTrials.serverTierClears = null;
        guildTrials.serverClockOffsetMs = null;
        guildTrials.socketPhase = null;
        guildTrials.signupLevelMap = null;
        game.characterData = { guild: { id: 'g-own' } };
        savedWeek = game.currentWeek;
        game.currentWeek = 'W1';
        game.members = [];
    });

    afterEach(() => {
        vi.useRealTimers();
        game.characterData = null;
        game.currentWeek = savedWeek;
        game.members = [];
        guildTrials.signupLevelMap = null;
    });

    /** A party running at tier 7, then the same party finished at `tier` when the message is heard at `serverAt` */
    const runThenFinish = ({ tier = 8, serverAt, lastRunningAt = serverAt - 5 * 60_000 }) => {
        hear(message({}), newestStamp);
        let running = file(record());
        // The reading that last showed the party running: a payload a few minutes before the end
        hear(message({ tierStartedAtMs: newestStamp, highestTierReachedAtMs: newestStamp }), lastRunningAt);
        running = file(running);
        hear(
            message({
                highestTier: tier,
                done: true,
                tierStartedAtMs: serverAt,
                highestTierReachedAtMs: serverAt,
                budgetRemainingMs: Math.max(0, deadline - serverAt),
            }),
            serverAt
        );
        return file(running);
    };

    test('a party seen going from running to done at its deadline ended on the clock', () => {
        const done = runThenFinish({ serverAt: deadline });
        expect(done.tiles[key]).toMatchObject({ serverDone: true, endReason: 'clock' });
        expect(done.tiles[key].endedAt).toBe(deadline + SKEW + TRIP);
    });

    describe('the message that flips the kind to completed', () => {
        // As the live payload ends a trial that ran to the clock: every party goes done in the same message that
        // turns `skilling.status` to "completed", with its end fraction (0.6471 is the card's "+64%")
        const completedMessage = (party) => {
            const payload = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
            payload.skilling.status = 'completed';
            payload.skilling.parties[HRID] = { ...milking, ...party };
            return { guild: { id: 'g-own', currentTrialsData: JSON.stringify(payload) } };
        };
        const finalParty = {
            highestTier: 8,
            done: true,
            nextTierProgress: 0.6471,
            tierStartedAtMs: deadline - 10 * 60_000,
            highestTierReachedAtMs: deadline - 10 * 60_000,
            budgetRemainingMs: 0,
        };
        const watchedToTheEnd = (base = record()) => {
            hear(message({}), newestStamp);
            let running = file(base);
            hear(message({ tierStartedAtMs: newestStamp, highestTierReachedAtMs: newestStamp }), deadline - 5 * 60_000);
            running = file(running);
            hear(completedMessage(finalParty), deadline);
            return { running, done: file(running) };
        };

        test('states the party done, its final tier, its end and its end percent', () => {
            const { done } = watchedToTheEnd();
            expect(done.tiles[key]).toMatchObject({
                serverTier: 8,
                serverDone: true,
                endReason: 'clock',
                serverProgress: { tier: 8, pct: 64, at: deadline + SKEW + TRIP },
            });
        });

        test('a running party’s fraction is never kept', () => {
            hear(message({ nextTierProgress: 0.7 }), newestStamp);
            const running = file(record());
            expect(running.tiles[key].serverDone).toBe(false);
            expect(running.tiles[key]).not.toHaveProperty('serverProgress');
        });

        test('a card already read Completed takes only the end percent', () => {
            hear(message({}), newestStamp);
            const running = file(record());
            const carded = { ...running, tiles: { [key]: { ...running.tiles[key], completed: true } } };
            hear(completedMessage(finalParty), deadline);
            const done = file(carded);
            expect(done.tiles[key]).toEqual({
                ...carded.tiles[key],
                serverProgress: { tier: 8, pct: 64, at: deadline + SKEW + TRIP },
            });
        });

        test('a completed payload with no fresh statement on the tile writes nothing', () => {
            hear(completedMessage(finalParty), deadline);
            const untouched = record();
            expect(file(untouched)).toBe(untouched);
        });
    });

    test('a party seen finishing with the clock still running stopped early, the cause not stated', () => {
        const done = runThenFinish({ serverAt: deadline - 20 * 60_000 });
        expect(done.tiles[key].endReason).toBe('early');
        expect(done.tiles[key].endedAt).toBe(deadline - 20 * 60_000 + SKEW + TRIP);
    });

    test('a party first seen already done states no end at all: never guessed', () => {
        hear(message({ highestTier: 9, done: true }), deadline);
        const done = file(record());
        expect(done.tiles[key]).toMatchObject({ serverTier: 9, serverDone: true });
        expect(done.tiles[key].endedAt).toBeUndefined();
        expect(done.tiles[key].endReason).toBeUndefined();
    });

    test('a party last seen running hours before it is seen done states no end and no reason: unknown, never guessed', () => {
        // Wiped at minute 20, tab closed, game reopened two hours later: the reload is not the end
        const done = runThenFinish({ serverAt: deadline + 2 * 3_600_000, lastRunningAt: deadline - 40 * 60_000 });
        expect(done.tiles[key]).toMatchObject({ serverDone: true });
        expect(done.tiles[key].endedAt).toBeUndefined();
        expect(done.tiles[key].endReason).toBeUndefined();
    });

    test('a running reading just past the window is stale, and just inside it counts', () => {
        const stale = runThenFinish({ serverAt: deadline, lastRunningAt: deadline - 16 * 60_000 });
        expect(stale.tiles[key].endedAt).toBeUndefined();
        const fresh = runThenFinish({ serverAt: deadline, lastRunningAt: deadline - 14 * 60_000 });
        expect(fresh.tiles[key].endReason).toBe('clock');
    });

    test('the top tier banked and the party done is the ladder, ended at the final clear', () => {
        hear(message({}), newestStamp);
        const running = file(record());
        const at = deadline - 15 * 60_000;
        hear(message({ highestTier: 21, done: true, tierStartedAtMs: at, highestTierReachedAtMs: at }), at);
        const done = file(running);
        expect(done.tiles[key]).toMatchObject({ endReason: 'ladder', endedAt: at + SKEW + TRIP });
    });

    test('the end is stated once: a later message does not move it', () => {
        const done = runThenFinish({ serverAt: deadline });
        const first = done.tiles[key].endedAt;
        hear(
            message({ highestTier: 8, done: true, tierStartedAtMs: deadline, highestTierReachedAtMs: deadline }),
            deadline + 90_000
        );
        expect(file(done).tiles[key].endedAt).toBe(first);
    });

    describe('sign-up levels', () => {
        const SIGNUPS = {
            1001: { combatLevel: 140, skillingTrialLevel: 150 },
            1002: { combatLevel: 120, skillingTrialLevel: 95 },
            1003: { combatLevel: 130, skillingTrialLevel: 110 },
        };
        const roster = () => {
            game.members = [
                { characterID: 1001, signedUpSkillingTrialHrid: HRID, signupWeekStartAt: 'W1' },
                { characterID: 1002, signedUpSkillingTrialHrid: '/guild_skilling/alchemy', signupWeekStartAt: 'W1' },
                { characterID: 1003, signedUpSkillingTrialHrid: HRID, signupWeekStartAt: 'W0' },
            ];
        };
        const learn = (map = SIGNUPS) =>
            guildTrials._noteSignupLevels('guild_characters_updated', {
                guildCharacterMap: { 1001: { guildID: 'g-own' } },
                guildTrialSignupLevelMap: map,
            });

        test('the levels of the members signed up to this trial this week, and no one else', () => {
            roster();
            learn();
            hear(message({}), newestStamp);
            const tileOut = file(record()).tiles[key];
            expect(tileOut.signupLevels).toEqual({ 1001: 150 });
            expect(tileOut.signupLevelsAt).toBe(Date.now());
        });

        test('a combat trial reads the combat level', () => {
            game.members = [
                { characterID: 1001, signedUpCombatTrialHrid: '/guild_combat/badger', signupWeekStartAt: 'W1' },
            ];
            learn();
            expect(guildTrials._signupLevelsFor('/guild_combat/badger', 'combat', 'g-own')).toEqual({ 1001: 140 });
        });

        test('unknown is not empty: no map or no roster stores nothing, a loaded empty sheet stores {}', () => {
            hear(message({}), newestStamp);
            // No map ever seen
            expect(file(record()).tiles[key].signupLevels).toBeUndefined();
            // A map but no roster
            learn();
            expect(guildTrials._signupLevelsFor(HRID, 'skilling', 'g-own')).toBeNull();
            expect(file(record()).tiles[key].signupLevels).toBeUndefined();
            // Both loaded, nobody on this trial
            game.members = [
                { characterID: 1002, signedUpSkillingTrialHrid: '/guild_skilling/alchemy', signupWeekStartAt: 'W1' },
            ];
            expect(file(record()).tiles[key].signupLevels).toEqual({});
        });

        test('an empty first reading is replaced by the first non-empty one, which is then kept', () => {
            hear(message({}), newestStamp);
            game.members = [
                { characterID: 1002, signedUpSkillingTrialHrid: '/guild_skilling/alchemy', signupWeekStartAt: 'W1' },
            ];
            learn();
            const empty = file(record());
            expect(empty.tiles[key].signupLevels).toEqual({});
            roster();
            const filled = file(empty);
            expect(filled.tiles[key].signupLevels).toEqual({ 1001: 150 });
            learn({ 1001: { skillingTrialLevel: 151 } });
            expect(file(filled)).toBe(filled);
        });

        test('another guild’s levels are not held, and a held map is dropped for a guild that is not its own', () => {
            roster();
            guildTrials._noteSignupLevels('guild_characters_updated', {
                guildCharacterMap: { 1001: { guildID: 'g-other' } },
                guildTrialSignupLevelMap: SIGNUPS,
            });
            expect(guildTrials.signupLevelMap).toBeNull();
            learn();
            expect(guildTrials._signupLevelsFor(HRID, 'skilling', 'g-other')).toBeNull();
        });

        test('one member’s sign-up is merged only into a map already held', () => {
            const signup = { characterId: 1001, trialSignupLevels: { combatLevel: 141, skillingTrialLevel: 152 } };
            guildTrials._noteSignupLevels('guild_trial_signup_updated', signup);
            expect(guildTrials.signupLevelMap).toBeNull();
            learn();
            guildTrials._noteSignupLevels('guild_trial_signup_updated', signup);
            expect(guildTrials.signupLevelMap.map[1001]).toMatchObject({ skillingTrialLevel: 152 });
            expect(guildTrials.signupLevelMap.map[1002]).toMatchObject({ skillingTrialLevel: 95 });
        });

        test('the map is dropped on a character switch', () => {
            learn();
            // A switch resets much more than the map; put it all back for the tests after this one
            const fields = [
                'record',
                'guildName',
                'socketGuildName',
                'characterId',
                'adopting',
                'lastRecordSaveAt',
                'recordUnread',
                'awaitingCharacter',
                'currentTrials',
                'serverTierClears',
                'socketPhase',
            ];
            const saved = Object.fromEntries(fields.map((field) => [field, guildTrials[field]]));
            try {
                guildTrials._forgetCharacter(777);
                expect(guildTrials.signupLevelMap).toBeNull();
            } finally {
                Object.assign(guildTrials, saved);
            }
        });
    });
});

describe('a mates’ trial timed from the guild payload', () => {
    // The live payload, as sent, and the same party's later messages: each one
    // states only the tier banked now and when it banked, on the server's clock
    const base = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
    const milking = base.skilling.parties['/guild_skilling/milking'];
    const newestStamp = base.skilling.parties['/guild_skilling/alchemy'].highestTierReachedAtMs;
    // The client runs five seconds ahead of the server, and the trip is 300 ms
    const SKEW = 5_000;
    const TRIP = 300;

    const later = (tier, bankedAt) => {
        const payload = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
        payload.skilling.parties['/guild_skilling/milking'] = {
            ...milking,
            highestTier: tier,
            tierStartedAtMs: bankedAt,
            highestTierReachedAtMs: bankedAt,
            budgetRemainingMs: milking.budgetRemainingMs - (bankedAt - milking.tierStartedAtMs),
        };
        return { guild: { currentTrialsData: JSON.stringify(payload) } };
    };
    const t8 = milking.tierStartedAtMs + 45_000;
    const t9 = t8 + 50_000;

    /** A Trials-tab card seen once, badged T7, before the panel was shut */
    const milkingTile = () => ({
        name: 'Milking',
        kind: 'skilling',
        level: 170,
        tier: 7,
        samples: [],
        tiers: [],
        pointsByTier: {},
        tierSeenAt: {},
        tierReadAt: milking.tierStartedAtMs + 1_000,
    });

    const hear = (message, serverAt) => {
        vi.setSystemTime(serverAt + SKEW + TRIP);
        guildTrials._noteCurrentTrials(message);
    };

    beforeEach(() => {
        guildTrials.currentTrials = null;
        guildTrials.serverTierClears = null;
        guildTrials.serverClockOffsetMs = null;
        guildTrials.socketPhase = null;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('clears heard with the panel shut are on the record the moment it opens', () => {
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        hear(later(8, t8), t8);
        hear(later(9, t9), t9);

        const key = 'skilling::milking';
        const now = t9 + SKEW + 20_000;
        const record = guildTrials._recordServerTiers({ weekStart: 0, tiles: { [key]: milkingTile() } }, now);
        const tile = record.tiles[key];

        // Each tier at the server's own bank time, moved onto this clock by the
        // bound the messages give: the skew plus the trip, never later than that
        expect(tile.tierSeenAt).toEqual({
            7: milking.highestTierReachedAtMs + SKEW + TRIP,
            8: t8 + SKEW + TRIP,
            9: t9 + SKEW + TRIP,
        });
        expect(tile).toMatchObject({ serverTier: 9, serverDone: false });

        // The tier and the banked count come off the payload, not the stale badge
        const analysis = analyseTrial(tile, { phase: 'live', participants: 12, timeLeftMs: 50 * 60_000, now });
        expect(analysis).toMatchObject({ tier: 10, tierSource: 'server', tiersClearedSoFar: 9 });

        const timing = tierTimingForecast(tile, {
            kind: 'skilling',
            participants: 12,
            timeLeftMs: 50 * 60_000,
            now,
            bankedTiers: analysis.tiersClearedSoFar,
        });
        expect(timing.measured).toBe(3);
        expect(timing.currentTier).toBe(10);
        expect(timing.etaMsToNextTier).toBeGreaterThan(0);
        expect(timing.expectedTier).toBeGreaterThan(10);

        const html = renderTrialBlock(analysis, 12, undefined, {
            participating: false,
            phase: 'live',
            looseForecast: timing,
            forecast: tierTimingAsForecast(timing),
        });
        expect(html).toContain('Next tier in');
        expect(html).toContain('Expected');
        expect(html).not.toContain('needs two tier clears');
    });

    test('serverTierAt is when the party banked, not when a message about another party arrived', () => {
        // Live, all four parties carried the last message's receipt although
        // each banked at a different instant (Cooking's T17 186 s earlier)
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        const key = 'skilling::milking';
        const now = newestStamp + SKEW + 20_000;
        const once = guildTrials._recordServerTiers({ weekStart: 0, tiles: { [key]: milkingTile() } }, now);
        const stamp = milking.highestTierReachedAtMs + SKEW + TRIP;
        expect(once.tiles[key]).toMatchObject({ serverTier: 7, serverTierAt: stamp });
        expect(once.tiles[key].serverTierAt).toBe(once.tiles[key].tierSeenAt[7]);

        // Alchemy banks again; Milking's statement is unchanged and its tile is not rewritten
        // (Alchemy's own tile, started off the payload, is)
        const alchemy = base.skilling.parties['/guild_skilling/alchemy'];
        const payload = JSON.parse(CURRENT_TRIALS_DATA_SKILLING);
        payload.skilling.parties['/guild_skilling/alchemy'] = {
            ...alchemy,
            highestTier: 7,
            tierStartedAtMs: newestStamp + 60_000,
            highestTierReachedAtMs: newestStamp + 60_000,
        };
        hear({ guild: { currentTrialsData: JSON.stringify(payload) } }, newestStamp + 60_000);
        const twice = guildTrials._recordServerTiers(once, now + 60_000);
        expect(twice.tiles[key]).toBe(once.tiles[key]);
        expect(twice.tiles['skilling::alchemy']).toMatchObject({ serverTier: 7 });
        // …and a third pass with nothing new writes nothing at all
        expect(guildTrials._recordServerTiers(twice, now + 61_000)).toBe(twice);
    });

    test('without the payload the same card is still measuring', () => {
        // Today's behaviour, and the one this replaces: a badge seen once says
        // nothing about when its tier banked
        const now = t9 + SKEW + 20_000;
        const timing = tierTimingForecast(milkingTile(), { kind: 'skilling', timeLeftMs: 50 * 60_000, now });
        expect(timing.measured).toBe(0);
        expect(analyseTrial(milkingTile(), { phase: 'live', now }).tiersClearedSoFar).toBeLessThan(9);
    });

    test('the payout paces a mates’ trial off its clears, whichever tab is open', () => {
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        hear(later(8, t8), t8);
        hear(later(9, t9), t9);
        const now = t9 + SKEW + 20_000;
        vi.setSystemTime(now);

        guildTrials.record = guildTrials._recordServerTiers(
            { weekStart: 0, tiles: { 'skilling::milking': milkingTile() } },
            now
        );
        const analysisFor = (_key, record, participants, phase) =>
            analyseTrial(record, { participants, phase, timeLeftMs: 50 * 60_000, now });

        const [trial] = guildTrials._payoutTrials({ phase: null }, {}, analysisFor, now);
        expect(trial.banked).toBe(9);
        expect(trial.projected).toBeGreaterThan(9);

        // Fifty minutes walks this pace off the top of the ladder, with no tier
        // left to be part-way into. Three leave it part-way up, and that
        // progress is paid; it was always recorded as none for a trial with no bar
        expect(trial.projected).toBe(21);
        expect(trial.partialFraction).toBe(0);
        const shortly = (_key, record, participants, phase) =>
            analyseTrial(record, { participants, phase, timeLeftMs: 3 * 60_000, now });
        const [partway] = guildTrials._payoutTrials({ phase: null }, {}, shortly, now);
        expect(partway.projected).toBeLessThan(21);
        expect(partway.partialFraction).toBeGreaterThan(0);
        expect(partway.partialFraction).toBeLessThan(1);
    });

    test('a page showing the trial live outranks an older payload that says it is not running', () => {
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        hear(later(8, t8), t8);
        hear(later(9, t9), t9);
        const now = t9 + SKEW + 20_000;
        vi.setSystemTime(now);
        guildTrials.record = guildTrials._recordServerTiers(
            { weekStart: 0, tiles: { 'skilling::milking': milkingTile() } },
            now
        );
        const analysisFor = (_key, record, participants, phase) =>
            analyseTrial(record, { participants, phase, timeLeftMs: 50 * 60_000, now });
        const phaseFor = vi.spyOn(guildTrials, '_phaseFor').mockReturnValue('live');
        const running = vi.spyOn(guildTrials, '_trialRunning').mockReturnValue(false);
        try {
            const [trial] = guildTrials._payoutTrials({ phase: 'live' }, {}, analysisFor, now);
            expect(trial.projected).toBeGreaterThan(trial.banked);
        } finally {
            phaseFor.mockRestore();
            running.mockRestore();
        }
    });

    test('with no countdown on the page, the payout paces a mates’ trial on its payload deadline', () => {
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        hear(later(8, t8), t8);
        hear(later(9, t9), t9);
        const now = t9 + SKEW + 20_000;
        vi.setSystemTime(now);

        guildTrials.record = guildTrials._recordServerTiers(
            { weekStart: 0, tiles: { 'skilling::milking': milkingTile() } },
            now
        );
        // The Trials tab drew no parseable clock
        const noClock = (_key, record, participants, phase) =>
            analyseTrial(record, { participants, phase, timeLeftMs: null, now });
        expect(guildTrials._trialBudgetMs('skilling', now, 'Milking')).toBeGreaterThan(0);

        const [trial] = guildTrials._payoutTrials({ phase: null }, {}, noClock, now);
        expect(trial.banked).toBe(9);
        expect(trial.projected).toBeGreaterThan(9);
    });

    test('a combat party the card cannot be matched to writes nothing on it, and gets a tile of its own', () => {
        // Keyed `/guild_combat/<boss>` on the wire, as the skilling parties are
        // keyed by skill: another boss's party is not this card's
        vi.setSystemTime(newestStamp + SKEW);
        guildTrials._noteCurrentTrials({
            guild: {
                currentTrialsData: JSON.stringify({
                    skilling: { status: '', parties: null },
                    combat: {
                        status: 'in_progress',
                        parties: {
                            '/guild_combat/chameleon': { highestTier: 4, tierStartedAtMs: newestStamp, done: false },
                        },
                    },
                }),
            },
        });
        const badger = { name: 'Trial Badger', kind: 'combat' };
        const record = { weekStart: 0, tiles: { 'combat::trial badger': badger } };
        const next = guildTrials._recordServerTiers(record, newestStamp + SKEW);
        expect(next.tiles['combat::trial badger']).toBe(badger);
        expect(next.tiles['combat::trial chameleon']).toMatchObject({
            name: 'Trial Chameleon',
            kind: 'combat',
            serverTier: 4,
            samples: [],
        });
    });

    test('a combat party is written onto its card through the boss key', () => {
        // "Trial Badger" ↔ `/guild_combat/badger`, "Trial Swarm" ↔ `/guild_combat/swarm`
        const party = (highestTier, at) => ({
            highestTier,
            budgetRemainingMs: 1_800_000,
            tierStartedAtMs: at,
            highestTierReachedAtMs: at,
            done: false,
        });
        vi.setSystemTime(newestStamp + SKEW);
        guildTrials._noteCurrentTrials({
            guild: {
                currentTrialsData: JSON.stringify({
                    skilling: { status: '', parties: null },
                    combat: {
                        status: 'in_progress',
                        parties: {
                            '/guild_combat/badger': party(4, newestStamp - 30_000),
                            '/guild_combat/swarm': party(6, newestStamp),
                        },
                    },
                }),
            },
        });
        const record = guildTrials._recordServerTiers(
            {
                weekStart: 0,
                tiles: {
                    'combat::trial badger': { name: 'Trial Badger', kind: 'combat' },
                    'combat::trial swarm': { name: 'Trial Swarm', kind: 'combat' },
                },
            },
            newestStamp + SKEW
        );
        expect(record.tiles['combat::trial badger']).toMatchObject({
            serverTier: 4,
            serverTierAt: newestStamp - 30_000 + SKEW,
        });
        expect(record.tiles['combat::trial swarm']).toMatchObject({ serverTier: 6, serverTierAt: newestStamp + SKEW });
    });

    test('a payload older than a trial’s hour writes nothing', () => {
        hear({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } }, newestStamp);
        const record = { weekStart: 0, tiles: { 'skilling::milking': milkingTile() } };
        expect(guildTrials._recordServerTiers(record, newestStamp + SKEW + 61 * 60_000)).toBe(record);
    });
});

describe('the game’s list of the cycle’s trials is saved with the record', () => {
    // The live mid-hour payload, as the guild object carries it (it names its guild)
    const stamp =
        JSON.parse(CURRENT_TRIALS_DATA_SKILLING).skilling.parties['/guild_skilling/alchemy'].highestTierReachedAtMs;
    const SKEW = 5_000;
    const TRIP = 300;
    const message = (guild = { id: 'g1', name: 'SuperMoo' }) => ({
        guild: { ...guild, currentTrialsData: CURRENT_TRIALS_DATA_SKILLING },
    });
    // The game's draw as it sits beside `guild` on a message
    const drawOf = (...trials) => ({
        guildWeeklyTrialSet: { skillHrids: trials.map((trial) => `/guild_skilling/${trial}`), combatHrids: [] },
    });
    const THIS_DRAW = drawOf('alchemy', 'brewing', 'cooking', 'milking');
    // The running hour with only two parties named so far
    const twoParties = JSON.stringify({
        skilling: {
            status: 'in_progress',
            parties: Object.fromEntries(
                ['alchemy', 'brewing'].map((trial) => [
                    `/guild_skilling/${trial}`,
                    JSON.parse(CURRENT_TRIALS_DATA_SKILLING).skilling.parties[`/guild_skilling/${trial}`],
                ])
            ),
        },
        combat: { status: '', parties: null },
    });
    const partial = (extra = {}) => ({
        guild: { id: 'g1', name: 'SuperMoo', currentTrialsData: twoParties },
        ...extra,
    });
    // The cycle before, heard to its end: its finished parties, beside the draw that was then stated
    const lastCycleParty = {
        highestTier: 8,
        budgetRemainingMs: 0,
        tierStartedAtMs: stamp - 7 * 86_400_000,
        done: true,
    };
    const lastCycle = (...trials) => ({
        guild: {
            id: 'g1',
            name: 'SuperMoo',
            currentTrialsData: JSON.stringify({
                skilling: {
                    status: 'completed',
                    parties: Object.fromEntries(trials.map((trial) => [`/guild_skilling/${trial}`, lastCycleParty])),
                },
                combat: { status: '', parties: null },
            }),
        },
        ...drawOf(...trials, 'crafting'),
    });
    const filedList = () => guildTrials._recordServerTiers(weekRecord(), Date.now()).scheduled;
    const weekRecord = (extra = {}) => ({
        weekStart: trialWeekStart(stamp + SKEW + TRIP),
        tiles: {},
        guildId: 'g1',
        guildName: 'SuperMoo',
        ...extra,
    });

    beforeEach(() => {
        guildTrials.currentTrials = null;
        guildTrials.serverTierClears = null;
        guildTrials.serverClockOffsetMs = null;
        guildTrials.socketPhase = null;
        vi.setSystemTime(stamp + SKEW + TRIP);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('a running hour heard cold, with no draw or an unproven one, files no list', () => {
        // Loaded mid-hour: nothing in this session says whether the draw is this cycle's or the last one's
        guildTrials._noteCurrentTrials(message());
        expect(filedList()).toBeUndefined();
        guildTrials._noteCurrentTrials({ ...message(), ...THIS_DRAW });
        expect(filedList()).toBeUndefined();
    });

    test('a running hour after the last cycle’s end is filed with every drawn trial, combat left unknown', () => {
        guildTrials._noteCurrentTrials(lastCycle('woodcutting', 'foraging'));
        guildTrials._noteCurrentTrials(partial(THIS_DRAW));
        const scheduled = filedList();

        expect(scheduled.skilling.trials).toEqual(['alchemy', 'brewing', 'cooking', 'milking']);
        expect(scheduled).not.toHaveProperty('combat');
    });

    test('hearing the same payload again leaves the list as it was, so it is not rewritten', () => {
        guildTrials._noteCurrentTrials(lastCycle('woodcutting', 'foraging'));
        guildTrials._noteCurrentTrials(partial(THIS_DRAW));
        const once = guildTrials._recordServerTiers(weekRecord(), Date.now());
        vi.setSystemTime(Date.now() + 20_000);
        guildTrials._noteCurrentTrials(partial(THIS_DRAW));
        const twice = guildTrials._recordServerTiers(once, Date.now());
        expect(twice.scheduled).toBe(once.scheduled);
        // …and a later message with more parties named is still this cycle's, as the baseline is held
        guildTrials._noteCurrentTrials({ ...message(), ...THIS_DRAW });
        expect(guildTrials._recordServerTiers(once, Date.now()).scheduled.skilling.trials).toEqual([
            'alchemy',
            'brewing',
            'cooking',
            'milking',
        ]);
    });

    test('a running hour with no draw on its messages files no list, whatever came before', () => {
        guildTrials._noteCurrentTrials(lastCycle('woodcutting', 'foraging'));
        guildTrials._noteCurrentTrials(partial());
        expect(filedList()).toBeUndefined();
    });

    test('a stale draw that covers the parties by chance files no list: it could omit a trial that ran', () => {
        // The server still states last cycle's draw, which holds Alchemy and Brewing, the two parties named so far
        guildTrials._noteCurrentTrials(lastCycle('alchemy', 'brewing'));
        guildTrials._noteCurrentTrials(partial(drawOf('alchemy', 'brewing', 'crafting')));
        expect(filedList()).toBeUndefined();
    });

    test('a stale draw that does not cover the parties files no list', () => {
        guildTrials._noteCurrentTrials(lastCycle('woodcutting', 'foraging'));
        guildTrials._noteCurrentTrials(partial(drawOf('woodcutting', 'foraging', 'crafting', 'tailoring')));
        expect(filedList()).toBeUndefined();
    });

    test('what this session heard of another guild’s last cycle is no baseline for this one', () => {
        guildTrials._noteCurrentTrials({
            ...lastCycle('woodcutting', 'foraging'),
            guild: { ...lastCycle('woodcutting', 'foraging').guild, id: 'g2', name: 'Elsewhere' },
        });
        guildTrials._noteCurrentTrials(partial(THIS_DRAW));
        expect(filedList()).toBeUndefined();
    });

    test('a payload sent for another guild is never filed under this one', () => {
        guildTrials._noteCurrentTrials(message({ id: 'g2', name: 'Elsewhere' }));
        expect(guildTrials._recordServerTiers(weekRecord(), Date.now())).not.toHaveProperty('scheduled');
    });

    test('a payload that states no guild is not attributed to one', () => {
        guildTrials._noteCurrentTrials({ guild: { currentTrialsData: CURRENT_TRIALS_DATA_SKILLING } });
        expect(guildTrials._recordServerTiers(weekRecord(), Date.now())).not.toHaveProperty('scheduled');
    });

    test('a record of another week takes nothing from this week’s payload', () => {
        guildTrials._noteCurrentTrials(message());
        const record = weekRecord({ weekStart: trialWeekStart(stamp) - 7 * 24 * 60 * 60 * 1000 });
        expect(guildTrials._recordServerTiers(record, Date.now())).not.toHaveProperty('scheduled');
    });

    test('the game’s draw joins the running hour’s list: a trial it names with no party yet is not "did not run"', () => {
        // The wire fixture's draw: Alchemy, Brewing, Foraging and Woodcutting, Jellyfish and Swarm
        const { guildWeeklyTrialSet } = buildGuildUpdated();
        guildTrials._noteCurrentTrials(lastCycle('cooking', 'milking'));
        guildTrials._noteCurrentTrials({ ...partial(), guildWeeklyTrialSet });

        expect(filedList().skilling.trials).toEqual(['alchemy', 'brewing', 'foraging', 'woodcutting']);
        expect(filedList()).not.toHaveProperty('combat');
    });

    test('a draw on a message that names another guild is never filed under this one', () => {
        const { guildWeeklyTrialSet } = buildGuildUpdated();
        guildTrials._noteCurrentTrials({ ...message({ id: 'g2', name: 'Elsewhere' }), guildWeeklyTrialSet });
        expect(guildTrials._recordServerTiers(weekRecord(), Date.now())).not.toHaveProperty('scheduled');
    });

    describe('the last hour of a cycle running past the rollover', () => {
        const NEXT_WEEK = trialWeekStart(stamp + 8 * 24 * 60 * 60 * 1000);
        const party = (started, remaining) => ({
            highestTier: 3,
            budgetRemainingMs: remaining,
            tierStartedAtMs: started,
            highestTierReachedAtMs: started,
            nextTierProgress: 0.5,
            done: false,
        });
        // The hour began 20 minutes before the new week; the message lands a minute into it
        const payload = JSON.stringify({
            skilling: {
                status: 'in_progress',
                parties: {
                    '/guild_skilling/alchemy': party(NEXT_WEEK + 60_000, 39 * 60_000),
                    '/guild_skilling/brewing': party(NEXT_WEEK + 60_000, 39 * 60_000),
                },
            },
            combat: { status: '', parties: null },
        });
        const straddle = (scheduled) => ({
            weekStart: NEXT_WEEK,
            tiles: {},
            guildId: 'g1',
            guildName: 'SuperMoo',
            history: [
                {
                    archivedAt: NEXT_WEEK,
                    reason: WEEK_ROLLOVER_REASON,
                    weekStart: NEXT_WEEK - 7 * 24 * 60 * 60 * 1000,
                    tiles: {},
                    ...(scheduled ? { scheduled } : {}),
                },
            ],
        });

        const heard = () => ({
            guild: { id: 'g1', name: 'SuperMoo', currentTrialsData: payload },
            ...drawOf('alchemy', 'brewing', 'foraging', 'woodcutting'),
        });

        beforeEach(() => {
            vi.setSystemTime(NEXT_WEEK + 60_000 + TRIP);
            guildTrials._noteCurrentTrials(lastCycle('cooking', 'milking'));
            guildTrials._noteCurrentTrials(heard());
        });

        test('files the list into the week it began in, and hearing the same payload again writes nothing', () => {
            const first = guildTrials._fileIntoPayloadWeek(straddle(null), Date.now());
            expect(first.history[0].scheduled.skilling.trials).toEqual([
                'alchemy',
                'brewing',
                'foraging',
                'woodcutting',
            ]);

            vi.setSystemTime(Date.now() + 20_000);
            guildTrials._noteCurrentTrials(heard());
            expect(guildTrials._fileIntoPayloadWeek(first, Date.now())).toBe(first);
        });

        test('a list the archive already holds is not written again', () => {
            const held = guildTrials._fileIntoPayloadWeek(straddle(null), Date.now());
            const again = guildTrials._fileIntoPayloadWeek(straddle(held.history[0].scheduled), Date.now());
            // The tiles the payload starts are new to this copy and are written once; the list is not
            expect(again.history[0].scheduled).toEqual(held.history[0].scheduled);
            expect(guildTrials._fileIntoPayloadWeek(again, Date.now())).toBe(again);
        });

        test('on the test server the rollover kept the cycle on the record, so the payload is filed there', () => {
            game.testServer = true;
            try {
                const carried = { ...straddle(null), history: [] };
                const filed = guildTrials._fileIntoPayloadWeek(carried, Date.now());
                expect(Object.keys(filed.tiles).sort()).toEqual(['skilling::alchemy', 'skilling::brewing']);
                expect(filed.history).toEqual([]);
            } finally {
                game.testServer = false;
            }
        });
    });
});

describe('a week with more than one cycle in it', () => {
    const cycleRecord = async () => {
        const CLEARS = await import('./guild-trial-tier-clears.fixture.js');
        return {
            CLEARS,
            record: {
                weekStart: trialWeekStart(CLEARS.CAPTURED_AT),
                tiles: {
                    'skilling::cooking': {
                        name: 'Cooking',
                        kind: 'skilling',
                        ...CLEARS.TILES.cooking,
                        tier: 20,
                        completed: true,
                        pointsByTier: { 20: 2_880 },
                        tierReadAt: CLEARS.TILES.cooking.tierSeenAt[20] + 5_000,
                    },
                    'skilling::milking': { name: 'Milking', kind: 'skilling', ...CLEARS.TILES.milking },
                },
                history: [],
            },
        };
    };
    const hold = (CLEARS, record) => {
        guildTrials.record = record;
        guildTrials.serverClockOffsetMs = CLEARS.SERVER_CLOCK_OFFSET_MS;
        guildTrials.currentTrials = {
            ...parseCurrentTrialsData(
                JSON.stringify({
                    skilling: { status: 'in_progress', parties: CLEARS.LAST_PAYLOAD_PARTIES },
                    combat: { status: '', parties: null },
                })
            ),
            at: CLEARS.LAST_GUILD_UPDATED_AT,
        };
    };

    afterEach(() => {
        game.testServer = false;
        guildTrials.currentTrials = null;
        guildTrials.serverClockOffsetMs = null;
    });

    test('live keeps the week’s record as it is', async () => {
        const { CLEARS, record } = await cycleRecord();
        hold(CLEARS, record);
        guildTrials._archiveEarlierCycles(CLEARS.CAPTURED_AT);
        expect(guildTrials.record).toBe(record);
    });

    test('the archived cycle keeps its attribution accuracy', async () => {
        game.testServer = true;
        const damage = (await import('./guild-trial-damage.js')).default;
        const summary = { 'trial badger': { measured: 1_400_000, reported: 1_900_000 } };
        damage.accuracySummary = () => summary;
        try {
            const { CLEARS, record } = await cycleRecord();
            hold(CLEARS, record);
            guildTrials._archiveEarlierCycles(CLEARS.CAPTURED_AT);
            expect(guildTrials.record.history.at(-1).accuracy).toEqual(summary);
        } finally {
            delete damage.accuracySummary;
        }
    });

    test('the test server keeps the last cycle apart from this one', async () => {
        game.testServer = true;
        const { CLEARS, record } = await cycleRecord();
        hold(CLEARS, record);
        guildTrials._archiveEarlierCycles(CLEARS.CAPTURED_AT);

        const cooking = guildTrials.record.tiles['skilling::cooking'];
        expect(cooking.completed).toBe(false);
        expect(cooking.pointsByTier).toEqual({});
        expect(Object.keys(cooking.tierSeenAt)).not.toContain('20');
        expect(guildTrials.record.history.at(-1).tiles['skilling::cooking'].completed).toBe(true);
        expect(guildTrials.record.tiles['skilling::milking']).toBe(record.tiles['skilling::milking']);

        const analysis = analyseTrial(cooking, { phase: 'live', now: CLEARS.RENDERED_AT });
        expect(analysis.tiersClearedSoFar).toBe(17);
    });

    test('the archive’s as-is write lands after a pull without losing the other device’s samples (#1234)', async () => {
        game.testServer = true;
        const { CLEARS, record } = await cycleRecord();
        const key = 'guildTrials_Milky Way';
        const savedName = guildTrials.guildName;
        const savedCharacter = guildTrials.characterId;
        const savedSuppress = guildTrials._suppressSave;
        guildTrials.guildName = 'Milky Way';
        guildTrials.characterId = null;
        guildTrials._suppressSave = false;
        game.store[key] = structuredClone(record);
        hold(CLEARS, record);
        // Another device's copy, folded in by a pull while the archive's write is still queued: a sample of the
        // running cycle on a tile this tab holds, and a trial this tab never saw
        const running = CLEARS.CAPTURED_AT - 1_000;
        const other = structuredClone(record);
        other.tiles['skilling::milking'].samples = [
            ...(other.tiles['skilling::milking'].samples || []),
            { t: running, readings: [{ current: 3, max: 10 }] },
        ];
        other.tiles['skilling::brewing'] = {
            name: 'Brewing',
            kind: 'skilling',
            samples: [{ t: running, readings: [{ current: 1, max: 10 }] }],
            tiers: [],
        };
        game.beforeSet = () => {
            game.store[key] = mergeTrialRecordsOf(game.store[key], other);
        };
        const persist = vi.spyOn(guildTrials, '_persistRecord');
        try {
            guildTrials._archiveEarlierCycles(CLEARS.CAPTURED_AT);
            expect(persist).toHaveBeenCalledWith(expect.objectContaining({ overwrite: true }));
            expect(await persist.mock.results[0].value).toBe(true);

            const stored = game.store[key];
            expect(stored.tiles['skilling::brewing'].samples.map((s) => s.t)).toEqual([running]);
            expect(stored.tiles['skilling::milking'].samples.map((s) => s.t)).toContain(running);
            // This tab's archive of the earlier cycle went down with them
            expect(stored.history.at(-1).tiles['skilling::cooking'].completed).toBe(true);
        } finally {
            persist.mockRestore();
            game.beforeSet = null;
            guildTrials.guildName = savedName;
            guildTrials.characterId = savedCharacter;
            guildTrials._suppressSave = savedSuppress;
            delete game.store[key];
        }
    });

    describe('a reload between the skilling hour and the combat hour', () => {
        const HOUR = 3_600_000;
        const T0 = 1_790_000_000_000;
        const hourPayload = (kind, startedAt) => ({
            status: 'in_progress',
            parties: {
                [`/guild_${kind}/x`]: {
                    highestTier: 1,
                    tierStartedAtMs: startedAt,
                    budgetRemainingMs: HOUR,
                    highestTierReachedAtMs: startedAt,
                    done: false,
                },
            },
        });
        const holdHour = (kind, startedAt, at) => {
            guildTrials.serverClockOffsetMs = 0;
            guildTrials.currentTrials = {
                ...parseCurrentTrialsData(
                    JSON.stringify(
                        kind === 'skilling'
                            ? { skilling: hourPayload('skilling', startedAt), combat: { status: '', parties: null } }
                            : {
                                  skilling: { status: 'completed', parties: null },
                                  combat: hourPayload('combat', startedAt),
                              }
                    )
                ),
                at,
            };
        };
        const recordWith = (extra = {}) => ({
            weekStart: trialWeekStart(T0),
            tiles: {
                'combat::badger': {
                    name: 'Badger',
                    kind: 'combat',
                    samples: [{ t: T0 + 10 * 60_000, readings: [{ current: 0, max: 5 }] }],
                    tierSeenAt: {},
                },
            },
            history: [],
            ...extra,
        });
        const reload = () => {
            guildTrials.record = JSON.parse(JSON.stringify(guildTrials.record));
            guildTrials.cycleStartMs = null;
        };

        afterEach(() => {
            guildTrials.cycleStartMs = null;
        });

        test('keeps the skilling-hour combat reads in the cycle they belong to', () => {
            game.testServer = true;
            guildTrials.record = recordWith();
            holdHour('skilling', T0, T0 + 20 * 60_000);
            guildTrials._archiveEarlierCycles(T0 + 20 * 60_000);
            expect(guildTrials.record.cycleStart).toBe(T0);

            reload();
            holdHour('combat', T0 + HOUR, T0 + HOUR + 5 * 60_000);
            guildTrials._archiveEarlierCycles(T0 + HOUR + 5 * 60_000);
            expect(guildTrials.record.history).toHaveLength(0);
            expect(guildTrials.record.tiles['combat::badger'].samples).toHaveLength(1);
        });

        test('without the persisted boundary the same reload would split the cycle', () => {
            game.testServer = true;
            guildTrials.record = recordWith();
            holdHour('combat', T0 + HOUR, T0 + HOUR + 5 * 60_000);
            guildTrials._archiveEarlierCycles(T0 + HOUR + 5 * 60_000);
            expect(guildTrials.record.history).toHaveLength(1);
        });

        test('dropping a list nothing was archived with is an ordinary save, never an overwrite', () => {
            game.testServer = true;
            guildTrials.record = recordWith({
                scheduled: { combat: { trials: ['badger'], at: T0 - 24 * HOUR + HOUR } },
            });
            holdHour('skilling', T0, T0 + 20 * 60_000);
            const persist = vi.spyOn(guildTrials, '_persistRecord').mockResolvedValue(true);
            try {
                guildTrials._archiveEarlierCycles(T0 + 20 * 60_000);
                expect(guildTrials.record).not.toHaveProperty('scheduled');
                expect(guildTrials.record.history).toHaveLength(0);
                expect(persist).toHaveBeenCalledTimes(1);
                expect(persist).toHaveBeenCalledWith();
            } finally {
                persist.mockRestore();
            }
        });

        test('a genuinely new cycle still archives the last one', () => {
            game.testServer = true;
            guildTrials.record = recordWith({ cycleStart: T0 - 4 * HOUR });
            guildTrials.cycleStartMs = null;
            holdHour('skilling', T0, T0 + 20 * 60_000);
            guildTrials._archiveEarlierCycles(T0 + 20 * 60_000);
            expect(guildTrials.record.cycleStart).toBe(T0);
            // Stamped with the write so a merge can tell this correction from a stale stored value
            expect(guildTrials.record.cycleStartAt).toBe(T0 + 20 * 60_000);
            expect(guildTrials.record.history).toHaveLength(0);

            // The combat card's samples are from this cycle's skilling hour: kept.
            // A next cycle's skilling hour puts them away
            holdHour('skilling', T0 + 3 * HOUR, T0 + 3 * HOUR + 20 * 60_000);
            guildTrials._archiveEarlierCycles(T0 + 3 * HOUR + 20 * 60_000);
            expect(guildTrials.record.cycleStart).toBe(T0 + 3 * HOUR);
            expect(guildTrials.record.history).toHaveLength(1);
        });
    });
});

describe('the Trace button', () => {
    beforeEach(() => {
        game.settings.guildTrialDiagnosticTrace = true;
        game.traceStatus = null;
    });
    afterEach(() => {
        delete game.settings.guildTrialDiagnosticTrace;
        game.traceStatus = null;
    });

    test('is absent while the trace setting is off', () => {
        game.settings.guildTrialDiagnosticTrace = false;
        expect(guildTrials._controlsHTML()).not.toContain('data-action="trace"');
    });

    test('carries how good the recording is, not just what it downloads', () => {
        game.traceStatus = {
            running: true,
            traceId: 't1',
            chunkCount: 2,
            gapsOver5s: 3,
            maxGapMs: 40_000,
            startedMidFight: true,
            resumedAcrossReloads: true,
        };
        const html = guildTrials._controlsHTML();

        expect(html).toContain('data-action="trace"');
        expect(html).toContain('Recording — 2 stored chunks.');
        expect(html).toContain('3 gaps over 5s, longest 40s');
        expect(html).toContain('the opening of the tier is not in the file');
        expect(html).toContain('across a page reload');
    });

    test('says only what it downloads while nothing has been traced', () => {
        game.traceStatus = { running: false, traceId: null, chunkCount: 0, gapsOver5s: 0, maxGapMs: null };
        const html = guildTrials._controlsHTML();

        expect(html).toContain('data-action="trace"');
        expect(html).toContain('gzipped NDJSON');
        expect(html).not.toContain('stored chunk');
    });
});

describe('the Capture inputs button', () => {
    afterEach(() => {
        delete game.settings.guildTrialSim;
    });

    test('is absent while the Trial Simulator is off', () => {
        game.settings.guildTrialSim = false;
        expect(guildTrials._controlsHTML()).not.toContain('data-action="capture-inputs"');
    });

    test('is offered with the Trial Simulator', () => {
        game.settings.guildTrialSim = true;
        expect(guildTrials._controlsHTML()).toContain('data-action="capture-inputs"');
    });

    test('redraws the controls as soon as the Trial Simulator is switched', async () => {
        trialsFeature.cleanup();
        await trialsFeature.initialize();
        const render = vi.spyOn(guildTrials, '_render');
        try {
            flipSetting('guildTrialSim', true);
            expect(render).toHaveBeenCalledOnce();
        } finally {
            render.mockRestore();
            await trialsFeature.cleanup();
        }
        // The watch goes with the feature
        const after = vi.spyOn(guildTrials, '_render');
        flipSetting('guildTrialSim', false);
        expect(after).not.toHaveBeenCalled();
        after.mockRestore();
    });
});

/**
 * Both trial verbs stand in for buttons that live under the trial cards on the
 * In Progress tab — which is to say, reachable only once you have already found
 * the thing they are about. Starting a capture is the one you most want before
 * you have gone looking.
 */
describe('the trial palette verbs', () => {
    /**
     * @param {string} name - As registered
     * @returns {Object|undefined} The verb, as the palette would see it
     */
    const verb = (name) => registeredCommands().find((entry) => entry.name === name);

    beforeEach(async () => {
        resetCommands();
        game.recorder = {
            recording: false,
            activity: [],
            lifecycle: [],
            downloads: [],
            startedBy: null,
            endedBy: null,
        };
        trialsFeature.cleanup();
        resetTrialsSingleton();
        await trialsFeature.initialize();
    });

    afterEach(() => {
        trialsFeature.cleanup();
        resetCommands();
    });

    test('both are offered, as verbs', () => {
        expect(verb('Start trial capture')?.kind).toBe('verb');
        expect(verb('Export trial JSON')?.kind).toBe('verb');
    });

    test('switching the feature off takes both out of the palette', () => {
        trialsFeature.cleanup();
        expect(verb('Start trial capture')).toBeUndefined();
        expect(verb('Export trial JSON')).toBeUndefined();
    });

    test('starting a capture starts it, and marks the session manual', async () => {
        expect(await verb('Start trial capture').run()).toBe('capture started');
        expect(game.recorder.recording).toBe(true);
        // 'button' is what tells the recorder only the player stops this one
        expect(game.recorder.startedBy).toBe('button');
    });

    test('a capture already running is said so, not silently restarted', async () => {
        game.recorder.recording = true;
        game.recorder.startedBy = 'auto';

        expect(await verb('Start trial capture').run()).toBe('already recording');
        // Untouched: a restart would have thrown away what was already recorded
        expect(game.recorder.startedBy).toBe('auto');
    });

    test('exporting answers with the filename it saved under', async () => {
        game.recorder.bundle = { record: { tiles: { 1: {} }, history: [] } };
        game.recorder.downloadName = 'toolasha-trial-2026-08-30T12-00-00-000Z.json';

        expect(await verb('Export trial JSON').run()).toBe('toolasha-trial-2026-08-30T12-00-00-000Z.json');
        expect(game.recorder.downloads).toHaveLength(1);
    });

    test('an empty week is said, not handed over as a file full of nulls', async () => {
        game.recorder.bundle = { record: { tiles: {}, history: [] }, session: null };

        expect(await verb('Export trial JSON').run()).toBe('nothing recorded this week');
        expect(game.recorder.downloads).toEqual([]);
        // Still listed while it has nothing to export
        expect(verb('Export trial JSON')).toBeDefined();
    });

    test('a download that will not start is a failure, not a quiet success', async () => {
        game.recorder.bundle = { record: { tiles: { 1: {} }, history: [] } };
        game.recorder.downloadName = null;

        await expect(verb('Export trial JSON').run()).rejects.toThrow('the download could not be started');
    });
});

/**
 * The sub-modules `initialize()` starts, and whether the teardown reaches them.
 *
 * `initialize()` starts eight things that are not themselves registered
 * features. Seven of them are stood back down by `cleanup()`; `guildMemberSkills`
 * was not, and its `cleanup()` had no caller anywhere in the tree. The switch
 * path hides it — `_forgetCharacter` calls `forget()`, which empties the
 * captures but deliberately keeps the `profile_shared` listener, because the
 * roster panel may still be open. So the gap only shows on a *settings* toggle:
 * turn Guild Trials off and the tracker keeps listening and keeps filing
 * captures, while the `forget()` that kept them character-fresh is gone with
 * the feature — and every later switch files another guild's profiles under the
 * departed guild's key.
 */
describe('the sub-modules initialize() started, when the feature is switched off', () => {
    beforeEach(() => {
        trialsFeature.cleanup();
        guildMemberSkills.cleanup();
        guildMemberSkills.forget();
        resetTrialsSingleton();
        delete game.wsHandlers.profile_shared;
    });

    afterEach(() => {
        trialsFeature.cleanup();
        guildMemberSkills.cleanup();
        guildMemberSkills.forget();
        resetTrialsSingleton();
    });

    test('turning the feature off takes the member-skills profile listener with it', async () => {
        await trialsFeature.initialize();
        // The premise: without this the assertion below would pass on a tracker
        // that had simply never started
        expect(game.wsHandlers.profile_shared, 'the skills tracker never started').toBeTypeOf('function');

        trialsFeature.cleanup();

        expect(game.wsHandlers.profile_shared).toBeUndefined();
        expect(guildMemberSkills.initialized).toBe(false);
    });

    test('and the tracker still re-arms for the roster panel, which can outlive the feature', async () => {
        await trialsFeature.initialize();
        trialsFeature.cleanup();

        // `cleanup()` is a teardown, not a kill switch: `progress()` re-arms on
        // first look, which is what makes it safe for one of two callers to
        // stand the tracker down
        guildMemberSkills.progress();

        expect(game.wsHandlers.profile_shared).toBeTypeOf('function');
    });

    test('and the guild-chat alert listener goes with it too', async () => {
        // Same shape, same file: `_forgetCharacter` calls `reset()`, which drops
        // the pending start timer and keeps the chat listener, so only the
        // teardown can stop it saying "a trial has begun" for a feature that is
        // switched off.
        game.alerts.started = 0;
        game.alerts.stopped = 0;

        await trialsFeature.initialize();
        expect(game.alerts.started).toBe(1);

        trialsFeature.cleanup();

        expect(game.alerts.stopped).toBe(1);
    });

    test('tearing down a tracker that never started, or twice over, is not an error', () => {
        expect(() => guildMemberSkills.cleanup()).not.toThrow();
        expect(() => guildMemberSkills.cleanup()).not.toThrow();
        expect(game.wsHandlers.profile_shared).toBeUndefined();
    });
});

describe('a finished test-server cycle is archived when the game posts the next schedule', () => {
    const HOUR = 3_600_000;
    const MIN = 60_000;
    // The test server, 2026-11-06 (CST): the cycle ran Friday from 3 PM, the next is posted at 6 PM for Saturday 3 PM
    const FRI3 = Date.parse('2026-11-06T21:00:00Z');
    const SAT3 = FRI3 + 24 * HOUR;
    const WEEK = Date.parse('2026-11-06T00:00:00Z');
    // 6:08:30 PM, the header counting down whole minutes to Saturday 3 PM
    const NOW = FRI3 + 3 * HOUR + 8 * MIN + 30_000;
    const STATUS = {
        phase: 'scheduled',
        kind: null,
        text: 'Scheduled Sat 03:00 PM 20h 51m',
        startsInMs: (20 * 60 + 51) * MIN,
    };
    const EARLIER = 'an earlier cycle of this week';

    /** A finished tile as the record holds it at 6 PM: the card's read and the payload's statement */
    const finished = (name, kind, tier, points, endedMin) => ({
        name,
        kind,
        level: 100 + tier * 10,
        tier,
        points,
        completed: true,
        samples: [{ t: FRI3 + (kind === 'combat' ? HOUR : 0) + 20 * MIN, readings: [{ current: 10, max: 900 }] }],
        pointSamples: [{ t: FRI3 + (kind === 'combat' ? HOUR : 0) + 50 * MIN, points }],
        tiers: [{ tier, total: 900 }],
        pointsByTier: { [tier]: points },
        tierSeenAt: { [tier]: FRI3 + endedMin * MIN - 5 * MIN },
        // Re-read at 6 PM off the old cards, as the live record had it
        tierReadAt: FRI3 + 3 * HOUR,
        serverTier: tier,
        serverTierAt: FRI3 + endedMin * MIN - 5 * MIN,
        serverDone: true,
        serverPoints: points,
        endedAt: FRI3 + endedMin * MIN,
        ...(tier < 21 ? { serverProgress: { tier, pct: 41, at: FRI3 + endedMin * MIN } } : {}),
    });
    const fridayTiles = () => ({
        'skilling::foraging': finished('Foraging', 'skilling', 19, 2689, 60),
        'skilling::crafting': finished('Crafting', 'skilling', 18, 2500, 60),
        'skilling::tailoring': finished('Tailoring', 'skilling', 18, 2480, 60),
        'skilling::enhancing': finished('Enhancing', 'skilling', 17, 2300, 60),
        'combat::trial jellyfish': finished('Trial Jellyfish', 'combat', 21, 6160, 90),
        'combat::trial chameleon': finished('Trial Chameleon', 'combat', 21, 6160, 95),
    });
    /** Thursday's cycle, archived when Friday's began */
    const thursdayArchive = () => ({
        archivedAt: FRI3 + 16 * MIN,
        reason: EARLIER,
        weekStart: WEEK,
        cycleFrom: FRI3,
        tiles: { 'skilling::cheesesmithing': finished('Cheesesmithing', 'skilling', 18, 2400, -23 * 60) },
    });
    const fridayRecord = (extra = {}) => {
        const record = {
            weekStart: WEEK,
            guildName: 'Milky Way',
            tiles: fridayTiles(),
            history: [thursdayArchive()],
            scheduled: {
                skilling: { trials: ['crafting', 'enhancing', 'foraging', 'tailoring'], at: FRI3 },
                combat: { trials: ['chameleon', 'jellyfish'], at: FRI3 + HOUR },
            },
            cycleStart: FRI3,
            cycleStartAt: FRI3 + 16 * MIN,
            ...extra,
        };
        record.trialResults = trialResultsOf(record);
        return record;
    };
    /** The next cycle's cards: scheduled, nothing on them, the start level's derived tier (`tierFromLevel(100)`) */
    const card = (name, kind) => ({
        name,
        kind,
        level: 100,
        tier: 1,
        completed: false,
        readings: [],
        signups: { signed: 1, total: 22 },
        points: 0,
    });
    const saturdayCards = () => [
        card('Foraging', 'skilling'),
        card('Woodcutting', 'skilling'),
        card('Crafting', 'skilling'),
        card('Alchemy', 'skilling'),
        card('Trial Jellyfish', 'combat'),
        card('Trial Swarm', 'combat'),
    ];
    /** The guild payload as it stands after both hours: every party done */
    const finishedPayload = (at, { skillingStatus = 'completed', foragingDone = true } = {}) => {
        const party = (tier, startedAt, done) => ({
            highestTier: tier,
            budgetRemainingMs: done ? 0 : 20 * MIN,
            tierStartedAtMs: startedAt,
            highestTierReachedAtMs: startedAt,
            ...(tier < 21 ? { nextTierProgress: 0.41 } : {}),
            done,
        });
        return {
            ...parseCurrentTrialsData(
                JSON.stringify({
                    skilling: {
                        status: skillingStatus,
                        parties: {
                            '/guild_skilling/foraging': party(19, FRI3 + 55 * MIN, foragingDone),
                            '/guild_skilling/crafting': party(18, FRI3 + 55 * MIN, true),
                            '/guild_skilling/tailoring': party(18, FRI3 + 55 * MIN, true),
                            '/guild_skilling/enhancing': party(17, FRI3 + 55 * MIN, true),
                        },
                    },
                    combat: {
                        status: 'completed',
                        parties: {
                            '/guild_combat/jellyfish': party(21, FRI3 + 85 * MIN, true),
                            '/guild_combat/chameleon': party(21, FRI3 + 90 * MIN, true),
                        },
                    },
                })
            ),
            at,
            source: 'socket',
            guildId: null,
            guildName: 'Milky Way',
        };
    };
    /** A skilling hour stated running from `started` */
    const skillingHour = (started) =>
        parseCurrentTrialsData(
            JSON.stringify({
                skilling: {
                    status: 'in_progress',
                    parties: {
                        '/guild_skilling/foraging': {
                            highestTier: 0,
                            tierStartedAtMs: started,
                            budgetRemainingMs: HOUR,
                            highestTierReachedAtMs: started,
                            done: false,
                        },
                    },
                },
                combat: { status: '', parties: null },
            })
        );
    const laterCycles = (record) =>
        record.history.filter((cycle) => cycle.reason === EARLIER && cycle.cycleFrom !== FRI3);

    let persist;
    beforeEach(() => {
        resetTrialsSingleton();
        game.testServer = true;
        guildTrials.guildName = 'Milky Way';
        guildTrials.serverClockOffsetMs = 0;
        persist = vi.spyOn(guildTrials, '_persistRecord').mockResolvedValue(true);
    });
    afterEach(() => {
        persist.mockRestore();
        game.testServer = false;
        guildTrials.cycleStartMs = null;
        resetTrialsSingleton();
    });

    test('archives the finished cycle once, under the key its next start gives it', () => {
        guildTrials.record = fridayRecord();
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(true);

        const fridays = laterCycles(guildTrials.record);
        expect(fridays).toHaveLength(1);
        expect(fridays[0].cycleFrom).toBe(SAT3);
        expect(fridays[0].weekStart).toBe(WEEK);
        expect(Object.keys(fridays[0].tiles).sort()).toEqual(Object.keys(fridayTiles()).sort());
        // The old lists went with their tiles
        expect(fridays[0].scheduled.combat.trials).toEqual(['chameleon', 'jellyfish']);
        expect(guildTrials.record.tiles).toEqual({});
        expect(guildTrials.record).not.toHaveProperty('scheduled');
        expect(guildTrials.record.cycleStart).toBe(SAT3);
        // Thursday's archive untouched
        expect(guildTrials.record.history.find((cycle) => cycle.cycleFrom === FRI3)).toEqual(thursdayArchive());
        expect(persist).toHaveBeenCalledWith(expect.objectContaining({ overwrite: true }));
        // Each trial's result once, under the one key
        const results = trialResultsOf(guildTrials.record).filter((result) => result.cycleFrom === SAT3);
        expect(results.map((result) => result.trial).sort()).toEqual([
            'chameleon',
            'crafting',
            'enhancing',
            'foraging',
            'jellyfish',
            'tailoring',
        ]);

        // The next pass reads the new cards into fresh tiles, and archives nothing more
        for (const tile of saturdayCards()) {
            guildTrials.record = recordTileSampleOf(guildTrials.record, tile, NOW + 5_000);
        }
        const after = guildTrials.record;
        persist.mockClear();
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW + 10_000)).toBe(false);
        expect(guildTrials.record).toBe(after);
        expect(persist).not.toHaveBeenCalled();
    });

    test('a repeated trial’s new card starts fresh, and the finished payload does not put the old result back', () => {
        guildTrials.record = fridayRecord();
        guildTrials.currentTrials = finishedPayload(NOW - 5 * MIN);
        guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW);
        for (const tile of saturdayCards()) {
            guildTrials.record = recordTileSampleOf(guildTrials.record, tile, NOW + 5_000);
        }
        guildTrials.record = guildTrials._fileIntoPayloadWeek(guildTrials.record, NOW + 5_000);

        for (const key of ['skilling::foraging', 'skilling::crafting', 'combat::trial jellyfish']) {
            const tile = guildTrials.record.tiles[key];
            expect(tile.completed).toBe(false);
            expect(tile).not.toHaveProperty('serverTier');
            expect(tile).not.toHaveProperty('serverDone');
            expect(tile).not.toHaveProperty('serverProgress');
            expect(tile).not.toHaveProperty('endedAt');
            // Only what the new card says: its start-level tier with nothing banked
            expect(tile.tier).toBe(1);
            expect(tile.pointsByTier).toEqual({ 1: 0 });
            expect(tile.points).toBe(0);
            expect(tile.tierSeenAt).toEqual({});
            expect(tile.tiers).toEqual([]);
        }
        // The finished payload's lists are the archived cycle's, not filed again as the running one's
        expect(guildTrials.record).not.toHaveProperty('scheduled');
        // Nothing of the new cycle has finished: no running-cycle column
        const history = guildTrials._trialHistory(NOW + 5_000, null, { live: true });
        expect(history.cycles.some((cycle) => cycle.live)).toBe(false);
    });

    test('the history shows the archived cycle once, named by the day it ran, and the live column is gone', () => {
        guildTrials.record = fridayRecord();
        // Before the archive the finished cycle is only the running cycle's column
        expect(guildTrials._trialHistory(NOW, null, { live: true }).cycles[0].live).toBe(true);

        guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW);
        const history = guildTrials._trialHistory(NOW, null, { live: true });
        expect(history.cycles.some((cycle) => cycle.live)).toBe(false);
        const keys = history.cycles.map((cycle) => cycle.key);
        expect(new Set(keys).size).toBe(keys.length);
        const friday = history.cycles.find((cycle) => cycle.key === `${WEEK}|${SAT3}`);
        const ranOn = new Date(FRI3).toLocaleString('en-US', { weekday: 'short' });
        expect(friday.label.startsWith(ranOn)).toBe(true);
        const foraging = history.rows.find((row) => row.trial === 'foraging');
        expect(foraging.weeks.filter((week) => Number.isFinite(week.tier))).toHaveLength(1);
        expect(foraging.weeks.find((week) => week.key === `${WEEK}|${SAT3}`).tier).toBe(19);
    });

    test('not while a trial of the cycle still runs', () => {
        // The payload says the skilling hour is still on
        guildTrials.record = fridayRecord();
        guildTrials.currentTrials = finishedPayload(NOW - 5 * MIN, {
            skillingStatus: 'in_progress',
            foragingDone: false,
        });
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(false);
        expect(guildTrials.record.tiles['skilling::foraging'].completed).toBe(true);

        // No payload, a trial not finished and the cycle's two hours not over
        guildTrials.currentTrials = null;
        const tiles = fridayTiles();
        tiles['combat::trial chameleon'] = { ...tiles['combat::trial chameleon'], completed: false, serverDone: false };
        guildTrials.record = fridayRecord({ tiles });
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), FRI3 + 100 * MIN)).toBe(false);

        // A card still showing the finished cycle is no new schedule
        guildTrials.record = fridayRecord();
        const cards = saturdayCards();
        cards[0] = { ...cards[0], completed: true, points: 2689, tier: 19 };
        expect(guildTrials._archiveFinishedCycle(STATUS, cards, NOW)).toBe(false);
        expect(persist).not.toHaveBeenCalled();
    });

    test('a device that saw only the new schedule archives the synced cycle; without its start it waits', () => {
        // A synced copy: another device's finished tiles and cycle start, no sample or read of this one's
        const tiles = Object.fromEntries(
            Object.entries(fridayTiles()).map(([key, tile]) => [key, { ...tile, samples: [], tierReadAt: FRI3 + HOUR }])
        );
        guildTrials.record = fridayRecord({ tiles });
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(true);
        expect(laterCycles(guildTrials.record).map((cycle) => cycle.cycleFrom)).toEqual([SAT3]);

        // With no cycle start, or a countdown naming another time, the key is not known to the minute: left
        // for the next start to archive, late rather than twice
        persist.mockClear();
        const unstarted = fridayRecord();
        delete unstarted.cycleStart;
        delete unstarted.cycleStartAt;
        guildTrials.record = unstarted;
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(false);
        guildTrials.record = fridayRecord();
        expect(
            guildTrials._archiveFinishedCycle({ ...STATUS, startsInMs: STATUS.startsInMs + HOUR }, saturdayCards(), NOW)
        ).toBe(false);
        expect(persist).not.toHaveBeenCalled();

        // One with nothing of the cycle archives nothing: the new cards start their own tiles
        persist.mockClear();
        guildTrials.record = { weekStart: WEEK, guildName: 'Milky Way', tiles: {}, history: [thursdayArchive()] };
        const held = guildTrials.record;
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(false);
        expect(guildTrials.record).toBe(held);
        expect(persist).not.toHaveBeenCalled();
    });

    test('two devices, one archiving at the schedule and one at the next start, fold into one archive', () => {
        // Device A, at 6 PM
        guildTrials.record = fridayRecord();
        guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW);
        const deviceA = guildTrials.record;

        // Device B kept the tiles and archives them when Saturday's skilling hour starts (stated 20 s late)
        const deviceB = archiveEarlierCyclesOf(fridayRecord(), skillingHour(SAT3 + 20_000), {
            offset: 0,
            at: SAT3 + MIN,
            cycleStart: FRI3,
        });
        expect(laterCycles(deviceB).map((cycle) => cycle.cycleFrom)).toEqual([SAT3]);

        for (const merged of [mergeTrialRecordsOf(deviceA, deviceB), mergeTrialRecordsOf(deviceB, deviceA)]) {
            expect(laterCycles(merged)).toHaveLength(1);
            const results = trialResultsOf(merged).filter((result) => result.cycleFrom !== FRI3);
            expect(results).toHaveLength(6);
            expect(new Set(results.map((result) => result.cycleFrom))).toEqual(new Set([SAT3]));
        }

        // A device holding A's archive whose stated start rounds a minute off still files under A's key
        const afterSync = archiveEarlierCyclesOf(
            { ...fridayRecord(), history: deviceA.history },
            skillingHour(SAT3 + 70_000),
            { offset: 0, at: SAT3 + 2 * MIN, cycleStart: FRI3 }
        );
        expect(laterCycles(afterSync).map((cycle) => cycle.cycleFrom)).toEqual([SAT3]);
    });

    test('on the weekly reset the carried cycle is archived under the new week, as its next start would', () => {
        // Thursday: the cycle ran from 3 PM, and 6 PM is both the weekly reset and the schedule post
        const THU3 = FRI3 - 24 * HOUR;
        const LAST_WEEK = WEEK - 7 * 24 * HOUR;
        const shift = (tile) => ({
            ...tile,
            samples: tile.samples.map((sample) => ({ ...sample, t: sample.t - 24 * HOUR })),
            pointSamples: tile.pointSamples.map((sample) => ({ ...sample, t: sample.t - 24 * HOUR })),
            tierSeenAt: Object.fromEntries(Object.entries(tile.tierSeenAt).map(([tier, at]) => [tier, at - 24 * HOUR])),
            tierReadAt: tile.tierReadAt - 24 * HOUR,
            serverTierAt: tile.serverTierAt - 24 * HOUR,
            endedAt: tile.endedAt - 24 * HOUR,
            ...(tile.serverProgress
                ? { serverProgress: { ...tile.serverProgress, at: tile.serverProgress.at - 24 * HOUR } }
                : {}),
        });
        const thursday = () => ({
            weekStart: LAST_WEEK,
            guildName: 'Milky Way',
            tiles: Object.fromEntries(Object.entries(fridayTiles()).map(([key, tile]) => [key, shift(tile)])),
            history: [],
            cycleStart: THU3,
            cycleStartAt: THU3 + 16 * MIN,
        });
        const at = WEEK + 8 * MIN + 30_000;

        guildTrials.record = thursday();
        expect(guildTrials._rollWeek(at)).toBe(true);
        expect(guildTrials.record.weekStart).toBe(WEEK);
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), at)).toBe(true);
        expect(guildTrials.record.history.map((cycle) => [cycle.reason, cycle.weekStart, cycle.cycleFrom])).toEqual([
            [EARLIER, WEEK, FRI3],
        ]);

        // A device that rolled the week and archived at Friday's start holds the same key, and the two fold
        const rolled = rollRecordToWeekOf(thursday(), WEEK, { guildName: 'Milky Way' });
        const atStart = archiveEarlierCyclesOf(rolled, skillingHour(FRI3 + 20_000), {
            offset: 0,
            at: FRI3 + MIN,
            cycleStart: THU3,
        });
        const merged = mergeTrialRecordsOf(guildTrials.record, atStart);
        expect(merged.history.filter((cycle) => cycle.reason === EARLIER)).toHaveLength(1);
        expect(trialResultsOf(merged)).toHaveLength(6);
    });

    test('live is left to the weekly rollover', () => {
        game.testServer = false;
        guildTrials.record = fridayRecord();
        const held = guildTrials.record;
        expect(guildTrials._archiveFinishedCycle(STATUS, saturdayCards(), NOW)).toBe(false);
        expect(guildTrials.record).toBe(held);
    });
});

describe('a clear of the stored trial records', () => {
    const tiled = (stamp) => ({
        ...emptyRecord(trialWeekStart(Date.now()), { guildName: 'Milky Way' }),
        tiles: { 'skilling::milking': { name: 'Milking', kind: 'skilling', samples: [{ t: 1, readings: [] }] } },
        ...stamp,
    });

    test('resetAfterClear empties the record in hand so it cannot be archived back', () => {
        guildTrials.record = tiled({});
        guildTrials.resetAfterClear();
        expect(guildTrials.record.tiles).toEqual({});
        expect(guildTrials.record.weekStart).toBe(trialWeekStart(Date.now()));
    });

    test('a stamp on the record in hand does not cut the record adopted from another key', () => {
        guildTrials.record = tiled({ clearedAt: Date.now() + 1000 });
        guildTrials._adoptStored(tiled({}));
        expect(Object.keys(guildTrials.record.tiles)).toEqual(['skilling::milking']);
        expect(guildTrials.record).not.toHaveProperty('clearedAt');
    });
});

describe('the list of unlearned TrialMaxxing abilities follows the feature', () => {
    beforeEach(async () => {
        await trialsFeature.cleanup();
        resetTrialsSingleton();
        game.settings = { guildTrialsInfo: true };
        for (const call of Object.values(tmAbilities)) call.mockClear();
    });

    afterEach(async () => {
        await trialsFeature.cleanup();
    });

    test('it starts with the feature and stops with it', async () => {
        await trialsFeature.initialize();
        expect(tmAbilities.initialize).toHaveBeenCalledTimes(1);
        await trialsFeature.cleanup();
        expect(tmAbilities.cleanup).toHaveBeenCalled();
    });

    test('a sampler tick and a tab change each bring it up to date', async () => {
        await trialsFeature.initialize();
        tmAbilities.refresh.mockClear();
        guildTrials._tick();
        expect(tmAbilities.refresh).toHaveBeenCalledTimes(1);
        guildTrials._onTab(null);
        expect(tmAbilities.refresh).toHaveBeenCalledTimes(2);
    });

    test('a character switch takes it down', async () => {
        await trialsFeature.initialize();
        tmAbilities.remove.mockClear();
        for (const handler of game.dmHandlers.character_switching || []) handler({ newId: 2 });
        expect(tmAbilities.remove).toHaveBeenCalled();
    });
});
