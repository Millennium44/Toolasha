/**
 * The Path button promises "fewest shrouds, then most treasure rooms, then fewest torches". These hold the
 * planner to it against a search that knows nothing of how the planner works: every set of rooms on a small
 * floor, tried one by one.
 */

import { createHash } from 'node:crypto';
import { describe, test, expect } from 'vitest';

import { computeLabyrinthPath, computeLabyrinthPathWithin } from './labyrinth-pathing.js';

// S = cleared, . = clearable, X = needs a shroud, T = treasure, F = floor exit; the first room is the entrance.
// U = not revealed and counted as needing a shroud, ? = not revealed and counted as clearable
function floorOf(rows) {
    const cols = rows[0].length;
    const tiles = [...rows.join('')].map((ch, i) => ({
        cleared: ch === 'S',
        isEntrance: i === 0,
        needsShroud: ch === 'X' || ch === 'U',
        isTreasure: ch === 'T',
        isExit: ch === 'F',
        isUnknown: ch === 'U' || ch === '?',
    }));
    return { tiles, cols };
}

function neighborsOf(i, cols, n) {
    const out = [];
    if (i % cols > 0) out.push(i - 1);
    if (i % cols < cols - 1) out.push(i + 1);
    if (i >= cols) out.push(i - cols);
    if (i + cols < n) out.push(i + cols);
    return out;
}

/** Rooms to the exit inside `open` (a bit set), 1000 a shroud and 1 a torch, or null when the set is not joined up */
function wayOut(tiles, cols, open) {
    const n = tiles.length;
    const cost = (i) => (tiles[i].cleared || i === 0 ? 0 : tiles[i].needsShroud ? 1000 : 1);
    const dist = new Array(n).fill(Infinity);
    dist[0] = 0;
    for (let again = true; again;) {
        again = false;
        for (let u = 0; u < n; u++) {
            for (const v of neighborsOf(u, cols, n)) {
                if (open & (1 << v) && dist[u] + cost(v) < dist[v]) {
                    dist[v] = dist[u] + cost(v);
                    again = true;
                }
            }
        }
    }
    for (let i = 0; i < n; i++) if (open & (1 << i) && !tiles[i].cleared && dist[i] === Infinity) return null;
    return Number.isFinite(dist[n - 1]) ? dist[n - 1] : null;
}

/** The best route by trying every set of rooms, among those whose way out is one of the shortest when that will do */
function bestByTryingAll(tiles, cols) {
    const n = tiles.length;
    let ground = 1;
    for (let i = 0; i < n; i++) if (tiles[i].cleared) ground |= 1 << i;
    const shortest = wayOut(tiles, cols, (1 << n) - 1);
    const minShrouds = Math.floor(shortest / 1000);
    const better = (a, b) => !b || a.chests > b.chests || (a.chests === b.chests && a.torches < b.torches);
    let short = null;
    let any = null;
    for (let set = 1; set < 1 << n; set += 2) {
        if (set & ground & ~1) continue; // cleared rooms are open anyway: count each set of others once
        const rooms = [];
        for (let i = 1; i < n; i++) if (set & (1 << i)) rooms.push(i);
        if (rooms.filter((i) => tiles[i].needsShroud).length !== minShrouds) continue;
        const out = wayOut(tiles, cols, set | ground);
        if (out === null) continue;
        const found = {
            chests: rooms.filter((i) => tiles[i].isTreasure).length,
            torches: rooms.length - minShrouds,
        };
        if (better(found, any)) any = found;
        if (out === shortest && better(found, short)) short = found;
    }
    return { shrouds: minShrouds, ...(any.chests > short.chests ? any : short) };
}

function randomFrom(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A full 8x8 floor: `chests` treasure rooms, some rooms cleared, shrouded, hidden or timed */
function fullFloor(random, chests) {
    const tiles = Array.from({ length: 64 }, (_, i) => ({
        cleared: i === 0 || (i < 4 && random() < 0.5),
        isEntrance: i === 0,
        needsShroud: i > 3 && i < 63 && random() < 0.2,
        isTreasure: false,
        isExit: i === 63,
        isUnknown: i > 3 && i < 63 && random() < 0.4,
        seconds: random() < 0.7 ? Math.floor(20 + random() * 200) : undefined,
    }));
    while (tiles.filter((t) => t.isTreasure).length < chests) {
        const tile = tiles[4 + Math.floor(random() * 59)];
        Object.assign(tile, { isTreasure: true, needsShroud: false, isUnknown: false });
    }
    return tiles;
}

function randomFloors(count) {
    const random = randomFrom(20261224);
    return Array.from({ length: count }, (_, q) => {
        const rooms = Array.from({ length: 10 }, () => {
            const r = random();
            return r < 0.25 ? 'T' : r < 0.25 + (q % 3) * 0.2 ? 'X' : r > 0.9 ? 'S' : '.';
        });
        const all = `S${rooms.join('')}F`;
        return [all.slice(0, 4), all.slice(4, 8), all.slice(8)];
    });
}

describe('the labyrinth route is the best one', () => {
    const TIME = { tieBreak: 'time' };
    const isFight = (t) => !(t.needsShroud || t.isTreasure || t.isExit || t.cleared || t.isEntrance);
    /** Seconds fought in a room: none for a shrouded, chest, exit or cleared one, the slowest fight's when not timed */
    const fought = (tiles, i, paid) => {
        if (!isFight(tiles[i]) || i === paid) return 0;
        return tiles[i].seconds ?? Math.max(0, ...tiles.filter(isFight).map((t) => t.seconds ?? 0));
    };
    const secondsOf = (tiles, rooms, paid) => [...rooms].reduce((sum, i) => sum + fought(tiles, i, paid), 0);
    test('of two equally short ways out, the one past the chest is taken', () => {
        const { tiles, cols } = floorOf(['S...', '....', '.T..', '...F']);
        const path = computeLabyrinthPath(tiles, cols);
        // Six rooms reach the exit however you go, and one of those ways runs through the chest
        expect([...path.chests]).toEqual([9]);
        expect(path.torches).toBe(6);
        expect(path.exitRoute.has(9)).toBe(true);
        expect(path.chestBranch.size).toBe(0);
    });

    test('a chest beside the shroud the way out needs anyway is not left behind', () => {
        // One shroud either way: the X beside the exit alone leads past nothing, the one under the middle opens both
        const { tiles, cols } = floorOf(['S..', 'X.X', 'TXF']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(1);
        expect([...path.chests]).toEqual([6]);
        expect(path.torches).toBe(4);
    });

    test('matches trying every set of rooms on small floors', () => {
        let withChests = 0;
        for (const rows of randomFloors(150)) {
            const { tiles, cols } = floorOf(rows);
            const path = computeLabyrinthPath(tiles, cols);
            const best = bestByTryingAll(tiles, cols);
            expect({
                rows,
                shrouds: path.shrouds,
                chests: path.chests.size,
                torches: path.torches,
            }).toEqual({ rows, ...best });
            if (best.chests) withChests++;
        }
        expect(withChests).toBeGreaterThan(100);
    });

    test('torches that pay for every chest by the better route are not said to be short', () => {
        const { tiles, cols } = floorOf(['S...', '....', '.T..', '...F']);
        const path = computeLabyrinthPathWithin(tiles, cols, { torch: 6, shroud: 0, known: true });
        expect(path.budget).toBeUndefined();
        expect(path.chests.size).toBe(1);
    });

    test('full floors with up to nine chests keep the exact routes recorded before the search was made faster', () => {
        const random = randomFrom(64);
        const routes = [];
        for (let q = 0; q < 20; q++) {
            const tiles = fullFloor(random, q % 10);
            const held = q % 3 ? { known: true, torch: 10 + (q % 7), shroud: q % 4 } : null;
            routes.push(computeLabyrinthPathWithin(tiles, 8, held));
        }
        expect(routes.some((path) => path.chests.size >= 6)).toBe(true);
        expect(routes.some((path) => path.budget?.limited)).toBe(true);
        // One was recorded with 3 chests for 15 torches: its way out kept a reveal the torches held had to pay for
        const [chestsFirst] = routes.splice(5, 1);
        expect(chestsFirst).toMatchObject({ torches: 14, shrouds: 0, budget: { limited: true, droppedChests: 1 } });
        expect(chestsFirst.chests.size).toBe(4);
        const text = JSON.stringify(routes, (_, value) => (value instanceof Set ? [...value] : value));
        expect(createHash('sha1').update(text).digest('hex')).toBe('09b104200e96bb4cadd70bc4dabc77df5d746918');
    });

    test('the way to every room is searched once, not again for each room that could reveal something', () => {
        // Hidden rooms everywhere, so nearly every room is tried as a detour. Counted in rooms looked at: about
        // 66,600 when the search from the cleared ground is repeated for each one, about 41,600 when it is not
        let reads = 0;
        const tiles = fullFloor(randomFrom(7), 0).map((tile, i) => {
            const { needsShroud } = tile;
            return Object.defineProperty({ ...tile, isUnknown: i > 3 && i < 63 }, 'needsShroud', {
                get: () => {
                    reads++;
                    return needsShroud;
                },
            });
        });
        computeLabyrinthPath(tiles, 8);
        expect(reads).toBeGreaterThan(0);
        expect(reads).toBeLessThan(50_000);
    });

    test('a hidden exit is the exit: it never counts as a room to uncover', () => {
        const random = randomFrom(9);
        // The first floor is one where it did: the room beside the exit was entered for "uncovering" the flag
        const floors = [['SX.S', 'US.S', 'T.X.', '.T.F']];
        while (floors.length < 150) {
            const rooms = Array.from({ length: 14 }, () => {
                const r = random();
                return r < 0.1 ? 'S' : r < 0.3 ? 'U' : r < 0.45 ? 'T' : r < 0.6 ? 'X' : '.';
            });
            floors.push(`S${rooms.join('')}F`.match(/.{4}/g));
        }
        for (const rows of floors) {
            const { tiles, cols } = floorOf(rows);
            const path = computeLabyrinthPath(tiles, cols);
            tiles[tiles.length - 1].isUnknown = true;
            expect({ rows, path: computeLabyrinthPath(tiles, cols) }).toEqual({ rows, path });
        }
    });

    describe('between routes that cost the same, the faster one', () => {
        /** A floor recorded on December 28: [clear chance, seconds], `c` cleared, `?` hidden, `T` a chest */
        const RECORDED = (() => {
            const c = 'c';
            const h = '?';
            const T = 'T';
            const rooms = [
                ['E', [1, 999], c, c, [100, 60], [6, 999], h, c],
                [c, [13, 902], [1, 999], [1, 999], [4, 999], [1, 999], [8, 937], h],
                [c, c, T, [13, 902], [16, 465], [15, 528], h, h],
                [[5, 999], [23, 505], [1, 999], [6, 999], [26, 302], h, [39, 282], h],
                [
                    [18, 640],
                    [7, 999],
                    [80, 118],
                    [100, 63],
                    [38, 213],
                    [22, 530],
                    [53, 154],
                    [2, 999],
                ],
                [h, [40, 203], T, [32, 255], [12, 538], [6, 999], [14, 789], T],
                [h, h, [23, 344], h, h, [47, 174], [36, 308], [7, 999]],
                [h, h, h, h, h, h, T, 'F'],
            ];
            return rooms.flat().map((room) => ({
                cleared: room === c,
                isEntrance: room === 'E',
                isTreasure: room === T,
                isExit: room === 'F',
                isUnknown: room === h,
                needsShroud: room === h || (Array.isArray(room) && room[0] < 9),
                seconds: Array.isArray(room) ? room[1] : undefined,
            }));
        })();
        /** Column and row from 1 */
        const at = (x, y) => (y - 1) * 8 + x - 1;

        test('the recorded floor: the same torches, shrouds and chests, ten minutes less fighting', () => {
            const fast = computeLabyrinthPath(RECORDED, 8, TIME);
            const wide = computeLabyrinthPath(RECORDED, 8, { tieBreak: 'reveals' });
            for (const idx of [at(4, 5), at(3, 5)]) {
                expect(fast.route.has(idx)).toBe(true);
                expect(wide.route.has(idx)).toBe(false);
            }
            for (const idx of [at(5, 6), at(4, 6)]) {
                expect(wide.route.has(idx)).toBe(true);
                expect(fast.route.has(idx)).toBe(false);
            }
            const costs = ({ shrouds, torches, chests }) => ({ shrouds, torches, chests: [...chests].sort() });
            expect(costs(fast)).toEqual(costs(wide));
            expect(costs(fast)).toMatchObject({ shrouds: 0, torches: 15 });
            expect(fast.chests.size).toBe(4);
            expect([fast, wide].map(({ route }) => secondsOf(RECORDED, route))).toEqual([3844, 4456]);
        });

        test('uncovering more still settles it when the times are equal, or none is known', () => {
            // Along the top or the bottom row; the hidden room is beside the bottom one
            const { tiles, cols } = floorOf(['S..', '.X.', '..F', '.?.']);
            for (const seconds of [undefined, 30]) {
                const timed = tiles.map((t) => ({ ...t, seconds }));
                expect(computeLabyrinthPath(timed, cols, TIME).route.has(7)).toBe(true);
            }
        });

        test('a small time difference counts beside a room that takes a million seconds', () => {
            // Across the top or down the side; the slow room is on neither way
            for (const [top, side] of [
                [10, 11],
                [11, 10],
            ]) {
                const { tiles, cols } = floorOf(['S.X', '...', 'X.F']);
                tiles[4].isExit = true;
                tiles[8].isExit = false;
                Object.assign(tiles[1], { seconds: top });
                Object.assign(tiles[3], { seconds: side });
                Object.assign(tiles[7], { seconds: 1e6 });
                expect([...computeLabyrinthPath(tiles, cols, TIME).route].sort()).toEqual([top < side ? 1 : 3, 4]);
            }
        });

        test('the room being run is fought either way, so it is no reason to go around it', () => {
            const { tiles, cols } = floorOf(['S.', '.F']);
            Object.assign(tiles[1], { seconds: 500 });
            Object.assign(tiles[2], { seconds: 20 });
            const supplies = { known: true, torch: 9, shroud: 0 };
            expect(computeLabyrinthPathWithin(tiles, cols, supplies, TIME).route.has(2)).toBe(true);
            expect(computeLabyrinthPathWithin(tiles, cols, { ...supplies, paid: 1 }, TIME).route.has(1)).toBe(true);
        });

        test('the torch of the room being run is spent, so leaving that room for another costs one more', () => {
            // Down the left through the running room, or along the top, which is 30 seconds less from here
            const { tiles, cols } = floorOf(['S..', '...', '..F']);
            for (const i of [1, 2, 3, 4, 5]) tiles[i].seconds = i === 4 ? 60 : 30;
            const at = (paid) =>
                computeLabyrinthPathWithin(tiles, cols, { known: true, torch: 9, shroud: 0, paid }, TIME);
            expect(at(3).route.has(3)).toBe(true);
            expect(at(3)).toMatchObject({ torches: 4, torchBill: 3 });
            expect(at(undefined).route.has(3)).toBe(false);
        });

        test('mid-run it costs no torch more than uncovering more does', () => {
            const random = randomFrom(5);
            const bill = (p) => p.torchBill ?? p.torches;
            let compared = 0;
            for (let q = 0; q < 80; q++) {
                const tiles = fullFloor(random, q % 4);
                const held = { known: true, torch: 64, shroud: q % 2 ? 64 : 0, paid: 4 + Math.floor(random() * 59) };
                const [fast, wide] = ['time', 'reveals'].map((tieBreak) =>
                    computeLabyrinthPathWithin(tiles, 8, held, { tieBreak })
                );
                expect([fast.chests.size, fast.shrouds]).toEqual([wide.chests.size, wide.shrouds]);
                expect({ q, dearer: bill(fast) > bill(wide) }).toEqual({ q, dearer: false });
                // What is reported is what the rooms add up to, short of shrouds or not
                const entered = [...fast.route].filter((i) => !tiles[i].cleared && !tiles[i].needsShroud);
                expect(bill(fast)).toBe(entered.filter((i) => i !== held.paid).length);
                if (fast.route.has(held.paid)) compared++;
            }
            expect(compared).toBeGreaterThan(20);
        });

        /** The least time fought among every set of rooms that costs and collects what the plan does */
        const fastest = (tiles, cols, path, paid) => {
            const n = tiles.length;
            // Only a plan fitted to the torches held leaves out the one already spent on the room being run
            const free = path.budget?.limited ? paid : undefined;
            let ground = 1;
            for (let i = 0; i < n; i++) if (tiles[i].cleared) ground |= 1 << i;
            let best = null;
            for (let set = 1; set < 1 << n; set += 2) {
                if (set & ground & ~1) continue;
                const rooms = [];
                for (let i = 1; i < n; i++) if (set & (1 << i)) rooms.push(i);
                const shrouds = rooms.filter((i) => tiles[i].needsShroud).length;
                const spent = rooms.includes(free) && !tiles[free].needsShroud ? 1 : 0;
                if (shrouds !== path.shrouds || rooms.length - shrouds - spent !== path.torches) continue;
                if (rooms.filter((i) => tiles[i].isTreasure).length !== path.chests.size) continue;
                if (path.exitRoute.has(n - 1) !== rooms.includes(n - 1)) continue;
                const seconds = secondsOf(tiles, rooms, paid);
                if (best && seconds >= best.seconds) continue;
                if (joined(cols, n, set | ground, rooms)) best = { seconds, rooms };
            }
            return best;
        };
        const joined = (cols, n, open, rooms) => {
            const seen = new Set([0]);
            for (const u of seen) for (const v of neighborsOf(u, cols, n)) if (open & (1 << v)) seen.add(v);
            return rooms.every((i) => seen.has(i));
        };

        /** A random 12-room floor, its supplies, the plan under 'time' and the fastest route that costs the same */
        const compared = (q, random, uncovers) => {
            // Half the floors count hidden rooms as shrouds, half as clearable
            const hidden = q % 2 ? 'U' : '?';
            const rooms = Array.from({ length: 10 }, () => {
                const r = random();
                return r < 0.12 ? 'S' : r < 0.35 ? hidden : r < 0.5 ? 'T' : r < 0.62 ? 'X' : '.';
            });
            const rows = `S${rooms.join('')}F`.match(/.{4}/g);
            const { tiles, cols } = floorOf(rows);
            for (const t of tiles) {
                if (!t.isUnknown && random() < 0.8) t.seconds = [10, 30, 63.5, 118, 255, 538][Math.floor(random() * 6)];
                if (!uncovers) t.isUnknown = false;
            }
            // A third with supplies not read; the rest often short of torches, half of them with a room being run
            const paid = q % 4 > 1 && !tiles[1].cleared ? 1 : undefined;
            const torch = 2 + Math.floor(random() * 5);
            const held = q % 3 ? { known: true, torch, shroud: Math.floor(random() * 3), paid } : null;
            const path = computeLabyrinthPathWithin(tiles, cols, held, TIME);
            if (!path?.route.size) return null;
            const best = fastest(tiles, cols, path, held?.paid);
            const slower = secondsOf(tiles, path.route, held?.paid) > best.seconds + 0.01;
            return { rows, hidden, path, slower, paid: path.route.has(paid) };
        };

        test('with nothing left to uncover, no route with the same costs is faster', () => {
            const random = randomFrom(20261228);
            const seen = { floors: 0, limited: 0, paid: 0 };
            const slower = [];
            for (let q = 0; q < 700; q++) {
                const floor = compared(q, random, false);
                if (!floor) continue;
                seen.floors++;
                if (floor.path.budget?.limited) seen.limited++;
                if (floor.paid) seen.paid++;
                if (floor.slower) slower.push(floor);
            }
            // The one exception, and none in this run: a way out reshaped to the torches held is chosen before its chests
            expect(slower.filter(({ path }) => !path.budget?.reshaped)).toEqual([]);
            expect(slower.length).toBeLessThanOrEqual(2);
            expect(seen.floors).toBeGreaterThan(600);
            expect(seen.limited).toBeGreaterThan(100);
            expect(seen.paid).toBeGreaterThan(100);
        });

        test('with hidden rooms, a slower one is only taken where a reveal could still save a shroud', () => {
            const random = randomFrom(20261228);
            const slower = [];
            for (let q = 0; q < 700; q++) {
                const floor = compared(q, random, true);
                if (floor?.slower) slower.push(floor);
            }
            // Never where hidden rooms count as clearable: uncovering one cannot make the route cheaper
            expect(slower.filter(({ hidden }) => hidden === '?')).toEqual([]);
            expect(slower.length).toBeGreaterThan(0);
            expect(slower.length).toBeLessThan(25);
        });

        test('never at the price of a chest, a shroud or a torch', () => {
            const random = randomFrom(77);
            const worth = (p) => [p.chests.size, -p.shrouds, -p.torches];
            for (let q = 0; q < 60; q++) {
                const tiles = fullFloor(random, q % 12);
                const [fast, wide] = ['time', 'reveals'].map((tieBreak) =>
                    computeLabyrinthPath(tiles, 8, { tieBreak })
                );
                const [a, b] = [worth(fast), worth(wide)];
                const at = a.findIndex((value, i) => value !== b[i]);
                expect(at === -1 || a[at] > b[at]).toBe(true);
                if (at === -1)
                    expect(secondsOf(tiles, fast.route)).toBeLessThanOrEqual(secondsOf(tiles, wide.route) + 0.01);
            }
        });

        test('left out, the choice is the one the routes recorded above were drawn with', () => {
            const random = randomFrom(5);
            for (let q = 0; q < 30; q++) {
                const tiles = fullFloor(random, q % 6);
                expect(computeLabyrinthPath(tiles, 8)).toEqual(computeLabyrinthPath(tiles, 8, { tieBreak: 'reveals' }));
            }
        });
    });

    describe('torches that do not pay for every chest', () => {
        /** The number is a room's seconds */
        const FLOOR_12 = [
            'S X X X T X X X',
            'S 543 84 X X X X X',
            'S T X X 704 X X X',
            '182 T 704 72 U X X X',
            'U U T X X X 122 X',
            'U X X X X X X 122',
            'U U X T X X X 85',
            'U U U X X T X F',
        ];
        const floor12 = () => {
            const words = FLOOR_12.join(' ').split(' ');
            return words.map((word, i) => ({
                ...floorOf([/\d/.test(word) ? '.' : word]).tiles[0],
                isEntrance: i === 0,
                seconds: Number(word) || undefined,
            }));
        };

        test.each(['reveals', 'time'])(
            'floor 12 with 8 torches: three chests, not two and a reveal (%s)',
            (tieBreak) => {
                const held = { known: true, torch: 8, shroud: 9 };
                const path = computeLabyrinthPathWithin(floor12(), 8, held, { tieBreak });
                expect(path).toMatchObject({ torches: 8, shrouds: 4 });
                expect(path.chests.size).toBe(3);
            }
        );

        test('floor 12 with torches to spare: more reveals still pays for its reveal', () => {
            const held = { known: true, torch: 99, shroud: 9 };
            const path = computeLabyrinthPathWithin(floor12(), 8, held, { tieBreak: 'reveals' });
            expect(path).toMatchObject({ torches: 10, shrouds: 4 });
            expect(path.chests.size).toBe(3);
        });

        test('the faster route gives up a reveal for a chest with torches to spare as well', () => {
            const random = randomFrom(12);
            const fewer = [];
            for (let q = 0; q < 250; q++) {
                const tiles = fullFloor(random, 3 + (q % 4));
                const known = tiles.map((t) => ({ ...t, isUnknown: false }));
                const [path, plain] = [tiles, known].map((t) => computeLabyrinthPath(t, 8, { tieBreak: 'time' }));
                expect(path.shrouds).toBe(plain.shrouds);
                if (path.chests.size !== plain.chests.size) fewer.push(q);
            }
            expect(fewer).toEqual([]);
        });

        /** The hidden rooms a route uncovers */
        const uncovered = (tiles, { route }) => {
            const seen = new Set();
            for (const i of route) {
                if (tiles[i].cleared) continue;
                for (const j of [i, ...neighborsOf(i, 8, 64)]) if (tiles[j].isUnknown) seen.add(j);
            }
            return seen.size;
        };

        test.each([
            ['reveals', 'all'],
            ['time', 'all'],
            ['reveals', 'near'],
            ['time', 'near'],
        ])(
            'as many chests as with nothing left to uncover, and the reveals where they cost none (%s, %s)',
            (...set) => {
                const [tieBreak, chests] = set;
                const random = randomFrom(12);
                const seen = { fitted: 0, seeingMore: 0 };
                for (let q = 0; q < 90; q++) {
                    const tiles = fullFloor(random, 2 + (q % 4));
                    const held = { known: true, torch: 11 + Math.floor(random() * 6), shroud: 4 };
                    const path = computeLabyrinthPathWithin(tiles, 8, held, { tieBreak, chests });
                    if (!path?.budget?.limited || path.budget.reshaped || path.budget.exitOutOfReach) continue;
                    // The same costs with no room marked as hidden: no reveal is worth anything there
                    const known = tiles.map((t) => ({ ...t, isUnknown: false }));
                    const plain = computeLabyrinthPathWithin(known, 8, held, { tieBreak, chests });
                    seen.fitted++;
                    expect(path.torches).toBeLessThanOrEqual(held.torch);
                    expect(path.shrouds).toBe(plain.shrouds);
                    expect({ q, chests: path.chests.size }).toEqual({ q, chests: plain.chests.size });
                    if (uncovered(tiles, path) > uncovered(tiles, plain)) seen.seeingMore++;
                }
                expect(seen.fitted).toBeGreaterThan(15);
                expect(seen.seeingMore).toBeGreaterThan(0);
            }
        );
    });

    describe('the chests worth extra torches', () => {
        const NEAR = { chests: 'near' };
        const NONE = { chests: 'none' };
        const NEAR_FLOORS = 60;
        const plan = (rows, options) => {
            const { tiles, cols } = floorOf(rows);
            return computeLabyrinthPath(tiles, cols, options);
        };
        const chestsOf = (rows, options) => [...plan(rows, options).chests].sort((a, b) => a - b);

        test('near the route: up to two rooms besides the chest, not three', () => {
            // A dead end above the way out, walled in by shrouds
            const two = ['SX..T', '.X.XX', '.....', 'XXXXF'];
            expect(plan(two, NEAR).chests.size).toBe(0);
            expect(plan(two, {}).chests.size).toBe(1);
            const near = ['SXX.T', '.XX.X', '.....', 'XXXXF'];
            expect(chestsOf(near, NEAR)).toEqual([4]);
            expect([...plan(near, NEAR).chestBranch].sort()).toEqual([3, 8]);
        });

        test('a chest counts what it adds to the ones taken before it, whichever is looked at first', () => {
            // One corridor off the way out with a chest after every second room
            const rows = ['S.....', 'XX.XX.', 'XX.XX.', 'XXTXX.', 'XX.XX.', 'XX..T.', 'XXXXXF'];
            expect(chestsOf(rows, {})).toEqual([20, 34]);
            expect(chestsOf(rows, NEAR)).toEqual([20, 34]);
            // Three rooms up a corridor, with another chest at its foot that is no help
            const far = ['SXXXX', '.X.TX', '.X.XX', '.X.TX', '....F'];
            expect(chestsOf(far, {})).toEqual([8, 18]);
            expect(chestsOf(far, NEAR)).toEqual([18]);
            // Two chests at the end of four rooms: neither is near by itself, so neither is taken for the other
            const together = ['SXXXXX', '.XT.TX', '.XX.XX', '.XX.XX', '.XX.XX', '.....F'];
            expect(chestsOf(together, {})).toEqual([8, 10]);
            expect(chestsOf(together, NEAR)).toEqual([]);
        });

        test('cleared rooms on the way to a chest are not counted, and it is never worth a shroud', () => {
            expect(chestsOf(['SXX.T', '.XXSX', '.XXSX', '.XX.X', '.....', 'XXXXF'], NEAR)).toEqual([4]);
            expect(chestsOf(['STX', '.XT', '..F'], NEAR)).toEqual([1, 5]);
            expect(chestsOf(['S.X', '.XT', '.X.', '..F'], NEAR)).toEqual([5]);
            expect(chestsOf(['S.XT', '..XX', '...F'], NEAR)).toEqual([]);
        });

        test('none: the way out as if the chests were not there, but for one it runs through', () => {
            const rows = ['S...', '....', '.T..', '...F'];
            const { tiles, cols } = floorOf(rows);
            const bare = tiles.map((t) => ({ ...t, isTreasure: false }));
            for (const tieBreak of ['time', 'reveals']) {
                const path = computeLabyrinthPath(tiles, cols, { ...NONE, tieBreak });
                expect(path.route).toEqual(computeLabyrinthPath(bare, cols, { tieBreak }).route);
                expect(path.chestBranch.size).toBe(0);
            }
            expect(chestsOf(['ST.', 'XXF'], NONE)).toEqual([1]);
        });

        test('a chest out of reach of the exit is left as well', () => {
            // One torch: the way out takes three, the chest beside the start one
            const { tiles, cols } = floorOf(['S..', 'TXF']);
            const held = { known: true, torch: 1, shroud: 0 };
            const drawn = (options) => [...computeLabyrinthPathWithin(tiles, cols, held, options).route];
            expect(drawn({})).toEqual([3]);
            expect(drawn(NEAR)).toEqual([3]);
            expect(drawn(NONE)).toEqual([]);
        });

        /**
         * The most chests that are near some shortest way out: the nearest chest is taken while at most two more rooms
         * join it on, by every walk that adds as few, in every order where two are as near
         */
        const mostNear = (tiles, cols) => {
            const n = tiles.length;
            const free = (i) => tiles[i].cleared || i === 0;
            const cost = (i) => (free(i) ? 0 : tiles[i].needsShroud ? 1000 : 1);
            const isChest = (i) => tiles[i].isTreasure && !tiles[i].cleared;
            const spread = (plan) => {
                for (const u of plan) for (const v of neighborsOf(u, cols, n)) if (free(v)) plan.add(v);
                return plan;
            };
            const toExit = new Array(n).fill(Infinity);
            toExit[n - 1] = 0;
            for (let again = true; again;) {
                again = false;
                for (let u = 0; u < n; u++) {
                    for (const v of neighborsOf(u, cols, n)) {
                        if (toExit[v] + cost(v) < toExit[u]) {
                            toExit[u] = toExit[v] + cost(v);
                            again = true;
                        }
                    }
                }
            }
            const seen = new Set();
            let most = 0;
            const visit = (plan) => {
                const key = [...plan].sort((a, b) => a - b).join();
                if (seen.has(key)) return;
                seen.add(key);
                most = Math.max(most, [...plan].filter(isChest).length);
                // Every walk of at most two more rooms to a chest, kept only where none adds fewer
                const joins = new Map();
                const attach = (at, walk, added) => {
                    for (const next of neighborsOf(at, cols, n)) {
                        if (plan.has(next) || walk.includes(next) || tiles[next].needsShroud) continue;
                        if (isChest(next)) {
                            const known = joins.get(next);
                            if (!known || added < known.added) joins.set(next, { added, walks: [walk] });
                            else if (added === known.added) known.walks.push(walk);
                        } else if (added + cost(next) <= 2) attach(next, [...walk, next], added + cost(next));
                    }
                };
                for (const i of [...plan]) attach(i, [], 0);
                const nearest = Math.min(...[...joins.values()].map(({ added }) => added));
                for (const [chest, { added, walks }] of joins) {
                    if (added > nearest) continue;
                    for (const way of walks) visit(spread(new Set([...plan, ...way, chest])));
                }
            };
            const walk = (at, way) => {
                if (at === n - 1) return visit(spread(new Set([0, ...way])));
                for (const next of neighborsOf(at, cols, n)) {
                    if (!way.includes(next) && next && toExit[next] + cost(next) === toExit[at])
                        walk(next, [...way, next]);
                }
            };
            walk(0, []);
            return most;
        };

        test('near the route takes as many as any way out and any order can, for as little as opening just those costs', () => {
            const random = randomFrom(404);
            const seen = { fewer: 0, floors: 0 };
            while (seen.floors < NEAR_FLOORS) {
                // The way out is the left column and the bottom row, unless the maze of shroud rooms beside it opens a
                // way as short; most of its chests are a branch away
                const maze = Array.from({ length: 24 }, () => {
                    const r = random();
                    return r < 0.2 ? 'T' : r < 0.55 ? 'X' : r < 0.58 ? 'S' : '.';
                });
                const rows = [0, 6, 12, 18].map((at, y) => (y ? '.' : 'S') + maze.slice(at, at + 6).join(''));
                const { tiles, cols } = floorOf([...rows, '......F']);
                if (tiles.filter((t) => t.isTreasure).length > 7) continue;
                tiles.forEach((t) => (t.seconds = [10, 30, 63, 118][Math.floor(random() * 4)]));
                const all = computeLabyrinthPath(tiles, cols, TIME);
                const near = computeLabyrinthPath(tiles, cols, { ...NEAR, ...TIME });
                expect({ rows, chests: near.chests.size }).toEqual({ rows, chests: mostNear(tiles, cols) });
                // With only those chests on the floor, the route that opens all of them costs the same
                const only = tiles.map((t, i) => ({
                    ...t,
                    isTreasure: t.isTreasure && near.chests.has(i),
                    seconds: t.seconds,
                }));
                tiles.forEach((t, i) => {
                    if (t.isTreasure && !near.chests.has(i)) only[i].seconds = 0;
                });
                const cheapest = computeLabyrinthPath(only, cols, TIME);
                const costs = (path) => [path.chests.size, path.shrouds, path.torches, secondsOf(only, path.route)];
                expect({ rows, costs: costs(near) }).toEqual({ rows, costs: costs(cheapest) });
                seen.floors++;
                if (near.chests.size < all.chests.size) seen.fewer++;
            }
            expect(seen.fewer).toBeGreaterThan(NEAR_FLOORS / 20);
        });

        test('near the route takes no more than all of them, on full floors in either order of routes', () => {
            const random = randomFrom(31);
            for (let q = 0; q < 24; q++) {
                const tiles = fullFloor(random, q % 12);
                for (const tieBreak of ['time', 'reveals']) {
                    const [none, near, all] = ['none', 'near', 'all'].map((chests) =>
                        computeLabyrinthPath(tiles, 8, { chests, tieBreak })
                    );
                    expect([none, near].map((p) => p.shrouds)).toEqual([all.shrouds, all.shrouds]);
                    expect(near.chests.size).toBeLessThanOrEqual(all.chests.size);
                    expect(near.chests.size).toBeGreaterThanOrEqual(none.chests.size);
                    expect(none.torches).toBeLessThanOrEqual(near.torches);
                }
            }
        });

        test('all of them is what leaving the choice out does', () => {
            const random = randomFrom(8);
            for (let q = 0; q < 20; q++) {
                const tiles = fullFloor(random, q % 10);
                expect(computeLabyrinthPath(tiles, 8, { chests: 'all' })).toEqual(computeLabyrinthPath(tiles, 8));
            }
        });
    });

    test('short of shrouds, the way out goes first once the torches may not last for every room', () => {
        // Down the left: a shroud, the chest, a room and the exit
        const budgetOf = (row, over) => {
            const { tiles, cols } = floorOf(['S..', row, 'T.F']);
            return computeLabyrinthPathWithin(tiles, cols, { known: true, torch: 3, shroud: 0, ...over }).budget;
        };
        const short = { limited: false, shroudsShort: true };
        expect(budgetOf('XXX')).toEqual(short);
        expect(budgetOf('XXX', { torch: 2 })).toEqual({ ...short, wayOutFirst: true });
        // A room only guessed to need the shroud may take a torch instead, and the room being run takes none
        expect(budgetOf('UUU')).toEqual({ ...short, wayOutFirst: true });
        expect(budgetOf('UUU', { torch: 4 })).toEqual(short);
        expect(budgetOf('UUU', { paid: 7 })).toEqual(short);
        expect(budgetOf('UUU', { torch: null })).toEqual(short);
    });

    test('more treasure rooms than the exact search takes are still all opened', () => {
        const { tiles, cols } = floorOf(['STTT', 'TTTT', 'TT.T', 'TT.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.chests.size).toBe(12);
    });
});
