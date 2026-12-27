import { describe, test, expect, beforeEach, vi } from 'vitest';
import { buildLabyrinthUpdated } from '../../__fixtures__/wire/labyrinth.js';

const storageMock = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        unavailable: false,
        reset() {
            stores.clear();
            storageMock.unavailable = false;
        },
        get: async (key, store = 'settings', fallback = null) => {
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null ? map.get(key) : fallback;
        },
        tryGet: async (key, store = 'settings') => {
            if (storageMock.unavailable) return null;
            const map = storeFor(store);
            return map.has(key) && map.get(key) != null
                ? { found: true, value: structuredClone(map.get(key)) }
                : { found: false, value: null };
        },
        set: async (key, value, store = 'settings') => {
            if (storageMock.unavailable) return false;
            storeFor(store).set(key, structuredClone(value));
            return true;
        },
        delete: async (key, store = 'settings') => {
            storeFor(store).delete(key);
            return true;
        },
        getAllKeys: async (store = 'settings') => Array.from(storeFor(store).keys()),
    };
});
const game = vi.hoisted(() => ({ characterId: 'char1', ws: {}, emitted: [] }));

vi.mock('../../core/storage.js', () => ({ default: storageMock }));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => game.characterId,
        getCurrentCharacterGameMode: () => 'standard',
        isFromActiveSocket: (context) => context?.socket !== 'old',
        characterData: null,
        emit: (event, data) => game.emitted.push([event, data]),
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

const { default: labyrinthRunLedger, foldSighting } = await import('./labyrinth-run-ledger.js');
const { fullFloors, floorSummary, decisionSample, recordedFloorNumbers } =
    await import('./labyrinth-run-ledger-math.js');
const { getLiveFloor } = await import('./labyrinth-live-floor.js');
const { mergeFloors } = await import('./labyrinth-run-floors.js');

const COMBAT = '/labyrinth_room_types/combat';

/** A grid from rows of letters: . hidden, x cleared, c combat, e combat entered, t treasure */
const gridOf = (rows) =>
    rows.map((row) =>
        [...row].map((ch) => {
            if (ch === '.') return null;
            if (ch === 'x') return { roomType: '', recommendedLevel: 0, isCleared: true };
            if (ch === 't') return { roomType: '/labyrinth_room_types/treasure', recommendedLevel: 10 };
            if (ch === 'X') return { roomType: '', recommendedLevel: 0, isCleared: true, entryCount: 1 };
            return {
                roomType: COMBAT,
                monsterHrid: '/monsters/dryad',
                recommendedLevel: 30,
                ...(ch === 'e' ? { entryCount: 1 } : {}),
            };
        })
    );
const FLOOR1 = ['xc..', 'c...', '....', '....'];
const FRESH = FLOOR1;
const OPEN = ['xccc', 'cccc', 'cccc', 'cccc'];
/** Clear the rest of an open floor one room per message, each entered (a torch spent) */
const clearRest = (s, from, stepFn) => {
    let rows = [...from];
    let torch = 90;
    for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
            if (rows[y][x] === 'x') continue;
            rows = rows.map((r, i) => (i === y ? `${r.slice(0, x)}x${r.slice(x + 1)}` : r));
            s = stepFn(s, { torchCount: torch-- }, rows);
        }
    }
    return s;
};

describe('per-floor shrouds and beacons in the ledger record', () => {
    const lab = (over = {}) => ({
        isActive: true,
        startedAt: '2026-12-01T00:00:00.000Z',
        currentFloor: 1,
        torchCount: 100,
        shroudCount: 6,
        beaconCount: 4,
        roomData: gridOf(FLOOR1),
        ...over,
    });
    const step = (state, over, rows) =>
        foldSighting(state, lab({ ...over, ...(rows ? { roomData: gridOf(rows) } : {}) }), 1000).state;
    const floorOf = (state, n) => state.run.floors[n];

    test('a shroud that was preserved still counts: the room clears, the count does not fall', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, {}, ['xx..', 'cc..', '....', '....']);
        expect(floorOf(s, 1)).toMatchObject({ shrouds: 1, partial: false });
        expect(floorOf(s, 1).spent.shroud).toBe(0);
    });

    test('an entered room does not count: entry seen first, a first-try win, or a torch spent in the update', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, {}, OPEN);
        s = step(s, {}, ['xecc', 'cccc', 'cccc', 'cccc']);
        s = step(s, { torchCount: 99 }, ['xxcc', 'cccc', 'cccc', 'cccc']);
        // a first try win: entry count still on the cleared cell
        s = step(s, { torchCount: 98 }, ['xxXc', 'cccc', 'cccc', 'cccc']);
        // cleared in one update with the torch down, no entry count visible at all
        s = step(s, { torchCount: 97 }, ['xxXx', 'cccc', 'cccc', 'cccc']);
        expect(floorOf(s, 1)).toMatchObject({ shrouds: 0, partial: false });
    });

    test('a shop purchase of shrouds mid-run is not a shroud used, and only falls are spent', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, { shroudCount: 10 });
        s = step(s, { shroudCount: 9 }, ['xx..', 'cc..', '....', '....']);
        const entry = floorOf(s, 1);
        expect(entry.shrouds).toBe(1);
        expect(entry.spent.shroud).toBe(1);
        expect(entry.partial).toBe(false);
    });

    test('a floor joined part-way is partial and a descent does not make it whole', () => {
        let s = step({ phase: 'unknown', run: null }, {}, ['xx..', 'xc..', 'c...', '....']);
        s = step(s, {}, ['xxxx', 'xxxx', 'xxxx', 'xxxx']);
        s = step(s, { currentFloor: 2 }, ['x...', '....', '....', '....']);
        expect(floorOf(s, 1).partial).toBe(true);
        expect(floorOf(s, 2).partial).toBe(false);
    });

    test('two rooms clearing in one update is a gap, not two shrouds', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, {}, ['xx..', 'xc..', '....', '....']);
        expect(floorOf(s, 1).partial).toBe(true);
    });

    test('a room that went from hidden to cleared between two messages marks the floor partial', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, {}, ['xcx.', 'cc..', '....', '....']);
        expect(floorOf(s, 1).partial).toBe(true);
    });

    test('a beacon is a reveal with no clear, even when the count did not fall', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, {}, ['xc.c', 'cc..', '....', '....']);
        expect(floorOf(s, 1).beacons).toBe(1);
        // a beacon that did fall counts by the fall
        s = step(s, { beaconCount: 3 }, ['xc.c', 'cc.c', '....', '....']);
        expect(floorOf(s, 1).beacons).toBe(2);
        expect(floorOf(s, 1).spent.beacon).toBe(1);
    });

    test('a clear that reveals rooms is not a beacon', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, { torchCount: 99 }, ['xe..', 'c...', '....', '....']);
        s = step(s, {}, ['xxcc', 'cc..', '....', '....']);
        expect(floorOf(s, 1).beacons).toBe(0);
    });

    test('the descent closes a floor as whole only when its exit was seen cleared', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, {}, OPEN);
        s = step(s, {}, ['xxcc', 'cccc', 'cccc', 'cccc']);
        s = clearRest(s, ['xxcc', 'cccc', 'cccc', 'cccc'], step);
        s = step(s, { currentFloor: 2 }, ['x...', '....', '....', '....']);
        expect(floorOf(s, 1)).toMatchObject({ shrouds: 1, partial: false });
        // floor 2 left with its exit uncleared (a skip): partial
        s = step(s, { currentFloor: 2 }, ['xcc.', '....', '....', '....']);
        s = step(s, { currentFloor: 3 }, ['x...', '....', '....', '....']);
        expect(floorOf(s, 2).partial).toBe(true);
    });

    test('reaching the hidden exit keeps the floor whole, shown first or cleared in the same message', () => {
        const NEAR = ['xxxx', 'cccx', 'cccx', 'ccc.'];
        // Live (floor 2): the exit is shown, then cleared. One message may also carry both.
        for (const path of [[['xxxx', 'cccx', 'cccx', 'ccct']], []]) {
            let s = step({ phase: 'unknown', run: null }, {}, FRESH);
            let torchCount = 99;
            for (const rows of [
                ['xcc.', 'cccc', 'cccc', 'ccc.'],
                ['xxcc', 'cccc', 'cccc', 'ccc.'],
                ['xxxc', 'cccc', 'cccc', 'ccc.'],
                ['xxxx', 'cccc', 'cccc', 'ccc.'],
                ['xxxx', 'cccx', 'cccc', 'ccc.'],
                NEAR,
                ...path,
                ['xxxx', 'cccx', 'cccx', 'cccx'],
            ]) {
                s = step(s, { torchCount: torchCount-- }, rows);
            }
            const before = floorOf(s, 1).beacons;
            s = step(s, { currentFloor: 2 }, ['x...', '....', '....', '....']);
            expect(floorOf(s, 1)).toMatchObject({ shrouds: 0, partial: false, beacons: before });
        }
    });

    test('the floor a run ended on is partial in the saved record, earlier whole floors are kept', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, {}, OPEN);
        s = step(s, {}, ['xxcc', 'cccc', 'cccc', 'cccc']);
        s = clearRest(s, ['xxcc', 'cccc', 'cccc', 'cccc'], step);
        s = step(s, { currentFloor: 2 }, ['x...', '....', '....', '....']);
        const result = foldSighting(s, { isActive: false, roomData: [] }, 5000);
        expect(result.ended.floors[1].partial).toBe(false);
        expect(result.ended.floors[2].partial).toBe(true);
        expect(result.ended.floors[1].shrouds).toBe(1);
    });

    test('a run closed by inference also closes its open floor as partial', () => {
        let s = step({ phase: 'unknown', run: null }, {});
        s = step(s, {}, ['xx..', 'cc..', '....', '....']);
        const result = foldSighting(s, lab({ startedAt: '2026-12-02T00:00:00.000Z' }), 9000);
        expect(result.ended.endedByInference).toBe(true);
        expect(result.ended.floors[1].partial).toBe(true);
        expect(result.state.run.floors[1].partial).toBe(false);
    });

    test('floors past 8 use a full 8x8 grid like any other', () => {
        const hidden = '.'.repeat(8);
        const fresh = ['xc......', 'c.......', ...Array(6).fill(hidden)];
        const after = ['xxc.....', 'cc......', ...Array(6).fill(hidden)];
        let s = step({ phase: 'unknown', run: null }, { currentFloor: 9 }, fresh);
        s = step(s, { currentFloor: 9 }, after);
        expect(floorOf(s, 9)).toMatchObject({ shrouds: 1, partial: false });
    });

    test('a room entered earlier and then shrouded counts as a shroud, and the live count never reads below the spend', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, { torchCount: 99 }, ['xe..', 'c...', '....', '....']);
        s = step(s, { torchCount: 99, shroudCount: 5 }, ['xx..', 'cc..', '....', '....']);
        expect(floorOf(s, 1)).toMatchObject({ shrouds: 1, partial: false });
        expect(floorOf(s, 1).spent.shroud).toBe(1);
    });

    test('a shroud gone that no room accounts for makes the floor partial', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, { shroudCount: 5 }, ['xc..', 'cc..', '....', '....']);
        expect(floorOf(s, 1).partial).toBe(true);
    });

    test('the published live count is never below the shrouds spent', () => {
        labyrinthRunLedger.cleanup();
        labyrinthRunLedger.observe(lab({ roomData: gridOf(FRESH) }));
        labyrinthRunLedger.observe(lab({ shroudCount: 4, roomData: gridOf(['xc..', 'cc..', '....', '....']) }));
        expect(getLiveFloor().shrouds).toBeGreaterThanOrEqual(2);
        labyrinthRunLedger.cleanup();
    });

    test('a floor first seen with beacons already placed is partial, one with only the entrance area is whole', () => {
        let s = step({ phase: 'unknown', run: null }, {}, ['xc..', 'cc..', '..c.', '....']);
        expect(floorOf(s, 1).partial).toBe(true);
        s = step({ phase: 'unknown', run: null }, {}, FRESH);
        expect(floorOf(s, 1).partial).toBe(false);
    });

    test('the first beacon after a shroud is flagged, and the flag survives the merge either way', () => {
        let s = step({ phase: 'unknown', run: null }, {}, FRESH);
        s = step(s, {}, ['xx..', 'cc..', '....', '....']);
        s = step(s, {}, ['xx..', 'cc..', '..c.', '....']);
        expect(floorOf(s, 1)).toMatchObject({ shrouds: 1, beacons: 1, gaveUp: true });
        let u = step({ phase: 'unknown', run: null }, {}, FRESH);
        u = step(u, {}, ['xc..', 'cc..', '..c.', '....']);
        expect(floorOf(u, 1).gaveUp).toBeUndefined();
    });

    test('the live floor is published for the Next button, preserved shrouds included', () => {
        labyrinthRunLedger.cleanup();
        labyrinthRunLedger.observe(lab());
        labyrinthRunLedger.observe(lab({ roomData: gridOf(['xx..', 'cc..', '....', '....']) }));
        expect(getLiveFloor()).toMatchObject({ floor: 1, shrouds: 1, partial: false });
        labyrinthRunLedger.observe({ isActive: false, roomData: [] });
        expect(getLiveFloor()).toBeNull();
        labyrinthRunLedger.cleanup();
    });

    test('a record from before floors were kept has none and does not disturb the rest', () => {
        const s = step({ phase: 'unknown', run: null }, {});
        const old = { ...foldSighting(s, { isActive: false, roomData: [] }, 5000).ended };
        delete old.floors;
        expect(fullFloors([old])).toEqual([]);
        expect(floorSummary([old], 1)).toBeNull();
    });
});

describe('what a floor brought in (gain)', () => {
    const TOKEN = '/items/labyrinth_token';
    const BOX = '/items/purdoras_box_combat';
    const lab = (over = {}) => ({
        isActive: true,
        startedAt: '2026-12-27T00:00:00.000Z',
        currentFloor: 1,
        torchCount: 100,
        shroudCount: 6,
        beaconCount: 4,
        roomData: gridOf(FLOOR1),
        lootedItemsData: '{}',
        totalTreasureRooms: 2,
        ...over,
    });
    const loot = (token, box) =>
        JSON.stringify({ ...(token ? { [TOKEN]: token } : {}), ...(box ? { [BOX]: box } : {}) });
    const step = (state, over, rows) =>
        foldSighting(state, lab({ ...over, ...(rows ? { roomData: gridOf(rows) } : {}) }), 1000).state;
    const start = () => step({ phase: 'unknown', run: null }, {});
    // Every room open but the last three, then the walk down the right edge to the exit
    const NEAR = ['xxxx', 'cccx', 'cccc', 'cccc'];
    const toDoor = (s, tally = loot(3)) => {
        s = step(s, {}, OPEN);
        let torch = 99;
        for (const rows of [['xxcc'], ['xxxc'], ['xxxx'], ['xxxx', 'cccx']]) {
            s = step(s, { torchCount: torch--, lootedItemsData: tally }, [...rows, ...OPEN.slice(rows.length)]);
        }
        return step(s, { torchCount: torch, lootedItemsData: tally }, ['xxxx', 'cccx', 'cccx', 'cccc']);
    };
    const EXIT = ['xxxx', 'cccx', 'cccx', 'cccx'];
    const NEXT = ['xc..', 'c...', '....', '....'];

    test('room loot and torches add up, the exit reward does not, and the chest count is kept', () => {
        let s = toDoor(start());
        s = step(s, { torchCount: 94, lootedItemsData: loot(8, 2) }, EXIT);
        // a chest after the exit still counts
        s = step(s, { torchCount: 93, lootedItemsData: loot(9, 3) }, ['xxxx', 'ccxx', 'cccx', 'cccx']);
        s = step(s, { torchCount: 93, lootedItemsData: loot(9, 3), currentFloor: 2 }, NEXT);
        expect(s.run.floors[1]).toMatchObject({
            partial: false,
            gain: { loot: { [TOKEN]: 4, [BOX]: 1 }, torch: 7, chests: 2, planned: 1 },
        });
        // the next floor starts from the tally it opened on
        expect(s.run.floors[2].gain).toEqual({ loot: {}, torch: 0, chests: 2, planned: 0 });
    });

    test('an exit reward that comes in its own message, or with the new floor, is still left out', () => {
        let own = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(3) }, EXIT);
        own = step(own, { torchCount: 94, lootedItemsData: loot(8, 2) }, EXIT);
        own = step(own, { torchCount: 94, lootedItemsData: loot(8, 2), currentFloor: 2 }, NEXT);
        expect(own.run.floors[1].gain.loot).toEqual({ [TOKEN]: 3 });
        let late = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(3) }, EXIT);
        late = step(late, { torchCount: 94, lootedItemsData: loot(8, 2), currentFloor: 2 }, NEXT);
        expect(late.run.floors[1].gain.loot).toEqual({ [TOKEN]: 3 });
    });

    test('no gain rather than a wrong one: another room in the exit message, a payout missed, an unreadable or falling tally', () => {
        const mixed = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(9) }, [
            'xxxx',
            'cccx',
            'ccxx',
            'cccx',
        ]);
        expect(mixed.run.floors[1].gain).toBeUndefined();
        let missed = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(8) }, EXIT);
        missed = step(missed, { torchCount: 94, lootedItemsData: loot(9), currentFloor: 2 }, NEXT);
        expect(missed.run.floors[1]).toMatchObject({ partial: false });
        expect(missed.run.floors[1].gain).toBeUndefined();
        for (const bad of ['{broken', undefined, '[]', '{"/items/labyrinth_token":null}', loot(2)]) {
            let s = toDoor(start());
            s = step(s, { torchCount: 94, lootedItemsData: bad }, NEAR);
            s = step(s, { torchCount: 94, lootedItemsData: loot(4) }, NEAR);
            expect(s.run.floors[1].gain, String(bad)).toBeUndefined();
        }
    });

    test('planned is the beacons placed before the first clear; later ones are in the total only', () => {
        const planned = (s) => s.run.floors[1].gain?.planned;
        const HALF = ['xcc.', 'ccc.', 'cc..', '....'];
        let s = step(start(), { beaconCount: 2 }, HALF);
        expect(planned(s)).toBe(2);
        // a preserved beacon: the count stays, rooms are revealed, nothing is cleared
        s = step(s, { beaconCount: 2 }, ['xccc', 'ccc.', 'cc..', '....']);
        expect(planned(s)).toBe(3);
        // a room entered and lost clears nothing, so it is not the first clear yet
        s = step(s, { beaconCount: 2, torchCount: 99 }, ['xecc', 'ccc.', 'cc..', '....']);
        s = step(s, { beaconCount: 2, torchCount: 99 }, ['xxcc', 'ccc.', 'cc..', '....']);
        s = step(
            s,
            { beaconCount: 1, torchCount: 99 },
            OPEN.map((row, y) => (y ? row : 'xxcc'))
        );
        expect(planned(s)).toBe(3);
        expect(s.run.floors[1]).toMatchObject({ beacons: 4, partial: false });
    });

    test('a beacon that may have come after the first clear leaves the floor without a gain', () => {
        const both = step(step(start(), {}, OPEN), { beaconCount: 3, torchCount: 99 }, ['xxcc', ...OPEN.slice(1)]);
        expect(both.run.floors[1]).toMatchObject({ beacons: 2, partial: false });
        expect(both.run.floors[1].gain).toBeUndefined();
        const blind = (s) => foldSighting(s, { ...lab({ beaconCount: 3 }), roomData: undefined }, 1000).state;
        expect(blind(step(start(), {}, OPEN)).run.floors[1].gain).toBeUndefined();
        // with a room already cleared it is a later beacon either way
        const cleared = step(step(start(), {}, OPEN), { torchCount: 99 }, ['xxcc', ...OPEN.slice(1)]);
        expect(blind(cleared).run.floors[1].gain).toMatchObject({ planned: 1 });
    });

    test('torches count on a message with no grid and on the way down', () => {
        const blind = foldSighting(start(), { ...lab({ torchCount: 98 }), roomData: undefined }, 1000).state;
        expect(blind.run.floors[1].gain.torch).toBe(2);
        let s = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(8) }, EXIT);
        const before = s.run.floors[1].gain.torch;
        s = step(s, { torchCount: 93, lootedItemsData: loot(8), currentFloor: 2 }, NEXT);
        expect(s.run.floors[1].gain.torch).toBe(before + 1);
    });

    test('a grid that changes size takes the gain with it at once', () => {
        const s = step(start(), {}, ['xc...', 'c....', '.....', '.....', '.....']);
        expect(s.run.floors[1]).toMatchObject({ partial: true });
        expect(s.run.floors[1].gain).toBeUndefined();
    });

    test("a rise that comes with a room cleared after an unpaid exit is that room's, not the exit's", () => {
        let s = step(toDoor(start()), { torchCount: 94, lootedItemsData: loot(3) }, EXIT);
        s = step(s, { torchCount: 93, lootedItemsData: loot(4, 1) }, ['xxxx', 'ccxx', 'cccx', 'cccx']);
        expect(s.run.floors[1].gain.loot).toEqual({ [TOKEN]: 4, [BOX]: 1 });
    });

    test('a refinement chest among the rooms is the exit reward leaking in: no gain', () => {
        const chest = '/items/labyrinth_refinement_chest';
        const s = step(
            toDoor(start()),
            { torchCount: 94, lootedItemsData: JSON.stringify({ [TOKEN]: 9, [chest]: 1 }) },
            NEAR
        );
        expect(s.run.floors[1]).toMatchObject({ partial: false });
        expect(s.run.floors[1].gain).toBeUndefined();
    });

    test('an ending is announced under its own key once it is stored, and never when the write failed', async () => {
        const drive = async () => {
            labyrinthRunLedger.cleanup();
            game.emitted = [];
            labyrinthRunLedger.observe(lab());
            labyrinthRunLedger.observe({ isActive: false, roomData: [] });
            expect(game.emitted).toEqual([]);
            await vi.waitFor(() => expect(game.settled).toBe(true));
        };
        const append = labyrinthRunLedger._append;
        const watch = vi.spyOn(labyrinthRunLedger, '_append').mockImplementation(async function (ended) {
            game.settled = false;
            const written = await append.call(this, ended);
            game.stored = storageMock.storeFor('labyrinth').has('labyrinthRunLedger_char1');
            game.settled = true;
            return written;
        });
        game.characterId = 'char1';
        storageMock.reset();
        await drive();
        await Promise.resolve();
        expect(game.stored).toBe(true);
        expect(game.emitted).toEqual([['labyrinth_run_recorded', { key: 'labyrinthRunLedger_char1' }]]);
        storageMock.reset();
        storageMock.unavailable = true;
        await drive();
        await Promise.resolve();
        expect(game.emitted).toEqual([]);
        storageMock.reset();
        watch.mockRestore();
        labyrinthRunLedger.cleanup();
    });

    test('it says whether it is following the messages', () => {
        labyrinthRunLedger.cleanup();
        expect(labyrinthRunLedger.isRecording()).toBe(false);
        labyrinthRunLedger.initialize();
        expect(labyrinthRunLedger.isRecording()).toBe(true);
        labyrinthRunLedger.disable();
        expect(labyrinthRunLedger.isRecording()).toBe(false);
    });

    test('a floor joined part-way, and the floor a run ended on, carry none in the saved record', () => {
        const joined = step({ phase: 'unknown', run: null }, { lootedItemsData: loot(50) }, NEAR);
        expect(joined.run.floors[1]).toMatchObject({ partial: true });
        expect(joined.run.floors[1].gain).toBeUndefined();
        // the ending carries an empty tally: it must not be read as a loss or a gain
        const { ended } = foldSighting(toDoor(start()), { isActive: false, roomData: [], lootedItemsData: '{}' }, 5000);
        expect(ended.floors[1]).toMatchObject({ partial: true, beacons: 1 });
        expect(ended.floors[1].gain).toBeUndefined();
    });

    test('the captured descent from floor 9 to 10 reads the same tally on both sides', () => {
        const at = (name) => buildLabyrinthUpdated(name).labyrinth;
        const s = foldSighting({ phase: 'unknown', run: null }, at('lastFloor'), 1000).state;
        const next = foldSighting(s, at('newFloor'), 2000).state;
        expect(next.run.floors[9].partial).toBe(true);
        expect(next.run.floors[10].gain).toEqual({ loot: {}, torch: 0, chests: 6, planned: 0 });
        expect(next.grid.loot[TOKEN]).toBe(368);
    });

    test("two characters: a floor never counts the other one's tally", () => {
        labyrinthRunLedger.cleanup();
        game.characterId = 'char1';
        labyrinthRunLedger.observe(lab({ lootedItemsData: loot(3) }));
        game.characterId = 'char2';
        labyrinthRunLedger.observe(lab({ lootedItemsData: loot(90) }));
        labyrinthRunLedger.observe(lab({ lootedItemsData: loot(91) }));
        expect(labyrinthRunLedger.state.run.floors[1].gain.loot).toEqual({ [TOKEN]: 1 });
        labyrinthRunLedger.cleanup();
        game.characterId = 'char1';
    });

    test('a copy from an older build does not cost a floor its gain, and a partial copy never lends one', () => {
        const base = { shrouds: 0, beacons: 2, spent: { shroud: 0, beacon: 2 }, partial: false };
        const gain = { loot: { [TOKEN]: 3 }, torch: 5, chests: 2, planned: 1 };
        const full = { ...base, gain };
        expect(mergeFloors({ 4: full }, { 4: base })[4]).toEqual(full);
        expect(mergeFloors({ 4: base }, { 4: full })[4]).toEqual(full);
        expect(mergeFloors({ 4: { ...full, partial: true } }, { 4: base })[4]).toEqual(base);
        expect(mergeFloors({ 4: { ...full, beacons: 3 } }, { 4: base })[4]).toEqual(base);
    });
});

describe('what the full floors say', () => {
    const run = (key, floors) => ({ key: String(key), endedAt: Number(key), startTrusted: false, floors });
    const whole = (shrouds, beacons = 0) => ({ shrouds, beacons, spent: { shroud: 0, beacon: 0 }, partial: false });

    test('partial floors never enter an average and no data is not zero', () => {
        const runs = [
            run(3, { 4: { ...whole(0), partial: true } }),
            run(2, { 4: whole(2), 5: whole(1) }),
            run(1, { 4: whole(4) }),
        ];
        expect(floorSummary(runs, 4)).toMatchObject({ floors: 2, shroudAverage: 3 });
        expect(floorSummary(runs, 6)).toBeNull();
        expect(recordedFloorNumbers(runs)).toEqual([4, 5]);
    });

    test('the decision needs three floors and prefers beacon-free ones', () => {
        const two = [run(2, { 4: whole(1) }), run(1, { 4: whole(1) })];
        expect(decisionSample(floorSummary(two, 4))).toBeNull();
        const lit = [run(3, { 4: whole(0, 2) }), run(2, { 4: whole(0, 1) }), run(1, { 4: whole(1) })];
        expect(decisionSample(floorSummary(lit, 4))).toMatchObject({ basis: 'all', lit: 2, floors: 3 });
        const free = [...lit, run(4, { 4: whole(5) }), run(5, { 4: whole(3) }), run(6, { 4: whole(4) })];
        expect(decisionSample(floorSummary(free, 4))).toMatchObject({ basis: 'beacon-free', average: 3.25, floors: 4 });
    });

    test('a floor where walking was given up counts as over the limit and stays in the beacon-free sample', () => {
        const gave = (shrouds) => ({ ...whole(shrouds, 2), gaveUp: true });
        const runs = [run(4, { 4: gave(1) }), run(3, { 4: gave(0) }), run(2, { 4: whole(1) }), run(1, { 4: whole(0) })];
        const sum = floorSummary(runs, 4, 2);
        expect(sum.free).toBe(4);
        expect(sum.freeAverage).toBe((3 + 3 + 1 + 0) / 4);
        expect(floorSummary(runs, 4).freeAverage).toBe(0.5);
    });

    test('a twin ending of one run is read once', () => {
        const a = { ...run('2026-12-01T00:00:00.000Z', { 4: whole(2) }), endedAt: 1 };
        const b = { ...run('2026-12-01T00:00:00.000000000Z', { 4: whole(2) }), endedAt: 2 };
        expect(fullFloors([a, b])).toHaveLength(1);
    });
});

describe('two tabs recording the same run', () => {
    const KEY = 'labyrinthRunLedger_char1';
    const stored = () => storageMock.storeFor('labyrinth').get(KEY);
    const whole = (shrouds) => ({ shrouds, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: false });
    const ending = (key, floors) => ({ key, floor: 3, endedAt: Number(key), ...(floors ? { floors } : {}) });
    const flagged = (shrouds) => ({ ...whole(shrouds), gaveUp: true });

    beforeEach(() => {
        storageMock.reset();
        game.characterId = 'char1';
        labyrinthRunLedger.ledgerOwner = null;
        labyrinthRunLedger.recorded.clear();
        labyrinthRunLedger.state = { phase: 'unknown', run: null };
        labyrinthRunLedger.stateOwner = null;
    });

    test('a copy that never saw a floor cannot erase the floors the other tab measured', async () => {
        await labyrinthRunLedger._append(ending('1'));
        storageMock.storeFor('labyrinth').set(KEY, [ending('1', { 2: whole(3) })]);
        await labyrinthRunLedger._append(ending('2'));
        const saved = stored();
        expect(saved.map((r) => r.key)).toEqual(['2', '1']);
        expect(saved[1].floors[2].shrouds).toBe(3);
    });

    test('a whole floor beats a partial one in either direction, other floors are kept from both', async () => {
        await labyrinthRunLedger._append(ending('1', { 2: { ...whole(0), partial: true }, 3: whole(1) }));
        storageMock.storeFor('labyrinth').set(KEY, [ending('1', { 2: whole(2), 4: whole(0) })]);
        await labyrinthRunLedger._append(ending('2'));
        const floors = stored()[1].floors;
        expect(floors[2]).toMatchObject({ shrouds: 2, partial: false });
        expect(Object.keys(floors).sort()).toEqual(['2', '3', '4']);
        // and the other direction: memory whole, stored partial
        storageMock.reset();
        labyrinthRunLedger.ledgerOwner = null;
        await labyrinthRunLedger._append(ending('1', { 2: whole(2) }));
        storageMock.storeFor('labyrinth').set(KEY, [ending('1', { 2: { ...whole(9), partial: true } })]);
        await labyrinthRunLedger._append(ending('2'));
        expect(stored()[1].floors[2]).toMatchObject({ shrouds: 2, partial: false });
    });

    test('the gave-up flag of either copy survives the fold', async () => {
        await labyrinthRunLedger._append(ending('1', { 2: whole(1) }));
        storageMock.storeFor('labyrinth').set(KEY, [ending('1', { 2: flagged(1) })]);
        await labyrinthRunLedger._append(ending('2'));
        expect(stored()[1].floors[2].gaveUp).toBe(true);
    });

    describe('the second tab to save an ending', () => {
        // The same instant at the two precisions the server spells it in
        const FIRST = '2026-12-01T00:00:00.123456789Z';
        const SECOND = '2026-12-01T00:00:00.123Z';
        const run = (key, over) => ({ key, floor: 3, endedAt: 5, spent: { torch: 40 }, ...over });
        const partial = (shrouds) => ({ ...whole(shrouds), partial: true });

        test('fills in the floors the first joined part-way, and leaves its totals alone', async () => {
            storageMock
                .storeFor('labyrinth')
                .set(KEY, [run(FIRST, { floors: { 2: partial(1), 3: whole(4) } }), ending('0')]);
            const landed = await labyrinthRunLedger._append(
                run(SECOND, { endedAt: 9, spent: { torch: 1 }, floors: { 1: whole(0), 2: whole(2), 3: whole(7) } })
            );
            expect(landed).toBe(true);
            expect(stored()).toEqual([run(FIRST, { floors: { 1: whole(0), 2: whole(2), 3: whole(4) } }), ending('0')]);
        });

        test('adds floors to a record that has none', async () => {
            storageMock.storeFor('labyrinth').set(KEY, [run(FIRST, {})]);
            await labyrinthRunLedger._append(run(SECOND, { floors: { 1: whole(2) } }));
            expect(stored()).toEqual([run(FIRST, { floors: { 1: whole(2) } })]);
        });

        test('writes nothing when it knows no more', async () => {
            const before = [run(FIRST, { floors: { 2: whole(2) } })];
            storageMock.storeFor('labyrinth').set(KEY, before);
            const write = vi.spyOn(storageMock, 'set');
            expect(await labyrinthRunLedger._append(run(SECOND, { floors: { 2: partial(9) } }))).toBe(false);
            expect(await labyrinthRunLedger._append(run(SECOND, {}))).toBe(false);
            expect(write).not.toHaveBeenCalled();
            write.mockRestore();
            expect(stored()).toEqual(before);
        });
    });

    test('older records without floors pass through the fold untouched', async () => {
        storageMock.storeFor('labyrinth').set(KEY, [ending('1'), ending('0')]);
        await labyrinthRunLedger._append(ending('2'));
        expect(stored()).toEqual([ending('2'), ending('1'), ending('0')]);
    });
});
