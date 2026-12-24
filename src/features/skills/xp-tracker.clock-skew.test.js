/** @vitest-environment happy-dom */
/**
 * A combat session starts at the server's stamp, so a device whose clock is wrong must still measure its length
 * and read the same rate.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(),
        get: async (_k, _s, fallback = null) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
        update: async (_k, mutate) => ({ written: true, value: mutate(undefined, false) }),
        onBeforeTeardown: () => () => {},
        getAllKeys: async () => [],
        delete: async () => true,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: null,
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => [],
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('./skill-checkpoints.js', () => ({ monthToDateFor: () => null }));

const { xpTracker } = await import('./xp-tracker.js');
const { observeMessage, resetServerClock } = await import('../../core/server-clock.js');

const SERVER_START = Date.parse('2026-12-20T12:00:00Z');
const MINUTE = 60_000;

/**
 * A completion stamped by the server `minutes` after the start, arriving on a device `skew` ahead of it.
 * The server clock learns from the same message first, as it subscribes before the tracker does.
 */
function complete(skillHrid, xp, minutes, skew) {
    const stamp = SERVER_START + minutes * MINUTE;
    vi.setSystemTime(stamp + skew);
    const data = { endCharacterSkills: [{ skillHrid, experience: xp, updatedAt: new Date(stamp).toISOString() }] };
    observeMessage('action_completed', data);
    xpTracker._onActionCompleted(data);
}

beforeEach(() => {
    vi.useFakeTimers();
    resetServerClock();
    xpTracker.characterId = 'char1';
    xpTracker.history.reset();
    xpTracker.combatSession = {};
});

afterEach(() => {
    vi.useRealTimers();
});

describe.each([
    ['a right clock', 0],
    ['a clock 15 minutes fast', 15 * MINUTE],
    ['a clock 15 minutes slow', -15 * MINUTE],
])('%s', (_name, skew) => {
    test('a combat session reads 60,000 xp/hr', () => {
        complete('/skills/attack', 1000, 0, skew);
        complete('/skills/attack', 6000, 5, skew);

        expect(xpTracker._rateFor('attack', xpTracker.xpHistory.attack)).toBe(60_000);
    });

    test('a skilling skill reads 60,000 xp/hr from its server-stamped samples', () => {
        complete('/skills/milking', 1000, 0, skew);
        complete('/skills/milking', 6000, 5, skew);

        expect(xpTracker._rateFor('milking', xpTracker.xpHistory.milking)).toBe(60_000);
    });
});
