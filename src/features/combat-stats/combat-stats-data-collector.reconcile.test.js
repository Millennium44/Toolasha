/**
 * Reconciling the consumable trackers against `new_battle` snapshots.
 *
 * The player's own consumption is counted from consumable events, which only
 * arrive while the page is listening. Before this, a closed tab, a suspended
 * page or a reconnect left that consumption uncounted while its time stayed in
 * the rate, so the rate and the runway read low after every gap. Party members
 * were tracked from snapshots but any drop over 5 between two of them was
 * thrown away, which is every drop across a gap.
 *
 * Fixtures use the game's `new_battle` shape: `players[].character.{id,name}`
 * and `players[].combatConsumables[]` entries with full item hrids and numeric
 * counts.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    characterId: 'char-self',
    actions: [],
    actionDetails: {},
    /** Persisted records by full key */
    stored: new Map(),
    /** Called inside every storage.get, so a test can land a switch inside a read */
    onGet: null,
    /** Key list of every batched read */
    batches: [],
    /** Live websocket handlers by message type */
    handlers: {},
}));

vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            (world.handlers[type] ??= []).push(handler);
        },
        off: (type, handler) => {
            world.handlers[type] = (world.handlers[type] || []).filter((h) => h !== handler);
        },
        onSocketEvent: () => {},
        offSocketEvent: () => {},
        activeGameSocket: null,
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        getCurrentActions: () => world.actions,
        getActionDetails: (hrid) => world.actionDetails[hrid] || null,
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 'ask' } }));
vi.mock('./combat-session-history.js', async () => {
    const actual = await vi.importActual('./combat-session-history.js');
    return { ...actual, archiveSession: vi.fn(async () => []) };
});
vi.mock('../../core/storage.js', () => {
    const get = async (key, _store, fallback = null) => {
        world.onGet?.(key);
        return world.stored.has(key) ? structuredClone(world.stored.get(key)) : fallback;
    };
    return {
        default: {
            get,
            getJSON: get,
            // One transaction; the per-key hook still fires for each key, in order
            tryGetMany: async (keys) => {
                world.batches.push([...keys]);
                if (world.unreadable || keys.some((key) => world.damaged?.has(key))) return null;
                const read = (key) => {
                    world.onGet?.(key);
                    return world.stored.has(key)
                        ? { found: true, value: structuredClone(world.stored.get(key)) }
                        : { found: false, value: null };
                };
                return new Map(keys.map((key) => [key, read(key)]));
            },
            tryGet: async (key) => {
                if (world.unreadable || world.damaged?.has(key)) return null;
                return world.stored.has(key)
                    ? { found: true, value: structuredClone(world.stored.get(key)) }
                    : { found: false, value: null };
            },
            set: async (key, value) => {
                if (value === null) world.stored.delete(key);
                else world.stored.set(key, structuredClone(value));
                return true;
            },
            setJSON: async () => true,
            delete: async () => true,
            getAllKeys: async () => [],
        },
    };
});

const { default: collector, _resetReadProbe } = await import('./combat-stats-data-collector.js');

const GUMMY = '/items/dragon_fruit_gummy';
const YOGURT = '/items/peach_yogurt';
const COFFEE = '/items/super_attack_coffee';
const T0 = Date.UTC(2026, 9, 26, 12, 0, 0);
const RUN = new Date(T0 - 3600 * 1000).toISOString();
const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** One `combatConsumables` entry, as the game sends it */
const slot = (itemHrid, count) => ({
    itemHash: `char-self::/item_locations/inventory::${itemHrid}::0`,
    itemHrid,
    enhancementLevel: 0,
    count,
    availableTime: null,
});

/** One `players[]` entry */
const player = (id, name, consumables) => ({
    character: { id, name },
    combatConsumables: consumables,
    totalLootMap: {},
    totalSkillExperienceMap: {},
    deathCount: 0,
    combatDetails: { combatStats: {} },
});

/**
 * A `new_battle` message.
 * @param {Object} params
 * @returns {Object}
 */
const battle = ({ battleId = 1, wave = 0, runStart = RUN, self = [], others = [] } = {}) => ({
    type: 'new_battle',
    battleId,
    wave,
    combatStartTime: runStart,
    players: [player('char-self', 'Me', self), ...others],
    monsters: [],
});

/** A `battle_consumable_ability_updated` message for one use */
const used = (itemHrid, count) => ({
    type: 'battle_consumable_ability_updated',
    consumable: { itemHrid, count, enhancementLevel: 0 },
});

const self = () => collector.consumableTracker;

/**
 * Battles 1-4 of a run, 15 s apart: enough ordinary intervals for the average
 * wave time, so a later gap's fighting time can be estimated. A gap closed by
 * battle {@link AFTER_GAP} then holds 300 waves, about 75 minutes of fighting.
 * @param {function(number): Object} make - The message for one battleId
 */
const warmUp = async (make) => {
    for (let battleId = 1; battleId <= 4; battleId++) {
        if (battleId > 1) vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(make(battleId));
    }
};
const AFTER_GAP = 304;

/** `battle_updated` ticks every 5 s for `seconds`, as a watched fight sends them */
const watch = (seconds) => {
    for (let t = 0; t < seconds; t += 5) {
        vi.advanceTimersByTime(5 * SECOND);
        for (const handler of world.handlers.battle_updated || []) handler({ type: 'battle_updated' });
    }
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    world.characterId = 'char-self';
    world.actions = [];
    world.actionDetails = {};
    world.stored = new Map();
    world.onGet = null;
    world.unreadable = false;
    world.batches = [];
    collector.cleanup();
    world.handlers = {};
    _resetReadProbe();
    collector.isInitialized = false;
    collector.onCharacterSwitching();
    // The fresh tracker a cold page load starts with
    collector.consumableTracker.startTime = null;
    collector.currentBattleId = null;
});

afterEach(() => {
    vi.useRealTimers();
});

describe('the first battle after load', () => {
    test('with no prior count it only takes a baseline', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));

        expect(self().actualConsumed[GUMMY]).toBeUndefined();
        expect(self().inventoryAmount[GUMMY]).toBe(1000);
        expect(self().excludedMs).toBe(0);
        expect(self().lastSnapshotAt).toBe(T0);
    });

    test('after a reload it credits what was used while the page was closed, from the saved observation point', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));

        // Page closed for an hour; the character kept fighting
        collector.onCharacterSwitching();
        vi.advanceTimersByTime(HOUR);
        await collector.loadConsumableTracking();
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 939)] }));

        expect(self().actualConsumed[GUMMY]).toBe(61);
        // The hour was spent consuming, so it stays in the time base
        expect(self().excludedMs).toBe(0);
        expect(collector.calcElapsedSeconds()).toBeCloseTo(HOUR / SECOND, 0);
    });

    test('counts that could not be read are not saved over, and a later load still has them', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        const stored = structuredClone(world.stored.get('consumableTracker_char-self'));

        // A reload whose read fails; storage is back by the next battle
        collector.onCharacterSwitching();
        world.unreadable = true;
        await collector.loadConsumableTracking();
        world.unreadable = false;
        await collector.onNewBattle(battle({ battleId: 5, self: [slot(GUMMY, 998)] }));
        await collector.onConsumableUsed(used(GUMMY, 997));
        expect(world.stored.get('consumableTracker_char-self')).toEqual(stored);

        collector.onCharacterSwitching();
        await collector.loadConsumableTracking();
        expect(self().actualConsumed[GUMMY]).toBe(1);
        // Read now, so saving goes on; so does a new run after an unread one
        await collector.onConsumableUsed(used(GUMMY, 996));
        expect(world.stored.get('consumableTracker_char-self').actualConsumed[GUMMY]).toBeGreaterThan(1);
    });

    test.each([
        ['partyConsumableTrackers_char-self'],
        ['partyConsumableSnapshots_char-self'],
        ['partyConsumableSnapshots'],
    ])('a damaged %s does not cost the player their own counts', async (damagedKey) => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        const party = { Mate: { [GUMMY]: 5 } };
        world.stored.set(damagedKey, party);

        collector.onCharacterSwitching();
        world.damaged = new Set([damagedKey]);
        try {
            await collector.loadConsumableTracking();
            expect(self().actualConsumed[GUMMY]).toBe(1);
            await collector.onConsumableUsed(used(GUMMY, 998));
            expect(world.stored.get('consumableTracker_char-self').actualConsumed[GUMMY]).toBe(2);
            // The one that could not be read is not written over
            expect(world.stored.get(damagedKey)).toEqual(party);
        } finally {
            world.damaged = null;
            collector.onCharacterSwitching();
        }
    });

    test.each([
        ['consumableTracker_char-self', ['consumableTracker', 'partyConsumableTrackers', 'partyConsumableSnapshots']],
        ['partyConsumableTrackers_char-self', ['partyConsumableTrackers', 'partyConsumableSnapshots']],
        ['partyConsumableSnapshots_char-self', ['partyConsumableTrackers', 'partyConsumableSnapshots']],
    ])('with %s unread, the records that go with it are not saved either', async (damagedKey, unsaved) => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        for (const base of ['partyConsumableTrackers', 'partyConsumableSnapshots']) {
            world.stored.set(`${base}_char-self`, { Mate: {} });
        }
        const before = structuredClone(world.stored);

        collector.onCharacterSwitching();
        world.damaged = new Set([damagedKey]);
        try {
            await collector.loadConsumableTracking();
            collector.partyConsumableSnapshots = { Mate: { [GUMMY]: 4 } };
            await collector.onConsumableUsed(used(GUMMY, 998));
            await collector.saveConsumableTracking();
            for (const base of ['consumableTracker', 'partyConsumableTrackers', 'partyConsumableSnapshots']) {
                const key = `${base}_char-self`;
                if (unsaved.includes(base)) expect(world.stored.get(key), key).toEqual(before.get(key));
                else expect(world.stored.get(key), key).not.toEqual(before.get(key));
            }
        } finally {
            world.damaged = null;
            collector.onCharacterSwitching();
        }
    });

    test('a party entry that is not a tracker is passed over, and saving goes on', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        world.stored.set('partyConsumableTrackers_char-self', { Mate: null });

        collector.onCharacterSwitching();
        await collector.loadConsumableTracking();
        await collector.onConsumableUsed(used(GUMMY, 998));
        expect(world.stored.get('consumableTracker_char-self').actualConsumed[GUMMY]).toBe(2);
    });

    test('after an unread load, a new run is saved as usual', async () => {
        world.unreadable = true;
        await collector.loadConsumableTracking();
        world.unreadable = false;
        await collector.onNewBattle(battle({ battleId: 5, self: [slot(GUMMY, 998)] }));
        const next = new Date(T0).toISOString();
        await collector.onNewBattle(battle({ battleId: 1, runStart: next, self: [slot(GUMMY, 990)] }));
        expect(world.stored.get('consumableTracker_char-self').runKey).toBe(next);
    });

    test('a record saved by an older build is a fresh baseline, not a gap to credit', async () => {
        world.stored.set('consumableTracker_char-self', {
            actualConsumed: { [GUMMY]: 5 },
            defaultConsumed: { [GUMMY]: 10 },
            inventoryAmount: { [GUMMY]: 1000 },
            lastUpdate: T0 - 2 * HOUR,
            elapsedMs: 600 * SECOND,
            saveTimestamp: T0 - 2 * HOUR,
        });
        await collector.loadConsumableTracking();
        await collector.onNewBattle(battle({ battleId: 300, self: [slot(GUMMY, 900)] }));

        // Its elapsed time already left the closed hours out, so crediting them would inflate the rate
        expect(self().actualConsumed[GUMMY]).toBe(5);
        expect(self().lastSnapshotAt).toBe(T0);
        expect(collector.calcElapsedSeconds()).toBeCloseTo(600, 0);
    });
});

describe('a guild trial consumable event', () => {
    test('is not counted as the player’s own consumption', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed({ ...used(GUMMY, 999), isGuildBattle: true });

        expect(self().actualConsumed[GUMMY]).toBeUndefined();
        expect(self().lastEventByItem[GUMMY]).toBeUndefined();
    });
});

describe('a normal tick', () => {
    test('events count the uses and a matching snapshot adds nothing', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(10 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().excludedMs).toBe(0);
    });

    test('uses delivered together after a stall are each counted, and a repeated event is not', async () => {
        await collector.initialize();
        const send = async (type, message) => {
            for (const handler of world.handlers[type] || []) await handler(message);
        };
        await send('new_battle', battle({ self: [slot(GUMMY, 1000), slot(COFFEE, 50)] }));
        vi.advanceTimersByTime(5 * SECOND);
        for (const count of [999, 998, 998, 997]) {
            await send('battle_consumable_ability_updated', used(GUMMY, count));
        }
        await send('battle_consumable_ability_updated', used(COFFEE, 49));
        await send('new_battle', battle({ battleId: 2, self: [slot(GUMMY, 997), slot(COFFEE, 49)] }));

        expect(self().actualConsumed[GUMMY]).toBe(3);
        expect(self().actualConsumed[COFFEE]).toBe(1);
        expect(self().inventoryAmount[GUMMY]).toBe(997);
    });

    test('a single event lost on a short gap is recovered from the snapshot', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
    });

    test('the event for a use the snapshot already credited is not counted again', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));
        // The use's event lands after the snapshot that already reflected it
        await collector.onConsumableUsed(used(GUMMY, 999));
        expect(self().actualConsumed[GUMMY]).toBe(1);

        // The next use counts as usual
        vi.advanceTimersByTime(60 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 998));
        expect(self().actualConsumed[GUMMY]).toBe(2);
    });

    test('a duplicated slot is reconciled once', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000), slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 940), slot(GUMMY, 940)] }));

        expect(self().actualConsumed[GUMMY]).toBe(60);
    });
});

describe('a gap the page did not see', () => {
    test('with consumption and no way to tell how long was spent fighting: nothing credited, the gap left out', async () => {
        // A fresh run: no wave intervals yet, so the gap's fighting time is unknown
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(8 * HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 998)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().inventoryAmount[GUMMY]).toBe(998);
        expect(self().excludedMs).toBe(8 * HOUR);
        expect(collector.calcElapsedSeconds()).toBeCloseTo(0, 0);
    });

    test('with consumption: the drop is credited and the time kept', async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000), slot(COFFEE, 500)] }));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 940), slot(COFFEE, 486)] }));

        expect(self().actualConsumed[GUMMY]).toBe(60);
        expect(self().actualConsumed[COFFEE]).toBe(14);
        expect(self().excludedMs).toBe(0);
        expect(collector.calcElapsedSeconds()).toBeCloseTo(3600, 0);
        // And the rate handed to the panel and the runway reflects it
        const row = collector.latestCombatData.players[0].consumables.find((c) => c.itemHrid === GUMMY);
        expect(row.actualConsumed).toBe(60);
        expect(row.elapsedSeconds).toBeCloseTo(3600, 0);
    });

    test('with a refill: nothing is consumption, and the unseen time is left out of the rate', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        await collector.onConsumableUsed(used(GUMMY, 99));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 2000)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().inventoryAmount[GUMMY]).toBe(2000);
        expect(self().excludedMs).toBe(HOUR);
        // Not an hour of one gummy: the hour's consumption is unknown, so the hour is not counted
        const row = collector.latestCombatData.players[0].consumables[0];
        expect(row.elapsedSeconds).toBeCloseTo(0, 0);
    });

    test('with a refill and use: a net drop within the cooldowns is credited as the net drop', async () => {
        // Refilled 20 and used 60 unseen: only the net 40 is visible
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 960)] }));

        expect(self().actualConsumed[GUMMY]).toBe(40);
        expect(self().excludedMs).toBe(0);
    });

    test('with a refill and use: a net rise credits nothing and the time is left out', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 1500)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().excludedMs).toBe(HOUR);
    });

    test('a drop no cooldown allows (items sold or moved) is rejected and the time left out', async () => {
        await collector.onNewBattle(battle({ self: [slot(COFFEE, 5552)] }));
        await collector.onConsumableUsed(used(COFFEE, 5551));
        vi.advanceTimersByTime(11 * HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(COFFEE, 1667)] }));

        expect(self().actualConsumed[COFFEE]).toBe(1);
        expect(self().inventoryAmount[COFFEE]).toBe(1667);
        expect(self().excludedMs).toBe(11 * HOUR);
    });

    test('in a dungeon, only the waves fought count as time to have consumed in', async () => {
        const DUNGEON = '/actions/combat/pirate_cove';
        world.actions = [{ actionHrid: DUNGEON, isDone: false, type: '/action_types/combat' }];
        world.actionDetails[DUNGEON] = { combatZoneInfo: { isDungeon: true, dungeonInfo: { maxWaves: 65 } } };

        // About 15 s a wave
        for (let wave = 1; wave <= 5; wave++) {
            await collector.onNewBattle(battle({ battleId: 30, wave, self: [slot(GUMMY, 1000)] }));
            vi.advanceTimersByTime(15 * SECOND);
        }
        // Ten silent hours, but only two runs of waves (~32 minutes of fighting)
        vi.advanceTimersByTime(10 * HOUR);
        await collector.onNewBattle(battle({ battleId: 32, wave: 5, self: [slot(GUMMY, 700)] }));

        // 300 gummies in ~32 minutes at one a minute is impossible
        expect(self().actualConsumed[GUMMY]).toBeUndefined();
    });
});

describe('a new battle', () => {
    test('the next battleId of the same run is an ordinary tick', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(20 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().runKey).toBe(RUN);
    });

    test('a device clock a few seconds behind the server does not reset the counts early in a run', async () => {
        // The run started "5 seconds from now" by this device's clock
        const runStart = new Date(Date.now() + 5 * SECOND).toISOString();
        await collector.onNewBattle(battle({ runStart, self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(20 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, runStart, self: [slot(GUMMY, 999)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
    });

    test('a different run seen first after a reload starts over, whatever its battleId', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        await collector.onConsumableUsed(used(GUMMY, 999));
        vi.advanceTimersByTime(20 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));

        // Closed for five hours; a new run began four hours ago and is well past battle 2
        collector.onCharacterSwitching();
        vi.advanceTimersByTime(5 * HOUR);
        await collector.loadConsumableTracking();
        const newRun = new Date(Date.now() - 4 * HOUR).toISOString();
        await collector.onNewBattle(battle({ battleId: 900, runStart: newRun, self: [slot(GUMMY, 700)] }));

        expect(self().actualConsumed[GUMMY]).toBeUndefined();
        expect(self().runKey).toBe(newRun);
        expect(self().inventoryAmount[GUMMY]).toBe(700);
    });
});

describe('a character swap mid-gap', () => {
    test("the arriving character starts from their own counts, never the departing one's", async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(HOUR);

        collector.onCharacterSwitching();
        world.characterId = 'char-alt';
        await collector.loadConsumableTracking();
        await collector.onNewBattle({
            ...battle({ battleId: 5 }),
            players: [player('char-alt', 'Alt', [slot(GUMMY, 400)])],
        });

        expect(self().actualConsumed[GUMMY]).toBeUndefined();
        expect(self().inventoryAmount[GUMMY]).toBe(400);
    });

    test('the load reads the three records in one transaction: stored ones come back, absent ones stay empty', async () => {
        world.stored.set('consumableTracker_char-self', {
            actualConsumed: { [GUMMY]: 7 },
            defaultConsumed: { [GUMMY]: 7 },
            inventoryAmount: { [GUMMY]: 900 },
            lastUpdate: null,
        });
        // The snapshots record is stored for another character only; this one has none
        world.stored.set('partyConsumableSnapshots_char-alt', { Alt: { [GUMMY]: 1 } });
        world.batches = [];

        await collector.loadConsumableTracking();

        expect(world.batches).toHaveLength(1);
        expect(world.batches[0]).toEqual(
            expect.arrayContaining([
                'consumableTracker_char-self',
                'partyConsumableTrackers_char-self',
                'partyConsumableSnapshots_char-self',
            ])
        );
        expect(self().actualConsumed[GUMMY]).toBe(7);
        expect(self().inventoryAmount[GUMMY]).toBe(900);
        expect(collector.partyConsumableTrackers).toEqual({});
        expect(collector.partyConsumableSnapshots).toEqual({});
    });

    test('a load parked on a read when the switch lands does not pour the departing record back', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(HOUR);

        // The departing character's load is reading when the switch arrives
        world.onGet = (key) => {
            if (!key.startsWith('consumableTracker_char-self')) return;
            world.onGet = null;
            collector.onCharacterSwitching();
            world.characterId = 'char-alt';
        };
        await collector.loadConsumableTracking();

        expect(self().inventoryAmount).toEqual({});
        expect(self().lastSnapshotAt).toBeNull();

        // So the arriving character's first battle is a baseline, not a 600-gummy credit
        await collector.onNewBattle({
            ...battle({ battleId: 5 }),
            players: [player('char-alt', 'Alt', [slot(GUMMY, 400)])],
        });
        expect(self().actualConsumed[GUMMY]).toBeUndefined();
    });

    test("a run read parked when the switch lands is not restored as the arriving character's", async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        collector.latestCombatData = null;
        collector.sessionKey = null;

        // The departing character's last run is being read back when the switch arrives;
        // the arriving character has never fought, so nothing of theirs replaces it
        world.onGet = (key) => {
            if (!key.startsWith('latestCombatRun_char-self')) return;
            world.onGet = null;
            collector.onCharacterSwitching();
            world.characterId = 'char-alt';
        };
        await collector.loadLatestData();

        expect(collector.getLastRun()).toBeNull();
        expect(collector.sessionKey).toBeNull();

        // So the arriving character's first battle archives nothing into their history
        const { archiveSession } = await import('./combat-session-history.js');
        archiveSession.mockClear();
        await collector.onNewBattle({
            ...battle({ battleId: 1, runStart: new Date(T0).toISOString() }),
            players: [player('char-alt', 'Alt', [slot(GUMMY, 400)])],
        });
        expect(archiveSession).not.toHaveBeenCalled();
    });
});

describe('a party', () => {
    test('each member is credited from their own entry; the player only from theirs', async () => {
        const ally = (consumables) => player('char-ally', 'Ally', consumables);
        const quiet = (consumables) => player('char-quiet', 'Quiet', consumables);

        await warmUp((battleId) =>
            battle({
                battleId,
                self: [slot(GUMMY, 1000)],
                others: [ally([slot(GUMMY, 800), slot(YOGURT, 300)]), quiet([slot(GUMMY, 50)])],
            })
        );
        vi.advanceTimersByTime(HOUR);
        // The quiet member's consumables are missing from this message
        await collector.onNewBattle(
            battle({
                battleId: AFTER_GAP,
                self: [slot(GUMMY, 1000)],
                others: [ally([slot(GUMMY, 750), slot(YOGURT, 280)]), quiet([])],
            })
        );

        const allyTracker = collector.partyConsumableTrackers.Ally;
        expect(allyTracker.actualConsumed[GUMMY]).toBe(50);
        expect(allyTracker.actualConsumed[YOGURT]).toBe(20);
        expect(allyTracker.excludedMs).toBe(0);
        // The ally's drop of the same item is never the player's
        expect(self().actualConsumed[GUMMY]).toBeUndefined();
        // Nothing is invented for the member whose data is missing
        expect(collector.partyConsumableTrackers.Quiet.actualConsumed[GUMMY] || 0).toBe(0);
        expect(collector.partyConsumableTrackers.Quiet.excludedMs).toBe(HOUR);
    });

    test('a member tracker survives a reload with its observation point', async () => {
        const ally = (consumables) => player('char-ally', 'Ally', consumables);
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)], others: [ally([slot(GUMMY, 800)])] }));

        collector.onCharacterSwitching();
        vi.advanceTimersByTime(HOUR);
        await collector.loadConsumableTracking();
        await collector.onNewBattle(
            battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 1000)], others: [ally([slot(GUMMY, 760)])] })
        );

        expect(collector.partyConsumableTrackers.Ally.actualConsumed[GUMMY]).toBe(40);
    });

    test('a member baseline whose separate snapshot write never landed is not credited twice', async () => {
        // The member tracker was saved after crediting 50 (800 -> 750), but the
        // snapshots record, written seconds later, still holds the old 800
        const at = T0 - HOUR;
        world.stored.set('consumableTracker_char-self', {
            actualConsumed: {},
            defaultConsumed: {},
            inventoryAmount: { [GUMMY]: 1000 },
            lastUpdate: null,
            elapsedMs: 0,
            saveTimestamp: at,
            trackerVersion: 2,
            startTime: null,
            excludedMs: 0,
            lastSnapshotAt: at,
            runKey: RUN,
            lastBattleId: 4,
            lastWave: 0,
            lastBattleAt: at,
            waveIntervalSum: 45,
            waveIntervalCount: 3,
        });
        world.stored.set('partyConsumableTrackers_char-self', {
            Ally: {
                actualConsumed: { [GUMMY]: 50 },
                defaultConsumed: { [GUMMY]: 10 },
                inventoryAmount: { [GUMMY]: 750 },
                elapsedMs: 600 * SECOND,
                lastUpdate: at,
                saveTimestamp: at,
                trackerVersion: 2,
                startTime: at - 600 * SECOND,
                excludedMs: 0,
                lastSnapshotAt: at,
            },
        });
        world.stored.set('partyConsumableSnapshots_char-self', { Ally: { [GUMMY]: 800 } });

        await collector.loadConsumableTracking();
        await collector.onNewBattle(
            battle({
                battleId: AFTER_GAP,
                self: [slot(GUMMY, 1000)],
                others: [player('char-ally', 'Ally', [slot(GUMMY, 750)])],
            })
        );

        expect(collector.partyConsumableTrackers.Ally.actualConsumed[GUMMY]).toBe(50);
    });
});

describe('disable and re-enable', () => {
    test('what was used while the feature was off is reconciled on the first battle back', async () => {
        await collector.initialize();
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000)] }));

        collector.cleanup();
        vi.advanceTimersByTime(HOUR);
        await collector.initialize();
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 940)] }));

        expect(self().actualConsumed[GUMMY]).toBe(60);
        collector.cleanup();
    });
});

describe('the clock and the baseline stay in step', () => {
    test('a gap left out before the clock started does not hold the time base at zero afterwards', async () => {
        // No use seen yet, so nothing has started the clock
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 2000)] }));
        await collector.onConsumableUsed(used(GUMMY, 1999));
        vi.advanceTimersByTime(60 * SECOND);

        expect(collector.calcElapsedSeconds()).toBeCloseTo(60, 0);
    });

    test('an event without a count still moves the baseline, so the next snapshot does not count it again', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 1000)] }));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onConsumableUsed({ consumable: { itemHrid: GUMMY } });
        vi.advanceTimersByTime(10 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 999)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
    });
});

describe('saving', () => {
    test('a clock that reads behind the tracking start never saves a negative elapsed time', async () => {
        // The system clock moved back an hour after tracking started
        collector.consumableTracker.startTime = Date.now() + HOUR;
        collector.partyConsumableTrackers.Ally = {
            ...collector.createPartyTracker(),
            startTime: Date.now() + HOUR,
        };
        await collector.saveConsumableTracking();

        const saved = world.stored.get('consumableTracker_char-self');
        expect(saved.elapsedMs).toBe(0);
        expect(saved.startTime).toBeLessThanOrEqual(Date.now());
        const party = world.stored.get('partyConsumableTrackers_char-self').Ally;
        expect(party.elapsedMs).toBe(0);
        expect(party.startTime).toBeLessThanOrEqual(Date.now());
    });
});

describe('the observation clock is battle traffic, not the time between snapshots', () => {
    test("an event after a silence does not shrink the other items' gap", async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000), slot(COFFEE, 500)] }));
        // Suspended for an hour with 60 gummies used unseen; a coffee event arrives first
        vi.advanceTimersByTime(HOUR);
        await collector.onConsumableUsed(used(COFFEE, 499));
        vi.advanceTimersByTime(SECOND);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 940), slot(COFFEE, 499)] }));

        expect(self().actualConsumed[GUMMY]).toBe(60);
        expect(self().actualConsumed[COFFEE]).toBe(1);
        expect(self().excludedMs).toBe(0);
    });

    test("a 240 s battle watched throughout credits a party member's four foods", async () => {
        await collector.initialize();
        const ally = (count) => player('char-ally', 'Ally', [slot(GUMMY, count)]);
        await collector.onNewBattle(battle({ self: [slot(COFFEE, 500)], others: [ally(100)] }));
        watch(240);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(COFFEE, 500)], others: [ally(96)] }));

        expect(collector.partyConsumableTrackers.Ally.actualConsumed[GUMMY]).toBe(4);
        expect(collector.partyConsumableTrackers.Ally.excludedMs).toBe(0);
    });

    test('a run of long watched battles builds a wave estimate, so a later disconnect can be credited', async () => {
        await collector.initialize();
        for (let battleId = 1; battleId <= 4; battleId++) {
            if (battleId > 1) watch(240);
            await collector.onNewBattle(battle({ battleId, self: [slot(GUMMY, 1000)] }));
        }
        expect(self().waveIntervalCount).toBe(3);

        // Disconnected for an hour: no ticks, 16 battles (~64 minutes) fought meanwhile
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: 20, self: [slot(GUMMY, 940)] }));

        expect(self().actualConsumed[GUMMY]).toBe(60);
    });

    test('a real disconnect, with no ticks, is still unobserved', async () => {
        await collector.initialize();
        const ally = (count) => player('char-ally', 'Ally', [slot(GUMMY, count)]);
        await collector.onNewBattle(battle({ self: [slot(COFFEE, 500)], others: [ally(100)] }));
        vi.advanceTimersByTime(240 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(COFFEE, 500)], others: [ally(96)] }));

        // No ticks, and no wave estimate yet: the drop cannot be bounded
        expect(collector.partyConsumableTrackers.Ally.actualConsumed[GUMMY] || 0).toBe(0);
        expect(collector.partyConsumableTrackers.Ally.excludedMs).toBe(240 * SECOND);
        expect(self().waveIntervalCount).toBe(0);
    });
});

describe('an event resuming after a silence, before the next snapshot', () => {
    test('uses recovered from before a later-started clock move the clock back to cover them', async () => {
        // No event yet, so nothing has started the clock
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 1000), slot(COFFEE, 500)] }));
        vi.advanceTimersByTime(HOUR);
        // The first event after the silence starts the clock; the snapshot a second later finds 20 gummies
        await collector.onConsumableUsed(used(COFFEE, 499));
        vi.advanceTimersByTime(SECOND);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 980), slot(COFFEE, 499)] }));

        expect(self().actualConsumed[GUMMY]).toBe(20);
        expect(self().excludedMs).toBe(0);
        // Twenty gummies over the hour they were used in, not over one second
        expect(collector.calcElapsedSeconds()).toBeCloseTo(HOUR / SECOND + 1, 0);
        const row = collector.latestCombatData.players[0].consumables.find((c) => c.itemHrid === GUMMY);
        expect(row.elapsedSeconds).toBeCloseTo(HOUR / SECOND + 1, 0);
    });

    test("the item's own event keeps its pre-silence baseline, so its missed uses are still found", async () => {
        await warmUp((battleId) => battle({ battleId, self: [slot(GUMMY, 999)] }));
        // 60 uses missed in the silence, then the event for the 61st reports 938
        vi.advanceTimersByTime(HOUR);
        await collector.onConsumableUsed(used(GUMMY, 938));
        vi.advanceTimersByTime(SECOND);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP, self: [slot(GUMMY, 938)] }));

        expect(self().actualConsumed[GUMMY]).toBe(61);
        expect(self().excludedMs).toBe(0);
        expect(self().inventoryAmount[GUMMY]).toBe(938);
        expect(collector.calcElapsedSeconds()).toBeCloseTo(HOUR / SECOND + 1, 0);

        // And the next watched use counts once
        vi.advanceTimersByTime(60 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 937));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onNewBattle(battle({ battleId: AFTER_GAP + 1, self: [slot(GUMMY, 937)] }));
        expect(self().actualConsumed[GUMMY]).toBe(62);
    });

    test('a watched event still takes its count as the baseline, so a lagging snapshot is not credited twice', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 99));
        vi.advanceTimersByTime(5 * SECOND);
        // A snapshot taken before that use
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(60 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 98));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onNewBattle(battle({ battleId: 3, self: [slot(GUMMY, 98)] }));

        expect(self().actualConsumed[GUMMY]).toBe(2);
    });
});

describe('a snapshot that lags behind a counted event', () => {
    test('does not raise the baseline, so the next snapshot does not count the use again', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(5 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 99));
        vi.advanceTimersByTime(5 * SECOND);
        // Taken before that use
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(15 * SECOND);
        // No use in between
        await collector.onNewBattle(battle({ battleId: 3, self: [slot(GUMMY, 99)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().excludedMs).toBe(0);
    });

    test('a real restock after a silence still raises the baseline and credits nothing', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        await collector.onConsumableUsed(used(GUMMY, 99));
        vi.advanceTimersByTime(HOUR);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 2000)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().reconcileBaseline[GUMMY]).toBe(2000);
        expect(self().inventoryAmount[GUMMY]).toBe(2000);

        // Uses after it are found against the restocked count
        vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(battle({ battleId: 3, self: [slot(GUMMY, 1999)] }));
        expect(self().actualConsumed[GUMMY]).toBe(2);
    });

    test('a restock bought while watched is picked up by the next event', async () => {
        await collector.onNewBattle(battle({ self: [slot(GUMMY, 100)] }));
        vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(battle({ battleId: 2, self: [slot(GUMMY, 500)] }));
        vi.advanceTimersByTime(30 * SECOND);
        await collector.onConsumableUsed(used(GUMMY, 499));
        vi.advanceTimersByTime(15 * SECOND);
        await collector.onNewBattle(battle({ battleId: 3, self: [slot(GUMMY, 499)] }));

        expect(self().actualConsumed[GUMMY]).toBe(1);
        expect(self().inventoryAmount[GUMMY]).toBe(499);
    });
});

describe('food eaten on every cooldown', () => {
    /** An hour of a food used the moment it is ready, then the figures the next battle shows */
    const eatForAnHour = async (combatStats, cooldownSeconds, mate = false) => {
        const uses = 3600 / cooldownSeconds;
        const eater = (count) => ({ ...player('other', 'Mate', [slot(GUMMY, count)]), combatDetails: { combatStats } });
        const message = (battleId, count) => {
            const made = battle({ battleId, self: [slot(GUMMY, count)], others: mate ? [eater(count)] : [] });
            if (!mate) made.players[0].combatDetails = { combatStats };
            return made;
        };
        await collector.onNewBattle(message(1, 10000));
        for (let use = 1; use <= uses; use++) {
            vi.advanceTimersByTime(cooldownSeconds * SECOND);
            await collector.onConsumableUsed(used(GUMMY, 10000 - use));
            if (use % 2 === 0) await collector.onNewBattle(message(1 + use / 2, 10000 - use));
        }
        return collector.latestCombatData.players[mate ? 1 : 0].consumables[0];
    };

    test.each([false, true])(
        'a Gluttonous Pouch at +20 runs it out a sixth sooner (party member: %s)',
        async (mate) => {
            const shown = await eatForAnHour({ foodHaste: 0.2 }, 50, mate);

            // 72 an hour, less a little for the tenth of the figure that leans on the ten-minute default
            expect(shown.consumptionRate * 3600).toBeGreaterThan(71.5);
            expect(shown.consumptionRate * 3600).toBeLessThanOrEqual(72 + 1e-9);
            // About 138 hours for the 9,928 left; it used to read 165
            expect(Math.abs(shown.timeToZeroSeconds / 3600 - 9928 / 72)).toBeLessThan(1);
        }
    );

    test('without the pouch it still never reads faster than one a minute', async () => {
        const shown = await eatForAnHour({}, 60);

        expect(shown.consumptionRate * 3600).toBeCloseTo(60, 6);
    });
});
