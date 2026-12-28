/**
 * @vitest-environment happy-dom
 *
 * The dungeon tracker's run lifecycle.
 *
 * A run is assembled from two independent streams: the websocket
 * (`new_battle` → `action_completed`), which knows about waves, and party chat
 * ("Key counts:"), which carries the server's own timestamps and is therefore
 * the authoritative duration. Almost every interesting behaviour here is about
 * what happens when those two disagree — a refresh mid-dungeon, a completion
 * seen by one stream and not the other, a character switch between them.
 *
 * The game is mocked, not the tracker: websocket handlers are captured so
 * messages can be fed in the order the server would send them, and storage is
 * an in-memory map so the persistence guards (battleId, staleness, recent
 * completion, per-character scoping) can be exercised for real through
 * character-key.js rather than stubbed away.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';
import { _resetDateFieldOrder } from '../../utils/locale-date-order.js';

const game = vi.hoisted(() => ({
    characterId: 'market123',
    characterName: 'Marketcow',
    gameMode: 'standard',
    actions: [],
    actionDetails: {},
    dungeonInfo: {},
    wsHandlers: {},
    dmHandlers: {},
    savedRuns: [],
    historyRuns: [],
    recordAttempts: false,
}));

const mockStorage = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    // Every readonly transaction the tracker opens, in order. A `get` is one
    // transaction and a `getMany` is one whatever its key count — which is the
    // whole point of batching the scoped and legacy keys together.
    const reads = [];
    return {
        stores,
        storeFor,
        reads,
        reset: () => {
            stores.clear();
            reads.length = 0;
        },
        getMany: vi.fn(async (keys, storeName = 'settings') => {
            reads.push({ op: 'getMany', keys: [...keys], storeName });
            const store = storeFor(storeName);
            const result = new Map();
            for (const key of keys) {
                if (store.has(key) && store.get(key) != null) result.set(key, store.get(key));
            }
            return result;
        }),
        get: vi.fn(async (key, storeName = 'settings', defaultValue = null) => {
            reads.push({ op: 'get', keys: [key], storeName });
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null ? store.get(key) : defaultValue;
        }),
        set: vi.fn(async (key, value, storeName = 'settings') => {
            storeFor(storeName).set(key, value);
            return true;
        }),
        delete: vi.fn(async (key, storeName = 'settings') => {
            storeFor(storeName).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (storeName = 'settings') => Array.from(storeFor(storeName).keys())),
    };
});

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => game.actionDetails[hrid] ?? null,
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterName: () => game.characterName,
        getCurrentCharacterGameMode: () => game.gameMode,
        getInitClientData: () => ({ actionDetailMap: game.actionDetails }),
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));

vi.mock('../../core/storage.js', () => ({ default: mockStorage }));

vi.mock('./dungeon-run-attempt-setting.js', () => ({ recordingAttempts: () => game.recordAttempts }));

vi.mock('./dungeon-tracker-storage.js', () => ({
    default: {
        getDungeonInfo: (hrid) => game.dungeonInfo[hrid] ?? null,
        getTeamKey: (names) => [...names].sort().join(','),
        getRunsForCharacter: async () => game.historyRuns,
        saveTeamRun: vi.fn(async (teamKey, run) => {
            game.savedRuns.push({ teamKey, run });
            return true;
        }),
    },
}));

import dungeonTrackerStorage from './dungeon-tracker-storage.js';

import {
    buildPartyBattleStarted,
    buildPartyKeyCount,
    PARTY_CHAT_DOM_TEXT,
} from '../../__fixtures__/wire/party-chat.js';

const tracker = (await import('./dungeon-tracker.js')).default;
const { _resetAdoptionCache } = await import('../../utils/character-key.js');

const DEN = '/actions/combat/chimerical_den';
const LAIR = '/actions/combat/sinister_circus';
const FLY = '/actions/combat/fly';
const IN_PROGRESS = 'dungeonTracker_inProgressRun';

/** Storage settles in microtasks; the tracker fires several saves without awaiting them. */
async function flush() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
}

function stored(charId = game.characterId) {
    return mockStorage.storeFor('settings').get(`${IN_PROGRESS}_${charId}`);
}

/** A "Battle started" party message as the game posts it: the action is named by hrid, not by display name. */
function battleStartedMsg(t = '2026-08-04T09:59:00.000Z', actionHrid = DEN) {
    return {
        chan: '/chat_channel_types/party',
        isSystemMessage: true,
        m: 'systemChatMessage.partyBattleStarted',
        t,
        systemMetadata: JSON.stringify({ actionHrid }),
    };
}

function keyCountsData(isoTime, keyCountString) {
    return {
        message: {
            chan: '/chat_channel_types/party',
            isSystemMessage: true,
            m: 'systemChatMessage.partyKeyCount',
            t: isoTime,
            systemMetadata: JSON.stringify({ keyCountString }),
        },
    };
}

/** Put the tracker into the middle of a run without replaying every message. */
function beTracking({
    dungeonHrid = DEN,
    tier = 0,
    startTime = Date.parse('2026-08-04T10:00:00.000Z'),
    currentWave = 3,
    maxWaves = 10,
    wavesCompleted = 2,
    battleId = 42,
    waveTimes = [],
    keyCountsMap = {},
    anchoredAt = null,
    restored = false,
    joinedMidRun = false,
    joinedAtWave = null,
    partyNames = null,
} = {}) {
    tracker.isTracking = true;
    // A run picked back up from storage never saw its own start message; one started
    // here has it still to come, and the two read an unanchored key count differently.
    tracker.restoredMidRun = restored;
    tracker.currentBattleId = battleId;
    tracker.waveStartTime = new Date(startTime);
    // The previous wave's end is the anchor a mid-run completion is timed
    // from; seed it to the same instant so a test can measure a wave off it.
    tracker.lastWaveEndTime = startTime;
    tracker.waveTimes = waveTimes;
    tracker.joinedMidRun = joinedMidRun;
    tracker.currentRun = {
        dungeonHrid,
        tier,
        startTime,
        currentWave,
        maxWaves,
        wavesCompleted,
        keyCountsMap,
        joinedMidRun,
        joinedAtWave: joinedMidRun ? (joinedAtWave ?? currentWave) : null,
        // Null means the fight never said; a one-name roster is a solo run
        partyNames,
    };
    if (anchoredAt !== null) {
        // What the post-start chat scan leaves behind: the run's own start
        // message, seen and recorded, so the next one is the completion.
        const anchor = Date.parse(anchoredAt);
        tracker.firstKeyCountTimestamp = anchor;
        tracker.lastKeyCountTimestamp = anchor;
        tracker.keyCountMessages = [{ timestamp: anchor, keyCountsMap, text: 'Key counts (start)' }];
    }
}

function resetTracker() {
    tracker.isTracking = false;
    tracker.isInitialized = false;
    tracker.currentRun = null;
    tracker.waveStartTime = null;
    tracker.lastWaveEndTime = null;
    tracker.waveTimes = [];
    tracker.updateCallbacks = [];
    tracker.pendingDungeonInfo = null;
    tracker.currentBattleId = null;
    tracker.firstKeyCountTimestamp = null;
    tracker.lastKeyCountTimestamp = null;
    tracker.keyCountMessages = [];
    tracker.pendingNextRunFirstKeyCount = null;
    tracker.battleStartedTimestamp = null;
    tracker.restoredMidRun = false;
    tracker.joinedMidRun = false;
    tracker.characterId = null;
    tracker.recentChatMessages = [];
    tracker.unsettledEnd = null;
    tracker.chatClockSamples = [];
    tracker._lastCompletionTime = 0;
    tracker._emptyRestore = null;
    tracker.hibernationDetected = false;
    tracker._lostTimeBeat = null;
    tracker.timerRegistry.clearAll();
    tracker._completionKeyCountGrace = null;
    tracker._expiredCompletionKeyCountCutoff = null;
    if (tracker.visibilityHandler) {
        document.removeEventListener('visibilitychange', tracker.visibilityHandler);
        tracker.visibilityHandler = null;
    }
}

beforeEach(() => {
    // The fixtures' runs happen on the morning of 2026-08-04, and the tracker
    // judges a run's age against the clock — a run a real clock says is weeks
    // old is dropped as stale. Only Date is pinned; tests that drive timers
    // install their own fake timers over this.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-08-04T10:05:00.000Z'));
    mockStorage.reset();
    mockStorage.delete.mockClear();
    _resetAdoptionCache();
    game.characterId = 'market123';
    game.characterName = 'Marketcow';
    game.gameMode = 'standard';
    game.actions = [];
    game.actionDetails = {
        [DEN]: { name: 'Chimerical Den', combatZoneInfo: { isDungeon: true } },
        [LAIR]: { name: 'Sinister Circus', combatZoneInfo: { isDungeon: true } },
        [FLY]: { name: 'Fly', combatZoneInfo: { isDungeon: false } },
        '/actions/cheesesmithing/cheese_gauntlets': { name: 'Cheese Gauntlets' },
    };
    game.dungeonInfo = {
        [DEN]: { name: 'Chimerical Den', maxWaves: 10 },
        [LAIR]: { name: 'Sinister Circus', maxWaves: 12 },
    };
    game.wsHandlers = {};
    game.dmHandlers = {};
    game.savedRuns = [];
    game.historyRuns = [];
    game.recordAttempts = false;
    resetTracker();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('recognising a dungeon', () => {
    test('a combat action flagged isDungeon is one', () => {
        expect(tracker.isDungeonAction(DEN)).toBe(true);
    });

    test('an ordinary combat zone is not', () => {
        expect(tracker.isDungeonAction(FLY)).toBe(false);
    });

    test('a skilling action is not, without ever asking for its details', () => {
        expect(tracker.isDungeonAction('/actions/cheesesmithing/cheese_gauntlets')).toBe(false);
    });

    test('nothing at all is not', () => {
        expect(tracker.isDungeonAction(null)).toBe(false);
        expect(tracker.isDungeonAction(undefined)).toBe(false);
        expect(tracker.isDungeonAction('')).toBe(false);
    });

    test('an unknown combat action is not', () => {
        expect(tracker.isDungeonAction('/actions/combat/nothing_here')).toBe(false);
    });
});

describe('starting a run', () => {
    test('wave 1 starts a run from the running dungeon action', async () => {
        // The run starts now, not at combatStartTime — that field is the combat
        // action's start, hours stale in continuous queued combat.
        const runStart = Date.parse('2026-08-04T10:03:20.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(runStart);
        // dataManager folds endCharacterActions into its queue before emitting,
        // so the tracker sees the post-update queue.
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, ordinal: 0, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 2, isDone: false }] });
        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: DEN, tier: 2 });

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentBattleId).toBe(42);
        expect(tracker.currentRun).toMatchObject({
            dungeonHrid: DEN,
            tier: 2,
            startTime: runStart,
            currentWave: 1,
            maxWaves: 10,
            wavesCompleted: 0,
            hibernationDetected: false,
        });
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('with no pending info it falls back to the active action list', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 7, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.tier).toBe(1);
        expect(tracker.currentRun.maxWaves).toBe(10);
    });

    test('the running action’s tier wins over a stale pending tier from a queued copy', async () => {
        // The queue that showed a T2 fight as T0: the running dungeon (ordinal
        // 0, T2) sits alongside a queued T0 copy, and pendingDungeonInfo had
        // grabbed the T0 one.
        tracker.pendingDungeonInfo = { dungeonHrid: DEN, tier: 0 };
        game.actions = [
            { actionHrid: DEN, difficultyTier: 2, ordinal: 0, isDone: false },
            { actionHrid: DEN, difficultyTier: 0, ordinal: 8589934587, isDone: false },
        ];

        await tracker.onNewBattle({ wave: 1, battleId: 5, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.tier).toBe(2);
    });

    test('a mid-run wave re-syncs a tier that started wrong', async () => {
        // Already tracking at the wrong tier (T0); the running action says T2,
        // and a tier cannot change mid-run, so the run self-corrects.
        beTracking({ tier: 0, currentWave: 3, wavesCompleted: 2 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, ordinal: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 4, battleId: 9, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.tier).toBe(2);
    });

    test('a non-dungeon pending action never starts tracking', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        tracker.pendingDungeonInfo = { dungeonHrid: FLY, tier: 0 };

        await tracker.onNewBattle({ wave: 1, battleId: 3, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(tracker.pendingDungeonInfo).toBeNull();
        expect(warn).toHaveBeenCalled();
    });

    test('no dungeon anywhere means no run', async () => {
        game.actions = [{ actionHrid: FLY, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 3, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();
        expect(tracker.isTracking).toBe(false);
    });

    test('a message without a wave field is not a dungeon battle', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        await tracker.onNewBattle({ battleId: 3, combatStartTime: '2026-08-04T10:00:00.000Z' });
        expect(tracker.isTracking).toBe(false);
    });

    test('a later wave while already tracking only moves the wave along', async () => {
        // combatStartTime is the run's start, constant across waves, so the new
        // wave is clocked from now (its own start), not from that field.
        const clockNow = Date.parse('2026-08-04T10:07:30.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(clockNow);
        beTracking({ currentWave: 3, battleId: 42 });

        await tracker.onNewBattle({ wave: 4, battleId: 99, combatStartTime: '2026-08-04T10:05:00.000Z' });
        await flush();

        expect(tracker.currentRun.currentWave).toBe(4);
        // The battleId is refreshed so a re-login mid-dungeon still persists
        expect(tracker.currentBattleId).toBe(99);
        expect(tracker.waveStartTime.getTime()).toBe(clockNow);
        vi.useRealTimers();
    });

    test('a resent wave 1 while still on wave 1 only refreshes the battle, not the run', async () => {
        // `new_battle` has no reconnect dedupe (see websocket.js), so a drop and
        // reconnect that catches the run still on its own first wave resends
        // this same wave 1 rather than a real dungeon start. Restarting the run
        // here used to wipe wavesCompleted, waveTimes and the party-message
        // timestamps the run had already collected, and moved its recorded
        // start time to whenever the reconnect happened.
        beTracking({
            currentWave: 1,
            wavesCompleted: 0,
            battleId: 42,
            waveTimes: [1000],
            anchoredAt: '2026-08-04T10:00:05.000Z',
        });
        const keptStartTime = tracker.currentRun.startTime;

        await tracker.onNewBattle({ wave: 1, battleId: 99, combatStartTime: '2026-08-04T10:05:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.startTime).toBe(keptStartTime);
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.waveTimes).toEqual([1000]);
        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse('2026-08-04T10:00:05.000Z'));
        // The battleId still refreshes, same as any other reconnect mid-run
        expect(tracker.currentBattleId).toBe(99);
    });

    test('but a genuinely new dungeon queued while wave 1 is still open starts fresh', async () => {
        // The one case a resent wave 1 must NOT be swallowed: actions_updated
        // queued a real new dungeon action before this new_battle arrived
        const freshStart = Date.parse('2026-08-04T11:02:45.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(freshStart);
        beTracking({ currentWave: 1, wavesCompleted: 0, battleId: 42 });
        game.actions = [{ actionHrid: LAIR, difficultyTier: 1, ordinal: 0, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 1, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 100, combatStartTime: '2026-08-04T11:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.dungeonHrid).toBe(LAIR);
        // Clocked from now, not the stale combatStartTime
        expect(tracker.currentRun.startTime).toBe(freshStart);
    });
});

describe('a dungeon that is only queued', () => {
    // Observed live: a character fighting Golem Cave (a normal zone) with Sinister
    // Circus sitting at queue position 2, not started, made the tracker panel appear
    // and start counting — "Sinister Circus (T0), Elapsed 00:37, Wave 0/60" — with
    // the timer running against Golem Cave's battles. The queue is insertion order,
    // so "the first unfinished dungeon in the array" is not "the dungeon running".

    test('queueing a dungeon behind a running normal zone does not arm the tracker', () => {
        game.actions = [
            { actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 2, ordinal: 2, isDone: false },
        ];

        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 2, isDone: false }] });

        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a battle from the running normal zone does not start the queued dungeon', async () => {
        game.actions = [
            { actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 2, ordinal: 2, isDone: false },
        ];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 2, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 77, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
    });

    test('even a pending record left over from before cannot start a run off a normal zone', async () => {
        // Belt and braces: whatever armed it, the running action has the last word.
        tracker.pendingDungeonInfo = { dungeonHrid: LAIR, tier: 2 };
        game.actions = [{ actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 78, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a dungeon queued behind a different running dungeon does not start the wrong one', async () => {
        game.actions = [
            { actionHrid: DEN, difficultyTier: 3, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 0, ordinal: 2, isDone: false },
        ];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 0, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 79, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.tier).toBe(3);
        expect(tracker.currentRun.maxWaves).toBe(10);
    });

    test('a requeued repeat at array position 0 does not displace the running action', async () => {
        // A repeating action that has run many times is requeued to the *front* of
        // the array with a *higher* ordinal, so actions[0] is the queued copy.
        game.actions = [
            { actionHrid: LAIR, difficultyTier: 0, ordinal: 8589934587, isDone: false },
            { actionHrid: DEN, difficultyTier: 2, ordinal: 4, isDone: false },
        ];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 2, isDone: false }] });

        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: DEN, tier: 2 });

        await tracker.onNewBattle({ wave: 1, battleId: 80, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.tier).toBe(2);
    });

    test('the running dungeon still starts normally from behind other queued actions', async () => {
        game.actions = [
            { actionHrid: DEN, difficultyTier: 5, ordinal: 2, isDone: false },
            { actionHrid: FLY, difficultyTier: 0, ordinal: 9, isDone: false },
        ];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 5, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 81, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.tier).toBe(5);
    });

    test('a queued dungeon leaving the queue does not end the run in progress', () => {
        beTracking({ dungeonHrid: DEN, currentWave: 4, wavesCompleted: 3 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, ordinal: 1, isDone: false }];

        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 0, isDone: true }] });

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
    });

    test('a dungeon queued behind a running crafting action does not arm the tracker', () => {
        // Observed live: array order was foraging, dungeon, cheesesmithing, but the
        // cheesesmithing action (ordinal -4) was the one running — lower than both
        // the queued foraging (-3) and the queued dungeon (-2). `runningCombatAction`
        // used to filter to combat-hrid actions FIRST and then pick the lowest
        // ordinal *within that subset*, so with only one combat entry in the queue
        // it always "won" regardless of whether something non-combat actually held
        // the lowest ordinal overall. That armed the panel on a character that was
        // crafting Griffin Bulwark, naming Sinister Circus and reading
        // "waiting for next wave".
        game.actions = [
            {
                actionHrid: '/actions/foraging/asteroid_belt',
                ordinal: -3,
                isDone: false,
                maxCount: 0,
                currentCount: 18333,
            },
            { actionHrid: LAIR, difficultyTier: 0, ordinal: -2, isDone: false, maxCount: 0, currentCount: 0 },
            {
                actionHrid: '/actions/cheesesmithing/griffin_bulwark',
                ordinal: -4,
                isDone: false,
                maxCount: 219,
                currentCount: 17,
            },
        ];

        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 0, isDone: false }] });

        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('page load does not adopt a dungeon queued behind a running crafting action', async () => {
        // Same live queue as above, exercised through the page-load path instead
        // of actions_updated.
        game.actions = [
            {
                actionHrid: '/actions/foraging/asteroid_belt',
                ordinal: -3,
                isDone: false,
                maxCount: 0,
                currentCount: 18333,
            },
            { actionHrid: LAIR, difficultyTier: 0, ordinal: -2, isDone: false, maxCount: 0, currentCount: 0 },
            {
                actionHrid: '/actions/cheesesmithing/griffin_bulwark',
                ordinal: -4,
                isDone: false,
                maxCount: 219,
                currentCount: 17,
            },
        ];

        await tracker.checkForActiveDungeon();
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('page load does not adopt a dungeon that is only queued', async () => {
        game.actions = [
            { actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 2, ordinal: 2, isDone: false },
        ];

        await tracker.checkForActiveDungeon();
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a saved record is not restored onto a dungeon that is only queued', async () => {
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_${game.characterId}`, {
            dungeonHrid: LAIR,
            tier: 2,
            battleId: 55,
            startTime: Date.now() - 60_000,
            currentWave: 4,
            maxWaves: 12,
            wavesCompleted: 3,
            waveTimes: [],
        });
        game.actions = [
            { actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 2, ordinal: 2, isDone: false },
        ];

        const restored = await tracker.restoreInProgressRun(55);
        await flush();

        expect(restored).toBe(false);
        expect(tracker.isTracking).toBe(false);
        expect(stored()).toBeUndefined();
    });
});

describe('the start of the run in progress', () => {
    test('none when nothing is tracked', () => {
        tracker.isTracking = false;
        tracker.currentRun = null;
        expect(tracker.getInProgressRunStart()).toBeNull();
    });

    test('the party anchor when it is earlier than the local start, the local start otherwise', () => {
        const startTime = Date.now() - 60000;
        beTracking({ startTime });
        tracker.firstKeyCountTimestamp = startTime - 5000;
        expect(tracker.getInProgressRunStart()).toBe(startTime - 5000);

        tracker.firstKeyCountTimestamp = null;
        expect(Math.abs(tracker.getInProgressRunStart() - startTime)).toBeLessThan(2000);
    });
});

describe('resuming a paused run moves the clear exception', () => {
    test('the spared run is stamped with the shifted start, so the exception is told it', () => {
        const startTime = Date.now() - 30 * 60000;
        beTracking({ startTime });
        tracker.firstKeyCountTimestamp = null;
        tracker.currentRun.pausedAt = Date.now() - 12 * 60000;
        const before = tracker.getInProgressRunStart();
        const move = vi.fn(async () => true);
        dungeonTrackerStorage.moveClearKeepStart = move;

        tracker.resumeRun();

        expect(move).toHaveBeenCalledTimes(1);
        expect(move.mock.calls[0][0]).toBeGreaterThan(before + 11 * 60000);
        expect(move.mock.calls[0][1]).toBe(before);
    });
});

describe('the in-progress record', () => {
    test('a run in flight is written under this character', async () => {
        beTracking({ waveTimes: [3000, 5000], keyCountsMap: { Alice: 12 } });
        tracker.firstKeyCountTimestamp = 1000;
        tracker.lastKeyCountTimestamp = 1000;

        expect(await tracker.saveInProgressRun()).toBe(true);
        expect(stored()).toMatchObject({
            battleId: 42,
            dungeonHrid: DEN,
            currentWave: 3,
            maxWaves: 10,
            wavesCompleted: 2,
            waveTimes: [3000, 5000],
            keyCountsMap: { Alice: 12 },
            firstKeyCountTimestamp: 1000,
        });
    });

    test('the saved wave times are a copy, not the live array', async () => {
        beTracking({ waveTimes: [3000] });
        await tracker.saveInProgressRun();
        tracker.waveTimes.push(9999);
        expect(stored().waveTimes).toEqual([3000]);
    });

    test('nothing is written when there is no run, or no battle to tie it to', async () => {
        expect(await tracker.saveInProgressRun()).toBe(false);

        beTracking({ battleId: null });
        tracker.currentBattleId = null;
        expect(await tracker.saveInProgressRun()).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('a matching battle restores the run', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 1,
            startTime: Date.now() - 60_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000, 5000],
            waveStartTime: 7000,
            keyCountsMap: { Alice: 12, Bob: 8 },
            lastUpdateTime: Date.now(),
            firstKeyCountTimestamp: Date.now() - 65_000,
            lastKeyCountTimestamp: Date.now() - 65_000,
            hibernationDetected: true,
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(true);
        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun).toMatchObject({ dungeonHrid: DEN, currentWave: 5, wavesCompleted: 4 });
        expect(tracker.waveTimes).toEqual([3000, 5000]);
        expect(tracker.waveStartTime.getTime()).toBe(7000);
        expect(tracker.firstKeyCountTimestamp).toBe(Date.now() - 65_000);
        expect(tracker.hibernationDetected).toBe(true);
    });

    test('a record from another queued action of the same dungeon is thrown away', async () => {
        // Saved on a T1 run; the party restarted the dungeon at T2, whose first
        // run is battle 42 again, and this tab reloads on a later wave of it
        game.actions = [{ id: 902, actionHrid: DEN, difficultyTier: 2, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            actionId: 901,
            dungeonHrid: DEN,
            tier: 1,
            currentWave: 3,
            startTime: Date.now() - 4 * 60_000,
            lastUpdateTime: Date.now() - 60_000,
        });

        expect(await tracker.restoreInProgressRun(42, 5)).toBe(false);
        expect(tracker.isTracking).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('a wave-1 record stamped with the displaced action is kept', async () => {
        game.actions = [{ id: 902, actionHrid: DEN, difficultyTier: 1, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            actionId: 901,
            dungeonHrid: DEN,
            tier: 1,
            currentWave: 1,
            lastUpdateTime: Date.now(),
        });

        expect(await tracker.restoreInProgressRun(42, 1)).toBe(true);
    });

    test('the next wave restamps the running action, so a reload keeps the run', async () => {
        game.actions = [{ id: 902, actionHrid: DEN, difficultyTier: 0, isDone: false }];
        beTracking({ currentWave: 1, wavesCompleted: 1 });
        tracker.currentRun.actionId = 901;

        await tracker.onNewBattle({ wave: 2, battleId: 42 });
        await flush();

        expect(stored()).toMatchObject({ currentWave: 2, actionId: 902 });
    });

    test('a record from the action still running restores', async () => {
        game.actions = [{ id: 901, actionHrid: DEN, difficultyTier: 1, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            actionId: 901,
            dungeonHrid: DEN,
            tier: 1,
            currentWave: 3,
            lastUpdateTime: Date.now(),
        });

        expect(await tracker.restoreInProgressRun(42, 5)).toBe(true);
        expect(tracker.currentRun.tier).toBe(1);
    });

    test('a record for a different battle is thrown away', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now(),
        });

        expect(await tracker.restoreInProgressRun(43)).toBe(false);
        expect(tracker.isTracking).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('a record older than ten minutes is thrown away', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now() - (10 * 60 * 1000 + 1),
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('a record just inside ten minutes still restores', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now() - (10 * 60 * 1000 - 1000),
            waveTimes: [],
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(true);
    });

    test('a completion seconds ago blocks a restore, however well the record matches', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now(),
        });
        tracker._lastCompletionTime = Date.now() - 1000;

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('the completion block lifts after five seconds', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now(),
            waveTimes: [],
        });
        tracker._lastCompletionTime = Date.now() - 5001;

        expect(await tracker.restoreInProgressRun(42)).toBe(true);
    });

    test('a record for a dungeon that is no longer running is thrown away', async () => {
        game.actions = [{ actionHrid: LAIR, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now(),
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('a finished dungeon action does not count as still running', async () => {
        game.actions = [{ actionHrid: DEN, isDone: true }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now(),
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
    });

    test('the other character does not inherit a half-finished den', async () => {
        beTracking();
        await tracker.saveInProgressRun();
        expect(stored('market123')).toBeDefined();

        game.characterId = 'iron456';
        resetTracker();
        game.actions = [{ actionHrid: DEN, isDone: false }];

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
        expect(tracker.isTracking).toBe(false);
        // and the market cow's record is left where it was
        expect(stored('market123')).toBeDefined();
    });

    test('a mid-dungeon new_battle restores rather than inventing a fresh run', async () => {
        game.actions = [{ actionHrid: DEN, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 0,
            startTime: Date.now() - 60_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000],
            lastUpdateTime: Date.now(),
        });

        await tracker.onNewBattle({ wave: 6, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.wavesCompleted).toBe(4);
        expect(tracker.currentRun.startTime).toBe(Date.now() - 60_000);
    });

    test('a mid-dungeon new_battle with nothing to restore starts a run anyway', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 6, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.currentWave).toBe(6);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });
});

describe('reading key counts out of party chat', () => {
    test('names and counts, commas and all', () => {
        expect(tracker.parseKeyCountsFromMessage('Key counts: [Alice - 12], [Bob - 1,234]')).toEqual({
            Alice: 12,
            Bob: 1234,
        });
    });

    test('surrounding whitespace in a name is dropped', () => {
        expect(tracker.parseKeyCountsFromMessage('[ Alice  -  3 ]')).toEqual({});
        expect(tracker.parseKeyCountsFromMessage('[ Alice - 3]')).toEqual({ Alice: 3 });
    });

    test('a dash in the name is part of the name, not the separator', () => {
        expect(tracker.parseKeyCountsFromMessage('Key counts: [Moo-Deng - 12], [Alice - 3]')).toEqual({
            'Moo-Deng': 12,
            Alice: 3,
        });
        expect(tracker.parseKeyCountsFromMessage('[a-b-c - 7]')).toEqual({ 'a-b-c': 7 });
    });

    test('a dashed display timestamp is still not a player', () => {
        expect(tracker.parseKeyCountsFromMessage('[16-07 10:00:00] Key counts: [Moo-Deng - 12]')).toEqual({
            'Moo-Deng': 12,
        });
    });

    test('a display timestamp is not mistaken for a player', () => {
        expect(tracker.parseKeyCountsFromMessage('[08/04 10:00:00 AM] Key counts: [Alice - 12]')).toEqual({
            Alice: 12,
        });
    });

    test('nothing parseable yields nothing', () => {
        expect(tracker.parseKeyCountsFromMessage('')).toEqual({});
        expect(tracker.parseKeyCountsFromMessage('Key counts:')).toEqual({});
        expect(tracker.parseKeyCountsFromMessage('[Alice - many]')).toEqual({});
    });

    test('zero is a count like any other', () => {
        expect(tracker.parseKeyCountsFromMessage('[Alice - 0]')).toEqual({ Alice: 0 });
    });

    describe('locale-grouped counts', () => {
        const asLocale = (value) => {
            localStorage.setItem('i18nextLng', value);
            _resetGameNumberSeparators();
        };

        afterEach(() => {
            localStorage.removeItem('i18nextLng');
            _resetGameNumberSeparators();
        });

        test('en-US comma grouping', () => {
            asLocale('en-US');
            expect(tracker.parseKeyCountsFromMessage('Key counts: [Bob - 1,234]')).toEqual({ Bob: 1234 });
        });

        test('de-DE period grouping — the bug this replaces', () => {
            // A hardcoded `[\d,]+` fails the whole bracket in a period-grouping
            // locale (the period stops the digit run before the closing "]"),
            // dropping the count AND the player name together.
            asLocale('de-DE');
            expect(tracker.parseKeyCountsFromMessage('Key counts: [Bob - 1.234]')).toEqual({ Bob: 1234 });
        });
    });
});

describe('pairing key counts with the Battle started before them', () => {
    const T = (m, sec = 0) => new Date(Date.parse('2026-08-04T09:50:00.000Z') + m * 60_000 + sec * 1000).toISOString();

    async function scan(messages, opts = {}) {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
        beTracking(opts);
        tracker.recentChatMessages = messages;
        tracker.scanExistingChatMessages();
        await flush();
    }

    const two = [
        buildPartyBattleStarted(DEN, T(0), 1),
        buildPartyKeyCount('[Alice - 12] [Bob - 8]', T(0, 1), 2),
        buildPartyBattleStarted(LAIR, T(5), 3),
        buildPartyKeyCount('[Carol - 5] [Dave - 6]', T(5, 1), 4),
    ];

    test('tracking the second dungeon adopts only its own roster and start', async () => {
        await scan(two, { dungeonHrid: LAIR });
        expect(tracker.currentRun.keyCountsMap).toEqual({ Carol: 5, Dave: 6 });
        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse(T(5, 1)));
        expect(tracker.battleStartedTimestamp).toBe(Date.parse(T(5)));
    });

    test('tracking the first dungeon does not adopt the newer dungeon roster', async () => {
        await scan(two, { dungeonHrid: DEN });
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12, Bob: 8 });
        expect(tracker.battleStartedTimestamp).toBe(Date.parse(T(0)));
    });

    test('tracking a third dungeon adopts nothing', async () => {
        const OTHER = '/actions/combat/third';
        game.actionDetails[OTHER] = { name: 'Third', combatZoneInfo: { isDungeon: true } };
        await scan(two, { dungeonHrid: OTHER });
        expect(tracker.currentRun.keyCountsMap).toEqual({});
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.battleStartedTimestamp).toBeNull();
    });

    test('several key counts after one Battle started: the newest is adopted', async () => {
        await scan(
            [
                buildPartyBattleStarted(DEN, T(0), 1),
                buildPartyKeyCount('[Alice - 12]', T(0, 1), 2),
                buildPartyKeyCount('[Alice - 11]', T(4), 3),
                buildPartyKeyCount('[Alice - 10]', T(8), 4),
            ],
            { dungeonHrid: DEN }
        );
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 10 });
        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse(T(8)));
    });

    test('key counts with no Battle started before them are skipped', async () => {
        await scan([buildPartyKeyCount('[Alice - 12]', T(0, 1), 2)], { dungeonHrid: DEN });
        expect(tracker.currentRun.keyCountsMap).toEqual({});
        expect(tracker.firstKeyCountTimestamp).toBeNull();
    });

    test('a Battle started that names no readable action pairs nothing', async () => {
        const unreadable = { ...buildPartyBattleStarted(DEN, T(0), 1), systemMetadata: '{"name":"Chimerical Den"}' };
        await scan([unreadable, buildPartyKeyCount('[Alice - 12]', T(0, 1), 2)], { dungeonHrid: DEN });
        expect(tracker.currentRun.keyCountsMap).toEqual({});
    });

    describe('the DOM fallback', () => {
        function domLog(lines) {
            document.body.innerHTML = '';
            for (const text of lines) {
                const node = document.createElement('div');
                node.className = 'ChatMessage_chatMessage__abc';
                node.textContent = text;
                document.body.appendChild(node);
            }
        }

        test('a Battle started line that names the tracked dungeon pairs its key counts', async () => {
            game.actionDetails[DEN].name = 'Enchanted Fortress';
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 10, 13, 12, 41, 0));
            beTracking();
            domLog(PARTY_CHAT_DOM_TEXT);
            tracker.scanExistingChatMessages();
            await flush();
            expect(tracker.currentRun.keyCountsMap.PugsElite).toBe(98073);
            expect(tracker.battleStartedTimestamp).toBe(new Date(2026, 10, 13, 12, 40, 24).getTime());
        });

        test('a name that is another dungeon or not the game name at all is skipped', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date(2026, 10, 13, 12, 41, 0));
            beTracking(); // tracking Chimerical Den; the log says Enchanted Fortress
            domLog(PARTY_CHAT_DOM_TEXT);
            tracker.scanExistingChatMessages();
            await flush();
            expect(tracker.currentRun.keyCountsMap).toEqual({});
            expect(tracker.battleStartedTimestamp).toBeNull();

            game.actionDetails[DEN].name = 'Enchanted Fortress';
            domLog(['[11/13 12:40:24 PM] Battle started: 魔法要塞', PARTY_CHAT_DOM_TEXT[1]]);
            tracker.scanExistingChatMessages();
            await flush();
            expect(tracker.currentRun.keyCountsMap).toEqual({});
        });
    });

    describe('a live key count', () => {
        test('after a Battle started for another dungeon is not this run', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
            beTracking({ dungeonHrid: DEN });
            tracker.onChatMessage({ message: buildPartyBattleStarted(LAIR, T(10), 1) });
            tracker.onChatMessage({ message: buildPartyKeyCount('[Carol - 5]', T(10, 1), 2) });
            await flush();
            // The party moved to another dungeon, so the run ended; its count is never read as this run's
            expect(tracker.firstKeyCountTimestamp).toBeNull();
            expect(tracker.isTracking).toBe(false);
        });

        test('with no Battle started in the buffer still anchors the run', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
            beTracking({ dungeonHrid: DEN, wavesCompleted: 0 });
            tracker.onChatMessage({ message: buildPartyKeyCount('[Carol - 5]', T(10, 1), 2) });
            await flush();
            expect(tracker.firstKeyCountTimestamp).toBe(Date.parse(T(10, 1)));
        });
    });
});

describe('routing chat messages', () => {
    test('another channel is ignored entirely', () => {
        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/general',
                isSystemMessage: true,
                m: 'systemChatMessage.partyKeyCount',
            },
        });
        expect(tracker.recentChatMessages).toHaveLength(0);
    });

    test('a party message with no message object is ignored', () => {
        expect(() => tracker.onChatMessage({})).not.toThrow();
        expect(tracker.recentChatMessages).toHaveLength(0);
    });

    test('a player message is remembered but changes nothing', () => {
        beTracking();
        tracker.onChatMessage({
            message: { chan: '/chat_channel_types/party', isSystemMessage: false, message: 'gg' },
        });
        expect(tracker.recentChatMessages).toHaveLength(1);
        expect(tracker.firstKeyCountTimestamp).toBeNull();
    });

    test('the message buffer keeps the last hundred', () => {
        for (let i = 0; i < 105; i++) {
            tracker.onChatMessage({
                message: { chan: '/chat_channel_types/party', isSystemMessage: false, message: `m${i}` },
            });
        }
        expect(tracker.recentChatMessages).toHaveLength(100);
        expect(tracker.recentChatMessages[0].message).toBe('m5');
    });

    test('key counts arriving while not tracking are somebody else’s dungeon', () => {
        tracker.onChatMessage(keyCountsData('2026-08-04T10:00:00.000Z', 'Key counts: [Alice - 12]'));
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.keyCountMessages).toHaveLength(0);
    });

    test('unparseable metadata is reported and dropped', () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        beTracking();
        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: true,
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T10:00:00.000Z',
                systemMetadata: '{not json',
            },
        });
        expect(error).toHaveBeenCalled();
        expect(tracker.firstKeyCountTimestamp).toBeNull();
    });

    test('the first key count anchors the run at the server’s clock', async () => {
        // The live path: the run-start message is captured by the post-start
        // scan, which is what leaves firstKeyCountTimestamp set. The clock sits
        // a minute past the message: a chat anchor older than a plausible run
        // is refused, so a fixture's stamp has to be one the run could own.
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
        beTracking();
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:59:59.990Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T10:00:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12], [Bob - 8]' }),
            },
        ];
        tracker.scanExistingChatMessages();
        await flush();

        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        expect(tracker.firstKeyCountTimestamp).toBe(t0);
        expect(tracker.lastKeyCountTimestamp).toBe(t0);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12, Bob: 8 });
        expect(tracker.keyCountMessages).toHaveLength(1);
        expect(tracker.getPartyMessageDuration()).toBe(0);
    });

    test('a key count on a fresh un-progressed run is the start anchor, not a completion', async () => {
        // The live race the tracker has to survive: a run started here, no wave
        // finished yet, and the run's own "Key counts" message arriving before
        // the 100 ms chat scan gets to it. Reading that as the completion would
        // end the run it was supposed to begin and bank a two-second run.
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        beTracking({ startTime: start, wavesCompleted: 0, currentWave: 0 });
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:00:02.000Z', 'Key counts: [Alice - 12]'));
        await flush();

        const anchor = Date.parse('2026-08-04T10:00:02.000Z');
        expect(completions).toHaveLength(0);
        expect(tracker.isTracking).toBe(true);
        expect(tracker.firstKeyCountTimestamp).toBe(anchor);
        expect(tracker.lastKeyCountTimestamp).toBe(anchor);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12 });
        expect(game.savedRuns).toHaveLength(0);
    });

    test('the real completion still ends that run, measured from the anchor', async () => {
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        beTracking({ startTime: start, wavesCompleted: 0, currentWave: 0, maxWaves: 10 });
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:00:02.000Z', 'Key counts: [Alice - 12]'));
        await flush();
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:34.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(completions).toHaveLength(1);
        expect(completions[0].validated).toBe(true);
        expect(completions[0].partyMessageDuration).toBe(272_000); // 10:00:02 → 10:04:34
    });

    test.each(['systemChatMessage.partyWaveFailed', 'systemChatMessage.partyFailed'])(
        'a party failure (%s) ends the run',
        async (key) => {
            beTracking();
            tracker.onChatMessage({
                message: {
                    chan: '/chat_channel_types/party',
                    isSystemMessage: true,
                    m: key,
                    t: '2026-08-04T10:04:00.000Z',
                },
            });
            await flush();

            expect(tracker.isTracking).toBe(false);
            expect(tracker.currentRun).toBeNull();
            expect(game.savedRuns).toHaveLength(0);
        }
    );

    /** A party chat message as `chat_message_received` carries it, the "Battle started" in the captured wire shape. */
    const battleStartedFor = (actionHrid, t = '2026-08-04T10:04:00.000Z') => ({
        message: buildPartyBattleStarted(actionHrid, t),
    });

    test('a battle started for another dungeon ends the run', async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.onChatMessage(battleStartedFor(LAIR));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
    });

    test('a battle started for the same dungeon leaves the run alone', async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.onChatMessage(battleStartedFor(DEN));
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.battleStartedTimestamp).toBe(Date.parse('2026-08-04T10:04:00.000Z'));
    });

    test('a battle started for a combat zone that is no dungeon leaves the run alone', async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.onChatMessage(battleStartedFor(FLY));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });

    test('a battle started for an action the game has no details for leaves the run alone', async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.onChatMessage(battleStartedFor('/actions/combat/not_in_the_table'));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });

    test.each([
        ['an empty systemMetadata', undefined],
        ['metadata with no actionHrid', '{"name":"Sinister Circus"}'],
        ['a non-string actionHrid', '{"actionHrid":42}'],
        ['metadata that is not JSON', 'not json'],
    ])('a battle started with %s leaves the run alone', async (_label, systemMetadata) => {
        beTracking({ dungeonHrid: DEN });
        const message = buildPartyBattleStarted(LAIR, '2026-08-04T10:04:00.000Z');
        if (systemMetadata === undefined) delete message.systemMetadata;
        else message.systemMetadata = systemMetadata;
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        tracker.onChatMessage({ message });
        await flush();
        errorSpy.mockRestore();

        expect(tracker.isTracking).toBe(true);
    });

    test('a battle started with no run in progress changes nothing', async () => {
        tracker.onChatMessage(battleStartedFor(LAIR));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.battleStartedTimestamp).toBe(Date.parse('2026-08-04T10:04:00.000Z'));
        expect(game.savedRuns).toEqual([]);
    });

    test("another dungeon's battle started leaves a solo run alone", async () => {
        beTracking({ dungeonHrid: DEN, partyNames: ['Marketcow'] });
        tracker.onChatMessage(battleStartedFor(LAIR));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });

    test("another dungeon's battle started leaves a paused run alone", async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.currentRun.pausedAt = Date.parse('2026-08-04T10:03:00.000Z');
        tracker.onChatMessage(battleStartedFor(LAIR));
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun).not.toBeNull();
    });

    test('a replayed old battle started leaves a restored run with no chat evidence alone', async () => {
        // No key count seen and no earlier party message: nothing for `predatesCurrentRun` to judge by
        beTracking({ dungeonHrid: DEN, restored: true });
        expect(tracker.chatClockOffset()).toBeNull();
        tracker.onChatMessage(battleStartedFor(LAIR, '2026-08-03T22:00:00.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun).not.toBeNull();
    });

    test('a battle started with an unreadable stamp leaves the run alone', async () => {
        beTracking({ dungeonHrid: DEN });
        tracker.onChatMessage(battleStartedFor(LAIR, 'not a date'));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });

    test('a battle started before the run began is about an earlier action and leaves it alone', async () => {
        beTracking({ dungeonHrid: DEN, anchoredAt: '2026-08-04T10:00:02.000Z' });
        tracker.onChatMessage(battleStartedFor(LAIR, '2026-08-04T09:30:00.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });
});

describe('a canceled battle start', () => {
    test('the ended message disarms a run no wave of which ever completed', async () => {
        // The phantom 15:47 "run": a failed ready-check posts Key counts and
        // then Battle ended a second later. The canceled start must not stay
        // armed as a run's beginning, or the next key count — minutes of
        // party-forming later — reads as its completion.
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: false }] });
        await tracker.onNewBattle({ wave: 1, battleId: 9, combatStartTime: '2026-08-04T10:26:30.000Z' });
        tracker.onChatMessage(keyCountsData('2026-08-04T10:26:30.000Z', '[Aster - 95] [Briar - 42]'));
        await flush();
        expect(tracker.isTracking).toBe(true);

        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: true,
                m: 'systemChatMessage.partyBattleEnded',
                t: '2026-08-04T10:26:31.000Z',
            },
        });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.firstKeyCountTimestamp).toBeNull();

        // The next key count, however much later, completes nothing
        tracker.onChatMessage(keyCountsData('2026-08-04T10:42:17.000Z', '[Aster - 95] [cove - 42]'));
        await flush();
        expect(mockStorage.storeFor('settings').get(`dungeonTracker_teamRuns_${game.characterId}`)).toBeUndefined();
    });

    test('a fight with waves already banked is left to the action feed', async () => {
        await beTracking({ wavesCompleted: 3 });

        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: true,
                m: 'systemChatMessage.partyBattleEnded',
                t: '2026-08-04T10:26:31.000Z',
            },
        });
        await flush();

        expect(tracker.isTracking).toBe(true);
    });
});

describe('per-wave timing', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    test('each wave is timed from its own start, not the constant run-start combatStartTime', async () => {
        // The real game sends the SAME combatStartTime on every wave's
        // new_battle — it is the combat action's (run's) start, not the wave's.
        // Timing a wave from it makes every entry the cumulative elapsed since
        // the run began, which is what wrecked the pace chip and the ETA.
        const RUN_START = '2026-08-04T10:00:00.000Z';
        const t0 = Date.parse(RUN_START);
        vi.useFakeTimers();
        vi.setSystemTime(t0);

        beTracking({ startTime: t0, currentWave: 1, wavesCompleted: 0, maxWaves: 10, waveTimes: [] });

        // Three waves, each ~10s apart on the wall clock, all carrying the same
        // (run-start) combatStartTime.
        for (let wave = 1; wave <= 3; wave++) {
            vi.setSystemTime(t0 + wave * 10_000);
            tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave, isDone: false } });
            tracker.startWave({ wave: wave + 1, battleId: 42, combatStartTime: RUN_START });
        }

        // Per-wave gaps (~10s each), not the cumulative 10s/20s/30s the old code
        // produced from the frozen run-start anchor.
        expect(tracker.waveTimes).toEqual([10_000, 10_000, 10_000]);

        const run = tracker.getCurrentRun();
        expect(run.avgWaveTime).toBe(10_000);
    });

    test('a missed completion runs waves into one entry, and the average still divides by the waves', () => {
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0);
        beTracking({ startTime: t0, currentWave: 1, wavesCompleted: 0, maxWaves: 10, waveTimes: [] });

        // Waves 2 and 3 never report: wave 4's completion carries 30s for three waves
        for (const wave of [1, 4, 5]) {
            vi.setSystemTime(t0 + wave * 10_000);
            tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave, isDone: false } });
        }

        expect(tracker.waveTimes).toEqual([10_000, 30_000, 10_000]);
        const run = tracker.getCurrentRun();
        expect(run.avgWaveTime).toBe(10_000);
        expect(run.estimatedTimeRemaining).toBe(50_000);
    });

    test('a run joined part-way divides by the waves it timed, not by the wave number', () => {
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0);
        beTracking({
            startTime: t0,
            currentWave: 6,
            wavesCompleted: 0,
            maxWaves: 10,
            waveTimes: [],
            joinedMidRun: true,
            joinedAtWave: 6,
        });

        for (const wave of [6, 7]) {
            vi.setSystemTime(t0 + (wave - 5) * 10_000);
            tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave, isDone: false } });
        }

        expect(tracker.getCurrentRun().avgWaveTime).toBe(10_000);
    });

    test('the stored average of a run with a missed completion divides by the waves too', async () => {
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0);
        beTracking({ startTime: t0, currentWave: 1, wavesCompleted: 0, maxWaves: 3, waveTimes: [] });
        const completions = [];
        const listener = (run, completed) => completed && completions.push(completed);
        tracker.onUpdate(listener);

        vi.setSystemTime(t0 + 30_000);
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 3, isDone: true } });
        await vi.advanceTimersByTimeAsync(60_000);
        tracker.offUpdate(listener);

        expect(completions[0]?.avgWaveTime).toBe(10_000);
    });

    test('wave 1 is timed from the run start, not a combatStartTime hours stale', async () => {
        // In continuous queued combat, combatStartTime is when the session's
        // fighting began — here 2.6 hours before this run. The old code
        // anchored wave 1 to it, recording one 9,500,000 ms wave that swamped
        // the average and drove the pace chip to −6000%.
        const runStart = Date.parse('2026-08-04T12:40:00.000Z');
        const staleCombatStart = '2026-08-04T10:00:00.000Z';
        vi.useFakeTimers();
        vi.setSystemTime(runStart);
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, ordinal: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 7, combatStartTime: staleCombatStart });
        await flush();
        expect(tracker.currentRun.startTime).toBe(runStart);

        vi.setSystemTime(runStart + 10_000);
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 1, isDone: false } });

        expect(tracker.waveTimes).toEqual([10_000]);
        expect(tracker.getCurrentRun().avgWaveTime).toBe(10_000);
    });

    test('a wave’s time is completion-to-completion, so it matches duration over wave count', async () => {
        // Fight 6s, then a 4s respawn gap before the next completion: the
        // stored history (duration ÷ waves) counts the gap, so the live wave
        // must too, or the pace reads spuriously "faster".
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0);
        beTracking({ startTime: t0, currentWave: 1, wavesCompleted: 0, maxWaves: 10, waveTimes: [] });

        vi.setSystemTime(t0 + 6_000); // wave 1 fight ends
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 1, isDone: false } });
        vi.setSystemTime(t0 + 10_000); // 4s gap, wave 2 starts
        tracker.startWave({ wave: 2, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        vi.setSystemTime(t0 + 16_000); // wave 2 fight ends (6s fight)
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 2, isDone: false } });

        // wave 1: 6s from run start; wave 2: 10s = 4s gap + 6s fight
        expect(tracker.waveTimes).toEqual([6_000, 10_000]);
    });

    test('getCurrentRun exposes the wave times so the split-time pace can sum them', () => {
        beTracking({ waveTimes: [3000, 5000, 4000], currentWave: 4, wavesCompleted: 3 });
        expect(tracker.getCurrentRun().waveTimes).toEqual([3000, 5000, 4000]);
    });
});

describe('finishing a run', () => {
    test('a second key count completes it, and the server’s clock is the duration', async () => {
        beTracking({
            waveTimes: [3000, 5000, 4000],
            maxWaves: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(completions).toHaveLength(1);

        const run = completions[0];
        expect(run.validated).toBe(true);
        expect(run.partyMessageDuration).toBe(272_000); // 4m32s between the two messages
        expect(run.totalTime).toBe(272_000);
        expect(run.avgWaveTime).toBe(4000); // (3000 + 5000 + 4000) / 3
        expect(run.fastestWave).toBe(3000);
        expect(run.slowestWave).toBe(5000);
        expect(run.wavesCompleted).toBe(10);
        expect(run.keyCountsMap).toEqual({ Alice: 11, Bob: 7 });
        expect(run.keyCountMessages).toHaveLength(2);
    });

    test('the completed run reaches history under the sorted team key, wave times included', async () => {
        beTracking({
            keyCountsMap: { Bob: 8, Alice: 12 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
            waveTimes: [3000, 5000, 4000],
        });
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Bob - 7], [Alice - 11]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].teamKey).toBe('Alice,Bob');
        // The per-wave times travel with the run: they are what the split-time
        // pace profile is built from, and history used to drop them on save
        expect(game.savedRuns[0].run).toEqual({
            timestamp: '2026-08-04T10:00:00.000Z',
            duration: 272_000,
            dungeonName: 'Chimerical Den',
            dungeonHrid: '/actions/combat/chimerical_den',
            tier: 0,
            keyCountsMap: { Alice: 11, Bob: 7 },
            waveTimes: [3000, 5000, 4000],
            avgWaveTime: 4000,
            // The party's "Key counts" messages timed this one, so it is stored as
            // server-validated — the distinction a solo run's wall-clock time lacks
            validated: true,
            // Watched from its own start, so it may set the recovery bound
            startRecovered: false,
            source: 'chat',
        });
    });

    test('the in-progress record is cleared when the run ends', async () => {
        beTracking({ keyCountsMap: { Alice: 12 }, anchoredAt: '2026-08-04T10:00:00.000Z' });
        await tracker.saveInProgressRun();
        expect(stored()).toBeDefined();

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(stored()).toBeUndefined();
        expect(tracker._lastCompletionTime).toBeGreaterThan(0);
    });

    test('a run with only a start message is not server-validated and is not saved', async () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 300_000);
        beTracking({ startTime: start, maxWaves: 10, wavesCompleted: 10, waveTimes: [] });
        tracker.firstKeyCountTimestamp = start;
        tracker.lastKeyCountTimestamp = start;

        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        await tracker.completeDungeon();

        expect(completions[0].validated).toBe(false);
        expect(completions[0].partyMessageDuration).toBeNull();
        expect(completions[0].totalTime).toBe(300_000); // falls back to the tracked wall clock
        expect(completions[0].avgWaveTime).toBe(0);
        expect(game.savedRuns).toHaveLength(0);
    });

    test('the completion timestamp becomes the next run’s start anchor', async () => {
        beTracking({ keyCountsMap: { Alice: 12 }, anchoredAt: '2026-08-04T10:00:00.000Z' });
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        const completion = Date.parse('2026-08-04T10:04:32.000Z');
        expect(tracker.pendingNextRunFirstKeyCount).toBe(completion);

        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 43, combatStartTime: '2026-08-04T10:04:33.000Z' });
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBe(completion);
        expect(tracker.lastKeyCountTimestamp).toBe(completion);
        expect(tracker.pendingNextRunFirstKeyCount).toBeNull();
    });

    test('a run part way through its waves treats an unanchored key count as the completion', async () => {
        // Not restored, but four waves deep: the start message must have been
        // missed, because the run has plainly been going for a while.
        beTracking({ startTime: Date.parse('2026-08-04T10:00:00.000Z'), maxWaves: 10, wavesCompleted: 4 });
        tracker.firstKeyCountTimestamp = null;
        tracker.lastKeyCountTimestamp = null;

        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(completions).toHaveLength(1);
        expect(completions[0].partyMessageDuration).toBe(272_000);
    });

    test('a websocket completion does not hand its start anchor to the next run', async () => {
        // The run ended on action_completed, so lastKeyCountTimestamp is still
        // this run's START. Carrying it forward would make the next run measure
        // both runs as one.
        const firstStart = Date.parse('2026-08-04T10:00:00.000Z');
        beTracking({
            currentWave: 10,
            wavesCompleted: 9,
            maxWaves: 10,
            keyCountsMap: { Alice: 12 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 0, isDone: true } });
        await flush();

        expect(completions).toHaveLength(1);
        expect(tracker.pendingNextRunFirstKeyCount).toBeNull();

        // The next run anchors on its own key count, and is measured on its own
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 43, combatStartTime: '2026-08-04T10:05:00.000Z' });
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBeNull();

        tracker.onChatMessage(keyCountsData('2026-08-04T10:05:01.000Z', 'Key counts: [Alice - 11]'));
        await flush();
        tracker.onChatMessage(keyCountsData('2026-08-04T10:09:33.000Z', 'Key counts: [Alice - 10]'));
        await flush();

        expect(completions).toHaveLength(2);
        expect(completions[1].partyMessageDuration).toBe(272_000); // this run alone
        expect(completions[1].partyMessageDuration).toBeLessThan(Date.now() - firstStart);
    });

    test('a restored run treats its first key count as the completion', async () => {
        // Restored mid-run: the start message was never seen, so the run's own
        // startTime stands in for it and this message ends the run.
        beTracking({
            startTime: Date.parse('2026-08-04T10:00:00.000Z'),
            maxWaves: 10,
            wavesCompleted: 10,
            restored: true,
        });
        tracker.firstKeyCountTimestamp = null;
        tracker.lastKeyCountTimestamp = null;

        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(completions).toHaveLength(1);
        expect(completions[0].validated).toBe(true);
        expect(completions[0].partyMessageDuration).toBe(272_000);
    });

    test('completing twice does nothing the second time', async () => {
        beTracking();
        tracker.firstKeyCountTimestamp = 1000;
        tracker.lastKeyCountTimestamp = 2000;
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        await tracker.completeDungeon();
        await tracker.completeDungeon();

        expect(completions).toHaveLength(1);
    });

    test('a callback that throws does not stop the others', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        beTracking();
        const seen = [];
        tracker.onUpdate(() => {
            throw new Error('boom');
        });
        tracker.onUpdate((run, completed) => seen.push(completed ?? 'update'));

        await tracker.completeDungeon();

        expect(seen.length).toBeGreaterThan(0);
        expect(error).toHaveBeenCalled();
    });

    test('a removed callback stops hearing about updates', () => {
        const calls = [];
        const cb = () => calls.push(1);
        tracker.onUpdate(cb);
        tracker.notifyUpdate();
        tracker.offUpdate(cb);
        tracker.notifyUpdate();
        expect(calls).toHaveLength(1);
    });
});

describe('waves completing over the websocket', () => {
    test('a wave completion records its time and advances the count', async () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 4000);
        beTracking({ startTime: start, currentWave: 3, wavesCompleted: 2 });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 3, isDone: false } });
        await flush();

        expect(tracker.waveTimes).toEqual([4000]);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
        expect(tracker.isTracking).toBe(true);
    });

    test('the last wave reports itself as wave 0, and the run still counts fifty', async () => {
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10 });
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 0, isDone: true } });
        await flush();

        expect(completions).toHaveLength(1);
        expect(completions[0].wavesCompleted).toBe(10);
    });

    test('finishing early is a reset, not a completion', async () => {
        beTracking({ currentWave: 4, wavesCompleted: 3, maxWaves: 10 });
        await tracker.saveInProgressRun();
        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 4, isDone: true } });
        await flush();

        expect(completions).toHaveLength(0);
        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(stored()).toBeUndefined();
    });

    test('a restored run with no wave start time records no wave time', async () => {
        beTracking({ currentWave: 5, wavesCompleted: 4 });
        // No anchor for the wave in progress: neither its start nor the
        // previous wave's end is known after a restore
        tracker.waveStartTime = null;
        tracker.lastWaveEndTime = null;

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 5, isDone: false } });
        await flush();

        expect(tracker.waveTimes).toEqual([]);
        expect(tracker.currentRun.wavesCompleted).toBe(5);
    });

    test('an ordinary combat zone completion is not a wave', () => {
        beTracking();
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: FLY, wave: 3, isDone: true } });
        expect(tracker.isTracking).toBe(true);
        expect(tracker.waveTimes).toEqual([]);
    });

    test('a dungeon action with no wave field is not a wave either', () => {
        beTracking();
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, isDone: true } });
        expect(tracker.isTracking).toBe(true);
        expect(tracker.waveTimes).toEqual([]);
    });

    test('nothing happens when not tracking', () => {
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 3, isDone: true } });
        expect(tracker.isTracking).toBe(false);
    });
});

describe('the action queue changing under the run', () => {
    test('a dungeon marked done before the waves ran out ends the run', async () => {
        beTracking({ wavesCompleted: 4, maxWaves: 10 });
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, isDone: true }] });
        await flush();
        expect(tracker.isTracking).toBe(false);
    });

    test('a dungeon marked done with every wave finished is left for action_completed', async () => {
        beTracking({ wavesCompleted: 10, maxWaves: 10 });
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, isDone: true }] });
        await flush();
        expect(tracker.isTracking).toBe(true);
    });

    test('a non-dungeon action in the queue is ignored', () => {
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: FLY, isDone: false }] });
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a message with no actions is harmless', () => {
        expect(() => tracker.onActionsUpdated({})).not.toThrow();
    });
});

describe('what the panel is shown', () => {
    test('nothing while there is no run', () => {
        expect(tracker.getCurrentRun()).toBeNull();
    });

    test('elapsed time is measured from the server’s start, not the local one', () => {
        vi.useFakeTimers();
        const serverStart = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(serverStart + 120_000);
        beTracking({ startTime: serverStart + 30_000, waveTimes: [4000, 6000], wavesCompleted: 2, maxWaves: 10 });
        tracker.waveStartTime = new Date(serverStart + 100_000);
        tracker.firstKeyCountTimestamp = serverStart;

        const run = tracker.getCurrentRun();

        expect(run.totalElapsed).toBe(120_000);
        expect(run.currentWaveElapsed).toBe(20_000);
        expect(run.avgWaveTime).toBe(5000);
        expect(run.fastestWave).toBe(4000);
        expect(run.slowestWave).toBe(6000);
        expect(run.estimatedTimeRemaining).toBe(40_000); // 8 waves left at 5s each
        expect(run.dungeonName).toBe('Chimerical Den');
    });

    test('without a server timestamp the tracked start is used', () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 60_000);
        beTracking({ startTime: start, waveTimes: [] });

        const run = tracker.getCurrentRun();
        expect(run.totalElapsed).toBe(60_000);
        expect(run.estimatedTimeRemaining).toBe(0);
        expect(run.avgWaveTime).toBe(0);
    });
});

describe('the team key the panel scopes to', () => {
    const PARTY = ['Alice', 'Marketcow'];
    const savedKey = () => dungeonTrackerStorage.saveTeamRun.mock.calls[0][0];

    test('a party run reports the key its clear is saved under', async () => {
        beTracking({ partyNames: PARTY, keyCountsMap: { Marketcow: 3, Alice: 5 }, anchoredAt: '2026-08-04T10:00:00Z' });
        const scoped = tracker.getCurrentRun().teamKey;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp + 600_000;

        await tracker.completeDungeon({ fromKeyCountMessage: true });

        expect(scoped).toBe('Alice,Marketcow');
        expect(savedKey()).toBe(scoped);
    });

    test('a solo run reports the key its clear is saved under', async () => {
        beTracking({ partyNames: ['Marketcow'], wavesCompleted: 10, maxWaves: 10 });
        const scoped = tracker.getCurrentRun().teamKey;

        await tracker.completeDungeon();

        expect(scoped).toBe('Marketcow');
        expect(savedKey()).toBe(scoped);
    });

    test('a party with no key counts yet is named by its roster', () => {
        beTracking({ partyNames: PARTY });
        expect(tracker.getCurrentRun().teamKey).toBe('Alice,Marketcow');
    });

    test('key counts naming a previous party give way to the roster', () => {
        beTracking({ partyNames: PARTY, keyCountsMap: { Marketcow: 3, Departed: 5 } });
        expect(tracker.getCurrentRun().teamKey).toBe('Alice,Marketcow');
    });

    test('a run with neither roster nor key counts is unknown', () => {
        beTracking({ partyNames: null });
        expect(tracker.getCurrentRun().teamKey).toBeNull();
    });

    test('a run with no roster takes the key counts', () => {
        beTracking({ partyNames: null, keyCountsMap: { Marketcow: 3, Alice: 5 } });
        expect(tracker.getCurrentRun().teamKey).toBe('Alice,Marketcow');
    });
});

describe('a run the fight says was solo', () => {
    /**
     * A solo run posts no "Key counts" party messages, so anything in the party
     * chat log belongs to something else — another member's dungeon, an older
     * run, or, in the reported case, the player's own party join an hour and a
     * half earlier and a Pirate Cove from two days before. The reported panel
     * read "Chat: 92:39" for a run whose real length averages about twelve
     * minutes.
     */
    const SOLO = ['Marketcow'];
    const PARTY = ['Alice', 'Marketcow'];

    test('the elapsed figure is the run’s own clock, never a chat timestamp', () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 11 * 60_000);
        beTracking({ startTime: start, partyNames: SOLO });
        // Something in the party log left an anchor 92 minutes back
        tracker.firstKeyCountTimestamp = start - 81 * 60_000;

        const run = tracker.getCurrentRun();
        expect(run.totalElapsed).toBe(11 * 60_000);
        expect(run.elapsedFromPartyChat).toBe(false);
    });

    test('a party run still takes the server timestamp, exactly as before', () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 60_000);
        beTracking({ startTime: start, partyNames: PARTY });
        tracker.firstKeyCountTimestamp = start - 30_000;

        const run = tracker.getCurrentRun();
        expect(run.totalElapsed).toBe(90_000);
        expect(run.elapsedFromPartyChat).toBe(true);
    });

    test('a roster the fight never stated is treated as a party run, as it always was', () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 60_000);
        beTracking({ startTime: start, partyNames: null });
        tracker.firstKeyCountTimestamp = start - 30_000;

        expect(tracker.getCurrentRun().totalElapsed).toBe(90_000);
    });

    test('a party member’s key count neither anchors nor completes it', async () => {
        beTracking({ partyNames: SOLO, wavesCompleted: 2 });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:05:00.000Z', 'Key counts: [Alice - 3], [Bob - 3]'));
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.isTracking).toBe(true);
        expect(game.savedRuns).toHaveLength(0);
    });

    test('the chat scan does not run for it at all', () => {
        beTracking({ partyNames: SOLO });
        tracker.recentChatMessages = [
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T09:59:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 3]' }),
            },
        ];

        tracker.scanExistingChatMessages();

        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.currentRun.keyCountsMap).toEqual({});
    });

    test('joined part-way, it is still honestly labelled as watched', () => {
        vi.useFakeTimers();
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(start + 90_000);
        beTracking({ startTime: start, partyNames: SOLO, joinedMidRun: true, joinedAtWave: 8 });
        // Even a recovery somehow written onto it may not turn it into a whole run
        tracker.currentRun.startRecovered = true;
        tracker.currentRun.recoveredStartTime = start - 40 * 60_000;

        const run = tracker.getCurrentRun();
        expect(run.elapsedIsSinceNoticed).toBe(true);
        expect(run.startRecovered).toBe(false);
        expect(run.totalElapsed).toBe(90_000);
    });

    test('a party run’s stale chat anchor is refused: no run takes two days', () => {
        vi.useFakeTimers();
        const now = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(now);
        beTracking({ startTime: now - 60_000, partyNames: PARTY });
        // A different dungeon's key counts, still in the party log from two days ago
        tracker.recentChatMessages = [
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-02T11:30:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 9], [Marketcow - 9]' }),
            },
        ];

        tracker.scanExistingChatMessages();

        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.currentRun.keyCountsMap).toEqual({});
    });

    test('a party run’s fresh chat anchor is still adopted', () => {
        vi.useFakeTimers();
        const now = Date.parse('2026-08-04T10:00:00.000Z');
        vi.setSystemTime(now);
        beTracking({ startTime: now - 60_000, partyNames: PARTY });
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:57:00.000Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T09:58:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 9], [Marketcow - 9]' }),
            },
        ];

        tracker.scanExistingChatMessages();

        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse('2026-08-04T09:58:00.000Z'));
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 9, Marketcow: 9 });
    });
});

describe('waking the computer back up', () => {
    /** Hide the tab and show it again, with `gapMs` of wall clock passing in between. */
    function tabCycle(gapMs) {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
        vi.setSystemTime(Date.now() + gapMs);
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
    }

    test('an ordinary tab switch is not a hibernation', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        tracker.setupHibernationDetection();
        beTracking();

        // A second and a half away from the tab: the page ran the whole time
        tabCycle(1500);
        await flush();

        expect(tracker.hibernationDetected).toBe(false);
        expect(tracker.currentRun.hibernationDetected).toBeFalsy();
    });

    test('a minute in a throttled background tab is not a hibernation either', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        tracker.setupHibernationDetection();
        beTracking();

        // Chrome wakes a hidden page's timers about once a minute; that is
        // throttling, not a machine that stopped running
        tabCycle(60_000);
        await flush();

        expect(tracker.hibernationDetected).toBe(false);
    });

    test('wall time the page never executed is', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        tracker.setupHibernationDetection();
        beTracking();

        // Ten minutes of wall clock with no heartbeat in between: the machine slept
        tabCycle(10 * 60_000);
        await flush();

        expect(tracker.hibernationDetected).toBe(true);
        expect(tracker.getCurrentRun().hibernationDetected).toBe(true);
        expect(stored().hibernationDetected).toBe(true);
    });

    test('a sleep with the tab in front is caught by the heartbeat alone', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        tracker.setupHibernationDetection();
        beTracking();

        // No visibilitychange at all — the beat comes back an hour late
        vi.setSystemTime(Date.now() + 60 * 60_000);
        vi.advanceTimersByTime(1000);
        await flush();

        expect(tracker.hibernationDetected).toBe(true);
    });

    test('a sleep outside a run flags nothing', () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        tracker.setupHibernationDetection();

        tabCycle(10 * 60_000);

        expect(tracker.hibernationDetected).toBe(false);
    });

    test('a new run starts unflagged', async () => {
        tracker.hibernationDetected = true;
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 5, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.hibernationDetected).toBe(false);
        expect(tracker.currentRun.hibernationDetected).toBe(false);
    });
});

describe('picking the run back up on page load', () => {
    /**
     * Page load has no battleId, so it cannot tell this run's record from the
     * previous run's. Every restore therefore waits for a `new_battle` to say
     * which battle is actually in front of us; these tests drive that pair.
     */
    function parkRun(overrides = {}) {
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 0,
            startTime: Date.now() - 60_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000],
            lastUpdateTime: Date.now(),
            ...overrides,
        });
    }

    test('page load notes the dungeon and leaves the record for the battle to judge', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        parkRun();

        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: DEN, tier: 0 });
        // Neither promoted nor discarded: the guarded restore has yet to see it
        expect(stored()).toMatchObject({ battleId: 42, wavesCompleted: 4 });
    });

    test('an offline gap into a different battle does not graft the old run onto the new one', async () => {
        // The corruption: a repeating dungeon action keeps its hrid across run
        // boundaries, so a reconnect longer than a ~35s wave but shorter than the
        // record's ten-minute staleness bound lands on a *new* battle with the old
        // record still reading fresh. Matching on dungeonHrid alone grafted wave 20,
        // its wave times and its key-count anchor onto a run that never had them —
        // and the pre-gap anchor paired with a post-gap completion banked as a
        // "validated" duration spanning the gap.
        game.dungeonInfo[DEN] = { name: 'Chimerical Den', maxWaves: 50 };
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        const beforeGap = Date.now() - 9 * 60 * 1000;
        parkRun({
            battleId: 1001,
            startTime: beforeGap,
            currentWave: 20,
            maxWaves: 50,
            wavesCompleted: 19,
            waveTimes: [3000, 4000, 5000],
            firstKeyCountTimestamp: beforeGap,
            lastKeyCountTimestamp: beforeGap,
            keyCountsMap: { Alice: 11, Marketcow: 9 },
            partyNames: ['Alice', 'Marketcow'],
        });

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({ wave: 2, battleId: 2002, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentBattleId).toBe(2002);
        expect(tracker.currentRun.currentWave).toBe(2);
        // Nothing of run 1001 survives: no wave-20 progress, no wave times, and no
        // anchor that would measure this run from before the gap
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.waveTimes).toEqual([]);
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.lastKeyCountTimestamp).toBeNull();
        expect(tracker.currentRun.keyCountsMap).toBeUndefined();
        expect(tracker.restoredMidRun).toBe(false);
        // This run's own record replaces the stale one
        expect(stored()).toMatchObject({ battleId: 2002, wavesCompleted: 0 });
    });

    test('a battle that names the saved run restores it whole', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        const recovered = Date.parse('2026-08-04T10:00:00.000Z');
        parkRun({
            waveTimes: [3000, 3500],
            lastWaveEndTime: 9000,
            waveStartTime: new Date(8000).toISOString(),
            keyCountsMap: { Alice: 11, Marketcow: 9 },
            firstKeyCountTimestamp: recovered,
            lastKeyCountTimestamp: recovered,
            battleStartedTimestamp: recovered - 1000,
            keyCountMessages: [{ timestamp: recovered, keyCountsMap: { Alice: 11 }, text: 'Key counts (start)' }],
            hibernationDetected: true,
            joinedMidRun: true,
            joinedAtWave: 3,
            startRecovered: true,
            recoveredStartTime: recovered,
            partyNames: ['Alice', 'Marketcow'],
        });

        await tracker.checkForActiveDungeon();
        // No roster on this message, so the record's own has to survive the trip
        await tracker.onNewBattle({ wave: 6, battleId: 42 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.restoredMidRun).toBe(true);
        expect(tracker.currentBattleId).toBe(42);
        expect(tracker.waveTimes).toEqual([3000, 3500]);
        expect(tracker.firstKeyCountTimestamp).toBe(recovered);
        expect(tracker.lastKeyCountTimestamp).toBe(recovered);
        expect(tracker.battleStartedTimestamp).toBe(recovered - 1000);
        expect(tracker.keyCountMessages).toHaveLength(1);
        expect(tracker.hibernationDetected).toBe(true);
        expect(tracker.joinedMidRun).toBe(true);
        expect(tracker.currentRun).toMatchObject({
            dungeonHrid: DEN,
            tier: 0,
            startTime: Date.now() - 60_000,
            // The record's own wave; the restore replaces nothing it carries
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            keyCountsMap: { Alice: 11, Marketcow: 9 },
            hibernationDetected: true,
            joinedMidRun: true,
            joinedAtWave: 3,
            startRecovered: true,
            recoveredStartTime: recovered,
            partyNames: ['Alice', 'Marketcow'],
        });
        // The page-load arm is spent, so a wave-1 resend cannot read as a fresh start
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a restored run still learns the roster the battle carries', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        parkRun({ partyNames: null });

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({
            wave: 6,
            battleId: 42,
            players: [{ character: { name: 'Marketcow' } }, { character: { name: 'Alice' } }],
        });
        await flush();

        expect(tracker.currentRun.partyNames).toEqual(['Alice', 'Marketcow']);
    });

    test('a stale record is refused by the battle that follows the page load', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        parkRun({ lastUpdateTime: Date.now() - 11 * 60 * 1000 });

        await tracker.checkForActiveDungeon();
        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: DEN, tier: 1 });

        await tracker.onNewBattle({ wave: 6, battleId: 42 });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(stored()).toMatchObject({ battleId: 42, wavesCompleted: 0 });
    });

    test('a completion seconds ago blocks the pickup too', async () => {
        // The record belongs to the run that just ended, and its clear may still
        // be in flight.
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        parkRun();
        tracker._lastCompletionTime = Date.now() - 1000;

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({ wave: 6, battleId: 42 });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a record with no battle to tie it to is not picked up', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        parkRun({ battleId: undefined });

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({ wave: 6, battleId: 42 });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('no dungeon running means nothing to pick up', async () => {
        game.actions = [{ actionHrid: FLY, isDone: false }];
        await tracker.checkForActiveDungeon();
        expect(tracker.isTracking).toBe(false);
        expect(tracker.pendingDungeonInfo).toBeNull();
    });

    test('a picked-up run reads its next key count as the completion', async () => {
        // Restored, so its own start message was never seen — even at wave 0.
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        parkRun({
            startTime: Date.parse('2026-08-04T10:00:00.000Z'),
            currentWave: 1,
            maxWaves: 10,
            wavesCompleted: 0,
            waveTimes: [],
        });

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({ wave: 1, battleId: 42 });
        await flush();
        expect(tracker.restoredMidRun).toBe(true);

        const completions = [];
        tracker.onUpdate((run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(completions).toHaveLength(1);
        expect(completions[0].partyMessageDuration).toBe(272_000);
    });

    test('a record for a different dungeon only leaves pending info', async () => {
        game.actions = [{ actionHrid: LAIR, difficultyTier: 0, isDone: false }];
        parkRun();

        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: LAIR, tier: 0 });
    });

    test('a dungeon swapped during the reload does not inherit the old dungeon\u2019s record', async () => {
        // The record and the battle agree on battleId \u2014 the sharpest case the
        // deferred restore has to refuse, because battle identity alone would let
        // Chimerical Den\u2019s wave 4, its wave times and its key-count anchor
        // through onto a Sinister Circus run.
        game.actions = [{ actionHrid: LAIR, difficultyTier: 2, isDone: false }];
        parkRun({ keyCountsMap: { Alice: 11 }, firstKeyCountTimestamp: Date.now() - 60000 });

        await tracker.checkForActiveDungeon();
        expect(tracker.pendingDungeonInfo).toEqual({ dungeonHrid: LAIR, tier: 2 });

        await tracker.onNewBattle({ wave: 3, battleId: 42 });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.dungeonHrid).toBe(LAIR);
        expect(tracker.currentRun.tier).toBe(2);
        expect(tracker.currentRun.maxWaves).toBe(12);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.waveTimes).toEqual([]);
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        // The Den record is gone, replaced by this run's own
        expect(stored()).toMatchObject({ dungeonHrid: LAIR, battleId: 42, wavesCompleted: 0 });
    });

    test('a key count arriving before the battle that restores the run is ignored', async () => {
        // Nothing may act on a run that has not been verified yet. The cost of
        // deferring is this one message; the alternative was consuming it against
        // whichever run the record happened to describe.
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        parkRun();

        await tracker.checkForActiveDungeon();
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11]'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(game.savedRuns).toEqual([]);
    });
});

describe('scanning chat already on screen', () => {
    test('the newest key counts in memory become the run’s counts', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
        beTracking();
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:59:00.000Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T10:00:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12], [Bob - 8]' }),
            },
        ];

        tracker.scanExistingChatMessages();
        await flush();

        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12, Bob: 8 });
        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse('2026-08-04T10:00:00.000Z'));
        expect(tracker.lastKeyCountTimestamp).toBe(tracker.firstKeyCountTimestamp);
        expect(tracker.battleStartedTimestamp).toBe(Date.parse('2026-08-04T09:59:00.000Z'));
        expect(tracker.keyCountMessages).toHaveLength(1);
    });

    test('an anchor already carried forward is not overwritten by the scan', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:01:00.000Z'));
        beTracking();
        tracker.firstKeyCountTimestamp = 1234;
        tracker.lastKeyCountTimestamp = 1234;
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:59:59.990Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T10:00:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12]' }),
            },
        ];

        tracker.scanExistingChatMessages();
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBe(1234);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12 });
    });

    test('scanning while not tracking does nothing', () => {
        tracker.recentChatMessages = [
            {
                m: 'systemChatMessage.partyKeyCount',
                t: '2026-08-04T10:00:00.000Z',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12]' }),
            },
        ];
        tracker.scanExistingChatMessages();
        expect(tracker.firstKeyCountTimestamp).toBeNull();
    });

    test('an in-memory key count with an unreadable time gives its counts and no anchor', async () => {
        // The counts parse from systemMetadata, the time does not parse from `t`.
        // A NaN anchor would read as "already anchored" to every `=== null` test
        // and lose to every comparison after it, stranding the run unbanked.
        beTracking();
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:59:00.000Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: 'the server sent nonsense',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12], [Bob - 8]' }),
            },
        ];

        tracker.scanExistingChatMessages();
        await flush();

        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12, Bob: 8 });
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.lastKeyCountTimestamp).toBeNull();
        expect(tracker.keyCountMessages).toEqual([]);
    });

    test('a run left unanchored by an unreadable time still banks on the next key count', async () => {
        beTracking();
        tracker.recentChatMessages = [
            battleStartedMsg('2026-08-04T09:59:00.000Z'),
            {
                m: 'systemChatMessage.partyKeyCount',
                t: 'the server sent nonsense',
                systemMetadata: JSON.stringify({ keyCountString: 'Key counts: [Alice - 12], [Bob - 8]' }),
            },
        ];
        tracker.scanExistingChatMessages();
        await flush();

        // The recovery path: no anchor, so the next key count is the completion
        // and currentRun.startTime is the start.
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(272_000);
    });

    test('a DOM key-counts line whose stamp does not parse gives its counts and no anchor', async () => {
        // No messages in memory, so the DOM fallback runs. The line opens with `[`
        // (so it is not filtered as a player message) but carries no readable stamp.
        beTracking();
        tracker.recentChatMessages = [];
        document.body.innerHTML = '';
        const node = document.createElement('div');
        node.className = 'ChatMessage_chatMessage__abc';
        node.textContent = '[??] Key counts: [Alice - 12], [Bob - 8]';
        const started = document.createElement('div');
        started.className = 'ChatMessage_chatMessage__abc';
        started.textContent = '[08/04 10:00:00 AM] Battle started: Chimerical Den';
        document.body.appendChild(started);
        document.body.appendChild(node);

        tracker.scanExistingChatMessages();
        await flush();

        expect(tracker.currentRun.keyCountsMap).toEqual({ Alice: 12, Bob: 8 });
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.lastKeyCountTimestamp).toBeNull();
        expect(tracker.keyCountMessages).toEqual([]);

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(272_000);
    });
});

describe('rebuilding history from the chat log', () => {
    function chatLog(entries) {
        document.body.innerHTML = '';
        for (const entry of entries) {
            const node = document.createElement('div');
            node.className = 'ChatMessage_chatMessage__abc';
            if (entry.username) {
                const name = document.createElement('span');
                name.className = 'ChatMessage_username__x';
                name.textContent = entry.username;
                node.appendChild(name);
            }
            const body = document.createElement('span');
            body.textContent = entry.text;
            node.appendChild(body);
            document.body.appendChild(node);
        }
    }

    const year = new Date().getFullYear();
    const at = (h, m, s) => new Date(year, 7, 4, h, m, s, 0);

    test('a key-to-key pair becomes a run, dated and named', async () => {
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12], [Bob - 8]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11], [Bob - 7]' },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(1);
        expect(result.teams).toEqual(['Alice,Bob']);
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toEqual({
            timestamp: at(10, 0, 5).toISOString(),
            duration: 272_000,
            dungeonName: 'Chimerical Den',
        });
    });

    test('a browser that writes "pm" in lowercase backfills the same run', async () => {
        chatLog([
            { text: '[08/04 10:00:00 pm] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 pm] Key counts: [Alice - 12], [Bob - 8]' },
            { text: '[08/04 10:04:37 p.m.] Key counts: [Alice - 11], [Bob - 7]' },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(1);
        expect(game.savedRuns[0].run).toEqual({
            timestamp: at(22, 0, 5).toISOString(),
            duration: 272_000,
            dungeonName: 'Chimerical Den',
        });
    });

    test('a backfilled run of the dungeon being run now gets its dungeon, and never a guessed tier', async () => {
        // Chat carries no tier, and the dungeon running when Backfill is pressed
        // (here Chimerical Den T2) says nothing about which tier an older run was.
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, isDone: false }];
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11]' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.tier).toBeUndefined();
        expect(game.savedRuns[0].run.dungeonHrid).toBe(DEN);
    });

    test('a backfilled run of a different dungeon than the one running now stays untiered', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, isDone: false }];
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Sinister Circus' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11]' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.tier).toBeUndefined();
        expect(game.savedRuns[0].run.dungeonName).toBe('Sinister Circus');
    });

    test('with no dungeon running, a backfilled run is untiered as before', async () => {
        game.actions = [];
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11]' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns[0].run.tier).toBeUndefined();
    });

    test('a failed run is not a run', async () => {
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:02:00 AM] Party failed on wave 7' },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(0);
        expect(game.savedRuns).toHaveLength(0);
    });

    test('a canceled run is not a run either', async () => {
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:02:00 AM] Battle ended: Chimerical Den' },
        ]);

        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
    });

    test('a locally timed failed attempt on a known-slow clock is dated on the server clock', async () => {
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        const startAt = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(startAt + 120_000);
        resetServerClock();
        // This device runs 2 h slow; the server clock is known
        learnServerClock(Date.now() + 2 * 60 * 60 * 1000, Date.now());
        try {
            await tracker.recordAttempt({
                run: {
                    dungeonHrid: DEN,
                    tier: 1,
                    startTime: startAt,
                    partyNames: ['Marketcow'],
                    wavesCompleted: 3,
                    currentWave: 4,
                },
                result: 'fail',
                endTimestamp: startAt + 120_000,
                endFromServer: false,
                soloName: 'Marketcow',
            });
            const { run } = game.savedRuns.at(-1);
            expect(run.timestamp).toBe('2026-08-04T12:00:00.000Z');
            expect(run.duration).toBe(120_000);
        } finally {
            resetServerClock();
            vi.useRealTimers();
        }
    });

    test('with failed runs recorded, a fail and a cancel are saved as what they were', async () => {
        game.recordAttempts = true;
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:02:00 AM] Party failed on wave 7' },
            { text: '[08/04 10:03:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:03:05 AM] Key counts: [Alice - 11]' },
            { text: '[08/04 10:04:05 AM] Battle ended: Chimerical Den' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns.map(({ run }) => [run.result, run.duration, run.dungeonName])).toEqual([
            ['fail', 115_000, 'Chimerical Den'],
            ['cancel', 60_000, 'Chimerical Den'],
        ]);
    });

    test('with failed runs recorded, a "Battle ended" just before "Party failed" is one fail', async () => {
        game.recordAttempts = true;
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:02:00 AM] Battle ended: Chimerical Den' },
            { text: '[08/04 10:02:01 AM] Party failed on wave 7' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns.map(({ run }) => [run.result, run.duration])).toEqual([['fail', 116_000]]);
    });

    test('with failed runs recorded, a ready-check that fell through a second later is still nothing', async () => {
        game.recordAttempts = true;
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:00:06 AM] Battle ended: Chimerical Den' },
        ]);

        await tracker.backfillFromChatHistory();

        expect(game.savedRuns).toEqual([]);
    });

    test('a run after a canceled Pirate Cove is filed under the Sinister Circus the party started next', async () => {
        // The live chat around the reported 1608:19 run, as the DOM renders it,
        // Toolasha's own "[Run #N: …]" and "[canceled]" labels included. The
        // tail of the Cove session, its next start canceled, and a day later a
        // new party's Sinister Circus.
        vi.setSystemTime(new Date(2026, 8, 27, 14, 0, 0));
        const five = '[MrChilimby - 49] [Sarin - 49] [Millennium44 - 50] [feagle - 36] [ZazzBlammymataz - 50]';
        const fiveLater = '[MrChilimby - 48] [Sarin - 48] [Millennium44 - 49] [feagle - 35] [ZazzBlammymataz - 49]';
        chatLog([
            { text: '[9/26 9:20:00 AM] Battle started: Pirate Cove' },
            { text: '[9/26 9:58:13 AM] Key counts: [Millennium44 - 60] [Alice - 58] [Run #39: 31m 14s]' },
            { text: '[9/26 10:29:27 AM] Key counts: [Millennium44 - 59] [Alice - 57] [canceled]' },
            { text: '[9/26 10:29:28 AM] Millennium44 is not ready.' },
            { text: '[9/26 10:29:40 AM] Battle ended: Pirate Cove' },
            { text: '[9/27 12:58:10 PM] Battle started: Sinister Circus' },
            { text: `[9/27 12:58:18 PM] Key counts: ${five} [Run #1: 19m 28s] [Avg last 1: 19m 28s]` },
            { text: `[9/27 1:17:46 PM] Key counts: ${fiveLater}` },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(2);
        const byDungeon = Object.fromEntries(
            game.savedRuns.map(({ teamKey, run }) => [run.dungeonName, { teamKey, run }])
        );
        expect(byDungeon['Pirate Cove'].run).toEqual({
            timestamp: new Date(2026, 8, 26, 9, 58, 13).toISOString(),
            duration: 31 * 60_000 + 14_000,
            dungeonName: 'Pirate Cove',
        });
        expect(byDungeon['Sinister Circus'].teamKey).toBe('Millennium44,MrChilimby,Sarin,ZazzBlammymataz,feagle');
        expect(byDungeon['Sinister Circus'].run).toEqual({
            timestamp: new Date(2026, 8, 27, 12, 58, 18).toISOString(),
            duration: 19 * 60_000 + 28_000,
            dungeonName: 'Sinister Circus',
        });
    });

    test('two key counts a day apart are not a run, even with nothing between them', async () => {
        vi.setSystemTime(new Date(2026, 8, 27, 14, 0, 0));
        chatLog([
            { text: '[9/26 10:29:27 AM] Key counts: [Millennium44 - 59] [Alice - 57]' },
            { text: '[9/27 12:58:18 PM] Key counts: [Millennium44 - 50] [Alice - 56]' },
        ]);

        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
        expect(game.savedRuns).toEqual([]);
    });

    test('player chatter is skipped, however much it looks like a key count', async () => {
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { username: 'Alice', text: 'Alice: Key counts: [Alice - 99]' },
            { text: 'Someone: Key counts: [Bob - 99]' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11]' },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(1);
        expect(result.teams).toEqual(['Alice']);
    });

    test("player chatter under the game's current markup is skipped too", async () => {
        // The game renamed ChatMessage_username to ChatMessage_name with a
        // CharacterName element inside, and player messages open with a
        // [timestamp] — which also defeats the text fallback. Only the class
        // check can catch these; live DOM verified 2026-08-17.
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:05 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:04:37 AM] Key counts: [Alice - 11]' },
        ]);
        const chatter = document.createElement('div');
        chatter.className = 'ChatMessage_chatMessage__abc';
        const name = document.createElement('span');
        name.className = 'ChatMessage_name__1UZ8t';
        const inner = document.createElement('span');
        inner.className = 'CharacterName_name__1amXp';
        inner.textContent = 'Mallory';
        name.appendChild(inner);
        chatter.appendChild(name);
        const body = document.createElement('span');
        body.textContent = '[08/04 10:02:00 AM] Mallory: Key counts: [Mallory - 99]';
        chatter.appendChild(body);
        document.body.insertBefore(chatter, document.body.children[2]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(1);
        expect(result.teams).toEqual(['Alice']);
    });

    test('three key counts in a row are two runs', async () => {
        chatLog([
            { text: '[08/04 10:00:00 AM] Battle started: Chimerical Den' },
            { text: '[08/04 10:00:00 AM] Key counts: [Alice - 12]' },
            { text: '[08/04 10:05:00 AM] Key counts: [Alice - 11]' },
            { text: '[08/04 10:10:00 AM] Key counts: [Alice - 10]' },
        ]);

        const result = await tracker.backfillFromChatHistory();

        expect(result.runsAdded).toBe(2);
        expect(game.savedRuns.map((r) => r.run.duration)).toEqual([300_000, 300_000]);
    });

    test('an empty chat is not an error', async () => {
        chatLog([]);
        expect(await tracker.backfillFromChatHistory()).toEqual({ runsAdded: 0, teams: [] });
    });

    test('messages without a parseable timestamp are skipped', async () => {
        chatLog([{ text: 'Key counts: [Alice - 12]' }, { text: 'Key counts: [Alice - 11]' }]);
        expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
    });
});

describe('switching characters', () => {
    test('cleanup unhooks everything and forgets the run', async () => {
        await tracker.initialize();
        expect(Object.keys(game.wsHandlers).sort()).toEqual([
            'action_completed',
            'actions_updated',
            'chat_message_received',
            'new_battle',
        ]);

        beTracking();
        await tracker.saveInProgressRun();

        await tracker.cleanup();

        expect(Object.keys(game.wsHandlers)).toHaveLength(0);
        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(tracker.recentChatMessages).toEqual([]);
        expect(tracker.isInitialized).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('cleanup drops the just-completed veto that would refuse the next character', async () => {
        // `canRestoreRecord` refuses any record for five seconds after a run
        // completes, because that run's own record may still be being cleared.
        // Switch characters inside those five seconds and the veto is applied
        // to the arriving character's record instead — which is live, not
        // stale, so their in-progress run is silently dropped.
        tracker._lastCompletionTime = Date.now();

        await tracker.cleanup();

        expect(tracker._lastCompletionTime).toBe(0);
        expect(tracker.canRestoreRecord({ battleId: 42, lastUpdateTime: Date.now() }, 42)).toBe(true);
    });

    test('a record read that lands after the switch is not restored', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 0,
            startTime: Date.now() - 60_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000],
            lastUpdateTime: Date.now(),
        });

        // The read was issued for market123; the player is on the alt by the
        // time it lands. Restoring now would leave the alt tracking the main's
        // run — and the run that eventually completes is written into the alt's
        // history with the main's start time and wave times.
        mockStorage.get.mockImplementationOnce(async (key, storeName = 'settings', fallback = null) => {
            game.characterId = 'alt456';
            const store = mockStorage.storeFor(storeName);
            return store.has(key) && store.get(key) != null ? store.get(key) : fallback;
        });

        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
    });

    test('a mid-run restore that lands after the switch is refused', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 0,
            startTime: Date.now() - 60_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000],
            lastUpdateTime: Date.now(),
        });

        // The switch lands while the read is in flight — one transaction now,
        // carrying the scoped and legacy keys together.
        mockStorage.getMany.mockImplementationOnce(async (keys, storeName = 'settings') => {
            game.characterId = 'alt456';
            const store = mockStorage.storeFor(storeName);
            const result = new Map();
            for (const key of keys) {
                if (store.has(key) && store.get(key) != null) result.set(key, store.get(key));
            }
            return result;
        });

        expect(await tracker.restoreInProgressRun(42)).toBe(false);
        expect(tracker.isTracking).toBe(false);
        // Refused, not cleared: the record still belongs to the character who
        // is mid-run in it
        expect(mockStorage.storeFor('settings').has(`${IN_PROGRESS}_market123`)).toBe(true);
    });

    test('initialising twice hooks the websocket once', async () => {
        await tracker.initialize();
        const first = game.wsHandlers.new_battle;
        await tracker.initialize();
        expect(game.wsHandlers.new_battle).toBe(first);
        await tracker.cleanup();
    });
});

describe('a character switch inside onNewBattle', () => {
    test('a wave 1 landing across a switch does not start the departing character’s run on the arriving one', async () => {
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 2, isDone: false }] });

        // The switch lands in `clearInProgressRun`'s round trip, between the
        // message arriving and `startDungeon` reading it
        const pending = tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        game.characterId = 'iron456';
        await pending;
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(mockStorage.storeFor('settings').get('dungeonTracker_inProgress_iron456')).toBeUndefined();
    });

    test('a mid-dungeon wave landing across a switch starts nothing either', async () => {
        // The restore stands itself down on a switch and reports false, which
        // reads as "nothing saved" — the fallback start must not run on it
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 2, isDone: false }] });

        const pending = tracker.onNewBattle({ wave: 4, battleId: 77, combatStartTime: '2026-08-04T10:05:00.000Z' });
        game.characterId = 'iron456';
        await pending;
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
    });
});

describe('the running dungeon changing under a live run', () => {
    // Observed live: the panel read "Chimerical Den (T0), Wave 61/50" while the
    // character was fighting Pirate Cove wave 61 of 65 — a wave number that no
    // 50-wave dungeon can reach. The run's identity came from the dungeon that
    // had been left behind and the wave number from the one now running, because
    // nothing between `startDungeon` and `completeDungeon` ever asks whether the
    // dungeon under the run is still the one the game is running.

    /** The queue as it looked live: the running dungeon last in the array, lowest ordinal. */
    function queueSwitchedTo(runningHrid, queuedHrid) {
        game.actions = [
            { actionHrid: queuedHrid, difficultyTier: 0, ordinal: 8589934584, isDone: false },
            { actionHrid: runningHrid, difficultyTier: 0, ordinal: 8589934583, isDone: false },
        ];
    }

    test('a wave from a different running dungeon moves the run onto it', async () => {
        beTracking({ dungeonHrid: DEN, tier: 0, currentWave: 5, maxWaves: 10, wavesCompleted: 4 });
        queueSwitchedTo(LAIR, DEN);

        // Wave 11 is impossible in the 10-wave Den and ordinary in the 12-wave Circus.
        await tracker.onNewBattle({ wave: 11, battleId: 99, combatStartTime: '2026-08-04T11:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(LAIR);
        expect(tracker.currentRun.maxWaves).toBe(12);
        expect(tracker.currentRun.currentWave).toBe(11);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.currentBattleId).toBe(99);
        // The panel can no longer read a wave past the end of its own dungeon.
        expect(tracker.currentRun.currentWave).toBeLessThanOrEqual(tracker.currentRun.maxWaves);
    });

    test('the abandoned run is discarded, not banked as a short run', async () => {
        beTracking({ dungeonHrid: DEN, tier: 0, currentWave: 5, maxWaves: 10, wavesCompleted: 4, waveTimes: [1000] });
        queueSwitchedTo(LAIR, DEN);

        await tracker.onNewBattle({ wave: 11, battleId: 99, combatStartTime: '2026-08-04T11:00:00.000Z' });
        await flush();

        expect(game.savedRuns).toHaveLength(0);
        // None of the departed run's timings leak into the new one.
        expect(tracker.waveTimes).toEqual([]);
        expect(stored().dungeonHrid).toBe(LAIR);
    });

    test('with failed runs recorded, the abandoned run is saved as a cancel ending at the switch', async () => {
        game.recordAttempts = true;
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        try {
            vi.setSystemTime(Date.parse('2026-08-04T10:06:00.000Z'));
            beTracking({ dungeonHrid: DEN, tier: 0, currentWave: 5, maxWaves: 10, wavesCompleted: 4 });
            tracker.currentRun.keyCountsMap = { Aster: 12 };
            queueSwitchedTo(LAIR, DEN);

            await tracker.onNewBattle({ wave: 11, battleId: 99, combatStartTime: '2026-08-04T11:00:00.000Z' });
            await flush();
            vi.advanceTimersByTime(30_000);
            await flush();

            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 6 * 60_000, validated: false });
        } finally {
            vi.useRealTimers();
        }
    });

    test('the same dungeon carrying on is left alone', async () => {
        beTracking({ dungeonHrid: DEN, tier: 0, currentWave: 5, maxWaves: 10, wavesCompleted: 4, waveTimes: [1000] });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 3, isDone: false }];

        await tracker.onNewBattle({ wave: 6, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.wavesCompleted).toBe(4);
        expect(tracker.waveTimes).toEqual([1000]);
    });

    test('a different dungeon leaving the queue still does not kill the live run', () => {
        // The guard this pairs with: a queued dungeon being dropped or finished
        // says nothing about the run in progress.
        beTracking({ dungeonHrid: DEN, wavesCompleted: 4, maxWaves: 10 });
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, isDone: true }] });
        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
    });
});

describe('wave 1 as a dungeon start', () => {
    // The game numbers waves from 1; the fresh-start branch used to test
    // `wave === 0`, so it never ran and tracking only ever began by accident.

    test('wave 1 with a dungeon armed starts a run', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, ordinal: 0, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 2, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun).toMatchObject({ dungeonHrid: DEN, tier: 2, currentWave: 1, wavesCompleted: 0 });
    });

    test('wave 1 of the next run starts it over rather than appending to the last', async () => {
        // The previous run's end was never seen; actions_updated has armed the
        // dungeon that is now running, which is what marks this a real start.
        beTracking({ dungeonHrid: DEN, currentWave: 10, maxWaves: 10, wavesCompleted: 9, waveTimes: [1000, 2000] });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 3, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 500, combatStartTime: '2026-08-04T11:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentBattleId).toBe(500);
        expect(tracker.waveTimes).toEqual([]);
    });

    test('a resent wave 1 does not restart the run', async () => {
        // `new_battle` is in SKIP_DEDUP_TYPES, so a reconnect on the first wave
        // resends it verbatim; treating that as a start would wipe the run.
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        beTracking({ dungeonHrid: DEN, startTime: start, currentWave: 1, maxWaves: 10, wavesCompleted: 3 });
        tracker.waveTimes = [1234, 5678];
        tracker.pendingDungeonInfo = null;
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 3, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.startTime).toBe(start);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
        expect(tracker.waveTimes).toEqual([1234, 5678]);
    });

    test('a resent wave 1 is still a resend when the queue re-announced the running dungeon', async () => {
        // `endCharacterActions` carries existing actions alongside new ones, so any
        // queue edit mid-run re-arms `pendingDungeonInfo` for the dungeon already
        // being tracked. That is not a new run pending, and reading it as one wipes
        // wavesCompleted, waveTimes and the party timestamps on a reconnect. The
        // battle is the same battle, and its id says so.
        const start = Date.parse('2026-08-04T10:00:00.000Z');
        beTracking({ dungeonHrid: DEN, startTime: start, currentWave: 1, maxWaves: 10, wavesCompleted: 3 });
        tracker.waveTimes = [1234, 5678];
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 3, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.currentRun.startTime).toBe(start);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
        expect(tracker.waveTimes).toEqual([1234, 5678]);
    });

    test('wave 1 of a queued-but-not-running dungeon still starts nothing', async () => {
        game.actions = [
            { actionHrid: FLY, difficultyTier: 0, ordinal: 1, isDone: false },
            { actionHrid: LAIR, difficultyTier: 2, ordinal: 2, isDone: false },
        ];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: LAIR, difficultyTier: 2, isDone: false }] });

        await tracker.onNewBattle({ wave: 1, battleId: 77, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
    });
});

describe('a run joined part-way through', () => {
    test('a first wave above 1 flags the run partial and records where it was picked up', async () => {
        // The live case: a refresh at wave 48 of a 65-wave Pirate Cove. The next
        // new_battle is the tracker's first sight of the run.
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];

        await tracker.onNewBattle({ wave: 8, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.joinedMidRun).toBe(true);
        expect(tracker.currentRun.joinedMidRun).toBe(true);
        expect(tracker.currentRun.joinedAtWave).toBe(8);
    });

    test('its elapsed figure is time since we noticed, and is labelled as such', () => {
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0 + 90_000);
        // startTime is when tracking began, 90s ago — not when the run began
        beTracking({ startTime: t0, currentWave: 48, wavesCompleted: 0, joinedMidRun: true, joinedAtWave: 48 });

        const run = tracker.getCurrentRun();
        expect(run.joinedMidRun).toBe(true);
        expect(run.joinedAtWave).toBe(48);
        // The number is honest about what it measures, and the flag stops the
        // panel presenting it as the run's duration
        expect(run.elapsedIsSinceNoticed).toBe(true);
        expect(run.totalElapsed).toBe(90_000);
    });

    test('a chat anchor does not become the partial run’s start time', () => {
        // A scan of the party log can turn up a "Key counts" from a run we did not
        // watch. For a whole run that anchor is the truth; for this one it is a
        // guess at a start we never saw, so it is not used.
        const t0 = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(t0 + 60_000);
        beTracking({ startTime: t0, currentWave: 20, joinedMidRun: true, joinedAtWave: 20 });
        tracker.firstKeyCountTimestamp = t0 - 900_000; // fifteen minutes before we looked

        expect(tracker.getCurrentRun().totalElapsed).toBe(60_000);
    });

    test('reaching the final wave in a party does not bank it', async () => {
        // Without the flag this is the worst case: the key-count fallback anchors
        // on the moment we noticed, so the run looks server-validated at a
        // fraction of its real length and lands in history and the averages.
        beTracking({
            maxWaves: 10,
            wavesCompleted: 9,
            currentWave: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            joinedMidRun: true,
            joinedAtWave: 7,
        });
        const completions = [];
        tracker.onUpdate((_run, completed) => {
            if (completed) completions.push(completed);
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toEqual([]);
        expect(completions).toHaveLength(1);
        expect(completions[0].joinedMidRun).toBe(true);
        // No duration is reported at all, rather than an invented one
        expect(completions[0].totalTime).toBeNull();
        expect(completions[0].trackedDuration).toBeNull();
        expect(completions[0].partyMessageDuration).toBeNull();
        expect(completions[0].validated).toBe(false);
    });

    test('reaching the final wave solo does not bank it either', async () => {
        beTracking({ maxWaves: 10, wavesCompleted: 9, currentWave: 10, joinedMidRun: true, joinedAtWave: 7 });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 10, isDone: true } });
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('a run that starts at wave 1 is not partial and keeps its start time', async () => {
        const runStart = Date.parse('2026-08-04T10:03:20.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(runStart);
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.joinedMidRun).toBe(false);
        expect(tracker.currentRun.joinedMidRun).toBe(false);
        expect(tracker.currentRun.joinedAtWave).toBeNull();

        vi.setSystemTime(runStart + 30_000);
        const run = tracker.getCurrentRun();
        expect(run.elapsedIsSinceNoticed).toBe(false);
        expect(run.totalElapsed).toBe(30_000);
    });

    test('the flag rides along in the in-progress record, so a refresh cannot launder it', async () => {
        beTracking({ battleId: 42, joinedMidRun: true, joinedAtWave: 7, currentWave: 7 });
        await tracker.saveInProgressRun();
        expect(stored().joinedMidRun).toBe(true);
        expect(stored().joinedAtWave).toBe(7);

        resetTracker();
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        const restored = await tracker.restoreInProgressRun(42);

        expect(restored).toBe(true);
        expect(tracker.joinedMidRun).toBe(true);
        expect(tracker.currentRun.joinedMidRun).toBe(true);
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
    });

    test('a record from a whole run restores as a whole run', async () => {
        // restoredMidRun means "read back from storage", which is not the same as
        // partial: the record carries the run's real start time.
        beTracking({ battleId: 42, currentWave: 4 });
        await tracker.saveInProgressRun();
        expect(stored().joinedMidRun).toBe(false);

        resetTracker();
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        await tracker.restoreInProgressRun(42);

        expect(tracker.restoredMidRun).toBe(true);
        expect(tracker.joinedMidRun).toBe(false);
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(false);
    });

    test('the page-load pickup of a whole run is not partial either', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 1,
            startTime: Date.now() - 120_000,
            currentWave: 5,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [3000],
            lastUpdateTime: Date.now(),
        });

        await tracker.checkForActiveDungeon();
        await tracker.onNewBattle({ wave: 5, battleId: 42 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.joinedMidRun).toBe(false);
    });
});

describe('the provisional card on page load', () => {
    test('a running dungeon with no restorable record is named, without a run behind it', async () => {
        // The refresh that showed nothing for a whole wave: a saved record for a
        // different dungeon, correctly declined, left the panel blank for ~35s.
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 9,
            dungeonHrid: LAIR,
            lastUpdateTime: Date.now(),
        });
        const seen = [];
        tracker.onUpdate((run) => seen.push(run));

        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.currentRun).toBeNull();
        expect(tracker.getPendingDungeon()).toEqual({
            dungeonHrid: DEN,
            dungeonName: 'Chimerical Den',
            tier: 1,
            maxWaves: 10,
            pending: true,
        });
        // The panel is told to look: the update carries no run, and the card is
        // read off getPendingDungeon
        expect(seen).toEqual([null]);
        // Display only: no run was started and the other dungeon's record was
        // left exactly as it was, not overwritten with a run that never began
        expect(stored()).toEqual({ battleId: 9, dungeonHrid: LAIR, lastUpdateTime: expect.any(Number) });
    });

    test('a stale record leaves the same provisional card', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 2, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            lastUpdateTime: Date.now() - 11 * 60 * 1000,
        });

        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.getPendingDungeon()).toMatchObject({ dungeonName: 'Chimerical Den', tier: 2, pending: true });
    });

    test('the card goes away when the dungeon it names stops running', async () => {
        // Nothing else clears the provisional arm: it is set on page load with no
        // run behind it, and only `startDungeon` and `resetTracking` — both of
        // which need a run — ever cleared it. Cancel the dungeon and go fishing
        // and the panel went on announcing a dungeon that had left the queue.
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        await tracker.checkForActiveDungeon();
        expect(tracker.getPendingDungeon()).not.toBeNull();

        game.actions = [{ actionHrid: FLY, difficultyTier: null, ordinal: 1, isDone: false }];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 1, isDone: true }] });

        expect(tracker.getPendingDungeon()).toBeNull();
    });

    test('the card survives the queue merely being edited under it', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, ordinal: 1, isDone: false }];
        await tracker.checkForActiveDungeon();

        tracker.onActionsUpdated({
            endCharacterActions: [{ actionHrid: '/actions/cheesesmithing/cheese_gauntlets', isDone: false }],
        });

        expect(tracker.getPendingDungeon()).toMatchObject({ dungeonHrid: DEN, pending: true });
    });

    test('nothing pending once the real run starts', async () => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        await tracker.checkForActiveDungeon();
        expect(tracker.getPendingDungeon()).not.toBeNull();

        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T10:00:00.000Z' });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.getPendingDungeon()).toBeNull();
    });

    test('no dungeon running, no card', async () => {
        game.actions = [{ actionHrid: FLY, isDone: false }];
        await tracker.checkForActiveDungeon();
        expect(tracker.getPendingDungeon()).toBeNull();
    });
});

describe('banking a solo run', () => {
    /** Take a whole run from wave 1 to its last wave, solo — no party messages. */
    async function soloRun({
        maxWaves = 10,
        startAt = Date.parse('2026-08-04T10:00:00.000Z'),
        lengthMs = 300_000,
        players = [{ character: { name: 'Marketcow' } }],
    } = {}) {
        vi.useFakeTimers();
        vi.setSystemTime(startAt);
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        await tracker.onNewBattle({
            wave: 1,
            battleId: 42,
            combatStartTime: '2026-08-04T09:00:00.000Z',
            players,
        });
        await flush();
        tracker.currentRun.maxWaves = maxWaves;
        tracker.currentRun.currentWave = maxWaves;
        tracker.currentRun.wavesCompleted = maxWaves - 1;
        vi.setSystemTime(startAt + lengthMs);
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: maxWaves, isDone: true } });
        await flush();
    }

    test('a whole run watched end to end is saved, on the wall clock, marked unvalidated', async () => {
        // Solo runs used to be discarded outright — there are no party "Key counts"
        // messages to validate them, so a solo player built no history at all.
        await soloRun();

        expect(game.savedRuns).toHaveLength(1);
        const { teamKey, run } = game.savedRuns[0];
        // A party of one: the same shape a real party key would take, so it groups,
        // filters and prices (team size 1) alongside party runs
        expect(teamKey).toBe('Marketcow');
        expect(run.duration).toBe(300_000);
        expect(run.timestamp).toBe('2026-08-04T10:00:00.000Z');
        expect(run.validated).toBe(false);
        expect(run.source).toBe('tracker');
        expect(run.dungeonName).toBe('Chimerical Den');
        expect(run.tier).toBe(1);
    });

    test('on a device whose clock is known to run slow, the saved start is on the server clock', async () => {
        // Clear History is stamped on the server clock; a solo start left on a 2 h slow clock would file a run
        // made after a clear as older than it, and the fold would drop it
        const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
        const startAt = Date.parse('2026-08-04T10:00:00.000Z');
        vi.useFakeTimers();
        vi.setSystemTime(startAt);
        resetServerClock();
        learnServerClock(startAt + 2 * 60 * 60 * 1000, startAt);
        try {
            await soloRun({ startAt });
            const { run } = game.savedRuns[0];
            expect(run.timestamp).toBe('2026-08-04T12:00:00.000Z');
            expect(run.duration).toBe(300_000);
        } finally {
            resetServerClock();
        }
    });

    test('a party run whose key counts never arrived is not banked as solo', async () => {
        // The failure this closes: chat is the only thing that used to say a run
        // was in a party, so a party run whose "Key counts" messages never reached
        // this client — page loaded after them, party channel muted, scan raced
        // them — banked as solo. That filed a party's pace under a one-name team
        // key nothing will ever match, and put party clears into the solo average.
        await soloRun({ players: [{ character: { name: 'Marketcow' } }, { character: { name: 'Alice' } }] });

        expect(game.savedRuns).toEqual([]);
    });

    test('a run whose fight never said who was in it is not banked', async () => {
        // No roster and no key counts is not evidence of solitude, only of
        // silence, and a run banked as solo on silence cannot be un-mislabelled
        await soloRun({ players: [] });

        expect(game.savedRuns).toEqual([]);
    });

    test('a run parked before rosters were recorded learns one from the battle that resumes it', async () => {
        // An in-progress record written by the version before `partyNames` has
        // none, and the message that restores it is holding the roster the record
        // lacks. Thrown away, a run resumed onto its last wave never sees another
        // `new_battle` — and a solo run that cannot say who was in it is refused,
        // so the upgrade silently eats the run in progress across it.
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 42,
            dungeonHrid: DEN,
            tier: 1,
            startTime: Date.parse('2026-08-04T09:55:00.000Z'),
            currentWave: 10,
            maxWaves: 10,
            wavesCompleted: 9,
            waveTimes: [],
            keyCountsMap: null,
            lastUpdateTime: Date.now(),
            // No `partyNames`: this record predates them
        });

        await tracker.onNewBattle({
            wave: 10,
            battleId: 42,
            combatStartTime: '2026-08-04T09:55:00.000Z',
            players: [{ character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(tracker.currentRun.partyNames).toEqual(['Marketcow']);

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 10, isDone: true } });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].teamKey).toBe('Marketcow');
    });

    test('a hibernated run is not saved: the wall clock is all it has', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T09:00:00.000Z' });
        await flush();
        tracker.hibernationDetected = true;
        tracker.currentRun.hibernationDetected = true;
        tracker.currentRun.wavesCompleted = 9;
        tracker.currentRun.currentWave = 10;
        vi.setSystemTime(Date.parse('2026-08-04T14:00:00.000Z')); // four hours of sleep in the middle
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 10, isDone: true } });
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('with no character name to record it under, nothing is saved', async () => {
        game.characterName = null;
        await soloRun();
        expect(game.savedRuns).toEqual([]);
    });

    test('a party run still wins on the server’s own timestamps', async () => {
        beTracking({
            waveTimes: [3000],
            maxWaves: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });
        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].teamKey).toBe('Alice,Bob');
        expect(game.savedRuns[0].run.duration).toBe(272_000);
        expect(game.savedRuns[0].run.validated).toBe(true);
    });
});

describe('a repeating dungeon action, run after run', () => {
    /*
     * A dungeon queued to repeat is one action across many runs, so the last
     * wave's `action_completed` carries `isDone: false` (and `wave: 0`, the
     * action's wave count resetting) and the next run follows as wave 1 of a new
     * battle — a recorded solo Sinister Circus session numbered its runs'
     * battles 1, 2, 3. A solo run has no "Key counts" message to end it, so
     * those two signals are all there is.
     */
    const SOLO = [{ character: { name: 'Marketcow' } }];
    const PARTY = [{ character: { name: 'Marketcow' } }, { character: { name: 'Alice' } }];
    const T0 = Date.parse('2026-09-25T22:18:43.000Z');
    const WAVE_MS = 10_000;
    const COMBAT_START = '2026-09-25T20:00:00.000Z';

    /** One wave as the server sends it: the battle, then its completion. */
    async function wave(n, { battleId, players = SOLO, last = false, at }) {
        vi.setSystemTime(at);
        await tracker.onNewBattle({ wave: n, battleId, combatStartTime: COMBAT_START, players });
        await flush();
        vi.setSystemTime(at + WAVE_MS);
        // The last wave of a repeating run reports the reset count, not 10
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: last ? 0 : n, isDone: false } });
        await flush();
    }

    /** Waves `from`..10 of one run, starting at `at`; resolves to when the last one ended. */
    async function waves(from, { battleId, players = SOLO, at, skipLastCompletion = false }) {
        let t = at;
        for (let n = from; n <= 10; n++) {
            if (n === 10 && skipLastCompletion) {
                vi.setSystemTime(t);
                await tracker.onNewBattle({ wave: n, battleId, combatStartTime: COMBAT_START, players });
                await flush();
                return t + WAVE_MS;
            }
            await wave(n, { battleId, players, last: n === 10, at: t });
            t += WAVE_MS;
        }
        return t;
    }

    beforeEach(() => {
        vi.useFakeTimers();
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        game.actionDetails[DEN] = {
            name: 'Chimerical Den',
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: {
                    keyItemHrid: '/items/chimerical_entry_key',
                    rewardDropTable: [{ itemHrid: '/items/chimerical_chest', dropRate: 1 }],
                },
            },
        };
    });

    /** An inventory row as `endCharacterItems` carries it: the new total, not a delta. */
    function item(itemHrid, count) {
        return { id: count, itemHrid, itemLocationHrid: '/item_locations/inventory', count, enhancementLevel: 0 };
    }

    test('a normal solo run, no reload: the last wave’s chest ends it with no party message', async () => {
        // The live case: 50 waves watched from wave 1, then the last wave's
        // action_completed with the chest and the next run's key in its items
        let t = T0;
        for (let n = 1; n <= 9; n++) {
            await wave(n, { battleId: 1, at: t });
            t += WAVE_MS;
        }
        vi.setSystemTime(t);
        await tracker.onNewBattle({ wave: 10, battleId: 1, combatStartTime: COMBAT_START, players: SOLO });
        await flush();
        expect(tracker.restoredMidRun).toBe(false);
        vi.setSystemTime(t + WAVE_MS);
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false, currentCount: 254 },
            endCharacterItems: [item('/items/chimerical_chest', 2999), item('/items/chimerical_entry_key', 6894)],
        });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker._lastCompletionTime).toBe(t + WAVE_MS);
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(t + WAVE_MS - T0);

        vi.setSystemTime(t + WAVE_MS + 3_000);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: SOLO });
        await flush();
        expect(tracker.currentRun.startTime).toBe(t + WAVE_MS + 3_000);
    });

    test('the chest ends the run even when a missed battle left the wave count short', async () => {
        beTracking({ currentWave: 9, wavesCompleted: 8, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, wave: 0, isDone: false },
            endCharacterItems: [item('/items/chimerical_chest', 2999)],
        });
        await flush();

        expect(tracker.isTracking).toBe(false);
    });

    test.each([
        ['one wave short', 9, 8],
        ['the new battle of the last two waves missed', 8, 8],
    ])('the stored average of a lagging last completion divides by all the waves: %s', async (_name, current, done) => {
        beTracking({
            startTime: T0,
            currentWave: current,
            wavesCompleted: done,
            maxWaves: 10,
            battleId: 1,
            waveTimes: Array(done).fill(WAVE_MS),
            partyNames: ['Marketcow'],
        });
        tracker.lastWaveEndTime = T0 + done * WAVE_MS;
        const completions = [];
        const listener = (run, completed) => completed && completions.push(completed);
        tracker.onUpdate(listener);

        vi.setSystemTime(T0 + 10 * WAVE_MS);
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, wave: 0, isDone: false },
            endCharacterItems: [item('/items/chimerical_chest', 2999)],
        });
        await flush();
        tracker.offUpdate(listener);

        expect(completions[0]?.wavesCompleted).toBe(10);
        expect(completions[0]?.avgWaveTime).toBe(WAVE_MS);
    });

    test('an ordinary wave’s drops do not end the run', async () => {
        beTracking({ currentWave: 4, wavesCompleted: 3, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, wave: 4, isDone: false },
            endCharacterItems: [item('/items/coin', 5_000_000), item('/items/chimerical_quiver', 1)],
        });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.wavesCompleted).toBe(4);
    });

    test('a short, failed wave carrying only the retry’s entry key, no chest, does not end the run', async () => {
        // A death that does not end the repeating action can carry the next
        // attempt's -1 entry key in the same failed wave's action_completed.
        // Only the completion chest is proof of a finished run — the wave
        // reported is short of maxWaves, so this is not the (separate, and
        // covered elsewhere) `wave: 0` final-wave mapping.
        beTracking({ currentWave: 9, wavesCompleted: 8, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, wave: 9, isDone: false },
            endCharacterItems: [item('/items/chimerical_entry_key', 6893)],
        });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(game.savedRuns).toEqual([]);
    });

    test('an entry-key decrement on the first wave does not end the run', async () => {
        // The game can spend the run's entry key inside the first wave's
        // action_completed rather than on the last wave. Key alone is never
        // proof of a completion, wherever in the run it shows up.
        beTracking({ currentWave: 1, wavesCompleted: 0, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, wave: 1, isDone: false },
            endCharacterItems: [item('/items/chimerical_entry_key', 6892)],
        });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(game.savedRuns).toEqual([]);
        expect(tracker.currentRun.wavesCompleted).toBe(1);
    });

    test('a boss-wave death followed by the next battle’s wave 1 is discarded, not saved', async () => {
        // wavesCompleted sits one short of maxWaves — the player died on the
        // last wave and the repeating action requeued anyway. The backstop no
        // longer treats "a new wave 1 arrived" as proof by itself; only an
        // actually-cleared wave count saves the run here.
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        await tracker.onNewBattle({
            wave: 1,
            battleId: 2,
            combatStartTime: '2026-08-04T10:00:00.000Z',
            players: [{ character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(game.savedRuns).toEqual([]);
        // The new run still starts tracking cleanly rather than getting stuck
        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentBattleId).toBe(2);
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a solo run ends on its last wave, and the next run’s Elapsed starts there', async () => {
        const end = await waves(1, { battleId: 1, at: T0 });

        // The run is over before the next battle arrives, and banked whole
        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(end - T0);
        expect(game.savedRuns[0].run.source).toBe('tracker');

        // Next run, three seconds of respawn later
        const next = end + 3_000;
        vi.setSystemTime(next);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: SOLO });
        await flush();

        expect(tracker.currentRun.startTime).toBe(next);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        vi.setSystemTime(next + 5_000);
        expect(tracker.getCurrentRun().totalElapsed).toBe(5_000);
    });

    test('a solo run whose last completion never arrived is discarded, not saved, when the next run begins', async () => {
        // Indistinguishable from a boss-wave death: the tracker never saw wave
        // 10 cleared (wavesCompleted stayed at 9), so a wave-1 battle that
        // follows is not proof of a completion — only the last wave's own
        // chest, or a genuinely cleared wave count, is. The run is dropped
        // rather than risk banking a death as a full clear; the next run still
        // starts tracking cleanly.
        const end = await waves(1, { battleId: 1, at: T0, skipLastCompletion: true });
        expect(tracker.isTracking).toBe(true);

        vi.setSystemTime(end);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: SOLO });
        await flush();

        expect(game.savedRuns).toEqual([]);
        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentBattleId).toBe(2);
        expect(tracker.currentRun.startTime).toBe(end);
        expect(tracker.currentRun.currentWave).toBe(1);
    });

    test('a run restored after a reload ends too, and counts: its record kept the real start', async () => {
        // The reload: waves 1-4 were watched by the previous page, which saved
        // the run with its own start. The new page restores it on wave 5.
        const recordStart = T0 - 4 * WAVE_MS;
        vi.setSystemTime(T0);
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 1,
            dungeonHrid: DEN,
            tier: 0,
            startTime: recordStart,
            currentWave: 4,
            maxWaves: 10,
            wavesCompleted: 4,
            waveTimes: [WAVE_MS, WAVE_MS, WAVE_MS, WAVE_MS],
            lastUpdateTime: T0 - 1_000,
            partyNames: ['Marketcow'],
        });

        const end = await waves(5, { battleId: 1, at: T0 });

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.timestamp).toBe(new Date(recordStart).toISOString());
        expect(game.savedRuns[0].run.duration).toBe(end - recordStart);

        vi.setSystemTime(end + 3_000);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: SOLO });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.startTime).toBe(end + 3_000);
    });

    test('a run joined part-way ends without being banked, and the next one is whole', async () => {
        // No record to restore: tracking first sees wave 7, so the start is unknown
        const end = await waves(7, { battleId: 1, at: T0 });

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toEqual([]);

        vi.setSystemTime(end + 3_000);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: SOLO });
        await flush();

        expect(tracker.joinedMidRun).toBe(false);
        expect(tracker.currentRun.startTime).toBe(end + 3_000);
    });

    test('a party run is still ended by its key counts, not by its last wave or the next battle', async () => {
        const end = await waves(1, { battleId: 1, players: PARTY, at: T0 });
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;

        // Neither the last wave nor the next run's first battle ends it
        expect(tracker.isTracking).toBe(true);
        vi.setSystemTime(end + 3_000);
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: COMBAT_START, players: PARTY });
        await flush();
        expect(tracker.isTracking).toBe(true);
        expect(game.savedRuns).toEqual([]);

        tracker.onChatMessage(keyCountsData(new Date(end).toISOString(), 'Key counts: [Marketcow - 11], [Alice - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.validated).toBe(true);
        expect(game.savedRuns[0].run.duration).toBe(end - T0);
    });
});

describe('the gap between two runs of a repeating dungeon', () => {
    const SOLO = [{ character: { name: 'Marketcow' } }];
    const PARTY = [{ character: { name: 'Marketcow' } }, { character: { name: 'Alice' } }];

    beforeEach(() => {
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
    });

    test('a solo run finishing with the action still queued leaves the next run announced', async () => {
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        const seen = [];
        tracker.onUpdate((run, completed) => seen.push({ run, completed, pending: tracker.getPendingDungeon() }));

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 0, isDone: false } });
        await flush();

        // The completion and the update after it both find the gap card armed
        expect(seen.length).toBeGreaterThanOrEqual(2);
        expect(seen[0].completed).toBeTruthy();
        for (const entry of seen) expect(entry.pending).toMatchObject({ dungeonHrid: DEN, betweenRuns: true });

        // A queue update in the gap keeps it marked as the gap
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: false }] });
        expect(tracker.getPendingDungeon()).toMatchObject({ betweenRuns: true });

        // Wave 1 of the next run replaces it with the run
        await tracker.onNewBattle({ wave: 1, battleId: 2, combatStartTime: '2026-09-25T20:00:00.000Z', players: SOLO });
        await flush();
        expect(tracker.isTracking).toBe(true);
        expect(tracker.getPendingDungeon()).toBeNull();
        expect(tracker.getCurrentRun()).not.toBeNull();
    });

    test('the dungeon leaving the queue in the gap clears it', async () => {
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 0, isDone: false } });
        await flush();

        game.actions = [];
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: true }] });

        expect(tracker.getPendingDungeon()).toBeNull();
    });

    test('the last run of the action (isDone) arms nothing', async () => {
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 0, isDone: true } });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.getPendingDungeon()).toBeNull();
    });

    test('a party run is unchanged: its completion arms nothing', async () => {
        beTracking({
            currentWave: 10,
            wavesCompleted: 10,
            maxWaves: 10,
            battleId: 1,
            partyNames: PARTY.map((p) => p.character.name),
            keyCountsMap: { Marketcow: 12, Alice: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Marketcow - 11], [Alice - 7]'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.getPendingDungeon()).toBeNull();
    });
});

describe('recovering a partial party run’s start from chat', () => {
    // A 65-wave dungeon so the live case — a refresh at wave 48 — can be played
    // out at the wave numbers it actually happens at.
    const MAX_WAVES = 65;
    const RUN_MS = 1_800_000; // half an hour, six times over in history
    const WAVE_MS = RUN_MS / MAX_WAVES; // ~27.7s
    const NOW = Date.parse('2026-08-04T12:00:00.000Z');
    /** Stored cumulative at wave 47 — where a run on wave 48 has got to */
    const AT_WAVE_47 = WAVE_MS * 47;

    function history(count = 6) {
        return Array.from({ length: count }, (_, i) => ({
            dungeonName: 'Chimerical Den',
            tier: 1,
            duration: RUN_MS,
            waveTimes: Array.from({ length: MAX_WAVES }, () => WAVE_MS),
            avgWaveTime: WAVE_MS,
            timestamp: new Date(NOW - (i + 1) * 86_400_000).toISOString(),
        }));
    }

    /** The refresh: tracking picks the run up at wave 48, then scans the chat. */
    async function joinAtWave48({ anchorAgoMs = null, runs = history() } = {}) {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        game.dungeonInfo[DEN] = { name: 'Chimerical Den', maxWaves: MAX_WAVES };
        game.historyRuns = runs;
        beTracking({
            tier: 1,
            startTime: NOW - 40_000, // we noticed forty seconds ago
            currentWave: 48,
            maxWaves: MAX_WAVES,
            wavesCompleted: 0,
            joinedMidRun: true,
            joinedAtWave: 48,
        });
        tracker.recentChatMessages =
            anchorAgoMs === null
                ? []
                : [
                      battleStartedMsg(new Date(NOW - anchorAgoMs - 1000).toISOString()),
                      {
                          m: 'systemChatMessage.partyKeyCount',
                          t: new Date(NOW - anchorAgoMs).toISOString(),
                          systemMetadata: JSON.stringify({
                              keyCountString: 'Key counts: [Alice - 12], [Marketcow - 8]',
                          }),
                      },
                  ];
        tracker.scanExistingChatMessages();
        await flush();
    }

    test('a plausible recent key count gives the run its real start back', async () => {
        // Twenty-two minutes in at wave 48, against a history that reaches wave 47
        // in about twenty-one and a half.
        await joinAtWave48({ anchorAgoMs: 1_320_000 });

        expect(tracker.currentRun.startRecovered).toBe(true);
        expect(tracker.currentRun.recoveredStartTime).toBe(NOW - 1_320_000);

        const run = tracker.getCurrentRun();
        // A real elapsed, from the server's own timestamp — not the forty seconds
        // we happen to have been watching
        expect(run.totalElapsed).toBe(1_320_000);
        expect(run.elapsedIsSinceNoticed).toBe(false);
        expect(run.startRecovered).toBe(true);
    });

    test('and banks on completion with the server-derived duration', async () => {
        await joinAtWave48({ anchorAgoMs: 1_320_000 });
        tracker.currentRun.wavesCompleted = MAX_WAVES - 1;
        tracker.currentRun.currentWave = MAX_WAVES;

        // The party's completion "Key counts", five minutes later
        vi.setSystemTime(NOW + 300_000);
        tracker.onChatMessage(
            keyCountsData(new Date(NOW + 300_000).toISOString(), 'Key counts: [Alice - 11], [Marketcow - 7]')
        );
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        const { teamKey, run } = game.savedRuns[0];
        expect(teamKey).toBe('Alice,Marketcow');
        expect(run.duration).toBe(1_320_000 + 300_000);
        expect(run.timestamp).toBe(new Date(NOW - 1_320_000).toISOString());
        expect(run.validated).toBe(true);
        expect(run.source).toBe('chat');
        // The tail's wave times are the hard late waves; banking them would bias
        // the wave average and misplace a wave-48 split as wave 1
        expect(run.waveTimes).toEqual([]);
        expect(run.avgWaveTime).toBe(0);
    });

    test('with no chat evidence at all the run stays partial and is not banked', async () => {
        await joinAtWave48({ anchorAgoMs: null });

        expect(tracker.currentRun.startRecovered).toBeUndefined();
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
        expect(tracker.getCurrentRun().totalElapsed).toBe(40_000);

        tracker.currentRun.wavesCompleted = MAX_WAVES - 1;
        tracker.currentRun.currentWave = MAX_WAVES;
        tracker.currentRun.keyCountsMap = { Alice: 12, Marketcow: 8 };
        vi.setSystemTime(NOW + 300_000);
        tracker.onChatMessage(
            keyCountsData(new Date(NOW + 300_000).toISOString(), 'Key counts: [Alice - 11], [Marketcow - 7]')
        );
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('an implausibly old anchor is refused: no dungeon takes three hours', async () => {
        // A chat log left open over lunch — the newest key count belongs to a run
        // that finished long ago.
        await joinAtWave48({ anchorAgoMs: 3 * 60 * 60 * 1000 });

        expect(tracker.currentRun.startRecovered).toBeUndefined();
        const run = tracker.getCurrentRun();
        expect(run.elapsedIsSinceNoticed).toBe(true);
        expect(run.totalElapsed).toBe(40_000);
    });

    test('with no history the fallback bound still refuses an hour-old anchor', async () => {
        await joinAtWave48({ anchorAgoMs: 60 * 60 * 1000, runs: [] });

        expect(tracker.currentRun.startRecovered).toBeUndefined();
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
    });

    test('an anchor inconsistent with the waves done is refused', async () => {
        // Forty-four minutes: inside the plausible bound (1.5× a thirty-minute
        // run), but more than twice the ~21.5 minutes history reaches wave 47 in.
        // This is what an anchor one run too early looks like.
        expect(2_650_000).toBeLessThan(RUN_MS * 1.5);
        expect(2_650_000).toBeGreaterThan(AT_WAVE_47 * 2);
        await joinAtWave48({ anchorAgoMs: 2_650_000 });

        expect(tracker.currentRun.startRecovered).toBeUndefined();
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
    });

    test('an anchor far too recent for the waves done is refused too', async () => {
        // Two minutes at wave 48 — an anchor from something that is not this run
        await joinAtWave48({ anchorAgoMs: 120_000 });

        expect(tracker.currentRun.startRecovered).toBeUndefined();
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
    });

    test('the recovery rides along in the in-progress record and survives a refresh', async () => {
        await joinAtWave48({ anchorAgoMs: 1_320_000 });
        await tracker.saveInProgressRun();

        expect(stored().startRecovered).toBe(true);
        expect(stored().recoveredStartTime).toBe(NOW - 1_320_000);
        expect(stored().joinedMidRun).toBe(true);

        resetTracker();
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        const restored = await tracker.restoreInProgressRun(42);

        expect(restored).toBe(true);
        expect(tracker.joinedMidRun).toBe(true);
        expect(tracker.currentRun.startRecovered).toBe(true);
        const run = tracker.getCurrentRun();
        expect(run.startRecovered).toBe(true);
        expect(run.elapsedIsSinceNoticed).toBe(false);
        expect(run.totalElapsed).toBe(1_320_000);
    });

    test('a solo run joined part-way is still refused — there is nothing to recover from', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        game.dungeonInfo[DEN] = { name: 'Chimerical Den', maxWaves: MAX_WAVES };
        game.historyRuns = history();
        beTracking({
            tier: 1,
            startTime: NOW - 40_000,
            currentWave: MAX_WAVES,
            maxWaves: MAX_WAVES,
            wavesCompleted: MAX_WAVES - 1,
            joinedMidRun: true,
            joinedAtWave: 48,
        });
        // Solo: no party chat at all, so nothing for the scan to anchor on
        tracker.recentChatMessages = [];
        tracker.scanExistingChatMessages();
        await flush();

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: MAX_WAVES, isDone: true } });
        await flush();

        expect(game.savedRuns).toEqual([]);
        expect(tracker.currentRun).toBeNull();
    });

    test('a run that was never partial is untouched by any of this', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        game.historyRuns = history();
        beTracking({
            waveTimes: [3000],
            maxWaves: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });

        expect(tracker.getCurrentRun().startRecovered).toBe(false);

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(272_000);
        expect(game.savedRuns[0].run.validated).toBe(true);
        expect(game.savedRuns[0].run.waveTimes).toEqual([3000]);
    });
});

describe('a character switch inside completeDungeon', () => {
    // `completeDungeon` reads the hibernation flag and the solo character's name
    // before its awaits, but the *recorder stamp* is read inside
    // `dungeonTrackerStorage.saveTeamRun`, which is called after
    // `clearInProgressRun`'s storage round trip. A switch landing in that gap
    // stamps this run with the arriving character: it vanishes from the history
    // of whoever ran it and appears, permanently, under one who was never in it.

    /** Flip the character part-way through the completion's storage clear. */
    function switchInsideTheClear(newId, newName) {
        mockStorage.delete.mockImplementationOnce(async (key, storeName = 'settings') => {
            mockStorage.storeFor(storeName).delete(key);
            game.characterId = newId;
            game.characterName = newName;
            return true;
        });
    }

    test('a party run completing across a switch is not banked under the arriving character', async () => {
        beTracking({
            waveTimes: [3000],
            maxWaves: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });
        switchInsideTheClear('iron456', 'Ironcow');

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('a solo run completing across a switch is not banked under the arriving character', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(Date.parse('2026-08-04T10:00:00.000Z'));
        game.actions = [{ actionHrid: DEN, difficultyTier: 1, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 42, combatStartTime: '2026-08-04T09:00:00.000Z' });
        await flush();
        tracker.currentRun.currentWave = 10;
        tracker.currentRun.wavesCompleted = 9;
        vi.setSystemTime(Date.parse('2026-08-04T10:05:00.000Z'));
        switchInsideTheClear('iron456', 'Ironcow');

        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 10, isDone: true } });
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('with nobody switching the run is banked as before', async () => {
        beTracking({
            waveTimes: [3000],
            maxWaves: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Bob: 8 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', 'Key counts: [Alice - 11], [Bob - 7]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
    });
});

describe('reading a DOM chat stamp on a day-first client', () => {
    // The DOM scans read the stamp the game drew, which on a dd/mm client runs
    // day first. Guessing from the digits alone — the heuristic all three sites
    // carried — turns a run over midnight into a run over a month, which is what
    // a player reported: "[Run #295: 41774m 13s]" for fourteen minutes.
    //
    // The stamps below all use fields of 12 or less on purpose: that is the case
    // the digits cannot settle, and the only one the locale decides.
    function chatLog(lines) {
        document.body.innerHTML = '';
        for (const text of lines) {
            const node = document.createElement('div');
            node.className = 'ChatMessage_chatMessage__abc';
            const body = document.createElement('span');
            body.textContent = text;
            node.appendChild(body);
            document.body.appendChild(node);
        }
    }

    /** Pretend the client renders dates in this order; the runtime's own locale cannot be changed. */
    function clientOrder(dayFirst) {
        _resetDateFieldOrder(dayFirst);
    }

    beforeEach(() => {
        clientOrder(true);
        // Mid-December, so a fixture read either way round is in the past: the
        // year rule then never enters into what the day-first tests prove.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        vi.setSystemTime(new Date(2028, 11, 15, 12, 0, 0));
        document.body.innerHTML = '';
    });

    afterEach(() => {
        _resetDateFieldOrder();
    });

    describe('the battle-started scan', () => {
        test('a dd/mm stamp is the day it says', () => {
            beTracking();
            tracker.recentChatMessages = [];
            chatLog(['[04/03 23:00:00] Battle started: Chimerical Den']);

            tracker.scanExistingChatMessages();

            // Read as M/D this was 3 April, two hundred and forty days out.
            expect(tracker.battleStartedTimestamp).toBe(new Date(2028, 2, 4, 23, 0, 0).getTime());
        });

        test('a stamp over New Year lands in the year that puts it in the past', () => {
            vi.setSystemTime(new Date(2028, 0, 1, 0, 30, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog(['[31/12 23:58:00] Battle started: Chimerical Den']);

            tracker.scanExistingChatMessages();

            expect(tracker.battleStartedTimestamp).toBe(new Date(2027, 11, 31, 23, 58, 0).getTime());
        });

        test('a month-first client reads the same stamp as it always did', () => {
            clientOrder(false);
            beTracking();
            tracker.recentChatMessages = [];
            chatLog(['[04/03 23:00:00] Battle started: Chimerical Den']);

            tracker.scanExistingChatMessages();

            expect(tracker.battleStartedTimestamp).toBe(new Date(2028, 3, 3, 23, 0, 0).getTime());
        });
    });

    describe('the key-counts scan', () => {
        test('a run over midnight anchors minutes before the completion, not a month', async () => {
            vi.setSystemTime(new Date(2028, 2, 4, 23, 58, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog([
                '[04/03 23:50:00] Battle started: Chimerical Den',
                '[04/03 23:52:47] Key counts: [Alice - 12], [Bob - 8]',
            ]);

            tracker.scanExistingChatMessages();
            await flush();

            const anchor = new Date(2028, 2, 4, 23, 52, 47).getTime();
            expect(tracker.firstKeyCountTimestamp).toBe(anchor);
            expect(tracker.lastKeyCountTimestamp).toBe(anchor);

            // The completion, fourteen minutes later on the far side of midnight.
            tracker.currentRun.wavesCompleted = 10;
            tracker.onChatMessage(
                keyCountsData(new Date(2028, 2, 5, 0, 7, 0).toISOString(), 'Key counts: [Alice - 11], [Bob - 7]')
            );
            await flush();

            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run.duration).toBe(14 * 60_000 + 13_000);
        });

        test('a stamp over New Year lands in the year that puts it in the past', async () => {
            vi.setSystemTime(new Date(2028, 0, 1, 0, 30, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog(['[04/03 23:50:00] Battle started: Chimerical Den', '[31/12 23:58:00] Key counts: [Alice - 12]']);

            tracker.scanExistingChatMessages();
            await flush();

            expect(tracker.firstKeyCountTimestamp).toBe(new Date(2027, 11, 31, 23, 58, 0).getTime());
        });

        test('a lowercase "pm" stamp anchors the run like any other', async () => {
            vi.setSystemTime(new Date(2028, 2, 4, 23, 58, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog([
                '[4/3 11:50:00 pm] Battle started: Chimerical Den',
                '[4/3 11:52:47 pm] Key counts: [Alice - 12], [Bob - 8]',
            ]);

            tracker.scanExistingChatMessages();
            await flush();

            expect(tracker.battleStartedTimestamp).toBe(new Date(2028, 2, 4, 23, 50, 0).getTime());
            expect(tracker.firstKeyCountTimestamp).toBe(new Date(2028, 2, 4, 23, 52, 47).getTime());
        });

        test('a month-first client reads the same stamp as it always did', async () => {
            clientOrder(false);
            vi.setSystemTime(new Date(2028, 3, 3, 23, 58, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog([
                '[04/03 23:50:00] Battle started: Chimerical Den',
                '[04/03 23:52:47] Key counts: [Alice - 12], [Bob - 8]',
            ]);

            tracker.scanExistingChatMessages();
            await flush();

            expect(tracker.firstKeyCountTimestamp).toBe(new Date(2028, 3, 3, 23, 52, 47).getTime());
        });

        test('the dot format stays day-first whatever the language says', async () => {
            clientOrder(false);
            vi.setSystemTime(new Date(2028, 2, 4, 23, 58, 0));
            beTracking();
            tracker.recentChatMessages = [];
            chatLog(['[04/03 23:50:00] Battle started: Chimerical Den', '[4.3. 23:52:47] Key counts: [Alice - 12]']);

            tracker.scanExistingChatMessages();
            await flush();

            expect(tracker.firstKeyCountTimestamp).toBe(new Date(2028, 2, 4, 23, 52, 47).getTime());
        });
    });

    describe('the backfill scan', () => {
        test('a run over midnight is banked as minutes, not a month', async () => {
            chatLog([
                '[04/03 23:00:00] Battle started: Chimerical Den',
                '[04/03 23:52:47] Key counts: [Alice - 12], [Bob - 8]',
                '[05/03 00:07:00] Key counts: [Alice - 11], [Bob - 7]',
            ]);

            const result = await tracker.backfillFromChatHistory();

            expect(result.runsAdded).toBe(1);
            expect(game.savedRuns[0].run.duration).toBe(14 * 60_000 + 13_000);
            expect(game.savedRuns[0].run.timestamp).toBe(new Date(2028, 2, 4, 23, 52, 47).toISOString());
        });

        test('a run over New Year is banked in the year that puts it in the past', async () => {
            vi.setSystemTime(new Date(2028, 0, 1, 0, 30, 0));
            chatLog([
                '[31/12 23:56:00] Battle started: Chimerical Den',
                '[31/12 23:58:00] Key counts: [Alice - 12]',
                '[01/01 00:02:00] Key counts: [Alice - 11]',
            ]);

            const result = await tracker.backfillFromChatHistory();

            expect(result.runsAdded).toBe(1);
            expect(game.savedRuns[0].run.duration).toBe(4 * 60_000);
            expect(game.savedRuns[0].run.timestamp).toBe(new Date(2027, 11, 31, 23, 58, 0).toISOString());
        });

        test('a month-first client banks the same run as it always did', async () => {
            clientOrder(false);
            chatLog([
                '[04/03 23:00:00] Battle started: Chimerical Den',
                '[04/03 23:52:47] Key counts: [Alice - 12], [Bob - 8]',
                '[04/03 23:57:00] Key counts: [Alice - 11], [Bob - 7]',
            ]);

            await tracker.backfillFromChatHistory();

            expect(game.savedRuns[0].run.timestamp).toBe(new Date(2028, 3, 3, 23, 52, 47).toISOString());
        });

        test('a stamp no reading can make a date is skipped, not guessed at', async () => {
            chatLog([
                '[16/16 23:00:00] Battle started: Chimerical Den',
                '[16/16 23:52:47] Key counts: [Alice - 12]',
                '[16/16 23:57:00] Key counts: [Alice - 11]',
            ]);

            expect((await tracker.backfillFromChatHistory()).runsAdded).toBe(0);
        });
    });
});

describe('not paying for a restore that cannot help', () => {
    /** A record the restore path will accept, written straight to the store. */
    function seedRecord({ charId = game.characterId, battleId = 7, dungeonHrid = DEN } = {}) {
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_${charId}`, {
            battleId,
            dungeonHrid,
            tier: 0,
            startTime: Date.now() - 60_000,
            currentWave: 4,
            maxWaves: 10,
            wavesCompleted: 3,
            waveTimes: [1000, 1000, 1000],
            lastUpdateTime: Date.now(),
        });
    }

    test('an ordinary combat zone never reads storage, however many battles go by', async () => {
        // A normal zone's new_battle carries a wave number just like a dungeon's,
        // so nothing above the running-action check tells the two apart. Before
        // this guard every wave read both the scoped and the legacy key to
        // restore nothing, and left isTracking false so the next one read again.
        game.actions = [{ actionHrid: FLY, difficultyTier: 0, ordinal: 0, isDone: false }];

        for (let battleId = 100; battleId < 120; battleId++) {
            await tracker.onNewBattle({ wave: 1, battleId });
            await tracker.onNewBattle({ wave: 2, battleId });
        }
        await flush();

        expect(mockStorage.reads).toEqual([]);
        expect(mockStorage.delete).not.toHaveBeenCalled();
        expect(tracker.isTracking).toBe(false);
    });

    test('a real dungeon still restores its in-progress run mid-wave', async () => {
        seedRecord({ battleId: 7 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
        expect(tracker.restoredMidRun).toBe(true);
    });

    test('the scoped and legacy keys are fetched in one transaction', async () => {
        seedRecord({ battleId: 7 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 5, battleId: 7 });

        const restore = mockStorage.reads[0];
        expect(restore.op).toBe('getMany');
        expect(restore.keys).toEqual([`${IN_PROGRESS}_market123`, IN_PROGRESS]);
    });

    test('an empty restore is not repeated for the same battle', async () => {
        // No running action at all: `startDungeon` has nothing to start from, so
        // isTracking stays false and every later wave reaches the restore again.
        game.actions = [];

        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        await tracker.onNewBattle({ wave: 6, battleId: 7 });
        await tracker.onNewBattle({ wave: 7, battleId: 7 });
        await flush();

        expect(mockStorage.reads).toHaveLength(1);
        expect(tracker.isTracking).toBe(false);
    });

    test('the memo does not stop a later battle restoring', async () => {
        game.actions = [];
        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        expect(mockStorage.reads).toHaveLength(1);

        // The dungeon is entered afterwards, as its own battle.
        seedRecord({ battleId: 9 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];
        await tracker.onNewBattle({ wave: 5, battleId: 9 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
    });

    test('a saved record invalidates the memo for the battle it was taken on', async () => {
        game.actions = [];
        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        expect(tracker._emptyRestore).toEqual({ owner: 'market123', battleId: 7 });

        // Anything that writes a record makes "nothing saved" the wrong answer.
        beTracking({ battleId: 7, dungeonHrid: DEN });
        await tracker.saveInProgressRun();
        expect(tracker._emptyRestore).toBeNull();

        tracker.isTracking = false;
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];
        await tracker.onNewBattle({ wave: 6, battleId: 7 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
    });

    test("one character's empty memo does not answer for another", async () => {
        // The memo is keyed on the character as well as the battle: the two
        // characters' records live under different keys, and letting the market
        // cow's "nothing saved" stand for the iron cow would silently drop the
        // iron cow's half-finished run.
        game.actions = [];
        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        expect(tracker._emptyRestore).toEqual({ owner: 'market123', battleId: 7 });

        game.characterId = 'iron456';
        seedRecord({ charId: 'iron456', battleId: 7 });
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];

        await tracker.onNewBattle({ wave: 5, battleId: 7 });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.dungeonHrid).toBe(DEN);
        expect(mockStorage.reads[1].keys).toEqual([`${IN_PROGRESS}_iron456`, IN_PROGRESS]);
    });
});

describe('a dungeon displaced by "Start Now"', () => {
    const MILK = '/actions/milking/unicow';
    const T0 = Date.parse('2026-09-23T10:00:00.000Z');
    const DISPLACED_AT = T0 + 300_000;
    const den = (overrides = {}) => ({
        id: 501,
        actionHrid: DEN,
        difficultyTier: 0,
        ordinal: -4,
        isDone: false,
        wave: 12,
        currentCount: 60,
        partyID: 0,
        ...overrides,
    });
    const milking = (overrides = {}) => ({
        id: 502,
        actionHrid: MILK,
        ordinal: -5,
        isDone: false,
        wave: 0,
        currentCount: 0,
        partyID: 0,
        ...overrides,
    });

    function midDen() {
        game.dungeonInfo[DEN] = { name: 'Chimerical Den', maxWaves: 50 };
        vi.useFakeTimers();
        vi.setSystemTime(DISPLACED_AT);
        game.actions = [den()];
        beTracking({
            dungeonHrid: DEN,
            startTime: T0,
            currentWave: 12,
            maxWaves: 50,
            wavesCompleted: 11,
            waveTimes: Array(11).fill(25_000),
            partyNames: ['Marketcow'],
        });
    }

    function startMilkingNow() {
        // Observed queue keeps the old wave even though its next battle restarts at 1.
        game.actions = [milking(), den()];
        tracker.onActionsUpdated({ endCharacterActions: [milking()] });
    }

    test('a finished party run still banks its completion key count after Start Now', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.currentRun.keyCountsMap = { Aster: 12, Briar: 12 };
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;
        tracker.onActionCompleted({ endCharacterAction: den({ wave: 0 }) });
        expect(tracker.isFinalWaveCleared()).toBe(true);
        expect(tracker.currentRun.awaitingKeyCount).not.toBe(true);

        startMilkingNow();
        tracker.onChatMessage(keyCountsData(new Date(DISPLACED_AT + 1000).toISOString(), '[Aster - 11], [Briar - 11]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ validated: true, duration: DISPLACED_AT + 1000 - T0 });
        expect(game.savedRuns[0].run.result).toBeUndefined();
    });

    test('a held party clear survives a new front action and battle until key counts arrive', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.awaitingKeyCount = true;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.currentRun.keyCountsMap = { Aster: 12, Briar: 12 };
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;
        const zone = { id: 503, actionHrid: FLY, ordinal: -6, isDone: false, wave: 3, partyID: 0 };
        game.actions = [zone, den()];
        tracker.onActionsUpdated({ endCharacterActions: [zone] });
        await tracker.onNewBattle({ wave: 3, battleId: 90 });
        tracker.onChatMessage(keyCountsData(new Date(DISPLACED_AT + 1000).toISOString(), '[Aster - 11], [Briar - 11]'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ validated: true, duration: DISPLACED_AT + 1000 - T0 });
        expect(game.savedRuns[0].run.result).toBeUndefined();
    });

    test('a missing completion key count releases the old run after a bounded wait', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;
        startMilkingNow();
        await flush();

        vi.advanceTimersByTime(10_001);
        await flush();
        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toHaveLength(0);

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({ wave: 1, battleId: 91, players: [{ character: { name: 'Marketcow' } }] });
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a key count delayed past the wait cannot anchor the successor run', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp;
        // Party chat is stamped on the server's clock, an hour behind this client.
        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: false,
                m: 'ready',
                t: new Date(DISPLACED_AT - 60 * 60_000).toISOString(),
            },
        });
        startMilkingNow();
        vi.advanceTimersByTime(10_001);
        await flush();

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({
            wave: 1,
            battleId: 91,
            players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
        });
        expect(tracker.currentRun.wavesCompleted).toBe(0);

        tracker.onChatMessage(
            keyCountsData(new Date(DISPLACED_AT + 5_000 - 60 * 60_000).toISOString(), '[Aster - 11], [Briar - 11]')
        );
        expect(tracker.isTracking).toBe(true);
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.currentRun.keyCountsMap).toBeUndefined();
        expect(game.savedRuns).toHaveLength(0);

        vi.advanceTimersByTime(999);
        const successorStart = DISPLACED_AT + 11_000 - 60 * 60_000;
        tracker.onChatMessage(keyCountsData(new Date(successorStart).toISOString(), '[Aster - 10], [Briar - 10]'));
        expect(tracker.firstKeyCountTimestamp).toBe(successorStart);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Aster: 10, Briar: 10 });
    });

    test('a late old key count cannot complete a successor that has already cleared a wave', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp;
        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: false,
                m: 'ready',
                t: new Date(DISPLACED_AT - 60 * 60_000).toISOString(),
            },
        });
        startMilkingNow();
        vi.advanceTimersByTime(10_001);
        await flush();

        game.actions = [den({ id: 600, wave: 2 })];
        await tracker.onNewBattle({
            wave: 2,
            battleId: 92,
            players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
        });
        tracker.currentRun.wavesCompleted = 1;
        tracker.onChatMessage(
            keyCountsData(new Date(DISPLACED_AT + 5_000 - 60 * 60_000).toISOString(), '[Aster - 11], [Briar - 11]')
        );
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.currentWave).toBe(2);
        expect(game.savedRuns).toHaveLength(0);
    });

    test('a restored run with no clock sample uses its opening count to reject an old completion', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp;
        // A restored record keeps key timestamps, but not in-memory clock samples.
        expect(tracker.chatClockOffset()).toBeNull();
        startMilkingNow();
        vi.advanceTimersByTime(10_001);
        await flush();

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({
            wave: 1,
            battleId: 91,
            players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
        });
        tracker.onChatMessage(
            keyCountsData(new Date(DISPLACED_AT + 5_000 - 60 * 60_000).toISOString(), '[Aster - 11], [Briar - 11]')
        );
        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.currentRun.keyCountsMap).toBeUndefined();

        vi.advanceTimersByTime(999);
        const successorStart = DISPLACED_AT + 11_000 - 60 * 60_000;
        tracker.onChatMessage(keyCountsData(new Date(successorStart).toISOString(), '[Aster - 10], [Briar - 10]'));
        expect(tracker.firstKeyCountTimestamp).toBe(successorStart);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Aster: 10, Briar: 10 });
    });

    test('a late count in the gap before a successor battle leaves its genuine count alone', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp;
        startMilkingNow();
        vi.advanceTimersByTime(10_001);
        await flush();
        expect(tracker.isTracking).toBe(false);

        tracker.onChatMessage(
            keyCountsData(new Date(DISPLACED_AT + 5_000 - 60 * 60_000).toISOString(), '[Aster - 11], [Briar - 11]')
        );
        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({
            wave: 1,
            battleId: 91,
            players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
        });
        vi.advanceTimersByTime(999);
        const successorStart = DISPLACED_AT + 11_000 - 60 * 60_000;
        tracker.onChatMessage(keyCountsData(new Date(successorStart).toISOString(), '[Aster - 10], [Briar - 10]'));

        expect(tracker.firstKeyCountTimestamp).toBe(successorStart);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Aster: 10, Briar: 10 });
    });

    test('a missing old count without a clock sample does not consume the successor start count', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.lastKeyCountTimestamp = tracker.firstKeyCountTimestamp;
        startMilkingNow();
        vi.advanceTimersByTime(10_001);
        await flush();

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({
            wave: 1,
            battleId: 91,
            players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
        });
        vi.advanceTimersByTime(999);
        const successorStart = DISPLACED_AT + 11_000 - 60 * 60_000;
        tracker.onChatMessage(keyCountsData(new Date(successorStart).toISOString(), '[Aster - 10], [Briar - 10]'));

        expect(tracker.firstKeyCountTimestamp).toBe(successorStart);
        expect(tracker.currentRun.keyCountsMap).toEqual({ Aster: 10, Briar: 10 });
    });

    test('a completion key count inside the wait banks the clear and leaves the next run alone', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.currentRun.keyCountsMap = { Aster: 12, Briar: 12 };
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;
        startMilkingNow();

        vi.advanceTimersByTime(5_000);
        tracker.onChatMessage(keyCountsData(new Date(Date.now()).toISOString(), '[Aster - 11], [Briar - 11]'));
        await flush();
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.result).toBeUndefined();

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({ wave: 1, battleId: 91, players: [{ character: { name: 'Marketcow' } }] });
        vi.advanceTimersByTime(5_001);
        await flush();
        expect(tracker.currentRun.currentWave).toBe(1);
    });

    test('a new action battle before its queue update also releases a lost completion', async () => {
        midDen();
        tracker.currentRun.maxWaves = 12;
        tracker.currentRun.wavesCompleted = 12;
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        tracker.firstKeyCountTimestamp = T0;
        tracker.lastKeyCountTimestamp = T0;
        const zone = { id: 503, actionHrid: FLY, ordinal: -6, isDone: false, wave: 3, partyID: 0 };
        game.actions = [zone, den()];
        await tracker.onNewBattle({ wave: 3, battleId: 90 });
        expect(tracker.isTracking).toBe(true);

        vi.advanceTimersByTime(10_001);
        await flush();
        expect(tracker.isTracking).toBe(false);

        game.actions = [den({ id: 600, wave: 1 })];
        await tracker.onNewBattle({ wave: 1, battleId: 91, players: [{ character: { name: 'Marketcow' } }] });
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('ends the old run despite the queued dungeon retaining its stale wave', async () => {
        game.recordAttempts = true;
        midDen();
        startMilkingNow();
        await flush();
        vi.advanceTimersByTime(30_000);
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(stored()).toBeUndefined();
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({
            result: 'cancel',
            duration: DISPLACED_AT - T0,
            validated: false,
        });
    });

    test('starts a fresh run when the queued dungeon next reaches wave 1', async () => {
        midDen();
        startMilkingNow();
        await flush();

        vi.setSystemTime(DISPLACED_AT + 600_000);
        game.actions = [den({ wave: 1 })];
        await tracker.onNewBattle({ wave: 1, battleId: 78, players: [{ character: { name: 'Marketcow' } }] });
        await flush();

        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.currentRun.startTime).toBe(DISPLACED_AT + 600_000);
        expect(tracker.waveTimes).toEqual([]);
    });

    test('a queue update cannot revive the canceled run from the stale wave', async () => {
        midDen();
        startMilkingNow();
        await flush();

        game.actions = [den()];
        tracker.onActionsUpdated({ endCharacterActions: [milking({ isDone: true })] });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.getCurrentRun()).toBeNull();
    });

    test('removing the queued dungeon does not record the canceled run twice', async () => {
        game.recordAttempts = true;
        midDen();
        startMilkingNow();
        await flush();

        vi.setSystemTime(DISPLACED_AT + 600_000);
        game.actions = [milking()];
        tracker.onActionsUpdated({ endCharacterActions: [den({ isDone: true })] });
        vi.advanceTimersByTime(30_000);
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(DISPLACED_AT - T0);
    });

    test('a party cancel uses the local start and displacement clocks', async () => {
        game.recordAttempts = true;
        midDen();
        tracker.firstKeyCountTimestamp = T0 - 60 * 60_000;
        tracker.currentRun.keyCountsMap = { Aster: 12 };
        tracker.currentRun.partyNames = ['Aster', 'Briar'];

        startMilkingNow();
        vi.advanceTimersByTime(30_000);
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({
            result: 'cancel',
            duration: DISPLACED_AT - T0,
            validated: false,
        });
    });

    test('a delayed party failure can correct the held cancel for the old run', async () => {
        game.recordAttempts = true;
        midDen();
        tracker.currentRun.keyCountsMap = { Aster: 12 };
        tracker.currentRun.partyNames = ['Aster', 'Briar'];
        startMilkingNow();
        await flush();

        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: true,
                m: 'systemChatMessage.partyWaveFailed',
                t: new Date(DISPLACED_AT + 1000).toISOString(),
            },
        });
        vi.advanceTimersByTime(30_000);
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.result).toBe('fail');
    });

    test('reload after cancellation cannot restore the old run', async () => {
        midDen();
        startMilkingNow();
        await flush();

        resetTracker();
        await tracker.checkForActiveDungeon();

        expect(tracker.isTracking).toBe(false);
        expect(tracker.getCurrentRun()).toBeNull();
        expect(stored()).toBeUndefined();
    });

    test('ends the old run when a normal-zone battle arrives before actions_updated', async () => {
        midDen();
        const zone = {
            id: 503,
            actionHrid: FLY,
            ordinal: -6,
            isDone: false,
            wave: 3,
            partyID: 0,
        };
        game.actions = [zone, den()];
        await tracker.onNewBattle({ wave: 3, battleId: 90 });
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(stored()).toBeUndefined();
    });

    test('does not react to a stale front absent from the delivered action update', async () => {
        midDen();
        const appended = milking({ id: 600, ordinal: 9 });
        game.actions = [milking(), den(), appended];
        tracker.onActionsUpdated({ endCharacterActions: [appended] });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.getCurrentRun()).not.toBeNull();
    });

    test('a legacy paused record cannot resume using the stale queued wave', () => {
        midDen();
        const saved = {
            battleId: 42,
            startTime: T0,
            currentWave: 12,
            pausedAt: DISPLACED_AT,
        };
        expect(tracker.canRestoreRecord(saved, 42, { resumeWave: 12 })).toBe(false);
    });
});
describe('a start left over from another day', () => {
    /*
     * Reported from the live server, 3.61.1. A Pirate Cove party run completed
     * on its key count at 9/26 10:29:27; the next run's ready check was then
     * canceled ("not ready", "Battle ended: Pirate Cove"). A day later, with a
     * different party of five, Sinister Circus: the panel read "Elapsed:
     * 1604:39" at wave 55 of 60, and the run banked as 1608:19 dated 09-26
     * 10:29:27 AM — the canceled start's key count, carried as the next run's
     * anchor across the day, the party change and the dungeon change.
     */
    const COVE = '/actions/combat/pirate_cove';
    const FIVE = ['MrChilimby', 'Sarin', 'Marketcow', 'feagle', 'ZazzBlammymataz'].map((name) => ({
        character: { name },
    }));
    const PARTY_ID = 7301;

    function partyMessage(m, iso, systemMetadata) {
        return {
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: true,
                m,
                t: iso,
                ...(systemMetadata ? { systemMetadata: JSON.stringify(systemMetadata) } : {}),
            },
        };
    }

    /** A party dungeon action as the queue carries it: party actions have a non-zero partyID. */
    function partyAction(actionHrid, extra = {}) {
        return { id: 9001, actionHrid, difficultyTier: 0, partyID: PARTY_ID, ordinal: 0, isDone: false, ...extra };
    }

    beforeEach(() => {
        vi.useFakeTimers();
        game.actionDetails[COVE] = { name: 'Pirate Cove', combatZoneInfo: { isDungeon: true } };
        game.dungeonInfo[COVE] = { name: 'Pirate Cove', maxWaves: 65 };
        game.dungeonInfo[LAIR] = { name: 'Sinister Circus', maxWaves: 60 };
    });

    /** Pirate Cove run #40 ends on its key count, then the next start is canceled. */
    async function coveEndsThenCancels() {
        vi.setSystemTime(Date.parse('2026-09-26T10:29:20.000Z'));
        game.actions = [partyAction(COVE)];
        beTracking({
            dungeonHrid: COVE,
            startTime: Date.parse('2026-09-26T09:58:14.000Z'),
            currentWave: 65,
            maxWaves: 65,
            wavesCompleted: 65,
            battleId: 40,
            keyCountsMap: { Marketcow: 60, Alice: 58 },
            anchoredAt: '2026-09-26T09:58:13.000Z',
        });
        vi.setSystemTime(Date.parse('2026-09-26T10:29:27.500Z'));
        tracker.onChatMessage(
            partyMessage('systemChatMessage.partyKeyCount', '2026-09-26T10:29:27.000Z', {
                keyCountString: '[Marketcow - 59] [Alice - 57]',
            })
        );
        await flush();
        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-09-26T10:29:40.000Z'));
        await flush();
        game.actions = [];
        tracker.onActionsUpdated({ endCharacterActions: [partyAction(COVE, { isDone: true })] });
        await flush();
    }

    test('the canceled start does not open the next day’s Sinister Circus run', async () => {
        await coveEndsThenCancels();
        // Run #40 itself was a real, whole run and banks as one
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(31 * 60_000 + 14_000);

        // The next day: a new party, a new dungeon, its first battle
        const runStart = Date.parse('2026-09-27T12:58:18.000Z');
        vi.setSystemTime(runStart - 10_000);
        game.actions = [partyAction(LAIR, { id: 9002 })];
        tracker.onActionsUpdated({ endCharacterActions: [partyAction(LAIR, { id: 9002 })] });
        tracker.onChatMessage(
            partyMessage('systemChatMessage.partyBattleStarted', '2026-09-27T12:58:10.000Z', {
                actionHrid: LAIR,
            })
        );
        vi.setSystemTime(runStart);
        tracker.onChatMessage(
            partyMessage('systemChatMessage.partyKeyCount', '2026-09-27T12:58:18.000Z', {
                keyCountString: '[MrChilimby - 49] [Sarin - 49] [Marketcow - 50] [feagle - 36] [ZazzBlammymataz - 50]',
            })
        );
        vi.setSystemTime(runStart + 2_000);
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-09-27T12:58:20.000Z', players: FIVE });
        await flush();
        vi.advanceTimersByTime(200); // the post-start chat scan
        await flush();

        // Its start is its own key count, not the canceled one from the day before
        expect(tracker.firstKeyCountTimestamp).toBe(runStart);

        // Wave 55, eighteen minutes in: the panel reads minutes, not a day
        vi.setSystemTime(runStart + 18 * 60_000);
        await tracker.onNewBattle({
            wave: 55,
            battleId: 1,
            combatStartTime: '2026-09-27T12:58:20.000Z',
            players: FIVE,
        });
        await flush();
        const shown = tracker.getCurrentRun();
        expect(shown.dungeonHrid).toBe(LAIR);
        expect(shown.totalElapsed).toBe(18 * 60_000);

        // And it banks as the 19:28 the chat itself reports
        vi.setSystemTime(Date.parse('2026-09-27T13:17:46.500Z'));
        tracker.onChatMessage(
            partyMessage('systemChatMessage.partyKeyCount', '2026-09-27T13:17:46.000Z', {
                keyCountString: '[MrChilimby - 48] [Sarin - 48] [Marketcow - 49] [feagle - 35] [ZazzBlammymataz - 49]',
            })
        );
        await flush();
        expect(game.savedRuns).toHaveLength(2);
        expect(game.savedRuns[1].run.dungeonName).toBe('Sinister Circus');
        expect(game.savedRuns[1].run.duration).toBe(19 * 60_000 + 28_000);
        expect(game.savedRuns[1].run.timestamp).toBe('2026-09-27T12:58:18.000Z');
    });

    test('a carried anchor that waited far longer than a run boundary is not used', async () => {
        // No "Battle ended" or "Battle started" to disarm it: the age alone does
        beTracking({ keyCountsMap: { Alice: 12 }, anchoredAt: '2026-08-04T10:00:00.000Z' });
        vi.setSystemTime(Date.parse('2026-08-04T10:30:01.000Z'));
        tracker.onChatMessage(keyCountsData('2026-08-04T10:30:00.000Z', 'Key counts: [Alice - 11]'));
        await flush();
        expect(tracker.pendingNextRunFirstKeyCount).toBe(Date.parse('2026-08-04T10:30:00.000Z'));

        vi.setSystemTime(Date.parse('2026-08-05T12:00:00.000Z'));
        game.actions = [{ actionHrid: DEN, difficultyTier: 0, isDone: false }];
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-05T12:00:00.000Z' });
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBeNull();
        expect(tracker.getCurrentRun().totalElapsed).toBe(0);
    });

    test('a key-count pair a day apart is never banked as one run', async () => {
        vi.setSystemTime(Date.parse('2026-09-27T13:10:00.000Z'));
        beTracking({
            dungeonHrid: LAIR,
            currentWave: 60,
            maxWaves: 60,
            wavesCompleted: 60,
            keyCountsMap: { Marketcow: 50, Sarin: 49 },
            anchoredAt: '2026-09-26T10:29:27.000Z',
            startTime: Date.parse('2026-09-27T12:58:20.000Z'),
        });
        vi.setSystemTime(Date.parse('2026-09-27T13:17:46.500Z'));
        tracker.onChatMessage(keyCountsData('2026-09-27T13:17:46.000Z', '[Marketcow - 49] [Sarin - 48]'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toEqual([]);
    });
});

describe('a run that is over but was never seen to end', () => {
    const FIVE = ['MrChilimby', 'Sarin', 'Marketcow', 'feagle', 'ZazzBlammymataz'].map((name) => ({
        character: { name },
    }));
    const DAY_AGO = Date.parse('2026-08-03T08:00:00.000Z');
    const SC_PARTY = { id: 1, actionHrid: LAIR, difficultyTier: 0, partyID: 7301, ordinal: 0, isDone: false };

    beforeEach(() => {
        game.dungeonInfo[LAIR] = { name: 'Sinister Circus', maxWaves: 60 };
    });

    test('a restarted party action’s wave 1 is a new run even though its battle id is 1 again', async () => {
        // A party action numbers its first run's battle 1 every time it starts
        beTracking({
            dungeonHrid: LAIR,
            startTime: DAY_AGO,
            currentWave: 55,
            maxWaves: 60,
            wavesCompleted: 54,
            battleId: 1,
        });
        tracker.currentRun.partyNames = FIVE.map((p) => p.character.name).sort();
        game.actions = [{ ...SC_PARTY }];
        tracker.onActionsUpdated({ endCharacterActions: [{ ...SC_PARTY }] });

        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T10:05:00.000Z', players: FIVE });
        await flush();

        expect(tracker.currentRun.startTime).toBe(Date.now());
        expect(tracker.currentRun.currentWave).toBe(1);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.getCurrentRun().totalElapsed).toBe(0);
    });

    test('the same restart with a recent run is still a new run: a resend is only of the wave the run is on', async () => {
        const recent = Date.now() - 15 * 60_000;
        beTracking({
            dungeonHrid: LAIR,
            startTime: recent,
            currentWave: 40,
            maxWaves: 60,
            wavesCompleted: 39,
            battleId: 1,
        });
        game.actions = [{ ...SC_PARTY }];

        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T10:05:00.000Z', players: FIVE });
        await flush();

        expect(tracker.currentRun.startTime).toBe(Date.now());
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a later wave of a run a day old starts a new run rather than carrying it on', async () => {
        beTracking({
            dungeonHrid: LAIR,
            startTime: DAY_AGO,
            currentWave: 54,
            maxWaves: 60,
            wavesCompleted: 53,
            battleId: 1,
        });
        game.actions = [{ ...SC_PARTY }];

        await tracker.onNewBattle({
            wave: 55,
            battleId: 1,
            combatStartTime: '2026-08-04T10:05:00.000Z',
            players: FIVE,
        });
        await flush();

        expect(tracker.currentRun.startTime).toBe(Date.now());
        expect(tracker.currentRun.joinedMidRun).toBe(true);
        expect(tracker.getCurrentRun().elapsedIsSinceNoticed).toBe(true);
    });

    test('a saved record a day old is not restored, however fresh its last write', async () => {
        // Every wave of the wrongly continued run refreshed lastUpdateTime
        game.actions = [{ ...SC_PARTY }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 1,
            dungeonHrid: LAIR,
            tier: 0,
            startTime: DAY_AGO,
            currentWave: 54,
            maxWaves: 60,
            wavesCompleted: 53,
            waveTimes: [],
            lastUpdateTime: Date.now() - 30_000,
        });

        await tracker.onNewBattle({
            wave: 55,
            battleId: 1,
            combatStartTime: '2026-08-04T10:05:00.000Z',
            players: FIVE,
        });
        await flush();

        expect(tracker.currentRun.startTime).toBe(Date.now());
        expect(tracker.restoredMidRun).toBe(false);
    });

    test('a saved record whose start is fresh but whose chat anchor is a day old is not restored', async () => {
        // The reported record: started minutes ago, anchored on the canceled
        // key count from the day before — and that anchor is what the party
        // elapsed figure reads
        game.actions = [{ ...SC_PARTY }];
        for (const anchor of ['firstKeyCountTimestamp', 'recoveredStartTime']) {
            resetTracker();
            mockStorage.reset();
            mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
                battleId: 1,
                dungeonHrid: LAIR,
                tier: 0,
                startTime: Date.now() - 10 * 60_000,
                currentWave: 20,
                maxWaves: 60,
                wavesCompleted: 19,
                waveTimes: [],
                lastUpdateTime: Date.now() - 30_000,
                [anchor]: DAY_AGO,
                ...(anchor === 'firstKeyCountTimestamp' ? { lastKeyCountTimestamp: DAY_AGO } : {}),
                ...(anchor === 'recoveredStartTime' ? { startRecovered: true, joinedMidRun: true } : {}),
            });

            await tracker.onNewBattle({
                wave: 21,
                battleId: 1,
                combatStartTime: '2026-08-04T10:05:00.000Z',
                players: FIVE,
            });
            await flush();

            expect(tracker.restoredMidRun).toBe(false);
            expect(tracker.currentRun.startTime).toBe(Date.now());
            expect(tracker.firstKeyCountTimestamp).toBeNull();
            expect(tracker.getCurrentRun().totalElapsed).toBe(0);
        }
    });

    test('a legacy paused record is rejected even when its chat anchor is recent', async () => {
        const pausedAt = Date.now() - 5 * 60 * 60_000;
        const record = {
            battleId: 1,
            dungeonHrid: LAIR,
            startTime: pausedAt - 10 * 60_000,
            firstKeyCountTimestamp: pausedAt - 10 * 60_000,
            currentWave: 20,
            pausedAt,
        };
        expect(tracker.canRestoreRecord(record, 1, { resumeWave: 20 })).toBe(false);
        expect(
            tracker.canRestoreRecord({ ...record, firstKeyCountTimestamp: pausedAt - 26 * 60 * 60_000 }, 1, {
                resumeWave: 20,
            })
        ).toBe(false);
    });

    test('a saved record is not restored onto a battle below its own wave', async () => {
        game.actions = [{ ...SC_PARTY }];
        mockStorage.storeFor('settings').set(`${IN_PROGRESS}_market123`, {
            battleId: 1,
            dungeonHrid: LAIR,
            tier: 0,
            startTime: Date.now() - 20 * 60_000,
            currentWave: 54,
            maxWaves: 60,
            wavesCompleted: 53,
            waveTimes: [],
            lastUpdateTime: Date.now() - 30_000,
        });

        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T10:05:00.000Z', players: FIVE });
        await flush();

        expect(tracker.currentRun.startTime).toBe(Date.now());
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a run joined part-way still counts as finished on its last wave, and is held, not dropped', async () => {
        // wavesCompleted is the number of the last wave completed (onActionCompleted
        // stores the wave itself, the last one's `wave: 0` read as currentWave), not
        // a count from the join — so a run joined at wave 55 reaches maxWaves too.
        vi.useFakeTimers();
        const t0 = Date.parse('2026-08-04T10:05:00.000Z');
        vi.setSystemTime(t0);
        game.actions = [{ ...SC_PARTY }];
        await tracker.onNewBattle({
            wave: 55,
            battleId: 1,
            combatStartTime: '2026-08-04T09:00:00.000Z',
            players: FIVE,
        });
        await flush();
        expect(tracker.currentRun.joinedMidRun).toBe(true);
        for (let n = 55; n <= 60; n++) {
            if (n > 55) {
                await tracker.onNewBattle({
                    wave: n,
                    battleId: 1,
                    combatStartTime: '2026-08-04T09:00:00.000Z',
                    players: FIVE,
                });
                await flush();
            }
            vi.setSystemTime(t0 + (n - 54) * 30_000);
            tracker.onActionCompleted({
                endCharacterAction: { actionHrid: LAIR, wave: n === 60 ? 0 : n, isDone: false },
            });
            await flush();
        }
        expect(tracker.isFinalWaveCleared()).toBe(true);

        // The next run's wave 1 beats the completion key count
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T09:00:00.000Z', players: FIVE });
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.awaitingKeyCount).toBe(true);
        expect(tracker.currentRun.joinedMidRun).toBe(true);
        expect(tracker.currentRun.currentWave).toBe(60);
    });

    test('a reload while a finished run is held does not read it back as the next run', async () => {
        vi.useFakeTimers();
        const t0 = Date.parse('2026-08-04T10:05:00.000Z');
        vi.setSystemTime(t0);
        beTracking({
            dungeonHrid: LAIR,
            startTime: t0 - 20 * 60_000,
            currentWave: 60,
            maxWaves: 60,
            wavesCompleted: 60,
            battleId: 1,
            anchoredAt: new Date(t0 - 20 * 60_000).toISOString(),
        });
        game.actions = [{ ...SC_PARTY }];
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T09:00:00.000Z', players: FIVE });
        await flush();

        // The held run keeps its own last wave, on screen and on disk
        expect(tracker.currentRun.currentWave).toBe(60);
        expect(stored()).toMatchObject({ awaitingKeyCount: true, currentWave: 60 });

        // Reload: the page comes back on the new run's wave 1 resent
        resetTracker();
        vi.setSystemTime(t0 + 5_000);
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T09:00:00.000Z', players: FIVE });
        await flush();

        expect(tracker.restoredMidRun).toBe(false);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
        expect(tracker.currentRun.startTime).toBe(t0 + 5_000);
    });

    test('a finished party run held for a key count that never comes ends at the next wave', async () => {
        vi.useFakeTimers();
        const t0 = Date.parse('2026-08-04T10:05:00.000Z');
        vi.setSystemTime(t0);
        beTracking({
            dungeonHrid: LAIR,
            startTime: t0 - 20 * 60_000,
            currentWave: 60,
            maxWaves: 60,
            wavesCompleted: 60,
            battleId: 1,
            anchoredAt: new Date(t0 - 20 * 60_000).toISOString(),
        });
        game.actions = [{ ...SC_PARTY }];

        // The next run's wave 1: the run is held open for its completion key count
        vi.setSystemTime(t0 + 3_000);
        await tracker.onNewBattle({ wave: 1, battleId: 1, combatStartTime: '2026-08-04T09:00:00.000Z', players: FIVE });
        await flush();
        expect(tracker.currentRun.awaitingKeyCount).toBe(true);
        vi.setSystemTime(t0 + 30_000);
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: LAIR, wave: 1, isDone: false } });
        await flush();
        expect(tracker.currentRun.wavesCompleted).toBe(60);

        // It never came; wave 2 is the next run's, not the old run carried on
        vi.setSystemTime(t0 + 33_000);
        await tracker.onNewBattle({ wave: 2, battleId: 1, combatStartTime: '2026-08-04T09:00:00.000Z', players: FIVE });
        await flush();

        expect(tracker.currentRun.awaitingKeyCount).toBeUndefined();
        expect(tracker.currentRun.currentWave).toBe(2);
        expect(tracker.currentRun.startTime).toBe(t0 + 33_000);
        expect(tracker.getCurrentRun().totalElapsed).toBe(0);
    });
});

describe('recording failed and canceled runs', () => {
    const PARTY = { Aster: 12, Briar: 3 };

    function partyMessage(m, isoTime) {
        return { message: { chan: '/chat_channel_types/party', isSystemMessage: true, m, t: isoTime } };
    }

    function dungeonDone() {
        tracker.onActionsUpdated({ endCharacterActions: [{ actionHrid: DEN, difficultyTier: 0, isDone: true }] });
    }

    beforeEach(() => {
        game.recordAttempts = true;
        // A cancel is held for the window a fail may still arrive in
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(Date.parse('2026-08-04T10:05:00.000Z'));
    });

    /** Let the window a held cancel waits in close. */
    async function windowCloses() {
        vi.advanceTimersByTime(30_000);
        await flush();
    }

    test('a party wipe is saved as a fail, timed by the server from the run’s opening key count', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, currentWave: 8, wavesCompleted: 7 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:00.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toHaveLength(1);
        const { teamKey, run } = game.savedRuns[0];
        expect(teamKey).toBe('Aster,Briar');
        expect(run).toMatchObject({
            result: 'fail',
            duration: 238_000,
            timestamp: '2026-08-04T10:00:02.000Z',
            dungeonName: 'Chimerical Den',
            dungeonHrid: DEN,
            tier: 0,
            validated: true,
            wavesCompleted: 7,
        });
    });

    test('nothing is saved while the setting is off', async () => {
        game.recordAttempts = false;
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:00.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toEqual([]);
    });

    test('a battle ended mid-run makes the early exit a cancel, ending at the message', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:03:00.000Z'));
        await flush();
        // The run is left to the action feed, as it always was
        expect(tracker.isTracking).toBe(true);

        dungeonDone();
        await flush();
        expect(tracker.isTracking).toBe(false);

        await windowCloses();
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 178_000, validated: true });
    });

    test('a cancel still held when the tracker is torn down is written, not dropped', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });
        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:03:00.000Z'));
        await flush();
        dungeonDone();
        await flush();
        expect(game.savedRuns).toEqual([]);

        // A switch or disable inside the window, before it closes
        await tracker.cleanup();
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 178_000 });
    });

    test('an unexplained end held at teardown is still dropped', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 4 });
        dungeonDone();
        await flush();

        await tracker.cleanup();
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('an early exit the chat explains only afterwards is still recorded', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, currentWave: 5, wavesCompleted: 4 });

        dungeonDone();
        await flush();
        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toEqual([]);

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:30.000Z'));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', duration: 268_000, wavesCompleted: 4 });
    });

    test('an early exit nothing explains in time is not recorded', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 4 });

        dungeonDone();
        await flush();
        // Long after, a message about something else entirely
        vi.setSystemTime(Date.parse('2026-08-04T10:10:00.000Z'));
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:10:00.000Z'));
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('a ready-check that falls through a second later is no attempt', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 0 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:00:03.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(false);
        expect(game.savedRuns).toEqual([]);
    });

    test('a flee before the first wave clears is a cancel once it has cost real time', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 0 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:01:00.000Z'));
        await flush();

        await windowCloses();
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 58_000, wavesCompleted: 0 });
    });

    test('a solo death is a fail on the wall clock, filed under the one player', async () => {
        // The same repeating action goes on to its next run: the game ended this one
        game.actions = [{ id: 501, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        tracker.currentRun.actionId = 501;

        await tracker.onNewBattle({
            wave: 1,
            battleId: 2,
            combatStartTime: '2026-08-04T10:05:00.000Z',
            players: [{ character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].teamKey).toBe('Marketcow');
        expect(game.savedRuns[0].run).toMatchObject({
            result: 'fail',
            duration: 5 * 60_000,
            validated: false,
            source: 'tracker',
        });
        // And the next run still starts
        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.wavesCompleted).toBe(0);
    });

    test('a solo death in wave 5 records 4 cleared even when the fatal wave sent an action_completed', async () => {
        game.actions = [{ id: 501, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        beTracking({ currentWave: 5, wavesCompleted: 4, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        tracker.currentRun.actionId = 501;

        // The fatal wave's completion advances the count to the wave it died in
        tracker.onActionCompleted({ endCharacterAction: { actionHrid: DEN, wave: 5, isDone: false } });
        expect(tracker.currentRun.wavesCompleted).toBe(5);

        await tracker.onNewBattle({
            wave: 1,
            battleId: 2,
            combatStartTime: '2026-08-04T10:05:00.000Z',
            players: [{ character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', wavesCompleted: 4 });
    });

    test('a run joined part-way, with no start to measure from, is not recorded', async () => {
        beTracking({ joinedMidRun: true, keyCountsMap: PARTY, anchoredAt: '2026-08-04T10:00:02.000Z' });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:00.000Z'));
        await flush();

        expect(game.savedRuns).toEqual([]);
    });

    test('a run that cannot say who was in it is not recorded', async () => {
        beTracking({ wavesCompleted: 3 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:00.000Z'));
        await flush();

        expect(game.savedRuns).toEqual([]);
    });
    test('a wipe whose "Battle ended" lands before its "Party failed" is a fail, not a cancel', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 4 });

        // The action feed ends the run first, unable to say why
        dungeonDone();
        await flush();
        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:04:29.000Z'));
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:30.000Z'));
        await windowCloses();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', duration: 268_000 });
    });

    test('a wipe whose "Battle ended" was seen mid-run is a fail when its "Party failed" follows the exit', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 4 });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:04:29.000Z'));
        dungeonDone();
        await flush();
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:30.000Z'));
        await windowCloses();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', duration: 268_000 });
    });

    test('an unexplained end labeled by a "Battle ended" alone is a cancel once the window closes', async () => {
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 4 });

        dungeonDone();
        await flush();
        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:04:30.000Z'));
        await flush();
        expect(game.savedRuns).toEqual([]);

        await windowCloses();
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 268_000 });
    });

    test('a late "Party failed" for the run before is filed under that run, and the next run carries on', async () => {
        // Party chat has been arriving promptly: the clocks agree to a tenth of a second
        vi.setSystemTime(Date.parse('2026-08-04T10:00:02.000Z'));
        tracker.onChatMessage({
            message: {
                chan: '/chat_channel_types/party',
                isSystemMessage: false,
                m: 'go',
                t: '2026-08-04T10:00:01.900Z',
            },
        });
        vi.setSystemTime(Date.parse('2026-08-04T10:05:00.000Z'));
        beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, currentWave: 5, wavesCompleted: 4 });
        // The old run's message reports on the run as it stood
        dungeonDone();
        await flush();

        // The next run's wave 1 begins before the old run's "Party failed" lands
        vi.setSystemTime(Date.parse('2026-08-04T10:04:58.000Z'));
        beTracking({ startTime: Date.parse('2026-08-04T10:04:58.000Z'), currentWave: 1, wavesCompleted: 0 });
        vi.setSystemTime(Date.parse('2026-08-04T10:05:00.000Z'));
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:55.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.startTime).toBe(Date.parse('2026-08-04T10:04:58.000Z'));
        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', duration: 293_000, wavesCompleted: 4 });
    });

    describe('after a party dungeon restarts under a run that had not finished', () => {
        async function restartedAt(isoTime) {
            game.actions = [{ id: 601, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];
            vi.setSystemTime(Date.parse('2026-08-04T10:00:02.100Z'));
            tracker.onChatMessage({
                message: {
                    chan: '/chat_channel_types/party',
                    isSystemMessage: false,
                    m: 'go',
                    t: '2026-08-04T10:00:02.000Z',
                },
            });
            beTracking({
                anchoredAt: '2026-08-04T10:00:02.000Z',
                keyCountsMap: PARTY,
                currentWave: 5,
                wavesCompleted: 4,
                battleId: 1,
                partyNames: ['Aster', 'Briar'],
            });
            vi.setSystemTime(Date.parse(isoTime));
            await tracker.onNewBattle({
                wave: 1,
                battleId: 1,
                players: [{ character: { name: 'Aster' } }, { character: { name: 'Briar' } }],
            });
            await flush();
            expect(tracker.isTracking).toBe(true);
            expect(tracker.currentRun.wavesCompleted).toBe(0);
        }

        test('a delayed "Party failed" records the old run as a fail and leaves the new one running', async () => {
            await restartedAt('2026-08-04T10:04:57.000Z');

            tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:55.000Z'));
            await windowCloses();

            expect(tracker.isTracking).toBe(true);
            expect(tracker.currentRun.startTime).toBe(Date.parse('2026-08-04T10:04:57.000Z'));
            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', duration: 293_000, wavesCompleted: 4 });
        });

        test('a delayed "Party failed" still settles the old run when the new one is paused by then', async () => {
            await restartedAt('2026-08-04T10:04:57.000Z');
            // Start Now on another action pauses the new run before the old run's message lands
            tracker.currentRun.pausedAt = Date.now();

            tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:55.000Z'));
            await windowCloses();

            expect(tracker.isPaused()).toBe(true);
            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', wavesCompleted: 4 });
        });

        test('a delayed "Battle ended" records the old run as a cancel and leaves the new one running', async () => {
            await restartedAt('2026-08-04T10:04:57.000Z');

            tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:04:55.000Z'));
            await windowCloses();

            expect(tracker.isTracking).toBe(true);
            expect(tracker.currentRun.startTime).toBe(Date.parse('2026-08-04T10:04:57.000Z'));
            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 293_000, wavesCompleted: 4 });
        });
    });

    describe('a party switching straight to another dungeon, its battle start seen before the battle', () => {
        function battleStarted(actionHrid, isoTime) {
            return { message: buildPartyBattleStarted(actionHrid, isoTime) };
        }

        test('the abandoned run is a cancel, ended by the server at the new battle’s start', async () => {
            beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });

            tracker.onChatMessage(battleStarted(LAIR, '2026-08-04T10:04:00.000Z'));
            await flush();
            expect(tracker.isTracking).toBe(false);

            await windowCloses();
            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({
                result: 'cancel',
                dungeonHrid: DEN,
                duration: 238_000,
                validated: true,
                wavesCompleted: 3,
            });
        });

        test('with no server-stamped start, both ends are on the wall clock', async () => {
            beTracking({ keyCountsMap: PARTY, wavesCompleted: 3 });

            tracker.onChatMessage(battleStarted(LAIR, '2026-08-04T10:04:00.000Z'));
            await windowCloses();

            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 5 * 60_000, validated: false });
        });

        test('the same dungeon starting again records nothing and leaves the run alone', async () => {
            beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });

            tracker.onChatMessage(battleStarted(DEN, '2026-08-04T10:04:00.000Z'));
            await windowCloses();

            expect(tracker.isTracking).toBe(true);
            expect(game.savedRuns).toEqual([]);
        });

        test('a party combat zone that is no dungeon leaves the run alone', async () => {
            beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });

            tracker.onChatMessage(battleStarted(FLY, '2026-08-04T10:04:00.000Z'));
            await windowCloses();

            expect(tracker.isTracking).toBe(true);
            expect(game.savedRuns).toEqual([]);
        });

        test('with the setting off the run ends and nothing is saved', async () => {
            game.recordAttempts = false;
            beTracking({ anchoredAt: '2026-08-04T10:00:02.000Z', keyCountsMap: PARTY, wavesCompleted: 3 });

            tracker.onChatMessage(battleStarted(LAIR, '2026-08-04T10:04:00.000Z'));
            await windowCloses();

            expect(tracker.isTracking).toBe(false);
            expect(game.savedRuns).toEqual([]);
        });
    });

    test("a party member's failure or battle end on the party channel leaves a solo run alone", async () => {
        beTracking({ currentWave: 4, wavesCompleted: 3, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:00.000Z'));
        tracker.onChatMessage(partyMessage('systemChatMessage.partyBattleEnded', '2026-08-04T10:04:30.000Z'));
        await windowCloses();

        expect(tracker.isTracking).toBe(true);
        expect(tracker.currentRun.wavesCompleted).toBe(3);
        expect(game.savedRuns).toEqual([]);
    });

    test('a solo run whose next wave 1 belongs to a new action is a cancel, not a death', async () => {
        game.actions = [{ id: 502, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        tracker.currentRun.actionId = 501;

        await tracker.onNewBattle({ wave: 1, battleId: 2, players: [{ character: { name: 'Marketcow' } }] });
        await windowCloses();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'cancel', duration: 5 * 60_000 });
        expect(tracker.currentRun.actionId).toBe(502);
    });

    test('a solo run that cannot say which action it began under is not recorded as anything', async () => {
        game.actions = [{ id: 501, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        await tracker.onNewBattle({ wave: 1, battleId: 2, players: [{ character: { name: 'Marketcow' } }] });
        await windowCloses();

        expect(game.savedRuns).toEqual([]);
        expect(tracker.isTracking).toBe(true);
    });
});

describe('a party message about the run before', () => {
    const PARTY = { Aster: 12, Briar: 3 };

    function partyMessage(m, isoTime) {
        return { message: { chan: '/chat_channel_types/party', isSystemMessage: true, m, t: isoTime } };
    }

    function playerChat(isoTime) {
        return { message: { chan: '/chat_channel_types/party', isSystemMessage: false, m: 'gg', t: isoTime } };
    }

    beforeEach(() => {
        // Chat has been arriving a tenth of a second after it was posted
        tracker.onChatMessage(playerChat('2026-08-04T10:04:59.900Z'));
        beTracking({
            startTime: Date.parse('2026-08-04T10:04:58.000Z'),
            currentWave: 1,
            wavesCompleted: 0,
            keyCountsMap: PARTY,
        });
    });

    test.each(['systemChatMessage.partyWaveFailed', 'systemChatMessage.partyBattleEnded'])(
        'does not end the run that has since started (%s)',
        async (key) => {
            tracker.onChatMessage(partyMessage(key, '2026-08-04T10:04:40.000Z'));
            await flush();

            expect(tracker.isTracking).toBe(true);
            expect(tracker.currentRun.startTime).toBe(Date.parse('2026-08-04T10:04:58.000Z'));
        }
    );

    test('a "Party failed" posted after the run began still ends it', async () => {
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:59.950Z'));
        await flush();

        expect(tracker.isTracking).toBe(false);
    });

    test('a message is judged by the run’s opening key count when one has been seen', async () => {
        tracker.firstKeyCountTimestamp = Date.parse('2026-08-04T10:04:50.000Z');
        tracker.onChatMessage(partyMessage('systemChatMessage.partyWaveFailed', '2026-08-04T10:04:49.000Z'));
        await flush();

        expect(tracker.isTracking).toBe(true);
    });
});

describe('a solo death on the last wave', () => {
    const CHEST = '/items/chimerical_chest';

    /** An inventory row as `endCharacterItems` carries it: the new total, not a delta. */
    function item(itemHrid, count) {
        return { id: count, itemHrid, itemLocationHrid: '/item_locations/inventory', count, enhancementLevel: 0 };
    }

    beforeEach(() => {
        game.actions = [{ id: 501, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 0 }];
        game.actionDetails[DEN] = {
            name: 'Chimerical Den',
            combatZoneInfo: {
                isDungeon: true,
                dungeonInfo: { rewardDropTable: [{ itemHrid: CHEST, dropRate: 1 }] },
            },
        };
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });
        tracker.currentRun.actionId = 501;
    });

    test.each([0, 10])(
        'the fatal wave’s update (wave %i) with items but no chest is not banked as a clear',
        async (wave) => {
            // Food eaten and coins changed, three duplicates of one stack among them, but no chest: the boss won
            tracker.onActionCompleted({
                endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave, isDone: false },
                endCharacterItems: [
                    item('/items/coin', 5_000_000),
                    item('/items/dragon_fruit_gummy', 37),
                    item('/items/dragon_fruit_gummy', 36),
                    item('/items/chimerical_entry_key', 6893),
                ],
            });
            await flush();

            expect(game.savedRuns).toEqual([]);
            expect(tracker.isTracking).toBe(true);
            expect(tracker.isFinalWaveCleared()).toBe(false);
        }
    );

    test('with failed runs recorded, the next run’s wave 1 files it as a fail one wave short', async () => {
        game.recordAttempts = true;
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems: [item('/items/dragon_fruit_gummy', 37)],
        });
        await flush();

        await tracker.onNewBattle({
            wave: 1,
            battleId: 2,
            combatStartTime: '2026-08-04T10:05:00.000Z',
            players: [{ character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({ result: 'fail', wavesCompleted: 9 });
        expect(tracker.currentRun.currentWave).toBe(1);
    });

    test('the same update with the chest in it is still the clear', async () => {
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems: [item('/items/dragon_fruit_gummy', 37), item(CHEST, 3)],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.result).toBeUndefined();
    });

    test.each([
        ['no item list', undefined],
        ['an empty item list', []],
    ])('an update with %s cannot say, and ends the run as before', async (_label, endCharacterItems) => {
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems,
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
    });

    test('a dungeon whose reward table is not loaded cannot say either', async () => {
        game.actionDetails[DEN] = { name: 'Chimerical Den', combatZoneInfo: { isDungeon: true } };
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems: [item('/items/dragon_fruit_gummy', 37)],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
    });

    test('nor can a table that guarantees no chest of its own', async () => {
        // The chest list then falls back to every known dungeon's, which this table does not vouch for
        game.actionDetails[DEN].combatZoneInfo.dungeonInfo.rewardDropTable = [
            { itemHrid: '/items/new_dungeon_chest', dropRate: 0.5 },
            { itemHrid: '/items/chimerical_refinement_chest', dropRate: 1 },
        ];
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems: [item('/items/dragon_fruit_gummy', 37)],
        });
        await flush();

        expect(game.savedRuns).toHaveLength(1);
    });

    test('a party run’s last wave is left to its key counts, chest or no chest', async () => {
        tracker.currentRun.partyNames = ['Alice', 'Marketcow'];
        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: false },
            endCharacterItems: [item('/items/dragon_fruit_gummy', 37)],
        });
        await flush();

        expect(game.savedRuns).toEqual([]);
        expect(tracker.isFinalWaveCleared()).toBe(true);
    });
});

describe('party chat stamps on a device whose clock is wrong', () => {
    const MINUTE = 60_000;
    const ROSTER = 'Key counts: [Alice - 11] [Marketcow - 40]';
    let clock;

    /** Put the device `aheadMs` ahead of the server (negative: behind), as the wave updates teach it. */
    function deviceAhead(aheadMs) {
        clock.resetServerClock();
        clock.learnServerClock(Date.now() - aheadMs, Date.now());
    }

    beforeEach(async () => {
        clock = await import('../../core/server-clock.js');
        game.actions = [{ id: 7, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false }];
    });

    afterEach(() => {
        clock.resetServerClock();
    });

    test('ten minutes fast: a completion key count still opens the next run of the action', async () => {
        // Device 10:15, server 10:05
        vi.setSystemTime(Date.parse('2026-08-04T10:15:00.000Z'));
        deviceAhead(10 * MINUTE);
        beTracking({
            startTime: Date.parse('2026-08-04T10:10:00.000Z'),
            currentWave: 10,
            wavesCompleted: 10,
            keyCountsMap: { Alice: 12, Marketcow: 41 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
            partyNames: ['Alice', 'Marketcow'],
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:59.000Z', ROSTER));
        await flush();
        expect(game.savedRuns).toHaveLength(1);

        vi.setSystemTime(Date.parse('2026-08-04T10:15:02.000Z'));
        await tracker.onNewBattle({
            wave: 1,
            battleId: 43,
            players: [{ character: { name: 'Alice' } }, { character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse('2026-08-04T10:04:59.000Z'));
    });

    test('ten minutes fast: a run with no opening count is banked at its real length', async () => {
        // Started 10:00 server time (10:10 here); the completion count is stamped 10:04:32 by the server
        vi.setSystemTime(Date.parse('2026-08-04T10:14:32.000Z'));
        deviceAhead(10 * MINUTE);
        beTracking({
            startTime: Date.parse('2026-08-04T10:10:00.000Z'),
            currentWave: 10,
            wavesCompleted: 10,
            partyNames: ['Alice', 'Marketcow'],
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', ROSTER));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run).toMatchObject({
            duration: 272_000,
            validated: true,
            timestamp: '2026-08-04T10:00:00.000Z',
        });
    });

    test('ten minutes slow: that run is not banked ten minutes long', async () => {
        vi.setSystemTime(Date.parse('2026-08-04T09:54:32.000Z'));
        deviceAhead(-10 * MINUTE);
        beTracking({
            startTime: Date.parse('2026-08-04T09:50:00.000Z'),
            currentWave: 10,
            wavesCompleted: 10,
            partyNames: ['Alice', 'Marketcow'],
        });

        tracker.onChatMessage(keyCountsData('2026-08-04T10:04:32.000Z', ROSTER));
        await flush();

        expect(game.savedRuns).toHaveLength(1);
        expect(game.savedRuns[0].run.duration).toBe(272_000);
    });

    test('four hours fast: a run minutes old is not dropped as older than any run', async () => {
        vi.setSystemTime(Date.parse('2026-08-04T14:03:00.000Z'));
        deviceAhead(240 * MINUTE);
        beTracking({
            startTime: Date.parse('2026-08-04T14:00:00.000Z'),
            currentWave: 3,
            wavesCompleted: 2,
            keyCountsMap: { Alice: 12, Marketcow: 41 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
            partyNames: ['Alice', 'Marketcow'],
        });

        await tracker.onNewBattle({
            wave: 4,
            battleId: 42,
            players: [{ character: { name: 'Alice' } }, { character: { name: 'Marketcow' } }],
        });
        await flush();

        expect(tracker.currentRun.joinedMidRun).not.toBe(true);
        expect(tracker.currentRun.currentWave).toBe(4);
        expect(tracker.firstKeyCountTimestamp).toBe(Date.parse('2026-08-04T10:00:00.000Z'));
    });

    test('four hours fast: a saved record of that run is still restored after a reload', () => {
        vi.setSystemTime(Date.parse('2026-08-04T14:03:00.000Z'));
        deviceAhead(240 * MINUTE);

        expect(
            tracker.canRestoreRecord(
                {
                    battleId: 42,
                    startTime: Date.parse('2026-08-04T14:00:00.000Z'),
                    firstKeyCountTimestamp: Date.parse('2026-08-04T10:00:00.000Z'),
                    currentWave: 3,
                    lastUpdateTime: Date.now() - 20_000,
                },
                42
            )
        ).toBe(true);
    });

    test.each([
        ['fast', 10],
        ['slow', -10],
    ])('ten minutes %s: Elapsed from the chat anchor is the run’s real age', (_label, minutes) => {
        // Three minutes after the server stamped the opening count
        vi.setSystemTime(Date.parse('2026-08-04T10:03:00.000Z') + minutes * MINUTE);
        deviceAhead(minutes * MINUTE);
        beTracking({
            startTime: Date.parse('2026-08-04T10:00:01.000Z') + minutes * MINUTE,
            keyCountsMap: { Alice: 12, Marketcow: 41 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
            partyNames: ['Alice', 'Marketcow'],
        });

        const run = tracker.getCurrentRun();
        expect(run.elapsedFromPartyChat).toBe(true);
        expect(run.totalElapsed).toBe(3 * MINUTE);
    });

    test.each([
        ['fast', 60],
        ['slow', -60],
    ])('an hour %s: a key count three minutes old is still fresh, and one from yesterday is not', (_l, minutes) => {
        vi.setSystemTime(Date.parse('2026-08-04T10:03:00.000Z') + minutes * MINUTE);
        deviceAhead(minutes * MINUTE);

        expect(tracker.isFreshChatAnchor(Date.parse('2026-08-04T10:00:00.000Z'))).toBe(true);
        expect(tracker.isFreshChatAnchor(Date.parse('2026-08-03T10:00:00.000Z'))).toBe(false);
    });

    test('a device within a minute of the server is left on its own clock', () => {
        vi.setSystemTime(Date.parse('2026-08-04T10:03:20.000Z'));
        deviceAhead(20_000);
        beTracking({
            startTime: Date.parse('2026-08-04T10:00:21.000Z'),
            keyCountsMap: { Alice: 12 },
            anchoredAt: '2026-08-04T10:00:00.000Z',
            partyNames: ['Alice', 'Marketcow'],
        });

        expect(tracker.getCurrentRun().totalElapsed).toBe(200_000);
    });
});

describe('audit r75 edges', () => {
    const CHEST = '/items/chimerical_chest';

    test('a solo last wave that ends the action without its chest is not banked as a clear either', async () => {
        game.actions = [{ id: 501, actionHrid: DEN, difficultyTier: 0, ordinal: 0, isDone: false, maxCount: 1 }];
        game.actionDetails[DEN] = {
            name: 'Chimerical Den',
            combatZoneInfo: { isDungeon: true, dungeonInfo: { rewardDropTable: [{ itemHrid: CHEST, dropRate: 1 }] } },
        };
        beTracking({ currentWave: 10, wavesCompleted: 9, maxWaves: 10, battleId: 1, partyNames: ['Marketcow'] });

        tracker.onActionCompleted({
            endCharacterAction: { actionHrid: DEN, difficultyTier: 0, wave: 0, isDone: true },
            endCharacterItems: [{ itemHrid: '/items/dragon_fruit_gummy', count: 37 }],
        });
        await flush();

        expect(game.savedRuns).toEqual([]);
        expect(tracker.isTracking).toBe(false);
    });

    test('a server-stamped end with no opening count is timed against the start on the server clock', async () => {
        const clock = await import('../../core/server-clock.js');
        const startAt = Date.parse('2026-08-04T10:10:00.000Z');
        vi.setSystemTime(startAt + 120_000);
        clock.resetServerClock();
        // Ten minutes fast: the run began 10:00 server time and the server ended it at 10:02
        clock.learnServerClock(Date.now() - 600_000, Date.now());
        try {
            await tracker.recordAttempt({
                run: { dungeonHrid: DEN, tier: 1, startTime: startAt, partyNames: ['Marketcow'], wavesCompleted: 3 },
                result: 'cancel',
                endTimestamp: Date.parse('2026-08-04T10:02:00.000Z'),
                endFromServer: true,
                firstTimestamp: null,
                soloName: 'Marketcow',
            });
            expect(game.savedRuns).toHaveLength(1);
            expect(game.savedRuns[0].run).toMatchObject({ duration: 120_000, timestamp: '2026-08-04T10:00:00.000Z' });
        } finally {
            clock.resetServerClock();
        }
    });
});
