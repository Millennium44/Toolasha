/** @vitest-environment happy-dom */

/**
 * The skill XP history is one record per character, written whole on every
 * action. These cover the ways that used to lose it: a read that could not be
 * made coming back as an empty map and being written over the stored one, and
 * a second tab overwriting the first's samples.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        storeFor,
        unavailable: false,
        // key → Promise, awaited inside tryGet before it answers. Lets a race
        // test make one character's probe resolve after another's despite
        // starting first.
        delays: new Map(),
        reset() {
            stores.clear();
            storageMock.unavailable = false;
            storageMock.delays.clear();
        },
        get: vi.fn(async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        }),
        tryGet: vi.fn(async (key, store = 'settings') => {
            const delay = storageMock.delays.get(key);
            if (delay) await delay;
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        }),
        set: vi.fn(async (key, value, store = 'settings') => {
            if (storageMock.unavailable) return false;
            storeFor(store).set(key, structuredClone(value));
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        }),
        getAllKeys: vi.fn(async (store = 'settings') => Array.from(storeFor(store).keys())),
        flushAll: vi.fn(async () => {}),
        // One readwrite transaction: the read and the write with nothing between them
        update: vi.fn(async (key, mutate, store = 'settings') => {
            if (storageMock.unavailable) return null;
            await Promise.resolve();
            const map = storeFor(store);
            const found = map.has(key) && map.get(key) != null;
            const next = mutate(found ? structuredClone(map.get(key)) : undefined, found);
            if (next === undefined) return { written: false, value: map.get(key) };
            map.set(key, structuredClone(next));
            return { written: true, value: next };
        }),
        teardownListeners: [],
        onBeforeTeardown: vi.fn((listener) => {
            storageMock.teardownListeners.push(listener);
            return () => {};
        }),
    };
});

const game = vi.hoisted(() => ({
    characterId: 'char1',
    handlers: {},
    skills: [],
    month: null,
    actions: [],
    clientData: null,
}));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        characterData: null,
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentCharacterName: () => 'Main',
        getSkills: () => game.skills,
        getInitClientData: () => game.clientData,
        getCurrentActions: () => game.actions,
        on: (event, handler) => {
            game.handlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.handlers[event] === handler) delete game.handlers[event];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
const settings = vi.hoisted(() => ({}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key) => (key in settings ? settings[key] : true) },
}));
vi.mock('./skill-checkpoints.js', () => ({ monthToDateFor: () => game.month }));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const { xpTracker, inLastInterval } = await import('./xp-tracker.js');
const { mergeForKey } = await import('../../utils/sync-merge-registry.js');

const KEY = 'xpHistory_char1';
const stored = () => storageMock.storeFor('xpHistory').get(KEY);
const HOUR = 60 * 60 * 1000;

/** An init_character_data payload with one milking sample. */
const init = (charId, t, xp) => ({
    character: { id: charId },
    currentTimestamp: new Date(t).toISOString(),
    characterSkills: [{ skillHrid: '/skills/milking', experience: xp }],
});

/** An action_completed payload with one milking sample. */
const action = (t, xp) => ({
    endCharacterSkills: [{ skillHrid: '/skills/milking', experience: xp, updatedAt: new Date(t).toISOString() }],
});

beforeEach(() => {
    storageMock.reset();
    game.characterId = 'char1';
    xpTracker.history.reset();
    xpTracker.characterId = null;
    game.skills = [{ skillHrid: '/skills/milking', experience: 12_000, level: 30 }];
    game.month = null;
});

describe('the XP history is written atomically and coalesced', () => {
    const writes = () => storageMock.update.mock.calls.filter(([key]) => key === KEY).length;

    afterEach(() => {
        vi.useRealTimers();
    });

    test('many action_completed inside the delay make one storage write', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();
        storageMock.update.mockClear();

        for (let i = 1; i <= 30; i++) xpTracker._onActionCompleted(action(2 * HOUR + i * 1000, 20 + i));
        await vi.advanceTimersByTimeAsync(29_000);
        expect(writes()).toBe(0);
        await vi.advanceTimersByTimeAsync(2000);

        expect(writes()).toBe(1);
        expect(stored().milking.at(-1).xp).toBe(50);
    });

    test('steady actions are written every 30 seconds, never put off by the next one', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();
        storageMock.update.mockClear();

        for (let i = 1; i <= 60; i++) {
            xpTracker._onActionCompleted(action(2 * HOUR + i * 2000, 20 + i));
            await vi.advanceTimersByTimeAsync(2000);
        }
        expect(writes()).toBeGreaterThanOrEqual(3);
        expect(writes()).toBeLessThanOrEqual(4);
    });

    test('hiding the tab lands the samples still waiting', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(0);
        visibility.mockRestore();

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
    });

    test('turning the tracker off lands the samples still waiting', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        xpTracker.disable();
        await vi.advanceTimersByTimeAsync(0);

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
    });

    test('a page closed after the character id moved, before the next login, files the samples correctly', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        game.characterId = 'char2';
        for (const listener of storageMock.teardownListeners) listener('pagehide');
        await vi.advanceTimersByTimeAsync(0);

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
        expect(storageMock.storeFor('xpHistory').has('xpHistory_char2')).toBe(false);
    });

    test('a write that fails is tried again after 3 seconds, not after the long delay', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        storageMock.unavailable = true;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(stored().milking.map((s) => s.xp)).toEqual([20]);
        storageMock.unavailable = false;
        await vi.advanceTimersByTimeAsync(3000);
        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
    });

    test('page close lands the samples still waiting', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();
        storageMock.update.mockClear();

        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        expect(writes()).toBe(0);
        for (const listener of storageMock.teardownListeners) listener('pagehide');
        await vi.advanceTimersByTimeAsync(0);

        expect(writes()).toBe(1);
        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
    });

    test('a character switch lands the departing character’s waiting samples under its own key', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();
        xpTracker._onActionCompleted(action(3 * HOUR, 30));

        game.characterId = 'char2';
        await xpTracker._onCharacterInit(init('char2', 4 * HOUR, 9));
        await vi.advanceTimersByTimeAsync(0);
        // The departing samples at once, not after the delay
        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
        await vi.advanceTimersByTimeAsync(30_000);

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30]);
        expect(
            storageMock
                .storeFor('xpHistory')
                .get('xpHistory_char2')
                .milking.map((s) => s.xp)
        ).toEqual([9]);
    });

    test('a foreign write between the action and the delayed save is folded, not overwritten', async () => {
        vi.useFakeTimers();
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        xpTracker._onActionCompleted(action(4 * HOUR, 40));
        // Another tab (or a sync pull) commits while this save is still waiting
        storageMock.storeFor('xpHistory').set(KEY, {
            milking: [
                { t: 2 * HOUR, xp: 20 },
                { t: 3 * HOUR, xp: 30 },
            ],
            foraging: [{ t: 3 * HOUR, xp: 5 }],
        });
        await vi.advanceTimersByTimeAsync(30_000);

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30, 40]);
        expect(stored().foraging.map((s) => s.xp)).toEqual([5]);
    });
});

describe('the XP history survives', () => {
    test('a load that cannot read storage keeps what is in memory instead of blanking it', async () => {
        storageMock.storeFor('xpHistory').set(KEY, { milking: [{ t: 1000, xp: 10 }] });
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();
        expect(stored().milking.map((s) => s.xp)).toEqual([10, 20]);

        storageMock.unavailable = true;
        // The re-initialise a reconnect does, with storage gone in between
        await xpTracker._onCharacterInit(init('char1', 3 * HOUR, 30));
        await xpTracker.history.flushed();

        expect(xpTracker.xpHistory.milking.map((s) => s.xp)).toEqual([10, 20, 30]);
        // And nothing was written over the stored record while it could not be read
        expect(stored().milking.map((s) => s.xp)).toEqual([10, 20]);
    });

    test('a sample taken while storage is unreadable lands with the next save once it is back', async () => {
        storageMock.storeFor('xpHistory').set(KEY, { milking: [{ t: 1000, xp: 10 }] });
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        storageMock.unavailable = true;
        xpTracker._onActionCompleted(action(3 * HOUR, 30));
        await xpTracker.history.flushed();
        expect(stored().milking.map((s) => s.xp)).toEqual([10, 20]);

        storageMock.unavailable = false;
        xpTracker._onActionCompleted(action(4 * HOUR, 40));
        await xpTracker.history.flushed();
        expect(stored().milking.map((s) => s.xp)).toEqual([10, 20, 30, 40]);
    });

    test('a save folds in samples another tab stored meanwhile', async () => {
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        // The other tab recorded a later sample and a skill this tab never saw
        storageMock.storeFor('xpHistory').set(KEY, {
            milking: [
                { t: 2 * HOUR, xp: 20 },
                { t: 3 * HOUR, xp: 30 },
            ],
            foraging: [{ t: 3 * HOUR, xp: 5 }],
        });

        xpTracker._onActionCompleted(action(4 * HOUR, 40));
        await xpTracker.history.flushed();

        expect(stored().milking.map((s) => s.xp)).toEqual([20, 30, 40]);
        expect(stored().foraging.map((s) => s.xp)).toEqual([5]);
    });

    test('a character switch starts from the new character’s record, not a fold of both', async () => {
        storageMock.storeFor('xpHistory').set('xpHistory_char2', { foraging: [{ t: 1000, xp: 7 }] });
        await xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await xpTracker.history.flushed();

        game.characterId = 'char2';
        await xpTracker._onCharacterInit(init('char2', 3 * HOUR, 9));
        await xpTracker.history.flushed();

        expect(xpTracker.xpHistory.foraging.map((s) => s.xp)).toEqual([7]);
        expect(xpTracker.xpHistory.milking.map((s) => s.xp)).toEqual([9]);
        const theirs = storageMock.storeFor('xpHistory').get('xpHistory_char2');
        expect(theirs.foraging.map((s) => s.xp)).toEqual([7]);
        expect(theirs.milking.map((s) => s.xp)).toEqual([9]);
        expect(stored().milking.map((s) => s.xp)).toEqual([20]);
    });

    test('a slow init for the departing character does not bleed into the arriving one', async () => {
        // `character_initialized` handlers are fired unawaited by data-manager
        // (only its own internal state updates are serialised), so a second
        // switch's init can start, and finish, while the first one's is still
        // awaiting its storage probe — e.g. a player tabbing between
        // characters faster than one IndexedDB round trip.
        storageMock.delays.set(KEY, new Promise((resolve) => setTimeout(resolve, 20)));

        const staleInit = xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));

        // Flush microtasks so char1's call reaches its storage probe (and
        // parks on the delay) before char2 arrives — otherwise both calls
        // would race the same probe and the bug this test targets would not
        // be exercised.
        await new Promise((resolve) => setTimeout(resolve, 0));

        game.characterId = 'char2';
        await xpTracker._onCharacterInit(init('char2', 3 * HOUR, 9));
        await xpTracker.history.flushed();

        expect(xpTracker.xpHistory.milking.map((s) => s.xp)).toEqual([9]);

        // Let char1's stale init land. It must not push char1's reading into
        // what is now char2's record, nor persist it under char2's key.
        await staleInit;
        await xpTracker.history.flushed();

        expect(xpTracker.xpHistory.milking.map((s) => s.xp)).toEqual([9]);
        const theirs = storageMock.storeFor('xpHistory').get('xpHistory_char2');
        expect(theirs.milking.map((s) => s.xp)).toEqual([9]);
    });
});

describe('a reconnect init parked across a switch', () => {
    test('does not save the character it was for under the arriving one', async () => {
        // A reconnect init for the character already in hand takes neither
        // reset branch, so nothing bumps the record's generation and
        // `this.characterId` never moves. `getCurrentCharacterId()` — which is
        // what `characterKey()` builds the write key from — has already moved,
        // so the two disagree for as long as the arriving character's own init
        // has not had a turn.
        storageMock.storeFor('xpHistory').set('xpHistory_char2', { milking: [{ t: 1000, xp: 5 }] });
        xpTracker.characterId = 'char1';

        storageMock.delays.set(KEY, new Promise((resolve) => setTimeout(resolve, 20)));
        const reconnect = xpTracker._onCharacterInit(init('char1', 2 * HOUR, 20));
        await new Promise((resolve) => setTimeout(resolve, 0));

        game.characterId = 'char2';
        await reconnect;
        await xpTracker.history.flushed();

        const theirs = storageMock.storeFor('xpHistory').get('xpHistory_char2');
        expect(theirs.milking.map((sample) => sample.xp)).toEqual([5]);
    });
});

describe('combat session survives a queue edit behind the running fight', () => {
    // actionsUpdatedHandler is only wired up inside initialize(), and dataManager.getCurrentActions()
    // (game.actions) is what it reads to tell a queue edit apart from the running fight itself ending —
    // the delta (endCharacterActions) alone cannot, since it lists only what changed.
    const combatSkill = (t, xp) => ({
        endCharacterSkills: [{ skillHrid: '/skills/attack', experience: xp, updatedAt: new Date(t).toISOString() }],
    });
    const FIGHT = { id: 'fight1', actionHrid: '/actions/combat/some_zone', isDone: false, ordinal: 0 };

    beforeEach(async () => {
        game.actions = [];
        await xpTracker.initialize();
        xpTracker.characterId = 'char1';
    });

    afterEach(() => {
        xpTracker.disable();
    });

    test('removing a queued zone while the running fight continues keeps the session', () => {
        game.actions = [FIGHT];
        xpTracker._onActionCompleted(combatSkill(HOUR, 100));
        expect(xpTracker.combatSession.attack).toBeTruthy();

        // The delta names only the removed queued zone; the merged queue still runs FIGHT
        game.handlers.actions_updated({
            endCharacterActions: [{ id: 'zone2', actionHrid: '/actions/combat/other_zone', isDone: true }],
        });

        expect(xpTracker.combatSession.attack).toBeTruthy();
    });

    test('the running fight actually ending resets the session', () => {
        game.actions = [FIGHT];
        xpTracker._onActionCompleted(combatSkill(HOUR, 100));
        expect(xpTracker.combatSession.attack).toBeTruthy();

        game.actions = []; // nothing left running after the merge
        game.handlers.actions_updated({
            endCharacterActions: [{ ...FIGHT, isDone: true }],
        });

        expect(xpTracker.combatSession).toEqual({});
    });

    test('a real switch to a different running fight resets the session', () => {
        game.actions = [FIGHT];
        xpTracker._onActionCompleted(combatSkill(HOUR, 100));
        expect(xpTracker.combatSession.attack).toBeTruthy();

        // FIGHT ended and a different zone is now the one actually running
        const NEXT_FIGHT = { id: 'fight2', actionHrid: '/actions/combat/other_zone', isDone: false, ordinal: 1 };
        game.actions = [NEXT_FIGHT];
        game.handlers.actions_updated({
            endCharacterActions: [{ ...FIGHT, isDone: true }, NEXT_FIGHT],
        });

        expect(xpTracker.combatSession).toEqual({});
    });

    test('cancelling the action still resets the session unconditionally', () => {
        game.actions = [FIGHT];
        xpTracker._onActionCompleted(combatSkill(HOUR, 100));
        expect(xpTracker.combatSession.attack).toBeTruthy();

        xpTracker._resetCombatSession();

        expect(xpTracker.combatSession).toEqual({});
        expect(xpTracker.combatActionId).toBeNull();
    });
});

describe('the ten-minute rate of a long run', () => {
    const START = 10 * HOUR;
    let runs = 0;

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.setSystemTime(START);
        // A character of its own per test: a waiting save of the last one lands under its own key
        game.characterId = `long-run-${++runs}`;
        await xpTracker._onCharacterInit(init(game.characterId, START, 0));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    /**
     * Play one skill for an hour and read the rate as the sidebar does.
     * @param {number} everyMs - Time between completions
     * @param {number[]} gains - XP of each completion, repeating
     * @returns {number[]} The rate at each completion and just before it, from ten minutes in
     */
    function play(everyMs, gains) {
        const rates = [];
        let xp = 0;
        const read = () => {
            if (Date.now() - START > 10 * 60_000) {
                rates.push(xpTracker._rateFor('milking', xpTracker.xpHistory.milking));
            }
        };
        for (let i = 0; (i + 1) * everyMs <= HOUR; i++) {
            vi.setSystemTime(START + (i + 1) * everyMs - 1);
            read();
            vi.setSystemTime(START + (i + 1) * everyMs);
            xp += gains[i % gains.length];
            xpTracker._onActionCompleted(action(Date.now(), xp));
            read();
        }
        return rates;
    }

    test('time spent idle or on another skill is not counted against the rate', () => {
        const start = Date.UTC(2026, 0, 1);
        const complete = (at, experience) => {
            vi.setSystemTime(start + at);
            xpTracker._onActionCompleted({
                endCharacterSkills: [
                    { skillHrid: '/skills/milking', experience, updatedAt: new Date(start + at).toISOString() },
                ],
            });
        };
        const rate = () => xpTracker._rateFor('milking', xpTracker.xpHistory.milking);
        // The login reading, five idle minutes, then 100 XP every ten seconds: 36k an hour
        xpTracker.characterId = 'char1';
        vi.setSystemTime(start);
        xpTracker.xpHistory.milking = [{ t: start, xp: 1000 }];
        for (let i = 1; i <= 6; i++) complete(300_000 + i * 10_000, 1000 + i * 100);
        expect(rate()).toBeCloseTo(36_000);
        // Three minutes on another skill in between
        for (let i = 1; i <= 3; i++) complete(540_000 + i * 10_000, 1600 + i * 100);
        expect(rate()).toBeCloseTo(36_000);
    });

    test('a switch to a slower action in the same skill moves the rate, rather than reading as breaks', () => {
        const start = Date.UTC(2026, 0, 1);
        xpTracker.characterId = 'char1';
        let at = start;
        let xp = 1000;
        const complete = (ms, gain) => {
            at += ms;
            xp += gain;
            vi.setSystemTime(at);
            const updatedAt = new Date(at).toISOString();
            xpTracker._onActionCompleted({
                endCharacterSkills: [{ skillHrid: '/skills/milking', experience: xp, updatedAt }],
            });
        };
        const rate = () => xpTracker._rateFor('milking', xpTracker.xpHistory.milking);
        // 72k an hour, then a 90 s action at 40k
        for (let i = 0; i < 120; i++) complete(5_000, 100);
        expect(rate()).toBeCloseTo(72_000);
        for (let i = 0; i < 3; i++) complete(90_000, 1_000);
        // 270 s of the last 600 were the slow action
        expect(rate()).toBeGreaterThan(55_000);
        expect(rate()).toBeLessThan(60_000);
        for (let i = 0; i < 4; i++) complete(90_000, 1_000);
        expect(rate()).toBeCloseTo(40_000);
    });

    test('completions minutes apart are slow actions, not breaks', () => {
        const start = Date.UTC(2026, 0, 1);
        xpTracker.characterId = 'char1';
        for (let i = 0; i <= 3; i++) {
            vi.setSystemTime(start + i * 150_000);
            const updatedAt = new Date(start + i * 150_000).toISOString();
            xpTracker._onActionCompleted({
                endCharacterSkills: [{ skillHrid: '/skills/milking', experience: 1000 + i * 500, updatedAt }],
            });
        }
        expect(xpTracker._rateFor('milking', xpTracker.xpHistory.milking)).toBeCloseTo(12_000);
    });

    test('stays on ten minutes of completions instead of falling back to a single one', () => {
        // One, one and two repeats' worth of XP: 100 on average every 6 seconds, 60K an hour
        const rates = play(6_000, [75, 75, 150]);
        expect(Math.min(...rates)).toBeGreaterThan(59_000);
        expect(Math.max(...rates)).toBeLessThan(61_000);
    });

    test('a slow action never drops to no rate at all', () => {
        const rates = play(90_000, [3_000]);
        for (const rate of rates) expect(rate).toBeCloseTo(120_000, 6);
    });

    test('the stored series is thinned as before', () => {
        play(6_000, [100]);
        expect(xpTracker.xpHistory.milking.length).toBeLessThan(10);
    });

    test('another character starts with none of it', async () => {
        play(6_000, [100]);
        game.characterId = 'char2';
        await xpTracker._onCharacterInit(init('char2', Date.now(), 5_000_000));
        expect(xpTracker._rateFor('milking', xpTracker.xpHistory.milking)).toBe(0);
    });
});

describe('time till next level in a combat skill tooltip', () => {
    const tooltip = () => {
        const el = document.createElement('div');
        for (const line of ['Melee', 'Level: 154', 'Total Experience: 2,148,342,694', 'XP To Level Up: 1,000,000']) {
            const div = document.createElement('div');
            div.textContent = line;
            el.appendChild(div);
        }
        return el;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(10 * HOUR);
        xpTracker.combatSession = {};
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    test('with no live fight session, the saved 10-minute history gives the time', () => {
        // 100k over 5 minutes = 1.2M/hr: 1M to go is 50 minutes
        xpTracker.xpHistory.melee = [
            { t: 10 * HOUR - 5 * 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_100_000 },
        ];
        const el = tooltip();

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('50 minutes till next level');
    });

    test('a live fight session wins over the history', () => {
        xpTracker.xpHistory.melee = [
            { t: 10 * HOUR - 5 * 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_100_000 },
        ];
        // 500k over one hour: 1M to go is 2 hours
        xpTracker.combatSession.melee = { startExp: 0, startTime: 9 * HOUR, lastExp: 500_000 };
        const el = tooltip();

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('2 hours till next level');
    });

    test('minutes that round up into the next hour carry into the hours', () => {
        xpTracker.xpHistory.melee = [
            { t: 10 * HOUR - 5 * 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_100_000 },
        ];
        // 1.2M/hr, 2.39M to go: 1 hour 59.5 minutes, which is 2 hours, not "1 hour 60 minutes"
        const el = tooltip();
        el.children[3].textContent = 'XP To Level Up: 2,390,000';

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('2 hours till next level');
    });

    test('no session and nothing in the last 10 minutes shows no line', () => {
        xpTracker.xpHistory.melee = [
            { t: 5 * HOUR, xp: 1_000_000 },
            { t: 5 * HOUR + 60_000, xp: 1_100_000 },
        ];
        const el = tooltip();

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')).toBeNull();
    });
});

describe('inLastInterval', () => {
    const HALF_HOUR = 1800_000;

    test('keeps the samples inside the window and drops the rest', () => {
        const now = Date.now();
        const samples = [
            { t: now - 3 * HOUR, xp: 10 },
            { t: now - HALF_HOUR, xp: 20 },
            { t: now - 60_000, xp: 30 },
        ];

        expect(inLastInterval(samples, HOUR).map((s) => s.xp)).toEqual([20, 30]);
    });

    test('does not assume the series is in time order', () => {
        // A cross-device sync merge folds another tab's samples into this one's, and the
        // window used to be found by walking back from the end and stopping at the first
        // sample that was too old — one out-of-order entry and everything before it vanished
        const now = Date.now();
        const interleaved = [
            { t: now - 3 * HOUR, xp: 10 },
            { t: now - 60_000, xp: 30 },
            { t: now - HALF_HOUR, xp: 20 },
        ];

        expect(inLastInterval(interleaved, HOUR).map((s) => s.xp)).toEqual([30, 20]);
    });

    test('an empty or missing series is empty, not a crash', () => {
        expect(inLastInterval([], HOUR)).toEqual([]);
        expect(inLastInterval(undefined, HOUR)).toEqual([]);
    });
});

describe('the month line in a skill tooltip', () => {
    /** The tooltip the game renders: name, level, progress, "XP to next level" */
    const tooltip = (name) => {
        const el = document.createElement('div');
        for (const line of [name, 'Level 30', '12,000 / 20,000', 'XP to next level: 8,000']) {
            const div = document.createElement('div');
            div.textContent = line;
            el.appendChild(div);
        }
        return el;
    };

    test('shows what the skill has gained this month, and where the measurement starts', () => {
        game.month = { gained: 4200, since: '2026-03-01', start: '2026-02-11' };
        const el = tooltip('Milking');

        xpTracker._addMonthGain(el);

        const line = el.querySelector('.mwi-xp-month-gain');
        expect(line.textContent).toContain('This month');
        expect(line.textContent).toContain('4.2K');
        // The start date is the difference between "you gained little" and
        // "nothing was recording", so it is never left off
        expect(line.title).toContain('Checkpoint history starts 2026-02-11');
    });

    test('says so in words when the month is only partly recorded', () => {
        game.month = { gained: 600, since: '2026-03-09', start: '2026-03-09' };
        const el = tooltip('Milking');

        xpTracker._addMonthGain(el);

        expect(el.querySelector('.mwi-xp-month-gain').title).toContain(
            'Measured from 2026-03-09 — the first day recorded this month'
        );
    });

    test('nothing recorded yet shows no line at all rather than a zero', () => {
        game.month = null;
        const el = tooltip('Milking');

        xpTracker._addMonthGain(el);

        expect(el.querySelector('.mwi-xp-month-gain')).toBeNull();
    });

    test('a redraw of the same tooltip does not stack two lines', () => {
        game.month = { gained: 4200, since: '2026-03-01', start: '2026-02-11' };
        const el = tooltip('Milking');

        xpTracker._addMonthGain(el);
        xpTracker._addMonthGain(el);

        expect(el.querySelectorAll('.mwi-xp-month-gain')).toHaveLength(1);
    });

    test('a tooltip for something that is not a tracked skill is left alone', () => {
        game.month = { gained: 4200, since: '2026-03-01', start: '2026-02-11' };
        const el = tooltip('Not A Skill');

        xpTracker._addMonthGain(el);

        expect(el.querySelector('.mwi-xp-month-gain')).toBeNull();
    });
});

describe('skills named by their icon, in any game language', () => {
    const SPRITE = '/static/media/skills_sprite.0a1b2c.svg';

    beforeEach(() => {
        game.clientData = {
            skillDetailMap: { '/skills/milking': { name: 'Milking' }, '/skills/melee': { name: 'Melee' } },
        };
    });

    /** A nav entry as the game draws it: the skill's sprite icon, a label, and an XP bar */
    const navEntry = (fragment, label) => {
        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__abc';
        nav.innerHTML =
            (fragment ? `<svg><use href="${SPRITE}#${fragment}"></use></svg>` : '') +
            `<span class="NavigationBar_label__x">${label}</span>` +
            '<div><div class="NavigationBar_currentExperience__y"></div></div>';
        return nav;
    };

    /** A tooltip as the game renders it, revealed inside its nav entry */
    const tooltipIn = (nav, name) => {
        const el = document.createElement('div');
        for (const line of [name, 'Level: 154', 'Total Experience: 2,148,342,694', 'XP To Level Up: 1,000,000']) {
            const div = document.createElement('div');
            div.textContent = line;
            el.appendChild(div);
        }
        nav.appendChild(el);
        return el;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(10 * HOUR);
        xpTracker.combatSession = {};
        xpTracker.xpHistory.melee = [
            { t: 10 * HOUR - 5 * 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_100_000 },
        ];
    });

    afterEach(() => {
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('a translated tooltip under its nav entry still gets the time to level', () => {
        const nav = navEntry('melee', '近战');
        document.body.appendChild(nav);
        const el = tooltipIn(nav, '近战');

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('50 minutes till next level');
    });

    test('a translated tooltip outside any nav entry has nothing to name it by, and gets no line', () => {
        const el = tooltipIn(document.body, '近战');

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')).toBeNull();
    });

    test('a translated tooltip portaled to the body resolves through its aria-describedby trigger', () => {
        const nav = navEntry('melee', '近战');
        nav.querySelector('span').setAttribute('aria-describedby', 'mui-tip-7');
        document.body.appendChild(nav);
        // MUI portals the tooltip: a role=tooltip popper at body level, named by the trigger
        const popper = document.createElement('div');
        popper.setAttribute('role', 'tooltip');
        popper.id = 'mui-tip-7';
        document.body.appendChild(popper);
        const el = tooltipIn(popper, '近战');

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('50 minutes till next level');
    });

    test('an English tooltip with no icon around it still resolves by its name', () => {
        const el = tooltipIn(document.body, 'Melee');

        xpTracker._addTimeTillLevelUp(el);

        expect(el.querySelector('.mwi-xp-time-left')?.textContent).toBe('50 minutes till next level');
    });

    test('the month line resolves a translated tooltip through its nav entry too', () => {
        game.month = { gained: 4200, since: '2026-03-01', start: '2026-02-11' };
        game.skills = [{ skillHrid: '/skills/melee', experience: 1_100_000, level: 30 }];
        const nav = navEntry('melee', '近战');
        document.body.appendChild(nav);
        const el = tooltipIn(nav, '近战');

        xpTracker._addMonthGain(el);

        expect(el.querySelector('.mwi-xp-month-gain')).not.toBeNull();
    });

    test('a translated nav entry gets its XP/hr span from the icon', () => {
        game.skills = [{ skillHrid: '/skills/melee', experience: 1_100_000, level: 30 }];
        const nav = navEntry('melee', '近战');
        document.body.appendChild(nav);

        xpTracker._updateNavBars();

        expect(nav.querySelector('.mwi-xp-rate')).not.toBeNull();
    });

    test('an icon-less English nav entry still gets its span from the label', () => {
        const nav = navEntry(null, 'Melee');
        document.body.appendChild(nav);

        xpTracker._updateNavBars();

        expect(nav.querySelector('.mwi-xp-rate')).not.toBeNull();
    });

    describe('sidebar rate text border', () => {
        beforeEach(() => {
            game.skills = [{ skillHrid: '/skills/melee', experience: 1_100_000, level: 30 }];
        });

        afterEach(() => {
            delete settings.skillRemainingXP_blackBorder;
        });

        test('carries the black border with Remaining XP off (no element of its own to inherit from)', () => {
            const nav = navEntry('melee', 'Melee');
            document.body.appendChild(nav);

            xpTracker._updateNavBars();

            expect(nav.querySelector('.mwi-xp-rate').style.textShadow).toContain('#000');
        });

        test('omits the border when the setting is off', () => {
            settings.skillRemainingXP_blackBorder = false;
            const nav = navEntry('melee', 'Melee');
            document.body.appendChild(nav);

            xpTracker._updateNavBars();

            expect(nav.querySelector('.mwi-xp-rate').style.textShadow).toBe('');
        });

        test('follows a toggle on the next refresh', () => {
            const nav = navEntry('melee', 'Melee');
            document.body.appendChild(nav);
            xpTracker._updateNavBars();
            settings.skillRemainingXP_blackBorder = false;

            xpTracker._updateNavBars();

            expect(nav.querySelector('.mwi-xp-rate').style.textShadow).toBe('');
        });
    });
});

describe('the sidebar rate once an action has stopped', () => {
    const SPRITE = '/static/media/skills_sprite.0a1b2c.svg';

    const navEntry = (fragment = 'milking', label = 'Milking') => {
        const nav = document.createElement('div');
        nav.className = 'NavigationBar_nav__abc';
        nav.innerHTML =
            `<svg><use href="${SPRITE}#${fragment}"></use></svg>` +
            `<span class="NavigationBar_label__x">${label}</span>` +
            '<div><div class="NavigationBar_currentExperience__y"></div></div>';
        return nav;
    };

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(10 * HOUR);
    });

    afterEach(() => {
        xpTracker.disable();
        vi.useRealTimers();
        document.body.innerHTML = '';
    });

    test('the rate of a finished action leaves the bar once its samples are 10 minutes old, with no new event', async () => {
        const nav = navEntry();
        document.body.appendChild(nav);
        // The last two completions of an action that then stopped
        xpTracker.characterId = 'char1';
        xpTracker.xpHistory.milking = [
            { t: 10 * HOUR - 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_010_000 },
        ];
        await xpTracker.initialize();
        xpTracker._updateNavBars();
        expect(nav.querySelector('.mwi-xp-rate')).not.toBeNull();

        // Nothing completes, nothing is cancelled: only time passes
        vi.advanceTimersByTime(11 * 60_000);

        expect(nav.querySelector('.mwi-xp-rate')).toBeNull();
    });

    test('a running combat session keeps its figure between completions and loses it once the fight ends', async () => {
        const nav = navEntry('melee', 'Melee');
        document.body.appendChild(nav);
        xpTracker.characterId = 'char1';
        xpTracker.xpHistory.melee = [
            { t: 10 * HOUR - 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_010_000 },
        ];
        // Two completions a minute apart, the second one just now
        xpTracker.combatSession.melee = { startExp: 1_000_000, startTime: 10 * HOUR - 60_000, lastExp: 1_010_000 };
        await xpTracker.initialize();
        xpTracker._updateNavBars();
        const drawn = nav.querySelector('.mwi-xp-rate').textContent;

        // A dungeon run of nine minutes: only timer ticks, no completion
        vi.advanceTimersByTime(9 * 60_000);
        expect(nav.querySelector('.mwi-xp-rate').textContent).toBe(drawn);

        // Another feature wipes the span: the timer does not draw a sagged one in its place
        nav.querySelector('.mwi-xp-rate').remove();
        vi.advanceTimersByTime(30_000);
        expect(nav.querySelector('.mwi-xp-rate')).toBeNull();

        xpTracker._updateNavBars();
        xpTracker._resetCombatSession();
        vi.advanceTimersByTime(2 * 60_000);
        expect(nav.querySelector('.mwi-xp-rate')).toBeNull();
    });

    test('disabling stops the redraw', async () => {
        const nav = navEntry();
        document.body.appendChild(nav);
        xpTracker.characterId = 'char1';
        xpTracker.xpHistory.milking = [
            { t: 10 * HOUR - 60_000, xp: 1_000_000 },
            { t: 10 * HOUR, xp: 1_010_000 },
        ];
        await xpTracker.initialize();
        const spy = vi.spyOn(xpTracker, '_expireNavRates');
        xpTracker.disable();

        vi.advanceTimersByTime(60_000);

        expect(spy).not.toHaveBeenCalled();
    });
});

describe('the sync fold of a skill XP history', () => {
    const MINUTE = 60_000;
    const at = (minutes, xp) => ({ t: 1_790_000_000_000 + minutes * MINUTE, xp });
    const registration = () => mergeForKey('xpHistory', 'xpHistory_char1');

    test('a pull of samples this device thinned since it uploaded them changes nothing', () => {
        // Recorded 3:1 12:3 18:4 20:5 22:5 26:5 30:6 31:7 35:8; uploaded when 18:4 was newest.
        // 22:5 then thinned 18 away, and 26:5 thinned 22
        const local = { milking: [at(3, 1), at(12, 3), at(26, 5), at(35, 8)] };
        const gist = { milking: [at(3, 1), at(12, 3), at(18, 4)] };

        expect(registration().mergeForPull(structuredClone(local), gist)).toEqual(local);
    });

    test('a pull still takes what another device recorded after this one', () => {
        const local = { milking: [at(3, 1), at(35, 8)] };
        const gist = { milking: [at(3, 1), at(50, 12)] };

        expect(registration().mergeForPull(local, gist).milking).toEqual([at(3, 1), at(35, 8), at(50, 12)]);
    });

    test('the upload still folds the full union, so the gist loses nothing', () => {
        const local = { milking: [at(3, 1), at(35, 8)] };
        const gist = { milking: [at(3, 1), at(12, 3)] };

        expect(registration().merge(local, gist, { forUpload: true }).milking).toEqual([
            at(3, 1),
            at(12, 3),
            at(35, 8),
        ]);
    });
});

describe('the fold of stored and held XP samples', () => {
    const MINUTE = 60_000;
    const merge = (stored, memory) => mergeForKey('xpHistory', 'xpHistory_char1').merge(stored, memory);

    /** The fold as it was before unchanged skills were copied: union by time, sorted, replayed one by one */
    function replayedFold(stored, memory) {
        const push = (arr, d) => {
            if (arr.length && !(d.xp >= arr.at(-1).xp)) return arr;
            arr.push(d);
            if (arr.length <= 2) return arr;
            const trailing = (matches) => {
                let n = 0;
                while (n < arr.length && matches(arr[arr.length - 1 - n])) n++;
                return n;
            };
            const recent = trailing((s) => d.t - s.t <= 10 * MINUTE);
            if (recent > 2) arr.splice(arr.length - recent + 1, recent - 2);
            const same = trailing((s) => s.xp === d.xp && d.t - s.t <= 60 * MINUTE);
            if (same > 1) arr.splice(arr.length - same, same - 1);
            while (arr.length && d.t - arr[0].t > 7 * 24 * 60 * MINUTE) arr.shift();
            return arr;
        };
        const out = {};
        for (const id of new Set([...Object.keys(stored || {}), ...Object.keys(memory || {})])) {
            const byTime = new Map();
            for (const list of [stored?.[id], memory?.[id]]) {
                for (const s of Array.isArray(list) ? list : [])
                    if (s?.t !== null && s?.t !== undefined) byTime.set(s.t, s);
            }
            out[id] = [...byTime.values()].sort((a, b) => a.t - b.t).reduce(push, []);
        }
        return out;
    }

    test('gives what replaying every sample gives, whatever the two sides hold', () => {
        let seed = 11;
        const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
        const pick = (list) => list[Math.floor(random() * list.length)];
        const series = () => {
            const out = [];
            let t = 1_790_000_000_000;
            let xp = 100;
            const steps = pick([[11], [5, 6, 11], [30, 61, 3000], [60, 60, 61], [5, 10, 10, 11]]);
            for (let n = Math.floor(random() * 14); n > 0; n--) {
                out.push({ t, xp });
                t += pick(steps) * MINUTE;
                xp += pick([0, 0, 5, 90]);
            }
            return out;
        };
        const damage = (list) => {
            const copy = structuredClone(list);
            const at = Math.floor(random() * copy.length);
            const kind = pick(['same', 'same', 'same', 'short', 'extra', 'fell', 'null', 'swap', 'twice', 'missing']);
            if (kind === 'short') copy.length = at;
            if (kind === 'extra') copy.push({ t: 1_790_000_000_000 + random() * 1e8, xp: 200 });
            if (kind === 'fell' && copy[at]) copy[at].xp = 1;
            if (kind === 'null' && copy.length) copy[at] = null;
            if (kind === 'swap') copy.reverse();
            if (kind === 'twice' && copy[at]) copy.splice(at, 0, { ...copy[at], xp: copy[at].xp + 1 });
            return kind === 'missing' ? undefined : copy;
        };
        let copied = 0;
        for (let i = 0; i < 3000; i++) {
            const a = series();
            const stored = { milking: damage(a), brewing: a };
            const memory = { brewing: damage(a), milking: damage(a), magic: series() };
            const expected = replayedFold(stored, memory);
            const merged = merge(stored, memory);
            if (JSON.stringify(merged) !== JSON.stringify(expected)) expect(merged, `case ${i}`).toEqual(expected);
            if (a.length > 5 && merged.milking.length === a.length) copied++;
        }
        expect(copied).toBeGreaterThan(50);
        expect(merge(null, undefined)).toEqual({});
    });

    test('a skill nothing was added to is copied, not sorted and replayed', () => {
        const series = (n) => Array.from({ length: n }, (_, i) => ({ t: 1_790_000_000_000 + i * 11 * MINUTE, xp: i }));
        const memory = { milking: series(9), brewing: series(6), magic: series(4) };
        const stored = structuredClone(memory);
        memory.milking.push({ t: memory.milking.at(-1).t + 11 * MINUTE, xp: 50 });
        const sorts = vi.spyOn(Array.prototype, 'sort');
        const merged = merge(stored, memory);
        const count = sorts.mock.calls.length;
        sorts.mockRestore();
        expect(count).toBe(1);
        expect(merged).toEqual(memory);
        // A copy: the series the tracker goes on adding to is not the one handed over
        expect(merged.brewing).not.toBe(memory.brewing);
    });
});

describe('a tracker started after login reads the skills as of now', () => {
    const MINUTE = 60_000;
    let dataManager;

    beforeEach(async () => {
        dataManager = (await import('../../core/data-manager.js')).default;
        vi.useFakeTimers();
    });

    afterEach(async () => {
        // Land the coalesced save inside this test, not in the next one's store
        await vi.advanceTimersByTimeAsync(5_000);
        xpTracker.disable();
        dataManager.characterData = null;
        vi.useRealTimers();
    });

    test('a live start five minutes after login stamps the current experience with the clock, not the login', async () => {
        const login = 10 * HOUR;
        vi.setSystemTime(login + 5 * MINUTE);
        // The login message, whose skills the data manager has kept current in place since: 5,000 gained
        dataManager.characterData = init('char1', login, 5_000);

        await xpTracker.initialize();
        expect(xpTracker.xpHistory.milking.at(-1)).toEqual({ t: login + 5 * MINUTE, xp: 5_000 });

        // 100 experience in the next 30 seconds is 12,000 an hour, not 100 over five and a half minutes
        vi.setSystemTime(login + 5 * MINUTE + 30_000);
        xpTracker._onActionCompleted(action(login + 5 * MINUTE + 30_000, 5_100));
        expect(Math.round(xpTracker._rateFor('milking', xpTracker.xpHistory.milking))).toBe(12_000);
    });

    test('the init message itself is still stamped with its own timestamp', async () => {
        const login = 10 * HOUR;
        vi.setSystemTime(login + 2_000);

        await xpTracker._onCharacterInit(init('char1', login, 5_000));

        expect(xpTracker.xpHistory.milking.at(-1)).toEqual({ t: login, xp: 5_000 });
    });
});
