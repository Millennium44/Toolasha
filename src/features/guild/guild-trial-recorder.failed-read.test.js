/** @vitest-environment happy-dom */

/**
 * A stored session that cannot be read must not be written over: the series recorded before a reload, and any
 * totals still being waited for, are only there.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    store: {},
    failReads: 0,
    breakdown: null,
    damaged: [],
    failWrites: 0,
    beforeWrite: null,
}));

vi.mock('../../utils/game-server.js', () => ({ isTestServer: () => false, liveGameOrigin: (o) => o }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key, fallback) => (key === 'guildTrialAutoRecord' ? true : fallback),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 30404, getInitClientData: () => ({}) },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => {
            if (game.failReads > 0) return fallback;
            return key in game.store ? game.store[key] : fallback;
        },
        tryGet: async (key) => {
            if (game.failReads > 0) {
                game.failReads -= 1;
                return null;
            }
            return key in game.store ? { found: true, value: game.store[key] } : { found: false, value: null };
        },
        damagedRecords: () => game.damaged,
        set: async (key, value) => {
            if (game.failWrites > 0) {
                game.failWrites -= 1;
                return false;
            }
            game.beforeWrite?.();
            // A copy, as the database keeps
            game.store[key] = structuredClone(value);
            return true;
        },
        // The real one reads and writes in one transaction, and answers null when either fails
        update: async (key, mutate) => {
            if (game.failReads > 0) return null;
            if (game.failWrites > 0) {
                game.failWrites -= 1;
                return null;
            }
            game.beforeWrite?.();
            const next = mutate(structuredClone(game.store[key]), key in game.store);
            if (next === undefined) return { written: false, value: game.store[key] };
            game.store[key] = structuredClone(next);
            return { written: true, value: next };
        },
    },
}));
vi.mock('./guild-trial-damage.js', () => ({
    default: { breakdown: () => game.breakdown, reset: () => {} },
    compareTrialStats: () => [],
}));

const { guildTrialRecorder, trialSessionStorageKey, SNAPSHOT_MS } = await import('./guild-trial-recorder.js');
const { trialWeekStart } = await import('./guild-trials-math.js');

const now = Date.parse('2026-08-05T15:00:00Z');
const key = trialSessionStorageKey('Milky Way', 30404);

const snapshot = (t, totalDamage) => ({ t, seconds: totalDamage, totalDamage, players: [] });
const breakdown = (totalDamage) => ({
    active: true,
    encounter: 'badger',
    seconds: totalDamage,
    totalDamage,
    players: [{ index: 0, name: 'Ada', damage: totalDamage, deaths: 0 }],
});

const stored = () => ({
    session: {
        startedAt: now - 600_000,
        endedAt: null,
        startedBy: 'trial-fight',
        weekStart: trialWeekStart(now),
        characterId: 30404,
        encounter: 'badger',
        cycleAt: null,
        snapshots: [snapshot(now - 300_000, 100)],
    },
    pendingReconcile: null,
});

const damages = () => game.store[key].session.snapshots.map((entry) => entry.totalDamage);

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    game.store = { [key]: stored() };
    game.failReads = 0;
    game.damaged = [];
    game.failWrites = 0;
    game.beforeWrite = null;
    game.breakdown = breakdown(200);
});

afterEach(() => {
    guildTrialRecorder.forget();
    guildTrialRecorder.cleanup();
    guildTrialRecorder.setGuildName(null);
    guildTrialRecorder._unwritten = [];
    vi.useRealTimers();
});

const run = (ms) => vi.advanceTimersByTimeAsync(ms);

describe('a stored session that could not be read', () => {
    test('is not written over, and is folded in once it can be read', async () => {
        game.failReads = 3;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);
        expect(damages()).toEqual([100]);

        await run(SNAPSHOT_MS * 4);
        expect(damages()).toEqual([100, 200]);
        expect(game.store[key].session.startedAt).toBe(now + SNAPSHOT_MS);
    });

    test('a session closed while unread is still written once the read works', async () => {
        game.failReads = 3;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);
        guildTrialRecorder.stop('button');
        // The fight is over: nothing arms a second session
        game.breakdown = { ...breakdown(200), active: false };
        await run(0);
        expect(damages()).toEqual([100]);

        await run(SNAPSHOT_MS * 4);
        expect(damages()).toEqual([100, 200]);
        expect(game.store[key].session.endedBy).toBe('button');
    });

    test('totals a stored closed session was still waiting for survive the failed read', async () => {
        const closed = stored();
        closed.session.endedAt = now - 1000;
        closed.pendingReconcile = {
            session: closed.session,
            context: { encounter: 'badger' },
            guildName: 'Milky Way',
            characterId: 30404,
            armedAt: now - 1000,
            gameEnded: true,
        };
        game.store = { [key]: closed };
        game.failReads = 2;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS * 4);

        expect(game.store[key].pendingReconcile?.armedAt).toBe(now - 1000);
    });

    test('totals a stored closed session waits for are taken when no new session opens', async () => {
        const closed = stored();
        closed.session.endedAt = now - 1000;
        closed.pendingReconcile = {
            session: closed.session,
            context: { encounter: 'badger' },
            guildName: 'Milky Way',
            characterId: 30404,
            armedAt: now - 1000,
            gameEnded: true,
        };
        game.store = { [key]: closed };
        game.failReads = 2;
        game.breakdown = { ...breakdown(200), active: false, endedAt: now - 1000, endedByGame: true };
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS * 3);
        game.breakdown = { ...game.breakdown, reported: { Ada: { damage: 900, healing: 0, taken: 0 } } };
        await run(SNAPSHOT_MS * 2);

        expect(game.store[key].session.snapshots.at(-1).basis).toBe('game');
    });

    test('keeps being waited for while it merely fails', async () => {
        game.failReads = Infinity;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS * 40);

        expect(damages()).toEqual([100]);
    });

    test('is written over once storage reports it damaged', async () => {
        game.failReads = Infinity;
        game.damaged = [{ store: 'guildHistory', key }];
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS * 2);

        expect(damages()).toEqual([200]);
    });
});

describe('a recording that could not be written yet', () => {
    const switchAway = async () => {
        game.failReads = Infinity;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);
        guildTrialRecorder.forget();
        game.breakdown = { ...breakdown(200), active: false };
        await run(SNAPSHOT_MS);
        expect(damages()).toEqual([100]);
    };

    test('is written by a later tick after a character switch dropped it', async () => {
        await switchAway();
        game.failReads = 0;
        await run(SNAPSHOT_MS);

        expect(damages()).toEqual([100, 200]);
        expect(game.store[key].session.endedBy).toBe('character switched');
    });

    test('is kept and tried again when its write is refused', async () => {
        await switchAway();
        game.failReads = 0;
        game.failWrites = 1;
        await run(SNAPSHOT_MS / 2);
        await run(SNAPSHOT_MS / 2);
        expect(damages()).toEqual([100]);

        await run(SNAPSHOT_MS);
        expect(damages()).toEqual([100, 200]);
    });

    test('is kept when the last save of a session that could be read is refused', async () => {
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);
        const saved = damages().length;
        game.breakdown = breakdown(300);
        game.failWrites = Infinity;
        guildTrialRecorder._snapshot(Date.now() + 1);
        guildTrialRecorder.forget();
        game.breakdown = { ...breakdown(300), active: false };
        await run(0);
        expect(damages()).toHaveLength(saved);

        game.failWrites = 0;
        await run(SNAPSHOT_MS);
        expect(damages().at(-1)).toBe(300);
        expect(game.store[key].session.endedBy).toBe('character switched');
    });

    test('does not replace a newer recording another tab saves between the read and the write', async () => {
        await switchAway();
        game.beforeWrite = () => {
            game.beforeWrite = null;
            const newer = stored();
            newer.session = { ...newer.session, startedAt: now + 3_600_000, encounter: 'swarm' };
            game.store[key] = newer;
        };
        game.failReads = 0;
        await run(SNAPSHOT_MS * 2);

        expect(game.store[key].session.encounter).toBe('swarm');
        expect(damages()).toEqual([100]);
    });

    test('does not replace a newer recording of another trial', async () => {
        await switchAway();
        const newer = stored();
        newer.session = { ...newer.session, startedAt: now + 3_600_000, encounter: 'swarm' };
        game.store[key] = newer;
        game.failReads = 0;
        await run(SNAPSHOT_MS * 2);

        expect(damages()).toEqual([100]);
        expect(game.store[key].session.encounter).toBe('swarm');
    });

    test('gives its series to a newer recording of the same trial', async () => {
        await switchAway();
        const newer = stored();
        newer.session = { ...newer.session, startedAt: now + 3_600_000, snapshots: [snapshot(now + 3_600_000, 300)] };
        game.store[key] = newer;
        game.failReads = 0;
        await run(SNAPSHOT_MS);

        expect(damages()).toEqual([200, 300]);
        expect(game.store[key].session.startedAt).toBe(now + 3_600_000);
    });

    test('is written when the recorder is initialized again after being turned off', async () => {
        game.failReads = Infinity;
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);
        guildTrialRecorder.cleanup();
        await run(SNAPSHOT_MS);
        expect(damages()).toEqual([100]);

        game.failReads = 0;
        game.breakdown = { ...breakdown(200), active: false };
        guildTrialRecorder.initialize('Milky Way');
        await run(SNAPSHOT_MS);

        expect(damages()).toEqual([100, 200]);
    });

    test('turning the recorder off and on does not double its gaps', async () => {
        game.store = {};
        game.breakdown = { ...breakdown(200), active: false };
        guildTrialRecorder.initialize('Milky Way');
        await run(0);
        // Recording by hand with nothing arriving: the silence is noted as a gap
        guildTrialRecorder.start('button');
        await run(SNAPSHOT_MS * 8);
        const gaps = structuredClone(game.store[key].session.gaps);
        expect(gaps.length).toBeGreaterThan(0);

        for (let i = 0; i < 2; i++) {
            guildTrialRecorder.cleanup();
            // The stored copy is its own object, as a read from the database is
            game.store = structuredClone(game.store);
            guildTrialRecorder.initialize('Milky Way');
            await run(0);
        }

        expect(guildTrialRecorder.session.gaps).toHaveLength(gaps.length);
    });
});
