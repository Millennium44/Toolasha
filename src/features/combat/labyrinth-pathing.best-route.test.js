/**
 * The Path button promises "fewest shrouds, then most treasure rooms, then fewest torches". These hold the
 * planner to it against a search that knows nothing of how the planner works: every set of rooms on a small
 * floor, tried one by one.
 */

import { describe, test, expect } from 'vitest';

import { computeLabyrinthPath, computeLabyrinthPathWithin } from './labyrinth-pathing.js';

// S = cleared, . = clearable, X = needs a shroud, T = treasure, F = floor exit; the first room is the entrance
function floorOf(rows) {
    const cols = rows[0].length;
    const tiles = [...rows.join('')].map((ch, i) => ({
        cleared: ch === 'S',
        isEntrance: i === 0,
        needsShroud: ch === 'X',
        isTreasure: ch === 'T',
        isExit: ch === 'F',
        isUnknown: false,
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

function randomFloors(count) {
    let seed = 20261224;
    const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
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

    test('more treasure rooms than the exact search takes are still all opened', () => {
        const { tiles, cols } = floorOf(['STTT', 'TTTT', 'TT.T', 'TT.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.chests.size).toBe(12);
    });
});
