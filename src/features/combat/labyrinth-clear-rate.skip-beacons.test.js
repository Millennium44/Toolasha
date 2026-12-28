/** @vitest-environment happy-dom */

/**
 * Skip beacons: with the option on and a ledger that says the floor usually needs few shrouds, Next walks and
 * shrouds only when blocked, and goes back to beacons (for the rest of the floor) when the history, the count, the
 * stock or the map says so. With the option off nothing changes.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

/** Gear the mocked loadoutSnapshot reports; mutated in place (see setGear) so
 *  every holder of the mocked default export sees updates */
const gear = vi.hoisted(() => ({ snapshots: {}, ready: true, waiters: [], listeners: [] }));

/** Guild shrine data the mocked adapter and data manager report */
const shrines = vi.hoisted(() => ({ detailMap: {}, owned: {} }));
/** The labyrinth monster list the adapter reports; empty means "unreadable" to the fingerprint */
const labMonsters = vi.hoisted(() => ({ list: [] }));

/** Community buff levels the mocked data manager reports, by buff hrid */
const community = vi.hoisted(() => ({ levels: {} }));
const ownedTalismans = vi.hoisted(() => ({ list: [], slotted: [] }));

/** Backing store for the mocked storage module: `${storeName}:${key}` -> value */
const db = vi.hoisted(() => ({ map: new Map(), unavailable: false, hold: null }));

/** The mocked inventory the supply reader sees */
const bag = vi.hoisted(() => ({ items: null }));

/** What the mocked marketplace client knows */
const market = vi.hoisted(() => ({ loaded: false, prices: {} }));

/** The gear the mocked data manager reports as worn: slot hrid -> character item */
const worn = vi.hoisted(() => ({ map: new Map() }));

/** Callbacks registered through the mocked config.onSettingChange */
const settingWatchers = vi.hoisted(() => []);

/** Backing store for the mocked config's settings */
const settings = vi.hoisted(() => ({ map: new Map() }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: vi.fn(() => true),
        setSetting: vi.fn(),
        // Records each watcher so a test can fire a setting change; returns its unsubscribe
        onSettingChange: vi.fn((key, cb) => {
            settingWatchers.push({ key, cb });
            return () => {
                const i = settingWatchers.findIndex((w) => w.cb === cb);
                if (i >= 0) settingWatchers.splice(i, 1);
            };
        }),
        getSettingValue: (key, fallback) => (settings.map.has(key) ? settings.map.get(key) : fallback),
        setSettingValue: (key, value) => settings.map.set(key, value),
        Z_NOTIFICATION: 10500,
        Z_FLOATING_PANEL: 10100,
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: vi.fn(),
        register: vi.fn(),
        // Mirrors the real DOMObserver.onReady in its already-attached steady state
        onReady: vi.fn((name, callback) => {
            callback();
            return () => {};
        }),
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        on: vi.fn(),
        off: vi.fn(),
        getCurrentCharacterId: vi.fn(() => 'me'),
        getCurrentCharacterGameMode: vi.fn(() => 'standard'),
        getSkills: vi.fn(() => []),
        getInitClientData: vi.fn(() => null),
        // The community buff levels the server is running, which the skilling
        // metrics and the combat experience award both read live
        getCommunityBuffLevel: (hrid) => community.levels[hrid] || 0,
        getCharacterTalismans: () => ownedTalismans.list,
        getSlottedTalismans: () => ownedTalismans.slotted,
        getCharacterGuildBuffLevel: (hrid) => shrines.owned[hrid] || 0,
        getInventory: () => bag.items,
        getEquipment: () => new Map(worn.map),
        characterData: null,
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({
    seedSimPriceCache: (cache) => cache,

    buildPlayerDTO: vi.fn(),
    buildGameDataPayload: vi.fn(),
    applyLoadoutSnapshotToDTO: vi.fn(),
    getLabyrinthMonsters: () => labMonsters.list,
    getCommunityBuffs: () => ({ mooPass: false, comExp: 0, comDrop: 0 }),
    getGuildBuffDetailMap: () => shrines.detailMap,
    applyGuildBuffLevel: (buffs, detail, level) => [
        ...buffs.filter((b) => b.typeHrid !== detail.buffs[0].typeHrid),
        { typeHrid: detail.buffs[0].typeHrid, flatBoost: detail.buffs[0].flatBoost * level, ratioBoost: 0 },
    ],
}));
/** Records worker-level cancellation, which is what a Cancel press has to reach */
// Wrapped, not replaced: the real panel still runs, the spy only records the call
const distributionSpy = vi.hoisted(() => ({ refresh: null }));
vi.mock('./labyrinth-room-distribution.js', async (importOriginal) => {
    const actual = await importOriginal();
    distributionSpy.refresh = vi.fn(actual.refreshRoomDistribution);
    return { ...actual, refreshRoomDistribution: distributionSpy.refresh };
});

/** Whether a labyrinth action is the one running; the descent step reads it */
const activity = vi.hoisted(() => ({ running: false }));
vi.mock('./labyrinth-activity.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isLabyrinthFightActive: () => activity.running,
}));

const cancelSpy = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../combat-sim/combat-sim-runner.js', () => ({
    getMaxWorkers: vi.fn(() => 1),
    runLabyrinthSimulation: vi.fn(),
    runBlindBuffProbe: vi.fn(),
    runPlayerStatProbe: vi.fn(),
    cancelSimulation: cancelSpy.fn,
}));
// The supply planner asks the market what a missing shroud would cost. Importing
// the real client drags in the socket connection state, which is a lot of
// machinery for a note that these suites never assert on.
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => market.loaded, getPrice: (hrid) => market.prices[hrid] || null },
}));
// snapshots/resolveEquipment back the persisted-combat-cache gear fingerprint below;
// the rest of this file never touches loadout-snapshot, so {} was enough before it
// The test server reads as having talismans even without the table; a test flips this
const server = vi.hoisted(() => ({ test: true }));
vi.mock('../../utils/game-server.js', async (importOriginal) => ({
    ...(await importOriginal()),
    isTestServer: () => server.test,
}));
vi.mock('./loadout-snapshot.js', () => ({
    default: {
        snapshots: gear.snapshots,
        // The store's load state, which the DTO builder and the cold-start
        // cache seeding both gate on — `gear.ready` is flipped per test
        get snapshotsReady() {
            return gear.ready;
        },
        whenReady: () => (gear.ready ? Promise.resolve(true) : new Promise((resolve) => gear.waiters.push(resolve))),
        onUpdate: (fn) => gear.listeners.push(fn),
        offUpdate: (fn) => {
            gear.listeners = gear.listeners.filter((l) => l !== fn);
        },
        resolveEquipment: (snapshot) => snapshot?.equipment || [],
        // The loadout's own equipment Map, which carries the loadout's talisman bonuses; a test hands one over
        equipmentMapOf: (snapshot) => snapshot?.equipmentMap ?? new Map(),
    },
}));
// The persisted-combat-cache suite drives this store directly; every other
// suite in this file is pure math and never touches it
const dbGet = async (key, storeName = 'settings', defaultValue = null) => {
    const stored = db.map.get(`${storeName}:${key}`);
    return stored === undefined || stored === null ? defaultValue : stored;
};
const dbSet = async (key, value, storeName = 'settings') => {
    if (db.unavailable) return false;
    db.map.set(`${storeName}:${key}`, value);
    return true;
};
/** The probe the persisted-record discipline reads through: null when storage cannot be read */
const dbTryGet = async (key, storeName = 'settings') => {
    // A read left open, so a test can land a character switch inside one
    if (db.hold) await db.hold;
    if (db.unavailable) return null;
    const stored = db.map.get(`${storeName}:${key}`);
    return stored === undefined || stored === null
        ? { found: false, value: null }
        : { found: true, value: structuredClone(stored) };
};

vi.mock('../../core/storage.js', () => ({
    default: {
        get: dbGet,
        getJSON: dbGet,
        tryGet: dbTryGet,
        set: dbSet,
        setJSON: dbSet,
        delete: async (key, storeName = 'settings') => db.map.delete(`${storeName}:${key}`),
        getAllKeys: async () => [],
    },
}));

const { default: labyrinthClearRate } = await import('./labyrinth-clear-rate.js');
const { default: dataManager } = await import('../../core/data-manager.js');
const { resetPanelCache } = await import('./labyrinth-path-stepper.js');
const { default: config } = await import('../../core/config.js');
const { setLiveFloor, clearLiveFloor, setLedgerRecording } = await import('./labyrinth-live-floor.js');

const SIDE = 4; // floor 1 is a 4 x 4 grid
const shown = (over = {}) => ({ roomType: '/labyrinth_room_types/combat', ...over });

const RUN = '2026-12-01T00:00:00.000Z';
const STAMP = String(Date.parse(RUN));
const LEDGER_KEY = 'labyrinth:labyrinthRunLedger_me';
const whole = (shrouds, beacons = 0) => ({ shrouds, beacons, spent: { shroud: 0, beacon: 0 }, partial: false });
/** Ledger records with one whole floor 1 each, newest first */
const runsOf = (...shroudsAtFloor1) =>
    shroudsAtFloor1.map((n, i) => ({ key: String(1000 - i), endedAt: 1000 - i, floors: { 1: whole(n) } }));

describe('Next skips beacons on a floor that usually needs few shrouds', () => {
    let lab;
    let gamePanel;
    let pressed;

    const mountPanel = () => {
        let rootEl = document.getElementById('root');
        if (!rootEl) {
            rootEl = document.createElement('div');
            rootEl.id = 'root';
            document.body.appendChild(rootEl);
        }
        gamePanel = {
            handleRoomClick() {},
            state: { supplyMode: null },
            props: { characterLabyrinth: lab, updateLabyrinthPathHandler: () => {} },
        };
        rootEl._reactRootContainer = {
            current: { stateNode: null, sibling: null, child: { stateNode: gamePanel, child: null, sibling: null } },
        };
        resetPanelCache();
    };

    /** Floor 1: entrance and room 1 cleared; rooms 2 and 3 of the top row, and 6 and 7, hidden */
    const freshFloor = () => {
        lab = {
            currentFloor: 1,
            startedAt: RUN,
            beaconCount: 4,
            shroudCount: 5,
            pathData: '[]',
            roomData: [
                [shown({ isCleared: true }), shown({ isCleared: true }), null, null],
                [shown(), shown(), null, null],
                [shown(), shown(), shown(), shown()],
                [shown(), shown(), shown(), shown()],
            ],
        };
        mountPanel();
        Object.assign(labyrinthClearRate, {
            roomData: lab.roomData,
            currentFloor: 1,
            _beaconPlanCells: null,
            _beaconStepPlan: null,
            _revealBeaconPlan: null,
            _exitBeaconsTried: null,
            _exitStage: null,
            _skipHistory: null,
            _skipHistoryLoading: null,
            _skipLatch: null,
            pathCalcRunning: false,
            tileCalcRunning: false,
            autoPathTimer: null,
            autoTileTimer: null,
            _pathQueued: false,
            _pathRunId: 0,
        });
        // Route 1 -> 2 -> 3 -> 7
        labyrinthClearRate.storeShroudStepPlan(SIDE, [], [1, 2, 3, 7]);
        labyrinthClearRate._shroudStepPlan.drawnForSkip = false;
        labyrinthClearRate._shroudStepPlan.unknownIdx = new Set();
    };
    /** The route as Path draws it once skipping is on: hidden rooms counted as clearable */
    const drawnForSkip = (targets = []) => {
        labyrinthClearRate.storeShroudStepPlan(SIDE, targets, [1, 2, 3, 7]);
        Object.assign(labyrinthClearRate._shroudStepPlan, { drawnForSkip: true, unknownIdx: new Set() });
    };
    /** What the re-draw after a fallback does: the route drawn with the player's own ? choice */
    const redrawn = () => {
        labyrinthClearRate._shroudStepPlan.drawnForSkip = false;
    };

    const reveal = (...idxs) => {
        for (const idx of idxs) lab.roomData[Math.floor(idx / SIDE)][idx % SIDE] = shown();
    };
    const clear = (...idxs) => {
        for (const idx of idxs) lab.roomData[Math.floor(idx / SIDE)][idx % SIDE] = shown({ isCleared: true });
    };
    const live = (over = {}) =>
        setLiveFloor({ characterId: 'me', runKey: STAMP, floor: 1, shrouds: 0, beacons: 0, partial: false, ...over });
    const history = async (runs) => {
        db.map.set(LEDGER_KEY, runs);
        labyrinthClearRate._skipHistory = null;
        labyrinthClearRate.skipDecision();
        await vi.waitFor(() => expect(labyrinthClearRate._skipHistory?.runs).toEqual(runs));
    };
    const next = () => labyrinthClearRate.describeNextStep();
    const SKIP_HISTORY = () => runsOf(1, 2, 1, 2, 1);

    const fakePress = () => {
        const stepper = labyrinthClearRate.getStepper();
        pressed = [];
        stepper.press = vi.fn(async (kind, options) => {
            pressed.push(kind);
            const step = stepper.describe(kind, options);
            if (kind === 'route' && step.action === 'path') {
                const queued = JSON.parse(lab.pathData);
                lab.pathData = JSON.stringify([...queued, { x: step.x, y: step.y }]);
            }
        });
    };

    beforeEach(() => {
        settings.map.clear();
        setLedgerRecording(true);
        settings.map.set('labyrinthSkipBeacons', true);
        settings.map.set('labyrinthSkipBeaconsMax', 2);
        db.map.clear();
        freshFloor();
        fakePress();
        live();
        vi.spyOn(labyrinthClearRate, 'runPathCalculation').mockImplementation(async () => {});
        vi.spyOn(labyrinthClearRate, 'runBeaconCalculation').mockImplementation(() => {});
        vi.spyOn(labyrinthClearRate, 'getSupplyCounts').mockReturnValue({ known: true, shroud: 5, beacon: 4 });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        config.getSetting.mockImplementation(() => true);
        dataManager.getCurrentCharacterId.mockReturnValue('me');
        labyrinthClearRate._stepper?.dispose();
        labyrinthClearRate._stepper = null;
        labyrinthClearRate._shroudStepPlan = null;
        labyrinthClearRate._beaconPlanCells = null;
        clearLiveFloor();
        setLedgerRecording(false);
        document.getElementById('root')?.remove();
        document.body.innerHTML = '';
    });

    test('option off: the same decisions as before, nothing read, even with a history that says skip', async () => {
        settings.map.set('labyrinthSkipBeacons', false);
        db.map.set(LEDGER_KEY, SKIP_HISTORY());
        labyrinthClearRate._shroudStepPlan.drawnForSkip = undefined;
        // route crosses hidden rooms: the beacon stage plans first, exactly as without this feature
        expect(next()).toMatchObject({ kind: 'plan-beacons', stage: 'exit-beacons', label: 'Next ▸ beacons' });
        expect(next().reason).not.toContain('skipping');
        expect(labyrinthClearRate.skipDecision()).toEqual({ mode: 'off' });
        expect(labyrinthClearRate._skipHistoryLoading).toBeNull();
        await labyrinthClearRate.pressNextStep();
        expect(labyrinthClearRate.runBeaconCalculation).toHaveBeenCalledTimes(1);
    });

    test('history says skip: no beacon stage, the revealed route room is queued, and the hover says why', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2);
        const step = next();
        expect(step).toMatchObject({ kind: 'route', action: 'path', label: 'Next ▸ queue 3,1' });
        expect(step.reason).toContain('Skipping beacons: floor 1 usually takes 1.4 shrouds (5 floors)');
        await labyrinthClearRate.pressNextStep();
        expect(pressed).toEqual(['route']);
        expect(labyrinthClearRate.runBeaconCalculation).not.toHaveBeenCalled();
    });

    test('nothing revealed to queue yet: Next waits while a queued room can still reveal it', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2);
        await labyrinthClearRate.pressNextStep();
        // room 2 is queued, room 3 is hidden
        const step = next();
        expect(step).toMatchObject({ kind: null, action: 'none', code: 'wait-reveal', label: 'Next ▸ wait for 4,1' });
        expect(step.reason).toContain('Skipping beacons');
        // The queue empties after each room in this mode, so the run stands still until Start is pressed
        expect(step.reason).toContain("Press the game's Start if the run is standing still.");
        clear(2);
        reveal(3);
        lab.pathData = '[]';
        expect(next()).toMatchObject({ kind: 'route', label: 'Next ▸ queue 4,1' });
    });

    test('a hidden next room with nothing queued and nothing running falls back to beacons, for the floor', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        // room 2 hidden, path empty, no fight: the route is drawn again for beacons first, then beacons
        const step = next();
        expect(step).toMatchObject({ kind: null, code: 'stale' });
        expect(step.reason).toContain('Back to beacons: room 3,1 is not revealed');
        redrawn();
        expect(next()).toMatchObject({ kind: 'plan-beacons' });
        // latched: even once the room is revealed, Next does not go back to skipping on this floor
        reveal(2);
        expect(labyrinthClearRate.skipDecision()).toMatchObject({ mode: 'beacons', code: 'stuck' });
        expect(next().kind).not.toBe('route');
    });

    test('too little history: the usual behavior, and the hover says how many floors are missing', async () => {
        await history(runsOf(1, 1));
        reveal(2);
        const step = next();
        expect(step).toMatchObject({ kind: 'plan-beacons' });
        expect(step.reason).toContain('only 2 whole floors recorded at floor 1, 3 needed');
        await history([]);
        expect(next().reason).toContain('no whole floors recorded at floor 1 yet');
    });

    test('history over the limit: beacons, with the figure in the hover', async () => {
        await history(runsOf(4, 3, 5));
        reveal(2);
        const step = next();
        expect(step.kind).toBe('plan-beacons');
        expect(step.reason).toContain('floor 1 usually takes 4.0 shrouds (3 floors), more than your limit of 2');
    });

    test('a different floor number has its own history', async () => {
        await history(SKIP_HISTORY());
        lab.currentFloor = 2;
        labyrinthClearRate.currentFloor = 2;
        live({ floor: 2 });
        labyrinthClearRate.storeShroudStepPlan(SIDE, [], [1, 2, 3, 7]);
        expect(next().reason).toContain('no whole floors recorded at floor 2 yet');
    });

    test('the floor passes the limit: back to beacons, and it holds for the rest of the floor', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2);
        expect(next().kind).toBe('route');
        live({ shrouds: 3 });
        expect(next().code).toBe('stale');
        redrawn();
        const step = next();
        expect(step.kind).toBe('plan-beacons');
        expect(step.reason).toContain('Back to beacons: this floor has used 3 shrouds, more than your limit of 2');
        // the count cannot go back down, but nothing else may un-latch it either
        live({ shrouds: 0 });
        expect(next().kind).toBe('plan-beacons');
        expect(labyrinthClearRate.skipDecision()).toMatchObject({ mode: 'beacons', latch: true, code: 'count' });
    });

    test('shrouds held fewer than the limit leaves: back to beacons, latched even if more are bought', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 1, beacon: 4 });
        live({ shrouds: 0 });
        expect(next().reason).toContain('Back to beacons: 1 shroud held, fewer than the 2 this floor may still need');
        labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 9, beacon: 4 });
        expect(next().kind).toBe('plan-beacons');
    });

    test('one shroud used, one held, limit 2: enough, still skipping', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2);
        labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 1, beacon: 4 });
        live({ shrouds: 1 });
        expect(next().kind).toBe('route');
    });

    test('an unknown shroud count is not read as enough', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: false, beacon: 4 });
        expect(next().kind).toBe('plan-beacons');
        expect(labyrinthClearRate.skipDecision().latch).toBe(false);
    });

    test('a floor joined part-way, or one the ledger is not following, is not skipped', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        clearLiveFloor();
        expect(next().reason).toContain('waiting for the run ledger to see this floor');
        expect(next().kind).toBe('plan-beacons');
        live({ partial: true });
        expect(next().reason).toContain('joined part-way');
        expect(labyrinthClearRate.skipDecision()).toMatchObject({ code: 'unwatched', latch: true });
    });

    test('ledger switched off: beacons, and the hover says to turn it on', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        config.getSetting.mockImplementation((key) => key !== 'labyrinthRunLedger');
        const step = next();
        expect(step.kind).toBe('plan-beacons');
        expect(step.reason).toContain('needs the run ledger, which is switched off');
    });

    test('the next room needs a shroud: shrouded while within the limit, beacons once the floor has used it up', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        drawnForSkip([2]);
        live({ shrouds: 1 });
        const step = next();
        expect(step).toMatchObject({ kind: 'shroud', action: 'use', label: 'Next ▸ shroud 3,1' });
        // the limit reached: the next shroud would pass it, so beacons take over for the floor
        live({ shrouds: 2 });
        expect(next().code).toBe('stale');
        redrawn();
        const fallback = next();
        expect(fallback.kind).toBe('plan-beacons');
        expect(fallback.reason).toContain('has used 2 shrouds, your limit, and room 3,1 needs another');
        live({ shrouds: 0 });
        expect(next().kind).toBe('plan-beacons');
    });

    test('a shroud room that is not revealed needs a beacon: fall back, never wait on it', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip([2]);
        const step = next();
        expect(step.reason).toContain('Back to beacons: room 3,1 needs a shroud but is not revealed');
        expect(step.kind).not.toBe('route');
    });

    test('the game path is full: Next says so, no beacon, no shroud', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2, 3, 7);
        lab.pathData = JSON.stringify([
            { x: 0, y: 2 },
            { x: 1, y: 2 },
            { x: 2, y: 2 },
        ]);
        const step = next();
        expect(step).toMatchObject({ kind: null, code: 'cap' });
        expect(step.reason).toContain('Skipping beacons');
    });

    test('a route room that was hidden when the route was drawn is drawn again before it is queued', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        labyrinthClearRate._shroudStepPlan.unknownIdx = new Set([2, 3, 7]);
        reveal(2);
        const step = next();
        expect(step).toMatchObject({ kind: null, code: 'stale', label: 'Next ▸ path' });
        await labyrinthClearRate.pressNextStep();
        expect(labyrinthClearRate.runPathCalculation).toHaveBeenCalledTimes(1);
        expect(pressed).toEqual([]);
    });

    test('the exit is queued unseen: the last room is always the flag, so no wait and no beacon for it', async () => {
        await history(SKIP_HISTORY());
        const toExit = () => {
            labyrinthClearRate.storeShroudStepPlan(SIDE, [], [1, 2, 3, 7, 11, 15], 15);
            Object.assign(labyrinthClearRate._shroudStepPlan, { drawnForSkip: true, unknownIdx: new Set() });
        };
        clear(2, 3, 7, 11);
        lab.roomData[3][3] = null;
        toExit();
        expect(next()).toMatchObject({ kind: 'route', action: 'path', idx: 15, label: 'Next ▸ queue 4,4' });
        expect(labyrinthClearRate._skipLatch).toBeNull();
        // The same with the room before it still queued
        lab.roomData[2][3] = shown();
        lab.pathData = '[{"x":3,"y":2}]';
        toExit();
        expect(next()).toMatchObject({ kind: 'route', idx: 15 });
        // Any other room nobody has seen still falls back to beacons
        lab.pathData = '[]';
        lab.roomData[2][3] = null;
        toExit();
        next();
        expect(labyrinthClearRate._skipLatch?.verdict.code).toBe('stuck');
    });

    test('a route drawn for the other posture is drawn again: when skipping starts, and after a fallback', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        expect(next()).toMatchObject({ kind: null, code: 'stale' });
        drawnForSkip();
        expect(next().kind).toBe('route');
        // after the fallback the route drawn for skipping is stale for the normal posture
        live({ shrouds: 3 });
        expect(next()).toMatchObject({ kind: null, code: 'stale' });
        // with the player's ? set to Clear, the posture makes no difference
        settings.map.set('labyrinthPathUnknownMode', 'clearable');
        expect(next().kind).toBe('plan-beacons');
    });

    test('a new run on the same floor number decides afresh; the old run latch does not carry over', async () => {
        await history(SKIP_HISTORY());
        reveal(2);
        live({ shrouds: 3 });
        expect(next().kind).toBe('plan-beacons');
        drawnForSkip();
        lab.startedAt = '2026-12-02T00:00:00.000Z';
        const stamp = String(Date.parse(lab.startedAt));
        db.map.set(LEDGER_KEY, SKIP_HISTORY());
        setLiveFloor({ characterId: 'me', runKey: stamp, floor: 1, shrouds: 0, beacons: 0, partial: false });
        labyrinthClearRate.skipDecision();
        await vi.waitFor(() => expect(labyrinthClearRate._skipHistory?.run).toBe(stamp));
        expect(next().kind).toBe('route');
        expect(labyrinthClearRate.skipDecision().mode).toBe('skip');
    });

    test('run ended (an empty grid): nothing is judged and nothing is latched', async () => {
        await history(SKIP_HISTORY());
        lab.roomData = [];
        lab.isActive = false;
        expect(next().reason).not.toContain('Back to beacons');
        expect(labyrinthClearRate._skipLatch).toBeNull();
    });

    test('a character switch while the history was loading drops the result', async () => {
        let release;
        db.hold = new Promise((resolve) => (release = resolve));
        db.map.set(LEDGER_KEY, SKIP_HISTORY());
        labyrinthClearRate.skipDecision();
        dataManager.getCurrentCharacterId.mockReturnValue('other');
        release();
        db.hold = null;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(labyrinthClearRate._skipHistory).toBeNull();
    });

    test('Path under skip counts hidden rooms as clearable and leaves the saved setting alone', async () => {
        vi.restoreAllMocks();
        vi.spyOn(labyrinthClearRate, 'getSupplyCounts').mockReturnValue({
            known: true,
            shroud: 5,
            beacon: 4,
            torch: 99,
        });
        await history(SKIP_HISTORY());
        const grid = document.createElement('div');
        for (let i = 0; i < SIDE * SIDE; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            grid.appendChild(cell);
        }
        const status = document.createElement('span');
        status.className = 'mwi-labyrinth-tile-controls-status';
        document.body.append(grid, status);
        lab.roomData = Array.from({ length: SIDE }, () => new Array(SIDE).fill(null));
        mountPanel();
        labyrinthClearRate.roomData = lab.roomData;
        await labyrinthClearRate.runPathCalculation();
        expect(status.textContent).toContain('skipping beacons: unrevealed rooms counted as clearable');
        expect(labyrinthClearRate._shroudStepPlan.drawnForSkip).toBe(true);
        expect(labyrinthClearRate._shroudStepPlan.targets).toHaveLength(0);
        expect(settings.map.has('labyrinthPathUnknownMode')).toBe(false);
        // the same press with the option off draws every unseen room as a shroud, as before
        settings.map.set('labyrinthSkipBeacons', false);
        await labyrinthClearRate.runPathCalculation();
        expect(status.textContent).not.toContain('skipping beacons');
        expect(labyrinthClearRate._shroudStepPlan.targets.length).toBeGreaterThan(0);
        expect(labyrinthClearRate._shroudStepPlan.drawnForSkip).toBe(false);
    });

    test('Next never presses on its own, and one press is at most one action', async () => {
        await history(SKIP_HISTORY());
        drawnForSkip();
        reveal(2, 3);
        next();
        next();
        expect(pressed).toEqual([]);
        await labyrinthClearRate.pressNextStep();
        expect(pressed).toEqual(['route']);
    });

    test('a failed history read says so, is not an empty history, and is tried again on the next press only', async () => {
        db.map.set(LEDGER_KEY, SKIP_HISTORY());
        db.unavailable = true;
        labyrinthClearRate.skipDecision();
        await vi.waitFor(() => expect(labyrinthClearRate._skipHistoryFailed).toBeTruthy());
        expect(next().reason).toContain('could not be read');
        // no loop: describing again does not start another read
        const tries = vi.spyOn(labyrinthClearRate, 'loadSkipHistory');
        next();
        next();
        expect(tries).not.toHaveBeenCalled();
        db.unavailable = false;
        await labyrinthClearRate.pressNextStep();
        await vi.waitFor(() => expect(labyrinthClearRate._skipHistory?.runs).toHaveLength(5));
        expect(labyrinthClearRate._skipHistoryFailed).toBeNull();
    });

    test('the option does nothing while the step buttons are off', async () => {
        await history(SKIP_HISTORY());
        config.getSetting.mockImplementation((key) => key !== 'labyrinthPathStepper');
        expect(labyrinthClearRate.skipDecision()).toEqual({ mode: 'off' });
    });

    test('changing N, or switching the option off and on, clears the latch unless the floor already used more', async () => {
        await history(SKIP_HISTORY());
        live({ shrouds: 3 });
        expect(labyrinthClearRate.skipDecision()).toMatchObject({ code: 'count', latch: true });
        // N raised past what the floor used: skipping can resume
        settings.map.set('labyrinthSkipBeaconsMax', 4);
        labyrinthClearRate.resetSkipLatch();
        expect(labyrinthClearRate.skipDecision().mode).toBe('skip');
        // N lowered below what the floor used: it latches again at once
        settings.map.set('labyrinthSkipBeaconsMax', 2);
        labyrinthClearRate.resetSkipLatch();
        expect(labyrinthClearRate.skipDecision()).toMatchObject({ code: 'count', latch: true });
    });

    test('a switched-on ledger that is not recording says to reload instead of waiting', async () => {
        await history(SKIP_HISTORY());
        setLedgerRecording(false);
        clearLiveFloor();
        expect(next().reason).toContain('Reload the page');
    });

    test('Path under skip keeps the player choice for revealed rooms the sims could not judge', () => {
        const flat = [null, shown({ monsterHrid: '/monsters/x', recommendedLevel: 30 }), null, null];
        const { tiles } = labyrinthClearRate.buildPathTiles(flat, {
            threshold: 0.7,
            unknownMode: 'clearable',
            unjudgedMode: 'shroud',
            chanceOf: () => null,
        });
        expect(tiles[1].unjudged).toBe(true);
        expect(tiles[1].needsShroud).toBe(true);
        expect(tiles[2].needsShroud).toBe(false);
    });

    describe('the beacon count starts at the usual on this floor', () => {
        const usualRuns = (...counts) =>
            counts.map((n, i) => ({
                key: String(1000 - i),
                endedAt: 1000 - i,
                floor: 3,
                left: { beacon: 5 },
                floors: { 1: whole(0, n) },
            }));
        const field = () => document.querySelector('.mwi-labyrinth-tile-controls-beacon-count');
        const read = async (runs) => {
            db.map.set(LEDGER_KEY, runs);
            labyrinthClearRate.resetBeaconCountToAuto();
            await vi.waitFor(() => expect(labyrinthClearRate._skipHistory?.runs).toEqual(runs));
        };
        /** The count the planner is asked for on a Beacons press */
        const asked = () => {
            labyrinthClearRate.runBeaconCalculation();
            return field().value;
        };

        beforeEach(() => {
            settings.map.set('labyrinthSkipBeacons', false);
            settings.map.set('labyrinthBeaconCount', 0);
            labyrinthClearRate.runBeaconCalculation.mockRestore();
            labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 5, beacon: 8 });
            vi.spyOn(labyrinthClearRate, 'findRoomGridCells').mockImplementation(() =>
                Array.from({ length: SIDE * SIDE }, () => document.createElement('div'))
            );
            const input = document.createElement('input');
            input.className = 'mwi-labyrinth-tile-controls-beacon-count';
            input.value = '0';
            document.body.appendChild(input);
            labyrinthClearRate._beaconMinChosen = null;
            labyrinthClearRate._stagedBeaconPlan = null;
            labyrinthClearRate._runStamp = null;
        });
        afterEach(() => field()?.remove());

        test('the field shows the usual and says where it is from; the setting stays 0', async () => {
            await read(usualRuns(5, 5, 6, 4, 5));
            expect(field().value).toBe('5');
            expect(field().title).toContain('Your usual on this floor: 5, from 5 runs');
            expect(asked()).toBe('5');
            expect(settings.map.get('labyrinthBeaconCount')).toBe(0);
        });

        test('too few runs: automatic, as before', async () => {
            await read(usualRuns(5, 5));
            expect(field().value).toBe('0');
        });

        test('never more than held', async () => {
            labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 5, beacon: 2 });
            await read(usualRuns(5, 5, 5));
            expect(field().value).toBe('2');
            expect(field().title).toContain('all you have');
            expect(asked()).toBe('2');
            expect(settings.map.get('labyrinthBeaconCount')).toBe(0);
        });

        test('none held: the usual is not offered', async () => {
            labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 5, beacon: 0 });
            await read(usualRuns(5, 5, 5));
            expect(field().value).toBe('0');
        });

        test('a typed count stands, and a typed 0 asks for the fewest', async () => {
            await read(usualRuns(5, 5, 5));
            field().value = '7';
            delete field().dataset.autoShown;
            expect(asked()).toBe('7');
            expect(settings.map.get('labyrinthBeaconCount')).toBe(7);

            settings.map.set('labyrinthBeaconCount', 0);
            field().value = '0';
            labyrinthClearRate._beaconMinChosen = { floor: 1, run: STAMP, characterId: 'me' };
            expect(asked()).not.toBe('5');
            labyrinthClearRate.resetBeaconCountToAuto();
            expect(field().value).toBe('5');
        });

        test('another character mid-floor gets none of these runs', async () => {
            await read(usualRuns(5, 5, 5));
            dataManager.getCurrentCharacterId.mockReturnValue('other');
            labyrinthClearRate.resetBeaconCountToAuto();
            expect(field().value).toBe('0');
            await vi.waitFor(() => expect(labyrinthClearRate._skipHistory?.characterId).toBe('other'));
            expect(field().value).toBe('0');
        });

        test('typed in the real field: 7 stands, 0 asks for the fewest, a new floor starts over', async () => {
            const runs = usualRuns(5, 5, 5).map((run, i) => ({
                ...run,
                floors: { ...run.floors, 2: whole(0, 3 + i) },
            }));
            // In storage before the strip is drawn: drawing it starts the read
            db.map.set(LEDGER_KEY, runs);
            field().remove();
            const grid = document.createElement('div');
            for (let i = 0; i < SIDE * SIDE; i++) {
                const cell = document.createElement('div');
                cell.className = 'LabyrinthPanel_roomCell_abc';
                grid.appendChild(cell);
            }
            const wrapper = document.createElement('div');
            wrapper.appendChild(grid);
            document.body.appendChild(wrapper);
            labyrinthClearRate._tileControlsCollapsed = false;
            labyrinthClearRate.injectTileControls();
            await read(runs);
            const type = (value) => {
                field().value = value;
                field().dispatchEvent(new Event('change'));
            };
            const goTo = (floorNumber) => {
                lab = { ...lab, currentFloor: floorNumber };
                mountPanel();
                labyrinthClearRate.onLabyrinthUpdated({ labyrinth: lab });
            };

            type('7');
            expect(asked()).toBe('7');
            goTo(2);
            await vi.waitFor(() => expect(field().value).toBe('4'));
            expect(settings.map.get('labyrinthBeaconCount')).toBe(0);

            type('0');
            expect(asked()).not.toBe('4');
            goTo(3);
            expect(field().value).toBe('0');
        });

        test('beacons placed since the last draw count toward the cap', async () => {
            await read(usualRuns(5, 5, 5));
            labyrinthClearRate.getSupplyCounts.mockReturnValue({ known: true, shroud: 5, beacon: 2 });
            labyrinthClearRate._stagedBeaconPlan = {
                floor: 1,
                n: SIDE * SIDE,
                characterId: 'me',
                placedBefore: 0,
                all: [
                    { idx: 2, label: 'B1', watch: [2] },
                    { idx: 3, label: 'B2', watch: [3] },
                ],
            };
            reveal(2, 3);
            field().value = '0';
            delete field().dataset.autoShown;
            labyrinthClearRate.applyBeaconUsual();
            expect(field().value).toBe('4');
        });
    });
});

describe('the gear panel row, on the real control strip', () => {
    beforeEach(() => {
        settings.map.clear();
        labyrinthClearRate._tileControlsCollapsed = false;
        const grid = document.createElement('div');
        for (let i = 0; i < 4; i++) {
            const cell = document.createElement('div');
            cell.className = 'LabyrinthPanel_roomCell_abc';
            grid.appendChild(cell);
        }
        const wrapper = document.createElement('div');
        wrapper.appendChild(grid);
        document.body.replaceChildren(wrapper);
        labyrinthClearRate.roomData = [
            [null, null],
            [null, null],
        ];
        labyrinthClearRate.currentFloor = 3;
        config.setSetting.mockImplementation((key, value) => settings.map.set(key, value));
    });

    afterEach(() => {
        document.body.replaceChildren();
        labyrinthClearRate.roomData = null;
        labyrinthClearRate._tileControlsCollapsed = undefined;
        config.setSetting.mockReset();
        config.getSetting.mockImplementation(() => true);
    });

    const button = () => document.querySelector('.mwi-labyrinth-tile-controls-skip-beacons');
    const limit = () => document.querySelector('.mwi-labyrinth-tile-controls-skip-beacons-max');

    test('is labeled as soon as the strip is drawn, and a press flips it', () => {
        labyrinthClearRate.injectTileControls();

        expect(button().textContent).toBe('Skip beacons: off');
        expect(limit().value).toBe('2');

        button().click();
        expect(settings.map.get('labyrinthSkipBeacons')).toBe(true);
        expect(button().textContent).toBe('Skip beacons: on');
    });

    test('a press still shows with the step buttons off', () => {
        config.getSetting.mockImplementation((key) => key !== 'labyrinthPathStepper');
        labyrinthClearRate.injectTileControls();

        button().click();
        expect(button().textContent).toBe('Skip beacons: on');
    });

    test('a typed limit is kept within 0 to 10', () => {
        labyrinthClearRate.injectTileControls();
        limit().value = '99';
        limit().dispatchEvent(new Event('change'));

        expect(settings.map.get('labyrinthSkipBeaconsMax')).toBe(10);
        expect(limit().value).toBe('10');
    });
});
