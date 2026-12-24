/** @vitest-environment happy-dom */

/**
 * The recorder, over a faked trial.
 *
 * What is worth pinning here is the lifecycle rather than the arithmetic: that a
 * session starts without being asked, that it stops by itself when the trial is
 * over, that the reason it stopped is recorded, and that a session survives the
 * page being reloaded — which is the whole point of writing it down.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    settings: { guildTrialAutoRecord: true, guildTrialLedger: true },
    store: {},
    breakdown: null,
    characterId: 30404,
    loadouts: { players: {}, updatedAt: 0 },
    record: { weekStart: 0, tiles: {} },
    traceId: null,
    /** Every call the recorder made into the attendance ledger */
    accrued: [],
    /** The guild's member metas, as the XP tracker would list them */
    members: [],
    /** The sign-up week the tracker would answer with */
    currentWeek: null,
    /** Whether this is the test server, where a week runs several cycles */
    testServer: false,
    viewLoadouts: [],
    profileRead: null,
    settingWatchers: [],
    socketHandlers: [],
}));

/** Flip a setting the way config does: store it, then tell its watchers */
function changeSetting(key, value) {
    game.settings[key] = value;
    for (const watcher of game.settingWatchers.filter((entry) => entry.key === key)) watcher.callback(value);
}

const profileListeners = () => game.socketHandlers.filter((entry) => entry.type === 'profile_shared').length;

vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => game.testServer, liveGameOrigin: (o) => o }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key in game.settings ? game.settings[key] : fallback),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: (key, callback) => {
            const entry = { key, callback };
            game.settingWatchers.push(entry);
            return () => {
                game.settingWatchers = game.settingWatchers.filter((watcher) => watcher !== entry);
            };
        },
    },
}));
// Only the passive profile capture listens here; what is under test is whether it is listening
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => game.socketHandlers.push({ type, handler }),
        off: (type, handler) => {
            game.socketHandlers = game.socketHandlers.filter(
                (entry) => entry.type !== type || entry.handler !== handler
            );
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getInitClientData: () => ({}),
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => (key in game.store ? game.store[key] : fallback),
        tryGet: async (key) =>
            key in game.store ? { found: true, value: game.store[key] } : { found: false, value: null },
        set: async (key, value) => {
            game.store[key] = value;
            return true;
        },
        getJSON: async (key, _store, fallback) =>
            game.profileRead ? game.profileRead() : (game.store[key] ?? fallback),
    },
}));
vi.mock('./guild-trial-damage.js', () => ({
    default: {
        breakdown: () => game.breakdown,
        reset: vi.fn(),
    },
    compareTrialStats: ({ reported } = {}) => (reported ? Object.keys(reported).map((name) => ({ name })) : []),
}));
vi.mock('./guild-loadouts.js', () => ({
    loadLoadouts: async () => game.loadouts,
}));
vi.mock('./guild-trials-store.js', () => ({
    archiveEarlierCycles: (record) => record,
    archiveFinishedCycle: (record) => record,
    loadTrialRecord: async () => game.record,
}));
vi.mock('./guild-member-skills.js', () => ({
    default: {
        all: () => ({ ada: { name: 'Ada', skills: { '/skills/alchemy': 90 } } }),
        onChanged: () => () => {},
    },
}));
vi.mock('./guild-trial-trace.js', () => ({
    default: { activeTraceId: () => game.traceId },
}));
vi.mock('../../utils/view-loadout.js', () => ({
    getLoadouts: () => game.viewLoadouts,
    VIEW_LOADOUT_CONTEXT: { GuildTrial: 'guild_trial' },
}));
vi.mock('./guild-trial-abilities.js', () => ({
    default: { exportSnapshot: () => game.abilitiesSnapshot },
}));
// The ledger's fold is replaced with a spy; `signupParticipation` stays real,
// because what `_participation` does with the sheet is exactly what the
// participation tests below are about
vi.mock('./guild-trial-ledger.js', async (importOriginal) => ({
    ...(await importOriginal()),
    recordFinishedTrial: async (options) => {
        game.accrued.push(options);
        return null;
    },
}));
// The whole-guild roster `_participation` reads sign-ups off; a fixture list,
// so a test decides who signed up for what this week
vi.mock('./guild-xp-tracker.js', () => ({
    guildXPTracker: {
        getMemberList: () => game.members,
        getCurrentWeekStartAt: () => game.currentWeek,
    },
}));

const {
    buildTrialExport,
    GAP_AFTER_MS,
    guildTrialRecorder,
    IDLE_STOP_MS,
    MANUAL_MAX_MS,
    RECONCILE_WAIT_MS,
    reconcileSnapshot,
    SNAPSHOT_MS,
    thinBreakdown,
    legacyTrialSessionStorageKey,
    trialSessionStorageKey,
    trialExportIsEmpty,
    downloadTrialExport,
} = await import('./guild-trial-recorder.js');

const { sessionContribution, accrueTrial, emptyLedgerCycle } = await import('./guild-trial-ledger.js');
const { trialWeekStart } = await import('./guild-trials-math.js');

const now = Date.parse('2026-08-05T15:00:00Z');

test('trial export preserves the saved trial gear and triggers captured through View Loadout', async () => {
    const capture = {
        characterId: '2',
        name: 'Ada',
        ownerCharacterId: String(game.characterId),
        context: 'guild_trial',
        kind: 'combat',
        hasLoadout: true,
        capturedAt: now,
        loadout: {
            wearableItemMap: { '/item_locations/main_hand': { itemHrid: '/items/iron_sword', enhancementLevel: 7 } },
            equippedAbilities: [{ abilityHrid: '/abilities/cleave', level: 50 }],
            abilityCombatTriggersMap: { '/abilities/cleave': [] },
        },
    };
    game.viewLoadouts = [capture, { ...capture, context: 'party' }];
    game.settings.guildTrialSim = true;
    game.currentWeek = '2026-08-03T00:00:00Z';
    game.members = [
        {
            characterID: '2',
            name: 'Ada',
            signupWeekStartAt: game.currentWeek,
            signedUpCombatTrialHrid: '/guild_combat/badger',
        },
    ];
    try {
        const bundle = await buildTrialExport({ guildName: 'Milky Way' });
        expect(bundle.simulationInputs.viewLoadouts).toEqual([capture]);
        expect(bundle.simulationInputs.ownerCharacterId).toBe(String(game.characterId));
        capture.loadout.equippedAbilities[0].level = 1;
        expect(bundle.simulationInputs.viewLoadouts[0].loadout.equippedAbilities[0].level).toBe(50);
    } finally {
        game.viewLoadouts = [];
        game.members = [];
        delete game.settings.guildTrialSim;
        game.currentWeek = null;
    }
});

test('the trial export carries no simulator inputs while the simulator is off', async () => {
    game.members = [{ characterID: '2', name: 'Ada' }];
    game.store.profile_list = [{ characterID: '2', timestamp: now, profile: { characterSkills: [] } }];
    try {
        const bundle = await buildTrialExport({ guildName: 'Milky Way' });
        expect(bundle).not.toHaveProperty('simulationInputs');
        expect(bundle.format).toBe('toolasha-guild-trial');
    } finally {
        game.members = [];
    }
});

test('the simulator inputs in a trial export cover this week’s signups, not the whole guild', async () => {
    game.settings.guildTrialSim = true;
    game.currentWeek = '2026-08-03T00:00:00Z';
    const signedUp = (id, name) => ({
        characterID: id,
        name,
        signupWeekStartAt: game.currentWeek,
        signedUpSkillingTrialHrid: '/guild_skilling/milking',
    });
    game.members = [
        signedUp('2', 'Ada'),
        // A member from last week's sheet and one who never signed up
        { ...signedUp('3', 'Bob'), signupWeekStartAt: '2026-07-27T00:00:00Z' },
        { characterID: '4', name: 'Cy' },
    ];
    game.store.profile_list = ['2', '3', '4'].map((id) => ({
        characterID: id,
        timestamp: now,
        profile: { characterSkills: [] },
    }));
    try {
        const bundle = await buildTrialExport({ guildName: 'Milky Way' });
        expect(bundle.simulationInputs.profiles.map((entry) => entry.characterID)).toEqual(['2']);
    } finally {
        game.members = [];
        delete game.settings.guildTrialSim;
        game.currentWeek = null;
    }
});
test('export rejects an unresolved guild adoption and an old completion cannot resume it', async () => {
    const first = guildTrialRecorder.beginGuildAdoption();
    const second = guildTrialRecorder.beginGuildAdoption();
    guildTrialRecorder.endGuildAdoption(first);
    await expect(buildTrialExport()).rejects.toThrow('Guild or character changed');
    guildTrialRecorder.endGuildAdoption(second);
    await expect(buildTrialExport()).resolves.toHaveProperty('format', 'toolasha-guild-trial');
});

test('export rejects a same-character guild switch during a delayed profile read', async () => {
    game.settings.guildTrialSim = true;
    game.currentWeek = '2026-08-03T00:00:00Z';
    game.members = [
        { characterID: '2', name: 'Ada', signupWeekStartAt: game.currentWeek, signedUpCombatTrialHrid: '/x' },
    ];
    guildTrialRecorder.setGuildName('Milky Way');
    let markStarted, finish;
    const started = new Promise((resolve) => {
        markStarted = resolve;
    });
    const pending = new Promise((resolve) => {
        finish = resolve;
    });
    game.profileRead = () => {
        markStarted();
        return pending;
    };
    try {
        const exporting = buildTrialExport({ guildName: 'Milky Way' });
        await started;
        guildTrialRecorder.setGuildName('Other guild');
        finish([]);
        await expect(exporting).rejects.toThrow('Guild or character changed');
    } finally {
        game.profileRead = null;
        game.members = [];
        delete game.settings.guildTrialSim;
        game.currentWeek = null;
    }
});

// As `guild_trial_stats_updated` is surfaced on the breakdown: per name
const reported = {
    tib: { damage: 350_000, healing: 0, taken: 150_000 },
    Moo: { damage: 180_000, healing: 60_000, taken: 5_000 },
    Ada: { damage: 20_000, healing: 0, taken: 1_000 },
};
const lastOf = (session) => session.snapshots[session.snapshots.length - 1];

/**
 * A breakdown as the damage module reports one.
 * @param {Object} overrides - Fields to override
 * @returns {Object} The breakdown
 */
function breakdown(overrides = {}) {
    return {
        measured: true,
        active: true,
        seconds: 60,
        fights: 1,
        totalDamage: 500_000,
        partyDps: 8333,
        reason: 'the monster says it is a trial',
        players: [
            { index: '0', name: 'Tib', damage: 300_000, deaths: 0 },
            { index: '1', name: 'Moo', damage: 200_000, deaths: 1 },
        ],
        support: {
            players: [
                { index: '0', name: 'Tib', healingDone: 0, damageTaken: 90_000 },
                {
                    index: '1',
                    name: 'Moo',
                    healingDone: 40_000,
                    damageTaken: 1_000,
                    manaSpent: 12_000,
                    manaRestored: 3_000,
                    manaOuts: 2,
                    emptyManaMs: 30_000,
                    outOfMana: true,
                    lowestHealthFraction: 0.4,
                    casts: 80,
                    healCasts: 50,
                    buffCasts: 5,
                    castsByAbility: { '/abilities/heal': 50 },
                },
            ],
            unattributedHealing: 500,
        },
        ...overrides,
    };
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    game.settings = { guildTrialAutoRecord: true, guildTrialLedger: true };
    game.store = {};
    game.breakdown = breakdown();
    game.traceId = null;
    game.abilitiesSnapshot = null;
    game.accrued = [];
    game.members = [];
    game.currentWeek = null;
    game.testServer = false;
    guildTrialRecorder.session = null;
    guildTrialRecorder.lastActivityAt = 0;
    guildTrialRecorder.phase = null;
    guildTrialRecorder.initialize(null);
});

afterEach(() => {
    guildTrialRecorder.cleanup();
    guildTrialRecorder.session = null;
    vi.useRealTimers();
});

describe('the passive profile capture for the Trial Simulator', () => {
    test('does not listen while the simulator is off', () => {
        expect(profileListeners()).toBe(0);
    });

    test('starts with the simulator, stops when it is turned off, and goes with cleanup', () => {
        changeSetting('guildTrialSim', true);
        expect(profileListeners()).toBe(1);

        changeSetting('guildTrialSim', false);
        expect(profileListeners()).toBe(0);

        changeSetting('guildTrialSim', true);
        guildTrialRecorder.cleanup();
        expect(profileListeners()).toBe(0);
        // The watch went with the cleanup, so a later toggle starts nothing
        changeSetting('guildTrialSim', true);
        expect(profileListeners()).toBe(0);
    });

    test('is listening from the start when the simulator is already on', () => {
        guildTrialRecorder.cleanup();
        game.settings.guildTrialSim = true;
        guildTrialRecorder.initialize(null);
        expect(profileListeners()).toBe(1);
    });
});

describe('thinBreakdown', () => {
    test('each snapshot says which tier and wave was being fought', () => {
        expect(thinBreakdown({ tier: 7, wave: 2, players: [] }, now)).toMatchObject({ tier: 7, wave: 2 });
        expect(thinBreakdown({ players: [] }, now)).toMatchObject({ tier: null, wave: null });
    });

    test('keeps what a series needs and drops what repeats', () => {
        const snapshot = thinBreakdown(breakdown(), now);

        expect(snapshot).toMatchObject({ t: now, seconds: 60, totalDamage: 500_000, partyDps: 8333 });
        expect(snapshot.players).toEqual([
            {
                index: '0',
                name: 'Tib',
                damage: 300_000,
                deaths: 0,
                healingDone: 0,
                damageTaken: 90_000,
                // A support row that never said anything about mana reads as
                // the zeros it is, not as absent fields
                manaSpent: 0,
                manaRestored: 0,
                manaOuts: 0,
                emptyManaMs: 0,
                outOfMana: false,
                lowManaOuts: 0,
                lowManaMs: 0,
                starvedOuts: 0,
                starvedMs: 0,
                lowestHealthFraction: null,
                casts: 0,
                healCasts: 0,
                buffCasts: 0,
            },
            {
                index: '1',
                name: 'Moo',
                damage: 200_000,
                deaths: 1,
                healingDone: 40_000,
                damageTaken: 1_000,
                manaSpent: 12_000,
                manaRestored: 3_000,
                manaOuts: 2,
                emptyManaMs: 30_000,
                outOfMana: true,
                lowManaOuts: 0,
                lowManaMs: 0,
                starvedOuts: 0,
                starvedMs: 0,
                lowestHealthFraction: 0.4,
                casts: 80,
                healCasts: 50,
                buffCasts: 5,
                // and deliberately no castsByAbility — a map per player per
                // fifteen seconds is what the thinning exists to avoid
            },
        ]);
    });

    test('a breakdown with nothing in it thins to nothing rather than throwing', () => {
        expect(thinBreakdown(null, now).players).toEqual([]);
    });
});

describe('starting by itself', () => {
    test('a trial fight starts a session', () => {
        expect(guildTrialRecorder.recording).toBe(false);

        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(true);
        expect(guildTrialRecorder.session.startedBy).toBe('trial-fight');
        expect(guildTrialRecorder.session.snapshots.length).toBeGreaterThan(0);
    });

    test('a reading off the tab starts one too', () => {
        game.breakdown = breakdown({ active: false });
        guildTrialRecorder.noteActivity('tab-reading');

        expect(guildTrialRecorder.recording).toBe(true);
        expect(guildTrialRecorder.session.startedBy).toBe('tab-reading');
    });

    test('switched off, it waits to be asked', () => {
        game.settings = { guildTrialAutoRecord: false };
        vi.advanceTimersByTime(SNAPSHOT_MS * 2);

        expect(guildTrialRecorder.recording).toBe(false);

        // The button still works
        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('starting twice is starting once', () => {
        guildTrialRecorder.start('button');
        const first = guildTrialRecorder.session;
        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.session).toBe(first);
    });
});

describe('not recording when nothing is running', () => {
    test('a phase that has never been read is not permission to record', () => {
        // Reported: "Stop recording" was active on a guild whose weekly trials
        // were not on. Unknown must not be treated as live.
        game.breakdown = breakdown({ active: false });
        guildTrialRecorder.noteLifecycle(null);
        vi.advanceTimersByTime(SNAPSHOT_MS * 2);

        expect(guildTrialRecorder.recording).toBe(false);
    });

    test('a scheduled cycle stops a session that armed itself', () => {
        guildTrialRecorder.noteActivity('tab-reading');
        expect(guildTrialRecorder.recording).toBe(true);

        guildTrialRecorder.noteLifecycle('scheduled');

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedBy).toBe('the trial is scheduled');
    });

    test('a session somebody pressed Record for is theirs to stop', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('completed');

        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('the watcher stops promptly rather than waiting out the idle timer', () => {
        guildTrialRecorder.noteActivity('trial-fight');
        expect(guildTrialRecorder.recording).toBe(true);

        // The fight ends and the panel says the cycle is over — well inside the
        // ten minutes the idle rule would have taken
        game.breakdown = breakdown({ active: false });
        guildTrialRecorder.phase = 'completed';
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedBy).toBe('the trial is completed');
    });

    test('a live phase keeps it running', () => {
        guildTrialRecorder.noteActivity('tab-reading');
        guildTrialRecorder.noteLifecycle('live');
        game.breakdown = breakdown({ active: false, totalDamage: 600_000 });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(true);
    });
});

describe('a session somebody pressed Record for', () => {
    // Reported live: a manual recording stopped by itself mid-trial. Readings
    // only arrive while the guild panel is open, so closing it to go and do
    // something else starved the recorder and the ten-minute silence rule
    // killed a session the user had started by hand.
    test('fifteen minutes of silence during a live trial does not stop it', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('live');

        game.breakdown = breakdown({ active: false });
        vi.setSystemTime(now + 15 * 60_000);
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('nor does a phase reading that is not live', () => {
        guildTrialRecorder.start('button');

        for (const phase of ['completed', 'scheduled', null]) {
            guildTrialRecorder.noteLifecycle(phase);
            vi.advanceTimersByTime(SNAPSHOT_MS);
            expect(guildTrialRecorder.recording).toBe(true);
        }
    });

    test('the silence is written down as a gap rather than acted on', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('live');
        // Nothing arriving: the panel is shut
        game.breakdown = breakdown({ active: false });

        vi.setSystemTime(now + 12 * 60_000);
        vi.advanceTimersByTime(SNAPSHOT_MS);

        const gaps = guildTrialRecorder.session.gaps || [];
        expect(gaps.length).toBeGreaterThan(0);
        expect(gaps[0].ms).toBeGreaterThan(GAP_AFTER_MS);
    });

    test('one silence is one gap, however many ticks it spans', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('live');
        // Nothing arriving: the panel is shut
        game.breakdown = breakdown({ active: false });

        for (let step = 1; step <= 4; step += 1) {
            vi.setSystemTime(now + 10 * 60_000 + step * SNAPSHOT_MS);
            vi.advanceTimersByTime(SNAPSHOT_MS);
        }

        expect(guildTrialRecorder.session.gaps).toHaveLength(1);
    });

    test('a session left open for six hours is still stopped', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('live');
        // Nothing arriving: the panel is shut
        game.breakdown = breakdown({ active: false });

        vi.setSystemTime(now + MANUAL_MAX_MS + 60_000);
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedBy).toContain('six hours');
    });
});

describe('the two hours of one cycle', () => {
    test('the combat hour arms itself after the skilling hour ends', () => {
        // Asked directly: does the user have to stop and start between the two?
        // No. The lull between them reads as completed, which closes the
        // skilling session, and the first sign of the combat hour opens a new one
        guildTrialRecorder.noteActivity('tab-reading');
        const skilling = guildTrialRecorder.session;
        expect(guildTrialRecorder.recording).toBe(true);

        guildTrialRecorder.noteLifecycle('completed');
        expect(guildTrialRecorder.recording).toBe(false);

        // The combat hour starts: a reading, or a fight
        vi.setSystemTime(now + 10 * 60_000);
        guildTrialRecorder.noteActivity('tab-reading', now + 10 * 60_000);

        expect(guildTrialRecorder.recording).toBe(true);
        expect(guildTrialRecorder.session).not.toBe(skilling);
    });

    test('a stale phase does not stop the new session on the very next tick', () => {
        // The ping-pong this guards against: start, then the watcher sees a
        // `completed` nobody has re-read and closes it again immediately
        guildTrialRecorder.noteLifecycle('completed');
        guildTrialRecorder.noteActivity('trial-fight');
        expect(guildTrialRecorder.recording).toBe(true);

        game.breakdown = breakdown({ active: false });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('a session started by hand spans both hours untouched', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.noteLifecycle('completed');
        guildTrialRecorder.noteLifecycle('scheduled');
        guildTrialRecorder.noteLifecycle('live');

        expect(guildTrialRecorder.recording).toBe(true);
        expect(guildTrialRecorder.session.startedBy).toBe('button');
    });
});

describe('stopping', () => {
    test('a trial that goes quiet ends the session it armed itself, and says why', () => {
        guildTrialRecorder.noteActivity('tab-reading');
        guildTrialRecorder.noteLifecycle('completed');
        guildTrialRecorder.noteActivity('tab-reading');
        guildTrialRecorder.phase = 'scheduled';

        game.breakdown = breakdown({ active: false });
        vi.setSystemTime(now + IDLE_STOP_MS + SNAPSHOT_MS);
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedAt).toBeGreaterThan(now);
    });

    test('an hour is as long as a trial runs, for a session that armed itself', () => {
        game.breakdown = breakdown({ active: false });
        guildTrialRecorder.noteActivity('tab-reading');

        // Still active, so it is not the idle rule that fires
        vi.setSystemTime(now + 61 * 60_000);
        guildTrialRecorder.lastActivityAt = now + 61 * 60_000;
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedBy).toMatch(/hour a trial runs/);
    });

    test('a session armed in the skilling hour is not cut in the middle of the combat fight', () => {
        // Armed half an hour into skilling; the fight is watched from the next hour on
        game.breakdown = breakdown({ active: false, players: [] });
        guildTrialRecorder.noteActivity('tab-reading');
        guildTrialRecorder.noteLifecycle('live');
        const session = guildTrialRecorder.session;

        for (let minute = 30; minute <= 70; minute += 10) {
            vi.setSystemTime(now + minute * 60_000);
            game.breakdown = breakdown({ encounter: 'badger', totalDamage: minute, seconds: (minute - 30) * 60 });
            vi.advanceTimersByTime(SNAPSHOT_MS);
        }
        expect(guildTrialRecorder.session).toBe(session);
        expect(guildTrialRecorder.recording).toBe(true);
        expect(session.snapshots.map((row) => row.totalDamage)).toEqual([30, 40, 50, 60, 70]);

        // The fight's own end closes it, with every reading still there
        game.breakdown = breakdown({ encounter: 'badger', totalDamage: 80, endedAt: Date.now(), active: false });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(guildTrialRecorder.recording).toBe(false);
        expect(session.snapshots).toHaveLength(6);
        expect(game.accrued).toHaveLength(1);
    });

    test('a closed session is folded into the attendance ledger, once', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        guildTrialRecorder.stop('button again');

        expect(game.accrued).toHaveLength(1);
        expect(game.accrued[0].session).toBe(guildTrialRecorder.session);
        expect(game.accrued[0].characterId).toBe(game.characterId);
        expect(game.accrued[0].encounter).toBe(game.breakdown.encounter ?? null);
        // The roster arrives as names, not as the `{name, characterId}` entries
        // the damage module keys by unit index
        expect(game.accrued[0].roster.every((name) => typeof name === 'string')).toBe(true);
    });

    test('the ledger is not written when the ledger setting is off', () => {
        // The setting is the record, not merely the panel that reads it: half a
        // year of per-member rows for somebody who asked for none is exactly
        // what switching it off is for
        game.settings = { guildTrialAutoRecord: true, guildTrialLedger: false };

        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        expect(game.accrued).toHaveLength(0);
    });

    test('a ledger that throws is not allowed to lose the recording', () => {
        game.accrued = {
            push() {
                throw new Error('the ledger is having a day');
            },
        };

        guildTrialRecorder.start('button');
        expect(() => guildTrialRecorder.stop('button')).not.toThrow();
        expect(guildTrialRecorder.session.endedBy).toBe('button');
    });

    test('stopping by hand is recorded as by hand', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        expect(guildTrialRecorder.session.endedBy).toBe('button');
        // And written down, so a reload still has it
        expect(game.store[trialSessionStorageKey(null, game.characterId)]).toBeTruthy();
    });

    test('stopping what was never started is not an error', () => {
        expect(guildTrialRecorder.stop('button')).toBeNull();
    });
});

describe('the participation the ledger is handed', () => {
    /** A guild member meta with this week's combat sign-up on it */
    const signup = (name) => ({
        name,
        signedUpCombatTrialHrid: '/guild_combat/badger',
        signupWeekStartAt: 'this-week',
    });

    test('the server roster joins the sign-up sheet instead of replacing it', () => {
        game.currentWeek = 'this-week';
        game.members = [signup('Tank'), signup('Ghost')];
        // The server credited Tank and a member whose id the sheet no longer
        // carries (renamed, or gone from the guild by the time the stats
        // landed) — and never mentioned Ghost, whose id nothing could name
        game.breakdown = breakdown({
            storedStats: {
                badger: {
                    reported: {
                        Tank: { damage: 1, healing: 0, taken: 0 },
                        Renamed: { damage: 2, healing: 0, taken: 0 },
                    },
                    measured: null,
                    at: now,
                },
            },
        });

        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        const roster = game.accrued[0].participation.badger;
        expect(roster.source).toBe('stats');
        // The credited names, and the signed-up member the stats could not
        // name — a signed-up member took part either way, and dropping them
        // would settle a credited member as absent
        expect(roster.names.sort()).toEqual(['Ghost', 'Renamed', 'Tank']);
    });

    test('a stale week’s stored roster does not become this cycle’s participation', () => {
        // `storedStats` outlives the weekly reset in memory on purpose — the
        // cycle archive is its last reader — but a page left open across the
        // rollover must not file last week's fight as this cycle's evidence
        game.breakdown = breakdown({
            storedStats: {
                badger: {
                    reported: { Tank: { damage: 1, healing: 0, taken: 0 } },
                    measured: null,
                    at: now - 14 * 86_400_000,
                },
            },
        });

        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        expect(game.accrued[0].participation).toBe(null);
    });
});

describe('a trial that has already ended', () => {
    test('a tick trailing in after the end cannot re-open a session, however often the panel closes it', () => {
        // B1: a tick after end_guild_battle leaves the breakdown reading
        // active with endedAt set. Each panel render closed the session and the
        // next signal re-opened it, and every close folded the whole trial again
        game.breakdown = breakdown({ encounter: 'badger' });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(guildTrialRecorder.recording).toBe(true);

        game.breakdown = breakdown({ encounter: 'badger', endedAt: Date.now(), active: true });
        for (let pass = 0; pass < 8; pass += 1) {
            guildTrialRecorder.noteLifecycle('completed');
            guildTrialRecorder.noteActivity('tab-reading');
            guildTrialRecorder.noteActivity('guild-updated');
            vi.advanceTimersByTime(SNAPSHOT_MS);
        }

        expect(guildTrialRecorder.recording).toBe(false);
        expect(game.accrued).toHaveLength(1);
    });

    test('with the panel shut, the hour stop is not followed by a fresh session over the same trial', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: Date.now(), active: true });

        vi.setSystemTime(now + 61 * 60_000);
        vi.advanceTimersByTime(SNAPSHOT_MS * 4);

        expect(guildTrialRecorder.recording).toBe(false);
        expect(guildTrialRecorder.session.endedBy).toMatch(/hour a trial runs/);
        expect(game.accrued).toHaveLength(1);
    });

    test('the game’s own end flag refuses it too, and the button still records', () => {
        game.breakdown = breakdown({ endedByGame: true });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(guildTrialRecorder.recording).toBe(false);

        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('an end left in memory from last week does not refuse this week’s trial', () => {
        game.breakdown = breakdown({ active: false, endedAt: now - 7 * 86_400_000 });
        guildTrialRecorder.noteActivity('tab-reading');
        expect(guildTrialRecorder.recording).toBe(true);
    });

    test('a breakdown from an earlier week lends a session no trial identity, roster or participant count', () => {
        // B: roster and participants used to be read off the breakdown
        // unconditionally, so a skilling hour that opened right after last
        // week's combat trial ended folded that trial's whole roster in
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            spectator: { lastAt: now - 7 * 86_400_000 },
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0].encounter).toBeNull();
        expect(game.accrued[0].roster).toEqual([]);
        expect(game.accrued[0].participants).toBeNull();
    });

    test('last week’s fight left in memory is not folded into this week’s skilling hour', () => {
        const lastWeek = now - 7 * 86_400_000;
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            endedAt: lastWeek,
            endedByGame: true,
            spectator: { lastAt: lastWeek },
            reported,
        });
        guildTrialRecorder.noteActivity('tab-reading');
        vi.advanceTimersByTime(SNAPSHOT_MS);
        guildTrialRecorder.noteLifecycle('completed');
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(1);
        expect(game.accrued[0].encounter).toBeNull();
        // Nothing of last week's: neither its players nor the game's totals for it
        expect(game.accrued[0].session.snapshots).toEqual([]);
        expect(sessionContribution(game.accrued[0].session, game.accrued[0])).toBeNull();
    });

    test('on the test server, yesterday’s fight left in memory is not folded into today’s skilling hour', () => {
        // E61: the test server runs a cycle a day, so yesterday's fight is from this same trial week
        game.testServer = true;
        const yesterday = now - 22 * 3_600_000;
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            endedAt: yesterday,
            spectator: { lastAt: yesterday },
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
            fightSeenAt: yesterday - 3_600_000,
            reported,
        });
        guildTrialRecorder.start('button');
        vi.advanceTimersByTime(SNAPSHOT_MS);
        guildTrialRecorder.stop('button');

        expect(game.accrued).toHaveLength(1);
        expect(game.accrued[0]).toMatchObject({ encounter: null, roster: [], participants: null, cycleAt: null });
        expect(game.accrued[0].session.snapshots).toEqual([]);
        expect(sessionContribution(game.accrued[0].session, game.accrued[0])).toBeNull();
    });

    test('on the test server, today’s fight is folded by the game’s start time when Record opens 2 h after it', () => {
        game.testServer = true;
        // Combat hour 22:00 UTC; the fight ended 23:00 and the session opens at 01:30, after a reload with no cycleAt
        const fightStart = Date.UTC(2026, 11, 8, 22, 0, 17);
        const ended = fightStart + 3_600_000;
        vi.setSystemTime(ended + 2.5 * 3_600_000);
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            endedAt: ended,
            spectator: { lastAt: ended },
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
            fightStartMs: fightStart,
            fightSeenAt: fightStart,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0]).toMatchObject({ encounter: 'badger', roster: ['Tib', 'Moo'], participants: 2 });
    });

    test('on the test server, yesterday’s fight by the game’s start time is still refused', () => {
        game.testServer = true;
        const fightStart = Date.UTC(2026, 11, 7, 22, 0, 17);
        const ended = fightStart + 3_600_000;
        vi.setSystemTime(Date.UTC(2026, 11, 8, 21, 30));
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            endedAt: ended,
            spectator: { lastAt: ended },
            roster: { 0: 'Tib' },
            participants: 1,
            fightStartMs: fightStart,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0]).toMatchObject({ encounter: null, roster: [], participants: null });
    });

    test('on the test server, a fight that ended just before Record was pressed is still the session’s own', () => {
        game.testServer = true;
        const justNow = now - 20 * 60_000;
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            endedAt: justNow,
            spectator: { lastAt: justNow },
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0]).toMatchObject({ encounter: 'badger', roster: ['Tib', 'Moo'], participants: 2 });
        expect(game.accrued[0].session.snapshots.length).toBeGreaterThan(0);
    });

    test('on live, a fight from earlier in the same trial week still folds as before', () => {
        const yesterday = now - 22 * 3_600_000;
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            spectator: { lastAt: yesterday },
            roster: { 0: 'Tib' },
            participants: 1,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0]).toMatchObject({ encounter: 'badger', roster: ['Tib'], participants: 1 });
    });

    test('a fight still running past the weekly rollover keeps being recorded', () => {
        const rollover = trialWeekStart(now) + 7 * 86_400_000;
        vi.setSystemTime(rollover - 10 * 60_000);
        game.breakdown = breakdown({ active: false, players: [] });
        guildTrialRecorder.start('button');

        vi.setSystemTime(rollover + 5 * 60_000);
        game.breakdown = breakdown({ encounter: 'badger', spectator: { lastAt: Date.now() } });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        game.breakdown = breakdown({
            encounter: 'badger',
            active: false,
            endedAt: Date.now(),
            spectator: { lastAt: Date.now() },
            reported,
        });
        guildTrialRecorder.stop('button');

        expect(guildTrialRecorder.session.snapshots).toHaveLength(1);
        // The fight is filed under the new week, from the fold's own copy of the session, which the totals restate
        expect(lastOf(game.accrued.at(-1).session).basis).toBe('game');
    });

    test('a breakdown from this week hands the session its roster and participant count', () => {
        game.breakdown = breakdown({
            active: false,
            encounter: 'badger',
            spectator: { lastAt: now },
            roster: { 0: 'Tib', 1: { name: 'Moo' } },
            participants: 2,
        });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued[0].encounter).toBe('badger');
        expect(game.accrued[0].roster).toEqual(['Tib', 'Moo']);
        expect(game.accrued[0].participants).toBe(2);
    });
});

describe('the game’s own totals', () => {
    test('restate damage, healing and taken by name, and keep what only the stream knows', () => {
        const base = thinBreakdown(breakdown(), now);
        const snapshot = {
            ...base,
            players: [
                ...base.players,
                { index: '2', name: 'Zed', damage: 11 },
                { index: '3', name: 'Player 4', damage: 7 },
                {
                    index: 'Unnamed — before names were known',
                    name: 'Unnamed — before names were known (45 players)',
                    damage: 300,
                },
            ],
        };
        const patched = reconcileSnapshot(snapshot, reported, now + 1);

        expect(patched.basis).toBe('game');
        expect(patched.players.find((row) => row.name === 'Tib')).toMatchObject({
            damage: 350_000,
            healingDone: 0,
            damageTaken: 150_000,
            deaths: 0,
        });
        expect(patched.players.find((row) => row.name === 'Moo')).toMatchObject({
            damage: 180_000,
            healingDone: 60_000,
            damageTaken: 5_000,
            deaths: 1,
            manaSpent: 12_000,
            manaOuts: 2,
        });
        // Credited by the server, never split out by the stream
        expect(patched.players.find((row) => row.name === 'Ada')).toMatchObject({ index: null, damage: 20_000 });
        // A named member the server's list could not name is not absence
        expect(patched.players.find((row) => row.name === 'Zed').damage).toBe(11);
        // …but slots nobody could name are members the server has already
        // credited by name: set apart, never a player beside those totals
        expect(patched.players.some((row) => row.name === 'Player 4')).toBe(false);
        expect(patched.players.some((row) => row.name.startsWith('Unnamed'))).toBe(false);
        expect(patched.unnamedStreamDamage).toBe(307);
        expect(patched.totalDamage).toBe(550_011);
        expect(patched.streamTotalDamage).toBe(500_000);
        expect(snapshot.basis).toBeUndefined();
        expect(reconcileSnapshot(snapshot, null)).toBe(snapshot);
    });

    test('totals landing after the session closed correct its fold, once', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');

        // end_guild_battle: the panel closes the session on the stream's figures
        vi.setSystemTime(now + 1000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false });
        guildTrialRecorder.noteLifecycle('completed', now + 1000);
        expect(game.accrued).toHaveLength(1);
        expect(lastOf(game.accrued[0].session).basis).toBeUndefined();

        // The stats land 28 s after the end, as in a recorded trial
        vi.setSystemTime(now + 29_000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(2);
        expect(game.accrued[1].session).toBe(game.accrued[0].session);
        expect(game.accrued[1].encounter).toBe('badger');
        const final = lastOf(guildTrialRecorder.session);
        expect(final.basis).toBe('game');
        expect(final.players.find((row) => row.name === 'Tib').damage).toBe(350_000);
        expect(lastOf(game.store[trialSessionStorageKey(null, game.characterId)].session).basis).toBe('game');

        // The game re-sends the message whenever its Stats panel is opened
        vi.advanceTimersByTime(SNAPSHOT_MS * 4);
        expect(game.accrued).toHaveLength(2);
    });

    test('totals already in hand when the session closes go into its only fold', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now, active: false, reported });

        guildTrialRecorder.stop('the trial is completed');
        vi.advanceTimersByTime(SNAPSHOT_MS * 2);

        expect(game.accrued).toHaveLength(1);
        expect(lastOf(game.accrued[0].session).basis).toBe('game');
    });

    test('another trial’s totals are not applied to this one', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        game.breakdown = breakdown({ encounter: 'swarm', active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(1);
        expect(lastOf(guildTrialRecorder.session).basis).toBeUndefined();
    });

    test('totals arriving after the wait leave the stream’s figures standing', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        vi.setSystemTime(now + RECONCILE_WAIT_MS + 30_000);
        game.breakdown = breakdown({ encounter: 'badger', active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(1);
        expect(lastOf(guildTrialRecorder.session).basis).toBeUndefined();
    });

    /** Close a watched Badger session on the game's own end, at `now + 1000` */
    const closeOnGameEnd = () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        vi.setSystemTime(now + 1000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, endedByGame: true, active: false });
        guildTrialRecorder.noteLifecycle('completed', now + 1000);
        expect(game.accrued).toHaveLength(1);
        return guildTrialRecorder.session;
    };

    test('totals fetched minutes after a trial the game ended still correct its fold, once', () => {
        const closed = closeOnGameEnd();

        // Nobody opens the game's Stats panel for a while: the short wait passes
        vi.setSystemTime(now + 1000 + RECONCILE_WAIT_MS + 5 * 60_000);
        vi.advanceTimersByTime(SNAPSHOT_MS * 2);
        expect(game.accrued).toHaveLength(1);
        expect(guildTrialRecorder.pendingReconcile).not.toBeNull();

        game.breakdown = breakdown({
            encounter: 'badger',
            endedAt: now + 1000,
            endedByGame: true,
            active: false,
            reported,
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(2);
        expect(game.accrued[1].session).toBe(closed);
        expect(lastOf(closed).basis).toBe('game');

        // Opened again: still folded once
        vi.advanceTimersByTime(SNAPSHOT_MS * 4);
        expect(game.accrued).toHaveLength(2);
    });

    test('the long wait ends once the breakdown holds another fight, or the week has rolled', () => {
        const closed = closeOnGameEnd();
        vi.setSystemTime(now + 1000 + RECONCILE_WAIT_MS + 60_000);
        // The next fight running, with a stats copy the damage module paired to it
        game.breakdown = breakdown({ encounter: 'badger', active: true, endedAt: null, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(game.accrued.filter((fold) => fold.session === closed)).toHaveLength(1);
        expect(lastOf(closed).basis).toBeUndefined();
    });

    test('a trial ended by the game stops waiting when its week is over', () => {
        const closed = closeOnGameEnd();
        vi.setSystemTime(now + 8 * 24 * 60 * 60_000);
        game.breakdown = breakdown({
            encounter: 'badger',
            endedAt: now + 1000,
            endedByGame: true,
            active: false,
            reported,
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(game.accrued).toHaveLength(1);
        expect(lastOf(closed).basis).toBeUndefined();
        expect(guildTrialRecorder.pendingReconcile).toBeNull();
    });

    test('a character switch drops the wait: later totals are the next character’s', () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        const recorded = guildTrialRecorder.session;
        guildTrialRecorder.forget();

        game.breakdown = breakdown({ encounter: 'badger', active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(1);
        expect(lastOf(recorded).basis).toBeUndefined();
    });
});

describe('a reload while the game’s totals are still in flight', () => {
    // A: pendingReconcile used to live only in memory. A refresh between the
    // trial ending and the stats landing (28s later in a recorded trial) lost
    // it outright, and the ledger kept the stream estimate forever.
    const reload = async () => {
        guildTrialRecorder.session = null;
        guildTrialRecorder.pendingReconcile = null;
        guildTrialRecorder._priorSession = null;
        await guildTrialRecorder._restoreFromStorage();
    };

    test('the stats arriving after a reload still patch the snapshot and the ledger fold, once', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');

        vi.setSystemTime(now + 1000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false });
        guildTrialRecorder.noteLifecycle('completed', now + 1000);
        expect(game.accrued).toHaveLength(1);
        expect(lastOf(game.accrued[0].session).basis).toBeUndefined();

        await reload();
        expect(guildTrialRecorder.session).not.toBeNull();
        expect(guildTrialRecorder.pendingReconcile).not.toBeNull();
        // Not recording: the restored session is the ended one, and `stop()`
        // must never be able to reopen it
        expect(guildTrialRecorder.recording).toBe(false);

        // The stats land 28s after the end, as in a recorded trial
        vi.setSystemTime(now + 29_000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(2);
        expect(game.accrued[1].encounter).toBe('badger');
        const final = lastOf(guildTrialRecorder.session);
        expect(final.basis).toBe('game');
        expect(final.players.find((row) => row.name === 'Tib').damage).toBe(350_000);
        expect(lastOf(game.store[trialSessionStorageKey(null, game.characterId)].session).basis).toBe('game');

        // Re-sent whenever the native Stats panel is opened: still folded once
        vi.advanceTimersByTime(SNAPSHOT_MS * 4);
        expect(game.accrued).toHaveLength(2);
    });

    test('a reload minutes after a trial the game ended keeps waiting for its totals', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        vi.setSystemTime(now + 1000);
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, endedByGame: true, active: false });
        guildTrialRecorder.noteLifecycle('completed', now + 1000);

        vi.setSystemTime(now + 1000 + RECONCILE_WAIT_MS + 5 * 60_000);
        await reload();
        expect(guildTrialRecorder.pendingReconcile).not.toBeNull();

        game.breakdown = breakdown({
            encounter: 'badger',
            endedAt: now + 1000,
            endedByGame: true,
            active: false,
            reported,
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(game.accrued).toHaveLength(2);
        expect(lastOf(guildTrialRecorder.session).basis).toBe('game');
    });

    test('a wait already expired by the time of the reload is not resumed', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');
        vi.setSystemTime(now + 1000);
        guildTrialRecorder.stop('button', now + 1000);

        vi.setSystemTime(now + 1000 + RECONCILE_WAIT_MS + 30_000);
        await reload();

        // Nothing left worth resuming: the session is not reattached either,
        // exactly as when nothing was ever pending for it
        expect(guildTrialRecorder.pendingReconcile).toBeNull();
        expect(guildTrialRecorder.session).toBeNull();
    });

    test('totals already in hand at the close leave nothing pending to resume', async () => {
        // stop() applies `reported` into the fold immediately when it is
        // already in hand, and clears `pendingReconcile` right there
        game.breakdown = breakdown({ encounter: 'badger', reported });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued).toHaveLength(1);
        expect(guildTrialRecorder.pendingReconcile).toBeNull();

        await reload();

        expect(guildTrialRecorder.pendingReconcile).toBeNull();
    });

    test('a session already recording when the read lands is left alone', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        const key = trialSessionStorageKey(null, game.characterId);
        const stored = game.store[key];

        guildTrialRecorder.session = null;
        guildTrialRecorder.pendingReconcile = null;
        guildTrialRecorder.start('a fresh trial started before the read landed');
        const started = guildTrialRecorder.session;

        game.store[key] = stored; // the read in flight still answers with the old value
        await guildTrialRecorder._restoreFromStorage();

        expect(guildTrialRecorder.session).toBe(started);
    });

    test('a legacy value from before this change carries nothing to resume', async () => {
        // Pre-A storage shape: the key held the session object directly, with
        // no pending reconcile ever written down alongside it
        game.store[trialSessionStorageKey(null, game.characterId)] = {
            startedAt: now,
            endedAt: now + 1000,
            weekStart: 0,
            snapshots: [],
        };

        await reload();

        // Nothing to resume — this is exactly the pre-A loss the decision
        // accepts for an install caught mid-upgrade: the session is still
        // readable by `loadSession()`, just not resumed as `this.session`
        expect(guildTrialRecorder.session).toBeNull();
        expect(guildTrialRecorder.pendingReconcile).toBeNull();
        await expect(guildTrialRecorder.loadSession()).resolves.toMatchObject({ startedAt: now });
    });
});

describe('a trial cut short by a reload keeps its history', () => {
    // C: the recorder's own `snapshots` used to start over at `[]` whenever a
    // fresh session was made, even though `guild-trial-damage.js` keeps its
    // cumulative tally across a refresh. The graph reading `session.snapshots`
    // restarted at zero for a trial that never actually restarted.
    const reload = async () => {
        guildTrialRecorder.session = null;
        guildTrialRecorder.pendingReconcile = null;
        guildTrialRecorder._priorSession = null;
        await guildTrialRecorder._restoreFromStorage();
    };

    test('the same trial resumes with its snapshots carried forward', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        game.breakdown = breakdown({ encounter: 'badger', totalDamage: 600_000 });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        const before = guildTrialRecorder.session.snapshots;
        expect(before.length).toBeGreaterThan(1);

        // Never stopped — a reload, not a proper end
        await reload();
        expect(guildTrialRecorder._priorSession).not.toBeNull();

        game.breakdown = breakdown({ encounter: 'badger', totalDamage: 700_000 });
        guildTrialRecorder.noteActivity('trial-fight');

        expect(guildTrialRecorder.session).not.toBeNull();
        expect(guildTrialRecorder.session.snapshots.length).toBeGreaterThanOrEqual(before.length);
        expect(guildTrialRecorder.session.snapshots[0]).toEqual(before[0]);
        // Consumed once: a second trial this same page load gets nothing
        expect(guildTrialRecorder._priorSession).toBeNull();
    });

    test('a different encounter the same week does not inherit the history', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        vi.advanceTimersByTime(SNAPSHOT_MS);

        await reload();
        game.breakdown = breakdown({ encounter: 'swarm' });
        guildTrialRecorder.noteActivity('trial-fight');

        expect(guildTrialRecorder.session.snapshots).toHaveLength(1);
    });

    describe('a test-server week runs an encounter more than once', () => {
        const HOUR = 3_600_000;
        /**
         * Watch one fight of Trial Badger, then reload before it is stopped.
         * @param {number} seenAt - When the fight was first seen
         */
        const watchThenReload = async (seenAt) => {
            game.breakdown = breakdown({ encounter: 'badger', fightSeenAt: seenAt });
            guildTrialRecorder.noteActivity('trial-fight');
            game.breakdown = breakdown({ encounter: 'badger', fightSeenAt: seenAt, totalDamage: 600_000 });
            vi.advanceTimersByTime(SNAPSHOT_MS);
            expect(guildTrialRecorder.session.cycleAt).toBe(seenAt);
            await reload();
        };

        test('on the test server, a later cycle of the encounter does not inherit the history', async () => {
            game.testServer = true;
            await watchThenReload(now);

            const later = now + 3 * HOUR;
            vi.setSystemTime(later);
            game.breakdown = breakdown({ encounter: 'badger', fightSeenAt: later });
            guildTrialRecorder.noteActivity('trial-fight', later);
            expect(guildTrialRecorder.session.snapshots).toHaveLength(1);
            expect(guildTrialRecorder.session.cycleAt).toBe(later);
        });

        test('on the test server, the same cycle reloaded keeps its history', async () => {
            game.testServer = true;
            await watchThenReload(now);

            // The damage module has not restored its fight yet: the start itself is the anchor
            game.breakdown = breakdown({ encounter: 'badger', totalDamage: 700_000 });
            guildTrialRecorder.noteActivity('trial-fight', now + 20 * 60_000);
            expect(guildTrialRecorder.session.snapshots.length).toBeGreaterThan(1);
            expect(guildTrialRecorder.session.cycleAt).toBe(now);
        });

        test('on the test server, a session seeded across a late reload keeps the fight of its own cycle', async () => {
            game.testServer = true;
            await watchThenReload(now);

            // The page comes back 80 minutes on, the damage module restores the same fight, last seen back then
            const late = now + 80 * 60_000;
            vi.setSystemTime(late);
            game.breakdown = breakdown({
                encounter: 'badger',
                fightSeenAt: now,
                spectator: { lastAt: now },
                active: false,
                endedAt: now,
                roster: { 0: 'Tib', 1: 'Moo' },
                participants: 2,
            });
            guildTrialRecorder.start('button', late);
            guildTrialRecorder.stop('button', late);
            expect(game.accrued.at(-1)).toMatchObject({
                encounter: 'badger',
                roster: ['Tib', 'Moo'],
                participants: 2,
                cycleAt: now,
            });
        });

        test('on live, the encounter and week alone still decide it', async () => {
            await watchThenReload(now);

            const later = now + 3 * HOUR;
            vi.setSystemTime(later);
            game.breakdown = breakdown({ encounter: 'badger', fightSeenAt: later, totalDamage: 700_000 });
            guildTrialRecorder.noteActivity('trial-fight', later);
            expect(guildTrialRecorder.session.snapshots.length).toBeGreaterThan(1);
        });

        test('the ledger fold carries the cycle', () => {
            game.breakdown = breakdown({ encounter: 'badger', fightStartMs: now - 60_000, fightSeenAt: now });
            guildTrialRecorder.noteActivity('trial-fight');
            guildTrialRecorder.stop('test');
            expect(game.accrued.at(-1)).toMatchObject({ encounter: 'badger', cycleAt: now - 60_000 });
        });
    });

    test('a different trial week does not inherit the history', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        vi.advanceTimersByTime(SNAPSHOT_MS);

        await reload();
        vi.setSystemTime(now + 7 * 86_400_000);
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight', now + 7 * 86_400_000);

        expect(guildTrialRecorder.session.snapshots).toHaveLength(1);
    });

    test('an already-ended prior session is not treated as cut short', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');

        await reload();
        expect(guildTrialRecorder._priorSession).toBeNull();

        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.start('button');

        expect(guildTrialRecorder.session.snapshots).toHaveLength(1);
    });
});

describe('a page load, where the feature starts the recorder before it knows the guild', () => {
    /** The page went away and came back: started nameless, then named in the same breath, as guild-trials.js does */
    const pageLoad = async (guildName = 'Milky Way') => {
        guildTrialRecorder.cleanup();
        guildTrialRecorder.session = null;
        guildTrialRecorder.pendingReconcile = null;
        guildTrialRecorder._priorSession = null;
        guildTrialRecorder.initialize(null);
        guildTrialRecorder.setGuildName(guildName);
        await vi.advanceTimersByTimeAsync(0);
    };
    const key = trialSessionStorageKey('Milky Way', game.characterId);

    beforeEach(() => guildTrialRecorder.setGuildName('Milky Way'));
    afterEach(() => guildTrialRecorder.setGuildName(null));

    test('a trial cut off by the reload keeps its history', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        game.breakdown = breakdown({ encounter: 'badger', totalDamage: 600_000 });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(game.store[key].session.snapshots).toHaveLength(2);

        await pageLoad();
        game.breakdown = breakdown({ encounter: 'badger', totalDamage: 700_000 });
        guildTrialRecorder.noteActivity('trial-fight');

        expect(guildTrialRecorder.session.snapshots.map((row) => row.totalDamage)).toEqual([500_000, 600_000, 700_000]);
    });

    test('the game’s totals arriving after the reload still reach the ledger', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false });
        guildTrialRecorder.noteLifecycle('completed', now + 1000);
        expect(game.accrued).toHaveLength(1);

        await pageLoad();
        game.breakdown = breakdown({ encounter: 'badger', endedAt: now + 1000, active: false, reported });
        vi.advanceTimersByTime(SNAPSHOT_MS);

        expect(game.accrued).toHaveLength(2);
        expect(game.accrued[1].guildName).toBe('Milky Way');
        expect(lastOf(game.accrued[1].session).basis).toBe('game');
    });

    test('an alt in the same guild does not take over the other character’s session', async () => {
        guildTrialRecorder.noteActivity('trial-fight');
        vi.advanceTimersByTime(SNAPSHOT_MS);
        game.store[key].session.characterId = 'someone-else';

        await pageLoad();

        expect(guildTrialRecorder._priorSession).toBeNull();
        expect(guildTrialRecorder.session).toBeNull();
    });

    test('a resumed session folds under the trial it knew, when the breakdown names none yet', async () => {
        game.breakdown = breakdown({ encounter: 'badger' });
        guildTrialRecorder.noteActivity('trial-fight');
        vi.advanceTimersByTime(SNAPSHOT_MS);

        await pageLoad();
        game.breakdown = { active: false, players: [] };
        guildTrialRecorder.noteActivity('guild-updated');
        guildTrialRecorder.stop('nothing seen');

        expect(game.accrued).toHaveLength(1);
        expect(game.accrued[0].encounter).toBe('badger');
    });
});

describe('restarting', () => {
    test('ends the old session and opens a new one in a single gesture', () => {
        guildTrialRecorder.start('button');
        const first = guildTrialRecorder.session;

        vi.setSystemTime(now + 30_000);
        const second = guildTrialRecorder.restart();

        expect(first.endedBy).toBe('restarted');
        expect(second).not.toBe(first);
        expect(second.startedAt).toBe(now + 30_000);
        expect(guildTrialRecorder.recording).toBe(true);
    });
});

describe('snapshots', () => {
    test('a series is built while the trial runs', () => {
        guildTrialRecorder.start('button');

        for (let step = 1; step <= 3; step += 1) {
            game.breakdown = breakdown({ totalDamage: 500_000 + step * 100_000, seconds: 60 + step * 15 });
            vi.setSystemTime(now + step * SNAPSHOT_MS);
            vi.advanceTimersByTime(SNAPSHOT_MS);
        }

        const damages = guildTrialRecorder.session.snapshots.map((snapshot) => snapshot.totalDamage);
        expect(damages).toEqual([500_000, 600_000, 700_000, 800_000]);
    });

    test('a trial nobody is fighting does not fill the series with the same reading', () => {
        guildTrialRecorder.start('button');
        const before = guildTrialRecorder.session.snapshots.length;

        vi.advanceTimersByTime(SNAPSHOT_MS * 3);

        expect(guildTrialRecorder.session.snapshots).toHaveLength(before);
    });
});

describe('a character switch', () => {
    test('two characters do not share the fallback key', () => {
        // The reported leak, at its root: both wrote to `guildTrialSession_default`
        expect(trialSessionStorageKey(null, 30404)).not.toBe(trialSessionStorageKey(null, 99));
        // A guild's key is per character too: two alts in one guild used to replace each other's capture
        expect(trialSessionStorageKey('Milky Way', 30404)).not.toBe(trialSessionStorageKey('Milky Way', 99));
        expect(trialSessionStorageKey('Milky Way', 30404)).not.toBe(legacyTrialSessionStorageKey('Milky Way', 30404));
    });

    test('an older build keeps the shared guild key, which is the one the legacy helper names', () => {
        expect(legacyTrialSessionStorageKey('Milky Way', 30404)).toBe('guildTrialSession_Milky Way');
        expect(trialSessionStorageKey('Milky Way')).toBe('guildTrialSession_Milky Way');
        // No guild, or no character: the key is already the character's own, so there is nothing older to read
        expect(legacyTrialSessionStorageKey(null, 30404)).toBeNull();
        expect(legacyTrialSessionStorageKey('Milky Way', null)).toBeNull();
    });

    test('the session is forgotten with the character that recorded it', () => {
        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.recording).toBe(true);

        guildTrialRecorder.forget();

        expect(guildTrialRecorder.session).toBeNull();
        expect(guildTrialRecorder.recording).toBe(false);
    });

    test('a session still recording when the character switches is closed out, not just dropped', () => {
        guildTrialRecorder.start('button');
        const session = guildTrialRecorder.session;

        guildTrialRecorder.forget();

        // Stopped and folded into the ledger before it was thrown away — a
        // session left with `endedAt: null` reads as still running forever,
        // and skipping `_accrue()` is a trial that silently never counts
        expect(session.endedAt).not.toBeNull();
        expect(session.endedBy).toBe('character switched');
        expect(game.accrued).toHaveLength(1);
        expect(game.accrued[0].session).toBe(session);
    });

    test('a session already ended is not folded into the ledger a second time', () => {
        guildTrialRecorder.start('button');
        guildTrialRecorder.stop('button');
        expect(game.accrued).toHaveLength(1);

        guildTrialRecorder.forget();

        expect(game.accrued).toHaveLength(1);
    });
});

describe('sessions kept per guild and character', () => {
    const shared = () => legacyTrialSessionStorageKey('Milky Way', game.characterId);
    const own = () => trialSessionStorageKey('Milky Way', game.characterId);
    const sessionOf = (characterId, startedAt) => ({
        session: { startedAt, endedAt: null, weekStart: 0, snapshots: [], characterId },
        pendingReconcile: null,
    });
    const reload = async () => {
        guildTrialRecorder.session = null;
        guildTrialRecorder.pendingReconcile = null;
        guildTrialRecorder._priorSession = null;
        await guildTrialRecorder._restoreFromStorage();
    };

    beforeEach(() => guildTrialRecorder.setGuildName('Milky Way'));
    afterEach(() => guildTrialRecorder.setGuildName(null));

    test('two alts in one guild write to their own keys', async () => {
        guildTrialRecorder.noteActivity('trial-fight');
        await vi.advanceTimersByTimeAsync(SNAPSHOT_MS);
        const firstKey = own();
        expect(game.store[firstKey]).toBeTruthy();

        game.characterId = 777;
        guildTrialRecorder.setGuildName('Milky Way');
        guildTrialRecorder.noteActivity('trial-fight');
        await vi.advanceTimersByTimeAsync(SNAPSHOT_MS);
        const secondKey = own();

        expect(secondKey).not.toBe(firstKey);
        expect(game.store[secondKey]).toBeTruthy();
        // The first alt's capture is still there, not replaced by the second's
        expect(game.store[firstKey].session.characterId).toBe(30404);
        expect(shared() in game.store).toBe(false);
        game.characterId = 30404;
    });

    test('a character with no key of its own reads the shared one, leaving it in place', async () => {
        game.store[shared()] = sessionOf(null, now);
        const before = structuredClone(game.store[shared()]);

        await reload();

        expect(guildTrialRecorder._priorSession).toMatchObject({ startedAt: now });
        await expect(guildTrialRecorder.loadSession()).resolves.toMatchObject({ startedAt: now });
        expect(game.store[shared()]).toEqual(before);
        expect(own() in game.store).toBe(false);
    });

    test('the shared key is another alt’s when its session says so', async () => {
        game.store[shared()] = sessionOf(99, now);

        await reload();

        expect(guildTrialRecorder._priorSession).toBeNull();
        await expect(guildTrialRecorder.loadSession()).resolves.toBeNull();
    });

    test('the character’s own key wins over the shared one once it exists', async () => {
        game.store[shared()] = sessionOf(null, now - 5000);
        game.store[own()] = sessionOf(30404, now);

        await reload();

        expect(guildTrialRecorder._priorSession).toMatchObject({ startedAt: now });
        await expect(guildTrialRecorder.loadSession()).resolves.toMatchObject({ startedAt: now });
    });

    test('a session written after the shared key was read is never replaced by it', async () => {
        game.store[shared()] = sessionOf(null, now - 5000);

        guildTrialRecorder.noteActivity('trial-fight');
        vi.advanceTimersByTime(SNAPSHOT_MS);
        const written = structuredClone(game.store[own()]);
        await reload();

        expect(game.store[own()]).toEqual(written);
        expect(game.store[shared()].session.startedAt).toBe(now - 5000);
    });
});

describe('a guild switch', () => {
    test('the open session goes with the guild it was recorded in', () => {
        guildTrialRecorder.setGuildName('Testmaxxing');
        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.recording).toBe(true);

        // `_persist` resolves the key afresh on every write, so a session kept
        // across this would land under `guildTrialSession_SuperMoo`
        guildTrialRecorder.setGuildName('SuperMoo');

        expect(guildTrialRecorder.session).toBeNull();
        expect(guildTrialRecorder.guildName).toBe('SuperMoo');
    });

    test('a session still recording when the guild switches mid-trial is closed out first', () => {
        guildTrialRecorder.setGuildName('Testmaxxing');
        guildTrialRecorder.start('button');
        const session = guildTrialRecorder.session;

        guildTrialRecorder.setGuildName('SuperMoo');

        expect(session.endedAt).not.toBeNull();
        expect(game.accrued).toHaveLength(1);
        // Folded in under the guild it was actually recorded in, not the one
        // arriving — `_accrue` reads `this.guildName` before `forget` clears it
        expect(game.accrued[0].guildName).toBe('Testmaxxing');
    });

    test('a name arriving over none is the ordinary adoption and keeps the session', () => {
        guildTrialRecorder.setGuildName(null);
        guildTrialRecorder.start('button');
        guildTrialRecorder.setGuildName('SuperMoo');

        expect(guildTrialRecorder.recording).toBe(true);
    });
});

describe('the export bundle', () => {
    test('carries everything it used to, plus the session and the coverage note', async () => {
        guildTrialRecorder.start('button');
        const bundle = await buildTrialExport({ guildName: 'Milky Way' });

        // Backward compatible: every field an older reader knows is still here
        expect(bundle).toMatchObject({
            guildName: 'Milky Way',
            characterId: 30404,
            record: game.record,
            loadouts: game.loadouts,
        });
        expect(bundle.trialDamage.totalDamage).toBe(500_000);
        expect(typeof bundle.exportedAt).toBe('string');

        // Additive
        expect(bundle.session.startedBy).toBe('button');
        expect(bundle.coverage.damageMitigated).toMatch(/not carried/);
        expect(bundle.memberSkills.ada.skills['/skills/alchemy']).toBe(90);
    });

    test('names its format, version and origin, with no userscript sandbox to ask', async () => {
        const bundle = await buildTrialExport({ guildName: 'Milky Way' });

        expect(bundle.format).toBe('toolasha-guild-trial');
        expect(bundle.version).toBe(1);
        // No GM_info in a test environment: null, not a throw
        expect(bundle.toolashaVersion).toBeNull();
        // happy-dom serves a hostname, and it is not the test server's
        expect(bundle.host).toBe(location.hostname);
        expect(bundle.isTestServer).toBe(false);
    });

    test('carries the running script version when GM_info is there', async () => {
        globalThis.GM_info = { script: { version: '9.9.9' } };
        try {
            const bundle = await buildTrialExport({});
            expect(bundle.toolashaVersion).toBe('9.9.9');
        } finally {
            delete globalThis.GM_info;
        }
    });

    test('stamps the diagnostic trace id, so the two files can be paired', async () => {
        game.traceId = 'trace-abc-123';
        const bundle = await buildTrialExport({});
        expect(bundle.traceId).toBe('trace-abc-123');
    });

    test('the trace id is null when no trace has run', async () => {
        const bundle = await buildTrialExport({});
        expect(bundle.traceId).toBeNull();
    });

    test('embeds the trial abilities snapshot, null when no session exists', async () => {
        expect((await buildTrialExport({})).trialAbilities).toBeNull();
        game.abilitiesSnapshot = { complete: false, unknownAuras: ['/abilities/mystic_aura'] };
        const bundle = await buildTrialExport({});
        expect(bundle.trialAbilities).toEqual({ complete: false, unknownAuras: ['/abilities/mystic_aura'] });
    });

    test('the last session is read back off storage when none is in hand', async () => {
        game.store[trialSessionStorageKey(null, game.characterId)] = { startedAt: 1, endedAt: 2, snapshots: [] };
        guildTrialRecorder.session = null;

        const bundle = await buildTrialExport({});
        expect(bundle.session).toMatchObject({ startedAt: 1, endedAt: 2 });
    });
});

/**
 * `buildTrialExport` never refuses — an empty week comes back as a well-formed
 * bundle with a fresh record and no session, which is right for the file and
 * useless to a caller that wants to say whether there was anything.
 */
describe('trialExportIsEmpty', () => {
    test('saved trial loadouts make a pre-trial export worth keeping', () => {
        expect(trialExportIsEmpty({ simulationInputs: { viewLoadouts: [{ hasLoadout: true }] } })).toBe(false);
    });
    test('a bundle with a session is not empty, whatever the record says', () => {
        expect(trialExportIsEmpty({ session: { startedAt: 1 }, record: { tiles: {}, history: [] } })).toBe(false);
    });

    test('a ladder with samples is not empty', () => {
        expect(trialExportIsEmpty({ session: null, record: { tiles: { 3: {} }, history: [] } })).toBe(false);
    });

    test('a finished trial in the history is not empty', () => {
        expect(trialExportIsEmpty({ session: null, record: { tiles: {}, history: [{ endedAt: 1 }] } })).toBe(false);
    });

    test('a fresh week with none of the three is empty', () => {
        expect(trialExportIsEmpty({ session: null, record: { weekStart: 0, tiles: {}, history: [] } })).toBe(true);
    });

    test('a bundle whose record could not be read is empty rather than assumed', () => {
        expect(trialExportIsEmpty({ session: null, record: null })).toBe(true);
        expect(trialExportIsEmpty(undefined)).toBe(true);
    });
});

describe('downloadTrialExport', () => {
    // A real browser treats a click on `<a download>` as a save, not a
    // navigation. happy-dom navigates: the click left the document sitting on
    // `blob:trial`, whose hostname is the empty string, and every later test
    // that asked what host it was running on — the export bundle's `host` and
    // `isTestServer` — read that instead of the page's own. Stubbed rather than
    // restored afterwards, because the navigation is the environment's
    // artefact and nothing here is testing it.
    let clicks;
    beforeEach(() => {
        clicks = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    });

    afterEach(() => {
        clicks.mockRestore();
    });

    test('it answers with the name it saved under, which the caller cannot recompute', () => {
        const created = [];
        const originalCreate = URL.createObjectURL;
        const originalRevoke = URL.revokeObjectURL;
        URL.createObjectURL = () => 'blob:trial';
        URL.revokeObjectURL = (url) => created.push(url);
        try {
            const filename = downloadTrialExport({ format: 'toolasha-guild-trial' });
            // The timestamp is taken inside; a second `new Date()` outside would differ
            expect(filename).toMatch(/^toolasha-trial-.+\.json$/);
            expect(created).toEqual(['blob:trial']);
        } finally {
            URL.createObjectURL = originalCreate;
            URL.revokeObjectURL = originalRevoke;
        }
    });

    test('a download that cannot be built answers null rather than a bare false', () => {
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        const originalCreate = URL.createObjectURL;
        URL.createObjectURL = () => {
            throw new Error('no blob urls here');
        };
        try {
            expect(downloadTrialExport({})).toBe(null);
            expect(logged).toHaveBeenCalled();
        } finally {
            URL.createObjectURL = originalCreate;
            logged.mockRestore();
        }
    });
});

describe('a fight past the weekly reset, in a session opened before it', () => {
    // Friday 00:00 UTC (`WEEKLY_RESET_UTC_DAY`), the moment `trialWeekStart` turns over
    const rollover = trialWeekStart(now) + 7 * 86_400_000;
    const lastWeek = trialWeekStart(rollover - 1);

    /**
     * File what the recorder handed the ledger the way `recordFinishedTrial` does: one cycle record per
     * `contribution.weekStart`, folded by the real `accrueTrial`.
     * @param {Object} ledger - Week start → cycle record, mutated
     * @param {Object} options - One `recordFinishedTrial` call
     */
    function file(ledger, options) {
        const contribution = sessionContribution(options.session, options);
        if (!contribution) return;
        const held = ledger[contribution.weekStart] || emptyLedgerCycle(contribution.weekStart);
        ledger[contribution.weekStart] = accrueTrial(held, contribution, {
            participation: options.participation,
            perCycle: game.testServer,
        });
    }

    /** Last week's badger trial, recorded and filed, in a session of its own week */
    function recordLastWeek(ledger) {
        const startedAt = rollover - 2 * 3_600_000;
        vi.setSystemTime(startedAt);
        game.breakdown = breakdown({ active: false, players: [] });
        guildTrialRecorder.start('button');
        vi.setSystemTime(startedAt + 30 * 60_000);
        game.breakdown = breakdown({
            encounter: 'badger',
            fightStartMs: startedAt + 60_000,
            spectator: { lastAt: Date.now() },
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        guildTrialRecorder.stop('button');
        file(ledger, game.accrued[0]);
        expect(ledger[lastWeek].trials).toHaveLength(1);
        return structuredClone(ledger[lastWeek]);
    }

    /** This week's badger fight, seen by a session opened five minutes before the reset */
    function openAcrossTheReset(fight = {}) {
        vi.setSystemTime(rollover - 5 * 60_000);
        game.breakdown = breakdown({ active: false, players: [] });
        guildTrialRecorder.start('button');
        expect(guildTrialRecorder.session.weekStart).toBe(lastWeek);

        vi.setSystemTime(rollover + 20 * 60_000);
        game.breakdown = breakdown({
            encounter: 'badger',
            fightStartMs: rollover + 10 * 60_000,
            spectator: { lastAt: Date.now() },
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
            ...fight,
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);
    }

    test.each([
        ['live, one trial a week', false],
        ['the test server, a cycle a day', true],
    ])('%s: both trials are kept, each under its own week', (_name, testServer) => {
        game.testServer = testServer;
        const ledger = {};
        const before = recordLastWeek(ledger);

        openAcrossTheReset();
        guildTrialRecorder.stop('button');
        for (const options of game.accrued.slice(1)) file(ledger, options);

        expect(ledger[lastWeek]).toEqual(before);
        expect(ledger[rollover].trials).toHaveLength(1);
        expect(ledger[rollover].trials[0]).toMatchObject({ encounter: 'badger', cycleAt: rollover + 10 * 60_000 });
        expect(ledger[rollover].members.tib.trials).toBe(1);
        // The session keeps its own week's identity; only the fold moved
        expect(guildTrialRecorder.session.weekStart).toBe(lastWeek);
        expect(guildTrialRecorder.session.encounter).toBeNull();
    });

    test.each([
        ['live', false],
        ['the test server', true],
    ])('%s: the game’s totals in hand at the stop never replace last week’s trial', (_name, testServer) => {
        game.testServer = testServer;
        const ledger = {};
        const before = recordLastWeek(ledger);

        openAcrossTheReset();
        game.breakdown = { ...game.breakdown, active: false, endedAt: Date.now(), reported };
        guildTrialRecorder.stop('button');
        for (const options of game.accrued.slice(1)) file(ledger, options);

        expect(ledger[lastWeek]).toEqual(before);
        expect(ledger[rollover].trials).toHaveLength(1);
        expect(ledger[rollover].trials[0]).toMatchObject({ encounter: 'badger', basis: 'game' });
    });

    test('a later week’s totals never reach a fold still filed under the session’s week', () => {
        const ledger = {};
        const before = recordLastWeek(ledger);

        vi.setSystemTime(rollover - 5 * 60_000);
        game.breakdown = breakdown({ active: false, players: [] });
        guildTrialRecorder.start('button');
        vi.setSystemTime(rollover + 60_000);
        guildTrialRecorder.stop('button');

        game.breakdown = breakdown({
            encounter: 'badger',
            active: false,
            fightStartMs: rollover + 2 * 60_000,
            endedAt: Date.now(),
            spectator: { lastAt: Date.now() },
            reported,
        });
        vi.advanceTimersByTime(SNAPSHOT_MS);
        for (const options of game.accrued.slice(1)) file(ledger, options);

        expect(ledger[lastWeek]).toEqual(before);
    });

    test('the game’s totals landing after the stop correct this week’s fold, not last week’s', () => {
        const ledger = {};
        const before = recordLastWeek(ledger);

        openAcrossTheReset();
        game.breakdown = { ...game.breakdown, active: false, endedAt: Date.now() };
        guildTrialRecorder.stop('button');
        game.breakdown = { ...game.breakdown, reported };
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(game.accrued).toHaveLength(3);
        for (const options of game.accrued.slice(1)) file(ledger, options);

        expect(ledger[lastWeek]).toEqual(before);
        expect(ledger[rollover].trials).toHaveLength(1);
        expect(ledger[rollover].trials[0].basis).toBe('game');
        expect(ledger[rollover].members.tib.trials).toBe(1);
    });

    test('last week’s fight held at the open is not filed under the new week’s trial', () => {
        // The session opens while the damage module still holds last week's fight and snapshots it
        vi.setSystemTime(rollover - 5 * 60_000);
        game.breakdown = breakdown({
            encounter: 'badger',
            active: false,
            fightStartMs: rollover - 60 * 60_000,
            endedAt: rollover - 20 * 60_000,
            spectator: { lastAt: rollover - 20 * 60_000 },
        });
        guildTrialRecorder.start('button');
        vi.advanceTimersByTime(SNAPSHOT_MS);
        expect(guildTrialRecorder.session.snapshots.length).toBeGreaterThan(0);

        // A new fight arms after the reset and is stopped before its first player rows
        vi.setSystemTime(rollover + 20 * 60_000);
        game.breakdown = breakdown({
            encounter: 'badger',
            fightStartMs: rollover + 10 * 60_000,
            spectator: { lastAt: Date.now() },
            players: [],
            roster: { 0: 'Tib', 1: 'Moo' },
            participants: 2,
        });
        guildTrialRecorder.stop('button');

        const filed = game.accrued.at(-1);
        expect(filed.session.snapshots).toHaveLength(0);
        const contribution = sessionContribution(filed.session, filed);
        expect(contribution.weekStart).toBe(rollover);
        expect(contribution.members.every((member) => !member.damage)).toBe(true);
    });

    test('a pending fold saved across the reset names its week where an older build reads it', () => {
        openAcrossTheReset();
        game.breakdown = { ...game.breakdown, active: false, endedAt: Date.now() };
        guildTrialRecorder.stop('button');

        const saved = guildTrialRecorder._pendingForStorage();
        expect(saved.context.weekStart).toBe(rollover);
        // An older build ignores context.weekStart and files under session.weekStart
        expect(saved.session.weekStart).toBe(rollover);
        const { weekStart: _ignored, ...olderContext } = saved.context;
        expect(sessionContribution(saved.session, olderContext).weekStart).toBe(rollover);
        // The live session keeps its own week
        expect(guildTrialRecorder.session.weekStart).toBe(lastWeek);
    });
});
