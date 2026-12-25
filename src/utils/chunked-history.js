/**
 * Append-only history, stored as records rather than as one array.
 *
 * ## The write amplification this exists to end
 *
 * A recorder that keeps its history in a single key does the same three things
 * on every event: read the whole array, push one entry, write the whole array
 * back. The cost of recording one loot drop is therefore the size of every loot
 * drop already recorded, and it grows for as long as the player keeps playing —
 * which is the shape of every quota failure this script has had. The loot log
 * rewrote five hundred entries per `loot_log_updated`; the alchemy trackers
 * rewrote every session ever, immediately, on every completed action.
 *
 * Splitting the array over several keys makes the write proportional to what
 * changed instead of to what is kept. A new entry lands in one record; the other
 * records are untouched, so IndexedDB never sees them.
 *
 * ## Chunks, not one key per entry
 *
 * A key per entry would make every write minimal, and would also put a thousand
 * keys per character into a store whose soft budget is measured in hundreds (see
 * `STORE_KEY_BUDGETS` in `core/storage.js`). Grouping entries by the hour, day or
 * month they belong to keeps both numbers small: the record written is the
 * current bucket, which holds the handful of entries recorded since the bucket
 * opened, and the key count grows with calendar time rather than with events.
 *
 * ## What the callers keep
 *
 * Nothing above this changes shape. A recorder still holds its history as one
 * array, still hands the whole array to `save()`, and still gets the whole array
 * back from `load()`. The diff against the last known state is what turns a
 * whole-array save into a one-record write, so the call sites did not have to
 * learn about chunking to stop paying for it.
 *
 * ## Migration, and what happens when the disk is full
 *
 * The legacy single-array key is split on the first read and then deleted. If
 * the split cannot be written — which on a full disk is exactly when it matters —
 * the legacy key is left alone and the recorder keeps using it. A migration that
 * bricked the history the moment storage filled up would be worse than the write
 * amplification it was meant to fix.
 */

import storage from '../core/storage.js';
import { registerSyncMerge, registerSyncRetention, onSyncPullApplied } from './sync-merge-registry.js';

/**
 * Prefixes whose sync merge is already registered, each with the store that registered it (which knows how its
 * entries are identified; see `restoredTombstones`).
 *
 * Registration happens per constructed store, and a store is a module-scope
 * singleton — but tests build several, and a duplicate registration would put
 * a second identical entry in the registry's list for no gain.
 */
const registeredPrefixes = new Map();

/**
 * How long a deletion is remembered.
 *
 * A tombstone only has to outlive the slowest round trip between two devices —
 * the other machine being switched on, pulling, and pushing back. A month
 * covers a laptop left shut over a holiday; past that the deletion is dropped
 * and the key stops growing, which is the same trade `custom-tabs-data.js`
 * makes for the same reason. An expired tombstone degrades to the behaviour
 * this file had before it existed (a peer still holding the entry revives it),
 * never to losing an entry nobody deleted.
 */
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Most deletions one record remembers, newest kept.
 *
 * Thirty days of unbounded deleting is bounded by nothing at all, and this key
 * is rewritten whenever it changes — an unbounded one would reintroduce the
 * write amplification this whole module exists to end. The newest deletion is
 * the one a peer has least likely seen, so the oldest are evicted first.
 */
export const MAX_TOMBSTONES = 500;

/**
 * Below this many dropped entries a fold is never refused: a two-entry history
 * has no majority worth protecting, and the refusal is about accidents of
 * scale rather than about single deletions.
 */
const MASS_DELETE_FLOOR = 2;

/** Two digits, for a date part */
const pad = (value) => String(value).padStart(2, '0');

/**
 * A cheap content hash of an entry, for "has this copy been touched since?".
 *
 * FNV-1a over the entry's JSON. It is not the entry's identity — that is the
 * caller's `identityOf` — but a stamp of the entry's *contents* at the moment
 * it was deleted, which is the only last-touched signal a generic store has:
 * these entries carry no `updatedAt`, and the one entry shape that mutates in
 * place (the loot log's live session, whose `endTime` and `actionCount` are
 * rewritten while it runs) changes its JSON every time it is touched.
 *
 * `legacyIds` is alias metadata a fold adds to the winner (the ids a run has been seen under), not
 * content: it is left out, so a tombstone filed before the fold — by an older client, or by this one
 * on a row that had not yet been folded — still matches the folded row.
 * @param {Object} entry - A history entry
 * @returns {string} An 8-ish character hash, or '' for an entry that will not serialise
 */
function fingerprintOf(entry) {
    let json;
    try {
        if (entry && typeof entry === 'object' && !Array.isArray(entry) && 'legacyIds' in entry) {
            const { legacyIds: _aliases, ...content } = entry;
            json = JSON.stringify(content);
        } else {
            json = JSON.stringify(entry);
        }
    } catch {
        return '';
    }
    if (typeof json !== 'string') return '';
    let hash = 0x811c9dc5;
    for (let index = 0; index < json.length; index += 1) {
        hash ^= json.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16);
}

/**
 * A stored tombstone map, absent or corrupt one included.
 *
 * The shape is `id → {at, fp, bulk, rev?}`: when the deletion happened, what
 * the entry looked like when it did, whether it came from a whole-record
 * `clear()` rather than from a single-entry deletion, and — for a store that
 * names a `revisionOf` — how far along the deleted copy was.
 * @param {*} value - What was under the tombstone key
 * @returns {Object<string, {at: number, fp: string, bulk: boolean, rev?: number}>} The map
 */
function stonesOf(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [id, stone] of Object.entries(value)) {
        if (!stone || typeof stone !== 'object') continue;
        const at = Number(stone.at);
        out[id] = {
            at: Number.isFinite(at) ? at : 0,
            fp: typeof stone.fp === 'string' ? stone.fp : '',
            bulk: stone.bulk === true,
        };
        if (Number.isFinite(stone.rev)) out[id].rev = stone.rev;
        if (stone.restored === true) out[id].restored = true;
    }
    return out;
}

/**
 * Whether a stone is a restore mark: "this row was put back on purpose at `at`", not a deletion.
 *
 * A backup restore files one in place of each deletion of a row it puts back (see `restoredTombstones`). It
 * deletes nothing, and it sits under the row's id like a stone, so the per-id rule every merge already has (the
 * later `at` wins, `mergeTombstones`) makes the restore beat an older deletion on every device that syncs it,
 * and a deletion made after the restore beat the mark.
 *
 * Shaped `{at, fp: '', bulk: false, restored: true}` so that an older build, which reads a stone back as
 * `{at, fp, bulk, rev?}` and drops `restored`, still cannot delete with it: no fingerprint and no revision
 * match nothing (`_matchingStone`). That stripped shape counts as a mark here too. A real deletion never has
 * it unless its row would not serialize, and such a stone matches nothing either.
 * @param {*} stone - A normalized stone
 * @returns {boolean} True for a restore mark
 */
function isRestoreMark(stone) {
    if (!stone || typeof stone !== 'object') return false;
    if (stone.restored === true) return true;
    return stone.fp === '' && stone.bulk !== true && !Number.isFinite(stone.rev);
}

/**
 * @param {number} at - When the row was put back, epoch ms
 * @returns {{at: number, fp: string, bulk: boolean, restored: boolean}} A restore mark (see `isRestoreMark`)
 */
function restoreMark(at) {
    return { at, fp: '', bulk: false, restored: true };
}

/**
 * Forget deletions older than `TOMBSTONE_MAX_AGE_MS`, then hold the rest to
 * `MAX_TOMBSTONES`, newest first.
 * @param {Object<string, Object>} stones - The map, mutated in place
 * @param {number} [now] - Clock, for tests
 * @returns {boolean} Whether anything was dropped
 */
function ageTombstones(stones, now = Date.now(), ageFactor = 1) {
    let changed = false;
    for (const [id, stone] of Object.entries(stones)) {
        if (now - stone.at < TOMBSTONE_MAX_AGE_MS * ageFactor) continue;
        delete stones[id];
        changed = true;
    }
    return capTombstones(stones) || changed;
}

/**
 * Hold a map to `MAX_TOMBSTONES`, newest first.
 * @param {Object<string, Object>} stones - The map, mutated in place
 * @returns {boolean} Whether anything was dropped
 */
function capTombstones(stones) {
    const ids = Object.keys(stones);
    if (ids.length <= MAX_TOMBSTONES) return false;
    ids.sort((one, two) => stones[two].at - stones[one].at);
    for (const id of ids.slice(MAX_TOMBSTONES)) delete stones[id];
    return true;
}

/**
 * Fold two devices' tombstone maps, the later deletion winning per id.
 *
 * Registered as the sync merge for the tombstone key, so a deletion that only
 * one device knows about survives the pull that would otherwise write the
 * other device's map over it — which is the whole point: without this, a
 * device that had never deleted anything would erase the record of the
 * deletion and then push the entry back.
 * @param {*} local - This device's map
 * @param {*} incoming - The map coming down
 * @param {number} [now] - Clock, for tests
 * @param {{forUpload?: boolean}} [context] - `forUpload`: the fold builds the gist's copy, so both sides age
 * @returns {Object<string, Object>} The union, aged and capped
 */
export function mergeTombstones(local, incoming, now = Date.now(), context = null) {
    const out = stonesOf(local);
    // A pull allows this device's own twice the age, so a device that only pulls does not keep them for ever
    ageTombstones(out, now, context?.forUpload === true ? 1 : 2);
    const fresh = stonesOf(incoming);
    // `local` is kept as stored: its own expired stones leave when it loads (`_readTombs`) or writes, and
    // ageing them here made a fold of its own earlier upload read as a change, which latched a reload prompt
    // on a history that is not live-safe. Only what comes in is judged by the clock; an expired stone is
    // not news. An upload ages both sides, so the gist's map still sheds expired stones. The count cap
    // holds over the union.
    ageTombstones(fresh, now);
    for (const [id, stone] of Object.entries(fresh)) {
        const held = out[id];
        if (!held || stone.at > held.at) out[id] = stone;
        else if (stone.at === held.at && stone.bulk) out[id] = stone;
    }
    capTombstones(out);
    return out;
}

/**
 * The deletions key as a folded write leaves it: this store's map and the stored one, the later deletion
 * winning per id, less the stones this store removed because their entry outlived the deletion.
 *
 * Without the fold a write of the memory map replaces whatever a sync pull put under the key since the page
 * read it, which for a history that takes a pull without a reload is a peer's deletions erased.
 * @param {*} stored - The map on disk now
 * @param {*} value - This store's map
 * @param {Map<string, number>} revived - Stones removed on purpose (`id` to the `at` of the removed stone)
 * @returns {Object<string, Object>} The map to write
 */
function foldTombstones(stored, value, revived) {
    const out = mergeTombstones(value, stored);
    for (const [id, at] of revived || []) {
        if (out[id] && out[id].at <= at) delete out[id];
    }
    return out;
}

/**
 * A deletions map less the stones someone else took off disk since this store read them.
 *
 * A sync pull, or the gist repair, in another tab of this profile drops this device's stones for the entries
 * the gist brought back (`utils/full-backup.js`). A store that read the map before that, and writes it after,
 * would put those stones back and hide the restored entries for every device once the next push carries them.
 * A stone this store holds that the stored map lacks, and that this store read from disk at that deletion or
 * a later one, is that clear, and is left out. One it has not read from disk (a deletion made here and not yet
 * read back, or made again after the clear) is newer than anything taken off, and stays.
 * @param {Object} stones - The map about to be written; not mutated
 * @param {*} stored - What is on disk now
 * @param {Object<string, number>} seen - `id -> at` of every stone this store has read from disk
 * @param {number} [now] - The store's own clock, which the marks were stamped with
 * @returns {Object} `stones`, or a copy without the cleared ones
 */
function withoutClearedStones(stones, stored, seen, now = Date.now()) {
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return stones;
    let out = stones;
    for (const [id, stone] of Object.entries(stones)) {
        if (Object.hasOwn(stored, id) || !(seen[id] >= stone?.at)) continue;
        if (out === stones) out = { ...stones };
        delete out[id];
    }
    // A restore mark on disk newer than what this store holds for the id (a backup restored, or a pull that
    // carried one in, since this store read the map) stays: written over by the older deletion held in memory,
    // the restored row is hidden again, and the next push takes the deletion to every device
    let marked = false;
    for (const [id, mark] of Object.entries(stonesOf(stored))) {
        if (!isRestoreMark(mark) || now - mark.at >= TOMBSTONE_MAX_AGE_MS) continue;
        const held = out[id];
        if (held && !(Number(held.at) < mark.at)) continue;
        if (out === stones) out = { ...stones };
        out[id] = mark;
        marked = true;
    }
    if (marked) capTombstones(out);
    return out;
}

/**
 * Which bucket a timestamp falls in.
 *
 * UTC rather than local time, so a chunk id does not change meaning when the
 * player travels or the clocks go back — a record written in one zone has to be
 * found again from another.
 *
 * @param {number} t - Milliseconds since the epoch
 * @param {'month'|'day'|'hour'} granularity - How wide a bucket is
 * @returns {string} A sortable id: `YYYY-MM`, `YYYY-MM-DD` or `YYYY-MM-DDTHH`
 */
export function timeChunkId(t, granularity = 'month') {
    const date = new Date(Number.isFinite(t) ? t : 0);
    const month = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}`;
    if (granularity === 'month') return month;
    const day = `${month}-${pad(date.getUTCDate())}`;
    if (granularity === 'day') return day;
    return `${day}T${pad(date.getUTCHours())}`;
}

/**
 * The character ids a set of record keys names.
 *
 * Record keys are `<prefix>_<characterId>_<chunkId>`, so the id is the segment
 * between the prefix and the next underscore. Character ids are alphanumeric
 * (see `NETWORTH_SERIES_RE` in `utils/character-key.js`), which is what makes
 * that split unambiguous.
 *
 * @param {Array<string>} keys - Keys from one store
 * @param {string} prefix - The record prefix including its trailing underscore
 * @returns {Array<string>} Character ids, in key order, deduplicated
 */
export function idsFromRecordKeys(keys, prefix) {
    const ids = [];
    const seen = new Set();
    for (const key of keys || []) {
        if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const end = rest.indexOf('_');
        if (end <= 0) continue;
        const id = rest.slice(0, end);
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
    }
    return ids;
}

/**
 * Every record key in a store belonging to one character.
 *
 * @param {Array<string>} keys - Keys from one store
 * @param {string} prefix - The record prefix, without its trailing underscore
 * @param {string} charId - Whose records to pick out
 * @returns {Array<string>} Matching keys, in chunk-id order
 */
export function recordKeysFor(keys, prefix, charId) {
    const scoped = `${prefix}_${charId}_`;
    return (keys || []).filter((key) => typeof key === 'string' && key.startsWith(scoped)).sort();
}

/**
 * Record prefixes registered per store, for a per-character budget check.
 *
 * A chunked history writes many keys for one character — one per time bucket —
 * so a flat count of a store's keys adds every character's buckets together.
 * `STORE_KEY_BUDGETS` in `core/storage.js` is sized per character for exactly
 * the stores this file backs (its comments say so), so a flat total trips the
 * budget for any account with more than a handful of characters even when no
 * single one of them is anywhere near it. Recorded here as each
 * `ChunkedHistory` is built — module-scope singletons, constructed once, well
 * before any budget report runs — so `core/storage.js` can ask what the
 * busiest single character is doing instead, without importing this file:
 * that import already runs the other way, since this file needs `storage`.
 * @type {Map<string, Set<string>>} storeName -> prefixes
 */
const chunkedStorePrefixes = new Map();

/**
 * Note that a store now has a chunked recorder under this prefix.
 *
 * Idempotent: the pairs live in a `Set`, so a recorder built more than once in
 * a session — `createAlchemySessionStore` is called afresh on every gold-source
 * collection — registers the same pair again and changes nothing.
 * @param {string} storeName - Object store the records live in
 * @param {string} prefix - Record key prefix, without its trailing underscore
 */
function registerChunkedStore(storeName, prefix) {
    if (!storeName || !prefix) return;
    if (!chunkedStorePrefixes.has(storeName)) chunkedStorePrefixes.set(storeName, new Set());
    chunkedStorePrefixes.get(storeName).add(prefix);
}

/**
 * Count a `<prefix>_<charId>_<suffix>` key family that this file does not own.
 *
 * A per-character budget covers everything one character keeps in the store,
 * and not every such key family goes through `ChunkedHistory`. `networthHistory`
 * budgets twenty-five item-level detail snapshots per character beside the
 * series chunks (see `STORE_KEY_BUDGETS`), and those are written key by key by
 * `networth-history.js`; left unregistered they vanish from the per-character
 * count, so the budget can no longer see them grow — and they are deleted
 * fire-and-forget, which is exactly how a key family leaks.
 *
 * The key must carry a chunk-like third segment: the id is read as the run up
 * to the next underscore, so a two-segment `<base>_<charId>` key is ignored,
 * which is what keeps a legacy key out of the count.
 * @param {string} storeName - Object store the keys live in
 * @param {string} prefix - Key prefix, without its trailing underscore
 * @returns {void}
 */
export function registerCharacterScopedPrefix(storeName, prefix) {
    registerChunkedStore(storeName, prefix);
}

/**
 * The most chunk-history records any single character has in a store.
 *
 * Sums every registered prefix's contribution per character first — a store
 * such as `xpHistory` chunks two independent series (skills, abilities) under
 * different prefixes, and a character's real footprint is both together — then
 * reports the busiest character rather than the account total, which is the
 * number `STORE_KEY_BUDGETS`'s per-character comments are actually about.
 *
 * @param {string} storeName - The store to check
 * @param {Array<string>} keys - Every key currently in the store
 * @returns {number|null} The busiest character's key count, or null when
 *   nothing chunked in this file writes to that store — a flat count is then
 *   the right answer, and the caller should fall back to it
 */
export function maxRecordsPerCharacter(storeName, keys) {
    const prefixes = chunkedStorePrefixes.get(storeName);
    if (!prefixes || prefixes.size === 0) return null;

    const perCharacter = new Map();
    for (const prefix of prefixes) {
        for (const id of idsFromRecordKeys(keys, `${prefix}_`)) {
            const count = recordKeysFor(keys, prefix, id).length;
            perCharacter.set(id, (perCharacter.get(id) || 0) + count);
        }
    }

    let max = 0;
    for (const count of perCharacter.values()) max = Math.max(max, count);
    return max;
}

/**
 * A history kept as one record per time bucket.
 *
 * @param {Object} options - Wiring
 * @param {string} options.storeName - Object store the records live in
 * @param {string} options.prefix - Record key prefix, e.g. `lootLogRec`
 * @param {Function} options.legacyKey - `(charId) => string`, the pre-split single key
 * @param {Function} options.groupOf - `(entry) => string`, which chunk an entry belongs to
 * @param {Function} options.compare - Sort comparator for the assembled array
 * @param {boolean} [options.immediate] - Skip write debouncing, for recorders that did
 * @param {Function} [options.identityOf] - `(entry) => string`, what makes two entries the
 *   same entry when two copies of the history are folded together. Defaults to the entry's
 *   JSON, which is a deep-equality test and is right for any history whose entries are plain
 *   data; a recorder whose entries carry a mutable field (an in-progress session's `endTime`)
 *   should name its stable id instead.
 * @param {Function} [options.mergeCopies] - `(a, b) => entry`, the one entry two copies of the
 *   same entry (same `identityOf`) become. Without it the first copy met is kept and the other
 *   dropped, which is right for an entry that is written once. A recorder that rewrites one
 *   entry in place — a day's running totals — names its own rule, because the two copies a
 *   sync brings together are an older and a newer version of it and only the recorder knows
 *   which is which. Given one, a read also folds any copies already sitting side by side on
 *   disk, and writes the folded chunk back.
 * @param {Function} [options.pruneEntries] - `(entries) => entries`, the owner's own retention applied
 *   to one chunk's worth of entries (rows past a date, points thinned to a daily outline). A sync fold
 *   runs its result through it, because a union with a peer's copy otherwise hands back exactly what the
 *   owner pruned: the peer still holds it, this device prunes it again on its next save, and the next
 *   pull brings it back, for good. Must match what the owner does to a chunk it holds.
 * @param {Function} [options.pruneIncoming] - `(entries) => entries`, the owner's retention applied only to
 *   the entries a PULL would add: those the gist holds and this device does not. A pull never removes an entry
 *   this device holds (the owner prunes its own, and a history it has not touched for a while is still its
 *   own), but it stops taking back what the owner pruned. Uploads are not pruned by it.
 * @param {Function} [options.legacyIdentitiesOf] - `(entry) => Array<*>`, the identities an entry had under
 *   an earlier `identityOf`. A deletion recorded under one of them still applies, and a new deletion is
 *   filed under them as well, so a device still running the earlier build honors it too.
 * @param {Function} [options.clock] - `() => ms`, what a deletion or a restore mark is stamped with; this device's
 *   clock without it. It has to be the clock `editedAtOf` reads its times from, since the two are compared
 * @param {Function} [options.editedAtOf] - `(entry) => number`, when a copy was last deliberately edited (ms). With a
 *   `revisionOf`, a copy edited after a tombstone was made is not covered by its revision rule: the edit post-dates the
 *   deletion, so it is not an older snapshot of what was deleted. Only the exact deleted copy (same fingerprint) still
 *   matches.
 * @param {Function} [options.revisionOf] - `(entry) => number`, how far along a copy of an entry that is
 *   rewritten in place has got (a session's action count). A tombstone then also deletes any copy no further
 *   along than the one deleted — an older snapshot a peer still holds — where without it only the exact
 *   deleted copy (same fingerprint) is matched. A copy further along has outlived the deletion.
 * @param {boolean} [options.liveSafe] - Opt in to taking a sync pull without a reload: the records and the
 *   deletions key are registered live-safe, so the pull's keys are not latched, and the store re-reads what a
 *   pull wrote (`refresh`, `onRefreshed`). Only for a history whose every write already goes through the folding
 *   chunk write and whose deletions key is written folded (see `_writeTombs`); the default is the latch
 * @param {string} [options.floorPrefix] - Key prefix of a per-character retention floor marker
 *   (`<floorPrefix>_<charId>_...`) that sync's retention rule reads. A pull that writes one (or that deletes
 *   chunks of this history) makes a live-safe store re-read, so entries retention removed leave memory too
 * @param {string} [options.label] - Module name for log lines
 * @returns {ChunkedHistory} The store
 */
export function createChunkedHistory(options) {
    return new ChunkedHistory(options);
}

/**
 * The deletion keys a backup restore has to mark so the records it puts back are not hidden again.
 *
 * A deletion is remembered for 30 days and applied on every read. A backup made before a history's first
 * deletion carries its records and no deletions key, so the restore left this device's in place and the next
 * read dropped every row it had just put back. Taking this device's deletion off was not enough either: the gist
 * still lists it, and the next pull put it back. So each deletion this device holds of a row the restore puts
 * back is replaced by a restore mark (`_stonesWithout`), which wins over it on every device it syncs to.
 *
 * A deletions key the restore carries (a backup made after some deletion, or one the restore already reconciled)
 * is still written as carried, with marks added for the rows this device had deleted. A row the carried map
 * itself deletes is left to it. A deletion this device never received (made elsewhere and not yet pulled) has
 * nothing here to be marked against, and still applies when it arrives.
 * @param {string} storeName - Object store being restored
 * @param {Record<string, *>} entries - What the restore is about to write
 * @param {function(string): (number|null)} [keepThrough] - For a deletions key the backup should have carried and
 *   does not: the backup's time. This device's deletions made by then were known to the backup and stand, as they
 *   would had it carried them
 * @returns {Array<{key: string, clear: function(*): (Object|null)}>} For each deletions key of a character the
 *   restore puts rows back for: its key, and what to store there given what this device has stored there now,
 *   null when nothing there hides a restored row (the restore then writes what it carries, or nothing)
 */
export function restoredTombstones(storeName, entries, keepThrough = () => null) {
    const found = [];
    for (const [scope, history] of registeredPrefixes) {
        if (scope !== `${storeName}:${history.prefix}`) continue;
        const legacyBase = history._legacyBase();
        /** deletions key -> the rows the restore holds for that character */
        const rowsByKey = new Map();
        for (const [key, rows] of Object.entries(entries)) {
            if (!Array.isArray(rows) || rows.length === 0) continue;
            let charId = null;
            if (key.startsWith(`${history.prefix}_`)) {
                charId = key.slice(history.prefix.length + 1).split('_')[0];
            } else if (legacyBase && key.startsWith(`${legacyBase}_`)) {
                charId = key.slice(legacyBase.length + 1);
                if (history.legacyKey(charId) !== key) continue;
            }
            if (!charId) continue;
            const tombKey = history.tombKey(charId);
            if (!rowsByKey.has(tombKey)) rowsByKey.set(tombKey, []);
            rowsByKey.get(tombKey).push(...rows);
        }
        for (const [key, rows] of rowsByKey) {
            if (!Object.hasOwn(entries, key)) {
                const through = keepThrough(key);
                const known = (stones) =>
                    Object.fromEntries(Object.entries(stones).filter(([, stone]) => stone.at <= through));
                found.push({
                    key,
                    clear: (stored) => {
                        const stones = stonesOf(stored);
                        return history._stonesWithout(stones, rows, through === null ? null : known(stones));
                    },
                });
                continue;
            }
            const carried = entries[key];
            const carriedStones = stonesOf(carried);
            found.push({
                key,
                clear: (stored) => {
                    const marked = history._stonesWithout(stonesOf(stored), rows, carriedStones);
                    if (!marked) return null;
                    // Only the marks are taken from this device's map: the rest of it is what the carried one replaces
                    const out = carried && typeof carried === 'object' && !Array.isArray(carried) ? { ...carried } : {};
                    let added = false;
                    for (const [id, stone] of Object.entries(marked)) {
                        if (stone.restored !== true || (out[id] && !(Number(out[id].at) < stone.at))) continue;
                        out[id] = stone;
                        added = true;
                    }
                    return added ? out : null;
                },
            });
        }
    }
    return found;
}

/**
 * The rows of a backup that its own deletions hid when it was made, for a restore that has to leave those deletions
 * out (one of the character's chunks is missing from the file). A deleted row stays in its chunk on disk for as long
 * as another chunk cannot be read, so without its deletion it came back.
 *
 * Judged as the history itself would have on that day: a deletion that had aged out, a copy written since and a set
 * of deletions its mass-delete rule refuses hide nothing, and the rows stay.
 * @param {string} storeName - Object store
 * @param {Record<string, *>} entries - What the backup carries for the store
 * @param {Set<string>} deletions - Deletions keys that will not be restored
 * @param {number|null} at - When the backup was made, epoch ms; null for now
 * @returns {Set<Object>} The hidden rows, the very objects in `entries`
 */
export function rowsHiddenInBackup(storeName, entries, deletions, at) {
    const hidden = new Set();
    for (const [scope, history] of registeredPrefixes) {
        if (scope !== `${storeName}:${history.prefix}`) continue;
        const rowsByKey = new Map();
        for (const [key, rows] of Object.entries(entries)) {
            if (!Array.isArray(rows)) continue;
            const tombKey = chunkDeletionsKey(storeName, key);
            if (!tombKey || !tombKey.startsWith(history.tombKey('')) || !deletions.has(tombKey)) continue;
            if (!Object.hasOwn(entries, tombKey)) continue;
            rowsByKey.set(tombKey, (rowsByKey.get(tombKey) || []).concat(rows.filter((row) => row !== null)));
        }
        for (const [tombKey, rows] of rowsByKey) {
            const stones = { ...stonesOf(entries[tombKey]) };
            for (const row of history._applyTombstones(rows, stones, at ?? history.clock()).dropped) hidden.add(row);
        }
    }
    return hidden;
}

/**
 * The deletions key that acts on one chunk (or the pre-split record) of a chunked history.
 * @param {string} storeName - Object store
 * @param {string} key - Storage key
 * @returns {string|null} The key, or null when `key` is no chunked history's record
 */
export function chunkDeletionsKey(storeName, key) {
    for (const [scope, history] of registeredPrefixes) {
        if (scope !== `${storeName}:${history.prefix}`) continue;
        if (key.startsWith(`${history.prefix}_`)) {
            return history.tombKey(key.slice(history.prefix.length + 1).split('_')[0]);
        }
        const legacyBase = history._legacyBase();
        if (!legacyBase || !key.startsWith(`${legacyBase}_`)) continue;
        const charId = key.slice(legacyBase.length + 1);
        if (history.legacyKey(charId) === key) return history.tombKey(charId);
    }
    return null;
}

class ChunkedHistory {
    constructor({
        storeName,
        prefix,
        legacyKey,
        groupOf,
        compare,
        immediate = false,
        identityOf,
        mergeCopies,
        pruneEntries,
        pruneIncoming,
        legacyIdentitiesOf,
        revisionOf,
        editedAtOf,
        clock,
        liveSafe = false,
        floorPrefix = null,
        label = 'ChunkedHistory',
    }) {
        this.storeName = storeName;
        this.prefix = prefix;
        this.legacyKey = legacyKey;
        this.groupOf = groupOf;
        this.compare = compare;
        this.immediate = immediate;
        this.identityOf = identityOf || defaultIdentity;
        /** True when `identityOf` is the caller's, so a stone may still be keyed by the old JSON */
        this._customIdentity = typeof identityOf === 'function';
        this.mergeCopies = typeof mergeCopies === 'function' ? mergeCopies : null;
        this.pruneEntries = typeof pruneEntries === 'function' ? pruneEntries : null;
        this.pruneIncoming = typeof pruneIncoming === 'function' ? pruneIncoming : null;
        this.legacyIdentitiesOf = typeof legacyIdentitiesOf === 'function' ? legacyIdentitiesOf : null;
        this.revisionOf = typeof revisionOf === 'function' ? revisionOf : null;
        this.editedAtOf = typeof editedAtOf === 'function' ? editedAtOf : null;
        this.clock = typeof clock === 'function' ? clock : () => Date.now();
        this.liveSafe = liveSafe === true;
        this.floorPrefix = typeof floorPrefix === 'string' && floorPrefix ? floorPrefix : null;
        this.label = label;

        /** Whose records are in memory */
        this._charId = null;
        /** Whether a read has happened for that character */
        this._loaded = false;
        /** The assembled array, which is the truth between flushes */
        this._entries = [];
        /** chunkId → {json, count} last written for it, so a save can write only what moved */
        this._snapshot = new Map();
        /** Chunk writes queued and not yet settled, so `onLanded` can wait for earlier saves too */
        this._inFlightWrites = new Set();
        /**
         * The loaded character's deletions, `id → {at, fp, bulk}`.
         *
         * Read with the records and consulted wherever an entry could come
         * back: `_union`, for a copy folding in from a peer, and the read
         * itself, for one a pull has already written to disk.
         */
        this._tombs = {};
        /**
         * Whether the split failed and the legacy key is still the record.
         *
         * Set when a migration could not be written — a full disk, a database
         * that will not answer. Reads and writes then go to the legacy key as
         * they always did, and the next session tries the split again.
         */
        this._legacy = false;

        /**
         * The character whose last read could not be made at all.
         *
         * Distinct from "not loaded": a load superseded by a character switch
         * read fine and is simply not ours to commit, and `save()` still writes
         * for it. A read that *failed* means the disk holds entries this store
         * has never seen, and writing the caller's list over them is the one
         * thing that must not happen.
         */
        this._unreadableFor = null;

        /**
         * chunkId → every identity this store has held for that chunk since the
         * character was read: the chunk as read, and every version written since.
         *
         * What a chunk write folds against. An entry on disk that memory lacks is
         * either one this store let go of — a deletion, a window sliding past it —
         * or one it has never seen: another tab's save, or another device's,
         * brought in by a sync pull. Only the second kind is folded back in, and
         * this set is what tells them apart. Built lazily, the first time a chunk
         * is written, from the serialization the snapshot already holds.
         * @type {Map<string, Set<*>>}
         */
        this._known = new Map();
        /**
         * Entries a chunk write found on disk and folded in, which the caller has
         * not been handed yet (`id → entry`).
         *
         * A caller keeps its own copy of the history and hands it whole to every
         * `save()`. An entry it has never seen is missing from that list, and
         * without this the next save would read its absence as a deletion. Each
         * save puts these back into the list it was given; a `load()` hands them
         * over, and from then on they are the caller's to keep or drop.
         * @type {Map<*, Object>}
         */
        this._adopted = new Map();
        /**
         * chunkId -> identities deleted here whose chunk write has not settled yet. That write takes them off disk
         * itself; a later one that still finds a deleted row there asks the stored deletions first (`_settleDoubted`)
         * @type {Map<string, Set<*>>}
         */
        this._justDeleted = new Map();

        /**
         * Tombstones this store removed because their entry outlived the deletion (`id -> at` of the stone),
         * so a folded write of the deletions key does not bring them back from disk.
         * @type {Map<string, number>}
         */
        this._revived = new Map();
        /**
         * Per character, `id -> at` of every deletion this store has read from the deletions key: only what a
         * read found on disk, so a stone missing there now was taken off by someone else (see `_writeTombs`).
         * @type {Map<string, Object<string, number>>}
         */
        this._seenStones = new Map();
        /** A pull's download -> the restore marks it carries for the loaded character; see `_downloadMarks` */
        this._marksByDownload = new WeakMap();
        /** Called with `(charId, entries)` when a pull brought entries memory lacked; see `onRefreshed` */
        this._refreshListeners = new Set();

        /** The read in flight, so two concurrent `load()`s share one */
        this._loading = null;
        /** Which read is current, so one abandoned by `forget()` does not commit */
        this._loadToken = 0;

        registerChunkedStore(storeName, prefix);
        this._registerSyncMerge();
        /** Stops listening for pulls; see `dispose` */
        this._unsubscribePull = this.liveSafe
            ? onSyncPullApplied((written, deleted) => this._onPulled(written, deleted))
            : null;
    }

    /**
     * Teach a sync pull how to combine two devices' copies of one chunk.
     *
     * Without this, a chunk key arriving in a pull is written whole — the
     * remote's entries for that hour/day/month replacing this device's,
     * because `importEverything` writes keys and knows nothing about what is
     * inside them. Every chunked history is append-only, so the union is the
     * only reading of "apply the remote copy" that does not throw away entries
     * one side has never seen.
     *
     * The matcher is the record prefix, which covers every character and every
     * chunk of this history in one registration. The merge is pure: it reads
     * nothing and writes nothing, which is what the registry requires.
     *
     * **The legacy key needs the same cover.** The record prefix deliberately
     * cannot match it — `lootLogRec_` against `lootLog_<id>`, `prodIncomeRec_`
     * against `prodIncome_<id>` — which is what keeps a character id from being
     * read as a chunk id, and is also why nothing claimed the legacy key at all.
     * A store whose split could not be written stays in `_legacy` mode and keeps
     * the whole array there (see `save()`), so on that device a pull replaced
     * the entire history with the remote's copy. The split fails on a full disk,
     * which is exactly when losing entries is least affordable. Same union, one
     * more registration.
     * @private
     */
    _registerSyncMerge() {
        if (!this.storeName || !this.prefix) return;
        const scope = `${this.storeName}:${this.prefix}`;
        if (registeredPrefixes.has(scope)) return;
        registeredPrefixes.set(scope, this);

        /**
         * The union, when both sides are arrays. Either side being something
         * else is a key that is not this history's after all, and the safe
         * reading of that is the whole-key write it would have had.
         * @param {*} local - This device's value
         * @param {*} incoming - The value coming down
         * @param {Object} [context] - The fold context (`forUpload`, and the gist's keys as `download`)
         * @param {Object} [stones] - The deletions to judge the incoming side by: the loaded character's, less
         *   those a restore mark among the gist's keys overrules (`_stonesForPull`)
         * @returns {*} Merged
         */
        const merge = (local, incoming, context, stones = this._stonesForPull(context?.download)) => {
            if (!Array.isArray(local)) return incoming;
            if (!Array.isArray(incoming)) return local;
            let offered = incoming;
            if (this.pruneIncoming && !context?.forUpload) {
                // A pull: `local` is this device's copy and `incoming` the gist's. Only gist-only entries
                // the owner would already have pruned are left out
                try {
                    const held = new Set(local.map((entry) => this._identity(entry)));
                    const fresh = incoming.filter((entry) => !held.has(this._identity(entry)));
                    const kept = new Set(this.pruneIncoming(fresh));
                    offered = incoming.filter((entry) => !fresh.includes(entry) || kept.has(entry));
                } catch (error) {
                    console.error(`[${this.label}] Pruning the incoming entries failed; keeping them:`, error);
                    offered = incoming;
                }
            }
            const united = this._union(local, offered, stones);
            let result = united;
            if (this.pruneEntries) {
                try {
                    const pruned = this.pruneEntries(united);
                    if (Array.isArray(pruned)) result = pruned;
                } catch (error) {
                    console.error(`[${this.label}] Pruning a folded chunk failed; keeping the union:`, error);
                }
            }
            // The union is always sorted; a copy written in append order is the same
            // content in another order. Folding in nothing new is not a change, so
            // hand back the copy held rather than a reordering of it (a pull of what
            // this device already has would otherwise write and say "combined")
            try {
                if (JSON.stringify(result) === JSON.stringify(this._sorted(local))) return local;
            } catch {
                // Unserializable entries: fall through to the fold
            }
            return result;
        };

        // The fold is orientation-sensitive: this device's copy is the base (it
        // wins ties, and `mergeCopies` meets it first) while tombstones and
        // `pruneIncoming` judge only the gist's side. So a pull always folds it
        // this way round. Declared as its own pull fold, which keeps the sync's
        // "this device moved" rule from turning it around: that would treat
        // the gist's expired and deleted entries as this device's and keep them.
        // Judged without the deletions a restore mark in the same download overrules (`_stonesForPull`)
        const pull = (local, incoming, context) => merge(local, incoming, null, this._stonesForPull(context?.download));

        registerSyncMerge({
            store: this.storeName,
            prefix: `${this.prefix}_`,
            label: `${this.label} records`,
            merge,
            // An upload offers everything: `pruneIncoming` is for what a pull writes here
            wantsContext: true,
            pull,
            // Every write of a record goes through `_writeChunk`'s fold, which keeps what a pull put on disk
            liveSafe: this.liveSafe,
        });

        // The deletions, under their own claim. Deliberately NOT
        // `${prefix}_tomb_`: that key would also match the record matcher
        // above, and `mergeForKey()`'s contract is that exactly one
        // registration owns a key — an overlap resolves to bundle import
        // order, which here would hand a tombstone map to the array union and
        // take the remote copy whole. `${prefix}Tomb_` cannot be read as a
        // record key by any of `recordKeysFor`, `idsFromRecordKeys` or the
        // record matcher, for the same reason the legacy stem cannot be.
        registerSyncMerge({
            store: this.storeName,
            prefix: `${this.prefix}Tomb_`,
            label: `${this.label} deletions`,
            merge: (local, incoming, context) => mergeTombstones(local, incoming, this.clock(), context),
            wantsContext: true,
            // Its own pull fold, two arguments: a pull never reads as an upload, and the sync's swapped-roles
            // branch is only taken by a registration whose pull fold is its merge
            pull: (local, incoming) => mergeTombstones(local, incoming, this.clock()),
            // Written folded (`_writeTombs`) and read only when the history loads, which applies them
            liveSafe: this.liveSafe,
        });

        // A chunk every row of which is deleted leaves the gist, before its deletions can expire. Absence is not a
        // deletion to sync (the upload keeps a key only the gist holds), so a chunk this device emptied stayed in
        // the gist for good, and once its stones aged out after `TOMBSTONE_MAX_AGE_MS` every device read its rows
        // back. Judged per upload and per download on the payload's own copies (`_wholeChunkDeleted`). Never a
        // local delete from a pull (`displaces: false`): this device's copy is removed by its own read, judged
        // against its own restore marks too (`_read`)
        registerSyncRetention({
            store: this.storeName,
            prefix: `${this.prefix}_`,
            id: 'chunked-history-deleted',
            parse: () => null,
            displaces: false,
            supersededBy: (key, value, keys, valueOf) => this._wholeChunkDeleted(key, value, keys, valueOf),
        });

        const legacyBase = this._legacyBase();
        if (legacyBase) {
            registerSyncMerge({
                store: this.storeName,
                base: legacyBase,
                label: `${this.label} legacy key`,
                merge,
                wantsContext: true,
                pull,
                split: (key, value) => this._splitLegacy(legacyBase, key, value),
            });
        }
    }

    /**
     * The record keys a legacy key's entries would be split into, as `_migrate`
     * groups them, for sync to carry in place of a legacy key this device no
     * longer holds. Written back raw, the key is split and deleted on the next
     * read, and the gist hands it back on the next pull.
     *
     * Pure, like the merges. A value holding an entry with no chunk is not
     * split at all.
     * @param {string} legacyBase - The legacy key's stem
     * @param {string} key - A legacy key, `${legacyBase}_${charId}`
     * @param {*} value - Its value
     * @returns {Record<string, Array<Object>>|null} Record key → entries; null for a key or value it cannot split
     * @private
     */
    _splitLegacy(legacyBase, key, value) {
        if (!Array.isArray(value) || typeof key !== 'string' || !key.startsWith(`${legacyBase}_`)) return null;
        const charId = key.slice(legacyBase.length + 1);
        if (!charId || this.legacyKey(charId) !== key) return null;
        const grouped = this._group(value);
        let filed = 0;
        for (const bucket of grouped.values()) filed += bucket.length;
        // An entry with no chunk is one `_migrate` cannot file either; it keeps
        // the legacy key for it, so sync carries the key whole
        if (filed !== value.filter((entry) => entry != null).length) return null;
        const records = {};
        for (const [chunkId, bucket] of grouped) records[this.keyFor(charId, chunkId)] = bucket;
        return records;
    }

    /**
     * The unscoped stem of the legacy key, for the registration above.
     *
     * Every caller's `legacyKey` is `${base}_${charId}` — or, where a store
     * predates character scoping, the bare `base` for the id `'default'`. That
     * is precisely the shape `scopedKeyMatcher` covers, so the stem is all the
     * registry needs. It is derived rather than declared so a call site cannot
     * quietly opt out of sync cover by forgetting to pass it.
     * @returns {string|null} The stem, or null when `legacyKey` is not that shape
     * @private
     */
    _legacyBase() {
        if (typeof this.legacyKey !== 'function') return null;
        try {
            const probe = this.legacyKey('');
            if (typeof probe !== 'string' || !probe.endsWith('_')) return null;
            return probe.slice(0, -1) || null;
        } catch (error) {
            console.error(`[${this.label}] Could not derive the legacy key stem for sync:`, error);
            return null;
        }
    }

    /**
     * Whether a record key in a sync payload holds only rows its character's deletions cover, so it can leave the
     * gist (the retention rule registered in `_registerSyncMerge`).
     *
     * Judged on the payload's own values: the chunk as the payload holds it and the deletions key of the chunk's
     * own character beside it (in an upload, both sides folded; a restore mark there is not a deletion, see
     * `_stoneKeys`). A chunk is kept whenever anything is unsure: a value that is not a non-empty array, a row
     * that is null or has no identity, a row no live deletion matches (`_matchingStone`, the read's own test), no
     * deletions key in play, or a deletion the read would refuse as a mass delete over that character's chunks
     * in play (`_applyTombstones`).
     * @param {string} key - A record key, `${prefix}_${charId}_${chunkId}`
     * @param {*} value - Its value in the payload
     * @param {Array<string>} keys - Every key in play in the store
     * @param {(key: string) => *} valueOf - Any key's value in play
     * @returns {boolean} True when every row is deleted
     * @private
     */
    _wholeChunkDeleted(key, value, keys, valueOf) {
        if (typeof valueOf !== 'function' || !Array.isArray(value) || value.length === 0) return false;
        const scope = `${this.prefix}_`;
        if (typeof key !== 'string' || !key.startsWith(scope)) return false;
        const rest = key.slice(scope.length);
        const end = rest.indexOf('_');
        if (end <= 0 || end === rest.length - 1) return false;
        const charId = rest.slice(0, end);
        let stones;
        try {
            stones = stonesOf(valueOf(this.tombKey(charId)));
        } catch {
            return false;
        }
        if (Object.keys(stones).length === 0) return false;
        for (const row of value) {
            if (row === null || row === undefined) return false;
            const id = this._identity(row);
            if (id === undefined || id === null) return false;
            if (this._matchingStone(id, row, stones) === undefined) return false;
        }
        return !this._refusesMassDelete(charId, keys, valueOf, stones);
    }

    /**
     * Whether the read would refuse these deletions as a mass delete, counted over every chunk of the character
     * in play: more than `MASS_DELETE_FLOOR` rows dropped by ordinary (not `bulk`) deletions, and more than half of
     * them (`_applyTombstones`). Answered once per set of keys and character.
     * @param {string} charId - Whose chunks
     * @param {Array<string>} keys - Every key in play
     * @param {(key: string) => *} valueOf - Any key's value in play
     * @param {Object} stones - That character's deletions
     * @returns {boolean} True when the read would keep every row
     * @private
     */
    _refusesMassDelete(charId, keys, valueOf, stones) {
        let byChar = this._massDeleteAnswers?.get(keys);
        if (!byChar) {
            this._massDeleteAnswers ??= new WeakMap();
            byChar = new Map();
            if (keys && typeof keys === 'object') this._massDeleteAnswers.set(keys, byChar);
        }
        if (byChar.has(charId)) return byChar.get(charId);
        const scoped = `${this.prefix}_${charId}_`;
        let total = 0;
        let casual = 0;
        for (const key of keys || []) {
            if (typeof key !== 'string' || !key.startsWith(scoped)) continue;
            let rows;
            try {
                rows = valueOf(key);
            } catch {
                rows = null;
            }
            if (!Array.isArray(rows)) continue;
            for (const row of rows) {
                total += 1;
                if (row === null || row === undefined) continue;
                const match = this._matchingStone(this._identity(row), row, stones);
                if (match !== undefined && stones[match]?.bulk !== true) casual += 1;
            }
        }
        const refused = casual > MASS_DELETE_FLOOR && casual * 2 > total;
        byChar.set(charId, refused);
        return refused;
    }

    /**
     * The union of two copies of one bucket, in the comparator's order.
     *
     * Base first: an entry both sides have keeps this device's copy, which for
     * a session still being recorded is the one with the live figures in it.
     *
     * **Tombstones apply to the incoming side only.** An entry this device does
     * not hold and has a tombstone for is one the user deleted here, and the
     * union is what used to hand it straight back. This device's own entries
     * are never dropped here: a merge has no idea which character's chunk it
     * has been handed — `mergeForKey()` passes values, not keys — so the
     * tombstones in hand may belong to a different character than the chunk
     * does. Requiring the fingerprint to match as well as the id makes that
     * mistake need identical contents too, and the read path, which IS
     * character-scoped, is where a copy already on disk is filtered.
     * @param {Array<Object>} base - This device's entries
     * @param {Array<Object>} extra - The entries being folded in
     * @param {Object} [stones] - The tombstones to judge against; the loaded
     *   character's, except during a read, which has not committed its own yet
     * @returns {Array<Object>} The union
     * @private
     */
    _union(base, extra, stones = this._tombs) {
        const seen = new Set();
        const out = [];
        const held = new Set();
        for (const entry of base) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) held.add(id);
        }
        /** id → its index in `out`, so a second copy can be folded into the first */
        const at = new Map();
        for (const entry of [...base, ...extra]) {
            if (entry == null) continue;
            const id = this._identity(entry);
            // An entry with no usable identity cannot be deduplicated; keeping
            // it is the safe half of the choice
            if (id === undefined || id === null) {
                out.push(entry);
                continue;
            }
            if (seen.has(id)) {
                // A second copy of one entry: two versions of a row rewritten
                // in place, which the recorder's rule tells apart
                if (at.has(id)) out[at.get(id)] = this._mergeCopies(out[at.get(id)], entry);
                continue;
            }
            // A copy the tombstone matches is dropped without claiming the id, so a
            // later copy that was updated after the deletion is still judged on its own
            if (!held.has(id) && this._tombstoned(id, entry, stones)) continue;
            seen.add(id);
            at.set(id, out.length);
            out.push(entry);
        }
        return this._sorted(out);
    }

    /**
     * The one entry two copies of the same entry become.
     *
     * The first copy when no rule was given, which is what the union always
     * did; and the first copy as well when the rule throws, because keeping
     * one whole copy is never worse than keeping a half-built one.
     * @param {Object} first - The copy met first (this device's, in a fold)
     * @param {Object} second - The other copy
     * @returns {Object} The entry to keep
     * @private
     */
    _mergeCopies(first, second) {
        if (!this.mergeCopies) return first;
        try {
            return this.mergeCopies(first, second) ?? first;
        } catch (error) {
            console.error(`[${this.label}] Folding two copies of one entry failed:`, error);
            return first;
        }
    }

    /**
     * Fold copies of one entry that are already side by side in a history.
     *
     * A sync that ran before the recorder named its identity kept both copies
     * of a rewritten row, and every reader that sums rows counted that day
     * twice. Only a store with a `mergeCopies` rule is folded here: a store
     * without one reads exactly what it always read.
     * @param {Array<Object>} entries - The assembled history, sorted
     * @returns {{entries: Array<Object>, chunks: Set<string>}} The folded history,
     *   and the chunks that held a duplicate and so need writing back
     * @private
     */
    _collapse(entries) {
        const chunks = new Set();
        if (!this.mergeCopies) return { entries, chunks };
        const out = [];
        const at = new Map();
        for (const entry of entries) {
            const id = this._identity(entry);
            if (id === undefined || id === null) {
                out.push(entry);
                continue;
            }
            if (!at.has(id)) {
                at.set(id, out.length);
                out.push(entry);
                continue;
            }
            const index = at.get(id);
            const previous = out[index];
            out[index] = this._mergeCopies(previous, entry);
            try {
                chunks.add(String(this.groupOf(previous)));
                chunks.add(String(this.groupOf(entry)));
            } catch {
                // A chunk id that cannot be derived cannot be written back either
            }
        }
        if (chunks.size === 0) return { entries, chunks };
        return { entries: this._sorted(out), chunks };
    }

    /**
     * @param {Object} entry - A history entry
     * @returns {*} What `identityOf` makes of it, or undefined when it throws
     * @private
     */
    _identity(entry) {
        if (entry == null) return undefined;
        try {
            return this.identityOf(entry);
        } catch {
            return undefined;
        }
    }

    /**
     * Whether a tombstone applies to this copy of an entry.
     *
     * A tombstone whose fingerprint does not match the copy in hand does NOT
     * apply. That copy has been written since the deletion was recorded — the
     * loot log's live session gains `endTime` and `actionCount` for as long as
     * it runs — so it has already seen the deletion and kept the entry, and the
     * deletion is stale news. Same judgement `custom-tabs-data.js` makes
     * against a tab's `updatedAt`, against the only stamp these entries have.
     * @param {string} id - The entry's identity
     * @param {Object} entry - The copy being judged
     * @param {Object} stones - The tombstone map to look in
     * @returns {boolean} True when the entry should be dropped
     * @private
     */
    _tombstoned(id, entry, stones) {
        return this._matchingStone(id, entry, stones) !== undefined;
    }

    /**
     * The key of the tombstone that deletes this exact copy, if any.
     *
     * Both candidate keys are judged: an old build can leave a legacy-keyed
     * tombstone for one version of an entry while the current build files a
     * stable-id tombstone for another version of the same session, and a copy
     * must be dropped when either one matches its fingerprint.
     * @param {*} id - The entry's identity
     * @param {Object} entry - The copy being judged
     * @param {Object} stones - The tombstone map
     * @param {number} [now] - When the copy is judged, epoch ms
     * @returns {string|undefined} The matching key in `stones`, or undefined
     * @private
     */
    _matchingStone(id, entry, stones, now = this.clock()) {
        const keys = this._stoneKeys(id, entry, stones);
        if (keys.length === 0) return undefined;
        const fp = fingerprintOf(entry);
        const rev = this._revision(entry);
        for (const key of keys) {
            const stone = stones[key];
            // Aged out here as well as on the way in: a fold can run for hours
            // against a map that was read when the page loaded
            if (now - stone.at >= TOMBSTONE_MAX_AGE_MS) continue;
            if (stone.fp !== '' && stone.fp === fp) return key;
            // An older snapshot of the deleted copy — a peer's, or a partial row
            // folded into the one that was deleted — is no news to the deletion
            if (
                rev !== undefined &&
                Number.isFinite(stone.rev) &&
                rev <= stone.rev &&
                !this._editedAfter(entry, stone)
            ) {
                return key;
            }
        }
        return undefined;
    }

    /**
     * A tombstone map with every stone that would drop one of some entries replaced by a restore mark.
     *
     * A mark rather than nothing: the gist, and every device that has not seen the restore, still holds the
     * deletion, and the next pull's fold would put it back here (the later stone wins per id). A mark stamped
     * after it wins that fold instead, here and on every device the next push reaches, while a deletion made
     * after the restore still beats the mark. Stamped one past the deletion when this clock is behind the clock
     * that made it, so a slow clock here cannot lose the restore to the deletion it overrules.
     * @param {Object} stones - The tombstone map; not mutated
     * @param {Array<Object>} rows - Entries being put back on purpose
     * @param {Object} [skip] - Another map: a row one of its stones drops is left alone (a backup's own deletion)
     * @returns {Object|null} The map with marks, or null when no stone covers any of them
     * @private
     */
    _stonesWithout(stones, rows, skip = null) {
        const kept = { ...stones };
        const now = this.clock();
        let cleared = false;
        for (const row of rows) {
            if (row === null || row === undefined) continue;
            const id = this._identity(row);
            if (skip && this._matchingStone(id, row, skip) !== undefined) continue;
            // A mark is never a match (`_stoneKeys`), so this ends once every stone dropping the row is replaced
            for (let key = this._matchingStone(id, row, kept); key; key = this._matchingStone(id, row, kept)) {
                kept[key] = restoreMark(Math.max(now, kept[key].at + 1));
                cleared = true;
            }
        }
        return cleared ? kept : null;
    }

    /**
     * The loaded character's deletions, less those a restore mark in a pull's download overrules.
     *
     * A pull folds the records with the deletions this store holds in memory, and writes the deletions key in
     * the same pass: a row another device restored arrives with its mark, while memory still holds the deletion
     * the mark replaces, and was dropped from the fold. That chunk on disk then lacked the row until the gist's
     * copy of it changed again, which for an old month is never.
     * @param {Object<string, *>} [download] - Every key the download holds in this store (the pull's context)
     * @returns {Object} The map to judge the incoming side by: `this._tombs`, or a copy without the overruled
     * @private
     */
    _stonesForPull(download) {
        const stones = this._tombs;
        if (!download || typeof download !== 'object' || this._charId === null) return stones;
        const marks = this._downloadMarks(download);
        let out = stones;
        for (const [id, at] of marks) {
            const held = stones[id];
            if (!held || isRestoreMark(held) || !(held.at < at)) continue;
            if (out === stones) out = { ...stones };
            delete out[id];
        }
        return out;
    }

    /**
     * The restore marks a download carries for the loaded character (`id -> at`), read once per download.
     * @param {Object<string, *>} download - The pull's keys in this store
     * @returns {Map<string, number>} Marks still within `TOMBSTONE_MAX_AGE_MS`
     * @private
     */
    _downloadMarks(download) {
        const key = this.tombKey(this._charId);
        const cached = this._marksByDownload.get(download);
        if (cached?.key === key) return cached.marks;
        const marks = new Map();
        const now = this.clock();
        for (const [id, stone] of Object.entries(stonesOf(download[key]))) {
            if (isRestoreMark(stone) && now - stone.at < TOMBSTONE_MAX_AGE_MS) marks.set(id, stone.at);
        }
        this._marksByDownload.set(download, { key, marks });
        return marks;
    }

    /**
     * @param {Object} entry - A copy being judged
     * @param {{at: number}} stone - A tombstone
     * @returns {boolean} Whether the copy was deliberately edited after the deletion was made
     * @private
     */
    _editedAfter(entry, stone) {
        if (!this.editedAtOf) return false;
        try {
            return Number(this.editedAtOf(entry)) > stone.at;
        } catch {
            return false;
        }
    }

    /**
     * @param {Object} entry - A history entry
     * @returns {number|undefined} How far along this copy is, when the store measures it
     * @private
     */
    _revision(entry) {
        if (!this.revisionOf || entry == null) return undefined;
        try {
            const rev = this.revisionOf(entry);
            return Number.isFinite(rev) ? rev : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * @param {Object} entry - A history entry
     * @param {*} id - Its current identity, left out of the answer
     * @returns {Array<string>} The identities it had under an earlier `identityOf`, as tombstone keys
     * @private
     */
    _legacyIdentities(entry, id) {
        if (!this.legacyIdentitiesOf || entry == null) return [];
        try {
            const ids = this.legacyIdentitiesOf(entry);
            if (!Array.isArray(ids)) return [];
            return ids
                .filter((legacy) => legacy !== undefined && legacy !== null)
                .map(String)
                .filter((legacy) => legacy !== String(id));
        } catch {
            return [];
        }
    }

    /**
     * The tombstone a deletion of this copy leaves.
     * @param {Object} entry - The copy deleted
     * @param {number} at - When
     * @param {boolean} bulk - Whether a whole-record clear made it
     * @returns {{at: number, fp: string, bulk: boolean, rev?: number}} The stone
     * @private
     */
    _stoneFor(entry, at, bulk) {
        const stone = { at, fp: fingerprintOf(entry), bulk };
        const rev = this._revision(entry);
        if (rev !== undefined) stone.rev = rev;
        return stone;
    }

    /**
     * Every key an entry's tombstone could be filed under that exists.
     *
     * Its identity, and — for a store that named its own `identityOf` after it
     * had already been recording — the entry's JSON, which is what the identity
     * was when an older deletion was made. Without the second look, a deletion
     * recorded under the old identity would stop applying the day the store
     * changed, and a peer still holding the entry would hand it back.
     * @param {*} id - The entry's identity
     * @param {Object} entry - The entry
     * A restore mark (`isRestoreMark`) is not a deletion and is never one of them: it neither drops the entry
     * nor is it taken off as outlived (`_applyTombstones`), which would let the older deletion it overrules come
     * back with the next pull.
     * @param {Object} stones - The tombstone map
     * @returns {string[]} Keys present in `stones`, identity first
     * @private
     */
    _stoneKeys(id, entry, stones) {
        const keys = [];
        const deletes = (key) => Boolean(stones[key]) && !isRestoreMark(stones[key]);
        if (id !== undefined && id !== null && deletes(id)) keys.push(id);
        if (!this._customIdentity) return keys;
        // An id from before the store's identity last changed (the loot log's
        // `characterActionId`): a deletion filed under it is still a deletion
        for (const legacy of this._legacyIdentities(entry, id)) {
            if (deletes(legacy) && !keys.includes(legacy)) keys.push(legacy);
        }
        // Serialising every entry a fold meets is not free; a history nobody
        // has deleted from has no stone to find and must not pay for it
        for (const key in stones) {
            if (!Object.hasOwn(stones, key)) continue;
            const legacy = defaultIdentity(entry);
            if (legacy !== undefined && legacy !== id && deletes(legacy)) keys.push(legacy);
            break;
        }
        return keys;
    }

    /**
     * @param {string} charId - Whose record
     * @param {string} chunkId - Which bucket
     * @returns {string} The key that bucket lives under
     */
    keyFor(charId, chunkId) {
        return `${this.prefix}_${charId}_${chunkId}`;
    }

    /**
     * @param {string} charId - Whose deletions
     * @returns {string} The key this character's tombstones live under
     */
    tombKey(charId) {
        return `${this.prefix}Tomb_${charId}`;
    }

    /**
     * This character's deletions, aged and capped on the way in.
     *
     * Reads nothing when the key is not in the listing the caller already has,
     * so a history nobody has ever deleted from costs exactly the round trips
     * it always did.
     * @param {Array<string>} keys - The store's key listing
     * @param {string} charId - Whose deletions
     * @returns {Promise<{stones: Object, changed: boolean}>} The map, and whether ageing moved it
     * @private
     */
    async _readTombs(keys, charId) {
        const key = this.tombKey(charId);
        if (!keys.includes(key)) return { stones: {}, changed: false };
        try {
            const stones = stonesOf(await storage.get(key, this.storeName, null));
            this._noteSeenStones(charId, stones);
            const changed = ageTombstones(stones, this.clock());
            return { stones, changed };
        } catch (error) {
            console.error(`[${this.label}] Reading the deletion record failed:`, error);
            return { stones: {}, changed: false };
        }
    }

    /**
     * Persist a tombstone map (an empty one as `{}`, so the clear syncs). A live-safe history writes it
     * folded into the stored map (`foldTombstones`), so a pull's deletions are not written over.
     *
     * Fire and forget: nothing downstream waits on it, and a write that does
     * not land leaves the map exactly as it was on disk — which is the same
     * degradation an expired tombstone has.
     * @param {string} charId - Whose deletions
     * @param {Object} stones - The map to write
     * @param {Map<string, number>} [revived] - Stones this store removed on purpose, to keep out of the fold
     * @returns {Promise<*>} The write, for callers that must await it
     * @param {Array<Object>} [restored] - Entries being put back on purpose: a deletion of one, held or only
     *   stored, is written as a restore mark
     * @param {{map?: Object}} [report] - Given the map as written
     * @private
     */
    _writeTombs(charId, stones, revived = this._revived, restored = null, report = null) {
        const key = this.tombKey(charId);
        const seen = this._seenStones.get(charId) || {};
        // An empty map is written as `{}`, never deleted: sync carries whole keys, so a deleted key is still in the
        // gist, comes back on the next pull with its expired stones, is emptied again by the next load, and loops.
        // `{}` is a newer value the merge folds the old copy into (`mergeTombstones` ages the stones away).
        // A live-safe history takes a pull without a reload, so the stored map may hold deletions a peer
        // filed since this one was read: the write folds them in, less the stones this store itself removed.
        // Either kind leaves out the stones another tab took off disk since this store read them
        // (`withoutClearedStones`): writing them back would hide entries the gist restored, for every device
        const write = storage.set(key, stones, this.storeName, this.immediate, {
            fold: (stored, value) => {
                const map = this.liveSafe ? foldTombstones(stored, value, revived) : value;
                const out = withoutClearedStones(map, stored, seen, this.clock());
                const final = (restored && this._stonesWithout(stonesOf(out), restored)) || out;
                if (report) report.map = final;
                return final;
            },
        });
        return Promise.resolve(write).catch((error) => {
            console.error(`[${this.label}] Writing the deletion record failed:`, error);
        });
    }

    /**
     * Take the restore marks a restore found on disk over the deletions they overrule in memory.
     *
     * Another tab put those entries back after this one deleted them. While memory still holds the deletion,
     * the next save of their chunk would take them off disk again.
     * @param {string} charId - Whose deletions
     * @param {{map?: Object}} report - The deletions map as written (see `_writeTombs`)
     * @param {Object} tombs - The map in memory when the write was made
     * @private
     */
    _takeStoredMarks(charId, report, tombs) {
        if (!report.map || this._charId !== charId || this._tombs !== tombs) return;
        for (const [id, stone] of Object.entries(stonesOf(report.map))) {
            if (!isRestoreMark(stone) || !tombs[id] || isRestoreMark(tombs[id]) || tombs[id].at >= stone.at) continue;
            tombs[id] = stone;
            const held = new Set(this._entries.map((entry) => String(this._identity(entry))));
            if (held.has(id)) continue;
            for (const known of this._known.values()) {
                for (const seen of known) if (String(seen) === id) known.delete(seen);
            }
        }
    }

    /**
     * Remember the deletions a read found on disk, each at its latest.
     * @param {string} charId - Whose deletions
     * @param {Object<string, {at: number}>} stones - The map as read
     * @private
     */
    _noteSeenStones(charId, stones) {
        if (!this._seenStones.has(charId)) this._seenStones.set(charId, {});
        const seen = this._seenStones.get(charId);
        for (const [id, stone] of Object.entries(stones)) {
            if (Number.isFinite(stone?.at) && !(seen[id] >= stone.at)) seen[id] = stone.at;
        }
    }

    /**
     * Drop the entries a tombstone claims, or refuse the lot.
     *
     * Runs on every read, not only on a sync fold: a pull writes chunk keys
     * straight to disk, and the merge that saw them may never have been given
     * this character's tombstones (see `_union`). The read is where the
     * deletion is applied for certain, because it is the one place that knows
     * whose record it is holding.
     *
     * **The mass-delete refusal.** Tombstones are the only thing in this file
     * that can delete, they arrive from a peer that may be wrong about them,
     * and "most of my history vanished on a page load" is never the outcome the
     * user wanted. So a fold that would drop more than half the entries — and
     * more than `MASS_DELETE_FLOOR` of them, since a two-entry history has no
     * majority worth protecting — keeps every entry and holds the tombstones
     * back UN-APPLIED, so a genuinely widespread deletion still applies later.
     * A whole-record `clear()` is exempt: its tombstones are marked `bulk`, and
     * emptying the record is exactly what the user asked for. The threshold is
     * counted over the non-`bulk` drops alone, so a clear arriving beside an
     * ordinary deletion still empties the record.
     *
     * @param {Array<Object>} entries - The assembled history
     * @param {Object} stones - The tombstone map, mutated: a revived id is cleared
     * @param {number} [now] - When they are applied, epoch ms
     * @returns {{entries: Array<Object>, changed: boolean, dropped: Array<Object>, revived: Map<string, number>}}
     *   What survives, and the stones removed because their entry outlived the deletion (`key -> at`)
     * @private
     */
    _applyTombstones(entries, stones, now = this.clock()) {
        const revived = new Map();
        // Identity is `JSON.stringify` by default, so the loop below is not
        // free; a history nobody has deleted from must not pay for it
        if (Object.keys(stones).length === 0) return { entries, changed: false, dropped: [], revived };
        let changed = false;
        const kept = [];
        const dropped = [];
        for (const entry of entries) {
            const id = this._identity(entry);
            const keys = this._stoneKeys(id, entry, stones);
            if (keys.length === 0) {
                kept.push(entry);
                continue;
            }
            if (this._matchingStone(id, entry, stones, now) === undefined) {
                // Touched since the deletion, so this copy has outlived it
                for (const key of keys) {
                    revived.set(key, stones[key].at);
                    delete stones[key];
                }
                changed = true;
                kept.push(entry);
                continue;
            }
            dropped.push(entry);
        }

        const casual = dropped.filter((entry) => {
            const key = this._matchingStone(this._identity(entry), entry, stones, now);
            return stones[key]?.bulk !== true;
        }).length;
        if (casual > MASS_DELETE_FLOOR && casual * 2 > entries.length) {
            console.warn(
                `[${this.label}] Refusing a fold that would delete ${casual} of ${entries.length} entries at once; ` +
                    'keeping every entry and holding the tombstones back un-applied.'
            );
            return { entries, changed, dropped: [], revived };
        }
        if (dropped.length === 0) return { entries, changed, dropped, revived };
        return { entries: kept, changed, dropped, revived };
    }

    /** @returns {boolean} True while the legacy single-array key is still in use */
    isLegacy() {
        return this._legacy;
    }

    /**
     * The whole history, oldest or newest first per the comparator.
     *
     * Returns a copy: the array held here is what the next save diffs against,
     * and a caller that sorted or spliced the live one would make that diff a
     * lie. The entry objects themselves are shared, which is what lets a
     * recorder mutate the session it is in the middle of.
     *
     * @param {string} charId - Whose history
     * @returns {Promise<Array<Object>>} The assembled entries
     */
    async load(charId) {
        if (!charId) return [];
        if (this._loaded && this._charId === charId) {
            // Whatever a chunk write folded in is in `_entries`; the caller now holds it
            this._adopted.clear();
            return [...this._entries];
        }

        // `_loaded` used to be set before the read, so a second caller arriving
        // while the first was still awaiting storage was told the history was
        // loaded and handed the empty array — and a recorder that merges onto
        // what it was handed then wrote that emptiness back. Both callers wait
        // on the same read instead.
        if (this._loading && this._loadingCharId === charId) return [...(await this._loading)];

        const token = (this._loadToken += 1);
        this._loadingCharId = charId;
        this._loading = this._read(charId, token);
        try {
            return [...(await this._loading)];
        } finally {
            if (this._loadToken === token) {
                this._loading = null;
                this._loadingCharId = null;
            }
        }
    }

    /**
     * One read of a character's history, committed to memory only if it is
     * still the read anyone is waiting for.
     * @param {string} charId - Whose history
     * @param {number} token - This read's identity, against `forget()` mid-read
     * @returns {Promise<Array<Object>>} The assembled entries
     * @private
     */
    async _read(charId, token) {
        const state = {
            entries: [],
            snapshot: new Map(),
            tombs: {},
            tombsChanged: false,
            legacy: false,
            readable: true,
            /** Each row read from a record -> the chunk it was read from */
            chunkOf: new Map(),
            /** chunk id -> how many rows (null ones included) its record held */
            chunkSizes: new Map(),
        };

        try {
            const legacy = await storage.get(this.legacyKey(charId), this.storeName, null);

            if (Array.isArray(legacy) && legacy.length > 0) {
                const split = await this._migrate(charId, legacy, state);
                state.legacy = !split.ok;
                state.entries = this._sorted(split.entries);
            } else {
                if (Array.isArray(legacy)) {
                    // An empty legacy array is nothing to split and nothing to keep
                    await storage.delete(this.legacyKey(charId), this.storeName);
                }
                const records = await this._readRecords(charId, state);
                if (records === null) state.readable = false;
                else state.entries = records;
            }
        } catch (error) {
            console.error(`[${this.label}] Reading the history failed:`, error);
            state.readable = false;
            state.entries = [];
        }

        // A read that could not be made is not an empty history. Committing it
        // would mark the store loaded with nothing in it, and the next `save()`
        // would write the caller's list — one appended entry, for an appending
        // recorder — over the bucket on disk. Remember the failure instead:
        // `_loaded` stays false so the next `load()` reads again, and `save()`
        // declines to write over what it could not read.
        if (!state.readable) {
            console.warn(`[${this.label}] The history for ${charId} could not be read; not treating it as empty`);
            this._unreadableFor = charId;
            return state.entries;
        }
        // A character switch during the read means these entries belong to
        // nobody now; handing them back is fine, writing them into the store's
        // memory under the arriving character is not.
        //
        // Clearing `_unreadableFor` belongs on this side of the check for the
        // same reason. A read abandoned here is about a character who has
        // already left, so its success says nothing about the read the store is
        // actually waiting on — and answering after a *current* read has failed,
        // it used to erase that read's flag, which is the one thing keeping
        // `save()` from writing the caller's list over history it never read.
        if (this._loadToken !== token) return state.entries;
        this._unreadableFor = null;

        // Copies of one rewritten row that an older sync left side by side.
        // Folded before the tombstones, so a deletion judges the row as it now
        // stands, and written back below so the disk — and the next upload —
        // holds one row too.
        const collapsed = this._collapse(state.entries);
        state.entries = collapsed.entries;

        // A pull writes chunk keys whole, and the merge that saw them cannot
        // know whose record it was handed (`_union`), so the read is where a
        // resurrected entry is actually caught. Chunks that lost an entry drop
        // out of the snapshot, which is what makes the next save rewrite them.
        const applied = this._applyTombstones(state.entries, state.tombs);
        state.entries = applied.entries;
        for (const entry of applied.dropped) {
            try {
                state.snapshot.delete(String(this.groupOf(entry)));
            } catch {
                // A chunk id that cannot be derived is one the next save
                // rewrites anyway, having never matched a snapshot entry
            }
        }
        if (applied.changed || state.tombsChanged) this._writeTombs(charId, state.tombs, applied.revived);

        this._charId = charId;
        this._revived = applied.revived;
        this._entries = state.entries;
        this._snapshot = state.snapshot;
        this._tombs = state.tombs;
        this._legacy = state.legacy;
        this._known = new Map();
        this._adopted = new Map();
        this._justDeleted = new Map();
        this._loaded = true;
        if (collapsed.chunks.size > 0 && !state.legacy) this._writeChunks(charId, collapsed.chunks);
        if (!state.legacy) this._removeDeletedChunks(charId, state, applied.dropped);
        return [...this._entries];
    }

    /**
     * Remove the records every row of which this read's deletions dropped.
     *
     * Their rows are gone from memory, so no save ever wrote the chunk again, and the record stayed on disk (and
     * in every upload) holding only deleted rows until the deletions expired and the rows came back. Only a chunk
     * whose every row, as read, was dropped: a row a fold replaced (`_collapse`), a null row, or one kept by a
     * restore mark or a refused mass delete leaves the chunk alone. The removal is folded like any write
     * (`_removeChunk`): a row another tab or a pull put on disk since, that no deletion covers, is kept.
     * @param {string} charId - Whose history, as just committed
     * @param {{chunkOf: Map<Object, string>, chunkSizes: Map<string, number>}} state - The read's bookkeeping
     * @param {Array<Object>} dropped - The rows the deletions dropped
     * @private
     */
    _removeDeletedChunks(charId, state, dropped) {
        if (!dropped?.length || !state.chunkOf || !state.chunkSizes) return;
        const counts = new Map();
        for (const entry of dropped) {
            const chunkId = state.chunkOf.get(entry);
            if (chunkId !== undefined) counts.set(chunkId, (counts.get(chunkId) || 0) + 1);
        }
        if (counts.size === 0) return;
        const grouped = this._group(this._entries);
        for (const [chunkId, count] of counts) {
            if (count !== state.chunkSizes.get(chunkId) || grouped.has(chunkId)) continue;
            this._snapshot.delete(chunkId);
            Promise.resolve(this._removeChunk(charId, chunkId, true)).catch((error) => {
                console.error(`[${this.label}] Removing deleted chunk ${chunkId} failed:`, error);
            });
        }
    }

    /**
     * Rewrite named chunks from the entries in memory.
     *
     * Fire and forget, like the tombstone write: a write that does not land
     * leaves the duplicate on disk, where the next read folds it again. The
     * snapshot entry is dropped first, so a save in the meantime writes the
     * chunk whatever its hint says.
     * @param {string} charId - Whose history
     * @param {Set<string>} chunkIds - Which buckets
     * @returns {void}
     * @private
     */
    _writeChunks(charId, chunkIds) {
        const grouped = this._group(this._entries);
        for (const chunkId of chunkIds) {
            const bucket = grouped.get(chunkId);
            this._noteKnown(chunkId, bucket || [], this._snapshot.get(chunkId));
            this._snapshot.delete(chunkId);
            // Every copy this chunk held folded into another chunk's: the key goes, rather than
            // staying on disk to be read and folded again on every load
            const write = bucket
                ? this._writeChunk(charId, chunkId, bucket, { owned: true, written: null })
                : this._removeChunk(charId, chunkId, true);
            Promise.resolve(write).catch((error) => {
                console.error(`[${this.label}] Writing back folded chunk ${chunkId} failed:`, error);
            });
        }
    }

    /**
     * Persist a whole history, writing only the chunks that moved.
     *
     * Deliberately not awaited by most callers: the debounced write's promise
     * resolves when its timer fires, so awaiting it would stall the caller for
     * the debounce delay. `storage.flushAll()` on unload is what lands the last
     * one.
     *
     * @param {string} charId - Whose history
     * @param {Array<Object>} entries - The history as it now stands
     * @param {Object} [options] - Save options
     * @param {string|Array<string>|Set<string>} [options.changedChunks] - Chunk ids that may have
     *   changed since the last save. An append knows exactly one — `groupOf(entry)` — and passing
     *   it skips serialising every other chunk just to discover they are identical. Omit it and
     *   every chunk is compared, which is always correct and always the full cost.
     * @param {Array<Object>} [options.deleted] - Entries this save takes out ON PURPOSE (a delete button, not a
     *   window sliding). Each is tombstoned whatever its position in the order, which the interior-only rule
     *   cannot promise for the oldest or newest entry or for the last one left; an entry still in the list
     *   is not touched. For a history that never prunes itself, so every removal is a deliberate one
     * @param {Array<string>} [options.restore] - Identities a file restore puts back: their deletions become restore
     *   marks, and no held entry is removed. Answers `false` when the history was not readable, `'partial'` when the
     *   entries were saved but the deletion record was not
     * @param {function(boolean): void} [options.onLanded] - Called once every write this save queued
     *   (and any earlier write still in flight) has settled, with whether all of them landed. The
     *   returned promise resolves at QUEUE time for a debounced store, so it cannot say whether the
     *   write survived; this can. Not called when the save declined to write anything.
     * @returns {Promise<boolean>} False when there was nowhere to write it
     */
    async save(charId, entries, options = {}) {
        if (!charId) return false;

        // The caller's list was built on a read that failed, so it never held what is stored. If the read
        // below now works, what the list lacks is history it was never handed, not a deletion
        const builtUnread = this.wasUnreadable(charId);
        /** Identities a restore puts back; such a save never removes an entry this store holds */
        const restoring = Array.isArray(options.restore) ? new Set(options.restore) : null;
        // A restore planned against a read that failed was planned against nothing: refused, nothing written
        if (restoring && builtUnread) return false;

        // A save before any read has nothing to diff against, and taking the
        // list as the whole truth would delete every chunk it does not mention
        if (!this._loaded || this._charId !== charId) await this.load(charId);

        // The read above could not be made — a disconnected database, an
        // aborted transaction. What is on disk is unknown, and the list in hand
        // is whatever the caller has accumulated since, which for an appending
        // recorder is a single entry; writing it would replace the current
        // bucket with that entry. Decline, and let a later save retry the read.
        if (this._unreadableFor === charId && !(this._loaded && this._charId === charId)) {
            console.warn(`[${this.label}] Not saving ${charId}: the stored history could not be read`);
            return false;
        }

        // The load above can be superseded: a character switch starting its own
        // load takes the `_loadToken`, so this one returns its entries without
        // committing them, and `_charId`/`_entries`/`_snapshot`/`_legacy` end up
        // describing the ARRIVING character instead. Writing through them then
        // did two things. `_entries` was overwritten with this character's list
        // while `_charId` named the other one, and `load()` short-circuits on
        // `_charId` — so the arriving character was handed the departing one's
        // history, and its next save wrote that history under the arriving
        // character's chunk keys. And the chunk-diff cache, which decides what
        // NOT to write, was consulted against another character's
        // serialisations, so a chunk could be skipped for ever on the strength
        // of a match that was never about it.
        //
        // Every key below is built from `charId`, so the write itself is always
        // safe to make; it is only the shared memory that has to be left alone.
        const owns = this._loaded && this._charId === charId;
        const snapshot = owns ? this._snapshot : new Map();

        const handed = Array.isArray(entries) ? entries : [];
        const unseen = owns && builtUnread ? this._adoptUnseen(handed, options.deleted) : [];
        if (restoring && !owns) return false;
        let list = owns ? this._withAdopted(handed) : handed;
        let marks = null;
        if (restoring) {
            // All of this stays synchronous up to the writes, so no other save can land in between
            const listed = new Set(list.map((entry) => this._identity(entry)));
            list = [...list, ...this._entries.filter((entry) => !listed.has(this._identity(entry)))];
            const rows = list.filter((entry) => restoring.has(this._identity(entry)));
            const marked = this._stonesWithout(this._tombs, rows);
            if (marked) Object.assign(this._tombs, marked);
            // Marked again against the stored map inside the write: another tab's deletion is only there
            const tombs = this._tombs;
            const stored = {};
            marks = this._writeTombs(charId, tombs, this._revived, rows, stored).then((ok) => {
                if (ok !== false && ok !== undefined) this._takeStoredMarks(charId, stored, tombs);
                return ok;
            });
            // And its chunk may have been rewritten by that tab, so an unchanged serialization proves nothing
            for (const row of rows) snapshot.delete(String(this.groupOf(row)));
        }
        const outcome = async () => {
            if (!marks) return true;
            const ok = await marks;
            return ok === false || ok === undefined ? 'partial' : true;
        };
        const before = owns ? this._entries : [];
        if (owns) {
            this._entries = this._sorted(list);
            this._recordDeletions(charId, before, this._entries, options.deleted);
        }

        if (owns && this._legacy) {
            const legacyWrite = Promise.resolve(
                storage.set(this.legacyKey(charId), list, this.storeName, this.immediate)
            );
            this._notifyLanded(options.onLanded, [legacyWrite]);
            this._handOver(charId, unseen);
            return outcome();
        }

        const grouped = this._group(list);
        const next = new Map();
        const pending = [];
        const queued = [];

        // A history of a year of hourly records is hundreds of chunks, and
        // appending one entry used to re-serialise all of them on every append
        // purely to find the one that moved. A caller that knows which chunk it
        // touched says so, and the rest are carried over from the snapshot
        // untouched.
        const changedChunks = normalizeChunkHint(options.changedChunks);

        for (const [chunkId, bucket] of grouped) {
            const previous = snapshot.get(chunkId);

            // Only skip a chunk the caller vouched for AND that we have a previous
            // serialisation of — a chunk we have never written has to be written
            // whatever the hint says. The entry count is the safety net: a prune that
            // took *some* entries out of an older chunk leaves it out of the hint of an
            // appending caller, and skipping it would carry the stale serialisation
            // forward so the shrink never reached disk. Counting is free next to
            // serialising, and a chunk only ever shrinks by losing entries.
            if (
                changedChunks &&
                !changedChunks.has(chunkId) &&
                previous !== undefined &&
                previous.count === bucket.length
            ) {
                next.set(chunkId, previous);
                continue;
            }

            const serialized = JSON.stringify(bucket);
            if (previous?.json === serialized) {
                next.set(chunkId, { json: serialized, count: bucket.length });
                continue;
            }

            // The snapshot is what makes an identical future save skip this
            // chunk, so recording the write before knowing it landed is a claim
            // that a dropped write turns into a permanent one: the chunk is
            // never written again, because it always looks already written.
            // A refused write evicts its own entry so the next save retries it.
            // The write itself stays debounced — the promise a debounced write
            // returns resolves with the outcome when its timer fires, which is
            // exactly the answer needed and is not worth waiting for here.
            const written = { json: serialized, count: bucket.length };
            next.set(chunkId, written);
            if (owns) this._noteKnown(chunkId, bucket, previous);
            const write = Promise.resolve(
                this._writeChunk(charId, chunkId, bucket, { owned: owns, written, keepStored: restoring !== null })
            ).then((ok) => {
                if (ok === false) this._evictSnapshot(chunkId, serialized);
                return ok;
            });
            write.catch((error) => {
                console.error(`[${this.label}] Writing chunk ${chunkId} failed:`, error);
                this._evictSnapshot(chunkId, serialized);
            });
            queued.push(write);
            this._inFlightWrites.add(write);
            const forget = () => this._inFlightWrites.delete(write);
            write.then(forget, forget);
            if (this.immediate) pending.push(write);
        }

        // A rolling window drops its oldest entries; here that is a chunk that
        // no longer has any, and pruning is deleting its key
        for (const chunkId of snapshot.keys()) {
            if (next.has(chunkId)) continue;
            if (owns) this._noteKnown(chunkId, [], snapshot.get(chunkId));
            const removal = this._removeChunk(charId, chunkId, owns);
            pending.push(removal);
            queued.push(removal);
        }

        if (owns) this._snapshot = next;
        this._notifyLanded(options.onLanded, queued);
        this._handOver(charId, unseen);

        if (pending.length > 0) await Promise.all(pending);
        return outcome();
    }

    /**
     * Adopt the stored entries a list lacks because it was built on a read that failed.
     *
     * `load()` answers a failed read with `[]`, and a recorder keeps that as its history and appends to it.
     * The first save after storage recovers then hands over one new entry, and every stored chunk it does not
     * mention would be deleted. The entries go into `_adopted` instead, which `_withAdopted` puts back into
     * the list (less what the owner's retention drops).
     * @param {Array<Object>} handed - What the caller passed
     * @param {Array<Object>|undefined} deleted - Entries the caller names as deleted; never put back
     * @returns {Array<Object>} What the caller has to be told of: the entries it lacks, and a stored copy of one
     *   it holds folded into its own by `mergeCopies`
     * @private
     */
    _adoptUnseen(handed, deleted) {
        const held = new Map(handed.map((entry) => [this._identity(entry), entry]));
        const dropped = new Set((Array.isArray(deleted) ? deleted : []).map((entry) => this._identity(entry)));
        const unseen = [];
        for (const entry of this._entries) {
            const id = this._identity(entry);
            if (id === undefined || id === null || dropped.has(id)) continue;
            if (held.has(id)) {
                if (this.mergeCopies) unseen.push(this._mergeCopies(held.get(id), entry));
                continue;
            }
            this._adopted.set(id, entry);
            unseen.push(entry);
        }
        return unseen;
    }

    /**
     * Hand the entries `_adoptUnseen` found to the owners that keep their own copy of the history, as a pull
     * hands over what it brought. With no listener they stay in `_adopted` until the caller's next `load()`.
     * @param {string} charId - Whose history
     * @param {Array<Object>} unseen - From `_adoptUnseen`
     * @returns {void}
     * @private
     */
    _handOver(charId, unseen) {
        if (unseen.length === 0 || this._refreshListeners.size === 0) return;
        this._notifyRefreshed(charId, unseen, []);
        // The owners hold them now. Left in `_adopted`, a save would put back an entry the owner then deleted
        for (const entry of unseen) this._adopted.delete(this._identity(entry));
    }

    /**
     * Tell a caller whether the writes behind a save actually landed.
     * @param {function(boolean): void|undefined} onLanded - The callback, if one was given
     * @param {Array<Promise>} queued - The writes the save queued
     * @private
     */
    _notifyLanded(onLanded, queued) {
        if (typeof onLanded !== 'function') return;
        const all = [...queued, ...this._inFlightWrites];
        // A throwing callback must not surface as an unhandled rejection
        const report = (ok) => {
            try {
                onLanded(ok);
            } catch (error) {
                console.error('[ChunkedHistory] onLanded callback failed:', error);
            }
        };
        Promise.all(all).then(
            (results) => report(results.every((ok) => ok !== false)),
            () => report(false)
        );
    }

    /**
     * The list a save was handed, with the entries a chunk write adopted put back.
     *
     * An adopted entry the list already holds has reached the caller, and is
     * the caller's from here on. The rest are added, so their absence from a
     * caller that has never seen them is not taken for a deletion — which
     * `_recordDeletions` would tombstone, and the next write would drop.
     * @param {Array<Object>} list - What the caller passed
     * @returns {Array<Object>} The list to save; `list` itself when nothing was adopted
     * @private
     */
    _withAdopted(list) {
        if (this._adopted.size === 0) return list;
        const held = new Set();
        for (const entry of list) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) held.add(id);
        }
        const extra = [];
        for (const [id, entry] of this._adopted) {
            if (held.has(id)) this._adopted.delete(id);
            else extra.push(entry);
        }
        const kept = this._pruneAdopted(list, extra);
        return kept.length === 0 ? list : this._sorted([...list, ...kept]);
    }

    /**
     * The adopted entries the owner's own retention still keeps.
     *
     * A caller prunes its own list before it saves — rows past a date, points
     * thinned to an outline — and an adopted entry it has never seen escapes
     * that, so it would be carried past retention until the next load. Each
     * chunk's adopted entries are judged beside the caller's entries in the
     * same chunk by `pruneEntries`, exactly as the sync fold judges a chunk; one
     * the prune drops is let go here (`_known`), so the next write leaves it
     * out of the disk copy too rather than folding it straight back.
     * @param {Array<Object>} list - What the caller passed
     * @param {Array<Object>} extra - Adopted entries the caller does not hold
     * @returns {Array<Object>} The adopted entries to keep
     * @private
     */
    _pruneAdopted(list, extra) {
        if ((!this.pruneEntries && !this.pruneIncoming) || extra.length === 0) return extra;
        const mine = this._group(list);
        const kept = [];
        for (const [chunkId, adopted] of this._group(extra)) {
            let survivors;
            try {
                // Adopted entries came from elsewhere, so a store that prunes only what it did not
                // hold (`pruneIncoming`) judges them alone; one that prunes the whole union judges both
                const pruned = this.pruneIncoming
                    ? this.pruneIncoming(adopted)
                    : // In order: a pruner may thin by position (one point per day, the last kept)
                      this.pruneEntries(this._sorted([...(mine.get(chunkId) || []), ...adopted]));
                if (!Array.isArray(pruned)) {
                    kept.push(...adopted);
                    continue;
                }
                survivors = new Set(pruned.map((entry) => this._identity(entry)));
            } catch (error) {
                console.error(`[${this.label}] Pruning adopted entries failed; keeping them:`, error);
                kept.push(...adopted);
                continue;
            }
            for (const entry of adopted) {
                const id = this._identity(entry);
                if (survivors.has(id)) {
                    kept.push(entry);
                    continue;
                }
                this._adopted.delete(id);
                let known = this._known.get(chunkId);
                if (!known) {
                    known = new Set();
                    this._known.set(chunkId, known);
                }
                known.add(id);
            }
        }
        return kept;
    }

    /**
     * Add a chunk's entries to what this store has held for it.
     *
     * The first time, the chunk as last read or written (its snapshot) goes in
     * as well: an entry dropped from memory since the read is still one this
     * store had, and must not be mistaken for news on disk.
     * @param {string} chunkId - Which bucket
     * @param {Array<Object>} bucket - The entries about to be written
     * @param {{json: string}|undefined} previous - The chunk's snapshot before this write
     * @returns {void}
     * @private
     */
    _noteKnown(chunkId, bucket, previous) {
        let known = this._known.get(chunkId);
        if (!known) {
            known = new Set();
            if (typeof previous?.json === 'string') {
                try {
                    for (const entry of JSON.parse(previous.json)) {
                        const id = this._identity(entry);
                        if (id !== undefined && id !== null) known.add(id);
                    }
                } catch {
                    // A snapshot that will not parse names nothing; the bucket below still counts
                }
            }
            this._known.set(chunkId, known);
        }
        for (const entry of bucket) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) known.add(id);
        }
    }

    /**
     * Write one chunk, folded into whatever is on disk for it when it lands.
     *
     * The write used to put this store's bucket down whole. Anything else on
     * disk for that chunk went with it: a save another tab of this character
     * committed, or the entries a sync pull had just merged in from another
     * device — the pull folds, then the next append here wrote them away. The
     * fold runs inside the write's own transaction (see `storage.set`'s
     * `fold`), after the debounce, against what is stored at that moment, so
     * it sees every commit before it and nothing can land in between.
     *
     * The rule, per entry on disk:
     *
     * - one memory also holds keeps memory's copy, folded with the stored one
     *   by `mergeCopies` when the store has a rule — the same fold a pull makes,
     *   with this tab as the local side;
     * - one this store has held for the chunk (`_known`) and memory no longer
     *   holds was let go of here — deleted, pruned, slid out of a window — and
     *   stays gone;
     * - one a tombstone matches stays gone;
     * - except that either of those, when this store holds a deletion of it that an earlier write already carried
     *   out, was put on disk again by someone: a stale tab, or a restore this tab has not heard of. It is left
     *   there by the fold, which cannot read a second key, and decided right after (`_settleDoubted`);
     * - anything else is news and is kept, on disk and — once the write has
     *   committed, and while the store still holds the same character — in
     *   memory, so the next save carries it too.
     *
     * **An adopted entry is never added to `_known` here.** The fold can run
     * more than once for one write — a transaction that aborts is requeued
     * with the same value and the same fold — and an id the first run had
     * marked as held would read, on the rerun, as one this store let go of,
     * and be written out of the disk copy. It joins `_known` only when a
     * bucket holding it is written (`_noteKnown`), which is when its absence
     * from a later bucket really is a removal.
     *
     * An empty bucket is the chunk's removal: what is left on disk after the
     * same rule is written, and the key is deleted only when nothing is.
     *
     * Debounced exactly as before, so the write count does not change: a chunk
     * whose bucket matches its snapshot is still not written at all, and a disk
     * copy that adds nothing leaves the bucket to be written as it is.
     * @param {string} charId - Whose record
     * @param {string} chunkId - Which bucket
     * @param {Array<Object>} bucket - The entries to write; empty to remove the chunk
     * @param {{owned: boolean, written: ({json: string, count: number}|null), immediate?: boolean,
     *   keepStored?: boolean}} options - Whether the store holds this character's memory (a save for anyone
     *   else folds as a plain union, and tells memory nothing), the snapshot entry this write set, if any,
     *   whether to write now rather than after the debounce (default: the store's own setting), and whether
     *   an entry let go of here stays on disk (a restore: another tab may have put it back) unless the
     *   deletions on disk, not the ones in this tab's memory, still name it
     * @returns {Promise<boolean>} The write's outcome, settled at commit
     * @private
     */
    _writeChunk(charId, chunkId, bucket, { owned, written, immediate = this.immediate, keepStored = false }) {
        // Taken now, not when the write lands: a character switch in between
        // replaces these maps, and the fold must judge by the ones this write
        // was made under
        const known = owned ? this._known : new Map();
        const stones = owned ? this._tombs : {};
        const justDeleted = owned ? this._justDeleted : new Map();
        // A storage that cannot read two keys at once (a stand-in) drops by memory alone, as before
        const canAsk = typeof storage.updateMany === 'function';
        const removal = storage.FOLD_DELETE;
        /** What the fold's last run kept from disk, for memory once the write commits */
        let outcome = null;
        const fold = (stored, value) => {
            outcome = null;
            if (!Array.isArray(value)) return value;
            const empty = () => (value.length === 0 && removal !== undefined ? removal : value);
            if (!Array.isArray(stored) || stored.length === 0) return empty();
            // The common case, and the cheap one: the disk holds exactly what is being written
            if (stored.length === value.length && JSON.stringify(stored) === JSON.stringify(value)) return value;
            const at = new Map();
            value.forEach((entry, index) => {
                const id = this._identity(entry);
                if (id !== undefined && id !== null) at.set(id, index);
            });
            const held = known.get(chunkId);
            let out = null;
            const adopted = [];
            const doubted = new Set();
            for (const entry of stored) {
                if (entry == null) continue;
                const id = this._identity(entry);
                if (id === undefined || id === null) continue;
                if (at.has(id)) {
                    if (!this.mergeCopies) continue;
                    const index = at.get(id);
                    const mine = (out || value)[index];
                    const folded = this._mergeCopies(mine, entry);
                    if (folded !== mine) {
                        out = out || [...value];
                        out[index] = folded;
                    }
                    continue;
                }
                const letGo = held?.has(id) || this._tombstoned(id, entry, stones);
                if (letGo) {
                    // Read now, not when the write was made: once the deleting write settles, the row is asked about
                    const own = !keepStored && justDeleted.get(chunkId)?.has(id);
                    const ask = canAsk && !own && this._stoneKeys(id, entry, stones).length > 0;
                    if (ask) doubted.add(id);
                    else if (!keepStored) continue;
                }
                out = out || [...value];
                at.set(id, out.length);
                out.push(entry);
                if (!letGo) adopted.push(entry);
            }
            if (!out) return empty();
            const result = this._sorted(out);
            outcome = { result, adopted, doubted };
            return result;
        };
        const key = this.keyFor(charId, chunkId);
        // A storage without folding deletes (a stand-in) removes the chunk outright, as before
        if (bucket.length === 0 && removal === undefined) return Promise.resolve(storage.delete(key, this.storeName));
        const carriedOut = [...(justDeleted.get(chunkId) || [])];
        const settled = () => {
            for (const id of carriedOut) justDeleted.get(chunkId)?.delete(id);
        };
        return Promise.resolve(storage.set(key, bucket, this.storeName, immediate, { fold })).then(
            (ok) => {
                settled();
                if (ok === false || !owned || !outcome) return ok;
                const { adopted, result, doubted } = outcome;
                if (adopted.length > 0) this._adopt(chunkId, adopted, result, known, written);
                if (doubted.size === 0) return ok;
                return this._settleDoubted(charId, chunkId, doubted, { known, stones, written }).then(() => ok);
            },
            (error) => {
                settled();
                throw error;
            }
        );
    }

    /**
     * Decide the rows a chunk write left on disk although this store holds a deletion of them.
     *
     * Another tab may have put such a row back on purpose (a file restore, which files a restore mark, or a gist
     * repair, which takes the deletion off), and only the stored deletions say so. The chunk and the deletions key
     * are read and the chunk rewritten in one transaction, so a mark cannot land in between, and a restore writes
     * its mark before its rows. A row no stored deletion matches (it was taken off, or the copy
     * has moved on since) stays, and joins memory with what the map says of it; any other goes. An outcome that could not be had (storage busy with the key,
     * closing, failing) leaves the row on disk, still deleted for every read, for the next write of the chunk.
     * @param {string} charId - Whose record
     * @param {string} chunkId - Which bucket
     * @param {Set<*>} doubted - Identities of the rows left
     * @param {{known: Map<string, Set<*>>, stones: Object, written: ({json: string, count: number}|null)}} made -
     *   The memory the chunk write was made under, and the snapshot entry it set
     * @returns {Promise<void>}
     * @private
     */
    async _settleDoubted(charId, chunkId, doubted, { known, stones, written }) {
        const key = this.keyFor(charId, chunkId);
        const tombKey = this.tombKey(charId);
        const seen = this._seenStones.get(charId) || {};
        let judged = stones;
        let left = null;
        let kept = [];
        try {
            const done = await storage.updateMany(this.storeName, [key, tombKey], (values) => {
                const stored = values[key];
                if (!Array.isArray(stored)) return undefined;
                judged = withoutClearedStones(stones, values[tombKey], seen, this.clock());
                kept = [];
                left = stored.filter((entry) => {
                    const id = this._identity(entry);
                    if (!doubted.has(id)) return true;
                    // The read's own test: a copy that has outgrown the deletion is not the one deleted
                    if (this._matchingStone(id, entry, judged) !== undefined) return false;
                    kept.push(entry);
                    return true;
                });
                return left.length === stored.length ? undefined : { [key]: left };
            });
            if (!done || !left) return;
        } catch (error) {
            console.error(`[${this.label}] Checking the deletions of chunk ${chunkId} failed:`, error);
            return;
        }
        if (kept.length > 0 && known === this._known) {
            for (const entry of kept) {
                const id = this._identity(entry);
                for (const stoneKey of this._stoneKeys(id, entry, stones)) {
                    if (judged[stoneKey]) stones[stoneKey] = judged[stoneKey];
                    else delete stones[stoneKey];
                }
                // No longer let go of here: a write already queued without it must keep it
                known.get(chunkId)?.delete(id);
            }
            this._adopt(chunkId, kept, left, known, written);
        }
        // Nothing left: the key goes, folded, so a row that lands meanwhile stays
        if (left.length === 0) {
            await storage.set(key, [], this.storeName, true, {
                fold: (stored) => (Array.isArray(stored) && stored.length === 0 ? storage.FOLD_DELETE : stored) ?? [],
            });
        }
    }

    /**
     * Remove a chunk that has no entries left in memory, folded like a write.
     *
     * A prune or a delete empties a chunk here; another tab, or a sync pull,
     * may have put entries into it that this store never held. Those are kept
     * (written as what is left) and the key is deleted only when nothing is.
     * Immediate, as the plain delete it replaces was.
     * @param {string} charId - Whose record
     * @param {string} chunkId - Which bucket
     * @param {boolean} owned - Whether the store holds this character's memory
     * @returns {Promise<boolean>} The outcome
     * @private
     */
    _removeChunk(charId, chunkId, owned) {
        return this._writeChunk(charId, chunkId, [], { owned, written: null, immediate: true });
    }

    /**
     * Take entries a committed chunk write found on disk into memory.
     *
     * Only into the memory the write was made under: after a character switch
     * the store holds somebody else, and the entries are on disk for the next
     * read of this one to find. Called after the commit, never from inside the
     * fold, so a write that did not land changes nothing here.
     * @param {string} chunkId - Which bucket
     * @param {Array<Object>} adopted - The entries folded in
     * @param {Array<Object>} result - The chunk as written
     * @param {Map<string, Set<*>>} known - The `_known` map the write was made under
     * @param {{json: string, count: number}|null} written - The snapshot entry the write set, if any
     * @returns {void}
     * @private
     */
    _adopt(chunkId, adopted, result, known, written) {
        if (known !== this._known || !this._loaded) return;
        const present = new Set(this._entries.map((entry) => this._identity(entry)));
        const fresh = [];
        for (const entry of adopted) {
            const id = this._identity(entry);
            if (present.has(id)) continue;
            this._adopted.set(id, entry);
            fresh.push(entry);
        }
        if (fresh.length > 0) this._entries = this._sorted([...this._entries, ...fresh]);
        // The owner holds its own copy of the history, so an entry this write found on disk (a peer's, brought
        // in by a pull whose pending writes were drained before it was announced) is news to it. The refresh
        // that follows the pull finds it already here and would not report it. `_adopted` is left alone: the
        // owner's next save hands it back, which drops it from there.
        if (fresh.length > 0 && this._charId) this._notifyRefreshed(this._charId, fresh, []);
        // What is on disk now, so the next save of an unchanged chunk is still
        // skipped rather than written once more to say the same thing. The
        // entry is updated in place: one carried forward by a later save is
        // still this same object, and one a later save replaced is no longer
        // in the snapshot at all.
        if (written) {
            written.json = JSON.stringify(result);
            written.count = result.length;
        }
    }

    /**
     * Remember the entries this save took out, so a pull cannot put them back.
     *
     * **Only an INTERIOR removal counts.** `save()` is handed a whole list and
     * cannot be told why an id has gone from it, and most of the ids that go
     * are not deletions at all: every recorder on this store keeps a rolling
     * window (the loot log's 2000 newest, the networth series' year, the task
     * tracker's window), and a window drops from an END. Tombstoning those
     * would turn routine housekeeping into an instruction to a peer to delete
     * entries it is still entitled to keep — a far worse bug than the one this
     * fixes. A removal with a survivor on both sides of it in the stored order
     * is not a window sliding; it is an entry taken out of the middle, which is
     * what the delete buttons in the loot log, the alchemy session lists and
     * the networth chart all do.
     *
     * The cost of the rule is that deleting the single oldest or single newest
     * entry records nothing and behaves as it did before. Clearing the whole
     * record is not affected: `clear()` writes its own tombstones.
     * @param {string} charId - Whose history
     * @param {Array<Object>} previous - The list as this store last knew it, sorted
     * @param {Array<Object>} next - The list being saved, sorted
     * @param {Array<Object>} [explicit] - Entries the caller says it deleted on purpose (see `save`)
     * @returns {void}
     * @private
     */
    _recordDeletions(charId, previous, next, explicit = []) {
        const surviving = new Set();
        for (const entry of next) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) surviving.add(id);
        }
        const now = this.clock();
        // After a restore mark on the row, even one stamped ahead of this clock (`_stonesWithout`): deleting a
        // restored row again is the newer decision
        const carryOut = (id, entry) => {
            let chunkId;
            try {
                chunkId = String(this.groupOf(entry));
            } catch {
                return;
            }
            if (!this._justDeleted.has(chunkId)) this._justDeleted.set(chunkId, new Set());
            this._justDeleted.get(chunkId).add(id);
        };
        const stampFor = (id) => (isRestoreMark(this._tombs[id]) ? Math.max(now, this._tombs[id].at + 1) : now);
        let added = false;

        // Deletions the caller named: tombstoned wherever they sat, last survivor or not
        for (const entry of Array.isArray(explicit) ? explicit : []) {
            const id = this._identity(entry);
            if (id === undefined || id === null || surviving.has(id)) continue;
            const stone = this._stoneFor(entry, stampFor(id), false);
            this._tombs[id] = stone;
            carryOut(id, entry);
            for (const legacy of this._legacyIdentities(entry, id)) this._tombs[legacy] = { ...stone };
            added = true;
        }

        if (previous.length > 0 && surviving.size > 0) {
            let first = -1;
            let last = -1;
            for (let index = 0; index < previous.length; index += 1) {
                if (!surviving.has(this._identity(previous[index]))) continue;
                if (first === -1) first = index;
                last = index;
            }

            for (let index = first + 1; index < last; index += 1) {
                const entry = previous[index];
                const id = this._identity(entry);
                if (id === undefined || id === null || surviving.has(id)) continue;
                const stone = this._stoneFor(entry, stampFor(id), false);
                this._tombs[id] = stone;
                carryOut(id, entry);
                // Under the earlier identity too, so a device on the earlier build
                // drops its own copy instead of handing it back on the next sync
                for (const legacy of this._legacyIdentities(entry, id)) this._tombs[legacy] = { ...stone };
                added = true;
            }
        }
        if (!added) return;

        ageTombstones(this._tombs, this.clock());
        this._writeTombs(charId, this._tombs);
    }

    /**
     * Drop a chunk's snapshot entry, so the next save writes it again.
     *
     * Guarded on the serialisation: a later save that changed the chunk has
     * already replaced the entry, and that newer claim is about a different
     * write whose own outcome will arrive separately.
     * @param {string} chunkId - Which bucket
     * @param {string} serialized - The serialisation whose write failed
     * @returns {void}
     * @private
     */
    _evictSnapshot(chunkId, serialized) {
        if (this._snapshot.get(chunkId)?.json === serialized) this._snapshot.delete(chunkId);
    }

    /**
     * Forget one character's history entirely, records and legacy key alike.
     *
     * Refuses rather than half-deleting. The record keys are found through the
     * store's key listing, and `getAllKeys` answers a listing it could not make
     * with an empty array — so a store the browser could not list deleted
     * nothing, dropped the in-memory copy anyway, and handed the next `load()`
     * the records still sitting on disk: the history the user had just asked to
     * delete, back again, after being told it was gone. A listing that could
     * not be made now leaves disk and memory alone and says so.
     *
     * Callers must not report success on a `false`. A "cleared!" over data that
     * is still there is the worst of the outcomes here.
     * @param {string} charId - Whose history
     * @returns {Promise<boolean>} Whether the history is gone
     */
    async clear(charId) {
        if (!charId) return false;

        // Read before deleting, so the tombstones below can name what went.
        // A read that fails leaves `entries` empty and the clear still
        // happens — it simply cannot be told to a peer, which is where this
        // module stood before tombstones existed.
        let entries = [];
        try {
            entries = await this.load(charId);
        } catch {
            entries = [];
        }
        const stones = { ...this._tombs };

        try {
            const keys = await storage.tryGetAllKeys(this.storeName);
            if (keys === null) {
                console.warn(`[${this.label}] History not cleared: the store's keys could not be listed`);
                return false;
            }
            // Issued together rather than awaited one at a time: a year of
            // hourly records is hundreds of keys, and each serial await is a
            // full transaction round trip.
            const recordKeys = recordKeysFor(keys, this.prefix, charId);
            // What the chunks hold right now, not what this store read earlier: a pull may have written chunks
            // since, and a record deleted without a tombstone is brought back by the peer that still has it
            entries = await this._entriesOnDisk(recordKeys, entries);
            const deletions = recordKeys.map((key) => storage.delete(key, this.storeName));
            deletions.push(storage.delete(this.legacyKey(charId), this.storeName));
            // `storage.delete` resolves `false` for a delete that did not
            // happen — an aborted transaction, a lost connection, a restore in
            // progress refusing every write — and never rejects, so a listing
            // that succeeded followed by deletes that all failed would
            // otherwise report the same `true` as a clear that worked, and the
            // records would be back on the next `load()`.
            const outcomes = await Promise.all(deletions);
            if (outcomes.some((deleted) => deleted === false)) {
                console.warn(`[${this.label}] History not fully cleared: some records could not be deleted`);
                // Whatever did land makes the memory copy stale, the same way
                // a throw part-way through does.
                this.forget();
                return false;
            }
        } catch (error) {
            // Deletes may have landed before the throw, so the memory copy is
            // no longer trustworthy and is dropped — but the clear is still a
            // failure, and is reported as one.
            console.error(`[${this.label}] Clearing the history failed:`, error);
            this.forget();
            return false;
        }

        this.forget();

        // Written only once the deletes have landed: a tombstone for an entry
        // that is still on disk would be applied to this device's own copy on
        // the next read, and the clear reported `false`.
        // Every id at one stamp, so `MAX_TOMBSTONES` keeps the first
        // `MAX_TOMBSTONES` in the comparator's order (the sort is stable). A
        // history longer than the cap therefore tells a peer about only part
        // of the clear; the rest degrades to the behaviour this file had
        // before tombstones, which is the deliberate cost of a bounded key.
        const at = this.clock();
        for (const entry of entries) {
            const id = this._identity(entry);
            if (id === undefined || id === null) continue;
            // `bulk`, so the mass-delete refusal lets it through on the other
            // device: emptying the record is precisely what the user asked for. After a restore mark on it,
            // even one stamped ahead of this clock
            const stamp = isRestoreMark(stones[id]) ? Math.max(at, stones[id].at + 1) : at;
            const stone = this._stoneFor(entry, stamp, true);
            stones[id] = stone;
            // Under the earlier identity too, as `_recordDeletions` does, so a device on the
            // earlier build drops its own copy instead of uploading it again
            for (const legacy of this._legacyIdentities(entry, id)) stones[legacy] = { ...stone };
        }
        ageTombstones(stones, this.clock());
        if (Object.keys(stones).length > 0) await this._writeTombs(charId, stones);

        return true;
    }

    /**
     * The entries held by some record keys, folded into those already known (a copy a pull advanced replaces the
     * older one through `mergeCopies`), so a clear can tombstone what it actually deletes. A read that fails adds nothing: the clear then tells a peer only about what was loaded.
     * @param {Array<string>} recordKeys - Record keys about to be deleted
     * @param {Array<Object>} known - Entries already known
     * @returns {Promise<Array<Object>>} The known entries plus any on disk that were not
     * @private
     */
    async _entriesOnDisk(recordKeys, known) {
        if (recordKeys.length === 0) return known;
        try {
            const buckets = await storage.getMany(recordKeys, this.storeName);
            const byId = new Map();
            const order = [];
            const take = (entry) => {
                const id = this._identity(entry);
                if (id === undefined || id === null) return;
                if (!byId.has(id)) {
                    byId.set(id, entry);
                    order.push(id);
                    return;
                }
                // The same entry twice: a copy a pull advanced on disk since this store read it. The tombstone
                // must cover the copy that is deleted, so the two are folded as any two copies are
                if (this.mergeCopies) byId.set(id, this.mergeCopies(byId.get(id), entry));
            };
            for (const entry of known) take(entry);
            for (const value of buckets?.values?.() || []) {
                if (!Array.isArray(value)) continue;
                for (const entry of value) take(entry);
            }
            // Entries with no usable identity stay as they were (the clear skips them)
            const unnamed = known.filter((entry) => {
                const id = this._identity(entry);
                return id === undefined || id === null;
            });
            return [...order.map((id) => byId.get(id)), ...unnamed];
        } catch (error) {
            console.error(`[${this.label}] Reading the records to clear failed; they are not all named:`, error);
            return known;
        }
    }

    /**
     * Be told when a pull changed what this store holds.
     * @param {(charId: string, entries: Array<Object>, removed: Array<Object>) => void} listener - Called with
     *   the loaded character's id, the entries a pull added or advanced (a copy further along, folded by
     *   `mergeCopies`), and the entries a deletion it brought removed. The owner merges the first into the
     *   array it holds and drops the second from it; the store then treats the added entries as the owner's
     * @returns {() => void} Unsubscribe
     */
    onRefreshed(listener) {
        this._refreshListeners.add(listener);
        return () => this._refreshListeners.delete(listener);
    }

    /**
     * A pull has written keys: re-read this character's history if any of them is one of its records,
     * its deletions or its retention floor marker; and drop what a chunk the pull deleted held.
     * @param {Record<string, Array<string>>} written - The pull's keys, by store
     * @param {Record<string, Array<string>>} [deleted] - Keys the pull's retention rule deleted, by store
     * @returns {Promise<void>}
     * @private
     */
    async _onPulled(written, deleted) {
        // A pull that lands while the first read is still going: `_loaded` is false until that read commits,
        // so it used to be skipped and stayed missing from memory until the next load. Wait for the read, then
        // apply the pull to whoever the store ended up holding (the read can be superseded by a character
        // switch, in which case there is nothing of the old character's to refresh).
        if (!this._loaded && this._loading) {
            const waitingFor = this._loadingCharId;
            try {
                await this._loading;
            } catch {
                return;
            }
            if (!this._loaded || this._charId !== waitingFor) return;
        }
        if (!this._loaded || !this._charId) return;
        const keys = Array.isArray(written?.[this.storeName]) ? written[this.storeName] : [];
        const gone = Array.isArray(deleted?.[this.storeName]) ? deleted[this.storeName] : [];
        const charId = this._charId;
        const mine = `${this.prefix}_${charId}_`;
        const tombs = this.tombKey(charId);
        const floor = this.floorPrefix ? `${this.floorPrefix}_${charId}_` : null;
        const goneChunks = gone
            .filter((key) => typeof key === 'string' && key.startsWith(mine))
            .map((key) => key.slice(mine.length));
        const touched = keys.some(
            (key) =>
                typeof key === 'string' && (key.startsWith(mine) || key === tombs || (floor && key.startsWith(floor)))
        );
        if (!touched && goneChunks.length === 0) return;
        const dropped = goneChunks.length > 0 ? await this._dropDeletedChunks(charId, goneChunks) : [];
        const { fresh, removed } = touched ? await this.refresh(charId) : { fresh: [], removed: [] };
        const allRemoved = [...dropped, ...removed];
        if (fresh.length === 0 && allRemoved.length === 0) return;
        if (this._refreshListeners.size === 0) return;
        this._notifyRefreshed(charId, fresh, allRemoved);
        // The owners hold them now. Left in `_adopted`, a save would put back an entry the owner then deleted
        for (const entry of fresh) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) this._adopted.delete(id);
        }
    }

    /**
     * Tell the `onRefreshed` listeners what changed under them.
     * @param {string} charId - Whose history
     * @param {Array<Object>} fresh - Entries added or advanced
     * @param {Array<Object>} removed - Entries taken out
     * @private
     */
    _notifyRefreshed(charId, fresh, removed) {
        for (const listener of [...this._refreshListeners]) {
            try {
                listener(charId, fresh, removed);
            } catch (error) {
                console.error(`[${this.label}] A refresh listener threw:`, error);
            }
        }
    }

    /**
     * Take out of memory the entries of chunks a pull's retention rule deleted from disk. Only a chunk the
     * store confirms is gone is dropped: a listing that cannot be made, or a key that is back, drops nothing.
     * @param {string} charId - Whose history
     * @param {Array<string>} chunkIds - Chunk ids whose keys the pull deleted
     * @returns {Promise<Array<Object>>} The entries dropped
     * @private
     */
    async _dropDeletedChunks(charId, chunkIds) {
        const token = this._loadToken;
        let listing;
        try {
            listing = await storage.tryGetAllKeys(this.storeName);
        } catch (error) {
            console.error(`[${this.label}] Listing keys after a pull failed:`, error);
            return [];
        }
        if (!Array.isArray(listing) || token !== this._loadToken || !this._loaded || this._charId !== charId) return [];
        const present = new Set(listing);
        const gone = new Set(chunkIds.filter((chunkId) => !present.has(this.keyFor(charId, chunkId))));
        if (gone.size === 0) return [];
        const dropped = [];
        const kept = [];
        for (const entry of this._entries) {
            let chunkId = null;
            try {
                chunkId = String(this.groupOf(entry));
            } catch {
                // An entry whose chunk cannot be derived stays
            }
            if (chunkId !== null && gone.has(chunkId)) dropped.push(entry);
            else kept.push(entry);
        }
        for (const chunkId of gone) {
            this._noteKnown(chunkId, [], this._snapshot.get(chunkId));
            this._snapshot.delete(chunkId);
        }
        if (dropped.length === 0) return [];
        this._entries = kept;
        for (const entry of dropped) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) this._adopted.delete(id);
        }
        return dropped;
    }

    /**
     * Take into memory what a sync pull wrote to disk since this store last looked.
     *
     * The pull folded its copy of each chunk into the stored one under a running page (the records and the
     * deletions are live-safe), so disk is ahead of memory.
     *
     * **Deletions first.** The stones on disk are merged into this store's own, in place (a write that is
     * already queued judges by the same object), and applied to the entries held: a covered entry leaves
     * memory, `_adopted` and its chunk, which is written back at once without it. Without this a peer's
     * deletion would wait for a reload, and a save in the meantime would write the entry back and upload it.
     *
     * An entry on disk that memory lacks is news unless this store once held it and let it go (`_known`, or
     * the chunk's last serialization) or a deletion covers it. News is put into `_entries` and `_adopted`,
     * exactly as a chunk write that folds an entry in does, so the next `save()` carries it and does not
     * read its absence from the caller's list as a deletion. A copy further along than the one held (by
     * `mergeCopies`, and different in content) replaces it. The chunk's snapshot becomes the disk copy, which
     * is what it is. Chunks are written only to take a deleted entry out.
     *
     * The comparison runs in one step after the read's await, so an entry the caller added in the meantime is
     * neither lost nor duplicated.
     * @param {string} charId - Whose history
     * @returns {Promise<{fresh: Array<Object>, removed: Array<Object>}>} The entries added or advanced, and
     *   the ones a deletion removed; both empty when nothing changed
     */
    async refresh(charId) {
        const none = { fresh: [], removed: [] };
        if (!charId || !this._loaded || this._charId !== charId || this._legacy) return none;
        const token = this._loadToken;
        const state = { snapshot: new Map(), tombs: {}, tombsChanged: false };
        let disk;
        try {
            disk = await this._readRecords(charId, state);
        } catch (error) {
            console.error(`[${this.label}] Re-reading after a pull failed:`, error);
            return none;
        }
        // A read that could not be made says nothing; a store that moved on (a character switch, a forget)
        // describes somebody else now
        if (disk === null || token !== this._loadToken || !this._loaded || this._charId !== charId) return none;

        // The deletions on disk, merged into the ones held. In place, and less the stones removed on purpose
        const stonesBefore = JSON.stringify(this._tombs);
        const mergedStones = mergeTombstones(this._tombs, state.tombs);
        for (const [id, at] of this._revived) {
            if (mergedStones[id] && mergedStones[id].at <= at) delete mergedStones[id];
        }
        for (const key of Object.keys(this._tombs)) {
            if (!Object.hasOwn(mergedStones, key)) delete this._tombs[key];
        }
        Object.assign(this._tombs, mergedStones);

        const removed = [];
        if (JSON.stringify(this._tombs) !== stonesBefore) {
            const applied = this._applyTombstones(this._entries, this._tombs);
            for (const [key, at] of applied.revived) this._revived.set(key, at);
            if (applied.changed) this._writeTombs(charId, this._tombs, this._revived);
            if (applied.dropped.length > 0) {
                const gone = new Set(applied.dropped);
                this._entries = applied.entries;
                const chunks = new Set();
                for (const entry of gone) {
                    removed.push(entry);
                    const id = this._identity(entry);
                    this._adopted.delete(id);
                    try {
                        const chunkId = String(this.groupOf(entry));
                        chunks.add(chunkId);
                        let known = this._known.get(chunkId);
                        if (!known) {
                            known = new Set();
                            this._known.set(chunkId, known);
                        }
                        if (id !== undefined && id !== null) known.add(id);
                    } catch {
                        // A chunk id that cannot be derived is one the next save rewrites anyway
                    }
                }
                this._writeChunks(charId, chunks);
            }
        }

        const present = new Map();
        for (const entry of this._entries) {
            const id = this._identity(entry);
            if (id !== undefined && id !== null) present.set(id, entry);
        }
        /** chunk id to every identity the store held for it: written since the read, or in its last serialization */
        const heldIds = new Map();
        const held = (chunkId) => {
            let ids = heldIds.get(chunkId);
            if (ids) return ids;
            ids = new Set(this._known.get(chunkId) || []);
            const json = this._snapshot.get(chunkId)?.json;
            if (typeof json === 'string') {
                try {
                    for (const entry of JSON.parse(json)) {
                        const id = this._identity(entry);
                        if (id !== undefined && id !== null) ids.add(id);
                    }
                } catch {
                    // A serialization that will not parse names nothing
                }
            }
            heldIds.set(chunkId, ids);
            return ids;
        };
        const sameContent = (a, b) => {
            try {
                return JSON.stringify(a) === JSON.stringify(b);
            } catch {
                return false;
            }
        };

        const added = [];
        const advanced = [];
        const touched = new Set();
        for (const entry of disk) {
            if (entry == null) continue;
            const id = this._identity(entry);
            if (id === undefined || id === null) continue;
            const mine = present.get(id);
            if (mine !== undefined) {
                if (!this.mergeCopies) continue;
                const folded = this._mergeCopies(mine, entry);
                // A fold that builds a new object each time is not a change; only different content is
                if (folded !== mine && !sameContent(folded, mine)) advanced.push({ mine, folded });
                continue;
            }
            if (this._tombstoned(id, entry, this._tombs)) continue;
            let chunkId;
            try {
                chunkId = String(this.groupOf(entry));
            } catch {
                continue;
            }
            // Let go of here, unless a restore mark has overruled the deletion since: the row was put back on
            // purpose on another device (a deletion here after the mark would have replaced it)
            if (held(chunkId).has(id) && !isRestoreMark(this._tombs[id])) continue;
            added.push({ id, entry });
            touched.add(chunkId);
        }
        if (added.length === 0 && advanced.length === 0) return { fresh: [], removed };

        let next = this._entries;
        if (advanced.length > 0) {
            const replace = new Map(advanced.map(({ mine, folded }) => [mine, folded]));
            next = next.map((entry) => replace.get(entry) ?? entry);
            for (const { folded } of advanced) {
                try {
                    touched.add(String(this.groupOf(folded)));
                } catch {
                    // See above
                }
            }
        }
        for (const { id, entry } of added) this._adopted.set(id, entry);
        this._entries = this._sorted([...next, ...added.map(({ entry }) => entry)]);
        // What is on disk for these chunks now, so a later removal from one is told apart from news
        for (const chunkId of touched) {
            const onDisk = state.snapshot.get(chunkId);
            if (onDisk) this._snapshot.set(chunkId, onDisk);
        }
        return {
            fresh: [...added.map(({ entry }) => entry), ...advanced.map(({ folded }) => folded)],
            removed,
        };
    }

    /**
     * Whether the last read of this character's history could not be made, so that the (empty) answer
     * `load()` gave says nothing about what is stored.
     * @param {string} charId - Whose history
     * @returns {boolean}
     */
    wasUnreadable(charId) {
        return this._unreadableFor === charId && !(this._loaded && this._charId === charId);
    }

    /**
     * Stop listening for sync pulls and drop the in-memory copy, for a store made to read once and thrown away.
     * A live-safe store otherwise stays subscribed (and re-reads on every pull) for as long as the page runs.
     */
    dispose() {
        this._unsubscribePull?.();
        this._unsubscribePull = null;
        this._refreshListeners.clear();
        this.forget();
    }

    /**
     * Drop the in-memory copy, so the next read comes from storage.
     *
     * What a character switch needs: the departing character's entries must not
     * be served to the arriving one, and — far worse — must not be written back
     * under the arriving one's key.
     */
    forget() {
        this._charId = null;
        this._loaded = false;
        this._unreadableFor = null;
        this._entries = [];
        this._snapshot = new Map();
        this._tombs = {};
        this._revived = new Map();
        this._known = new Map();
        this._adopted = new Map();
        this._justDeleted = new Map();
        this._legacy = false;
        // A read still in flight was for the departing character. Moving the
        // token past it is what stops it committing its entries into the
        // memory the arriving character is about to use.
        this._loadToken += 1;
        this._loading = null;
        this._loadingCharId = null;
    }

    /**
     * Fold a legacy single-array key into the records and remove it.
     *
     * Merge, never replace. The old shape of this wrote the legacy array's
     * chunks and then deleted every *other* record key belonging to the
     * character, on the reasoning that anything else was debris from an
     * interrupted earlier attempt. That reasoning stopped holding the moment a
     * legacy key could arrive from somewhere other than this device's own past:
     * a sync pull from a device whose split had stalled writes one, it lands
     * beside a full set of this device's records, and the next `load()` saw a
     * non-empty legacy key and deleted a year of local history to make room for
     * the five hundred entries the other device had.
     *
     * So the records are read first and the legacy entries are folded into
     * them, and no key that still carries entries is deleted — only the legacy
     * key itself. This is the shape `trade-ledger-store.js#_absorbLegacy`
     * already used for exactly the same situation.
     *
     * @param {string} charId - Whose history
     * @param {Array<Object>} legacy - The single-array value as stored
     * @param {{snapshot: Map<string, Object>}} state - The read being assembled
     * @returns {Promise<{ok: boolean, entries: Array<Object>}>} Whether the records
     *   are now the record, and the entries either way
     * @private
     */
    async _migrate(charId, legacy, state) {
        const grouped = this._group(legacy);
        if (grouped.size === 0) return { ok: false, entries: legacy };

        // What is already on disk. A stalled split elsewhere, a pull, or an
        // interrupted earlier attempt all look the same from here, and all of
        // them are entries somebody recorded.
        const existing = new Map();
        try {
            // `tryGetAllKeys`, so a listing that could not be made is not read
            // as "there are no records yet". That reading is what would let the
            // split below write the legacy key's chunks straight over the
            // records it failed to see.
            const keys = await storage.tryGetAllKeys(this.storeName);
            if (keys === null) {
                console.warn(`[${this.label}] Could not list existing chunks before the split; keeping the legacy key`);
                return { ok: false, entries: legacy };
            }
            const tombs = await this._readTombs(keys, charId);
            state.tombs = tombs.stones;
            state.tombsChanged = tombs.changed;
            const recordKeys = recordKeysFor(keys, this.prefix, charId);
            if (recordKeys.length > 0) {
                const buckets = await storage.getMany(recordKeys, this.storeName);
                const prefixLength = `${this.prefix}_${charId}_`.length;
                for (const key of recordKeys) {
                    const bucket = buckets.get(key);
                    // A key the listing named whose value did not come back is
                    // a failed read, not an absent chunk — see `_readRecords`
                    if (bucket === null) {
                        console.warn(`[${this.label}] Could not read ${key} before the split; keeping the legacy key`);
                        return { ok: false, entries: legacy };
                    }
                    if (Array.isArray(bucket)) existing.set(key.slice(prefixLength), bucket);
                }
            }
        } catch (error) {
            // Reading failed, so what is on disk is unknown — and merging into
            // the unknown would mean writing chunks that silently drop it
            console.error(`[${this.label}] Reading existing chunks before the split failed:`, error);
            return { ok: false, entries: legacy };
        }

        /** chunkId → the union of what is stored and what the legacy key held */
        const merged = new Map(existing);
        for (const [chunkId, bucket] of grouped) {
            const base = merged.get(chunkId);
            merged.set(chunkId, base ? this._union(base, bucket, state.tombs) : bucket);
        }

        // Only the chunks the legacy entries actually touch are rewritten;
        // the rest are already on disk exactly as they are in `merged`
        const records = {};
        for (const chunkId of grouped.keys()) records[this.keyFor(charId, chunkId)] = merged.get(chunkId);

        const wanted = Object.keys(records).length;
        // Folded into what is stored when each key lands: a sync pull can put a chunk there between the
        // read above and this write, and an unfolded write would replace it with the pre-pull copy
        const folds = {};
        for (const key of Object.keys(records)) {
            folds[key] = (stored, value) =>
                Array.isArray(stored) && stored.length > 0 ? this._union(value, stored, state.tombs) : value;
        }
        const written = await storage.putAll(this.storeName, records, { folds });
        if (written !== wanted || storage.isQuotaExceeded()) {
            console.warn(
                `[${this.label}] Splitting the stored history stalled (${written}/${wanted} chunks) — ` +
                    'keeping the single key and reading from it'
            );
            return { ok: false, entries: legacy };
        }

        const removed = await storage.delete(this.legacyKey(charId), this.storeName);
        if (!removed) {
            // The legacy key outliving the split is the one state that loses
            // data: the next load would read it and overwrite everything
            // recorded since. Stay on it until it can actually be removed.
            //
            // The fold above is still on disk, and is harmless: the next load
            // reads this key again and folds it into records that now already
            // contain it, which the identity dedupe makes a no-op.
            console.warn(`[${this.label}] The legacy key could not be removed — continuing to use it`);
            return { ok: false, entries: this._flatten(merged) };
        }

        state.snapshot = new Map();
        for (const [chunkId, bucket] of merged) {
            state.snapshot.set(chunkId, { json: JSON.stringify(bucket), count: bucket.length });
        }
        return { ok: true, entries: this._flatten(merged) };
    }

    /**
     * @param {Map<string, Array<Object>>} chunks - chunkId → its entries
     * @returns {Array<Object>} Every entry, in chunk-id order
     * @private
     */
    _flatten(chunks) {
        const entries = [];
        for (const chunkId of [...chunks.keys()].sort()) entries.push(...chunks.get(chunkId));
        return entries;
    }

    /**
     * Read every record of one character back into one array.
     *
     * Named keys rather than `getAll()`: these stores hold other things too — a
     * year of item-level networth snapshots, another feature's keys — and a
     * whole-store read would pull all of it into memory to assemble a series of
     * timestamps and totals. But the named keys go out in one `getMany`
     * transaction rather than one transaction apiece; a character with a year of
     * hourly records was paying several hundred round trips to open a panel.
     *
     * @param {string} charId - Whose records
     * @param {{snapshot: Map<string, Object>, tombs: Object, tombsChanged: boolean}} state -
     *   The read being assembled: the per-chunk serialisations and this character's deletions
     * @returns {Promise<Array<Object>>} The assembled entries
     * @private
     */
    async _readRecords(charId, state) {
        const snapshot = state.snapshot;
        // `tryGetAllKeys`, not `getAllKeys`: the latter answers a listing it
        // could not make with an empty array, which here reads as "this
        // character has no history at all" — and the caller then appends one
        // entry and saves, writing that single entry over the bucket it never
        // saw. Null is the store saying it could not answer, and an unanswered
        // read is not an empty history.
        const keys = await storage.tryGetAllKeys(this.storeName);
        if (keys === null) return null;

        const recordKeys = recordKeysFor(keys, this.prefix, charId);
        // The records before their deletions. A sync pull or the gist repair in another tab can write the gist's
        // records and drop this device's stones for the entries they hold, between two reads: read the stones
        // first and the restored entries meet their old stones here, are dropped and their chunks rewritten
        // without them. Read this way round, a stone that arrives late only judges entries read before it
        const buckets = recordKeys.length > 0 ? await storage.getMany(recordKeys, this.storeName) : null;

        const tombs = await this._readTombs(keys, charId);
        state.tombs = tombs.stones;
        state.tombsChanged = tombs.changed;

        if (recordKeys.length === 0) return [];
        const entries = [];
        const prefixLength = `${this.prefix}_${charId}_`.length;

        // recordKeys order, not Map order, so the snapshot and the assembled
        // list are built in the same deterministic order as before
        for (const key of recordKeys) {
            const bucket = buckets.get(key);
            // `getMany` seeds every key with null and only overwrites the ones
            // it actually read, so a null here is a key the listing named and
            // the read did not deliver — the same untrustworthy answer as
            // above, one chunk deep. A non-array that is not null is a
            // genuinely corrupt bucket, and is skipped as it always was.
            if (bucket === null) return null;
            if (!Array.isArray(bucket)) continue;
            const chunkId = key.slice(prefixLength);
            snapshot.set(chunkId, { json: JSON.stringify(bucket), count: bucket.length });
            // Which chunk each row was read from, so a chunk the deletions empty can be removed (`_read`)
            state.chunkSizes?.set(chunkId, bucket.length);
            for (const entry of bucket)
                if (entry !== null && typeof entry === 'object') state.chunkOf?.set(entry, chunkId);
            entries.push(...bucket);
        }

        return this._sorted(entries);
    }

    /**
     * @param {Array<Object>} entries - Entries in any order
     * @returns {Map<string, Array<Object>>} chunkId → its entries, in input order
     * @private
     */
    _group(entries) {
        const grouped = new Map();
        for (const entry of entries || []) {
            if (entry == null) continue;
            const chunkId = this.groupOf(entry);
            if (chunkId === null || chunkId === undefined || chunkId === '') continue;
            const id = String(chunkId);
            const bucket = grouped.get(id);
            if (bucket) bucket.push(entry);
            else grouped.set(id, [entry]);
        }
        return grouped;
    }

    /**
     * @param {Array<Object>} entries - Entries in any order
     * @returns {Array<Object>} A new array in the comparator's order
     * @private
     */
    _sorted(entries) {
        return this.compare ? [...entries].sort(this.compare) : [...entries];
    }
}

/**
 * What makes two entries the same entry, when the caller has not said.
 *
 * The entry's own JSON — a deep-equality test, which is right for a history of
 * plain records and is the only identity a generic store can derive.
 * @param {Object} entry - A history entry
 * @returns {string|undefined} An identity, or undefined when there is none
 */
function defaultIdentity(entry) {
    try {
        return JSON.stringify(entry);
    } catch {
        return undefined;
    }
}

/**
 * Normalise a changed-chunk hint into a Set of string ids, or null for "no hint".
 * @param {string|number|Array|Set|null|undefined} hint - What the caller passed
 * @returns {Set<string>|null} The chunk ids to re-serialise, or null for all of them
 */
function normalizeChunkHint(hint) {
    if (hint === null || hint === undefined) return null;
    if (hint instanceof Set) return new Set([...hint].map(String));
    if (Array.isArray(hint)) return new Set(hint.map(String));
    return new Set([String(hint)]);
}

export default {
    createChunkedHistory,
    timeChunkId,
    idsFromRecordKeys,
    recordKeysFor,
    maxRecordsPerCharacter,
    registerCharacterScopedPrefix,
};
