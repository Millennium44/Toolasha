/** @vitest-environment happy-dom */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => false, getSettingValue: (_k, d) => d, Z_FLOATING_PANEL: 1100 },
}));
const skills = vi.hoisted(() => ({ list: null }));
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
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));

const { labyrinthRoomLogs } = await import('./labyrinth-room-logs.js');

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
