/**
 * The Path while torches are short in a run: any fight or skilling room may be shrouded to save one. Held to the order it
 * promises (never past what is held, the exit, most chests, fewest rooms, fewest that must be shrouded) against a search
 * that tries every set of rooms, on two floors a player ran, and walked room by room.
 */

import { describe, test, expect } from 'vitest';

import { computeLabyrinthPathWithin, orderRouteFromStart, plannedShrouds } from './labyrinth-pathing.js';
import { ROOM_COST, supplyRoutes } from './labyrinth-supply-routes.js';

// S = cleared, . or a number of seconds = clearable, X = needs a shroud, T = treasure, F = exit, U = not revealed and
// counted as needing a shroud, ? = not revealed and counted as clearable, # = not revealed and avoided
function floorOf(text) {
    const rows = text
        .trim()
        .split('\n')
        .map((row) => row.trim().split(/\s+/));
    const tiles = rows.flat().map((word, i) =>
        word === '#'
            ? null
            : {
                  cleared: word === 'S',
                  isEntrance: i === 0,
                  needsShroud: word === 'X' || word === 'U',
                  isTreasure: word === 'T',
                  isExit: word === 'F',
                  isUnknown: word === 'U' || word === '?',
                  seconds: /^\d/.test(word) ? Number(word) : undefined,
              }
    );
    return { tiles, cols: rows[0].length };
}

const neighborsOf = (i, cols, n) =>
    [i % cols > 0 && i - 1, i % cols < cols - 1 && i + 1, i >= cols && i - cols, i + cols < n && i + cols].filter(
        (at) => at !== false
    );

const FLOOR = 12;
const plan = (tiles, cols, torch, shroud, options = {}, over = {}) =>
    computeLabyrinthPathWithin(
        tiles,
        cols,
        { known: true, torch, shroud, floor: FLOOR, shroudTier: 'expert', paid: -1, ...over },
        options
    );
/** The same without a run going: how torches were planned before they could be short */
const usual = (tiles, cols, torch, shroud, options, over) =>
    plan(tiles, cols, torch, shroud, options, { ...over, floor: undefined });

function randomFrom(seed) {
    return () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** A made-up floor. `unknown` is how a room not in sight is counted: 'shroud', 'clearable' or 'avoid' */
function randomFloor(random, cols, chests, { unknown = null, hidden = 0.3 } = {}) {
    const n = cols * cols;
    const hard = random() * 0.7;
    const done = random() * 0.2;
    const tiles = Array.from({ length: n }, (_, i) => {
        const cleared = i === 0 || (i < n - 1 && random() < done);
        const isUnknown = !!unknown && !cleared && i < n - 1 && random() < hidden;
        const needsShroud = !cleared && i < n - 1 && (isUnknown ? unknown === 'shroud' : random() < hard);
        const seconds = random() < 0.8 ? Math.floor(random() * 300) : undefined;
        return {
            cleared,
            isEntrance: i === 0,
            isExit: i === n - 1,
            isTreasure: false,
            isUnknown,
            needsShroud,
            seconds,
        };
    });
    for (let k = 0; k < chests; k++) {
        const at = 1 + Math.floor(random() * (n - 2));
        Object.assign(tiles[at], { isTreasure: true, needsShroud: false, isUnknown: false, cleared: false });
    }
    return unknown === 'avoid' ? tiles.map((t) => (t.isUnknown ? null : t)) : tiles;
}

/** The queued rooms the game will enter with the torches held, in order */
const committed = (tiles, torch, { paid = -1, queued = [] }) =>
    queued.filter((i) => i !== paid && !tiles[i].cleared && !tiles[i].needsShroud).slice(0, torch);

/** What a set of rooms costs: rooms in all, those only a shroud will do for, those only a torch will do for */
function costOf(tiles, rooms, { paid = -1, queued = [] } = {}) {
    const open = rooms.filter(
        (i) => !tiles[i].cleared && i !== 0 && !(i === paid && !tiles[i].needsShroud) && !queued.includes(i)
    );
    return {
        rooms: open.length,
        must: open.filter((i) => tiles[i].needsShroud).length,
        enter: open.filter((i) => tiles[i].isTreasure || tiles[i].isExit).length,
    };
}

/** The best set of rooms by trying every one, or null when the exit cannot be reached with what is held */
function bestByTryingAll(tiles, cols, torches, shroud, { chests = 'all', ...given } = {}) {
    // Queued rooms are entered whatever is planned: their torches are gone, and going through them is free
    const over = { ...given, queued: committed(tiles, torches, given) };
    const torch = torches - over.queued.length;
    const n = tiles.length;
    const around = tiles.map((_, i) => neighborsOf(i, cols, n).reduce((set, at) => set | (1 << at), 0));
    let ground = 1;
    let walls = 0;
    tiles.forEach((t, i) => {
        if (!t) walls |= 1 << i;
        else if (t.cleared) ground |= 1 << i;
    });
    let best = null;
    let needs = Infinity;
    for (let set = 1; set < 1 << n; set += 2) {
        if (set & walls || set & ground & ~1 || !(set & (1 << (n - 1)))) continue;
        const open = set | ground;
        let joined = 1;
        for (let before = 0; before !== joined;) {
            before = joined;
            for (let i = 0; i < n; i++) if (joined & (1 << i)) joined |= around[i] & open;
        }
        if (set & ~joined) continue;
        const rooms = [];
        for (let i = 1; i < n; i++) if (set & (1 << i)) rooms.push(i);
        const cost = costOf(tiles, rooms, over);
        if (cost.must > shroud) continue;
        needs = Math.min(needs, Math.max(cost.enter, cost.rooms - shroud));
        if (cost.enter > torch || cost.rooms > torch + shroud) continue;
        const found = { ...cost, chests: rooms.filter((i) => tiles[i].isTreasure && !tiles[i].cleared).length };
        const by = best
            ? (chests === 'none' ? 0 : best.chests - found.chests) || found.rooms - best.rooms || found.must - best.must
            : -1;
        if (by < 0) best = found;
    }
    return { best, needs: needs + over.queued.length };
}

/** What holds for every plan for short torches, whatever the floor */
function expectSound(path, tiles, torch, shroud, { paid = -1, queued = [] } = {}) {
    const shrouds = plannedShrouds(path, tiles);
    const entered = [...path.route].filter(
        (i) => !shrouds.has(i) && !tiles[i].cleared && i !== 0 && !(i === paid && !tiles[i].needsShroud)
    );
    expect(path.shrouds).toBe(shrouds.size);
    expect(path.torches).toBe(entered.length);
    expect(path.torches).toBeLessThanOrEqual(torch);
    expect(path.shrouds).toBeLessThanOrEqual(shroud);
    for (const i of shrouds) {
        expect(path.route.has(i)).toBe(true);
        expect(tiles[i].isTreasure || tiles[i].isExit || tiles[i].cleared).toBe(false);
        // One the game will enter anyway is no shroud of choice
        expect(committed(tiles, torch, { paid, queued })).not.toContain(i);
    }
    for (const i of path.route) if (tiles[i].needsShroud && !tiles[i].cleared) expect(shrouds.has(i)).toBe(true);
}

/** Floor 12 as a player had it: 8 torches, 9 shrouds */
const FIRST = `S X X X T X X X
               S 543 84 X X X X X
               S T X X 704 X X X
               182 T 704 72 U X X X
               U U T X X X 122 X
               U X X X X X X 122
               U U X T X X X 85
               U U U X X T X F`;
/** The same floor a few presses later: 8 torches, 6 shrouds */
const LATER = `S X X X T X X X
               S 543 84 X X X X X
               S T X X 704 X X X
               182 T 704 72 X X X X
               U U T S S S 122 X
               U X X X X X X 122
               U U X T X X X 85
               U U U X X T X F`;

describe('two boards a player ran short of torches on', () => {
    test.each([
        ['the first', FIRST, 9, 6],
        ['the later', LATER, 6, 5],
    ])('%s: every chest that can be had, within what is held', (_name, text, shroud, chests) => {
        const { tiles, cols } = floorOf(text);
        const before = usual(tiles, cols, 8, shroud, { tieBreak: 'time' });
        const path = plan(tiles, cols, 8, shroud, { tieBreak: 'time' });
        expectSound(path, tiles, 8, shroud);
        expect(path.budget).toMatchObject({ short: true, exitOutOfReach: false, droppedChests: 0 });
        expect(path.route.has(63)).toBe(true);
        expect(path.chests.size).toBe(chests);
        expect(before.chests.size).toBeLessThanOrEqual(3);
    });

    test('the later one takes one room fewer than the player found by hand on the first', () => {
        const { tiles, cols } = floorOf(LATER);
        const path = plan(tiles, cols, 8, 6);
        // 6 torches and 5 shrouds by hand: the same eleven rooms, one of them entered to keep a shroud
        expect(path.rooms).toBe(11);
        expect([path.torches, path.shrouds]).toEqual([7, 4]);
    });
});

describe('against every set of rooms on small floors', () => {
    test.each(['shroud', 'clearable', 'avoid'])('the ? mode %s', (unknown) => {
        const random = randomFrom(unknown.length * 1000 + 7);
        const seen = { exit: 0, out: 0 };
        for (let k = 0; k < 60; k++) {
            const tiles = randomFloor(random, 4, Math.floor(random() * 5), { unknown });
            const torch = Math.floor(random() * 9);
            const shroud = Math.floor(random() * 8);
            const open = tiles.map((_, i) => i).filter((i) => i && i < 15 && tiles[i] && !tiles[i].cleared);
            const over = {
                paid: random() < 0.4 && open.length ? open[Math.floor(random() * open.length)] : -1,
                queued: open.filter(() => random() < 0.15),
            };
            for (const chests of ['all', 'none']) {
                const tieBreak = random() < 0.5 ? 'time' : 'reveals';
                const path = plan(tiles, 4, torch, shroud, { chests, tieBreak }, over);
                const { best, needs } = bestByTryingAll(tiles, 4, torch, shroud, { chests, ...over });
                if (!path) {
                    expect(best).toBeNull();
                    continue;
                }
                // A floor whose way out needs more shrouds than are held is left as it was
                if (path.budget?.shroudsShort) {
                    expect(best).toBeNull();
                    continue;
                }
                expect(path.budget.short).toBe(true);
                expectSound(path, tiles, torch, shroud, over);
                expect(path.budget.exitOutOfReach).toBe(best === null);
                if (!best) {
                    seen.out++;
                    expect(path.route.has(15)).toBe(false);
                    expect(path.budget.exitTorches).toBe(needs);
                    continue;
                }
                seen.exit++;
                const cost = costOf(tiles, [...path.route], { ...over, queued: committed(tiles, torch, over) });
                const chestsOpened = chests === 'none' ? 0 : path.chests.size;
                expect([chestsOpened, cost.rooms, cost.must]).toEqual([
                    chests === 'none' ? 0 : best.chests,
                    best.rooms,
                    best.must,
                ]);
            }
        }
        expect(seen.exit).toBeGreaterThan(20);
        expect(seen.out).toBeGreaterThan(3);
    });
});

describe('how the rooms are paid for', () => {
    const line = 'S 10 50 20 40 30 F';
    test('spare shrouds go on the slowest rooms, until the floors to come have the torches they cannot do without', () => {
        const { tiles, cols } = floorOf(line);
        // Six rooms with 4 torches and 6 shrouds. The 4 left are a third of a floor, so more than one is to be a torch
        const path = plan(tiles, cols, 4, 6);
        expect([...plannedShrouds(path, tiles)].sort()).toEqual([2, 3, 4, 5]);
        expect(path.budget.sparing).toBe(4);
        expect([...path.saving].sort()).toEqual([2, 3, 4, 5]);
        // 40 left after it are near three floors: some twelve torches for their exits and chests
        const more = plan(tiles, cols, 14, 32);
        expect(more.budget).toMatchObject({ short: true, sparing: 4 });
        expect(14 - more.torches).toBe(12);
        // Torches to spare already: a shroud kept does for one of them later
        expect(plan(tiles, cols, 30, 20, {}, { stayShort: true }).shrouds).toBe(0);
    });

    test('with fewer shrouds than torches none is spent that is not needed', () => {
        const { tiles, cols } = floorOf(line);
        const path = plan(tiles, cols, 7, 1);
        expect(path.budget).toMatchObject({ short: true, sparing: 0 });
        expect([path.torches, path.shrouds]).toEqual([6, 0]);
        // Four torches for six rooms: two shrouds are needed, on the slowest
        expect([...plannedShrouds(plan(tiles, cols, 4, 2), tiles)].sort()).toEqual([2, 4]);
    });

    test('a room without a time counts as the slowest', () => {
        const { tiles, cols } = floorOf('S 10 50 . 40 F');
        expect([...plannedShrouds(plan(tiles, cols, 4, 1), tiles)]).toEqual([2]);
        expect([...plannedShrouds(plan(tiles, cols, 3, 2), tiles)].sort()).toEqual([2, 3]);
    });

    test('a room not in sight is not shrouded while a known one will do', () => {
        const { tiles, cols } = floorOf('S ? 5 ? F');
        expect([...plannedShrouds(plan(tiles, cols, 3, 1), tiles)]).toEqual([2]);
        expect(plannedShrouds(plan(tiles, cols, 2, 2), tiles).size).toBe(2);
        // More shrouds than torches, and still only what is in sight
        expect([...plannedShrouds(plan(tiles, cols, 4, 9), tiles)]).toEqual([2]);
    });

    test('no torch reaches no exit, and no shroud leaves only torches', () => {
        const { tiles, cols } = floorOf(line);
        const none = plan(tiles, cols, 0, 9);
        expect(none.budget).toMatchObject({ short: true, exitOutOfReach: true, exitTorches: 1 });
        expect(none.route.size).toBe(0);
        const bare = plan(tiles, cols, 6, 0);
        expect([bare.torches, bare.shrouds]).toEqual([6, 0]);
        expect(plan(tiles, cols, 5, 0).budget).toMatchObject({ exitOutOfReach: true, exitTorches: 6 });
    });

    test('an exit out of reach only for the torches queued rooms take is told apart', () => {
        const { tiles, cols } = floorOf(`S 5 5 F
                                         5 X X X
                                         5 X X X`);
        // Three torches reach the exit; the two rooms queued below take two of them
        const queued = plan(tiles, cols, 3, 0, {}, { queued: [4, 8] });
        expect(queued.budget).toMatchObject({ exitOutOfReach: true, exitTorches: 5, queueInTheWay: true });
        // On the way they are part of it, and with too few either way the queue is not to blame
        expect(plan(tiles, cols, 3, 0, {}, { queued: [1, 2] }).budget.exitOutOfReach).toBe(false);
        const poor = plan(tiles, cols, 2, 0, {}, { queued: [4] }).budget;
        expect(poor.exitOutOfReach).toBe(true);
        expect(poor.queueInTheWay).toBeUndefined();
        expect(plan(tiles, cols, 2, 0).budget.queueInTheWay).toBeUndefined();
    });

    test('chests are still opened when the exit is out of reach', () => {
        const { tiles, cols } = floorOf(`S 5 T
                                         X X X
                                         X X F`);
        const path = plan(tiles, cols, 1, 2);
        expect(path.budget).toMatchObject({ short: true, exitOutOfReach: true });
        expect([...path.chests]).toEqual([2]);
        expect([...plannedShrouds(path, tiles)]).toEqual([1]);
    });
});

describe('which chests', () => {
    // A chest two rooms off the way out behind shrouds, and one three rooms off
    const floor = () =>
        floorOf(`S 5 5 5 5 5 F
                 X X X X X X X
                 X X X X X X X
                 T X X X X X X
                 X X X X X T X`);
    test('near takes the one whose branch is two rooms, shrouded or not, and says what all would open', () => {
        const { tiles, cols } = floor();
        const path = (chests) => plan(tiles, cols, 9, 12, { chests }, { stayShort: true });
        expect([...path('all').chests].sort((a, b) => a - b)).toEqual([21, 33]);
        const near = path('near');
        expect([...near.chests]).toEqual([21]);
        expect(near.budget.allChests).toBe(2);
        expect(path('none').chests.size).toBe(0);
        expect(path('none').budget.droppedChests).toBe(0);
    });

    test('near opens a chest it can pay for past a nearer one that takes shrouds it has not', () => {
        const { tiles, cols } = floorOf(`S . . . . .
                                         . . X . . .
                                         . . X X . .
                                         X T X T X .
                                         . X . X . T
                                         . . . . . F`);
        const near = plan(tiles, cols, 15, 0, { chests: 'near' }, { floor: 3, stayShort: true });
        expect(near.budget.short).toBeTruthy();
        expect([...near.chests].sort((a, b) => a - b)).toEqual([19, 29]);
        expectSound(near, tiles, 15, 0);
    });

    test('near never opens more than all, and all is what it says it is', () => {
        const random = randomFrom(99);
        for (let k = 0; k < 60; k++) {
            const tiles = randomFloor(random, 6, 4, { unknown: 'shroud' });
            const [torch, shroud] = [Math.floor(random() * 14), Math.floor(random() * 12)];
            const near = plan(tiles, 6, torch, shroud, { chests: 'near' });
            if (!near.budget?.short) continue;
            expectSound(near, tiles, torch, shroud);
            const all = plan(tiles, 6, torch, shroud, { chests: 'all' });
            expect(near.chests.size).toBeLessThanOrEqual(all.chests.size);
            expect(near.budget.exitOutOfReach).toBe(all.budget.exitOutOfReach);
            if (near.budget.allChests !== undefined) expect(near.budget.allChests).toBe(all.chests.size);
        }
    });
});

describe('chests before the way out', () => {
    test('not while a room on the way is only guessed to be clearable and no shroud is left for it', () => {
        // The chest is one shroud off the way out; of the rooms on the way one is not in sight
        const { tiles, cols } = floorOf(`S 5 ? 5 F
                                         X X X X X
                                         T X X X X`);
        const first = (shroud) => !!plan(tiles, cols, 5, shroud).budget.wayOutFirst;
        expect(plan(tiles, cols, 5, 1).chests.size).toBe(1);
        expect(first(1)).toBe(true);
        expect(first(2)).toBe(false);
        // Seen and judged, there is nothing to guess
        tiles[2] = { ...tiles[2], isUnknown: false };
        expect(first(1)).toBe(false);
        tiles[2] = { ...tiles[2], unjudged: true };
        expect(first(1)).toBe(true);
    });

    test('taken in the order it asks for, the exit is reached though the guess was wrong', () => {
        const floor = () =>
            floorOf(`S 5 ? 5 F
                     X X X X X
                     T X X X X`);
        const reached = (respected) => {
            const { tiles, cols } = floor();
            const now = { torch: 5, shroud: 1 };
            for (let step = 0; step < 12; step++) {
                const path = plan(tiles, cols, now.torch, now.shroud, {}, { stayShort: true });
                const detour = new Set([...path.route].filter((i) => !path.exitRoute.has(i)));
                const order = respected && path.budget.wayOutFirst ? 'exit' : 'chests';
                const next = orderRouteFromStart(tiles, cols, path.route, 0, detour, order).find(
                    (i) => !tiles[i].cleared
                );
                if (next === undefined) break;
                const kind = plannedShrouds(path, tiles).has(next) ? 'shroud' : 'torch';
                if (now[kind]-- <= 0) break;
                tiles[next].cleared = true;
                // Clearing the room beside it shows that it cannot be cleared
                if (next === 1) Object.assign(tiles[2], { isUnknown: false, needsShroud: true });
            }
            return tiles[4].cleared;
        };
        expect(reached(true)).toBe(true);
        expect(reached(false)).toBe(false);
    });
});

describe('when torches are not short', () => {
    test('a floor with more chests than the search takes is planned as it always was', () => {
        const { tiles, cols } = floorOf(`S 5 T 5
                                         T T T T
                                         X X T T
                                         X X X F`);
        const path = plan(tiles, cols, 6, 4);
        expect(path).toEqual(usual(tiles, cols, 6, 4));
        expect(path.budget.short).toBeUndefined();
        expect(path.torches).toBeLessThanOrEqual(6);
    });

    test('a floor too hard to search in full is planned by its fewest rooms, not as if torches were plenty', () => {
        const { tiles, cols } = floorOf(`S X X X X X X 374
                                         X X 406 275 T 419 342 X
                                         X 584 X X X T 544 X
                                         T X X 16 X X 45 X
                                         X X X X 475 616 T 539
                                         183 X X 0 X 55 T X
                                         T X 355 X 677 X 685 412
                                         432 40 346 660 X X X F`);
        const options = { tieBreak: 'time' };
        // Six shrouds are more than the search gets through and seven are not: the plan is the same with either
        const [six, seven] = [6, 7].map((held) => plan(tiles, cols, 18, held, options, { stayShort: true }));
        expect(six.budget.short).toBe(true);
        expect([six.torches, six.shrouds, six.chests.size]).toEqual([15, 4, 6]);
        expect(six.route).toEqual(seven.route);
    });

    test('a shorter way is not taken for shrouds the next floors will miss', () => {
        const { tiles, cols } = floorOf(`S X 5 X T X 5 5
                                         5 5 5 X T 5 X X
                                         5 5 X 5 5 5 X 5
                                         5 5 5 5 5 5 5 5
                                         5 X 5 5 5 X 5 5
                                         5 X X 5 5 5 5 5
                                         X 5 5 5 5 5 5 T
                                         T X X 5 X 5 T F`);
        // 14 torches and 5 shrouds would do, for four torches fewer. The five shrouds left then go two floors on
        const path = plan(tiles, cols, 40, 10);
        expect(path).toEqual(usual(tiles, cols, 40, 10));
        expect([path.torches, path.shrouds]).toEqual([18, 0]);
        // With fewer torches and shrouds for those floors as well the shorter way is right
        const richer = plan(tiles, cols, 28, 40);
        expect(richer.budget.short).toBe(true);
        expect(richer.torches).toBeLessThan(18);
    });

    test('a room queued off the route counts as a torch gone', () => {
        const { tiles, cols } = wide('5 5 5 5');
        const withQueue = (queued) => !!plan(tiles, cols, 42, 20, {}, { floor: 9, queued }).budget?.short;
        expect(withQueue([])).toBe(false);
        expect(withQueue([20])).toBe(true);
        // One on the route is in its cost already, and a cleared one is free
        expect(withQueue([1])).toBe(false);
        expect(withQueue([0])).toBe(false);
    });

    test('the plan is the one it always was', () => {
        const random = randomFrom(4242);
        let same = 0;
        for (let k = 0; k < 400; k++) {
            const unknown = [null, 'shroud', 'clearable', 'avoid'][k % 4];
            const tiles = randomFloor(random, 8, Math.floor(random() * 7), { unknown });
            const options = { tieBreak: k % 2 ? 'time' : 'reveals', chests: ['all', 'near', 'none'][k % 3] };
            const [torch, shroud] = [25 + Math.floor(random() * 50), Math.floor(random() * 40)];
            const path = plan(tiles, 8, torch, shroud, options);
            if (path?.budget?.short) continue;
            expect(path).toEqual(usual(tiles, 8, torch, shroud, options));
            same++;
        }
        expect(same).toBeGreaterThan(180);
    });

    /** Three rooms to the exit, above five rows that say how hard the floor is */
    const wide = (row) => floorOf(`S 5 5 F${`\n${row}`.repeat(5)}`);
    const isShort = ({ tiles, cols }, torch, shroud, floor = 9) =>
        !!plan(tiles, cols, torch, shroud, {}, { floor }).budget?.short;

    test('short is torches that run out first, by a floor or more, within three floors', () => {
        const [easy, mixed, hard] = [wide('5 5 5 5'), wide('5 X X 5'), wide('X X X X')];
        // Three torches here, 38 on the next three floors with little to shroud
        expect(isShort(easy, 41, 20)).toBe(true);
        expect(isShort(easy, 42, 20)).toBe(false);
        expect(isShort(easy, 42, 200)).toBe(false);
        // No shrouds to spare, however few the torches: the shrouds end the run
        expect(isShort(easy, 30, 1)).toBe(false);
        expect(isShort(mixed, 20, 9)).toBe(false);
        expect(isShort(mixed, 20, 60)).toBe(true);
        // Where most rooms take a shroud, twice as many of them as torches are too few
        expect(isShort(hard, 14, 28)).toBe(false);
        expect(isShort(hard, 14, 60)).toBe(true);
        // Floor 2 is 5 x 5: eight rooms
        expect(isShort(easy, 30, 20, 1)).toBe(true);
        expect(isShort(easy, 31, 20, 1)).toBe(false);
        // A floor whose usual route cannot be paid is short whatever is left of the shrouds
        expect(isShort(easy, 2, 1)).toBe(true);
    });

    test('the first room in sight does not settle it', () => {
        const [cleared, shrouded, many] = [floorOf('S 5 ? F'), floorOf('S X ? F'), wide('5 5 5 5')];
        // With 25 torches and 9 shrouds an easy floor is short of torches, and one room is no sign of an easy floor
        expect(isShort(many, 25, 9)).toBe(true);
        expect(isShort(cleared, 25, 9)).toBe(false);
        // Nor is one that needs a shroud a sign that all the others do
        expect(isShort(wide('X X X X'), 18, 30)).toBe(false);
        expect(isShort(shrouded, 18, 30)).toBe(true);
    });

    test('a shroud that can fail on the floor is not spent to save a torch', () => {
        const { tiles, cols } = floorOf('S 10 50 20 X 30 F');
        const with4 = (shroudTier, floor) => plan(tiles, cols, 4, 6, {}, { shroudTier, floor });
        const asUsual = usual(tiles, cols, 4, 6);
        expect(asUsual.shrouds).toBe(0);
        // Basic ones hold up to level 50 and advanced ones to 100, and a floor's rooms end at 20 above its number times 20
        for (const [tier, floor] of [
            ['advanced', 12],
            ['advanced', 5],
            ['basic', 2],
            [null, 12],
            [undefined, 1],
            ['golden', 1],
        ]) {
            expect(with4(tier, floor)).toEqual(asUsual);
        }
        for (const [tier, floor] of [
            ['expert', 25],
            ['advanced', 4],
            ['basic', 1],
        ]) {
            expect(with4(tier, floor).budget).toMatchObject({ short: true, exitOutOfReach: false });
        }
        // With none held there is none to fail
        expect(plan(tiles, cols, 5, 0, {}, { shroudTier: null }).budget?.shroudsShort).toBe(true);
    });

    test('a count that is not known is no limit, and neither is a floor without a run', () => {
        const { tiles, cols } = floorOf(FIRST);
        for (const [torch, shroud] of [
            [null, 9],
            [8, null],
            [undefined, undefined],
        ]) {
            expect(plan(tiles, cols, torch, shroud)).toEqual(usual(tiles, cols, torch, shroud));
            expect(plan(tiles, cols, torch, shroud)?.budget?.short).toBeUndefined();
        }
        expect(plan(tiles, cols, 8, 9, {}, { known: false }).budget).toBeUndefined();
    });

    test('once short on a floor it stays short, until the caller says otherwise', () => {
        const { tiles, cols } = floorOf('S 5 5 F');
        expect(plan(tiles, cols, 60, 14).budget).toBeUndefined();
        expect(plan(tiles, cols, 60, 14, {}, { stayShort: true }).budget).toMatchObject({ short: true });
    });
});

describe('carried out room by room', () => {
    /** Follow the plan, planning again after every room as a reveal or a spent supply may make the panel do */
    function walk(tiles, cols, torch, shroud, options, random) {
        const first = plan(tiles, cols, torch, shroud, options);
        const now = { torch, shroud };
        const order = [];
        let path = first;
        for (let step = 0; step < 64; step++) {
            const { route, exitRoute } = path;
            const detour = new Set([...route].filter((i) => !exitRoute.has(i)));
            const next = orderRouteFromStart(tiles, cols, route, 0, detour, options.order).find(
                (i) => !tiles[i].cleared
            );
            if (next === undefined) break;
            const kind = plannedShrouds(path, tiles).has(next) ? 'shroud' : 'torch';
            now[kind]--;
            expect(now[kind]).toBeGreaterThanOrEqual(0);
            order.push(next);
            tiles[next] = { ...tiles[next], cleared: true };
            if (random() < 0.7) path = plan(tiles, cols, now.torch, now.shroud, options, { stayShort: true });
        }
        return { first, order, now };
    }

    test('the walk opens what the first plan promised, for what it said it would cost', () => {
        const random = randomFrom(31);
        let walked = 0;
        for (let k = 0; k < 40; k++) {
            const tiles = randomFloor(random, 8, 1 + Math.floor(random() * 5));
            const [torch, shroud] = [6 + Math.floor(random() * 12), Math.floor(random() * 14)];
            const options = {
                tieBreak: k % 2 ? 'time' : 'reveals',
                chests: 'all',
                order: k % 3 ? 'exit' : 'chests',
            };
            const start = plan(tiles, 8, torch, shroud, options);
            if (!start.budget?.short || start.budget.exitOutOfReach) continue;
            const wanted = new Set(tiles.map((_, i) => i).filter((i) => tiles[i].isTreasure));
            const { first, order, now } = walk([...tiles], 8, torch, shroud, options, random);
            walked++;
            expect(order).toHaveLength(first.rooms);
            expect(order).toContain(63);
            expect(order.filter((i) => wanted.has(i))).toHaveLength(first.chests.size);
            expect([torch - now.torch, shroud - now.shroud]).toEqual([first.torches, first.shrouds]);
        }
        expect(walked).toBeGreaterThan(14);
    });

    test('with rooms queued ahead and the route drawn again after every step, it does not change its mind', () => {
        const random = randomFrom(77);
        let walked = 0;
        for (let k = 0; k < 25; k++) {
            const tiles = randomFloor(random, 8, 1 + Math.floor(random() * 5));
            const [torch, shroud] = [6 + Math.floor(random() * 12), Math.floor(random() * 14)];
            const options = { tieBreak: k % 2 ? 'time' : 'reveals', chests: 'all' };
            const first = plan(tiles, 8, torch, shroud, options);
            if (!first.budget?.short || first.budget.exitOutOfReach) continue;
            walked++;
            const now = { torch, shroud };
            const queue = [];
            let running = -1;
            for (let step = 0; step < 200; step++) {
                const over = { stayShort: true, paid: running, queued: queue };
                const path = plan(tiles, 8, now.torch, now.shroud, options, over);
                const detour = new Set([...path.route].filter((i) => !path.exitRoute.has(i)));
                const next = orderRouteFromStart(tiles, 8, path.route, running, detour).find(
                    (i) => !tiles[i].cleared && !queue.includes(i)
                );
                if (next === undefined && !queue.length) break;
                if (next !== undefined && plannedShrouds(path, tiles).has(next)) {
                    now.shroud--;
                    tiles[next].cleared = true;
                } else if (next !== undefined && queue.length < 3) queue.push(next);
                else {
                    tiles[queue.shift()].cleared = true;
                    running = -1;
                }
                if (queue.length && running < 0) {
                    running = queue[0];
                    now.torch--;
                }
            }
            expect(tiles[63].cleared).toBe(true);
            expect(tiles.filter((t) => t.isTreasure && t.cleared)).toHaveLength(first.chests.size);
            expect([torch - now.torch, shroud - now.shroud]).toEqual([first.torches, first.shrouds]);
        }
        expect(walked).toBeGreaterThan(8);
    });

    test('both boards of the player, the exit included', () => {
        for (const [text, shroud] of [
            [FIRST, 9],
            [LATER, 6],
        ]) {
            const { tiles, cols } = floorOf(text);
            const { first, order, now } = walk(tiles, cols, 8, shroud, { tieBreak: 'time' }, () => 0);
            expect(order).toContain(63);
            expect([8 - now.torch, shroud - now.shroud]).toEqual([first.torches, first.shrouds]);
        }
    });
});

describe('supplyRoutes', () => {
    const { EITHER, SHROUD, TORCH, FREE, WALL } = ROOM_COST;
    const search = (costs, cols, places, over) =>
        supplyRoutes({
            costs,
            extra: costs.map(() => 0),
            neighbors: (i) => neighborsOf(i, cols, costs.length),
            ground: [0],
            places,
            ...over,
        });

    test('keeps the short way through shrouds and the longer one without, or only the short one', () => {
        // To 2 through the shroud room beside it, or round below
        const costs = [FREE, SHROUD, TORCH, EITHER, EITHER, EITHER];
        const counts = (routes) => routes(1).map(({ rooms, shrouds, torches }) => [rooms, shrouds, torches]);
        expect(counts(search(costs, 3, [2], { within: { shrouds: 5 } })).sort()).toEqual([
            [2, 1, 1],
            [4, 0, 1],
        ]);
        expect(counts(search(costs, 3, [2], { within: { shrouds: 0 } }))).toEqual([[4, 0, 1]]);
        expect(counts(search(costs, 3, [2], { within: { rooms: 3 } }))).toEqual([[2, 1, 1]]);
        expect(counts(search(costs, 3, [2], { within: { torches: 0 } }))).toEqual([]);
        const least = search(costs, 3, [2]);
        expect(counts(least)).toEqual([[2, 1, 1]]);
        expect([...least(1)[0].trace()].sort()).toEqual([1, 2]);
    });

    test('nothing past a wall, nothing for no places, and null when there is too much to look at', () => {
        expect(search([FREE, WALL, TORCH], 3, [2])(1)).toEqual([]);
        expect(search([FREE, EITHER, TORCH], 3, [2])(0)[0]).toMatchObject({ rooms: 0, shrouds: 0, torches: 0 });
        expect(
            search([FREE, EITHER, TORCH, TORCH], 4, [2, 3], { within: { shrouds: 1 }, maxComparisons: 1 })
        ).toBeNull();
    });
});
