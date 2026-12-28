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
        const text = JSON.stringify(routes, (_, value) => (value instanceof Set ? [...value] : value));
        expect(createHash('sha1').update(text).digest('hex')).toBe('d6f798ffdca3eea77be2bccfced98b2f26dc5b83');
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
        const TIME = { tieBreak: 'time' };
        const isFight = (t) => !(t.needsShroud || t.isTreasure || t.isExit || t.cleared || t.isEntrance);
        /** Seconds fought in a room: none for a shrouded, chest, exit or cleared one, the slowest fight's when not timed */
        const fought = (tiles, i, paid) => {
            if (!isFight(tiles[i]) || i === paid) return 0;
            return tiles[i].seconds ?? Math.max(0, ...tiles.filter(isFight).map((t) => t.seconds ?? 0));
        };
        const secondsOf = (tiles, rooms, paid) => [...rooms].reduce((sum, i) => sum + fought(tiles, i, paid), 0);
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

    test('more treasure rooms than the exact search takes are still all opened', () => {
        const { tiles, cols } = floorOf(['STTT', 'TTTT', 'TT.T', 'TT.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.chests.size).toBe(12);
    });
});
