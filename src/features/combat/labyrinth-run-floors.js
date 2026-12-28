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
 *   or a room already entered (joined mid-floor, a reload), when one update cleared a room (not the exit) never seen revealed or cleared two rooms
 *   at once (a gap in the messages, a floor skip), when a shroud and a torch moved together, when the grid changed
 *   size, when the exit was not seen cleared before the descent, and always for the floor a run ended on.
 * - `gain` (optional, only on a whole floor): `{ loot: { [itemHrid]: count }, torch, chests, planned }`, what the beacon
 *   payoff line compares (labyrinth-beacon-payoff.js).
 *   - `loot`: how far the run's `lootedItemsData` tally rose while on the floor, WITHOUT the floor exit's own reward.
 *     The exit pays the same however many beacons were placed, its box and chest counts are the widest roll on the
 *     floor, and a game patch has already changed what it pays.
 *   - `torch`: torches the supply count fell by. Kept out of `spent`, which older builds rebuild.
 *   - `chests`: treasure rooms the game says the floor has (`totalTreasureRooms`), null when it did not say.
 *   - `planned`: beacons placed before the first room of the floor was cleared. `beacons` counts the later ones too,
 *     and those answer to how the floor went.
 *   Left off when the tally was unreadable, went down, or could not be split from the exit's reward, and when a beacon
 *   and the first clear came in one message: no gain recorded is not a gain of nothing. Recorded since the release after 3.105.0; earlier records have none.
 *
 * - `rooms` (optional, only on a whole floor): `{ entered, cleared, seenCombat, seenSkilling }`.
 *   - `entered`: rooms gone into at least once, of any kind (fight, skilling, chest, exit): the first entry is what
 *     costs a torch. A room lost and entered again counts once, a shrouded one not at all.
 *   - `cleared`: rooms cleared, the shrouded ones, the chests and the exit among them, the entrance not.
 *   - `seenCombat`, `seenSkilling`: fight and skilling rooms revealed, entered or not.
 * - `ms` (optional, only on a whole floor): how long the floor took on the server's own clock, from the run's start
 *   (floor 1) or the descent onto it to the descent off it, time away from the game included. Left off when this page did
 *   not see the descent onto it, a reload at its door included.
 *   Both are left off when a message that would say them was missed. Recorded since the release after 3.108.0.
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
const TREASURE = '/labyrinth_room_types/treasure';
const DESCEND = '/labyrinth_room_types/descend';

/** Paid by the floor exit only, so a room's loot that holds one is the exit's reward come in at another time */
export const EXIT_ONLY_HRID = '/items/labyrinth_refinement_chest';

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

/**
 * What a room in sight is, for counting. A cleared room says nothing: the game wipes its type.
 * @param {Object|null} cell
 * @returns {'combat'|'skilling'|'other'|null} Null for a chest, the exit, and anything the cell does not say
 */
function roomKind(cell) {
    if (!cell || cell.isCleared === true || typeof cell.roomType !== 'string' || !cell.roomType) return null;
    if (cell.roomType === COMBAT) return 'combat';
    if (cell.roomType === SKILLING) return 'skilling';
    return cell.roomType === TREASURE || cell.roomType === DESCEND ? null : 'other';
}

const isMap = (thing) => !!thing && typeof thing === 'object' && !Array.isArray(thing);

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
 * The run's loot tally, which the wire sends as a JSON string of item -> count.
 * @param {Object} labyrinth
 * @returns {Object|null} Null when the message does not say or cannot be read
 */
export function lootTally(labyrinth) {
    let tally = labyrinth?.lootedItemsData;
    if (typeof tally === 'string') {
        try {
            tally = JSON.parse(tally);
        } catch {
            return null;
        }
    }
    if (!tally || typeof tally !== 'object' || Array.isArray(tally)) return null;
    return Object.values(tally).every((n) => Number.isFinite(n) && n >= 0) ? tally : null;
}

/**
 * What a loot tally rose by between two sightings.
 * @param {Object|null} before
 * @param {Object|null} after
 * @returns {Object|null} Only the items that rose; null when either side is unread or any count went down
 */
function lootRise(before, after) {
    if (!before || !after) return null;
    const rise = {};
    for (const hrid of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const by = (after[hrid] || 0) - (before[hrid] || 0);
        if (by < 0) return null;
        if (by > 0) rise[hrid] = by;
    }
    return rise;
}

/** An entry whose gain can no longer be told */
function withoutGain(entry) {
    if (!entry.gain) return entry;
    const { gain: _dropped, ...rest } = entry;
    return rest;
}

/**
 * A floor entry's copy that was not watched through, without what only a whole floor may say.
 * @param {Object} entry
 * @returns {Object}
 */
export function cutFloor(entry) {
    const { gain: _gain, rooms: _rooms, ms: _ms, ...rest } = entry;
    return { ...rest, partial: true };
}

/** A server time in ms; null when there is none */
function serverMs(text) {
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : null;
}

/** An entry's copy with loot and torches added to its gain; an entry with no gain stays without one */
function withGain(entry, loot, torch) {
    if (!entry.gain) return entry;
    if (!loot || loot[EXIT_ONLY_HRID]) return withoutGain(entry);
    const sum = { ...entry.gain.loot };
    for (const [hrid, n] of Object.entries(loot)) sum[hrid] = (sum[hrid] || 0) + n;
    return { ...entry, gain: { ...entry.gain, loot: sum, torch: entry.gain.torch + torch } };
}

/**
 * Fold one sighting into the per-floor figures, pure.
 *
 * @param {Object|null} floors - The run's `floors` so far
 * @param {{floor: number, codes: string[], loot: Object|null, exitPaid: boolean, rooms: Object|null,
 *   sinceMs: number|null}|null} grid - The last grid seen, with its floor, the loot tally then, whether the exit's
 *   reward was seen, the floor's `rooms` so far and when the floor began (kept in the tracker's state, never in the
 *   saved record: the floor gets its `rooms` and `ms` as it closes)
 * @param {Object} labyrinth - The payload's labyrinth object
 * @param {{torch: number, shroud: number, beacon: number}} falls - How far each supply count fell since the last
 *   sighting (0 for a rise or no change)
 * @returns {{floors: Object, grid: Object|null}}
 */
export function foldFloors(floors, grid, labyrinth, falls) {
    const held = floors && typeof floors === 'object' ? floors : {};
    const floorNow = Math.floor(Number(labyrinth?.currentFloor) || 0);
    const codes = gridCodes(labyrinth?.roomData);
    const spend = { shroud: falls.shroud || 0, beacon: falls.beacon || 0 };
    const torch = falls.torch || 0;
    const spentAny = spend.shroud > 0 || spend.beacon > 0 || torch > 0;
    const loot = lootTally(labyrinth);

    // Nothing to read the floor from: whatever was spent still belongs to the floor in hand
    if (floorNow < 1 || !codes) {
        if (grid && spentAny && held[grid.floor]) {
            // A beacon spent before the first clear, with no grid to say whether that clear came first
            const unsure = spend.beacon > 0 && clearedCount(grid.codes) <= 1;
            const entry = withGain(withSpent(held[grid.floor], spend), unsure ? null : {}, torch);
            // Nor does it say which rooms were entered, cleared or shown for it
            return { floors: { ...held, [grid.floor]: entry }, grid: { ...grid, rooms: null } };
        }
        return { floors: held, grid };
    }

    // A new floor (or the first sighting of the run): close the old one and open this one
    if (!grid || grid.floor !== floorNow) {
        const next = { ...held };
        if (grid && next[grid.floor]) {
            // A rise in the message that changes floor is the exit's reward, unless the exit already paid: then
            // a room's payout went by unseen
            const rise = lootRise(grid.loot, loot);
            const unseenRoom = grid.exitPaid && !!rise && Object.keys(rise).length > 0;
            const missed = !rise || unseenRoom;
            let closed = withGain(withSpent(next[grid.floor], spend), missed ? null : {}, torch);
            // A descent without the exit seen cleared is a skip or a gap: the floor was not watched through. Nor was it
            // when a whole floor went by unseen (played in another tab), whose supplies all fall in this message
            if (floorNow !== grid.floor + 1 || !exitCleared(grid.codes)) closed = { ...closed, partial: true };
            if (!closed.partial) {
                // Anything spent since the last grid went on a room, or showed some, that was never seen
                if (grid.rooms && !unseenRoom && !spentAny) closed = { ...closed, rooms: grid.rooms };
                const until = serverMs(labyrinth?.updatedAt);
                if (grid.sinceMs != null && until >= grid.sinceMs) closed = { ...closed, ms: until - grid.sinceMs };
            }
            next[grid.floor] = closed;
        }
        // Fresh only when nothing but the entrance is cleared, no more than its two neighbours are revealed and no room
        // was entered (a lost room clears nothing, but its torch is gone): anything more was done before this sighting
        const opened = emptyEntry(
            clearedCount(codes) > 1 || revealedCount(codes) > FRESH_REVEALED || codes.some((row) => row.includes('e'))
        );
        if (!opened.partial && loot) {
            const total = labyrinth?.totalTreasureRooms;
            const chests = Number.isInteger(total) && total >= 0 ? total : null;
            opened.gain = { loot: {}, torch: 0, chests, planned: 0 };
        }
        next[floorNow] = opened;
        const kinds = opened.partial ? [] : labyrinth.roomData.flat().map(roomKind);
        const rooms = {
            entered: 0,
            cleared: 0,
            seenCombat: kinds.filter((kind) => kind === 'combat').length,
            seenSkilling: kinds.filter((kind) => kind === 'skilling').length,
        };
        let sinceMs = null;
        if (floorNow === 1) sinceMs = serverMs(labyrinth?.startedAt);
        else if (grid?.floor === floorNow - 1) sinceMs = serverMs(labyrinth?.updatedAt);
        const watched = opened.partial ? { rooms: null, sinceMs: null } : { rooms, sinceMs };
        return { floors: next, grid: { floor: floorNow, codes, loot, exitPaid: false, ...watched } };
    }

    // The same floor: read what the change between the two grids means
    const entry = held[floorNow] ? withSpent(held[floorNow], spend) : withSpent(emptyEntry(true), spend);
    const before = grid.codes;
    if (before.length !== codes.length || before.some((row, y) => row.length !== codes[y].length)) {
        const cut = { ...withoutGain(entry), partial: true };
        const watched = { rooms: null, sinceMs: null };
        return {
            floors: { ...held, [floorNow]: cut },
            grid: { floor: floorNow, codes, loot, exitPaid: false, ...watched },
        };
    }
    let candidates = 0;
    let missed = 0;
    let other = 0;
    let entered = 0;
    let enteredBefore = 0;
    let revealed = 0;
    let firstEntries = 0;
    const shown = { combat: 0, skilling: 0, other: 0 };
    for (let y = 0; y < codes.length; y++) {
        for (let x = 0; x < codes[y].length; x++) {
            const was = before[y][x];
            const now = codes[y][x];
            if (was === '.' && now !== '.') {
                revealed++;
                const kind = roomKind(labyrinth.roomData[y][x]);
                if (kind) shown[kind]++;
            }
            if (now === 'e' && was !== 'e') firstEntries++;
            if (!isCleared(now) || isCleared(was)) continue;
            // The exit is hidden until it is reached, and is no room a shroud clears: revealed and cleared in one
            // message is the floor ending, not a gap
            const isExit = y === codes.length - 1 && x === codes[y].length - 1;
            if (was === '.') {
                if (isExit) other++;
                else missed++;
            } else if (was === 'c') {
                if (now === 'x') candidates++;
                else {
                    entered++;
                    firstEntries++;
                }
            } else if (was === 'e') {
                entered++;
                enteredBefore++;
            } else other++;
        }
    }
    let { shrouds, beacons, partial } = entry;
    let shroudRooms = 0;
    if (missed > 0) partial = true;
    // A chest or the exit is cleared by going in
    firstEntries += other;
    if (candidates > 0) {
        if (falls.torch > 0) {
            firstEntries += candidates;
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
    // Planned: placed while nothing but the entrance was cleared. With the first clear in the same message there is no
    // telling which came first
    const early = placed > 0 && clearedCount(before) <= 1;

    // The exit's reward is kept out of the floor's gain. It comes with the clear, or in a later message of its own
    const rise = lootRise(grid.loot, loot);
    const rose = !!rise && Object.keys(rise).length > 0;
    const exitNow = exitCleared(codes) && !exitCleared(before);
    const exitRise = rose && !grid.exitPaid && (exitNow || (exitCleared(codes) && clears === 0));
    // Another room cleared in the exit's message: the two payouts cannot be told apart
    const mixed = exitNow && clears > 1;
    const next = withGain(entry, mixed || (early && clears > 0) ? null : exitRise ? {} : rise, torch);
    if (early && next.gain) next.gain.planned += placed;
    return {
        floors: { ...held, [floorNow]: { ...next, shrouds, beacons, partial, ...(gaveUp ? { gaveUp: true } : {}) } },
        grid: {
            floor: floorNow,
            codes,
            loot,
            exitPaid: grid.exitPaid || exitRise,
            rooms: grid.rooms && {
                entered: grid.rooms.entered + firstEntries,
                cleared: grid.rooms.cleared + clears,
                seenCombat: grid.rooms.seenCombat + shown.combat,
                seenSkilling: grid.rooms.seenSkilling + shown.skilling,
            },
            sinceMs: grid.sinceMs ?? null,
        },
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
    for (const [floor, entry] of Object.entries(out)) if (entry?.partial) out[floor] = cutFloor(entry);
    return Object.keys(out).length ? out : undefined;
}

/**
 * Two copies of one run's `floors` (the same run recorded by two tabs or two devices) as one. Per floor: a floor
 * watched through beats a partial one, and otherwise the copy in hand (`memory`) stands. A floor either copy
 * carries is kept, so a copy that never saw it cannot erase it. A `gain` only one whole copy has (the other came from
 * an older build) is kept too, when both counted the same beacons, and so are its `rooms` and `ms`, whatever the beacons.
 * @param {Object|null|undefined} stored
 * @param {Object|null|undefined} memory
 * @returns {Object|undefined} Undefined when neither copy has any
 */
export function mergeFloors(stored, memory) {
    if (!isMap(stored)) return isMap(memory) ? memory : undefined;
    if (!isMap(memory)) return stored;
    const out = { ...stored };
    for (const [floor, entry] of Object.entries(memory)) {
        const held = out[floor];
        if (!isMap(held) || !isMap(entry)) {
            if (isMap(entry)) out[floor] = entry;
            continue;
        }
        let keep = held.partial !== true && entry.partial === true ? held : entry;
        const other = keep === held ? entry : held;
        if (!keep.gain && other.gain && !keep.partial && !other.partial && keep.beacons === other.beacons) {
            keep = { ...keep, gain: other.gain };
        }
        for (const field of ['rooms', 'ms']) {
            if (keep[field] == null && other[field] != null && !keep.partial && !other.partial) {
                keep = { ...keep, [field]: other[field] };
            }
        }
        // The flag of a copy that saw the beacon come after a shroud survives whichever copy stands
        const flagged = held.gaveUp === true || entry.gaveUp === true;
        out[floor] = flagged && keep.gaveUp !== true ? { ...keep, gaveUp: true } : keep;
    }
    return out;
}

/**
 * What one message shows of a floor, for the tally of rooms seen, pure. The caller has checked the run is going: an
 * ended run sends no grid and a chest count of 0, and neither says anything about a floor.
 * @param {Object} labyrinth - The payload's labyrinth object
 * @param {string} run - The run's stamp (`labyrinthRunStamp`)
 * @param {number} minLevel - The lowest room level of the floor, which levels are counted from
 * @returns {{run: string, floor: number, cols: number, chests: number|null, size: number,
 *   cells: Array<{i: number, cleared: boolean, kind: string|null, offset: number|null}>}|null} The rooms in sight, cells
 *   row by row; null when there is no floor or no even grid in the message
 */
export function roomSighting(labyrinth, run, minLevel) {
    const floor = Math.floor(Number(labyrinth?.currentFloor) || 0);
    const codes = gridCodes(labyrinth?.roomData);
    if (floor < 1 || !run || !codes || !codes[0] || codes.some((row) => row.length !== codes[0].length)) return null;
    const cols = codes[0].length;
    const cells = [];
    labyrinth.roomData.flat().forEach((cell, i) => {
        if (!cell || typeof cell !== 'object') return;
        const level = Number(cell.recommendedLevel);
        const offset = level > 0 && Number.isFinite(minLevel) ? level - minLevel : null;
        cells.push({ i, cleared: cell.isCleared === true, kind: roomKind(cell), offset });
    });
    const total = labyrinth.totalTreasureRooms;
    const chests = Number.isInteger(total) && total >= 0 ? total : null;
    return { run, floor, cols, chests, size: cols * codes.length, cells };
}

const countOf = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * The tally of rooms seen, with some sightings added, pure. One per character, kept across runs:
 *
 *   { floors: { '6': { cols: [8], chests: [6], combat: 30, skilling: 28, other: 1, levels: { '0': 3 } } },
 *     at: { run: '1767000000123', floor: 6, cells: '1100...' } }
 *
 * `cols` and `chests` are the distinct grid sides and `totalTreasureRooms` seen, `levels` counts fight and skilling rooms
 * by level above the floor's lowest, `other` rooms of a kind this build does not know. What was never seen is absent.
 *
 * `at` is what makes a room count once: the floor counted last and which of its cells are done ('1'). It is read and
 * written with the counts, so a second tab, a reload and a message sent twice find their rooms done; a sighting of an
 * earlier floor or run than `at` is dropped, since its rooms may have been counted.
 *
 * Rooms cleared before anyone here saw them are of no known kind, and the ones left standing beside them are not a fair
 * sample (the walk passes over the hard ones): when a sighting shows such a room, the others it shows for the first time
 * are marked done and not counted. Rooms revealed after that are counted as usual.
 *
 * @param {*} stored - The record as stored
 * @param {Array<Object>} sightings - From `roomSighting`, oldest first
 * @returns {Object|undefined} The record to store; undefined when the sightings add nothing
 */
export function foldRoomTally(stored, sightings) {
    const record = isMap(stored) ? stored : {};
    const floors = isMap(record.floors) ? { ...record.floors } : {};
    let at = isMap(record.at) ? record.at : null;
    let changed = false;
    for (const { run, floor, cols, chests, size, cells } of sightings) {
        const same = !!at && at.run === run && at.floor === floor;
        if (!same && at && (Number(at.run) > Number(run) || (at.run === run && at.floor > floor))) continue;
        const marks = same ? String(at.cells ?? '') : '0'.repeat(size);
        // The same floor at another size cannot be matched cell by cell
        if (marks.length !== size) continue;
        const fresh = cells.filter(({ i }) => marks[i] !== '1');
        const entry = isMap(floors[floor]) ? { ...floors[floor] } : {};
        const known = (field, value) => value === null || (Array.isArray(entry[field]) && entry[field].includes(value));
        if (same && !fresh.length && known('cols', cols) && known('chests', chests)) continue;
        for (const [field, value] of Object.entries({ cols, chests })) {
            if (!known(field, value)) entry[field] = [...(Array.isArray(entry[field]) ? entry[field] : []), value];
        }
        // The entrance starts cleared, and the exit can be revealed and cleared in one message
        const leftOver = fresh.some(({ i, cleared }) => cleared && i !== 0 && i !== size - 1);
        for (const { kind, offset } of leftOver ? [] : fresh) {
            if (!kind) continue;
            entry[kind] = countOf(entry[kind]) + 1;
            if (kind === 'other' || offset === null) continue;
            const levels = isMap(entry.levels) ? entry.levels : {};
            entry.levels = { ...levels, [offset]: countOf(levels[offset]) + 1 };
        }
        const done = new Set(fresh.map(({ i }) => i));
        at = { run, floor, cells: [...marks].map((mark, i) => (done.has(i) ? '1' : mark)).join('') };
        floors[floor] = entry;
        changed = true;
    }
    return changed ? { ...record, floors, at } : undefined;
}
