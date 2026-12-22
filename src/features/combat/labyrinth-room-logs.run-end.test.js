/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => game.logging, getSettingValue: (_k, d) => d, Z_FLOATING_PANEL: 1100 },
}));
const skills = vi.hoisted(() => ({ list: null }));
const game = vi.hoisted(() => ({ actions: [], handlers: {}, logging: false }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_k, _s, fallback = null) => fallback,
        getJSON: async () => null,
        setJSON: async () => {},
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getSkills: () => skills.list,
        getCurrentActions: () => game.actions,
        getActionDetails: (hrid) => ({ type: hrid.replace('/actions/', '/action_types/').replace(/\/[^/]+$/, '') }),
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (game.handlers[type] ??= new Set()).add(handler),
        off: (type, handler) => game.handlers[type]?.delete(handler),
    },
}));

const { labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');
const { resetServerClock, learnServerClock } = await import('../../core/server-clock.js');
const { clearStamp, resetOwnClear } = await import('../../utils/cleared-record.js');

const skillList = (foraging) => [
    { skillHrid: '/skills/foraging', level: 80, experience: foraging },
    { skillHrid: '/skills/total_level', level: 500, experience: foraging },
];

// The run's messages as the game sends them: the run's own startedAt at two precisions, and an ending that
// keeps the path, the floor and the stamp while it empties roomData (src/__fixtures__/wire/labyrinth.js)
const running = {
    isActive: true,
    currentFloor: 10,
    roomData: [
        [null, { roomType: '/labyrinth_room_types/skilling', skillHrid: '/skills/foraging', recommendedLevel: 40 }],
    ],
    pathData: '[{"x":1,"y":0}]',
    startedAt: '2026-11-02T00:09:55.00649767Z',
};
const ending = {
    isActive: false,
    currentFloor: 10,
    roomData: [],
    pathData: '[{"x":1,"y":0}]',
    startedAt: '2026-11-02T00:09:55.006Z',
};
const progress = {
    actionCounter: 0,
    successRate: 0.5,
    doubleProgressChance: 0,
    targetWorkValue: 100,
    currentWorkValue: 0,
};

describe('a run that ends closes the room it was in', () => {
    afterEach(() => vi.useRealTimers());

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        skills.list = skillList(1_000_000);
        labyrinthRoomLogs.persist = () => {};
        labyrinthRoomLogs.renderIfOpen = () => {};
        labyrinthRoomLogs.sessions = [];
        labyrinthRoomLogs.activeSession = null;
        labyrinthRoomLogs.pendingReport = null;
        labyrinthRoomLogs.labContext = null;
        labyrinthRoomLogs.fight = null;
        labyrinthRoomLogs.roomData = null;
        labyrinthRoomLogs.isInitialized = false;
        labyrinthRoomLogs.xpBaseline = labyrinthRoomLogs.totalExperience();
    });

    test('experience earned after the exit is not credited to the room', () => {
        labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: running });
        labyrinthRoomLogs.onRoomProgress(progress);
        expect(labyrinthRoomLogs.activeSession).not.toBeNull();

        labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: ending });

        // Two hours of foraging elsewhere, long after the room's own experience grace
        vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
        skills.list = skillList(1_000_000 + 250_000);
        labyrinthRoomLogs.absorbExperience();

        expect(labyrinthRoomLogs.activeSession).toBeNull();
        const logged = labyrinthRoomLogs.sessions[0];
        expect(logged).toBeDefined();
        expect(logged.xp).toBe(0);
        expect(labyrinthRoomLogs.labContext).toBeNull();
    });
});

describe('a room left uncleared while the run stays open', () => {
    const send = (type, data = {}) => [...(game.handlers[type] || [])].forEach((handler) => handler(data));
    const EXPLORE = { actionHrid: '/actions/labyrinth/explore', ordinal: 1 };
    const FORAGE = { actionHrid: '/actions/foraging/egg', ordinal: 2 };

    beforeEach(async () => {
        game.logging = true;
        game.handlers = {};
        game.actions = [EXPLORE, FORAGE];
        skills.list = skillList(1_000_000);
        labyrinthRoomLogs.disable();
        labyrinthRoomLogs.persist = async () => true;
        labyrinthRoomLogs.renderIfOpen = () => {};
        await labyrinthRoomLogs.initialize();
        labyrinthRoomLogs.sessions = [];
        send('labyrinth_updated', { labyrinth: running });
        send('labyrinth_room_progress', progress);
        expect(labyrinthRoomLogs.activeSession).not.toBeNull();
    });
    afterEach(() => {
        labyrinthRoomLogs.disable();
        game.logging = false;
    });

    test('closes when another action takes over, so that action’s experience is not the room’s', () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        game.actions = [FORAGE];
        send('actions_updated');
        vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
        skills.list = skillList(1_250_000);
        send('action_completed');
        vi.useRealTimers();

        expect(labyrinthRoomLogs.activeSession).toBeNull();
        expect(labyrinthRoomLogs.sessions[0]).toMatchObject({ xp: 0, incomplete: true });
    });

    test('stays open when the queue changes behind it', () => {
        game.actions = [FORAGE, EXPLORE];
        send('actions_updated');

        expect(labyrinthRoomLogs.activeSession).not.toBeNull();
        expect(labyrinthRoomLogs.sessions).toEqual([]);
    });
});

describe('a room logged on a device whose clock is out', () => {
    const T = Date.parse('2026-11-02T00:10:00Z');

    afterEach(() => {
        vi.useRealTimers();
        resetServerClock();
    });

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        skills.list = skillList(1_000_000);
        labyrinthRoomLogs.persist = () => {};
        labyrinthRoomLogs.renderIfOpen = () => {};
        labyrinthRoomLogs.sessions = [];
        labyrinthRoomLogs.activeSession = null;
        labyrinthRoomLogs.pendingReport = null;
        labyrinthRoomLogs.labContext = null;
        labyrinthRoomLogs.fight = null;
        labyrinthRoomLogs.roomData = null;
        labyrinthRoomLogs.isInitialized = false;
        labyrinthRoomLogs.xpBaseline = labyrinthRoomLogs.totalExperience();
    });

    test.each([-300_000, 300_000])(
        'stamps the room on the server clock, and its length is still its length (skew %i ms)',
        (skew) => {
            resetServerClock();
            vi.setSystemTime(T + skew);
            learnServerClock(T, T + skew);

            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: running });
            labyrinthRoomLogs.onRoomProgress(progress);
            expect(labyrinthRoomLogs.activeSession.startedAt).toBe(T);

            vi.setSystemTime(T + skew + 30_000);
            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: ending });

            const logged = labyrinthRoomLogs.sessions[0];
            expect(logged.startedAt).toBe(T);
            expect(logged.endedAt).toBe(T + 30_000);
        }
    );

    test.each([-300_000, 300_000])(
        'a skew learned partway through a room does not stretch or clamp its length (skew %i ms)',
        (skew) => {
            resetServerClock();
            vi.setSystemTime(T + skew);
            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: running });
            labyrinthRoomLogs.onRoomProgress(progress);

            // The first server stamp arrives with the room open
            vi.setSystemTime(T + skew + 10_000);
            learnServerClock(T + 10_000, T + skew + 10_000);

            vi.setSystemTime(T + skew + 30_000);
            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: ending });

            const logged = labyrinthRoomLogs.sessions[0];
            expect(logged.endedAt - logged.startedAt).toBe(30_000);
        }
    );

    test("two rooms opened inside the window after this device's own Clear keep distinct starts, in order", () => {
        resetServerClock();
        resetOwnClear();
        vi.setSystemTime(T + 180_000);
        clearStamp();
        vi.setSystemTime(T + 185_000);
        learnServerClock(T + 5_000, T + 185_000);
        for (const floor of [10, 11]) {
            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: { ...running, currentFloor: floor } });
            labyrinthRoomLogs.onRoomProgress(progress);
            labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: { ...ending, currentFloor: floor } });
        }
        const starts = labyrinthRoomLogs.sessions.map((session) => session.startedAt).reverse();
        expect(starts).toHaveLength(2);
        expect(starts[1]).toBeGreaterThan(starts[0]);
        resetOwnClear();
    });

    test('a clock a few seconds out is left as it is', () => {
        resetServerClock();
        vi.setSystemTime(T + 8_000);
        learnServerClock(T, T + 8_000);
        labyrinthRoomLogs.onLabyrinthUpdated({ labyrinth: running });
        labyrinthRoomLogs.onRoomProgress(progress);
        expect(labyrinthRoomLogs.activeSession.startedAt).toBe(T + 8_000);
    });
});
