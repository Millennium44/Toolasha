/**
 * The two ways a labyrinth floor is walked, as pure decisions: the game's own automation (`autoStep`) and the Next
 * button (`nextStep`). `walkStep` puts them together the way a run is played. Nothing here acts on the game.
 *
 * **Automation**, from recorded floors: a chest in reach first; then the shortest way to the exit; then the exit; then the
 * lowest-numbered room it may enter. On a rush floor it goes down as soon as the exit is cleared. It passes over rooms
 * above the skip level, uses no shroud and no beacon, and stands still when nothing it may enter is in reach. When the
 * game's queue runs empty it starts again by itself about a second later, whoever filled the queue, and it goes down by
 * itself. Rooms equally far from the exit: the one with most unrevealed neighbors, then the straightest way to the exit,
 * then the lowest number. That tie rule was fitted to recordings after looking at them. What was never recorded is
 * answered with `stop` and `WALK_STOPS.notMeasured`.
 *
 * **Next** follows `describeNextStepBase` in `labyrinth-clear-rate.js`, on the same planners. A change there has to be
 * made here too; `labyrinth-run-walkers.test.js` holds this against recorded presses. Not modeled: Auto-path switched
 * off (the route is taken to be drawn again after every reveal), the short wait while it is drawn, a setting changed in
 * the middle of a floor, and a page load, which clears the button's memory.
 *
 * Players also press rooms on the map by hand. That is not simulated: a run where the player did so is walked
 * differently here.
 *
 * What the caller carries from step to step, on one floor:
 * - `state.queue`: rooms in the game's path, in order; the first is the one being run. An `enter` for a room that is not
 *   in the queue adds it; an `enter` for the first room of the queue runs it. A caller that keeps no queue
 *   may run every `enter` at once, and then walks slower than a player who presses ahead.
 * - `state.notes`: the `notes` of the last step that had them. They hold the drawn route and the beacons already placed.
 *   Without them every step plans anew and would place more beacons than the player asked for. Start a floor without.
 */

import {
    BEACON_PLAN_FOR_MAX,
    BEACON_RADIUS,
    LABYRINTH_ENTRANCE,
    beaconOptionsKey,
    beaconsUsedOnFloor,
    computeBeaconPlan,
    computeLabyrinthPathWithin,
    normalizeBeaconOptions,
    orderBeaconsPathFirst,
    orderRouteFromStart,
    plannedShrouds,
    stageBeaconPlan,
} from './labyrinth-pathing.js';
import { SKIP_BEACONS_MAX_DEFAULT, judgeSkip } from './labyrinth-skip-beacons.js';

/**
 * @typedef {Object} WalkCell
 * @property {'entrance'|'combat'|'skilling'|'treasure'|'exit'} kind - Read only once the room is revealed; the exit by
 *   place, and the chests left on the floor by number, as the game gives it
 * @property {string|null} subject - Monster or skill hrid
 * @property {number|null} level - Room level
 * @property {boolean} revealed
 * @property {boolean} cleared
 * @property {boolean} [entered] - Entered before: going in again costs no torch
 * @property {number|null} [chance] - Clear chance of one attempt, 0 to 1; null when it could not be worked out
 * @property {number|null} [seconds] - Expected seconds to clear, which only break ties between routes
 */

/**
 * @typedef {Object} WalkState
 * @property {number} floor
 * @property {number} cols
 * @property {WalkCell[]} cells - Row by row; the entrance first and the exit last
 * @property {{torch: number|null, shroud: number|null, beacon: number|null}} held - Null is not a limit
 * @property {number} [beaconReach] - Rooms the carried beacon lights (5, 9 or 13). Not read by either walker: Next plans
 *   every beacon as 13 rooms, as the button does. The caller lights `beaconRooms`
 * @property {number[]} [queue] - See the module comment
 * @property {number} [shroudsUsed] - Rooms shrouded on this floor, for the skip-beacons limit
 * @property {Object|null} [notes] - See the module comment
 */

/**
 * @typedef {Object} WalkSettings
 * @property {number} [rushFloor=0] - Highest floor the automation rushes
 * @property {Object<string, number>} [skipLevels] - By subject, the highest room level the automation enters
 * @property {number} [pathPct=70] - Path %: a room under it is shrouded, never fought
 * @property {'shroud'|'clearable'|'avoid'} [unknownMode='shroud'] - How a room not revealed yet is counted
 * @property {'time'|'reveals'} [pathTieBreak='time'] - What settles two routes that cost and collect the same
 * @property {'all'|'near'|'none'} [pathChests='all'] - Which chests the route goes for
 * @property {'exit'|'chests'} [pathOrder='exit'] - Whether the way out or the chests are taken first
 * @property {number} [beaconCount=0] - Beacons to place on each floor; 0 is the fewest that open a way
 * @property {Object<number, number>} [usualBeacons] - By floor, the player's usual count, used while `beaconCount` is 0
 * @property {number} [beaconPlanFor=0] - Beacons planned for a whole floor; 0 is the count
 * @property {Object} [beaconOptions] - `computeBeaconPlan`'s options
 * @property {boolean} [beaconPathFirst=true]
 * @property {{max?: number, runs: Object[]|null}|null} [skipBeacons] - The skip-beacons option: its shroud limit and the
 *   run ledger's records; null when it is off
 * @property {number|null} [pathCap] - Rooms the game's queue takes, the running one included; null is no limit
 */

/**
 * @typedef {Object} WalkStep
 * @property {'enter'|'shroud'|'beacon'|'descend'|'stop'} action
 * @property {number} [idx] - The room
 * @property {string} [why]
 * @property {Object|null} [notes] - What to pass as `state.notes` next time
 * @property {'automation'|'next'} [by] - `walkStep` only
 */

/** Why a walker stops */
export const WALK_STOPS = Object.freeze({
    notMeasured: 'not measured',
    nothingAllowed: 'nothing allowed in reach',
    nothingToDo: 'nothing to do',
    noTorch: 'no torch',
    noShroud: 'no shroud',
    hidden: 'hidden room needs a shroud',
    unlit: 'hidden room and nothing to reveal it',
    noRoute: 'no route',
    exitOutOfReach: 'exit out of reach',
    notPathable: 'next room not beside cleared ground',
});

/** The `why` of an `enter` that runs a room already in the queue */
export const WALK_QUEUED = 'queued';

const DEFAULT_PATH_PCT = 70;
const MAX_BEACON_COUNT = 20;
const ROOM_KINDS = new Set(['combat', 'skilling']);

const whole = (value, low, high) => Math.min(high, Math.max(low, Math.floor(Number(value) || 0)));

/** Rooms sharing a side with a room */
function beside(idx, cols, count) {
    const x = idx % cols;
    const out = [];
    if (x > 0) out.push(idx - 1);
    if (x < cols - 1) out.push(idx + 1);
    if (idx - cols >= 0) out.push(idx - cols);
    if (idx + cols < count) out.push(idx + cols);
    return out;
}

const steps = (a, b, cols) => Math.abs((a % cols) - (b % cols)) + Math.abs(Math.floor(a / cols) - Math.floor(b / cols));

/** The rooms joined to the entrance through rooms `isOpen` says yes to, the entrance included */
function groundFrom(cols, count, isOpen) {
    const ground = new Set([LABYRINTH_ENTRANCE]);
    const stack = [LABYRINTH_ENTRANCE];
    while (stack.length) {
        for (const nb of beside(stack.pop(), cols, count)) {
            if (ground.has(nb) || !isOpen(nb)) continue;
            ground.add(nb);
            stack.push(nb);
        }
    }
    return ground;
}

/** What both walkers read off a state, with nothing about a room that is not revealed */
function readBoard(state) {
    const cells = state?.cells ?? [];
    const cleared = cells.map((cell, idx) => idx === LABYRINTH_ENTRANCE || !!cell?.cleared);
    const shown = cells.map((cell, idx) => cleared[idx] || !!cell?.revealed);
    return {
        floor: state?.floor,
        cols: state?.cols,
        count: cells.length,
        exit: cells.length - 1,
        cells,
        cleared,
        shown,
        held: {
            torch: state?.held?.torch ?? null,
            shroud: state?.held?.shroud ?? null,
            beacon: state?.held?.beacon ?? null,
        },
        queue: (state?.queue ?? []).filter((idx) => !cleared[idx]),
        shroudsUsed: Math.max(0, Number(state?.shroudsUsed) || 0),
    };
}

/** Whether going into a room needs a torch and none is held */
const torchMissing = (board, idx) => board.held.torch !== null && board.held.torch <= 0 && !board.cells[idx]?.entered;

const stop = (why, idx) => (idx === undefined ? { action: 'stop', why } : { action: 'stop', idx, why });

/* ---------------------------------------------------------------- automation */

/**
 * The automation's next step. It never looks at the queue: it only acts when the queue is empty (see `walkStep`).
 * @param {WalkState} state
 * @param {WalkSettings} settings
 * @returns {WalkStep} `enter`, `descend` or `stop`
 */
export function autoStep(state, settings) {
    const board = readBoard(state);
    const { cells, cols, count, exit, cleared, shown } = board;
    if (!(count > 1) || !(cols > 0)) return stop(WALK_STOPS.nothingToDo);
    if (cleared[exit] && board.floor <= (Number(settings?.rushFloor) || 0)) return { action: 'descend' };

    const skipLevels = settings?.skipLevels ?? {};
    /** true or false, null when nothing recorded says what the automation does with the room */
    const allowed = (idx) => {
        const { kind, subject, level } = cells[idx];
        if (idx === exit || kind === 'treasure') return true;
        const limit = skipLevels[subject];
        if (!ROOM_KINDS.has(kind) || !Number.isFinite(limit) || !Number.isFinite(level)) return null;
        return level <= limit;
    };
    const enter = (idx) => (torchMissing(board, idx) ? stop(WALK_STOPS.noTorch, idx) : { action: 'enter', idx });

    const ground = groundFrom(cols, count, (idx) => cleared[idx]);
    const reach = [];
    for (let idx = 0; idx < count; idx++) {
        if (ground.has(idx) || cleared[idx] || !(shown[idx] || idx === exit)) continue;
        if (beside(idx, cols, count).some((nb) => ground.has(nb))) reach.push(idx);
    }
    const chest = reach.find((idx) => idx !== exit && cells[idx].kind === 'treasure');
    if (chest !== undefined) return enter(chest);

    // On the way out every room in sight can bend the way; after it only the rooms in reach are chosen from
    const judged = cleared[exit] ? reach : cells.map((_, idx) => idx).filter((idx) => shown[idx] && !cleared[idx]);
    const unknown = judged.find((idx) => allowed(idx) === null);
    if (unknown !== undefined) return stop(WALK_STOPS.notMeasured, unknown);

    const open = reach.filter(allowed);
    if (!open.length) return cleared[exit] ? { action: 'descend' } : stop(WALK_STOPS.nothingAllowed);
    if (cleared[exit]) return enter(open[0]);

    const hiddenBeside = (idx) => beside(idx, cols, count).filter((nb) => !shown[nb]).length;
    const straight = (idx) => (cols - 1 - (idx % cols)) ** 2 + (Math.floor(exit / cols) - Math.floor(idx / cols)) ** 2;
    const pick = (throughCleared) => {
        const far = roomsToExit(board, ground, (idx) => (cleared[idx] ? throughCleared : !shown[idx] || allowed(idx)));
        const best = Math.min(...open.map((idx) => far[idx]));
        if (best === Infinity) return open[0];
        return open
            .filter((idx) => far[idx] === best)
            .sort((a, b) => hiddenBeside(b) - hiddenBeside(a) || straight(a) - straight(b) || a - b)[0];
    };
    // A cleared room not joined to the ground (a shroud's) was never recorded on the automation's way: whether it walks
    // through one is not known, so where that would change the room there is no answer
    const idx = pick(true);
    return idx === pick(false) ? enter(idx) : stop(WALK_STOPS.notMeasured, idx);
}

/** Rooms still to clear from each room to the exit, the exit not counted; a cleared room on the way costs nothing */
function roomsToExit({ cols, count, exit, cleared }, ground, passable) {
    const far = new Array(count).fill(Infinity);
    far[exit] = 0;
    const queue = [exit];
    while (queue.length) {
        const cur = queue.shift();
        for (const nb of beside(cur, cols, count)) {
            if (ground.has(nb) || !passable(nb)) continue;
            const cost = far[cur] + (cleared[nb] ? 0 : 1);
            if (cost >= far[nb]) continue;
            far[nb] = cost;
            if (cleared[nb]) queue.unshift(nb);
            else queue.push(nb);
        }
    }
    return far;
}

/* ---------------------------------------------------------------- Next */

/**
 * The floor as the route planner takes it, by the rules of `buildPathTiles` in `labyrinth-clear-rate.js`.
 * @param {WalkState} state
 * @param {WalkSettings} settings
 * @param {string} [unjudgedMode] - How a revealed room without a chance is counted; the player's own choice even while
 *   the skip-beacons option counts hidden rooms as clearable
 * @returns {Array<Object|null>}
 */
export function tilesFor(state, settings, unjudgedMode = settings?.unknownMode ?? 'shroud') {
    const { cells, cleared, shown, exit } = readBoard(state);
    const threshold = whole(settings?.pathPct || DEFAULT_PATH_PCT, 1, 100) / 100;
    const unknownMode = settings?.unknownMode ?? 'shroud';
    return cells.map((cell, index) => {
        const tile = {
            index,
            cleared: cleared[index] && (index !== LABYRINTH_ENTRANCE || !!cell?.cleared),
            isEntrance: index === LABYRINTH_ENTRANCE,
            isTreasure: shown[index] && cell.kind === 'treasure',
            isExit: index === exit,
            isUnknown: !shown[index] && index !== exit,
            unjudged: false,
            clearChance: 1,
            needsShroud: false,
        };
        if (tile.cleared || tile.isEntrance || tile.isExit || tile.isTreasure) return tile;
        if (!tile.isUnknown) {
            if (!ROOM_KINDS.has(cell.kind)) return tile;
            if (Number.isFinite(cell.chance)) {
                tile.clearChance = cell.chance;
                if (Number.isFinite(cell.seconds) && cell.seconds >= 0) tile.seconds = cell.seconds;
                tile.needsShroud = cell.chance < threshold;
                return tile;
            }
            tile.unjudged = true;
        }
        const mode = tile.isUnknown ? unknownMode : unjudgedMode;
        if (mode === 'avoid') return null;
        tile.needsShroud = mode === 'shroud';
        return tile;
    });
}

/** The Next button's settings, with the shipped defaults filled in */
function readSettings(settings, floor) {
    const usual = Number(settings?.usualBeacons?.[floor]);
    return {
        base: settings ?? {},
        unknownMode: settings?.unknownMode ?? 'shroud',
        path: { tieBreak: settings?.pathTieBreak ?? 'time', chests: settings?.pathChests ?? 'all' },
        order: settings?.pathOrder ?? 'exit',
        count: whole(settings?.beaconCount, 0, MAX_BEACON_COUNT),
        usual: usual > 0 ? Math.floor(usual) : null,
        planFor: whole(settings?.beaconPlanFor, 0, BEACON_PLAN_FOR_MAX),
        options: normalizeBeaconOptions(settings?.beaconOptions),
        pathFirst: settings?.beaconPathFirst !== false,
        skip: settings?.skipBeacons ?? null,
        pathCap: Number.isFinite(settings?.pathCap) ? Math.max(1, Math.floor(settings.pathCap)) : Infinity,
    };
}

/** The notes to work on: the caller's own are never changed, and another floor's are dropped */
function openNotes(notes, floor) {
    const fresh = {
        floor,
        route: null,
        beacons: null,
        beaconsTried: false,
        reveal: null,
        skip: null,
        seen: null,
        short: false,
    };
    return notes && notes.floor === floor ? { ...fresh, ...notes } : fresh;
}

/** Torches and shrouds held beyond what the drawn route still needs; the room being run is paid for */
function routeSlack({ route }, board) {
    if (!route?.order) return null;
    let torch = 0;
    let shroud = 0;
    for (const idx of route.order) {
        if (board.cleared[idx]) continue;
        if (route.shrouds.includes(idx)) shroud++;
        else if (idx !== board.queue[0]) torch++;
    }
    const { held } = board;
    return {
        torch: held.torch === null ? null : held.torch - torch,
        shroud: held.shroud === null ? null : held.shroud - shroud,
    };
}

/** Whether held counts that changed make the drawn route out of date (`supplyChangeMatters`) */
function supplyChangeMatters(notes, board) {
    const { route, seen } = notes;
    const { held } = board;
    if (!route.mark || !seen || ['torch', 'shroud', 'beacon'].every((kind) => seen[kind] === held[kind])) return false;
    const { mark } = route;
    if (['torch', 'shroud'].some((kind) => (held[kind] === null) !== (mark[kind] === null))) return true;
    const slack = routeSlack(notes, board);
    if (!slack || !mark.slack) {
        return mark.limited && ['torch', 'shroud'].some((kind) => held[kind] !== null && held[kind] > mark[kind]);
    }
    return ['torch', 'shroud'].some((kind) => {
        if (slack[kind] === null || mark.slack[kind] === null) return false;
        if (slack[kind] < 0 && slack[kind] !== mark.slack[kind]) return true;
        return mark.limited && slack[kind] > mark.slack[kind];
    });
}

/** Draw the route when there is none for the rooms in sight, and keep it otherwise */
function refreshRoute(ctx, notes, skipping) {
    const { state, board, opts } = ctx;
    // Skipping beacons counts rooms nobody has seen as clearable, only where the player's own choice is Shroud
    const forSkip = skipping && opts.unknownMode === 'shroud';
    // The exit coming into sight tells the route nothing, so it does not draw it again
    const sights = board.shown.filter((seen, idx) => seen && idx !== board.exit).length;
    const { route } = notes;
    if (route && route.sights === sights && route.forSkip === forSkip && !supplyChangeMatters(notes, board)) return;

    const unknownMode = forSkip ? 'clearable' : opts.unknownMode;
    const tiles = tilesFor(state, { ...opts.base, unknownMode }, opts.unknownMode);
    const running = board.queue[0] ?? -1;
    const held = {
        ...board.held,
        known: true,
        paid: running,
        queued: board.queue,
        floor: board.floor,
        stayShort: notes.short,
    };
    const path = computeLabyrinthPathWithin(tiles, board.cols, held, opts.path);
    if (path?.budget?.short) notes.short = true;
    const outOfReach = !!path?.budget?.exitOutOfReach;
    const drawn = { sights, forSkip, outOfReach, order: null, shrouds: [], mark: null };
    notes.route = drawn;
    if (!path) return;
    const counts = { torch: board.held.torch, shroud: board.held.shroud };
    if (outOfReach && !path.route.size) {
        drawn.mark = { ...counts, limited: true, slack: null };
        return;
    }
    const detour = new Set([...path.route].filter((idx) => !path.exitRoute?.has(idx)));
    const first = path.budget?.wayOutFirst ? 'exit' : opts.order;
    drawn.order = orderRouteFromStart(tiles, board.cols, path.route, running, detour, first);
    const toShroud = plannedShrouds(path, tiles);
    drawn.shrouds = drawn.order.filter((idx) => toShroud.has(idx));
    const over = (need, have) => have !== null && need > have;
    const { budget } = path;
    // One for short torches that gives nothing up and spares none has nothing to gain from more
    const cut = budget?.short ? outOfReach || budget.droppedChests > 0 || budget.sparing > 0 : !!budget?.limited;
    const limited =
        cut ||
        !!path.budget?.shroudsShort ||
        over(path.shrouds, counts.shroud) ||
        over(path.torchBill ?? path.torches, counts.torch);
    drawn.mark = { ...counts, limited, slack: routeSlack(notes, board) };
}

/** The route's next room, as `describeRouteStep` reads it */
function routeStep(ctx, notes) {
    const { board, opts } = ctx;
    const { order, shrouds } = notes.route;
    if (!order) return { code: 'no-plan' };
    const open = order.filter((idx) => idx !== LABYRINTH_ENTRANCE && !board.cleared[idx]);
    if (!open.length) return { code: 'done' };
    const idx = open.find((room) => !board.queue.includes(room));
    if (idx === undefined) return { code: 'queued' };
    if (shrouds.includes(idx)) return { code: 'shroud-first', idx };
    if (board.queue.length >= opts.pathCap) return { code: 'cap', idx };
    const ground = groundFrom(board.cols, board.count, (room) => board.cleared[room] || board.queue.includes(room));
    const pathable = beside(idx, board.cols, board.count).some((nb) => ground.has(nb));
    return { code: pathable ? 'ready' : 'not-pathable', idx };
}

/** The hidden room the route waits on a shroud for, or null (`shroudRevealNeed`) */
function revealNeed(ctx, notes) {
    const next = routeStep(ctx, notes);
    return next.code === 'shroud-first' && !ctx.board.shown[next.idx] ? next.idx : null;
}

/** Work the floor's beacons out (`runBeaconCalculation`) */
function planBeacons(ctx, prior) {
    const { board, opts } = ctx;
    const { cols, count: size, shown, held } = board;
    const usedBefore = beaconsUsedOnFloor(shown, prior).placedBefore;
    const none = { drawn: false, exhausted: false, centers: [], placed: [], staged: prior, draw: null };

    let requested = opts.count;
    let cut = false;
    const usual = requested === 0 && held.beacon !== 0 ? opts.usual : null;
    if (usual) {
        const needed = computeBeaconPlan(shown, cols, 0, opts.options)?.minNeeded;
        const wanted = Math.max(usual, Number.isFinite(needed) && needed > 0 ? usedBefore + needed : 0);
        requested = Math.min(
            MAX_BEACON_COUNT,
            wanted,
            held.beacon === null ? MAX_BEACON_COUNT : usedBefore + held.beacon
        );
        cut = requested < wanted;
    }
    const clamped = !usual && requested > 0 && held.beacon !== null && held.beacon < requested;
    const now = clamped ? held.beacon : requested;
    if (requested > 0 && held.beacon !== null) none.draw = { clamped: clamped || cut, owned: held.beacon };
    if (clamped && now === 0) return none;

    const exhausted = requested > 0 && usedBefore >= requested;
    const planCount = now > 0 && !exhausted ? Math.min(now, requested - usedBefore) : now;
    const plan = computeBeaconPlan(shown, cols, planCount, opts.options);
    if (!plan) return none;
    const staging = { n: size, optionsKey: beaconOptionsKey(opts.options, opts.pathFirst) };
    const spent = {
        ...none,
        drawn: true,
        exhausted: true,
        staged: { ...staging, planFor: 0, placedBefore: usedBefore, all: [] },
    };
    if (!plan.feasible) return exhausted ? spent : none;

    const watched = (covered) => (idx) => [...covered].filter((room) => steps(room, idx, cols) <= BEACON_RADIUS);
    const staged =
        opts.planFor > 0 && (requested === 0 || opts.planFor > requested)
            ? stageBeaconPlan({
                  revealed: shown,
                  cols,
                  count: requested,
                  held: requested > 0 ? held.beacon : null,
                  planFor: opts.planFor,
                  basePlan: plan,
                  prior,
                  options: opts.options,
                  pathFirst: opts.pathFirst,
              })
            : null;
    if (staged) {
        const watchOf = watched(staged.prefixes[staged.prefixes.length - 1].covered);
        const centers = staged.beacons.map((idx, i) => ({
            idx,
            label: staged.labels[i],
            later: i >= staged.nowCount,
            watch: watchOf(idx),
        }));
        return {
            ...none,
            drawn: true,
            centers,
            staged: { ...staging, planFor: opts.planFor, placedBefore: staged.placedBefore, all: centers },
        };
    }
    if (exhausted) return spent;
    const beacons =
        opts.pathFirst && plan.beacons.length > 1
            ? orderBeaconsPathFirst(shown, cols, plan.beacons, opts.options).beacons
            : plan.beacons;
    const watchOf = watched(plan.covered);
    const centers = beacons.map((idx, i) => ({ idx, label: `B${i + 1}`, later: false, watch: watchOf(idx) }));
    return {
        ...none,
        drawn: centers.length > 0,
        centers,
        staged: { ...staging, planFor: 0, placedBefore: usedBefore, all: centers },
    };
}

/** Drop the drawn beacons whose rooms are all in sight, and plan again when the beacons held no longer fit the plan */
function refreshBeacons(ctx, notes) {
    const { board } = ctx;
    if (!notes.beacons) return;
    const centers = notes.beacons.centers.filter(
        (c) => c.watch.length > 0 && !c.watch.every((idx) => board.shown[idx])
    );
    notes.beacons = { ...notes.beacons, centers };
    const { draw, staged } = notes.beacons;
    const held = board.held.beacon;
    if (!draw || !centers.length || held === null || !notes.seen || notes.seen.beacon === held) return;
    const toPlace = centers.filter((c) => !c.later).length;
    if (held < toPlace || (draw.clamped && held > draw.owned)) notes.beacons = planBeacons(ctx, staged);
}

/**
 * The beacon Next would place now, with the plan it belongs to (`currentBeaconStepPlan` and the beacon half of
 * `describeStep`). A route waiting on a hidden shroud room brings the beacon that reveals it forward, a "later" one
 * too; when none of the drawn beacons does, one is made up for that room.
 */
function dueBeacon(ctx, notes) {
    const { board } = ctx;
    const { cols, count, shown, held } = board;
    const { beacons } = notes;
    const drawn = beacons?.drawn ? beacons : null;
    const need = revealNeed(ctx, notes);
    if (need === null) notes.reveal = null;
    const pick = (from, targets, placed) => {
        const target = targets.find((c) => !placed.includes(c.idx));
        return { from, target: target && (held.beacon === null || held.beacon > 0) ? target : null };
    };
    const now = drawn ? drawn.centers.filter((c) => !c.later) : [];
    if (need === null) return pick(drawn ? 'drawn' : null, now, drawn?.placed ?? []);
    if (drawn && !drawn.exhausted) {
        const reveals = (c) => (c.idx === need || c.watch.includes(need)) && !drawn.placed.includes(c.idx);
        const due = now.find(reveals) ?? drawn.centers.find(reveals);
        if (due) return pick('drawn', [{ ...due, forShroud: need }], drawn.placed);
    }
    if (notes.reveal?.need !== need) notes.reveal = { need, placed: [] };
    const { shrouds } = notes.route;
    let best = null;
    for (let center = 0; center < count; center++) {
        const near = steps(center, need, cols);
        if (near > BEACON_RADIUS) continue;
        let score = 0;
        for (let idx = 0; idx < count; idx++) {
            if (idx === board.exit || shown[idx]) continue;
            if (steps(idx, center, cols) <= BEACON_RADIUS) score += shrouds.includes(idx) ? 2 : 1;
        }
        if (!best || score > best.score || (score === best.score && near < best.near)) best = { center, score, near };
    }
    return pick('reveal', [{ idx: best.center, forShroud: need }], notes.reveal.placed);
}

/** Place a beacon: the notes remember it, since a small beacon can leave its planned rooms hidden */
function placeBeacon(notes, { from, target }) {
    const plan = from === 'drawn' ? 'beacons' : 'reveal';
    notes[plan] = { ...notes[plan], placed: [...notes[plan].placed, target.idx] };
    return { action: 'beacon', idx: target.idx };
}

/** The beacons that light the way out, before any room is queued (`exitBeaconStep`); null when there is none to place */
function exitBeacon(ctx, notes) {
    const { board } = ctx;
    const { order } = notes.route;
    const dark = (idx) => idx !== LABYRINTH_ENTRANCE && idx !== board.exit && !board.shown[idx];
    if (!order?.some(dark)) return null;
    if (!notes.beacons?.drawn) {
        // Worked out once a floor; a plan that came to nothing is not tried again
        if (notes.beaconsTried || board.held.beacon === 0) return null;
        notes.beaconsTried = true;
        notes.beacons = planBeacons(ctx, notes.beacons?.staged ?? null);
        if (!notes.beacons.drawn) return null;
    }
    const due = dueBeacon(ctx, notes);
    return due.from === 'drawn' && due.target ? placeBeacon(notes, due) : null;
}

/** Whether Next leaves the lighting beacons out on this floor; a verdict that goes back to them is kept for the floor */
function skipVerdict({ board, opts }, notes) {
    if (!opts.skip) return false;
    if (!notes.skip) {
        const verdict = judgeSkip({
            max: Number.isFinite(opts.skip.max) ? whole(opts.skip.max, 0, 10) : SKIP_BEACONS_MAX_DEFAULT,
            floor: board.floor,
            runs: opts.skip.runs ?? null,
            live: { shrouds: board.shroudsUsed, partial: false },
            held: board.held.shroud,
            ledgerOn: true,
        });
        if (!verdict.latch) return verdict.mode === 'skip';
        notes.skip = verdict.code;
    }
    return false;
}

/** Skip mode's checks on the route's next room (`skipRouteStep`): why Next goes back to beacons, or null */
function skipFallback({ board, opts }, next) {
    if (next.idx === undefined) return null;
    const hidden = next.idx !== board.exit && !board.shown[next.idx];
    if (next.code === 'shroud-first') {
        if (hidden) return 'hidden';
        const max = Number.isFinite(opts.skip.max) ? whole(opts.skip.max, 0, 10) : SKIP_BEACONS_MAX_DEFAULT;
        return board.shroudsUsed >= max ? 'count' : null;
    }
    return hidden && !board.queue.length ? 'stuck' : null;
}

/** Nothing for Next to press: the first queued room runs, or the walk stops */
function waitOrStop(board, why, idx) {
    const [first] = board.queue;
    if (first === undefined) return stop(why, idx);
    return torchMissing(board, first)
        ? stop(WALK_STOPS.noTorch, first)
        : { action: 'enter', idx: first, why: WALK_QUEUED };
}

function decideNext(ctx, notes) {
    const { board } = ctx;
    const skipping = skipVerdict(ctx, notes);
    refreshRoute(ctx, notes, skipping);
    refreshBeacons(ctx, notes);
    if (!skipping) {
        const lit = exitBeacon(ctx, notes);
        if (lit) return lit;
    }
    const next = routeStep(ctx, notes);
    if (skipping) {
        const fallback = skipFallback(ctx, next);
        if (fallback) {
            notes.skip = fallback;
            return decideNext(ctx, notes);
        }
    }
    const { idx } = next;
    const hidden = idx !== undefined && idx !== board.exit && !board.shown[idx];
    switch (next.code) {
        case 'ready':
            // A hidden room is queued ahead only while skipping beacons is off; skipping waits for it to be seen
            if (skipping && hidden) return waitOrStop(board, WALK_STOPS.unlit, idx);
            if (torchMissing(board, idx)) return waitOrStop(board, WALK_STOPS.noTorch, idx);
            return { action: 'enter', idx };
        case 'shroud-first': {
            if (!hidden) {
                if (board.held.shroud === null || board.held.shroud > 0) return { action: 'shroud', idx };
                return waitOrStop(board, WALK_STOPS.noShroud, idx);
            }
            const due = dueBeacon(ctx, notes);
            if (due.target?.forShroud !== undefined) return placeBeacon(notes, due);
            return waitOrStop(board, WALK_STOPS.hidden, idx);
        }
        case 'cap':
        case 'queued':
            return waitOrStop(board, WALK_STOPS.nothingToDo, idx);
        case 'not-pathable':
            return waitOrStop(board, WALK_STOPS.notPathable, idx);
        default: {
            // The route is done or none could be drawn. With none drawn the way down waits for the chests. The game says how
            // many are left on the floor, the hidden ones too, so this counts them; where they are stays unread
            const chestsLeft = board.cells.some((cell, i) => cell.kind === 'treasure' && !board.cleared[i]);
            const over = next.code === 'done' || !chestsLeft;
            if (board.cleared[board.exit] && over && !board.queue.length) return { action: 'descend' };
            if (board.held.torch !== null && board.held.torch <= 0) return waitOrStop(board, WALK_STOPS.noTorch);
            return waitOrStop(board, notes.route.outOfReach ? WALK_STOPS.exitOutOfReach : WALK_STOPS.noRoute);
        }
    }
}

/**
 * The Next button's step: light the way with beacons, then the route to the exit, the exit, and the chest branches (the
 * chests before the way out with `pathOrder` 'chests'). Only the
 * route's own next room is shrouded; a hidden room that needs a shroud gets a beacon or a wait. A returned step is taken
 * to be carried out.
 * @param {WalkState} state
 * @param {WalkSettings} settings
 * @returns {WalkStep}
 */
export function nextStep(state, settings) {
    const board = readBoard(state);
    if (!(board.count > 1) || !(board.cols > 0)) return { ...stop(WALK_STOPS.nothingToDo), notes: null };
    const notes = openNotes(state.notes, board.floor);
    const step = decideNext({ state, board, opts: readSettings(settings, board.floor) }, notes);
    notes.seen = board.held;
    return { ...step, notes };
}

/* ---------------------------------------------------------------- both */

/**
 * A run as it is played: with nothing queued the automation acts by itself, and Next is pressed only where it stands
 * still or while rooms are queued. The first step `by: 'next'` is the handover, whatever floor it falls on. An
 * automation case nobody recorded stops the walk instead of being handed to Next.
 * @param {WalkState} state
 * @param {WalkSettings} settings
 * @returns {WalkStep} With `by`; always with the `notes` to carry on
 */
export function walkStep(state, settings) {
    if (!readBoard(state).queue.length) {
        const step = autoStep(state, settings);
        if (step.action !== 'stop' || step.why === WALK_STOPS.notMeasured) {
            return { ...step, by: 'automation', notes: state.notes ?? null };
        }
    }
    return { ...nextStep(state, settings), by: 'next' };
}

/* ---------------------------------------------------------------- supplies by tier */

/**
 * The rooms a beacon lights, as recorded: 5 is a plus, 9 the square around it, 13 the diamond two rooms wide.
 * @param {number} center
 * @param {number} cols
 * @param {number} count - Rooms on the floor
 * @param {number} beaconReach - 5, 9 or 13
 * @returns {number[]|null} Null for any other reach
 */
export function beaconRooms(center, cols, count, beaconReach) {
    const across = (idx) => Math.abs((idx % cols) - (center % cols));
    const down = (idx) => Math.abs(Math.floor(idx / cols) - Math.floor(center / cols));
    const lights = {
        5: (idx) => across(idx) + down(idx) <= 1,
        9: (idx) => across(idx) <= 1 && down(idx) <= 1,
        13: (idx) => across(idx) + down(idx) <= 2,
    }[beaconReach];
    if (!lights) return null;
    return Array.from({ length: count }, (_, idx) => idx).filter(lights);
}

/** Room level up to which a shroud never fails, by tier; from the item texts, not measured */
const SHROUD_SAFE_LEVEL = Object.freeze({ basic: 50, advanced: 100, expert: Infinity });
const SHROUD_FAIL_PER_LEVEL = 0.02;

/**
 * The chance a shroud fails on a room, as the item texts put it. Whether a failed shroud is spent is not known.
 * @param {'basic'|'advanced'|'expert'} tier
 * @param {number} roomLevel
 * @returns {number|null} 0 to 1; null for a tier that is not known
 */
export function shroudFailChance(tier, roomLevel) {
    const safe = SHROUD_SAFE_LEVEL[tier];
    if (safe === undefined || !Number.isFinite(roomLevel)) return null;
    return Math.min(1, Math.max(0, roomLevel - safe) * SHROUD_FAIL_PER_LEVEL);
}
