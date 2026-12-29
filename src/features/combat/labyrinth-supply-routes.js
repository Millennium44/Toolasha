/**
 * The cheapest rooms joining the labyrinth's cleared ground to every set of places (chests, the exit), counted in
 * supplies: how many rooms in all, how many of them only a shroud will do for and how many only a torch.
 *
 * `chestTours` in `labyrinth-pathing.js` weighs a shroud above any number of torches. That is right while torches are
 * plenty. When they are not, a room is a torch or a shroud, whichever is left, so what counts is the rooms in all, as
 * long as neither kind runs out. One number cannot rank that: this keeps every trade between the three counts.
 *
 * Pure grid maths, like `labyrinth-pathing.js`.
 */

/** What entering a room takes. `WALL` cannot be entered, `EITHER` takes a torch or a shroud */
export const ROOM_COST = Object.freeze({ WALL: 0, FREE: 1, EITHER: 2, SHROUD: 3, TORCH: 4 });

// The three counts in one whole number, eight bits each with the top one spare, so they add up and compare at once
const ROOMS = 1 << 16;
const SHROUDS = 1 << 8;
const SPARE_BITS = 0x808080;
const COUNTS = { [ROOM_COST.FREE]: 0, [ROOM_COST.EITHER]: ROOMS, [ROOM_COST.SHROUD]: ROOMS + SHROUDS };
COUNTS[ROOM_COST.TORCH] = ROOMS + 1;
const roomsIn = (counts) => counts >> 16;
const shroudsIn = (counts) => (counts >> 8) & 0x7f;
const MOST = 0x7f;
/** Whether no count of `a` is above that of `b` */
const noneAbove = (a, b) => (((b | SPARE_BITS) - a) & SPARE_BITS) === SPARE_BITS;

/** The most comparisons before the full search gives up, some 30 ms of them. Two in a hundred of the hardest made-up floors take more */
const MAX_COMPARISONS = 2_000_000;

/** The most rooms the three counts have room for */
export const SUPPLY_ROUTES_MAX_ROOMS = 100;

/**
 * A Dreyfus-Wagner search that keeps, for each room and set of places, every choice of rooms no other beats on all three
 * counts. Of two with the same counts the one with less `extra` is kept.
 *
 * @param {Object} args
 * @param {number[]} args.costs - A `ROOM_COST` for each room, at most `SUPPLY_ROUTES_MAX_ROOMS` of them
 * @param {number[]} args.extra - What settles two routes with the same counts, for each room; whole and not negative
 * @param {function(number): number[]} args.neighbors - Adjacent rooms
 * @param {number[]} args.ground - Rooms already stood on, joined to each other
 * @param {number[]} args.places - Rooms to reach, none of them ground
 * @param {{rooms?: number, shrouds?: number, torches?: number}} [args.within] - The most of each count a choice may come
 *   to; one left out has no limit. Without it only the choice with the fewest rooms is kept, of those the one with the
 *   fewest that must be shrouded: many times faster
 * @param {number} [args.maxComparisons] - Comparisons made before it gives up
 * @returns {null|function(number): Array<{rooms: number, shrouds: number, torches: number, extra: number,
 *   trace: function(): Set<number>}>}
 *   For a set of places (a bit each), the choices left: `rooms` in all, of them `shrouds` that must be shrouded and
 *   `torches` that must be entered. `trace` gives the rooms, the ground left out. Null when it gave up
 */
export function supplyRoutes({
    costs,
    extra,
    neighbors,
    ground,
    places,
    within = null,
    maxComparisons = MAX_COMPARISONS,
}) {
    const cap = (value) => Math.max(0, Math.min(MOST, value ?? MOST));
    const limit = within && cap(within.rooms) * ROOMS + cap(within.shrouds) * SHROUDS + cap(within.torches);
    const n = costs.length;
    const counts = costs.map((cost) => COUNTS[cost] ?? 0);
    const home = ground[0];
    // Ground that is not adjacent still counts as joined
    const next = costs.map((cost, u) =>
        cost === ROOM_COST.WALL ? [] : neighbors(u).filter((v) => costs[v] !== ROOM_COST.WALL)
    );
    for (const g of ground) {
        if (g === home) continue;
        next[g].push(home);
        next[home].push(g);
    }
    const onGround = new Array(n).fill(false);
    for (const g of ground) onGround[g] = true;

    // One entry for each choice kept or once kept: its counts, its room, and the one or two it was made from
    const countsOf = [];
    const extraOf = [];
    const roomOf = [];
    const from = [];
    const other = [];
    const gone = [];
    const cells = Array.from({ length: n << places.length }, () => []);
    const beats = limit === null ? (a, b) => a <= b : noneAbove;
    let compared = 0;
    /** Keep a choice for a cell unless one there is as good; its number, or -1 */
    const keep = (cell, room, total, more, a, b) => {
        const kept = cells[cell];
        compared += kept.length + 1;
        if (limit !== null && !noneAbove(total, limit)) return -1;
        for (let i = 0; i < kept.length; i++) {
            const had = countsOf[kept[i]];
            if (had === total ? extraOf[kept[i]] <= more : beats(had, total)) return -1;
        }
        const id = countsOf.length;
        countsOf.push(total);
        extraOf.push(more);
        roomOf.push(room);
        from.push(a);
        other.push(b);
        gone.push(false);
        let left = 0;
        for (const old of kept) {
            if (beats(total, countsOf[old])) gone[old] = true;
            else kept[left++] = old;
        }
        kept.length = left;
        kept.push(id);
        return id;
    };

    for (let set = 1; set < 1 << places.length; set++) {
        const row = set * n;
        const single = places.findIndex((_, k) => set === 1 << k);
        if (single >= 0) {
            const room = places[single];
            keep(row + room, room, counts[room], extra[room], -1, -1);
        }
        // Two smaller sets meeting in one room, which both have paid for
        for (let part = (set - 1) & set; part > (set ^ part); part = (part - 1) & set) {
            const one = part * n;
            const two = (set ^ part) * n;
            if (compared > maxComparisons) return null;
            for (let room = 0; room < n; room++) {
                const firsts = cells[one + room];
                const seconds = cells[two + room];
                for (let i = 0; i < firsts.length; i++) {
                    const a = firsts[i];
                    const rest = countsOf[a] - counts[room];
                    for (let k = 0; k < seconds.length; k++) {
                        const b = seconds[k];
                        keep(row + room, room, rest + countsOf[b], extraOf[a] + extraOf[b] - extra[room], a, b);
                    }
                }
            }
        }
        // Walk on from there, fewest rooms first
        const byRooms = [];
        const queue = (id) => (byRooms[roomsIn(countsOf[id])] ??= []).push(id);
        for (let room = 0; room < n; room++) cells[row + room].forEach(queue);
        for (let rooms = 0; rooms < byRooms.length; rooms++) {
            const open = byRooms[rooms] ?? [];
            if (compared > maxComparisons) return null;
            for (let at = 0; at < open.length; at++) {
                const id = open[at];
                if (gone[id]) continue;
                for (const room of next[roomOf[id]]) {
                    const made = keep(row + room, room, countsOf[id] + counts[room], extraOf[id] + extra[room], id, -1);
                    if (made >= 0) queue(made);
                }
            }
        }
    }

    const trace = (id) => {
        const rooms = new Set();
        const stack = [id];
        while (stack.length) {
            const at = stack.pop();
            if (!onGround[roomOf[at]]) rooms.add(roomOf[at]);
            if (from[at] >= 0) stack.push(from[at]);
            if (other[at] >= 0) stack.push(other[at]);
        }
        return rooms;
    };
    return (set) =>
        set
            ? cells[set * n + home].map((id) => ({
                  rooms: roomsIn(countsOf[id]),
                  shrouds: shroudsIn(countsOf[id]),
                  torches: countsOf[id] & 0x7f,
                  extra: extraOf[id],
                  trace: () => trace(id),
              }))
            : [{ rooms: 0, shrouds: 0, torches: 0, extra: 0, trace: () => new Set() }];
}
