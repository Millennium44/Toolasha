/**
 * Labyrinth run ledger
 *
 * What each run left unspent. The Consumables panel plans a run as full
 * consumption of the whole torch/shroud/beacon capacity — the honest ceiling —
 * but the interesting question afterwards is the opposite one: how much came
 * back. A run that keeps ending with two hundred torches to spare is a run
 * whose "rush for exit" floor could come down (rushing fewer floors means
 * fully clearing more of them, and a full clear costs a floor's whole grid in
 * torches where a rush costs one path across it).
 *
 * So every run's ending is recorded: the last supply counts the run reported
 * before it ended, the deepest floor it reached, and when. A bounded ring,
 * character-scoped, in the labyrinth store.
 *
 * The transition detection mirrors labyrinth-run-alerts, including its two
 * traps: a payload that says nothing about the run is not evidence the run
 * ended, and the server re-sends labyrinth messages after a run ends, so each
 * ending is keyed by the run's own start stamp and recorded once.
 *
 * ## The run that ended twice
 *
 * "Recorded once" has to hold across a reload as well as within a session. A
 * post-run re-send that omits `isActive` still carries the grid and the queued
 * path, which is exactly what the active test falls back on, so it reads as a
 * live run — and the supply figures on it are no longer the run's own stock but
 * the restocked pile (the trap `labyrinth-supplies` documents from the other
 * side). Re-opening the finished run on those counts banked it a second time
 * with a whole capacity left unspent, and the ring's merge lets the newer
 * record win: the run's true leftovers were replaced by its capacity. So a key
 * seen to end is never re-opened, and an ending already in the ring is never
 * appended over.
 *
 * ## Endings nobody watched
 *
 * A socket that drops mid-run and reconnects after the next run has started
 * shows a new `startedAt` with no `ended` sighting in between. The run in hand
 * did end — so it is closed out on the last counts seen and marked
 * `endedByInference`, rather than dropped, which used to lose that run's whole
 * torch/shroud/beacon spend. The mark is load-bearing: those counts are a lower
 * bound (whatever the run spent after the last sighting went unseen), so an
 * inferred close is kept as a record but excluded from every average, on the
 * same grounds as a run joined mid-way.
 *
 * ## A reload in the middle of a run
 *
 * The ring only gets a run when it ends, so the run being walked is kept in a record of its own, one per character and
 * never synced (`labyrinthRunInProgress`): its finished floors, start counts and spend, written as each floor closes.
 * A run seen from the door is written once before that, without `floors`, so a reload on floor 1 keeps its start counts.
 * Such a record is only ever taken back by its own run: one whose end nobody saw is not filed, since all it says is that
 * the run began. Builds from before it read a record without `floors` as no run at all, and write over it.
 * A page that joins a run takes them back only when the game's `startedAt` names the same run (`labyrinthRunStamp`);
 * with no stamp nothing is kept or taken back. The floor walked at the reload is not in the record and stays partial.
 *
 * An ending goes to that record first, into its `pending` list (newest first, beside the run in progress), and leaves
 * it once the ring has the run: endings the ring refuses outlive the page and the run that comes after them.
 *
 * ## What the run came to
 *
 * Beside its supplies a run says what it brought and how it was entered, every field optional and absent when unknown:
 *
 * - `loot`: the last `lootedItemsData` seen, `{ [itemHrid]: count }`. `{}` is a run seen to have found nothing yet.
 * - `crates`: `{ tea, coffee, food }`, the crate hrids it was entered with; '' as the game sends it, a side it did not
 *   say is left out.
 * - `startedMs`: the server's start stamp in epoch ms.
 * - `endedOn`: `{ floor, torch, shroud, beacon }`, the floor and the counts held just before the ending. Only on a run
 *   whose end was watched: one closed by inference has it only when another copy of the run saw the end.
 *
 * They are read only from messages with `isActive: true`: the ending empties them, and a post-run re-send leaves
 * `isActive` out. Older builds keep them on a run they only pass along, and drop them from a copy of the run they
 * recorded themselves. Two copies of one run fill each other's gaps (`summaryFrom`), and never touch the supplies.
 *
 * The rooms seen on each floor are counted for good, per character, in a device-only record of their own
 * (`labyrinthRoomTally`, see `foldRoomTally`).
 *
 * ## The grid arithmetic
 *
 * From the game's own guide: floor 1 is a 4×4 grid, each floor one wider, to
 * 8×8 at floor 5 and beyond; entry at one corner, exit at the opposite. A
 * torch is spent per room entered, and the entrance starts cleared (measured
 * on floor 1, 2026-12-13), so a full clear costs the grid squared less one and
 * a rush the shortest corner-to-corner path less the entrance — (g−1)+(g−1)
 * rooms. Those two figures per floor are what the rush-floor advisor sums.
 */

import config from '../../core/config.js';
import storage from '../../core/storage.js';
import webSocketHook from '../../core/websocket.js';
import dataManager from '../../core/data-manager.js';
import { isFromActiveSocket } from './labyrinth-activity.js';
import { createPersistedRecord, mergeById } from '../../utils/persisted-record.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { characterKey } from '../../utils/character-key.js';
import { labyrinthRunState } from '../notifications/notification-predicates.js';
import {
    foldFloors,
    closeFloors,
    mergeFloors,
    cutFloor,
    gridCodes,
    lootTally,
    roomSighting,
    foldRoomTally,
} from './labyrinth-run-floors.js';
import { labyrinthFloorLevelBand } from './labyrinth-formulas.js';
import { setLiveFloor, clearLiveFloor, setLedgerRecording } from './labyrinth-live-floor.js';

const STORAGE_KEY = 'labyrinthRunLedger';
/** The run being walked, one record per character; stays on the device (sync-ownership.js) */
const OPEN_RUN_KEY = 'labyrinthRunInProgress';
/** Rooms seen by floor, one record per character; stays on the device (sync-ownership.js) */
const ROOM_TALLY_KEY = 'labyrinthRoomTally';
/** Sightings of rooms held while the tally cannot be written; past it the oldest go uncounted */
const MAX_TALLY_WAITING = 200;
const STORE = 'labyrinth';
/** Endings kept, and pending ones too: the ring would cut the oldest of a longer list anyway */
const MAX_RUNS = 30;

/** Newest ending first, the order the ring is kept in */
const newestFirst = (a, b) => (Number(b?.endedAt) || 0) - (Number(a?.endedAt) || 0);

/**
 * The ring on disk, kept through the shared load/save discipline: a read that
 * could not be made cannot truncate it to one run, and a save folds in
 * endings another tab recorded. Merged by the run's own start stamp (`key`),
 * newest first, capped at MAX_RUNS.
 */
const mergeRuns = mergeById((run) => run?.key, newestFirst);

const isMap = (thing) => !!thing && typeof thing === 'object' && !Array.isArray(thing);

const SUMMARY_FIELDS = ['loot', 'crates', 'startedMs', 'endedOn'];

/**
 * The loot tallies of two copies of one run as one, for copies nothing says the order of: the larger count of an item is
 * taken for the later one. A count that fell in between would read high (never seen, and not ruled out). Two sightings of
 * one page do not come here: the later one stands.
 * @param {*} mine
 * @param {*} theirs
 * @returns {Object|null} `mine` itself when `theirs` adds nothing
 */
function mergeLoot(mine, theirs) {
    const held = lootTally({ lootedItemsData: mine });
    const other = lootTally({ lootedItemsData: theirs });
    if (!held || !other) return held || other;
    if (Object.keys(other).every((hrid) => other[hrid] <= (held[hrid] ?? -1))) return held;
    const hrids = [...new Set([...Object.keys(held), ...Object.keys(other)])].sort();
    return Object.fromEntries(hrids.map((hrid) => [hrid, Math.max(held[hrid] || 0, other[hrid] || 0)]));
}

/**
 * What another copy of a run adds to its summary (`loot`, `crates`, `startedMs`, `endedOn`). Nothing else of the run is
 * ever taken from the other copy here.
 * @param {Object|null|undefined} run - The copy that stands
 * @param {Object|null|undefined} other
 * @returns {Object} The fields to put on `run`; empty when there is nothing to add
 */
function summaryFrom(run, other) {
    const add = {};
    const loot = mergeLoot(run?.loot, other?.loot);
    if (loot && loot !== run?.loot) add.loot = loot;
    if (isMap(other?.crates)) {
        const held = isMap(run?.crates) ? run.crates : {};
        const crates = { ...other.crates, ...held };
        if (Object.keys(crates).length > Object.keys(held).length) add.crates = crates;
    }
    if (!Number.isFinite(run?.startedMs) && Number.isFinite(other?.startedMs)) add.startedMs = other.startedMs;
    if (!isMap(run?.endedOn) && isMap(other?.endedOn)) add.endedOn = other.endedOn;
    return add;
}

/**
 * The summary one message gives of a run that is going; empty for any other message.
 * @param {Object} labyrinth
 * @returns {Object}
 */
function sightedSummary(labyrinth) {
    if (labyrinth?.isActive !== true) return {};
    const out = {};
    const loot = lootTally(labyrinth);
    if (loot) out.loot = loot;
    const crates = Object.fromEntries(
        ['tea', 'coffee', 'food']
            .map((kind) => [kind, labyrinth[`${kind}CrateItemHrid`]])
            .filter(([, hrid]) => typeof hrid === 'string')
    );
    if (Object.keys(crates).length) out.crates = crates;
    const stamp = labyrinthRunStamp(labyrinth.startedAt);
    if (/^\d+$/.test(stamp)) out.startedMs = Number(stamp);
    return out;
}

/** The summary fields a run has */
const summaryOf = (run) =>
    Object.fromEntries(
        SUMMARY_FIELDS.filter((field) => run?.[field] !== undefined).map((field) => [field, run[field]])
    );

/**
 * The same run recorded twice (two tabs, two devices) keeps the copy in hand, but its per-floor figures are folded
 * from both copies: a copy that never saw a floor, or saw it only in part, must not erase what the other measured. So are
 * the summary fields, which a copy from an older build does not have.
 */
const mergeLedgers = (base, fresh) => {
    const held = new Map();
    for (const run of Array.isArray(base) ? base : []) if (run?.key != null) held.set(run.key, run);
    return mergeRuns(base, fresh)
        .map((run) => {
            const other = held.get(run?.key);
            if (!other || other === run) return run;
            const floors = mergeFloors(other.floors, run.floors);
            return { ...run, ...summaryFrom(run, other), ...(floors ? { floors } : {}) };
        })
        .slice(0, MAX_RUNS);
};

const ledgerRecord = createPersistedRecord({
    base: STORAGE_KEY,
    store: STORE,
    empty: () => [],
    merge: mergeLedgers,
    label: 'LabyrinthRunLedger',
});

/*
 * Registered so a cross-device sync PULL combines this record instead of
 * overwriting it. Registration runs at import time, which is long before the
 * earliest pull (the staggered startup pull, 20s+ after load), so the registry
 * is complete by the time sync consults it. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: STORE,
    base: STORAGE_KEY,
    merge: mergeLedgers,
    label: 'Labyrinth run ledger',
    // A live save goes through `ledgerRecord.update`, a plain persisted record that folds stored under memory;
    // a write for a departed character goes through `_appendUnder`, a storage transaction on that key
    liveSafe: true,
});

/**
 * Fold one labyrinth sighting into the tracker's state, pure.
 *
 * An active sighting with no `startedAt` and no run in hand opens nothing: a
 * genuine run always carries the server's stamp, and that is the only name a
 * run may be known by.
 *
 * @param {Object} state - `{phase, run, endedKey}` where run is
 *   `{key, floor, left: {torch, shroud, beacon}, itemHrids}` and `endedKey`
 *   names the last run seen to end, which no re-send may re-open
 * @param {Object|null} labyrinth - A payload's labyrinth object
 * @param {number} nowMs - Clock
 * @returns {{state: Object, ended: Object|null}} The next state, and a
 *   completed run record when this sighting was the run's ending
 */
export function foldSighting(state, labyrinth, nowMs) {
    const phase = labyrinthRunState(labyrinth);
    // Nothing about the run is not the run ending — the alerts' hard lesson
    if (phase === 'unknown') return { state, ended: null };

    if (phase === 'active') {
        // A run is named by the server's `startedAt`, which every genuine
        // labyrinth payload carries and three modules key the run on. An
        // active sighting with no stamp and no run in hand is therefore not a
        // run beginning — it is the post-run re-send, which still carries the
        // grid and so reads as active. Minting a synthetic key for it opened a
        // phantom run that neither ending guard could catch: `endedKey` names
        // the real run's key and the ring holds that key, so a made-up one
        // matches nothing, and it banked the restocked supply pile as a run's
        // spend. The same invention duplicated a run across a reload, since
        // the second load minted a different name for the same run. No run is
        // the safe answer: a stamped payload that follows opens it properly.
        // The run keeps the stamp text it was first seen with (it is persisted and merged by key); the
        // server's later messages spell the same instant at another precision, which is the same run
        const stamp = labyrinthRunStamp(labyrinth?.startedAt);
        const sameRun = (known) => !!stamp && !!known && labyrinthRunStamp(known) === stamp;
        const key = stamp
            ? sameRun(state.run?.key)
                ? state.run.key
                : sameRun(state.endedKey)
                  ? state.endedKey
                  : String(labyrinth.startedAt)
            : (state.run?.key ?? null);
        if (!key) return { state, ended: null };
        // The run that just ended is not a new run. The server re-sends
        // labyrinth messages after a run ends, and a re-send that omits
        // `isActive` still carries the grid and the queued path — which is
        // what `labyrinthRunState` falls back on, so it reads as active. That
        // re-opened the finished run on counts that are no longer the run's:
        // once it is over the payload's supply figures are the restocked pile,
        // so the run was banked a second time with a whole capacity left
        // unspent. Remembered by key, so a genuinely new `startedAt` is
        // followed as normal.
        if (!state.run && state.endedKey && state.endedKey === key) return { state, ended: null };
        const previous = state.run?.key === key ? state.run : null;
        // A different run arriving with no `ended` sighting between them — the
        // socket dropped mid-run and reconnected after the next run had begun.
        // The run in hand did end; nothing was here to watch it. Closing it on
        // the last counts seen keeps its spend, where discarding it lost the
        // whole run. Marked, because those counts are a lower bound: whatever
        // the run spent after the last sighting is unrecorded.
        const inferred =
            state.phase === 'active' && state.run && state.run.key !== key
                ? withFloors({ ...state.run, endedAt: nowMs, endedByInference: true }, state.grid)
                : null;
        const prevGrid = previous ? (state.grid ?? null) : null;
        const count = (field) => {
            const n = Number(labyrinth?.[field]);
            return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : (previous?.left?.[field] ?? null);
        };
        const left = {
            torch: count('torchCount'),
            shroud: count('shroudCount'),
            beacon: count('beaconCount'),
        };
        // The first counts a run was seen with stand as its start, so the
        // ending can say what was spent. A run first seen mid-way (a reload)
        // starts from wherever it was seen — the usage it reports is a floor,
        // not an overstatement
        const start = {
            torch: previous?.start?.torch ?? left.torch,
            shroud: previous?.start?.shroud ?? left.shroud,
            beacon: previous?.start?.beacon ?? left.beacon,
        };
        // True spend, accumulated sighting to sighting: a fall in `left` is a
        // room entered and is added in. A run keeps the supplies it was entered
        // with (buying more does not add to it), so no rise is expected, and
        // none was seen in four recorded runs; one that came anyway is left
        // alone rather than netted against past spending.
        const spent = {};
        for (const kind of ['torch', 'shroud', 'beacon']) {
            const prevLeft = previous?.left?.[kind];
            const fall = Number.isFinite(prevLeft) && Number.isFinite(left[kind]) ? prevLeft - left[kind] : 0;
            spent[kind] = (previous?.spent?.[kind] ?? 0) + Math.max(0, fall);
        }
        // The floors, per floor: see labyrinth-run-floors.js. `grid` is the tracker's own memory of the last
        // grid, kept beside the run and never saved with it
        const floorFold = foldFloors(
            previous?.floors,
            prevGrid,
            labyrinth,
            Object.fromEntries(
                ['torch', 'shroud', 'beacon'].map((kind) => {
                    const prevLeft = previous?.left?.[kind];
                    const fall = Number.isFinite(prevLeft) && Number.isFinite(left[kind]) ? prevLeft - left[kind] : 0;
                    return [kind, Math.max(0, fall)];
                })
            )
        );
        // Only a run first seen at the door measures true spend; one first
        // seen on floor 2+, or on floor 1 with rooms already cleared or
        // entered (a reload there; a lost fight clears nothing but costs a
        // torch), was joined mid-way and its start is just "wherever we came in"
        const firstFloor = Math.floor(Number(labyrinth?.currentFloor) || 0);
        const told = sightedSummary(labyrinth);
        // What `endedOn` says if this turns out to be the last the run is seen going
        const known = Object.entries({ floor: firstFloor || null, ...left }).filter(([, n]) => n !== null);
        const lastGoing =
            labyrinth.isActive === true ? Object.fromEntries(known) : previous ? (state.lastGoing ?? null) : null;
        const startTrusted = previous
            ? (previous.startTrusted ?? false)
            : firstFloor <= 1 && !floorFold.floors[firstFloor]?.partial && !anyRoomEntered(labyrinth?.roomData);
        return {
            state: {
                phase: 'active',
                endedKey: state.endedKey ?? null,
                grid: floorFold.grid,
                lastGoing,
                run: {
                    ...summaryOf(previous),
                    ...summaryFrom(previous, told),
                    ...(told.loot ? { loot: told.loot } : {}),
                    floors: floorFold.floors,
                    key,
                    startTrusted,
                    floor: Math.max(previous?.floor ?? 0, Math.floor(Number(labyrinth?.currentFloor) || 0)),
                    left,
                    start,
                    spent,
                    itemHrids: {
                        torch: labyrinth?.torchItemHrid || previous?.itemHrids?.torch || null,
                        shroud: labyrinth?.shroudItemHrid || previous?.itemHrids?.shroud || null,
                        beacon: labyrinth?.beaconItemHrid || previous?.itemHrids?.beacon || null,
                    },
                },
            },
            ended: inferred,
        };
    }

    // phase === 'ended': only an active→ended edge with a run in hand records
    if (state.phase !== 'active' || !state.run) {
        return { state: { phase: 'ended', run: null, endedKey: state.endedKey ?? null }, ended: null };
    }
    return {
        state: { phase: 'ended', run: null, endedKey: state.run.key },
        ended: withFloors(
            { ...state.run, endedAt: nowMs, ...(state.lastGoing ? { endedOn: state.lastGoing } : {}) },
            state.grid
        ),
    };
}

/**
 * Whether any room on the grid has been entered: a torch has been spent on it, cleared or not.
 * @param {Array|null|undefined} roomData
 * @returns {boolean}
 */
function anyRoomEntered(roomData) {
    return (gridCodes(roomData) || []).some((row) => /[eX]/.test(row));
}

/**
 * A run record ready to save: its floors closed (the floor it ended on is partial) and dropped when empty.
 * @param {Object} run
 * @param {{floor: number}|null} grid
 * @returns {Object}
 */
function withFloors(run, grid) {
    const { floors, ...rest } = run;
    const closed = closeFloors(floors, grid);
    return closed ? { ...rest, floors: closed } : rest;
}

/**
 * A ring with one ending folded in, or null when the ring already says everything the ending does.
 *
 * A run's first ending stands. `recorded` only knows this session, and the ring's merge lets what is in memory
 * win over what is stored, so a run re-recorded after a reload (the server's post-run re-sends land with no
 * memory of what was already banked) would replace its true leftovers with a post-run snapshot rather than sit
 * beside it. Matched by stamp, not key text: the ring keeps the spelling the run was first seen with
 * (nanoseconds, from the door), and a post-reload re-send spells the same instant at milliseconds.
 * @param {Array<Object>} runs - The ring, newest first
 * @param {Object} ended - The ending
 * @returns {Array<Object>|null}
 */
function foldEnding(runs, ended) {
    const stamp = labyrinthRunStamp(ended.key);
    const sameRun = (run) => run?.key === ended.key || (!!stamp && labyrinthRunStamp(run?.key) === stamp);
    const held = runs.find(sameRun);
    if (!held) return [ended, ...runs].slice(0, MAX_RUNS);
    // Its totals stand, but this ending may have watched a floor the first one joined part-way. The held copy
    // wins a tie, so a re-send can only fill in a floor, never change one already measured
    const floors = mergeFloors(ended.floors, held.floors);
    const add = summaryFrom(held, ended);
    if (floors && JSON.stringify(floors) !== JSON.stringify(held.floors)) add.floors = floors;
    if (!Object.keys(add).length) return null;
    return runs.map((run) => (run === held ? { ...run, ...add } : run));
}

/** A run's floors as text, without what only its summary has: whether two copies say the same of what was spent */
const measuredFloors = (run) =>
    JSON.stringify(run?.floors, (field, value) => (field === 'rooms' || field === 'ms' ? undefined : value));

const SUPPLIES = ['torch', 'shroud', 'beacon'];

/** Whether two `startedAt` spellings name one run; a missing stamp names none */
function sameStamp(a, b) {
    const stamp = labyrinthRunStamp(a);
    return !!stamp && stamp === labyrinthRunStamp(b);
}

/**
 * The stored record taken apart. One with no `pending` is the run in progress alone.
 * @param {*} value - What the store holds
 * @returns {{open: Object|null, held: Object|null, pending: Array<Object>}} The run in progress as stored and as it
 *   can be used (`usableRecord`), and the endings still to be filed, newest first
 */
function splitRecord(value) {
    if (!isMap(value)) return { open: null, held: null, pending: [] };
    const { pending, ...rest } = value;
    return {
        open: Object.keys(rest).length ? rest : null,
        held: usableRecord(rest),
        pending: (Array.isArray(pending) ? pending : []).filter((run) => isMap(run) && !!labyrinthRunStamp(run.key)),
    };
}

/** The record to store for `splitRecord`'s parts; null when there is nothing to keep */
function joinRecord(open, pending) {
    return pending.length ? { ...open, pending } : open;
}

/**
 * An ending with what the kept record has of the same run: another tab may have watched floors this one did not.
 * @param {Object} ended - The ending
 * @param {Object|null} held - The run in the record; one of another run adds nothing
 * @param {boolean} takenIn - Whether the ending already holds what was kept before this page opened
 * @param {boolean} [going] - Whether this page ever heard the run said to be going. A post-run re-send does not say it,
 *   and its counts are the restocked pile: set against no more than a start, they make up a spend
 * @returns {Object}
 */
function withHeld(ended, held, takenIn, going) {
    if (!held || !sameStamp(held.key, ended.key)) return ended;
    if (!takenIn && !going && !Object.keys(held.floors).length) return ended;
    const whole = takenIn
        ? { ...ended, ...summaryFrom(ended, held), floors: mergeFloors(held.floors, ended.floors) }
        : resumeRun(ended, held, going);
    // Neither copy has a floor: an ending has none then, rather than an empty map
    const { floors, ...rest } = whole;
    return Object.keys(floors).length ? whole : rest;
}

/** Whether a stored run was written before any floor of it was finished (`_writeKept`) */
const isStartOnly = (open) => isMap(open) && open.floors === undefined;

/**
 * The kept record as it can be used: null unless it names a run, and without any floor that is not one. A run written
 * before its first floor was finished has `floors: {}` here.
 * @param {*} value - What the store holds
 * @returns {Object|null}
 */
function usableRecord(value) {
    if (!isMap(value) || !labyrinthRunStamp(value.key)) return null;
    const stored = isStartOnly(value) && isMap(value.walking) ? {} : value.floors;
    if (!isMap(stored)) return null;
    const floors = Object.fromEntries(
        Object.entries(stored).filter(([floor, entry]) => Number(floor) >= 1 && isMap(entry))
    );
    return { ...value, floors, walking: isMap(value.walking) ? value.walking : null };
}

/**
 * The floor walked at the reload: what this page counted on it plus what was spent on it before.
 * @param {Object} entry - The floor as this page has it
 * @param {Object} walking - The same floor when the record was last written
 * @param {Object} fell - How far each count fell between that write and this page
 * @returns {Object}
 */
function rejoinFloor(entry, walking, fell) {
    const both = (field) => (Number(walking[field]) || 0) + (Number(entry[field]) || 0);
    const spent = (kind) => (walking.spent?.[kind] || 0) + fell[kind] + (entry.spent?.[kind] || 0);
    return {
        ...cutFloor(entry),
        shrouds: both('shrouds'),
        beacons: both('beacons') + fell.beacon,
        spent: { shroud: spent('shroud'), beacon: spent('beacon') },
        ...(walking.gaveUp || entry.gaveUp ? { gaveUp: true } : {}),
    };
}

/**
 * A run joined part-way with what was kept of it before the page closed, pure. The caller has checked they are the
 * same run. What fell between the last write and the first sighting here was spent on the floor walked meanwhile.
 * @param {Object} run - The run as this page has seen it; its `start` is the first counts seen here
 * @param {Object} kept - The record of the run in progress
 * @param {boolean} [going] - See `withHeld`
 * @returns {Object}
 */
function resumeRun(run, kept, going) {
    // This page saw the run begin too (another tab wrote the record), so it has counted all of what is kept itself
    if (
        going &&
        run.startTrusted &&
        kept.startTrusted === true &&
        SUPPLIES.every((kind) => run.start?.[kind] === kept.start?.[kind])
    ) {
        return {
            ...run,
            ...summaryFrom(run, kept),
            key: kept.key,
            floor: Math.max(Number(kept.floor) || 0, run.floor),
            floors: mergeFloors(kept.floors, run.floors),
        };
    }
    const start = {};
    const spent = {};
    const fell = {};
    let measured = kept.startTrusted === true;
    for (const kind of SUPPLIES) {
        const by = (kept.left?.[kind] ?? NaN) - (run.start?.[kind] ?? NaN);
        // Unknown counts, or more than there was: bought unseen, so the spend is a lower bound
        if (!(by >= 0)) measured = false;
        fell[kind] = Math.max(0, by || 0);
        start[kind] = kept.start?.[kind] ?? run.start?.[kind] ?? null;
        spent[kind] = (kept.spent?.[kind] || 0) + fell[kind] + (run.spent?.[kind] || 0);
    }
    const floors = { ...run.floors };
    const joined = Math.min(...Object.keys(floors).map(Number));
    // A floor went by unseen, and with it any rise of a count on it: the counts can fall by less than was spent
    if (!(joined <= kept.floor)) measured = false;
    if (floors[joined]) {
        // A room entered and lost before the reload clears nothing, so the floor can still look untouched
        const was = joined === kept.floor ? kept.walking : null;
        const untouched = !was || (!was.partial && !was.beacons && !was.shrouds && was.gain?.torch === 0);
        if (was && !(untouched && SUPPLIES.every((kind) => !fell[kind]))) {
            floors[joined] = rejoinFloor(floors[joined], was, fell);
        } else if (SUPPLIES.some((kind) => fell[kind])) {
            // Joined at the door of a later floor, with only the start known: the fall was on the floors before it
            const before = joined > kept.floor && !Object.keys(kept.floors).length;
            if (!before) floors[joined] = cutFloor(floors[joined]);
        }
    }
    return {
        ...run,
        ...summaryFrom(run, kept),
        key: kept.key,
        startTrusted: measured,
        floor: Math.max(Number(kept.floor) || 0, run.floor),
        start,
        spent,
        floors: mergeFloors(kept.floors, floors),
    };
}

class LabyrinthRunLedger {
    constructor() {
        this.state = { phase: 'unknown', run: null };
        /** What this page knows of the kept record, for the run it follows (see `_followKept`) */
        this.kept = null;
        /** Endings not known to be in the ring yet, oldest first (see `_queue`) */
        this.unfiled = new Set();
        /** Stamps of runs filed while the kept record could not be read: it may still hold floors of theirs */
        this.unfolded = new Set();
        /** Rooms seen that the tally on disk may not have yet (see `_tallyRooms`) */
        this.tally = null;
        this.unregister = null;
        this.recorded = new Set();
        /** Whose endings the record in memory holds; a change means forget them first */
        this.ledgerOwner = null;
        /** Whose run `state` is following; the same rule, for the run in flight */
        this.stateOwner = null;
    }

    /**
     * The ring, with the departing character's endings forgotten when the
     * character has changed since — the key is resolved per access, and the
     * memory behind it must never be written under another character's key.
     * @returns {Object} The persisted record
     */
    _ledger() {
        const owner = dataManager.getCurrentCharacterId?.() || null;
        if (owner !== this.ledgerOwner) {
            ledgerRecord.reset();
            this.ledgerOwner = owner;
            this.ledgerEpoch = (this.ledgerEpoch || 0) + 1;
        }
        return ledgerRecord;
    }

    initialize() {
        if (this.unregister) return;
        setLedgerRecording(true);
        const onUpdate = (data, context) => {
            if (!isFromActiveSocket(context)) return;
            try {
                this.observe(data?.labyrinth);
            } catch (error) {
                console.error('[LabyrinthRunLedger] Handling a labyrinth update failed:', error);
            }
        };
        webSocketHook.on('labyrinth_updated', onUpdate);
        this.unregister = () => webSocketHook.off('labyrinth_updated', onUpdate);

        // The character data in hand at start-up says whether a run is already
        // going, so an ending seen later has an active edge to fall from
        const lab = dataManager.characterData?.characterLabyrinth || dataManager.characterData?.labyrinth;
        if (lab) this.observe(lab);
    }

    cleanup() {
        this.unregister?.();
        this.unregister = null;
        this.state = { phase: 'unknown', run: null };
        this.kept = null;
        this.tally = null;
        this.stateOwner = null;
        this.recorded.clear();
        this.unfiled.clear();
        this.unfolded.clear();
        clearLiveFloor();
        setLedgerRecording(false);
    }

    /**
     * The feature registry tears features down by calling `disable()`, so a
     * `cleanup()` alone is never called on a character switch — which left the
     * websocket handler hooked and the departing character's run still in
     * flight. Aliased rather than renamed: the module has always called this
     * cleanup, and both names are now honoured.
     */
    disable() {
        this.cleanup();
    }

    /** @param {Object|null} labyrinth - A payload's labyrinth object */
    observe(labyrinth) {
        // A run in flight belongs to whoever was running it. The arriving
        // character's first sighting reports no active labyrinth, which reads
        // as the active→ended edge and would file the departing character's
        // torch and shroud spend into the arriving character's ledger — the
        // key is resolved when the append runs, not when the run started.
        // Forgetting the run instead loses it, which is the trade `_ledger`
        // already makes for the same reason: a lost run beats a misfiled one.
        const owner = dataManager.getCurrentCharacterId?.() || null;
        if (owner !== this.stateOwner) {
            this.state = { phase: 'unknown', run: null };
            this.kept = null;
            this.tally = null;
            this.recorded.clear();
            this.unfiled.clear();
            this.unfolded.clear();
            this.stateOwner = owner;
        }

        const before = this.state.run;
        const going = !!this.state.lastGoing;
        const { state, ended } = foldSighting(this.state, labyrinth, Date.now());
        this.state = state;
        this._publishLiveFloor(owner);
        if (ended && !this.recorded.has(ended.key)) {
            this.recorded.add(ended.key);
            const takenIn = this.kept?.ready === true;
            this._queue({ ended, takenIn, going, owned: this._owned(owner) });
        }
        this._fileOldest();
        if (owner) {
            this._followKept(before);
            this._tallyRooms(labyrinth);
        }
    }

    /**
     * Count the rooms a message of the run in hand shows for the first time. What could not be written waits for the
     * next sighting; a wait the page does not outlive costs those rooms' count and nothing else.
     * @param {Object|null} labyrinth - The payload's labyrinth object
     */
    _tallyRooms(labyrinth) {
        const run = labyrinthRunStamp(this.state.run?.key);
        if (!run || labyrinth?.isActive !== true || typeof storage.update !== 'function') return;
        const minLevel = labyrinthFloorLevelBand(labyrinth.currentFloor)?.minLevel;
        const sighting = roomSighting(labyrinth, run, minLevel);
        // Its key is resolved now, while the character who saw the rooms is the current one
        this.tally ??= { key: characterKey(ROOM_TALLY_KEY), seen: '', waiting: [], busy: false };
        const { tally } = this;
        const seen =
            sighting && JSON.stringify([run, sighting.floor, sighting.chests, sighting.cells.map(({ i }) => i)]);
        if (seen && seen !== tally.seen) {
            tally.seen = seen;
            tally.waiting.push(sighting);
        }
        this._saveTally(tally);
    }

    /**
     * Write the waiting sightings into the tally, in one transaction that leaves out every room it has already. Never
     * rejects.
     * @param {Object} tally - `this.tally` when asked; it is written to its own character's key whoever is current
     */
    async _saveTally(tally) {
        if (tally.busy || !tally.waiting.length) return;
        tally.busy = true;
        const due = tally.waiting;
        tally.waiting = [];
        let done = false;
        try {
            const add = (stored) => foldRoomTally(stored, due);
            done =
                !!(await storage.update(tally.key, add, STORE)) ||
                (await this._replaceDamaged(tally.key, add(null) ?? null));
        } catch (error) {
            console.error('[LabyrinthRunLedger] Counting the rooms seen failed:', error);
        }
        tally.busy = false;
        if (!done) tally.waiting = [...due, ...tally.waiting].slice(-MAX_TALLY_WAITING);
        else await this._saveTally(tally);
    }

    /**
     * Add an ending to those to be filed, in the order the runs were started.
     * @param {{ended: Object, takenIn: boolean, owned: Object, going?: boolean, fromRecord?: boolean,
     *   stored?: boolean}} entry - `going` as in `withHeld`; `fromRecord` when it was made from the kept record, which
     *   then has nothing to add; `stored` once it is in the record's pending list
     */
    _queue(entry) {
        const at = ({ ended }) => Number(labyrinthRunStamp(ended.key));
        this.unfiled = new Set([...this.unfiled, { ...entry, busy: false }].sort((a, b) => at(a) - at(b)));
    }

    /**
     * Put the endings that wait into the record's pending list, in one transaction that also takes the run in progress
     * out when it is one of them. One that fails is tried again on the next sighting. Never rejects.
     */
    async _stash() {
        const due = [...this.unfiled].filter((entry) => !entry.stored && entry.owned.owner);
        if (!due.length || typeof storage.update !== 'function') return;
        let runs = [];
        let cut = [];
        const add = (stored) => {
            const { open, held, pending } = splitRecord(stored);
            let list = pending;
            const whole = ({ ended, takenIn, going }) => withHeld(ended, held, takenIn, going);
            for (const entry of due) list = foldEnding(list, whole(entry)) ?? list;
            const find = (key) => list.find((run) => sameStamp(run.key, key));
            runs = due.map((entry) => find(entry.ended.key) ?? whole(entry));
            cut = [...pending, ...runs].filter((run) => !find(run.key));
            const over = held && due.some(({ ended }) => sameStamp(ended.key, held.key));
            return joinRecord(over ? null : open, list);
        };
        const { openKey } = due[0].owned;
        try {
            const done =
                (await storage.update(openKey, add, STORE)) || (await this._replaceDamaged(openKey, add(null)));
            if (!done) return;
        } catch (error) {
            console.error('[LabyrinthRunLedger] Keeping a run ending failed:', error);
            return;
        }
        due.forEach((entry, i) => Object.assign(entry, { ended: runs[i], stored: true }));
        if (cut.length) {
            console.warn(
                `[LabyrinthRunLedger] More than ${MAX_RUNS} finished runs wait for the ledger; the oldest are no longer kept across a reload:`,
                cut.map((run) => run.key)
            );
        }
    }

    /**
     * File what waits, oldest first, up to the first that fails: they all go to one ring, so the rest would fail too.
     */
    async _fileOldest() {
        const [entry] = this.unfiled;
        if (!entry) return;
        if ([...this.unfiled].some(({ busy }) => busy)) {
            await this._stash();
            return;
        }
        await this._file(entry);
        if (!this.unfiled.has(entry)) await this._fileOldest();
    }

    /**
     * File a run from the record kept of it, as it was last seen: it ended with no page open, or its ending was filed
     * without that record.
     * @param {Object} held - The record, as `usableRecord` gives it
     * @param {Object} owned - From `_owned`, for the character whose record it is
     */
    async _fileHeld(held, owned) {
        const { at, walking: _walking, ...rest } = held;
        this.recorded.add(held.key);
        this.unfolded.delete(labyrinthRunStamp(held.key));
        const ended = { ...rest, endedAt: at, endedByInference: true };
        this._queue({ ended, takenIn: true, fromRecord: true, owned });
        await this._fileOldest();
    }

    /**
     * Try once to get an ending into the ring; one that fails is tried again on the next sighting. Until it is there or
     * in the pending list, the run that came after is held in memory only (`_writeKept`), since its record would
     * replace what is kept of this one. Never rejects.
     * @param {Object} entry - One of `this.unfiled`
     */
    async _file(entry) {
        if (entry.busy) return;
        entry.busy = true;
        try {
            await this._stash();
            const { ended, takenIn, going, owned, fromRecord, stored } = entry;
            const filed = await this._bank(ended, takenIn, owned, fromRecord || stored, going);
            // Stored by a later message meanwhile, maybe with floors this try did not have: filed once more, as stored
            if (filed && (stored || !entry.stored)) this.unfiled.delete(entry);
        } catch (error) {
            console.error('[LabyrinthRunLedger] Recording a run ending failed:', error);
        }
        entry.busy = false;
        if (this.kept?.ready) this._keepRun(this.kept);
    }

    /**
     * Whose records a run goes to, resolved while its character is the current one: every read after it can end on
     * another character.
     * @param {string|null} owner
     * @returns {{owner: string|null, ringKey: string, openKey: string}}
     */
    _owned(owner) {
        return { owner, ringKey: characterKey(STORAGE_KEY), openKey: characterKey(OPEN_RUN_KEY) };
    }

    /**
     * Keep the record of the run in progress in step: read it once per run followed (and once for a page that opens
     * with no run going), then write it at the run's start and as floors close.
     * @param {Object|null} before - The run before this sighting
     */
    _followKept(before) {
        const { phase, run } = this.state;
        if (phase === 'unknown') return;
        const stamp = labyrinthRunStamp(run?.key);
        if (!this.kept || (run && this.kept.stamp !== stamp)) {
            this.kept = {
                stamp,
                owned: this._owned(this.stateOwner),
                ready: false,
                reading: false,
                // The finished floors last written; null while this page has written nothing
                wrote: null,
                rose: false,
            };
        }
        const kept = this.kept;
        // A count that rose hides what is spent after it, so the counts kept must include every rise
        if (run && before?.key === run.key && SUPPLIES.some((kind) => run.left[kind] > before.left[kind]))
            kept.rose = true;
        if (kept.ready) this._keepRun(kept);
        else if (!kept.reading) {
            kept.reading = true;
            this._takeKept(kept).catch((error) =>
                console.error('[LabyrinthRunLedger] Reading the run in progress failed:', error)
            );
        }
    }

    /**
     * Read a kept record. One damaged on disk can never be read again, so it is emptied and reads as empty; one that
     * only could not be read just now is left alone (`putIfDamaged` tells them apart, in one transaction).
     * @param {string} key - Its storage key
     * @returns {Promise<{value: *}|null>} Null when it could not be read
     */
    async _readKept(key) {
        const read = await storage.tryGet(key, STORE);
        if (read) return read;
        return (await this._replaceDamaged(key, null)) ? { value: null } : null;
    }

    /**
     * Write over a kept record that is damaged on disk: nothing in it can be saved. The endings it held that this page
     * still has go back to being stored.
     * @param {string} key - Its storage key
     * @param {Object|null} value - What to store
     * @returns {Promise<boolean>} False when the record was not damaged, or not written
     */
    async _replaceDamaged(key, value) {
        const outcome = await storage.putIfDamaged?.(key, STORE, value);
        if (!outcome?.written) return false;
        for (const entry of this.unfiled) if (entry.owned.openKey === key) entry.stored = false;
        return true;
    }

    /**
     * Read the kept record: the run being walked takes its floors back, and one that ended with no page open is filed.
     * An unreadable store is asked again on the next sighting; nothing is written over it meanwhile.
     * @param {Object} kept - `this.kept` when asked; another one by the time the read lands means it is not wanted
     */
    async _takeKept(kept) {
        const read = await this._readKept(kept.owned.openKey);
        if (this.kept !== kept) return;
        kept.reading = false;
        if (!read) return;
        const { open, held, pending } = splitRecord(read.value);
        const { phase, run, lastGoing } = this.state;
        const same = !!run && sameStamp(run.key, held?.key);
        // Not known to be going, so maybe a post-run re-send on the restocked pile: a start is not to be set against that
        // (`withHeld`). Asked again on the next sighting, which says so when the run is still on
        kept.ready = !(same && isStartOnly(open) && !lastGoing);
        for (const ended of pending) {
            if ([...this.unfiled].some((entry) => sameStamp(entry.ended.key, ended.key))) continue;
            this.recorded.add(ended.key);
            this._queue({ ended, takenIn: true, stored: true, owned: kept.owned });
        }
        if (held && kept.ready) {
            if (same) {
                this.state = { ...this.state, run: resumeRun(run, held, !!lastGoing) };
                // Supplies came in, or floors went by, with no page open. Kept as it was, the record would have the next
                // reload trust a fall that hides them
                if (held.startTrusted === true && !this.state.run.startTrusted) kept.rose = true;
                this._publishLiveFloor(this.stateOwner);
            } else if (
                // It says only that the run began: nothing of what it came to
                !isStartOnly(open) &&
                // Over for certain: the game says no run is going, or names a later one
                (phase === 'ended' || Number(kept.stamp) > Number(labyrinthRunStamp(held.key))) &&
                (this.unfolded.has(labyrinthRunStamp(held.key)) ||
                    ![...this.recorded].some((key) => sameStamp(key, held.key)))
            ) {
                await this._fileHeld(held, kept.owned);
                if (this.kept !== kept) return;
            }
        }
        if (pending.length) {
            await this._fileOldest();
            if (this.kept !== kept) return;
        }
        if (kept.ready) this._keepRun(kept);
    }

    /**
     * Write the run in progress when it has begun, a floor has closed, or a count rose, since the last write. A write
     * that fails is asked for again on the next sighting. Never rejects.
     * @param {Object} kept - `this.kept`
     */
    async _keepRun(kept) {
        const { rose } = kept;
        try {
            if (await this._writeKept(kept)) return;
        } catch (error) {
            console.error('[LabyrinthRunLedger] Keeping the run in progress failed:', error);
        }
        kept.wrote = null;
        kept.rose ||= rose;
    }

    /**
     * @param {Object} kept - `this.kept`
     * @returns {Promise<boolean>} False when a write was due and failed
     */
    async _writeKept(kept) {
        // The record may still be the only copy of an earlier run
        if ([...this.unfiled].some((entry) => !entry.stored)) return true;
        const { run, grid, lastGoing } = this.state;
        if (!run || !kept.stamp || typeof storage.update !== 'function') return true;
        const { floors: seen, ...rest } = run;
        const { [grid?.floor]: walking = null, ...finished } = seen || {};
        const floors = closeFloors(finished, null);
        const closed = Object.keys(finished).join();
        const { rose } = kept;
        // No floor finished: only the counts a run seen from the door began with are worth a write, once. They have to be
        // known, and said by a message of a run that is going: a post-run re-send has the restocked pile
        const starting = !floors && !rose;
        if (!floors && !(walking && lastGoing && SUPPLIES.every((kind) => Number.isFinite(run.left[kind]))))
            return true;
        if (starting ? kept.wrote !== null || !run.startTrusted : closed === kept.wrote && !rose) return true;
        kept.wrote = closed;
        kept.rose = false;
        const record = { ...rest, ...(floors ? { floors } : {}), walking, at: Date.now() };
        let owed = null;
        const result = await storage.update(
            kept.owned.openKey,
            (stored) => {
                const { open, held, pending } = splitRecord(stored);
                const stamp = labyrinthRunStamp(held?.key);
                if (stamp !== kept.stamp && this.unfolded.has(stamp) && !isStartOnly(open)) {
                    owed = held;
                    return undefined;
                }
                // Another tab is already on a later run
                if (Number(stamp) > Number(kept.stamp)) return undefined;
                if (stamp !== kept.stamp) return joinRecord(record, pending);
                // What is stored of this run says its start already, and maybe more
                if (starting) return undefined;
                const merged = mergeFloors(held.floors, floors);
                const folded = Object.keys(merged).length ? { floors: merged } : {};
                return joinRecord({ ...record, ...summaryFrom(record, held), ...folded }, pending);
            },
            STORE
        );
        if (owed && this.kept === kept) {
            // Written once the earlier run has its floors: filing it asks for this again
            kept.wrote = null;
            kept.rose ||= rose;
            await this._fileHeld(owed, kept.owned);
            return true;
        }
        // Damaged since it was read
        return Boolean(result) || this._replaceDamaged(kept.owned.openKey, record);
    }

    /**
     * `withHeld` for an ending that could not be put in the record.
     * @param {Object} ended - The ending
     * @param {string} key - The storage key of its character's run in progress
     * @param {boolean} takenIn - See `withHeld`
     * @param {boolean} [going] - See `withHeld`
     * @returns {Promise<Object|null>} Null when the record could not be read
     */
    async _withKept(ended, key, takenIn, going) {
        const read = await this._readKept(key);
        if (!read) return null;
        return withHeld(ended, splitRecord(read.value).held, takenIn, going);
    }

    /**
     * Tell the readers outside this bundle's storage path what the floor in hand has cost so far (the Next
     * button's skip-beacons rule needs the shrouds used on this floor, with preserved ones counted).
     * @param {string|null} owner - The character this state follows
     */
    _publishLiveFloor(owner) {
        const run = this.state.run;
        const floor = this.state.grid?.floor;
        const entry = run && floor ? run.floors?.[floor] : null;
        if (!entry) return clearLiveFloor();
        setLiveFloor({
            characterId: owner,
            runKey: labyrinthRunStamp(run.key) || run.key,
            floor,
            // Never below what the supply count says was spent: a shroud no room accounted for still went
            shrouds: Math.max(Number(entry.shrouds) || 0, Number(entry.spent?.shroud) || 0),
            beacons: Number(entry.beacons) || 0,
            partial: entry.partial === true,
        });
    }

    /** @returns {boolean} Whether this page is following the labyrinth messages, whatever the setting says now */
    isRecording() {
        return this.unregister !== null;
    }

    /**
     * Append one ending and, once it is in storage, say so: a panel left open read the ring before this run ended.
     * @param {Object} ended - The ending
     * @param {boolean} takenIn - See `withHeld`
     * @param {{owner: string|null, ringKey: string, openKey: string}} owned - From `_owned`
     * @param {boolean} [fromRecord] - Whether the ending has all the kept record had of it, so there is nothing to read
     * @param {boolean} [going] - See `withHeld`
     * @returns {Promise<boolean>} Whether the ring is known to hold the run. A run already in it counts, so a write
     *   whose answer was lost is not filed twice
     */
    async _bank(ended, takenIn, { owner, ringKey, openKey }, fromRecord = false, going = false) {
        const whole = owner && !fromRecord ? await this._withKept(ended, openKey, takenIn, going) : ended;
        // Unread, the record may hold an earlier start and spend, which the ring's copy will never get. It is untrusted
        // then already: a page that needed it joined past the door, or on floor 1 with a room entered or shown
        const run = whole || ended;
        const switched = (dataManager.getCurrentCharacterId?.() || null) !== owner;
        if (!(!switched && (await this._append(run))) && !(await this._ensureUnder(ringKey, run))) return false;
        dataManager.emit('labyrinth_run_recorded', { key: ringKey });
        // Nor is the unread record cleared: its floors are folded into the ring's copy when it can be read
        if (!whole) {
            this.unfolded.add(labyrinthRunStamp(run.key));
            return true;
        }
        // Only now that the ring has it: until then the record is the copy a reload would file
        if (!owner || typeof storage.update !== 'function') return true;
        await storage.update(
            openKey,
            (stored) => {
                const { open, pending } = splitRecord(stored);
                const over = sameStamp(open?.key, run.key);
                // A copy another tab has since added a floor to stays, to be filed by the next page
                const left = pending.filter((one) => !sameStamp(one.key, run.key) || foldEnding([run], one));
                if (!over && left.length === pending.length) return undefined;
                return joinRecord(over ? null : open, left);
            },
            STORE
        );
        return true;
    }

    /**
     * Append one ending to the ring. Loaded first, so a read that could not be
     * made keeps what is in memory rather than truncating the ring to this
     * one run; the save itself folds in what another tab stored meanwhile.
     *
     * That save puts this page's copy of every run over the stored one, which another tab or a sync may have corrected
     * since. A run already held that would gain no more than a summary is no reason for it: false is answered, and
     * `_ensureUnder` fills in the stored copy alone.
     * @param {Object} ended - The ending
     * @returns {Promise<boolean>} Whether a write landed
     */
    async _append(ended) {
        const owner = dataManager.getCurrentCharacterId?.() || null;
        // Resolved now, while the character whose run ended is still the current one
        const ownerKey = characterKey(STORAGE_KEY);
        const ledger = this._ledger();
        const epoch = this.ledgerEpoch;
        await ledger.load();
        // The character changed while the read was out. The record resolves its key when the write runs, so
        // going on would put this run, and with it the ring just read for the departing character, under the
        // arriving character's key. The run is written under the key it belongs to instead, never dropped.
        // A switch away and back (another caller's `_ledger` reset the record in between) leaves the same id but
        // another character's ring in memory, so the epoch is compared as well as the id.
        if ((dataManager.getCurrentCharacterId?.() || null) !== owner || this.ledgerEpoch !== epoch) {
            return this._appendUnder(ownerKey, ended);
        }
        const ring = ledger.get();
        const next = foldEnding(ring, ended);
        if (!next) return false;
        // An ending folded into a run already held leaves it where it was
        const at = ring.findIndex((run) => run?.key === ended.key || sameStamp(run?.key, ended.key));
        if (at !== -1 && measuredFloors(next[at]) === measuredFloors(ring[at])) return false;
        return ledger.update(() => next);
    }

    /**
     * Append one ending to the ring stored under an explicit key: the departing character's, after a switch.
     * Read, folded and written in one transaction, away from the shared record (whose memory and key are the
     * arriving character's by now), so no other ring is touched.
     * @param {string} key - The departing character's ledger key
     * @param {Object} ended - The ending
     * @returns {Promise<boolean>} Whether a write landed
     */
    async _appendUnder(key, ended) {
        if (typeof storage.update !== 'function') return false;
        const result = await storage.update(
            key,
            (current) => foldEnding(Array.isArray(current) ? current : [], ended) ?? undefined,
            STORE
        );
        return Boolean(result?.written);
    }

    /**
     * `_appendUnder` told apart from a failure when the stored ring already has the run. `_append` answers false for
     * both and for a run that only gains a summary, and after a failed write its memory holds a run the store does not.
     * @param {string} key - The ring's storage key
     * @param {Object} ended - The ending
     * @returns {Promise<boolean>} Whether the stored ring has the run
     */
    async _ensureUnder(key, ended) {
        if (typeof storage.update !== 'function') return false;
        const result = await storage.update(
            key,
            (current) => foldEnding(Array.isArray(current) ? current : [], ended) ?? undefined,
            STORE
        );
        return Boolean(result);
    }

    /**
     * The recorded endings, newest first.
     * @returns {Promise<Array<Object>>}
     */
    async runs() {
        if (!config.getSetting('labyrinthRunLedger')) return [];
        const ledger = this._ledger();
        await ledger.load();
        return ledger.get().slice();
    }
}

const labyrinthRunLedger = new LabyrinthRunLedger();
export default labyrinthRunLedger;
