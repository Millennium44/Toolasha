/**
 * What a labyrinth run came to (loot, crates, start, ending, rooms and time per floor) and the tally of rooms seen,
 * driven through the real message handler with a fresh copy of every module per page. The last part runs the ledger as
 * it was before these fields existed against records that have them.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLabyrinthUpdated } from '../../__fixtures__/wire/labyrinth.js';
import { closeFloors, foldFloors, foldRoomTally, mergeFloors, roomSighting } from './labyrinth-run-floors.js';

const disk = vi.hoisted(() => ({ map: new Map(), failKeys: new Set(), damaged: null, gate: null }));
const game = vi.hoisted(() => ({ characterId: 'char1', seed: null, ws: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback = null) => structuredClone(disk.map.get(key)) ?? fallback,
        tryGet: async (key) => {
            if (disk.gate) await disk.gate;
            if (key === disk.damaged) return null;
            const value = structuredClone(disk.map.get(key));
            return { found: value != null, value: value ?? null };
        },
        // As the real one: the fold a record hands over runs inside the transaction that lands the write
        set: async (key, value, _store, _immediate, { fold } = {}) => {
            if (disk.failKeys.has(key)) return false;
            const stored = structuredClone(disk.map.get(key));
            disk.map.set(key, structuredClone(fold ? fold(stored, value) : value));
            return true;
        },
        update: async (key, mutate) => {
            if (disk.failKeys.has(key) || key === disk.damaged) return null;
            const next = mutate(structuredClone(disk.map.get(key)), disk.map.has(key));
            if (next !== undefined) disk.map.set(key, structuredClone(next));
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
        emit: () => {},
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
const RUN_MS = Date.parse(RUN);
const NEXT_RUN = '2026-12-27T05:00:00.000Z';
const RING = 'labyrinthRunLedger_char1';
const OPEN = 'labyrinthRunInProgress_char1';
const TALLY = 'labyrinthRoomTally_char1';
const TOKEN = '/items/labyrinth_token';
const BOX = '/items/purdoras_box_combat';
const CRATES = {
    tea: '/items/expert_tea_crate',
    coffee: '/items/expert_coffee_crate',
    food: '/items/expert_food_crate',
};

/** c fight, s skilling, e fight entered, t chest, d exit, r a kind nobody knows, x cleared, . hidden */
const cellOf = (ch, level) => {
    if (ch === '.') return null;
    if (ch === 'x') return { roomType: '', recommendedLevel: 0, isCleared: true };
    const type = { c: 'combat', e: 'combat', s: 'skilling', t: 'treasure', d: 'descend', r: 'rest' }[ch];
    return {
        roomType: `/labyrinth_room_types/${type}`,
        ...(type === 'combat' ? { monsterHrid: '/monsters/dryad' } : {}),
        ...(type === 'skilling' ? { skillHrid: '/skills/milking' } : {}),
        recommendedLevel: level,
        ...(ch === 'e' ? { entryCount: 1 } : {}),
    };
};
/** Levels go up along a row from the floor's lowest, so several rooms share one */
const gridOf = (rows, floor = 1) => rows.map((row) => [...row].map((ch, x) => cellOf(ch, 20 * floor + x * 5)));

const DOOR = ['xc..', 's...', '....', '....'];

let world;
let page;
const settle = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
};
const lab = () => ({
    ...buildLabyrinthUpdated('entry').labyrinth,
    startedAt: world.startedAt,
    updatedAt: new Date(world.at).toISOString(),
    currentFloor: world.floor,
    torchCount: world.torch,
    shroudCount: world.shroud,
    beaconCount: world.beacon,
    roomData: gridOf(world.rows, world.floor),
    lootedItemsData: JSON.stringify(world.loot),
    totalTreasureRooms: world.floor,
});
/** One message, ten seconds after the one before */
const send = (change = {}, over = {}) => {
    Object.assign(world, { at: world.at + 10_000 }, change);
    game.ws.labyrinth_updated({ type: 'labyrinth_updated', labyrinth: { ...lab(), ...over } });
};
const ending = () => buildLabyrinthUpdated('exit', { startedAt: world.startedAt, currentFloor: world.floor });
const end = async () => {
    game.ws.labyrinth_updated(ending());
    await settle();
};
const load = async (seed = lab(), path = './labyrinth-run-ledger.js') => {
    vi.resetModules();
    game.ws = {};
    game.seed = seed;
    page = (await import(path)).default;
    page.initialize();
    await settle();
    return page;
};
const fresh = (startedAt = RUN) => ({
    startedAt,
    at: Date.parse(startedAt),
    floor: 1,
    torch: 80,
    shroud: 6,
    beacon: 9,
    loot: {},
    rows: DOOR,
});
const begin = async (startedAt, path) => {
    world = fresh(startedAt);
    return load(undefined, path);
};
/**
 * A floor watched through, 8 messages: a fight won, a fight lost twice then won, a room shrouded, a chest, the exit, the
 * way down. Entered 4, cleared 5, seen 3 fights and 3 skilling rooms.
 */
const walk = async () => {
    const n = (hrid) => world.loot[hrid] || 0;
    send({ torch: world.torch - 1, rows: ['xe..', 's...', '....', '....'] });
    send({ rows: ['xxc.', 'sc..', '....', '....'], loot: { ...world.loot, [TOKEN]: n(TOKEN) + 2 } });
    send({ torch: world.torch - 1, rows: ['xxc.', 'se..', '....', '....'] });
    send({ rows: ['xxc.', 'sxs.', '.t..', '....'], loot: { ...world.loot, [BOX]: n(BOX) + 1 } });
    send({ shroud: world.shroud - 1, rows: ['xxc.', 'sxx.', '.ts.', '....'] });
    send({ torch: world.torch - 1, rows: ['xxc.', 'sxx.', '.xs.', '...d'] });
    send({ torch: world.torch - 1, rows: ['xxc.', 'sxx.', '.xs.', '...x'] });
    send({ floor: world.floor + 1, rows: DOOR });
    await settle();
};
const ROOMS = { entered: 4, cleared: 5, seenCombat: 3, seenSkilling: 3 };
/** What a walked floor adds to the tally: every room in sight while it was up, by its column */
const SEEN = { combat: 3, skilling: 3, levels: { 0: 1, 5: 2, 10: 3 } };

const ring = (id = 'char1') => disk.map.get(`labyrinthRunLedger_${id}`) || [];
const tally = () => disk.map.get(TALLY);
const SUPPLY_FIELDS = ['key', 'start', 'left', 'spent', 'floor', 'itemHrids', 'startTrusted', 'endedByInference'];
const supplies = (run) =>
    Object.fromEntries(SUPPLY_FIELDS.filter((field) => field in run).map((field) => [field, run[field]]));

beforeEach(() => {
    disk.map.clear();
    disk.failKeys.clear();
    Object.assign(disk, { damaged: null, gate: null });
    game.characterId = 'char1';
    let now = RUN_MS;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
});
afterEach(() => {
    page?.cleanup();
    vi.restoreAllMocks();
});

describe('what a run came to', () => {
    test('a run watched from the door to its end says what it brought, how it was entered and where it ended', async () => {
        await begin();
        await walk();
        await walk();
        send({ torch: world.torch - 1, rows: ['xe..', 's...', '....', '....'] });
        await end();
        const [run] = ring();
        expect(ring()).toHaveLength(1);
        expect(run).toMatchObject({
            loot: { [TOKEN]: 4, [BOX]: 2 },
            crates: CRATES,
            startedMs: RUN_MS,
            endedOn: { floor: 3, torch: 71, shroud: 4, beacon: 9 },
            startTrusted: true,
            floor: 3,
            start: { torch: 80, shroud: 6, beacon: 9 },
            left: { torch: 71, shroud: 4, beacon: 9 },
            spent: { torch: 9, shroud: 2, beacon: 0 },
        });
        expect(run.floors[1]).toMatchObject({ partial: false, shrouds: 1, rooms: ROOMS, ms: 80_000 });
        expect(run.floors[2]).toMatchObject({ partial: false, rooms: ROOMS, ms: 80_000 });
        expect(run.floors[3]).toMatchObject({ partial: true });
        expect(run.floors[3]).not.toHaveProperty('rooms');
        expect(run.floors[3]).not.toHaveProperty('ms');
        expect(run).not.toHaveProperty('lastGoing');
    });

    test('the captured messages: the ending empties the counts and the loot, and neither is read from it', async () => {
        await load(buildLabyrinthUpdated('entry').labyrinth);
        for (const name of ['roomClearReveal', 'lastFloor', 'newFloor', 'exit']) {
            game.ws.labyrinth_updated(buildLabyrinthUpdated(name));
        }
        await settle();
        expect(ring()[0]).toMatchObject({
            loot: {
                '/items/labyrinth_refinement_chest': 8,
                [TOKEN]: 368,
                [BOX]: 19,
                '/items/purdoras_box_skilling': 20,
            },
            crates: CRATES,
            startedMs: Date.parse('2026-11-02T00:09:55.006Z'),
            endedOn: { floor: 10, torch: 312, shroud: 12, beacon: 15 },
        });
    });

    test('what no message said is absent, never 0', async () => {
        world = fresh();
        const mute = {
            teaCrateItemHrid: undefined,
            coffeeCrateItemHrid: undefined,
            foodCrateItemHrid: undefined,
            lootedItemsData: 'not json',
        };
        await load({ ...lab(), ...mute });
        send({}, { ...mute, shroudCount: undefined });
        await end();
        const [run] = ring();
        expect(run).not.toHaveProperty('loot');
        expect(run).not.toHaveProperty('crates');
        // A side left out, and one entered with nothing as the game would send it
        page.cleanup();
        world = fresh(NEXT_RUN);
        await load({ ...lab(), ...mute, foodCrateItemHrid: '', shroudCount: undefined });
        await end();
        expect(ring()[0].crates).toEqual({ food: '' });
        expect(ring()[0].endedOn).toEqual({ floor: 1, torch: 80, beacon: 9 });
    });

    test('messages that do not say the run is going tell nothing about it', async () => {
        world = fresh();
        await load({ ...lab(), isActive: undefined });
        send({}, { isActive: undefined });
        await end();
        const [run] = ring();
        expect(run.left.torch).toBe(80);
        for (const field of ['loot', 'crates', 'startedMs', 'endedOn']) expect(run).not.toHaveProperty(field);
        expect(tally()).toBeUndefined();
    });

    test('the last loot that could be read stands, an unreadable one after it included', async () => {
        await begin();
        send({ loot: { [TOKEN]: 5, [BOX]: 1 } });
        send({}, { lootedItemsData: '{"/items/labyrinth_token":-1}' });
        expect(page.state.run.loot).toEqual({ [TOKEN]: 5, [BOX]: 1 });
        send({ loot: { [TOKEN]: 3, [BOX]: 2 } });
        expect(page.state.run.loot).toEqual({ [TOKEN]: 3, [BOX]: 2 });
        await end();
        expect(ring()[0].loot).toEqual({ [TOKEN]: 3, [BOX]: 2 });
    });

    test('the same ending twice, and after a reload, changes nothing', async () => {
        await begin();
        await walk();
        await end();
        const before = structuredClone(ring());
        await end();
        await load(ending().labyrinth);
        await end();
        expect(ring()).toEqual(before);
    });

    test('a post-run re-send puts nothing on a run recorded without a summary', async () => {
        const { loot: _l, crates: _c, startedMs: _s, endedOn: _e, ...old } = await recorded();
        disk.map.clear();
        disk.map.set(RING, [old]);
        // The re-send after a reload: no `isActive`, the grid still there, the restocked pile and an empty tally
        world.loot = {};
        await load({ ...lab(), isActive: undefined, torchCount: 400, shroudCount: 12 });
        await end();
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject(supplies(old));
        for (const field of ['loot', 'crates', 'startedMs', 'endedOn']) expect(ring()[0]).not.toHaveProperty(field);
    });

    /** One run of one whole floor, as the ledger files it */
    async function recorded(startedAt) {
        await begin(startedAt);
        await walk();
        await end();
        return structuredClone(ring()[0]);
    }

    test('a run closed because the next one had begun keeps its loot and does not say where it ended', async () => {
        await begin();
        await walk();
        world = { ...fresh(NEXT_RUN), loot: { [TOKEN]: 1 } };
        send();
        await settle();
        const [run] = ring();
        expect(run).toMatchObject({ key: RUN, endedByInference: true, loot: { [TOKEN]: 2, [BOX]: 1 }, crates: CRATES });
        expect(run).not.toHaveProperty('endedOn');
        await end();
        const next = ring().find((one) => one.key === NEXT_RUN);
        expect(next).toMatchObject({ loot: { [TOKEN]: 1 }, startedMs: Date.parse(NEXT_RUN) });
        expect(next.endedOn).toEqual({ floor: 1, torch: 80, shroud: 6, beacon: 9 });
    });

    test('a run that ended with no page open is filed with what was kept of it, and no ending', async () => {
        await begin();
        await walk();
        expect(disk.map.get(OPEN)).toMatchObject({ loot: { [TOKEN]: 2, [BOX]: 1 }, crates: CRATES, startedMs: RUN_MS });
        expect(disk.map.get(OPEN)).not.toHaveProperty('endedOn');
        await load(ending().labyrinth);
        const [run] = ring();
        expect(run).toMatchObject({ endedByInference: true, loot: { [TOKEN]: 2, [BOX]: 1 }, crates: CRATES });
        expect(run.floors[1]).toMatchObject({ rooms: ROOMS, ms: 80_000 });
        expect(run).not.toHaveProperty('endedOn');
    });

    test('a run resumed after a reload keeps what the page before it saw', async () => {
        await begin();
        await walk();
        send({ torch: world.torch - 1, rows: ['xe..', 's...', '....', '....'] });
        // The page that comes back cannot read the crates or the loot at first
        await load({ ...lab(), lootedItemsData: undefined, teaCrateItemHrid: undefined });
        expect(page.state.run).toMatchObject({ loot: { [TOKEN]: 2, [BOX]: 1 }, crates: CRATES, startedMs: RUN_MS });
        await end();
        const [run] = ring();
        expect(run).toMatchObject({ startTrusted: true, spent: { torch: 5, shroud: 1 } });
        expect(run.floors[1]).toMatchObject({ rooms: ROOMS, ms: 80_000 });
        expect(run.floors[2]).toMatchObject({ partial: true });
        expect(run.floors[2]).not.toHaveProperty('rooms');
    });

    test('a reload at the door of a floor counts its rooms and leaves its time out', async () => {
        await begin();
        await walk();
        await load();
        await walk();
        await end();
        const { floors } = ring()[0];
        expect(floors[2]).toMatchObject({ partial: false, rooms: ROOMS });
        expect(floors[2]).not.toHaveProperty('ms');
    });

    test('a floor finished before the kept record could be read, joined part-way, says nothing of its rooms', async () => {
        await begin();
        await walk();
        send({ torch: world.torch - 1 });
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        await load();
        await walk();
        await end();
        disk.gate = null;
        open();
        await settle();
        const { floors } = ring()[0];
        expect(floors[1]).toMatchObject({ rooms: ROOMS });
        expect(floors[2]).toMatchObject({ partial: true });
        for (const field of ['rooms', 'ms', 'gain']) expect(floors[2]).not.toHaveProperty(field);
    });

    test('a run that cannot be filed waits with its summary and is filed with it', async () => {
        await begin();
        await walk();
        disk.failKeys.add(RING);
        await end();
        const [waiting] = disk.map.get(OPEN).pending;
        expect(waiting).toMatchObject({ loot: { [TOKEN]: 2, [BOX]: 1 }, endedOn: { floor: 2 } });
        disk.failKeys.clear();
        await load(ending().labyrinth);
        expect(ring()).toEqual([waiting]);
        expect(disk.map.get(OPEN)).toBeNull();
    });

    test('a character change between the ending and its write files the summary with the run', async () => {
        await begin();
        await walk();
        let open;
        disk.gate = new Promise((resolve) => (open = resolve));
        game.ws.labyrinth_updated(ending());
        game.characterId = 'char2';
        page.disable();
        world.startedAt = NEXT_RUN;
        game.seed = { ...lab(), teaCrateItemHrid: '/items/basic_tea_crate' };
        page.initialize();
        disk.gate = null;
        open();
        await settle();
        expect(ring('char1')[0]).toMatchObject({ key: RUN, crates: CRATES, endedOn: { floor: 2 } });
        await end();
        expect(ring('char2')).toHaveLength(1);
        expect(ring('char2')[0].crates.tea).toBe('/items/basic_tea_crate');
        expect(ring('char1')).toHaveLength(1);
    });
});

describe('two copies of one run', () => {
    const merge = async () => {
        await load({ isActive: false });
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        return mergeForKey('labyrinth', RING).merge;
    };
    const whole = (over = {}) => ({
        shrouds: 1,
        beacons: 0,
        spent: { shroud: 1, beacon: 0 },
        partial: false,
        ...over,
    });
    const copy = (over = {}) => ({
        key: RUN,
        startTrusted: true,
        floor: 3,
        start: { torch: 80, shroud: 6, beacon: 9 },
        left: { torch: 71, shroud: 4, beacon: 9 },
        spent: { torch: 9, shroud: 2, beacon: 0 },
        endedAt: 9,
        ...over,
    });
    const A = { loot: { [TOKEN]: 4 }, crates: { tea: CRATES.tea } };
    const B = {
        loot: { [TOKEN]: 3, [BOX]: 2 },
        crates: { coffee: '', food: CRATES.food },
        startedMs: RUN_MS,
        endedOn: { floor: 3, torch: 71 },
    };

    test.each(['stored', 'in hand'])(
        'two devices with one half each lose neither, the first half %s',
        async (where) => {
            const fold = await merge();
            const a = copy({ ...A, floors: { 1: whole({ rooms: ROOMS }), 2: whole() } });
            // The other device ended with other counts: the copy in hand keeps its own, whole
            const b = copy({
                ...B,
                left: { torch: 1 },
                spent: { torch: 2 },
                floors: { 1: whole({ ms: 7 }), 2: whole() },
            });
            const [base, inHand] = where === 'stored' ? [a, b] : [b, a];
            const [run, ...rest] = fold([base], [inHand]);
            expect(rest).toEqual([]);
            expect(run).toMatchObject({
                loot: { [TOKEN]: 4, [BOX]: 2 },
                crates: { tea: CRATES.tea, coffee: '', food: CRATES.food },
                startedMs: RUN_MS,
                endedOn: { floor: 3, torch: 71 },
            });
            expect(run.floors[1]).toMatchObject({ rooms: ROOMS, ms: 7 });
            expect(supplies(run)).toEqual(supplies(inHand));
            // Folded again, from either side, nothing moves: a sync has nothing new to upload
            expect(JSON.stringify(fold([run], [run]))).toBe(JSON.stringify([run]));
            expect(fold([base], [run])).toEqual([run]);
        }
    );

    test('a damaged field on one copy neither spoils the other nor costs the run', async () => {
        const fold = await merge();
        for (const junk of [
            { loot: 7, crates: 'x', endedOn: [] },
            { loot: { [TOKEN]: 'many' }, startedMs: '5' },
        ]) {
            const [run] = fold([copy(B)], [copy(junk)]);
            expect(run).toMatchObject(B);
            expect(supplies(run)).toEqual(supplies(copy()));
            expect(fold([copy(junk)], [copy()])).toHaveLength(1);
        }
    });

    test('a ledger at its cap keeps the thirty newest, summaries and all', async () => {
        const fold = await merge();
        const runs = (from, over) =>
            Array.from({ length: 30 }, (_, i) =>
                copy({ ...over, key: new Date(RUN_MS - (100 - from - i) * 1000).toISOString(), endedAt: from + i })
            ).reverse();
        const out = fold(runs(0, A), runs(10, B));
        expect(out).toHaveLength(30);
        expect(out.map((run) => run.endedAt)).toEqual(Array.from({ length: 30 }, (_, i) => 39 - i));
        // Ten only the second list has, then twenty both do
        expect(out[0].loot).toEqual(B.loot);
        expect(out[29].loot).toEqual({ [TOKEN]: 4, [BOX]: 2 });
        // And a run that ends on a full ring still gets in with its own
        disk.map.set(RING, runs(0, A));
        await begin();
        await walk();
        await end();
        expect(ring()).toHaveLength(30);
        expect(ring().find((run) => run.floors)).toMatchObject({ endedOn: { floor: 2 }, loot: { [TOKEN]: 2 } });
    });

    test('two tabs that see one run end at once keep what each of them saw', async () => {
        await begin();
        await walk();
        const first = { page, ws: game.ws };
        // The second tab opens on the second floor and is the only one to see its last room pay
        await load({ ...lab(), teaCrateItemHrid: undefined });
        send({ loot: { ...world.loot, [BOX]: 6 } });
        const second = { page, ws: game.ws };
        first.ws.labyrinth_updated(ending());
        second.ws.labyrinth_updated(ending());
        await settle();
        first.page.cleanup();
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({
            startTrusted: true,
            start: { torch: 80 },
            spent: { torch: 4, shroud: 1 },
            loot: { [TOKEN]: 2, [BOX]: 6 },
            crates: CRATES,
            endedOn: { floor: 2 },
        });
        expect(ring()[0].floors[1]).toMatchObject({ rooms: ROOMS, ms: 80_000 });
    });

    test('two tabs that take turns keeping the run in progress keep what each saw, up to the ending', async () => {
        await begin();
        const first = { page, ws: game.ws };
        await load();
        const second = { page, ws: game.ws };
        // Only the second tab hears of the boxes; the first keeps the run after it
        game.ws = second.ws;
        await walk();
        send({ loot: { ...world.loot, [BOX]: 6 }, torch: world.torch + 1 });
        await settle();
        expect(disk.map.get(OPEN).loot).toEqual({ [TOKEN]: 2, [BOX]: 6 });
        const heard = { ...world.loot };
        game.ws = first.ws;
        send({ floor: 1, torch: 77, rows: ['xx..', 'x...', '....', '...x'], loot: { [TOKEN]: 9 } });
        send({ floor: 2, rows: DOOR });
        await settle();
        expect(disk.map.get(OPEN).loot).toEqual({ [TOKEN]: 9, [BOX]: 6 });
        // Kept once more by the second, then the first alone sees the end
        game.ws = second.ws;
        send({ loot: { ...heard, [BOX]: 8 }, torch: world.torch + 1 });
        await settle();
        game.ws = first.ws;
        await end();
        second.page.cleanup();
        first.page.cleanup();
        expect(ring()).toHaveLength(1);
        expect(ring()[0].loot).toEqual({ [TOKEN]: 9, [BOX]: 8 });
    });

    test('a floor marked partial as the run closes loses what only a whole floor may say', () => {
        const full = whole({ rooms: ROOMS, ms: 5, gain: { loot: {}, torch: 1, chests: 1, planned: 0 } });
        const out = closeFloors({ 1: full, 2: full }, { floor: 2 });
        expect(out).toEqual({ 1: full, 2: whole({ partial: true }) });
    });

    test('rooms and time are filled in only between two whole copies of a floor, whatever their beacons', () => {
        const full = whole({ beacons: 2, rooms: ROOMS, ms: 5, gain: { loot: {}, torch: 1, chests: 1, planned: 2 } });
        const filled = mergeFloors({ 1: full }, { 1: whole() });
        expect(filled[1]).toEqual(whole({ rooms: ROOMS, ms: 5 }));
        expect(mergeFloors({ 1: whole() }, { 1: full })[1]).toEqual(full);
        const cut = whole({ partial: true });
        expect(mergeFloors({ 1: full }, { 1: cut })[1]).toEqual(full);
        expect(mergeFloors({ 1: cut }, { 1: whole() })[1]).toEqual(whole());
        const mine = { ...ROOMS, entered: 9 };
        expect(mergeFloors({ 1: full }, { 1: whole({ rooms: mine }) })[1]).toMatchObject({ rooms: mine, ms: 5 });
    });
});

describe('a run already in the ring that only gains a summary', () => {
    const spent = (torch) => ({ torch, shroud: 0, beacon: 0 });
    const floor = { shrouds: 0, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: false };
    const A = { key: RUN, startTrusted: true, floor: 2, spent: spent(60), endedAt: 1, floors: { 1: floor } };
    const B = { key: NEXT_RUN, startTrusted: true, floor: 2, spent: spent(25), endedAt: 2, floors: { 1: floor } };
    /** The ring as another tab or a sync has since put it: both runs corrected, and B with some of its loot */
    const stored = () => [
        { ...B, spent: spent(40), loot: { [TOKEN]: 1 } },
        { ...A, spent: spent(100) },
    ];
    /** A page with A and B in memory as they were before that */
    const stale = async () => {
        disk.map.set(RING, [B, A]);
        await load({ isActive: false });
        expect(await page.runs()).toEqual([B, A]);
        disk.map.set(RING, stored());
    };
    /** B as the record of the run in progress has it, filed as a page that finds it does */
    const file = async (over) => {
        const { endedAt: at, ...rest } = B;
        await page._fileHeld({ ...rest, at, ...over }, page._owned('char1'));
        await settle();
    };

    test.each([
        ['loot', { loot: { [TOKEN]: 3 } }],
        ['where it ended', { endedOn: { floor: 2, torch: 5 } }],
        ['the rooms and time of a floor', { floors: { 1: { ...floor, rooms: ROOMS, ms: 5 } } }],
    ])('%s goes on the stored copy, and no supplies move back to what this page last read', async (_what, over) => {
        await stale();
        await file(over);
        const [b, a] = stored();
        expect(ring()).toEqual([{ ...b, ...over }, a]);
        expect(disk.map.get(OPEN) ?? null).toBeNull();
        expect(page.unfiled.size).toBe(0);
    });

    test('a write that fails leaves the ring alone, and the run waits with its summary', async () => {
        await stale();
        disk.failKeys.add(RING);
        await file({ loot: { [TOKEN]: 3 } });
        expect(ring()).toEqual(stored());
        expect(disk.map.get(OPEN).pending).toMatchObject([{ key: NEXT_RUN, loot: { [TOKEN]: 3 } }]);
        disk.failKeys.clear();
        await page._fileOldest();
        const [b, a] = stored();
        expect(ring()).toEqual([{ ...b, loot: { [TOKEN]: 3 } }, a]);
        expect(disk.map.get(OPEN) ?? null).toBeNull();
    });

    test('a run the store lost and only this page still holds is put back with it', async () => {
        await stale();
        disk.map.set(RING, [stored()[1]]);
        await file({ loot: { [TOKEN]: 3 } });
        expect(ring()).toHaveLength(2);
        expect(ring().find((run) => run.key === NEXT_RUN)).toMatchObject({ spent: spent(25), loot: { [TOKEN]: 3 } });
        expect(ring().find((run) => run.key === RUN)).toEqual(stored()[1]);
    });
});

describe('the rooms of a floor', () => {
    const NONE = { torch: 0, shroud: 0, beacon: 0 };
    /** Folds [rows, falls, labyrinth over] steps on floor 1, then the way down */
    const floorOf = (steps, last = {}) => {
        let state = { floors: null, grid: null };
        const step = (floor, rows, falls = {}, over = {}) => {
            const message = {
                currentFloor: floor,
                roomData: rows && gridOf(rows, floor),
                lootedItemsData: '{}',
                startedAt: RUN,
                updatedAt: RUN,
                ...over,
            };
            state = foldFloors(state.floors, state.grid, message, { ...NONE, ...falls });
        };
        for (const [rows, falls, over] of [[DOOR], ...steps]) step(1, rows, falls, over);
        step(2, DOOR, last.falls, last.over);
        return state.floors[1];
    };
    const OUT = [['xx..', 'x...', '....', '...x'], { torch: 1 }];

    test('a first-try win, a preserved torch, a loss entered again and a shrouded room each count as they should', () => {
        const entry = floorOf([
            // Won in one message
            [['xxc.', 'sc..', '....', '....'], { torch: 1 }],
            // Entered with the torch preserved, lost, entered again, won
            [['xxe.', 'sc..', '....', '....']],
            [['xxe.', 'sc..', '....', '....']],
            [['xxxs', 'scs.', '....', '....']],
            // Shrouded
            [['xxxs', 'xcs.', '....', '....'], { shroud: 1 }],
            // Left unfinished
            [['xxxs', 'xes.', '....', '....'], { torch: 1 }],
            // The exit, hidden until it was reached
            [['xxxs', 'xes.', '....', '...x'], { torch: 1 }],
        ]);
        expect(entry).toMatchObject({ partial: false, shrouds: 1 });
        expect(entry.rooms).toEqual({ entered: 4, cleared: 4, seenCombat: 3, seenSkilling: 3 });
    });

    test('rooms are left out when a room may have gone by unseen, and the floor keeps the rest', () => {
        const seen = floorOf([[['xx..', 's...', '....', '....'], { torch: 1 }], OUT]);
        expect(seen.rooms).toBeDefined();
        // A torch spent in the message that goes down, one in a message with no grid
        const steps = [[['xx..', 's...', '....', '....'], { torch: 1 }], OUT];
        const descent = floorOf(steps, { falls: { torch: 1 } });
        const gridless = floorOf([steps[0], [undefined, { torch: 1 }], OUT]);
        for (const entry of [descent, gridless]) {
            expect(entry.partial).toBe(false);
            expect(entry).not.toHaveProperty('rooms');
        }
    });

    test.each(['beacon', 'shroud'])('a %s whose own message was missed leaves the rooms out too', (kind) => {
        const first = [['xx..', 's...', '....', '....'], { torch: 1 }];
        const descent = floorOf([first, OUT], { falls: { [kind]: 1 } });
        const gridless = floorOf([first, [undefined, { [kind]: 1 }], OUT]);
        for (const entry of [descent, gridless]) {
            expect(entry).toMatchObject({ partial: false, spent: { [kind]: 1 }, ms: 0 });
            expect(entry).not.toHaveProperty('rooms');
        }
    });

    test('a floor of unknown length has no time, one of no length has 0', () => {
        expect(floorOf([OUT])).toHaveProperty('ms', 0);
        expect(floorOf([OUT], { over: { updatedAt: undefined } })).not.toHaveProperty('ms');
        expect(floorOf([OUT], { over: { updatedAt: '2026-12-26T00:00:00Z' } })).not.toHaveProperty('ms');
    });
});

describe('the tally of rooms seen', () => {
    test('counts every room once, by floor, kind and level, over whole floors', async () => {
        await begin();
        await walk();
        await walk();
        expect(tally().floors).toEqual({
            1: { cols: [4], chests: [1], ...SEEN },
            2: { cols: [4], chests: [2], ...SEEN },
            3: { cols: [4], chests: [3], combat: 1, skilling: 1, levels: { 0: 1, 5: 1 } },
        });
        expect(tally().at).toEqual({ run: String(RUN_MS), floor: 3, cells: '1100100000000000' });
        const before = structuredClone(tally());
        // The ending has no grid and a chest count of 0; a re-send repeats the grid
        await end();
        send({}, { isActive: undefined });
        await settle();
        expect(tally()).toEqual(before);
    });

    test('the next run adds to it, a reload and a second tab do not', async () => {
        await begin();
        await walk();
        send({ torch: world.torch - 1, rows: ['xe..', 's...', '....', '....'] });
        await settle();
        const first = { page, ws: game.ws };
        await load();
        const second = { page, ws: game.ws };
        const rows = ['xxc.', 's...', '....', '....'];
        Object.assign(world, { rows });
        for (const { ws } of [first, second, first]) ws.labyrinth_updated({ labyrinth: lab() });
        await settle();
        first.page.cleanup();
        expect(tally().floors[2]).toEqual({
            cols: [4],
            chests: [2],
            combat: 2,
            skilling: 1,
            levels: { 0: 1, 5: 1, 10: 1 },
        });
        await end();
        world = fresh(NEXT_RUN);
        send();
        await settle();
        await walk();
        expect(tally().floors[1]).toEqual({
            cols: [4],
            chests: [1],
            combat: 6,
            skilling: 6,
            levels: { 0: 2, 5: 4, 10: 6 },
        });
    });

    test('a floor joined part-way counts only the rooms revealed from then on', async () => {
        const mid = buildLabyrinthUpdated('midRun').labyrinth;
        await load(mid);
        expect(tally()).toMatchObject({ floors: { 18: { cols: [8], chests: [6] } }, at: { floor: 18 } });
        expect(tally().floors[18]).not.toHaveProperty('combat');
        expect(tally().floors[18]).not.toHaveProperty('levels');
        const lit = buildLabyrinthUpdated('beaconReveal').labyrinth;
        game.ws.labyrinth_updated({ labyrinth: lit });
        await settle();
        const was = mid.roomData.flat();
        const shown = lit.roomData.flat().filter((cell, i) => cell && !was[i]);
        const kind = (name) => shown.filter((cell) => cell.roomType.endsWith(name)).length;
        expect(shown.length).toBeGreaterThan(5);
        expect(tally().floors[18]).toMatchObject({ combat: kind('/combat'), skilling: kind('/skilling') });
        const levels = Object.values(tally().floors[18].levels).reduce((sum, n) => sum + n, 0);
        expect(levels).toBe(kind('/combat') + kind('/skilling'));
        expect(tally().floors[18]).not.toHaveProperty('other');
    });

    test('a room cleared while no page watched is not counted, nor are the ones left beside it', async () => {
        await begin();
        send({ torch: world.torch - 1, rows: ['xxc.', 'sc..', '....', '....'] });
        await settle();
        // Away: one of the revealed rooms cleared (known), another revealed and cleared (never known)
        Object.assign(world, { rows: ['xxxs', 'sc.c', '....', '....'] });
        await load();
        expect(tally().floors[1]).toMatchObject({ combat: 4, skilling: 2 });
        Object.assign(world, { rows: ['xxxx', 'sccc', '...c', '....'] });
        send();
        Object.assign(world, { rows: ['xxxx', 'sccc', 's.xc', '....'] });
        await settle();
        await load();
        expect(tally().floors[1]).toMatchObject({ combat: 6, skilling: 2 });
        send({ rows: ['xxxx', 'sccc', 's.xc', '...s'] });
        await settle();
        expect(tally().floors[1]).toMatchObject({ combat: 6, skilling: 3 });
    });

    test('a kind nobody knows is counted as other; a cleared room, a chest and the exit are not', () => {
        const sight = (rows, over = {}) =>
            roomSighting({ currentFloor: 6, roomData: gridOf(rows, 6), ...over }, '5', 120);
        const out = foldRoomTally(undefined, [sight(['xr', 'td'])]);
        expect(out.floors).toEqual({ 6: { cols: [2], other: 1 } });
        // A room with no level is still a room; one outside the band is what the reader wants to hear of
        const odd = {
            currentFloor: 6,
            roomData: [[cellOf('x'), cellOf('c', undefined), cellOf('s', 141), cellOf('c', 119)]],
        };
        expect(foldRoomTally(undefined, [roomSighting(odd, '5', 120)]).floors[6]).toEqual({
            cols: [4],
            combat: 2,
            skilling: 1,
            levels: { 21: 1, '-1': 1 },
        });
        // The exit revealed and cleared in one message is no missed room
        expect(foldRoomTally(undefined, [sight(['xc', '.x'])]).floors[6].combat).toBe(1);
        for (const none of [{ roomData: [] }, { roomData: null }, { currentFloor: 0 }, { roomData: [[null], []] }]) {
            expect(sight(['xc', 'cd'], none)).toBeNull();
        }
    });

    test('sightings of an earlier floor or run than the tally is on are dropped, other sizes too', () => {
        const at = (run, floor, rows = ['xc', 'c.']) =>
            roomSighting(
                { currentFloor: floor, roomData: gridOf(rows, floor), totalTreasureRooms: 6 },
                run,
                20 * floor
            );
        const base = foldRoomTally(undefined, [at('100', 3)]);
        for (const late of [at('100', 2), at('99', 4), at('100', 3), at('100', 3, ['xcc', 'cc.'])]) {
            expect(foldRoomTally(base, [late])).toBeUndefined();
        }
        const more = foldRoomTally(base, [at('100', 4), at('101', 3)]);
        expect(more.floors[3]).toMatchObject({ combat: 4 });
        expect(more.at).toMatchObject({ run: '101', floor: 3 });
        expect(base.floors[3].combat).toBe(2);
        // New distinct values join the lists, and fields of a later build stay
        const moved = foldRoomTally({ ...base, note: 1, floors: { ...base.floors, 9: { combat: 'x', cols: 3 } } }, [
            at('102', 3, ['xcc', '...']),
            at('102', 9),
        ]);
        expect(moved).toMatchObject({
            note: 1,
            floors: { 3: { cols: [2, 3], chests: [6] }, 9: { combat: 2, cols: [2] } },
        });
    });

    test('a write that fails is made up for on the next message, and rooms are not counted twice', async () => {
        await begin();
        disk.failKeys.add(TALLY);
        await walk();
        const kept = structuredClone(tally());
        expect(kept.floors[1]).toMatchObject({ combat: 1, skilling: 1 });
        disk.failKeys.clear();
        send();
        await settle();
        expect(tally().floors[1]).toEqual({ cols: [4], chests: [1], ...SEEN });
        // A failed tally never holds back the run
        disk.failKeys.add(TALLY);
        await walk();
        await end();
        expect(ring()[0].floors[2]).toMatchObject({ rooms: ROOMS });
    });

    test('a damaged tally starts over instead of failing for good', async () => {
        disk.damaged = TALLY;
        await begin();
        expect(tally().floors[1]).toEqual({ cols: [4], chests: [1], combat: 1, skilling: 1, levels: { 0: 1, 5: 1 } });
    });

    test('rooms seen as the character changes go to the one who saw them', async () => {
        await begin();
        send({ torch: world.torch - 1, rows: ['xxc.', 'sc..', '....', '....'] });
        game.characterId = 'char2';
        page.disable();
        game.seed = { ...lab(), roomData: gridOf(DOOR) };
        page.initialize();
        await settle();
        expect(tally().floors[1]).toMatchObject({ combat: 3, skilling: 1 });
        expect(disk.map.get('labyrinthRoomTally_char2').floors[1]).toMatchObject({ combat: 1, skilling: 1 });
    });
});

/** The last commit whose ledger knew none of these fields: what a player who goes back a release runs */
const OLD_BUILD = '877a81c42f87fe8f30274393fa1c7a4f7276d606';
const here = dirname(fileURLToPath(import.meta.url));
const old = (() => {
    const read = (file) =>
        execFileSync('git', ['show', `${OLD_BUILD}:src/features/combat/${file}`], {
            cwd: here,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    try {
        execFileSync('git', ['cat-file', '-e', `${OLD_BUILD}^{commit}`], { cwd: here, stdio: 'ignore' });
    } catch {
        // A shallow clone. CI fetches the commit first (ci.yml): a run there is the proof main moves on
        if (process.env.CI) throw new Error(`${OLD_BUILD} is not in this clone; ci.yml has to fetch it`);
        console.warn(
            `[labyrinth-run-ledger.summary] ${OLD_BUILD} is not in this clone: the old-build tests are skipped`
        );
        return null;
    }
    return { ledger: read('labyrinth-run-ledger.js'), floors: read('labyrinth-run-floors.js') };
})();

describe.skipIf(!old)('an older build on the new records, and the new one on its', () => {
    let dir;
    let path;
    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'lab-ledger-'));
        const floors = join(dir, 'floors.js');
        path = join(dir, 'ledger.js');
        writeFileSync(floors, old.floors);
        writeFileSync(
            path,
            old.ledger.replace(/from '(\.[^']+)'/g, (_all, from) => {
                const file = from === './labyrinth-run-floors.js' ? floors : resolve(here, from);
                return `from '${file.replaceAll('\\', '/')}'`;
            })
        );
        path = pathToFileURL(path).href;
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    const oldMerge = async () => {
        await load({ isActive: false }, path);
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        return mergeForKey('labyrinth', RING).merge;
    };
    const summary = ({ loot, crates, startedMs, endedOn }) => ({ loot, crates, startedMs, endedOn });
    /** One run with everything on it, filed by this build */
    const recorded = async (startedAt) => {
        await begin(startedAt);
        await walk();
        await end();
        const run = structuredClone(ring()[0]);
        expect(run.floors[1]).toMatchObject({ rooms: ROOMS, ms: 80_000 });
        expect(Object.values(summary(run))).not.toContain(undefined);
        return run;
    };

    test('it is the old build that runs', async () => {
        await begin(RUN, path);
        await walk();
        await end();
        expect(ring()[0]).toMatchObject({ spent: { torch: 4, shroud: 1 } });
        expect(ring()[0]).not.toHaveProperty('loot');
        expect(ring()[0].floors[1]).not.toHaveProperty('rooms');
        expect(tally()).toBeUndefined();
    });

    test('it keeps a new run whole through its load, its writes and its merges', async () => {
        const run = await recorded();
        const seen = structuredClone(tally());
        await begin(NEXT_RUN, path);
        expect(await page.runs()).toEqual([run]);
        await walk();
        await end();
        expect(ring()).toHaveLength(2);
        expect(ring().find((one) => one.key === RUN)).toEqual(run);
        // A re-send of the new run's ending, and floors the old build adds to it
        await page._append({ ...run, floors: { 7: { shrouds: 1, beacons: 0, partial: false } } });
        const after = ring().find((one) => one.key === RUN);
        expect(after).toEqual({ ...run, floors: { ...run.floors, 7: expect.any(Object) } });
        expect(tally()).toEqual(seen);

        const fold = await oldMerge();
        expect(fold([run], [])).toEqual([run]);
        expect(fold([], [run])).toEqual([run]);
        expect(fold([run], [structuredClone(run)])).toEqual([run]);
    });

    test('its own copy of the same run can win without a summary; the supplies stand, and the new build fills it back', async () => {
        const run = await recorded();
        const { loot: _l, crates: _c, startedMs: _s, endedOn: _e, floors: _f, ...bare } = run;
        const { rooms: _r, ms: _m, ...floor } = run.floors[1];
        const theirs = { ...bare, floors: { 1: floor, 2: run.floors[2] } };
        const [kept] = (await oldMerge())([run], [theirs]);
        expect(kept).toEqual(theirs);
        await load({ isActive: false });
        const { mergeForKey } = await import('../../utils/sync-merge-registry.js');
        // The device that has it, on pulling the copy that lost it
        expect(mergeForKey('labyrinth', RING).merge([run], [kept])).toEqual([run]);
        expect(mergeForKey('labyrinth', RING).merge([kept], [run])).toEqual([run]);
    });

    test('a run this build began is finished by the old one: supplies and floors whole, only the summary gone', async () => {
        await begin();
        await walk();
        send({ torch: world.torch - 1, rows: ['xe..', 's...', '....', '....'] });
        await load(undefined, path);
        send({ rows: ['xx..', 's...', '....', '....'] });
        await end();
        const [run] = ring();
        expect(ring()).toHaveLength(1);
        expect(run).toMatchObject({
            startTrusted: true,
            start: { torch: 80, shroud: 6, beacon: 9 },
            spent: { torch: 5, shroud: 1, beacon: 0 },
            left: { torch: 75, shroud: 5, beacon: 9 },
        });
        expect(run.floors[1]).toMatchObject({ rooms: ROOMS, ms: 80_000 });
        expect(run).not.toHaveProperty('endedOn');
        // One that ended with no page open is filed whole, summary included
        disk.map.clear();
        await begin();
        await walk();
        const { at, walking: _w, ...left } = structuredClone(disk.map.get(OPEN));
        await load(ending().labyrinth, path);
        expect(ring()).toEqual([{ ...left, endedAt: at, endedByInference: true }]);
        expect(ring()[0]).toMatchObject({ loot: { [TOKEN]: 2 }, crates: CRATES });
    });

    test('a run this build has only seen begin is no run to the old one, which files it as it always did', async () => {
        const start = async () => {
            await begin();
            send({ torch: world.torch - 3, rows: ['xxc.', 's...', '....', '....'] });
            expect(disk.map.get(OPEN)).toMatchObject({ key: RUN, start: { torch: 80 } });
        };
        await start();
        await load(ending().labyrinth, path);
        expect(ring()).toEqual([]);
        await start();
        await load(undefined, path);
        send({ torch: world.torch - 1 });
        await end();
        expect(ring()).toHaveLength(1);
        expect(ring()[0]).toMatchObject({ startTrusted: false, start: { torch: 77 }, spent: { torch: 1 } });
        expect(disk.map.get(OPEN)).toBeNull();
        // Its own first floor goes over the record of a run that ended unseen, and this build takes it up
        await start();
        await begin(NEXT_RUN, path);
        await walk();
        await load();
        await end();
        expect(ring().map((run) => run.key)).toEqual([NEXT_RUN, RUN]);
        expect(ring()[0]).toMatchObject({ startTrusted: true, spent: { torch: 4 } });
    });

    test('a run waiting to be filed is filed by the old build with its summary', async () => {
        await begin();
        await walk();
        disk.failKeys.add(RING);
        await end();
        const [waiting] = structuredClone(disk.map.get(OPEN).pending);
        disk.failKeys.clear();
        await load(ending().labyrinth, path);
        expect(ring()).toEqual([waiting]);
    });

    test('this build reads an old run as having no summary, and picks up a run the old one began', async () => {
        await begin(RUN, path);
        await walk();
        await end();
        const [before] = structuredClone(ring());
        await begin(NEXT_RUN, path);
        await walk();
        await load();
        const seen = await page.runs();
        expect(seen).toEqual([before]);
        expect(summary(seen[0])).toEqual({});
        await walk();
        await end();
        const run = ring().find((one) => one.key === NEXT_RUN);
        expect(run).toMatchObject({
            startTrusted: true,
            spent: { torch: 8, shroud: 2 },
            loot: { [TOKEN]: 4, [BOX]: 2 },
            crates: CRATES,
            endedOn: { floor: 3 },
        });
        expect(run.floors[1]).not.toHaveProperty('rooms');
        expect(run.floors[2]).toMatchObject({ rooms: ROOMS });
        expect(ring().find((one) => one.key === RUN)).toEqual(before);
    });

    /** A run without anything the old build does not know */
    const strip = (run) => {
        if (!run) return run;
        const { loot: _l, crates: _c, startedMs: _s, endedOn: _e, floors, ...rest } = run;
        const plain = Object.entries(floors || {}).map(([floor, { rooms: _r, ms: _m, ...entry }]) => [floor, entry]);
        return { ...rest, floors: floors && Object.fromEntries(plain) };
    };
    const dice = (seed) => (n) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return Math.floor((seed / 2147483648) * n);
    };

    /** What each run of `play` had really used when it ended, and the torches of it the tab furthest behind heard of */
    const truth = new Map();

    /**
     * Some runs played through two tabs of one build: messages one tab misses, writes that fail, tabs loaded again,
     * rings read by a panel, and the stored supplies of a run corrected behind both. What is stored after every step.
     */
    const play = async (seed, build) => {
        const roll = dice(seed);
        disk.map.clear();
        disk.failKeys.clear();
        world = fresh();
        Date.now.mockImplementation(() => world.at);
        const log = [];
        truth.clear();
        const tabs = [];
        let runs = 0;
        let over = false;
        let step = 0;
        // A post-run re-send leaves `isActive` out and has the restocked pile
        const again = () => ({ ...lab(), isActive: undefined, torchCount: 40 + roll(60), shroudCount: 6 });
        const say = () => (over ? ending().labyrinth : lab());
        let heard = [0, 0];
        const open = async (i, seedOf) => {
            tabs[i]?.page.cleanup();
            if (!over) heard[i] = 80 - world.torch;
            await load(seedOf, build);
            tabs[i] = { page, ws: game.ws };
        };
        const tell = (labyrinth) => {
            const who = roll(3);
            for (const i of who < 2 ? [who] : [0, 1]) {
                if (!over) heard[i] = 80 - world.torch;
                tabs[i].ws.labyrinth_updated({ type: 'labyrinth_updated', labyrinth: structuredClone(labyrinth) });
            }
        };
        await open(0, say());
        await open(1, say());
        const PATHS = [
            ['xe..', 's...', '....', '....'],
            ['xxc.', 'sc..', '....', '....'],
            ['xxc.', 'sxs.', '.t..', '....'],
            ['xxc.', 'sxx.', '.xs.', '...d'],
            ['xxc.', 'sxx.', '.xs.', '...x'],
        ];
        for (let i = 0; i < 90; i++) {
            world.at += 1000;
            // Once a run is over, mostly what can go wrong between one tab filing it and the other
            const what = over && roll(3) ? 3 + roll(9) : roll(24);
            if (what === 0) disk.failKeys.add(roll(2) ? RING : OPEN);
            else if (what === 1 || what === 2) disk.failKeys.clear();
            else if (what === 3) await open(roll(2), say());
            else if (what === 4 || (over && what < 7)) await tabs[roll(2)].page.runs();
            else if (what === 5 || (over && what < 9)) {
                const all = structuredClone(ring());
                const run = all[roll(all.length || 1)];
                // A number no page ever counted, so what overwrites it shows
                if (run) {
                    run.spent.torch = 1000 + i;
                    disk.map.set(RING, all);
                }
            } else if (over) {
                if (what < 12) tell(roll(2) ? again() : say());
                else {
                    Object.assign(world, fresh(new Date(RUN_MS + ++runs * 3_600_000).toISOString()));
                    over = false;
                    heard = [0, 0];
                    step = 0;
                    tell(say());
                }
            } else if (what < 9) {
                over = true;
                truth.set(world.startedAt, {
                    torch: 80 - world.torch,
                    shroud: 6 - world.shroud,
                    heard: Math.min(...heard),
                });
                if (roll(2)) tell(say());
                else {
                    // Over with no page open
                    for (const i of [0, 1]) await open(i, say());
                    if (roll(2)) tell(again());
                }
            } else {
                if (step === PATHS.length) Object.assign(world, { floor: world.floor + 1, rows: DOOR });
                else Object.assign(world, { torch: world.torch - roll(2), rows: PATHS[step] });
                if (what < 14) world.loot = { ...world.loot, [roll(2) ? TOKEN : BOX]: i };
                if (what === 23) world.shroud = Math.max(0, world.shroud - 1);
                step = step === PATHS.length ? 0 : step + 1;
                tell(say());
            }
            // Now and then the next thing happens while the last is still being written
            if (roll(5)) await settle();
            else for (let n = roll(8); n > 0; n--) await Promise.resolve();
            log.push(structuredClone(ring()));
        }
        disk.failKeys.clear();
        for (const i of [0, 1]) await open(i, say());
        for (const i of [0, 1]) tabs[i].page.cleanup();
        log.push(structuredClone(ring()));
        return log;
    };

    /**
     * The new build's ring against the old one's. The one thing that may differ is what a page that joined a run on
     * floor 1 got back from the record written at its start: a start and a spend the old build never had.
     */
    const agrees = (now, before, at) => {
        expect(now.map(strip).length, at).toBe(before.length);
        let recovered = 0;
        now.map(strip).forEach((run, i) => {
            const was = strip(before[i]);
            if (JSON.stringify(run) === JSON.stringify(was)) return;
            // Every run is entered with the same supplies, so a trusted one can be checked against what it was told
            if (run.startTrusted && run.spent.torch < 1000) {
                expect(run.start, at).toEqual({ torch: 80, shroud: 6, beacon: 9 });
                expect(run.spent, at).toEqual({ torch: 80 - run.left.torch, shroud: 6 - run.left.shroud, beacon: 0 });
            }
            recovered++;
            // Unless `play` put its own number there
            const { heard, ...used } = (run.spent.torch < 1000 && truth.get(run.key)) || {};
            if (heard !== undefined) {
                // One nobody saw end is as it was last written, and no average reads it
                const measured = run.startTrusted && !run.endedByInference;
                if (measured) expect(run.spent.torch, at).toBeGreaterThanOrEqual(heard);
                for (const kind of ['torch', 'shroud']) expect(run.spent[kind], at).toBeLessThanOrEqual(used[kind]);
            }
            const { start, spent, startTrusted: _t, floors, ...rest } = run;
            const { start: wasStart, spent: wasSpent, startTrusted, floors: wasFloors, ...wasRest } = was;
            expect(startTrusted, at).toBe(false);
            expect(rest, at).toEqual(wasRest);
            expect(Object.keys(floors), at).toEqual(Object.keys(wasFloors));
            for (const kind of ['torch', 'shroud', 'beacon']) {
                expect(start[kind], at).toBeGreaterThanOrEqual(wasStart[kind]);
                expect(spent[kind], at).toBeGreaterThanOrEqual(wasSpent[kind]);
            }
            const whole = (all) => Object.keys(all).filter((floor) => !all[floor].partial);
            expect(whole(floors), at).toEqual(whole(wasFloors));
        });
        return recovered;
    };

    test('through failed writes, two tabs and reloads both builds put the same runs in the ring, floor 1 reloads aside', async () => {
        let recovered = 0;
        let runs = 0;
        let summaries = 0;
        const tries = 25;
        for (let seed = 1; seed <= tries; seed++) {
            const before = await play(seed * 7919, path);
            const now = await play(seed * 7919, './labyrinth-run-ledger.js');
            for (const [i, list] of now.entries()) recovered += agrees(list, before[i], `seed ${seed}, step ${i}`);
            runs += now.at(-1).length;
            summaries += now.at(-1).filter((run) => run.loot && run.endedOn).length;
        }
        expect(recovered).toBeGreaterThan(0);
        expect(runs).toBeGreaterThan(tries);
        expect(summaries).toBeGreaterThan(tries / 2);
    });

    test('over the same messages both builds record the same supplies and floors, to the last count', async () => {
        const before = await import(/* @vite-ignore */ path);
        const now = await import('./labyrinth-run-ledger.js');
        const roll = dice(20261228);
        const put = (row, col, ch) => {
            world.rows = world.rows.map((r, y) => (y === row ? r.slice(0, col) + ch + r.slice(col + 1) : r));
        };
        let endings = 0;
        let withRooms = 0;
        let a = { phase: 'unknown', run: null };
        let b = a;
        world = fresh();
        let runs = 0;
        for (let i = 0; i < 4000; i++) {
            const row = roll(4);
            const col = roll(4);
            const what = roll(20);
            if (what < 8) put(row, col, 'ccsstexx'[roll(8)]);
            if (what < 6) world.torch = Math.max(0, world.torch - roll(3));
            if (what === 8) world.shroud = Math.max(0, world.shroud - 1);
            if (what === 9) world.beacon = Math.max(0, world.beacon - 1);
            if (what === 10) world.torch += roll(9);
            if (what < 6) world.loot = { ...world.loot, [TOKEN]: (world.loot[TOKEN] || 0) + roll(3) };
            if (what === 11) world.rows = [...world.rows.slice(0, 3), `${world.rows[3].slice(0, 3)}x`];
            if (what === 12) Object.assign(world, { floor: world.floor + 1 + (roll(6) === 0 ? 1 : 0), rows: DOOR });
            world.at += 1000;
            let message = lab();
            if (what === 13) message = { ...message, isActive: undefined, ...(roll(2) ? { roomData: undefined } : {}) };
            if (what === 14 && roll(4) === 0) message = ending().labyrinth;
            const x = before.foldSighting(a, message, i);
            const y = now.foldSighting(b, message, i);
            a = x.state;
            b = y.state;
            expect(strip(b.run)).toEqual(strip(a.run));
            expect(!!y.ended).toBe(!!x.ended);
            if (x.ended) {
                expect(strip(y.ended)).toEqual(strip(x.ended));
                endings++;
                if (Object.values(y.ended.floors || {}).some((entry) => entry.rooms)) withRooms++;
            }
            if (message.isActive === false || roll(150) === 0) {
                world = fresh(new Date(RUN_MS + ++runs * 60_000).toISOString());
            }
        }
        expect(endings).toBeGreaterThan(20);
        expect(withRooms).toBeGreaterThan(0);
    });
});
