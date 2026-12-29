/**
 * What the collector has to hand the moment the page loads.
 *
 * A dungeon wave is tens of seconds long and `new_battle` fires once per wave,
 * so anything that waits for one shows nothing for that whole time after a
 * refresh. The run itself was being written to storage all along and only the
 * Combat Statistics popup ever read it back, which is why the popup survived a
 * reload and the overlay did not.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetServerClock, learnServerClock, observeMessage } from '../../core/server-clock.js';

const store = vi.hoisted(() => ({
    saved: null,
    tracking: null,
    actions: [],
    writes: [],
    probes: 0,
    unavailable: false,
    characterId: 'me',
    /** Fired once inside the next probe — lets a test land a switch inside it */
    onProbe: null,
    /** How long the next probes take, on the (fake) clock */
    probeDelayMs: 0,
    /** What the next writes resolve with */
    setResult: true,
    /** `storage.onWrite` listeners; the collector subscribes once, so they outlive a test */
    listeners: new Set(),
    emit(write) {
        for (const listener of store.listeners) listener(write);
    },
    /** The game socket the hook last attached to */
    socket: null,
}));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: () => {},
        off: () => {},
        onSocketEvent: () => {},
        offSocketEvent: () => {},
        get activeGameSocket() {
            return store.socket;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => store.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => store.actions,
        getActionDetails: (hrid) =>
            hrid?.endsWith('constellation_temple') ? { combatZoneInfo: { isDungeon: true, dungeonInfo: {} } } : null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 'ask' } }));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: 1, bid: 1 }) } }));
// Real sessionKey (pure), mocked archiveSession so the archiving decision can
// be asserted without a full storage round trip through persisted-record.js
vi.mock('./combat-session-history.js', async () => {
    const actual = await vi.importActual('./combat-session-history.js');
    return { ...actual, archiveSession: vi.fn(async () => []) };
});
// Keys are per character now, so the mock matches on the base rather than the
// whole key — the suffix is character-key.js's business and has its own tests
const read = async (key, _s, fallback = null) =>
    (key.startsWith('latestCombatRun') ? store.saved : store.tracking) ?? fallback;

vi.mock('../../core/storage.js', () => ({
    default: {
        get: read,
        getJSON: read,
        tryGet: async (key) => {
            store.probes++;
            store.onProbe?.();
            if (store.probeDelayMs) await new Promise((resolve) => setTimeout(resolve, store.probeDelayMs));
            if (store.unavailable) return null;
            const value = await read(key);
            return value == null ? { found: false, value: null } : { found: true, value };
        },
        tryGetMany: async (keys) => {
            const reads = new Map();
            for (const key of keys) {
                const value = await read(key);
                reads.set(key, value == null ? { found: false, value: null } : { found: true, value });
            }
            return reads;
        },
        set: async (key, value, storeName) => {
            // Like the real one: announced synchronously, before the first await
            store.emit({ storeName, keys: [key], origin: 'local' });
            store.writes.push([key, value]);
            return store.setResult;
        },
        onWrite: (listener) => {
            store.listeners.add(listener);
            return () => store.listeners.delete(listener);
        },
        setJSON: async () => true,
        delete: async () => true,
        getAllKeys: async () => [],
    },
}));

const { default: collector, _resetReadProbe } = await import('./combat-stats-data-collector.js');
const { archiveSession } = await import('./combat-session-history.js');

const ZONE = '/actions/combat/enchanted_fortress';
const MINUTES = 60 * 1000;

/**
 * A stored run.
 * @param {number} ageMinutes - How long ago it was written
 * @param {string|null} actionHrid - The zone it was fought in
 * @returns {Object}
 */
const snapshot = (ageMinutes, actionHrid = ZONE) => ({
    timestamp: Date.now() - ageMinutes * MINUTES,
    combatStartTime: '2026-08-03T01:00:00Z',
    actionHrid,
    players: [{ name: 'Millennium44', isCurrentPlayer: true, loot: {} }],
});

/** @param {string|null} actionHrid - What the character is doing now */
const fighting = (actionHrid) => {
    store.actions = actionHrid ? [{ actionHrid, isDone: false }] : [];
};

beforeEach(() => {
    store.saved = null;
    store.tracking = null;
    store.actions = [];
    store.writes = [];
    store.probes = 0;
    store.unavailable = false;
    store.characterId = 'me';
    store.onProbe = null;
    store.probeDelayMs = 0;
    store.setResult = true;
    store.socket = null;
    _resetReadProbe();
    collector.isInitialized = false;
    // The collector is a singleton, so the trackers, `currentBattleId` and the
    // tracking start time all carry over. `onNewBattle` reads all three to
    // decide whether the run it is seeing is a new session: left alone, a wave
    // in one test looks like a restart because of what an earlier test set, and
    // the reset it triggers writes each tracker key a second time. This is the
    // collector's own forget-everything hook.
    collector.onCharacterSwitching();
    archiveSession.mockClear();
});

describe('the trackers are not written over on the strength of a failed read', () => {
    test('a load that cannot read storage keeps the counters in memory', async () => {
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };
        store.unavailable = true;

        await collector.loadConsumableTracking();

        expect(collector.consumableTracker.actualConsumed).toEqual({ '/items/tea': 3 });
    });

    test('a save while storage is unreadable is skipped, leaving the stored counts alone', async () => {
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };
        store.unavailable = true;

        expect(await collector.saveConsumableTracking()).toBe(false);

        expect(store.writes).toEqual([]);
    });

    test('a save that can read storage writes every tracker under the character key', async () => {
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };

        expect(await collector.saveConsumableTracking()).toBe(true);

        expect(store.writes.map(([key]) => key)).toEqual([
            'consumableTracker_me',
            'partyConsumableTrackers_me',
            'partyConsumableSnapshots_me',
        ]);
        expect(store.writes[0][1].actualConsumed).toEqual({ '/items/tea': 3 });
    });

    test('once storage reads again the next save lands', async () => {
        store.unavailable = true;
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };
        await collector.saveConsumableTracking();
        expect(store.writes).toEqual([]);

        store.unavailable = false;
        collector.consumableTracker.actualConsumed['/items/tea'] = 4;
        await collector.saveConsumableTracking();

        expect(store.writes[0][1].actualConsumed).toEqual({ '/items/tea': 4 });
    });

    test('a probe that succeeded stands in for the next few seconds of saves', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
            await collector.saveConsumableTracking();
            await collector.saveConsumableTracking();
            expect(store.probes).toBe(1);
            // The player's own tracker twice; the party records, unchanged the second time, once
            expect(store.writes).toHaveLength(4);

            vi.setSystemTime(new Date('2026-08-03T01:00:06Z'));
            await collector.saveConsumableTracking();
            expect(store.probes).toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    test('a failed probe is not cached, so the very next save asks again', async () => {
        store.unavailable = true;
        await collector.saveConsumableTracking();
        await collector.saveConsumableTracking();
        expect(store.probes).toBe(2);
        expect(store.writes).toEqual([]);
    });

    test('a wave writes the trackers once, not once per tracker group', async () => {
        fighting(ZONE);
        await collector.onNewBattle({
            battleId: 1,
            combatStartTime: '2026-08-03T01:00:00Z',
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        const trackerWrites = store.writes.filter(([key]) => key.startsWith('consumableTracker_'));
        expect(trackerWrites).toHaveLength(1);
        expect(store.probes).toBe(1);
    });

    test('a probe slower than its own trust window still covers the saves that follow it', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
            store.probeDelayMs = 8000;
            const first = collector.saveConsumableTracking();
            await vi.advanceTimersByTimeAsync(8000);
            await first;
            expect(store.probes).toBe(1);

            await collector.saveConsumableTracking();
            expect(store.probes).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });

    test('saves that arrive while a probe is still reading share it', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-03T01:00:00Z'));
            store.probeDelayMs = 3000;
            const saves = [collector.saveConsumableTracking(), collector.saveConsumableTracking()];
            await vi.advanceTimersByTimeAsync(3000);
            await Promise.all(saves);
            expect(store.probes).toBe(1);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('the party records are written when they change', () => {
    // The reset's own clearing writes (null) are not saves
    const partyWrites = () =>
        store.writes.filter(([key, value]) => key.startsWith('partyConsumable') && value !== null).map(([key]) => key);

    test('a solo character writes the empty party records once, not on every save', async () => {
        await collector.saveConsumableTracking();
        await collector.saveConsumableTracking();
        await collector.saveConsumableTracking();

        expect(partyWrites()).toEqual(['partyConsumableTrackers_me', 'partyConsumableSnapshots_me']);
    });

    test('a changed snapshot is written, an unchanged one is not', async () => {
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 5 } };
        await collector.saveConsumableTracking();
        await collector.saveConsumableTracking();
        expect(partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'))).toHaveLength(1);

        collector.partyConsumableSnapshots.Ally['/items/tea'] = 4;
        await collector.saveConsumableTracking();
        expect(partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'))).toHaveLength(2);
    });

    test('a value that goes back to an earlier one is written again', async () => {
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 5 } };
        await collector.saveConsumableTracking();
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 4 } };
        await collector.saveConsumableTracking();
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 5 } };
        await collector.saveConsumableTracking();

        expect(partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'))).toHaveLength(3);
    });

    test('a write that did not land is tried again by the next save', async () => {
        store.setResult = false;
        await collector.saveConsumableTracking();
        store.setResult = true;
        await collector.saveConsumableTracking();

        expect(partyWrites()).toEqual([
            'partyConsumableTrackers_me',
            'partyConsumableSnapshots_me',
            'partyConsumableTrackers_me',
            'partyConsumableSnapshots_me',
        ]);
    });

    test('a sync pull or another tab writing the key makes the same local value be written again', async () => {
        const snapshots = () => partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'));
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 5 } };
        await collector.saveConsumableTracking();
        await collector.saveConsumableTracking();
        expect(snapshots()).toHaveLength(1);

        // A pull (putAll announces 'local' outside the collector's own set) replaces the stored record
        store.emit({ storeName: 'combatStats', keys: ['partyConsumableSnapshots_me'], origin: 'local' });
        await collector.saveConsumableTracking();
        expect(snapshots()).toHaveLength(2);

        // Another tab's write, once committed
        store.emit({ storeName: 'combatStats', keys: ['partyConsumableSnapshots_me'], origin: 'remote' });
        await collector.saveConsumableTracking();
        expect(snapshots()).toHaveLength(3);
    });

    test('its own writes, their commits and other keys do not forget anything', async () => {
        const snapshots = () => partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'));
        collector.partyConsumableSnapshots = { Ally: { '/items/tea': 5 } };
        await collector.saveConsumableTracking();

        store.emit({ storeName: 'combatStats', keys: ['partyConsumableSnapshots_me'], origin: 'commit' });
        store.emit({ storeName: 'combatStats', keys: ['somethingElse_me'], origin: 'remote' });
        store.emit({ storeName: 'settings', keys: ['partyConsumableSnapshots_me'], origin: 'remote' });
        await collector.saveConsumableTracking();
        expect(snapshots()).toHaveLength(1);

        // A write that lists no keys may have touched anything
        store.emit({ storeName: 'combatStats', keys: null, origin: 'local' });
        await collector.saveConsumableTracking();
        expect(snapshots()).toHaveLength(2);
    });

    test('a reset and a load both make the next save write again', async () => {
        await collector.saveConsumableTracking();
        await collector.resetConsumableTracking();
        await collector.saveConsumableTracking();
        expect(partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'))).toHaveLength(2);

        await collector.loadConsumableTracking();
        await collector.saveConsumableTracking();
        expect(partyWrites().filter((key) => key.startsWith('partyConsumableSnapshots'))).toHaveLength(3);
    });
});

describe('a character switch landing inside the readability probe', () => {
    test('the run and the trackers are not filed under the arriving character', async () => {
        fighting(ZONE);
        // `storeReadable` awaits a real read whenever its five-second probe is
        // cold, which is exactly the state right after a switch
        store.onProbe = () => {
            store.onProbe = null;
            store.characterId = 'iron456';
        };

        await collector.onNewBattle({
            battleId: 1,
            combatStartTime: '2026-08-03T01:00:00Z',
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        expect(store.writes.map(([key]) => key).filter((key) => key.endsWith('_iron456'))).toEqual([]);
    });
});

describe('coming back to a run already in progress', () => {
    test('the last run is there before any battle starts', async () => {
        store.saved = snapshot(0);
        fighting(ZONE);

        await collector.initialize();

        // The failure this catches is silent: nothing throws, the overlay simply
        // says "No loot tracked yet" for a whole wave
        expect(collector.getLatestData()?.players?.[0]?.name).toBe('Millennium44');
    });

    test('nothing stored is still nothing, rather than an empty run', async () => {
        // A row with zeroes behind it reads as a real measurement of a run going
        // badly, which is worse than a row that says it has nothing
        await collector.initialize();

        expect(collector.getLatestData()).toBeNull();
    });

    test('a run that finished while the tab was closed is archived, not dropped', async () => {
        // The restored run never sees another new_battle of its own — it ended
        // offline — so the only sign it ever happened is `this.sessionKey`
        // being set to it. Without that, the first new_battle after reload (a
        // different, already-running fight) would find `this.sessionKey` still
        // null and skip archiving the restored run entirely.
        store.saved = snapshot(30, ZONE);
        fighting(ZONE);
        await collector.initialize();

        await collector.onNewBattle({
            battleId: 1,
            combatStartTime: '2026-08-03T05:00:00Z', // a later run, different key
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        expect(archiveSession).toHaveBeenCalledTimes(1);
        expect(archiveSession.mock.calls[0][0].combatStartTime).toBe(snapshot(30, ZONE).combatStartTime);
    });

    test('new_battle for the same restored run does not archive it against itself', async () => {
        store.saved = snapshot(1, ZONE);
        fighting(ZONE);
        await collector.initialize();

        await collector.onNewBattle({
            battleId: 2,
            combatStartTime: store.saved.combatStartTime,
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        expect(archiveSession).not.toHaveBeenCalled();
    });

    test('labyrinth rooms are not archived as runs, and the zone runs either side of them are', async () => {
        // Every labyrinth room states its own combatStartTime, so each room
        // read as a finished run when the next arrived and filled the capped
        // archive with rooms
        const battle = (combatStartTime, battleId = 1) =>
            collector.onNewBattle({
                battleId,
                combatStartTime,
                players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
            });
        await collector.initialize();

        fighting(ZONE);
        await battle('2026-08-03T01:00:00Z', 40);
        fighting('/actions/labyrinth/explore');
        await battle('2026-08-03T02:00:00Z');
        await battle('2026-08-03T02:01:00Z');
        await battle('2026-08-03T02:02:00Z');
        fighting(ZONE);
        await battle('2026-08-03T03:00:00Z');
        await battle('2026-08-03T04:00:00Z');

        const archived = archiveSession.mock.calls.map(([run]) => run.combatStartTime);
        expect(archived).toEqual(['2026-08-03T01:00:00Z', '2026-08-03T03:00:00Z']);
    });
});

describe('deciding whether a stored run still describes anything', () => {
    test('a run still under way is shown however old the snapshot', async () => {
        // Left fighting overnight with the tab shut. The snapshot is hours stale
        // and it is still the right run — a little behind, and the next battle
        // corrects it. Blanking here is the gap this was meant to close.
        store.saved = snapshot(12 * 60);
        fighting(ZONE);

        await collector.initialize();

        expect(collector.getLatestData()).not.toBeNull();
    });

    test('a run that stopped hours ago is withheld', async () => {
        // Its per-day rates divide by a clock nobody stopped, so they decay
        // toward zero and read as a bad run rather than as no run
        store.saved = snapshot(12 * 60);
        fighting(null);

        await collector.initialize();

        expect(collector.getLatestData()).toBeNull();
    });

    test('the run you just finished stays up while you look at it', async () => {
        store.saved = snapshot(3);
        fighting(null);

        await collector.initialize();

        expect(collector.getLatestData()).not.toBeNull();
    });

    test('fighting somewhere else means this is not that run', async () => {
        // The clock would have called this fresh; the zone is what settles it
        store.saved = snapshot(1);
        fighting('/actions/combat/pirate_cove');

        await collector.initialize();

        expect(collector.getLatestData()).toBeNull();
    });

    test('live data is never withheld, whatever the clock says', async () => {
        await collector.initialize();
        collector.latestCombatData = { ...snapshot(12 * 60), restored: false };
        fighting(null);

        expect(collector.getLatestData()).not.toBeNull();
    });

    test('an old snapshot from before zones were recorded is judged on time alone', async () => {
        // Written by an earlier version, so there is no zone to compare — the
        // fallback has to be the clock rather than a crash or a silent yes
        store.saved = { ...snapshot(12 * 60), actionHrid: undefined };
        fighting(null);

        await collector.initialize();
        expect(collector.getLatestData()).toBeNull();

        collector.latestCombatData = { ...snapshot(1, undefined), restored: true };
        expect(collector.getLatestData()).not.toBeNull();
    });
});

describe('connection-interrupted flag', () => {
    const FIRST = { name: 'first socket' };
    const SECOND = { name: 'second socket' };

    /** A wave of a session, arriving on whichever socket is attached. */
    const wave = (combatStartTime = '2026-08-03T01:00:00Z', battleId = 1) =>
        collector.onNewBattle({
            battleId,
            combatStartTime,
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

    test('a close of the socket a running session is fought on flags it, snapshot and all', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(true);
        expect(collector.getLatestData().connectionInterrupted).toBe(true);
    });

    test('a session with no consumable used yet is flagged all the same', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        collector.consumableTracker.startTime = null;
        await wave();

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(true);
    });

    test('a close after switching to another zone, before its first battle, does not flag the old session', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        fighting('/actions/combat/smelly_planet');

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(false);
        expect(collector.getLatestData()?.connectionInterrupted).toBeUndefined();
    });

    test('a battle is bound to the socket that delivered it, not the most recently attached one', async () => {
        fighting(ZONE);
        // SECOND has attached, but this battle arrived on FIRST
        store.socket = SECOND;
        await collector.onNewBattle(
            {
                battleId: 1,
                combatStartTime: '2026-08-03T01:00:00Z',
                players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
            },
            { socket: FIRST }
        );

        collector.onSocketClosed(SECOND);
        expect(collector.isConnectionInterrupted()).toBe(false);
        collector.onSocketClosed(FIRST);
        expect(collector.isConnectionInterrupted()).toBe(true);
    });

    test('a session whose action was unknown when its battle arrived is never flagged', async () => {
        // The action list had not loaded yet
        fighting(null);
        store.socket = FIRST;
        await wave();
        fighting('/actions/combat/smelly_planet');

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(false);
    });

    test('a close while idle after combat stopped flags nothing', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        fighting(null);

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(false);
        expect(collector.getLatestData()?.connectionInterrupted).toBeUndefined();
    });

    test('a run only restored from storage is not flagged', async () => {
        store.saved = snapshot(1);
        fighting(ZONE);
        await collector.initialize();

        collector.onSocketClosed(FIRST);

        expect(collector.isConnectionInterrupted()).toBe(false);
    });

    test('the departing socket closing after a switch does not flag the arriving character', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();

        collector.onCharacterSwitching();
        // The hook clears its active socket as the departing one closes
        store.socket = null;
        store.characterId = 'iron456';
        collector.onSocketClosed(FIRST);
        store.socket = SECOND;
        await wave('2026-08-03T02:00:00Z');

        expect(collector.isConnectionInterrupted()).toBe(false);
        expect(collector.getLatestData().connectionInterrupted).toBeUndefined();
    });

    test('the session that was interrupted is archived with the mark, and the next starts clean', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        collector.onSocketClosed(FIRST);

        store.socket = SECOND;
        await wave('2026-08-03T05:00:00Z');

        expect(archiveSession).toHaveBeenCalledTimes(1);
        expect(archiveSession.mock.calls[0][0].connectionInterrupted).toBe(true);
        expect(collector.isConnectionInterrupted()).toBe(false);
        expect(collector.getLatestData().connectionInterrupted).toBeUndefined();
    });

    test('a reconnect inside the same session keeps the mark on its later snapshots', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        collector.onSocketClosed(FIRST);

        store.socket = SECOND;
        await wave('2026-08-03T01:00:00Z', 2);

        expect(collector.getLatestData().connectionInterrupted).toBe(true);
    });

    test('the mark is written to storage, so a reload before the next battle restores it', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        store.writes = [];

        await collector.onSocketClosed(FIRST);

        expect(store.writes).toHaveLength(1);
        expect(store.writes[0][0]).toBe('latestCombatRun_me');
        expect(store.writes[0][1].connectionInterrupted).toBe(true);
        expect(store.writes[0][1]).not.toHaveProperty('restored');
    });

    test('a marked session restored after a reload keeps the mark on its next battle', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        await collector.onSocketClosed(FIRST);
        const persisted = store.writes.at(-1)[1];

        // Reload: everything in memory is gone, the stored snapshot carries the mark
        collector.onCharacterSwitching();
        collector.isInitialized = false;
        _resetReadProbe();
        store.saved = persisted;
        await collector.initialize();

        store.socket = SECOND;
        await wave('2026-08-03T01:00:00Z', 2);

        expect(collector.isConnectionInterrupted()).toBe(true);
        expect(collector.getLatestData().connectionInterrupted).toBe(true);
    });

    test('the mark is not written under a character who became current while the probe was open', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        store.writes = [];
        _resetReadProbe();
        store.onProbe = () => {
            store.characterId = 'iron456';
        };

        await collector.onSocketClosed(FIRST);

        expect(store.writes).toEqual([]);
    });

    test('a close that flags nothing writes nothing', async () => {
        fighting(ZONE);
        store.socket = FIRST;
        await wave();
        fighting(null);
        store.writes = [];

        await collector.onSocketClosed(FIRST);

        expect(store.writes).toEqual([]);
    });
});

describe.each([
    ['a right clock', 0],
    ['a clock 3 hours fast', 3 * 3_600_000],
    ['a clock 3 hours slow', -3 * 3_600_000],
])('server stamps on %s', (_name, skew) => {
    const SERVER = Date.parse('2026-12-20T12:00:00.000Z');
    const at = (ms) => new Date(SERVER + ms).toISOString();
    /** The device reads `skew` off the server, and has heard the server's time once */
    const learn = () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        learnServerClock(SERVER);
    };

    afterEach(() => {
        resetServerClock();
        vi.useRealTimers();
    });

    test('a new battle measures the run on the clock the trackers use', async () => {
        learn();
        fighting(ZONE);
        collector.consumableTracker.startTime = Date.now() - 600_000;
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };
        collector.consumableTracker.runKey = at(-900_000);

        await collector.onNewBattle({
            battleId: 5,
            combatStartTime: at(-900_000),
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        expect(collector.latestCombatData.durationSeconds).toBe(900);
        // A run measured short would read as a new one and throw the counts away
        expect(collector.consumableTracker.actualConsumed).toEqual({ '/items/tea': 3 });
    });

    test('one completion handled hours late does not reset the consumable counts', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(SERVER + skew);
        resetServerClock();
        // Handled three hours after it was stamped, as after a sleep
        observeMessage('action_completed', { endCharacterAction: { updatedAt: at(-3 * 3_600_000) } });
        fighting(ZONE);
        collector.consumableTracker.startTime = Date.now() - 600_000;
        collector.consumableTracker.actualConsumed = { '/items/tea': 3 };
        const started = new Date(Date.now() - 900_000).toISOString();
        collector.consumableTracker.runKey = started;

        await collector.onNewBattle({
            battleId: 5,
            combatStartTime: started,
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });

        expect(collector.latestCombatData.durationSeconds).toBe(900);
        expect(collector.consumableTracker.actualConsumed).toEqual({ '/items/tea': 3 });
    });
});

describe('the difficulty tier a run records', () => {
    const wave = (combatStartTime, battleId) =>
        collector.onNewBattle({
            battleId,
            combatStartTime,
            players: [{ character: { id: 'me', name: 'Millennium44' }, loot: {}, consumables: [] }],
        });
    const atTier = (difficultyTier) => {
        store.actions = [{ actionHrid: ZONE, difficultyTier, isDone: false }];
    };
    const START = '2026-08-03T01:00:00Z';

    test('is taken from the running action', async () => {
        atTier(2);
        await wave(START, 1);

        expect(collector.getLatestData().difficultyTier).toBe(2);
    });

    test("takes the second battle's reading over the first, which can predate the queue update", async () => {
        atTier(0);
        await wave(START, 1);
        atTier(3);
        await wave(START, 2);

        expect(collector.getLatestData().difficultyTier).toBe(3);
    });

    test('is mixed for good once a run is seen at two tiers', async () => {
        atTier(2);
        await wave(START, 1);
        await wave(START, 2);
        atTier(3);
        await wave(START, 3);
        atTier(2);
        await wave(START, 4);

        expect(collector.getLatestData().difficultyTier).toBeNull();
    });

    test('starts afresh with the next run, and the ended run is archived with its own', async () => {
        atTier(2);
        await wave(START, 1);
        atTier(3);
        await wave('2026-08-03T02:00:00Z', 1);

        expect(archiveSession.mock.calls[0][0].difficultyTier).toBe(2);
        expect(collector.getLatestData().difficultyTier).toBe(3);
    });

    test('is left off when no combat action can be read', async () => {
        await wave(START, 1);

        expect(collector.getLatestData()).not.toHaveProperty('difficultyTier');
    });
});

describe('the dungeon loot clock on a snapshot', () => {
    const START = '2026-08-03T01:00:00Z';
    const at = (seconds) => Date.parse(START) + seconds * 1000;
    let now = 0;

    /** Fight until `seconds`, heard from all the way, then receive wave `wave` of run `run` */
    const battle = async (seconds, run, chests, { wave = 1, silent = false, start = START } = {}) => {
        for (let t = now + 100; !silent && t < seconds; t += 100) collector.noteBattleTraffic(at(t));
        now = seconds;
        vi.setSystemTime(at(seconds));
        await collector.onNewBattle({
            battleId: run,
            wave,
            combatStartTime: start,
            players: ['A', 'B'].map((name, index) => ({
                character: { id: index === 0 ? 'me' : name, name },
                totalLootMap: chests ? { x: { itemHrid: '/items/constellation_chest', count: chests } } : {},
            })),
        });
        return collector.getLatestData().players.map((player) => player.dungeonClock);
    };
    const reload = async () => {
        store.saved = JSON.parse(JSON.stringify(collector.getLatestData()));
        collector.onCharacterSwitching();
        await collector.loadLatestData();
    };

    beforeEach(() => {
        now = 0;
        vi.useFakeTimers();
        vi.setSystemTime(at(0));
        fighting('/actions/combat/constellation_temple');
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    test('one run clock for the party, each with their own chest count', async () => {
        await battle(5, 1, 0);
        await battle(1699, 2, 1);
        await battle(3382, 3, 2);
        const [mine, theirs] = await battle(4983, 4, 3);

        expect(mine).toMatchObject({ partyChests: 6, chests: 3, runStartSeconds: 4983, timedRuns: 3 });
        expect(theirs).toEqual(mine);
    });

    test('a failed run moves the run start and is not counted as a clear', async () => {
        await battle(5, 1, 0);
        await battle(1699, 2, 1);
        await battle(2400, 2, 1, { wave: 30 });
        const [mine] = await battle(2500, 3, 1);

        expect(mine).toMatchObject({ runStartSeconds: 2500, runSeconds: 1694, timedRuns: 1 });
    });

    test('a run that began while nobody was watching has no known start', async () => {
        await battle(5, 1, 0);
        await battle(1699, 2, 1);
        const [mine] = await battle(6000, 4, 3, { silent: true });

        expect(mine).toMatchObject({ runStartSeconds: null, timedRuns: 1 });
    });

    test('a reload within the same run keeps its start, one past it does not', async () => {
        await battle(5, 1, 0);
        await battle(1699, 2, 1);
        await reload();
        expect((await battle(1750, 2, 1, { wave: 2, silent: true }))[0].runStartSeconds).toBe(1699);

        await reload();
        store.saved = { ...store.saved, timestamp: at(1750) };
        expect((await battle(6000, 4, 3, { silent: true }))[0].runStartSeconds).toBeNull();
    });

    test('a new combat session and a character switch start the clock over', async () => {
        await battle(5, 1, 0);
        await battle(1699, 2, 1);
        now = 1800;
        const [fresh] = await battle(1830, 1, 0, { start: new Date(at(1800)).toISOString() });
        expect(fresh).toMatchObject({ partyChests: 0, runStartSeconds: 30, timedRuns: 0 });

        collector.onCharacterSwitching();
        expect((await battle(1900, 2, 1, { wave: 4 }))[0]).toMatchObject({ runStartSeconds: null, timedRuns: 0 });
    });

    test('a run that is not a dungeon stores no clock', async () => {
        fighting(ZONE);
        const [mine] = await battle(5, 1, 0);

        expect(mine).toBeUndefined();
        expect(collector.getLatestData().players[0]).not.toHaveProperty('dungeonClock');
    });
});
