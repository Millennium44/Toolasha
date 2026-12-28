/**
 * @vitest-environment happy-dom
 *
 * What the dungeon tracker panel puts on screen when it does not have a whole
 * run behind it.
 *
 * Two states earn their own tests. A page loaded part-way through a dungeon has
 * a dungeon but no run — nothing is tracked until the next wave, some
 * thirty-five seconds away — and the panel names it provisionally rather than
 * sitting blank. A run picked up part-way through has figures, but its clock
 * started when we noticed it, not when the run began; the panel must never
 * present that number as the run's duration.
 *
 * The sub-modules (chart, history, interactions, ROI board) are stubs: this is
 * about the header the run state drives, not about what the collapsible
 * sections draw.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { captureOwner } from '../../utils/init-ownership.js';

const world = vi.hoisted(() => ({
    currentRun: null,
    pending: null,
    settings: { dungeonTrackerUI: true, dungeonPace: true, dungeonKeyRunway: true, dungeonTrackerAverageWindow: 0 },
    runs: [],
    baselines: {},
    me: false,
}));

vi.mock('./dungeon-tracker.js', () => ({
    default: {
        getCurrentRun: () => world.currentRun,
        getPendingDungeon: () => world.pending,
        onUpdate: vi.fn(),
        offUpdate: vi.fn(),
    },
}));
vi.mock('./dungeon-tracker-chat-annotations.js', () => ({ default: { annotateAllMessages: vi.fn() } }));
vi.mock('./dungeon-tracker-ui-state.js', () => ({
    default: {
        load: vi.fn(async () => {}),
        updatePosition: vi.fn(),
        isKeysExpanded: false,
        isChartExpanded: false,
        isRoiExpanded: false,
        expandedGroups: new Set(),
        groupBy: 'dungeon',
        filterDungeon: 'all',
        filterTier: 'all',
        filterTeam: 'all',
        filterCharacter: 'all',
        hasActiveFilters: () => false,
        isDungeonFilterManual: false,
        isTierFilterManual: false,
        isTeamFilterManual: false,
        autoScopeToRun: vi.fn(() => false),
        save: vi.fn(async () => {}),
    },
}));

/** The collapsible sections: constructed and called, but drawing nothing here. */
const stubModule = vi.hoisted(() => () => ({
    default: class {
        render = vi.fn(async () => {});
        update = vi.fn(async () => {});
        setupAll = vi.fn();
        applyInitialStates = vi.fn();
        keepOnScreen = vi.fn();
        onDelete = vi.fn();
        onImport = vi.fn();
        dispose = vi.fn();
    },
}));
vi.mock('./dungeon-tracker-ui-chart.js', stubModule);
vi.mock('./dungeon-tracker-ui-history.js', stubModule);
vi.mock('./dungeon-tracker-ui-interactions.js', stubModule);
vi.mock('./dungeon-roi-board-ui.js', stubModule);
// The chests a clear pays come from the game's reward table, which this suite has no data for
vi.mock('./dungeon-key-runway.js', async (importOriginal) => ({
    ...(await importOriginal()),
    entryKeysPerClear: () => world.keysPerClear,
}));

vi.mock('./dungeon-tracker-storage.js', () => ({
    default: {
        // The real store has both; this one answers the OrNull read from the same mock
        getAllRunsOrNull(...args) {
            return this.getAllRuns(...args);
        },
        getAllRuns: vi.fn(async () => world.runs),
        getAverageBaselines: vi.fn(async () => world.baselines),
        getStats: vi.fn(async () => ({ totalRuns: 0, avgTime: 0, fastestTime: 0, slowestTime: 0, avgWaveTime: 0 })),
        getDungeonInfo: () => null,
        getTeamKey: (names) => names.sort().join(','),
    },
    // Honors 'mine' only when a test sets `world.me`: a run is the player's unless it says otherwise
    filterRunsForCharacter: (runs, mode) => (mode === 'mine' && world.me ? runs.filter((r) => r.mine !== false) : runs),
    currentCharacter: () => ({ id: 'market123', name: 'Marketcow' }),
    minMaxOf: (numbers) => {
        let min = Infinity;
        let max = -Infinity;
        for (const value of numbers) {
            if (value < min) min = value;
            if (value > max) max = value;
        }
        return { min, max };
    },
}));
const dataListeners = vi.hoisted(() => ({}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: { character: { name: 'Marketcow' } },
        getCurrentCharacterId: () => 'market123',
        // A working emitter, so a test can announce an event the panel subscribed to
        on: (event, cb) => {
            (dataListeners[event] ??= []).push(cb);
        },
        off: (event, cb) => {
            dataListeners[event] = (dataListeners[event] || []).filter((c) => c !== cb);
        },
    },
}));
const configListeners = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => world.settings[key],
        onSettingChange: (key, cb) => {
            (configListeners[key] ??= []).push(cb);
            return () => {
                configListeners[key] = (configListeners[key] || []).filter((c) => c !== cb);
            };
        },
    },
}));
vi.mock('../../utils/panel-z-index.js', () => ({
    registerFloatingPanel: vi.fn(),
    unregisterFloatingPanel: vi.fn(),
}));
vi.mock('../../utils/command-registry.js', () => ({ registerCommand: vi.fn(), unregisterCommand: vi.fn() }));

const ui = (await import('./dungeon-tracker-ui.js')).default;

/** A live run as `getCurrentRun` hands it over. */
function run(overrides = {}) {
    return {
        dungeonName: 'Pirate Cove',
        tier: 1,
        currentWave: 48,
        maxWaves: 65,
        wavesCompleted: 0,
        totalElapsed: 90_000,
        currentWaveElapsed: 5_000,
        avgWaveTime: 0,
        fastestWave: 0,
        slowestWave: 0,
        waveTimes: [],
        estimatedTimeRemaining: 0,
        keyCountsMap: {},
        hibernationDetected: false,
        elapsedFromPartyChat: false,
        joinedMidRun: false,
        joinedAtWave: null,
        elapsedIsSinceNoticed: false,
        ...overrides,
    };
}

const text = (id) => ui.container.querySelector(id)?.textContent.trim();
const titleOf = (id) => ui.container.querySelector(id)?.title;

beforeEach(async () => {
    document.body.innerHTML = '';
    world.currentRun = null;
    world.keysPerClear = 1;
    world.pending = null;
    world.runs = [];
    world.baselines = {};
    world.me = false;
    world.settings.dungeonTrackerAverageWindow = 0;
    world.settings.dungeonKeyRunway = true;
    ui.keyRunwayClears = null;
    world.settings.dungeonTracker_recordFailedRuns = false;
    ui.isInitialized = false;
    ui.container = null;
    // Unsubscribe the previous init's listeners (the pull listener is process-wide)
    ui.pricingChangeUnregisters.forEach((unregister) => unregister());
    ui.pricingChangeUnregisters = [];
    for (const key of Object.keys(configListeners)) delete configListeners[key];
    if (ui.updateInterval) clearInterval(ui.updateInterval);
    await ui.initialize();
});

describe('the provisional card', () => {
    test('a dungeon running with no run behind it is named, with every figure blank', async () => {
        world.pending = { dungeonHrid: '/actions/combat/pirate_cove', dungeonName: 'Pirate Cove', tier: 1 };

        ui.dungeonUpdateHandler(null, null);

        expect(ui.container.style.display).toBe('flex');
        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1)');
        expect(text('#mwi-dt-wave-counter')).toBe('waiting for next wave');
        // No run, so no elapsed and no progress — blanks, not guesses
        expect(text('#mwi-dt-current-time')).toBe('--:--');
        expect(ui.container.querySelector('#mwi-dt-progress-bar').style.width).toBe('0%');
        expect(text('#mwi-dt-progress-text')).toBe('');
    });

    test('a tierless dungeon is named without a tier', () => {
        world.pending = { dungeonHrid: '/actions/combat/pirate_cove', dungeonName: 'Pirate Cove', tier: null };
        ui.dungeonUpdateHandler(null, null);
        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove');
    });

    test('no run and no pending dungeon hides the panel, as before', () => {
        ui.dungeonUpdateHandler(null, null);
        expect(ui.container.style.display).toBe('none');
    });

    test('a freshly opened panel mid-run still fills in Last/Avg/Runs from stored history', async () => {
        // Regression: showPending() auto-scoped the filters to the pending run but
        // never refreshed the filter-dependent stats/history, so a panel opened
        // mid-run (page load, or the panel reopened) sat at the placeholder
        // ('--:--', 0 runs) until the next 1 Hz tick redrew it.
        world.runs = [{ dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date().toISOString() }];
        world.pending = { dungeonHrid: '/actions/combat/pirate_cove', dungeonName: 'Pirate Cove', tier: 1 };

        ui.dungeonUpdateHandler(null, null);

        // Sync fields land immediately, same as before this fix
        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1)');
        // History/stats land once drawHistoryStats' own read resolves
        await vi.waitFor(() => expect(text('#mwi-dt-header-last')).toBe('05:00'));
        expect(text('#mwi-dt-header-avg')).toBe('05:00');
        expect(text('#mwi-dt-header-runs')).toBe('1');
    });
});

describe('a run joined part-way through', () => {
    test('the panel says where it was picked up and refuses to call the clock a duration', async () => {
        await ui.update(run({ joinedMidRun: true, joinedAtWave: 48, elapsedIsSinceNoticed: true }), false);

        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1) · joined W48');
        // The figure is still shown — it is true, it is just not the run's length
        expect(text('#mwi-dt-time-label')).toBe('Watched:');
        expect(titleOf('#mwi-dt-time-label')).toContain('not the run');
        expect(titleOf('#mwi-dt-time-label')).toContain('wave 48');
        expect(text('#mwi-dt-current-time')).toBe('01:30');
        expect(text('#mwi-dt-wave-counter')).toBe('Wave 48/65');
    });

    test('a whole run is labelled as elapsed, exactly as before', async () => {
        await ui.update(run({ currentWave: 3, wavesCompleted: 2 }), false);

        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1)');
        expect(text('#mwi-dt-time-label')).toBe('Elapsed:');
        expect(titleOf('#mwi-dt-time-label')).toBe('Time since dungeon started');
    });

    test('a sleep during a run timed on its own clock is not labelled as chat', async () => {
        // A solo run has no party chat timestamps to be using; saying otherwise
        // is how an eleven-minute run came to read "Chat: 92:39"
        await ui.update(run({ hibernationDetected: true, elapsedFromPartyChat: false }), false);

        expect(text('#mwi-dt-time-label')).toBe('Elapsed:');
        expect(titleOf('#mwi-dt-time-label')).toBe('Time since dungeon started');
    });

    test('a sleep during a run that really is chat-timed still says so', async () => {
        await ui.update(run({ hibernationDetected: true, elapsedFromPartyChat: true }), false);

        expect(text('#mwi-dt-time-label')).toBe('Chat:');
        expect(titleOf('#mwi-dt-time-label')).toContain('computer sleep detected');
    });

    test('a recovered start is presented as an ordinary run, with the source in the tooltip', async () => {
        // The party's chat gave the real start back, so the figure is the run's
        // own elapsed time and the "joined W48" caveat has nothing left to warn about
        await ui.update(
            run({ joinedMidRun: true, joinedAtWave: 48, elapsedIsSinceNoticed: false, startRecovered: true }),
            false
        );

        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1)');
        expect(text('#mwi-dt-time-label')).toBe('Elapsed:');
        expect(titleOf('#mwi-dt-time-label')).toContain('recovered from the party chat log');
        expect(titleOf('#mwi-dt-time-label')).toContain('wave 48');
    });

    test('the pace chip stays down: two waves timed at wave 48 are not a run’s first two', async () => {
        await ui.update(
            run({ joinedMidRun: true, joinedAtWave: 48, elapsedIsSinceNoticed: true, waveTimes: [3000, 4000] }),
            false
        );

        expect(ui.container.querySelector('#mwi-dt-pace').style.display).toBe('none');
    });
});

describe('the average window reaches the panel too', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const STATS_KEY = 'Marketcow,Pal::Pirate Cove';

    /** A stored run of the live run's dungeon, chat-style: duration, no waves */
    const storedRun = (durationMs, dayIndex) => ({
        dungeonName: 'Pirate Cove',
        tier: 1,
        teamKey: 'Marketcow,Pal',
        duration: durationMs,
        timestamp: new Date(dayIndex * DAY).toISOString(),
    });

    // Five slow runs, then three fast ones: a lifetime average of 400_000ms
    // and a last-three average of 250_000ms, which disagree about a run of 300s
    const history = [
        storedRun(500_000, 1),
        storedRun(500_000, 2),
        storedRun(500_000, 3),
        storedRun(500_000, 4),
        storedRun(500_000, 5),
        storedRun(250_000, 6),
        storedRun(250_000, 7),
        storedRun(250_000, 8),
    ];

    /** A live run far enough in to have a pace, at a given wave average */
    const paced = (avgWaveMs) =>
        run({ wavesCompleted: 10, avgWaveTime: avgWaveMs, waveTimes: new Array(10).fill(avgWaveMs) });

    test('Avg Run is the lifetime figure with the setting at its default', async () => {
        world.runs = history;
        await ui.update(paced(6_000), true);

        // (5 × 500_000 + 3 × 250_000) / 8 = 406_250ms
        expect(text('#mwi-dt-header-avg')).toBe('06:46');
        expect(text('#mwi-dt-avg-time')).toBe('06:46');
    });

    test('failed and canceled runs, when recorded, leave every clear figure alone', async () => {
        world.settings.dungeonTracker_recordFailedRuns = true;
        world.runs = [
            ...history,
            { ...storedRun(100_000, 9), result: 'fail' },
            { ...storedRun(100_000, 10), result: 'fail' },
            { ...storedRun(60_000, 11), result: 'cancel' },
        ];
        await ui.update(paced(6_000), true);

        expect(text('#mwi-dt-header-avg')).toBe('06:46');
        expect(text('#mwi-dt-header-runs')).toBe('8');
        expect(text('#mwi-dt-fastest-time')).toBe('04:10');
        // The newest clear, not the newer cancel
        expect(text('#mwi-dt-header-last')).toBe('04:10');
        // Two fails in ten outcomes; the cancel is neither
        expect(text('#mwi-dt-fail-rate')).toBe('20% (2/10)');
        // (3_250_000 + 260_000) / 8 = 438_750ms
        expect(text('#mwi-dt-time-per-clear')).toBe('07:18');
        const cells = [...document.querySelectorAll('.mwi-dt-attempt-stat')];
        expect(cells.length).toBe(2);
        expect(cells.every((cell) => cell.style.display !== 'none')).toBe(true);
    });

    test('with failed runs not recorded, the fail figures stay hidden', async () => {
        world.runs = history;
        await ui.update(paced(6_000), true);

        const cells = [...document.querySelectorAll('.mwi-dt-attempt-stat')];
        expect(cells.length).toBe(2);
        expect(cells.every((cell) => cell.style.display === 'none')).toBe(true);
    });

    test('a window pulls Avg Run onto the last N runs, as the chat line reports them', async () => {
        world.runs = history;
        world.settings.dungeonTrackerAverageWindow = 3;
        await ui.update(paced(6_000), true);

        // The same three runs the chat line's trailing average covers: 250_000ms
        expect(text('#mwi-dt-header-avg')).toBe('04:10');
        expect(text('#mwi-dt-avg-time')).toBe('04:10');
        // The run count still describes the whole history
        expect(text('#mwi-dt-header-runs')).toBe('8');
    });

    test('a stored run of no length is counted, but is no fastest, last or average time', async () => {
        world.runs = [...history, storedRun(0, 9)];
        world.settings.dungeonTrackerAverageWindow = 3;
        await ui.update(paced(6_000), true);

        expect(text('#mwi-dt-fastest-time')).toBe('04:10');
        expect(text('#mwi-dt-header-last')).toBe('04:10');
        // It takes no place in the window either: still the three 250 s runs
        expect(text('#mwi-dt-header-avg')).toBe('04:10');
        expect(text('#mwi-dt-header-runs')).toBe('9');
    });

    test('a reset marker excludes the runs before it from Avg Run', async () => {
        world.runs = history;
        world.baselines = { [STATS_KEY]: 5 * DAY };
        await ui.update(paced(6_000), true);

        expect(text('#mwi-dt-header-avg')).toBe('04:10');
    });

    test('the pace chip judges the run against the window, not the lifetime average', async () => {
        world.runs = history;
        // 6_000ms a wave over 65 waves is 390_000ms — faster than the lifetime
        // average and slower than the last three runs
        await ui.update(paced(6_000), true);
        expect(ui.container.querySelector('#mwi-dt-pace').textContent).toContain('+');

        world.settings.dungeonTrackerAverageWindow = 3;
        await ui.update(paced(6_000), true);
        expect(ui.container.querySelector('#mwi-dt-pace').textContent).toContain('−');
    });

    test('a marker that leaves nothing behind draws no chip and blanks Avg Run', async () => {
        world.runs = history;
        world.baselines = { [STATS_KEY]: 9 * DAY };
        await ui.update(paced(6_000), true);

        expect(ui.container.querySelector('#mwi-dt-pace').style.display).toBe('none');
        expect(text('#mwi-dt-header-avg')).toBe('--:--');
    });
});

describe('between two runs of a repeating dungeon', () => {
    const finished = { dungeonHrid: '/actions/combat/pirate_cove', totalTime: 300_000 };
    const between = {
        dungeonHrid: '/actions/combat/pirate_cove',
        dungeonName: 'Pirate Cove',
        tier: 1,
        pending: true,
        betweenRuns: true,
    };

    test('a solo run finishing with the action still queued keeps the panel up, then the next run takes over', async () => {
        ui.show();
        // The run just finished is already in history when the completion arrives
        world.runs = [{ dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date().toISOString() }];
        world.pending = between;

        ui.dungeonUpdateHandler(null, finished);
        await vi.waitFor(() => expect(text('#mwi-dt-header-last')).toBe('05:00'));

        expect(ui.container.style.display).toBe('flex');
        expect(text('#mwi-dt-dungeon-name')).toBe('Pirate Cove (T1)');
        expect(text('#mwi-dt-wave-counter')).toBe('next run starting…');
        expect(text('#mwi-dt-current-time')).toBe('00:00');
        expect(text('#mwi-dt-header-avg')).toBe('05:00');
        expect(text('#mwi-dt-header-runs')).toBe('1');

        // The notifyUpdate that follows the completion keeps the same card
        ui.dungeonUpdateHandler(null, null);
        expect(ui.container.style.display).toBe('flex');
        expect(text('#mwi-dt-wave-counter')).toBe('next run starting…');

        // Wave 1 of the next run
        world.pending = null;
        world.currentRun = run({ currentWave: 1, wavesCompleted: 0, totalElapsed: 0 });
        ui.dungeonUpdateHandler(world.currentRun);
        await vi.waitFor(() => expect(text('#mwi-dt-wave-counter')).toBe('Wave 1/65'));
        expect(ui.container.style.display).toBe('flex');
        expect(text('#mwi-dt-time-label')).toBe('Elapsed:');
    });

    test('the panel is placed when it opens, not on every update after', () => {
        const place = vi.spyOn(ui.interactions, 'keepOnScreen');
        ui.hide();
        ui.show();
        expect(place).toHaveBeenCalledExactlyOnceWith({ fit: true });
        ui.show();
        expect(place).toHaveBeenCalledTimes(1);
        place.mockRestore();
    });

    test('the last run of the action finishing still hides the panel', () => {
        ui.show();
        world.pending = null;

        ui.dungeonUpdateHandler(null, finished);

        expect(ui.container.style.display).toBe('none');
    });

    test('a page-load provisional card is not a reason to stay up after a completion', () => {
        ui.show();
        world.pending = { dungeonHrid: '/actions/combat/pirate_cove', dungeonName: 'Pirate Cove', tier: 1 };

        ui.dungeonUpdateHandler(null, finished);

        expect(ui.container.style.display).toBe('none');
    });

    test('the gap text is cleared once the next run’s update arrives without a maxWaves yet', async () => {
        // The "next run starting…" text is set directly on the element, not
        // reset by anything in ui.update()'s normal path — only its own branch
        // touches it. Before dungeon info (and maxWaves) has loaded for the new
        // run, ui.update() must still clear it rather than leave it lingering
        // under a run that has already started.
        ui.show();
        world.pending = between;
        ui.dungeonUpdateHandler(null, finished);
        await vi.waitFor(() => expect(text('#mwi-dt-wave-counter')).toBe('next run starting…'));

        await ui.update(run({ maxWaves: null, currentWave: 1, wavesCompleted: 0 }), false);

        expect(text('#mwi-dt-wave-counter')).toBe('');
    });
});

describe('the ROI board redraws on a pricing change made elsewhere', () => {
    let state;

    beforeEach(async () => {
        state = (await import('./dungeon-tracker-ui-state.js')).default;
        ui.roiBoard.render.mockClear();
    });

    afterEach(() => {
        state.isRoiExpanded = false;
    });

    test('a mode or tick change redraws it while the section is open', () => {
        state.isRoiExpanded = true;

        for (const cb of configListeners.profitCalc_pricingMode || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(1);

        for (const cb of configListeners.profitCalc_patientTickBuy || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(2);

        for (const cb of configListeners.profitCalc_patientTickSell || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(3);

        for (const cb of configListeners.profitCalc_ironCowValuation || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(4);

        for (const cb of configListeners.profitCalc_keyPricingMode || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(5);

        for (const cb of dataListeners.expected_value_initialized || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(6);
        // The next recompute is a market price move's: a half-typed what-if box is left alone
        for (const cb of dataListeners.expected_value_initialized || []) cb();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(6);
    });

    test('the same change is a no-op while the section is collapsed', () => {
        state.isRoiExpanded = false;

        for (const cb of configListeners.profitCalc_pricingMode || []) cb();
        expect(ui.roiBoard.render).not.toHaveBeenCalled();
    });

    test('cleanup unregisters the pricing listeners, so a stray write after teardown draws nothing', () => {
        expect(configListeners.profitCalc_pricingMode.length).toBeGreaterThan(0);

        ui.cleanup();

        expect(configListeners.profitCalc_pricingMode).toHaveLength(0);
        expect(configListeners.profitCalc_patientTickBuy).toHaveLength(0);
        expect(configListeners.profitCalc_patientTickSell).toHaveLength(0);
        expect(configListeners.profitCalc_ironCowValuation).toHaveLength(0);
        expect(configListeners.profitCalc_keyPricingMode).toHaveLength(0);
        expect(dataListeners.expected_value_initialized).toHaveLength(0);
    });
});

describe('the ROI board redraws when a sync pull rewrites the all-zones snapshot', () => {
    let state;
    let announce;
    let characterKey;

    beforeEach(async () => {
        state = (await import('./dungeon-tracker-ui-state.js')).default;
        ({ announceSyncPullApplied: announce } = await import('../../utils/sync-merge-registry.js'));
        ({ characterKey } = await import('../../utils/character-key.js'));
        ui.roiBoard.render.mockClear();
    });

    afterEach(() => {
        state.isRoiExpanded = false;
    });

    test("a pull that wrote this character's snapshot redraws an open board", async () => {
        state.isRoiExpanded = true;
        announce({ combatExport: [characterKey('allZonesSnapshot')] });
        await Promise.resolve();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(1);
    });

    test('a pull that wrote something else, or while collapsed, draws nothing', async () => {
        state.isRoiExpanded = true;
        announce({ combatExport: [characterKey('somethingElse')] });
        state.isRoiExpanded = false;
        announce({ combatExport: [characterKey('allZonesSnapshot')] });
        await Promise.resolve();
        expect(ui.roiBoard.render).not.toHaveBeenCalled();
    });

    test('cleanup drops the pull listener', async () => {
        const roi = ui.roiBoard;
        state.isRoiExpanded = true;
        ui.cleanup();
        announce({ combatExport: [characterKey('allZonesSnapshot')] });
        await Promise.resolve();
        expect(roi.render).not.toHaveBeenCalled();
    });
});

describe('the ROI board redraws when the combat sim stores a new all-zones snapshot', () => {
    let state;
    const announceSaved = () => (dataListeners.all_zones_snapshot_saved || []).slice().forEach((cb) => cb());

    beforeEach(async () => {
        state = (await import('./dungeon-tracker-ui-state.js')).default;
        ui.roiBoard.render.mockClear();
    });

    afterEach(() => {
        state.isRoiExpanded = false;
    });

    test('an open board redraws', async () => {
        state.isRoiExpanded = true;
        announceSaved();
        await Promise.resolve();
        expect(ui.roiBoard.render).toHaveBeenCalledTimes(1);
    });

    test('a collapsed board draws nothing, and draws when it is next opened', async () => {
        state.isRoiExpanded = false;
        announceSaved();
        await Promise.resolve();
        expect(ui.roiBoard.render).not.toHaveBeenCalled();
    });

    test('cleanup drops the listener, leaving none behind', async () => {
        const roi = ui.roiBoard;
        state.isRoiExpanded = true;
        ui.cleanup();
        expect(dataListeners.all_zones_snapshot_saved || []).toHaveLength(0);
        announceSaved();
        await Promise.resolve();
        expect(roi.render).not.toHaveBeenCalled();
    });
});

describe('cleanup disposes the history section', () => {
    test('cleanup calls history.dispose(), which owns a hidden file-input nothing else on this path removes', () => {
        const history = ui.history;

        ui.cleanup();

        expect(history.dispose).toHaveBeenCalledTimes(1);
        expect(ui.history).toBeNull();
    });
});

describe('an import redraws the header stats and the chart, not just the list', () => {
    test('history.onImport is wired to refreshAfterStoredRunsChange, which redraws both unconditionally', async () => {
        // The history stub has no `consumeFilterReset` at all, so
        // `updateRunHistory()`'s own early return (`!consumeFilterReset?.()`)
        // fires exactly as it would for a real import that touched no
        // filter — the scenario this fix exists for, reproduced without any
        // extra setup.
        const drawHistoryStatsSpy = vi.spyOn(ui, 'drawHistoryStats');
        const updateChartSpy = vi.spyOn(ui, 'updateChart');

        const onImportCallback = ui.history.onImport.mock.calls.at(-1)[0];
        await onImportCallback();

        expect(drawHistoryStatsSpy).toHaveBeenCalled();
        expect(updateChartSpy).toHaveBeenCalled();

        drawHistoryStatsSpy.mockRestore();
        updateChartSpy.mockRestore();
    });
});

describe('a delete redraws the header stats and the chart, not just the list', () => {
    test('history.onDelete redraws both with no run active and no filter reset', async () => {
        const drawHistoryStatsSpy = vi.spyOn(ui, 'drawHistoryStats');
        const updateChartSpy = vi.spyOn(ui, 'updateChart');

        const onDeleteCallback = ui.history.onDelete.mock.calls.at(-1)[0];
        await onDeleteCallback();

        expect(drawHistoryStatsSpy).toHaveBeenCalled();
        expect(updateChartSpy).toHaveBeenCalled();

        drawHistoryStatsSpy.mockRestore();
        updateChartSpy.mockRestore();
    });
});

describe('the delete/import callbacks are safe against firing after cleanup()', () => {
    // A delete or import click can still be resolving its own await
    // (deleteRun()/importRuns()) when a character switch runs cleanup():
    // cleanup() nulls `ui.history` synchronously, but the old history
    // instance's in-flight call can still reach the end of its method and
    // fire the callback afterwards. The callbacks close over `this` (the
    // panel), so `this.history` inside them reads null at that point — this
    // is what stops `this.history.update()` from throwing against a
    // torn-down panel, on either path.
    test('a delete callback invoked after cleanup() does not throw', () => {
        const onDeleteCallback = ui.history.onDelete.mock.calls.at(-1)[0];

        ui.cleanup();

        expect(() => onDeleteCallback()).not.toThrow();
    });

    test('an import callback invoked after cleanup() does not throw', () => {
        const onImportCallback = ui.history.onImport.mock.calls.at(-1)[0];

        ui.cleanup();

        expect(() => onImportCallback()).not.toThrow();
    });
});

describe('history filters auto-scope to the run being shown', () => {
    let state;

    /** A stand-in for the real `autoScopeToRun`, so drawHistoryStats sees the effect. */
    function fakeAutoScope(dungeonName, tier) {
        if (!dungeonName || tier === null || tier === undefined) return false;
        const tierStr = String(tier);
        let changed = false;
        if (state.filterDungeon !== dungeonName) {
            state.filterDungeon = dungeonName;
            changed = true;
        }
        if (state.filterTier !== tierStr) {
            state.filterTier = tierStr;
            changed = true;
        }
        return changed;
    }

    beforeEach(async () => {
        state = (await import('./dungeon-tracker-ui-state.js')).default;
        state.filterDungeon = 'all';
        state.filterTier = 'all';
        state.autoScopeToRun.mockReset().mockImplementation(fakeAutoScope);
    });

    afterEach(() => {
        state.filterDungeon = 'all';
        state.filterTier = 'all';
        state.autoScopeToRun.mockReset().mockReturnValue(false);
    });

    test('a stale filter reset while the list is built saves and redraws what read the old filter', async () => {
        const history = ui.history;
        const save = vi.spyOn(state, 'save');
        const chart = vi.spyOn(ui, 'updateChart').mockResolvedValue(undefined);
        ui.history = { update: async () => {}, consumeFilterReset: () => true };
        try {
            await ui.updateRunHistory();
        } finally {
            ui.history = history;
        }

        expect(save).toHaveBeenCalled();
        expect(chart).toHaveBeenCalled();
        chart.mockRestore();
        save.mockRestore();
    });

    test('a stale filter reset with no current run still redraws Last/Avg/Runs (the pending/between-runs card)', async () => {
        // Regression: with no `getCurrentRun()`, updateRunHistory() only redrew
        // the header stats through update(run) — the pending card (a dungeon
        // running but not yet tracked) and the between-runs gap both have no
        // current run, so a stale filter reset left them at whatever the
        // earlier, stale-filtered drawHistoryStats() call had drawn (often
        // zeros) until the next full update() cycle.
        world.currentRun = null;
        world.runs = [{ dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date().toISOString() }];

        // Simulate the stale draw the pending-card path leaves on screen before
        // the list rebuild resets the filter
        ui.container.querySelector('#mwi-dt-header-last').textContent = '--:--';
        ui.container.querySelector('#mwi-dt-header-avg').textContent = '--:--';
        ui.container.querySelector('#mwi-dt-header-runs').textContent = '0';

        const history = ui.history;
        ui.history = { update: async () => {}, consumeFilterReset: () => true };
        try {
            await ui.updateRunHistory();
        } finally {
            ui.history = history;
        }

        expect(text('#mwi-dt-header-last')).toBe('05:00');
        expect(text('#mwi-dt-header-avg')).toBe('05:00');
        expect(text('#mwi-dt-header-runs')).toBe('1');
    });

    test('a live run points the header at its own dungeon and tier, not every dungeon ever run', async () => {
        // A faster run of a different dungeon must not pull this dungeon's
        // average down once the header is scoped to the run in progress
        world.runs = [
            { dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date(1).toISOString() },
            { dungeonName: 'Chimerical Den', tier: 3, duration: 10_000, timestamp: new Date(2).toISOString() },
        ];

        await ui.update(run(), true);

        expect(state.autoScopeToRun).toHaveBeenCalledWith('Pirate Cove', 1, null);
        expect(state.filterDungeon).toBe('Pirate Cove');
        expect(state.filterTier).toBe('1');
        expect(text('#mwi-dt-header-runs')).toBe('1');
        expect(text('#mwi-dt-header-avg')).toBe('05:00');
    });

    test('a scope change re-renders an open pop-out chart, not just the inline one', async () => {
        // syncFilterScope() -> updateChart() used to redraw only the inline chart
        // (chart.render(), gated on isChartExpanded); a popped-out modal chart is
        // otherwise only rendered once, at creation, so it kept showing whatever
        // dungeon/tier was scoped when the modal was opened.
        document.body.innerHTML += '<canvas id="mwi-dt-chart-modal-canvas"></canvas>';
        ui.chart.closeModal = () => {}; // Set only while the modal is on the page
        ui.chart.renderModalChart = vi.fn(async () => {});
        world.runs = [{ dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date(1).toISOString() }];

        await ui.update(run(), true);

        expect(state.autoScopeToRun).toHaveBeenCalledWith('Pirate Cove', 1, null);
        expect(ui.chart.renderModalChart).toHaveBeenCalledWith(document.getElementById('mwi-dt-chart-modal-canvas'));
        delete ui.chart.closeModal;
    });

    test('a manually-chosen dungeon filter is left alone by the next run start', async () => {
        state.filterDungeon = 'Chimerical Den';
        state.isDungeonFilterManual = true;
        state.autoScopeToRun.mockImplementation((dungeonName, tier) => {
            if (!dungeonName || tier === null || tier === undefined) return false;
            let changed = false;
            // Dungeon is manual — untouched. Tier still auto-scopes.
            const tierStr = String(tier);
            if (state.filterTier !== tierStr) {
                state.filterTier = tierStr;
                changed = true;
            }
            return changed;
        });

        await ui.update(run(), true);

        expect(state.filterDungeon).toBe('Chimerical Den');
        state.isDungeonFilterManual = false;
    });

    test('the page-load provisional card scopes the header before any run tick arrives', () => {
        world.pending = { dungeonHrid: '/actions/combat/pirate_cove', dungeonName: 'Pirate Cove', tier: 2 };

        ui.dungeonUpdateHandler(null, null);

        expect(state.autoScopeToRun).toHaveBeenCalledWith('Pirate Cove', 2, null);
    });

    test('the between-runs card scopes to the run about to start', async () => {
        world.runs = [];
        world.pending = {
            dungeonHrid: '/actions/combat/pirate_cove',
            dungeonName: 'Pirate Cove',
            tier: 1,
            pending: true,
            betweenRuns: true,
        };

        ui.dungeonUpdateHandler(null, { dungeonHrid: '/actions/combat/pirate_cove', totalTime: 300_000 });

        await vi.waitFor(() => expect(state.autoScopeToRun).toHaveBeenCalledWith('Pirate Cove', 1, null));
    });

    test('a scope change redraws the expanded chart, like a manual filter change does', async () => {
        state.isChartExpanded = true;
        ui.chart.render.mockClear();
        world.runs = [{ dungeonName: 'Pirate Cove', tier: 1, duration: 300_000, timestamp: new Date(1).toISOString() }];

        await ui.update(run(), true);

        expect(state.filterDungeon).toBe('Pirate Cove');
        expect(ui.chart.render).toHaveBeenCalled();
        state.isChartExpanded = false;
    });

    test('an unchanged scope (autoScopeToRun reports no change) does not redraw the chart again', async () => {
        state.isChartExpanded = true;
        state.autoScopeToRun.mockReturnValue(false);
        ui.chart.render.mockClear();
        world.runs = [];

        await ui.update(run(), true);

        expect(ui.chart.render).not.toHaveBeenCalled();
        state.isChartExpanded = false;
    });
});

describe('the key runway beside the Keys figure', () => {
    const MIN = 60_000;
    const team = { Marketcow: 4, Friend: 9 };
    const clear = (over = {}) => ({
        dungeonName: 'Pirate Cove',
        tier: 1,
        teamKey: 'Friend,Marketcow',
        duration: 10 * MIN,
        timestamp: new Date().toISOString(),
        ...over,
    });
    const draw = async (runOver = {}) => {
        world.currentRun = run({ keyCountsMap: team, ...runOver });
        await ui.update(world.currentRun);
    };

    test('keys times the average clear, for this dungeon, tier and exact team', async () => {
        world.runs = [clear(), clear(), clear()];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~40m 00s)');
        expect(titleOf('#mwi-dt-header-keys-runway')).toContain('last 3 clears');
    });

    test('a clear that spends several keys shortens the runway to match', async () => {
        // Solo, a clear pays five chest shares and takes five entry keys
        world.keysPerClear = 5;
        world.runs = [clear(), clear(), clear()];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~8m 00s)');
    });

    test('an unknown reward table shows no runway rather than assuming one key a clear', async () => {
        world.keysPerClear = null;
        world.runs = [clear(), clear(), clear()];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
    });

    test('other dungeons, tiers, teams, failures and client-timed runs are not averaged in', async () => {
        world.runs = [
            clear(),
            clear(),
            clear({ dungeonName: 'Other', duration: 99 * MIN }),
            clear({ tier: 2, duration: 99 * MIN }),
            clear({ teamKey: 'Marketcow', duration: 99 * MIN }),
            clear({ result: 'fail', duration: 99 * MIN }),
            clear({ validated: false, duration: 99 * MIN }),
        ];
        await draw();
        // Only two usable clears: below the three-sample floor, so nothing is shown
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
        world.runs.push(clear());
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~40m 00s)');
    });

    test('a solo history of client-timed runs still gets a runway', async () => {
        world.runs = [
            clear({ validated: false }),
            clear({ validated: false }),
            clear({ validated: false }),
            clear({ validated: false, result: 'fail', duration: 99 * MIN }),
        ];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~40m 00s)');
    });

    test('server-timed clears win over client-timed ones when both exist', async () => {
        world.runs = [
            clear({ duration: 20 * MIN }),
            clear({ duration: 20 * MIN }),
            clear({ duration: 20 * MIN }),
            clear({ validated: false, duration: 99 * MIN }),
        ];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~1h 20m 00s)');
    });

    test('zero keys, no history and an unknown dungeon each show nothing', async () => {
        world.runs = [clear(), clear(), clear()];
        await draw({ keyCountsMap: { Marketcow: 0, Friend: 9 } });
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
        world.runs = [];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
        world.runs = [clear(), clear(), clear()];
        await draw({ dungeonName: 'Never Run' });
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
    });

    test('turning the setting off clears it on the next tick', async () => {
        world.runs = [clear(), clear(), clear()];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).not.toBe('');
        world.settings.dungeonKeyRunway = false;
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('');
    });

    test('a reset marker leaves the clears before it out of the runway', async () => {
        const at = (day, minutes) =>
            clear({ duration: minutes * MIN, timestamp: new Date(day * 86_400_000).toISOString() });
        // Two slow clears before the reset, three fast ones after it
        world.runs = [at(1, 60), at(2, 60), at(5, 10), at(6, 10), at(7, 10)];
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~2h 00m 00s)');
        world.baselines = { 'Friend,Marketcow::Pirate Cove': 3 * 86_400_000 };
        await draw();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~40m 00s)');
        expect(titleOf('#mwi-dt-header-keys-runway')).toContain('last 3 clears');
    });

    test('the average window limits the clears the runway averages, and a changed window redraws it', async () => {
        const at = (day, minutes) =>
            clear({ duration: minutes * MIN, timestamp: new Date(day * 86_400_000).toISOString() });
        world.runs = [at(1, 60), at(2, 60), at(5, 10), at(6, 10), at(7, 10)];
        world.currentRun = run({ keyCountsMap: team });
        world.settings.dungeonTrackerAverageWindow = 3;
        await ui.update(world.currentRun);
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~40m 00s)');

        // Window widened: the setting listener rebuilds the cache without a completion
        world.settings.dungeonTrackerAverageWindow = 0;
        for (const cb of configListeners.dungeonTrackerAverageWindow || []) await cb();
        expect(text('#mwi-dt-header-keys-runway')).toBe('(~2h 00m 00s)');
    });

    test('cleanup drops the cached clears', async () => {
        world.runs = [clear(), clear(), clear()];
        await draw();
        expect(ui.keyRunwayClears).not.toBeNull();
        ui.cleanup();
        expect(ui.keyRunwayClears).toBeNull();
    });
});

describe('the header counts the run on screen, not every dungeon', () => {
    const MIN = 60_000;
    let n = 0;
    /** A stored clear; later calls are more recent. */
    const stored = (dungeonName, tier, minutes, extra = {}) => ({
        dungeonName,
        tier,
        teamKey: 'Marketcow',
        duration: minutes * MIN,
        timestamp: new Date(Date.UTC(2026, 0, 1) + ++n * 3_600_000).toISOString(),
        ...extra,
    });

    beforeEach(() => {
        n = 0;
        world.me = true;
        // The filters sit on 'All', as after a hand pick of All
        ui.state.filterDungeon = 'all';
        ui.state.filterTier = 'all';
        ui.state.filterTeam = 'all';
    });

    const header = () => ({
        last: text('#mwi-dt-header-last'),
        avg: text('#mwi-dt-header-avg'),
        runs: text('#mwi-dt-header-runs'),
    });

    // Three dungeons, two Pirate Cove tiers, and two runs that are someone else's
    const history = () => [
        stored('Pirate Cove', 0, 20),
        stored('Pirate Cove', 0, 22),
        stored('Pirate Cove', 1, 40),
        stored('Chimerical Den', 0, 5),
        stored('Chimerical Den', 0, 5),
        stored('Sinister Circus', 2, 10),
        stored('Pirate Cove', 0, 3, { mine: false }),
        stored('Pirate Cove', 0, 99, { teamKey: 'Other', mine: false }),
    ];

    test('a live run reads its own dungeon and tier with every filter on All', async () => {
        world.runs = history();
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);

        // T0 Pirate Cove, mine: 20 and 22 -> last 22:00, avg 21:00, 2 runs
        expect(header()).toEqual({ last: '22:00', avg: '21:00', runs: '2' });
        expect(text('#mwi-dt-avg-time')).toBe('21:00');
        expect(text('#mwi-dt-last-time')).toBe('22:00');
        expect(text('#mwi-dt-fastest-time')).toBe('20:00');
        expect(text('#mwi-dt-slowest-time')).toBe('22:00');
        expect(titleOf('#mwi-dt-header-stats')).toBe('Pirate Cove T0, your runs');
    });

    test('the other tier of the same dungeon reads its own figures', async () => {
        world.runs = history();
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 1 }), true);
        expect(header()).toEqual({ last: '40:00', avg: '40:00', runs: '1' });
    });

    test('a dungeon and tier with no prior runs shows blanks, not another dungeon', async () => {
        world.runs = history();
        await ui.update(run({ dungeonName: 'Sinister Circus', tier: 5 }), true);
        expect(header()).toEqual({ last: '--:--', avg: '--:--', runs: '0' });
        expect(text('#mwi-dt-fastest-time')).toBe('--:--');
    });

    test('a Team filter does not narrow the live run figures', async () => {
        world.runs = history();
        ui.state.filterTeam = 'Other';
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);
        expect(header().runs).toBe('2');
    });

    test('a manual pick of another dungeon does not move the header off the live run', async () => {
        world.runs = history();
        ui.state.filterDungeon = 'Chimerical Den';
        ui.state.isDungeonFilterManual = true;
        try {
            await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);
            expect(header()).toEqual({ last: '22:00', avg: '21:00', runs: '2' });
        } finally {
            ui.state.isDungeonFilterManual = false;
        }
    });

    test('a dungeon whose stored runs are all untiered is read untiered, as the pace chip does', async () => {
        world.runs = [
            stored('Chimerical Den', null, 6),
            stored('Chimerical Den', null, 8),
            stored('Pirate Cove', 0, 20),
        ];
        await ui.update(run({ dungeonName: 'Chimerical Den', tier: 3 }), true);
        expect(header()).toEqual({ last: '08:00', avg: '07:00', runs: '2' });
    });

    test('an untiered run of a tiered dungeon is left out of a tier figures', async () => {
        world.runs = [stored('Pirate Cove', null, 90), stored('Pirate Cove', 0, 20)];
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);
        expect(header()).toEqual({ last: '20:00', avg: '20:00', runs: '1' });
    });

    test('the average window applies to Avg Run, the run count does not', async () => {
        world.settings.dungeonTrackerAverageWindow = 2;
        world.runs = [
            stored('Pirate Cove', 0, 40),
            stored('Pirate Cove', 0, 20),
            stored('Pirate Cove', 0, 22),
            stored('Chimerical Den', 0, 1),
        ];
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);
        expect(header()).toEqual({ last: '22:00', avg: '21:00', runs: '3' });
    });

    test('between runs the header keeps the dungeon and tier just run', async () => {
        world.runs = history();
        world.pending = { dungeonName: 'Pirate Cove', tier: 0, pending: true, betweenRuns: true };
        ui.dungeonUpdateHandler(null, null);
        await vi.waitFor(() => expect(header().runs).toBe('2'));
        expect(header()).toEqual({ last: '22:00', avg: '21:00', runs: '2' });
    });

    test('with no live or pending run the filters decide, and the tooltip is cleared', async () => {
        world.runs = history();
        await ui.update(run({ dungeonName: 'Pirate Cove', tier: 0 }), true);
        expect(titleOf('#mwi-dt-header-stats')).not.toBe('');

        ui.state.filterDungeon = 'Chimerical Den';
        await ui.drawHistoryStats(captureOwner(ui), { id: 'market123', name: 'Marketcow' }, null);
        expect(header()).toEqual({ last: '05:00', avg: '05:00', runs: '2' });
        expect(titleOf('#mwi-dt-header-stats')).toBe('');
    });
});

describe('header controls under a finger', () => {
    test('reset position and collapse are at least 28px each way', () => {
        vi.stubGlobal('matchMedia', (query) => ({ matches: query === '(pointer: coarse)' }));
        ui.container?.remove();
        ui.createUI();
        for (const id of ['mwi-dt-reset-position-btn', 'mwi-dt-collapse-btn']) {
            const button = ui.container.querySelector(`#${id}`);
            expect([button.style.minWidth, button.style.minHeight]).toEqual(['28px', '28px']);
        }
        expect(ui.container.querySelector('#mwi-dt-collapse-btn').parentElement.style.gap).toBe('2px');
        vi.unstubAllGlobals();
    });
});
