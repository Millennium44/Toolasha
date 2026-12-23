/**
 * Dungeon Tracker Storage
 * Manages IndexedDB storage for dungeon run history
 */

import storage from '../../core/storage.js';
import dataManager from '../../core/data-manager.js';
import config from '../../core/config.js';
import { clockOffsetMs, serverNow } from '../../core/server-clock.js';
import { RECOVERY_FALLBACK_MAX_MS } from './dungeon-pace.js';
import { registerSyncMerge } from '../../utils/sync-merge-registry.js';
import { isClearRun, runLengthMs, RUN_RESULT_CANCEL, RUN_RESULT_FAIL } from '../../utils/dungeon-run-result.js';

/** The object store the run history lives in */
export const RUNS_STORE = 'unifiedRuns';

/** The one key holding every run, for the whole account rather than per character */
export const RUNS_KEY = 'allRuns';

/**
 * When the user last asked for the whole history to be forgotten.
 *
 * A separate key because {@link RUNS_KEY} is a bare array that four other
 * modules read directly; wrapping it to carry one number would break every one
 * of them. Its own registration folds it with `Math.max`, so the clear
 * outlives a pull in both directions.
 */
export const RUNS_CLEARED_KEY = 'allRunsClearedAt';

/**
 * The one run a "delete all history" was asked to leave alone: the dungeon its character was fighting when
 * the button was pressed. Stored beside the epoch as `{clearedAt, characterId, start}` and good only while
 * `clearedAt` is still the epoch in force (a later clear supersedes it). A run is stamped with its start, which
 * is before the clear, so without this the epoch would drop it the moment it is recorded.
 *
 * A separate key, so an older build still reads the epoch exactly as before; it simply does not know to keep
 * the run, and drops it. Folded by taking the later clear.
 */
export const RUNS_CLEAR_KEEP_KEY = 'allRunsClearKeep';

/** How far a recorded run's stamp may sit from the kept start: covers the server-clock offset changing */
export const CLEAR_KEEP_WINDOW_MS = 5 * 60 * 1000;

/**
 * A stored clear-keep record, or null when it is not one.
 * @param {*} value - Whatever the key held
 * @returns {{clearedAt: number, characterId: string, start: number}|null}
 */
export function normalizeClearKeep(value) {
    if (!value || typeof value !== 'object') return null;
    const clearedAt = Number(value.clearedAt);
    const start = Number(value.start);
    if (!(clearedAt > 0) || !Number.isFinite(start) || value.characterId == null || value.characterId === '') {
        return null;
    }
    return { clearedAt, characterId: String(value.characterId), start };
}

/**
 * Fold two clear-keep records: the later clear's wins, since a later clear supersedes the earlier one.
 * @param {*} local - This device's record
 * @param {*} incoming - The downloaded record
 * @returns {{clearedAt: number, characterId: string, start: number}|null}
 */
export function mergeClearKeeps(local, incoming) {
    const a = normalizeClearKeep(local);
    const b = normalizeClearKeep(incoming);
    if (!a || !b) return a || b;
    // The same clear: a resume moves the start forward, so the later start is the current one
    return b.clearedAt > a.clearedAt || (b.clearedAt === a.clearedAt && b.start > a.start) ? b : a;
}

/**
 * The runs removed one at a time, so a pull cannot put them back.
 *
 * {@link RUNS_CLEARED_KEY} answers "forget all of it" and nothing else, and
 * every *single* removal — a run deleted by hand, an outlier
 * {@link DungeonTrackerStorage#scrubOutlierRuns} dropped, the broken copy a
 * date repair replaced — was only ever remembered in memory. The union that
 * folds a downloaded history in has nothing to tell a run the user removed
 * from one they simply have not seen, so a peer that never saw the removal
 * pushed it straight back.
 *
 * Its own key for the same reason the clear watermark has one: {@link RUNS_KEY}
 * is a bare array four other modules read directly. Its fold is a union, since
 * a removal is a fact that only moves forward exactly as a clear is.
 *
 * Stored as `[{id, at}]`: `id` is the {@link runIdentity} triple, and `at` is
 * *the removed run's own moment* — not the moment of the deletion. That is
 * what makes an entry prunable: a clear at epoch C already drops every run
 * stamped at or before C, so a tombstone whose run is that old can never
 * change an outcome again and is dropped with it.
 */
export const RUNS_DELETED_KEY = 'allRunsDeleted';

/**
 * Where each dungeon's chat average is asked to start from.
 *
 * A map of `teamKey::dungeonName` → epoch milliseconds: runs at or before the
 * stamp are left out of the party-chat average, and nothing else. It is
 * deliberately *not* a clear — every run stays in the history, keeps its run
 * number and still shows in the panel — because the thing the marker fixes is
 * a stale average, not unwanted data.
 *
 * Its own key rather than a field on {@link RUNS_KEY} for the same reason the
 * clear watermark has one: that key is a bare array four other modules read
 * directly. Its fold is a per-dungeon `Math.max`, so a marker set on one
 * device is not undone by a pull from one that never saw it.
 */
export const AVERAGE_BASELINE_KEY = 'dungeonAverageBaselines';

/**
 * When this device re-derived the runs a mm/dd-vs-dd/mm misread had mangled.
 *
 * The four chat-stamp parsers used to read `[dd/mm hh:mm:ss]` as mm/dd, so on a
 * day-first client every day of 12 or less was taken for a month and a run's
 * two endpoints could land weeks apart — a 14-minute clear stored as 29 days.
 * The parsers are fixed; {@link DungeonTrackerStorage#repairSwappedDateRuns}
 * repairs what they wrote, once, and this key is what stops it running twice.
 *
 * Its own key, like the clear watermark, because {@link RUNS_KEY} is a bare
 * array four other modules read directly. Its fold is `Math.max`, so a pull
 * from a device that never ran the pass cannot un-mark this one and set the
 * repair going again over records that are already right.
 */
export const RUNS_DATE_REPAIR_KEY = 'allRunsDateOrderRepairedAt';

/**
 * Durable replacement copies for the one-time date repair. An older tab can
 * still overwrite allRuns with a snapshot from before repair, or prune that
 * stale snapshot to empty after reading the new tombstones. This independent
 * key lets updated readers recover the replacement in either case. Explicit
 * deletion of the replacement and clear epochs still win and retire its copy.
 * Existing readers ignore the additional key; all existing record shapes stay
 * unchanged. Entries are `{original: {id, at}, replacement: run}`.
 */
export const RUNS_DATE_REPAIR_BACKUPS_KEY = 'allRunsDateOrderRepairBackups';

/**
 * Runs are stored once for the whole account, not once per character.
 *
 * A team run is the same run whichever of your characters was in the party, and
 * the duplicate check that collapses those two sightings into one entry only
 * works if they land in the same list. Partitioning the store per character
 * would turn one run into two.
 *
 * What the store lacked was any record of *who* recorded each run, so a panel
 * could not answer "how am I doing" without also counting the other character's
 * runs. New runs are stamped with the recording character; the panel filters on
 * that stamp. Runs written before the stamp existed fall back to looking for
 * the character's name in the team, which is right for every run they were
 * actually in and merely conservative for solo runs recorded under a name the
 * roster does not carry.
 */

/**
 * How long a deferred save waits for company before it reads, merges and writes.
 *
 * Short enough that a lone run is on disk almost at once, long enough that a
 * chat backfill — which appends dozens of runs in one synchronous sweep —
 * collapses into a single read-merge-write instead of one per run.
 */
export const PERSIST_COALESCE_MS = 250;

// Hardcoded max waves for each dungeon (fallback if maxCount is 0)
const DUNGEON_MAX_WAVES = {
    '/actions/combat/chimerical_den': 50,
    '/actions/combat/sinister_circus': 60,
    '/actions/combat/enchanted_fortress': 65,
    '/actions/combat/pirate_cove': 65,
    '/actions/combat/constellation_temple': 50,
};

/**
 * Whether a stored run belongs to the given character.
 *
 * Pure so the fallback is testable: the stamp decides when it is there, and
 * only a run without one is matched by name against the team.
 *
 * @param {Object} run - A stored run
 * @param {string|null} characterId - The character asking
 * @param {string|null} characterName - Their in-game name, for legacy runs
 * @returns {boolean}
 */
export function runMatchesCharacter(run, characterId, characterName) {
    if (!run) return false;

    if (run.recordedBy) {
        return characterId != null && String(run.recordedBy) === String(characterId);
    }

    // Legacy run: no stamp, so the roster is the only evidence there is
    if (!characterName) return false;
    if (Array.isArray(run.team) && run.team.includes(characterName)) return true;
    if (typeof run.teamKey === 'string' && run.teamKey.split(',').includes(characterName)) return true;
    return false;
}

/**
 * Narrow a run list to one character, or leave it whole.
 *
 * @param {Array<Object>} runs - Stored runs
 * @param {string} filterCharacter - 'mine' or 'all'
 * @param {{id: string|null, name: string|null}} character - Who is asking
 * @returns {Array<Object>} The runs to show
 */
export function filterRunsForCharacter(runs, filterCharacter, character) {
    const list = Array.isArray(runs) ? runs : [];
    if (filterCharacter !== 'mine') return list;
    return list.filter((run) => runMatchesCharacter(run, character?.id ?? null, character?.name ?? null));
}

/**
 * What tells two sightings of the same run apart.
 *
 * A run carries no id, so the team that ran it, when it started and how long it
 * took are its identity — the same triple the duplicate check has always used,
 * here matched exactly because both sides are copies of one written record
 * rather than two independent observations.
 * @param {Object} run - A stored run
 * @returns {string} `teamKey|timestamp|duration`
 */
export function runIdentity(run) {
    return `${run?.teamKey ?? ''}|${run?.timestamp ?? ''}|${run?.duration ?? ''}`;
}

/**
 * The same triple {@link runIdentity} builds, with the timestamp read through
 * the canonical ISO shape every live save writes (`new Date(...).toISOString()`)
 * rather than whatever string the run happens to carry.
 *
 * `runIdentity` is exact-string comparison everywhere it is actually used —
 * the live save's own duplicate check, the sync fold, the tombstone system —
 * and that is correct there because every run reaching those paths was
 * always written in the one canonical shape to begin with, so comparing the
 * raw strings already compares the instants. A JSON backup import breaks
 * that assumption: nothing stops an old export, or one edited by hand, from
 * spelling a real timestamp `2026-01-01T00:00:00Z` instead of the
 * `...:00.000Z` every write here has always produced, and importing it
 * (`DungeonTrackerStorage#importRuns`) alongside the run it already
 * duplicates — spelled canonically because it went through a live save —
 * would call them two different runs on the strength of a formatting
 * difference alone, defeating the very duplicate check the identity exists
 * to serve.
 *
 * Used only for that one comparison, on freshly-read values; nothing is
 * written back through it, `runIdentity` itself is unchanged, and the sync
 * fold — which only ever compares canonically-written runs to begin with —
 * has no reason to use this instead.
 *
 * @param {Object} run - A run, stored or incoming
 * @returns {string} The identity triple, timestamp canonicalized when it can be
 */
export function canonicalRunIdentity(run) {
    const time = runTime(run);
    const timestamp = time === null ? (run?.timestamp ?? '') : new Date(time).toISOString();
    return `${run?.teamKey ?? ''}|${timestamp}|${run?.duration ?? ''}`;
}

/**
 * A tombstone's identity string, with its timestamp segment canonicalized —
 * {@link canonicalRunIdentity} for a run that no longer exists to read fields
 * off directly.
 *
 * A tombstone is only ever `{id, at}`: the identity string `runIdentity` built
 * at the moment of deletion, and that same run's own moment as an epoch
 * (`at`) — kept apart from `id` precisely so a run's own moment could still be
 * compared once nothing else about the run was kept. That epoch is exactly
 * what lets this rebuild the canonical spelling without the original run: the
 * identity's three `|`-joined fields are teamKey, timestamp and duration, in
 * that fixed order and never containing a literal `|` themselves (a player
 * name cannot, and neither can a duration), so splicing `new
 * Date(at).toISOString()` into the middle position reproduces exactly what
 * {@link canonicalRunIdentity} would have built from the original run.
 *
 * @param {string} id - A tombstone's identity string
 * @param {number|null} at - That tombstone's own moment, or null when it could
 *   not be placed in time
 * @returns {string} The identity, timestamp canonicalized when `at` allows it
 */
function canonicalTombstoneIdentity(id, at) {
    if (at === null || !Number.isFinite(at)) return id;
    const parts = id.split('|');
    if (parts.length !== 3) return id;
    return `${parts[0]}|${new Date(at).toISOString()}|${parts[2]}`;
}

/** How far apart two records of one run may say it started. A live run whose opening key count was missed is timed from wave 1. */
export const SAME_RUN_START_MS = 10_000;

/** How far apart they may say it ended. Both ends are the server's stamp for one message, one of them cut to the second. */
export const SAME_RUN_END_MS = 2_000;

/**
 * A team as a comparable value, whatever order its names were written in.
 * @param {*} teamKey - A run's `teamKey`
 * @returns {string|null} The names sorted and joined, or null when the run names no team
 */
function comparableTeam(teamKey) {
    if (typeof teamKey !== 'string' || teamKey.trim() === '') return null;
    return teamKey.split(',').sort().join(',');
}

/**
 * Whether a run ended on a server-stamped party message rather than on a device's own clock.
 *
 * Its start can still be the device's estimate (an opening key count that was missed), which is why
 * {@link isSameRunRecordedTwice} needs both ends: no `validated` record has two device-timed ones.
 *
 * A device clock can be off by a whole run, which would put one run's copy exactly over the next one, so a run
 * timed by it (`validated: false`) is never matched by its times. Nor is a record that does not say.
 * @param {Object} run - A run
 * @returns {boolean}
 */
function isServerTimed(run) {
    return run?.validated === true;
}

/**
 * Whether two values both known are different.
 * @param {*} a
 * @param {*} b
 * @returns {boolean}
 */
function contradicts(a, b) {
    return a != null && b != null && a !== b;
}

/**
 * Whether `other` is the run `stored` already records, timed by another route.
 *
 * {@link runIdentity} answers for two copies of one written record. This answers for two independent recordings
 * (watched live, rebuilt from chat), whose times differ by up to a few seconds. A wrong yes hides a run that
 * really happened and a wrong no only leaves a duplicate, so it says yes only when they cannot be two runs:
 *
 * - the same team, both timed by the server, and nothing known on both sides that differs (dungeon, tier, result);
 * - BOTH ends agree. A team's runs never overlap, so two of them start at least one run length apart. The start
 *   alone is not enough: a record that swallowed two runs shares its start with the first and its end with the
 *   second. The allowance is also at most a quarter of the shorter run, so it cannot span one.
 *
 * A stored run with no dungeon name is not matched to one that has it: a name filled in here would not reach
 * the other devices, whose merge keeps their own copy.
 *
 * @param {Object} stored - The run already held
 * @param {Object} other - The run being added
 * @returns {boolean} True when `other` adds no run
 */
export function isSameRunRecordedTwice(stored, other) {
    // Cheapest first: the times settle nearly every pair, and comparing teams splits and sorts their names
    if (!isServerTimed(stored) || !isServerTimed(other)) return false;
    const [lengthA, lengthB] = [Number(stored.duration), Number(other.duration)];
    if (!(lengthA > 0) || !(lengthB > 0)) return false;
    const [startA, startB] = [runTime(stored), runTime(other)];
    if (startA === null || startB === null) return false;
    const allowance = Math.min(lengthA, lengthB) / 4;
    if (!(Math.abs(startA - startB) < Math.min(SAME_RUN_START_MS, allowance))) return false;
    if (!(Math.abs(startA + lengthA - (startB + lengthB)) < Math.min(SAME_RUN_END_MS, allowance))) return false;

    if (contradicts(stored.tier, other.tier)) return false;
    if (contradicts(stored.dungeonHrid || null, other.dungeonHrid || null)) return false;
    // The hrid settles it where both have one; a name can be in another language
    if (!(stored.dungeonHrid && other.dungeonHrid)) {
        const otherName = other.dungeonName && other.dungeonName !== 'Unknown' ? other.dungeonName : null;
        if (otherName !== null && stored.dungeonName !== otherName) return false;
    }
    const outcome = (run) => (isClearRun(run) ? 'clear' : run.result);
    if (outcome(stored) !== outcome(other)) return false;

    const team = comparableTeam(stored.teamKey);
    return team !== null && team === comparableTeam(other.teamKey);
}

/**
 * One run's copy with what only its other copy knows: the tier, dungeon and wave
 * times a chat-backfilled copy lacks and a live-tracked one holds, the same fill
 * `saveTeamRun` makes when one device sees a run twice. Anything the copy already
 * holds stands.
 *
 * @param {Object} kept - The copy being kept
 * @param {Object} other - The other copy of that run
 * @returns {Object} `kept` itself when the other adds nothing, else a filled copy
 */
function fillMissingRunFields(kept, other) {
    const fill = {};
    if (kept.tier == null && Number.isInteger(other.tier)) fill.tier = other.tier;
    if (!kept.dungeonHrid && other.dungeonHrid) fill.dungeonHrid = other.dungeonHrid;
    if (!kept.waveTimes && Array.isArray(other.waveTimes) && other.waveTimes.length > 0) {
        fill.waveTimes = [...other.waveTimes];
        fill.avgWaveTime = Number.isFinite(other.avgWaveTime) ? other.avgWaveTime : null;
    }
    return Object.keys(fill).length ? { ...kept, ...fill } : kept;
}

/**
 * Fold the stored list into the in-memory one.
 *
 * `allRuns` is one key for the whole account, so two tabs — or two characters
 * in the same party — write the same key. Memory is a snapshot taken when the
 * tab loaded; writing it back whole erases everything the other tab recorded
 * since. Runs are matched on the triple that identifies them (team, timestamp,
 * duration), memory wins on a tie because it may have been amended in place
 * (a tier filled in), though a field only the other copy holds is still taken
 * from it, and anything this session deleted stays deleted rather than being
 * carried back in from a copy written before the delete.
 *
 * @param {Array<Object>} memory - The in-memory list, newest first
 * @param {Array<Object>} stored - What storage holds right now
 * @param {Set<string>|Map<string, *>} [deleted] - Identities removed, by
 *   `has()` alone, so a tombstone map and a bare identity set both serve
 * @returns {Array<Object>} The union, newest first
 */
export function mergeRuns(memory, stored, deleted) {
    const merged = Array.isArray(memory) ? [...memory] : [];
    const seen = new Map(merged.map((run, index) => [runIdentity(run), index]));
    for (const run of Array.isArray(stored) ? stored : []) {
        if (!run) continue;
        const id = runIdentity(run);
        if (seen.has(id)) {
            const index = seen.get(id);
            merged[index] = fillMissingRunFields(merged[index], run);
            continue;
        }
        if (deleted?.has(id)) continue;
        seen.set(id, merged.length);
        merged.push(run);
    }
    const at = (run) => {
        const time = new Date(run?.timestamp).getTime();
        return Number.isFinite(time) ? time : 0;
    };
    // Newest first, as the list has always been; runs with no usable timestamp
    // all score 0 and so keep the order they came in
    merged.sort((a, b) => at(b) - at(a));
    return merged;
}

/**
 * A run's own moment, in epoch milliseconds, or null when it has none usable.
 *
 * Only a run that can be placed in time may be judged against a clear epoch;
 * an unstamped one is kept, because "when was this recorded" is exactly the
 * question the epoch asks and a run that cannot answer it must not be guessed
 * away.
 *
 * @param {Object} run - A stored run
 * @returns {number|null} Epoch milliseconds, or null
 */
export function runTime(run) {
    // `new Date(null)` is the epoch, not an error, so an absent stamp has to be
    // rejected before parsing or every unstamped run would date to 1970
    const stamp = run?.timestamp;
    if (stamp == null || stamp === '') return null;
    const time = new Date(stamp).getTime();
    return Number.isFinite(time) ? time : null;
}

/**
 * Drop the runs a "delete all history" at `clearedAt` was asking to forget.
 *
 * Runs are append-only observations stamped when the run finished, so a run
 * recorded after the clear is stamped after it and survives — which is what
 * makes an epoch the right shape here and per-run tombstones the wrong one:
 * the history is unbounded and the clear names all of it at once.
 *
 * @param {Array<Object>} runs - Stored runs
 * @param {number} clearedAt - Epoch milliseconds, 0 for "never cleared"
 * @param {Object|null} [keep] - The clear-keep record ({@link RUNS_CLEAR_KEEP_KEY}), if the clear spared a run
 * @returns {Array<Object>} The survivors — the same array when nothing went
 */
export function applyClearEpoch(runs, clearedAt, keep = null) {
    const list = Array.isArray(runs) ? runs : [];
    if (!(Number(clearedAt) > 0)) return list;
    // The run the clearing character was fighting: theirs, and stamped near the start recorded with the clear
    const spared = keep && keep.clearedAt === Number(clearedAt) ? keep : null;
    const kept = list.filter((run) => {
        const at = runTime(run);
        if (at === null || at > clearedAt) return true;
        return (
            spared !== null &&
            String(run?.recordedBy ?? '') === spared.characterId &&
            Math.abs(at - spared.start) <= CLEAR_KEEP_WINDOW_MS
        );
    });
    return kept.length === list.length ? list : kept;
}

/**
 * The smallest and largest of a list of numbers, without `Math.min(...list)`.
 *
 * Spreading a list into `Math.min`/`Math.max` passes every element as its own
 * call argument, which blows the engine's argument-count limit (a RangeError,
 * not a graceful answer) once a list gets into roughly six figures — exactly
 * the size a single dungeon+team group's durations can reach with a large
 * JSON backup import folded into years of live history. Assumes `numbers` is
 * non-empty, as every caller here already checks before reaching for a
 * fastest/slowest time.
 *
 * @param {Array<number>} numbers - A non-empty list
 * @returns {{min: number, max: number}}
 */
export function minMaxOf(numbers) {
    let min = Infinity;
    let max = -Infinity;
    for (const value of numbers) {
        if (value < min) min = value;
        if (value > max) max = value;
    }
    return { min, max };
}

/**
 * A tombstone's own moment, or null when the run it names had no usable stamp.
 *
 * @param {*} at - The stored moment
 * @returns {number|null} Epoch milliseconds, or null
 */
function tombstoneTime(at) {
    const time = Number(at);
    return Number.isFinite(time) && time > 0 ? time : null;
}

/**
 * Read any accepted tombstone shape as identity → moment.
 *
 * The stored and downloaded shape is `[{id, at}]`; memory holds a `Map`; a
 * bare identity string is taken as a tombstone with no moment, which is the
 * conservative reading — an entry that cannot be placed in time is never
 * pruned. Anything else is dropped rather than guessed at.
 *
 * @param {*} value - A map, a set, an array of entries, or nothing
 * @returns {Map<string, number|null>} Identity → the run's own moment
 */
export function toTombstoneMap(value) {
    const map = new Map();
    if (!value) return map;
    if (value instanceof Map) {
        for (const [id, at] of value) if (typeof id === 'string' && id) map.set(id, tombstoneTime(at));
        return map;
    }
    const entries = value instanceof Set ? [...value] : Array.isArray(value) ? value : [];
    for (const entry of entries) {
        if (typeof entry === 'string') {
            if (entry) map.set(entry, null);
            continue;
        }
        const id = entry?.id;
        if (typeof id !== 'string' || !id) continue;
        map.set(id, tombstoneTime(entry.at));
    }
    return map;
}

/**
 * The tombstone that stands for one run.
 *
 * @param {Object} run - The run being removed
 * @returns {{id: string, at: number|null}} Its identity and its own moment
 */
export function tombstoneFor(run) {
    return { id: runIdentity(run), at: runTime(run) };
}

/**
 * Fold two tombstone sets: the union, exactly as a clear takes the later epoch.
 *
 * A removal only ever moves forward. A device that has not seen one holds no
 * entry for it, and a whole-key write from that device would be the removal
 * coming undone — the same shape {@link mergeClearEpochs} exists to prevent,
 * one run at a time instead of all of them at once.
 *
 * Two sides that both name a run agree about its moment, because the identity
 * carries the timestamp the moment is parsed from; the tie-break is only for a
 * payload that disagrees with itself, and it is symmetric — a placeable moment
 * beats an unplaceable one, and the earlier of two beats the later — so the
 * fold reads the same in both directions. The output is sorted by identity for
 * the same reason.
 *
 * @param {*} local - This device's tombstones
 * @param {*} incoming - The downloaded tombstones
 * @returns {Array<{id: string, at: number|null}>} The union
 */
export function mergeDeletedRuns(local, incoming) {
    const out = new Map();
    for (const side of [local, incoming]) {
        for (const [id, at] of toTombstoneMap(side)) {
            if (!out.has(id)) {
                out.set(id, at);
                continue;
            }
            const held = out.get(id);
            if (held === null) out.set(id, at);
            else if (at !== null && at < held) out.set(id, at);
        }
    }
    return [...out.keys()].sort().map((id) => ({ id, at: out.get(id) }));
}

/**
 * Union durable date-repair copies without dropping fields on the same run.
 * Different replacement identities are retained rather than guessing away data.
 * @param {*} local - Existing backup entries
 * @param {*} incoming - Downloaded or newly created entries
 * @returns {Array<{original: {id: string, at: number|null}, replacement: Object}>} Backup entries
 */
export function mergeRunRepairBackups(local, incoming) {
    const entries = new Map();
    for (const list of [local, incoming]) {
        for (const entry of Array.isArray(list) ? list : []) {
            const original = toTombstoneMap([entry?.original]);
            const replacement = entry?.replacement;
            if (original.size !== 1 || runTime(replacement) === null || !(Number(replacement?.duration) > 0)) continue;
            const [[id, at]] = original;
            const replacementId = runIdentity(replacement);
            if (id === replacementId) continue;
            const key = `${id}\n${replacementId}`;
            const previous = entries.get(key);
            entries.set(key, {
                original: { id, at },
                replacement: previous ? fillMissingRunFields(previous.replacement, replacement) : { ...replacement },
            });
        }
    }
    return [...entries.keys()].sort().map((key) => entries.get(key));
}

/**
 * Drop the tombstones a "delete all history" at `clearedAt` has superseded.
 *
 * This is what bounds the set. A clear drops every run stamped at or before
 * its epoch wherever that run comes from, so a tombstone for such a run can
 * never decide anything again — {@link applyClearEpoch} would have dropped it
 * anyway. A tombstone whose run cannot be placed in time is kept for as long
 * as the run it names could come back, which is forever: the epoch is exactly
 * the question an unstamped run cannot answer, and {@link applyClearEpoch}
 * keeps such a run for the same reason.
 *
 * @param {*} deleted - The tombstones
 * @param {number} clearedAt - Epoch milliseconds, 0 for "never cleared"
 * @param {Object|null} [keep] - The clear-keep record: tombstones of the run it spares are not pruned
 * @returns {Array<{id: string, at: number|null}>} The survivors
 */
export function pruneTombstones(deleted, clearedAt, keep = null) {
    const epoch = Number(clearedAt) || 0;
    const entries = [...toTombstoneMap(deleted)].map(([id, at]) => ({ id, at }));
    if (!(epoch > 0)) return entries;
    // A run the clear spared is admitted by the exception, so deleting it must outlive the epoch too. The
    // tombstone has no character, so any removal inside the window is kept: a spare tombstone is harmless
    const spared = keep && keep.clearedAt === epoch ? keep : null;
    return entries.filter(
        (entry) =>
            entry.at === null ||
            entry.at > epoch ||
            (spared !== null && Math.abs(entry.at - spared.start) <= CLEAR_KEEP_WINDOW_MS)
    );
}

/**
 * Drop the runs a tombstone names.
 *
 * The counterpart of {@link applyClearEpoch} for single removals, and applied
 * in the same three places: on the way in from storage, to the stored side of
 * every merging write, and to the fold a pull uses.
 *
 * @param {Array<Object>} runs - Stored runs
 * @param {*} deleted - The tombstones
 * @returns {Array<Object>} The survivors — the same array when nothing went
 */
export function applyTombstones(runs, deleted) {
    const list = Array.isArray(runs) ? runs : [];
    const map = toTombstoneMap(deleted);
    if (map.size === 0) return list;
    const kept = list.filter((run) => !map.has(runIdentity(run)));
    return kept.length === list.length ? list : kept;
}

/**
 * Fold a downloaded run history into this device's, for a sync pull.
 *
 * The history is a set of observations — each device sees the runs its own
 * party did — so the only fold that cannot lose data is a union by run
 * identity. Two devices that watched different runs end up with both sets;
 * neither is "newer" than the other in any sense a whole-key write could use.
 *
 * The local copy wins an identity clash because it is the one that may have
 * been amended in place (a tier filled in from a chat annotation), the same
 * reason {@link mergeRuns} prefers memory.
 *
 * A union alone, though, is a union with the runs this device *removed*: a
 * peer that never saw a deletion still holds the run, and pushes it back. So
 * the tombstones are folded in too, and applied to both sides — the incoming
 * one because it may be carrying a run we deleted, the local one because it
 * may be carrying a run the peer deleted and we have not dropped yet.
 *
 * The clear epoch is applied the same way, as every write already applies it:
 * without it a copy uploaded before "delete all history" handed every cleared
 * run back on each exchange, the load dropped them again, and a single device
 * read its own earlier upload as news every cycle. The epoch is a fixed stamp,
 * not this device's clock, so a copy already folded by it folds to itself.
 *
 * @param {Array<Object>} local - This device's runs
 * @param {Array<Object>} incoming - The downloaded runs
 * @param {*} [deleted] - The tombstones, as this device knows them
 * @param {number} [clearedAt] - The clear epoch, 0 for "never cleared"
 * @param {Object|null} [keep] - The clear-keep record, if the clear spared a run
 * @returns {Array<Object>} The union, newest first
 */
export function mergeRunHistories(local, incoming, deleted, clearedAt = 0, keep = null) {
    const tombstones = toTombstoneMap(deleted);
    const merged = mergeRuns(Array.isArray(local) ? local : [], Array.isArray(incoming) ? incoming : [], tombstones);
    return applyTombstones(applyClearEpoch(merged, clearedAt, keep), tombstones);
}

/**
 * Fold two tombstone sets for a sync exchange, by the rules every write applies.
 *
 * {@link mergeDeletedRuns} is the bare union; a write also drops the
 * tombstones a clear has superseded ({@link pruneTombstones}). Without that,
 * the copy this device uploaded before "delete all history" handed every
 * pre-clear tombstone back on each exchange and the next write pruned it again.
 *
 * Tombstones for runs recorded again since their removal are deliberately not
 * dropped here: the fold cannot tell this device's own earlier upload from a
 * peer that saw the removal, and a tombstone someone still holds beats a
 * re-observation of the same run (see the `_revived` note in the constructor).
 *
 * @param {*} local - This device's tombstones
 * @param {*} incoming - The downloaded tombstones
 * @param {number} [clearedAt] - The clear epoch, 0 for "never cleared"
 * @param {Object|null} [keep] - The clear-keep record, so the spared run's tombstone survives
 * @returns {Array<{id: string, at: number|null}>} The folded set, sorted by identity
 */
export function mergeDeletedRunsForSync(local, incoming, clearedAt = 0, keep = null) {
    return pruneTombstones(mergeDeletedRuns(local, incoming), clearedAt, keep);
}

/**
 * Fold two clear epochs: the later clear stands.
 *
 * A clear is a fact that only ever moves forward, and taking the max is what
 * stops a pull from a device that has not seen the clear from un-clearing the
 * device that has.
 *
 * @param {*} local - This device's epoch
 * @param {*} incoming - The downloaded epoch
 * @returns {number} The later of the two, an epoch further ahead of the server's clock than the tolerance
 *   standing as that clock, 0 when neither is usable
 */
export function mergeClearEpochs(local, incoming) {
    const now = serverNow();
    return Math.max(clampEpoch(local, now), clampEpoch(incoming, now));
}

/** The plain forward-only fold, for a stamp that is only ever tested for being set */
function maxEpoch(local, incoming) {
    return Math.max(Number(local) || 0, Number(incoming) || 0);
}

/** Where the far-future epochs already clamped are kept: device-local (the `toolasha_local_` prefix never syncs) */
export const EPOCH_CLAMP_KEY = 'toolasha_local_dungeonClearEpochClamps';

/** How many clamped epochs are remembered; the newest stay */
export const EPOCH_CLAMP_CAP = 8;

/** Raw far-future epoch to the instant it was first clamped to */
const epochClamps = new Map();

/** Whether the remembered clamps have been read (or could not be); until then no clamp is made or kept */
let clampsLoaded = false;
let clampsLoading = null;

/**
 * Load the remembered clamps from this device, once per page. Started at module load so a sync pull right
 * after a reload does not fold before it lands; what is stored wins over anything held in memory.
 * @returns {Promise<void>}
 */
export function loadEpochClamps() {
    if (clampsLoading) return clampsLoading;
    clampsLoading = (async () => {
        try {
            // Before storage is initialized `get` answers its default, which would pass for "nothing remembered"
            // and let a known far-future epoch be clamped afresh; `tryGet` says it could not read instead
            let stored = null;
            if (typeof storage.tryGet === 'function') {
                const probe = await storage.tryGet(EPOCH_CLAMP_KEY, 'settings');
                // Unreadable: stay unloaded (far-future epochs are held back, the safe side) and read again later
                if (probe === null) {
                    clampsLoading = null;
                    return;
                }
                stored = probe.found ? probe.value : null;
            } else {
                stored = await storage.get(EPOCH_CLAMP_KEY, 'settings', null);
            }
            if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
                for (const [raw, clamped] of Object.entries(stored)) {
                    if (Number(clamped) > 0) epochClamps.set(Number(raw), Number(clamped));
                }
            }
            clampsLoaded = true;
        } catch (error) {
            console.warn('[DungeonTrackerStorage] Could not read the remembered epoch clamps:', error);
            clampsLoading = null;
        }
    })();
    return clampsLoading;
}

/**
 * Forget the in-memory clamps (tests); `loaded: false` puts them in the state before the stored ones are read.
 * @param {{loaded?: boolean}} [options]
 */
export function resetEpochClamps({ loaded = true } = {}) {
    epochClamps.clear();
    clampsLoaded = loaded;
    clampsLoading = loaded ? Promise.resolve() : null;
}

/**
 * Remember what a far-future epoch was clamped to, so the same epoch is always the same instant.
 * @param {number} raw - The epoch as downloaded
 * @param {number} clamped - The server clock when it was first seen
 */
function rememberClamp(raw, clamped) {
    epochClamps.set(raw, clamped);
    while (epochClamps.size > EPOCH_CLAMP_CAP) epochClamps.delete(epochClamps.keys().next().value);
    const snapshot = Object.fromEntries(epochClamps);
    Promise.resolve()
        .then(() => storage.set(EPOCH_CLAMP_KEY, snapshot, 'settings'))
        .catch((error) => console.warn('[DungeonTrackerStorage] Could not keep the epoch clamp:', error));
}

/**
 * An epoch no further ahead of the server's clock than {@link BASELINE_FUTURE_TOLERANCE_MS}, else the
 * clock itself. A Clear History stamped by a device whose clock ran fast would otherwise drop every run
 * recorded on a correct clock until that time arrived; the later-wins fold could never lower it.
 * @param {*} value - A stored or downloaded epoch
 * @param {number} now - The server's clock
 * @returns {number} The epoch, 0 when unusable
 */
function clampEpoch(value, now) {
    const epoch = Number(value) || 0;
    // Once clamped, always the same instant: re-clamping to a later "now" on every fold would walk the epoch
    // forward over runs recorded since, and so would believing the raw value once its time had passed
    const seen = epochClamps.get(epoch);
    if (seen !== undefined) return seen;
    // Until the server's time is known the clock cannot be told from the stamp, so nothing is lowered
    if (clockOffsetMs() === null || epoch <= now + BASELINE_FUTURE_TOLERANCE_MS) return epoch;
    // A clamp made before the stored ones are read could differ from the one already kept (and overwrite it):
    // this fold leaves the epoch out, and the next one, after the load, takes it
    if (!clampsLoaded) {
        loadEpochClamps();
        return 0;
    }
    rememberClamp(epoch, now);
    return now;
}

/**
 * How far ahead of this device's clock a marker may still be believed.
 *
 * A marker is always stamped `Date.now()` on the device that sets it, so one
 * arriving from ahead of us is clock skew between devices, and a few minutes
 * of that is ordinary. Beyond it the stamp describes no run that has happened
 * anywhere, and taking it at face value would be unrecoverable: the fold keeps
 * the later marker, so a device set a year fast would blank that dungeon's
 * average for a year and no press of "start the average here" on a correct
 * clock could lower it again.
 */
export const BASELINE_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Whether one baseline stamp is a fact about runs rather than clock skew.
 *
 * @param {number} stamp - Epoch milliseconds
 * @param {number} horizon - The furthest future stamp still believed
 * @returns {boolean}
 */
function isUsableBaseline(stamp, horizon) {
    return stamp > 0 && (!Number.isFinite(horizon) || stamp <= horizon);
}

/**
 * Fold two baseline maps: per dungeon, the later marker stands.
 *
 * The same forward-only argument {@link mergeClearEpochs} makes, one entry at
 * a time — a device that has never seen a marker holds no entry (or an older
 * one) for that dungeon, and a whole-key write from it would put the stale
 * average straight back. Keys neither side shares are carried through, so two
 * devices marking different dungeons keep both marks.
 *
 * @param {*} local - This device's map
 * @param {*} incoming - The downloaded map
 * @returns {Record<string, number>} The per-key maximum
 */
export function mergeAverageBaselines(local, incoming, now = serverNow()) {
    const out = {};
    const horizon = Number(now) + BASELINE_FUTURE_TOLERANCE_MS;
    for (const side of [local, incoming]) {
        // An array is not a baseline map — its indices would fold in as
        // dungeon names — so a value of the wrong shape is dropped, not read
        if (!side || typeof side !== 'object' || Array.isArray(side)) continue;
        for (const [key, at] of Object.entries(side)) {
            const stamp = Number(at) || 0;
            if (!isUsableBaseline(stamp, horizon)) continue;
            if (stamp > (out[key] || 0)) out[key] = stamp;
        }
    }
    return out;
}

/**
 * The same instant with its month and day read the other way round.
 *
 * A stamp misread in the wrong field order produced a date whose month is the
 * true day and whose day is the true month; putting them back is the whole
 * repair. Only defined when both fields are 12 or less — a field over 12 could
 * only ever have been a day, so the digits already overruled the locale and
 * that endpoint was parsed correctly in the first place. The year and the
 * time-of-day are untouched: the misread never involved them.
 *
 * @param {Date} date - The date as it was stored
 * @returns {Date|null} The swapped date, or null when no swap is defined
 */
export function swapMonthDay(date) {
    if (!(date instanceof Date)) return null;
    const time = date.getTime();
    if (!Number.isFinite(time)) return null;
    const month = date.getMonth() + 1;
    const day = date.getDate();
    if (month > 12 || day > 12) return null;
    return new Date(
        date.getFullYear(),
        day - 1,
        month,
        date.getHours(),
        date.getMinutes(),
        date.getSeconds(),
        date.getMilliseconds()
    );
}

/**
 * What a run misread in the wrong date field order should have said.
 *
 * The raw chat text is long gone, so the repair is arithmetic on the record
 * itself. Both of a run's endpoints went through the one parser, so both were
 * misread the same way: the end is `timestamp + duration`, and swapping the
 * two endpoints back gives the duration that was actually observed.
 *
 * Three things all have to hold before a record is touched, and a record that
 * fails any of them is returned as unrepairable rather than rewritten:
 *
 * 1. its stored duration is implausible — a plausible run was never misread in
 *    a way that mattered, and re-deriving it would be inventing a change;
 * 2. both endpoints are swappable (see {@link swapMonthDay});
 * 3. the re-derived duration is itself plausible.
 *
 * "Plausible" is the recovery bound the pace module already reasons with —
 * `RECOVERY_FALLBACK_MAX_MS`, 45 minutes — chosen over the history-derived
 * `plausibleMaxRunMs` deliberately: that bound is a median of the very records
 * being repaired, so a history full of month-long runs would vouch for them.
 *
 * @param {Object} run - A stored run
 * @param {number} [maxRunMs] - The longest a run may plausibly have taken
 * @returns {{timestamp: string, duration: number}|null} The repaired fields, or
 *   null when this record must be left exactly as it is
 */
export function rederiveSwappedRun(run, maxRunMs = RECOVERY_FALLBACK_MAX_MS) {
    const duration = Number(run?.duration);
    if (!Number.isFinite(duration)) return null;
    if (isPlausibleDuration(duration, maxRunMs)) return null;

    const start = runTime(run);
    if (start === null) return null;

    const trueStart = swapMonthDay(new Date(start));
    const trueEnd = swapMonthDay(new Date(start + duration));
    if (!trueStart || !trueEnd) return null;

    const trueDuration = trueEnd.getTime() - trueStart.getTime();
    if (!isPlausibleDuration(trueDuration, maxRunMs)) return null;

    return { timestamp: trueStart.toISOString(), duration: trueDuration };
}

/**
 * Whether a duration is one a dungeon run could have taken.
 *
 * @param {number} duration - Milliseconds, as every stored duration is
 * @param {number} maxRunMs - The longest a run may plausibly have taken
 * @returns {boolean}
 */
function isPlausibleDuration(duration, maxRunMs) {
    return Number.isFinite(duration) && duration > 0 && duration <= maxRunMs;
}

/**
 * The character the panel is currently speaking for.
 * @returns {{id: string|null, name: string|null}}
 */
export function currentCharacter() {
    return {
        id: dataManager.getCurrentCharacterId?.() ?? null,
        name: dataManager.getCurrentCharacterName?.() ?? null,
    };
}

/**
 * The characters of this account that have been played on it, as the settings roster lists them.
 *
 * @returns {Promise<Array<{id: string, name: string}>|null>} Null when the roster could not be read or is empty:
 *   a run recorded by one of the account's characters then cannot be told from a friend's
 */
async function accountCharacters() {
    try {
        const roster = await config.getKnownCharacters();
        return Array.isArray(roster) && roster.length > 0 ? roster : null;
    } catch (error) {
        console.warn('[DungeonTrackerStorage] Could not read the known characters:', error);
        return null;
    }
}

class DungeonTrackerStorage {
    constructor() {
        this.unifiedStoreName = RUNS_STORE; // Unified storage for all runs

        /**
         * The stored list, newest first, once it has been read.
         *
         * Every run used to be saved by reading the whole list back from
         * IndexedDB, scanning it for a duplicate and writing it back, and every
         * panel refresh read it again; with a few hundred runs kept that was
         * most of the store's traffic. Memory is the truth between writes now:
         * every read and write goes through here, so the list is read once per
         * session and written only when it changes.
         */
        this._runs = null;
        this._cacheGeneration = 0;
        this._repairing = null;
        this._runsDirty = false;
        /** The read in flight, so concurrent callers share one instead of each indexing its own copy */
        this._loading = null;
        /** teamKey → that team's runs (the same objects), for the duplicate check */
        this._byTeam = new Map();
        /**
         * The runs removed, identity → the removed run's own moment, so a
         * merge cannot resurrect them from a copy of the list written before
         * the delete landed. Persisted at {@link RUNS_DELETED_KEY} and synced,
         * because a *peer's* copy written before the delete is the one this
         * device cannot otherwise tell from a run it has simply never seen.
         */
        this._deleted = new Map();
        // Only explicit UI removals may follow a repaired identity. A repair's
        // own tombstone, or an automatic scrub of the old invalid run, must
        // never erase its good replacement. Sequence tokens distinguish older
        // revivals and requests from new ones made while a write commits.
        this._manualDeletions = new Map();
        this._mutationSequence = 0;
        /**
         * Identities recorded again since a removal, so the fold that unions
         * the stored and downloaded tombstones in does not put the removal
         * back under this session's feet.
         *
         * Session-local on purpose. The revival is written out by dropping the
         * tombstone, which is all a reload needs; what it cannot outlive is a
         * *peer* that still holds the tombstone, and that is the right way
         * round. An identical identity is the same run seen again — a chat
         * backfill re-reading it — rather than a new one, because a genuine
         * re-run is stamped at its own moment and carries its own identity. A
         * deletion the user made must survive a backfill re-observing the run,
         * or no delete would ever stick.
         */
        this._revived = new Map();
        /** Whether the tombstones have changed since they were last written */
        this._deletedDirty = false;
        /** One read-merge-write at a time; two interleaved would each miss the other */
        this._persistChain = null;
        /** A deferred merge-and-write is armed, to tell a burst from a lone run */
        this._pendingTimer = null;
        /**
         * The clear epoch as last read or written, in epoch milliseconds.
         *
         * Held so every merging write can re-apply it: a sync pull unions the
         * downloaded history into the stored key, and the runs a clear already
         * forgot are exactly what a peer that never saw the clear sends back.
         */
        this._clearedAt = 0;
        /** The clear-keep record ({@link RUNS_CLEAR_KEEP_KEY}) as last read or written, or null */
        this._clearKeep = null;
        /**
         * The average-baseline map as last read or written, or null until a
         * read has succeeded. A failed read must not cache an empty map: that
         * would read as "no dungeon has a marker" for the rest of the session.
         */
        this._averageBaselines = null;

        this._watchForTheEnd();
    }

    /**
     * Make the coalescing window survive the page going away.
     *
     * For the 250 ms a deferred save is armed, the run exists only in this
     * object: nothing has reached the store, so `storage.flushAll()` — which
     * the switch path and the store's own unload handling call — has nothing
     * of ours to drain. A tab closed, hidden or switched inside that window
     * lost the run outright. The pre-teardown listener opens our atomic write
     * before storage closes; other lifecycle flushes also retry failed saves.
     *
     * `pagehide` is the reliable one on mobile Safari, `beforeunload`
     * elsewhere, and `visibilitychange` catches a tab that is backgrounded and
     * then discarded without either firing. All three run the same idempotent
     * flush, so firing two of them costs one no-op.
     * @private
     */
    _watchForTheEnd() {
        const flush = () => {
            this.flushPendingSave();
        };

        storage.onBeforeTeardown?.(() => {
            if (!this._runsDirty && this._pendingTimer === null) return;
            if (this._pendingTimer !== null) {
                clearTimeout(this._pendingTimer);
                this._pendingTimer = null;
            }
            // Open NOW, before storage closes. IndexedDB serializes this after
            // any already-open transaction, so no promise continuation needs
            // to open a new transaction on a close-pending connection.
            this._persistNow(true, true);
        });

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('pagehide', flush);
            window.addEventListener('beforeunload', flush);
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'hidden') flush();
            });
        }

        // The switch tears the old character's features down; a run recorded in
        // the last quarter-second belongs to the character leaving, and this is
        // the last moment it can be written under them
        if (typeof dataManager?.on === 'function') dataManager.on('character_switching', flush);
    }

    /**
     * The stored list, read on first use and held afterwards.
     *
     * A read that could not be made is not an empty history: the list stays
     * unloaded, this call answers empty, and a save will not write over
     * whatever is stored until a read has succeeded.
     * @returns {Promise<Array<Object>|null>} The live list, or null when storage could not be read
     * @private
     */
    async _loadRuns() {
        // Do not combine a pre-repair run read with post-repair tombstones.
        if (this._repairing) await this._repairing;
        if (this._runs) return this._runs;
        // Only the *result* used to be memoised, not the read itself. Several
        // consumers ask for the history as their panels come up, so on a cold
        // session two or more reads of the same key ran at once and each one
        // `_index`ed its own copy of the stored list on arrival — including the
        // ones that arrived after a caller had already changed memory. The
        // outlier scrub is the loser: it runs at chat-annotation init, drops
        // the outliers from memory and asks for a merging write, and a read
        // still in flight puts them straight back, where `mergeRuns` keeps
        // them — `_deleted` only filters the *stored* side.
        if (this._loading) return this._loading;

        const read = (async () => {
            try {
                await loadEpochClamps();
                // One readonly transaction for the four related records: at startup every separate
                // transaction queued behind every other feature's. `tryGetMany` is all or nothing, so any
                // unreadable key leaves the list unloaded, as the one-by-one reads did. Recovery must see
                // removal evidence too; an unreadable set is not permission to restore a backup the user
                // may have deleted.
                const probes = await storage.tryGetMany(
                    [RUNS_KEY, RUNS_CLEARED_KEY, RUNS_DELETED_KEY, RUNS_DATE_REPAIR_BACKUPS_KEY, RUNS_CLEAR_KEEP_KEY],
                    this.unifiedStoreName
                );
                const probe = probes?.get(RUNS_KEY);
                const clearedProbe = probes?.get(RUNS_CLEARED_KEY);
                const deletedProbe = probes?.get(RUNS_DELETED_KEY);
                const backupsProbe = probes?.get(RUNS_DATE_REPAIR_BACKUPS_KEY);
                if (!probe || !clearedProbe || !deletedProbe || !backupsProbe) {
                    console.warn('[DungeonTrackerStorage] Run history could not be read');
                    return null;
                }
                if (this._loading !== read) return null;
                const stored = {
                    [RUNS_KEY]: probe.value,
                    [RUNS_CLEARED_KEY]: clearedProbe.value,
                    [RUNS_DELETED_KEY]: deletedProbe.value,
                    [RUNS_DATE_REPAIR_BACKUPS_KEY]: backupsProbe.value,
                    // Optional: a store from before the key existed simply has none
                    [RUNS_CLEAR_KEEP_KEY]: probes.get(RUNS_CLEAR_KEEP_KEY)?.value ?? null,
                };
                // Preserve the loaded list's existing shape (including legacy
                // duplicates); only repaired identities are deduplicated by the
                // repair itself. The fold below adds any missing backup copies.
                this._index(Array.isArray(probe.value) ? probe.value : []);
                this._adoptCommittedRuns(stored);
                // Both pruning and recovery fold again inside the write's own
                // transaction. A newer clear/delete or another tab's append
                // wins over any stale part of the initial read above.
                if (this._runsDirty || this._deletedDirty) await this._persistReplace();
                return this._runs;
            } finally {
                if (this._loading === read) this._loading = null;
            }
        })();
        this._loading = read;
        return read;
    }

    /**
     * Record that a run was removed, so no copy of the list can bring it back.
     * @param {Object} run - The run going away
     * @private
     */
    _tombstone(run) {
        const { id, at } = tombstoneFor(run);
        this._revived.delete(id);
        this._deleted.set(id, at);
        this._deletedDirty = true;
    }

    /**
     * Record that a removed run was recorded again, and is wanted again.
     * @param {Object} run - The run as newly recorded
     * @private
     */
    _revive(run) {
        const id = runIdentity(run);
        // The overwhelmingly common case is a run that was never removed, and
        // it must not cost a tombstone write — a backfill appends dozens
        if (!this._deleted.has(id)) return;
        this._deleted.delete(id);
        this._revived.set(id, ++this._mutationSequence);
        this._deletedDirty = true;
    }

    /**
     * Fold this session into a coherent stored snapshot, without changing memory.
     * Both sides obey the latest clear and tombstones, including a repair another
     * tab committed after this session loaded the original history.
     * @param {Record<string, *>} stored - Related keys from one transaction
     * @param {Map<string, number>} [manualDeletions] - Explicit removals captured by the committing write
     * @returns {{runs: Array, deleted: Map, clearedAt: number, backups: Array, manualDeleted: Map}} Folded state
     * @private
     */
    _mergeStoredRunState(stored, manualDeletions = this._manualDeletions) {
        const clearedAt = mergeClearEpochs(stored[RUNS_CLEARED_KEY], this._clearedAt);
        const keep = mergeClearKeeps(stored[RUNS_CLEAR_KEEP_KEY], this._clearKeep);
        const deleted = toTombstoneMap(
            pruneTombstones(mergeDeletedRuns(stored[RUNS_DELETED_KEY], this._deleted), clearedAt, keep).filter(
                (entry) => !this._revived.has(entry.id)
            )
        );
        const backups = mergeRunRepairBackups(stored[RUNS_DATE_REPAIR_BACKUPS_KEY], null);
        const manualDeleted = new Map();
        for (const { original, replacement } of backups) {
            if (original.at === null || original.at > clearedAt) deleted.set(original.id, original.at);
            // Another updated tab may still display the original identity.
            // Its manual delete follows this transaction's durable mapping,
            // even if the run vanished from its cache while the UI was open.
            const replacementId = runIdentity(replacement);
            if ((manualDeletions.get(original.id) || 0) > (this._revived.get(replacementId) || 0)) {
                const replacementAt = runTime(replacement);
                if (replacementAt > clearedAt) {
                    deleted.set(replacementId, replacementAt);
                    manualDeleted.set(replacementId, replacementAt);
                }
            }
        }
        const retained = backups.filter(
            ({ original, replacement }) =>
                !deleted.has(runIdentity(replacement)) &&
                !(clearedAt > 0 && original.at !== null && original.at <= clearedAt) &&
                applyClearEpoch([replacement], clearedAt, keep).length > 0
        );
        const visible = (runs) => applyTombstones(applyClearEpoch(runs, clearedAt, keep), deleted);
        const runs = mergeRuns(visible(this._runs), visible(stored[RUNS_KEY]));
        const current = new Map(runs.map((run) => [runIdentity(run), run]));
        // A later sighting can fill the tier/dungeon/wave fields the original
        // chat record lacked. Keep that enrichment in the recovery copy too.
        const refreshed = retained.map((entry) => {
            const latest = current.get(runIdentity(entry.replacement));
            return latest ? { ...entry, replacement: fillMissingRunFields(entry.replacement, latest) } : entry;
        });
        return {
            runs: mergeRuns(runs, visible(refreshed.map((entry) => entry.replacement))),
            deleted,
            clearedAt,
            keep,
            backups: refreshed,
            manualDeleted,
        };
    }

    /**
     * Keys that must land together to preserve a folded history.
     * @param {Record<string, *>} stored - Current transactional snapshot
     * @param {Object} state - Output of `_mergeStoredRunState`
     * @param {boolean} [writeRuns] - An ordinary save explicitly requested the run write
     * @returns {Record<string, *>} Changed keys
     * @private
     */
    _entriesForRunState(stored, state, writeRuns = false) {
        // Both ordinary saves and repair re-entry can retire the mapping.
        // Remember resolved manual intent before either writes, just as
        // deleteRun records a direct tombstone before persistence. On abort or
        // timeout it must remain retryable even if a late commit retires the
        // backup. The fold already rejected intent older than a revival.
        for (const [identity, at] of state.manualDeleted) {
            this._revived.delete(identity);
            this._deleted.set(identity, at);
            this._deletedDirty = true;
        }
        const entries = {};
        if (writeRuns || JSON.stringify(state.runs) !== JSON.stringify(stored[RUNS_KEY] || [])) {
            entries[RUNS_KEY] = state.runs;
        }
        const deleted = mergeDeletedRuns(state.deleted, null);
        if (this._deletedDirty || JSON.stringify(deleted) !== JSON.stringify(stored[RUNS_DELETED_KEY] || [])) {
            entries[RUNS_DELETED_KEY] = deleted;
        }
        if (JSON.stringify(state.backups) !== JSON.stringify(stored[RUNS_DATE_REPAIR_BACKUPS_KEY] || [])) {
            entries[RUNS_DATE_REPAIR_BACKUPS_KEY] = state.backups;
        }
        if (state.clearedAt !== (Number(stored[RUNS_CLEARED_KEY]) || 0)) entries[RUNS_CLEARED_KEY] = state.clearedAt;
        if (
            state.keep &&
            JSON.stringify(state.keep) !== JSON.stringify(normalizeClearKeep(stored[RUNS_CLEAR_KEEP_KEY]))
        ) {
            entries[RUNS_CLEAR_KEEP_KEY] = state.keep;
        }
        return entries;
    }

    /**
     * Publish committed state while retaining local changes made during commit.
     * @param {Record<string, *>} stored - The committed related keys
     * @private
     */
    _adoptCommittedRuns(stored) {
        const state = this._mergeStoredRunState(stored);
        this._clearedAt = state.clearedAt;
        this._clearKeep = state.keep;
        this._deleted = state.deleted;
        this._deletedDirty =
            JSON.stringify(mergeDeletedRuns(state.deleted, null)) !==
            JSON.stringify(mergeDeletedRuns(stored[RUNS_DELETED_KEY], null));
        this._index(state.runs);
        this._runsDirty =
            JSON.stringify(state.runs) !== JSON.stringify(stored[RUNS_KEY] || []) ||
            JSON.stringify(state.backups) !== JSON.stringify(stored[RUNS_DATE_REPAIR_BACKUPS_KEY] || []);
    }

    /**
     * Take a list as the in-memory truth and rebuild the per-team index.
     * @param {Array<Object>} runs - Runs, newest first
     * @private
     */
    _index(runs) {
        this._runs = runs;
        this._byTeam = new Map();
        for (const run of runs) this._indexRun(run);
    }

    /**
     * @param {Object} run - A run now in the list
     * @private
     */
    _indexRun(run) {
        if (!run || typeof run.teamKey !== 'string') return;
        const list = this._byTeam.get(run.teamKey);
        if (list) list.push(run);
        else this._byTeam.set(run.teamKey, [run]);
    }

    /**
     * Write the in-memory list out, folding in whatever storage holds now.
     *
     * `allRuns` is a single account-wide key, so a second tab (or a second
     * character in the same party) writes it too. Taking memory for the whole
     * truth threw those runs away on the next save; the list is re-read and
     * merged with its removal/repair evidence in one transaction (see
     * {@link mergeRuns}), so another tab cannot land between read and write.
     *
     * A read that could not be made skips the write rather than overwriting
     * with a copy that may be missing runs — the same rule the load follows.
     * The merge is what costs: a transaction plus a full sort of the history per
     * call. A chat backfill appends runs one at a time and asked for a save
     * after each, so N recovered runs paid for N reads and N sorts of a list
     * that was growing as it went. A deferred save is *coalesced* instead —
     * the first one arms a short timer and every save asked for while it is
     * armed does nothing, so the burst produces one read-merge-write with all
     * of the runs already in memory. An immediate save (a delete, a scrub)
     * still runs at once, and takes the armed one with it.
     *
     * @param {boolean} immediate - Skip the owner's coalescing window
     * @returns {Promise<boolean>} Whether the write was issued — a deferred save
     *   answers true as soon as it is armed, since awaiting the timer would
     *   stall an append loop by the coalescing window on every run
     * @private
     */
    async _persist(immediate) {
        this._runsDirty = true;
        if (!immediate) {
            if (this._pendingTimer === null) {
                this._pendingTimer = setTimeout(() => {
                    this._pendingTimer = null;
                    this._persistNow(false);
                }, PERSIST_COALESCE_MS);
            }
            return true;
        }

        if (this._pendingTimer !== null) {
            clearTimeout(this._pendingTimer);
            this._pendingTimer = null;
        }
        return this._persistNow(true);
    }

    /**
     * Read the stored list, merge memory into it and write it back, now.
     * @param {boolean} _immediate - The owner's coalescing window has already been handled
     * @param {boolean} [beforeTeardown] - Open synchronously before core storage closes
     * @returns {Promise<boolean>} Whether the write was issued
     * @private
     */
    _persistNow(_immediate, beforeTeardown = false) {
        this._runsDirty = true;
        const generation = this._cacheGeneration;
        const run = async () => {
            if (generation !== this._cacheGeneration) return false;
            let appliedManualDeletions;
            const result = await storage.updateMany(
                this.unifiedStoreName,
                [RUNS_KEY, RUNS_DELETED_KEY, RUNS_CLEARED_KEY, RUNS_CLEAR_KEEP_KEY, RUNS_DATE_REPAIR_BACKUPS_KEY],
                (stored) => {
                    if (generation !== this._cacheGeneration) throw new Error('Run history was reset');
                    appliedManualDeletions = new Map(this._manualDeletions);
                    const state = this._mergeStoredRunState(stored, appliedManualDeletions);
                    return this._entriesForRunState(stored, state, true);
                }
            );
            if (!result) return false;
            if (generation !== this._cacheGeneration) return false;
            for (const [identity, token] of appliedManualDeletions) {
                if (this._manualDeletions.get(identity) === token) this._manualDeletions.delete(identity);
            }
            this._adoptCommittedRuns(result.values);
            return true;
        };
        const pending = beforeTeardown ? run() : (this._persistChain || Promise.resolve()).then(run, run);
        const chain = pending.finally(() => {
            if (this._persistChain === chain) this._persistChain = null;
        });
        this._persistChain = chain;
        return chain;
    }

    /**
     * Persist a clear or cold-load prune against the latest stored snapshot.
     *
     * Replacing a pre-read whole array could erase another tab's repair or new
     * run. The clear epoch and tombstones name what to remove; everything else
     * still merges, even when this session's resulting list is empty.
     * @returns {Promise<boolean>} Whether the write landed
     * @private
     */
    async _persistReplace() {
        return this._persistNow(true);
    }

    /**
     * Test-only: forget the in-memory list, so the next call reads storage again.
     * @returns {void}
     */
    _resetCache() {
        this._cacheGeneration += 1;
        this._repairing = null;
        this._runsDirty = false;
        if (this._pendingTimer !== null) {
            clearTimeout(this._pendingTimer);
            this._pendingTimer = null;
        }
        this._runs = null;
        this._loading = null;
        this._byTeam = new Map();
        this._deleted = new Map();
        this._manualDeletions = new Map();
        this._mutationSequence = 0;
        this._revived = new Map();
        this._deletedDirty = false;
        this._persistChain = null;
        this._clearedAt = 0;
        this._clearKeep = null;
        this._averageBaselines = null;
    }

    /**
     * Run an armed deferred save now, or retry unsaved state after a failure.
     *
     * For a caller that has to know the history is on its way out — and for a
     * test that would otherwise have to advance a timer.
     * @returns {Promise<boolean>} Whether a write was issued
     */
    async flushPendingSave() {
        if (this._pendingTimer !== null) return this._persist(true);
        if (this._persistChain) return this._persistChain;
        return this._runsDirty || this._deletedDirty ? this._persist(true) : false;
    }

    /**
     * Get dungeon+tier key
     * @param {string} dungeonHrid - Dungeon action HRID
     * @param {number} tier - Difficulty tier (0-2)
     * @returns {string} Storage key
     */
    getDungeonKey(dungeonHrid, tier) {
        return `${dungeonHrid}::T${tier}`;
    }

    /**
     * Get dungeon info from game data
     * @param {string} dungeonHrid - Dungeon action HRID
     * @returns {Object|null} Dungeon info or null
     */
    getDungeonInfo(dungeonHrid) {
        const actionDetails = dataManager.getActionDetails(dungeonHrid);
        if (!actionDetails) {
            return null;
        }

        // Extract name from HRID (e.g., "/actions/combat/chimerical_den" -> "Chimerical Den")
        const namePart = dungeonHrid.split('/').pop();
        const name = namePart
            .split('_')
            .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ');

        // Get max waves from nested combatZoneInfo.dungeonInfo.maxWaves
        let maxWaves = actionDetails.combatZoneInfo?.dungeonInfo?.maxWaves || 0;

        // Fallback to hardcoded values if not found in game data
        if (maxWaves === 0 && DUNGEON_MAX_WAVES[dungeonHrid]) {
            maxWaves = DUNGEON_MAX_WAVES[dungeonHrid];
        }

        return {
            name: actionDetails.name || name,
            maxWaves: maxWaves,
        };
    }

    /**
     * Get statistics for a dungeon by name (for chat-based runs)
     * @param {string} dungeonName - Dungeon display name
     * @returns {Promise<Object>} Statistics
     */
    async getStatsByName(dungeonName) {
        const allRuns = await this.getAllRuns();
        const runs = allRuns.filter((r) => r.dungeonName === dungeonName);

        if (runs.length === 0) {
            return {
                totalRuns: 0,
                avgTime: 0,
                fastestTime: 0,
                slowestTime: 0,
                avgWaveTime: 0,
            };
        }

        // Use 'duration' field (chat-based) or 'totalTime' field (websocket-based)
        const durations = runs.map(runLengthMs).filter((ms) => ms !== null);
        const totalTime = durations.reduce((sum, d) => sum + d, 0);
        const avgTime = durations.length > 0 ? totalTime / durations.length : 0;
        const { min: fastestTime, max: slowestTime } = minMaxOf(durations.length > 0 ? durations : [0]);

        const avgWaveTime = runs.reduce((sum, run) => sum + (run.avgWaveTime || 0), 0) / runs.length;

        return {
            totalRuns: runs.length,
            avgTime,
            fastestTime,
            slowestTime,
            avgWaveTime,
        };
    }

    /**
     * Get team key from sorted player names
     * @param {Array<string>} playerNames - Array of player names
     * @returns {string} Team key (sorted, comma-separated)
     */
    getTeamKey(playerNames) {
        return playerNames.sort().join(',');
    }

    /**
     * The newest run already loaded into memory for one team, read
     * synchronously.
     *
     * For chat annotation's stored-run fallback: that pass runs synchronously,
     * inside a per-message loop, and cannot await an IndexedDB read partway
     * through it. `_runs` is kept newest-first — the initial load sorts it so,
     * and a save unshifts each new run onto the front — so the first match in a
     * linear scan is the newest. Answers null before the initial load has
     * completed, or when this team has nothing stored yet; neither is treated
     * as an error, since the caller has further fallbacks and bounds of its own.
     *
     * Read-only: unlike every other accessor below it does not go through
     * {@link DungeonTrackerStorage#_loadRuns}, on purpose — it must not trigger
     * a load or block on one, only report what a load already put in memory.
     *
     * @param {string} teamKey - The team to look up
     * @returns {{dungeonName: string, timestamp: string}|null} The newest
     *   stored run this team has, or null
     */
    getNewestLoadedRunForTeam(teamKey) {
        if (!teamKey || !Array.isArray(this._runs)) return null;
        for (const run of this._runs) {
            if (run?.teamKey === teamKey && run?.dungeonName) {
                return { dungeonName: run.dungeonName, timestamp: run.timestamp };
            }
        }
        return null;
    }

    /**
     * Save a team-based run (from backfill)
     * @param {string} teamKey - Team key (sorted player names)
     * @param {Object} run - Run data
     * @param {string} run.timestamp - Run start timestamp (ISO string)
     * @param {number} run.duration - Run duration (ms)
     * @param {string} run.dungeonName - Dungeon name (from Phase 2)
     * @param {string|null} [run.dungeonHrid] - Dungeon action, where the recording route knew it
     * @param {number|null} [run.tier] - Difficulty tier, where the recording route knew it
     * @param {boolean} [run.validated] - False for a run timed by the client's own clock
     *   (a solo run, which has no party "Key counts" messages to time it by). Defaults
     *   to true, which is what every party and backfill run has always been.
     * @param {boolean} [run.startRecovered] - True when the run's start was recovered from the
     *   chat log rather than watched; such a run may not set the recovery plausibility bound
     * @param {string} [run.source] - Where the run came from: 'chat' (default) or 'tracker'
     * @param {'fail'|'cancel'} [run.result] - A failed or canceled attempt. Omitted for a
     *   clear, and a clear is stored without the field, exactly as before attempts existed.
     * @param {number} [run.wavesCompleted] - Waves an attempt cleared before it ended
     * @returns {Promise<boolean>} Success status
     */
    async saveTeamRun(teamKey, run) {
        // Who saw this run — read before the load, not after it. The load is a
        // real IndexedDB round trip on the first save of a session, and the
        // caller reaches here after awaits of its own, so a character switch
        // landing in between stamped this character's run with the arriving
        // character's name. `runMatchesCharacter` trusts the stamp absolutely,
        // so the run then disappears from the character who actually ran it and
        // shows up under one who was never in it — permanently, and skewing
        // every per-character average built off that view.
        const recorder = currentCharacter();
        const allRuns = await this._loadRuns();
        if (!allRuns) {
            console.warn('[DungeonTrackerStorage] Run not saved: the stored history could not be read first');
            return false;
        }

        // Parse incoming timestamp
        const newTimestamp = new Date(run.timestamp).getTime();

        // The one instant both recording routes can state exactly. The tracker
        // banks the server's millisecond stamp for the key count that opened
        // the run; the chat backfill can only read that same message's rendered
        // stamp, which the game prints truncated to the second. Truncating both
        // is what makes the two records of one run identical rather than merely
        // close - the precision the chat never had is dropped instead of being
        // absorbed by a tolerance.
        const startSecond = Math.floor(newTimestamp / 1000) * 1000;

        // What this call would store, for the comparison: `validated` defaults to true (see below)
        const sighting = { ...run, teamKey, validated: run.validated !== false };

        // Check for duplicates. Only this team's runs can match, so only they
        // are looked at.
        const hasLength = runLengthMs(run) !== null;
        const existing = (this._byTeam.get(teamKey) || []).find((r) => {
            const existingTimestamp = new Date(r.timestamp).getTime();

            // No rule below reaches further, and nearly every stored run stops here. The same second is
            // always within it
            const timeDiff = Math.abs(existingTimestamp - newTimestamp);
            if (!(timeDiff < SAME_RUN_START_MS)) return false;

            // A stored record of no length (saved from a doubled chat line) is not this run
            if (hasLength && runLengthMs(r) === null) return false;

            // Exact: one team cannot begin two runs in the same second, so a
            // record already sitting on this second is this run seen by the
            // other route. Checked before the tolerance below and without
            // consulting the duration, because the two routes measure the run
            // from stamps of different precision and need not agree on it.
            if (Math.floor(existingTimestamp / 1000) * 1000 === startSecond) return true;

            const durationDiff = Math.abs(r.duration - run.duration);

            // Consider duplicate if:
            // - Within 10 seconds of each other (handles timestamp precision differences)
            // - Same team
            // - Duration within 2 seconds (handles minor timing differences)
            if (durationDiff < 2000) return true;

            // A live run whose opening key count was missed is timed from wave 1, a few seconds late, so it is
            // shorter by those same seconds and the duration test above never passes it: both ends decide
            return isSameRunRecordedTwice(r, sighting);
        });
        const isDuplicate = Boolean(existing);

        // A chat backfill never sees a tier or a wave; the live tracker does.
        // When the two routes record the same run, the one that knew fills it
        // in — and a later chat sighting must never erase what the tracker kept
        if (existing) {
            let filled = false;
            if (existing.tier == null && Number.isInteger(run.tier)) {
                existing.tier = run.tier;
                filled = true;
            }
            if (!existing.dungeonHrid && run.dungeonHrid) {
                existing.dungeonHrid = run.dungeonHrid;
                filled = true;
            }
            if (!existing.waveTimes && Array.isArray(run.waveTimes) && run.waveTimes.length > 0) {
                existing.waveTimes = [...run.waveTimes];
                existing.avgWaveTime = Number.isFinite(run.avgWaveTime) ? run.avgWaveTime : null;
                filled = true;
            }
            if (filled) await this._persist(false);
        }

        if (!isDuplicate) {
            // Create unified format run
            const team = teamKey.split(',').sort();
            const unifiedRun = {
                recordedBy: recorder.id,
                recordedByName: recorder.name,
                timestamp: run.timestamp,
                dungeonName: run.dungeonName || 'Unknown',
                dungeonHrid: run.dungeonHrid || null,
                tier: Number.isInteger(run.tier) ? run.tier : null,
                team: team,
                teamKey: teamKey,
                duration: run.duration,
                // A solo run is timed by the wall clock, not the server's own
                // timestamps, and says so — see the tracker's solo save path
                validated: run.validated !== false,
                // A run whose start came back from the chat log rather than being
                // watched. Its duration is only as good as the bound that admitted
                // the anchor, so it may not set that bound for the next recovery
                startRecovered: run.startRecovered === true,
                source: run.source || 'chat',
                waveTimes: Array.isArray(run.waveTimes) && run.waveTimes.length > 0 ? [...run.waveTimes] : null,
                avgWaveTime: Number.isFinite(run.avgWaveTime) ? run.avgWaveTime : null,
                keyCountsMap: run.keyCountsMap || null, // Include key counts if available
            };
            // A failed or canceled attempt says so. A clear carries no result at
            // all, so it is stored in the same shape every older record has.
            if (run.result === RUN_RESULT_FAIL || run.result === RUN_RESULT_CANCEL) {
                unifiedRun.result = run.result;
                if (Number.isInteger(run.wavesCompleted) && run.wavesCompleted >= 0) {
                    unifiedRun.wavesCompleted = run.wavesCompleted;
                }
            }

            // Add to front of the CURRENT list — `this._runs`, not the local
            // `allRuns` captured before the await above. A concurrent
            // `importRuns` cold-loading the very same read can resume first
            // and replace `_runs` wholesale via `_index()`; unshifting onto
            // the stale `allRuns` would then edit an array nothing reads or
            // persists any more, and the completed run this call is trying
            // to save is the thing that vanishes.
            this._runs.unshift(unifiedRun);
            this._indexRun(unifiedRun);
            // A run recorded again after being deleted is wanted again
            this._revive(unifiedRun);

            // Memory is authoritative and every reader goes through it, so the
            // write takes the normal debounce — a backfill of dozens of runs
            // lands as one write
            await this._persist(false);

            return true;
        }

        return false;
    }

    /**
     * Get all runs: every clear, and failed or canceled attempts only on request.
     *
     * Clears only by default. Every figure built on run history — averages,
     * pace, the chart, the ROI board, food planning, the recovery bound — is a
     * claim about how long a clear takes, and an attempt is not one. The few
     * views that show attempts ask for them.
     *
     * @param {Object} [options]
     * @param {boolean} [options.includeAttempts] - Include failed and canceled attempts
     * @returns {Promise<Array>} Runs, newest first
     */
    async getAllRuns({ includeAttempts = false } = {}) {
        return (await this.getAllRunsOrNull({ includeAttempts })) ?? [];
    }

    /**
     * {@link DungeonTrackerStorage#getAllRuns}, but null when the store could
     * not be read. For a display that must not say "No runs yet" about history
     * it never actually saw.
     *
     * @param {Object} [options]
     * @param {boolean} [options.includeAttempts] - Failed and canceled attempts too
     * @returns {Promise<Array<Object>|null>} The runs, or null on a failed read
     */
    async getAllRunsOrNull({ includeAttempts = false } = {}) {
        const runs = await this._loadRuns();
        if (!runs) return null;
        // A copy either way: the list held here is what the next save appends
        // to, and a caller that sorted or spliced the live one would reorder the store
        return includeAttempts ? [...runs] : runs.filter(isClearRun);
    }

    /**
     * Merge a batch of already-validated runs (a JSON backup import) into the
     * stored history, by the same identity everything else here folds on.
     *
     * Most imported runs are copies of a record this store (or a peer's copy
     * of it) already wrote, and the exact `runIdentity` triple settles those.
     * A file from a friend or a second device can also hold its own recording
     * of a run this store has, timed by the other route and so a second or so
     * apart; {@link isSameRunRecordedTwice} settles those, and refuses unless
     * the two cannot be different runs. Either way the stored copy is kept,
     * under its own identity and owner (what tombstones and other devices
     * know it by), and takes only what it lacks: a tier, dungeon or wave times.
     *
     * Two exceptions add the run beside the stored copy: a run of any of this
     * account's characters whose stored copy is not theirs, which would
     * otherwise be missing from that character's "This character", and two
     * copies inside one file, which a backup gives back as it held them.
     * With no roster to tell the account's characters from friends, only a
     * copy by the same recorder is matched.
     *
     * A run whose identity is currently tombstoned is left out rather than
     * revived: an import restoring a run the user deliberately deleted would
     * make deletion pointless the moment anyone re-exported before deleting.
     *
     * A run stamped at or before {@link DungeonTrackerStorage#clearedAt} is
     * left out the same way, for the same reason {@link applyClearEpoch}
     * drops such a run on every load and a sync pull folds it the same way:
     * "delete all history" is a single watermark, not a tombstone per run, so
     * nothing else here would otherwise recognize an old backup's runs as
     * runs the clear already covers. Without this check, re-importing a
     * backup taken before a "delete all history" — a stale file, an older
     * peer's export — would look exactly like new history and undo the
     * clear, one run at a time, the moment it lands.
     *
     * Persisting can fail — a dropped IndexedDB connection, a write that
     * times out — and when it does, this returns `ok: false` so the caller
     * can tell the user rather than reporting a success that a reload would
     * quietly take back. The merged runs are left in memory regardless,
     * exactly as {@link DungeonTrackerStorage#saveTeamRun} leaves an
     * unshifted run in memory without checking its own `_persist` call:
     * memory is the authoritative copy every reader goes through, and the
     * next successful save — of anything, not just another import — reads
     * storage fresh and merges memory into it, which is what retries this
     * write rather than losing the runs outright.
     *
     * @param {Array<Object>} runs - Runs already checked against the sanity
     *   rules (`dungeon-tracker-run-import.js`), unmerged, as the backup held
     *   them
     * @returns {Promise<{added: number, alreadyPresent: number, ok: boolean, filled?: number}>}
     *   How many landed and how many were already accounted for (present,
     *   deleted, or covered by a clear); `filled` is how many of the present
     *   ones gained a field from the file, absent when none did; `ok` is false when the history could
     *   not be read at all (nothing was written, neither count means
     *   anything) or when the write itself failed (the counts describe what
     *   was merged into memory, but it may not have reached storage yet)
     */
    async importRuns(runs) {
        const incoming = Array.isArray(runs) ? runs : [];
        if (incoming.length === 0) return { added: 0, alreadyPresent: 0, ok: true };

        // Before the load, so nothing below awaits between reading the list and changing it
        const roster = await accountCharacters();
        const loaded = await this._loadRuns();
        if (!loaded) {
            console.warn('[DungeonTrackerStorage] Import refused: the stored history could not be read first');
            return { added: 0, alreadyPresent: 0, ok: false };
        }

        // Read live, not the value `_loadRuns()` resolved to: two callers can
        // both cold-load on the very same read (the failed-write test below
        // exercises the sibling case, `saveTeamRun` vs `importRuns`), and
        // whichever one's continuation runs first may already have replaced
        // `_runs` with a brand new array before this one's synchronous work
        // even starts. `loaded` above is only ever used to tell "the read
        // failed" from "there is a list, possibly since swapped out" apart.
        // Canonical identity, not `runIdentity`'s exact string, for this
        // comparison specifically — see `canonicalRunIdentity`'s own doc for
        // why an import has to compare instants rather than spellings, on
        // both the stored side (`known`) and the incoming side (`id`). The
        // tombstone set predates that distinction, so it is canonicalized the
        // same way on its own terms — see `canonicalTombstoneIdentity` — using
        // the moment each tombstone already carries, rather than checked
        // as-is (which would only catch a tombstone lucky enough to have been
        // written in the canonical spelling to begin with).
        const clearedAt = this._clearedAt;
        const known = new Set();
        const storedById = new Map();
        // The stored runs by team and by when they ended, so each imported run is compared with a few, not all
        const storedByEnd = new Map();
        const endSlot = (run) => Math.floor((runTime(run) + Number(run.duration)) / SAME_RUN_END_MS);
        for (const run of this._runs) {
            const id = canonicalRunIdentity(run);
            known.add(id);
            if (!storedById.has(id)) storedById.set(id, run);
            const team = comparableTeam(run?.teamKey);
            if (team === null || !Number.isFinite(endSlot(run))) continue;
            const key = `${team}|${endSlot(run)}`;
            if (storedByEnd.has(key)) storedByEnd.get(key).push(run);
            else storedByEnd.set(key, [run]);
        }
        const asker = currentCharacter();
        // Whether keeping only the stored copy would take the run out of one of the account's characters' history
        const hidesRun = (stored, run) =>
            roster === null
                ? run.recordedBy == null || String(run.recordedBy) !== String(stored.recordedBy)
                : [asker, ...roster].some(
                      ({ id, name }) => runMatchesCharacter(run, id, name) && !runMatchesCharacter(stored, id, name)
                  );
        const storedCopyOf = (run) => {
            const team = comparableTeam(run?.teamKey);
            if (team === null) return null;
            const slot = endSlot(run);
            for (const near of [slot, slot - 1, slot + 1]) {
                const copy = (storedByEnd.get(`${team}|${near}`) || []).find(
                    (stored) => isSameRunRecordedTwice(stored, run) && !hidesRun(stored, run)
                );
                if (copy) return copy;
            }
            return null;
        };
        const canonicalDeleted = new Set();
        for (const [tid, at] of this._deleted) canonicalDeleted.add(canonicalTombstoneIdentity(tid, at));
        const toAdd = [];
        let alreadyPresent = 0;
        const filled = new Set();
        const takeMissingFields = (stored, run) => {
            const merged = fillMissingRunFields(stored, run);
            if (merged === stored) return;
            // In place, as `saveTeamRun` fills: the per-team index holds the same object
            Object.assign(stored, merged);
            filled.add(stored);
        };
        for (const run of incoming) {
            const id = canonicalRunIdentity(run);
            const at = runTime(run);
            const coveredByClear = clearedAt > 0 && at !== null && at <= clearedAt;
            if (known.has(id) || canonicalDeleted.has(id) || coveredByClear) {
                alreadyPresent++;
                if (storedById.has(id)) takeMissingFields(storedById.get(id), run);
                continue;
            }
            const copy = storedCopyOf(run);
            if (copy) {
                alreadyPresent++;
                takeMissingFields(copy, run);
                continue;
            }
            known.add(id);
            toAdd.push({ ...run });
        }

        const gained = filled.size > 0 ? { filled: filled.size } : {};

        if (toAdd.length === 0) {
            // Nothing new merges in, but a *previous* write — this import's
            // own retry, or any other mutator's — may never have reached
            // storage; the runs it left behind are exactly what makes every
            // one of these look like a duplicate now. Attempting the persist
            // anyway, and reporting what it actually did, is what tells a
            // retry after a dropped write from a retry that has nothing left
            // to do — the cheap read-merge-write this costs when there
            // genuinely is nothing new is not worth guessing which case this is.
            const persisted = await this._persist(true);
            if (!persisted) {
                console.warn('[DungeonTrackerStorage] Import: nothing new to merge, and the write did not land.');
            }
            return { added: 0, alreadyPresent, ok: persisted, ...gained };
        }

        // mergeRuns folds by identity and re-sorts newest-first, exactly what
        // adding a batch of historical runs (not necessarily newer than what
        // is already stored) needs. `this._runs`, again, not a captured
        // local — see the comment above `known`.
        this._index(mergeRuns(this._runs, toAdd, this._deleted));
        const persisted = await this._persist(true);
        if (!persisted) {
            console.warn(
                '[DungeonTrackerStorage] Import merged into memory but the write did not land; it will be retried on the next save.'
            );
        }
        return { added: toAdd.length, alreadyPresent, ok: persisted, ...gained };
    }

    /**
     * Remove one run, by the {@link runIdentity} the tombstones and the import
     * dedupe already use, so the tombstone this writes is the one that keeps the
     * same run from coming back on re-import.
     *
     * Identity, not timestamp: imported backups keep other characters' runs, and
     * two distinct runs (a partymate's record of the same run, timed differently)
     * can share a timestamp. Only a full identity matches: anything else (a bare
     * timestamp, say) removes nothing, and the write still runs as it does for
     * any identity that matches no stored run.
     * @param {string} identity - `teamKey|timestamp|duration`, as `runIdentity` builds it
     * @returns {Promise<boolean>} Whether the write landed
     */
    async deleteRun(identity) {
        const loaded = await this._loadRuns();
        if (!loaded) return false;
        this._manualDeletions.set(identity, ++this._mutationSequence);
        // `this._runs`, not `loaded`: a concurrent mutator that also cold-
        // loaded this same read can have already replaced `_runs` with a new
        // array by the time this synchronous block runs (see the comment in
        // `importRuns`) — building `kept` from a stale copy would silently
        // drop whatever it added the moment this write lands.
        const kept = [];
        for (const run of this._runs) {
            if (runIdentity(run) === identity) this._tombstone(run);
            else kept.push(run);
        }
        this._index(kept);
        return this._persist(true);
    }

    /**
     * Forget every stored run.
     *
     * A run is stamped with its start, so a run still in progress is older than the clear and the epoch below
     * would drop it the moment it is recorded. `inProgressStart` is that run's start: it is stored beside the
     * epoch with the clearing character, and a run that character records later, stamped within
     * {@link CLEAR_KEEP_WINDOW_MS} of it, survives. Nothing else does.
     *
     * @param {Object} [options]
     * @param {number|null} [options.inProgressStart] - Epoch ms the running dungeon began, on the server's clock
     * @returns {Promise<boolean>} Whether the write landed
     */
    async clearAllRuns({ inProgressStart = null } = {}) {
        // An armed deferred save would read the stored list back and merge the
        // very runs this was asked to forget
        if (this._pendingTimer !== null) {
            clearTimeout(this._pendingTimer);
            this._pendingTimer = null;
        }
        this._index([]);
        // The epoch is what survives the round trip: a peer that never saw this
        // clear will push its whole history back, and the union that folds it in
        // has nothing else to tell those runs from ones recorded since.
        const now = serverNow();
        this._clearedAt = now;
        // The epoch stays at now and covers every character's runs. Only the clearing character's run in progress
        // is spared, by the record beside it: a run another character finished meanwhile is still forgotten
        this._clearKeep = Number.isFinite(inProgressStart)
            ? normalizeClearKeep({ clearedAt: now, characterId: currentCharacter().id, start: inProgressStart })
            : null;
        // The clear supersedes every tombstone it covers, which is why the set
        // is pruned here rather than emptied: a tombstone for a run the epoch
        // cannot place is still the only thing keeping that run away.
        this._deletedDirty = true;
        return this._persistReplace();
    }

    /**
     * When "delete all history" was last pressed, as this device knows it.
     *
     * The same epoch {@link applyClearEpoch} drops stored runs by, exposed so
     * the populations kept outside the run store - the chat pass remembers the
     * runs it has already labelled, which have scrolled out of chat and so
     * cannot be rebuilt from the DOM - can be pruned by the very same fact.
     * Reading it is only meaningful after the history has been loaded once.
     *
     * @returns {number} Epoch milliseconds, 0 when nothing was ever cleared
     */
    clearedAt() {
        return Number(this._clearedAt) || 0;
    }

    /**
     * A resume moved the spared run's start forward by the time it spent paused: move the exception with it, or
     * the run is recorded outside its window and the epoch drops it. Only the clearing character's own record
     * for the clear in force moves; one storage write, and none when there is no exception.
     * A later dungeon's resume never moves it: the run resumed must be the one spared, its start before the pause
     * inside the exception's window.
     * @param {number} start - The run's start now, on the server's clock
     * @param {number} previousStart - The same run's start before the resume shifted it
     * @returns {Promise<boolean>} Whether a record was moved
     */
    async moveClearKeepStart(start, previousStart) {
        const keep = this._clearKeep;
        if (!keep || !Number.isFinite(start) || start <= keep.start) return false;
        if (keep.characterId !== String(currentCharacter().id)) return false;
        if (!Number.isFinite(previousStart) || Math.abs(previousStart - keep.start) > CLEAR_KEEP_WINDOW_MS)
            return false;
        const moved = { ...keep, start };
        this._clearKeep = moved;
        try {
            const result = await storage.updateMany(this.unifiedStoreName, [RUNS_CLEAR_KEEP_KEY], (stored) => {
                const merged = mergeClearKeeps(stored[RUNS_CLEAR_KEEP_KEY], moved);
                return JSON.stringify(merged) === JSON.stringify(normalizeClearKeep(stored[RUNS_CLEAR_KEEP_KEY]))
                    ? undefined
                    : { [RUNS_CLEAR_KEEP_KEY]: merged };
            });
            return Boolean(result);
        } catch (error) {
            console.error('[DungeonTrackerStorage] Could not move the clear exception:', error);
            return false;
        }
    }

    /**
     * The run the last "delete all history" spared, as this device knows it.
     * @returns {{clearedAt: number, characterId: string, start: number}|null}
     */
    clearKeep() {
        return this._clearKeep;
    }

    /**
     * The runs removed, as this device knows them.
     *
     * Exposed for the sync fold: a merge is registered as a pure
     * `(local, incoming)` per key, so the one folding the run history has no
     * other way to reach the tombstones. Reading it before the history has
     * been loaded answers what this session has removed and no more, which is
     * why the load prunes again — the fold suppresses what it can, and the
     * next load is what makes it right whatever order the pull wrote the keys.
     *
     * @returns {Map<string, number|null>} Identity → the removed run's moment
     */
    deletedIdentities() {
        return this._deleted;
    }

    /**
     * Where each dungeon's chat average is asked to start from.
     *
     * @returns {Promise<Record<string, number>>} `teamKey::dungeonName` → epoch
     *   milliseconds. Empty when nothing is marked, and empty when the read
     *   could not be made — but only the former is cached.
     */
    async getAverageBaselines() {
        if (this._averageBaselines) return this._averageBaselines;
        const probe = await storage.tryGet(AVERAGE_BASELINE_KEY, this.unifiedStoreName);
        if (probe === null) {
            console.warn('[DungeonTrackerStorage] Average baselines could not be read');
            return {};
        }
        // Folded with nothing, purely for the shape and skew checks the fold
        // already makes — a stored map is no more trustworthy than a
        // downloaded one, since a pull writes downloaded markers straight in
        this._averageBaselines = mergeAverageBaselines(probe.value, null);
        return this._averageBaselines;
    }

    /**
     * Mark one dungeon's average as starting now.
     *
     * The stored map is re-read and folded first, for the same reason every
     * other write here merges: a second tab (or a device that pulled since)
     * may hold a marker this copy has never seen, and a whole-map write would
     * drop it. The fold is {@link mergeAverageBaselines}, so a marker only
     * ever moves forward.
     *
     * @param {string} statsKey - `teamKey::dungeonName`, as the annotations build it
     * @param {number} [at] - Epoch milliseconds; defaults to now
     * @returns {Promise<boolean>} Whether the write landed
     */
    async setAverageBaseline(statsKey, at = serverNow()) {
        if (!statsKey) return false;
        const stamp = Number(at) || 0;
        if (!(stamp > 0)) return false;

        const probe = await storage.tryGet(AVERAGE_BASELINE_KEY, this.unifiedStoreName);
        if (probe === null) {
            console.warn('[DungeonTrackerStorage] Average baseline not saved: the stored map could not be read first');
            return false;
        }
        const merged = mergeAverageBaselines(this._averageBaselines, probe.value);
        merged[statsKey] = Math.max(merged[statsKey] || 0, stamp);
        this._averageBaselines = merged;
        return storage.setJSON(AVERAGE_BASELINE_KEY, merged, this.unifiedStoreName, true);
    }

    /**
     * The dungeon the panel's "average starts here" button should mark.
     *
     * The newest stored run's own team and dungeon: whatever was last run is
     * what the user is looking at when they press it. Null when no stored run
     * carries both, which is the case the button must refuse rather than guess.
     *
     * @returns {Promise<string|null>} `teamKey::dungeonName`, or null
     */
    async latestStatsKey() {
        // getAllRuns answers newest-first, so the first complete run wins
        for (const run of await this.getAllRuns()) {
            if (run?.teamKey && run?.dungeonName) return `${run.teamKey}::${run.dungeonName}`;
        }
        return null;
    }

    /**
     * Every run, or only the ones this character recorded.
     *
     * The identity is resolved *before* the store is read, not after. The read
     * can take a moment — a cold `allRuns` is an IndexedDB round trip — and a
     * character switch landing inside it used to move `currentCharacter()` out
     * from under the narrowing, so the caller that asked "my runs" as one
     * character was handed the *other* character's runs and could not tell.
     * Capturing first means the answer always belongs to whoever asked; a
     * caller that also has to decide whether the answer is still worth using
     * checks that itself (`dungeon-tracker.js` does, around its own await).
     *
     * @param {string} [filterCharacter] - 'mine' (default) or 'all'
     * @param {Object} [options] - Passed to {@link DungeonTrackerStorage#getAllRuns}
     * @returns {Promise<Array>} Runs
     */
    async getRunsForCharacter(filterCharacter = 'mine', options = {}) {
        const asker = currentCharacter();
        return filterRunsForCharacter(await this.getAllRuns(options), filterCharacter, asker);
    }

    /**
     * Every run for one character, or null when the store could not be read.
     *
     * {@link getRunsForCharacter} turns an unreadable store into an empty
     * array — exactly right for a display that has nothing better to show
     * and must not crash over it. A backup export is the one caller for
     * which that answer is wrong: turning "the store could not be read" into
     * "it was read, and there is nothing" produces a valid-looking empty
     * backup file, which is worse than refusing to export at all — it can
     * silently overwrite a real backup on disk, and nothing about the file
     * itself says the history it claims to hold was never actually seen.
     *
     * Same identity-before-read ordering as {@link getRunsForCharacter}, for
     * the same reason.
     *
     * @param {string} [filterCharacter] - 'mine' (default) or 'all'
     * @returns {Promise<Array<Object>|null>} The runs, or null on a failed read
     */
    async getRunsForCharacterOrNull(filterCharacter = 'mine') {
        const asker = currentCharacter();
        const runs = await this._loadRuns();
        if (!runs) return null;
        return filterRunsForCharacter(runs, filterCharacter, asker);
    }

    /**
     * Put right the runs a mm/dd-vs-dd/mm misread mangled, once and for all.
     *
     * For as long as the tracker had four copies of a parser that read a
     * `[dd/mm hh:mm:ss]` chat stamp as mm/dd, a day-first client misread every
     * day of 12 or less as a month. Both of a run's endpoints went through it,
     * so a 14-minute clear could be written down as 29 days. The parsers are
     * fixed; these records are not, and the raw chat text was never kept — so
     * the repair is arithmetic on the record itself (see
     * {@link rederiveSwappedRun}).
     *
     * Deliberately conservative, and deliberately not a scrub: nothing is
     * deleted, and a record whose repair cannot be derived confidently is left
     * exactly as it was. An untouched wrong record is better than an invented
     * right one, and {@link DungeonTrackerStorage#scrubOutlierRuns} — which
     * this runs in front of, so a repairable run is mended before it can be
     * judged an outlier — already removes the grossest of what is left.
     *
     * One pass ever, guarded by {@link RUNS_DATE_REPAIR_KEY}: a second pass
     * over already-correct records could only ever make them wrong.
     *
     * The replacement, old-identity tombstones and completion marker commit
     * together. A failed attempt leaves the original readable and retries later.
     * @returns {Promise<number|null>} Committed repairs, or null when the pass could not complete
     */
    async repairSwappedDateRuns() {
        if (this._repairing) return this._repairing;
        const attempt = this._repairSwappedDateRuns().finally(() => {
            if (this._repairing === attempt) this._repairing = null;
        });
        this._repairing = attempt;
        return attempt;
    }

    /** @private */
    async _repairSwappedDateRuns() {
        // Finish any cold load before joining the write chain: its pruning writes
        // use that same chain. No repaired state is published by this load.
        const generation = this._cacheGeneration;
        if (this._loading) await this._loading;
        if (generation !== this._cacheGeneration) return null;
        const run = async () => {
            if (generation !== this._cacheGeneration) return null;
            let repaired = 0;
            let leftAlone = 0;
            let considered = 0;
            const replacements = new Map();
            const result = await storage.updateMany(
                this.unifiedStoreName,
                [
                    RUNS_KEY,
                    RUNS_DELETED_KEY,
                    RUNS_CLEARED_KEY,
                    RUNS_CLEAR_KEEP_KEY,
                    RUNS_DATE_REPAIR_KEY,
                    RUNS_DATE_REPAIR_BACKUPS_KEY,
                ],
                (stored) => {
                    if (generation !== this._cacheGeneration) throw new Error('Run history was reset');
                    const state = this._mergeStoredRunState(stored);
                    const hasBackups =
                        Array.isArray(stored[RUNS_DATE_REPAIR_BACKUPS_KEY]) &&
                        stored[RUNS_DATE_REPAIR_BACKUPS_KEY].length > 0;
                    if (Number(stored[RUNS_DATE_REPAIR_KEY]) > 0) {
                        return hasBackups ? this._entriesForRunState(stored, state) : undefined;
                    }
                    const { runs: allRuns, deleted, clearedAt, keep } = state;
                    const visible = (runs) => applyTombstones(applyClearEpoch(runs, clearedAt, keep), deleted);
                    considered = allRuns.length;
                    const backups = [];
                    const corrected = allRuns.map((original) => {
                        const fixed = rederiveSwappedRun(original);
                        if (!fixed) {
                            if (!isPlausibleDuration(Number(original?.duration), RECOVERY_FALLBACK_MAX_MS)) leftAlone++;
                            return original;
                        }
                        const tombstone = tombstoneFor(original);
                        deleted.set(tombstone.id, tombstone.at);
                        replacements.set(tombstone.id, fixed);
                        repaired++;
                        const replacement = { ...original, ...fixed };
                        backups.push({ original: tombstone, replacement });
                        return replacement;
                    });
                    const entries = {
                        ...(hasBackups ? this._entriesForRunState(stored, state) : {}),
                        [RUNS_DATE_REPAIR_KEY]: Date.now(),
                    };
                    if (repaired > 0) {
                        // A corrected identity may already have been recorded or
                        // removed by a different tab. Keep that evidence too.
                        entries[RUNS_KEY] = mergeRuns([], visible(corrected));
                        entries[RUNS_DELETED_KEY] = mergeDeletedRuns(deleted, null);
                        entries[RUNS_DATE_REPAIR_BACKUPS_KEY] = mergeRunRepairBackups(
                            stored[RUNS_DATE_REPAIR_BACKUPS_KEY],
                            backups
                        );
                    }
                    return entries;
                }
            );
            if (!result) {
                console.warn('[DungeonTrackerStorage] Date-order repair did not commit; leaving it retryable');
                return null;
            }
            // A cache reset during commit belongs to the next reader. It must
            // not receive a late snapshot from the cache that was discarded.
            if (generation !== this._cacheGeneration) return null;
            if (repaired > 0) {
                this._clearedAt = mergeClearEpochs(this._clearedAt, result.values[RUNS_CLEARED_KEY]);
                // Local recorders may have added runs or enriched fields while
                // the transaction committed. Carry those changes forward, and
                // translate a concurrent removal of an original to its repaired
                // identity before any queued deletion write can run.
                for (const [id, fixed] of replacements) {
                    if (!this._deleted.has(id)) continue;
                    const replacementId = `${id.split('|')[0]}|${fixed.timestamp}|${fixed.duration}`;
                    this._deleted.set(replacementId, new Date(fixed.timestamp).getTime());
                    this._deletedDirty = true;
                }
                const current = (this._runs || []).map((original) => {
                    const fixed = replacements.get(runIdentity(original));
                    return fixed ? { ...original, ...fixed } : original;
                });
                this._index(current);
            }
            // Even a completed marker or a no-op may belong to another tab's
            // repair/clear/delete. Its coherent snapshot must replace stale
            // cache evidence before the caller starts the outlier scrub.
            this._adoptCommittedRuns(result.values);
            if (result.written.length > 0) {
                console.log(
                    `[DungeonTrackerStorage] Date-order repair: re-derived ${repaired} run(s); ` +
                        `left ${leftAlone} implausible run(s) as recorded (an endpoint was not swappable, ` +
                        `or the swap was no more plausible); ${considered - repaired - leftAlone} were already plausible`
                );
            }
            return repaired;
        };
        const pending = (this._persistChain || Promise.resolve()).then(run, run);
        const chain = pending.finally(() => {
            if (this._persistChain === chain) this._persistChain = null;
        });
        this._persistChain = chain;
        return chain;
    }

    /**
     * Whether a run that is long beside its whole group may only be a higher tier's.
     *
     * A higher tier is slower, so a team's first runs of one stand out against its
     * many quick lower-tier runs without anything being wrong with them. A run whose
     * tier is known is judged against runs of that same known tier only, with the
     * same five needed to judge it. Runs with no tier recorded could be any tier, so
     * they are no evidence about this one and are left out of the comparison; one is
     * not itself given this second look (see `_exemptFromScrub`).
     *
     * @param {Object} run - The run in question
     * @param {Array<{run: Object}>} entries - Its dungeon+team group
     * @returns {boolean} True when the run must be kept
     */
    _ordinaryForItsTier(run, entries) {
        if (!Number.isInteger(run.tier)) return false;
        const durations = entries
            .filter(({ run: other }) => other.tier === run.tier)
            .map((entry) => entry.run.duration || entry.run.totalTime || 0)
            .filter((d) => d > 0)
            .sort((a, b) => a - b);
        if (durations.length < 5) return true;
        const mid = Math.floor(durations.length / 2);
        const median = durations.length % 2 === 0 ? (durations[mid - 1] + durations[mid]) / 2 : durations[mid];
        return (run.duration || run.totalTime || 0) <= median * 3;
    }

    /**
     * Whether a run is never scrubbed: any run with no tier, whether rebuilt from party chat or timed by the
     * tracker. With no tier it could be any, so a slow one is as likely a higher tier's honest clear as a bad
     * record, and the whole-group median (mostly lower tiers) is no fair judge of it. Tiered runs are judged
     * within their own tier only.
     * @param {Object} run - The run in question
     * @returns {boolean} True when the run must be kept
     */
    _exemptFromScrub(run) {
        return !Number.isInteger(run?.tier);
    }

    /**
     * Remove runs whose duration is more than 3× the median for their dungeon+team group, and still
     * is with other tiers' runs left out. Runs with no tier are never removed.
     * Only scrubs groups with at least 5 runs (not enough data below that to be confident).
     * @returns {Promise<number>} Number of runs removed
     */
    async scrubOutlierRuns() {
        const loaded = await this._loadRuns();
        if (!loaded) return 0;
        // `this._runs` live, not `getAllRuns()`'s copy: a concurrent mutator
        // sharing this same cold load can replace `_runs` with a new array
        // before this synchronous block runs (see the comment in
        // `importRuns`), and a copy taken from the value this call's own
        // `_loadRuns()` resolved to would not reflect that.
        const allRuns = this._runs;
        if (allRuns.length === 0) return 0;

        // Group by dungeonName + teamKey. Clears only: a failed or canceled
        // attempt's length says nothing about a clear's, so it neither moves the
        // median nor is judged against it.
        const groups = new Map();
        for (let i = 0; i < allRuns.length; i++) {
            const run = allRuns[i];
            if (!isClearRun(run)) continue;
            const key = `${run.dungeonName}||${run.teamKey}`;
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push({ run, index: i });
        }

        const outlierIndices = new Set();

        for (const [groupKey, entries] of groups) {
            if (entries.length < 5) continue;

            const durations = entries
                .map((e) => e.run.duration || e.run.totalTime || 0)
                .filter((d) => d > 0)
                .sort((a, b) => a - b);

            if (durations.length < 5) continue;

            const mid = Math.floor(durations.length / 2);
            const median = durations.length % 2 === 0 ? (durations[mid - 1] + durations[mid]) / 2 : durations[mid];

            const threshold = median * 3;

            for (const { run, index } of entries) {
                const duration = run.duration || run.totalTime || 0;
                if (duration > threshold && !this._exemptFromScrub(run) && !this._ordinaryForItsTier(run, entries)) {
                    outlierIndices.add(index);
                    console.warn(
                        `[DungeonTrackerStorage] Scrubbing outlier run: ${groupKey} ` +
                            `duration=${Math.round(duration / 1000)}s median=${Math.round(median / 1000)}s threshold=${Math.round(threshold / 1000)}s`
                    );
                }
            }
        }

        if (outlierIndices.size === 0) return 0;

        const cleaned = [];
        for (let i = 0; i < allRuns.length; i++) {
            if (outlierIndices.has(i)) this._tombstone(allRuns[i]);
            else cleaned.push(allRuns[i]);
        }
        this._index(cleaned);
        await this._persist(true);
        console.log(`[DungeonTrackerStorage] Scrubbed ${outlierIndices.size} outlier run(s) from storage`);
        return outlierIndices.size;
    }

    /**
     * Get runs filtered by dungeon and/or team
     * @param {Object} filters - Filter options
     * @param {string} filters.dungeonName - Filter by dungeon name (optional)
     * @param {string} filters.teamKey - Filter by team key (optional)
     * @returns {Promise<Array>} Filtered runs
     */
    async getFilteredRuns(filters = {}) {
        const allRuns = await this.getAllRuns();

        let filtered = allRuns;

        if (filters.dungeonName && filters.dungeonName !== 'all') {
            filtered = filtered.filter((r) => r.dungeonName === filters.dungeonName);
        }

        if (filters.teamKey && filters.teamKey !== 'all') {
            filtered = filtered.filter((r) => r.teamKey === filters.teamKey);
        }

        return filtered;
    }

    /**
     * Get all teams with stored runs
     * @returns {Promise<Array>} Array of {teamKey, runCount, avgTime, bestTime, worstTime}
     */
    async getAllTeamStats() {
        const allRuns = await this.getAllRuns();

        // Group by teamKey — a `Map`, not `{}`: `run.teamKey` can be anything
        // a JSON backup import supplies, and a plain object keyed by
        // `__proto__` reads/replaces something on `Object.prototype` instead
        // of creating an own property, so `teamGroups[run.teamKey].push`
        // throws the moment a run claims that teamKey.
        const teamGroups = new Map();
        for (const run of allRuns) {
            if (!run.teamKey) continue; // Skip solo runs (no team)

            if (!teamGroups.has(run.teamKey)) {
                teamGroups.set(run.teamKey, []);
            }
            teamGroups.get(run.teamKey).push(run);
        }

        // Calculate stats for each team
        const results = [];
        for (const [teamKey, runs] of teamGroups) {
            const durations = runs.map(runLengthMs).filter((ms) => ms !== null);
            const avgTime = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : 0;
            const { min: bestTime, max: worstTime } = minMaxOf(durations.length > 0 ? durations : [0]);

            results.push({
                teamKey,
                runCount: runs.length,
                avgTime,
                bestTime,
                worstTime,
            });
        }

        return results;
    }
}

const dungeonTrackerStorage = new DungeonTrackerStorage();
// Read the remembered epoch clamps now, not at the first history read: a pull can fold before that
loadEpochClamps();

/**
 * The clear epoch a sync fold applies: this session's, or the download's when
 * it is later. An upload has only the session's; a pull, and the "does the
 * gist hold news" check that folds the same way, also see the epoch arriving
 * beside the runs, so a page whose history was never loaded still drops the
 * runs a clear forgot rather than reading them as news. A record from an
 * older build with no epoch key reads as "never cleared".
 * @param {{download?: Object<string, *>}} [context] - The pull's fold context
 * @returns {number} Epoch milliseconds, 0 for "never cleared"
 */
function syncClearEpoch(context) {
    return mergeClearEpochs(dungeonTrackerStorage.clearedAt(), context?.download?.[RUNS_CLEARED_KEY]);
}

/*
 * The run history is a growth-only record in a store the `everything` sync
 * scope carries, and until now it claimed no fold at all — so every pull wrote
 * the downloaded list over the local one whole. That is data loss without
 * anyone deleting anything: two devices that each recorded runs kept only
 * whichever copy the pull happened to take, and the dungeon pace figures are
 * computed from what is left. A union by run identity is the only fold that
 * cannot lose a run. See utils/sync-merge-registry.js.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_KEY,
    merge: (local, incoming) =>
        mergeRunHistories(
            local,
            incoming,
            dungeonTrackerStorage.deletedIdentities(),
            dungeonTrackerStorage.clearedAt(),
            dungeonTrackerStorage.clearKeep()
        ),
    pull: (local, incoming, context) =>
        mergeRunHistories(
            local,
            incoming,
            dungeonTrackerStorage.deletedIdentities(),
            syncClearEpoch(context),
            mergeClearKeeps(dungeonTrackerStorage.clearKeep(), context?.download?.[RUNS_CLEAR_KEEP_KEY])
        ),
    label: 'Dungeon run history',
});

/*
 * And the runs removed one at a time beside it, folded as a union — a removal
 * is forward-only exactly as a clear is, and a peer that never saw one holds
 * the run still. Without this key every single removal was undone by the next
 * pull: a run deleted by hand, an outlier the scrub dropped, and worst, the
 * broken copy a date repair replaced — the repair changes a run's identity, so
 * the mangled twin came back *beside* the mended one and poisoned the pace
 * median rather than merely reappearing.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_DELETED_KEY,
    merge: (local, incoming) =>
        mergeDeletedRunsForSync(local, incoming, dungeonTrackerStorage.clearedAt(), dungeonTrackerStorage.clearKeep()),
    pull: (local, incoming, context) =>
        mergeDeletedRunsForSync(
            local,
            incoming,
            syncClearEpoch(context),
            mergeClearKeeps(dungeonTrackerStorage.clearKeep(), context?.download?.[RUNS_CLEAR_KEEP_KEY])
        ),
    label: 'Dungeon runs removed',
});

/*
 * The clear epoch beside it, so "Delete all run history" is not undone by the
 * union above the moment a peer that never saw it pushes its copy back.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_CLEARED_KEY,
    merge: mergeClearEpochs,
    label: 'Dungeon run history clear',
});

/*
 * The run that clear spared, folded by taking the later clear's record. Without a fold a pull would overwrite it
 * with another device's, and the run in progress would be dropped by the epoch on the next load.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_CLEAR_KEEP_KEY,
    merge: mergeClearKeeps,
    label: 'Dungeon run history clear exception',
});

/*
 * The date-order repair marker, folded the same forward-only way. Without a
 * fold a pull from a device that has not run the one-time repair would clear
 * this device's marker and set the pass going again — over records it has
 * already mended, which is the one input it was never designed for.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_DATE_REPAIR_BACKUPS_KEY,
    merge: mergeRunRepairBackups,
    label: 'Dungeon run date-order repair backups',
});

registerSyncMerge({
    store: RUNS_STORE,
    key: RUNS_DATE_REPAIR_KEY,
    merge: maxEpoch,
    label: 'Dungeon run date-order repair',
    // Written once, by `repairSwappedDateRuns`, as a bare stamp that never goes backwards
    liveSafe: true,
});

/*
 * And the per-dungeon average baselines, folded one entry at a time. Without a
 * fold a pull would write the whole map over, which is a marker set on this
 * device coming undone — the resurrection shape the clear watermark above
 * already had to be given a fold to avoid.
 */
registerSyncMerge({
    store: RUNS_STORE,
    key: AVERAGE_BASELINE_KEY,
    merge: mergeAverageBaselines,
    label: 'Dungeon average baselines',
});

export default dungeonTrackerStorage;
