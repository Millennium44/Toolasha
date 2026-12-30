/**
 * @vitest-environment happy-dom
 *
 * A character switch tearing the room log down while its initialize() is parked
 * on the stored log's read.
 *
 * `isInitialized` is set *before* that read, so the switch's own re-initialise
 * never early-returned — the interrupted call simply resumed after `disable()`
 * had unhooked every socket handler, dropped both DOM-observer subscriptions
 * and cleared the capture timer, and re-stored its own handles into the very
 * fields the teardown had nulled. The previous set stayed live with nothing
 * left to remove it by: one leak per switch, and each leaked set files a second
 * `labFightRecorder.noteAttempt()` and a second helping of room experience for
 * the same room — a corrupted clear-rate calibration pool feeding the sim's own
 * accuracy math, and XP/hr figures reading double.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    /** Held open to park initialize() inside the record read */
    gate: null,
    characterId: 'char1',
    /** Held open to park initialize() inside labTickCapture.loadAutosave() */
    tickAutosaveGate: null,
    tickAutosaveResult: false,
    /** Live subscriptions to the fight pool's pull notification */
    poolListeners: 0,
    /** Held open to park background work, as feature startup does */
    bgGate: null,
    /** How many times the fight pool was asked to load */
    poolLoads: 0,
}));

/** Every live websocket handler, by message type, so leaks are countable. */
const socket = vi.hoisted(() => ({ handlers: {} }));
/** How many DOM-observer subscriptions are open, and how many were dropped. */
const observers = vi.hoisted(() => ({ registered: 0, unregistered: 0 }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'labyrinthRoomLogs',
        getSettingValue: (_key, fallback) => fallback,
        Z_FLOATING_PANEL: 1100,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            (socket.handlers[type] ??= []).push(handler);
        },
        off: (type, handler) => {
            socket.handlers[type] = (socket.handlers[type] || []).filter((h) => h !== handler);
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => {
    const subscribe = () => {
        observers.registered += 1;
        return () => {
            observers.unregistered += 1;
        };
    };
    return { default: { onClass: subscribe, onReady: subscribe } };
});
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => null,
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        isFromActiveSocket: (context) => context?.socket !== 'old',
        characterData: null,
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback = null) => fallback,
        getJSON: async () => null,
        setJSON: async () => {},
        tryGet: async () => {
            // The read the switch lands inside
            if (world.gate) await world.gate;
            return { found: false, value: null };
        },
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../utils/background-work.js', () => ({
    runInBackground: async (_name, work) => {
        if (world.bgGate) await world.bgGate;
        return work();
    },
}));
vi.mock('./labyrinth-fight-recorder.js', () => ({
    default: {
        onPoolChanged: () => {
            world.poolListeners += 1;
            let live = true;
            return () => {
                if (live) world.poolListeners -= 1;
                live = false;
            };
        },
        load: async () => {
            world.poolLoads += 1;
        },
        forget: () => {},
        noteAttempt: () => {},
        settlePredictions: () => {},
        fillLater: () => {},
        pooled: () => [],
        recordedAttempts: () => [],
        recordingStatus: () => ({ recording: false }),
        downloadRecording: () => false,
    },
}));
vi.mock('./labyrinth-tick-capture.js', () => ({
    default: {
        captureStatus: () => ({ capturing: false, ticks: 0, seconds: 0, duplicatesDiscarded: 0, savedAt: null }),
        isCapturing: () => false,
        heldTickCount: () => 0,
        startCapture: () => {},
        stopCapture: () => {},
        forgetForCharacterSwitch: () => {},
        // The read the switch can land inside, for the loadAutosave ticket test
        loadAutosave: async () => {
            if (world.tickAutosaveGate) await world.tickAutosaveGate;
            return world.tickAutosaveResult;
        },
        clearCapture: () => {},
        captureFile: () => ({ ticks: [] }),
    },
}));

const { labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');

const liveCount = (type) => (socket.handlers[type] || []).length;
/** Every message type the tail hooks, including the three experience ones */
const HOOKED = [
    'labyrinth_room_progress',
    'labyrinth_updated',
    'battle_updated',
    'new_battle',
    'action_completed',
    'skills_updated',
];

describe('a character switch landing inside the room log read', () => {
    beforeEach(async () => {
        world.gate = null;
        world.characterId = 'char1';
        world.tickAutosaveGate = null;
        world.tickAutosaveResult = false;
        await labyrinthRoomLogs.disable();
        socket.handlers = {};
        observers.registered = 0;
        observers.unregistered = 0;
    });

    afterEach(async () => {
        world.gate = null;
        world.tickAutosaveGate = null;
        await labyrinthRoomLogs.disable();
    });

    /**
     * Start an initialize() whose read is held open, tear the log down inside
     * it the way `disableAllFeatures()` does, then let the read land.
     * @returns {Promise<void>} Resolves once the interrupted initialize() has finished
     */
    async function switchDuringInitialize() {
        let release;
        world.gate = new Promise((resolve) => {
            release = resolve;
        });
        const pending = labyrinthRoomLogs.initialize();
        // `character_switching` — the feature layer comes down mid-read
        await labyrinthRoomLogs.disable();
        // …and the arriving character is current before the read resolves
        world.characterId = 'char2';
        release();
        world.gate = null;
        await pending;
    }

    test('the fight pool is read after feature startup, not inside initialize', async () => {
        world.poolLoads = 0;
        let open;
        world.bgGate = new Promise((resolve) => {
            open = resolve;
        });
        await labyrinthRoomLogs.initialize();
        expect(world.poolLoads).toBe(0);

        open();
        world.bgGate = null;
        await vi.waitFor(() => expect(world.poolLoads).toBe(1));
    });

    test('a teardown inside the wait stands the pool read down', async () => {
        world.poolLoads = 0;
        let open;
        world.bgGate = new Promise((resolve) => {
            open = resolve;
        });
        await labyrinthRoomLogs.initialize();
        await labyrinthRoomLogs.disable();

        open();
        world.bgGate = null;
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(world.poolLoads).toBe(0);
    });

    test('the pool and outcomes subscriptions are released on teardown, once per initialize', async () => {
        world.poolListeners = 0;
        await labyrinthRoomLogs.initialize();
        expect(world.poolListeners).toBe(1);
        await labyrinthRoomLogs.disable();
        expect(world.poolListeners).toBe(0);
    });

    test('an autosave recovery that resolves after teardown does not repaint the departed panel', async () => {
        let release;
        world.tickAutosaveGate = new Promise((resolve) => {
            release = resolve;
        });
        world.tickAutosaveResult = true;
        const paintSpy = vi.spyOn(labyrinthRoomLogs, 'paintCapture');

        // initialize() does not await loadAutosave() (it is fire-and-forget),
        // so it resolves well before the gate below is released.
        await labyrinthRoomLogs.initialize();
        await labyrinthRoomLogs.disable();
        world.characterId = 'char2';
        release();
        world.tickAutosaveGate = null;
        // Flush the microtasks loadAutosave()'s own await and its .then()
        // callback need to run.
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        // Gated by the same ticket as the record read: a recovery landing
        // after this instance was torn down must not repaint it.
        expect(paintSpy).not.toHaveBeenCalled();
        paintSpy.mockRestore();
    });

    test('the interrupted initialize registers nothing on the way out', async () => {
        await switchDuringInitialize();

        for (const type of HOOKED) expect(liveCount(type)).toBe(0);
        expect(observers.registered).toBe(0);
        expect(labyrinthRoomLogs.captureRefreshTimer).toBeFalsy();
        expect(labyrinthRoomLogs.isInitialized).toBe(false);
    });

    test('a run of interrupted switches leaves nothing behind for the character that arrives', async () => {
        for (let i = 0; i < 3; i++) await switchDuringInitialize();
        // The switch's own re-initialise, which the flag never blocked
        await labyrinthRoomLogs.initialize();

        // Exactly one handler each — a second `new_battle` handler is a second
        // recorded attempt in the calibration pool, a second `skills_updated`
        // handler is the room's experience counted twice
        for (const type of HOOKED) {
            if (type === 'labyrinth_updated') continue;
            expect(liveCount(type)).toBe(1);
        }
        // …hooked twice on purpose: the room watcher and the experience absorber
        expect(liveCount('labyrinth_updated')).toBe(2);
        expect(observers.registered - observers.unregistered).toBe(2);
        expect(labyrinthRoomLogs.captureRefreshTimer).toBeTruthy();

        // …and that one set is the one the teardown can remove
        await labyrinthRoomLogs.disable();
        for (const type of HOOKED) expect(liveCount(type)).toBe(0);
        expect(observers.registered - observers.unregistered).toBe(0);
        expect(labyrinthRoomLogs.captureRefreshTimer).toBeFalsy();
    });

    test("a replay that resolves after teardown cannot become the arriving character's result", async () => {
        let release;
        const replay = new Promise((resolve) => {
            release = resolve;
        });
        labyrinthRoomLogs.replayButton = document.createElement('button');
        labyrinthRoomLogs.replayButton.textContent = 'Replay';
        labyrinthRoomLogs.useSimSource({ replay: () => replay });

        const pending = labyrinthRoomLogs.onReplayClicked();
        await labyrinthRoomLogs.disable();
        world.characterId = 'char2';
        release({ groups: [{ monsterHrid: '/monsters/fly' }] });
        await pending;

        expect(labyrinthRoomLogs.replayResult).toBeNull();
        expect(labyrinthRoomLogs.view).not.toBe('accuracy');
    });

    test('a cohort read that resolves after same-character teardown cannot reopen the picker', async () => {
        let release;
        const choices = new Promise((resolve) => {
            release = resolve;
        });
        labyrinthRoomLogs.useSimSource({ replayCohorts: () => choices });

        const pending = labyrinthRoomLogs.onCohortsClicked();
        await labyrinthRoomLogs.disable();
        release({ cohorts: [{ key: 'old' }], selected: ['old'], max: 3 });
        await pending;

        expect(labyrinthRoomLogs.cohortPickerOpen).toBe(false);
        expect(labyrinthRoomLogs.cohortChoices).toBeNull();
    });

    test('a refused cohort write resolving after same-character teardown touches no cleared picker state', async () => {
        let release;
        const write = new Promise((resolve) => {
            release = resolve;
        });
        labyrinthRoomLogs.cohortChoices = { cohorts: [{ key: 'old' }], selected: [], max: 3 };
        labyrinthRoomLogs.useSimSource({ setReplayCohorts: () => write });

        const pending = labyrinthRoomLogs.onCohortToggled('old', true);
        await labyrinthRoomLogs.disable();
        release(false);
        await expect(pending).resolves.toBeUndefined();

        expect(labyrinthRoomLogs.cohortChoices).toBeNull();
        expect(labyrinthRoomLogs.cohortNotice).toBe('');
    });
});

describe('a character switch with a room still waiting to be reported', () => {
    const room = {
        subjectHrid: '/skills/foraging',
        roomLevel: 5,
        mode: 'skilling',
        completed: true,
        startedAt: 0,
        endedAt: 60_000,
        xp: 10,
    };

    beforeEach(async () => {
        world.gate = null;
        world.characterId = 'char1';
        await labyrinthRoomLogs.disable();
        socket.handlers = {};
    });

    afterEach(async () => {
        await labyrinthRoomLogs.disable();
        labyrinthRoomLogs.simSource = null;
        labyrinthRoomLogs.pendingReport = null;
    });

    test('disable() waits for a slow accuracy write, which lands under the departing character', async () => {
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const wroteFor = [];
        labyrinthRoomLogs.simSource = {
            record: async () => {
                const departing = world.characterId;
                await gate;
                wroteFor.push(departing);
            },
        };
        labyrinthRoomLogs.pendingReport = room;

        let done = false;
        const disabling = labyrinthRoomLogs.disable().then(() => {
            done = true;
        });
        // The switch moves the pointer while the write is still out
        world.characterId = 'char2';
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(done).toBe(false);

        release();
        await disabling;
        expect(done).toBe(true);
        expect(wroteFor).toEqual(['char1']);
    });

    test('a rejecting accuracy write does not throw out of disable()', async () => {
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        labyrinthRoomLogs.simSource = {
            record: async () => {
                throw new Error('disk full');
            },
        };
        labyrinthRoomLogs.pendingReport = room;
        await expect(labyrinthRoomLogs.disable()).resolves.toBeUndefined();
        expect(errors).toHaveBeenCalled();
        errors.mockRestore();
    });
});

describe('raw frames from a departing socket', () => {
    beforeEach(async () => {
        world.gate = null;
        world.characterId = 'char1';
        await labyrinthRoomLogs.disable();
        socket.handlers = {};
    });

    afterEach(async () => {
        await labyrinthRoomLogs.disable();
        vi.restoreAllMocks();
    });

    test('are not recorded, while current ones are', async () => {
        await labyrinthRoomLogs.initialize();
        const progress = vi.spyOn(labyrinthRoomLogs, 'onRoomProgress').mockImplementation(() => {});
        const battle = vi.spyOn(labyrinthRoomLogs, 'onBattleUpdated').mockImplementation(() => {});
        const fresh = vi.spyOn(labyrinthRoomLogs, 'onNewBattle').mockImplementation(() => {});
        const frame = { actionCounter: 1 };

        for (const type of ['labyrinth_room_progress', 'battle_updated', 'new_battle']) {
            for (const handler of socket.handlers[type]) handler(frame, { socket: 'old' });
        }
        expect(progress).not.toHaveBeenCalled();
        expect(battle).not.toHaveBeenCalled();
        expect(fresh).not.toHaveBeenCalled();

        for (const type of ['labyrinth_room_progress', 'battle_updated', 'new_battle']) {
            for (const handler of socket.handlers[type]) handler(frame, { socket: 'current' });
        }
        expect(progress).toHaveBeenCalledTimes(1);
        expect(battle).toHaveBeenCalledTimes(1);
        expect(fresh).toHaveBeenCalledTimes(1);
    });
});
