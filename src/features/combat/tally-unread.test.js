/**
 * @vitest-environment happy-dom
 *
 * The three combat watches add to a tally across page loads. A read that failed used to leave an empty one
 * in memory, which the next write put over everything gathered before.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ stored: new Map(), handlers: new Map(), unreadable: false }));

vi.mock('../../core/config.js', () => ({
    default: { Z_FLOATING_PANEL: 1100, getSetting: () => true, getSettingValue: (key, fallback) => fallback },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => ({ abilityDetailMap: {}, combatMonsterDetailMap: {}, actionDetailMap: {} }),
        getCurrentCharacterId: () => 'char1',
        getCurrentActions: () => [{ actionHrid: '/actions/combat/cave', isDone: false, ordinal: 0, id: 'a' }],
        getActionDetails: () => ({ combatZoneInfo: { isDungeon: false } }),
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        // What the real one does when the read cannot be made: the default, as for nothing stored
        get: async (key, _store, fallback) =>
            !state.unreadable && state.stored.has(key) ? state.stored.get(key) : fallback,
        tryGet: async (key) =>
            state.unreadable ? null : { found: state.stored.has(key), value: state.stored.get(key) ?? null },
        set: async (key, value) => {
            state.stored.set(key, structuredClone(value));
            return true;
        },
        onBeforeTeardown: () => () => {},
        isQuotaExceeded: () => false,
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => state.handlers.set(event, handler),
        off: (event) => state.handlers.delete(event),
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    webSocketHook: () => null,
}));

const WATCHES = [
    {
        name: 'stun persistence',
        path: './stun-persistence-observer.js',
        pure: './stun-persistence.js',
        key: 'stunPersistenceTally',
        seed: (tally) => (tally.discards.casterSurvived = 40),
        read: (tally) => tally.discards.casterSurvived,
        fight: () => {
            state.handlers.get('new_battle')({ monsters: [{ hrid: '/monsters/golem' }], players: [{ name: 'P' }] });
            state.handlers.get('battle_updated')({ pMap: { 0: { cHP: 10, isStunned: true } }, mMap: { 0: {} } });
            state.handlers.get('battle_updated')({ pMap: { 0: { cHP: 10 } }, mMap: { 0: {} } });
        },
    },
    {
        name: 'tick period',
        path: './tick-period-observer.js',
        pure: './tick-period.js',
        key: 'tickPeriodTally',
        seed: (tally) => (tally.roster.max = 5),
        read: (tally) => tally.roster.max * 10 + tally.roster.last,
        fight: () => state.handlers.get('new_battle')({ players: [{}, {}] }),
        // the stored largest party, with this session's party as the latest
        expected: 52,
        expectedTwice: 52,
    },
    {
        name: 'wave gap',
        path: './wave-gap-observer.js',
        pure: './wave-gap.js',
        key: 'waveGapTally',
        seed: (tally) => (tally.categories.openZone.n = 40),
        read: (tally) => tally.categories.openZone.n,
        fight: () => {
            vi.setSystemTime(1_700_000_000_000);
            state.handlers.get('new_battle')({ wave: 0, monsters: { 0: {}, 1: {} } });
            vi.setSystemTime(1_700_000_004_000);
            state.handlers.get('battle_updated')({ pMap: {}, mMap: { 0: { cHP: 0 }, 1: { cHP: 0 } } });
            vi.setSystemTime(1_700_000_007_037);
            state.handlers.get('new_battle')({ wave: 0, monsters: { 0: {}, 1: {} } });
        },
    },
];

beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    state.stored.clear();
    state.handlers.clear();
    state.unreadable = false;
});

describe.each(WATCHES)(
    '$name after a failed read',
    ({ path, pure, key, seed, read, fight, expected = 41, expectedTwice = 42 }) => {
        async function start() {
            const { default: watch } = await import(path);
            const { emptyTally } = await import(pure);
            const before = emptyTally();
            seed(before);
            state.stored.set(key, structuredClone(before));
            state.unreadable = true;
            await watch.initialize();
            return watch;
        }

        test('leaves the stored tally alone while it cannot be read', async () => {
            const watch = await start();
            const before = structuredClone(state.stored.get(key));
            fight();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            watch.cleanup();
            await vi.advanceTimersByTimeAsync(0);
            expect(state.stored.get(key)).toEqual(before);
        });

        test('adds the session to it once a read works', async () => {
            const watch = await start();
            fight();
            state.unreadable = false;
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(read(state.stored.get(key))).toBe(expected);
            watch.cleanup();
        });

        test('still saves when the read at the first write failed as well', async () => {
            const watch = await start();
            const before = structuredClone(state.stored.get(key));
            fight();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(state.stored.get(key)).toEqual(before);

            state.unreadable = false;
            fight();
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(read(state.stored.get(key))).toBe(expectedTwice);
            watch.cleanup();
        });
    }
);
