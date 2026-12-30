/**
 * A labyrinth run across a page reload: what the ledger keeps of it, driven through the real message handler with a
 * fresh copy of every module per page (only the stored records outlive one).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLabyrinthUpdated } from '../../__fixtures__/wire/labyrinth.js';

const disk = vi.hoisted(() => ({
    map: new Map(),
    failWrites: false,
    failKey: null,
    loseAnswer: null,
    failReads: false,
    damaged: null,
    gate: null,
}));
const game = vi.hoisted(() => ({ characterId: 'char1', seed: null, ws: {}, told: [] }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => structuredClone(disk.map.get(key)) ?? fallback,
        tryGet: async (key) => {
            if (disk.gate) await disk.gate;
            if (disk.failReads || key === disk.damaged) return null;
            const value = structuredClone(disk.map.get(key));
            return { found: value != null, value: value ?? null };
        },
        set: async (key, value) => {
            if (disk.failWrites || key === disk.failKey) return false;
            disk.map.set(key, structuredClone(value));
            if (key === disk.loseAnswer) return false;
            return true;
        },
        update: async (key, mutate) => {
            if (disk.failWrites || key === disk.failKey || key === disk.damaged) return null;
            if (disk.failReads && key.startsWith('labyrinthRunInProgress')) return null;
            const next = mutate(structuredClone(disk.map.get(key)), disk.map.has(key));
            if (next !== undefined) disk.map.set(key, structuredClone(next));
            if (key === disk.loseAnswer) return null;
            return { written: next !== undefined, value: next };
        },
        putIfDamaged: async (key, _store, value) => {
            if (key !== disk.damaged) return { written: false, reason: 'readable' };
            disk.damaged = null;
            disk.map.set(key, structuredClone(value));
            return { written: true };
        },
        delete: async (key) => disk.map.delete(key),
        getAllKeys: async () => [...disk.map.keys()],
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        isFromActiveSocket: () => true,
        emit: (...told) => game.told.push(told),
        get characterData() {
            return game.seed ? { labyrinth: game.seed } : null;
        },
    },
}));
vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => {
            game.ws[type] = handler;
        },
        off: () => {},
    },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

const RUN = '2026-12-27T00:00:00.123Z';
const NEXT_RUN = '2026-12-27T05:00:00.000Z';
const OPEN = 'labyrinthRunInProgress_char1';
const COMBAT = '/labyrinth_room_types/combat';
const gridOf = (rows) =>
    rows.map((row) =>
        [...row].map((ch) =>
            ch === '.'
                ? null
                : ch === 'x'
                  ? { roomType: '', isCleared: true }
                  : { roomType: COMBAT, recommendedLevel: 30, ...(ch === 'e' ? { entryCount: 1 } : {}) }
        )
    );
const LOST = ['xe..', 'c...', '....', '....'];
const FRESH = ['xc..', 'c...', '....', '....'];
const LIT = ['xccc', 'cccc', 'cccc', 'ccc.'];
const NEAR = ['xxxx', 'cccx', 'cccx', 'ccc.'];
const DONE = ['xxxx', 'cccx', 'cccx', 'cccx'];

/** What the game would report now; a page only ever sees it through messages */
let world;
let page;
const settle = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
};
const lab = () => ({
    isActive: true,
    startedAt: world.startedAt,
    currentFloor: world.floor,
    torchCount: world.torch,
    shroudCount: 6,
    beaconCount: world.beacon,
    roomData: gridOf(world.rows),
    lootedItemsData: JSON.stringify({ '/items/labyrinth_token': world.tokens }),
    totalTreasureRooms: 2,
});
const send = (over = {}) => {
    Object.assign(world, over);
    game.ws.labyrinth_updated({ type: 'labyrinth_updated', labyrinth: lab() });
};
/** The captured ending: every count at 0, no grid, and still the run's own start stamp */
const over = () => buildLabyrinthUpdated('exit', { startedAt: world.startedAt, currentFloor: world.floor });
const end = async () => {
    game.ws.labyrinth_updated(over());
    await settle();
};
/** A new page: no module state, the login data as the game sends it */
const load = async (seed = lab()) => {
    vi.resetModules();
    game.ws = {};
    game.seed = seed;
    page = (await import('./labyrinth-run-ledger.js')).default;
    page.initialize();
    await settle();
};
const begin = async (startedAt = RUN) => {
    world = { startedAt, floor: 1, torch: 85, beacon: 9, tokens: 0, rows: FRESH };
    await load();
};
/** One beacon, seven torches and three tokens, then the way down; the exit pays `reward` more tokens */
const walk = async (reward = 0) => {
    send({ beacon: world.beacon - 1, rows: LIT });
    let rows = [...LIT];
    for (const [x, y] of [
        [1, 0],
        [2, 0],
        [3, 0],
        [3, 1],
        [3, 2],
    ]) {
        rows = rows.map((row, i) => (i === y ? `${row.slice(0, x)}x${row.slice(x + 1)}` : row));
        send({ torch: world.torch - 1, rows });
    }
    expect(rows).toEqual(NEAR);
    send({ torch: world.torch - 1, tokens: world.tokens + 3 });
    send({ torch: world.torch - 1, rows: DONE, tokens: world.tokens + reward });
    send({ floor: world.floor + 1, rows: FRESH });
    await settle();
};
const ring = (id = 'char1') => disk.map.get(`labyrinthRunLedger_${id}`) || [];
const wholes = (run) =>
    Object.entries(run.floors)
        .filter(([, entry]) => !entry.partial)
        .map(([floor]) => Number(floor));
const FLOOR = {
    beacons: 1,
    partial: false,
    gain: { loot: { '/items/labyrinth_token': 3 }, torch: 7, chests: 2, planned: 1 },
};

beforeEach(() => {
    disk.map.clear();
    Object.assign(disk, {
        failWrites: false,
        failKey: null,
        loseAnswer: null,
        failReads: false,
        damaged: null,
        gate: null,
    });
    game.characterId = 'char1';
    game.told = [];
    // The ledger is ordered by when runs ended: no two of them in one millisecond
    let now = Date.parse(RUN);
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
});
afterEach(() => {
    page?.cleanup();
    vi.restoreAllMocks();
});

describe('a labyrinth run across a reload', () => {
    test('the finished floors, the start and the spend come back; the floor being walked stays partial', async () => {
        await begin();
        await walk();
        await walk();
        send({ beacon: 6, rows: LIT });
        send({ torch: world.torch - 1, rows: ['xxcc', ...LIT.slice(1)] });
        await load();
        send({ torch: world.torch - 1, rows: ['xxxc', ...LIT.slice(1)] });
        await end();
        const [run] = ring();
        expect(ring()).toHaveLength(1);
        expect(run.floors[1]).toMatchObject(FLOOR);
        expect(run.floors[2]).toMatchObject(FLOOR);
        // The beacon placed before the reload is still counted on it
        expect(run.floors[3]).toMatchObject({ partial: true, beacons: 1, spent: { beacon: 1 } });
        expect(run.floors[3].gain).toBeUndefined();
        expect(run).toMatchObject({
            startTrusted: true,
            start: { torch: 85, beacon: 9 },
            spent: { torch: 16, beacon: 3 },
        });
        expect(run.left.torch).toBe(85 - 16);
        expect(run.walking).toBeUndefined();
        expect(disk.map.get(OPEN)).toBeNull();
    });

    test('two reloads, on one floor and floors apart, count nothing twice', async () => {
        await begin();
        await walk();
        send({ torch: world.torch - 1, beacon: 7, rows: LIT });
        await load();
        await load();
        send({ torch: world.torch - 1, rows: DONE });
        send({ floor: 3, rows: FRESH });
        await settle();
        await walk();
        await load();
        await end();
        const [run] = ring();
        expect(wholes(run)).toEqual([1, 3]);
        expect(run.spent).toEqual({ torch: 7 + 2 + 7, shroud: 0, beacon: 3 });
        expect(run.start.torch).toBe(85);
        expect(run.left.torch).toBe(85 - 16);
    });

    test('a reload at the door of a floor leaves that floor whole, one after a lost room does not', async () => {
        await begin();
        await walk();
        await load();
        await walk();
        send({ torch: world.torch - 1 });
        await load();
        await walk();
        await end();
        expect(wholes(ring()[0])).toEqual([1, 2]);
        expect(ring()[0].floors[3].partial).toBe(true);
    });

    test('supplies bought after the last floor closed do not hide what was spent', async () => {
        await begin();
        await walk();
        send({ torch: world.torch + 20 });
        send({ torch: world.torch - 5 });
        await settle();
        await load();
        await end();
        expect(ring()[0]).toMatchObject({ startTrusted: true, spent: { torch: 12 } });
        // Bought with no page watching: the spend is only a lower bound, and is not trusted
        await begin(NEXT_RUN);
        await walk();
        world.torch += 20;
        await load();
        await end();
        expect(ring()[0]).toMatchObject({ startTrusted: false, spent: { torch: 7 } });
    });

    test('another run takes nothing from the kept one, which is filed as it was last seen', async () => {
        await begin();
        await walk();
        world = { startedAt: NEXT_RUN, floor: 2, torch: 60, beacon: 5, tokens: 1, rows: LIT };
        await load();
        await end();
        const [later, earlier] = [...ring()].sort((a, b) => b.key.localeCompare(a.key));
        expect(ring()).toHaveLength(2);
        expect(Object.keys(later.floors)).toEqual(['2']);
        expect(earlier).toMatchObject({ key: RUN, endedByInference: true, floors: { 1: FLOOR } });
        expect(earlier.at).toBeUndefined();
        expect(earlier.endedAt).toBeGreaterThan(0);
    });

    test('a run that ended with no page open is filed once, and not again when it was already recorded', async () => {
        await begin();
        await walk();
        const kept = structuredClone(disk.map.get(OPEN));
        await load(over().labyrinth);
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({ endedByInference: true, floors: { 1: FLOOR } });
        // The record is still there (the clearing write failed): the ring's copy stands
        disk.map.set('labyrinthRunLedger_char1', [{ ...ring()[0], endedByInference: false, left: { torch: 3 } }]);
        disk.map.set(OPEN, kept);
        await load(over().labyrinth);
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({ endedByInference: false, left: { torch: 3 } });
    });

    test('a run with no stamp takes nothing back and writes nothing', async () => {
        await begin();
        await walk();
        const kept = structuredClone(disk.map.get(OPEN));
        world.startedAt = undefined;
        await load();
        expect(page.state.run).toBeNull();
        send({ torch: world.torch - 1 });
        await settle();
        expect(disk.map.get(OPEN)).toEqual(kept);
        expect(ring()).toEqual([]);
    });

    test('the server spelling the start at another precision is the same run', async () => {
        await begin('2026-12-27T00:00:00.122854633Z');
        await walk();
        world.startedAt = RUN;
        await load();
        await end();
        expect(ring()).toHaveLength(1);
        expect(wholes(ring()[0])).toEqual([1]);
    });

    test('each character keeps its own run through a switch, a read still out included', async () => {
        await begin();
        await walk();
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        await load();
        // Same start stamp on the other character: only the owner tells them apart
        game.characterId = 'char2';
        page.disable();
        game.seed = { ...lab(), currentFloor: 4 };
        page.initialize();
        disk.gate = null;
        open();
        await settle();
        expect(Object.keys(page.state.run.floors)).toEqual(['4']);
        await end();
        expect(Object.keys(ring('char2')[0].floors)).toEqual(['4']);
        game.characterId = 'char1';
        page.disable();
        game.seed = lab();
        page.initialize();
        await settle();
        await end();
        expect(wholes(ring('char1')[0])).toEqual([1]);
    });

    test('a run that ends before the kept record was read still gets it', async () => {
        await begin();
        await walk();
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        await load();
        game.ws.labyrinth_updated(over());
        disk.gate = null;
        open();
        await settle();
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({
            startTrusted: true,
            start: { torch: 85 },
            spent: { torch: 7 },
            floors: { 1: FLOOR },
        });
    });

    test('a failed write is tried again, and an unreadable record is never written over', async () => {
        await begin();
        disk.failWrites = true;
        await walk();
        // As it was written when the run began
        expect(disk.map.get(OPEN)).toMatchObject({ left: { torch: 85 }, walking: { partial: false } });
        expect(disk.map.get(OPEN)).not.toHaveProperty('floors');
        disk.failWrites = false;
        send();
        await settle();
        expect(wholes(disk.map.get(OPEN))).toEqual([1]);
        disk.failReads = true;
        await load();
        await walk();
        expect(wholes(disk.map.get(OPEN))).toEqual([1]);
        disk.failReads = false;
        send();
        await settle();
        send();
        await settle();
        expect(wholes(disk.map.get(OPEN))).toEqual([1, 2]);
        // A ring that could not be written keeps the record for the next page to file
        disk.failKey = 'labyrinthRunLedger_char1';
        await end();
        expect(ring()).toEqual([]);
        disk.failKey = null;
        await load(over().labyrinth);
        expect(wholes(ring()[0])).toEqual([1, 2]);
        expect(disk.map.get(OPEN)).toBeNull();
    });

    test('a tab that slept through a floor played in another neither spoils nor repeats it', async () => {
        await begin();
        await walk();
        const first = { page, ws: game.ws };
        send({ beacon: 7, rows: LIT });
        send({ torch: world.torch - 7, rows: DONE });
        await settle();
        // The second tab opens on floor 3, after a finish of floor 2 nobody saved, and walks floor 4 whole
        Object.assign(world, { floor: 3, rows: FRESH });
        await load();
        await walk();
        await walk();
        page.cleanup();
        ({ page } = first);
        game.ws = first.ws;
        send();
        await settle();
        await end();
        const [run] = ring();
        expect(ring()).toHaveLength(1);
        expect(run.floors[4]).toMatchObject(FLOOR);
        expect(run.floors[2].partial).toBe(true);
        expect(wholes(run)).toEqual([1, 4]);
        expect(run.spent.torch).toBe(28);
    });

    test('the exit reward stays out of the floors on both sides of a reload', async () => {
        await begin();
        await walk(5);
        await load();
        await walk(10);
        await end();
        expect(ring()[0].floors[1]).toMatchObject(FLOOR);
        expect(ring()[0].floors[2]).toMatchObject(FLOOR);
    });

    test('floors played with no page watching leave the spend untrusted, and lend nothing to the one joined', async () => {
        await begin();
        await walk();
        // A beacon placed, then a count that rises: the record now holds both for floor 2
        send({ beacon: world.beacon - 1, rows: LIT });
        send({ torch: world.torch + 20 });
        await settle();
        // Elsewhere: forty torches used and twenty bought, on the way to floor 6
        Object.assign(world, { floor: 6, torch: world.torch - 20, rows: FRESH });
        await load();
        await end();
        const [run] = ring();
        expect(run.startTrusted).toBe(false);
        expect(run.floors[6].beacons).toBe(0);
        expect(wholes(run)).toEqual([1]);
    });

    test('a run first joined part-way is no more trusted after a reload', async () => {
        await begin();
        Object.assign(world, { floor: 3, rows: LIT });
        await load();
        send({ rows: DONE });
        send({ floor: 4, rows: FRESH });
        await settle();
        await load();
        await end();
        expect(ring()[0]).toMatchObject({ startTrusted: false });
    });

    test('a room lost before the reload leaves the floor partial, on floor 1 and after a count that rose', async () => {
        await begin();
        send({ torch: world.torch - 1, rows: LOST });
        await load();
        await walk();
        await end();
        expect(ring()[0].floors[1]).toMatchObject({ partial: true });
        expect(ring()[0].floors[1].gain).toBeUndefined();
        // The record written at the rise knows of the torch even when the counts no longer show it
        await begin(NEXT_RUN);
        await walk();
        send({ torch: world.torch - 1 });
        send({ torch: world.torch + 5 });
        await settle();
        await load();
        await walk();
        await end();
        expect(wholes(ring()[0])).toEqual([1]);
    });

    test('a run never takes the floors of the one before it, still kept because it could not be filed', async () => {
        await begin();
        disk.failKey = 'labyrinthRunLedger_char1';
        await walk();
        await end();
        world = { startedAt: NEXT_RUN, floor: 1, torch: 85, beacon: 9, tokens: 0, rows: FRESH };
        send();
        await settle();
        disk.failKey = null;
        await end();
        const run = ring().find((one) => one.key === NEXT_RUN);
        expect(run.floors[1]).toMatchObject({ partial: true, beacons: 0 });
    });

    test('a tab left on an older run neither overwrites, clears nor files a later one', async () => {
        await begin();
        const later = {
            key: NEXT_RUN,
            startTrusted: true,
            floor: 2,
            left: {},
            start: {},
            spent: {},
            floors: { 1: FLOOR },
            at: 5,
        };
        disk.map.set(OPEN, structuredClone(later));
        await walk();
        expect(disk.map.get(OPEN)).toEqual(later);
        await end();
        expect(disk.map.get(OPEN)).toEqual(later);
        expect(ring().map((run) => run.key)).toEqual([RUN]);
        // Nor does a page whose login data still names the older run
        disk.map.delete('labyrinthRunLedger_char1');
        await load();
        expect(ring()).toEqual([]);
        expect(disk.map.get(OPEN)).toEqual(later);
    });

    test('a record with damaged floors gives the good ones back and is still filed', async () => {
        await begin();
        await walk();
        const kept = structuredClone(disk.map.get(OPEN));
        const damaged = { ...kept, floors: { ...kept.floors, 2: null, 3: 'x', 4: [] }, walking: 7 };
        disk.map.set(OPEN, structuredClone(damaged));
        await load();
        await walk();
        expect(Object.keys(disk.map.get(OPEN).floors)).toEqual(['1', '2']);
        await end();
        expect(wholes(ring()[0])).toEqual([1, 2]);
        disk.map.clear();
        disk.map.set(OPEN, structuredClone(damaged));
        await load(over().labyrinth);
        expect(Object.keys(ring()[0].floors)).toEqual(['1']);
        for (const junk of [7, [], { key: RUN, floors: null }, { floors: { 1: FLOOR } }]) {
            disk.map.clear();
            disk.map.set(OPEN, junk);
            await load(over().labyrinth);
            expect(ring()).toEqual([]);
        }
    });

    test('a write that throws is reported, not left unhandled, and tried again', async () => {
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const { default: storage } = await import('../../core/storage.js');
        await begin();
        const { default: live } = await import('../../core/storage.js');
        for (const store of new Set([storage, live])) {
            vi.spyOn(store, 'update').mockRejectedValue(new Error('closed'));
        }
        await walk();
        expect(spy).toHaveBeenCalledWith(expect.stringContaining('Keeping the run in progress'), expect.any(Error));
        vi.restoreAllMocks();
        send();
        await settle();
        expect(wholes(disk.map.get(OPEN))).toEqual([1]);
    });

    test('a kept run filed as the character changes goes to the character that walked it', async () => {
        await begin();
        await walk();
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        await load(over().labyrinth);
        // The id has moved on; the features have not been torn down yet
        game.characterId = 'char2';
        disk.gate = null;
        open();
        await settle();
        expect(ring('char2')).toEqual([]);
        expect(wholes(ring('char1')[0])).toEqual([1]);
        expect(disk.map.get(OPEN)).toBeNull();
    });

    const RING = 'labyrinthRunLedger_char1';
    const byKey = (key) => ring().filter((run) => run.key === key);
    const fresh = (startedAt) => ({ startedAt, floor: 1, torch: 85, beacon: 9, tokens: 0, rows: FRESH });

    test.each(['watched to its end', 'ended with no page open'])(
        'a run that was %s and cannot be filed is not replaced by the next one, and is filed once it can be',
        async (how) => {
            await begin();
            await walk();
            disk.failKey = RING;
            if (how === 'watched to its end') await end();
            world = fresh(NEXT_RUN);
            if (how === 'ended with no page open') await load();
            else send();
            await settle();
            await walk();
            expect(ring()).toEqual([]);
            expect(disk.map.get(OPEN)).toMatchObject({
                key: NEXT_RUN,
                floors: { 1: FLOOR },
                pending: [{ key: RUN, floors: { 1: FLOOR } }],
            });
            // One message later, with no floor closing: the old run is in the ledger and the new one is kept
            disk.failKey = null;
            send({ torch: world.torch - 1 });
            await settle();
            expect(byKey(RUN)).toHaveLength(1);
            expect(byKey(RUN)[0]).toMatchObject({ spent: { torch: 7 }, floors: { 1: FLOOR } });
            expect(disk.map.get(OPEN)).toMatchObject({ key: NEXT_RUN, floors: { 1: FLOOR } });
            await end();
            expect(ring()).toHaveLength(2);
        }
    );

    test('a reload while the old run cannot be filed still has it to file', async () => {
        await begin();
        await walk();
        disk.failKey = RING;
        await end();
        world = fresh(NEXT_RUN);
        send();
        await walk();
        disk.failKey = null;
        await load();
        expect(byKey(RUN)).toHaveLength(1);
        expect(wholes(byKey(RUN)[0])).toEqual([1]);
    });

    test('a ledger write that landed without its answer is not filed twice, and is tried once a message', async () => {
        await begin();
        await walk();
        disk.loseAnswer = RING;
        await end();
        expect(ring()).toHaveLength(1);
        expect(disk.map.get(OPEN)).toMatchObject({ pending: [{ key: RUN }] });
        const tries = vi.spyOn(page, '_bank');
        world = fresh(NEXT_RUN);
        send();
        await settle();
        expect(tries).toHaveBeenCalledTimes(1);
        disk.loseAnswer = null;
        send();
        await settle();
        send();
        await settle();
        expect(tries).toHaveBeenCalledTimes(2);
        expect(ring()).toHaveLength(1);
        expect(disk.map.get(OPEN)).toMatchObject({ key: NEXT_RUN, start: { torch: 85 } });
        expect(disk.map.get(OPEN)).not.toHaveProperty('pending');
    });

    test('a damaged record costs neither of two runs, a reload in the second included', async () => {
        await begin();
        disk.map.set(OPEN, { key: RUN });
        disk.damaged = OPEN;
        await load();
        await walk();
        await end();
        expect(byKey(RUN)).toHaveLength(1);
        expect(byKey(RUN)[0]).toMatchObject({ startTrusted: true, floors: { 1: FLOOR } });
        world = fresh(NEXT_RUN);
        send();
        await settle();
        await walk();
        await load();
        await walk();
        await end();
        expect(ring()).toHaveLength(2);
        expect(wholes(byKey(RUN)[0])).toEqual([1]);
        expect(wholes(byKey(NEXT_RUN)[0])).toEqual([1, 2]);
        expect(byKey(NEXT_RUN)[0]).toMatchObject({ startTrusted: true, spent: { torch: 14 } });
    });

    test('a record damaged in the middle of a run is replaced, there and at the ending', async () => {
        await begin();
        await walk();
        disk.damaged = OPEN;
        await walk();
        expect(wholes(disk.map.get(OPEN))).toEqual([1, 2]);
        disk.damaged = OPEN;
        await end();
        expect(wholes(ring()[0])).toEqual([1, 2]);
        expect(disk.damaged).toBeNull();
        expect(disk.map.get(OPEN)).toBeNull();
    });

    test.each(['a later message', 'the next load', 'the next run closing a floor'])(
        'an ending whose kept floors cannot be read is filed without them, and gets them on %s',
        async (when) => {
            await begin();
            await walk();
            disk.failReads = true;
            await load();
            await walk();
            await end();
            expect(ring()).toHaveLength(1);
            expect(ring()[0]).toMatchObject({ startTrusted: false, spent: { torch: 7 } });
            expect(wholes(ring()[0])).toEqual([2]);
            expect(disk.map.get(OPEN)).toMatchObject({ key: RUN, floors: { 1: FLOOR } });
            disk.failReads = false;
            if (when === 'a later message') game.ws.labyrinth_updated(over());
            else if (when === 'the next load') await load(over().labyrinth);
            else {
                world = fresh(NEXT_RUN);
                send();
                await settle();
                await walk();
                expect(disk.map.get(OPEN)).toMatchObject({ key: NEXT_RUN, floors: { 1: FLOOR } });
                expect(Object.keys(disk.map.get(OPEN).floors)).toEqual(['1']);
            }
            await settle();
            expect(byKey(RUN)).toHaveLength(1);
            expect(wholes(byKey(RUN)[0])).toEqual([1, 2]);
            expect(byKey(RUN)[0]).toMatchObject({ startTrusted: false, spent: { torch: 7 } });
        }
    );

    test('a run watched from the door is whole and trusted though the record was never readable', async () => {
        disk.failReads = true;
        await begin();
        await walk();
        expect(disk.map.has(OPEN)).toBe(false);
        await end();
        expect(ring()[0]).toMatchObject({ startTrusted: true, spent: { torch: 7 }, floors: { 1: FLOOR } });
    });

    test.each([
        ['the ending', 1, [1]],
        // The next run's first write finds it
        ['the ending and the next message', 2, [1, 7]],
    ])('a record unread at %s is folded in before the next run replaces it', async (_when, times, before) => {
        await begin();
        await walk();
        // What another tab added; this one never saw floor 7
        const held = structuredClone(disk.map.get(OPEN));
        disk.map.set(OPEN, { ...held, floors: { ...held.floors, 7: FLOOR } });
        const first = page._readKept.bind(page);
        let open;
        const late = new Promise((resolve) => (open = resolve));
        const reads = vi.spyOn(page, '_readKept').mockImplementationOnce(async () => {
            await late;
            return null;
        });
        reads.mockImplementation(first);
        const { default: live } = await import('../../core/storage.js');
        const updates = vi.spyOn(live, 'update');
        for (let i = 0; i < times; i++) updates.mockImplementationOnce(async () => null);
        await end();
        world = fresh(NEXT_RUN);
        // The new run reads the record while the old one is still being filed, and passes it over
        send();
        await settle();
        open();
        await settle();
        expect(byKey(RUN)[0]).toMatchObject({ startTrusted: true });
        expect(wholes(byKey(RUN)[0])).toEqual(before);
        await walk();
        expect(byKey(RUN)).toHaveLength(1);
        expect(wholes(byKey(RUN)[0])).toEqual([1, 7]);
        expect(disk.map.get(OPEN)).toMatchObject({ key: NEXT_RUN });
        expect(Object.keys(disk.map.get(OPEN).floors)).toEqual(['1']);
    });

    const THIRD_RUN = '2026-12-27T09:00:00.000Z';
    /** A whole run from the door: the message that starts it, one floor, and its end unless it is left going */
    const play = async (startedAt, { ends = true } = {}) => {
        world = fresh(startedAt);
        send();
        await settle();
        await walk();
        if (ends) await end();
    };
    const keys = () => ring().map((run) => run.key);
    const pending = () => (disk.map.get(OPEN)?.pending || []).map((run) => run.key);

    test.each(['a reload', 'a character switch and back'])(
        'two runs that end while the ledger cannot be written are both filed after %s',
        async (how) => {
            await begin();
            await walk();
            disk.failKey = RING;
            await end();
            // Moved, not copied: nothing is left to be taken for a run in progress
            expect(Object.keys(disk.map.get(OPEN))).toEqual(['pending']);
            await play(NEXT_RUN);
            expect(ring()).toEqual([]);
            const before = page;
            if (how !== 'a reload') {
                game.characterId = 'char2';
                page.disable();
                game.seed = { isActive: false };
                page.initialize();
                await settle();
                disk.failKey = null;
                game.ws.labyrinth_updated({ type: 'labyrinth_updated', labyrinth: { isActive: false } });
                await settle();
                expect(ring('char2')).toEqual([]);
                game.characterId = 'char1';
                page.disable();
                game.seed = over().labyrinth;
                page.initialize();
                await settle();
                expect(page).toBe(before);
            } else {
                await load(over().labyrinth);
                expect(ring()).toEqual([]);
                disk.failKey = null;
                game.ws.labyrinth_updated(over());
                await settle();
            }
            expect(keys()).toEqual([NEXT_RUN, RUN]);
            expect(ring().map(wholes)).toEqual([[1], [1]]);
            expect(ring().every((run) => run.startTrusted && !run.endedByInference)).toBe(true);
            expect(disk.map.get(OPEN)).toBeNull();
            await load(over().labyrinth);
            expect(keys()).toEqual([NEXT_RUN, RUN]);
        }
    );

    test('a third run is kept beside two that wait, and all three are filed once', async () => {
        await begin();
        await walk();
        disk.failKey = RING;
        await end();
        await play(NEXT_RUN);
        await play(THIRD_RUN, { ends: false });
        expect(disk.map.get(OPEN)).toMatchObject({ key: THIRD_RUN, floors: { 1: FLOOR } });
        expect(pending()).toEqual([NEXT_RUN, RUN]);
        await load();
        await walk();
        expect(wholes(disk.map.get(OPEN))).toEqual([1, 2]);
        disk.failKey = null;
        send();
        await settle();
        expect(keys()).toEqual([NEXT_RUN, RUN]);
        expect(disk.map.get(OPEN)).toMatchObject({ key: THIRD_RUN });
        expect(disk.map.get(OPEN).pending).toBeUndefined();
        await end();
        expect(keys()).toEqual([THIRD_RUN, NEXT_RUN, RUN]);
        const last = ring()[0];
        expect(last).toMatchObject({ startTrusted: true, spent: { torch: 14 } });
        expect(last.pending).toBeUndefined();
        expect(wholes(last)).toEqual([1, 2]);
    });

    test('ledger writes that land without their answer file two waiting runs once each', async () => {
        await begin();
        await walk();
        disk.loseAnswer = RING;
        await end();
        await play(NEXT_RUN);
        await load(over().labyrinth);
        disk.loseAnswer = null;
        await load(over().labyrinth);
        expect(keys().sort()).toEqual([RUN, NEXT_RUN]);
        expect(disk.map.get(OPEN)).toBeNull();
    });

    test('runs that wait are stored again when the record holding them is damaged', async () => {
        await begin();
        await walk();
        disk.failKey = RING;
        await end();
        disk.damaged = OPEN;
        await play(NEXT_RUN);
        expect(disk.damaged).toBeNull();
        expect(pending()).toEqual([NEXT_RUN, RUN]);
        disk.failKey = null;
        await load(over().labyrinth);
        expect(keys()).toEqual([NEXT_RUN, RUN]);
        // Damaged as a run ends that cannot be filed either
        disk.failKey = RING;
        await play(THIRD_RUN, { ends: false });
        disk.damaged = OPEN;
        await end();
        disk.failKey = null;
        await load(over().labyrinth);
        expect(keys()).toEqual([THIRD_RUN, NEXT_RUN, RUN]);
    });

    test('two tabs with a run waiting each lose neither', async () => {
        await begin();
        await walk();
        disk.failKey = RING;
        const first = { page, ws: game.ws };
        const older = { ...world };
        world = fresh(NEXT_RUN);
        // Opened on the later run while the first tab has not heard that its own is over
        await load();
        await walk();
        await end();
        world = older;
        first.ws.labyrinth_updated(over());
        await settle();
        first.page.cleanup();
        expect(pending().sort()).toEqual([RUN, NEXT_RUN]);
        disk.failKey = null;
        await load(over().labyrinth);
        expect(keys().sort()).toEqual([RUN, NEXT_RUN]);
        expect(ring().map(wholes)).toEqual([[1], [1]]);
    });

    test('past the bound the oldest leaves the record, is named in the log and is still filed by this page', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const said = () => warn.mock.calls.filter(([text]) => /finished runs wait/.test(text));
        await begin();
        await walk();
        const waiting = Array.from({ length: 30 }, (_, i) => ({
            key: new Date(Date.UTC(2026, 10, 30 - i)).toISOString(),
            startTrusted: true,
            endedAt: 30 - i,
        }));
        disk.map.set(OPEN, { ...disk.map.get(OPEN), pending: waiting });
        disk.failKey = RING;
        await load();
        expect(said()).toEqual([]);
        await end();
        expect(pending()).toEqual([RUN, ...waiting.slice(0, 29).map((run) => run.key)]);
        expect(said().map(([, cut]) => cut)).toEqual([[waiting[29].key]]);
        const tries = vi.spyOn(page, '_bank');
        disk.failKey = null;
        game.ws.labyrinth_updated(over());
        for (let i = 0; i < 40; i++) await settle();
        expect(tries.mock.calls[0][0].key).toBe(waiting[29].key);
        expect(tries).toHaveBeenCalledTimes(31);
        expect(ring()).toHaveLength(30);
        expect(disk.map.get(OPEN)).toBeNull();
        warn.mockRestore();
    });

    test('with several runs waiting only the oldest is tried, and all are filed once it succeeds', async () => {
        await begin();
        disk.failKey = RING;
        await walk();
        await end();
        world = fresh(NEXT_RUN);
        send();
        await walk();
        await end();
        const tries = vi.spyOn(page, '_bank');
        game.ws.labyrinth_updated(over());
        await settle();
        expect(tries.mock.calls.map(([run]) => run.key)).toEqual([RUN]);
        disk.failKey = null;
        game.ws.labyrinth_updated(over());
        await settle();
        expect(
            ring()
                .map((run) => run.key)
                .sort()
        ).toEqual([RUN, NEXT_RUN]);
        expect(ring().map(wholes)).toEqual([[1], [1]]);
    });

    test('messages that come while an ending is being filed do not start a second filing', async () => {
        await begin();
        await walk();
        const tries = vi.spyOn(page, '_bank');
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        await end();
        world = fresh(NEXT_RUN);
        send();
        send();
        await settle();
        expect(tries).toHaveBeenCalledTimes(1);
        disk.gate = null;
        open();
        await settle();
        expect(ring()).toHaveLength(1);
    });

    /** Torches used on the floor in hand, a room cleared with the last of them */
    const use = async (torches) => {
        for (let i = 0; i < torches; i++) send({ torch: world.torch - 1, rows: LIT });
        await settle();
    };

    test('a reload on the first floor keeps what the run began with and what was spent', async () => {
        world = { ...fresh(RUN), torch: 30 };
        await load();
        await use(8);
        await load();
        await end();
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({
            startTrusted: true,
            start: { torch: 30, shroud: 6, beacon: 9 },
            spent: { torch: 8, shroud: 0, beacon: 0 },
            left: { torch: 22, shroud: 6, beacon: 9 },
            floors: { 1: { partial: true } },
        });
        expect(disk.map.get(OPEN)).toBeNull();
    });

    const whole = (torch) => ({
        startTrusted: true,
        start: { torch: 85 },
        spent: { torch },
        left: { torch: 85 - torch },
    });
    test.each([
        [
            'reloaded twice, and then on floor 2',
            async () => {
                await begin();
                await use(3);
                await load();
                await use(2);
                await load();
                await use(1);
                send({ rows: DONE });
                send({ floor: 2, rows: FRESH });
                await use(1);
                await load();
                await end();
            },
            [whole(7)],
        ],
        [
            'reloaded before anything was spent',
            async () => {
                await begin();
                await load();
                await walk();
                await end();
            },
            [{ ...whole(7), floors: { 1: FLOOR } }],
        ],
        [
            'given more with no page open: a lower bound, a later reload included',
            async () => {
                await begin();
                await use(8);
                world.torch += 20;
                await load();
                await use(15);
                await load();
                await end();
            },
            [{ startTrusted: false, start: { torch: 85 }, spent: { torch: 15 }, left: { torch: 82 } }],
        ],
        [
            'given more while watched, by fewer than were spent, in a write that failed at first',
            async () => {
                await begin();
                await use(8);
                disk.failWrites = true;
                send({ torch: world.torch + 5 });
                await settle();
                disk.failWrites = false;
                await use(1);
                await load();
                await end();
            },
            [{ startTrusted: true, start: { torch: 85 }, spent: { torch: 9 }, left: { torch: 81 } }],
        ],
        [
            'first seen after a room was entered',
            async () => {
                world = { ...fresh(RUN), torch: 80, rows: LOST };
                await load();
                await use(2);
                expect(disk.map.has(OPEN)).toBe(false);
                await load();
                await use(1);
                await end();
            },
            [{ startTrusted: false, start: { torch: 78 }, spent: { torch: 1 } }],
        ],
        [
            'over before the record was read',
            async () => {
                await begin();
                await use(4);
                let open;
                disk.gate = new Promise((resolve) => (open = resolve));
                await load();
                game.ws.labyrinth_updated(over());
                disk.gate = null;
                open();
                await settle();
            },
            [whole(4)],
        ],
        [
            'begun while nothing could be written',
            async () => {
                disk.failWrites = true;
                await begin();
                await use(2);
                disk.failWrites = false;
                await use(1);
                await load();
                await end();
            },
            [whole(3)],
        ],
        [
            'on floor 2 when the page came back, at its door',
            async () => {
                await begin();
                await use(5);
                Object.assign(world, { floor: 2, rows: FRESH });
                await load();
                await walk();
                await end();
            },
            // Floors went by unseen: what was spent is known only as a fall. Floor 2 was watched whole
            [{ startTrusted: false, start: { torch: 85 }, spent: { torch: 12 }, floors: { 2: FLOOR } }],
        ],
        [
            'left there and over with no page open, which today files nothing either',
            async () => {
                await begin();
                await use(8);
                await load(over().labyrinth);
                expect(ring()).toEqual([]);
                await play(NEXT_RUN);
            },
            [{ key: NEXT_RUN, ...whole(7) }],
        ],
        [
            'left there, and the next run on when the page came back',
            async () => {
                await begin();
                await use(8);
                world = fresh(NEXT_RUN);
                await load();
                await use(2);
                await load();
                await end();
            },
            [{ key: NEXT_RUN, ...whole(2) }],
        ],
        [
            'begun while the run before it waits for the ledger',
            async () => {
                await begin();
                await walk();
                disk.failKey = RING;
                await end();
                world = fresh(NEXT_RUN);
                send();
                await use(6);
                await load();
                expect(pending()).toEqual([RUN]);
                disk.failKey = null;
                await end();
            },
            [
                { key: NEXT_RUN, ...whole(6) },
                { key: RUN, ...whole(7), floors: { 1: FLOOR } },
            ],
        ],
        ...[30, 12].map((pile) => [
            `over with no page open, then re-sent on a pile of ${pile}: only what the re-send says, untrusted`,
            async () => {
                world = { ...fresh(RUN), torch: 30 };
                await load();
                await use(4);
                send({ beacon: 8 });
                await settle();
                await load(over().labyrinth);
                world.torch = pile;
                game.ws.labyrinth_updated({ labyrinth: { ...lab(), isActive: undefined } });
                await settle();
                await end();
            },
            [{ startTrusted: false, start: { torch: pile }, spent: { torch: 0 }, left: { torch: pile } }],
        ]),
        ...[false, true].map((late) => [
            `still going, though the first message after the reload does not say so${late ? ', before the read' : ''}`,
            async () => {
                await begin();
                await use(4);
                let open;
                if (late) disk.gate = new Promise((resolve) => (open = resolve));
                await load({ ...lab(), isActive: undefined });
                game.ws.labyrinth_updated({ labyrinth: { ...lab(), isActive: undefined, torchCount: --world.torch } });
                if (!late) await settle();
                send({ torch: world.torch - 1 });
                disk.gate = null;
                open?.();
                if (!late) await settle();
                await end();
            },
            [whole(6)],
        ]),
        [
            'still going at the reload, and the next run on before the record was read',
            async () => {
                await begin();
                await use(4);
                let open;
                disk.gate = new Promise((resolve) => (open = resolve));
                await load();
                world = fresh(NEXT_RUN);
                send();
                disk.gate = null;
                open();
                await settle();
                await end();
            },
            [
                { key: NEXT_RUN, ...whole(0) },
                { key: RUN, ...whole(4), endedByInference: true },
            ],
        ],
        [
            'seen from the door by two pages that could not read at first: counted once',
            async () => {
                disk.failReads = true;
                await begin();
                const first = { page, ws: game.ws };
                await load();
                const second = game.ws;
                for (let i = 0; i < 3; i++) {
                    send({ torch: world.torch - 1, rows: LIT });
                    first.ws.labyrinth_updated({ labyrinth: lab() });
                }
                await settle();
                disk.failReads = false;
                first.ws.labyrinth_updated({ labyrinth: lab() });
                await settle();
                second.labyrinth_updated({ labyrinth: lab() });
                await settle();
                await end();
                first.page.cleanup();
            },
            [whole(3)],
        ],
        [
            're-sent after its end without saying it is over, on the restocked pile',
            async () => {
                await begin();
                await use(8);
                await end();
                Object.assign(world, { torch: 400, rows: FRESH });
                await load({ ...lab(), isActive: undefined });
                expect(disk.map.get(OPEN)).toBeNull();
                await end();
            },
            [whole(8)],
        ],
    ])('a run on its first floor, %s', async (_what, live, runs) => {
        await live();
        expect(ring()).toHaveLength(runs.length);
        runs.forEach((run, i) => expect(ring()[i]).toMatchObject(run));
        expect(disk.map.get(OPEN) ?? null).toBeNull();
        // Nothing is left that another page would file
        await load(over().labyrinth);
        expect(ring()).toHaveLength(runs.length);
    });
});
