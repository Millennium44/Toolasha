/**
 * Labyrinth run ledger - what each floor of a run cost in shrouds and beacons.
 *
 * The run ledger keeps one record per run. Each record also carries `floors`, one entry per floor number the run
 * crossed:
 *
 *   floors: { '3': { shrouds: 2, beacons: 1, spent: { shroud: 2, beacon: 1 }, partial: false } }
 *
 * - `shrouds`: ROOMS SHROUDED on the floor. This is the figure that matters for "could I have shrouded instead of
 *   lighting the way", and it is read off the rooms, not off the supply count: an Expert shroud can be preserved,
 *   so the count may not fall when a shroud works. A room counts as shrouded when a revealed, uncleared combat or
 *   skilling room turns cleared with no `entryCount` on it, before or after, and no torch went down in the same
 *   update (the same rule the best-level tracker and the outcome log use: "shrouded rooms go straight to cleared
 *   without entryCount"). It sees manual shrouds as well as the Next button's.
 * - `beacons`: beacons placed. The beacon count's fall, or, when the count did not fall (a preserved beacon), an
 *   update that revealed rooms without clearing any.
 * - `spent`: what the supply counts actually fell by on the floor (the existing ledger rule: falls only).
 * - `gaveUp` (optional, only ever true): the first beacon came after at least one shroud, so walking was tried and
 *   given up. The skip rule counts such a floor as needing at least N+1 shrouds.
 * - `partial`: the floor was not watched from its first sighting to the descent, so its figures are floors, not
 *   measurements, and no average may read them. Set when the first sighting of the floor already had cleared rooms
 *   (joined mid-floor, a reload), when one update cleared a room (not the exit) never seen revealed or cleared two rooms
 *   at once (a gap in the messages, a floor skip), when a shroud and a torch moved together, when the grid changed
 *   size, when the exit was not seen cleared before the descent, and always for the floor a run ended on.
 *
 * Bias, stated once: a floor cleared with beacons lets the route avoid rooms it would otherwise shroud, so its
 * `shrouds` is a lower bound of what the floor needs without beacons. Readers keep `beacons` beside `shrouds` and
 * the decision uses beacon-free floors when it has enough of them (see labyrinth-run-ledger-math.js).
 *
 * What is missed: anything that happened while the tab was closed or the socket was down. A floor that was only
 * partly watched is partial and counted nowhere. Nothing is guessed.
 *
 * Older builds ignore `floors` (the record keeps it through their reads and writes, they only never read it), and
 * records without it read as "no floors recorded" here.
 */

/** Room types a shroud can clear (the rest are chests, the exit, rest rooms) */
const COMBAT = '/labyrinth_room_types/combat';
const SKILLING = '/labyrinth_room_types/skilling';

/**
 * One cell as a single character, enough to tell what a change means.
 * '.' not revealed · 'c' combat/skilling room, never entered · 'e' combat/skilling room, entered ·
 * 'o' another revealed room (chest, exit, rest) · 'x' cleared · 'X' cleared with an entry count still on it
 * @param {Object|null} cell
 * @returns {string}
 */
export function cellCode(cell) {
    if (!cell || typeof cell !== 'object') return '.';
    const entered = Number(cell.entryCount) > 0;
    if (cell.isCleared === true) return entered ? 'X' : 'x';
    if (cell.roomType === COMBAT || cell.roomType === SKILLING) return entered ? 'e' : 'c';
    return 'o';
}

/**
 * The grid as rows of cell characters, or null when there is no grid in the payload (a message that carries none
 * says nothing about the floor).
 * @param {Array|null|undefined} roomData
 * @returns {string[]|null} One string per row
 */
export function gridCodes(roomData) {
    if (!Array.isArray(roomData) || !roomData.length) return null;
    const rows = [];
    for (const row of roomData) {
        if (!Array.isArray(row)) return null;
        rows.push(row.map(cellCode).join(''));
    }
    return rows;
}

const isCleared = (code) => code === 'x' || code === 'X';

/** @param {string[]} codes @returns {number} Cleared cells */
function clearedCount(codes) {
    let n = 0;
    for (const row of codes) for (const ch of row) if (isCleared(ch)) n++;
    return n;
}

/** Cells revealed (anything but hidden) */
function revealedCount(codes) {
    let n = 0;
    for (const row of codes) for (const ch of row) if (ch !== '.') n++;
    return n;
}

/** A floor opens with the entrance and its two neighbours revealed (wire fixture `entry`) */
const FRESH_REVEALED = 3;

/** Whether the bottom-right cell (the exit) reads cleared */
function exitCleared(codes) {
    const last = codes[codes.length - 1];
    return !!last && isCleared(last[last.length - 1]);
}

const emptyEntry = (partial) => ({ shrouds: 0, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial });

/** A floor entry's copy with `falls` added to what it spent */
function withSpent(entry, falls) {
    return {
        ...entry,
        spent: {
            shroud: (Number(entry.spent?.shroud) || 0) + falls.shroud,
            beacon: (Number(entry.spent?.beacon) || 0) + falls.beacon,
        },
    };
}

/**
 * Fold one sighting into the per-floor figures, pure.
 *
 * @param {Object|null} floors - The run's `floors` so far
 * @param {{floor: number, codes: string[]}|null} grid - The last grid seen, with its floor (kept in the tracker's
 *   state, never in the saved record)
 * @param {Object} labyrinth - The payload's labyrinth object
 * @param {{torch: number, shroud: number, beacon: number}} falls - How far each supply count fell since the last
 *   sighting (0 for a rise or no change)
 * @returns {{floors: Object, grid: {floor: number, codes: string[]}|null}}
 */
export function foldFloors(floors, grid, labyrinth, falls) {
    const held = floors && typeof floors === 'object' ? floors : {};
    const floorNow = Math.floor(Number(labyrinth?.currentFloor) || 0);
    const codes = gridCodes(labyrinth?.roomData);
    const spend = { shroud: falls.shroud || 0, beacon: falls.beacon || 0 };
    const spentAny = spend.shroud > 0 || spend.beacon > 0;

    // Nothing to read the floor from: whatever was spent still belongs to the floor in hand
    if (floorNow < 1 || !codes) {
        if (grid && spentAny && held[grid.floor]) {
            return { floors: { ...held, [grid.floor]: withSpent(held[grid.floor], spend) }, grid };
        }
        return { floors: held, grid };
    }

    // A new floor (or the first sighting of the run): close the old one and open this one
    if (!grid || grid.floor !== floorNow) {
        const next = { ...held };
        if (grid && next[grid.floor]) {
            let closed = withSpent(next[grid.floor], spend);
            // A descent without the exit seen cleared is a skip or a gap: the floor was not watched through
            if (floorNow < grid.floor || !exitCleared(grid.codes)) closed = { ...closed, partial: true };
            next[grid.floor] = closed;
        }
        // Fresh only when nothing but the entrance is cleared and no more than its two neighbours are revealed:
        // anything more (cleared rooms, beacons already placed) was done before this sighting
        next[floorNow] = emptyEntry(clearedCount(codes) > 1 || revealedCount(codes) > FRESH_REVEALED);
        return { floors: next, grid: { floor: floorNow, codes } };
    }

    // The same floor: read what the change between the two grids means
    const entry = held[floorNow] ? withSpent(held[floorNow], spend) : withSpent(emptyEntry(true), spend);
    const before = grid.codes;
    if (before.length !== codes.length || before.some((row, y) => row.length !== codes[y].length)) {
        return { floors: { ...held, [floorNow]: { ...entry, partial: true } }, grid: { floor: floorNow, codes } };
    }
    let candidates = 0;
    let missed = 0;
    let other = 0;
    let entered = 0;
    let enteredBefore = 0;
    let revealed = 0;
    for (let y = 0; y < codes.length; y++) {
        for (let x = 0; x < codes[y].length; x++) {
            const was = before[y][x];
            const now = codes[y][x];
            if (was === '.' && now !== '.') revealed++;
            if (!isCleared(now) || isCleared(was)) continue;
            // The exit is hidden until it is reached, and is no room a shroud clears: revealed and cleared in one
            // message is the floor ending, not a gap
            const isExit = y === codes.length - 1 && x === codes[y].length - 1;
            if (was === '.') {
                if (isExit) other++;
                else missed++;
            } else if (was === 'c') {
                if (now === 'x') candidates++;
                else entered++;
            } else if (was === 'e') {
                entered++;
                enteredBefore++;
            } else other++;
        }
    }
    let { shrouds, beacons, partial } = entry;
    let shroudRooms = 0;
    if (missed > 0) partial = true;
    if (candidates > 0) {
        if (falls.torch > 0) {
            // A torch went down with the clear: the room was entered (a first-try win), unless a shroud also
            // moved, which says two things happened and the update cannot be told apart
            if (spend.shroud > 0) partial = true;
        } else if (candidates > 1 || spend.shroud > 1) {
            // Two rooms in one update is a gap in the messages or a floor skip, not one shroud
            partial = true;
        } else {
            shrouds += candidates;
            shroudRooms = candidates;
        }
    }
    // A room entered earlier (a fight left unfinished) that clears with no torch spent and a shroud gone was
    // shrouded: its entry count never marks it as a shroud, the supply count does
    if (enteredBefore > 0 && falls.torch === 0 && spend.shroud > 0) {
        if (enteredBefore > 1 || candidates > 0 || spend.shroud > 1) partial = true;
        else {
            shrouds += 1;
            shroudRooms = 1;
        }
    }
    // A shroud gone that no room accounts for: the floor was not read whole
    if (spend.shroud > shroudRooms) partial = true;
    const clears = candidates + entered + other + missed;
    const placed = spend.beacon > 0 ? spend.beacon : revealed > 0 && clears === 0 ? 1 : 0;
    // The first beacon after at least one shroud: walking was tried on this floor and given up
    const gaveUp = entry.gaveUp === true || (placed > 0 && entry.beacons === 0 && entry.shrouds >= 1);
    beacons += placed;
    return {
        floors: { ...held, [floorNow]: { ...entry, shrouds, beacons, partial, ...(gaveUp ? { gaveUp: true } : {}) } },
        grid: { floor: floorNow, codes },
    };
}

/**
 * The floors of a run that ended: the floor it ended on was never seen descended from, so it is partial.
 * @param {Object|null} floors
 * @param {{floor: number}|null} grid - The last grid seen
 * @returns {Object|undefined} The floors to save, or undefined when there is nothing to save
 */
export function closeFloors(floors, grid) {
    if (!floors || typeof floors !== 'object') return undefined;
    const out = { ...floors };
    if (grid && out[grid.floor]) out[grid.floor] = { ...out[grid.floor], partial: true };
    return Object.keys(out).length ? out : undefined;
}

/**
 * Two copies of one run's `floors` (the same run recorded by two tabs or two devices) as one. Per floor: a floor
 * watched through beats a partial one, and otherwise the copy in hand (`memory`) stands. A floor either copy
 * carries is kept, so a copy that never saw it cannot erase it.
 * @param {Object|null|undefined} stored
 * @param {Object|null|undefined} memory
 * @returns {Object|undefined} Undefined when neither copy has any
 */
export function mergeFloors(stored, memory) {
    const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value);
    if (!isMap(stored)) return isMap(memory) ? memory : undefined;
    if (!isMap(memory)) return stored;
    const out = { ...stored };
    for (const [floor, entry] of Object.entries(memory)) {
        const held = out[floor];
        if (!isMap(held) || !isMap(entry)) {
            if (isMap(entry)) out[floor] = entry;
            continue;
        }
        const keep = held.partial !== true && entry.partial === true ? held : entry;
        // The flag of a copy that saw the beacon come after a shroud survives whichever copy stands
        const flagged = held.gaveUp === true || entry.gaveUp === true;
        out[floor] = flagged && keep.gaveUp !== true ? { ...keep, gaveUp: true } : keep;
    }
    return out;
}
