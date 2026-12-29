/**
 * Labyrinth Pathing
 *
 * Route and beacon planning over a labyrinth floor, as pure grid maths: the
 * cheapest way from the cleared region to the floor exit, how many
 * independent ways out a floor still has, and where a set of beacons should
 * go. No DOM, no sims, no character state — everything here takes a flat
 * grid and a width and returns a plan.
 */

import { labyrinthFloorLevelBand, labyrinthGridSize, shroudFailChance } from './labyrinth-formulas.js';
import { ROOM_COST, SUPPLY_ROUTES_MAX_ROOMS, supplyRoutes } from './labyrinth-supply-routes.js';

/**
 * The floor's fixed corners: entrance top-left, exit bottom-right. Position is
 * the reliable structural signal — unrevealed rooms carry no room type, so a
 * fresh floor has nothing else to key off.
 */
export const LABYRINTH_ENTRANCE = 0;
const labyrinthExit = (n) => n - 1;

/** Beacon reveal radius: Manhattan distance 2 — a 13-room diamond */
export const BEACON_RADIUS = 2;

/** Two beacons chain when their diamonds meet: centers within this far apart */
const BEACON_CHAIN_DIST = 2 * BEACON_RADIUS + 1;

/** Re-placement sweeps over a greedy coverage plan before settling */
const BEACON_SWAP_PASSES = 4;

/**
 * A second independent covered route is worth trading rooms for; a third is
 * not — one blocked room can only sever a floor that has a single way out.
 */
const BEACON_ROUTE_TARGET = 2;

/**
 * Rooms within this many rooms of the straight line from the entrance to the
 * exit count as "near the way out". Not the detour cost: the entrance and the
 * exit are opposite corners, so every room of the floor lies on some shortest
 * walk between them and the detour of every room is 0 until the revealed
 * start region grows — ranking by it would rank nothing.
 */
const NEAR_LINE_ROOMS = 1.5;

/**
 * The beacon planner's options, with today's behavior as the defaults.
 * @typedef {Object} BeaconPlanOptions
 * @property {'rooms'|'holes'} [priority='rooms'] - After the route target: most rooms, or fewest enclosed holes first
 * @property {number} [routes=2] - Independent covered routes wanted, 1 or 2 (a corner entrance has
 *   two neighbours, so no floor has more; anything else reads as 2)
 * @property {boolean} [nearExit=false] - After the route target (and holes), rooms near the entrance-to-exit line before all rooms
 */

/**
 * Normalize planner options, so a missing or junk field means today's behavior.
 * @param {BeaconPlanOptions} [options]
 * @returns {{priority: string, routes: number, nearExit: boolean}}
 */
export function normalizeBeaconOptions(options = {}) {
    const routes = Math.floor(Number(options?.routes));
    return {
        priority: options?.priority === 'holes' ? 'holes' : 'rooms',
        routes: routes === 1 ? 1 : BEACON_ROUTE_TARGET,
        nearExit: options?.nearExit === true,
    };
}

/** Stand-in for "no chain of beacons reaches the exit" in the residual ordering */
const RESIDUAL_UNREACHABLE = 999;

/** Minimum-length chains carried out of the beam search as placement seeds */
const CHAIN_CANDIDATES = 40;

/** How many scored seeds get the full re-placement search */
const REFINE_SEEDS = 12;

/**
 * Pairwise re-placement: one beacon may go anywhere, its partner only shuffles
 * this far. Moving two beacons at once is what gets out of the local optimum a
 * one-at-a-time sweep settles into, and measured against the exhaustive
 * optimum over an 8x8 floor a local partner closes the same gap as an
 * unrestricted one at a third of the work.
 */
const BEACON_PAIR_RADIUS = 3;

/** Sweeps of pairwise re-placement over a settled placement */
const BEACON_PAIR_PASSES = 2;

/** Above this many beacons the search is trimmed rather than left to grow */
const BEACON_SEARCH_WIDE_LIMIT = 6;

/** Lexicographic weight: one shroud outweighs any number of torches */
const PATH_SHROUD_WEIGHT = 1e6;

/**
 * Treasure rooms a floor may show before the exact chest search gives way to one-at-a-time grafting: its
 * work triples with each one. A floor of 8x8 rooms has been seen with 6.
 */
const CHEST_SEARCH_MAX = 9;

/** The same for the search that counts torches and shrouds alike, which keeps more for each. A floor has 6 at most */
const SHORT_CHESTS_MAX = 6;

/** Torches that last longer than this many floors are not short: further ahead is too much of a guess */
const SHORT_FLOORS_AHEAD = 3;

/**
 * What `floorsToCome` counts with. On made-up floors of 14 rooms across the usual route shrouded 0.5, 2.0, 4.6, 6.3 and 10.2
 * rooms where 0.3, 0.5, 0.7, 0.8 and all of them needed it (150 floors each, three to five chests)
 */
const SHARE_GROWTH = 0.15;
const MOST_SHROUDED = 0.73;
const SHROUDED_POWER = 2.3;
const FLOORS_LOOKED_AHEAD = 40;

/** Rooms counted besides those in sight, half of them needing a shroud, so that the first one or two do not settle a floor */
const ROOMS_ASSUMED = 4;

/** Torches kept for each floor to come, whatever shrouds are spent: its exit and about three chests take nothing else */
const TORCHES_KEPT = 4;

/** The most rooms, the chest itself not counted, a chest may add to the plan and still count as near the route */
const CHEST_NEAR_ROOMS = 2;

/** Plans looked at while finding which chests are near the route, before it settles for those found */
const CHEST_NEAR_PLANS_MAX = 1500;

/** Adjacent rooms are kept four to a room in a flat list, the unused places holding this */
const NO_ROOM = -1;

/**
 * The cheapest rooms joining every room to every set of chests: the half of the chest search that does not
 * depend on where the line of rooms runs, so searches over the same ground share it.
 *
 * The row `m` of `tree` holds, for the chests of the set `m`, the cheapest set of rooms that joins each room
 * to them.
 *
 * @param {Object} args
 * @param {number} args.n - Cell count
 * @param {function(number): number[]} args.neighbors - Adjacent rooms
 * @param {Float64Array} args.cost - Cost of entering each room, 0 for ground, Infinity for a wall; never negative
 * @param {number[]} args.ground - Rooms already stood on; they count as joined to each other
 * @param {number[]} args.chests - Chest rooms still to open, at most `CHEST_SEARCH_MAX`
 * @returns {Object} The trees and what `chestTours` needs to grow lines from them
 */
function chestTrees({ n, neighbors, cost, ground, chests }) {
    const full = 1 << chests.length;
    const isGround = new Array(n).fill(false);
    for (const g of ground) isGround[g] = true;
    const adjacency = (allowed) => {
        const next = new Int32Array(4 * n).fill(NO_ROOM);
        for (let u = 0; u < n; u++) {
            let at = 4 * u;
            for (const v of neighbors(u)) if (cost[v] !== Infinity && allowed(u, v)) next[at++] = v;
        }
        return next;
    };
    // One row of `n` rooms per chest set, `m * n + i` being room `i` of the set `m`.
    // from: the room walked from (>= 0), -1 for a start, or -(s + 1) where the set `s` was split off there
    const table = () => ({
        dist: new Float64Array(full * n).fill(Infinity),
        from: new Int32Array(full * n).fill(-1),
    });
    // Rooms not settled yet at their distance, settled ones at Infinity, so one scan finds the next room
    const open = new Float64Array(n);
    const settle = ({ dist, from }, m, next) => {
        const row = m * n;
        for (let i = 0; i < n; i++) open[i] = dist[row + i];
        let onGround = false;
        for (;;) {
            let u = -1;
            let best = Infinity;
            for (let i = 0; i < n; i++) {
                if (open[i] < best) {
                    best = open[i];
                    u = i;
                }
            }
            if (u < 0) return;
            open[u] = Infinity;
            for (let at = 4 * u, end = at + 4; at < end; at++) {
                const v = next[at];
                if (v === NO_ROOM) break;
                if (best + cost[v] < dist[row + v]) {
                    open[v] = dist[row + v] = best + cost[v];
                    from[row + v] = u;
                }
            }
            // The first ground room settled brings the rest of the ground as near as any later one could
            if (isGround[u] && !onGround) {
                onGround = true;
                for (const v of ground) {
                    if (best + cost[v] < dist[row + v]) {
                        open[v] = dist[row + v] = best + cost[v];
                        from[row + v] = u;
                    }
                }
            }
        }
    };
    // Reach the set `m` by joining the set `s` of `a` and the rest of `m` in `b` in one room, where that is cheaper
    const join = ({ dist, from }, m, s, a, b) => {
        const row = m * n;
        const one = s * n;
        const other = (m ^ s) * n;
        for (let i = 0; i < n; i++) {
            const both = a[one + i] + b[other + i] - cost[i];
            if (both < dist[row + i]) {
                dist[row + i] = both;
                from[row + i] = -(s + 1);
            }
        }
    };

    const tree = table();
    const next = adjacency(() => true);
    for (let m = 1; m < full; m++) {
        const single = chests.findIndex((_, k) => m === 1 << k);
        if (single >= 0) tree.dist[m * n + chests[single]] = cost[chests[single]];
        for (let s = (m - 1) & m; s > (m ^ s); s = (s - 1) & m) join(tree, m, s, tree.dist, tree.dist);
        settle(tree, m, next);
    }
    return { n, full, ground, chests, isGround, tree, adjacency, table, settle, join };
}

/**
 * Every way to open a set of chests from a line of rooms, cheapest first: the exact answer to "which rooms
 * reach these chests and the exit for the least", where grafting one chest at a time only guesses.
 *
 * A Dreyfus-Wagner search over the trees of `chestTrees`. Room `i` of the row `m` of `line` is the cheapest walk
 * from the ground to `i` with such trees hanging off it for the chests of `m`. A room both share is paid for once.
 *
 * @param {Object} trees - What `chestTrees` returned
 * @param {number} target - Where the line ends
 * @param {function(number, number): boolean} [step] - Whether the line may walk from one room to the next
 * @returns {Array<{ set: number, size: number, cost: number,
 *   trace: function(): { line: Set<number>, rooms: Set<number> } }>} One entry for every chest set that can be reached
 *   (`set`, a bit for each chest), most chests first, then cheapest. `rooms` holds the line too; neither holds the ground.
 */
function chestTours(trees, target, step = () => true) {
    const { n, full, ground, chests, isGround, tree, adjacency, table, settle, join } = trees;
    const line = table();
    const next = adjacency(step);
    for (const g of ground) line.dist[g] = 0;
    for (let m = 0; m < full; m++) {
        for (let s = m; s; s = (s - 1) & m) join(line, m, s, tree.dist, line.dist);
        settle(line, m, next);
    }

    const traceTree = (m, i, rooms) => {
        for (let at = i, set = m; ;) {
            if (!isGround[at]) rooms.add(at);
            const from = tree.from[set * n + at];
            if (from >= 0) at = from;
            else if (from === -1) return;
            else {
                const s = -from - 1;
                traceTree(s, at, rooms);
                set ^= s;
            }
        }
    };
    const trace = (m) => {
        const rooms = new Set();
        const walked = new Set();
        for (let at = target, set = m; ;) {
            if (!isGround[at]) {
                rooms.add(at);
                walked.add(at);
            }
            const from = line.from[set * n + at];
            if (from >= 0) at = from;
            else if (from === -1) return { line: walked, rooms };
            else {
                const s = -from - 1;
                traceTree(s, at, rooms);
                set ^= s;
            }
        }
    };

    const tours = [];
    for (let m = 0; m < full; m++) {
        const total = line.dist[m * n + target];
        if (!Number.isFinite(total)) continue;
        tours.push({ set: m, size: chests.filter((_, k) => m & (1 << k)).length, cost: total, trace: () => trace(m) });
    }
    return tours.sort((a, b) => b.size - a.size || a.cost - b.cost);
}

/**
 * Which chests are near a way out, for `chests: 'near'`. This settles only which; the cheapest route to them is
 * `chestTours`'s.
 *
 * The nearest chest is taken first, when `CHEST_NEAR_ROOMS` rooms or fewer join it to the plan, and is then part of
 * the plan: chests that share a branch each count what they add to those taken before. Which of two as near is looked
 * at first can matter, and by which of two ways as short a chest is joined, so all of them are tried.
 *
 * @param {Object} args
 * @param {Array<Object|null>} args.tiles - Flat grid
 * @param {function(number): number[]} args.neighbors - Adjacent rooms
 * @param {number[]} args.chests - The chests still to open
 * @param {Set<number>} args.ground - Cleared rooms already joined to the entrance
 * @param {function(number): boolean} args.isFree - Whether entering a room costs nothing
 * @param {Array<Set<number>>} args.ways - The ways out to start from
 * @param {boolean} [args.shroudBranches=false] - Whether a branch may go through a room that needs a shroud
 * @returns {Set<number>} Every set of chests that can be taken so, in the bits of `chestTours`
 */
function nearChestSets({ tiles, neighbors, chests, ground, isFree, ways, shroudBranches = false }) {
    const sets = new Set();
    const lookedAt = new Set();
    const isChest = new Array(tiles.length).fill(false);
    for (const i of chests) isChest[i] = true;
    const adds = (i) => (isChest[i] || isFree(i) ? 0 : 1);
    const visit = (route) => {
        const key = [...route].sort((a, b) => a - b).join();
        if (lookedAt.has(key) || lookedAt.size >= CHEST_NEAR_PLANS_MAX) return;
        lookedAt.add(key);
        sets.add(chests.reduce((set, i, k) => (route.has(i) ? set | (1 << k) : set), 0));
        const onPlan = (i) => route.has(i) || ground.has(i);
        // How many rooms join each room to the plan, nearest first; a cleared room is walked over for nothing
        const added = new Map([...ground, ...route].map((i) => [i, 0]));
        const before = new Map();
        const rings = [[...added.keys()], ...Array.from({ length: CHEST_NEAR_ROOMS }, () => [])];
        const joined = [];
        for (let ring = 0; ring <= CHEST_NEAR_ROOMS; ring++) {
            for (const u of rings[ring]) {
                if (added.get(u) < ring) continue;
                if (isChest[u] && !onPlan(u)) {
                    // What lies beyond it is for when it is taken
                    joined.push(u);
                    continue;
                }
                for (const v of neighbors(u)) {
                    // Never a room that needs a shroud, unless the way out goes through it or shrouds are what is spent
                    if (!tiles[v]) continue;
                    if (tiles[v].needsShroud && !tiles[v].cleared && !onPlan(v) && !shroudBranches) continue;
                    const sum = ring + adds(v);
                    if (sum > CHEST_NEAR_ROOMS || (added.get(v) ?? Infinity) <= sum) continue;
                    added.set(v, sum);
                    before.set(v, u);
                    rings[sum].push(v);
                }
            }
        }
        // Every way back from a chest to the plan that adds as few rooms. Which cleared rooms it walks over makes no
        // difference, so there the first way found will do
        const waysTo = (i, walked) => {
            if (onPlan(i)) return [walked];
            const on = [...walked, i];
            if (!isChest[i] && !adds(i)) return waysTo(before.get(i), on);
            return neighbors(i)
                .filter((u) => added.get(u) + adds(i) === added.get(i) && (!isChest[u] || onPlan(u)))
                .flatMap((u) => waysTo(u, on));
        };
        const nearest = Math.min(...joined.map((i) => added.get(i)));
        for (const chest of joined.filter((i) => added.get(i) === nearest)) {
            for (const branch of waysTo(chest, [])) visit(new Set([...route, ...branch]));
            // One that needs no room at all is the same plan whenever it is taken
            if (!nearest) break;
        }
    };
    for (const way of ways) visit(new Set(way));
    return sets;
}

/**
 * The rooms sharing a side with each room of a grid.
 * @param {number} n - Cell count
 * @param {number} cols - Grid width
 * @returns {function(number): number[]}
 */
function adjacentRooms(n, cols) {
    const adjacent = Array.from({ length: n }, (_, idx) => {
        const x = idx % cols;
        const out = [];
        if (x > 0) out.push(idx - 1);
        if (x < cols - 1) out.push(idx + 1);
        if (idx - cols >= 0) out.push(idx - cols);
        if (idx + cols < n) out.push(idx + cols);
        return out;
    });
    return (idx) => adjacent[idx];
}

/**
 * Sources are the cleared ground you can actually stand on right now: the
 * region flood-connected to the entrance over cleared tiles. A cleared tile
 * cut off from the entrance by uncleared rooms — a tile shrouded deep in the
 * floor, most often — is NOT a free starting point. You can only reach it by
 * paying for the rooms between it and where you already are; treating every
 * cleared tile as a free source let the exit route "teleport" onto an
 * isolated shroud and skip the rooms needed to get there. Such a tile is
 * still free to *traverse* once reached (enterCost stays 0 for any cleared
 * tile); it just cannot seed the search.
 *
 * The flood roots at the entrance (index 0 always carries the flag in a real
 * grid); a grid with no entrance at all roots at its cleared tiles instead,
 * so the region is still whatever ground connects to a legitimate origin.
 *
 * @param {Array<Object|null>} tiles - Flat grid, as `computeLabyrinthPath` takes
 * @param {function(number): number[]} neighbors - Adjacent rooms
 * @returns {number[]} None on a grid with no entrance and nothing cleared
 */
function joinedGround(tiles, neighbors) {
    const isFreeGround = (idx) => tiles[idx] && (tiles[idx].cleared || tiles[idx].isEntrance);
    const roots = [];
    for (let i = 0; i < tiles.length; i++) {
        if (tiles[i]?.isEntrance) roots.push(i);
    }
    if (!roots.length) {
        for (let i = 0; i < tiles.length; i++) {
            if (tiles[i]?.cleared) roots.push(i);
        }
    }
    const sources = [];
    const seenSource = new Array(tiles.length).fill(false);
    for (const root of roots) {
        if (seenSource[root]) continue;
        seenSource[root] = true;
        const queue = [root];
        while (queue.length) {
            const cur = queue.shift();
            sources.push(cur);
            for (const nb of neighbors(cur)) {
                if (!seenSource[nb] && isFreeGround(nb)) {
                    seenSource[nb] = true;
                    queue.push(nb);
                }
            }
        }
    }
    return sources;
}

/**
 * Compute the route from the cleared region (or the entrance) to the floor exit
 * over a flat labyrinth grid. Priorities, lexicographic: fewest shrouds (a
 * shroud instantly clears a room, spent on uncleared tiles below the clearable
 * threshold), then the most unknown rooms uncovered, then fewest torches
 * (uncleared tiles walked). Revealing more of the floor ranks above torches, so
 * the plan will step aside to uncover more rooms — but only a step that pays for
 * itself (see the detour economy below), and never an extra shroud. Treasure
 * rooms are then added whenever they can be reached without an extra shroud — a
 * chest is always worth extra torches, never an extra shroud. Which of the equally
 * short ways out is taken, and how the branches join, is settled by the whole
 * route's torches (see `chestTours`): a way out past the chests beats one that
 * hugs the wall and walks back for them.
 *
 * The reveal objective sits above the shortest-path cost, not inside it: a
 * single Dijkstra cost cannot rank reveals above torches without negative edges
 * (a room can uncover several unknowns at once). So the base min-shroud route is
 * compared against routes that detour through one revealing room, and the one
 * uncovering the most *unique* unknown rooms (then fewest torches) wins — one
 * detour at a time, so it opens up the floor without carpet-revealing. A
 * sub-torch reveal bonus still breaks ties inside each Dijkstra sub-path.
 *
 * That is the order of `tieBreak: 'reveals'`, where the expected fight time decides last. Under `tieBreak: 'time'`
 * the time decides first between routes equal on shrouds, chests and torches, and the rooms uncovered only when the
 * times are equal too, or none is known. One reveal keeps its place above the time: a step whose hidden rooms could
 * still save a shroud or a torch (`couldShorten` below).
 *
 * A reveal detour has to earn its rooms. One that costs nothing — an
 * equal-length route that uncovers more — is always taken; one that costs
 * torches is taken only when some possible content behind the rooms it would
 * uncover could make the whole route cheaper than the route already planned.
 * That is decided by re-routing with those rooms priced at the best they could
 * possibly turn out to be, which lower-bounds what the detour could ever buy:
 * if even the best case cannot beat the base route, the reveal is provably
 * useless and the plan walks past it instead of stepping aside for it.
 *
 * The economy prices route COST — shrouds, then torches — and nothing else. It
 * therefore prunes a detour whose only possible payoff is a chest behind the
 * rooms it would uncover, and in the optimistic posture (nothing hidden costed
 * as a shroud) a reveal cannot make a route cheaper at all, so every
 * torch-costing reveal detour is pruned there. That is the intended trade: on a
 * 23-room floor, stepping aside on the chance of a chest is several rooms spent
 * to learn nothing, and the chest graft below still collects every treasure the
 * floor has actually shown.
 *
 * Pure function so the routing logic is testable without DOM or sims.
 * @param {Array<Object|null>} tiles - Flat grid, null = wall; entries carry
 *   { cleared, isEntrance, needsShroud, isTreasure, isExit, isUnknown, seconds? }; `seconds` is a
 *   room's expected clear time, a tie-break (see `timeCost`). The entrance and the exit are never hidden,
 *   whatever `isUnknown` says: what they are is known from where they are
 * @param {number} cols - Grid width
 * @param {Object} [options]
 * @param {'reveals'|'time'} [options.tieBreak='reveals'] - What settles two routes that cost and collect the same
 * @param {'all'|'near'|'none'} [options.chests='all'] - Which treasure rooms are worth extra torches: all of them, those
 *   that add at most `CHEST_NEAR_ROOMS` rooms besides themselves (see `nearChestSets`), or none. One that lies on the way
 *   out is opened in any case. Never one that needs an extra shroud
 * @param {{torches: number, shrouds: number}} [options.cap] - Supplies to stay within (`computeLabyrinthPathWithin`)
 * @param {number} [options.paid] - The room being run now, whose torch is spent and whose fight goes on whichever way the
 *   route goes: under a cap or `tieBreak: 'time'` neither counts when routes are ranked. The `torches` returned leave it
 *   out under a cap only
 * @returns {Object|null} { route: Set<number>, chests: Set<number>,
 *   exitRoute: Set<number> (the rooms on the way out, before the chest branches were added),
 *   chestBranch: Set<number> (rooms entered only to reach a chest, the chest rooms themselves not included), shrouds,
 *   torches (rooms entered, so not the shrouded ones), rooms (every room on the route, shrouded or not),
 *   target } or null when there is no start/exit/route
 */
export function computeLabyrinthPath(tiles, cols, options = {}) {
    // Supply caps, only when the caller already knows today's route does not fit them (see
    // computeLabyrinthPathWithin); without them every line below behaves exactly as it always has
    const cap = options.cap || null;
    const timeFirst = options.tieBreak === 'time';
    // The room being run now, its torch already spent and its fight under way: it costs nothing more to finish. The
    // order of 'reveals' has always charged it unless a cap was given
    const paid = (cap || timeFirst) && Number.isInteger(options.paid) ? options.paid : -1;
    const target = tiles.findIndex((t) => t?.isExit && !t.cleared);
    const targetIdx = target >= 0 ? target : tiles.findIndex((t) => t?.isExit);
    if (targetIdx < 0) return null;

    const neighbors = adjacentRooms(tiles.length, cols);
    const isFreeGround = (idx) => tiles[idx] && (tiles[idx].cleared || tiles[idx].isEntrance);
    const sources = joinedGround(tiles, neighbors);
    if (!sources.length) return null;

    // Reveal tie-break: among routes tying on shrouds and torches, prefer the
    // one that uncovers the most unknown rooms rather than Dijkstra's arbitrary
    // wall-hugging pick. Entering a room reveals the unknown rooms next to it
    // (and the room itself when it is the unknown one), so each earns a bonus
    // scaled below a single torch: the most a whole route can earn is
    // (5 tiles) × epsilon < 1, so the bonus never overturns a torch or shroud
    // and only decides between otherwise-equal routes. The per-tile sum can
    // count an unknown adjacent to two route tiles more than once — harmless
    // for a tie-break.
    const revealEpsilon = 1 / (5 * tiles.length + 1);
    // Rooms a beacon or a step beside them would still tell something about: never the entrance or the exit
    const unseen = tiles.map((t) => !!t?.isUnknown && !t.isExit && !t.isEntrance);
    const revealScore = (idx) => {
        let score = unseen[idx] ? 1 : 0;
        for (const nb of neighbors(idx)) {
            if (unseen[nb]) score++;
        }
        return score;
    };

    // Clear-time tie-break, the last key under 'reveals': among routes equal on shrouds, chests, torches and the
    // reveal tie-break, the one whose fights take less expected time. Scaled so a whole route's time
    // stays below half of one reveal step, so it only ever decides between exact ties. A room with
    // no time yet (not simmed, unrevealed, unjudged) counts as the slowest timed room on the floor,
    // never as fast; a floor with no times at all adds nothing, which is today's order. Rooms that
    // involve no fight (shrouded, treasure, the exit) count nothing.
    const addsTime = (t) => t && !t.needsShroud && !t.isTreasure && !t.isExit && !t.cleared && !t.isEntrance;
    const knownSeconds = tiles.map((t) =>
        addsTime(t) && Number.isFinite(t.seconds) && t.seconds >= 0 ? t.seconds : null
    );
    const slowest = Math.max(0, ...knownSeconds.filter((v) => v !== null));
    const timeEpsilon = slowest > 0 ? revealEpsilon / (2 * (slowest * tiles.length + 1)) : 0;
    const timeCost = (idx) => {
        const t = tiles[idx];
        if (!timeEpsilon || !addsTime(t)) return 0;
        return timeEpsilon * (knownSeconds[idx] ?? slowest);
    };

    // The keys of `tieBreak: 'time'`, packed into one whole number: shrouds, then rooms, then time, then reveals.
    // Fractions of a torch, as above, cannot hold them: beside 64 shrouds of 1e6 a double has no room left for a
    // reveal below a second of time. Whole numbers under 2^53 add up exactly, so ties are real ties. The time is
    // counted in steps as fine as the bits left allow (20 microseconds on a floor whose slowest room takes 1000
    // seconds, 20 milliseconds at a million), and half the range stays free for the sums the chest search tries.
    // A room pays for the reveals it does not make rather than earning those it does, so no cost is ever negative;
    // routes that tie have as many rooms, so the fewest missed is the most made.
    const REVEALS_MAX = 5;
    const timeUnit = REVEALS_MAX * tiles.length + 1;
    const timeStepsMax = Math.floor(2 ** 52 / (timeUnit * (tiles.length + 1) ** 2)) - 1;
    const roomUnit = timeUnit * (timeStepsMax + 1);
    const shroudUnit = roomUnit * (tiles.length + 1);
    // Rounded down, so a whole floor of the slowest room stays within `timeStepsMax`
    const stepsPerSecond = slowest > 0 ? timeStepsMax / (slowest * tiles.length) : 0;
    const timeSteps = (idx) =>
        addsTime(tiles[idx]) && idx !== paid ? Math.floor(stepsPerSecond * (knownSeconds[idx] ?? slowest)) : 0;
    const missedReveals = (idx) => REVEALS_MAX - revealScore(idx);
    /** What one shroud weighs in `enterCost`: more than all the rooms of the floor */
    const shroudWeight = timeFirst ? shroudUnit : PATH_SHROUD_WEIGHT;

    // The room being run now is already paid for, so it costs nothing to route through
    const paidFor = (idx) => idx === paid && !tiles[idx]?.needsShroud;

    // Entering a tile costs shrouds*W + 1 torch when uncleared, less the reveal
    // tie-break bonus; cleared tiles, the entrance, and tiles already on the
    // route are free. Walls are impassable.
    //
    // `bestCase` is the set of still-hidden rooms to price at the best they
    // could possibly turn out to be: one torch, never a shroud. A reveal can
    // only ever tell you a room is cheaper than the pessimistic posture assumed
    // — it cannot make a room free (only walking it clears it) and cannot take
    // a room off the grid — so that is a true lower bound on what a reveal can
    // buy, which is what makes the detour economy below provable rather than a
    // guess.
    const enterCost = (idx, routeSet, bestCase) => {
        const t = tiles[idx];
        if (!t) return null;
        if (t.cleared || t.isEntrance || paidFor(idx) || routeSet.has(idx)) return 0;
        const shroud = t.needsShroud && !bestCase?.has(idx);
        if (timeFirst) {
            const rest = roomUnit + missedReveals(idx);
            return shroud ? shroudUnit + rest : rest + timeUnit * timeSteps(idx);
        }
        return shroud
            ? PATH_SHROUD_WEIGHT + 1 - revealEpsilon * revealScore(idx)
            : 1 - revealEpsilon * revealScore(idx) + timeCost(idx);
    };

    // What `enterCost` says of every room with none on the route: the same for each of the many searches below
    const plainCost = Float64Array.from(tiles, (_, i) => enterCost(i, new Set()) ?? Infinity);
    /** `until` is the only room asked about, when there is one: the search ends once the way there is settled */
    const dijkstra = (sourceIndices, routeSet, bestCase, until = -1) => {
        const n = tiles.length;
        const costs = plainCost.slice();
        if (bestCase) for (const i of bestCase) costs[i] = enterCost(i, routeSet, bestCase) ?? Infinity;
        for (const i of routeSet) if (tiles[i]) costs[i] = 0;
        const dist = new Array(n).fill(Infinity);
        const prev = new Array(n).fill(-1);
        // Rooms not settled yet at their distance, settled ones at Infinity, so one scan finds the next room
        const open = new Float64Array(n).fill(Infinity);
        for (const i of sourceIndices) dist[i] = open[i] = 0;
        for (;;) {
            let u = -1;
            let best = Infinity;
            for (let i = 0; i < n; i++) {
                if (open[i] < best) {
                    best = open[i];
                    u = i;
                }
            }
            if (u < 0 || u === until) break;
            open[u] = Infinity;
            for (const v of neighbors(u)) {
                const sum = best + costs[v];
                if (sum < dist[v]) {
                    dist[v] = open[v] = sum;
                    prev[v] = u;
                }
            }
        }
        return { dist, prev };
    };

    const tracePath = (prev, end, stopSet) => {
        const path = [];
        let cur = end;
        while (cur >= 0 && !stopSet.has(cur)) {
            path.push(cur);
            cur = prev[cur];
        }
        return path;
    };

    // Base route: cleared region → floor exit
    const routeSet = new Set();
    const sourceSet = new Set(sources);
    const base = dijkstra(sources, routeSet);
    if (!Number.isFinite(base.dist[targetIdx])) return null;
    for (const idx of tracePath(base.prev, targetIdx, sourceSet)) routeSet.add(idx);

    // The supply budget, only when a cap was given. A room entered costs a torch; a shrouded room is
    // cleared without entering and costs a shroud instead. Only rooms the planner already marks
    // `needsShroud` are ever shrouded: a spare shroud is not spent on a room the plan can fight.
    // `budgetSearch` is a Dijkstra over (room, shrouds used so far) whose cost is torches (plus the
    // same sub-torch tie-breaks the base search uses), so for every shroud count up to the cap it
    // knows the fewest torches that reach each room — the exact (shrouds, torches) frontier the
    // combined budget is checked against.
    // Inside one shroud count the search ranks fewest torches, then fewest shrouds spent on a guessed
    // room (unrevealed, or revealed but not judged — the ? posture) over a revealed unclearable one, then
    // the reveal and clear-time tie-breaks. Scaled so each key outweighs everything below it in total:
    // guessed shrouds add at most half a torch, the tie-breaks less than one guessed shroud.
    const guessStep = 1 / (2 * (tiles.length + 1));
    const tieScale = guessStep / 2;
    // The same keys under 'time' are whole numbers again: a torch outweighs every guessed shroud, one of those every
    // clear time and that every reveal
    const torchCost = timeFirst ? shroudUnit : 1;
    const guessCost = timeFirst ? roomUnit : guessStep;
    const budgetSearch = (sourceIndices, onRoute, maxShrouds) => {
        const width = maxShrouds + 1;
        const size = tiles.length * width;
        const dist = new Array(size).fill(Infinity);
        const torchCount = new Array(size).fill(0);
        const prev = new Array(size).fill(-1);
        const done = new Array(size).fill(false);
        const heap = [];
        const push = (key, state) => {
            heap.push([key, state]);
            let i = heap.length - 1;
            while (i > 0) {
                const up = (i - 1) >> 1;
                if (heap[up][0] <= heap[i][0]) break;
                [heap[up], heap[i]] = [heap[i], heap[up]];
                i = up;
            }
        };
        const pop = () => {
            const top = heap[0];
            const last = heap.pop();
            if (heap.length) {
                heap[0] = last;
                let i = 0;
                for (;;) {
                    const l = 2 * i + 1;
                    const r = l + 1;
                    let m = i;
                    if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
                    if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
                    if (m === i) break;
                    [heap[m], heap[i]] = [heap[i], heap[m]];
                    i = m;
                }
            }
            return top;
        };
        for (const s of sourceIndices) {
            dist[s * width] = 0;
            push(0, s * width);
        }
        while (heap.length) {
            const [key, state] = pop();
            if (done[state] || key > dist[state]) continue;
            done[state] = true;
            const u = Math.floor(state / width);
            const su = state % width;
            for (const v of neighbors(u)) {
                const t = tiles[v];
                if (!t) continue;
                let sv = su;
                let cost = 0;
                let torch = 0;
                if (!(t.cleared || t.isEntrance || onRoute.has(v))) {
                    if (t.needsShroud) {
                        sv = su + 1;
                        if (sv > maxShrouds) continue;
                        // A shroud spent on a room only guessed to need one, rather than one seen to
                        if (t.isUnknown || t.unjudged) cost = guessCost;
                    } else {
                        torch = v === paid ? 0 : 1;
                        // Never below zero: the paid room costs no torch, so its reveal discount alone would make
                        // the edge negative, and beside an isolated cleared room that is a negative cycle that
                        // never settles (the trace below then loops for ever and freezes the tab)
                        const ties = timeFirst
                            ? torch * (timeUnit * timeSteps(v) + missedReveals(v))
                            : tieScale * (timeCost(v) - revealEpsilon * revealScore(v));
                        cost = Math.max(0, torch * torchCost + ties);
                    }
                }
                const next = v * width + sv;
                if (dist[state] + cost < dist[next]) {
                    dist[next] = dist[state] + cost;
                    torchCount[next] = torchCount[state] + torch;
                    prev[next] = state;
                    push(dist[next], next);
                }
            }
        }
        // The fewest-shroud way to `goal` within `maxTorches`, or null; `stop` ends the trace
        const reach = (goal, maxTorches, stop) => {
            for (let s = 0; s <= maxShrouds; s++) {
                const state = goal * width + s;
                if (!Number.isFinite(dist[state]) || torchCount[state] > maxTorches) continue;
                const rooms = [];
                const seen = new Set();
                let cur = state;
                while (cur >= 0 && !stop.has(Math.floor(cur / width))) {
                    // A predecessor cycle can only come from a cost bug; never trace it for ever
                    if (seen.has(cur)) return null;
                    seen.add(cur);
                    rooms.push(Math.floor(cur / width));
                    cur = prev[cur];
                }
                return { rooms, shrouds: s, torches: torchCount[state] };
            }
            return null;
        };
        // The fewest torches that reach `goal` with any shroud count up to the cap
        const minTorches = (goal) => {
            let best = Infinity;
            for (let s = 0; s <= maxShrouds; s++) {
                if (Number.isFinite(dist[goal * width + s])) best = Math.min(best, torchCount[goal * width + s]);
            }
            return best;
        };
        return { reach, minTorches };
    };

    // Treasure rooms still to open that the player wants opened
    const isChest = (i) => !!tiles[i]?.isTreasure && !tiles[i].cleared;
    const nearOnly = options.chests === 'near';
    const wanted = options.chests === 'none' ? [] : tiles.map((_, i) => i).filter(isChest);
    /** Whether a branch to a chest is short enough: the rooms it adds, less the chests, which are what it is for */
    const isNear = (branch) => {
        if (!nearOnly) return true;
        const added = [...branch].filter(
            (i) => !isChest(i) && !tiles[i].cleared && !tiles[i].isEntrance && !paidFor(i)
        );
        return added.length <= CHEST_NEAR_ROOMS;
    };
    // Set when the way out under 'time' is one taken for a reveal that could still save supplies
    let keptForSaving = false;

    // Reveal-value candidate selection. A shortest-path cost cannot itself rank
    // "reveal more rooms" above torches without going negative (a room can
    // uncover several unknowns, which would make an edge cheaper than free), so
    // the reveal objective lives one level up: keep the min-shroud base route,
    // then compare it against routes that detour through one revealing room and
    // take whichever uncovers the most *unique* unknown rooms, then the fewest
    // torches. One detour at a time bounds it — the plan will step aside to
    // reveal more of the floor, but never carpet-reveals, and a step that costs
    // torches has to clear the detour economy below. Reveals rank above torches,
    // never a shroud.
    const routeTiles = (set) => [...set].filter((i) => tiles[i] && !tiles[i].cleared && !tiles[i].isEntrance);
    const shroudsOf = (set, bestCase) =>
        routeTiles(set).filter((i) => tiles[i].needsShroud && !bestCase?.has(i)).length;
    // The room being run now is on the bill only until its torch is spent
    const paidIn = (set) => (paid >= 0 && set.has(paid) && !tiles[paid]?.needsShroud && !tiles[paid]?.cleared ? 1 : 0);
    // What two routes are ranked by: the torches still to spend under 'time', while 'reveals' counts the paid room too
    const torchesOf = (set) => routeTiles(set).length - (timeFirst ? paidIn(set) : 0);
    // Distinct unknown rooms a route uncovers: each route room, and its unknown
    // neighbours, counted once via a set (no double-count of a shared corner).
    const uniqueReveals = (set) => {
        const seen = new Set();
        for (const idx of routeTiles(set)) {
            if (unseen[idx]) seen.add(idx);
            for (const nb of neighbors(idx)) if (unseen[nb]) seen.add(nb);
        }
        return seen.size;
    };
    // Expected fight time of a route in `timeSteps`, whole numbers, so equal times compare equal
    const timeOf = (set) => routeTiles(set).reduce((sum, i) => sum + timeSteps(i), 0);
    // Cheapest route from the cleared region to the exit that passes through one
    // room, or null if that room or the exit beyond it is unreachable, or the way
    // to the room alone takes more shrouds than the base route: no caller has a
    // use for such a one. Without a best case the way to every room is the base
    // search, already done.
    const routeThrough = (waypoint, bestCase) => {
        const toWp = bestCase ? dijkstra(sources, new Set(), bestCase, waypoint) : base;
        if (!Number.isFinite(toWp.dist[waypoint])) return null;
        const set = new Set(tracePath(toWp.prev, waypoint, sourceSet));
        if (shroudsOf(set, bestCase) > minShrouds) return null;
        const stop = new Set([...sourceSet, ...set]);
        const toExit = dijkstra([...sources, ...set], set, bestCase, targetIdx);
        if (!Number.isFinite(toExit.dist[targetIdx])) return null;
        for (const idx of tracePath(toExit.prev, targetIdx, stop)) set.add(idx);
        return set;
    };

    // Where the search under 'time' is not exact (a reveal it had to keep, a cap, more chests than the exact search
    // takes) the order of 'reveals' can happen on a cheaper route. Then that one is the answer: the faster choice never
    // costs a chest, a shroud or a torch the other would have saved
    const orUsual = (path) => {
        if (!timeFirst || !(keptForSaving || cap || wanted.length > CHEST_SEARCH_MAX)) return path;
        const usual = computeLabyrinthPath(tiles, cols, { ...options, tieBreak: 'reveals' });
        const by =
            path.chests.size - usual.chests.size ||
            usual.shrouds - path.shrouds ||
            entriesOf(usual.route) - entriesOf(path.route) ||
            timeOf(usual.route) - timeOf(path.route);
        return by < 0 ? usual : path;
    };

    const minShrouds = shroudsOf(routeSet);
    const baseTorches = torchesOf(routeSet);

    // Torches a route spends: the rooms it enters, so not the ones it shrouds
    const entriesOf = (set) => routeTiles(set).length - shroudsOf(set) - paidIn(set);

    // Under a torch cap the way out itself may not fit. Then the way out becomes the one with the
    // fewest shrouds (within the shroud cap) whose torches fit — a shroud spent on a room the plan
    // would otherwise detour around saves the torches of the detour. It takes no reveal detour. When
    // no way out fits at all, nothing is routed to the exit: the caller is told what it would need.
    let reshaped = false;
    if (cap && entriesOf(routeSet) > cap.torches) {
        const search = budgetSearch(sources, new Set(), cap.shrouds);
        const fit = search.reach(targetIdx, cap.torches, sourceSet);
        if (!fit) {
            // The exit is out of reach this run. What the supplies held can still do is open chests:
            // grafted one at a time, the one costing the fewest shrouds (then torches) first, each from
            // the cleared ground and the rooms already planned, while both caps hold. Rooms are entered
            // from cleared ground, so there is no walk back to pay for.
            routeSet.clear();
            const chests = new Set();
            let shroudsLeft = cap.shrouds;
            let torchesLeft = cap.torches;
            let pool = [...wanted];
            while (pool.length) {
                const stop = new Set([...sourceSet, ...routeSet]);
                const run = budgetSearch([...stop], routeSet, shroudsLeft);
                let best = null;
                for (const idx of pool) {
                    const way = run.reach(idx, torchesLeft, stop);
                    if (!way || !isNear(way.rooms)) continue;
                    if (
                        !best ||
                        way.shrouds < best.shrouds ||
                        (way.shrouds === best.shrouds && way.torches < best.torches) ||
                        (timeFirst &&
                            way.shrouds === best.shrouds &&
                            way.torches === best.torches &&
                            timeOf(new Set(way.rooms)) < timeOf(new Set(best.rooms)))
                    ) {
                        best = way;
                    }
                }
                if (!best) break;
                for (const idx of best.rooms) routeSet.add(idx);
                shroudsLeft -= best.shrouds;
                torchesLeft -= best.torches;
                for (const idx of routeSet) if (tiles[idx]?.isTreasure) chests.add(idx);
                pool = pool.filter((idx) => !routeSet.has(idx));
            }
            let shrouds = 0;
            let torches = 0;
            for (const idx of routeSet) {
                if (tiles[idx].cleared || tiles[idx].isEntrance) continue;
                if (tiles[idx].needsShroud) shrouds++;
                else if (idx !== paid) torches++;
            }
            const chestBranch = new Set([...routeSet].filter((idx) => !tiles[idx].isTreasure));
            return orUsual({
                route: routeSet,
                exitRoute: new Set(),
                chests,
                chestBranch,
                shrouds,
                torches,
                rooms: shrouds + torches,
                target: null,
                budget: {
                    limited: true,
                    reshaped: false,
                    exitOutOfReach: true,
                    exitTorches: search.minTorches(targetIdx),
                },
            });
        }
        routeSet.clear();
        for (const idx of fit.rooms) routeSet.add(idx);
        reshaped = true;
    }

    // Rooms a step into `r` would uncover: `r` itself when it is the hidden one,
    // and its hidden neighbours.
    const hiddenAt = (r) => {
        const hidden = new Set();
        if (unseen[r]) hidden.add(r);
        for (const nb of neighbors(r)) {
            if (unseen[nb]) hidden.add(nb);
        }
        return hidden;
    };

    // Detour economy. A reveal that costs nothing — a route of the same length
    // that happens to uncover more — is always worth taking. A reveal that costs
    // torches has to be able to pay for itself: only if some possible content
    // behind those rooms could make the whole route cheaper than the best route
    // already known is the detour worth a step. Pricing the rooms `r` would
    // uncover at their best possible outcome (see `enterCost`) and re-routing
    // through `r` gives a lower bound on what the detour could ever cost; when
    // even that cannot beat the base route, no reveal there can, and the detour
    // is provably useless rather than merely unpromising.
    //
    // A grid carrying walls is the one case that cannot be bounded: a wall is
    // indistinguishable from a room the caller chose to treat as impassable, so
    // there is no telling what a reveal would open up. Keep the old
    // reveal-everything behaviour there rather than guessing. (Real labyrinth
    // floors have no walls — every cell is a room — so this is the "avoid
    // unrevealed rooms" posture, where nothing is flagged unknown anyway.)
    const unboundable = tiles.some((t) => !t);
    const couldShorten = (r) => {
        if (unboundable) return true;
        const hidden = hiddenAt(r);
        if (!hidden.size) return false;
        const optimistic = routeThrough(r, hidden);
        if (!optimistic) return false;
        const shrouds = shroudsOf(optimistic, hidden);
        if (shrouds !== minShrouds) return shrouds < minShrouds;
        return torchesOf(optimistic) < baseTorches;
    };

    let bestReveals = uniqueReveals(routeSet);
    let bestTorches = baseTorches;
    // Under 'time' the base route is already the fastest of its length, so a reveal is only taken where it could
    // still save supplies (today's rank, and the way out is then held to it below) or where it costs no time
    let bestTime = timeFirst ? timeOf(routeSet) : 0;
    // A way out reshaped to fit the torches takes no reveal detour on top
    for (let r = 0; !reshaped && r < tiles.length; r++) {
        const t = tiles[r];
        if (!t || t.cleared || t.isEntrance || sourceSet.has(r)) continue;
        // Only rooms that would actually uncover something are worth a detour.
        if (!unseen[r] && !neighbors(r).some((nb) => unseen[nb])) continue;
        const cand = routeThrough(r);
        if (!cand || shroudsOf(cand) !== minShrouds) continue; // never an extra shroud
        if (cap && entriesOf(cand) > cap.torches) continue; // a reveal the torches held cannot pay for
        const reveals = uniqueReveals(cand);
        const torches = torchesOf(cand);
        if (timeFirst) {
            const time = timeOf(cand);
            const outranks =
                reveals > bestReveals ||
                (reveals === bestReveals && (torches < bestTorches || (torches === bestTorches && time < bestTime)));
            if (!outranks) continue;
            const saving = couldShorten(r);
            if (!saving && (keptForSaving || torches !== bestTorches || time !== bestTime)) continue;
            keptForSaving = saving;
            bestReveals = reveals;
            bestTorches = torches;
            bestTime = time;
            routeSet.clear();
            for (const idx of cand) routeSet.add(idx);
            continue;
        }
        if (torches > baseTorches && !couldShorten(r)) continue; // a reveal that can never pay
        if (reveals > bestReveals || (reveals === bestReveals && torches < bestTorches)) {
            bestReveals = reveals;
            bestTorches = torches;
            routeSet.clear();
            for (const idx of cand) routeSet.add(idx);
        }
    }

    // Everything routed so far is on the way to the exit; the treasure branches
    // added next are detours you take for loot, not to get out. Snapshot the
    // exit route here so the two can be told apart when the plan is drawn.
    let exitRoute = new Set(routeSet);

    // The most chests no extra shroud is needed for, on the fewest torches in all. The way out itself may
    // move to pass the chests, but only to one just as good: as many shrouds, as many torches, uncovering
    // no fewer rooms. Only when that leaves out a chest a longer way out would open is a longer one looked
    // at. A way out that already pays for a reveal, or was reshaped to fit the torches, stays as it is and
    // only the branches are searched. Under a torch cap or 'time' the reveal is given up where that opens a chest more.
    if (wanted.length && wanted.length <= CHEST_SEARCH_MAX) {
        const lineShrouds = shroudsOf(exitRoute);
        const lineReveals = uniqueReveals(exitRoute);
        // Under 'time' only a way out held to a reveal that could save supplies refuses to give reveals up
        const guardReveals = !timeFirst || keptForSaving;
        const treesFrom = (ground, kept) =>
            chestTrees({
                n: tiles.length,
                neighbors,
                cost: Float64Array.from(tiles, (_, i) => enterCost(i, kept) ?? Infinity),
                ground,
                chests: wanted,
            });
        // Every search that may move the way out grows from the same ground, and is asked for by one of two steps
        let freeTrees = null;
        const toured = new Map();
        const freeTours = (step) => {
            if (!toured.has(step)) {
                toured.set(step, chestTours((freeTrees ??= treesFrom(sources, new Set())), targetIdx, step));
            }
            return toured.get(step);
        };
        // The chest sets the player's choice allows, null for any
        let allowed = null;
        const search = (lineFixed, step, guarded = guardReveals) => {
            const tours = lineFixed
                ? chestTours(treesFrom([...sources, ...exitRoute], exitRoute), sources[0], step)
                : freeTours(step);
            for (const tour of tours) {
                if (allowed && !allowed.has(tour.set)) continue;
                const { line, rooms } = tour.trace();
                const way = lineFixed ? exitRoute : line;
                const route = new Set([...way, ...rooms]);
                if (shroudsOf(route) > lineShrouds) continue;
                if (cap && entriesOf(route) > cap.torches) continue;
                if (guarded && uniqueReveals(way) < lineReveals) continue;
                return { way, route, size: [...route].filter((i) => tiles[i].isTreasure).length };
            }
            return null;
        };
        const torchesIn = (found) => torchesOf(found.route);
        // Whole rooms and shrouds to each room, without the sub-torch tie-breaks (always under one torch in
        // all), so "just as short" is never a matter of rounding
        const whole = (i) =>
            timeFirst ? Math.floor(base.dist[i] / roomUnit) : Math.ceil(base.dist[i] - revealEpsilon / 2);
        const wholeShroud = timeFirst ? shroudUnit / roomUnit : PATH_SHROUD_WEIGHT;
        const wholeStep = (i) => {
            if (!tiles[i]) return Infinity;
            if (tiles[i].cleared || tiles[i].isEntrance || paidFor(i)) return 0;
            return tiles[i].needsShroud ? wholeShroud + 1 : 1;
        };
        const lineFree = !reshaped && torchesOf(exitRoute) === baseTorches;
        const asShort = (u, v) => whole(v) === whole(u) + wholeStep(v);
        // From the way out as it is, and those as good that pass some set of chests for the least
        const setsNear = (free, guarded) => {
            const ways = (free ? freeTours(asShort) : [])
                .map((tour) => tour.trace().line)
                .filter((way) => shroudsOf(way) <= lineShrouds && !(guarded && uniqueReveals(way) < lineReveals));
            return nearChestSets({
                tiles,
                neighbors,
                chests: wanted,
                ground: sourceSet,
                isFree: (i) => isFreeGround(i) || paidFor(i),
                ways: [exitRoute, ...ways],
            });
        };
        if (nearOnly) allowed = setsNear(lineFree, guardReveals);
        let best = lineFree ? search(false, asShort) : null;
        const branches = search(true);
        const cheaper = (a, b) =>
            torchesIn(a) < torchesIn(b) ||
            (timeFirst && torchesIn(a) === torchesIn(b) && timeOf(a.route) < timeOf(b.route));
        if (
            branches &&
            (!best || branches.size > best.size || (branches.size === best.size && cheaper(branches, best)))
        ) {
            best = branches;
        }
        // Under 'time' a longer way out is looked at in any case: where it shares more with the chest branches the
        // whole route can come out as short and faster, or shorter
        if (lineFree && best && (timeFirst || best.size < wanted.length)) {
            const longer = search(false);
            if (
                longer &&
                (longer.size > best.size || (timeFirst && longer.size === best.size && cheaper(longer, best)))
            ) {
                best = longer;
            }
        }
        // Torches that do not pay for every chest go on a chest before a reveal: the way out gives its reveal up
        // where that opens one more. With every chest opened, or none gained, it keeps it. Under 'time' a reveal
        // only ranks above the time, so it is given up without a cap too, where its way out leads past fewer chests
        if ((cap || timeFirst) && !reshaped && (guardReveals || !lineFree) && (best?.size ?? 0) < wanted.length) {
            if (nearOnly) allowed = setsNear(true, false);
            const plain = search(false, undefined, false);
            if (plain && plain.size > (best?.size ?? 0)) best = plain;
        }
        if (best) {
            exitRoute = new Set(best.way);
            routeSet.clear();
            for (const idx of best.route) routeSet.add(idx);
        }
    }

    // A floor with more treasure rooms than the search takes: graft on every one reachable without an extra
    // shroud, cheapest branch (fewest torches) first
    const chests = new Set();
    for (const idx of routeSet) {
        if (tiles[idx]?.isTreasure) chests.add(idx);
    }
    let pool = [];
    for (let i = 0; i < tiles.length; i++) {
        if (wanted.length <= CHEST_SEARCH_MAX) break;
        if (tiles[i]?.isTreasure && !tiles[i].cleared && !routeSet.has(i)) pool.push(i);
    }
    while (pool.length) {
        const run = dijkstra([...sourceSet, ...routeSet], routeSet);
        let bestChest = -1;
        let bestCost = Infinity;
        for (const idx of pool) {
            if (run.dist[idx] < bestCost) {
                bestCost = run.dist[idx];
                bestChest = idx;
            }
        }
        if (bestChest < 0 || bestCost >= shroudWeight) break;
        const stopSet = new Set([...sourceSet, ...routeSet]);
        const branch = tracePath(run.prev, bestChest, stopSet);
        // Nor is any other chest near when the cheapest branch left is too long
        if (!isNear(branch)) break;
        // The cheapest branch left does not fit the torches held, so none of the others does either
        if (cap && entriesOf(new Set([...routeSet, ...branch])) > cap.torches) break;
        for (const idx of branch) routeSet.add(idx);
        chests.add(bestChest);
        pool = pool.filter((idx) => !routeSet.has(idx));
    }

    // A torch is spent entering a room. A shroud clears the room without entering it, and cleared rooms are free
    let shrouds = 0;
    let torches = 0;
    let rooms = 0;
    for (const idx of routeSet) {
        const t = tiles[idx];
        if (!t || t.cleared || t.isEntrance) continue;
        rooms++;
        if (t.needsShroud) shrouds++;
        // Without a cap the caller takes the paid room off the bill (`torchBill`)
        else if (!cap || idx !== paid) torches++;
    }

    // Rooms the plan enters only to reach a chest — on the route but not on the
    // way out, and not a treasure tile themselves. The drawing colors these
    // apart from the exit-critical rooms so an optional loot detour reads as one.
    const chestBranch = new Set();
    for (const idx of routeSet) {
        if (!exitRoute.has(idx) && !tiles[idx]?.isTreasure) chestBranch.add(idx);
    }

    const path = { route: routeSet, exitRoute, chests, chestBranch, shrouds, torches, rooms, target: targetIdx };
    if (cap) path.budget = { limited: true, reshaped, exitOutOfReach: false };
    return orUsual(path);
}

/** The rooms of the shortest way across a floor, corner to corner, the exit included */
const roomsAcross = (floor) => 2 * (labyrinthGridSize(floor) - 1);

/** The share of the fights and skilling rooms only a shroud will do for, by those in sight and `ROOMS_ASSUMED` */
function shroudShare(tiles) {
    const judged = tiles.filter(
        (t) => t && !t.cleared && !t.isUnknown && !t.unjudged && !t.isTreasure && !t.isExit && !t.isEntrance
    );
    const needing = judged.filter((t) => t.needsShroud).length;
    return (needing + ROOMS_ASSUMED / 2) / (judged.length + ROOMS_ASSUMED);
}

/**
 * How many more floors each supply lasts when the floors to come are run on the usual route.
 *
 * That route goes round the rooms only a shroud will do for, so it takes few shrouds until most rooms are such. A floor is
 * 20 levels harder than the one before, and the share of them grows by about `SHARE_GROWTH`. With all of them such it still
 * takes torches, for the exit and chests: `MOST_SHROUDED` of the rooms are shrouded then.
 *
 * @param {number} floor - The floor being run
 * @param {number} share - `shroudShare` of it
 * @param {{torches: number, shrouds: number}} left - What is left after this floor
 * @returns {{torches: number, shrouds: number, either: number}} Floors, with a fraction. `either` is how many the two pay
 *   for when a shroud does for a torch too
 */
function floorsToCome(floor, share, left) {
    const lasts = { torches: null, shrouds: null, either: null };
    const have = { ...left, either: left.torches + left.shrouds };
    for (let k = 1; k <= FLOORS_LOOKED_AHEAD; k++) {
        const rooms = roomsAcross(floor + k);
        const shrouded = rooms * MOST_SHROUDED * Math.min(1, share + SHARE_GROWTH * k) ** SHROUDED_POWER;
        const takes = { torches: rooms - shrouded, shrouds: shrouded, either: rooms };
        for (const kind of Object.keys(takes)) {
            if (lasts[kind] === null && have[kind] < takes[kind]) lasts[kind] = k - 1 + have[kind] / takes[kind];
            have[kind] -= takes[kind];
        }
    }
    for (const kind of Object.keys(lasts)) lasts[kind] ??= FLOORS_LOOKED_AHEAD;
    return lasts;
}

/**
 * How many more floors a run lasts on what is left when a shroud may do for a torch: until the shrouds the usual route
 * cannot do without are gone, or the two together, or the torches nothing else will do for
 * @param {number} floor
 * @param {number} share
 * @param {{torches: number, shrouds: number}} left - Below zero for a route that does not fit
 */
function runLasts(floor, share, left) {
    if (left.torches < 0 || left.shrouds < 0) return 0;
    const lasts = floorsToCome(floor, share, left);
    return Math.min(lasts.shrouds, lasts.either, left.torches / TORCHES_KEPT);
}

/**
 * Whether torches are what the run will end for: on the usual route they last under `SHORT_FLOORS_AHEAD` more floors, and
 * the shrouds a whole floor longer. When the shrouds go first, one spent for a torch costs a floor, so nothing changes then.
 * Short as well when this is the last floor anyway, as what is left pays for no other: then a chest is worth all of it.
 */
function torchesAreShort(floor, tiles, left) {
    const lasts = floorsToCome(floor, shroudShare(tiles), left);
    if (left.torches < 1 || lasts.either < 1) return true;
    return lasts.torches < SHORT_FLOORS_AHEAD && lasts.torches + 1 < lasts.shrouds;
}

/**
 * Whether no shroud of a tier can fail on a floor. A room above what the tier is made for may stay closed, so a shroud that
 * can fail is not spent on one that could have been entered. A tier that is not known counts as one that can.
 */
const shroudsHold = (tier, floor) => shroudFailChance(tier, labyrinthFloorLevelBand(floor)?.maxLevel) === 0;

/**
 * The route while torches are short. Entering a room takes a torch and shrouding it a shroud, and any fight or skilling
 * room can be shrouded, so what a route costs is its rooms, and how they are paid for is settled after it is chosen:
 *
 * 1. never more shrouds or torches than held, and the exit whenever it can be reached;
 * 2. the most treasure rooms the player's `chests` choice allows. A chest is `'near'` by the rooms it adds, shrouded or not;
 * 3. the fewest rooms in all. With every shroud spent that is the fewest torches, then the fewest shrouds;
 * 4. the fewest rooms that only a shroud will do for, then the player's `tieBreak`.
 *
 * A room not in sight is taken as the ? mode counts it: a shroud assumed for it is no spare one. One counted as clearable is
 * planned as a shroud only where the torches do not stretch to it. Rooms already in the game's queue are entered whatever
 * the plan says: their torches are set aside and going through them costs no more, so a route is not left for another
 * just as short once its rooms are queued.
 *
 * @param {Array<Object|null>} tiles - Flat grid, as `computeLabyrinthPath` takes
 * @param {number} cols - Grid width
 * @param {{torches: number, shrouds: number, paid: number, queued: number[], floor: number}} supplies - What is held, the
 *   room being run now (-1 for none), the rooms in the game's queue and the floor's number
 * @param {Object} options - `computeLabyrinthPath`'s player choices
 * @returns {Object|null} `computeLabyrinthPath`'s shape with `shrouded` and `budget`; null when the floor is more than the
 *   search takes, or nothing can be joined to the exit
 */
function computeShortPath(tiles, cols, supplies, options) {
    const { shrouds: shroudsHeld, paid } = supplies;
    const n = tiles.length;
    const open = tiles.findIndex((t) => t?.isExit && !t.cleared);
    const target = open >= 0 ? open : tiles.findIndex((t) => t?.isExit);
    const isChest = (i) => !!tiles[i]?.isTreasure && !tiles[i].cleared;
    const wanted = options.chests === 'none' ? [] : tiles.map((_, i) => i).filter(isChest);
    if (target < 0 || n > SUPPLY_ROUTES_MAX_ROOMS || wanted.length > SHORT_CHESTS_MAX) return null;
    const neighbors = adjacentRooms(n, cols);
    const ground = joinedGround(tiles, neighbors);
    if (!ground.length) return null;
    const groundSet = new Set(ground);

    // The room being run now is paid for, unless it is one that needs a shroud
    const isPaid = (i) => tiles[i].cleared || tiles[i].isEntrance || (i === paid && !tiles[i].needsShroud);
    const toEnter = [...supplies.queued].filter((i) => tiles[i] && !isPaid(i) && !tiles[i].needsShroud);
    const queued = new Set(toEnter.slice(0, supplies.torches));
    const torchesHeld = supplies.torches - queued.size;
    const isFree = (i) => isPaid(i) || queued.has(i);
    const costs = tiles.map((t, i) => {
        if (!t) return ROOM_COST.WALL;
        if (isFree(i)) return ROOM_COST.FREE;
        if (t.isTreasure || t.isExit) return ROOM_COST.TORCH;
        return t.needsShroud ? ROOM_COST.SHROUD : ROOM_COST.EITHER;
    });

    // The player's tie-break, as in `computeLabyrinthPath`: the time fought, and the hidden rooms a room leaves unseen
    const isFight = (i) =>
        !!tiles[i] && !isFree(i) && !tiles[i].needsShroud && !tiles[i].isTreasure && !tiles[i].isExit;
    const timed = tiles.map((t, i) => (isFight(i) && Number.isFinite(t.seconds) && t.seconds >= 0 ? t.seconds : null));
    const slowest = Math.max(0, ...timed.filter((v) => v !== null));
    const secondsOf = (i) => (isFight(i) ? (timed[i] ?? slowest) : 0);
    const unseen = tiles.map((t) => !!t?.isUnknown && !t.isExit && !t.isEntrance);
    const missedReveals = (i) => 4 + Number(!unseen[i]) - neighbors(i).filter((nb) => unseen[nb]).length;
    const timeFirst = options.tieBreak === 'time';
    const timeUnit = timeFirst ? 5 * n + 1 : 1;
    const revealUnit = timeFirst ? 1 : Math.round(slowest) * n + 1;
    const extra = tiles.map((t, i) =>
        t && !isFree(i) ? timeUnit * Math.round(secondsOf(i)) + revealUnit * missedReveals(i) : 0
    );

    const exitBit = 1 << wanted.length;
    const chestSets = Array.from({ length: exitBit }, (_, set) => set);
    const search = { costs, extra, neighbors, ground, places: [...wanted, target] };
    // The fewest rooms alone, which is the answer unless they take more of one supply than is held
    let routesTo = supplyRoutes(search);
    const affords = (found) => found.rooms <= torchesHeld + shroudsHeld;
    const fits = (found) => affords(found) && found.torches <= torchesHeld && found.shrouds <= shroudsHeld;
    const reaches = (routes) => chestSets.some((set) => routes(set | exitBit).some(fits));
    const beyond = (set) => routesTo(set | exitBit).some((found) => affords(found) && !fits(found));
    if (!reaches(routesTo) || chestSets.some(beyond)) {
        const within = { rooms: torchesHeld + shroudsHeld, shrouds: shroudsHeld, torches: torchesHeld };
        const all = supplyRoutes({ ...search, within });
        // Given up on a floor too hard to search. The fewest rooms were searched in full, so they do where they reach the
        // exit: going back to the usual route half way would undo what was spent. Otherwise the usual planner, never the
        // part that was found
        if (all) routesTo = all;
        else if (!reaches(routesTo)) return null;
    }

    /** The way out inside a route: of its rooms, the fewest that cost anything */
    const wayOut = (rooms) => {
        const cost = new Map(ground.map((i) => [i, 0]));
        const back = new Map();
        const waiting = [...ground];
        while (waiting.length) {
            let at = 0;
            for (let i = 1; i < waiting.length; i++) if (cost.get(waiting[i]) < cost.get(waiting[at])) at = i;
            const [cur] = waiting.splice(at, 1);
            if (cur === target) break;
            for (const nb of neighbors(cur)) {
                if (!rooms.has(nb)) continue;
                const next = cost.get(cur) + (isFree(nb) ? 0 : 1);
                if ((cost.get(nb) ?? Infinity) <= next) continue;
                cost.set(nb, next);
                back.set(nb, cur);
                waiting.push(nb);
            }
        }
        const way = new Set();
        for (let at = target; at !== undefined && !groundSet.has(at); at = back.get(at)) way.add(at);
        return way;
    };
    /** The chest sets near a way out: from the shortest ones, or from the ground when there is none */
    const nearSets = (bit) => {
        const ways = [];
        if (bit) {
            const paying = (way) => [...way].filter((i) => !isFree(i)).length;
            const least = Math.min(
                ...routesTo(bit)
                    .filter(fits)
                    .map((found) => found.rooms)
            );
            for (const set of chestSets) {
                const found = routesTo(set | bit).find(fits);
                const way = found ? wayOut(found.trace()) : null;
                if (way && paying(way) === least) ways.push(way);
            }
        } else ways.push(new Set());
        // Also without shrouds: a nearest chest that takes more than are held must not keep a further one out
        const near = (shroudBranches) =>
            nearChestSets({ tiles, neighbors, chests: wanted, ground: groundSet, isFree, ways, shroudBranches });
        return new Set([...near(true), ...near(false)]);
    };
    const nearOnly = options.chests === 'near' && wanted.length > 0;
    const best = (bit, near = nearOnly) => {
        const allowed = near ? nearSets(bit) : null;
        let top = null;
        for (const set of chestSets) {
            if (allowed && !allowed.has(set)) continue;
            const chests = wanted.filter((_, k) => set & (1 << k)).length;
            for (const found of routesTo(set | bit)) {
                if (!fits(found)) continue;
                const by = top
                    ? top.chests - chests ||
                      found.rooms - top.found.rooms ||
                      found.shrouds - top.found.shrouds ||
                      found.extra - top.found.extra
                    : -1;
                if (by < 0) top = { chests, found };
            }
        }
        return top?.found ?? null;
    };

    const toExit = best(exitBit);
    const found = toExit ?? best(0);
    const route = found.trace();

    // Who pays: as many shrouds as the torches held make necessary. A shroud does for a torch on a later floor as well as on
    // this one, so a spare one is spent only for the torches nothing else will do for, on as many floors as the rest lasts.
    // That is counted at the end of the route, so carrying the plan out does not change it. With no way out the floor is
    // the last one, and what is left over is worth nothing
    const choices = [...route].filter((i) => costs[i] === ROOM_COST.EITHER);
    const known = choices.filter((i) => !tiles[i].isUnknown);
    const needed = Math.max(found.shrouds, found.rooms - torchesHeld);
    // One is held back for every room only guessed to be clearable: it may turn out to need it
    const unsure = choices.filter((i) => tiles[i].isUnknown || tiles[i].unjudged).length;
    const most = Math.max(needed, Math.min(shroudsHeld - unsure, found.shrouds + known.length));
    const share = shroudShare(tiles);
    const torchesLast = (shrouds) => {
        const left = { torches: torchesHeld - found.rooms + shrouds, shrouds: shroudsHeld - shrouds };
        const lasts = floorsToCome(supplies.floor, share, left);
        return left.torches >= TORCHES_KEPT * Math.min(lasts.shrouds, lasts.either);
    };
    let shrouds = toExit ? needed : most;
    while (shrouds < most && !torchesLast(shrouds)) shrouds++;
    // The slowest rooms first, and one not in sight only when nothing else is left
    const bySaving = choices.sort(
        (a, b) => Number(!!tiles[a].isUnknown) - Number(!!tiles[b].isUnknown) || secondsOf(b) - secondsOf(a) || a - b
    );
    const saving = bySaving.slice(0, shrouds - found.shrouds);
    const exitRoute = toExit ? wayOut(route) : new Set();
    const budget = { limited: true, short: true, reshaped: false, exitOutOfReach: !toExit, sparing: saving.length };
    budget.queuedElsewhere = [...queued].filter((i) => !route.has(i)).length;
    // A room only guessed to be clearable may turn out to need a shroud: with too few left for them all, the chests must
    // not be taken before the way out
    const guessed = choices.filter((i) => (tiles[i].isUnknown || tiles[i].unjudged) && !saving.includes(i));
    if (toExit && guessed.length > shroudsHeld - shrouds) budget.wayOutFirst = true;
    if (nearOnly) {
        // Spares the caller a second plan to say how many the choice leaves out
        const all = [...best(toExit ? exitBit : 0, false).trace()];
        budget.allChests = all.filter((i) => tiles[i].isTreasure).length;
    }
    if (!toExit) {
        const waysOut = (paidFor) => {
            const within = { shrouds: shroudsHeld };
            const found = supplyRoutes({ ...search, costs: paidFor, places: [target], within });
            return Math.min(...found(1).map((way) => Math.max(way.torches, way.rooms - shroudsHeld)));
        };
        budget.exitTorches = waysOut(costs) + queued.size;
        // Queued by hand off the way, they may be all that keeps the exit out of reach
        const unqueued = costs.map((cost, i) =>
            !queued.has(i) ? cost : tiles[i].isTreasure || tiles[i].isExit ? ROOM_COST.TORCH : ROOM_COST.EITHER
        );
        if (queued.size && waysOut(unqueued) <= supplies.torches) budget.queueInTheWay = true;
    }
    const rooms = found.rooms + [...route].filter((i) => queued.has(i)).length;
    return {
        route,
        exitRoute,
        chests: new Set([...route].filter((i) => tiles[i].isTreasure)),
        chestBranch: new Set([...route].filter((i) => !exitRoute.has(i) && !tiles[i].isTreasure)),
        shrouds,
        torches: rooms - shrouds,
        rooms,
        target: toExit ? target : null,
        shrouded: new Set([...route.keys()].filter((i) => costs[i] === ROOM_COST.SHROUD || saving.includes(i))),
        saving: new Set(saving),
        budget,
    };
}

/** Whether a room in the game's queue will take a torch: one that needs a shroud is not entered, and a cleared one is free */
const takesTorch = (tile) => !!tile && !tile.cleared && !tile.isEntrance && !tile.needsShroud;

/**
 * The rooms of a plan to shroud, the others being entered.
 * @param {Object} path - What `computeLabyrinthPathWithin` returned
 * @param {Array<Object|null>} tiles - The grid it was planned on
 * @returns {Set<number>}
 */
export function plannedShrouds(path, tiles) {
    return (
        path.shrouded ??
        new Set([...path.route].filter((i) => tiles[i]?.needsShroud && !tiles[i].cleared && !tiles[i].isEntrance))
    );
}

/**
 * The route, planned within the torches and shrouds held.
 *
 * The usual route (`computeLabyrinthPath`) comes back untouched whenever the counts are unknown or it
 * fits them, so a player holding enough sees exactly the plan they always did.
 *
 * In a run (`supplies.floor` given, both counts known) torches that are short (`torchesAreShort`) change what is worth
 * the most, unless the shrouds held may fail on this floor (`shroudsHold`): see `computeShortPath`. Its plan says which rooms to shroud in `shrouded`, whatever their clear chance, and
 * has `budget.short`. It is used only where what it leaves lasts the run as long as what the usual route would leave
 * (`runLasts`): a short way through rooms that need a shroud is no gain when the shrouds are missed two floors on. The
 * caller hands `stayShort` back for the rest of the floor, so that using a shroud on the way cannot make the torches look
 * plentiful and swap the route half way.
 *
 * Otherwise only a route over budget is re-planned:
 *
 * - Short on shrouds: unchanged, with `budget.shroudsShort`. The planner already spends the fewest
 *   shrouds any way out allows, so no route fits; most of such a shortfall is shrouds assumed for
 *   unrevealed rooms under the ? mode, which a reveal can still save, so the route stays drawn. It is not fitted to
 *   the torches either: `budget.wayOutFirst` is set when they may not pay for every room it could enter, and then the
 *   chests must not be taken before the way out, whatever order the player chose.
 * - Short on torches: the chest branches go first (cheapest kept while they fit), then the reveal
 *   detour, then the way out is reshaped to the fewest-shroud route within both caps. When even
 *   that cannot fit, `budget.exitOutOfReach` says so with what the way out would need.
 *
 * @param {Array<Object|null>} tiles - Flat grid, as `computeLabyrinthPath` takes
 * @param {number} cols - Grid width
 * @param {{torch: number|null, shroud: number|null, known: boolean, paid?: number}|null} supplies - The
 *   counts held; a null count (a kind the reading did not see) is not capped. `paid` is the room being
 *   run now, whose torch is already spent: it is not charged again. In a run also `floor`, its number; `shroudTier`,
 *   the worst of the shrouds held; `queued`, the rooms in the game's queue, in order; and `stayShort`, set once a plan on this floor had `budget.short`
 * @param {Object} [options] - `computeLabyrinthPath`'s player choices (`tieBreak`, `chests`), the same for both plans
 * @returns {Object|null} `computeLabyrinthPath`'s shape; a re-planned route adds `budget`:
 *   { limited, reshaped, exitOutOfReach, exitTorches?, droppedChests, shroudsShort, wayOutFirst? }. `torchBill`, when
 *   set, is the torches still to spend (`torches` less the paid room). A plan for short torches has `shrouded` (read it
 *   through `plannedShrouds`), `saving`, those of them shrouded only to save a torch, and in `budget` also `short`;
 *   `sparing`, how many save a torch; `queuedElsewhere`, the torches set aside for queued rooms off the route, which are
 *   not in `torches`; `queueInTheWay`, when the exit is out of reach only for the torches the queued rooms
 *   take; and with `chests: 'near'` `allChests`, the treasure rooms `'all'` would open.
 */
export function computeLabyrinthPathWithin(tiles, cols, supplies, options = {}) {
    const paid = Number.isInteger(supplies?.paid) ? supplies.paid : -1;
    const path = computeLabyrinthPath(tiles, cols, { ...options, paid });
    if (!path || !supplies?.known) return path;
    // A count left null is one the reading could not see: that kind is not capped
    const limitOf = (value) =>
        value === null || value === undefined || !Number.isFinite(Number(value))
            ? null
            : Math.max(0, Math.floor(Number(value)));
    const shrouds = limitOf(supplies.shroud);
    const torches = limitOf(supplies.torch);
    const room = tiles[paid];
    const paidOn = paid >= 0 && path.route.has(paid) && room && !room.needsShroud && !room.cleared ? 1 : 0;
    const inRun = Number.isInteger(supplies.floor) && torches !== null && shrouds !== null;
    if (inRun && (shrouds === 0 || shroudsHold(supplies.shroudTier, supplies.floor))) {
        const queued = supplies.queued ?? [];
        // Rooms queued off the route are entered all the same
        const elsewhere = queued.filter((i) => i !== paid && !path.route.has(i) && takesTorch(tiles[i])).length;
        const left = torches - (path.torches - paidOn) - elsewhere;
        const after = { torches: left, shrouds: shrouds - path.shrouds };
        if (supplies.stayShort || left < 0 || torchesAreShort(supplies.floor, tiles, after)) {
            const held = { torches, shrouds, paid, queued, floor: supplies.floor };
            const short = computeShortPath(tiles, cols, held, options);
            const lasts = (rest) => runLasts(supplies.floor, shroudShare(tiles), rest);
            // Less than a floor's worth left by the usual route is worth nothing: this one is the last either way
            const endsSooner = () => {
                const { torches: spent, budget } = short;
                const rest = { torches: torches - spent - budget.queuedElsewhere, shrouds: shrouds - short.shrouds };
                const usually = lasts(after);
                return !supplies.stayShort && !budget.exitOutOfReach && usually >= 1 && lasts(rest) < usually;
            };
            // Without a way out for want of shrouds the usual route stays: see `shroudsShort` below
            if (short && !(short.budget.exitOutOfReach && path.shrouds > shrouds) && !endsSooner()) {
                short.torchBill = short.torches;
                // With `chests: 'none'` those the usual way out happens to pass are no loss
                const wanted = options.chests === 'none' ? 0 : path.chests.size;
                short.budget.droppedChests = Math.max(0, wanted - short.chests.size);
                short.budget.shroudsShort = false;
                return short;
            }
        }
    }
    const today = paidOn ? { ...path, torchBill: path.torches - paidOn } : path;
    if (shrouds !== null && path.shrouds > shrouds) {
        // A room only guessed to need a shroud may turn out clearable and take a torch instead
        const guessed = (t) => t.isUnknown || t.unjudged;
        const mayEnter = [...path.route].filter((idx) => {
            const t = tiles[idx];
            return idx !== paid && t && !t.cleared && !t.isEntrance && (!t.needsShroud || guessed(t));
        });
        const wayOutFirst = torches !== null && mayEnter.length > torches;
        return { ...today, budget: { limited: false, shroudsShort: true, ...(wayOutFirst && { wayOutFirst }) } };
    }
    if (torches === null || path.torches - paidOn <= torches) return today;
    // No shroud cap: as many as the floor has rooms, which no route can exceed
    const capped = computeLabyrinthPath(tiles, cols, {
        ...options,
        cap: { torches, shrouds: shrouds ?? tiles.length },
        paid,
    });
    if (!capped) return today;
    capped.torchBill = capped.torches;
    capped.budget.droppedChests = Math.max(0, path.chests.size - capped.chests.size);
    capped.budget.shroudsShort = false;
    return capped;
}

/**
 * The walk from where you are standing to where the plan starts.
 *
 * A route only ever names the rooms that cost something — the ones still to be
 * fought, shrouded or looted. Once the first few rooms of a floor have been
 * cleared, that means the plan starts somewhere out at the frontier, with the
 * cleared rooms leading up to it drawn as nothing at all, and no way to read
 * off the map which way round to walk. This is those rooms: the shortest walk
 * over already-cleared ground from where you are to the first planned room.
 *
 * Free, by construction — every room on it has been cleared already — so it is
 * never part of the route's torch or shroud bill.
 *
 * @param {Array<Object|null>} tiles - Flat grid, as `computeLabyrinthPath` takes
 * @param {number} cols - Grid width
 * @param {Set<number>|Iterable<number>} route - The planned rooms
 * @param {number} [startIdx] - Where you are standing; the entrance by default
 * @returns {number[]} Rooms to walk through in order, excluding where you are
 *   standing and excluding the planned rooms themselves. Empty when the plan
 *   already starts next to you, and when no cleared ground connects the two.
 */
export function computeApproachPath(tiles, cols, route, startIdx = LABYRINTH_ENTRANCE) {
    const planned = route instanceof Set ? route : new Set(route || []);
    const n = Array.isArray(tiles) ? tiles.length : 0;
    if (!planned.size || !n || !cols) return [];
    if (!Number.isInteger(startIdx) || startIdx < 0 || startIdx >= n) return [];

    const neighbors = (idx) => {
        const x = idx % cols;
        const out = [];
        if (x > 0) out.push(idx - 1);
        if (x < cols - 1) out.push(idx + 1);
        if (idx - cols >= 0) out.push(idx - cols);
        if (idx + cols < n) out.push(idx + cols);
        return out;
    };

    // Standing in the plan, or next to it, is no walk at all
    const touchesPlan = (idx) => planned.has(idx) || neighbors(idx).some((nb) => planned.has(nb));
    if (touchesPlan(startIdx)) return [];

    // Only cleared ground counts: an uncleared room between here and the plan
    // is a room the plan should have costed, not one to be walked through
    const walkable = (idx) => {
        const tile = tiles[idx];
        return !!tile && !planned.has(idx) && (tile.cleared || tile.isEntrance);
    };

    const prev = new Array(n).fill(-1);
    const seen = new Array(n).fill(false);
    seen[startIdx] = true;
    const queue = [startIdx];
    while (queue.length) {
        const cur = queue.shift();
        for (const nb of neighbors(cur)) {
            if (seen[nb] || !walkable(nb)) continue;
            seen[nb] = true;
            prev[nb] = cur;
            if (touchesPlan(nb)) {
                const walk = [];
                for (let at = nb; at >= 0 && at !== startIdx; at = prev[at]) walk.push(at);
                return walk.reverse();
            }
            queue.push(nb);
        }
    }
    return [];
}

/**
 * The planned rooms in the order the game can take them: the way to the exit before the chest detours.
 *
 * The planner's route is a set filled by tracing each leg back from its far end, so its own order starts at the
 * exit. In the game the entrance and any cleared room joined to it is a place to go from next, so every one of
 * them counts as distance 0, and the order is grown one room at a time from that ground: a room is only offered when it
 * touches ground already cleared or already offered, because the game refuses a room that does not. Among the
 * rooms that touch it, the exit line (rooms on the way out, treasure rooms on it included) comes before the
 * rooms a chest branch adds, each nearest first (steps over cleared and planned rooms, ties in route order), and
 * the exit room itself is taken the moment it touches that ground: clearing it does not leave the floor, so the
 * chests can follow it. A room no growth reaches keeps its place at the end, in route order.
 *
 * With `first` 'chests' the chests come first instead: the nearest one by rooms still to enter, after the planned rooms
 * that lead to it, then the next from there. What is left of the way out follows, and the exit is last. A chest that can
 * only be reached through the exit waits until the others are taken.
 *
 * @param {Array<Object|null>} tiles - Flat grid, as `computeLabyrinthPath` takes
 * @param {number} cols - Grid width
 * @param {Set<number>|Iterable<number>} route - The planned rooms
 * @param {number} [startIdx] - Where you are standing, counted as ground too (it is in the game's path head);
 *   the entrance when missing or off the grid
 * @param {Set<number>|null} [detour] - Rooms that only serve a chest (the route less the exit line); none when null
 * @param {'exit'|'chests'} [first='exit'] - What is taken first, the way out or the chests
 * @returns {number[]} Every room of `route`, in the order to queue them
 */
export function orderRouteFromStart(tiles, cols, route, startIdx = LABYRINTH_ENTRANCE, detour = null, first = 'exit') {
    const list = [...(route || [])];
    const n = Array.isArray(tiles) ? tiles.length : 0;
    if (list.length < 2 || !n || !cols) return list;
    const planned = new Set(list);
    const start = Number.isInteger(startIdx) && startIdx >= 0 && startIdx < n ? startIdx : LABYRINTH_ENTRANCE;
    const walkable = (idx) => {
        const tile = tiles[idx];
        return !!tile && (planned.has(idx) || tile.cleared || tile.isEntrance);
    };
    const neighborsOf = (cur) => {
        const x = cur % cols;
        const around = [];
        if (x > 0) around.push(cur - 1);
        if (x < cols - 1) around.push(cur + 1);
        if (cur - cols >= 0) around.push(cur - cols);
        if (cur + cols < n) around.push(cur + cols);
        return around;
    };
    // The ground to go from is the entrance and every cleared room joined to it through cleared rooms, all at
    // distance 0. A cleared room standing apart (one a shroud cleared) is not ground until a room beside it is
    // taken: the game's own isRoomPathable works from the connected cleared set and refuses a room that only
    // touches such an island (live, floor 17: cleared 3,2 apart from the entrance, chest 4,2 refused).
    const dist = new Array(n).fill(Infinity);
    const reached = new Array(n).fill(false);
    const spread = (from) => {
        const stack = [from];
        const joined = [];
        reached[from] = true;
        while (stack.length) {
            const cur = stack.pop();
            joined.push(cur);
            for (const nb of neighborsOf(cur)) {
                const tile = tiles[nb];
                if (reached[nb] || !tile || !(tile.cleared || tile.isEntrance)) continue;
                reached[nb] = true;
                stack.push(nb);
            }
        }
        return joined;
    };
    const queue = [...spread(LABYRINTH_ENTRANCE < n ? LABYRINTH_ENTRANCE : start)];
    if (!reached[start]) queue.push(...spread(start));
    for (const idx of queue) dist[idx] = 0;
    for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        for (const nb of neighborsOf(cur)) {
            if (dist[nb] !== Infinity || !walkable(nb)) continue;
            dist[nb] = dist[cur] + 1;
            queue.push(nb);
        }
    }
    const far = (idx) => (dist[idx] === Infinity ? Number.MAX_SAFE_INTEGER : dist[idx]);
    // The exit as soon as it can be taken: clearing it no longer leaves the floor (leaving is a separate choice,
    // maintainer 2026-12-05), so it goes before the chests. A detour room only when no room on the way out can be taken
    const rank = (idx) => {
        if (first === 'chests') return tiles[idx]?.isExit ? 1 : 0;
        return tiles[idx]?.isExit ? -1 : detour?.has(idx) ? 1 : 0;
    };
    const left = list.map((idx, order) => ({ idx, order }));
    const out = [];
    const take = (at) => {
        const [taken] = left.splice(at, 1);
        // A cleared island beside the room just taken joins the ground with it
        spread(taken.idx);
        out.push(taken.idx);
    };
    /** The rooms still to take on the way to the nearest chest left, in order, the chest last; null with none left */
    const toNearestChest = () => {
        const waiting = new Set(left.map((e) => e.idx));
        // The exit weighs more than every other room, so it is only walked through when nothing else leads there
        const weight = (idx) => (!waiting.has(idx) || tiles[idx]?.cleared ? 0 : tiles[idx]?.isExit ? n : 1);
        const cost = new Map();
        const back = new Map();
        const open = [];
        for (let idx = 0; idx < n; idx++) {
            if (!reached[idx]) continue;
            cost.set(idx, 0);
            open.push(idx);
        }
        while (open.length) {
            let at = 0;
            for (let i = 1; i < open.length; i++) if (cost.get(open[i]) < cost.get(open[at])) at = i;
            const [cur] = open.splice(at, 1);
            if (waiting.has(cur) && tiles[cur]?.isTreasure && !tiles[cur].cleared) {
                // The chest is on the way even when it is ground already (the room being opened now)
                const way = [cur];
                for (let idx = back.get(cur); idx !== undefined && !reached[idx]; idx = back.get(idx)) way.push(idx);
                return way.reverse().filter((idx) => waiting.has(idx));
            }
            for (const nb of neighborsOf(cur)) {
                const next = cost.get(cur) + weight(nb);
                if (!walkable(nb) || (cost.get(nb) ?? Infinity) <= next) continue;
                cost.set(nb, next);
                back.set(nb, cur);
                open.push(nb);
            }
        }
        return null;
    };
    if (first === 'chests') {
        for (let way = toNearestChest(); way; way = toNearestChest()) {
            for (const idx of way) take(left.findIndex((e) => e.idx === idx));
        }
    }
    while (left.length) {
        let best = -1;
        for (let i = 0; i < left.length; i++) {
            const e = left[i];
            if (!neighborsOf(e.idx).some((nb) => reached[nb])) continue;
            if (best < 0) {
                best = i;
                continue;
            }
            const b = left[best];
            const by = rank(e.idx) - rank(b.idx) || far(e.idx) - far(b.idx) || e.order - b.order;
            if (by < 0) best = i;
        }
        if (best < 0) break;
        take(best);
    }
    return out.concat(left.map((e) => e.idx));
}

/**
 * Count vertex-disjoint entrance→exit routes through passable cells — the
 * unit vertex capacities; entrance and exit are uncapped endpoints). Two or
 * more routes means no single blocked room can sever the way to the exit.
 * @param {boolean[]} passable - Flat grid of walkable cells (entrance/exit
 *   are treated as walkable regardless)
 * @param {number} cols - Grid width
 * @param {number} [exitIdx] - Floor exit; defaults to the top-right corner
 * @returns {number} Disjoint route count (capped at 4)
 */
export function countDisjointRoutes(passable, cols, exitIdx = labyrinthExit(passable.length)) {
    const n = passable.length;
    if (!n || !cols) return 0;
    const walkable = (i) => i === LABYRINTH_ENTRANCE || i === exitIdx || !!passable[i];
    const neighbors = (i) => {
        const out = [];
        if (i % cols > 0) out.push(i - 1);
        if (i % cols < cols - 1) out.push(i + 1);
        if (i - cols >= 0) out.push(i - cols);
        if (i + cols < n) out.push(i + cols);
        return out;
    };

    // Node splitting: cell i → in-node 2i, out-node 2i+1, capacity 1 through
    // interior cells so routes can't share a room
    const cap = new Map();
    const addEdge = (a, b, c) => {
        if (!cap.has(a)) cap.set(a, new Map());
        if (!cap.has(b)) cap.set(b, new Map());
        cap.get(a).set(b, (cap.get(a).get(b) || 0) + c);
        if (!cap.get(b).has(a)) cap.get(b).set(a, 0);
    };
    for (let i = 0; i < n; i++) {
        if (!walkable(i)) continue;
        addEdge(2 * i, 2 * i + 1, i === LABYRINTH_ENTRANCE || i === exitIdx ? 99 : 1);
        for (const nb of neighbors(i)) {
            if (walkable(nb)) addEdge(2 * i + 1, 2 * nb, 99);
        }
    }

    const source = 2 * LABYRINTH_ENTRANCE + 1; // entrance out-node
    const sink = 2 * exitIdx; // exit in-node
    let flow = 0;
    while (flow < 4) {
        const prev = new Map([[source, null]]);
        const queue = [source];
        let found = false;
        while (queue.length && !found) {
            const u = queue.shift();
            for (const [v, residual] of cap.get(u) || []) {
                if (residual > 0 && !prev.has(v)) {
                    prev.set(v, u);
                    if (v === sink) {
                        found = true;
                        break;
                    }
                    queue.push(v);
                }
            }
        }
        if (!found) break;
        let v = sink;
        while (prev.get(v) !== null) {
            const u = prev.get(v);
            cap.get(u).set(v, cap.get(u).get(v) - 1);
            cap.get(v).set(u, (cap.get(v).get(u) || 0) + 1);
            v = u;
        }
        flow++;
    }
    return flow;
}

/**
 * Whether the server has told us anything about a room's contents. The same
 * test the path planner's `isUnknown` uses inverted, so both features agree on
 * which rooms a beacon would still be revealing.
 * @param {Object|null} room - roomData entry
 * @returns {boolean}
 */
export function isRoomRevealed(room) {
    if (!room) return false;
    return !!(String(room.roomType || '') !== '' || room.skillHrid || room.monsterHrid || room.isCleared);
}

/**
 * Grid helpers shared by the two beacon planners: neighbour walks, reveal
 * diamonds, and flood fills.
 * @param {number} n - Cell count
 * @param {number} cols - Grid width
 * @returns {Object} { manhattan, neighbors, diamond, regionFrom }
 */
function beaconGrid(n, cols) {
    const x = (i) => i % cols;
    const y = (i) => Math.floor(i / cols);
    const manhattan = (a, b) => Math.abs(x(a) - x(b)) + Math.abs(y(a) - y(b));

    const neighbors = (i) => {
        const out = [];
        if (x(i) > 0) out.push(i - 1);
        if (x(i) < cols - 1) out.push(i + 1);
        if (i - cols >= 0) out.push(i - cols);
        if (i + cols < n) out.push(i + cols);
        return out;
    };

    const diamondCache = new Map();
    const diamond = (c) => {
        let cells = diamondCache.get(c);
        if (!cells) {
            cells = [];
            for (let i = 0; i < n; i++) {
                if (manhattan(c, i) <= BEACON_RADIUS) cells.push(i);
            }
            diamondCache.set(c, cells);
        }
        return cells;
    };

    /** Flood fill from start through cells the predicate accepts; start is always in. */
    const regionFrom = (start, isOpen) => {
        const seen = new Set([start]);
        const queue = [start];
        while (queue.length) {
            const cur = queue.shift();
            for (const nb of neighbors(cur)) {
                if (!seen.has(nb) && isOpen(nb)) {
                    seen.add(nb);
                    queue.push(nb);
                }
            }
        }
        return seen;
    };

    return { manhattan, neighbors, diamond, regionFrom };
}

/**
 * Fewest beacons whose reveal diamonds chain the entrance region to the exit
 * region, and the reachability data the chain search needs.
 * @param {Object} grid - beaconGrid helpers
 * @param {number} n - Cell count
 * @param {Set<number>} startRegion - Revealed region holding the entrance
 * @param {Set<number>} endRegion - Revealed region holding the exit
 * @param {boolean[]} [revealed] - Flat grid of revealed rooms. Revealed islands that are neither
 *   the entrance's nor the exit's region (left by earlier beacons) link every pair of beacons
 *   that touch them, however far apart, so a chain can hop across one for free.
 * @returns {Object} { startOK, distToEnd, minNeeded, linked } — minNeeded is Infinity
 *   when no chain reaches the exit; linked(a, b) says whether two beacon centers chain
 */
function beaconChainReach(grid, n, startRegion, endRegion, revealed = null) {
    const { manhattan, neighbors, diamond } = grid;

    // A beacon "touches" a region when its reveal area contains a cell in the
    // region or adjacent to it — a path can step between them
    const touchesRegion = (c, region) => {
        for (const d of diamond(c)) {
            if (region.has(d)) return true;
            for (const nb of neighbors(d)) {
                if (region.has(nb)) return true;
            }
        }
        return false;
    };
    const startOK = [];
    const endOK = [];
    for (let c = 0; c < n; c++) {
        startOK[c] = touchesRegion(c, startRegion);
        endOK[c] = touchesRegion(c, endRegion);
    }

    // Revealed islands: components of revealed rooms joined to neither end. Two beacons that
    // both touch one are connected through it, so they chain at any distance.
    const islandMembers = [];
    if (revealed) {
        const seen = new Set();
        for (let i = 0; i < n; i++) {
            if (!revealed[i] || seen.has(i) || startRegion.has(i) || endRegion.has(i)) continue;
            const island = grid.regionFrom(i, (j) => revealed[j]);
            for (const j of island) seen.add(j);
            islandMembers.push(island);
        }
    }
    const islandsOf = [];
    for (let c = 0; c < n; c++) {
        islandsOf[c] = [];
        for (let k = 0; k < islandMembers.length; k++) {
            if (touchesRegion(c, islandMembers[k])) islandsOf[c].push(k);
        }
    }
    const linked = (a, b) => manhattan(a, b) <= BEACON_CHAIN_DIST || islandsOf[a].some((k) => islandsOf[b].includes(k));

    // Two beacons chain when their diamonds intersect or touch (centers within
    // Manhattan distance 5), or both touch the same revealed island.
    // distToEnd[c] = beacons still needed after c.
    const distToEnd = new Array(n).fill(Infinity);
    let frontier = [];
    for (let c = 0; c < n; c++) {
        if (endOK[c]) {
            distToEnd[c] = 0;
            frontier.push(c);
        }
    }
    while (frontier.length) {
        const next = [];
        for (const c of frontier) {
            for (let other = 0; other < n; other++) {
                if (distToEnd[other] === Infinity && linked(c, other)) {
                    distToEnd[other] = distToEnd[c] + 1;
                    next.push(other);
                }
            }
        }
        frontier = next;
    }

    let minNeeded = Infinity;
    for (let c = 0; c < n; c++) {
        if (startOK[c] && Number.isFinite(distToEnd[c])) {
            minNeeded = Math.min(minNeeded, distToEnd[c] + 1);
        }
    }
    return { startOK, distToEnd, minNeeded, linked };
}

/**
 * How far out of the way each room sits, in rooms: 0 for one directly between
 * the region you have already opened and the floor exit, rising with the
 * detour needed to visit it. Straight Manhattan distances, because the
 * labyrinth has no walls — every cell is a room, so nothing blocks a detour.
 *
 * This only breaks ties between placements that reveal the same number of
 * rooms, never outweighing coverage. Scoring rooms by it directly was tried
 * and dropped: it bought a tidier line of beacons by leaving whole corners of
 * the floor dark, and a revealed room is worth having wherever it sits.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {number} n - Cell count
 * @param {Set<number>} startRegion - Revealed region holding the entrance
 * @param {number} exitIdx - Floor exit
 * @returns {number[]} Detour in rooms, per cell
 */
function detourCosts(grid, n, startRegion, exitIdx) {
    const { manhattan } = grid;
    const fromStart = new Array(n).fill(Infinity);
    for (let i = 0; i < n; i++) {
        for (const s of startRegion) fromStart[i] = Math.min(fromStart[i], manhattan(i, s));
    }
    const shortest = fromStart[exitIdx];
    return fromStart.map((d, i) => d + manhattan(i, exitIdx) - shortest);
}

/**
 * Grow a placement to `count` beacons by marginal rooms revealed, settling ties
 * toward rooms on the way out. A seed, not an answer: it knows nothing about
 * the way to the exit, and stops early rather than placing a beacon over rooms
 * another beacon already reveals.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {boolean[]} revealed - Flat grid of already-revealed rooms
 * @param {number} count - Beacons the placement should end up with
 * @param {number[]} detour - Per-cell detour cost, the tie-break
 * @param {number[]} [preset=[]] - Beacons already placed, kept as they are
 * @returns {number[]} Beacon centers
 */
function growForCoverage(grid, revealed, count, detour, preset = []) {
    const { diamond } = grid;
    const n = revealed.length;

    const beacons = preset.slice(0, count);
    const taken = new Set(beacons);
    const union = new Set();
    for (const c of beacons) {
        for (const d of diamond(c)) {
            if (!revealed[d]) union.add(d);
        }
    }

    while (beacons.length < count) {
        let center = -1;
        let bestRooms = 0;
        let bestCost = Infinity;
        for (let c = 0; c < n; c++) {
            if (taken.has(c)) continue;
            let rooms = 0;
            let cost = 0;
            for (const d of diamond(c)) {
                if (revealed[d] || union.has(d)) continue;
                rooms++;
                cost += detour[d];
            }
            if (rooms > bestRooms || (rooms > 0 && rooms === bestRooms && cost < bestCost)) {
                bestRooms = rooms;
                bestCost = cost;
                center = c;
            }
        }
        if (center < 0) break; // nothing left worth revealing
        beacons.push(center);
        taken.add(center);
        for (const d of diamond(center)) {
            if (!revealed[d]) union.add(d);
        }
    }

    return beacons;
}

/**
 * The placement without the beacons that reveal nothing the others do not. The
 * search judges a placement by what it reveals as a whole, so it can leave one
 * whose every room is already revealed or lit by another — a beacon spent for
 * nothing. Taking it out leaves the revealed set, and so every score, as it was.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {boolean[]} revealed - Flat grid of already-revealed rooms
 * @param {number[]} centers - Beacon centers
 * @returns {number[]} The centers worth placing, in their order
 */
function withoutIdleBeacons(grid, revealed, centers) {
    const lit = new Array(revealed.length).fill(0);
    for (const c of centers) {
        for (const d of grid.diamond(c)) lit[d]++;
    }
    const kept = [...centers];
    for (let i = kept.length - 1; i >= 0; i--) {
        const cells = grid.diamond(kept[i]);
        if (cells.some((d) => !revealed[d] && lit[d] === 1)) continue;
        for (const d of cells) lit[d]--;
        kept.splice(i, 1);
    }
    return kept;
}

/**
 * Rank beacon placements the way the floor is actually played, in this order:
 *
 * 1. **A covered path to the exit**, scored as the beacons a placement still
 *    leaves to be found — 0 means the way out is covered. When the budget can
 *    reach 0, everything that does not is simply inadmissible; only a budget
 *    too small to ever get there needs to know how much closer it got.
 * 2. **A second independent covered route**, so no single blocked room can
 *    sever the way out.
 * 3. **Rooms revealed**, then how far off the way out those rooms sit.
 *
 * Route counting treats unrevealed rooms as blocked (they are not — they are
 * walkable, just unknown), so it is capped at two rather than chased.
 *
 * The search calls this tens of thousands of times, so a score allocates
 * nothing per call: union membership, the two flood fills and the neighbour
 * table are preallocated and stamped with a per-score generation number. The
 * ordering is exactly the one above — only the bookkeeping is cheaper.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {boolean[]} revealed - Flat grid of already-revealed rooms
 * @param {number} cols - Grid width
 * @param {number[]} detour - Per-cell detour cost
 * @param {boolean} gradient - Whether "how much closer" has to be measured
 * @returns {Object} { score, compare, routesOf }
 */
function createPlacementScorer(grid, revealed, cols, detour, gradient, options = {}) {
    const n = revealed.length;
    const { priority, routes: routesWanted, nearExit } = normalizeBeaconOptions(options);
    const holesWanted = priority === 'holes';
    // No placement can have more independent routes than a fully revealed
    // floor has (two from a corner entrance with only two neighbours), so a
    // target past that is the floor's ceiling. Ordering is unchanged by the
    // cap; it is what lets the fast path below still apply.
    const routeTarget = Math.min(
        routesWanted,
        Math.max(1, countDisjointRoutes(new Array(n).fill(true), cols, labyrinthExit(n)))
    );
    const exitX = (n - 1) % cols;
    const exitY = Math.floor((n - 1) / cols);
    const lineLength = Math.hypot(exitX, exitY) || 1;
    const nearLine = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
        const x = i % cols;
        const y = Math.floor(i / cols);
        nearLine[i] = Math.abs(x * exitY - y * exitX) / lineLength <= NEAR_LINE_ROOMS ? 1 : 0;
    }
    const exitIdx = labyrinthExit(n);
    const { diamond } = grid;

    // Flat neighbour table: four slots a cell, -1 for off-grid
    const nbrs = new Int32Array(n * 4).fill(-1);
    for (let i = 0; i < n; i++) {
        let w = i * 4;
        if (i % cols > 0) nbrs[w++] = i - 1;
        if (i % cols < cols - 1) nbrs[w++] = i + 1;
        if (i - cols >= 0) nbrs[w++] = i - cols;
        if (i + cols < n) nbrs[w++] = i + cols;
    }

    const inUnion = new Int32Array(n);
    const startMark = new Int32Array(n);
    const endMark = new Int32Array(n);
    const queue = new Int32Array(n);
    let generation = 0;

    /** Flood from `from` through cells the union or the map has opened. */
    const fill = (from, mark, gen) => {
        mark[from] = gen;
        queue[0] = from;
        let head = 0;
        let tail = 1;
        while (head < tail) {
            const cur = queue[head++];
            for (let s = cur * 4; s < cur * 4 + 4; s++) {
                const nb = nbrs[s];
                if (nb < 0) break;
                if (mark[nb] !== gen && (revealed[nb] || inUnion[nb] === gen)) {
                    mark[nb] = gen;
                    queue[tail++] = nb;
                }
            }
        }
        return tail;
    };

    /** The cells a flood fill just reached, as the Set the chain search wants */
    const queuedSet = (size) => {
        const out = new Set();
        for (let i = 0; i < size; i++) out.add(queue[i]);
        return out;
    };

    /** Beacons still needed after this placement; 0 = the way out is covered */
    const residualOf = (gen) => {
        const endSize = fill(exitIdx, endMark, gen);
        // The two fills share `queue`, so the exit region has to be taken now
        const endRegion = gradient ? queuedSet(endSize) : null;
        const startSize = fill(LABYRINTH_ENTRANCE, startMark, gen);
        for (let q = 0; q < startSize; q++) {
            const i = queue[q];
            if (endMark[i] === gen) return 0;
            for (let s = i * 4; s < i * 4 + 4; s++) {
                const nb = nbrs[s];
                if (nb < 0) break;
                if (endMark[nb] === gen) return 0;
            }
        }
        if (!gradient) return 1;
        const { minNeeded } = beaconChainReach(grid, n, queuedSet(startSize), endRegion, revealed);
        return Number.isFinite(minNeeded) ? minNeeded : RESIDUAL_UNREACHABLE;
    };

    const score = (centers) => {
        const gen = ++generation;
        const union = [];
        let cost = 0;
        let near = 0;
        for (const c of centers) {
            for (const d of diamond(c)) {
                if (revealed[d] || inUnion[d] === gen) continue;
                inUnion[d] = gen;
                union.push(d);
                cost += detour[d];
                if (nearLine[d]) near++;
            }
        }
        return {
            centers: [...centers],
            union,
            rooms: union.length,
            near,
            cost,
            residual: residualOf(gen),
            routes: -1,
            holes: null,
        };
    };

    // Holes: dark rooms (neither revealed nor lit by the placement) walled in
    // on every side, i.e. a 4-connected dark pocket that touches no edge of
    // the grid. A dark run along the edge is the unexplored rim of the floor;
    // a pocket in the middle is a gap the beacons left between them. Ranked
    // by the biggest pocket, then by all pocket rooms together.
    const holeMark = new Int32Array(n);
    const holeQueue = new Int32Array(n);
    const lit = new Int32Array(n);
    let holeGen = 0;
    const onEdge = (i) => i < cols || i >= n - cols || i % cols === 0 || i % cols === cols - 1;
    const holesOf = (state) => {
        if (state.holes) return state.holes;
        const gen = ++holeGen;
        for (const d of state.union) lit[d] = gen;
        const dark = (i) => !revealed[i] && lit[i] !== gen;
        let largest = 0;
        let total = 0;
        for (let start = 0; start < n; start++) {
            if (!dark(start) || holeMark[start] === gen) continue;
            holeMark[start] = gen;
            holeQueue[0] = start;
            let head = 0;
            let tail = 1;
            let edge = false;
            while (head < tail) {
                const cur = holeQueue[head++];
                if (onEdge(cur)) edge = true;
                for (let k = cur * 4; k < cur * 4 + 4; k++) {
                    const nb = nbrs[k];
                    if (nb < 0) break;
                    if (holeMark[nb] !== gen && dark(nb)) {
                        holeMark[nb] = gen;
                        holeQueue[tail++] = nb;
                    }
                }
            }
            if (!edge) {
                largest = Math.max(largest, tail);
                total += tail;
            }
        }
        state.holes = { largest, total };
        return state.holes;
    };

    // Max-flow is the expensive part of a score, and an uncovered way out has
    // no routes to count — so it is computed only when a comparison needs it
    const routesOf = (state) => {
        if (state.routes < 0) {
            if (state.residual > 0) {
                state.routes = 0;
            } else {
                const passable = revealed.slice();
                for (const d of state.union) passable[d] = true;
                state.routes = countDisjointRoutes(passable, cols, exitIdx);
            }
        }
        return state.routes;
    };

    /** Every key after the route target, in order; negative when a is better */
    const afterRoutes = (a, b) => {
        if (holesWanted) {
            const ha = holesOf(a);
            const hb = holesOf(b);
            if (ha.largest !== hb.largest) return ha.largest - hb.largest;
            if (ha.total !== hb.total) return ha.total - hb.total;
        }
        if (nearExit && a.near !== b.near) return b.near - a.near;
        if (a.rooms !== b.rooms) return b.rooms - a.rooms;
        return a.cost - b.cost;
    };

    const compare = (a, b) => {
        if (a.residual !== b.residual) return a.residual - b.residual;
        const routes = Math.min(routeTarget, routesOf(b)) - Math.min(routeTarget, routesOf(a));
        if (routes !== 0) return routes;
        return afterRoutes(a, b);
    };

    /**
     * `compare(a, b) < 0`, reached without counting routes when the answer
     * cannot depend on them. Once the incumbent already has the routes the
     * objective asks for, a challenger can only match that — so a challenger
     * that is no better on the keys after the routes (holes, near rooms,
     * rooms, detour, whichever are on) is out before any max-flow runs, which
     * is nearly every candidate the re-placement sweep tries.
     */
    const improves = (a, b) => {
        if (a.residual !== b.residual) return a.residual < b.residual;
        if (Math.min(routeTarget, routesOf(b)) >= routeTarget) {
            if (afterRoutes(a, b) >= 0) return false;
            return Math.min(routeTarget, routesOf(a)) >= routeTarget;
        }
        return compare(a, b) < 0;
    };

    return { score, compare, improves, routesOf, holesOf, routeTarget };
}

/**
 * A test for "this set of centers has been scored already in this search". A
 * search's incumbent only ever gets better, and placements rank the same in any
 * order of their centers, so a set once scored can never improve it later and
 * need not be scored again.
 *
 * @param {number} n - Cell count
 * @returns {function(number[]): boolean} True the second and later times a set is asked about
 */
function scoredBefore(n) {
    const seen = new Set();
    const sorted = [];
    return (centers) => {
        // Insertion sort into a reused array: a handful of small numbers, tens of thousands of times
        for (let i = 0; i < centers.length; i++) {
            let j = i;
            for (; j > 0 && sorted[j - 1] > centers[i]; j--) sorted[j] = sorted[j - 1];
            sorted[j] = centers[i];
        }
        let key = 0;
        for (let i = 0; i < centers.length; i++) key = key * n + sorted[i];
        // Too many centers to number exactly: score it again rather than guess
        if (key > Number.MAX_SAFE_INTEGER) return false;
        if (seen.has(key)) return true;
        seen.add(key);
        return false;
    };
}

/**
 * Re-place one beacon at a time until no single move improves the placement,
 * judged by the full objective rather than by rooms alone: greedy coverage
 * takes the densest spot first even when moving one beacon onto the way out
 * would cover it at the cost of a room or two.
 *
 * @param {Object} scorer - createPlacementScorer result
 * @param {number} n - Cell count
 * @param {number[]} seed - Starting centers
 * @param {number} passes - Sweeps over the placement before settling
 * @returns {Object} Scored placement
 */
function refinePlacement(scorer, n, seed, passes) {
    const centers = [...seed];
    let best = scorer.score(centers);
    const skip = scoredBefore(n);
    for (let pass = 0; pass < passes; pass++) {
        let moved = false;
        for (let slot = 0; slot < centers.length; slot++) {
            const incumbent = centers[slot];
            let chosen = incumbent;
            for (let c = 0; c < n; c++) {
                if (c === incumbent || centers.includes(c)) continue;
                const trial = [...centers];
                trial[slot] = c;
                if (skip(trial)) continue;
                const scored = scorer.score(trial);
                if (scorer.improves(scored, best)) {
                    best = scored;
                    chosen = c;
                }
            }
            if (chosen !== incumbent) {
                centers[slot] = chosen;
                moved = true;
            }
        }
        if (!moved) break;
    }
    return best;
}

/**
 * Re-place two beacons at once until no pair move improves the placement.
 *
 * A one-at-a-time sweep stops at a placement where every single beacon is
 * where it should be given the others — which is not the same as the best
 * placement, because the move that would pay is often "shift this beacon off
 * the way out and slide its neighbour over to keep the way out covered", and
 * neither half of it is an improvement on its own. Measured against the
 * exhaustive optimum over an 8x8 floor, this is the difference between placing
 * three and four beacons optimally and missing a room on a third of floors.
 *
 * One beacon of the pair may go anywhere; its partner only shuffles within
 * `BEACON_PAIR_RADIUS`, which is what keeps the sweep affordable.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {Object} scorer - createPlacementScorer result
 * @param {number} n - Cell count
 * @param {Object} settled - Scored placement a one-at-a-time sweep has settled
 * @returns {Object} Scored placement, never worse than `settled`
 */
function refinePairs(grid, scorer, n, settled) {
    const { manhattan } = grid;
    const centers = [...settled.centers];
    if (centers.length < 2) return settled;
    let best = settled;
    const skip = scoredBefore(n);
    for (let pass = 0; pass < BEACON_PAIR_PASSES; pass++) {
        let moved = false;
        for (let a = 0; a < centers.length; a++) {
            for (let b = 0; b < centers.length; b++) {
                if (a === b) continue;
                const free = (c) => !centers.includes(c) || c === centers[a] || c === centers[b];
                let chosen = null;
                for (let ca = 0; ca < n; ca++) {
                    if (!free(ca)) continue;
                    for (let cb = 0; cb < n; cb++) {
                        if (cb === ca || !free(cb) || manhattan(cb, centers[b]) > BEACON_PAIR_RADIUS) continue;
                        const trial = [...centers];
                        trial[a] = ca;
                        trial[b] = cb;
                        if (skip(trial)) continue;
                        const scored = scorer.score(trial);
                        if (scorer.improves(scored, best)) {
                            best = scored;
                            chosen = [ca, cb];
                        }
                    }
                }
                if (chosen) {
                    centers[a] = chosen[0];
                    centers[b] = chosen[1];
                    moved = true;
                }
            }
        }
        if (!moved) break;
    }
    return best;
}

/**
 * Minimum-length beacon chains from the entrance region to the exit region,
 * the ones worth trying first — beam search, widest coverage kept.
 *
 * @param {Object} grid - beaconGrid helpers
 * @param {boolean[]} revealed - Flat grid of already-revealed rooms
 * @param {boolean[]} startOK - Per cell: reveal area touches the entrance region
 * @param {number[]} distToEnd - Per cell: beacons still needed after it
 * @param {number} minNeeded - Chain length
 * @param {function(number, number): boolean} linked - Whether two beacon centers chain
 * @returns {number[][]} Chains, best coverage first
 */
function minimalChains(grid, revealed, startOK, distToEnd, minNeeded, linked) {
    const n = revealed.length;
    const { diamond } = grid;
    const newCells = (c, union) => diamond(c).filter((d) => !revealed[d] && !union.has(d));
    const BEAM_WIDTH = 300;

    let states = [];
    for (let c = 0; c < n; c++) {
        if (!startOK[c] || distToEnd[c] > minNeeded - 1) continue;
        states.push({ chain: [c], union: new Set(newCells(c, new Set())) });
    }
    for (let depth = 1; depth < minNeeded; depth++) {
        const expanded = [];
        for (const state of states) {
            const last = state.chain[state.chain.length - 1];
            for (let c = 0; c < n; c++) {
                if (!linked(last, c)) continue;
                if (state.chain.includes(c)) continue;
                if (distToEnd[c] > minNeeded - depth - 1) continue;
                const union = new Set(state.union);
                for (const gained of newCells(c, state.union)) union.add(gained);
                expanded.push({ chain: [...state.chain, c], union });
            }
        }
        expanded.sort((a, b) => b.union.size - a.union.size);
        states = expanded.slice(0, BEAM_WIDTH);
    }
    states = states.filter((s) => distToEnd[s.chain[s.chain.length - 1]] === 0);
    states.sort((a, b) => b.union.size - a.union.size);
    return states.slice(0, CHAIN_CANDIDATES).map((s) => s.chain);
}

/**
 * Plan beacon placements on a labyrinth floor. Beacons reveal a 13-room
 * diamond (Manhattan radius 2), and wherever they go they are judged the same
 * way, in this order:
 *
 * 1. **Cover a path to the exit.** A placement that could have covered one and
 *    does not is inadmissible, whatever it reveals. Only a budget too small to
 *    ever cover one falls back to getting as close as it can, and the caller is
 *    told how many it would take (`minNeeded`, `corridorOpen`).
 * 2. **Cover a second independent route**, so no single blocked room can sever
 *    the way out.
 * 3. **Reveal as many new rooms as possible**, ties settled toward rooms on the
 *    way out.
 *
 * The count is the only thing the two modes disagree about:
 *
 * - **A set count** (`beaconCount > 0`): plan up to that many, fewer when the
 *   rest would reveal nothing new. The count is what you have, not a target to
 *   be declared infeasible.
 * - **No count** (`beaconCount === 0`): the fewest that cover a path to the
 *   exit — the minimum is the budget, and the objective above does the rest.
 *
 * Coverage used to be the whole objective for a set count, which is how four
 * beacons could be planned onto the densest dark pockets of a floor while the
 * way out stayed dark. It is now a constraint the placement has to clear first.
 *
 * Pure function so the planning logic is testable without DOM.
 * @param {boolean[]} revealedRooms - Flat grid of already-revealed rooms; the exit is treated as revealed
 * @param {number} cols - Grid width
 * @param {number} [beaconCount=0] - Beacons to place; 0 = fewest that cover a path
 * @returns {Object|null} { feasible, beacons: [index...], covered: Set<number>,
 *   revealedNew, minNeeded, routes, corridorOpen } or null on empty input
 */
export function computeBeaconPlan(revealedRooms, cols, beaconCount = 0, options = {}) {
    const n = revealedRooms.length;
    if (!n || !cols) return null;
    // The last room is always the exit flag, so it is known as the entrance is:
    // a beacon never gains it and never has to be spent to learn it
    const revealed = revealedRooms.slice();
    revealed[labyrinthExit(n)] = true;
    const entranceIdx = LABYRINTH_ENTRANCE;
    const exitIdx = labyrinthExit(n);
    const grid = beaconGrid(n, cols);
    const { neighbors, regionFrom } = grid;

    // Revealed regions walkable from the entrance and from the exit
    const isRevealed = (i) => revealed[i];
    const startRegion = regionFrom(entranceIdx, isRevealed);
    const endRegion = regionFrom(exitIdx, isRevealed);

    const touches = (region, open) => {
        for (const i of regionFrom(entranceIdx, open)) {
            if (region.has(i) || neighbors(i).some((nb) => region.has(nb))) return true;
        }
        return false;
    };
    const connected = touches(endRegion, isRevealed);

    const { startOK, distToEnd, minNeeded, linked } = connected
        ? { startOK: [], distToEnd: [], minNeeded: 0, linked: null }
        : beaconChainReach(grid, n, startRegion, endRegion, revealed);

    const nothingPlanned = (feasible) => ({
        feasible,
        beacons: [],
        covered: new Set(),
        revealedNew: 0,
        minNeeded,
        routes: connected ? countDisjointRoutes(revealed, cols, exitIdx) : 0,
        corridorOpen: connected,
    });

    // Without a count, the budget is the minimum that covers a path — which is
    // nothing at all when one is already revealed, and nothing possible when no
    // chain of beacons reaches the exit
    if (beaconCount <= 0) {
        if (connected) return nothingPlanned(true);
        if (!Number.isFinite(minNeeded)) return nothingPlanned(false);
    }
    const count = beaconCount > 0 ? beaconCount : minNeeded;

    // A budget that cannot cover a path has to be ranked by how close it gets;
    // one that can treats every placement that fails to as inadmissible
    const coversPath = Number.isFinite(minNeeded) && count >= minNeeded;
    const detour = detourCosts(grid, n, startRegion, exitIdx);
    const scorer = createPlacementScorer(grid, revealed, cols, detour, !coversPath, options);

    const seeds = [];
    const coverageSeed = growForCoverage(grid, revealed, count, detour, []);
    if (coverageSeed.length) seeds.push(coverageSeed);
    if (!connected && coversPath) {
        const chains = minimalChains(grid, revealed, startOK, distToEnd, minNeeded, linked);
        // Asked for the minimum and there is no chain to be found: the honest
        // answer is that the exit cannot be covered, not a plan that misses it
        if (!chains.length && beaconCount <= 0) return nothingPlanned(false);
        for (const chain of chains) seeds.push(growForCoverage(grid, revealed, count, detour, chain));
    }
    if (!seeds.length) return nothingPlanned(beaconCount > 0);

    // The chain seeds already cover a path, so ranking them settles on route
    // redundancy and rooms; the re-placement search is expensive enough to be
    // spent on the few that come out on top. A budget too small to cover a
    // path is left out of the wide search entirely: every score there costs a
    // chain search rather than a flood fill, and what such a placement is
    // really ranked on is that residual, not the last room.
    const wide = count <= BEACON_SEARCH_WIDE_LIMIT && coversPath;
    const scored = seeds.map((seed) => scorer.score(seed));
    scored.sort(scorer.compare);
    let best = scored[0];
    for (const seed of scored.slice(0, wide ? REFINE_SEEDS : 2)) {
        const refined = refinePlacement(scorer, n, seed.centers, wide ? BEACON_SWAP_PASSES : 2);
        if (scorer.compare(refined, best) < 0) best = refined;
    }
    // Pair moves only pay once a one-at-a-time sweep has nothing left, so they
    // are spent on the placement that came out of it rather than on each seed
    if (wide) best = refinePairs(grid, scorer, n, best);

    return {
        feasible: true,
        beacons: withoutIdleBeacons(grid, revealed, best.centers),
        covered: new Set(best.union),
        revealedNew: best.rooms,
        minNeeded,
        routes: scorer.routesOf(best),
        corridorOpen: best.residual === 0,
    };
}

/**
 * Put a beacon plan's centers in the order they are best placed, for a floor
 * where only the first few go down now and the rest later.
 *
 * The best two-beacon plan is generally not the first two of the best
 * five-beacon plan, so a player who opens with two and reveals five over the
 * floor is better served by planning all five up front and placing them so
 * every prefix is as good as it can be. Greedy, under the planner's own
 * objective (covered path to the exit, then a second route, then rooms, then
 * detour): the first is the center that scores best alone, each next one the
 * best addition to those already chosen. Only the plan's own centers are
 * considered, so the full set is still exactly the plan.
 *
 * The scorer measures how many beacons a prefix still leaves to cover the way
 * out (the planner's gradient mode), so a prefix short of the path is ranked
 * on getting closer to it rather than on rooms alone. Ties keep the plan's
 * order.
 *
 * @param {boolean[]} revealedRooms - Flat grid of already-revealed rooms, as given to computeBeaconPlan
 * @param {number} cols - Grid width
 * @param {number[]} centers - The plan's beacon centers
 * @param {boolean} [keepOrder=false] - Score the prefixes of `centers` as given instead of reordering
 * @param {BeaconPlanOptions} [options] - The planner options the plan was made under
 * @returns {Object|null} { beacons: ordered centers, prefixes: [{ covered: Set<number>, revealedNew,
 *   corridorOpen, residual, routes }] — prefixes[i] is the first i+1 beacons } or null on empty input
 */
export function orderBeaconsForPrefixes(revealedRooms, cols, centers, keepOrder = false, options = {}) {
    const n = revealedRooms.length;
    if (!n || !cols || !Array.isArray(centers)) return null;
    const revealed = revealedRooms.slice();
    revealed[labyrinthExit(n)] = true;
    const grid = beaconGrid(n, cols);
    const startRegion = grid.regionFrom(LABYRINTH_ENTRANCE, (i) => revealed[i]);
    const detour = detourCosts(grid, n, startRegion, labyrinthExit(n));
    const scorer = createPlacementScorer(grid, revealed, cols, detour, true, options);

    const remaining = [...centers];
    const ordered = [];
    const prefixes = [];
    while (remaining.length) {
        let bestAt = 0;
        let best = scorer.score([...ordered, remaining[0]]);
        for (let i = 1; i < (keepOrder ? 0 : remaining.length); i++) {
            const scored = scorer.score([...ordered, remaining[i]]);
            if (scorer.compare(scored, best) < 0) {
                best = scored;
                bestAt = i;
            }
        }
        ordered.push(remaining[bestAt]);
        remaining.splice(bestAt, 1);
        prefixes.push({
            covered: new Set(best.union),
            revealedNew: best.rooms,
            corridorOpen: best.residual === 0,
            residual: best.residual,
            routes: scorer.routesOf(best),
        });
    }
    return { beacons: ordered, prefixes };
}

/**
 * Beacons used on the floor so far, out of the last plan drawn on it: those
 * the record had already counted, plus each of its centers whose planned rooms
 * are all revealed now. A guess, not a reading — torches or another beacon
 * lighting the same rooms count too, and a beacon put down off the plan is not
 * seen at all.
 * @param {boolean[]} revealed - Flat grid of revealed rooms (entrance included)
 * @param {Object|null} prior - { placedBefore, all: [{ idx, watch: number[] }] }
 * @returns {{ placedBefore: number, used: Object[] }}
 */
export function beaconsUsedOnFloor(revealed, prior) {
    if (!prior) return { placedBefore: 0, used: [] };
    const exit = labyrinthExit(revealed.length);
    const lit = (i) => revealed[i] || i === exit;
    const used = Array.isArray(prior.all) ? prior.all.filter((c) => c.watch.length > 0 && c.watch.every(lit)) : [];
    return { placedBefore: (prior.placedBefore || 0) + used.length, used };
}

/**
 * Put the beacons a plan's way out depends on first. A beacon is a room
 * beacon when taking it out leaves the way out just as covered (same residual)
 * with as many of the independent routes wanted; such beacons are taken out
 * one at a time from the back of the order, and what cannot be taken out is
 * the route group. Every beacon whose removal alone would raise the residual
 * or drop a route is in it, and where two beacons each cover the same stretch
 * one is kept, so the route group on its own covers the way out. Each group
 * keeps the order it came in.
 *
 * @param {boolean[]} revealedRooms - Flat grid of already-revealed rooms
 * @param {number} cols - Grid width
 * @param {number[]} centers - The plan's beacon centers, in their current order
 * @param {BeaconPlanOptions} [options] - The planner options the plan was made under
 * @returns {{ beacons: number[], onRoute: boolean[] }} Reordered centers, and per reordered center whether it is on the route
 */
export function orderBeaconsPathFirst(revealedRooms, cols, centers, options = {}) {
    const n = revealedRooms.length;
    if (!n || !cols || !Array.isArray(centers) || centers.length < 2) {
        return { beacons: [...(centers || [])], onRoute: (centers || []).map(() => false) };
    }
    const revealed = revealedRooms.slice();
    revealed[labyrinthExit(n)] = true;
    const grid = beaconGrid(n, cols);
    const startRegion = grid.regionFrom(LABYRINTH_ENTRANCE, (i) => revealed[i]);
    const detour = detourCosts(grid, n, startRegion, labyrinthExit(n));
    const scorer = createPlacementScorer(grid, revealed, cols, detour, true, options);
    const target = scorer.routeTarget;

    const whole = scorer.score(centers);
    const wholeRoutes = Math.min(target, scorer.routesOf(whole));
    let kept = [...centers];
    for (let i = centers.length - 1; i >= 0; i--) {
        const trial = kept.filter((x) => x !== centers[i]);
        const without = scorer.score(trial);
        if (without.residual > whole.residual) continue;
        if (Math.min(target, scorer.routesOf(without)) < wholeRoutes) continue;
        kept = trial;
    }
    const route = centers.filter((c) => kept.includes(c));
    const rooms = centers.filter((c) => !kept.includes(c));
    return {
        beacons: [...route, ...rooms],
        onRoute: [...route.map(() => true), ...rooms.map(() => false)],
    };
}

/**
 * A key for everything a beacon plan was ordered and placed under, so a plan
 * staged under other settings is re-planned rather than continued.
 * @param {BeaconPlanOptions} [options]
 * @param {boolean} [pathFirst=false]
 * @returns {string}
 */
export function beaconOptionsKey(options = {}, pathFirst = false) {
    const o = normalizeBeaconOptions(options);
    return `${o.priority}|${o.routes}|${o.nearExit ? 1 : 0}|${pathFirst ? 1 : 0}`;
}

/** Highest "plan for" count the toolbar accepts, the same ceiling as the beacon count */
export const BEACON_PLAN_FOR_MAX = 20;

/**
 * Stage a beacon plan for a floor where `planFor` beacons will be revealed in
 * all but only some go down now: plan the whole floor's worth, order it so
 * every prefix is as good as it can be, and say how many of them are "now".
 *
 * Returns null whenever the answer is the ordinary plan — no "plan for" count,
 * one no bigger than what is placed now, or nothing beyond it to plan — so the
 * caller draws exactly what it drew before.
 *
 * "Now" is the beacon count when one is set, less the beacons already used on
 * the floor, then clamped to the beacons held — in that order, because the
 * stock held has already gone down by the ones used. In the automatic mode it
 * is the shortest prefix that covers a path to the exit (none at all when one
 * is already revealed).
 *
 * A plan staged earlier on the same floor is continued rather than replaced
 * once any of its beacons has been used (every room it was planned to reveal
 * is revealed), as long as the plan-for is unchanged and each beacon it still
 * has left reveals something the others do not: the remaining beacons keep
 * their labels and order. Otherwise a fresh plan is made for what is left of the floor's
 * plan-for total, labelled on from the beacons already used.
 *
 * @param {Object} args
 * @param {boolean[]} args.revealed - Flat grid of revealed rooms (entrance included)
 * @param {number} args.cols - Grid width
 * @param {number} args.count - The beacon count as set for the floor (not clamped to the bag);
 *   0 = the fewest that cover a path
 * @param {number|null} [args.held=null] - Beacons held now, or null when unknown
 * @param {number} args.planFor - Beacons planned for the floor in all; 0 = same as the count
 * @param {Object} args.basePlan - computeBeaconPlan(revealed, cols, count), what would be drawn today
 * @param {Object|null} [args.prior] - The staged plan last drawn on this floor:
 *   { planFor, placedBefore, all: [{ idx, label, watch: number[] }] }
 * @returns {Object|null} { beacons, labels, nowCount, prefixes, total, placedBefore, continued } or null
 */
export function stageBeaconPlan({
    revealed,
    cols,
    count,
    held = null,
    planFor,
    basePlan,
    prior = null,
    options = {},
    pathFirst = false,
}) {
    const n = revealed.length;
    const target = Math.min(BEACON_PLAN_FOR_MAX, Math.max(0, Math.floor(Number(planFor) || 0)));
    if (!n || !cols || !target || !basePlan?.feasible) return null;
    // Beacons the floor has had used out of the last staged plan on it. They
    // count against the floor's total whatever the plan-for is now: a plan-for
    // changed mid-floor plans what is left of the new total, labelled on from
    // the beacons already down, rather than a whole new set from B1. Only the
    // same plan-for continues the old plan as it was.
    const { placedBefore, used } = beaconsUsedOnFloor(revealed, prior);
    let continued = null;
    if (prior && Array.isArray(prior.all)) {
        const sameSettings = (prior.optionsKey ?? beaconOptionsKey()) === beaconOptionsKey(options, pathFirst);
        // Continued once a beacon is spent, and on every recalculation after: a continued draw
        // stores only the beacons left and folds the spent ones into `placedBefore`, so a second
        // unchanged recalculation sees no newly used beacon and must still keep the plan
        if ((used.length || placedBefore > 0) && prior.planFor === target && sameSettings) {
            const left = prior.all.filter((c) => !used.includes(c));
            const lit = revealed.slice();
            lit[labyrinthExit(n)] = true;
            const centers = left.map((c) => c.idx);
            const worthIt = withoutIdleBeacons(beaconGrid(n, cols), lit, centers).length === centers.length;
            if (left.length && worthIt) continued = left;
        }
    }

    // A set count is the floor's own ("beacons to place on this floor"), so
    // the beacons already used come off it first; only what is still to go
    // down is then held against the bag, which those used ones already left
    const outstanding = count > 0 ? Math.max(0, count - placedBefore) : 0;
    const placeable = held == null ? outstanding : Math.min(outstanding, Math.max(0, held));
    const nowFrom = (prefixes, available) => {
        if (count > 0) return Math.min(placeable, available);
        if (basePlan.minNeeded === 0 || !prefixes.length) return 0;
        const at = prefixes.findIndex((p) => p.corridorOpen);
        return at < 0 ? available : at + 1;
    };

    if (continued) {
        const ordered = orderBeaconsForPrefixes(
            revealed,
            cols,
            continued.map((c) => c.idx),
            true,
            options
        );
        return {
            beacons: ordered.beacons,
            labels: continued.map((c) => c.label),
            nowCount: nowFrom(ordered.prefixes, continued.length),
            prefixes: ordered.prefixes,
            total: placedBefore + continued.length,
            placedBefore,
            continued: true,
        };
    }

    const budget = target - placedBefore;
    const base = count > 0 ? placeable : basePlan.beacons.length;
    if (budget <= base) return null;
    const full = computeBeaconPlan(revealed, cols, budget, options);
    if (!full?.feasible || full.beacons.length <= base) return null;
    let ordered = orderBeaconsForPrefixes(revealed, cols, full.beacons, false, options);
    // Path first: the beacons the way out needs lead, each group in the
    // greedy order, and the prefixes are re-scored in that order
    if (pathFirst) {
        const first = orderBeaconsPathFirst(revealed, cols, ordered.beacons, options);
        ordered = orderBeaconsForPrefixes(revealed, cols, first.beacons, true, options);
    }
    return {
        beacons: ordered.beacons,
        labels: ordered.beacons.map((_, i) => `B${placedBefore + i + 1}`),
        nowCount: nowFrom(ordered.prefixes, ordered.beacons.length),
        prefixes: ordered.prefixes,
        total: placedBefore + ordered.beacons.length,
        placedBefore,
        continued: false,
    };
}
