/**
 * Tests for labyrinth route and beacon planning.
 *
 * Moved out of labyrinth-clear-rate.test.js with the code they cover. Pure
 * grid maths, so no game, no DOM and no mocks — which is the point of the
 * planners living apart from the panel that draws their answers.
 */

import { describe, test, expect } from 'vitest';

import {
    computeLabyrinthPath,
    computeLabyrinthPathWithin,
    computeApproachPath,
    orderRouteFromStart,
    computeBeaconPlan,
    countDisjointRoutes,
    orderBeaconsForPrefixes,
    stageBeaconPlan,
    orderBeaconsPathFirst,
    normalizeBeaconOptions,
    beaconOptionsKey,
} from './labyrinth-pathing.js';

describe('computeLabyrinthPath', () => {
    // ASCII grids: S = cleared start, E = entrance, . = clearable,
    // X = unclearable (shroud), # = wall, T = treasure, F = floor exit,
    // ? = unrevealed/unknown (clearable, but its type is not yet seen),
    // U = unrevealed and costed as a shroud — the pessimistic posture the panel
    // uses by default, where revealing a room can still turn out to save one
    function grid(rows) {
        const cols = rows[0].length;
        const tiles = [];
        for (const row of rows) {
            for (const ch of row) {
                if (ch === '#') {
                    tiles.push(null);
                    continue;
                }
                tiles.push({
                    cleared: ch === 'S',
                    isEntrance: ch === 'E',
                    needsShroud: ch === 'X' || ch === 'U',
                    isTreasure: ch === 'T',
                    isExit: ch === 'F',
                    isUnknown: ch === '?' || ch === 'U',
                });
            }
        }
        return { tiles, cols };
    }

    test('routes straight to the exit', () => {
        const { tiles, cols } = grid(['S.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(2);
        expect([...path.route].sort()).toEqual([1, 2]);
    });

    test('detours around unclearable tiles instead of spending a shroud', () => {
        const { tiles, cols } = grid(['SXF', '...']);
        const path = computeLabyrinthPath(tiles, cols);
        // 0 shrouds via the bottom row (4 torches) beats 1 shroud (2 torches)
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(4);
        expect(path.route.has(1)).toBe(false);
    });

    test('spends a shroud when the exit is walled off otherwise', () => {
        const { tiles, cols } = grid(['SXF', '###']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(1);
        // The shrouded room is cleared without entering it: only the exit takes a torch
        expect(path.torches).toBe(1);
        expect(path.rooms).toBe(2);
        expect(path.route.has(1)).toBe(true);
    });

    test('a route of fights, chests and shrouds asks torches only for the rooms it enters', () => {
        const { tiles, cols } = grid(['SXTX.F', '######']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.rooms).toBe(5);
        expect(path.shrouds).toBe(2);
        expect(path.chests.size).toBe(1);
        // The chest, the fight and the exit
        expect(path.torches).toBe(3);
    });

    test('grafts on treasure rooms reachable without shrouds', () => {
        const { tiles, cols } = grid(['S.F', '#T#']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.chests.size).toBe(1);
        expect(path.route.has(4)).toBe(true);
        expect(path.torches).toBe(3);
    });

    test('marks the rooms cleared only to reach a chest as a chest branch', () => {
        // S→F runs along the top row (rooms 1, 2). The chest at index 7 hangs off
        // room 4 below the exit line: room 4 is entered only to reach it, so it is
        // a chest-branch room; the exit-critical rooms are not.
        const { tiles, cols } = grid(['S.F', '..#', '.T#']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.chests.has(7)).toBe(true);
        expect(path.chestBranch.has(4)).toBe(true); // the room reached only for the chest
        expect(path.chestBranch.has(1)).toBe(false); // on the way to the exit
        expect(path.chestBranch.has(2)).toBe(false); // the exit approach
        expect(path.chestBranch.has(7)).toBe(false); // the treasure tile itself is not a branch room
        // The way out, before the branch was grafted on: neither the branch room nor the chest is in it
        expect([...path.exitRoute].sort((a, b) => a - b)).toEqual([1, 2]);
    });

    test('never spends a shroud to reach a chest', () => {
        const { tiles, cols } = grid(['S.F', '#X#', '#T#']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.chests.size).toBe(0);
        expect(path.route.has(7)).toBe(false);
        expect(path.torches).toBe(2);
    });

    test('routes from an uncleared entrance on a fresh floor', () => {
        const { tiles, cols } = grid(['E.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(2);
    });

    test('breaks a tie toward the route that reveals more unknown rooms', () => {
        // Two equal 4-torch, 0-shroud detours around a walled centre: the left
        // column threads an unknown room, the right reveals nothing. The reveal
        // tie-break must take the left one instead of an arbitrary wall-hug.
        const { tiles, cols } = grid(['.S.', '?#.', '.F.']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(4);
        expect(path.route.has(3)).toBe(true); // left column, past the unknown
        expect(path.route.has(5)).toBe(false); // right column, revealing nothing
    });

    test('does not detour when the reveal is already on the way', () => {
        // The unknown sits directly below the middle of the direct path, so the
        // 2-torch route already uncovers it. A detour onto the unknown itself
        // reveals nothing new, so the shorter route wins on torches.
        const { tiles, cols } = grid(['S.F', '.?.']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.torches).toBe(2);
        expect(path.route.has(4)).toBe(false); // the unknown, only on the long way
    });

    test('does not pay a torch for a reveal that cannot shorten the route', () => {
        // The unknown at 3 is already costed as a clearable room, so whatever it
        // turns out to be can only make the route dearer — a step down to
        // uncover it is a room spent for nothing. The direct 2-torch route wins.
        const { tiles, cols } = grid(['S.F', '?..']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(2);
        expect(path.route.has(3)).toBe(false); // no step aside for a useless reveal
    });

    test('does not detour to peek at a shroud too far away to ever help', () => {
        // The unknown in the far corner would cost a shroud, and the way out is
        // already two rooms with none. Even if it turned out to be free ground it
        // sits nowhere near the exit line, so no content behind it can beat the
        // direct route — the peek from room 5 is provably useless.
        const { tiles, cols } = grid(['S.F', '...', '..U']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(2);
        expect(path.route.has(5)).toBe(false); // the room that only peeks at the corner
        expect(path.route.has(8)).toBe(false);
    });

    test('still detours to an unknown that could reveal a cheaper way out', () => {
        // Both ways out cost a shroud today: through the unclearable room at 1,
        // or through the unknown at 3. Revealing 3 could show a clearable room
        // and a shroud-free route, which beats the plan on hand — so the extra
        // rooms are worth it and the detour stands.
        const { tiles, cols } = grid(['SXF', 'U..']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(1);
        expect(path.route.has(3)).toBe(true); // the unknown that might save the shroud
        expect(path.route.has(1)).toBe(false); // the known-unclearable room is not taken
    });

    test('keeps a shroud that lies on the shortest way out', () => {
        // Nothing to prune here: the only route to the exit runs through the
        // unknown, so passing through it costs no extra room.
        const { tiles, cols } = grid(['SUF']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(1);
        expect(path.torches).toBe(1);
        expect(path.rooms).toBe(2);
        expect(path.route.has(1)).toBe(true);
    });

    test('will not spend an extra shroud to reveal more', () => {
        // Revealing the unknown at 3 would require shrouding the wall-gap; the
        // reveal objective sits below shrouds, so the plan declines it.
        const { tiles, cols } = grid(['S.F', '#X#', '#?#']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.shrouds).toBe(0);
        expect(path.route.has(7)).toBe(false); // the unknown behind the shroud
        expect(path.torches).toBe(2);
    });

    test('returns null when no start or exit exists', () => {
        expect(computeLabyrinthPath(grid(['..F']).tiles, 3)).toBeNull();
        expect(computeLabyrinthPath(grid(['S..']).tiles, 3)).toBeNull();
    });

    test('a cleared tile cut off from the entrance is not a free start', () => {
        // The S at index 2 is cleared (a tile shrouded ahead) but the entrance
        // only touches uncleared rooms — you cannot stand on it yet. The plan must
        // cost the room between the entrance and it (index 1), not teleport onto
        // the shroud and route straight to the exit.
        const { tiles, cols } = grid(['E.S.F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.route.has(1)).toBe(true); // the room reaching the isolated clear is on the plan
        expect(path.shrouds).toBe(0);
        expect(path.torches).toBe(3); // rooms 1 and 3 and the exit — not 2, which would skip room 1
    });

    test('a cleared tile connected to the entrance still seeds the route for free', () => {
        // Here the cleared region is contiguous with the entrance (E–S adjacent),
        // so the plan starts at the frontier: only the two rooms out to the exit
        // cost, exactly as before.
        const { tiles, cols } = grid(['ES..F']);
        const path = computeLabyrinthPath(tiles, cols);
        expect(path.route.has(1)).toBe(false); // the cleared S is free, not a costed room
        expect(path.torches).toBe(3); // rooms 2, 3 and the exit
    });

    /**
     * The reveal-detour economy walks past a reveal it can prove useless. Two
     * things it must never do while pruning: cost a shroud, or leave the plan
     * with no way out at all. Both are properties of every floor rather than of
     * a chosen one, so this sweeps every 3x3 floor whose middle rooms are each
     * plain, known-unclearable, or unrevealed-and-costed-as-a-shroud — the
     * pessimistic posture, the only one where a reveal can buy anything.
     *
     * (The bound's admissibility itself — that no content behind a pruned
     * reveal could ever have beaten the route on hand — follows from a reveal
     * only ever dropping a shroud: it cannot make a room free, since only
     * walking it clears it, and cannot take a room off the grid. Pricing the
     * uncovered rooms shroud-free is therefore the best case, and the best case
     * is what `couldShorten` re-routes through.)
     */
    test('pruning a reveal detour never costs a shroud and never loses the exit', () => {
        const N = 9;
        const cols = 3;
        const exitIdx = N - 1;
        const neighbors = (i) => {
            const out = [];
            if (i % cols > 0) out.push(i - 1);
            if (i % cols < cols - 1) out.push(i + 1);
            if (i - cols >= 0) out.push(i - cols);
            if (i + cols < N) out.push(i + cols);
            return out;
        };
        // Fewest shrouds any entrance→exit walk can manage, by exhaustive search
        // rather than by the planner's own routing — an oracle that shared the
        // implementation would prove nothing
        const minShroudsTo = (tiles) => {
            let best = Infinity;
            const walk = (at, visited, shrouds) => {
                if (shrouds >= best) return;
                if (at === exitIdx) {
                    best = shrouds;
                    return;
                }
                for (const nb of neighbors(at)) {
                    if (visited.has(nb)) continue;
                    visited.add(nb);
                    walk(nb, visited, shrouds + (tiles[nb].needsShroud ? 1 : 0));
                    visited.delete(nb);
                }
            };
            walk(0, new Set([0]), 0);
            return best;
        };

        let floors = 0;
        for (let code = 0; code < 3 ** 7; code++) {
            const tiles = [];
            let digits = code;
            for (let i = 0; i < N; i++) {
                if (i === 0 || i === exitIdx) {
                    tiles.push({
                        cleared: false,
                        isEntrance: i === 0,
                        isExit: i === exitIdx,
                        isTreasure: false,
                        needsShroud: false,
                        isUnknown: false,
                    });
                    continue;
                }
                const kind = digits % 3;
                digits = Math.floor(digits / 3);
                tiles.push({
                    cleared: false,
                    isEntrance: false,
                    isExit: false,
                    isTreasure: false,
                    needsShroud: kind !== 0,
                    isUnknown: kind === 2,
                });
            }
            if (!tiles.some((t) => t.isUnknown)) continue;
            floors++;

            const path = computeLabyrinthPath(tiles, cols);
            // A floor with no walls always has a way out, whatever it costs, so
            // pruning must never turn a plan into "no route to the floor exit"
            expect({ code, path: path === null }).toEqual({ code, path: false });
            expect({ code, shrouds: path.shrouds }).toEqual({ code, shrouds: minShroudsTo(tiles) });
        }
        expect(floors).toBeGreaterThan(1000);
    });

    describe('expected clear time breaks exact ties', () => {
        /** S . / . F with a time on each middle room: two equal two-torch routes */
        const square = (first, second) => {
            const { tiles, cols } = grid(['S.', '.F']);
            if (first !== null) tiles[1].seconds = first;
            if (second !== null) tiles[2].seconds = second;
            return { tiles, cols };
        };
        const sorted = (set) => [...set].sort((a, b) => a - b);

        test('with no times the tie goes as it always has', () => {
            const { tiles, cols } = square(null, null);
            expect(sorted(computeLabyrinthPath(tiles, cols).route)).toEqual([1, 3]);
        });

        test('the faster of two otherwise equal routes is taken', () => {
            const { tiles, cols } = square(100, 50);
            expect(sorted(computeLabyrinthPath(tiles, cols).route)).toEqual([2, 3]);
        });

        test('a room with no time yet never looks fast', () => {
            // The untimed room counts as the slowest timed one, so the tie stands as today
            const { tiles, cols } = square(100, null);
            expect(sorted(computeLabyrinthPath(tiles, cols).route)).toEqual([1, 3]);
            const other = square(null, 100);
            expect(sorted(computeLabyrinthPath(other.tiles, other.cols).route)).toEqual([1, 3]);
        });

        test('a shrouded room’s time does not drown out the rooms that are fought', () => {
            // A room far below the threshold can carry an enormous expected time; it is shrouded, never
            // fought, so it must not set the scale the fought rooms are compared on
            const { tiles, cols } = grid(['S.', '.F', 'X#']);
            tiles[1].seconds = 100;
            tiles[2].seconds = 50;
            tiles[4].seconds = 1e17;
            expect(sorted(computeLabyrinthPath(tiles, cols).route)).toEqual([2, 3]);
        });

        test('never trades a torch for speed', () => {
            // The way through 1, 2 is slow; the six-room way round is quick. Torches win.
            const { tiles, cols } = grid(['S.F', '.#.', '...']);
            tiles[1].seconds = 5000;
            for (const idx of [3, 6, 7, 8, 5]) tiles[idx].seconds = 1;
            expect(sorted(computeLabyrinthPath(tiles, cols).route)).toEqual([1, 2]);
        });

        test('never trades a shroud or a chest for speed', () => {
            // A slow room beside a fast unclearable one, and a slow chest branch: both kept
            const { tiles, cols } = grid(['S.F', 'X.T']);
            tiles[1].seconds = 5000;
            tiles[4].seconds = 5000;
            const path = computeLabyrinthPath(tiles, cols);
            expect(path.shrouds).toBe(0);
            expect(sorted(path.chests)).toEqual([5]);
        });
    });

    describe('planning within the torches and shrouds held', () => {
        const held = (torch, shroud) => ({ torch, shroud, beacon: 0, known: true });
        const sorted = (set) => [...set].sort((a, b) => a - b);
        // Way out: 1, 2 (two torches). A chest down the left column: 3, 6 (two more)
        const CHEST = ['S.F', '.##', 'T##'];

        test('with enough held, or exactly enough, the route is today’s, object for object', () => {
            for (const rows of [CHEST, ['SXF', 'U..'], ['S..', '.X.', '..F'], ['SUF'], ['S?.', '?T?', '..F']]) {
                const { tiles, cols } = grid(rows);
                const today = computeLabyrinthPath(tiles, cols);
                expect(computeLabyrinthPathWithin(tiles, cols, held(99, 99))).toEqual(today);
                const exact = held(today.torches, today.shrouds);
                expect(computeLabyrinthPathWithin(tiles, cols, exact)).toEqual(today);
            }
        });

        test('the paid room beside unknown and isolated cleared rooms makes no cycle (Codex #1259, froze the tab)', () => {
            // 4x4: entrance 0, cleared 5 (apart from the entrance), the room being fought 1, exit 15,
            // shroud rooms 4 7 9 12 13 14, unknown rooms 2 4 11; two torches and four shrouds held
            const { tiles, cols } = grid(['E.?.', 'US.X', '.X.?', 'XXXF']);
            const within = computeLabyrinthPathWithin(tiles, cols, {
                torch: 2,
                shroud: 4,
                beacon: 0,
                known: true,
                paid: 1,
            });
            const rooms = within?.route ? [...within.route] : [];
            expect(new Set(rooms).size).toBe(rooms.length);
            expect(rooms.length).toBeLessThan(tiles.length);
        });

        test('unknown counts plan today’s route, however short the numbers read', () => {
            const { tiles, cols } = grid(CHEST);
            const within = computeLabyrinthPathWithin(tiles, cols, { torch: 0, shroud: 0, known: false });
            expect(within).toEqual(computeLabyrinthPath(tiles, cols));
            expect(computeLabyrinthPathWithin(tiles, cols, null)).toEqual(computeLabyrinthPath(tiles, cols));
        });

        test('one torch short drops the chest branch and keeps the way out', () => {
            const { tiles, cols } = grid(CHEST);
            expect(computeLabyrinthPath(tiles, cols).torches).toBe(4);
            const path = computeLabyrinthPathWithin(tiles, cols, held(3, 0));
            expect(sorted(path.route)).toEqual([1, 2]);
            expect(path.torches).toBe(2);
            expect(path.chests.size).toBe(0);
            expect(path.budget).toMatchObject({ limited: true, reshaped: false, droppedChests: 1 });
        });

        test('a reveal detour the torches cannot pay for is dropped before the way out', () => {
            // Today: shroud the unknown at 3 and walk 4, 5 to see more of the floor (three torches).
            // With one torch the direct way, shroud 1 and enter the exit, is the one that fits.
            const { tiles, cols } = grid(['SXF', 'U..']);
            expect(computeLabyrinthPath(tiles, cols).route.has(3)).toBe(true);
            const path = computeLabyrinthPathWithin(tiles, cols, held(1, 1));
            expect(sorted(path.route)).toEqual([1, 2]);
            expect(path).toMatchObject({ shrouds: 1, torches: 1 });
        });

        test('a spare shroud on a room the plan walked around saves the torches of the walk', () => {
            const { tiles, cols } = grid(['SXF', '.#.', '...']);
            const today = computeLabyrinthPath(tiles, cols);
            expect(today).toMatchObject({ shrouds: 0, torches: 6 });
            const path = computeLabyrinthPathWithin(tiles, cols, held(2, 1));
            expect(sorted(path.route)).toEqual([1, 2]);
            expect(path).toMatchObject({ shrouds: 1, torches: 1 });
            expect(path.budget).toMatchObject({ reshaped: true, exitOutOfReach: false });
            expect(path.target).toBe(2);
        });

        test('no way out within the torches held is reported, not drawn', () => {
            const { tiles, cols } = grid(['SXF', '.#.', '...']);
            // Zero shrouds: the only way out is the six-torch walk
            const short = computeLabyrinthPathWithin(tiles, cols, held(5, 0));
            expect(short.route.size).toBe(0);
            expect(short.target).toBe(null);
            expect(short.budget).toMatchObject({ exitOutOfReach: true, exitTorches: 6 });
            // Zero torches: not even the shrouded way, which still enters the exit
            const none = computeLabyrinthPathWithin(tiles, cols, held(0, 5));
            expect(none.budget).toMatchObject({ exitOutOfReach: true, exitTorches: 1 });
        });

        test('short on shrouds keeps today’s route and says so', () => {
            const { tiles, cols } = grid(['SUF']);
            const path = computeLabyrinthPathWithin(tiles, cols, held(9, 0));
            const today = computeLabyrinthPath(tiles, cols);
            expect(path.route).toEqual(today.route);
            expect(path.budget).toMatchObject({ shroudsShort: true });
        });

        describe('chests when the exit is out of reach', () => {
            // Way out: 1, 2, 3 (three torches). A chest under the start (one torch), another under 2,
            // reached through 1 and 2 (three torches from the start)
            const FLOOR = ['S..F', 'T#T#'];

            test('the torches held open the chests they reach, cheapest first', () => {
                const { tiles, cols } = grid(FLOOR);
                const one = computeLabyrinthPathWithin(tiles, cols, held(1, 0));
                expect(sorted(one.route)).toEqual([4]);
                expect(sorted(one.chests)).toEqual([4]);
                expect(one).toMatchObject({ torches: 1, target: null });
                expect(one.budget).toMatchObject({ exitOutOfReach: true, exitTorches: 3 });
                expect(one.exitRoute.size).toBe(0);

                // Two torches: the second chest still needs three from where the plan stands
                expect(sorted(computeLabyrinthPathWithin(tiles, cols, held(2, 0)).chests)).toEqual([4]);
            });

            test('a chest behind an unclearable room is opened with a held shroud', () => {
                const { tiles, cols } = grid(['S...F', 'X####', 'T####']);
                const path = computeLabyrinthPathWithin(tiles, cols, held(1, 1));
                expect(sorted(path.route)).toEqual([5, 10]);
                expect(path).toMatchObject({ shrouds: 1, torches: 1 });
                expect(path.budget.exitOutOfReach).toBe(true);
            });

            test('no chest within reach either leaves nothing to draw', () => {
                const { tiles, cols } = grid(FLOOR);
                const none = computeLabyrinthPathWithin(tiles, cols, held(0, 0));
                expect(none.route.size).toBe(0);
                expect(none.budget).toMatchObject({ exitOutOfReach: true, exitTorches: 3 });
            });

            test('with enough to reach the exit, nothing changes', () => {
                const { tiles, cols } = grid(FLOOR);
                const today = computeLabyrinthPath(tiles, cols);
                expect(computeLabyrinthPathWithin(tiles, cols, held(99, 0))).toEqual(today);
                // Three torches reach the exit, so the chests are what is trimmed, not the way out
                const exit = computeLabyrinthPathWithin(tiles, cols, held(3, 0));
                expect(exit.target).toBe(3);
                expect(sorted(exit.route)).toEqual([1, 2, 3]);
            });
        });
        test('the room being run now is already paid for and is not charged again', () => {
            const { tiles, cols } = grid(['S..F']);
            // Two torches left after entering room 1: rooms 2 and the exit are what is left to pay
            const path = computeLabyrinthPathWithin(tiles, cols, { ...held(2, 0), paid: 1 });
            expect(sorted(path.route)).toEqual([1, 2, 3]);
            expect(path.budget).toBeUndefined();
            expect(path.torchBill).toBe(2);
            // Without it the same count reads one short
            expect(computeLabyrinthPathWithin(tiles, cols, held(2, 0)).budget.exitOutOfReach).toBe(true);
        });

        describe('a shroud the budget spends goes where it is known to be needed', () => {
            test('the live floor 4: a shroud-free way out of the same torches beats one through a guessed room', () => {
                // 7×7, entrance row and row 1 cols 0-4 cleared, one unrevealed (? = Shroud) room at (5,3),
                // two chests off the way out so today's route overruns seven torches and is trimmed
                const { tiles, cols } = grid([
                    'ESSSS..',
                    'SSSSS..',
                    '.......',
                    '.......',
                    'T......',
                    'T..U...',
                    '......F',
                ]);
                const path = computeLabyrinthPathWithin(tiles, cols, held(7, 3));
                expect(path.budget).toMatchObject({ reshaped: false, exitOutOfReach: false });
                expect(path).toMatchObject({ shrouds: 0, torches: 7 });
                expect(path.route.has(5 * 7 + 3)).toBe(false);
            });

            test('two one-shroud ways out of equal torches: the revealed unclearable room, not the guessed one', () => {
                // Column 0 passes a known-unclearable room, column 2 an unrevealed one costed as a shroud;
                // the shroud-free column 4 costs a torch more than the seven held
                const { tiles, cols } = grid(['S....', '.#.#.', 'X#U#.', '.#.#.', '....F']);
                const path = computeLabyrinthPathWithin(tiles, cols, held(7, 1));
                expect(sorted(path.route)).toEqual([5, 10, 15, 20, 21, 22, 23, 24]);
                expect(path).toMatchObject({ shrouds: 1, torches: 7 });
                // With the eighth torch no shroud is spent at all
                const eight = computeLabyrinthPathWithin(tiles, cols, held(8, 1));
                expect(eight).toMatchObject({ shrouds: 0, torches: 8 });
            });

            test('chests only: the chest behind a revealed unclearable room before one behind a guessed one', () => {
                const { tiles, cols } = grid(['SXT', 'U##', 'T##', '.##', '..F']);
                const path = computeLabyrinthPathWithin(tiles, cols, held(1, 1));
                expect(path.budget.exitOutOfReach).toBe(true);
                expect(sorted(path.route)).toEqual([1, 2]);
            });

            test('a chest behind a guessed room is not bought with a shroud on a route that fits', () => {
                const { tiles, cols } = grid(['S.F', 'U##', 'T##']);
                const today = computeLabyrinthPath(tiles, cols);
                const path = computeLabyrinthPathWithin(tiles, cols, held(2, 1));
                expect(path.exitRoute).toEqual(today.exitRoute);
                expect(path.shrouds).toBe(0);
            });
        });

        test('the reshaped way out is the fewest-shroud one that fits, against every simple path', () => {
            // Every 3×3 floor of clearable and unclearable rooms, start top-left and exit bottom-right,
            // under every small budget: the planner reaches the exit exactly when some simple path fits
            // both caps, and then with the fewest shrouds any fitting path has
            const cols = 3;
            const nbrs = (i) => {
                const out = [];
                if (i % cols > 0) out.push(i - 1);
                if (i % cols < cols - 1) out.push(i + 1);
                if (i >= cols) out.push(i - cols);
                if (i + cols < 9) out.push(i + cols);
                return out;
            };
            let checked = 0;
            for (let code = 0; code < 1 << 7; code++) {
                const tiles = [];
                for (let i = 0; i < 9; i++) {
                    const inner = i > 0 && i < 8;
                    tiles.push({
                        cleared: i === 0,
                        isEntrance: false,
                        isExit: i === 8,
                        isTreasure: false,
                        needsShroud: inner && Boolean(code & (1 << (i - 1))),
                        isUnknown: false,
                    });
                }
                // Every simple path's (shrouds, torches)
                const costs = [];
                const walk = (at, seen, s, t) => {
                    if (at === 8) {
                        costs.push([s, t]);
                        return;
                    }
                    for (const nb of nbrs(at)) {
                        if (seen.has(nb)) continue;
                        seen.add(nb);
                        const shroud = tiles[nb].needsShroud;
                        walk(nb, seen, s + (shroud ? 1 : 0), t + (shroud ? 0 : 1));
                        seen.delete(nb);
                    }
                };
                walk(0, new Set([0]), 0, 0);
                for (let torch = 0; torch <= 8; torch++) {
                    for (let shroud = 0; shroud <= 3; shroud++) {
                        const fitting = costs.filter(([s, t]) => s <= shroud && t <= torch);
                        const path = computeLabyrinthPathWithin(tiles, cols, held(torch, shroud));
                        if (!fitting.length) {
                            // Either short on shrouds (today's route, flagged) or the exit is out of reach
                            const flagged = !!(path.budget?.shroudsShort || path.budget?.exitOutOfReach);
                            expect({ code, torch, shroud, flagged }).toEqual({ code, torch, shroud, flagged: true });
                            continue;
                        }
                        const best = Math.min(...fitting.map(([s]) => s));
                        const out = !!path.budget?.exitOutOfReach;
                        expect({ code, torch, shroud, out }).toEqual({ code, torch, shroud, out: false });
                        const fits = path.torches <= torch && path.shrouds <= shroud;
                        expect({ code, torch, shroud, s: path.shrouds, fits }).toEqual({
                            code,
                            torch,
                            shroud,
                            s: best,
                            fits: true,
                        });
                        checked++;
                    }
                }
            }
            expect(checked).toBeGreaterThan(1000);
        });
    });
});

/**
 * The walk up to the plan. A floor with its first rooms already cleared gets a
 * route that starts out at the frontier, and from a live floor 10: "I want it
 * to light up the tiles before the tile I've shrouded as well that make the
 * shortest path".
 */
describe('computeApproachPath', () => {
    // S = cleared, E = entrance, . = uncleared room, # = wall
    function grid(rows) {
        const cols = rows[0].length;
        const tiles = [];
        for (const row of rows) {
            for (const ch of row) {
                tiles.push(ch === '#' ? null : { cleared: ch === 'S', isEntrance: ch === 'E' });
            }
        }
        return { tiles, cols };
    }

    test('lights the cleared rooms between the entrance and the first planned room', () => {
        const { tiles, cols } = grid(['ESS..']);
        // The plan starts at 3, two cleared rooms along
        expect(computeApproachPath(tiles, cols, new Set([3, 4]))).toEqual([1, 2]);
    });

    test('is nothing at all when the plan starts where you are standing', () => {
        const { tiles, cols } = grid(['E....']);
        expect(computeApproachPath(tiles, cols, new Set([1, 2]))).toEqual([]);
    });

    test('takes the shortest way round when cleared ground offers two', () => {
        const { tiles, cols } = grid(['ESS.', 'SS#.', 'SSS.']);
        // Along the top row is two rooms; down and around is four
        expect(computeApproachPath(tiles, cols, new Set([3, 7, 11]))).toEqual([1, 2]);
    });

    test('walks from where the player is standing rather than from the entrance', () => {
        const { tiles, cols } = grid(['ESSS.']);
        expect(computeApproachPath(tiles, cols, new Set([4]), 1)).toEqual([2, 3]);
    });

    test('refuses to walk through a room the plan should have costed', () => {
        // The gap at 2 is uncleared, so there is no free way to the plan
        const { tiles, cols } = grid(['ES..S']);
        expect(computeApproachPath(tiles, cols, new Set([4]))).toEqual([]);
    });

    test('an empty plan has no approach', () => {
        const { tiles, cols } = grid(['ESSSS']);
        expect(computeApproachPath(tiles, cols, new Set())).toEqual([]);
    });
});

describe('orderRouteFromStart', () => {
    // S = cleared, E = entrance, . = uncleared room, # = wall
    function grid(rows) {
        const cols = rows[0].length;
        const tiles = [];
        for (const row of rows) {
            for (const ch of row) {
                tiles.push(ch === '#' ? null : { cleared: ch === 'S', isEntrance: ch === 'E' });
            }
        }
        return { tiles, cols };
    }

    test('a route traced back from the exit comes out nearest room first', () => {
        const { tiles, cols } = grid(['ES...']);
        expect(orderRouteFromStart(tiles, cols, new Set([4, 3, 2]))).toEqual([2, 3, 4]);
    });

    test('a detour route stored leg by leg is still walked in one order', () => {
        // Waypoint leg traced back first (5, 4), then the exit leg (8, 7, 6 back to the waypoint)
        const { tiles, cols } = grid(['E..', '...', '...']);
        expect(orderRouteFromStart(tiles, cols, new Set([4, 1, 8, 5]))).toEqual([1, 4, 5, 8]);
    });

    test('a cleared room in the middle of the route is walked through, not a dead end', () => {
        // The cleared 2 stands apart from the entrance, so only 1 can be taken first; 2 then joins the ground
        const { tiles, cols } = grid(['E.S..']);
        expect(orderRouteFromStart(tiles, cols, new Set([4, 3, 2, 1]))).toEqual([1, 2, 3, 4]);
    });

    test('every cleared room joined to the entrance is a place to go from, not just one start room', () => {
        // Cleared 1 and 5 (below 1) are joined to the entrance: 2 and 6 both touch that ground, ties in route order
        const { tiles, cols } = grid(['ES..', '.S..']);
        expect(orderRouteFromStart(tiles, cols, [7, 6, 3, 2])).toEqual([6, 2, 7, 3]);
    });

    test('a cleared room standing apart is not ground until a room beside it is taken (live: the game refused 4,2)', () => {
        // Floor 17, 30404: a shroud cleared 3,2 with 2,2 still uncleared, and the game's isRoomPathable refused
        // the chest at 4,2 until 2,2 was queued. Here 2 is that island, 3 the chest beside it, 1 the link.
        const { tiles, cols } = grid(['E.S.', '....']);
        expect(orderRouteFromStart(tiles, cols, [3, 1])).toEqual([1, 3]);
        // Two islands in a row: neither is ground from the entrance
        const far = grid(['E....S..']);
        expect(orderRouteFromStart(far.tiles, far.cols, [7, 6, 4, 3, 2, 1])).toEqual([1, 2, 3, 4, 6, 7]);
    });

    test('the standing room is ground too, even when it is not cleared (a queued room)', () => {
        const { tiles, cols } = grid(['E.....']);
        expect(orderRouteFromStart(tiles, cols, [5, 2, 1], 4)).toEqual([5, 1, 2]);
    });

    test('a standing room the game has not given (-1) counts from the entrance', () => {
        const { tiles, cols } = grid(['ES...']);
        expect(orderRouteFromStart(tiles, cols, new Set([4, 3, 2]), -1)).toEqual([2, 3, 4]);
    });

    test('a chest branch is ordered by its own distance, and ties keep the route order', () => {
        const { tiles, cols } = grid(['E..', '.#.', '...']);
        // 1 and 3 are both one step away; 3 was stored first
        expect(orderRouteFromStart(tiles, cols, new Set([3, 2, 1]))).toEqual([3, 1, 2]);
    });

    test('rooms no walk reaches stay at the end, in route order', () => {
        const { tiles, cols } = grid(['E.#..']);
        expect(orderRouteFromStart(tiles, cols, new Set([4, 3, 1]))).toEqual([1, 4, 3]);
    });

    test('an empty or single-room route comes back as it is', () => {
        const { tiles, cols } = grid(['E...']);
        expect(orderRouteFromStart(tiles, cols, new Set())).toEqual([]);
        expect(orderRouteFromStart(tiles, cols, [3])).toEqual([3]);
        expect(orderRouteFromStart(tiles, cols, null)).toEqual([]);
    });

    describe('the way to the exit before the chest detours', () => {
        // The live case (floor 17, 8 x 8): cleared 1,1 (entrance) 1,2 1,3 and 3,2. The exit line runs 2,3 3,3 4,3
        // to the exit at 5,3; a chest branch 2,2 -> (3,2 cleared) -> 4,2 hangs off it. Index = (y - 1) * 8 + x - 1
        const live = () => {
            const tiles = new Array(64).fill(null).map(() => ({ cleared: false, isEntrance: false }));
            tiles[0] = { cleared: true, isEntrance: true };
            for (const idx of [8, 16, 10]) tiles[idx] = { cleared: true, isEntrance: false };
            tiles[20] = { cleared: false, isEntrance: false, isExit: true };
            tiles[11] = { cleared: false, isEntrance: false, isTreasure: true };
            return tiles;
        };
        const detour = new Set([9, 11]);

        test('2,3 is queued before 2,2, which only links to the chest', () => {
            const order = orderRouteFromStart(live(), 8, [20, 19, 18, 17, 11, 9], 0, detour);
            expect(order.indexOf(17)).toBeLessThan(order.indexOf(9));
            // The exit line, then the exit the moment it can be taken, then the chest detour (clearing the exit
            // does not leave the floor, so the chests can follow it)
            expect(order.slice(0, 3).sort((a, b) => a - b)).toEqual([17, 18, 19]);
            expect(order[3]).toBe(20);
            expect(order.slice(4).sort((a, b) => a - b)).toEqual([9, 11]);
        });

        test('without the detour set the old nearest-first order is still grown from every cleared room', () => {
            const order = orderRouteFromStart(live(), 8, [20, 19, 18, 17, 11, 9], 0);
            // 2,2 touches cleared rooms (distance 1) and 4,3 does not (distance 2): nearest first, from every cleared room
            expect(order.indexOf(9)).toBeLessThan(order.indexOf(19));
            // The exit still goes before the chest room once it can be taken
            expect(order.indexOf(20)).toBeLessThan(order.indexOf(11));
        });

        test('a room on both the exit line and a chest branch counts as exit line', () => {
            const { tiles, cols } = grid(['E..', '...', '...']);
            tiles[2] = { cleared: false, isEntrance: false, isExit: true };
            // 1 leads to the exit and to the chest branch (4); 3 is a branch room off the entrance
            // ...and the exit, reachable through it, is taken before the branch
            expect(orderRouteFromStart(tiles, cols, [2, 4, 3, 1], 0, new Set([3, 4]))).toEqual([1, 2, 3, 4]);
        });

        test('a detour room is queued first when the exit line cannot be taken yet: nothing unreachable is offered', () => {
            const { tiles, cols } = grid(['E..']);
            tiles[2] = { cleared: false, isEntrance: false, isExit: true };
            expect(orderRouteFromStart(tiles, cols, [2, 1], 0, new Set([1]))).toEqual([1, 2]);
        });

        test('every offered room touches cleared ground or an earlier room, detours after the line', () => {
            const tiles = live();
            const order = orderRouteFromStart(tiles, 8, [9, 11, 17, 18, 19, 20], 0, detour);
            const placed = new Set([0, 8, 16, 10]);
            for (const idx of order) {
                const around = [idx - 1, idx + 1, idx - 8, idx + 8].filter((i) => i >= 0 && i < 64);
                expect(around.some((i) => placed.has(i))).toBe(true);
                placed.add(idx);
            }
        });

        test('the exit comes first when it is the nearest room, ahead of the chest branch', () => {
            const { tiles, cols } = grid(['ES.', '...']);
            tiles[2] = { cleared: false, isEntrance: false, isExit: true };
            expect(orderRouteFromStart(tiles, cols, [2, 4, 3], 0, new Set([3, 4]))).toEqual([2, 4, 3]);
        });

        test('an unreachable route room stays at the end, in route order, behind the detours', () => {
            const { tiles, cols } = grid(['E..#..']);
            expect(orderRouteFromStart(tiles, cols, [5, 4, 2, 1], 0, new Set([2]))).toEqual([1, 2, 5, 4]);
        });
    });
});

describe('orderRouteFromStart with the chests first', () => {
    // E = entrance, S = cleared, T = chest, F = exit, . = room, # = wall
    const grid = (rows) => {
        const at = {
            E: { isEntrance: true, cleared: true },
            S: { cleared: true },
            T: { isTreasure: true },
            F: { isExit: true },
        };
        const tiles = [...rows.join('')].map((ch) => (ch === '#' ? null : { cleared: false, ...at[ch] }));
        return { tiles, cols: rows[0].length };
    };
    const all = (tiles) => tiles.map((_, i) => i).filter((i) => tiles[i] && !tiles[i].isEntrance);
    const order = ({ tiles, cols }, { route = all(tiles), start = 0, detour = null, first = 'chests' } = {}) =>
        orderRouteFromStart(tiles, cols, route, start, detour, first);

    test('the nearest chest and what leads to it, the next chest, the rest of the way out, the exit last', () => {
        // The way out runs along the top; a chest hangs one room below its start, another two below its middle
        const floor = grid(['E...F', '.#.##', 'T#.##', '##T##']);
        const detour = new Set([5, 10, 7, 12, 17]);
        expect(order(floor, { detour })).toEqual([5, 10, 1, 2, 7, 12, 17, 3, 4]);
        // As before without the choice
        expect(order(floor, { detour, first: 'exit' }).slice(0, 4)).toEqual([1, 2, 3, 4]);
        expect(orderRouteFromStart(floor.tiles, 5, all(floor.tiles), 0, detour).slice(0, 4)).toEqual([1, 2, 3, 4]);
    });

    test('a cleared room on the way costs nothing, so the chest behind it is the nearer one', () => {
        // Right: one room still to enter and two cleared ones. Below: two rooms still to enter
        const floor = grid(['E.SST', '.####', '.####', 'T####']);
        expect(order(floor).slice(0, 4)).toEqual([1, 2, 3, 4]);
    });

    test('the chest being opened now is taken as it is', () => {
        const floor = grid(['ET.T.F']);
        expect(order(floor, { start: 1 })).toEqual([1, 2, 3, 4, 5]);
        expect(order(floor, { start: 3 })).toHaveLength(5);
    });

    test('a chest only the exit leads to waits until the others are taken', () => {
        const floor = grid(['E.FT', '.###', '.###', '.###', 'T###']);
        expect(order(floor)).toEqual([4, 8, 12, 16, 1, 2, 3]);
    });

    test('with no chest on the route the exit still comes last', () => {
        const floor = grid(['E.F', '..#']);
        expect(order(floor)).toEqual([1, 3, 4, 2]);
    });

    test('either order takes the same rooms, each one beside ground when its turn comes', () => {
        let seed = 31;
        const rnd = () => {
            seed = (seed * 48271) % 2147483647;
            return seed / 2147483647;
        };
        let differ = 0;
        for (let k = 0; k < 300; k++) {
            const tiles = Array.from({ length: 49 }, (_, i) => ({
                cleared: i === 0 || rnd() < 0.15,
                isEntrance: i === 0,
                isExit: i === 48,
                isTreasure: i > 0 && i < 48 && rnd() < 0.12,
                needsShroud: i > 0 && i < 48 && rnd() < 0.3,
                seconds: 10 + rnd() * 100,
            }));
            tiles[48].cleared = false;
            const path = computeLabyrinthPath(tiles, 7);
            const detour = new Set([...path.route].filter((i) => !path.exitRoute.has(i)));
            const start = k % 3 ? 0 : [...path.route][k % path.route.size];
            const ways = ['exit', 'chests'].map((first) =>
                orderRouteFromStart(tiles, 7, path.route, start, detour, first)
            );
            const beside = (i) =>
                [i % 7 && i - 1, i % 7 < 6 && i + 1, i - 7, i + 7].filter((v) => v !== false && tiles[v]);
            for (const way of ways) {
                expect([...way].sort((a, b) => a - b)).toEqual([...path.route].sort((a, b) => a - b));
                const ground = new Set();
                const grow = (i) => {
                    if (ground.has(i)) return;
                    ground.add(i);
                    for (const v of beside(i)) if (tiles[v].cleared) grow(v);
                };
                grow(0);
                grow(start);
                for (const i of way) {
                    expect({ k, i, ok: ground.has(i) || beside(i).some((v) => ground.has(v)) }).toEqual({
                        k,
                        i,
                        ok: true,
                    });
                    grow(i);
                }
            }
            if (ways[0].join() !== ways[1].join()) differ++;
            const left = ways[1].slice(ways[1].indexOf(48) + 1);
            // Nothing is left for after the exit but what lies behind it
            if (path.target === 48 && !left.some((i) => tiles[i].isTreasure)) expect(left).toEqual([]);
        }
        expect(differ).toBeGreaterThan(100);
    });
});

describe('computeBeaconPlan', () => {
    const manhattan = (a, b, cols) =>
        Math.abs((a % cols) - (b % cols)) + Math.abs(Math.floor(a / cols) - Math.floor(b / cols));

    test('a revealed island left by an earlier beacon is a free hop in the minimum', () => {
        const cols = 8;
        const revealed = new Array(64).fill(false);
        revealed[0] = true;
        // An earlier radius-2 beacon at 27 left this diamond revealed, apart from both ends
        for (let i = 0; i < 64; i++) {
            const d = Math.abs((i % cols) - (27 % cols)) + Math.abs(Math.floor(i / cols) - Math.floor(27 / cols));
            if (d <= 2) revealed[i] = true;
        }
        const plan = computeBeaconPlan(revealed, cols, 0);
        // Two beacons (10 and 46) open two routes through the island; the chain alone said 3
        expect(plan.minNeeded).toBe(2);
        expect(plan.feasible).toBe(true);
        expect(plan.beacons).toHaveLength(2);
        expect(plan.corridorOpen).toBe(true);
    });

    test('chains the minimum beacons from entrance to exit on a dark floor', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        revealed[0] = true; // entrance
        const plan = computeBeaconPlan(revealed, cols, 0);

        expect(plan.feasible).toBe(true);
        expect(plan.minNeeded).toBe(2);
        expect(plan.beacons).toHaveLength(2);
        // First beacon reaches the entrance region, last reaches the exit,
        // consecutive reveal areas connect
        expect(manhattan(0, plan.beacons[0], cols)).toBeLessThanOrEqual(3);
        expect(manhattan(24, plan.beacons[1], cols)).toBeLessThanOrEqual(3);
        expect(manhattan(plan.beacons[0], plan.beacons[1], cols)).toBeLessThanOrEqual(5);
        expect(plan.revealedNew).toBeGreaterThan(0);
    });

    test('needs no beacons when a revealed corridor already exists', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        for (const idx of [0, 1, 2, 3, 4, 9, 14, 19, 24]) revealed[idx] = true;
        const plan = computeBeaconPlan(revealed, cols, 0);

        expect(plan.feasible).toBe(true);
        expect(plan.minNeeded).toBe(0);
        expect(plan.beacons).toHaveLength(0);
    });

    test('a count below the corridor minimum still gets a plan', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        revealed[0] = true;
        const plan = computeBeaconPlan(revealed, cols, 1);

        // One beacon cannot chain a covered path, but "where do I put the one
        // beacon I have" is still a question with an answer
        expect(plan.feasible).toBe(true);
        expect(plan.beacons).toHaveLength(1);
        expect(plan.revealedNew).toBeGreaterThan(0);
        expect(plan.corridorOpen).toBe(false);
        expect(plan.minNeeded).toBe(2);
    });

    test('a set count is planned for coverage even when the way out is already open', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        for (const idx of [0, 1, 2, 3, 4, 9, 14, 19, 24]) revealed[idx] = true;
        const plan = computeBeaconPlan(revealed, cols, 2);

        // The corridor being open is no reason to plan nothing — the rest of
        // the floor is still dark, and the beacons were already bought
        expect(plan.beacons).toHaveLength(2);
        expect(plan.revealedNew).toBeGreaterThan(0);
        expect(plan.corridorOpen).toBe(true);
        expect(plan.minNeeded).toBe(0);
    });

    test('more beacons reveal more rooms', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        revealed[0] = true;
        const two = computeBeaconPlan(revealed, cols, 2);
        const three = computeBeaconPlan(revealed, cols, 3);

        expect(three.feasible).toBe(true);
        expect(three.beacons).toHaveLength(3);
        expect(three.revealedNew).toBeGreaterThan(two.revealedNew);
    });

    test('places no more beacons than there are rooms left to reveal', () => {
        const cols = 5;
        const revealed = new Array(25).fill(true);
        revealed[12] = false; // one dark room in the middle
        const plan = computeBeaconPlan(revealed, cols, 6);

        expect(plan.beacons).toHaveLength(1);
        expect(plan.revealedNew).toBe(1);
    });

    test('two equally dark pockets, and the beacon lights the one on the way out', () => {
        const cols = 9;
        const idx = (x, y) => y * cols + x;
        const revealed = new Array(81).fill(true);
        const darken = (cx, cy) => {
            for (let y = 0; y < 9; y++) {
                for (let x = 0; x < 9; x++) {
                    if (Math.abs(x - cx) + Math.abs(y - cy) <= 2) revealed[idx(x, y)] = false;
                }
            }
        };
        darken(5, 6); // between the revealed floor and the exit at (8,8)
        darken(6, 2); // the same 13 rooms, but nothing out there is on the way

        const plan = computeBeaconPlan(revealed, cols, 1);
        expect(plan.revealedNew).toBe(13); // both pockets are worth the same
        expect(plan.beacons).toEqual([idx(5, 6)]);
    });
});

describe('countDisjointRoutes', () => {
    test('a single-file corridor is one route', () => {
        const cols = 5;
        const passable = new Array(25).fill(false);
        for (const idx of [0, 1, 2, 3, 4, 9, 14, 19, 24]) passable[idx] = true;
        expect(countDisjointRoutes(passable, cols)).toBe(1);
    });

    test('a fully open grid gives two corner-limited routes', () => {
        const passable = new Array(25).fill(true);
        expect(countDisjointRoutes(passable, 5)).toBe(2);
    });

    test('no passable cells means no route', () => {
        const passable = new Array(25).fill(false);
        expect(countDisjointRoutes(passable, 5)).toBe(0);
    });

    /**
     * Why the beacon objective stops chasing routes at two, measured rather
     * than asserted: the entrance and the exit are opposite corners, and a
     * corner has two neighbours. Every route out has to leave through one of
     * them, and no two routes may share a room, so two is the ceiling on every
     * floor the game deals — even one revealed end to end, which is the most
     * passable a grid can ever be. Route count only rises as cells open up, so
     * no beacon placement at any count can beat this.
     */
    test('two routes is the ceiling on every floor size, fully revealed', () => {
        for (const cols of [4, 5, 6, 7, 8]) {
            expect(countDisjointRoutes(new Array(cols * cols).fill(true), cols)).toBe(2);
        }
    });
});

describe('computeBeaconPlan route redundancy', () => {
    test('reports the route count without paying rooms for it', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        revealed[0] = true;
        const minimal = computeBeaconPlan(revealed, cols, 0);
        expect(minimal.routes).toBeGreaterThanOrEqual(1);

        const extra = computeBeaconPlan(revealed, cols, 4);
        expect(extra.feasible).toBe(true);
        expect(extra.revealedNew).toBeGreaterThanOrEqual(minimal.revealedNew);
    });
});

/**
 * The objective a set count is planned against, from a live run that went
 * wrong: four beacons were placed on the fattest dark pockets of a floor and
 * the plan's own caption admitted "a covered path to the exit needs 3". Rooms
 * revealed is the last thing a placement is judged on, not the first.
 *
 * Both fixtures below are floors where the *most-rooms* placement is a real,
 * findable answer that leaves the way out dark — so a planner that still hands
 * one back has not been fixed, whatever it says about its intentions.
 */
describe('computeBeaconPlan placement objective', () => {
    const COLS = 9;
    const N = 81;
    const idx = (x, y) => y * COLS + x;

    const diamond = (c) => {
        const out = [];
        for (let i = 0; i < N; i++) {
            const d = Math.abs((i % COLS) - (c % COLS)) + Math.abs(Math.floor(i / COLS) - Math.floor(c / COLS));
            if (d <= 2) out.push(i);
        }
        return out;
    };

    /** What a set of beacon centers would light up on this floor */
    const coverageOf = (revealed, centers) => {
        const union = new Set();
        for (const c of centers) {
            for (const d of diamond(c)) {
                if (!revealed[d]) union.add(d);
            }
        }
        return union;
    };

    /** Whether entrance and exit end up joined through revealed rooms */
    const covered = (revealed, union) => {
        const isOpen = (i) => revealed[i] || union.has(i);
        const seen = new Set([0]);
        const queue = [0];
        while (queue.length) {
            const cur = queue.shift();
            const x = cur % COLS;
            const around = [];
            if (x > 0) around.push(cur - 1);
            if (x < COLS - 1) around.push(cur + 1);
            if (cur - COLS >= 0) around.push(cur - COLS);
            if (cur + COLS < N) around.push(cur + COLS);
            for (const nb of around) {
                if (nb === N - 1) return true;
                if (!seen.has(nb) && isOpen(nb)) {
                    seen.add(nb);
                    queue.push(nb);
                }
            }
        }
        return false;
    };

    /** The placement the old objective would have picked: most rooms, full search */
    const mostRooms = (revealed, count) => {
        let best = null;
        const walk = (from, chosen) => {
            if (chosen.length === count) {
                const union = coverageOf(revealed, chosen);
                if (!best || union.size > best.rooms) {
                    const passable = revealed.map((r, i) => r || union.has(i));
                    best = {
                        centers: [...chosen],
                        rooms: union.size,
                        covered: covered(revealed, union),
                        routes: countDisjointRoutes(passable, COLS),
                    };
                }
                return;
            }
            for (let c = from; c < N; c++) walk(c + 1, [...chosen, c]);
        };
        walk(0, []);
        return best;
    };

    /** A revealed floor split by one dark column, with a fat dark pocket in each half */
    const splitFloor = ({ pinch = false } = {}) => {
        const revealed = new Array(N).fill(true);
        for (let y = 0; y < 9; y++) revealed[idx(4, y)] = false;
        // A single revealed room in the wall: the floor is crossable, but every
        // way out runs through that one room
        if (pinch) revealed[idx(4, 4)] = true;
        // Far enough from the wall (three columns) that no one beacon can light
        // a pocket and breach the wall at the same time
        for (const y of [0, 1, 2]) for (const x of [7, 8]) revealed[idx(x, y)] = false;
        for (const y of [6, 7, 8]) for (const x of [0, 1]) revealed[idx(x, y)] = false;
        return revealed;
    };

    test('a covered path outranks the pockets that reveal more rooms', () => {
        const revealed = splitFloor();

        // The floor really does bait a most-rooms planner: the best two-beacon
        // placement by rooms alone lights both pockets and leaves the wall dark
        const greedy = mostRooms(revealed, 2);
        expect(greedy.rooms).toBe(12);
        expect(greedy.covered).toBe(false);

        const plan = computeBeaconPlan(revealed, COLS, 2);
        expect(plan.corridorOpen).toBe(true);
        expect(covered(revealed, plan.covered)).toBe(true);
        // Rooms were given up for it — which is the whole point of the order
        expect(plan.revealedNew).toBeLessThan(greedy.rooms);
        expect(plan.revealedNew).toBeGreaterThan(0);
    });

    test('one beacon short of the pockets, the manual count answers like the automatic one', () => {
        const revealed = splitFloor();

        const auto = computeBeaconPlan(revealed, COLS, 0);
        const manual = computeBeaconPlan(revealed, COLS, 1);

        expect(auto.minNeeded).toBe(1);
        expect(auto.beacons).toHaveLength(1);
        // The automatic mode already covered the way out; a manual count of the
        // same size is the same question and now gets the same answer
        expect(manual.beacons).toEqual(auto.beacons);
        expect(manual.corridorOpen).toBe(true);
    });

    test('four beacons cover the way out first and light the pockets with what is left', () => {
        const revealed = splitFloor();
        const plan = computeBeaconPlan(revealed, COLS, 4);

        expect(plan.beacons).toHaveLength(4);
        expect(plan.corridorOpen).toBe(true);
        expect(covered(revealed, plan.covered)).toBe(true);
        // Coverage first does not mean coverage only: the spare beacons still
        // go to the dark pockets
        expect(plan.revealedNew).toBeGreaterThanOrEqual(15);
    });

    test('a second independent route outranks a fatter dark pocket', () => {
        const revealed = splitFloor({ pinch: true });

        // Already crossable, so every placement clears the first test — and the
        // most-rooms one leaves the floor hanging on that single pinch room
        const greedy = mostRooms(revealed, 1);
        expect(greedy.covered).toBe(true);
        expect(greedy.routes).toBe(1);

        const plan = computeBeaconPlan(revealed, COLS, 1);
        expect(plan.routes).toBeGreaterThanOrEqual(2);
        expect(plan.revealedNew).toBeLessThan(greedy.rooms);
    });

    test('too few beacons to cover a path still spend themselves getting closer', () => {
        const cols = 5;
        const revealed = new Array(25).fill(false);
        revealed[0] = true; // entrance only: a dark floor needing two beacons

        const plan = computeBeaconPlan(revealed, cols, 1);
        expect(plan.minNeeded).toBe(2);
        expect(plan.corridorOpen).toBe(false);

        // The honest answer for a budget that cannot get there is the one that
        // gets closest: after this beacon, one more would finish the job
        const after = revealed.slice();
        for (const c of plan.covered) after[c] = true;
        expect(computeBeaconPlan(after, cols, 0).minNeeded).toBe(1);
    });
});

/**
 * How close the beacon planner gets to the best placement there is.
 *
 * A labyrinth floor is at most 8x8, so for the counts people actually place
 * the optimum can simply be enumerated — C(64, 3) is 41,664 placements — and
 * the planner measured against it rather than argued about. Doing that turned
 * up a real gap: relocating one beacon at a time settles at a placement where
 * every single beacon is right given the others, which is not the same as the
 * best placement. The move that pays is usually "shift this beacon and slide
 * its neighbour over to keep the way out covered", and neither half of it is
 * an improvement on its own.
 *
 * The boards below are floors where that gap was measured. Each figure is the
 * exhaustive optimum under the planner's own objective, not a high-water mark.
 */
describe('computeBeaconPlan optimality', () => {
    const COLS = 8;
    const board = (indices) => {
        const revealed = new Array(64).fill(false);
        for (const i of indices) revealed[i] = true;
        return revealed;
    };

    test('a pair move finds the room a one-at-a-time sweep settles short of', () => {
        const revealed = board([0, 1, 2, 3, 8]);
        const plan = computeBeaconPlan(revealed, COLS, 3);

        // 35 is the exhaustive optimum over all 41,664 three-beacon placements
        // once the exit, which is always known, is no longer counted as a gain
        expect(plan.revealedNew).toBe(35);
        expect(plan.corridorOpen).toBe(true);
        expect(plan.routes).toBe(2);
    });

    test('and the same on a four-beacon floor', () => {
        const revealed = board([0, 8, 9, 16, 17]);
        const plan = computeBeaconPlan(revealed, COLS, 4);

        expect(plan.revealedNew).toBe(46); // exhaustive optimum; was 45
        expect(plan.corridorOpen).toBe(true);
    });

    test('and on a floor already lit by an earlier beacon', () => {
        const revealed = board([0, 1, 5, 6, 7, 8, 14, 15, 23, 38, 45, 46, 47, 52, 53, 54, 55, 61, 62, 63]);
        const plan = computeBeaconPlan(revealed, COLS, 4);

        expect(plan.revealedNew).toBe(40); // exhaustive optimum; was 39
        expect(plan.corridorOpen).toBe(true);
    });

    test('floors that were already planned optimally are planned the same way', () => {
        // The wider search only ever accepts a placement the objective calls
        // better, so a floor it had right keeps the answer it had
        expect(computeBeaconPlan(board([0, 1, 4, 5, 8, 9, 13, 16, 17, 18, 19, 20, 21]), COLS, 4).revealedNew).toBe(41);
        expect(computeBeaconPlan(board([0, 1, 2, 3, 8]), COLS, 4).revealedNew).toBe(46);
    });

    test('the same floor gives the same plan every time', () => {
        const revealed = board([0, 1, 2, 3, 8]);
        for (const count of [1, 2, 3, 4, 5, 6]) {
            const first = computeBeaconPlan(revealed, COLS, count);
            for (let again = 0; again < 3; again++) {
                const repeat = computeBeaconPlan(revealed, COLS, count);
                expect(repeat.beacons).toEqual(first.beacons);
                expect(repeat.revealedNew).toBe(first.revealedNew);
            }
        }
    });

    test('planning stays fast enough to recompute as the count changes', () => {
        const revealed = board([0, 1, 2, 3, 8]);
        const started = Date.now();
        for (let i = 0; i < 4; i++) {
            for (const count of [2, 3, 4, 5, 6]) computeBeaconPlan(revealed, COLS, count);
        }
        // Twenty plans: the panel recomputes one per click with auto-calc on,
        // and they measure in tens of milliseconds each
        expect(Date.now() - started).toBeLessThan(3000);
    });
});

describe('computeBeaconPlan exit tile', () => {
    test('the exit is known: a beacon over only the exit gains nothing and is not placed', () => {
        const revealed = new Array(25).fill(true);
        revealed[24] = false;
        const plan = computeBeaconPlan(revealed, 5, 1);

        expect(plan.beacons).toHaveLength(0);
        expect(plan.revealedNew).toBe(0);
    });

    test('the reveal count and covered set exclude the exit', () => {
        // Only the top-right corner (4) is dark besides the exit (24)
        const revealed = new Array(25).fill(true);
        revealed[4] = false;
        revealed[24] = false;
        const plan = computeBeaconPlan(revealed, 5, 1);

        expect(plan.revealedNew).toBe(1);
        expect(plan.covered.has(24)).toBe(false);
        expect(plan.covered.has(4)).toBe(true);
    });
});

/**
 * "Plan for" more beacons than go down now. A player who opens a floor with two
 * beacons and ends up revealing five is locked into a worse five-beacon layout
 * if the two were placed by the best two-beacon plan, because the best two are
 * not the first two of the best five.
 */
describe('planning for more beacons than are placed now', () => {
    const dark = (cols) => {
        const revealed = new Array(cols * cols).fill(false);
        revealed[0] = true;
        return revealed;
    };
    const diamondOf = (c, cols) => {
        const out = [];
        for (let i = 0; i < cols * cols; i++) {
            if (Math.abs((i % cols) - (c % cols)) + Math.abs(Math.floor(i / cols) - Math.floor(c / cols)) <= 2) {
                out.push(i);
            }
        }
        return out;
    };
    /** Lexicographic "a is better than b" on what the prefixes expose */
    const better = (a, b) => {
        if (a.residual !== b.residual) return a.residual < b.residual;
        const ra = Math.min(2, a.routes);
        const rb = Math.min(2, b.routes);
        if (ra !== rb) return ra > rb;
        return a.revealedNew > b.revealedNew;
    };

    test('the best two-beacon plan is not the first two of the best five (the fixture the feature exists for)', () => {
        const revealed = dark(7);
        const two = computeBeaconPlan(revealed, 7, 2);
        const five = computeBeaconPlan(revealed, 7, 5);
        const ordered = orderBeaconsForPrefixes(revealed, 7, five.beacons);

        expect(five.beacons).toHaveLength(5);
        expect(new Set(ordered.beacons.slice(0, 2))).not.toEqual(new Set(two.beacons));
        // Not a subset either: placing the best two locks the floor out of the best five
        expect(two.beacons.every((b) => five.beacons.includes(b))).toBe(false);
    });

    test('orders the plan greedily: each prefix is the best addition among the plan beacons', () => {
        for (const cols of [5, 6, 7]) {
            const revealed = dark(cols);
            const plan = computeBeaconPlan(revealed, cols, 5);
            const { beacons, prefixes } = orderBeaconsForPrefixes(revealed, cols, plan.beacons);

            // Still exactly the plan, and the whole set scores as the plan does
            expect([...beacons].sort((a, b) => a - b)).toEqual([...plan.beacons].sort((a, b) => a - b));
            expect(prefixes).toHaveLength(plan.beacons.length);
            expect(prefixes[prefixes.length - 1].revealedNew).toBe(plan.revealedNew);
            expect(prefixes[prefixes.length - 1].corridorOpen).toBe(plan.corridorOpen);

            for (let j = 0; j < beacons.length; j++) {
                const chosen = prefixes[j];
                for (const alt of beacons.slice(j + 1)) {
                    const trial = orderBeaconsForPrefixes(revealed, cols, [...beacons.slice(0, j), alt], true);
                    expect(better(trial.prefixes[j], chosen)).toBe(false);
                }
            }
        }
    });

    test('the first beacons go toward the way out, one beacon closer each', () => {
        const revealed = dark(7);
        const five = computeBeaconPlan(revealed, 7, 5);
        const { prefixes } = orderBeaconsForPrefixes(revealed, 7, five.beacons);
        expect(prefixes.map((p) => p.residual).slice(0, 3)).toEqual([2, 1, 0]);
    });

    test('keepOrder scores the given order without reordering it', () => {
        const revealed = dark(7);
        const five = computeBeaconPlan(revealed, 7, 5);
        const given = [...five.beacons].reverse();
        expect(orderBeaconsForPrefixes(revealed, 7, given, true).beacons).toEqual(given);
    });

    test('empty input orders nothing', () => {
        expect(orderBeaconsForPrefixes([], 7, [])).toBeNull();
    });

    describe('stageBeaconPlan', () => {
        const stage = (revealed, cols, count, planFor, prior = null) =>
            stageBeaconPlan({
                revealed,
                cols,
                count,
                planFor,
                basePlan: computeBeaconPlan(revealed, cols, count),
                prior,
            });

        test('no plan-for count, or one no bigger than the count, is the ordinary plan', () => {
            const revealed = dark(7);
            expect(stage(revealed, 7, 2, 0)).toBeNull();
            expect(stage(revealed, 7, 2, 2)).toBeNull();
            expect(stage(revealed, 7, 3, 2)).toBeNull();
            expect(stage(revealed, 7, 2, -4)).toBeNull();
            // Automatic mode places the minimum (3 here); planning for 3 is that plan
            expect(stage(revealed, 7, 0, 3)).toBeNull();
        });

        test('two now of five: the five-beacon plan, ordered, with the first two marked now', () => {
            const revealed = dark(7);
            const staged = stage(revealed, 7, 2, 5);
            const five = computeBeaconPlan(revealed, 7, 5);

            expect(staged.nowCount).toBe(2);
            expect(staged.total).toBe(5);
            expect(staged.labels).toEqual(['B1', 'B2', 'B3', 'B4', 'B5']);
            expect(staged.beacons).toEqual(orderBeaconsForPrefixes(revealed, 7, five.beacons).beacons);
            expect(staged.continued).toBe(false);
        });

        test('automatic mode places the shortest prefix that covers the way out', () => {
            const revealed = dark(7);
            const staged = stage(revealed, 7, 0, 5);
            expect(staged.nowCount).toBe(3);
            expect(staged.prefixes[2].corridorOpen).toBe(true);
            expect(staged.prefixes[1].corridorOpen).toBe(false);
        });

        test('automatic mode with the way out already revealed places nothing now and plans the rest for later', () => {
            const revealed = new Array(25).fill(false);
            for (const idx of [0, 1, 2, 3, 4, 9, 14, 19, 24]) revealed[idx] = true;
            const staged = stage(revealed, 5, 0, 2);
            expect(staged.nowCount).toBe(0);
            expect(staged.beacons).toHaveLength(2);
        });

        test('plan-for is clamped to 20', () => {
            const revealed = dark(8);
            const staged = stage(revealed, 8, 2, 99);
            expect(staged.total).toBeLessThanOrEqual(20);
            expect(staged.beacons.length).toBe(computeBeaconPlan(revealed, 8, 20).beacons.length);
        });

        test('after B1 and B2 go down, a re-plan continues the same five-beacon plan', () => {
            const revealed = dark(7);
            const first = stage(revealed, 7, 2, 5);
            const covered = first.prefixes[first.prefixes.length - 1].covered;
            const prior = {
                planFor: 5,
                placedBefore: 0,
                all: first.beacons.map((idx, i) => ({
                    idx,
                    label: first.labels[i],
                    watch: diamondOf(idx, 7).filter((c) => covered.has(c)),
                })),
            };
            const after = revealed.slice();
            for (const b of first.beacons.slice(0, 2)) for (const c of diamondOf(b, 7)) after[c] = true;

            const again = stage(after, 7, 2, 5, prior);
            expect(again.continued).toBe(true);
            expect(again.placedBefore).toBe(2);
            expect(again.total).toBe(5);
            expect(again.labels).toEqual(['B3', 'B4', 'B5']);
            expect(again.beacons).toEqual(first.beacons.slice(2));
            // The count is the floor's: two set and two used leaves none to place now
            expect(again.nowCount).toBe(0);
            // Four set for the floor, two used: the next two go down now
            expect(stage(after, 7, 4, 5, prior).nowCount).toBe(2);

            // A different plan-for count is a fresh plan, not a continuation
            expect(stage(after, 7, 2, 6, prior).continued).toBe(false);
        });

        const priorOf = (staged, planFor, cols) => {
            const covered = staged.prefixes[staged.prefixes.length - 1].covered;
            return {
                planFor,
                placedBefore: staged.placedBefore,
                all: staged.beacons.map((idx, i) => ({
                    idx,
                    label: staged.labels[i],
                    watch: diamondOf(idx, cols).filter((c) => covered.has(c)),
                })),
            };
        };

        test('a second unchanged re-plan keeps the continued plan, its centers and its labels', () => {
            const revealed = dark(7);
            const first = stage(revealed, 7, 2, 5);
            const after = revealed.slice();
            for (const b of first.beacons.slice(0, 2)) for (const c of diamondOf(b, 7)) after[c] = true;

            const again = stage(after, 7, 4, 5, priorOf(first, 5, 7));
            expect(again.continued).toBe(true);
            // What the panel stores after that draw: only the beacons left, the spent ones in placedBefore
            const third = stage(after, 7, 4, 5, priorOf(again, 5, 7));
            expect(third.continued).toBe(true);
            expect(third.beacons).toEqual(again.beacons);
            expect(third.labels).toEqual(['B3', 'B4', 'B5']);
            expect(third.placedBefore).toBe(2);
            const fourth = stage(after, 7, 4, 5, priorOf(third, 5, 7));
            expect(fourth.beacons).toEqual(again.beacons);
        });

        test('a plan-for lowered after three are used plans what is left of the new total, labelled on', () => {
            const revealed = dark(7);
            const six = stage(revealed, 7, 0, 6);
            expect(six.labels).toEqual(['B1', 'B2', 'B3', 'B4', 'B5', 'B6']);
            const after = revealed.slice();
            for (const b of six.beacons.slice(0, 3)) for (const c of diamondOf(b, 7)) after[c] = true;

            const five = stage(after, 7, 0, 5, priorOf(six, 6, 7));

            // Not the old plan's B4-B6: five in all, three of them already down
            expect(five.continued).toBe(false);
            expect(five.placedBefore).toBe(3);
            expect(five.total).toBeLessThanOrEqual(5);
            expect(five.labels[0]).toBe('B4');
            expect(five.labels).not.toContain('B6');
        });

        test('a re-plan that finds none of a continued plan used keeps the beacons used before it', () => {
            const revealed = dark(7);
            const first = stage(revealed, 7, 2, 5);
            const after = revealed.slice();
            for (const b of first.beacons.slice(0, 2)) for (const c of diamondOf(b, 7)) after[c] = true;
            const continued = stage(after, 7, 2, 5, priorOf(first, 5, 7));
            expect(continued.placedBefore).toBe(2);

            // Nothing more used: still two down, so the floor has three left, not five
            const again = stage(after, 7, 4, 5, priorOf(continued, 5, 7));
            expect(again.placedBefore).toBe(2);
            expect(again.labels[0]).toBe('B3');
            expect(again.total).toBe(5);
        });

        test('a set count takes the used beacons off first, then is held against the bag', () => {
            const revealed = dark(8);
            const first = stage(revealed, 8, 3, 6);
            const after = revealed.slice();
            for (const c of diamondOf(first.beacons[0], 8)) after[c] = true;
            const args = (held) => ({
                revealed: after,
                cols: 8,
                count: 3,
                held,
                planFor: 6,
                basePlan: computeBeaconPlan(after, 8, 3),
                prior: priorOf(first, 6, 8),
            });

            // Three for the floor, one used: two outstanding
            expect(stageBeaconPlan(args(null)).nowCount).toBe(2);
            expect(stageBeaconPlan(args(5)).nowCount).toBe(2);
            // ...of which the bag covers one
            expect(stageBeaconPlan(args(1)).nowCount).toBe(1);
            expect(stageBeaconPlan(args(0)).nowCount).toBe(0);
        });

        test('nothing used yet re-plans fresh', () => {
            const revealed = dark(7);
            const first = stage(revealed, 7, 2, 5);
            const prior = {
                planFor: 5,
                placedBefore: 0,
                all: first.beacons.map((idx, i) => ({ idx, label: first.labels[i], watch: diamondOf(idx, 7) })),
            };
            const again = stage(revealed, 7, 2, 5, prior);
            expect(again.continued).toBe(false);
            expect(again.beacons).toEqual(first.beacons);
        });
    });
});

/**
 * Beacon planner options. Fixtures are the floors beacons are planned on in a
 * live run: 8x8 (floor 5 and up) entered at the top-left corner, exit
 * bottom-right, plus a 7x7 and an 8x8 with a revealed band through the middle.
 */
describe('beacon planner options', () => {
    const darkFloor = (cols) => {
        const revealed = new Array(cols * cols).fill(false);
        revealed[0] = true;
        return revealed;
    };
    const bandFloor = () => {
        const revealed = darkFloor(8);
        for (const i of [9, 10, 18, 19, 27, 28]) revealed[i] = true;
        return revealed;
    };
    const xy = (i, cols) => [i % cols, Math.floor(i / cols)];

    /** Independent oracle: the largest dark pocket touching no edge, after the plan's reveal */
    const largestHole = (revealed, cols, covered) => {
        const n = revealed.length;
        const dark = (i) => !revealed[i] && i !== n - 1 && !covered.has(i);
        const seen = new Set();
        let largest = 0;
        for (let start = 0; start < n; start++) {
            if (!dark(start) || seen.has(start)) continue;
            const queue = [start];
            seen.add(start);
            let edge = false;
            for (let h = 0; h < queue.length; h++) {
                const [x, y] = xy(queue[h], cols);
                if (x === 0 || y === 0 || x === cols - 1 || y === cols - 1) edge = true;
                const c = queue[h];
                for (const nb of [x > 0 ? c - 1 : -1, x < cols - 1 ? c + 1 : -1, c - cols, c + cols]) {
                    if (nb >= 0 && nb < n && dark(nb) && !seen.has(nb)) {
                        seen.add(nb);
                        queue.push(nb);
                    }
                }
            }
            if (!edge) largest = Math.max(largest, queue.length);
        }
        return largest;
    };
    /** Rooms the plan reveals within 1.5 rooms of the entrance-exit diagonal */
    const nearRooms = (plan, cols) =>
        [...plan.covered].filter((i) => {
            const [x, y] = xy(i, cols);
            return Math.abs(x - y) / Math.SQRT2 <= 1.5;
        }).length;

    test('defaults and junk normalize to today: most rooms, two routes, no near-exit bias', () => {
        expect(normalizeBeaconOptions()).toEqual({ priority: 'rooms', routes: 2, nearExit: false });
        expect(normalizeBeaconOptions({ priority: 'x', routes: 9, nearExit: 'yes' })).toEqual({
            priority: 'rooms',
            routes: 2,
            nearExit: false,
        });
        const revealed = darkFloor(8);
        expect(computeBeaconPlan(revealed, 8, 5, {})).toEqual(computeBeaconPlan(revealed, 8, 5));
        expect(computeBeaconPlan(revealed, 8, 5, { priority: 'rooms', routes: 2, nearExit: false })).toEqual(
            computeBeaconPlan(revealed, 8, 5)
        );
    });

    test('fewest holes closes the gap most rooms leaves in the middle of a dark 8x8 (five beacons)', () => {
        const revealed = darkFloor(8);
        const rooms = computeBeaconPlan(revealed, 8, 5);
        const holes = computeBeaconPlan(revealed, 8, 5, { priority: 'holes' });

        expect(largestHole(revealed, 8, rooms.covered)).toBeGreaterThan(0);
        expect(largestHole(revealed, 8, holes.covered)).toBe(0);
        // The way out and its routes come first either way
        expect(holes.corridorOpen).toBe(true);
        expect(holes.routes).toBe(rooms.routes);
        // And here closing the gap costs no rooms at all
        expect(holes.revealedNew).toBe(rooms.revealedNew);
    });

    test('fewest holes trades rooms for a closed gap when it has to (dark 8x8, four beacons; dark 7x7, three)', () => {
        for (const [cols, count] of [
            [8, 4],
            [7, 3],
        ]) {
            const revealed = darkFloor(cols);
            const rooms = computeBeaconPlan(revealed, cols, count);
            const holes = computeBeaconPlan(revealed, cols, count, { priority: 'holes' });
            expect(largestHole(revealed, cols, rooms.covered)).toBeGreaterThan(0);
            expect(largestHole(revealed, cols, holes.covered)).toBe(0);
            expect(holes.corridorOpen).toBe(true);
            expect(holes.revealedNew).toBeLessThan(rooms.revealedNew);
        }
    });

    test('one route wanted can take more rooms than two', () => {
        const revealed = bandFloor();
        const two = computeBeaconPlan(revealed, 8, 3);
        const one = computeBeaconPlan(revealed, 8, 3, { routes: 1 });
        expect(two.routes).toBe(2);
        expect(one.routes).toBe(1);
        expect(one.revealedNew).toBeGreaterThan(two.revealedNew);
    });

    test('routes wanted is 1 or 2; a stored 3 (or anything else) reads as 2', () => {
        expect(normalizeBeaconOptions({ routes: 1 }).routes).toBe(1);
        expect(normalizeBeaconOptions({ routes: 3 }).routes).toBe(2);
        expect(normalizeBeaconOptions({ routes: '3' }).routes).toBe(2);
        const revealed = darkFloor(8);
        expect(computeBeaconPlan(revealed, 8, 5, { routes: 3 })).toEqual(computeBeaconPlan(revealed, 8, 5));
    });

    test('stay near the way out reveals more rooms near the diagonal, never fewer', () => {
        for (const [revealed, cols, count] of [
            [darkFloor(8), 8, 5],
            [darkFloor(7), 7, 3],
            [bandFloor(), 8, 4],
        ]) {
            const plain = computeBeaconPlan(revealed, cols, count);
            const near = computeBeaconPlan(revealed, cols, count, { nearExit: true });
            expect(near.corridorOpen).toBe(true);
            expect(nearRooms(near, cols)).toBeGreaterThanOrEqual(nearRooms(plain, cols));
        }
        const plain = computeBeaconPlan(darkFloor(8), 8, 5);
        const near = computeBeaconPlan(darkFloor(8), 8, 5, { nearExit: true });
        expect(nearRooms(near, 8)).toBeGreaterThan(nearRooms(plain, 8));
    });

    test('path first numbers the beacons the way out needs first, each group in its own order', () => {
        for (const [revealed, cols, count, options] of [
            [darkFloor(8), 8, 5, {}],
            [darkFloor(8), 8, 5, { priority: 'holes' }],
            [darkFloor(7), 7, 4, {}],
        ]) {
            const plan = computeBeaconPlan(revealed, cols, count, options);
            const { beacons, onRoute } = orderBeaconsPathFirst(revealed, cols, plan.beacons, options);
            expect([...beacons].sort((a, b) => a - b)).toEqual([...plan.beacons].sort((a, b) => a - b));
            const routeCount = onRoute.filter(Boolean).length;
            expect(routeCount).toBeGreaterThan(0);
            // Route beacons all lead
            expect(onRoute.slice(0, routeCount).every(Boolean)).toBe(true);
            // Each group keeps the plan's order
            const inPlanOrder = (list) => {
                const at = list.map((b) => plan.beacons.indexOf(b));
                return at.every((v, i) => i === 0 || v > at[i - 1]);
            };
            expect(inPlanOrder(beacons.slice(0, routeCount))).toBe(true);
            expect(inPlanOrder(beacons.slice(routeCount))).toBe(true);
            // The route group alone lights a walk to the exit, with the routes wanted
            const passable = revealed.slice();
            for (const b of beacons.slice(0, routeCount)) {
                const [bx, by] = xy(b, cols);
                for (let i = 0; i < passable.length; i++) {
                    const [x, y] = xy(i, cols);
                    if (Math.abs(x - bx) + Math.abs(y - by) <= 2) passable[i] = true;
                }
            }
            expect(countDisjointRoutes(passable, cols)).toBeGreaterThanOrEqual(Math.min(2, plan.routes));
        }
    });

    test('path first with plan-for: the now beacons are the route beacons, holding fewer than set', () => {
        const revealed = darkFloor(8);
        const options = { priority: 'holes' };
        const staged = stageBeaconPlan({
            revealed,
            cols: 8,
            count: 2,
            held: 1,
            planFor: 5,
            basePlan: computeBeaconPlan(revealed, 8, 2, options),
            options,
            pathFirst: true,
        });
        const five = computeBeaconPlan(revealed, 8, 5, options);
        const { beacons, onRoute } = orderBeaconsPathFirst(revealed, 8, staged.beacons, options);

        expect([...staged.beacons].sort((a, b) => a - b)).toEqual([...five.beacons].sort((a, b) => a - b));
        // Already path-first: re-ordering it changes nothing
        expect(beacons).toEqual(staged.beacons);
        expect(onRoute[0]).toBe(true);
        // Two set, one held: one now, and it is a route beacon
        expect(staged.nowCount).toBe(1);
        expect(staged.labels).toEqual(['B1', 'B2', 'B3', 'B4', 'B5']);
    });

    test('a plan staged under other settings is re-planned, still counting the beacons used', () => {
        const revealed = darkFloor(8);
        const first = stageBeaconPlan({
            revealed,
            cols: 8,
            count: 0,
            planFor: 5,
            basePlan: computeBeaconPlan(revealed, 8, 0),
        });
        const covered = first.prefixes[first.prefixes.length - 1].covered;
        const diamond = (c) =>
            [...covered].filter((i) => Math.abs(xy(i, 8)[0] - xy(c, 8)[0]) + Math.abs(xy(i, 8)[1] - xy(c, 8)[1]) <= 2);
        const prior = {
            planFor: 5,
            placedBefore: 0,
            optionsKey: beaconOptionsKey(),
            all: first.beacons.map((idx, i) => ({ idx, label: first.labels[i], watch: diamond(idx) })),
        };
        const after = revealed.slice();
        for (const c of prior.all[0].watch) after[c] = true;

        const same = stageBeaconPlan({
            revealed: after,
            cols: 8,
            count: 0,
            planFor: 5,
            basePlan: computeBeaconPlan(after, 8, 0),
            prior,
        });
        expect(same.continued).toBe(true);

        const options = { priority: 'holes' };
        const changed = stageBeaconPlan({
            revealed: after,
            cols: 8,
            count: 0,
            planFor: 5,
            basePlan: computeBeaconPlan(after, 8, 0, options),
            prior,
            options,
        });
        expect(changed.continued).toBe(false);
        expect(changed.placedBefore).toBe(1);
        expect(changed.labels[0]).toBe('B2');
    });

    test('8x8, five beacons, two routes wanted and fewest holes stays quick', () => {
        const revealed = darkFloor(8);
        const started = performance.now();
        const plan = computeBeaconPlan(revealed, 8, 5, { routes: 2, priority: 'holes' });
        const ms = performance.now() - started;
        expect(plan.beacons).toHaveLength(5);
        expect(ms).toBeLessThan(1500);
    });
});

describe('computeBeaconPlan never plans a beacon that reveals nothing', () => {
    const revealed = [...'1000000101001000110111111'].map((c) => c === '1');
    const lights = (c, i) => Math.abs((i % 5) - (c % 5)) + Math.abs(Math.floor(i / 5) - Math.floor(c / 5)) <= 2;

    test('each planned beacon reveals a room no other one does, and nothing is left dark for it', () => {
        const plan = computeBeaconPlan(revealed, 5, 3);
        expect(plan.covered.size).toBe(13);
        expect(plan.beacons).toHaveLength(2);
        for (const c of plan.beacons) {
            const own = [...plan.covered].filter(
                (i) => lights(c, i) && !plan.beacons.some((o) => o !== c && lights(o, i))
            );
            expect(own.length).toBeGreaterThan(0);
        }
    });

    test('a staged plan whose beacon has become idle is planned again, not continued', () => {
        // 6x6, B1 spent; B2 and B3 sit side by side and only one of them still has a room to itself
        const seen = Array.from({ length: 36 }, (_, i) => i !== 14 && i !== 15);
        const prior = {
            planFor: 3,
            placedBefore: 1,
            all: [
                { idx: 14, label: 'B2', watch: [14] },
                { idx: 15, label: 'B3', watch: [15] },
            ],
        };
        const basePlan = computeBeaconPlan(seen, 6, 0);
        const staged = stageBeaconPlan({ revealed: seen, cols: 6, count: 0, planFor: 3, basePlan, prior });
        expect(staged?.continued ?? false).toBe(false);
    });
});

describe('computeBeaconPlan skips a set it has already scored', () => {
    // Taken from the planner when it scored every trial again
    test.each([
        [3, '1100000011000010011000100000001000000000100000000000000100000000', [34, 53, 11], 32],
        [4, '1000000000000000000011000000001000000000000001000000000000001010', [17, 46, 50, 13], 43],
        [6, '1000000010000000000000000000000000000001000000000010000100000100', [46, 32, 36, 14, 58, 10], 55],
    ])('plans the same %i beacons as before', (count, grid, beacons, revealedNew) => {
        const plan = computeBeaconPlan(
            [...grid].map((c) => c === '1'),
            8,
            count
        );
        expect(plan.beacons).toEqual(beacons);
        expect(plan.revealedNew).toBe(revealedNew);
        expect(plan.routes).toBe(2);
    });
});

describe('a torch-capped plan and the room being run', () => {
    test('the room being run is free to route through, so a chest beside it still fits', () => {
        // 3 wide: c c c / . . . / T c . / S c .   with room 3 being run (its torch spent)
        const tiles = [...'ccc...Tc.Sc.'].map((mark, i) => ({
            cleared: mark === 'c',
            isEntrance: i === 0,
            isExit: i === 11,
            isTreasure: mark === 'T',
            needsShroud: mark === 'S',
            isUnknown: false,
        }));

        const path = computeLabyrinthPathWithin(tiles, 3, { known: true, torch: 2, shroud: 2, paid: 3 });

        expect([...path.chests]).toEqual([6]);
        expect(path.torchBill).toBe(2);
        expect(path.route.has(11)).toBe(true);
    });
});
